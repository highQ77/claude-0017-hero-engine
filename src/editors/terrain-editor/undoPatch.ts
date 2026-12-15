/**
 * 地形編輯器的復原紀錄：一份資料（高度、貼圖混合、植被密度）只記錄「和下一個狀態不一樣的那一塊」。
 * 筆刷只改一小塊時，紀錄只有那一塊大（不是整張地形），大地形也可以留很多步。
 */

/**
 * 一份資料（高度、貼圖混合、植被密度）在復原紀錄裡的樣子：
 * - full：整份（剛記錄、或大小變了）
 * - patch：只有改到的那一塊（和下一個狀態比較後縮小；沒改到時 w = 0）
 */
export type Buf<T extends Float32Array | Uint8Array> =
  | { kind: 'full'; data: T; width: number; height: number }
  | { kind: 'patch'; data: T; width: number; height: number; x0: number; y0: number; w: number; h: number };

/** 整份（複製一份） */
export function fullBuf<T extends Float32Array | Uint8Array>(data: T, width: number, height: number): Buf<T> {
  return { kind: 'full', data: data.slice() as T, width, height };
}

/** 一份資料完整的內容（patch 套在 base 上） */
export function expand<T extends Float32Array | Uint8Array>(b: Buf<T>, base: T | null): T {
  if (b.kind === 'full') return b.data.slice() as T;
  const out = base!.slice() as T;
  const comps = out.length / (b.width * b.height);
  const row = b.w * comps;
  for (let y = 0; y < b.h; y++) out.set(b.data.subarray(y * row, (y + 1) * row), ((b.y0 + y) * b.width + b.x0) * comps);
  return out;
}

/**
 * 縮小成和 next（下一個狀態）不一樣的那一塊；大小不一樣、或 next 沒有時保留整份
 * @param b 這一份（整份）
 * @param next 下一個狀態的同一份資料
 */
export function shrink<T extends Float32Array | Uint8Array>(
  b: Buf<T> | null,
  next: { data: T; width: number; height: number } | null,
): Buf<T> | null {
  if (b?.kind !== 'full' || !next || next.width !== b.width || next.height !== b.height) return b;
  const { width, height } = b;
  const comps = b.data.length / (width * height);
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  const a = b.data;
  const n = next.data;
  for (let y = 0; y < height; y++) {
    const rowStart = y * width * comps;
    let first = -1;
    let last = -1;
    for (let i = 0; i < width * comps; i++) {
      if (a[rowStart + i] !== n[rowStart + i]) {
        if (first < 0) first = i;
        last = i;
      }
    }
    if (first < 0) continue;
    x0 = Math.min(x0, Math.floor(first / comps));
    x1 = Math.max(x1, Math.floor(last / comps));
    y0 = Math.min(y0, y);
    y1 = y;
  }
  if (x1 < 0) return { kind: 'patch', data: a.subarray(0, 0).slice() as T, width, height, x0: 0, y0: 0, w: 0, h: 0 };
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  const out = new (a.constructor as { new (n: number): T })(w * h * comps);
  for (let y = 0; y < h; y++)
    out.set(a.subarray(((y0 + y) * width + x0) * comps, ((y0 + y) * width + x1 + 1) * comps), y * w * comps);
  return { kind: 'patch', data: out, width, height, x0, y0, w, h };
}
