/**
 * 編輯圖層（非破壞性編輯）：地形 = 底圖 ＋ 每個顯示中的圖層 × 不透明度。
 * 高度、貼圖混合（splat、splat2）、植被密度（foliage、foliage2）都有圖層。
 * 筆刷照常改地形；要用圖層之前（換圖層、開關、改不透明度、存檔、記錄復原）先 sync()：
 * 和上次合成的結果比較，差多少就加到目前的圖層（或底圖）。所以所有工具（筆刷、坡道、侵蝕、路、貼圖、植被）都不用改。
 * 貼圖混合合成後每一點重新正規化成加起來 255；植被密度裁到 0～255。
 *
 * 存檔：<名稱>.layers.bin（只有編輯器用；遊戲讀的是合成後的圖）
 *   4 位元組（little-endian）JSON 的長度 ＋ JSON { cols, rows, active, channels, layers: [{ name, visible, opacity, channels }] }
 *   ＋ 補到 4 的倍數 ＋ 每個通道的 Float32 底圖 ＋ 每個圖層有的通道的 Float32 差值
 *   （舊的格式沒有 channels：只有高度）
 */

/** 有圖層的資料 */
export type LayerChannel = 'heights' | 'splat' | 'splat2' | 'foliage' | 'foliage2';
const CHANNELS: readonly LayerChannel[] = ['heights', 'splat', 'splat2', 'foliage', 'foliage2'];

/** 地形現在的資料（同一份陣列，合成時直接寫進去） */
export type LayerSource = { heights: Float32Array } & Partial<
  Record<Exclude<LayerChannel, 'heights'>, Uint8Array | null>
>;

/** 一個圖層 */
export interface EditLayer {
  name: string;
  visible: boolean;
  /** 0～1 */
  opacity: number;
  /** 和底圖的差（只有改過的通道才有） */
  delta: Partial<Record<LayerChannel, Float32Array>>;
}

export class HeightLayers {
  /** 底圖（每個通道） */
  base: Partial<Record<LayerChannel, Float32Array>> = {};
  layers: EditLayer[] = [];
  /** 正在畫的圖層（−1：底圖） */
  active = -1;
  /** 上次合成的結果（sync 用來找出改了什麼） */
  private composite: Partial<Record<LayerChannel, Float32Array>> = {};

  /**
   * @param cols 欄數
   * @param rows 列數
   * @param src 現在的資料（當成底圖）；只給高度陣列時只有高度
   */
  constructor(
    readonly cols: number,
    readonly rows: number,
    src: LayerSource | Float32Array,
  ) {
    const s = src instanceof Float32Array ? { heights: src } : src;
    for (const ch of CHANNELS) {
      const a = s[ch];
      if (!a) continue;
      this.base[ch] = Float32Array.from(a);
      this.composite[ch] = Float32Array.from(a);
    }
  }

  /** 高度的底圖（舊的 API） */
  get heightBase(): Float32Array {
    return this.base.heights!;
  }

  /** 和地形一樣大嗎（改了格點數之後就不一樣了） */
  fits(src: LayerSource | Float32Array): boolean {
    const h = src instanceof Float32Array ? src : src.heights;
    return h.length === this.cols * this.rows;
  }

  /** 通道的資料長度對不對（貼圖 4 個值一點） */
  private sizeOk(ch: LayerChannel, a: ArrayLike<number>): boolean {
    return a.length === this.cols * this.rows * (ch === 'heights' ? 1 : 4);
  }

  /**
   * 把上次合成之後的修改加到目前的圖層（不透明度越低，加進去的越多，合成出來剛好是畫的樣子）
   * @param src 現在的資料
   */
  sync(src: LayerSource | Float32Array): void {
    const s = src instanceof Float32Array ? { heights: src } : src;
    const layer = this.layers[this.active];
    // 隱藏或完全透明的圖層畫不上去：改到底圖
    const target = layer?.visible && layer.opacity > 0.001 ? layer : null;
    const k = target ? 1 / target.opacity : 1;
    for (const ch of CHANNELS) {
      const cur = s[ch];
      const c = this.composite[ch];
      if (!cur || !this.sizeOk(ch, cur)) {
        // 這個通道不見了（例如刪掉所有植被）：圖層裡的也拿掉
        if (!cur) {
          delete this.base[ch];
          delete this.composite[ch];
          for (const l of this.layers) delete l.delta[ch];
        }
        continue;
      }
      if (!c) {
        // 新出現的通道（例如第 5 層貼圖）：現在的樣子當成底圖
        this.base[ch] = Float32Array.from(cur);
        this.composite[ch] = Float32Array.from(cur);
        continue;
      }
      let dst = target ? target.delta[ch] : this.base[ch];
      for (let i = 0; i < cur.length; i++) {
        const d = cur[i] - c[i];
        if (d === 0) continue;
        if (!dst) {
          dst = new Float32Array(cur.length);
          if (target) target.delta[ch] = dst;
        }
        dst[i] += d * k;
      }
      c.set(cur);
    }
  }

  /**
   * 合成：底圖 ＋ 顯示中的圖層 × 不透明度，寫到 src（先 sync）
   * @param src 地形的資料
   */
  apply(src: LayerSource | Float32Array): void {
    const s = src instanceof Float32Array ? { heights: src } : src;
    const sum = new Map<LayerChannel, Float32Array>();
    for (const ch of CHANNELS) {
      const base = this.base[ch];
      const out = s[ch];
      if (!base || !out || !this.sizeOk(ch, out)) continue;
      const acc = Float32Array.from(base);
      for (const l of this.layers) {
        const d = l.delta[ch];
        if (!l.visible || l.opacity <= 0 || !d) continue;
        for (let i = 0; i < acc.length; i++) acc[i] += d[i] * l.opacity;
      }
      sum.set(ch, acc);
    }
    // 高度直接寫；植被密度裁到 0～255；貼圖混合每一點重新正規化（8 層加起來 255）
    const h = sum.get('heights');
    if (h) s.heights.set(h);
    for (const ch of ['foliage', 'foliage2'] as const) {
      const acc = sum.get(ch);
      const out = s[ch];
      if (acc && out) for (let i = 0; i < acc.length; i++) out[i] = Math.max(0, Math.min(255, Math.round(acc[i])));
    }
    const s1 = sum.get('splat');
    if (s1 && s.splat) normalizeSplat(s1, sum.get('splat2') ?? null, s.splat, s.splat2 ?? null);
    for (const ch of CHANNELS) {
      const out = s[ch];
      if (out && this.composite[ch] && sum.has(ch)) this.composite[ch]!.set(out);
    }
  }

  /**
   * 新增一個空的圖層（成為目前的圖層）
   * @param name 名稱
   */
  add(name: string): void {
    this.layers.push({ name, visible: true, opacity: 1, delta: {} });
    this.active = this.layers.length - 1;
  }

  /**
   * 刪除圖層（它的修改就不見了；之後要 apply）
   * @param i 第幾個
   */
  remove(i: number): void {
    this.layers.splice(i, 1);
    if (this.active >= this.layers.length) this.active = this.layers.length - 1;
    else if (this.active > i) this.active--;
  }

  /**
   * 圖層往上（後面）、往下移
   * @param i 第幾個
   * @param dir +1 往後、−1 往前
   */
  move(i: number, dir: 1 | -1): void {
    const j = i + dir;
    if (j < 0 || j >= this.layers.length) return;
    [this.layers[i], this.layers[j]] = [this.layers[j], this.layers[i]];
    if (this.active === i) this.active = j;
    else if (this.active === j) this.active = i;
  }

  /**
   * 合併到底圖（圖層的效果留著，圖層刪掉）
   * @param i 第幾個（省略：全部）
   */
  merge(i?: number): void {
    const list = i === undefined ? this.layers.map((_, k) => k) : [i];
    for (const k of list) {
      const l = this.layers[k];
      if (!l.visible) continue;
      for (const ch of CHANNELS) {
        const d = l.delta[ch];
        const b = this.base[ch];
        if (d && b) for (let p = 0; p < b.length; p++) b[p] += d[p] * l.opacity;
      }
    }
    if (i === undefined) {
      this.layers = [];
      this.active = -1;
    } else this.remove(i);
  }

  /** 這個圖層改了哪些（給畫面顯示） */
  static channelsOf(l: EditLayer): LayerChannel[] {
    return CHANNELS.filter((ch) => l.delta[ch]?.some((v) => v !== 0));
  }

  /** 存成位元組（存檔、復原紀錄用） */
  toBytes(): Uint8Array {
    const channels = CHANNELS.filter((ch) => this.base[ch]);
    const meta = new TextEncoder().encode(
      JSON.stringify({
        cols: this.cols,
        rows: this.rows,
        active: this.active,
        channels,
        layers: this.layers.map(({ name, visible, opacity, delta }) => ({
          name,
          visible,
          opacity,
          channels: channels.filter((ch) => delta[ch]),
        })),
      }),
    );
    const head = Math.ceil((4 + meta.length) / 4) * 4;
    let floats = 0;
    for (const ch of channels) floats += this.base[ch]!.length;
    for (const l of this.layers) for (const ch of channels) if (l.delta[ch]) floats += l.delta[ch]!.length;
    const out = new Uint8Array(head + floats * 4);
    new DataView(out.buffer).setUint32(0, meta.length, true);
    out.set(meta, 4);
    const f = new Float32Array(out.buffer, head);
    let o = 0;
    for (const ch of channels) {
      f.set(this.base[ch]!, o);
      o += this.base[ch]!.length;
    }
    for (const l of this.layers)
      for (const ch of channels) {
        const d = l.delta[ch];
        if (!d) continue;
        f.set(d, o);
        o += d.length;
      }
    return out;
  }

  /**
   * 從位元組讀回來；格式不對或大小和地形不一樣時 null
   * @param bytes 內容
   * @param src 現在的資料（合成的結果；大小要一樣）
   */
  static fromBytes(bytes: Uint8Array, src: LayerSource | Float32Array): HeightLayers | null {
    const s = src instanceof Float32Array ? { heights: src } : src;
    try {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const len = view.getUint32(0, true);
      const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + len))) as {
        cols: number;
        rows: number;
        active: number;
        channels?: LayerChannel[];
        layers: { name: string; visible: boolean; opacity: number; channels?: LayerChannel[] }[];
      };
      const n = meta.cols * meta.rows;
      if (n !== s.heights.length || !Array.isArray(meta.layers)) return null;
      const channels = (meta.channels ?? ['heights']).filter((ch) => CHANNELS.includes(ch));
      const head = Math.ceil((4 + len) / 4) * 4;
      const all = new Float32Array(bytes.slice(head).buffer);
      const sizeOf = (ch: LayerChannel) => n * (ch === 'heights' ? 1 : 4);
      let o = 0;
      const take = (ch: LayerChannel) => {
        const a = all.slice(o, o + sizeOf(ch));
        o += sizeOf(ch);
        if (a.length !== sizeOf(ch)) throw new Error('檔案太短');
        return a;
      };
      const h = new HeightLayers(meta.cols, meta.rows, s.heights);
      h.base = {};
      h.composite = {};
      for (const ch of channels) h.base[ch] = take(ch);
      h.layers = meta.layers.map((l) => {
        const delta: EditLayer['delta'] = {};
        for (const ch of l.channels ?? ['heights']) if (channels.includes(ch)) delta[ch] = take(ch);
        return {
          name: String(l.name),
          visible: l.visible !== false,
          opacity: Math.max(0, Math.min(1, Number(l.opacity) || 0)),
          delta,
        };
      });
      h.active = Math.max(-1, Math.min(h.layers.length - 1, meta.active | 0));
      // 存檔之後地形又被改過（例如手動換了 PNG）：和合成的結果（裁切、正規化之後）比較，差的部分算到底圖
      for (const ch of channels) {
        const cur = s[ch];
        if (!cur || cur.length !== sizeOf(ch)) {
          delete h.base[ch];
          for (const l of h.layers) delete l.delta[ch];
        }
      }
      const tmp: LayerSource = { heights: new Float32Array(s.heights.length) };
      for (const ch of CHANNELS) if (ch !== 'heights' && h.base[ch]) tmp[ch] = new Uint8Array(sizeOf(ch));
      for (const ch of CHANNELS) if (h.base[ch]) h.composite[ch] = new Float32Array(sizeOf(ch));
      h.apply(tmp);
      for (const ch of CHANNELS) {
        const cur = s[ch];
        const b = h.base[ch];
        const composed = tmp[ch];
        if (!cur || !b || !composed) continue;
        for (let i = 0; i < b.length; i++) if (cur[i] !== composed[i]) b[i] += cur[i] - composed[i];
        h.composite[ch] = Float32Array.from(cur);
      }
      // 檔案裡沒有、現在有的通道：當成底圖
      for (const ch of CHANNELS) {
        const cur = s[ch];
        if (cur && !h.base[ch] && cur.length === sizeOf(ch)) {
          h.base[ch] = Float32Array.from(cur);
          h.composite[ch] = Float32Array.from(cur);
        }
      }
      return h;
    } catch {
      return null;
    }
  }
}

/**
 * 貼圖混合合成後重新正規化：每一點 8 層加起來 255（都是 0 時第一層 255）
 * @param a 第 1～4 層的合成值
 * @param b 第 5～8 層的合成值
 * @param outA 寫到這裡
 * @param outB 寫到這裡
 */
function normalizeSplat(a: Float32Array, b: Float32Array | null, outA: Uint8Array, outB: Uint8Array | null): void {
  const w = new Float32Array(8);
  for (let p = 0; p < a.length; p += 4) {
    let total = 0;
    for (let k = 0; k < 4; k++) total += w[k] = Math.max(0, a[p + k]);
    for (let k = 0; k < 4; k++) total += w[4 + k] = b ? Math.max(0, b[p + k]) : 0;
    if (total <= 0) {
      w.fill(0);
      w[0] = 1;
      total = 1;
    }
    // 四捨五入後誤差放到最大的那一層，加起來剛好 255
    let sum = 0;
    let big = 0;
    for (let k = 0; k < 8; k++) {
      w[k] = Math.round((w[k] / total) * 255);
      sum += w[k];
      if (w[k] > w[big]) big = k;
    }
    w[big] += 255 - sum;
    for (let k = 0; k < 4; k++) outA[p + k] = w[k];
    if (outB) for (let k = 0; k < 4; k++) outB[p + k] = w[4 + k];
  }
}
