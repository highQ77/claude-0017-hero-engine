/**
 * 螺旋藝廊的建築：圓形塔樓、中間挑空的中庭，螺旋梯沿著外牆往上繞，作品掛在外牆上。
 * 所有幾何都用程式產生（網格資料 { vertices, colors, uvs }，main.ts 用 create.geometry 建立），不需要 3D 建模軟體。
 *
 * 座標：塔的中心在原點，y 朝上，單位公尺。角度 θ 從 +X 往 +Z 增加（往上走時 θ 增加）。
 */
import { Color } from '@engine/math';

/** 外牆內側的半徑 */
export const WALL_R = 6.5;
/** 樓梯內緣（中庭邊緣、欄杆的位置）的半徑 */
export const INNER_R = 2.6;
/** 參觀者走的半徑（離牆約 2 公尺，看畫剛好） */
export const WALK_R = 4.5;
/** 每一圈升高多少（公尺） */
export const RISE_PER_TURN = 4.8;
/** 每一圈幾階 */
export const STEPS_PER_TURN = 24;
/** 每一圈掛幾幅畫 */
export const WORKS_PER_TURN = 12;
/** 畫的邊長（公尺，正方形） */
export const WORK_SIZE = 1.3;
/** 畫中心離台階的高度 */
export const WORK_HEIGHT = 1.75;
/** 每一階的厚度 */
const STEP_THICK = 0.28;
/** 每一階弧上的分段（越多越圓） */
const STEP_SEGMENTS = 3;

const TAU = Math.PI * 2;
const STEP_ANGLE = TAU / STEPS_PER_TURN;
const STEP_RISE = RISE_PER_TURN / STEPS_PER_TURN;

/** 樓梯在角度 θ 的高度（連續的斜坡：走路時平順，不會一階一階跳） */
export const stairHeight = (theta: number) => (theta / TAU) * RISE_PER_TURN;

/** 第 i 幅畫掛在哪個角度（第一幅在樓梯開始後半格） */
export const workAngle = (i: number) => (i + 0.5) * (TAU / WORKS_PER_TURN);

/** 網格資料（和幾何描述 { vertices, colors, uvs } 一樣）：每三個頂點一個三角形，逆時針是正面 */
export interface MeshData {
  vertices: number[];
  colors: number[];
  uvs?: number[];
}

type V3 = [number, number, number];
const polar = (r: number, a: number, y: number): V3 => [Math.cos(a) * r, y, Math.sin(a) * r];

function pushQuad(m: MeshData, a: V3, b: V3, c: V3, d: V3, color: Color): void {
  // a → b → c → d 逆時針（從正面看）
  m.vertices.push(...a, ...b, ...c, ...a, ...c, ...d);
  for (let i = 0; i < 6; i++) m.colors.push(color.r, color.g, color.b);
}

const TREAD = new Color('#e4e0d8');
const RISER = new Color('#b9b2a6');
const UNDER = new Color('#cfc9bf');
const EDGE = new Color('#9b9387');

/** 總共幾階（掛完所有作品，再往上多半圈到頂樓） */
export const stepCount = (works: number) => Math.ceil((works / WORKS_PER_TURN + 0.5) * STEPS_PER_TURN);

/** 頂樓的角度與高度 */
export const topAngle = (works: number) => stepCount(works) * STEP_ANGLE;
export const towerHeight = (works: number) => stairHeight(topAngle(works)) + 4;

/**
 * 螺旋梯：每一階是一塊環形扇形的石塊（上面、下面、內外兩側、前後兩面）
 * @param steps 幾階
 */
export function stairsMesh(steps: number): MeshData {
  const m: MeshData = { vertices: [], colors: [] };
  for (let k = 0; k < steps; k++) {
    const a0 = k * STEP_ANGLE;
    const a1 = a0 + STEP_ANGLE;
    const top = (k + 1) * STEP_RISE;
    const bottom = top - STEP_THICK;
    for (let s = 0; s < STEP_SEGMENTS; s++) {
      const b0 = a0 + (s / STEP_SEGMENTS) * STEP_ANGLE;
      const b1 = a0 + ((s + 1) / STEP_SEGMENTS) * STEP_ANGLE;
      // 上面（朝上）：從上往下看 θ 增加是順時針方向……依實際法線排列（內→外、往 θ 增加）
      pushQuad(
        m,
        polar(INNER_R, b0, top),
        polar(INNER_R, b1, top),
        polar(WALL_R, b1, top),
        polar(WALL_R, b0, top),
        TREAD,
      );
      // 下面（朝下）
      pushQuad(
        m,
        polar(INNER_R, b0, bottom),
        polar(WALL_R, b0, bottom),
        polar(WALL_R, b1, bottom),
        polar(INNER_R, b1, bottom),
        UNDER,
      );
      // 內側面（朝向中庭）
      pushQuad(
        m,
        polar(INNER_R, b0, bottom),
        polar(INNER_R, b1, bottom),
        polar(INNER_R, b1, top),
        polar(INNER_R, b0, top),
        EDGE,
      );
      // 外側面（貼著牆，看不到；省略）
    }
    // 前面（踢面，朝 θ 減少的方向：往上走時面對的那一面）
    pushQuad(
      m,
      polar(INNER_R, a0, bottom),
      polar(INNER_R, a0, top),
      polar(WALL_R, a0, top),
      polar(WALL_R, a0, bottom),
      RISER,
    );
    // 後面（朝 θ 增加）
    pushQuad(
      m,
      polar(INNER_R, a1, bottom),
      polar(WALL_R, a1, bottom),
      polar(WALL_R, a1, top),
      polar(INNER_R, a1, top),
      RISER,
    );
  }
  return m;
}

/**
 * 圓筒（牆、中庭的玻璃欄杆…）：半徑 r，y 從 y0 到 y1；inward：法線朝內（從裡面看）
 * 帶貼圖座標：u 繞一圈 0 ~ uRepeat、v 依高度
 */
export function cylinderMesh(r: number, y0: number, y1: number, inward: boolean, color: Color, uRepeat = 1): MeshData {
  const m: MeshData = { vertices: [], colors: [], uvs: [] };
  const seg = 96;
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * TAU;
    const a1 = ((i + 1) / seg) * TAU;
    const p00 = polar(r, a0, y0);
    const p10 = polar(r, a1, y0);
    const p11 = polar(r, a1, y1);
    const p01 = polar(r, a0, y1);
    if (inward) pushQuad(m, p00, p10, p11, p01, color);
    else pushQuad(m, p00, p01, p11, p10, color);
    const u0 = (i / seg) * uRepeat;
    const u1 = ((i + 1) / seg) * uRepeat;
    const v0 = y0 / 3;
    const v1 = y1 / 3;
    if (inward) m.uvs!.push(u0, v0, u1, v0, u1, v1, u0, v0, u1, v1, u0, v1);
    else m.uvs!.push(u0, v0, u0, v1, u1, v1, u0, v0, u1, v1, u1, v0);
  }
  return m;
}

/**
 * 沿著螺旋的帶子（玻璃欄杆、扶手的面）：半徑 r，從台階高度往上 from ~ to 公尺
 * @param outward 法線朝外（從中庭看得到）；false 朝內（從樓梯上看）
 */
export function helixBand(
  steps: number,
  r: number,
  from: number,
  to: number,
  color: Color,
  bothSides = true,
): MeshData {
  const m: MeshData = { vertices: [], colors: [] };
  const total = steps * STEP_ANGLE;
  const seg = steps * 2;
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * total;
    const a1 = ((i + 1) / seg) * total;
    const h0 = stairHeight(a0);
    const h1 = stairHeight(a1);
    const p00 = polar(r, a0, h0 + from);
    const p10 = polar(r, a1, h1 + from);
    const p11 = polar(r, a1, h1 + to);
    const p01 = polar(r, a0, h0 + to);
    pushQuad(m, p00, p10, p11, p01, color);
    if (bothSides) pushQuad(m, p00, p01, p11, p10, color);
  }
  return m;
}

/** 扶手：沿著螺旋的方形管（四個面） */
export function handrailMesh(steps: number, r: number, height: number, size: number, color: Color): MeshData {
  const h = size / 2;
  return merge([
    helixBand(steps, r - h, height - h, height + h, color, true),
    helixBand(steps, r + h, height - h, height + h, color, true),
    // 上下兩面：用很窄的帶子（半徑方向）近似
    ringHelix(steps, r - h, r + h, height + h, color),
    ringHelix(steps, r - h, r + h, height - h, color),
  ]);
}

/** 沿著螺旋、半徑從 r0 到 r1 的水平窄帶（扶手的上下面） */
function ringHelix(steps: number, r0: number, r1: number, height: number, color: Color): MeshData {
  const m: MeshData = { vertices: [], colors: [] };
  const total = steps * STEP_ANGLE;
  const seg = steps * 2;
  for (let i = 0; i < seg; i++) {
    const a0 = (i / seg) * total;
    const a1 = ((i + 1) / seg) * total;
    const y0 = stairHeight(a0) + height;
    const y1 = stairHeight(a1) + height;
    pushQuad(m, polar(r0, a0, y0), polar(r0, a1, y1), polar(r1, a1, y1), polar(r1, a0, y0), color);
    pushQuad(m, polar(r0, a0, y0), polar(r1, a0, y0), polar(r1, a1, y1), polar(r0, a1, y1), color);
  }
  return m;
}

/** 紅地毯的範圍：以參觀者走的半徑為中心，寬約 1.5 公尺 */
export const CARPET_IN = WALK_R - 0.75;
export const CARPET_OUT = WALK_R + 0.75;
/** 地毯的厚度（蓋在台階上面一點點，不會和台階的面重疊閃爍） */
const CARPET_LIFT = 0.012;

/**
 * 紅地毯：每一階的上面（踏面）＋前面（踢面），一路往上鋪；帶貼圖座標（地毯的織紋）
 * @param steps 幾階
 */
export function carpetMesh(steps: number, color: Color): MeshData {
  const m: MeshData = { vertices: [], colors: [], uvs: [] };
  // 四邊形的頂點順序是 內側起點、內側終點、外側終點、外側起點：u 是寬度方向（內 0 → 外 1），v 是長度方向
  const uv = (u0: number, v0: number, u1: number, v1: number) =>
    m.uvs!.push(u0, v0, u0, v1, u1, v1, u0, v0, u1, v1, u1, v0);
  let v = 0; // 沿著地毯的長度（貼圖縱向）
  for (let k = 0; k < steps; k++) {
    const a0 = k * STEP_ANGLE;
    const top = (k + 1) * STEP_RISE + CARPET_LIFT;
    const prev = k * STEP_RISE + (k === 0 ? 0.002 : CARPET_LIFT);
    // 踢面：蓋在台階前面，稍微往前（θ 減少的方向）一點點
    const f = a0 - 0.002;
    pushQuad(
      m,
      polar(CARPET_IN, f, prev),
      polar(CARPET_IN, f, top),
      polar(CARPET_OUT, f, top),
      polar(CARPET_OUT, f, prev),
      color,
    );
    uv(0, v, 1, v + STEP_RISE);
    v += STEP_RISE;
    // 踏面：分段（弧形）
    for (let s = 0; s < STEP_SEGMENTS; s++) {
      // 第一段從踢面的位置開始（踢面稍微往前），兩片在彎折處接起來，台階的白邊才不會從縫裡露出來
      const b0 = s === 0 ? f : a0 + (s / STEP_SEGMENTS) * STEP_ANGLE;
      const b1 = a0 + ((s + 1) / STEP_SEGMENTS) * STEP_ANGLE;
      pushQuad(
        m,
        polar(CARPET_IN, b0, top),
        polar(CARPET_IN, b1, top),
        polar(CARPET_OUT, b1, top),
        polar(CARPET_OUT, b0, top),
        color,
      );
      const len = (b1 - b0) * WALK_R;
      uv(0, v, 1, v + len);
      v += len;
    }
  }
  return m;
}

/**
 * 地毯的金色滾邊（兩側的細條）與每一階的黃銅壓條（壓在踢面和踏面的交界）
 * @param steps 幾階
 */
export function carpetTrimMesh(steps: number, color: Color): MeshData {
  const m: MeshData = { vertices: [], colors: [] };
  const w = 0.045;
  const lift = CARPET_LIFT + 0.003;
  for (let k = 0; k < steps; k++) {
    const a0 = k * STEP_ANGLE;
    const top = (k + 1) * STEP_RISE + lift;
    // 兩側的滾邊（踏面上）
    for (let s = 0; s < STEP_SEGMENTS; s++) {
      const b0 = a0 + (s / STEP_SEGMENTS) * STEP_ANGLE;
      const b1 = a0 + ((s + 1) / STEP_SEGMENTS) * STEP_ANGLE;
      for (const [r0, r1] of [
        [CARPET_IN, CARPET_IN + w],
        [CARPET_OUT - w, CARPET_OUT],
      ])
        pushQuad(m, polar(r0, b0, top), polar(r0, b1, top), polar(r1, b1, top), polar(r1, b0, top), color);
    }
    // 黃銅壓條：踏面靠近下一階踢面的地方（每一階的後緣），一根橫跨地毯的細棒（上面＋前面）
    const rodA = a0 + STEP_ANGLE - 0.012;
    const rodB = a0 + STEP_ANGLE - 0.004;
    const y0 = top;
    const y1 = top + 0.025;
    const r0 = CARPET_IN - 0.05;
    const r1 = CARPET_OUT + 0.05;
    pushQuad(m, polar(r0, rodA, y1), polar(r0, rodB, y1), polar(r1, rodB, y1), polar(r1, rodA, y1), color);
    pushQuad(m, polar(r0, rodA, y0), polar(r0, rodA, y1), polar(r1, rodA, y1), polar(r1, rodA, y0), color);
  }
  return m;
}

/** 欄杆的立柱：每兩階一根細方柱 */
export function balustersMesh(steps: number, r: number, height: number, color: Color): MeshData {
  const parts: MeshData[] = [];
  const w = 0.025;
  for (let k = 0; k < steps; k += 2) {
    const a = (k + 0.5) * STEP_ANGLE;
    const y0 = (k + 1) * STEP_RISE;
    const [x, , z] = polar(r, a, 0);
    parts.push(boxMesh(x, y0 + height / 2, z, w, height, w, color));
  }
  return merge(parts);
}

/** 軸對齊的方塊（立柱用） */
function boxMesh(x: number, y: number, z: number, sx: number, sy: number, sz: number, color: Color): MeshData {
  const m: MeshData = { vertices: [], colors: [] };
  const X0 = x - sx;
  const X1 = x + sx;
  const Y0 = y - sy / 2;
  const Y1 = y + sy / 2;
  const Z0 = z - sz;
  const Z1 = z + sz;
  pushQuad(m, [X0, Y0, Z1], [X1, Y0, Z1], [X1, Y1, Z1], [X0, Y1, Z1], color); // +Z
  pushQuad(m, [X1, Y0, Z0], [X0, Y0, Z0], [X0, Y1, Z0], [X1, Y1, Z0], color); // -Z
  pushQuad(m, [X1, Y0, Z1], [X1, Y0, Z0], [X1, Y1, Z0], [X1, Y1, Z1], color); // +X
  pushQuad(m, [X0, Y0, Z0], [X0, Y0, Z1], [X0, Y1, Z1], [X0, Y1, Z0], color); // -X
  return m;
}

/**
 * 貼著牆、面向中庭的方塊（畫框、畫燈）：中心在角度 a、半徑 r、高度 y；
 * 寬度沿著牆（切線方向）、深度朝向中庭
 */
function wallBox(
  a: number,
  r: number,
  y: number,
  width: number,
  height: number,
  depth: number,
  color: Color,
): MeshData {
  const m: MeshData = { vertices: [], colors: [] };
  const c: V3 = polar(r, a, y);
  const R: V3 = [-Math.sin(a), 0, Math.cos(a)]; // 切線（θ 增加的方向）
  const F: V3 = [-Math.cos(a), 0, -Math.sin(a)]; // 朝向中庭（R × 上 = F：右手座標）
  const hw = width / 2;
  const hh = height / 2;
  const hd = depth / 2;
  const p = (sr: number, su: number, sf: number): V3 => [
    c[0] + R[0] * sr * hw + F[0] * sf * hd,
    c[1] + su * hh,
    c[2] + R[2] * sr * hw + F[2] * sf * hd,
  ];
  pushQuad(m, p(-1, -1, 1), p(1, -1, 1), p(1, 1, 1), p(-1, 1, 1), color); // 正面（朝中庭）
  pushQuad(m, p(1, -1, 1), p(1, -1, -1), p(1, 1, -1), p(1, 1, 1), color); // 側面
  pushQuad(m, p(-1, -1, -1), p(-1, -1, 1), p(-1, 1, 1), p(-1, 1, -1), color);
  pushQuad(m, p(-1, 1, 1), p(1, 1, 1), p(1, 1, -1), p(-1, 1, -1), color); // 上面
  pushQuad(m, p(-1, -1, -1), p(1, -1, -1), p(1, -1, 1), p(-1, -1, 1), color); // 下面
  return m;
}

/** 所有畫框合成一個網格（一次繪製；貼著牆的背面看不到，省略） */
export function framesMesh(count: number, border: number, color: Color): MeshData {
  return merge(
    Array.from({ length: count }, (_, i) => {
      const a = workAngle(i);
      return wallBox(
        a,
        WALL_R - 0.04,
        stairHeight(a) + WORK_HEIGHT,
        WORK_SIZE + border * 2,
        WORK_SIZE + border * 2,
        0.06,
        color,
      );
    }),
  );
}

/** 畫框上緣的高度（第 i 件作品；畫框每邊比畫寬 0.04） */
const frameTop = (a: number) => stairHeight(a) + WORK_HEIGHT + WORK_SIZE / 2 + 0.04;

/** 畫燈的位置：燈罩離牆的距離、燈罩中心比畫框上緣高多少 */
const LAMP_OUT = 0.27;
const LAMP_UP = 0.17;

/**
 * 畫燈（美術館的畫燈：牆上的底座、兩支往外伸的細支架、前端的燈罩），全部合成一個網格。
 * 燈罩底面發光的部分另外由 lampGlowMesh 產生（材質不同）
 */
export function pictureLightsMesh(count: number, color: Color): MeshData {
  const parts: MeshData[] = [];
  for (let i = 0; i < count; i++) {
    const a = workAngle(i);
    const y = frameTop(a) + LAMP_UP;
    parts.push(wallBox(a, WALL_R - 0.015, y + 0.01, 0.16, 0.07, 0.03, color)); // 牆上的底座
    for (const side of [-0.06, 0.06]) {
      // 支架：從底座往外伸到燈罩（沿切線左右各一支）
      const r = WALL_R - (0.03 + LAMP_OUT) / 2;
      parts.push(wallBox(a + side / r, r, y + 0.01, 0.014, 0.014, LAMP_OUT - 0.06, color));
    }
    parts.push(wallBox(a, WALL_R - LAMP_OUT, y, 0.66, 0.045, 0.09, color)); // 燈罩
  }
  return merge(parts);
}

/** 燈罩底面發光的燈管（往下照） */
export function lampGlowMesh(count: number, color: Color): MeshData {
  return merge(
    Array.from({ length: count }, (_, i) => {
      const a = workAngle(i);
      return wallBox(a, WALL_R - LAMP_OUT, frameTop(a) + LAMP_UP - 0.026, 0.6, 0.008, 0.06, color);
    }),
  );
}

/**
 * 畫燈打在牆上的光（疊加發光的面，貼圖是往下散開的扇形光）：從燈罩往下，貼著牆（跟著牆的弧度分段）、
 * 在畫框後面，所以只照亮畫周圍的牆，畫本身不會被蓋上一層白霧。不用真的光源，32 盞燈也不影響效能
 */
export function lampWashMesh(count: number): MeshData {
  const m: MeshData = { vertices: [], colors: [], uvs: [] };
  const white = new Color('#ffffff');
  const width = 1.9;
  const segments = 8;
  const r = WALL_R - 0.005; // 貼著牆，在畫框（離牆 0.01～0.07）後面
  const span = width / r; // 張開的角度
  for (let i = 0; i < count; i++) {
    const a = workAngle(i);
    const top = frameTop(a) + LAMP_UP - 0.03;
    const bottom = frameTop(a) - WORK_SIZE - 0.35;
    for (let k = 0; k < segments; k++) {
      const u0 = k / segments;
      const u1 = (k + 1) / segments;
      const b0 = a + (u0 - 0.5) * span;
      const b1 = a + (u1 - 0.5) * span;
      pushQuad(m, polar(r, b0, bottom), polar(r, b1, bottom), polar(r, b1, top), polar(r, b0, top), white);
      m.uvs!.push(u0, 0, u1, 0, u1, 1, u0, 0, u1, 1, u0, 1);
    }
  }
  return m;
}

/** 作品編號提示卡的大小（公尺）：寬 × 高，和 labelAtlas 每一格的比例一樣 */
export const LABEL_W = 0.3;
export const LABEL_H = 0.1;
/** 提示卡的編號圖集：幾欄 */
export const LABEL_COLS = 4;

/**
 * 作品編號提示卡（No.001…）：貼在牆上、畫框右下角的右邊，卡片底部和畫框底部對齊。
 * 所有卡片合成一個網格，貼圖是一張編號圖集（第 i 張卡用第 i 格）
 */
export function labelsMesh(count: number): MeshData {
  const m: MeshData = { vertices: [], colors: [], uvs: [] };
  const white = new Color('#ffffff');
  const rows = Math.ceil(count / LABEL_COLS);
  const r = WALL_R - 0.006; // 幾乎貼著牆
  for (let i = 0; i < count; i++) {
    const a = workAngle(i);
    const frameHalf = WORK_SIZE / 2 + 0.04;
    // 往右（θ 增加的方向，面對牆時的右手邊）：畫框右緣再空 5 公分
    const ac = a + (frameHalf + 0.05 + LABEL_W / 2) / r;
    const bottom = stairHeight(a) + WORK_HEIGHT - frameHalf;
    const top = bottom + LABEL_H;
    const c = polar(r, ac, 0);
    const R: V3 = [-Math.sin(ac), 0, Math.cos(ac)];
    const p = (side: number, y: number): V3 => [
      c[0] + R[0] * side * (LABEL_W / 2),
      y,
      c[2] + R[2] * side * (LABEL_W / 2),
    ];
    pushQuad(m, p(-1, bottom), p(1, bottom), p(1, top), p(-1, top), white);
    const col = i % LABEL_COLS;
    const row = Math.floor(i / LABEL_COLS);
    const u0 = col / LABEL_COLS;
    const u1 = (col + 1) / LABEL_COLS;
    const v1 = 1 - row / rows; // 圖集第 0 列在最上面
    const v0 = 1 - (row + 1) / rows;
    m.uvs!.push(u0, v0, u1, v0, u1, v1, u0, v0, u1, v1, u0, v1);
  }
  return m;
}

/** 提示卡的文字：No.001（三位數） */
export const labelText = (i: number) => `No.${String(i + 1).padStart(3, '0')}`;

/** 合併網格資料（有一個沒有貼圖座標時，合併後也沒有） */
export function merge(parts: MeshData[]): MeshData {
  const out: MeshData = { vertices: [], colors: [] };
  const withUv = parts.every((p) => p.uvs);
  if (withUv) out.uvs = [];
  for (const p of parts) {
    for (const v of p.vertices) out.vertices.push(v);
    for (const c of p.colors) out.colors.push(c);
    if (withUv && p.uvs) for (const u of p.uvs) out.uvs!.push(u);
  }
  return out;
}

/** 檔名 → 作品名稱：abstract-ink-flow-005.ktx2 → Abstract Ink Flow 005 */
export function workTitle(file: string): string {
  return file
    .replace(/\.[a-z0-9]+$/i, '')
    .split('-')
    .map((w) => (/^\d+$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}
