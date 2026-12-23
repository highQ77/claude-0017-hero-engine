/**
 * 程序生成（src/procgen）：網格檔、參數、生成設定檔、三個生成器（賽道、地城、城市）、烘焙、執行時生成，
 * 開發伺服器寫烘焙檔（tools/procgen-files-plugin.ts 的 writeBake），範例專案的生成設定檔。
 */
import { beforeAll, describe, expect, test } from 'vitest';
import { navGridFromFile } from '../src/ai';
import {
  DungeonCell,
  type CityLayout,
  type DungeonLayout,
  type TrackLayout,
  RoadGraph,
  TrackPath,
  bakeProcgen,
  changedParams,
  checkParams,
  checkProcgenFile,
  createProcgenLevel,
  generateLayout,
  generatorOf,
  generators,
  insetPolygon,
  parseProcgenFile,
  procgenOutput,
  resolveParams,
  signedArea,
  stringifyProcgenFile,
} from '../src/procgen';
import { create, decodeMeshFile, encodeMeshFile, meshFileData, meshFilesOf, registerMeshData } from '../src/render';
import { parseSceneFile } from '../src/scene';
import { sceneXmlToData } from '../src/scene/SceneXml';

const procgen = (generator: string, extra: Record<string, unknown> = {}) =>
  parseProcgenFile({ format: 'hero-procgen', version: 1, generator, seed: 1, ...extra });

describe('網格檔（.mesh.bin）', () => {
  test('編碼後再解碼一樣：頂點、索引、法線、UV、顏色', () => {
    const data = {
      vertices: [0, 0, 0, 1, 0, 0, 0, 0, 1],
      indices: [0, 2, 1],
      normals: [0, 1, 0, 0, 1, 0, 0, 1, 0],
      uvs: [0, 0, 1, 0, 0, 1],
      colors: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    };
    const bytes = encodeMeshFile(data);
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe('HMSH');
    const back = decodeMeshFile(bytes);
    expect([...back.vertices]).toEqual(data.vertices);
    expect([...back.indices!]).toEqual(data.indices);
    expect(back.indices).toBeInstanceOf(Uint16Array);
    expect([...back.normals!]).toEqual(data.normals);
    expect([...back.uvs!]).toEqual(data.uvs);
    expect([...back.colors!]).toEqual(data.colors);
  });

  test('頂點超過 65535 個時索引用 32 位元；沒有的欄位不寫', () => {
    const n = 70000;
    const back = decodeMeshFile(encodeMeshFile({ vertices: new Float32Array(n * 3), indices: [0, 1, n - 1] }));
    expect(back.indices).toBeInstanceOf(Uint32Array);
    expect(back.indices![2]).toBe(n - 1);
    expect(back.normals).toBeUndefined();
    expect(back.uvs).toBeUndefined();
  });

  test('不是網格檔：丟出錯誤', () => {
    expect(() => decodeMeshFile(new Uint8Array(32))).toThrow();
  });

  test('幾何描述 { mesh }：用登記好的網格；場景檔裡用到的網格檔都找得到', () => {
    registerMeshData('test:tri', { vertices: [0, 0, 0, 1, 0, 0, 0, 0, 1], indices: [0, 2, 1] });
    const g = create.geometry({ mesh: 'test:tri' });
    expect(g.getAttribute('position').count).toBe(3);
    expect(g.getIndex()?.count).toBe(3);
    expect(g.getAttribute('normal')).toBeDefined();
    const scene = parseSceneFile({
      format: 'hero-scene',
      version: 1,
      entities: [
        { id: 'a', components: { MeshRenderer: { geometry: { mesh: 'a.mesh.bin' } } } },
        { id: 'b', components: { MeshRenderer: { geometry: { box: 1 } } } },
        {
          id: 'c',
          prefab: 'p.xml',
          overrides: { x: { components: { MeshRenderer: { geometry: { mesh: 'b.mesh.bin' } } } } },
        },
      ],
      prefabs: {
        'p.xml': {
          format: 'hero-scene',
          version: 1,
          entities: [{ id: 'x', components: { MeshRenderer: { geometry: { mesh: 'c.mesh.bin' } } } }],
        },
      },
    });
    expect(meshFilesOf(scene).sort()).toEqual(['a.mesh.bin', 'b.mesh.bin', 'c.mesh.bin']);
  });
});

describe('參數', () => {
  const specs = generatorOf('track')!.params;
  test('補上預設值、超出範圍的夾住、型別不對的用預設值', () => {
    const p = resolveParams(specs, { count: 999, trees: 'x' as unknown as number });
    expect(p.count).toBe(specs.find((s) => s.key === 'count')!.max);
    expect(p.trees).toBe(140);
    expect(p.road).toBe(7);
  });
  test('檢查：不認得的參數、型別不對；只留改過的', () => {
    expect(checkParams(specs, { nope: 1 }).length).toBe(1);
    expect(checkParams(specs, { count: 'a' }).length).toBe(1);
    expect(checkParams(specs, { count: 10 })).toEqual([]);
    expect(changedParams(specs, { count: 12, radius: 80 })).toEqual({ radius: 80 });
  });
});

describe('生成設定檔（.procgen.json）', () => {
  test('讀寫來回一樣；數字陣列寫在同一行；預設的輸出位置', () => {
    const f = procgen('track', {
      name: '測試',
      params: {
        mode: 'manual',
        points: [
          [0, 0],
          [50, 0],
          [50, 50],
        ],
      },
    });
    expect(checkProcgenFile(f)).toEqual([]);
    const text = stringifyProcgenFile(f);
    // 存檔時補上生成器的版本
    expect(parseProcgenFile(text)).toEqual({ ...f, generatorVersion: 1 });
    expect(stringifyProcgenFile(parseProcgenFile(text))).toBe(text);
    expect(text).toContain('[0, 0]');
    expect(procgenOutput(f, 'oval')).toEqual({ prefab: 'prefabs/procgen/oval.xml', meshes: 'procgen/oval/' });
  });
  test('格式錯誤、不認得的生成器：有問題', () => {
    expect(checkProcgenFile({ format: 'x' }).length).toBeGreaterThan(0);
    expect(checkProcgenFile({ format: 'hero-procgen', version: 1, generator: 'nope', seed: 1 }).length).toBeGreaterThan(
      0,
    );
  });
  test('內建三個生成器', () => {
    expect(generators().map((g) => g.id)).toEqual(expect.arrayContaining(['track', 'dungeon', 'city']));
  });
});

describe('賽道', () => {
  test('同樣的種子結果一樣、不同的種子不一樣；沒有問題', () => {
    const a = generateLayout({ generator: 'track', seed: 1 });
    const b = generateLayout({ generator: 'track', seed: 1 });
    const c = generateLayout({ generator: 'track', seed: 2 });
    const la = a.layout as TrackLayout;
    expect(a.issues).toEqual([]);
    expect([...la.path.px]).toEqual([...(b.layout as TrackLayout).path.px]);
    expect(la.path.length).not.toBeCloseTo((c.layout as TrackLayout).path.length, 0);
    // 最急的彎道不小於設定（護欄不會交叉）
    expect(la.path.minRadius()).toBeGreaterThan(18 * 0.95);
  });

  test('中心線：存成 JSON 再讀回來一樣；投影、往右邊移', () => {
    const path = TrackPath.fromPoints([
      [0, 0],
      [100, 0],
      [100, 100],
      [0, 100],
    ]);
    const back = TrackPath.fromJSON(JSON.parse(JSON.stringify(path.toJSON())));
    expect(back.length).toBeCloseTo(path.length, 1);
    expect(back.road).toBe(7);
    const p = path.pointAt(30, 2);
    expect(path.project(p.x, p.z).lateral).toBeCloseTo(2, 1);
  });

  test('控制點太近、彎太急：有錯誤', () => {
    const tight = generateLayout({
      generator: 'track',
      seed: 1,
      params: {
        mode: 'manual',
        points: [
          [0, 0],
          [20, 0],
          [20, 20],
          [0, 20],
        ],
      },
    });
    expect(tight.issues.some((i) => i.level === 'error')).toBe(true);
  });
});

describe('地城', () => {
  for (const method of ['scatter', 'bsp']) {
    test(`${method}：每個房間都走得到；頭目房只有一個入口，鑰匙不用經過上鎖的門就拿得到`, () => {
      for (const seed of [1, 2, 3]) {
        const g = generateLayout({ generator: 'dungeon', seed, params: { method } });
        expect(
          g.issues.filter((i) => i.level === 'error'),
          `${method} ${seed}`,
        ).toEqual([]);
        const l = g.layout as DungeonLayout;
        expect(l.rooms.length).toBeGreaterThan(3);
        expect(l.rooms.filter((r) => r.role === 'start')).toHaveLength(1);
        expect(l.rooms.filter((r) => r.role === 'boss')).toHaveLength(1);
        expect(l.doors.filter((d) => d.locked)).toHaveLength(1);
        for (const kind of ['start', 'exit', 'key'] as const)
          expect(l.items.filter((i) => i.kind === kind)).toHaveLength(1);
        // 擺放的東西都在可以走的格子上
        const x0 = (-l.cols * l.cell) / 2;
        const z0 = (-l.rows * l.cell) / 2;
        for (const it of l.items) {
          const c = Math.floor((it.x - x0) / l.cell);
          const r = Math.floor((it.z - z0) / l.cell);
          expect(l.cells[r * l.cols + c], `${it.kind}`).not.toBe(DungeonCell.solid);
        }
      }
    });
  }

  test('烘焙：地板、牆、牆頂的網格，找路網格和可以走的格子一樣', () => {
    const bake = bakeProcgen(procgen('dungeon', { params: { cols: 40, rows: 40, rooms: 8 } }), 'test');
    const keys = bake.files.map((f) => f.path);
    for (const k of ['floor', 'walls', 'tops']) expect(keys.some((p) => p.startsWith(`procgen/test/${k}.`))).toBe(true);
    const grid = navGridFromFile(bake.settings.navGrid);
    const l = bake.generated.layout as DungeonLayout;
    let walkable = 0;
    for (let i = 0; i < l.cells.length; i++) if (l.cells[i]) walkable++;
    let gridWalkable = 0;
    for (let r = 0; r < l.rows; r++)
      for (let c = 0; c < l.cols; c++) if (grid.isWalkable(grid.cellCenter(c, r))) gridWalkable++;
    expect(gridWalkable).toBe(walkable);
    expect(bake.report.lights).toBeGreaterThan(0);
  });
});

describe('城市', () => {
  const g = generateLayout({ generator: 'city', seed: 1, params: { size: 300 } });
  const l = g.layout as CityLayout;
  test('沒有問題；建築的底面是逆時針、在地塊裡；地塊都臨路（不臨路的變公園）', () => {
    expect(g.issues).toEqual([]);
    const buildings = l.lots.filter((lot) => lot.kind === 'building');
    expect(buildings.length).toBeGreaterThan(20);
    for (const lot of buildings) {
      expect(signedArea(lot.footprint!)).toBeGreaterThan(0);
      expect(lot.height).toBeGreaterThan(0);
      expect(lot.frontage).toBe(true);
    }
  });
  test('道路圖：連通，找得到路線', () => {
    const roads = new RoadGraph(l.roads);
    const [ax, az] = roads.nodes[0];
    const [bx, bz] = roads.nodes[roads.nodes.length - 1];
    const route = roads.route(ax, az, bx, bz)!;
    expect(route.length).toBeGreaterThan(1);
    expect(route[0]).toEqual([ax, az]);
    expect(route[route.length - 1]).toEqual([bx, bz]);
    for (let i = 1; i < roads.nodes.length; i++) expect(roads.route(ax, az, ...roads.nodes[i]), `${i}`).not.toBeNull();
  });
  test('多邊形內縮', () => {
    const sq: [number, number][] = [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ];
    const inner = insetPolygon(sq, 1)!;
    expect(Math.abs(signedArea(inner))).toBeCloseTo(64, 3);
    // 縮到沒有面積：null
    expect(insetPolygon(sq, 6)).toBeNull();
  });
});

describe('烘焙與執行時生成', () => {
  test('預製物件：根實體是 procgen；網格檔名帶內容的雜湊；引用的網格檔都有輸出', () => {
    const bake = bakeProcgen(procgen('track'), 'oval');
    const prefab = bake.files.find((f) => f.path === 'prefabs/procgen/oval.xml')!;
    expect(prefab.data).toContain('由程序生成工具烘焙');
    const scene = parseSceneFile(sceneXmlToData(prefab.data as string));
    expect(scene.entities[0].id).toBe('procgen');
    const meshes = meshFilesOf(scene);
    expect(meshes.length).toBe(bake.report.meshes);
    for (const m of meshes) {
      expect(m).toMatch(/^procgen\/oval\/[\w-]+\.[0-9a-f]{8}\.mesh\.bin$/);
      const file = bake.files.find((f) => f.path === m)!;
      expect(file.data).toBeInstanceOf(Uint8Array);
    }
    expect(bake.files.some((f) => f.path === 'procgen/oval/track.json')).toBe(true);
    expect(bake.report.triangles).toBeGreaterThan(1000);
    // 同樣的設定再烘焙一次，檔案一樣
    const again = bakeProcgen(procgen('track'), 'oval');
    expect(again.files.map((f) => f.path)).toEqual(bake.files.map((f) => f.path));
  });

  test('執行時生成：網格登記在記憶體裡，dispose 後移除；種子可以換', () => {
    const file = procgen('dungeon', { params: { cols: 32, rows: 32, rooms: 6 } });
    const a = createProcgenLevel(file, { seed: 5 });
    const b = createProcgenLevel(file, { seed: 6 });
    const meshes = meshFilesOf(parseSceneFile(a.scene));
    expect(meshes.length).toBeGreaterThan(2);
    for (const m of meshes) expect(meshFileData(m)).toBeDefined();
    expect(a.seed).toBe(5);
    expect((a.layout as DungeonLayout).rooms).not.toEqual((b.layout as DungeonLayout).rooms);
    a.dispose();
    for (const m of meshes) expect(meshFileData(m)).toBeUndefined();
    b.dispose();
  });
});

// ───────── 開發伺服器：寫烘焙檔 ─────────

interface FsApi {
  mkdtemp(prefix: string): Promise<string>;
  mkdir(dir: string, o: { recursive: true }): Promise<unknown>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  readFile(path: string, enc: 'utf8'): Promise<string>;
  readdir(path: string): Promise<string[]>;
  rm(path: string, o: { recursive: true; force: true }): Promise<void>;
}
interface PluginApi {
  writeBake(
    publicDir: string,
    req: {
      meshes: string;
      files: { path: string; text?: string; base64?: string }[];
      scene?: { path: string; text: string; create?: boolean };
    },
  ): Promise<{ written: string[]; removed: string[] }>;
}
const load = <T>(id: string) => import(/* @vite-ignore */ id) as Promise<T>;

describe('寫烘焙檔（writeBake）', () => {
  let fs: FsApi;
  let plugin: PluginApi;
  let dir = '';
  beforeAll(async () => {
    fs = (await load<{ promises: FsApi }>('node:fs')).promises;
    plugin = await load<PluginApi>('../tools/procgen-files-plugin');
    const tmp = (await load<{ tmpdir(): string }>('node:os')).tmpdir();
    dir = await fs.mkdtemp(`${tmp}/procgen-test-`);
    return () => fs.rm(dir, { recursive: true, force: true });
  });

  test('寫入檔案、刪掉這次沒有的舊網格；場景只在不存在時建立', async () => {
    await fs.mkdir(`${dir}/procgen/a`, { recursive: true });
    await fs.writeFile(`${dir}/procgen/a/old.12345678.mesh.bin`, new Uint8Array([1]));
    await fs.mkdir(`${dir}/scenes`, { recursive: true });
    await fs.writeFile(`${dir}/scenes/keep.xml`, '<Scene/>');
    const r = await plugin.writeBake(dir, {
      meshes: 'procgen/a/',
      files: [
        { path: 'prefabs/procgen/a.xml', text: '<Scene/>' },
        { path: 'procgen/a/road.abcdef12.mesh.bin', base64: 'AQID' },
        { path: 'procgen/a/track.json', text: '{}' },
      ],
      scene: { path: 'scenes/keep.xml', text: 'NEW', create: true },
    });
    expect(r.written).toEqual(['prefabs/procgen/a.xml', 'procgen/a/road.abcdef12.mesh.bin', 'procgen/a/track.json']);
    expect(r.removed).toEqual(['procgen/a/old.12345678.mesh.bin']);
    expect((await fs.readdir(`${dir}/procgen/a`)).sort()).toEqual(['road.abcdef12.mesh.bin', 'track.json']);
    expect(await fs.readFile(`${dir}/scenes/keep.xml`, 'utf8')).toBe('<Scene/>');
  });

  test('不能寫到 public 外面、不能寫其他種類的檔案', async () => {
    await expect(
      plugin.writeBake(dir, { meshes: 'procgen/a/', files: [{ path: '../x.xml', text: '' }] }),
    ).rejects.toThrow();
    await expect(
      plugin.writeBake(dir, { meshes: 'procgen/a/', files: [{ path: 'a.js', text: '' }] }),
    ).rejects.toThrow();
    await expect(plugin.writeBake(dir, { meshes: '../', files: [] })).rejects.toThrow();
  });
});

// ───────── 專案裡的生成設定檔 ─────────

const projectFiles = import.meta.glob('../projects/*/public/procgen/*.procgen.json', {
  eager: true,
  import: 'default',
}) as Record<string, unknown>;

describe('專案裡的生成設定檔', () => {
  test('有 hero-racing 的兩條賽道、demo 014 的地城與城市', () => {
    const names = Object.keys(projectFiles).map((p) => p.replace(/^.*projects\//, ''));
    for (const n of [
      'hero-racing/public/procgen/classic.procgen.json',
      'hero-racing/public/procgen/valley.procgen.json',
      'official-demo-014-procgen/public/procgen/crypt.procgen.json',
      'official-demo-014-procgen/public/procgen/downtown.procgen.json',
    ])
      expect(names).toContain(n);
  });
  for (const [path, data] of Object.entries(projectFiles)) {
    test(`${path.replace(/^.*projects\//, '')}：格式正確，生成沒有錯誤`, () => {
      expect(checkProcgenFile(data)).toEqual([]);
      const f = parseProcgenFile(data);
      const g = generateLayout({ generator: f.generator, seed: f.seed, params: f.params });
      expect(g.issues.filter((i) => i.level === 'error')).toEqual([]);
    });
  }
});

describe('style 的材質檔', () => {
  const cases: [string, Record<string, unknown>, Record<string, string>][] = [
    [
      'track',
      { ground: true, gantry: true },
      {
        roadMaterial: 'road',
        grassMaterial: 'shoulder',
        groundMaterial: 'ground',
        curbMaterial: 'curb',
        wallMaterial: 'walls',
        gantryMaterial: 'gantry-beam',
      },
    ],
    [
      'dungeon',
      { doors: 1, lockBoss: false },
      { floorMaterial: 'floor', wallMaterial: 'walls', topMaterial: 'wall-tops', doorMaterial: 'door-1' },
    ],
    [
      'city',
      {},
      {
        roadMaterial: 'asphalt',
        groundMaterial: 'outskirts',
        sidewalkMaterial: 'sidewalks-',
        lotMaterial: 'ground-',
        buildingMaterial: 'buildings-',
        windowMaterial: 'windows-',
      },
    ],
  ];
  test.each(cases)('%s：選了的部分引用材質檔，貼圖要用的座標也有', (generator, params, map) => {
    const plain = createProcgenLevel(procgen(generator, { params }));
    const all = Object.fromEntries(Object.keys(map).map((k) => [k, `materials/${k}.material.json`]));
    const level = createProcgenLevel(procgen(generator, { params, style: all }));
    expect(level.scene.entities.length).toBe(plain.scene.entities.length);
    for (const [key, id] of Object.entries(map)) {
      const e = level.scene.entities.find((x) => x.id === id || (id.endsWith('-') && x.id.startsWith(id)))!;
      const mr = e?.components?.MeshRenderer as { material: unknown; geometry: { mesh?: string } };
      expect(mr?.material, key).toEqual({ material: `materials/${key}.material.json` });
      if (mr.geometry.mesh) expect(meshFileData(mr.geometry.mesh)?.uvs?.length, key).toBeGreaterThan(0);
    }
    expect(JSON.stringify(plain.scene)).not.toContain('.material.json');
    expect(checkProcgenFile(procgen(generator, { style: all })).filter((i) => i.path.startsWith('style'))).toEqual([]);
  });

  test('烘焙的預製物件存網址（之後改材質檔不用重新烘焙）', () => {
    const baked = bakeProcgen(procgen('track', { style: { roadMaterial: 'materials/asphalt.material.json' } }), 'x');
    expect(String(baked.files[0].data)).toContain('material="materials/asphalt.material.json"');
  });
});
