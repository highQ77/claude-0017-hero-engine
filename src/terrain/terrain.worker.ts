/**
 * 地形的 Web Worker：載入時解碼 PNG（還原過濾、轉 16 位元）、換成高度圖與通道圖、算網格的頂點（x、z、UV、索引）；
 * 植被整個重建時算每一棵的矩陣。主執行緒（遊戲的每一幀）不用等這些迴圈。
 *
 * 訊息（terrainWorker.ts 送來 → 這裡回；id 對應是哪一次）：
 *   load    { id, file, height, splat?, foliage? }  → loaded { id, heights, splat, foliage, mesh }
 *   foliage { id, heights, density, types, chunk }  → foliage { id, types: [區塊, 矩陣][][] }
 *   失敗時 error { id, message }
 * 大的陣列都用轉移（transfer）。
 */
import { ChannelMap } from './brushes';
import { type FoliageContext, scatterFoliage } from './foliageScatter';
import { Heightmap } from './heightmap';
import { terrainMeshArrays, type TerrainMeshArrays } from './meshArrays';
import { decodePng } from './png';
import { type SurfacePixelsKind, surfacePixels } from './surfaces';
import { channelMapFromPng, heightmapFromPng } from './terrainData';
import type { TerrainFile, TerrainFoliageDef, TerrainPathDef, TerrainPropDef } from './terrainFile';

/** 高度圖（可以傳送的樣子） */
export interface HeightsMsg {
  data: Float32Array;
  cols: number;
  rows: number;
  sizeX: number;
  sizeZ: number;
}
/** 通道圖（可以傳送的樣子） */
export interface ChannelsMsg {
  data: Uint8Array;
  width: number;
  height: number;
  sizeX: number;
  sizeZ: number;
}

/** 主執行緒送來的訊息 */
export type TerrainRequest =
  | {
      type: 'load';
      id: number;
      file: TerrainFile;
      height: ArrayBuffer;
      splat?: ArrayBuffer;
      foliage?: ArrayBuffer;
      splat2?: ArrayBuffer;
      foliage2?: ArrayBuffer;
    }
  | {
      type: 'foliage';
      id: number;
      heights: HeightsMsg;
      /** 第 1～4 種的密度（沒有時 null） */
      density: ChannelsMsg | null;
      /** 第 5～8 種的密度（沒有時 null） */
      density2: ChannelsMsg | null;
      /** 每種植被：設定、第幾種（0～7；第 5～8 種用 density2） */
      types: { def: TerrainFoliageDef; channel: number }[];
      /** 區塊的大小（公尺） */
      chunk: number;
      /** 植被規則用的：貼圖混合（跟著貼圖層時）、路與河、所有的植被種類 */
      splat?: ChannelsMsg | null;
      splat2?: ChannelsMsg | null;
      paths?: TerrainPathDef[] | null;
      props?: TerrainPropDef[] | null;
      foliage?: TerrainFoliageDef[] | null;
    }
  | { type: 'surface'; id: number; kind: SurfacePixelsKind; seed: number; size: number };

/** 回給主執行緒的訊息 */
export type TerrainResponse =
  | {
      type: 'loaded';
      id: number;
      heights: HeightsMsg;
      splat: ChannelsMsg | null;
      foliage: ChannelsMsg | null;
      splat2: ChannelsMsg | null;
      foliage2: ChannelsMsg | null;
      mesh: TerrainMeshArrays;
    }
  | { type: 'foliage'; id: number; types: [string, Float32Array][][] }
  | { type: 'surface'; id: number; pixels: Uint8Array }
  | { type: 'error'; id: number; message: string };

interface WorkerScope {
  postMessage(message: TerrainResponse, transfer?: Transferable[]): void;
  addEventListener(type: 'message', fn: (e: MessageEvent<TerrainRequest>) => void): void;
}
const scope = self as unknown as WorkerScope;

const channels = (m: ChannelMap): ChannelsMsg => ({
  data: m.data,
  width: m.width,
  height: m.height,
  sizeX: m.sizeX,
  sizeZ: m.sizeZ,
});

/** 每一塊區塊的植被矩陣（和 TerrainController.rebuildFoliage 的切法一樣） */
function scatterAll(
  heights: Heightmap,
  density: ChannelMap,
  def: TerrainFoliageDef,
  channel: number,
  chunk: number,
  context: FoliageContext,
): [string, Float32Array][] {
  const hx = heights.sizeX / 2;
  const hz = heights.sizeZ / 2;
  const cols = Math.ceil(heights.sizeX / chunk);
  const rows = Math.ceil(heights.sizeZ / chunk);
  const out: [string, Float32Array][] = [];
  for (let cj = 0; cj < rows; cj++)
    for (let ci = 0; ci < cols; ci++) {
      const x0 = -hx + ci * chunk;
      const z0 = -hz + cj * chunk;
      const x1 = ci === cols - 1 ? hx + 1e-6 : x0 + chunk;
      const z1 = cj === rows - 1 ? hz + 1e-6 : z0 + chunk;
      out.push([`${ci},${cj}`, scatterFoliage(def, channel, heights, density, { x0, z0, x1, z1 }, undefined, context)]);
    }
  return out;
}

scope.addEventListener('message', async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'load') {
      const png = (b: ArrayBuffer | undefined) => (b ? decodePng(new Uint8Array(b)) : Promise.resolve(null));
      const [h, s, f, s2, f2] = await Promise.all([
        png(msg.height),
        png(msg.splat),
        png(msg.foliage),
        png(msg.splat2),
        png(msg.foliage2),
      ]);
      const heights = heightmapFromPng(h!, msg.file);
      const splat = s ? channelMapFromPng(s, msg.file) : null;
      const foliage = f ? channelMapFromPng(f, msg.file) : null;
      const splat2 = s2 ? channelMapFromPng(s2, msg.file) : null;
      const foliage2 = f2 ? channelMapFromPng(f2, msg.file) : null;
      const mesh = terrainMeshArrays(heights);
      const transfer: Transferable[] = [heights.data.buffer, mesh.position.buffer, mesh.uv.buffer, mesh.index.buffer];
      if (splat) transfer.push(splat.data.buffer);
      if (foliage) transfer.push(foliage.data.buffer);
      if (splat2) transfer.push(splat2.data.buffer);
      if (foliage2) transfer.push(foliage2.data.buffer);
      scope.postMessage(
        {
          type: 'loaded',
          id: msg.id,
          heights: {
            data: heights.data,
            cols: heights.cols,
            rows: heights.rows,
            sizeX: heights.sizeX,
            sizeZ: heights.sizeZ,
          },
          splat: splat && channels(splat),
          foliage: foliage && channels(foliage),
          splat2: splat2 && channels(splat2),
          foliage2: foliage2 && channels(foliage2),
          mesh,
        },
        transfer,
      );
    } else if (msg.type === 'surface') {
      const pixels = surfacePixels(msg.kind, msg.seed, msg.size);
      scope.postMessage({ type: 'surface', id: msg.id, pixels }, [pixels.buffer]);
    } else if (msg.type === 'foliage') {
      const h = msg.heights;
      const heights = new Heightmap(h.cols, h.rows, h.sizeX, h.sizeZ, h.data);
      const map = (d: ChannelsMsg | null) => d && new ChannelMap(d.width, d.height, d.sizeX, d.sizeZ, d.data);
      const density = map(msg.density);
      const density2 = map(msg.density2);
      const context: FoliageContext = {
        splat: map(msg.splat ?? null),
        splat2: map(msg.splat2 ?? null),
        paths: msg.paths ?? null,
        props: msg.props ?? null,
        foliage: msg.foliage ?? null,
        density,
        density2,
      };
      const types = msg.types.map((t) => {
        const m = t.channel < 4 ? density : density2;
        return m ? scatterAll(heights, m, t.def, t.channel % 4, msg.chunk, context) : [];
      });
      const transfer = types.flatMap((list) => list.map(([, m]) => m.buffer));
      scope.postMessage({ type: 'foliage', id: msg.id, types }, transfer);
    }
  } catch (err) {
    scope.postMessage({ type: 'error', id: msg.id, message: (err as Error)?.message ?? String(err) });
  }
});
