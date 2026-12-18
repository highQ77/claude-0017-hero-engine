import * as THREE from 'three';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { applyMaterialFile, createMaterial, RenderResources, type TextureOptions } from '../src/render/descriptors';
import {
  checkMaterialFile,
  cleanMaterialParams,
  createMaterialFile,
  loadMaterialFile,
  type MaterialFile,
  MATERIAL_PARAMS,
  materialFileFromDesc,
  materialFilesOf,
  materialFileToDesc,
  parseMaterialFile,
  registerMaterialFile,
  reloadMaterialFile,
  stringifyMaterialFile,
} from '../src/render/materialFile';

const file = (type: 'standard' | 'physical', params: Record<string, unknown>): MaterialFile => ({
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

  test('每個參數的預設值和 three.js 一樣（只存和預設不同的才對得上）', () => {
    const m = new THREE.MeshPhysicalMaterial() as unknown as Record<string, unknown>;
    for (const info of MATERIAL_PARAMS) {
      if (['repeat', 'offset', 'rotation', 'wrap', 'attenuationDistance'].includes(info.key)) continue;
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
    expect(materialFileFromDesc({ toon: { color: '#fff' } })).toBeNull();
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
