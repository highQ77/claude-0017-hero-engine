/**
 * A* 找路的核心（只用數字，不用 three.js、ECS：導航的 Web Worker 也用這個檔案）
 */

/** 二元堆積（A* 的開放清單） */
export class MinHeap {
  private items: number[] = [];
  constructor(private readonly score: Float32Array) {}
  get size(): number {
    return this.items.length;
  }
  push(i: number): void {
    const a = this.items;
    a.push(i);
    let k = a.length - 1;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (this.score[a[p]] <= this.score[a[k]]) break;
      [a[p], a[k]] = [a[k], a[p]];
      k = p;
    }
  }
  pop(): number {
    const a = this.items;
    const top = a[0];
    const last = a.pop()!;
    if (a.length > 0) {
      a[0] = last;
      let k = 0;
      for (;;) {
        const l = k * 2 + 1,
          r = l + 1;
        let m = k;
        if (l < a.length && this.score[a[l]] < this.score[a[m]]) m = l;
        if (r < a.length && this.score[a[r]] < this.score[a[m]]) m = r;
        if (m === k) break;
        [a[m], a[k]] = [a[k], a[m]];
        k = m;
      }
    }
    return top;
  }
}

const SQRT2 = Math.SQRT2;

/** 格子（可以傳給 Worker 的樣子） */
export interface SearchGrid {
  cols: number;
  rows: number;
  /** 1 = 可走，0 = 擋住 */
  walkable: Uint8Array;
  /** 每格的額外成本 */
  cost: Float32Array;
}

/**
 * A*：從 startIndex 到 goalIndex 的格子（row × cols + col），找不到時 null
 * @param diagonal 允許斜走（不能切過障礙物的角）
 */
export function searchGrid(
  grid: SearchGrid,
  startIndex: number,
  goalIndex: number,
  diagonal: boolean,
): number[] | null {
  const { cols, rows, walkable, cost } = grid;
  const n = cols * rows;
  const gc = goalIndex % cols;
  const gr = Math.floor(goalIndex / cols);
  const gScore = new Float32Array(n).fill(Infinity);
  const fScore = new Float32Array(n).fill(Infinity);
  const cameFrom = new Int32Array(n).fill(-1);
  const closed = new Uint8Array(n);
  const heuristic = (i: number) => {
    const dx = Math.abs((i % cols) - gc);
    const dz = Math.abs(Math.floor(i / cols) - gr);
    // 八方向距離（octile）
    return diagonal ? Math.max(dx, dz) + (SQRT2 - 1) * Math.min(dx, dz) : dx + dz;
  };
  gScore[startIndex] = 0;
  fScore[startIndex] = heuristic(startIndex);
  const open = new MinHeap(fScore);
  open.push(startIndex);
  const dirs = diagonal ? DIRS8 : DIRS4;
  while (open.size > 0) {
    const current = open.pop();
    if (current === goalIndex) {
      const cells: number[] = [];
      for (let i = current; i !== -1; i = cameFrom[i]) cells.push(i);
      return cells.reverse();
    }
    if (closed[current]) continue;
    closed[current] = 1;
    const cc = current % cols;
    const cr = Math.floor(current / cols);
    for (const [dc, dr] of dirs) {
      const nc = cc + dc,
        nr = cr + dr;
      if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
      const ni = nr * cols + nc;
      if (!walkable[ni] || closed[ni]) continue;
      // 斜走時不能切過障礙物的角
      if (dc !== 0 && dr !== 0 && (!walkable[cr * cols + nc] || !walkable[nr * cols + cc])) continue;
      const step = (dc !== 0 && dr !== 0 ? SQRT2 : 1) * cost[ni];
      const tentative = gScore[current] + step;
      if (tentative < gScore[ni]) {
        cameFrom[ni] = current;
        gScore[ni] = tentative;
        fScore[ni] = tentative + heuristic(ni);
        open.push(ni);
      }
    }
  }
  return null;
}

const DIRS4 = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;
const DIRS8 = [...DIRS4, [1, 1], [1, -1], [-1, 1], [-1, -1]] as const;
