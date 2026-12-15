/**
 * 高度筆刷在 GPU 上算（WebGPU；地形編輯器畫的時候）：
 * - 開始一筆：把高度貼圖複製到 GPU 上的儲存貼圖 A，地形（與水面）的著色器改成讀 A
 * - 每一下：compute 著色器只算筆刷蓋到的範圍，讀 A、寫到 B，再把那一塊從 B 複製回 A（平滑要用改之前的值）
 * - 放開滑鼠：把這一筆改到的範圍從 A 讀回 CPU 的高度圖（存檔、物理、植被、heightAt 用），
 *   再複製回原本的高度貼圖，著色器改回讀它
 * 算法和 CPU 的 applyHeightBrush 一樣（升高、降低、平滑、整平）；雜訊筆刷在 CPU 上算。
 * 形狀（stamp）放在一張小貼圖、在著色器裡旋轉取樣；遮罩（mask）在這一筆第一次用到時在 CPU 上算成一張整塊地形的貼圖
 * （這一筆畫的過程中遮罩不變，例如坡度遮罩用的是開始畫時的坡度）。
 * 畫的過程中 CPU 的高度圖還是舊的（筆刷的圓用舊的），放開滑鼠才更新；要知道某一點現在的高度用 peek（讀回一格）。
 */
import * as THREE from 'three';
import { StorageTexture } from 'three/webgpu';
import { tsl } from '../render/tsl';
import type { BrushStamp, HeightTool, HeightToolOptions, TerrainBrush } from './brushes';
import type { GridRect, Heightmap } from './heightmap';

/** GPU 筆刷要用的繪製器功能（WebGPURenderer） */
export interface GpuBrushRenderer {
  compute(node: unknown): unknown;
  copyTextureToTexture(src: THREE.Texture, dst: THREE.Texture, region?: THREE.Box2, position?: THREE.Vector2): void;
  backend: {
    copyTextureToBuffer(
      texture: THREE.Texture,
      x: number,
      y: number,
      w: number,
      h: number,
      face: number,
    ): Promise<Float32Array>;
  };
}

/** GPU 上算得了的筆刷 */
export const GPU_HEIGHT_TOOLS: readonly HeightTool[] = ['raise', 'lower', 'smooth', 'flatten'];
const TOOL_ID: Record<string, number> = { raise: 0, lower: 1, smooth: 2, flatten: 3 };

const _region = new THREE.Box2();
const _pos = new THREE.Vector2();

function storage(w: number, h: number): StorageTexture {
  const t = new StorageTexture(w, h);
  t.format = THREE.RedFormat;
  t.type = THREE.FloatType;
  t.minFilter = t.magFilter = THREE.NearestFilter;
  t.generateMipmaps = false;
  return t;
}

/** 一塊地形的 GPU 筆刷 */
export class GpuHeightBrush {
  private readonly a: StorageTexture;
  private readonly b: StorageTexture;
  private readonly u = {
    c0: tsl.uniform(0, 'int'),
    r0: tsl.uniform(0, 'int'),
    w: tsl.uniform(1, 'int'),
    tool: tsl.uniform(0, 'int'),
    bx: tsl.uniform(0),
    bz: tsl.uniform(0),
    radius: tsl.uniform(1),
    inner: tsl.uniform(0),
    amount: tsl.uniform(0),
    k: tsl.uniform(0),
    target: tsl.uniform(0),
    useStamp: tsl.uniform(0, 'int'),
    stampN: tsl.uniform(2, 'int'),
    cosA: tsl.uniform(1),
    sinA: tsl.uniform(0),
    useMask: tsl.uniform(0, 'int'),
  };
  /** 形狀圖（換形狀時換 value） */
  private readonly stampTex = new THREE.DataTexture(new Float32Array(4), 2, 2, THREE.RedFormat, THREE.FloatType);
  private readonly stampNode = tsl.texture(this.stampTex);
  private stampOf: unknown = null;
  /** 遮罩（整塊地形，這一筆第一次用到時算） */
  private readonly maskTex: THREE.DataTexture;
  private readonly maskNode: ReturnType<typeof tsl.texture>;
  private maskOf: unknown = null;
  private readonly node: { count: number | null };
  /** 這一筆改到的範圍（放開滑鼠時讀回 CPU） */
  private dirty: GridRect | null = null;
  private active = false;

  /**
   * @param renderer WebGPURenderer
   * @param hm 高度圖（格點數、格子大小）
   * @param heights 原本的高度貼圖
   * @param display 地形著色器讀的貼圖節點（換它的 value 就換讀哪一張）
   */
  constructor(
    private readonly renderer: GpuBrushRenderer,
    private readonly hm: Heightmap,
    private readonly heights: THREE.DataTexture,
    private readonly display: { value: THREE.Texture },
  ) {
    this.a = storage(hm.cols, hm.rows);
    this.b = storage(hm.cols, hm.rows);
    this.maskTex = new THREE.DataTexture(
      new Float32Array(hm.cols * hm.rows),
      hm.cols,
      hm.rows,
      THREE.RedFormat,
      THREE.FloatType,
    );
    this.maskNode = tsl.texture(this.maskTex);
    for (const t of [this.stampTex, this.maskTex]) {
      t.minFilter = t.magFilter = THREE.NearestFilter;
      t.generateMipmaps = false;
      t.needsUpdate = true;
    }
    const {
      Fn,
      textureLoad,
      textureStore,
      ivec2,
      uvec2,
      int,
      float,
      vec4,
      clamp,
      min,
      max,
      sqrt,
      select,
      instanceIndex,
    } = tsl;
    const u = this.u;
    const a = this.a;
    const cols = hm.cols;
    const rows = hm.rows;
    const at = (c: unknown, r: unknown) =>
      textureLoad(a, ivec2(clamp(c, int(0), int(cols - 1)), clamp(r, int(0), int(rows - 1)))).r;
    this.node = Fn(() => {
      const i = int(instanceIndex);
      const c = u.c0.add(i.mod(u.w));
      const r = u.r0.add(i.div(u.w));
      const x = float(c)
        .mul(hm.cellX)
        .sub(hm.sizeX / 2);
      const z = float(r)
        .mul(hm.cellZ)
        .sub(hm.sizeZ / 2);
      const dx = x.sub(u.bx);
      const dz = z.sub(u.bz);
      const d = sqrt(dx.mul(dx).add(dz.mul(dz)));
      // 和 brushWeight 一樣：inner 以內 1，之後平滑降到半徑處 0
      const t = clamp(d.sub(u.inner).div(max(u.radius.sub(u.inner), float(1e-6))), 0, 1);
      const round = select(d.greaterThanEqual(u.radius), float(0), float(1).sub(t.mul(t).mul(float(3).sub(t.mul(2)))));
      // 形狀圖：和 brushWeightAt 一樣轉回形狀圖的座標（-1～1），雙線性取樣
      const su = dx.mul(u.cosA).add(dz.mul(u.sinA)).div(u.radius);
      const sv = dx.mul(u.sinA).negate().add(dz.mul(u.cosA)).div(u.radius);
      const n1 = float(u.stampN.sub(1));
      const fx = clamp(su.add(1).mul(0.5).mul(n1), 0, n1);
      const fy = clamp(sv.add(1).mul(0.5).mul(n1), 0, n1);
      const x0 = min(int(fx.floor()), u.stampN.sub(2));
      const y0 = min(int(fy.floor()), u.stampN.sub(2));
      const tx = fx.sub(float(x0));
      const ty = fy.sub(float(y0));
      const sAt = (xx: unknown, yy: unknown) => this.stampNode.load(ivec2(xx, yy)).r;
      const top = sAt(x0, y0)
        .mul(float(1).sub(tx))
        .add(sAt(x0.add(1), y0).mul(tx));
      const bottom = sAt(x0, y0.add(1))
        .mul(float(1).sub(tx))
        .add(sAt(x0.add(1), y0.add(1)).mul(tx));
      const inside = su.abs().lessThan(1).and(sv.abs().lessThan(1));
      const shaped = select(inside, top.mul(float(1).sub(ty)).add(bottom.mul(ty)), float(0));
      const masked = select(u.useMask.equal(1), clamp(this.maskNode.load(ivec2(c, r)).r, 0, 1), float(1));
      const w = select(u.useStamp.equal(1), shaped, round).mul(masked);
      const h = at(c, r);
      let avg = float(0);
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) avg = avg.add(at(c.add(dc), r.add(dr)));
      avg = avg.div(9);
      const ease = min(float(1), u.k.mul(w).mul(4));
      const raised = h.add(u.amount.mul(w));
      const lowered = h.sub(u.amount.mul(w));
      const smoothed = h.add(avg.sub(h).mul(ease));
      const flattened = h.add(u.target.sub(h).mul(ease));
      const next = select(
        u.tool.equal(0),
        raised,
        select(u.tool.equal(1), lowered, select(u.tool.equal(2), smoothed, flattened)),
      );
      textureStore(this.b, uvec2(c, r), vec4(next, 0, 0, 1));
    })().compute(1) as unknown as { count: number | null };
  }

  /** 這種筆刷在 GPU 上算得了 */
  static supports(tool: HeightTool): boolean {
    return GPU_HEIGHT_TOOLS.includes(tool);
  }

  /** 開始一筆：高度貼圖複製到 A，著色器改讀 A */
  begin(): void {
    if (this.active) return;
    this.renderer.copyTextureToTexture(this.heights, this.a);
    this.display.value = this.a;
    this.active = true;
  }

  /**
   * 畫一下（和 applyHeightBrush 一樣的參數）
   * @returns 改到的格點範圍；在地形外面時 null
   */
  apply(tool: HeightTool, b: TerrainBrush, dt: number, options: HeightToolOptions = {}): GridRect | null {
    const first = !this.active;
    if (!this.active) this.begin();
    const hm = this.hm;
    // 形狀圖旋轉時，正方形的角在 √2 × 半徑
    const reach = b.stamp ? b.radius * Math.SQRT2 : b.radius;
    const c0 = Math.max(0, Math.floor(hm.colOf(b.x - reach)));
    const c1 = Math.min(hm.cols - 1, Math.ceil(hm.colOf(b.x + reach)));
    const r0 = Math.max(0, Math.floor(hm.rowOf(b.z - reach)));
    const r1 = Math.min(hm.rows - 1, Math.ceil(hm.rowOf(b.z + reach)));
    this.setStamp(b.stamp ?? null);
    this.setMask(b.mask ?? null, first);
    if (c0 > c1 || r0 > r1) return null;
    const rect = { c0, r0, c1, r1 };
    const u = this.u;
    u.c0.value = c0;
    u.r0.value = r0;
    u.w.value = c1 - c0 + 1;
    u.tool.value = TOOL_ID[tool] ?? 0;
    u.bx.value = b.x;
    u.bz.value = b.z;
    u.radius.value = b.radius;
    u.inner.value = b.radius * (1 - Math.max(0, Math.min(1, b.falloff)));
    u.cosA.value = Math.cos(b.angle ?? 0);
    u.sinA.value = Math.sin(b.angle ?? 0);
    u.amount.value = b.strength * dt;
    u.k.value = Math.min(1, b.strength * dt);
    u.target.value = options.target ?? hm.sample(b.x, b.z);
    this.node.count = (c1 - c0 + 1) * (r1 - r0 + 1);
    this.renderer.compute(this.node);
    // 改好的那一塊放回 A（下一下、畫面都讀 A）
    _region.min.set(c0, r0);
    _region.max.set(c1 + 1, r1 + 1);
    _pos.set(c0, r0);
    this.renderer.copyTextureToTexture(this.b, this.a, _region, _pos);
    this.dirty = this.dirty
      ? {
          c0: Math.min(this.dirty.c0, c0),
          r0: Math.min(this.dirty.r0, r0),
          c1: Math.max(this.dirty.c1, c1),
          r1: Math.max(this.dirty.r1, r1),
        }
      : rect;
    return rect;
  }

  /**
   * 畫的過程中讀回一點現在的高度（離 (x, z) 最近的格點；沒有在畫時 null，用 CPU 的高度圖就好）
   * @param x 地形座標的 x
   * @param z 地形座標的 z
   */
  async peek(x: number, z: number): Promise<number | null> {
    if (!this.active) return null;
    const hm = this.hm;
    const c = Math.max(0, Math.min(hm.cols - 1, Math.round(hm.colOf(x))));
    const r = Math.max(0, Math.min(hm.rows - 1, Math.round(hm.rowOf(z))));
    const data = await this.renderer.backend.copyTextureToBuffer(this.a, c, r, 1, 1, 0);
    return data[0] ?? null;
  }

  /** 換形狀圖（同一個形狀不重新上傳） */
  private setStamp(stamp: BrushStamp | null): void {
    const u = this.u;
    u.useStamp.value = stamp ? 1 : 0;
    if (!stamp || stamp === this.stampOf) return;
    this.stampOf = stamp;
    const t = new THREE.DataTexture(stamp.data.slice(), stamp.size, stamp.size, THREE.RedFormat, THREE.FloatType);
    t.minFilter = t.magFilter = THREE.NearestFilter;
    t.generateMipmaps = false;
    t.needsUpdate = true;
    const old = this.stampNode.value;
    this.stampNode.value = t;
    if (old !== this.stampTex) old.dispose();
    u.stampN.value = stamp.size;
  }

  /** 遮罩：這一筆第一次用到時算（之後同一筆裡不重算，遮罩函式每一下都換新的也一樣） */
  private setMask(mask: ((x: number, z: number) => number) | null, first: boolean): void {
    this.u.useMask.value = mask ? 1 : 0;
    if (!mask || (!first && this.maskOf)) return;
    this.maskOf = mask;
    const hm = this.hm;
    const data = this.maskTex.image.data as Float32Array;
    for (let r = 0; r < hm.rows; r++) {
      const z = hm.zOf(r);
      for (let c = 0; c < hm.cols; c++) data[r * hm.cols + c] = mask(hm.xOf(c), z);
    }
    this.maskTex.needsUpdate = true;
  }

  /**
   * 放開滑鼠：改到的範圍讀回 CPU 的高度圖，複製回原本的高度貼圖，著色器改回讀它
   * @returns 這一筆改到的範圍（沒有改到時 null）
   */
  async end(): Promise<GridRect | null> {
    if (!this.active) return null;
    const rect = this.dirty;
    this.dirty = null;
    if (rect) {
      const w = rect.c1 - rect.c0 + 1;
      const h = rect.r1 - rect.r0 + 1;
      const data = await this.renderer.backend.copyTextureToBuffer(this.a, rect.c0, rect.r0, w, h, 0);
      // 每一列對齊 256 位元組
      const stride = Math.ceil((w * 4) / 256) * 64;
      const hm = this.hm;
      for (let r = 0; r < h; r++)
        hm.data.set(data.subarray(r * stride, r * stride + w), (rect.r0 + r) * hm.cols + rect.c0);
      _region.min.set(rect.c0, rect.r0);
      _region.max.set(rect.c1 + 1, rect.r1 + 1);
      _pos.set(rect.c0, rect.r0);
      this.renderer.copyTextureToTexture(this.a, this.heights, _region, _pos);
    }
    this.display.value = this.heights;
    this.active = false;
    this.maskOf = null;
    return rect;
  }

  /** 釋放 GPU 上的貼圖 */
  dispose(): void {
    if (this.active) this.display.value = this.heights;
    this.a.dispose();
    this.b.dispose();
    this.maskTex.dispose();
    if (this.stampNode.value !== this.stampTex) this.stampNode.value.dispose();
    this.stampTex.dispose();
  }
}
