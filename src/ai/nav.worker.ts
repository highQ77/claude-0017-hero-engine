/**
 * 導航的 Web Worker：A* 找路在這裡算（NavGrid.findPathAsync），主執行緒不用等。
 *
 * 訊息（navWorker.ts 送來 → 這裡回）：
 *   grid { grid, version, cols, rows, walkable, cost } → （記下來；之後的找路用它）
 *   path { id, grid, version, start, goal, diagonal } → path { id, cells }（找不到時 cells 是 null）
 *   失敗時 error { id, message }
 */
import { searchGrid, type SearchGrid } from './navSearch';

/** 主執行緒送來的訊息 */
export type NavRequest =
  | {
      type: 'grid';
      grid: number;
      version: number;
      cols: number;
      rows: number;
      walkable: Uint8Array;
      cost: Float32Array;
    }
  | { type: 'path'; id: number; grid: number; version: number; start: number; goal: number; diagonal: boolean };

/** 回給主執行緒的訊息 */
export type NavResponse =
  | { type: 'path'; id: number; cells: Int32Array | null }
  | { type: 'error'; id: number; message: string };

interface WorkerScope {
  postMessage(message: NavResponse, transfer?: Transferable[]): void;
  addEventListener(type: 'message', fn: (e: MessageEvent<NavRequest>) => void): void;
}
const scope = self as unknown as WorkerScope;

/** 每個導航網格最新的一份 */
const grids = new Map<number, SearchGrid & { version: number }>();

scope.addEventListener('message', (e) => {
  const msg = e.data;
  if (msg.type === 'grid') {
    grids.set(msg.grid, {
      cols: msg.cols,
      rows: msg.rows,
      walkable: msg.walkable,
      cost: msg.cost,
      version: msg.version,
    });
    return;
  }
  try {
    const g = grids.get(msg.grid);
    if (!g || g.version !== msg.version) throw new Error('導航網格不是最新的');
    const cells = searchGrid(g, msg.start, msg.goal, msg.diagonal);
    const out = cells ? Int32Array.from(cells) : null;
    scope.postMessage({ type: 'path', id: msg.id, cells: out }, out ? [out.buffer] : []);
  } catch (err) {
    scope.postMessage({ type: 'error', id: msg.id, message: (err as Error)?.message ?? String(err) });
  }
});
