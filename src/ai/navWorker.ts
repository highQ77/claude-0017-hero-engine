/**
 * 導航的 Web Worker（nav.worker.ts）在主執行緒這邊的介面：整個網頁共用一個 Worker，用到時才啟動。
 * 格子改了（NavGrid.version 變了）才重新送一份過去。不能用 Worker 時在主執行緒上算。
 */
import { type SearchGrid, searchGrid } from './navSearch';
import type { NavRequest, NavResponse } from './nav.worker';

let worker: Worker | null = null;
let broken = false;
let nextId = 0;
let nextGrid = 0;
const gridIds = new WeakMap<object, number>();
/** 每個格子送過去的版本 */
const sent = new Map<number, number>();
const waiting = new Map<number, { resolve: (cells: number[] | null) => void; reject: (e: Error) => void }>();

function fail(why: string): void {
  if (broken) return;
  broken = true;
  worker?.terminate();
  worker = null;
  console.warn(`[ai] 找路的 Worker 出錯，之後在主執行緒上算：${why}`);
  for (const w of waiting.values()) w.reject(new Error(why));
  waiting.clear();
}

function getWorker(): Worker {
  if (worker) return worker;
  const w = new Worker(new URL('./nav.worker.ts', import.meta.url), { type: 'module' });
  w.addEventListener('message', (e: MessageEvent<NavResponse>) => {
    const msg = e.data;
    const p = waiting.get(msg.id);
    if (!p) return;
    waiting.delete(msg.id);
    if (msg.type === 'error') p.reject(new Error(msg.message));
    else p.resolve(msg.cells ? Array.from(msg.cells) : null);
  });
  w.addEventListener('error', (e) => {
    e.preventDefault();
    fail(e.message || 'Worker 錯誤');
  });
  worker = w;
  return w;
}

/**
 * A* 找路（Worker 裡；不能用 Worker 時在這裡算）
 * @param grid 導航網格（version 變了才重新送過去）
 */
export async function searchInWorker(
  grid: SearchGrid & { readonly version: number },
  start: number,
  goal: number,
  diagonal: boolean,
): Promise<number[] | null> {
  if (broken || typeof Worker === 'undefined') return searchGrid(grid, start, goal, diagonal);
  const w = getWorker();
  let gid = gridIds.get(grid);
  if (gid === undefined) gridIds.set(grid, (gid = ++nextGrid));
  if (sent.get(gid) !== grid.version) {
    sent.set(gid, grid.version);
    const msg: NavRequest = {
      type: 'grid',
      grid: gid,
      version: grid.version,
      cols: grid.cols,
      rows: grid.rows,
      walkable: grid.walkable.slice(),
      cost: grid.cost.slice(),
    };
    w.postMessage(msg, [msg.walkable.buffer, msg.cost.buffer]);
  }
  const id = ++nextId;
  try {
    return await new Promise<number[] | null>((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      const msg: NavRequest = { type: 'path', id, grid: gid, version: grid.version, start, goal, diagonal };
      w.postMessage(msg);
    });
  } catch {
    // Worker 出錯：在這裡算
    return searchGrid(grid, start, goal, diagonal);
  }
}
