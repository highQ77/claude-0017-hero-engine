import * as THREE from 'three';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { applyMaterialFile, createMaterial, RenderResources, type TextureOptions } from '../src/render/descriptors';
import {
  checkMaterialFile,
  cleanMaterialParams,
  createMaterialFile,
  loadMaterialFile,
  type MaterialFile,
  type MaterialFileType,
  MATERIAL_PARAMS,
  materialFileFromDesc,
  materialFilesOf,
  materialFileToDesc,
  parseMaterialFile,
  registerMaterialFile,
  reloadMaterialFile,
  stringifyMaterialFile,
} from '../src/render/materialFile';

const file = (type: MaterialFileType, params: Record<string, unknown>): MaterialFile => ({
  format: 'hero-material',
  version: 1,
  type,
  params,
});

/** 不真的載入圖片：記下網址與設定 */
function fakeTextures() {
  const calls: { url: string; options: TextureOptions }[] = [];
  const source = (url: string, options: TextureOptions) => {
    calls.push({ url, options });
    const t = new THREE.Texture();
    t.name = url;
    return t;
  };
  return { calls, source };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => vi.unstubAllGlobals());

describe('材質檔：格式', () => {
  test('檢查列出全部的錯誤', () => {
    const errors = checkMaterialFile({
      format: 'x',
      version: 1,
      type: 'standard',
      params: { roughness: 2, color: 'red', clearcoat: 1, nope: 1, map: 'a.txt', side: 'both', normalScale: [1] },
    });
    expect(errors.some((e) => e.startsWith('format'))).toBe(true);
    for (const key of ['roughness', 'color', 'clearcoat', 'nope', 'map', 'side', 'normalScale'])
      expect(
        errors.some((e) => e.startsWith(`params.${key}`)),
        key,
      ).toBe(true);
    expect(checkMaterialFile(file('physical', { clearcoat: 1, normalScale: [1, -1], repeat: 2 }))).toEqual([]);
    expect(checkMaterialFile({ format: 'hero-material', version: 9, type: 'standard', params: {} })[0]).toMatch(
      /更新引擎/,
    );
    expect(() => parseMaterialFile('{')).toThrow(/JSON/);
  });

  test.each([
    ['physical', new THREE.MeshPhysicalMaterial()],
    ['basic', new THREE.MeshBasicMaterial()],
    ['toon', new THREE.MeshToonMaterial()],
  ] as const)('%s 每個參數的預設值和 three.js 一樣（只存和預設不同的才對得上）', (type, material) => {
    const m = material as unknown as Record<string, unknown>;
    for (const info of MATERIAL_PARAMS) {
      if (!info.types.includes(type) || ['steps', 'shade'].includes(info.key)) continue;
      if (['repeat', 'offset', 'rotation', 'wrap', 'attenuationDistance', 'ormMap'].includes(info.key)) continue;
      const actual = m[info.key];
      const expected =
        info.kind === 'color'
          ? `#${(actual as THREE.Color).getHexString()}`
          : info.kind === 'choice'
            ? info.key === 'side'
              ? (['front', 'back', 'double'] as const)[actual as number]
              : (['none', 'normal', 'additive', 'subtractive', 'multiply'] as const)[actual as number]
            : info.kind === 'scale2'
              ? (actual as THREE.Vector2).x
              : actual instanceof THREE.Texture || actual === null
                ? null
                : actual;
      expect(expected, info.key).toEqual(info.default);
    }
  });

  test('存檔只留和預設值不同的、順序固定、陣列寫在同一行', () => {
    const text = stringifyMaterialFile(
      file('standard', {
        roughness: 1,
        metalness: 0.5,
        color: '#FF8800',
        repeat: [2, 2],
        normalScale: [1, 1],
        clearcoat: 1,
      }),
    );
    expect(JSON.parse(text).params).toEqual({ color: '#ff8800', metalness: 0.5, repeat: 2 });
    expect(stringifyMaterialFile(file('physical', { iridescenceThicknessRange: [50, 300] }))).toContain('[50, 300]');
    expect(cleanMaterialParams('standard', { offset: [0, 0], map: null, emissive: '#000000' })).toEqual({});
    const round = parseMaterialFile(stringifyMaterialFile(file('physical', { transmission: 1, ior: 1.33 })));
    expect(round.params).toEqual({ transmission: 1, ior: 1.33 });
  });

  test('材質描述與材質檔互轉', () => {
    expect(materialFileToDesc(file('standard', { color: '#123456' }))).toEqual({ standard: { color: '#123456' } });
    expect(materialFileFromDesc('#abcdef')?.params).toEqual({ color: '#abcdef' });
    expect(materialFileFromDesc({ physical: { clearcoat: 1, roughness: 1 } })?.params).toEqual({ clearcoat: 1 });
    expect(materialFileFromDesc({ toon: { color: '#ffaa00', steps: 3 } })).toMatchObject({
      type: 'toon',
      params: { color: '#ffaa00', steps: 3 },
    });
    expect(materialFileFromDesc({ lambert: { color: '#fff' } })).toBeNull();
    expect(materialFileFromDesc({ material: 'materials/a.material.json' })).toBeNull();
    // 這個種類沒有的參數不會默默丟掉
    expect(materialFileFromDesc({ standard: { clearcoat: 1 } })).toBeNull();
    const graph = { shaderGraph: 'shaders/lava.shader.json', params: { speed: 2 } };
    expect(materialFileToDesc(materialFileFromDesc(graph)!)).toEqual(graph);
    expect(materialFileToDesc(materialFileFromDesc({ shaderGraph: 'shaders/lava.shader.json' })!)).toEqual({
      shaderGraph: 'shaders/lava.shader.json',
    });
    expect(materialFileFromDesc({ standard: { roughness: 5 } })).toBeNull();
    expect(createMaterialFile().type).toBe('standard');
  });

  test('場景檔用到的材質檔（含預製物件與覆寫）', () => {
    const urls = materialFilesOf({
      entities: [
        { components: { MeshRenderer: { material: { material: './materials/a.material.json' } } } },
        {
          components: { MeshRenderer: { material: '#fff' } },
          overrides: { x: { components: { MeshRenderer: { material: { material: 'materials/b.material.json' } } } } },
        },
      ],
      prefabs: {
        'prefabs/p.json': {
          entities: [{ components: { MeshRenderer: { material: { material: 'materials/a.material.json' } } } }],
        },
      },
    });
    expect(urls.sort()).toEqual(['materials/a.material.json', 'materials/b.material.json']);
  });
});

describe('材質描述：貼圖的位移、旋轉、physical 的貼圖', () => {
  test('offset、rotation 套到每張貼圖，並放進共用的鍵', () => {
    const { calls, source } = fakeTextures();
    const m = createMaterial(
      {
        physical: {
          map: 'a.png',
          sheenColorMap: 's.png',
          clearcoatNormalMap: 'n.png',
          offset: [0.25, 0],
          rotation: 0.5,
          normalScale: 2,
          clearcoatNormalScale: [1, -1],
        },
      },
      source,
    );
    expect(calls.map((c) => c.url).sort()).toEqual(['a.png', 'n.png', 's.png']);
    expect(calls.find((c) => c.url === 's.png')?.options.colorSpace).toBe('srgb');
    expect(calls.find((c) => c.url === 'n.png')?.options.colorSpace).toBe('none');
    expect(calls[0].options.offset).toEqual([0.25, 0]);
    expect(calls[0].options.rotation).toBe(0.5);
    expect(m.normalScale.toArray()).toEqual([2, 2]);
    expect(m.clearcoatNormalScale.toArray()).toEqual([1, -1]);

    const res = new RenderResources((url) => {
      const t = new THREE.Texture();
      t.name = url;
      return t;
    });
    res.acquireMaterial({ standard: { map: 'a.png', offset: [0.5, 0] } });
    res.acquireMaterial({ standard: { map: 'a.png' } });
    expect(res.stats.textures).toBe(2); // 位移不同的要各自一份
  });

  test('已經是貼圖時也套上 offset、rotation', () => {
    const tex = new THREE.Texture();
    createMaterial({ standard: { map: tex, offset: [0.1, 0.2], rotation: 1 } });
    expect(tex.offset.toArray()).toEqual([0.1, 0.2]);
    expect(tex.rotation).toBe(1);
    expect(tex.center.toArray()).toEqual([0.5, 0.5]);
  });
});

describe('材質描述 { material }', () => {
  test('先建立（不顯示），下載後套用並顯示；同一個網址只下載一次', async () => {
    const fetched: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      fetched.push(url);
      return new Response(JSON.stringify(file('standard', { color: '#ff0000', roughness: 0.25 })));
    });
    const a = createMaterial({ material: 'materials/t1.material.json' });
    const b = createMaterial({ material: './materials/t1.material.json' });
    expect(a).toBeInstanceOf(THREE.MeshPhysicalMaterial);
    expect(a.visible).toBe(false);
    await flush();
    await flush();
    expect(a.visible).toBe(true);
    expect(a.color.getHexString()).toBe('ff0000');
    expect(a.roughness).toBe(0.25);
    expect(b.roughness).toBe(0.25);
    expect(fetched).toEqual(['materials/t1.material.json']);
    await expect(loadMaterialFile('materials/t1.material.json')).resolves.toMatchObject({ type: 'standard' });
  });

  test('已經載入的立刻套用；改了內容時用到的材質跟著更新，沒寫的恢復預設值', async () => {
    registerMaterialFile(
      'test:m2',
      file('physical', { color: '#00ff00', clearcoat: 1, transparent: true, opacity: 0.5 }),
    );
    const m = createMaterial({ material: 'test:m2' });
    expect(m.visible).toBe(true);
    expect(m.clearcoat).toBe(1);
    expect(m.transparent).toBe(true);
    const version = m.version;
    registerMaterialFile(
      'test:m2',
      file('physical', { color: '#0000ff', clearcoat: 0.5, transparent: true, opacity: 0.4 }),
    );
    expect(m.color.getHexString()).toBe('0000ff');
    expect(m.opacity).toBe(0.4);
    expect(m.version).toBe(version); // 只改數值，不重新編譯
    registerMaterialFile('test:m2', file('standard', { color: '#0000ff', opacity: 0.4, transparent: true }));
    expect(m.clearcoat).toBe(0);
    registerMaterialFile('test:m2', file('standard', {}));
    expect(m.color.getHexString()).toBe('ffffff');
    expect(m.transparent).toBe(false);
    expect(m.version).toBeGreaterThan(version); // 透明換了才重新編譯
  });

  test('讀不到時顯示洋紅色；之後存好檔案，重新載入就正常', async () => {
    let ok = false;
    vi.stubGlobal('fetch', async () =>
      ok ? new Response(JSON.stringify(file('standard', { color: '#336699' }))) : new Response('', { status: 404 }),
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = createMaterial({ material: 'materials/missing.material.json' });
    await flush();
    await flush();
    expect(m.visible).toBe(true);
    expect(m.color.getHexString()).toBe('ff00ff');
    ok = true;
    await reloadMaterialFile('materials/missing.material.json');
    expect(m.color.getHexString()).toBe('336699');
  });

  test('貼圖透過 RenderResources 取得；描述相同時共用材質', () => {
    registerMaterialFile('test:m3', file('standard', { map: 'tex/a.png', repeat: 4 }));
    const loads: string[] = [];
    const options: TextureOptions[] = [];
    const res = new RenderResources((url, o) => {
      loads.push(url);
      options.push(o);
      return new THREE.Texture();
    });
    const a = res.acquireMaterial({ material: 'test:m3' });
    const b = res.acquireMaterial({ material: 'test:m3' });
    expect(a.value).toBe(b.value);
    expect(loads).toEqual(['tex/a.png']);
    expect(options[0].repeat).toEqual([4, 4]);
    expect(res.stats.textures).toBe(1);
  });

  test('網址不是字串時說明怎麼寫', () => {
    expect(() => createMaterial({ material: '' })).toThrow(/材質檔的網址/);
  });

  test('applyMaterialFile 直接套到材質（編輯器預覽用）', () => {
    const m = new THREE.MeshPhysicalMaterial();
    applyMaterialFile(
      m,
      file('physical', { side: 'double', attenuationDistance: 0, iridescenceThicknessRange: [10, 20] }),
    );
    expect(m.side).toBe(THREE.DoubleSide);
    expect(m.attenuationDistance).toBe(Number.POSITIVE_INFINITY);
    expect(m.iridescenceThicknessRange).toEqual([10, 20]);
    applyMaterialFile(m, null);
    expect(m.side).toBe(THREE.FrontSide);
    expect(m.iridescenceThicknessRange).toEqual([100, 400]);
  });
});

describe('場景檔裡的材質檔', () => {
  test('XML 的 <material material="…"/> 讀寫都是 { material }，載入場景前會先下載', async () => {
    const { parseSceneFile } = await import('../src/scene/SceneFile');
    const { stringifySceneXml } = await import('../src/scene/SceneXml');
    const xml = `<Scene format="hero-scene" version="1">
  <Entity id="a">
    <MeshRenderer>
      <geometry box="1"/>
      <material material="materials/crate.material.json"/>
    </MeshRenderer>
  </Entity>
</Scene>`;
    const data = parseSceneFile(xml);
    const mr = data.entities[0].components?.MeshRenderer as { material: unknown } | undefined;
    expect(mr?.material).toEqual({
      material: 'materials/crate.material.json',
    });
    expect(materialFilesOf(data)).toEqual(['materials/crate.material.json']);
    expect(stringifySceneXml(data)).toContain('<material material="materials/crate.material.json"/>');
  });
});

describe('ORM 貼圖', () => {
  test('同時當作 AO、粗糙度、金屬度（同一張貼圖）；另外指定的優先', () => {
    const { calls, source } = fakeTextures();
    const m = createMaterial({ standard: { ormMap: 'orm.png', metalnessMap: 'metal.png' } }, source);
    expect(m.aoMap?.name).toBe('orm.png');
    expect(m.roughnessMap?.name).toBe('orm.png');
    expect(m.metalnessMap?.name).toBe('metal.png');
    expect(calls.filter((c) => c.url === 'orm.png').every((c) => c.options.colorSpace === 'none')).toBe(true);
    const res = new RenderResources(() => new THREE.Texture());
    res.acquireMaterial({ standard: { ormMap: 'orm.png' } });
    expect(res.stats.textures).toBe(1);
    expect(checkMaterialFile(file('standard', { ormMap: 'orm.png' }))).toEqual([]);
  });
});

describe('Model.materials：模型換材質', () => {
  async function setup() {
    const { Engine } = await import('../src/core');
    const { EcsPlugin } = await import('../src/ecs');
    const { ScenePlugin, Transform } = await import('../src/scene');
    const { RenderPlugin, SceneObject } = await import('../src/render');
    const { AssetPlugin, Model } = await import('../src/assets');
    const { fakeScheduler } = await import('./helpers');
    const clock = fakeScheduler();
    const renderer = {
      domElement: { parentElement: null, remove() {} },
      shadowMap: { enabled: false, type: 0 },
      setPixelRatio() {},
      getPixelRatio: () => 1,
      setSize() {},
      render() {},
      clear() {},
      dispose() {},
    } as unknown as import('three/webgpu').WebGPURenderer;
    const render = new RenderPlugin({ renderer, size: { width: 100, height: 100 } });
    const assets = new AssetPlugin({ noDefaultLoaders: true });
    const body = new THREE.MeshStandardMaterial({ name: 'Body' });
    const glass = new THREE.MeshStandardMaterial({ name: 'Glass' });
    assets.assets.registerLoader('gltf', {
      extensions: ['.glb'],
      load: async () => {
        const scene = new THREE.Group();
        scene.add(
          new THREE.Mesh(new THREE.BoxGeometry(), body),
          new THREE.Mesh(new THREE.BoxGeometry(), [body, glass]),
        );
        return { scene, animations: [] } as never;
      },
    });
    const ecs = new EcsPlugin();
    const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false });
    engine.use(ecs).use(new ScenePlugin()).use(render).use(assets);
    engine.start();
    const world = ecs.world;
    const frame = async () => {
      await flush();
      clock.frame(16);
    };
    const meshes = (e: number) => {
      const out: THREE.Mesh[] = [];
      world
        .get(e as never, SceneObject)
        ?.object?.traverse((o) => (o as THREE.Mesh).isMesh && out.push(o as THREE.Mesh));
      return out;
    };
    return { world, render, assets, frame, meshes, Model, Transform, body, glass };
  }

  test('依名稱換、* 是其他全部；改了重新套用；拿掉恢復原本的；共用並釋放', async () => {
    const { world, render, assets, frame, meshes, Model, Transform, body, glass } = await setup();
    registerMaterialFile('test:red', file('standard', { color: '#ff0000' }));
    const e = world.spawn(Transform, Model.with({ url: 'car.glb', materials: { Body: { material: 'test:red' } } }));
    await frame();
    await frame();
    const [a, b] = meshes(e);
    const red = a.material as THREE.MeshPhysicalMaterial;
    expect(red.color.getHexString()).toBe('ff0000');
    expect((b.material as THREE.Material[])[0]).toBe(red);
    expect((b.material as THREE.Material[])[1]).toBe(glass);
    expect(assets.modelMaterialNames(e).sort()).toEqual(['Body', 'Glass']);

    // 第二個實體一樣的描述：共用同一個材質
    const e2 = world.spawn(Transform, Model.with({ url: 'car.glb', materials: { '*': { material: 'test:red' } } }));
    await frame();
    await frame();
    expect(meshes(e2)[0].material).toBe(red);
    expect((meshes(e2)[1].material as THREE.Material[])[1]).toBe(red);

    // 材質檔換了種類：模型上的也換
    registerMaterialFile('test:red', file('toon', { color: '#ff0000' }));
    await frame();
    expect(a.material).toBeInstanceOf(THREE.MeshToonMaterial);
    expect(meshes(e2)[0].material).toBe(a.material);

    world.get(e, Model)!.materials = { Glass: '#00ff00' };
    await frame();
    expect(a.material).toBe(body);
    expect(((b.material as THREE.Material[])[1] as THREE.MeshStandardMaterial).color.getHexString()).toBe('00ff00');

    world.get(e, Model)!.materials = {};
    await frame();
    expect((b.material as THREE.Material[])[1]).toBe(glass);
    const before = render.resources.stats.materials;
    world.destroy(e2);
    await frame();
    expect(render.resources.stats.materials).toBeLessThan(before);
  });

  test('場景檔：materials 讀寫（XML 是 <materials> 子元素），預先載入算進去', async () => {
    const { modelCodec } = await import('../src/assets');
    const { parseSceneFile } = await import('../src/scene/SceneFile');
    const { stringifySceneXml } = await import('../src/scene/SceneXml');
    const ctx = { warn() {} } as never;
    expect(
      modelCodec.read({ url: 'a.glb', materials: { Body: { material: 'materials/x.material.json' } } }, ctx),
    ).toEqual({
      url: 'a.glb',
      materials: { Body: { material: 'materials/x.material.json' } },
    });
    expect(() => modelCodec.read({ url: 'a.glb', materials: { Body: [1] } }, ctx)).toThrow(/材質描述/);
    expect(() => modelCodec.read({ url: 'a.glb', materials: [] }, ctx)).toThrow(/materials/);
    const data = parseSceneFile({
      format: 'hero-scene',
      version: 1,
      entities: [
        {
          id: 'car',
          components: {
            Model: { url: 'car.glb', materials: { 'Car Body': { material: 'materials/red.material.json' } } },
          },
        },
      ],
    });
    expect(materialFilesOf(data)).toEqual(['materials/red.material.json']);
    const xml = stringifySceneXml(data);
    expect(xml).toContain('<materials>');
    expect(parseSceneFile(xml).entities[0].components?.Model).toEqual({
      url: 'car.glb',
      materials: { 'Car Body': { material: 'materials/red.material.json' } },
    });
  });
});

describe('從模型匯出材質', () => {
  test('列出材質、轉成材質檔；同一張圖的粗糙度＋金屬度寫成 ormMap；physical 功能才用 physical', async () => {
    const { collectMaterials, exportMaterial, safeName } = await import('../src/editors/material-editor/fromModel');
    const orm = new THREE.Texture();
    orm.name = 'ORM';
    const body = new THREE.MeshStandardMaterial({ name: 'Car Body', color: '#ff0000', roughness: 0.3, metalness: 1 });
    body.roughnessMap = body.metalnessMap = body.aoMap = orm;
    body.side = THREE.DoubleSide;
    const glass = new THREE.MeshPhysicalMaterial({ name: 'Glass', transmission: 1, roughness: 0 });
    const basic = new THREE.MeshBasicMaterial({ name: 'Unlit' });
    const root = new THREE.Group();
    const geo = new THREE.BoxGeometry();
    root.add(new THREE.Mesh(geo, body), new THREE.Mesh(geo, body), new THREE.Mesh(geo, [glass, basic]));
    const infos = collectMaterials(root);
    expect(infos.map((i) => [i.name, i.meshes, i.supported])).toEqual([
      ['Car Body', 2, true],
      ['Glass', 1, true],
      ['Unlit', 1, false],
    ]);
    const saved: string[] = [];
    const textures = {
      get: async (t: THREE.Texture, hint: string) => {
        saved.push(`${t.name}:${hint}`);
        return `textures/car/${safeName(t.name)}.png`;
      },
      skipped: [],
    } as never;
    const a = await exportMaterial(body, textures);
    expect(a.type).toBe('standard');
    expect(a.params).toEqual({
      color: '#ff0000',
      roughness: 0.3,
      metalness: 1,
      ormMap: 'textures/car/orm.png',
      side: 'double',
    });
    const b = await exportMaterial(glass, textures);
    expect(b.type).toBe('physical');
    expect(b.params.transmission).toBe(1);
    await expect(exportMaterial(basic, textures)).rejects.toThrow(/standard／physical/);
    expect(safeName('Car Body')).toBe('car-body');
    expect(safeName('車體')).toBe('material');
  });
});

describe('basic、toon 與節點圖的材質檔', () => {
  const graph = (params: Record<string, unknown>, shader = 'shaders/lava.shader.json'): MaterialFile => ({
    ...file('shaderGraph', params),
    shader,
  });

  test('檢查：每種類型只能寫自己有的參數；節點圖要有 shader、參數是數字或顏色', () => {
    expect(checkMaterialFile(file('toon', { color: '#ff0000', steps: 4, shade: 0.2, normalMap: 'n.png' }))).toEqual([]);
    expect(checkMaterialFile(file('toon', { steps: 2.5 }))[0]).toMatch(/整數/);
    expect(checkMaterialFile(file('toon', { roughness: 0.5 }))[0]).toMatch(/roughness.*standard/);
    expect(checkMaterialFile(file('standard', { steps: 3 }))[0]).toMatch(/toon/);
    expect(checkMaterialFile(file('basic', { emissive: '#ffffff' }))[0]).toMatch(/emissive/);
    expect(checkMaterialFile(graph({ speed: 0.5, tint: '#ff0000' }))).toEqual([]);
    expect(checkMaterialFile(graph({ speed: 'fast', 'a-b': 1 }))).toHaveLength(2);
    expect(checkMaterialFile(file('shaderGraph', {}))[0]).toMatch(/shader/);
    expect(checkMaterialFile({ ...file('standard', {}), shader: 'a.shader.json' })[0]).toMatch(/shaderGraph/);
    expect(parseMaterialFile(stringifyMaterialFile(graph({ tint: '#FF0000' })))).toMatchObject({
      type: 'shaderGraph',
      shader: 'shaders/lava.shader.json',
      params: { tint: '#ff0000' },
    });
  });

  test('先載入的 basic、toon 直接是對應的類別；明暗階數改了不重新編譯，回到預設用內建的', () => {
    registerMaterialFile('test:basic', file('basic', { color: '#ff0000', opacity: 0.5, transparent: true }));
    const basic = createMaterial({ material: 'test:basic' }) as unknown as THREE.MeshBasicMaterial;
    expect(basic).toBeInstanceOf(THREE.MeshBasicMaterial);
    expect(basic.opacity).toBe(0.5);

    registerMaterialFile('test:toon', file('toon', { steps: 3, shade: 0.4 }));
    const toon = createMaterial({ material: 'test:toon' }) as unknown as THREE.MeshToonMaterial;
    expect(toon).toBeInstanceOf(THREE.MeshToonMaterial);
    const levels = () => [...new Set((toon.gradientMap as THREE.DataTexture).image.data as Uint8Array)];
    expect(levels()).toEqual([102, 179, 255]);
    const version = toon.version;
    registerMaterialFile('test:toon', file('toon', { steps: 5, shade: 0 }));
    expect(levels()).toHaveLength(5);
    expect(toon.version).toBe(version);
    registerMaterialFile('test:toon', file('toon', {}));
    expect(toon.gradientMap).toBeNull();
    expect((createMaterial({ toon: { steps: 4 } }) as THREE.MeshToonMaterial).gradientMap).toBeTruthy();
  });

  test('換了種類：RenderResources 換掉共用的材質物件，釋放舊的', () => {
    registerMaterialFile('test:swap', file('standard', { color: '#ff0000' }));
    const res = new RenderResources(() => new THREE.Texture());
    const { key, value } = res.acquireMaterial({ material: 'test:swap' });
    const disposed = vi.fn();
    value.addEventListener('dispose', disposed);
    const version = res.materialVersion;
    registerMaterialFile('test:swap', file('physical', { color: '#00ff00' }));
    expect(res.material(key)).toBe(value); // standard、physical 不用換
    expect(res.materialVersion).toBe(version);
    registerMaterialFile('test:swap', file('toon', { color: '#0000ff' }));
    const toon = res.material(key) as THREE.MeshToonMaterial;
    expect(toon).toBeInstanceOf(THREE.MeshToonMaterial);
    expect(toon.color.getHexString()).toBe('0000ff');
    expect(res.materialVersion).toBe(version + 1);
    expect(disposed).toHaveBeenCalledTimes(1);
    // 釋放後不再跟著更新
    res.release(key);
    res.sweep();
    registerMaterialFile('test:swap', file('basic', {}));
    expect(res.materialVersion).toBe(version + 1);
  });

  test('create.mesh：載入後才知道是 toon 也會換掉網格的材質；create.material 換不了時說明', async () => {
    const { createMesh } = await import('../src/render/objects');
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(file('toon', { color: '#00ff00' }))));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mesh = createMesh({ box: 1 }, { material: 'materials/late-toon.material.json' });
    const alone = createMaterial({ material: 'materials/late-toon.material.json' });
    await flush();
    await flush();
    expect(mesh.material).toBeInstanceOf(THREE.MeshToonMaterial);
    expect(alone.visible).toBe(true);
    expect(alone.color.getHexString()).toBe('00ff00');
    expect(warn.mock.calls.flat().join(' ')).toMatch(/loadMaterialFile/);
    warn.mockRestore();
  });

  test('節點圖沒有安裝 ShaderPlugin：洋紅色並說明', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    registerMaterialFile('test:graph', graph({}));
    const m = createMaterial({ material: 'test:graph' });
    expect(m.color.getHexString()).toBe('ff00ff');
    expect(warn.mock.calls.flat().join(' ')).toMatch(/ShaderPlugin/);
    warn.mockRestore();
  });
});

describe('物件覆蓋材質檔的參數 { material, params }', () => {
  test('只有寫的參數不同，其他跟著材質檔；沒覆蓋的共用原本的材質', () => {
    registerMaterialFile('test:o1', file('standard', { color: '#ff0000', roughness: 0.2, map: 'a.png' }));
    const res = new RenderResources(() => new THREE.Texture());
    const base = res.acquireMaterial({ material: 'test:o1' }).value as THREE.MeshPhysicalMaterial;
    const own = res.acquireMaterial({ material: 'test:o1', params: { color: '#0000ff', roughness: 1, map: null } })
      .value as THREE.MeshPhysicalMaterial;
    expect(own).not.toBe(base);
    expect(own.color.getHexString()).toBe('0000ff');
    expect(own.roughness).toBe(1); // 覆蓋成預設值也算
    expect(own.map).toBeNull();
    expect(base.color.getHexString()).toBe('ff0000');
    registerMaterialFile('test:o1', file('standard', { color: '#00ff00', metalness: 0.7 }));
    expect(base.color.getHexString()).toBe('00ff00');
    expect(own.color.getHexString()).toBe('0000ff');
    expect(own.metalness).toBe(0.7);
  });

  test('這個種類沒有的、值不對的忽略；params 不是物件時說明', () => {
    registerMaterialFile('test:o2', file('basic', { color: '#ff0000' }));
    const m = createMaterial({ material: 'test:o2', params: { roughness: 0.1, color: 'red', opacity: 0.3 } });
    expect(m.color.getHexString()).toBe('ff0000');
    expect(m.opacity).toBe(0.3);
    expect(() => createMaterial({ material: 'test:o2', params: 3 as never })).toThrow(/params/);
  });

  test('場景檔 XML：<material material="…"><params …/></material>，存讀一樣，也會先下載', async () => {
    const { parseSceneFile } = await import('../src/scene/SceneFile');
    const { stringifySceneXml } = await import('../src/scene/SceneXml');
    const { meshRendererCodec } = await import('../src/render');
    const material = { material: 'materials/crate.material.json', params: { color: '#cc3322', repeat: [2, 1] } };
    const text = stringifySceneXml({
      format: 'hero-scene',
      version: 1,
      entities: [{ id: 'a', components: { MeshRenderer: { geometry: { box: 1 }, material } } }],
    });
    const data = parseSceneFile(text);
    const mr = data.entities[0].components!.MeshRenderer;
    expect((mr as { material: unknown }).material).toEqual(material);
    expect(meshRendererCodec.read(mr as never, { warn() {} } as never).material).toEqual(material);
    expect(materialFilesOf(data)).toEqual(['materials/crate.material.json']);
  });

  test('MeshRenderer 的材質檔換了種類，網格跟著換', async () => {
    const { createMeshSpec } = await import('../src/render/bindings');
    registerMaterialFile('test:o3', file('standard', { color: '#ff0000' }));
    const res = new RenderResources(() => new THREE.Texture());
    const spec = createMeshSpec(res);
    const flags = { visible: true, castShadow: false, receiveShadow: false, renderOrder: 0 };
    const d = { ...flags, geometry: { box: 1 }, material: { material: 'test:o3' } } as never;
    const mesh = spec.create(d, 0 as never) as THREE.Mesh;
    spec.update!(mesh, d, 0 as never);
    expect(mesh.material).toBeInstanceOf(THREE.MeshPhysicalMaterial);
    registerMaterialFile('test:o3', file('toon', {}));
    spec.update!(mesh, d, 0 as never);
    expect(mesh.material).toBeInstanceOf(THREE.MeshToonMaterial);
  });
});
