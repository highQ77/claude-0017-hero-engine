/**
 * 烘焙（寫成檔案）與執行時生成。
 *
 *   烘焙：bakeProcgen(設定檔, 名稱) → 預製物件（生成的實體）＋ .mesh.bin ＋ 資料檔（track.json、roads.json…）；
 *         編輯器把這些檔案交給開發伺服器寫進 public。遊戲載入預製物件就好，不用生成的程式。
 *   執行時：loadProcgen(網址, { seed }) → 在遊戲裡直接生成（例如地城每次不一樣），網格登記在記憶體裡。
 *
 *   地形：生成器有 terrain 參數時，呼叫的人先載入地形、用 ground 傳進來（見 ground.ts）。生成器要地形讓路時，
 *         烘焙結果有 ground（整平的要求）：編輯器另外寫一份讓路後的地形（<網格資料夾>/terrain.terrain.json），
 *         預製物件裡的 Terrain 實體引用它；原本的地形檔案不會改。
 */
import { loadMaterialFile, materialFilesOf } from '../render/materialFile';
import { encodeMeshFile, forgetMeshFile, registerMeshData } from '../render/meshFile';
import type { MeshData } from '../render/meshFile';
import type { SceneFileData, SceneFileEntity } from '../scene/SceneFile';
import { stringifySceneXml } from '../scene/SceneXml';
import { type GeneratedLayout, type ProcgenBuild, type ProcgenIssue, contextOf, generateLayout } from './generator';
import type { GroundEdit, ProcgenGround } from './ground';
import { resolveParams } from './params';
import { type ProcgenFile, parseProcgenFile, procgenOutput } from './procgenFile';

/** 烘焙出來的一個檔案 */
export interface BakedFile {
  /** 相對於 public 的路徑 */
  path: string;
  /** 內容（文字或二進位） */
  data: string | Uint8Array;
}

/** 烘焙的報告 */
export interface ProcgenReport {
  /** 實體數 */
  entities: number;
  /** 網格數（大約是繪製次數） */
  meshes: number;
  /** 三角形數 */
  triangles: number;
  /** 頂點數 */
  vertices: number;
  /** 碰撞體數 */
  colliders: number;
  /** 燈數 */
  lights: number;
  /** 預製物件引用數 */
  prefabs: number;
  /** 檔案的總大小（位元組） */
  bytes: number;
  /** 生成＋建造花了多久（毫秒） */
  ms: number;
}

/** 烘焙的結果 */
export interface ProcgenBakeResult {
  /** 預製物件（生成的實體，網格已經換成檔案的網址） */
  prefab: SceneFileData;
  /** 要寫的檔案（預製物件、網格、資料） */
  files: BakedFile[];
  /** 場景設定（例如 navGrid）：寫進 output.scene */
  settings: Record<string, unknown>;
  /** 生成的問題 */
  issues: ProcgenIssue[];
  /** 報告 */
  report: ProcgenReport;
  /** 配置（編輯器用） */
  generated: GeneratedLayout;
  /** 地形要讓路：整平的要求（編輯器依它寫出 groundOut 的地形；沒有時 undefined） */
  ground?: GroundEdit;
  /** 讓路後的地形要寫到哪裡（預製物件的 Terrain 實體引用它） */
  groundOut?: string;
}

/** FNV-1a（檔名用的短雜湊） */
function hash(bytes: Uint8Array): string {
  let h = 2166136261;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** 生成＋建造（給烘焙與執行時共用） */
function run(
  file: ProcgenFile,
  seed?: number | string,
  ground?: ProcgenGround,
): { generated: GeneratedLayout; build: ProcgenBuild; ms: number } {
  const t0 = now();
  const generated = generateLayout({
    generator: file.generator,
    seed: seed ?? file.seed,
    params: file.params,
    pins: file.pins,
    ground,
  });
  const style = resolveParams(generated.generator.style, file.style);
  const build = generated.generator.build(generated.layout, generated.params, style, contextOf({ ground }));
  return { generated, build, ms: now() - t0 };
}

/** 實體裡的 { mesh: '@名稱' } 換成網址；最上層的實體接到根節點底下 */
function finishEntities(
  build: ProcgenBuild,
  rootName: string,
  layer: string | undefined,
  urlOf: (key: string) => string,
): SceneFileEntity[] {
  const root: SceneFileEntity = { id: 'procgen', name: rootName, components: { Transform: {} } };
  const out: SceneFileEntity[] = [root];
  for (const e of build.entities) {
    const copy: SceneFileEntity = { ...e, ...(e.parent === undefined ? { parent: 'procgen' } : {}) };
    const mr = e.components?.MeshRenderer as { geometry?: { mesh?: unknown } } | undefined;
    const mesh = mr?.geometry?.mesh;
    if (typeof mesh === 'string' && mesh.startsWith('@')) {
      const key = mesh.slice(1);
      if (!(key in build.meshes)) throw new Error(`實體「${e.id}」引用了沒有的網格 ${key}`);
      copy.components = { ...e.components, MeshRenderer: { ...mr, geometry: { ...mr!.geometry, mesh: urlOf(key) } } };
    }
    const collider = copy.components?.Collider as Record<string, unknown> | undefined;
    if (layer && collider && !collider.layer)
      copy.components = { ...copy.components, Collider: { ...collider, layer } };
    out.push(copy);
  }
  return out;
}

/** 統計 */
function count(
  entities: readonly SceneFileEntity[],
  meshes: Record<string, MeshData>,
): Omit<ProcgenReport, 'bytes' | 'ms'> {
  let triangles = 0;
  let vertices = 0;
  for (const m of Object.values(meshes)) {
    vertices += m.vertices.length / 3;
    triangles += (m.indices?.length ?? m.vertices.length / 3) / 3;
  }
  const has = (c: string) => entities.filter((e) => e.components && c in e.components).length;
  return {
    entities: entities.length,
    meshes: Object.keys(meshes).length,
    triangles,
    vertices,
    colliders: has('Collider'),
    lights: has('Light'),
    prefabs: entities.filter((e) => e.prefab).length,
  };
}

/** 加在預製物件檔開頭的說明 */
const NOTICE = '由程序生成工具烘焙（public/procgen/%s.procgen.json），重新烘焙會覆蓋：要改請改生成設定，或在場景裡覆寫';

/** bakeProcgen 的設定 */
export interface ProcgenBakeOptions {
  /** 地形的高度（生成設定有 terrain 參數時，先載入地形再給） */
  ground?: ProcgenGround;
}

/** 讓路後的地形寫在網格資料夾的這個名稱 */
export const PROCGEN_TERRAIN_NAME = 'terrain.terrain.json';

/**
 * 烘焙：產生要寫的檔案（不寫檔；編輯器交給開發伺服器寫）。
 * 結果有 ground 時，讓路後的地形（groundOut 與旁邊的圖）要另外寫（地形的讀寫在 terrain 模組，見編輯器）
 * @param input 生成設定檔
 * @param name 檔名（不含 .procgen.json）：決定預設的輸出位置
 * @param options 地形的高度
 */
export function bakeProcgen(input: ProcgenFile, name: string, options: ProcgenBakeOptions = {}): ProcgenBakeResult {
  const file = parseProcgenFile(input);
  const out = procgenOutput(file, name);
  const { generated, build, ms } = run(file, undefined, options.ground);
  const files: BakedFile[] = [];
  const urls = new Map<string, string>();
  for (const [key, mesh] of Object.entries(build.meshes)) {
    const bytes = encodeMeshFile(mesh);
    // 檔名帶內容的雜湊：內容一樣檔名就一樣；改了就是新檔名（不會讀到快取裡的舊網格）
    const path = `${out.meshes}${key}.${hash(bytes)}.mesh.bin`;
    urls.set(key, path);
    files.push({ path, data: bytes });
  }
  for (const [key, value] of Object.entries(build.data ?? {}))
    files.push({ path: `${out.meshes}${key}.json`, data: `${JSON.stringify(value)}\n` });
  const entities = finishEntities(build, file.name ?? name, file.layer, (key) => urls.get(key)!);
  const groundOut = build.ground ? `${out.meshes}${PROCGEN_TERRAIN_NAME}` : undefined;
  if (build.ground && groundOut) entities.splice(1, 0, terrainEntity(build.ground, groundOut));
  const prefab: SceneFileData = { format: 'hero-scene', version: 1, entities };
  const text = out.prefab.endsWith('.json')
    ? `${JSON.stringify(prefab, null, 2)}\n`
    : stringifySceneXml(prefab).replace(/^(<Scene[^>]*>)/m, `$1\n  <!-- ${NOTICE.replace('%s', name)} -->`);
  files.unshift({ path: out.prefab, data: text });
  const bytes = files.reduce(
    (sum, f) => sum + (typeof f.data === 'string' ? new TextEncoder().encode(f.data).length : f.data.length),
    0,
  );
  return {
    prefab,
    files,
    settings: build.settings ?? {},
    issues: generated.issues,
    report: { ...count(entities, build.meshes), bytes, ms },
    generated,
    ...(build.ground ? { ground: build.ground, groundOut } : {}),
  };
}

/** 讓路後的地形的實體（放在生成的內容底下，位置是整平要求的 offset） */
function terrainEntity(edit: GroundEdit, src: string): SceneFileEntity {
  const r = (v: number) => Math.round(v * 1000) / 1000;
  return {
    id: 'terrain',
    name: '地形（讓路後）',
    parent: 'procgen',
    components: {
      Transform: { position: edit.offset.map(r) },
      Terrain: { src },
    },
  };
}

/**
 * 第一次烘焙時建立的場景：引用生成的預製物件，加上攝影機、太陽、天空光
 * @param prefabPath 預製物件的路徑
 * @param bounds 範圍 [minX, minZ, maxX, maxZ]（決定攝影機的位置）
 * @param settings 場景設定（例如 navGrid）
 */
export function procgenStarterScene(
  prefabPath: string,
  bounds: readonly [number, number, number, number],
  settings: Record<string, unknown> = {},
): SceneFileData {
  const [x0, z0, x1, z1] = bounds;
  const cx = Math.round((x0 + x1) / 2);
  const cz = Math.round((z0 + z1) / 2);
  const size = Math.max(x1 - x0, z1 - z0);
  const height = Math.round(Math.max(10, size * 0.55));
  const shadowArea = Math.min(400, Math.round(size * 0.6));
  return {
    format: 'hero-scene',
    version: 1,
    ...(Object.keys(settings).length ? { settings } : {}),
    entities: [
      {
        id: 'camera',
        name: '攝影機',
        components: {
          Transform: { position: [cx, height, Math.round(cz + height * 0.75)], rotation: [-53, 0, 0] },
          Camera: { fov: 55, near: 0.1, far: Math.round(size * 4 + 200) },
        },
      },
      {
        id: 'sun',
        name: '太陽',
        components: {
          Transform: { position: [cx + 60, 100, cz + 40], rotation: [-60, 35, 0] },
          Light: { intensity: 2.2, color: '#fff3e0', castShadow: true, shadowArea },
        },
      },
      {
        id: 'sky',
        name: '天空光',
        components: {
          Transform: {},
          Light: { kind: 'hemisphere', intensity: 0.8, color: '#dbe9ff', groundColor: '#5b5040' },
        },
      },
      { id: 'level', name: '生成的內容', prefab: prefabPath, components: { Transform: {} } },
    ],
  };
}

/** 執行時生成的關卡 */
export interface ProcgenLevel {
  /** 用的種子 */
  seed: number | string;
  /** 配置（房間、賽道、道路…；依生成器不同） */
  layout: unknown;
  /** 用到的參數（補上預設值） */
  params: Record<string, unknown>;
  /** 生成的問題 */
  issues: ProcgenIssue[];
  /** 生成的實體（spawnSceneFile(world, level.scene) 建立；網格已經登記在記憶體裡） */
  scene: SceneFileData;
  /** 其他資料（track、roads、dungeon…） */
  data: Record<string, unknown>;
  /** 場景設定（例如 navGrid：navGridFromFile(level.settings.navGrid)） */
  settings: Record<string, unknown>;
  /** 地形要讓路：整平的要求（用 applyGroundEdit 套到地形的高度圖；地形實體放在 ground.offset） */
  ground?: GroundEdit;
  /** 生成＋建造花了多久（毫秒） */
  ms: number;
  /** 不用了：從記憶體移除網格（實體要自己先銷毀） */
  dispose(): void;
}

/** createProcgenLevel 的設定 */
export interface ProcgenLevelOptions {
  /** 種子（省略時用檔案裡的；每次不一樣可以給 Date.now()） */
  seed?: number | string;
  /** 覆蓋一部分參數 */
  params?: Record<string, unknown>;
  /** 地形的高度（生成設定有 terrain 參數時，先載入地形再給；見 groundFromHeights） */
  ground?: ProcgenGround;
}

let levelCount = 0;

/**
 * 執行時生成（同步；地城 64 × 64 格大約 10 毫秒）
 * @param input 生成設定檔
 * @param options 種子、覆蓋的參數
 */
export function createProcgenLevel(input: ProcgenFile, options: ProcgenLevelOptions = {}): ProcgenLevel {
  const file = parseProcgenFile(input);
  if (options.params) file.params = { ...file.params, ...options.params };
  const seed = options.seed ?? file.seed;
  const { generated, build, ms } = run(file, seed, options.ground);
  const prefix = `procgen:${file.generator}#${++levelCount}/`;
  for (const [key, mesh] of Object.entries(build.meshes)) registerMeshData(prefix + key, mesh);
  const entities = finishEntities(build, file.name ?? file.generator, file.layer, (key) => prefix + key);
  return {
    seed,
    layout: generated.layout,
    params: generated.params,
    issues: generated.issues,
    scene: { format: 'hero-scene', version: 1, entities },
    data: build.data ?? {},
    settings: build.settings ?? {},
    ...(build.ground ? { ground: build.ground } : {}),
    ms,
    dispose: () => forgetMeshFile(prefix),
  };
}

/**
 * 下載生成設定檔並在執行時生成（style 選的材質檔也先下載）
 * @param url 網址，例如 'procgen/crypt.procgen.json'
 * @param options 種子、覆蓋的參數
 */
export async function loadProcgen(url: string, options: ProcgenLevelOptions = {}): Promise<ProcgenLevel> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`下載生成設定檔 ${url} 失敗（${r.status}）`);
  const level = createProcgenLevel(parseProcgenFile(await r.json()), options);
  // 讀不到的材質檔顯示成洋紅色，不影響生成
  await Promise.all(materialFilesOf(level.scene).map((u) => loadMaterialFile(u).catch(() => {})));
  return level;
}
