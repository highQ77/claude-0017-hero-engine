/**
 * 高度圖：地形每個格點的高度（公尺）。
 *
 * 座標（地形自己的座標，實體的 Transform 會再移動、旋轉它）：
 * - 地形的中心在原點，x 從 -sizeX/2 到 sizeX/2，z 從 -sizeZ/2 到 sizeZ/2
 * - 第 col 行、第 row 列的格點在 x = -sizeX/2 + col × cellX、z = -sizeZ/2 + row × cellZ
 * - 第 0 列在 z 最小的一邊（高度圖 PNG 的最上面一列）
 */

/** 一塊範圍（格點的行、列，含頭尾）；筆刷回傳改到的範圍，網格只更新這裡 */
export interface GridRect {
  /** 最小的行 */
  c0: number;
  /** 最小的列 */
  r0: number;
  /** 最大的行（含） */
  c1: number;
  /** 最大的列（含） */
  r1: number;
}

/** 地形的高度圖 */
export class Heightmap {
  /** 每個格點的高度（公尺），第 row 列第 col 行在 data[row × cols + col] */
  readonly data: Float32Array;

  /**
   * @param cols 每一列幾個格點（x 方向，至少 2）
   * @param rows 幾列（z 方向，至少 2）
   * @param sizeX 地形的寬（公尺，x 方向）
   * @param sizeZ 地形的深（公尺，z 方向）
   * @param data 高度（長度 cols × rows；不給時全部是 0）
   */
  constructor(
    readonly cols: number,
    readonly rows: number,
    readonly sizeX: number,
    readonly sizeZ: number,
    data?: Float32Array,
  ) {
    if (!(cols >= 2 && rows >= 2 && Number.isInteger(cols) && Number.isInteger(rows)))
      throw new Error(`高度圖的格點數不對：${cols}×${rows}（每邊至少 2）`);
    if (!(sizeX > 0 && sizeZ > 0)) throw new Error(`地形的大小要大於 0：${sizeX}×${sizeZ}`);
    if (data && data.length !== cols * rows) throw new Error(`高度的數量是 ${data.length}，應該是 ${cols * rows}`);
    this.data = data ?? new Float32Array(cols * rows);
  }

  /** 格點之間的距離（x 方向，公尺） */
  get cellX(): number {
    return this.sizeX / (this.cols - 1);
  }
  /** 格點之間的距離（z 方向，公尺） */
  get cellZ(): number {
    return this.sizeZ / (this.rows - 1);
  }

  /** 複製一份（復原用） */
  clone(): Heightmap {
    return new Heightmap(this.cols, this.rows, this.sizeX, this.sizeZ, this.data.slice());
  }

  /**
   * 格點的高度（超出範圍時用最近的邊）
   * @param col 行
   * @param row 列
   */
  at(col: number, row: number): number {
    const c = col < 0 ? 0 : col >= this.cols ? this.cols - 1 : col;
    const r = row < 0 ? 0 : row >= this.rows ? this.rows - 1 : row;
    return this.data[r * this.cols + c];
  }

  /**
   * 格點的 x 座標
   * @param col 行
   */
  xOf(col: number): number {
    return -this.sizeX / 2 + col * this.cellX;
  }
  /**
   * 格點的 z 座標
   * @param row 列
   */
  zOf(row: number): number {
    return -this.sizeZ / 2 + row * this.cellZ;
  }
  /**
   * x 座標換成行（有小數）
   * @param x 地形座標的 x
   */
  colOf(x: number): number {
    return (x + this.sizeX / 2) / this.cellX;
  }
  /**
   * z 座標換成列（有小數）
   * @param z 地形座標的 z
   */
  rowOf(z: number): number {
    return (z + this.sizeZ / 2) / this.cellZ;
  }

  /**
   * (x, z) 在不在地形上
   * @param x 地形座標的 x
   * @param z 地形座標的 z
   */
  contains(x: number, z: number): boolean {
    return Math.abs(x) <= this.sizeX / 2 && Math.abs(z) <= this.sizeZ / 2;
  }

  /**
   * (x, z) 的高度：和網格的三角形一致（每格切成兩個三角形，從 (c, r) 到 (c+1, r+1) 的對角線）；
   * 超出地形時用最近的邊
   * @param x 地形座標的 x
   * @param z 地形座標的 z
   */
  sample(x: number, z: number): number {
    const fc = Math.max(0, Math.min(this.cols - 1, this.colOf(x)));
    const fr = Math.max(0, Math.min(this.rows - 1, this.rowOf(z)));
    const c = Math.min(this.cols - 2, Math.floor(fc));
    const r = Math.min(this.rows - 2, Math.floor(fr));
    const u = fc - c;
    const v = fr - r;
    const h00 = this.at(c, r);
    const h11 = this.at(c + 1, r + 1);
    // 對角線 (0,0)–(1,1)：u ≥ v 是 (0,0)、(1,0)、(1,1) 的三角形
    if (u >= v) return h00 + (this.at(c + 1, r) - h00) * u + (h11 - this.at(c + 1, r)) * v;
    return h00 + (this.at(c, r + 1) - h00) * v + (h11 - this.at(c, r + 1)) * u;
  }

  /**
   * 格點的法線（相鄰格點的高度差，平滑），寫進 out
   * @param col 行
   * @param row 列
   * @param out 結果 [x, y, z]（單位向量）
   * @param offset 寫在 out 的第幾個位置
   */
  normalAt(col: number, row: number, out: { [i: number]: number }, offset = 0): void {
    const dx =
      (this.at(col + 1, row) - this.at(col - 1, row)) / ((col > 0 && col < this.cols - 1 ? 2 : 1) * this.cellX);
    const dz =
      (this.at(col, row + 1) - this.at(col, row - 1)) / ((row > 0 && row < this.rows - 1 ? 2 : 1) * this.cellZ);
    const len = Math.hypot(dx, 1, dz);
    out[offset] = -dx / len;
    out[offset + 1] = 1 / len;
    out[offset + 2] = -dz / len;
  }

  /**
   * (x, z) 的法線（附近四個格點的法線內插），寫進 out
   * @param x 地形座標的 x
   * @param z 地形座標的 z
   * @param out 結果 [x, y, z]（單位向量）
   */
  normal(x: number, z: number, out: { [i: number]: number }): void {
    const fc = Math.max(0, Math.min(this.cols - 1, this.colOf(x)));
    const fr = Math.max(0, Math.min(this.rows - 1, this.rowOf(z)));
    const c = Math.min(this.cols - 2, Math.floor(fc));
    const r = Math.min(this.rows - 2, Math.floor(fr));
    const u = fc - c;
    const v = fr - r;
    const n = _n;
    let nx = 0;
    let ny = 0;
    let nz = 0;
    for (const [dc, dr, w] of [
      [0, 0, (1 - u) * (1 - v)],
      [1, 0, u * (1 - v)],
      [0, 1, (1 - u) * v],
      [1, 1, u * v],
    ]) {
      this.normalAt(c + dc, r + dr, n);
      nx += n[0] * w;
      ny += n[1] * w;
      nz += n[2] * w;
    }
    const len = Math.hypot(nx, ny, nz) || 1;
    out[0] = nx / len;
    out[1] = ny / len;
    out[2] = nz / len;
  }

  /**
   * (x, z) 的坡度（度；0 是平地，90 是垂直）
   * @param x 地形座標的 x
   * @param z 地形座標的 z
   */
  slope(x: number, z: number): number {
    this.normal(x, z, _n);
    return (Math.acos(Math.min(1, _n[1])) * 180) / Math.PI;
  }

  /**
   * 格點的坡度（度）
   * @param col 行
   * @param row 列
   */
  slopeAt(col: number, row: number): number {
    this.normalAt(col, row, _n);
    return (Math.acos(Math.min(1, _n[1])) * 180) / Math.PI;
  }

  /** 最低、最高的高度 */
  range(): [number, number] {
    let lo = Number.POSITIVE_INFINITY;
    let hi = Number.NEGATIVE_INFINITY;
    for (const h of this.data) {
      if (h < lo) lo = h;
      if (h > hi) hi = h;
    }
    return [lo, hi];
  }

  /**
   * 換成另一個格點數（重新取樣；改解析度時用）
   * @param cols 新的每一列格點數
   * @param rows 新的列數
   */
  resample(cols: number, rows: number): Heightmap {
    const out = new Heightmap(cols, rows, this.sizeX, this.sizeZ);
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) out.data[r * cols + c] = this.sample(out.xOf(c), out.zOf(r));
    return out;
  }
}

const _n = [0, 0, 0];
