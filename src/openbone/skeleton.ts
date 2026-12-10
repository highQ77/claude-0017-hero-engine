/**
 * 骨架的執行期：骨頭的世界變換、IK、插槽與附件的頂點、動畫取樣與混合。
 *
 * 和 Spine 一樣的骨頭數學（Y 向上、角度逆時針）：每根骨頭的世界變換是 2×2 矩陣 [a b; c d] 加上位置 (worldX, worldY)。
 * 每幀的流程：reset()（回到設定姿勢）→ 套用動畫（applyAnimation，可以帶混合比例）→ update()（世界變換、IK）。
 */
import type {
  OBoneAnimationData,
  OBoneAttachment,
  OBoneBoneData,
  OBoneCurve,
  OBoneDocument,
  OBoneIkData,
  OBoneKey,
  OBoneMeshAttachment,
  OBoneRegionAttachment,
  OBoneSlotData,
} from './types';

const DEG = Math.PI / 180;

/** 骨頭可以做動畫的數值屬性 */
export const BONE_PROPS = ['x', 'y', 'rotation', 'scaleX', 'scaleY', 'shearX', 'shearY'] as const;
export type BoneProp = (typeof BONE_PROPS)[number];

/** 執行期的骨頭 */
export class OBoneBone {
  /** 檔案裡的設定 */
  readonly data: OBoneBoneData;
  /** 父骨頭（根骨頭是 null） */
  parent: OBoneBone | null = null;
  /** 子骨頭 */
  readonly children: OBoneBone[] = [];
  /** 目前的位置 X（父骨頭空間；動畫套用在這裡） */
  x = 0;
  /** 目前的位置 Y（父骨頭空間） */
  y = 0;
  /** 目前的旋轉（度） */
  rotation = 0;
  /** 目前的 X 縮放 */
  scaleX = 1;
  /** 目前的 Y 縮放 */
  scaleY = 1;
  /** 目前的 X 歪斜（度） */
  shearX = 0;
  /** 目前的 Y 歪斜（度） */
  shearY = 0;
  /** 世界變換矩陣 [a b; c d] 的 a（X 軸方向的 x） */
  a = 1;
  /** 世界變換矩陣的 b（Y 軸方向的 x） */
  b = 0;
  /** 世界變換矩陣的 c（X 軸方向的 y） */
  c = 0;
  /** 世界變換矩陣的 d（Y 軸方向的 y） */
  d = 1;
  /** 世界座標 X */
  worldX = 0;
  /** 世界座標 Y（向上） */
  worldY = 0;

  /**
   * @param data 檔案裡的設定
   */
  constructor(data: OBoneBoneData) {
    this.data = data;
    this.setToSetup();
  }

  /** 骨頭名稱 */
  get name(): string {
    return this.data.name;
  }

  /** 區域變換回到設定姿勢 */
  setToSetup(): void {
    const d = this.data;
    this.x = d.x ?? 0;
    this.y = d.y ?? 0;
    this.rotation = d.rotation ?? 0;
    this.scaleX = d.scaleX ?? 1;
    this.scaleY = d.scaleY ?? 1;
    this.shearX = d.shearX ?? 0;
    this.shearY = d.shearY ?? 0;
  }

  /** 世界旋轉角度（度，X 軸方向） */
  get worldRotation(): number {
    return Math.atan2(this.c, this.a) / DEG;
  }

  /** 世界縮放（X 軸長度） */
  get worldScaleX(): number {
    return Math.hypot(this.a, this.c);
  }

  /** 依父骨頭與區域變換算出世界變換 */
  updateWorld(): void {
    const rx = (this.rotation + this.shearX) * DEG;
    const ry = (this.rotation + 90 + this.shearY) * DEG;
    const la = Math.cos(rx) * this.scaleX;
    const lb = Math.cos(ry) * this.scaleY;
    const lc = Math.sin(rx) * this.scaleX;
    const ld = Math.sin(ry) * this.scaleY;
    const p = this.parent;
    if (!p) {
      this.a = la;
      this.b = lb;
      this.c = lc;
      this.d = ld;
      this.worldX = this.x;
      this.worldY = this.y;
      return;
    }
    this.worldX = p.a * this.x + p.b * this.y + p.worldX;
    this.worldY = p.c * this.x + p.d * this.y + p.worldY;
    const inherit = this.data.inherit ?? 'normal';
    if (inherit === 'onlyTranslation') {
      this.a = la;
      this.b = lb;
      this.c = lc;
      this.d = ld;
      return;
    }
    let pa = p.a;
    let pb = p.b;
    let pc = p.c;
    let pd = p.d;
    if (inherit === 'noRotationOrReflection' || inherit === 'noScale' || inherit === 'noScaleOrReflection') {
      // 簡化：只保留父骨頭的旋轉（noScale）或只保留縮放（noRotation）
      const sx = Math.hypot(pa, pc);
      const sy = Math.hypot(pb, pd);
      if (inherit === 'noRotationOrReflection') {
        pa = sx;
        pb = 0;
        pc = 0;
        pd = sy;
      } else {
        const r = Math.atan2(pc, pa);
        pa = Math.cos(r);
        pc = Math.sin(r);
        pb = -pc;
        pd = pa;
        if (inherit === 'noScale' && p.a * p.d - p.b * p.c < 0) {
          pb = -pb;
          pd = -pd;
        }
      }
    }
    this.a = pa * la + pb * lc;
    this.b = pa * lb + pb * ld;
    this.c = pc * la + pd * lc;
    this.d = pc * lb + pd * ld;
  }

  /**
   * 骨頭空間的點 → 世界座標
   * @param x 骨頭空間 X
   * @param y 骨頭空間 Y
   * @param out 放結果的物件（也是回傳值）
   */
  localToWorld(x: number, y: number, out: { x: number; y: number }): { x: number; y: number } {
    out.x = this.a * x + this.b * y + this.worldX;
    out.y = this.c * x + this.d * y + this.worldY;
    return out;
  }

  /**
   * 世界座標 → 骨頭空間
   * @param x 世界 X
   * @param y 世界 Y
   * @param out 放結果的物件（也是回傳值）
   */
  worldToLocal(x: number, y: number, out: { x: number; y: number }): { x: number; y: number } {
    const det = this.a * this.d - this.b * this.c || 1e-9;
    const dx = x - this.worldX;
    const dy = y - this.worldY;
    out.x = (dx * this.d - dy * this.b) / det;
    out.y = (dy * this.a - dx * this.c) / det;
    return out;
  }
}

/** 顏色字串（#rgb、#rrggbb、#rrggbbaa）→ [r, g, b, a]（0~1） */
export function parseColor(hex: string | null | undefined): [number, number, number, number] {
  if (hex?.[0] !== '#') return [1, 1, 1, 1];
  let h = hex.slice(1);
  if (h.length === 3 || h.length === 4) h = [...h].map((c) => c + c).join('');
  const n = (i: number) => Number.parseInt(h.slice(i, i + 2), 16) / 255;
  const out: [number, number, number, number] = [n(0), n(2), n(4), h.length >= 8 ? n(6) : 1];
  return out.map((v) => (Number.isFinite(v) ? v : 1)) as [number, number, number, number];
}

/** 執行期的插槽 */
export class OBoneSlot {
  /** 檔案裡的設定 */
  readonly data: OBoneSlotData;
  /** 插槽所在的骨頭 */
  readonly bone: OBoneBone;
  /** 目前的顏色（可以做動畫） */
  color: [number, number, number, number];
  /** 目前顯示的附件名稱 */
  attachmentName: string | null;

  /**
   * @param data 檔案裡的設定
   * @param bone 插槽所在的骨頭
   */
  constructor(data: OBoneSlotData, bone: OBoneBone) {
    this.data = data;
    this.bone = bone;
    this.color = parseColor(data.color);
    this.attachmentName = data.attachment;
  }

  /** 插槽名稱 */
  get name(): string {
    return this.data.name;
  }

  /** 顏色、附件回到設定 */
  setToSetup(): void {
    this.color = parseColor(this.data.color);
    this.attachmentName = this.data.attachment;
  }
}

/** 執行期的 IK */
interface IkConstraint {
  data: OBoneIkData;
  bones: OBoneBone[];
  target: OBoneBone;
  mix: number;
}

// ───────── 曲線 ─────────

/** 三次貝茲（CSS cubic-bezier）：x → y */
function bezier(curve: number[], x: number): number {
  const [x1, y1, x2, y2] = curve;
  // 牛頓法 + 二分法求參數 t
  let t = x;
  for (let i = 0; i < 8; i++) {
    const cx = 3 * x1 * t * (1 - t) ** 2 + 3 * x2 * t * t * (1 - t) + t ** 3 - x;
    const dx = 3 * x1 * (1 - t) ** 2 + 6 * (x2 - x1) * t * (1 - t) + 3 * (1 - x2) * t * t;
    if (Math.abs(cx) < 1e-5) break;
    if (Math.abs(dx) < 1e-6) break;
    t -= cx / dx;
  }
  if (t < 0 || t > 1 || !Number.isFinite(t)) {
    let lo = 0;
    let hi = 1;
    t = x;
    for (let i = 0; i < 30; i++) {
      const cx = 3 * x1 * t * (1 - t) ** 2 + 3 * x2 * t * t * (1 - t) + t ** 3;
      if (cx < x) lo = t;
      else hi = t;
      t = (lo + hi) / 2;
    }
  }
  return 3 * y1 * t * (1 - t) ** 2 + 3 * y2 * t * t * (1 - t) + t ** 3;
}

/** 曲線的進度（0~1）→ 數值的比例 */
function ease(curve: OBoneCurve | undefined, x: number): number {
  if (curve === 'stepped') return 0;
  if (Array.isArray(curve) && curve.length >= 4) return bezier(curve, x);
  return x;
}

/** 找到 time 所在的關鍵影格（最後一個 time ≤ t 的編號；比第一個早時是 -1） */
function keyIndex(keys: OBoneKey[], t: number): number {
  let lo = 0;
  let hi = keys.length - 1;
  if (t < keys[0].time) return -1;
  if (t >= keys[hi].time) return hi;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (keys[mid].time <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** 數值時間軸在 t 的值 */
function sampleNumber(keys: OBoneKey[], t: number): number {
  const i = keyIndex(keys, t);
  if (i < 0) return Number(keys[0].value);
  const k = keys[i];
  const next = keys[i + 1];
  if (!next || next.time <= k.time) return Number(k.value);
  const p = ease(k.curve, (t - k.time) / (next.time - k.time));
  return Number(k.value) + (Number(next.value) - Number(k.value)) * p;
}

/** 顏色時間軸在 t 的值 */
function sampleColor(keys: OBoneKey[], t: number): [number, number, number, number] {
  const i = keyIndex(keys, t);
  const k = keys[Math.max(0, i)];
  const a = parseColor(String(k.value));
  const next = keys[i + 1];
  if (i < 0 || !next || next.time <= k.time) return a;
  const b = parseColor(String(next.value));
  const p = ease(k.curve, (t - k.time) / (next.time - k.time));
  return [a[0] + (b[0] - a[0]) * p, a[1] + (b[1] - a[1]) * p, a[2] + (b[2] - a[2]) * p, a[3] + (b[3] - a[3]) * p];
}

/** 解出的世界頂點（給繪製用） */
/**
 * 附件在 GPU 上蒙皮用的資料（不隨姿勢變；OBonePlayer 只在附件、繪製順序改變時重建頂點）：
 * 每個頂點最多 4 根骨頭（超過時取權重最大的 4 根、重新正規化），每根是骨頭的編號（bones 的索引）、
 * 骨頭空間的座標與權重。
 */
export interface SlotSkin {
  attachment: OBoneRegionAttachment | OBoneMeshAttachment;
  /** 每個頂點 4 根骨頭的編號（bones 的索引） */
  bones: Float32Array;
  /** 每個頂點 4 根骨頭的骨頭空間 X、Y、權重 */
  x: Float32Array;
  y: Float32Array;
  weights: Float32Array;
  uvs: ArrayLike<number>;
  triangles: ArrayLike<number>;
  /** 附件自己的顏色（不含插槽的顏色：插槽的顏色每幀另外傳給 GPU） */
  color: [number, number, number, number];
}

export interface SlotGeometry {
  slot: OBoneSlot;
  attachment: OBoneRegionAttachment | OBoneMeshAttachment;
  /** 世界座標 x, y, x, y… */
  positions: Float32Array;
  /** 圖片上的 UV（0~1，V 向下；繪製時再換算到圖集） */
  uvs: Float32Array | number[];
  triangles: number[] | Uint16Array;
  /** 顏色 = 插槽 × 附件 */
  color: [number, number, number, number];
}

const QUAD_UVS = [0, 1, 1, 1, 1, 0, 0, 0];
const QUAD_TRIS = new Uint16Array([0, 1, 2, 2, 3, 0]);

/** 骨架：骨頭、插槽、IK、皮膚 */
export class OBoneSkeleton {
  /** 動畫文件 */
  readonly doc: OBoneDocument;
  /** 骨頭（父骨頭在前） */
  readonly bones: OBoneBone[] = [];
  /** 插槽（繪製順序） */
  readonly slots: OBoneSlot[] = [];
  private readonly boneById = new Map<string, OBoneBone>();
  /** 骨頭 → bones 的索引（GPU 蒙皮用） */
  private readonly boneIndex = new Map<OBoneBone, number>();
  /** 附件 → 蒙皮資料（附件的資料不變，算一次就好） */
  private readonly skins = new WeakMap<object, SlotSkin>();
  private readonly boneByName = new Map<string, OBoneBone>();
  private readonly slotById = new Map<string, OBoneSlot>();
  private readonly ik: IkConstraint[] = [];
  private readonly ikById = new Map<string, IkConstraint>();
  /** 目前的皮膚：插槽 id → 附件名稱 → 附件（預設皮膚墊底） */
  private skin = new Map<string, Map<string, OBoneAttachment>>();
  private readonly tmp = { x: 0, y: 0 };

  /**
   * @param doc 動畫文件
   */
  constructor(doc: OBoneDocument) {
    this.doc = doc;
    const datas = doc.skeleton.bones;
    for (const d of datas) {
      const b = new OBoneBone(d);
      this.boneById.set(d.id, b);
      if (!this.boneByName.has(d.name)) this.boneByName.set(d.name, b);
    }
    // 父骨頭排在前面（檔案的順序不一定）
    const added = new Set<OBoneBone>();
    const add = (b: OBoneBone, depth = 0): void => {
      if (added.has(b) || depth > datas.length) return;
      const p = b.data.parent ? this.boneById.get(b.data.parent) : undefined;
      if (p && p !== b) {
        add(p, depth + 1);
        b.parent = p;
        p.children.push(b);
      }
      added.add(b);
      this.bones.push(b);
    };
    for (const d of datas) add(this.boneById.get(d.id)!);
    for (const d of doc.skeleton.slots) {
      const bone = this.boneById.get(d.bone) ?? this.bones[0];
      if (!bone) continue;
      const s = new OBoneSlot(d, bone);
      this.slots.push(s);
      this.slotById.set(d.id, s);
    }
    for (const d of doc.skeleton.ik) {
      const bones = d.bones.map((id) => this.boneById.get(id)).filter((b): b is OBoneBone => !!b);
      const target = this.boneById.get(d.target);
      if (!target || bones.length < 1 || bones.length > 2) continue;
      const c: IkConstraint = { data: d, bones, target, mix: d.mix ?? 1 };
      this.ik.push(c);
      this.ikById.set(d.id, c);
    }
    this.setSkin(doc.skeleton.skins[0]?.name ?? null);
    this.update();
  }

  /** 皮膚名稱（第一個是預設皮膚） */
  get skinNames(): string[] {
    return this.doc.skeleton.skins.map((s) => s.name);
  }

  /**
   * 換皮膚：預設皮膚（第一個）墊底，指定的皮膚覆蓋同名的附件
   * @param name 皮膚名稱；null 只用預設皮膚
   */
  setSkin(name: string | null): void {
    const skins = this.doc.skeleton.skins;
    const map = new Map<string, Map<string, OBoneAttachment>>();
    const apply = (s: (typeof skins)[number] | undefined): void => {
      if (!s) return;
      for (const [slotId, atts] of Object.entries(s.attachments ?? {})) {
        let m = map.get(slotId);
        if (!m) map.set(slotId, (m = new Map()));
        for (const [n, a] of Object.entries(atts)) m.set(n, a);
      }
    };
    apply(skins[0]);
    if (name) apply(skins.find((s) => s.name === name));
    this.skin = map;
  }

  /**
   * 用 id 或名稱找骨頭
   * @param idOrName 骨頭的 id 或名稱
   */
  findBone(idOrName: string): OBoneBone | undefined {
    return this.boneById.get(idOrName) ?? this.boneByName.get(idOrName);
  }

  /**
   * 用 id 或名稱找插槽
   * @param idOrName 插槽的 id 或名稱
   */
  findSlot(idOrName: string): OBoneSlot | undefined {
    return this.slotById.get(idOrName) ?? this.slots.find((s) => s.name === idOrName);
  }

  /**
   * 插槽的附件（目前皮膚裡的）
   * @param slot 插槽
   * @param name 附件名稱（預設是插槽目前顯示的）
   */
  attachment(slot: OBoneSlot, name: string | null = slot.attachmentName): OBoneAttachment | undefined {
    return name ? this.skin.get(slot.data.id)?.get(name) : undefined;
  }

  /**
   * 插槽在目前皮膚裡的所有附件
   * @param slot 插槽
   */
  attachments(slot: OBoneSlot): OBoneAttachment[] {
    return [...(this.skin.get(slot.data.id)?.values() ?? [])];
  }

  /** 回到設定姿勢（每幀套用動畫前） */
  reset(): void {
    for (const b of this.bones) b.setToSetup();
    for (const s of this.slots) s.setToSetup();
    for (const c of this.ik) c.mix = c.data.mix ?? 1;
  }

  /**
   * 套用動畫的一個時間點
   * @param anim 動畫
   * @param time 時間（秒）
   * @param alpha 混合比例：1 直接取代，0.3 表示目前的姿勢往動畫的值移動 30%
   */
  applyAnimation(anim: OBoneAnimationData, time: number, alpha = 1): void {
    if (alpha <= 0) return;
    for (const tl of anim.timelines) {
      const keys = tl.keys;
      if (!keys?.length) continue;
      if (tl.target === 'bone') {
        const b = this.boneById.get(tl.id);
        const prop = tl.property as BoneProp;
        if (!b || !BONE_PROPS.includes(prop)) continue;
        const v = sampleNumber(keys, time);
        b[prop] = alpha >= 1 ? v : b[prop] + (v - b[prop]) * alpha;
      } else if (tl.target === 'slot') {
        const s = this.slotById.get(tl.id);
        if (!s) continue;
        if (tl.property === 'attachment') {
          // 附件不能混合：比例過半才換
          if (alpha >= 0.5) {
            const i = keyIndex(keys, time);
            s.attachmentName = (keys[Math.max(0, i)].value as string | null) ?? null;
          }
        } else if (tl.property === 'color') {
          const c = sampleColor(keys, time);
          for (let i = 0; i < 4; i++) s.color[i] += (c[i] - s.color[i]) * alpha;
        } else if (tl.property === 'alpha') {
          s.color[3] += (sampleNumber(keys, time) - s.color[3]) * alpha;
        }
      } else if (tl.target === 'ik' && tl.property === 'mix') {
        const c = this.ikById.get(tl.id);
        if (c) c.mix += (sampleNumber(keys, time) - c.mix) * alpha;
      }
    }
  }

  /** 算出所有骨頭的世界變換，再套用 IK */
  update(): void {
    for (const b of this.bones) b.updateWorld();
    for (const c of this.ik) {
      if (c.mix <= 0) continue;
      if (c.bones.length === 1) this.solveOne(c);
      else this.solveTwo(c);
      // IK 改了區域旋轉：重算受影響的骨頭（含子骨頭）
      this.updateFrom(c.bones[0]);
    }
  }

  private updateFrom(bone: OBoneBone): void {
    bone.updateWorld();
    for (const ch of bone.children) this.updateFrom(ch);
  }

  /** 父骨頭的世界旋轉（度）；沒有父骨頭時是 0 */
  private parentRotation(b: OBoneBone): number {
    return b.parent ? b.parent.worldRotation : 0;
  }

  /** 單骨 IK：骨頭轉向目標 */
  private solveOne(c: IkConstraint): void {
    const b = c.bones[0];
    const t = c.target;
    const angle = Math.atan2(t.worldY - b.worldY, t.worldX - b.worldX) / DEG;
    const local = angle - this.parentRotation(b) - b.shearX;
    b.rotation += wrap(local - b.rotation) * c.mix;
  }

  /** 雙骨 IK（大腿＋小腿、上臂＋前臂）：餘弦定理 */
  private solveTwo(c: IkConstraint): void {
    const [p, ch] = c.bones;
    const t = c.target;
    const bend = c.data.bendPositive ? 1 : -1;
    // 子骨頭的根在父骨頭空間的位置（可能不在 X 軸上）
    const offset = Math.atan2(ch.y, ch.x);
    const l1 = Math.hypot(ch.worldX - p.worldX, ch.worldY - p.worldY);
    const l2 = ch.data.length * ch.worldScaleX;
    const dx = t.worldX - p.worldX;
    const dy = t.worldY - p.worldY;
    let dd = Math.hypot(dx, dy);
    if (l1 < 1e-4 || l2 < 1e-4) {
      this.solveOne({ ...c, bones: [p] });
      return;
    }
    // 軟化：接近伸直時慢慢放鬆，避免膝蓋突然打直
    const soft = c.data.softness ?? 0;
    const max = l1 + l2;
    if (soft > 0 && dd > max - soft) {
      const s = 1 - (soft * Math.exp((max - soft - dd) / soft)) / dd;
      dd = Math.max(1e-4, Math.min(max, dd * s));
    }
    if (!c.data.stretch) dd = Math.min(dd, max * 0.99999);
    dd = Math.max(dd, Math.abs(l1 - l2) + 1e-4);
    let cos2 = (dd * dd - l1 * l1 - l2 * l2) / (2 * l1 * l2);
    cos2 = Math.max(-1, Math.min(1, cos2));
    const a2 = Math.acos(cos2) * bend;
    const dir = Math.atan2(dy, dx);
    const a1 = dir - Math.atan2(l2 * Math.sin(a2), l1 + l2 * Math.cos(a2));
    // 父骨頭：讓「父骨頭根 → 子骨頭根」指向 a1
    const pWorld = a1 / DEG - offset / DEG;
    const pLocal = pWorld - this.parentRotation(p) - p.shearX;
    p.rotation += wrap(pLocal - p.rotation) * c.mix;
    this.updateFrom(p);
    // 子骨頭：從膝蓋指向目標（a1 + a2）
    const cWorld = (a1 + a2) / DEG;
    const cLocal = cWorld - p.worldRotation - ch.shearX;
    ch.rotation += wrap(cLocal - ch.rotation) * c.mix;
  }

  /**
   * 一個插槽目前附件的世界頂點（沒有可畫的附件時是 null）
   * @param slot 插槽
   */
  geometry(slot: OBoneSlot): SlotGeometry | null {
    const att = this.attachment(slot);
    if (!att) return null;
    const ac = parseColor((att as { color?: string }).color);
    const sc = slot.color;
    const color: [number, number, number, number] = [sc[0] * ac[0], sc[1] * ac[1], sc[2] * ac[2], sc[3] * ac[3]];
    const tmp = this.tmp;
    if (att.type === 'region') {
      const r = att as OBoneRegionAttachment;
      const bone = slot.bone;
      const cos = Math.cos((r.rotation ?? 0) * DEG);
      const sin = Math.sin((r.rotation ?? 0) * DEG);
      const hw = (r.width * (r.scaleX ?? 1)) / 2;
      const hh = (r.height * (r.scaleY ?? 1)) / 2;
      // 左下、右下、右上、左上（UV 的 V 向下：左下是 (0,1)）
      const corners = [-hw, -hh, hw, -hh, hw, hh, -hw, hh];
      const positions = new Float32Array(8);
      for (let i = 0; i < 4; i++) {
        const lx = corners[i * 2];
        const ly = corners[i * 2 + 1];
        bone.localToWorld(r.x + lx * cos - ly * sin, r.y + lx * sin + ly * cos, tmp);
        positions[i * 2] = tmp.x;
        positions[i * 2 + 1] = tmp.y;
      }
      return { slot, attachment: r, positions, uvs: QUAD_UVS, triangles: QUAD_TRIS, color };
    }
    if (att.type === 'mesh') {
      const m = att as OBoneMeshAttachment;
      const n = m.uvs.length / 2;
      const positions = new Float32Array(n * 2);
      if (m.weights?.length) {
        for (let i = 0; i < n; i++) {
          let x = 0;
          let y = 0;
          for (const w of m.weights[i] ?? []) {
            const b = this.boneById.get(w.bone);
            if (!b) continue;
            b.localToWorld(w.x, w.y, tmp);
            x += tmp.x * w.weight;
            y += tmp.y * w.weight;
          }
          positions[i * 2] = x;
          positions[i * 2 + 1] = y;
        }
      } else {
        for (let i = 0; i < n; i++) {
          slot.bone.localToWorld(m.vertices[i * 2], m.vertices[i * 2 + 1], tmp);
          positions[i * 2] = tmp.x;
          positions[i * 2 + 1] = tmp.y;
        }
      }
      return { slot, attachment: m, positions, uvs: m.uvs, triangles: m.triangles, color };
    }
    return null;
  }

  /**
   * 骨頭在 bones 裡的索引（GPU 蒙皮用；不是這副骨架的骨頭時 -1）
   * @param bone 骨頭
   */
  indexOfBone(bone: OBoneBone): number {
    if (this.boneIndex.size !== this.bones.length) {
      this.boneIndex.clear();
      this.bones.forEach((b, i) => this.boneIndex.set(b, i));
    }
    return this.boneIndex.get(bone) ?? -1;
  }

  /**
   * 一個插槽目前附件在 GPU 上蒙皮用的資料（沒有可畫的附件時是 null）
   * @param slot 插槽
   */
  skinOf(slot: OBoneSlot): SlotSkin | null {
    const att = this.attachment(slot);
    if (!att || (att.type !== 'region' && att.type !== 'mesh')) return null;
    let skin = this.skins.get(att);
    // 單一骨頭的附件跟著插槽的骨頭：同一個附件放在不同骨頭的插槽時要重算
    if (skin && skin.bones[0] !== this.indexOfBone(slot.bone) && !(att as OBoneMeshAttachment).weights?.length)
      skin = undefined;
    if (skin) return skin;
    const color = parseColor((att as { color?: string }).color);
    const one = (n: number, at: (i: number) => [number, number]) => {
      const bones = new Float32Array(n * 4);
      const x = new Float32Array(n * 4);
      const y = new Float32Array(n * 4);
      const weights = new Float32Array(n * 4);
      const b = this.indexOfBone(slot.bone);
      for (let i = 0; i < n; i++) {
        const [px, py] = at(i);
        bones[i * 4] = b;
        x[i * 4] = px;
        y[i * 4] = py;
        weights[i * 4] = 1;
      }
      return { bones, x, y, weights };
    };
    if (att.type === 'region') {
      const r = att as OBoneRegionAttachment;
      const cos = Math.cos((r.rotation ?? 0) * DEG);
      const sin = Math.sin((r.rotation ?? 0) * DEG);
      const hw = (r.width * (r.scaleX ?? 1)) / 2;
      const hh = (r.height * (r.scaleY ?? 1)) / 2;
      const corners = [-hw, -hh, hw, -hh, hw, hh, -hw, hh];
      const data = one(4, (i) => {
        const lx = corners[i * 2];
        const ly = corners[i * 2 + 1];
        return [r.x + lx * cos - ly * sin, r.y + lx * sin + ly * cos];
      });
      skin = { attachment: r, ...data, uvs: QUAD_UVS, triangles: QUAD_TRIS, color };
    } else {
      const m = att as OBoneMeshAttachment;
      const n = m.uvs.length / 2;
      if (m.weights?.length) {
        const bones = new Float32Array(n * 4);
        const x = new Float32Array(n * 4);
        const y = new Float32Array(n * 4);
        const weights = new Float32Array(n * 4);
        for (let i = 0; i < n; i++) {
          // 最多 4 根：取權重最大的，重新正規化
          const ws = (m.weights[i] ?? [])
            .map((w) => ({ w, b: this.boneById.get(w.bone) }))
            .filter((v): v is { w: (typeof m.weights)[number][number]; b: OBoneBone } => !!v.b)
            .sort((a, c) => c.w.weight - a.w.weight)
            .slice(0, 4);
          const sum = ws.reduce((t, v) => t + v.w.weight, 0) || 1;
          ws.forEach((v, k) => {
            bones[i * 4 + k] = this.indexOfBone(v.b);
            x[i * 4 + k] = v.w.x;
            y[i * 4 + k] = v.w.y;
            weights[i * 4 + k] = v.w.weight / sum;
          });
        }
        skin = { attachment: m, bones, x, y, weights, uvs: m.uvs, triangles: m.triangles, color };
      } else {
        const data = one(n, (i) => [m.vertices[i * 2], m.vertices[i * 2 + 1]]);
        skin = { attachment: m, ...data, uvs: m.uvs, triangles: m.triangles, color };
      }
    }
    this.skins.set(att, skin);
    return skin;
  }

  /**
   * 插槽的點擊範圍（世界座標的多邊形）：皮膚裡的邊界框附件；沒有的話用顯示中附件的外框
   * @param slot 插槽
   */
  hitPolygons(slot: OBoneSlot): Float32Array[] {
    const out: Float32Array[] = [];
    for (const a of this.attachments(slot)) {
      if (a.type !== 'boundingBox') continue;
      const v = (a as { vertices: number[] }).vertices;
      const poly = new Float32Array(v.length);
      for (let i = 0; i < v.length; i += 2) {
        slot.bone.localToWorld(v[i], v[i + 1], this.tmp);
        poly[i] = this.tmp.x;
        poly[i + 1] = this.tmp.y;
      }
      out.push(poly);
    }
    if (!out.length) {
      const g = this.geometry(slot);
      if (g?.attachment.type === 'region') out.push(g.positions);
      else if (g) {
        // 網格：用每個三角形
        const t = g.triangles;
        for (let i = 0; i + 2 < t.length; i += 3) {
          const p = g.positions;
          out.push(
            new Float32Array([
              p[t[i] * 2],
              p[t[i] * 2 + 1],
              p[t[i + 1] * 2],
              p[t[i + 1] * 2 + 1],
              p[t[i + 2] * 2],
              p[t[i + 2] * 2 + 1],
            ]),
          );
        }
      }
    }
    return out;
  }

  /**
   * 世界座標的點有沒有落在插槽的點擊範圍裡
   * @param slot 插槽
   * @param x 世界 X
   * @param y 世界 Y
   */
  hitSlot(slot: OBoneSlot, x: number, y: number): boolean {
    return this.hitPolygons(slot).some((poly) => pointInPolygon(poly, x, y));
  }

  /** 所有可見附件的範圍（世界座標） */
  bounds(): { minX: number; minY: number; maxX: number; maxY: number } | null {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const s of this.slots) {
      const g = this.geometry(s);
      if (!g) continue;
      for (let i = 0; i < g.positions.length; i += 2) {
        minX = Math.min(minX, g.positions[i]);
        maxX = Math.max(maxX, g.positions[i]);
        minY = Math.min(minY, g.positions[i + 1]);
        maxY = Math.max(maxY, g.positions[i + 1]);
      }
    }
    return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
  }
}

/** 角度差換到 -180~180 */
function wrap(deg: number): number {
  return deg - 360 * Math.round(deg / 360);
}

function pointInPolygon(poly: ArrayLike<number>, x: number, y: number): boolean {
  let inside = false;
  const n = poly.length / 2;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = poly[i * 2];
    const yi = poly[i * 2 + 1];
    const xj = poly[j * 2];
    const yj = poly[j * 2 + 1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
