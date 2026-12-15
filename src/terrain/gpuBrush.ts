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
export const GPU_HEIGHT_TOOLS: readonly HeightTool[] = [
  'raise',
  'lower',
  'smooth',
  'flatten',
  'terrace',
  'plane',
  'smudge',
  'pinch',
  'noise',
];
const TOOL_ID: Record<string, number> = {
  raise: 0,
  lower: 1,
  smooth: 2,
  flatten: 3,
  terrace: 4,
  plane: 5,
  smudge: 6,
  pinch: 7,
  noise: 8,
};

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
    clip0: tsl.uniform(new THREE.Vector3(0, 0, 0)),
    clip1: tsl.uniform(new THREE.Vector3(0, 0, 0)),
    /** 梯田：每階的高度、邊的陡度 */
    step: tsl.uniform(2),
    sharp: tsl.uniform(0.8),
    /** 斜面：第一點 (x0, z0, y0)、第二點 − 第一點 (dx, dz, dy) */
    plane0: tsl.uniform(new THREE.Vector3(0, 0, 0)),
    plane1: tsl.uniform(new THREE.Vector3(0, 0, 0)),
    /** 強度（推移） */
    strength: tsl.uniform(0),
    /** 推移：游標移動的距離 */
    mdx: tsl.uniform(0),
    mdz: tsl.uniform(0),
    /** 雜訊：大小（公尺）、種子 */
    noiseScale: tsl.uniform(10),
    seed: tsl.uniform(0),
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
      // 對稱繪製：只畫在半平面裡（z 分量是開關；和 brushClipAt 一樣，線上一半）
      const half = (cl: unknown) => {
        const v = cl as ReturnType<typeof tsl.vec3>;
        const sd = x.mul(v.x).add(z.mul(v.y));
        const k = select(sd.greaterThan(1e-6), float(1), select(sd.lessThan(-1e-6), float(0), float(0.5)));
        return select(v.z.greaterThan(0.5), k, float(1));
      };
      const w = select(u.useStamp.equal(1), shaped, round).mul(masked).mul(half(u.clip0)).mul(half(u.clip1));
      const h = at(c, r);
      // 改之前的高度在 (px, pz)（雙線性內插；推移、收縮用）
      const before = (px: ReturnType<typeof float>, pz: ReturnType<typeof float>) => {
        const fc = clamp(px.add(hm.sizeX / 2).div(hm.cellX), 0, cols - 1);
        const fr = clamp(pz.add(hm.sizeZ / 2).div(hm.cellZ), 0, rows - 1);
        const ic = min(int(fc.floor()), int(cols - 2));
        const ir = min(int(fr.floor()), int(rows - 2));
        const fu = fc.sub(float(ic));
        const fv = fr.sub(float(ir));
        const t0 = at(ic, ir)
          .mul(float(1).sub(fu))
          .add(at(ic.add(1), ir).mul(fu));
        const t1 = at(ic, ir.add(1))
          .mul(float(1).sub(fu))
          .add(at(ic.add(1), ir.add(1)).mul(fu));
        return t0.mul(float(1).sub(fv)).add(t1.mul(fv));
      };
      // 梯田（和 terrace 一樣）
      const base = h.div(u.step).floor().mul(u.step);
      const tt = h.sub(base).div(u.step);
      const edge = max(float(1).sub(u.sharp), float(1e-3));
      const uu = max(float(0), tt.sub(float(1).sub(edge)).div(edge));
      const terraced = base.add(
        u.step
          .mul(uu)
          .mul(uu)
          .mul(float(3).sub(uu.mul(2))),
      );
      // 斜面（和 planeHeight 一樣）
      const p0 = u.plane0 as unknown as ReturnType<typeof tsl.vec3>;
      const p1 = u.plane1 as unknown as ReturnType<typeof tsl.vec3>;
      const len2 = max(p1.x.mul(p1.x).add(p1.y.mul(p1.y)), float(1e-9));
      const pt = x.sub(p0.x).mul(p1.x).add(z.sub(p0.y).mul(p1.y)).div(len2);
      const planeH = p0.z.add(p1.z.mul(pt));
      // 推移：換成游標移動前在它後面的那一點的高度
      const fs = clamp(u.strength, 0, 1).mul(w);
      const smudged = h.add(
        before(x.sub(u.mdx.mul(fs)), z.sub(u.mdz.mul(fs)))
          .sub(h)
          .mul(fs),
      );
      // 收縮：從離中心比較遠的地方取高度
      const fp = min(float(0.5), u.k).mul(w);
      const pinched = before(x.add(x.sub(u.bx).mul(fp)), z.add(z.sub(u.bz).mul(fp)));
      // 雜訊：數值雜訊疊 4 層（大約 -1～1）
      const vhash = (ix: ReturnType<typeof float>, iz: ReturnType<typeof float>) =>
        tsl
          .sin(ix.mul(127.1).add(iz.mul(311.7)).add(u.seed.mul(74.7)))
          .mul(43758.5453)
          .fract()
          .mul(2)
          .sub(1);
      const vnoise = (nx: ReturnType<typeof float>, nz: ReturnType<typeof float>) => {
        const ix = nx.floor();
        const iz = nz.floor();
        const fx = nx.sub(ix);
        const fz = nz.sub(iz);
        const sx = fx.mul(fx).mul(float(3).sub(fx.mul(2)));
        const sz = fz.mul(fz).mul(float(3).sub(fz.mul(2)));
        const n00 = vhash(ix, iz);
        const n10 = vhash(ix.add(1), iz);
        const n01 = vhash(ix, iz.add(1));
        const n11 = vhash(ix.add(1), iz.add(1));
        return n00
          .add(n10.sub(n00).mul(sx))
          .add(n01.sub(n00).mul(sz))
          .add(n00.sub(n10).sub(n01).add(n11).mul(sx).mul(sz));
      };
      let fbm = float(0);
      let norm = 0;
      for (let o = 0, amp = 0.5, freq = 1; o < 4; o++, amp *= 0.5, freq *= 2) {
        fbm = fbm.add(
          vnoise(
            x
              .div(u.noiseScale)
              .mul(freq)
              .add(o * 17.3),
            z.div(u.noiseScale).mul(freq),
          ).mul(amp),
        );
        norm += amp;
      }
      const noised = h.add(fbm.div(norm).mul(u.amount).mul(w));
      let avg = float(0);
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) avg = avg.add(at(c.add(dc), r.add(dr)));
      avg = avg.div(9);
      const ease = min(float(1), u.k.mul(w).mul(4));
      const raised = h.add(u.amount.mul(w));
      const lowered = h.sub(u.amount.mul(w));
      const smoothed = h.add(avg.sub(h).mul(ease));
      const flattened = h.add(u.target.sub(h).mul(ease));
      const toward = (target: ReturnType<typeof float>) => h.add(target.sub(h).mul(ease));
      const next = select(
        u.tool.equal(0),
        raised,
        select(
          u.tool.equal(1),
          lowered,
          select(
            u.tool.equal(2),
            smoothed,
            select(
              u.tool.equal(3),
              flattened,
              select(
                u.tool.equal(4),
                toward(terraced),
                select(
                  u.tool.equal(5),
                  toward(planeH),
                  select(u.tool.equal(6), smudged, select(u.tool.equal(7), pinched, noised)),
                ),
              ),
            ),
          ),
        ),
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
    // 推移：游標沒動時不改；斜面整平：沒有斜面時不改（和 applyHeightBrush 一樣）
    if (tool === 'smudge' && Math.hypot(options.dx ?? 0, options.dz ?? 0) < 1e-6) return null;
    if (tool === 'plane' && !options.plane) return null;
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
    const clip = b.clip ?? [];
    u.clip0.value.set(clip[0]?.[0] ?? 0, clip[0]?.[1] ?? 0, clip[0] ? 1 : 0);
    u.clip1.value.set(clip[1]?.[0] ?? 0, clip[1]?.[1] ?? 0, clip[1] ? 1 : 0);
    u.cosA.value = Math.cos(b.angle ?? 0);
    u.sinA.value = Math.sin(b.angle ?? 0);
    u.amount.value = b.strength * dt;
    u.k.value = Math.min(1, b.strength * dt);
    u.target.value = options.target ?? hm.sample(b.x, b.z);
    u.step.value = Math.max(0.01, options.step ?? 2);
    u.sharp.value = Math.max(0, Math.min(1, options.sharpness ?? 0.8));
    const pl = options.plane;
    if (pl) {
      u.plane0.value.set(pl.x0, pl.z0, pl.y0);
      u.plane1.value.set(pl.x1 - pl.x0, pl.z1 - pl.z0, pl.y1 - pl.y0);
    }
    u.strength.value = b.strength;
    u.mdx.value = options.dx ?? 0;
    u.mdz.value = options.dz ?? 0;
    u.noiseScale.value = Math.max(0.01, options.noiseScale ?? b.radius);
    u.seed.value = ((options.seed ?? 0) % 1000) + 0.5;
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
