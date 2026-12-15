/**
 * 地形的 Web Worker（terrain.worker.ts）在主執行緒這邊的介面：整個網頁共用一個 Worker，用到時才啟動。
 * 不能用 Worker（測試、瀏覽器不支援、啟動失敗、執行中出錯）時 available() 是 false，呼叫的地方在主執行緒上算。
 */
import { ChannelMap } from './brushes';
import type { TerrainMeshArrays } from './meshArrays';
import type { TerrainFile, TerrainFoliageDef, TerrainPathDef, TerrainPropDef } from './terrainFile';
import type { ChannelsMsg, TerrainRequest, TerrainResponse } from './terrain.worker';
import type { SurfacePixelsKind } from './surfaces';
import { Heightmap } from './heightmap';

let worker: Worker | null = null;
let broken = false;
let nextId = 0;
const waiting = new Map<number, { resolve: (r: TerrainResponse) => void; reject: (e: Error) => void }>();

/** 可以用 Worker（還沒壞、瀏覽器支援） */
export function terrainWorkerAvailable(): boolean {
  return !broken && typeof Worker !== 'undefined';
}

function fail(why: string): void {
  if (broken) return;
  broken = true;
  worker?.terminate();
  worker = null;
  console.warn(`[terrain] 地形的 Worker 出錯，之後在主執行緒上計算：${why}`);
  for (const w of waiting.values()) w.reject(new Error(why));
  waiting.clear();
}

function getWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(new URL('./terrain.worker.ts', import.meta.url), { type: 'module' });
  w.addEventListener('message', (e: MessageEvent<TerrainResponse>) => {
    const msg = e.data;
    const p = waiting.get(msg.id);
    if (!p) return;
    waiting.delete(msg.id);
    if (msg.type === 'error') p.reject(new Error(msg.message));
    else p.resolve(msg);
  });
  w.addEventListener('error', (e) => {
    e.preventDefault();
    fail(e.message || 'Worker 錯誤');
  });
  worker = w;
  return w;
}

/** 送一個工作（帶 id）給 Worker */
/** 不含 id 的訊息 */
type RequestBody = TerrainRequest extends infer R ? (R extends { id: number } ? Omit<R, 'id'> : never) : never;

function request<T extends TerrainResponse['type']>(
  msg: RequestBody,
  transfer: Transferable[],
): Promise<Extract<TerrainResponse, { type: T }>> {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve: resolve as (r: TerrainResponse) => void, reject });
    getWorker().postMessage({ ...msg, id } as TerrainRequest, transfer);
  });
}

const toChannels = (m: ChannelsMsg | null) => (m ? new ChannelMap(m.width, m.height, m.sizeX, m.sizeZ, m.data) : null);

/**
 * 在 Worker 裡解碼地形的圖、換成高度圖與通道圖、算網格的頂點
 * @param file 地形設定
 * @param images PNG 的內容（會轉移給 Worker，之後不能再用）
 */
export async function decodeTerrainInWorker(
  file: TerrainFile,
  images: {
    height: ArrayBuffer;
    splat?: ArrayBuffer;
    foliage?: ArrayBuffer;
    splat2?: ArrayBuffer;
    foliage2?: ArrayBuffer;
  },
): Promise<{
  heights: Heightmap;
  splat: ChannelMap | null;
  foliage: ChannelMap | null;
  splat2: ChannelMap | null;
  foliage2: ChannelMap | null;
  mesh: TerrainMeshArrays;
}> {
  const transfer = [images.height, images.splat, images.foliage, images.splat2, images.foliage2].filter(
    (b): b is ArrayBuffer => !!b,
  );
  const r = await request<'loaded'>({ type: 'load', file, ...images }, transfer);
  const h = r.heights;
  return {
    heights: new Heightmap(h.cols, h.rows, h.sizeX, h.sizeZ, h.data),
    splat: toChannels(r.splat),
    foliage: toChannels(r.foliage),
    splat2: toChannels(r.splat2),
    foliage2: toChannels(r.foliage2),
    mesh: r.mesh,
  };
}

/**
 * 在 Worker 裡算每種植被、每一塊區塊的矩陣（整個重建時；高度圖、密度圖複製一份送過去）
 * @returns 每種植被：[區塊 'ci,cj', 矩陣][]
 */
export async function scatterFoliageInWorker(
  heights: Heightmap,
  density: ChannelMap | null,
  density2: ChannelMap | null,
  types: { def: TerrainFoliageDef; channel: number }[],
  chunk: number,
  context: {
    splat?: ChannelMap | null;
    splat2?: ChannelMap | null;
    paths?: TerrainPathDef[] | null;
    props?: TerrainPropDef[] | null;
    foliage?: TerrainFoliageDef[] | null;
  } = {},
): Promise<[string, Float32Array][][]> {
  const h = heights.data.slice();
  const msg = (m: ChannelMap | null | undefined) =>
    m ? { data: m.data.slice(), width: m.width, height: m.height, sizeX: m.sizeX, sizeZ: m.sizeZ } : null;
  const d = msg(density);
  const d2 = msg(density2);
  // 規則用到貼圖混合時才送過去
  const needSplat = types.some((t) => t.def.rules?.layer !== undefined);
  const s1 = needSplat ? msg(context.splat) : null;
  const s2 = needSplat ? msg(context.splat2) : null;
  const r = await request<'foliage'>(
    {
      type: 'foliage',
      heights: { data: h, cols: heights.cols, rows: heights.rows, sizeX: heights.sizeX, sizeZ: heights.sizeZ },
      density: d,
      density2: d2,
      types,
      chunk,
      splat: s1,
      splat2: s2,
      paths: context.paths ?? null,
      props: context.props ?? null,
      foliage: context.foliage ?? null,
    },
    [
      h.buffer,
      ...(d ? [d.data.buffer] : []),
      ...(d2 ? [d2.data.buffer] : []),
      ...(s1 ? [s1.data.buffer] : []),
      ...(s2 ? [s2.data.buffer] : []),
    ],
  );
  return r.types;
}

/**
 * 在 Worker 裡算地表貼圖的像素（surfaces.ts）
 * @param kind 種類
 * @param seed 種子
 * @param size 大小（像素）
 */
export async function surfaceInWorker(kind: SurfacePixelsKind, seed: number, size: number): Promise<Uint8Array> {
  const r = await request<'surface'>({ type: 'surface', kind, seed, size }, []);
  return r.pixels;
}
