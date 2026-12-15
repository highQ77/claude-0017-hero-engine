/**
 * 很大的地圖：切成一塊一塊的地形（tile），走到附近才載入、走遠了就卸載。
 *
 *   <名稱>.tiles.json   清單：每一塊的檔案與中心位置（地形編輯器的「切成區塊」產生）
 *   <名稱>_<i>_<j>.terrain.json ＋ 旁邊的 PNG   每一塊都是一般的地形檔案
 *
 * 用法：
 *   world.spawn(Transform, TerrainStreamer.with({ src: 'terrain/world.tiles.json', loadDistance: 400 }));
 * 每一塊是一個有 Terrain 的實體（Transform 放在區塊的中心），所以 terrainGroundAt、StickToTerrain、物理都照常用。
 * 區塊的邊共用同一排格點，接縫的高度一樣。
 */
import { lakeCellSize, lakeContains, lakeQuads, resampleLakeMask } from './lakes';
import * as THREE from 'three';
import type { Entity, World } from '../ecs';
import { defineComponent } from '../ecs/Component';
import { RenderKey } from '../render/keys';
import { type ComponentCodec, plainCodec } from '../scene/SceneFile';
import { Transform } from '../scene';
import { ChannelMap } from './brushes';
import { Heightmap } from './heightmap';
import { Terrain } from './Terrain';
import type { TerrainData } from './terrainData';
import type {
  TerrainDecalDef,
  TerrainEdges,
  TerrainFile,
  TerrainLakeDef,
  TerrainPathDef,
  TerrainPropDef,
} from './terrainFile';
import { riverSurface } from './paths';
import { bridgeDeck, hasRoadObject, roadLine } from './roads';
import { type TerrainTileDef, type TerrainTiles, parseTerrainTiles } from './tilesFile';

export { parseTerrainTiles, stringifyTerrainTiles } from './tilesFile';
export type { TerrainTileDef, TerrainTiles } from './tilesFile';

/** 一塊切出來的地形 */
export interface TerrainTilePiece {
  /** 第幾欄（x 方向，0 起算） */
  i: number;
  /** 第幾列（z 方向，0 起算） */
  j: number;
  /** 中心的 x（公尺，相對於原本地形的中心） */
  x: number;
  /** 中心的 z（公尺） */
  z: number;
  /** 這一塊的地形資料 */
  data: TerrainData;
}

/**
 * 把一塊地形切成 n × n 塊（相鄰的區塊共用邊上的格點）。高度圖每邊的格數（cols − 1）要能被 n 整除。
 * 植被一棵一棵擺放的位置換成區塊的座標。路已經畫進高度與貼圖（清單裡沒有路）；
 * 河的水面：經過這一塊的河都留著（座標換成區塊的），只畫這一塊裡的那一段（clip），水面高度用整張地圖算好（surface），接得上。
 * 每一塊記下相鄰區塊邊上的高度（edges），接縫的光影接得上
 * @param data 地形
 * @param n 每邊切成幾塊
 * @param ground 算河的水面、橋面用的地面高度（地形的區域座標；不給時用 data 的高度圖。
 *   只合起來大地圖的一部分時，給一個也讀得到外面區塊的，河、橋的高度和整張地圖算的一樣）
 */
export function splitTerrainData(data: TerrainData, n: number, ground?: Pick<Heightmap, 'sample'>): TerrainTilePiece[] {
  const hm = data.heights;
  if (!Number.isInteger(n) || n < 1) throw new Error('要切成 1 塊以上');
  if ((hm.cols - 1) % n || (hm.rows - 1) % n)
    throw new Error(`格點數 ${hm.cols}×${hm.rows} 不能平均切成 ${n}×${n} 塊（每邊的格數要能被 ${n} 整除）`);
  const sc = (hm.cols - 1) / n;
  // 河的水面高度：用整張地圖算（每一塊各自算會在接縫差一截）
  // 路面、橋、隧道口也一樣（橋面的高度用整張地圖算）
  const rivers = (data.file.paths ?? [])
    .filter((p) => (p.kind === 'river' && p.points.length >= 2) || hasRoadObject(p))
    .map((p) => ({
      path: p,
      surface: (p.kind === 'river'
        ? riverSurface(p, ground ?? hm)
        : p.bridge
          ? bridgeDeck(ground ?? hm, roadLine(p))
          : null
      )?.map((v) => Math.round(v * 1000) / 1000),
    }));
  const round = (v: number) => Math.round(v * 1000) / 1000;
  const sr = (hm.rows - 1) / n;
  const tw = hm.sizeX / n;
  const th = hm.sizeZ / n;
  const out: TerrainTilePiece[] = [];
  const sliceMap = (m: ChannelMap | null | undefined, c0: number, r0: number) => {
    if (!m) return null;
    if (m.width !== hm.cols || m.height !== hm.rows) throw new Error('貼圖、植被的圖要和高度圖一樣大');
    const out = new ChannelMap(sc + 1, sr + 1, tw, th);
    for (let r = 0; r <= sr; r++)
      out.data.set(
        m.data.subarray(((r0 + r) * hm.cols + c0) * 4, ((r0 + r) * hm.cols + c0 + sc + 1) * 4),
        r * (sc + 1) * 4,
      );
    return out;
  };
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) {
      const c0 = i * sc;
      const r0 = j * sr;
      const heights = new Heightmap(sc + 1, sr + 1, tw, th);
      for (let r = 0; r <= sr; r++)
        heights.data.set(hm.data.subarray((r0 + r) * hm.cols + c0, (r0 + r) * hm.cols + c0 + sc + 1), r * (sc + 1));
      const cx = -hm.sizeX / 2 + (i + 0.5) * tw;
      const cz = -hm.sizeZ / 2 + (j + 0.5) * th;
      const file: TerrainFile = structuredClone(data.file);
      file.size = [tw, th];
      delete file.paths;
      delete file.edges;
      // 經過這一塊的河（控制點的範圍加上河寬）
      const x0 = cx - tw / 2;
      const z0 = cz - th / 2;
      const paths: TerrainPathDef[] = [];
      for (const { path, surface } of rivers) {
        const pad = path.width + (path.falloff ?? path.width / 2) + 4;
        const xs = path.points.map((q) => q[0]);
        const zs = path.points.map((q) => q[1]);
        if (Math.max(...xs) + pad < x0 || Math.min(...xs) - pad > x0 + tw) continue;
        if (Math.max(...zs) + pad < z0 || Math.min(...zs) - pad > z0 + th) continue;
        const piece: TerrainPathDef = {
          ...structuredClone(path),
          points: path.points.map(([x, z]) => [x - cx, z - cz] as [number, number]),
          clip: [-tw / 2, -th / 2, tw / 2, th / 2],
        };
        if (surface) piece.surface = surface;
        paths.push(piece);
      }
      if (paths.length) file.paths = paths;
      // 湖：和這一塊重疊的部分（座標換成區塊的）
      const lakes = (data.file.lakes ?? []).flatMap((l) => {
        const r: [number, number, number, number] = [
          Math.max(l.rect[0], x0) - cx,
          Math.max(l.rect[1], z0) - cz,
          Math.min(l.rect[2], x0 + tw) - cx,
          Math.min(l.rect[3], z0 + th) - cz,
        ];
        if (!(r[0] < r[2] && r[1] < r[3])) return [];
        const piece: TerrainLakeDef = { ...structuredClone(l), rect: r };
        const cell = lakeCellSize(l);
        if (cell) {
          // 有形狀的湖：裁出這一塊的 mask（同樣的格子大小）
          const g = resampleLakeMask([r[0] + cx, r[1] + cz, r[2] + cx, r[3] + cz], cell, (x, z) =>
            lakeContains(l, x, z),
          );
          piece.mask = g.mask;
          if (!lakeQuads(piece).length) return [];
        }
        return [piece];
      });
      delete file.lakes;
      if (lakes.length) file.lakes = lakes;
      // 模型：中心在這一塊裡的
      // 最後一欄、一列包含最外面的邊
      const inTile = (x: number, z: number) =>
        x >= x0 &&
        (x < x0 + tw || (i === n - 1 && x <= x0 + tw)) &&
        z >= z0 &&
        (z < z0 + th || (j === n - 1 && z <= z0 + th));
      const props = (data.file.props ?? [])
        .filter((p) => inTile(p.x, p.z))
        .map((p) => ({ ...structuredClone(p), x: p.x - cx, z: p.z - cz }));
      delete file.props;
      if (props.length) file.props = props;
      // 貼花：中心在這一塊裡的
      const decals = (data.file.decals ?? [])
        .filter((p) => inTile(p.x, p.z))
        .map((p) => ({ ...structuredClone(p), x: p.x - cx, z: p.z - cz }));
      delete file.decals;
      if (decals.length) file.decals = decals;
      // 相鄰區塊邊上外面一格的高度
      const edges: TerrainEdges = {};
      const c1 = c0 + sc;
      const r1 = r0 + sr;
      if (i > 0) edges.left = Array.from({ length: sr + 1 }, (_, r) => round(hm.at(c0 - 1, r0 + r)));
      if (i < n - 1) edges.right = Array.from({ length: sr + 1 }, (_, r) => round(hm.at(c1 + 1, r0 + r)));
      if (j > 0) edges.top = Array.from({ length: sc + 1 }, (_, c) => round(hm.at(c0 + c, r0 - 1)));
      if (j < n - 1) edges.bottom = Array.from({ length: sc + 1 }, (_, c) => round(hm.at(c0 + c, r1 + 1)));
      if (Object.keys(edges).length) file.edges = edges;
      for (const f of file.foliage) {
        if (!f.placed) continue;
        const inside = f.placed
          .filter(([x, z]) => x >= cx - tw / 2 && x < cx + tw / 2 && z >= cz - th / 2 && z < cz + th / 2)
          .map(([x, z, a, s]) => [x - cx, z - cz, a, s] as [number, number, number, number]);
        if (inside.length) f.placed = inside;
        else delete f.placed;
      }
      if (file.water) file.water = { ...file.water };
      const holes = sliceMap(data.holes, c0, r0);
      if (holes && !holes.data.some((v, k) => k % 4 === 0 && v >= 128)) delete file.holes;
      out.push({
        i,
        j,
        x: cx,
        z: cz,
        data: {
          file,
          heights,
          splat: sliceMap(data.splat, c0, r0)!,
          splat2: sliceMap(data.splat2, c0, r0),
          foliage: sliceMap(data.foliage, c0, r0),
          foliage2: sliceMap(data.foliage2, c0, r0),
          holes: file.holes ? holes : null,
        },
      });
    }
  return out;
}

/**
 * 把切開的區塊合回一整塊（splitTerrainData 的反向；編輯器打開很大的地圖用）。
 * 區塊要排成完整的 n × n、每塊一樣大、相鄰的共用邊上的格點。
 * 擺放的植被、河換回整張地圖的座標（同一條河只留一份，拿掉 clip、surface），邊外面一格的高度拿掉
 * @param pieces 每一塊：中心（x、z，世界座標）與地形資料
 * @returns 合起來的地形、每邊幾塊、整張地圖的中心（世界座標）
 */
export function mergeTerrainTiles(pieces: { x: number; z: number; data: TerrainData }[]): {
  data: TerrainData;
  n: number;
  center: [number, number];
} {
  if (!pieces.length) throw new Error('沒有區塊');
  const xs = [...new Set(pieces.map((p) => p.x))].sort((a, b) => a - b);
  const zs = [...new Set(pieces.map((p) => p.z))].sort((a, b) => a - b);
  const n = xs.length;
  if (zs.length !== n || pieces.length !== n * n)
    throw new Error(`區塊要排成完整的 N×N（現在是 ${xs.length}×${zs.length}，${pieces.length} 塊）`);
  const first = pieces[0].data;
  const sc = first.heights.cols - 1;
  const sr = first.heights.rows - 1;
  const [tw, th] = first.file.size;
  for (const p of pieces) {
    const h = p.data.heights;
    if (h.cols - 1 !== sc || h.rows - 1 !== sr || p.data.file.size[0] !== tw || p.data.file.size[1] !== th)
      throw new Error('每一塊的大小、格點數要一樣');
  }
  for (let k = 1; k < n; k++)
    if (Math.abs(xs[k] - xs[k - 1] - tw) > 1e-3 || Math.abs(zs[k] - zs[k - 1] - th) > 1e-3)
      throw new Error('區塊之間的距離要剛好是一塊的大小');
  const cols = n * sc + 1;
  const rows = n * sr + 1;
  const sizeX = tw * n;
  const sizeZ = th * n;
  const center: [number, number] = [(xs[0] + xs[n - 1]) / 2, (zs[0] + zs[n - 1]) / 2];
  const heights = new Heightmap(cols, rows, sizeX, sizeZ);
  const any = (key: 'splat2' | 'foliage' | 'foliage2' | 'holes') => pieces.some((p) => p.data[key]);
  const mk = () => new ChannelMap(cols, rows, sizeX, sizeZ);
  const maps = {
    splat: mk(),
    splat2: any('splat2') ? mk() : null,
    foliage: any('foliage') ? mk() : null,
    foliage2: any('foliage2') ? mk() : null,
    holes: any('holes') ? mk() : null,
  };
  const file: TerrainFile = structuredClone(first.file);
  file.size = [sizeX, sizeZ];
  delete file.edges;
  delete file.paths;
  delete file.lakes;
  delete file.props;
  delete file.decals;
  const decals: TerrainDecalDef[] = [];
  const lakes = new Map<string, TerrainLakeDef>();
  /** 同一個名字的湖的每一塊（整張的座標；有形狀時合成一個 mask） */
  const lakePieces = new Map<string, TerrainLakeDef[]>();
  const props: TerrainPropDef[] = [];
  let lo = Number.POSITIVE_INFINITY;
  let hi = Number.NEGATIVE_INFINITY;
  const placed: [number, number, number, number][][] = file.foliage.map(() => []);
  const rivers = new Map<string, TerrainPathDef>();
  for (const p of pieces) {
    const i = xs.indexOf(p.x);
    const j = zs.indexOf(p.z);
    const c0 = i * sc;
    const r0 = j * sr;
    const h = p.data.heights;
    for (let r = 0; r <= sr; r++)
      heights.data.set(h.data.subarray(r * (sc + 1), (r + 1) * (sc + 1)), (r0 + r) * cols + c0);
    for (const key of ['splat', 'splat2', 'foliage', 'foliage2', 'holes'] as const) {
      const dst = maps[key];
      const src = p.data[key];
      if (!dst) continue;
      if (!src) {
        // 這一塊沒有這張圖：貼圖混合用第一層，其他是 0
        if (key === 'splat') throw new Error('區塊沒有貼圖混合');
        continue;
      }
      if (src.width !== sc + 1 || src.height !== sr + 1) throw new Error('貼圖、植被的圖要和高度圖一樣大');
      for (let r = 0; r <= sr; r++)
        dst.data.set(src.data.subarray(r * (sc + 1) * 4, (r + 1) * (sc + 1) * 4), ((r0 + r) * cols + c0) * 4);
    }
    lo = Math.min(lo, p.data.file.height[0]);
    hi = Math.max(hi, p.data.file.height[1]);
    // 區塊的座標 → 整張地圖的座標
    const ox = p.x - center[0];
    const oz = p.z - center[1];
    p.data.file.foliage.forEach((f, k) => {
      for (const [x, z, a, sc2] of f.placed ?? []) placed[k]?.push([x + ox, z + oz, a, sc2]);
    });
    // 湖：同一個名字的合回一塊（範圍合起來）
    for (const l of p.data.file.lakes ?? []) {
      const r: [number, number, number, number] = [l.rect[0] + ox, l.rect[1] + oz, l.rect[2] + ox, l.rect[3] + oz];
      const had = lakes.get(l.name);
      if (had)
        had.rect = [
          Math.min(had.rect[0], r[0]),
          Math.min(had.rect[1], r[1]),
          Math.max(had.rect[2], r[2]),
          Math.max(had.rect[3], r[3]),
        ];
      else lakes.set(l.name, { ...structuredClone(l), rect: r });
      const list = lakePieces.get(l.name) ?? [];
      list.push({ ...l, rect: r });
      lakePieces.set(l.name, list);
    }
    for (const m of p.data.file.props ?? []) props.push({ ...structuredClone(m), x: m.x + ox, z: m.z + oz });
    for (const m of p.data.file.decals ?? []) decals.push({ ...structuredClone(m), x: m.x + ox, z: m.z + oz });
    for (const path of p.data.file.paths ?? []) {
      const key = `${path.kind}:${path.name}`;
      if (rivers.has(key)) continue;
      const copy = structuredClone(path);
      delete copy.clip;
      delete copy.surface;
      copy.points = path.points.map(([x, z]) => [x + ox, z + oz] as [number, number]);
      rivers.set(key, copy);
    }
  }
  file.height = [lo, hi];
  file.foliage.forEach((f, k) => {
    if (placed[k].length) f.placed = placed[k];
    else delete f.placed;
  });
  if (rivers.size) file.paths = [...rivers.values()];
  for (const [name, lake] of lakes) {
    const pieces = lakePieces.get(name) ?? [];
    const cells = pieces.map(lakeCellSize).filter((c): c is [number, number] => !!c);
    if (!cells.length) continue;
    const cell: [number, number] = [Math.min(...cells.map((c) => c[0])), Math.min(...cells.map((c) => c[1]))];
    lake.mask = resampleLakeMask(lake.rect, cell, (x, z) => pieces.some((p) => lakeContains(p, x, z))).mask;
  }
  if (lakes.size) file.lakes = [...lakes.values()];
  if (props.length) file.props = props;
  if (decals.length) file.decals = decals;
  if (maps.holes) file.holes = true;
  else delete file.holes;
  return { data: { file, heights, ...maps }, n, center };
}

/** 串流的狀態 */
export type TerrainStreamerStatus = 'idle' | 'loading' | 'ready' | 'error';

/** TerrainStreamer 元件的資料 */
export interface TerrainStreamerData {
  /** 區塊清單的網址（例如 'terrain/world.tiles.json'） */
  src: string;
  /** 區塊的邊離攝影機多近時載入（公尺） */
  loadDistance: number;
  /** 多遠時卸載（公尺；要比 loadDistance 大，避免在邊界來回載入） */
  unloadDistance: number;
  /** 以下由系統填寫：讀清單的狀態 */
  status: TerrainStreamerStatus;
  /** 清單載入失敗時的錯誤 */
  error: Error | null;
  /** 目前載入的區塊（檔名 → 實體） */
  loaded: Map<string, Entity>;
}

/** 很大的地圖：依攝影機的位置載入、卸載區塊（TerrainPlugin 的系統處理） */
export const TerrainStreamer = defineComponent<TerrainStreamerData>('TerrainStreamer', () => ({
  src: '',
  loadDistance: 300,
  unloadDistance: 450,
  status: 'idle',
  error: null,
  loaded: new Map(),
}));

/** TerrainStreamer 的場景檔存讀規則（狀態不存） */
export const terrainStreamerCodec: ComponentCodec<TerrainStreamerData> = plainCodec(TerrainStreamer, {
  skip: ['status', 'error', 'loaded'],
});

/** 區塊的邊到 (x, z) 的距離（在區塊裡是 0） */
export function tileDistance(tile: TerrainTileDef, size: [number, number], x: number, z: number): number {
  const dx = Math.max(0, Math.abs(x - tile.x) - size[0] / 2);
  const dz = Math.max(0, Math.abs(z - tile.z) - size[1] / 2);
  return Math.hypot(dx, dz);
}

/**
 * 要載入、要卸載哪些區塊
 * @param tiles 清單
 * @param loaded 目前載入的（檔名）
 * @param x 攝影機的位置（相對於串流實體）
 * @param z 攝影機的位置
 * @param load 載入距離
 * @param unload 卸載距離
 */
export function planTiles(
  tiles: TerrainTiles,
  loaded: ReadonlySet<string>,
  x: number,
  z: number,
  load: number,
  unload: number,
): { load: TerrainTileDef[]; unload: string[] } {
  const toLoad: TerrainTileDef[] = [];
  const toUnload: string[] = [];
  for (const t of tiles.tiles) {
    const d = tileDistance(t, tiles.tileSize, x, z);
    if (!loaded.has(t.file) && d <= load) toLoad.push(t);
    else if (loaded.has(t.file) && d > Math.max(load, unload)) toUnload.push(t.file);
  }
  // 近的先載
  toLoad.sort((a, b) => tileDistance(a, tiles.tileSize, x, z) - tileDistance(b, tiles.tileSize, x, z));
  return { load: toLoad, unload: toUnload };
}

/** 每個串流實體的清單（載入中是 Promise） */
const manifests = new WeakMap<TerrainStreamerData, { src: string; tiles: TerrainTiles | null }>();
const _cam = new THREE.Vector3();
/** 每個世界上一幀還在的串流（找出被移除的） */
const activeByWorld = new WeakMap<World, Set<TerrainStreamerData>>();

/**
 * 每幀：依攝影機的位置載入、卸載區塊（TerrainPlugin 呼叫）
 * @param world ECS 世界
 * @param fetchFn 抓檔案的函式（測試可以換掉）
 */
export function streamTerrain(
  world: World,
  fetchFn: (url: string) => Promise<Response> = (u) => fetch(u, { cache: 'no-store' }),
): void {
  const cam = world.getResource(RenderKey)?.activeCameraObject;
  const seen = new Set<TerrainStreamerData>();
  let active = activeByWorld.get(world);
  if (!active) activeByWorld.set(world, (active = new Set()));
  world.query([TerrainStreamer, Transform]).each((_e, s, t) => {
    seen.add(s);
    active!.add(s);
    let m = manifests.get(s);
    if (!s.src) return;
    if (!m || m.src !== s.src) {
      // 換了清單：卸載舊的區塊
      for (const tile of s.loaded.values()) if (world.isAlive(tile)) world.destroy(tile);
      s.loaded.clear();
      m = { src: s.src, tiles: null };
      manifests.set(s, m);
      const entry = m;
      s.status = 'loading';
      s.error = null;
      fetchFn(s.src)
        .then(async (res) => {
          if (!res.ok) throw new Error(`載入 ${s.src} 失敗（${res.status}）`);
          const text = await res.text();
          if (/^\s*</.test(text)) throw new Error(`找不到區塊清單 ${s.src}`);
          return parseTerrainTiles(text);
        })
        .then(
          (tiles) => {
            if (manifests.get(s) !== entry) return;
            entry.tiles = tiles;
            s.status = 'ready';
          },
          (error: Error) => {
            if (manifests.get(s) !== entry) return;
            s.status = 'error';
            s.error = error;
          },
        );
      return;
    }
    const tiles = m.tiles;
    if (!tiles) return;
    // 攝影機的位置（相對於串流實體；串流實體不旋轉）；沒有攝影機時當成在世界的原點
    if (cam) cam.getWorldPosition(_cam);
    else _cam.set(0, 0, 0);
    const lx = _cam.x - t.position.x;
    const lz = _cam.z - t.position.z;
    const plan = planTiles(tiles, new Set(s.loaded.keys()), lx, lz, s.loadDistance, s.unloadDistance);
    const dir = s.src.slice(0, s.src.lastIndexOf('/') + 1);
    for (const file of plan.unload) {
      const tile = s.loaded.get(file)!;
      if (world.isAlive(tile)) world.destroy(tile);
      s.loaded.delete(file);
    }
    // 一幀最多開始載入兩塊（避免一次卡住）
    for (const def of plan.load.slice(0, 2)) {
      const tile = world.spawn(
        Transform.at(t.position.x + def.x, t.position.y, t.position.z + def.z),
        Terrain.with({ src: dir + def.file, receiveShadow: true }),
      );
      s.loaded.set(def.file, tile);
    }
  });
  // 串流實體被移除（或拿掉元件）：卸載它的區塊
  for (const s of active)
    if (!seen.has(s)) {
      unloadTerrainTiles(world, s);
      active.delete(s);
    }
}

/**
 * 移除串流實體時卸載它的區塊
 * @param world ECS 世界
 * @param s 串流的資料
 */
export function unloadTerrainTiles(world: World, s: TerrainStreamerData): void {
  for (const tile of s.loaded.values()) if (world.isAlive(tile)) world.destroy(tile);
  s.loaded.clear();
  manifests.delete(s);
}
