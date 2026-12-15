/**
 * 程式產生的植被與小物件（底部在 y = 0）：樹、松樹、灌木、草、花叢、石頭、蘑菇、樹樁、倒木、水晶。
 *
 * 每一種用業界常用的演算法產生（見 generateFoliageShape 的說明、foliageGrowth.ts）。
 * 葉子和 SpeedTree、Unreal／Unity 的植被一樣用葉片卡：貼了葉片圖
 * （foliageAtlas.ts，帶透明度）的四邊形，透明的地方挖掉；葉片卡的法線是「從樹冠中心往外」，整團樹葉的明暗柔和。
 * 草、花是交叉的卡片。石頭、蘑菇、樹樁、倒木、水晶是實心的低多邊形（貼圖用圖集裡的白色）。
 * 顏色來自頂點顏色（葉片圖是灰階）；每個頂點還有 sway（風吹時晃多少：越高、越靠葉子越大）。
 * 每一種有自己的參數（高度、大小、層數、顏色…）與形狀的種子：同樣的參數、同樣的種子，形狀一樣；
 * 換種子就是另一個樣子（地形編輯器的「物件庫」預覽、調整）。
 */
import * as THREE from 'three';
import { ATLAS, ATLAS_SOLID } from './foliageAtlas';
import {
  type BranchNode,
  GOLDEN_ANGLE,
  type Noise3,
  type Rng,
  bezier,
  branchChains,
  capRings,
  fbm,
  perlin3,
  pipeRadii,
  rng,
  spaceColonization,
  tube,
  vogel,
} from './foliageGrowth';

/** 物件的種類 */
export type FoliageShapeKind =
  | 'tree'
  | 'pine'
  | 'bush'
  | 'grass'
  | 'flower'
  | 'rock'
  | 'mushroom'
  | 'stump'
  | 'log'
  | 'crystal';

/** 一個參數（數字滑桿或顏色） */
export type FoliageShapeParam =
  | { key: string; label: string; kind: 'number'; min: number; max: number; step: number; default: number }
  | { key: string; label: string; kind: 'color'; default: string };

/** 一種物件：名稱、參數、碰撞體的種類 */
export interface FoliageShapeInfo {
  /** 名稱 */
  label: string;
  /** 參數 */
  params: FoliageShapeParam[];
  /** 碰撞體：cylinder（樹幹）、sphere（石頭、灌木）、none（草、花） */
  collider: 'cylinder' | 'sphere' | 'none';
  /** 預設投射陰影 */
  castShadow: boolean;
}

/** 參數的值（數字或 '#rrggbb'） */
export type FoliageShapeParams = Record<string, number | string>;

const n = (key: string, label: string, min: number, max: number, step: number, def: number): FoliageShapeParam => ({
  key,
  label,
  kind: 'number',
  min,
  max,
  step,
  default: def,
});
const c = (key: string, label: string, def: string): FoliageShapeParam => ({ key, label, kind: 'color', default: def });

/** 所有種類（順序就是物件庫的順序） */
export const FOLIAGE_SHAPES: Record<FoliageShapeKind, FoliageShapeInfo> = {
  tree: {
    label: '闊葉樹',
    collider: 'cylinder',
    castShadow: true,
    params: [
      n('height', '高度', 1.5, 12, 0.1, 4.5),
      n('trunk', '樹幹粗細', 0.05, 0.6, 0.01, 0.16),
      n('branches', '樹枝數', 2, 16, 1, 7),
      n('crown', '樹冠大小', 0.5, 5, 0.1, 1.6),
      n('leaves', '每枝葉片', 2, 24, 1, 9),
      n('leafSize', '葉片大小', 0.2, 2.5, 0.05, 0.9),
      n('lean', '傾斜', 0, 0.5, 0.01, 0.06),
      c('color', '樹葉', '#5a9a3c'),
      c('trunkColor', '樹幹', '#6b4a2f'),
    ],
  },
  pine: {
    label: '松樹',
    collider: 'cylinder',
    castShadow: true,
    params: [
      n('height', '高度', 2, 16, 0.1, 6),
      n('width', '寬度', 0.4, 4, 0.05, 1.6),
      n('whorls', '枝層數', 2, 12, 1, 7),
      n('needles', '每枝針葉', 1, 8, 1, 3),
      n('leafSize', '針葉大小', 0.3, 2.5, 0.05, 0.9),
      n('trunk', '樹幹粗細', 0.04, 0.5, 0.01, 0.13),
      c('color', '針葉', '#2f6b3f'),
      c('trunkColor', '樹幹', '#5a3d27'),
    ],
  },
  bush: {
    label: '灌木',
    collider: 'sphere',
    castShadow: true,
    params: [
      n('size', '大小', 0.3, 2.5, 0.05, 0.8),
      n('cards', '葉片數', 4, 48, 1, 20),
      n('leafSize', '葉片大小', 0.15, 1.5, 0.05, 0.55),
      n('flat', '扁平', 0.4, 1.2, 0.05, 0.75),
      c('color', '葉子', '#5c8f3c'),
    ],
  },
  grass: {
    label: '草',
    collider: 'none',
    castShadow: false,
    params: [
      n('clumps', '叢數', 1, 12, 1, 3),
      n('height', '高度', 0.1, 1.5, 0.05, 0.5),
      n('width', '寬度', 0.1, 1.2, 0.05, 0.45),
      n('spread', '散開', 0, 0.8, 0.01, 0.2),
      c('color', '顏色', '#7fae4a'),
    ],
  },
  flower: {
    label: '花叢',
    collider: 'none',
    castShadow: false,
    params: [
      n('stems', '花數', 1, 16, 1, 6),
      n('height', '高度', 0.1, 1.2, 0.05, 0.4),
      n('spread', '散開', 0.03, 0.8, 0.01, 0.22),
      n('petal', '花朵大小', 0.04, 0.5, 0.01, 0.13),
      c('color', '花瓣', '#e0559b'),
      c('centerColor', '花心', '#ffd84a'),
      c('leafColor', '莖葉', '#4f8a3a'),
    ],
  },
  rock: {
    label: '石頭',
    collider: 'sphere',
    castShadow: true,
    params: [
      n('size', '大小', 0.1, 4, 0.05, 0.6),
      n('rough', '凹凸', 0, 0.6, 0.01, 0.18),
      n('flat', '扁平', 0.25, 1.2, 0.05, 0.65),
      n('detail', '細緻', 0, 2, 1, 1),
      n('stones', '幾顆', 1, 5, 1, 1),
      c('color', '顏色', '#8a857c'),
    ],
  },
  mushroom: {
    label: '蘑菇',
    collider: 'none',
    castShadow: true,
    params: [
      n('count', '幾朵', 1, 7, 1, 3),
      n('height', '高度', 0.05, 1.2, 0.01, 0.22),
      n('cap', '菇傘大小', 0.03, 0.8, 0.01, 0.14),
      n('spread', '散開', 0, 0.6, 0.01, 0.15),
      c('color', '菇傘', '#c0392b'),
      c('stemColor', '菇柄', '#efe6d2'),
    ],
  },
  stump: {
    label: '樹樁',
    collider: 'cylinder',
    castShadow: true,
    params: [
      n('height', '高度', 0.15, 1.5, 0.05, 0.45),
      n('radius', '粗細', 0.1, 1, 0.01, 0.32),
      n('roots', '樹根', 0, 8, 1, 4),
      c('color', '樹皮', '#6b4a2f'),
      c('topColor', '切面', '#c8a36a'),
    ],
  },
  log: {
    label: '倒木',
    collider: 'sphere',
    castShadow: true,
    params: [
      n('length', '長度', 0.5, 8, 0.1, 2.4),
      n('radius', '粗細', 0.06, 0.8, 0.01, 0.22),
      n('branches', '斷枝', 0, 4, 1, 2),
      c('color', '樹皮', '#5e4127'),
      c('endColor', '切面', '#b89160'),
    ],
  },
  crystal: {
    label: '水晶',
    collider: 'sphere',
    castShadow: true,
    params: [
      n('count', '根數', 1, 12, 1, 5),
      n('height', '高度', 0.1, 3, 0.05, 0.9),
      n('width', '粗細', 0.03, 0.6, 0.01, 0.14),
      n('spread', '散開', 0, 1, 0.01, 0.25),
      c('color', '顏色', '#7fd3ff'),
    ],
  },
};

/** 所有種類的名稱（物件庫的順序） */
export const FOLIAGE_SHAPE_KINDS = Object.keys(FOLIAGE_SHAPES) as FoliageShapeKind[];

/**
 * 參數補上預設值、數字限制在範圍內、顏色不對時用預設
 * @param kind 種類
 * @param params 參數（可以少）
 */
export function foliageShapeParams(kind: FoliageShapeKind, params: FoliageShapeParams = {}): FoliageShapeParams {
  const out: FoliageShapeParams = {};
  for (const p of FOLIAGE_SHAPES[kind].params) {
    const v = params[p.key];
    if (p.kind === 'number')
      out[p.key] = typeof v === 'number' && Number.isFinite(v) ? Math.min(p.max, Math.max(p.min, v)) : p.default;
    else out[p.key] = typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v.toLowerCase() : p.default;
  }
  return out;
}

interface Part {
  geometry: THREE.BufferGeometry;
  color: THREE.Color;
  /** 葉片卡：幾何自己有 UV、法線（不重算）；沒有時是實心零件（UV 用圖集的白色） */
  card?: boolean;
  /** 實心零件的法線：flat 每個面自己的（預設）、smooth 平滑（有索引的幾何）、keep 用幾何自己的 */
  normals?: 'flat' | 'smooth' | 'keep';
}

/**
 * 幾個零件合成一個幾何：position、normal、uv、color、sway（風吹時晃多少：越高越大，葉片多一點），
 * 加上物理材質用的（foliageShapeMaterial）：
 *   surf：0 葉片卡、1 圓管（照 tubeUv 貼）、2 其他實心零件（三向投影）
 *   tubeUv、axis：圓管的貼圖座標（公尺換算過、接縫接起來）與沿著中心線的方向
 *   occl：烘焙的遮蔽（0 全暗～1 不遮）：樹冠裡面、草的根部、貼著地面的地方比較暗（只影響環境光）
 */
function merge(parts: Part[], sway: 'tree' | 'low' | 'none'): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const uvs: number[] = [];
  const col: number[] = [];
  const surf: number[] = [];
  const tuv: number[] = [];
  const axis: number[] = [];
  const isCard: boolean[] = [];
  for (const { geometry, color, card, normals } of parts) {
    const mode = card ? 'keep' : (normals ?? 'flat');
    if (mode === 'smooth') geometry.computeVertexNormals();
    const g = geometry.index ? geometry.toNonIndexed() : geometry;
    if (mode === 'flat' || !g.getAttribute('normal')) g.computeVertexNormals();
    const p = g.getAttribute('position');
    const nn = g.getAttribute('normal');
    const uv = g.getAttribute('uv');
    const tu = card ? undefined : g.getAttribute('tubeUv');
    const ax = g.getAttribute('axis');
    for (let i = 0; i < p.count; i++) {
      pos.push(p.getX(i), p.getY(i), p.getZ(i));
      nor.push(nn.getX(i), nn.getY(i), nn.getZ(i));
      if (card && uv) uvs.push(uv.getX(i), uv.getY(i));
      else uvs.push(ATLAS_SOLID[0], ATLAS_SOLID[1]);
      col.push(color.r, color.g, color.b);
      isCard.push(!!card);
      surf.push(card ? 0 : tu ? 1 : 2);
      if (tu && ax) axis.push(ax.getX(i), ax.getY(i), ax.getZ(i));
      else axis.push(0, 1, 0);
    }
    // 圓管的 u：接縫那一格的三角形（有的接近 1、有的是 0）接起來，再乘上繞一圈重複幾次
    for (let i = 0; i < p.count; i += 3) {
      if (!tu) {
        tuv.push(0, 0, 0, 0, 0, 0);
        continue;
      }
      const us = [tu.getX(i), tu.getX(i + 1), tu.getX(i + 2)];
      const wrap = Math.max(...us) - Math.min(...us) > 0.5;
      for (let k = 0; k < 3; k++) tuv.push((us[k] + (wrap && us[k] < 0.5 ? 1 : 0)) * tu.getZ(i + k), tu.getY(i + k));
    }
    if (g !== geometry) g.dispose();
    geometry.dispose();
  }
  let top = 0;
  let bottom = Number.POSITIVE_INFINITY;
  for (let i = 1; i < pos.length; i += 3) {
    top = Math.max(top, pos[i]);
    bottom = Math.min(bottom, pos[i]);
  }
  const sw = isCard.map((card, i) => {
    if (sway === 'none') return 0;
    const t = Math.max(0, pos[i * 3 + 1] / Math.max(top, 1e-3));
    // 樹：樹幹下半幾乎不動，越高越晃；葉片再多晃一點。草、花：根部不動、尖端晃
    return sway === 'tree' ? t * t * (card ? 1 : 0.6) : t;
  });
  const occl = bakeOcclusion(pos, isCard, sway, bottom, top);
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  out.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  out.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  // 風吹與物理材質用的屬性交錯放在同一個緩衝區（WebGPU 一個網格最多 8 個頂點緩衝區，每一棵的矩陣還要一個）：
  // sway、surf、occl、tubeUv（2）、axis（3），每個頂點 8 個數字
  const extra = new Float32Array(sw.length * 8);
  for (let i = 0; i < sw.length; i++) {
    extra.set(
      [sw[i], surf[i], occl[i], tuv[i * 2], tuv[i * 2 + 1], axis[i * 3], axis[i * 3 + 1], axis[i * 3 + 2]],
      i * 8,
    );
  }
  const buf = new THREE.InterleavedBuffer(extra, 8);
  out.setAttribute('sway', new THREE.InterleavedBufferAttribute(buf, 1, 0));
  out.setAttribute('surf', new THREE.InterleavedBufferAttribute(buf, 1, 1));
  out.setAttribute('occl', new THREE.InterleavedBufferAttribute(buf, 1, 2));
  out.setAttribute('tubeUv', new THREE.InterleavedBufferAttribute(buf, 2, 3));
  out.setAttribute('axis', new THREE.InterleavedBufferAttribute(buf, 3, 5));
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

const smoothstep = (a: number, b: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * 烘焙的遮蔽（每個頂點一個 0～1）：
 *   樹：在樹冠（葉片卡的範圍，當成橢球）裡越深越暗，樹冠下面也暗一點（上面的葉子擋住天空）
 *   草、花：根部暗、尖端亮
 *   全部：越靠近最低點越暗（貼著地面；範圍是高度的 30%，最多 0.35 公尺）
 */
function bakeOcclusion(
  pos: number[],
  isCard: boolean[],
  sway: 'tree' | 'low' | 'none',
  bottom: number,
  top: number,
): number[] {
  const min = new THREE.Vector3(Infinity, Infinity, Infinity);
  const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
  const v = new THREE.Vector3();
  isCard.forEach((card, i) => {
    if (!card) return;
    v.fromArray(pos, i * 3);
    min.min(v);
    max.max(v);
  });
  const crown = sway === 'tree' && min.x <= max.x;
  const center = min.clone().add(max).multiplyScalar(0.5);
  const half = max
    .clone()
    .sub(min)
    .multiplyScalar(0.5)
    .max(new THREE.Vector3(1e-3, 1e-3, 1e-3));
  return isCard.map((_, i) => {
    v.fromArray(pos, i * 3);
    let o = 0.6 + 0.4 * smoothstep(0, Math.min(0.35, (top - bottom) * 0.3), v.y - bottom);
    if (crown) {
      // 橢球裡的深度：0 中心、1 表面
      const d = Math.hypot((v.x - center.x) / half.x, (v.y - center.y) / half.y, (v.z - center.z) / half.z);
      const depth = 0.4 + 0.6 * smoothstep(0.15, 1, d);
      const under = 0.7 + 0.3 * smoothstep(min.y, max.y, v.y);
      // 樹冠外面（樹幹下半）不受影響
      const inside = 1 - smoothstep(0.95, 1.25, d);
      o *= 1 - inside * (1 - depth * under);
    } else if (sway === 'low') o *= 0.35 + 0.65 * smoothstep(0, Math.max(1e-3, top - bottom), v.y - bottom);
    return Math.min(1, Math.max(0.05, o));
  });
}

/**
 * 一張葉片卡：中心（或底邊中點）、往右、往上的方向、寬、高、圖集的哪一格、法線
 * @param bottom true：center 是底邊的中點（草、莖從地面長出來）
 */
function card(
  center: THREE.Vector3,
  right: THREE.Vector3,
  up: THREE.Vector3,
  w: number,
  h: number,
  cell: readonly number[],
  normal: THREE.Vector3,
  bottom = false,
): THREE.BufferGeometry {
  const r = right.clone().multiplyScalar(w / 2);
  const u = up.clone().multiplyScalar(h);
  const base = bottom ? center.clone() : center.clone().addScaledVector(up, -h / 2);
  const a = base.clone().sub(r);
  const b = base.clone().add(r);
  const c = b.clone().add(u);
  const d = a.clone().add(u);
  const [u0, v0, u1, v1] = cell;
  const g = new THREE.BufferGeometry();
  g.setAttribute(
    'position',
    new THREE.Float32BufferAttribute(
      [...a.toArray(), ...b.toArray(), ...c.toArray(), ...a.toArray(), ...c.toArray(), ...d.toArray()],
      3,
    ),
  );
  g.setAttribute('uv', new THREE.Float32BufferAttribute([u0, v0, u1, v0, u1, v1, u0, v0, u1, v1, u0, v1], 2));
  const n = normal.clone().normalize().toArray();
  g.setAttribute('normal', new THREE.Float32BufferAttribute([...n, ...n, ...n, ...n, ...n, ...n], 3));
  return g;
}

/**
 * 彎曲的卡片（草葉）：中心線是二次 Bézier 曲線（根部直立、越往上越彎），分 segs 段；UV 沿著高度
 * @param base 根部的中點
 * @param right 寬的方向
 * @param bend 往哪邊彎（單位向量）與彎多少（高度的比例）
 */
function bentCard(
  base: THREE.Vector3,
  right: THREE.Vector3,
  h: number,
  w: number,
  bend: THREE.Vector3,
  cell: readonly number[],
  normal: THREE.Vector3,
  segs = 3,
): THREE.BufferGeometry {
  const [u0, v0, u1, v1] = cell;
  const p1 = base.clone().add(new THREE.Vector3(0, h * 0.55, 0));
  const tipY = h * Math.sqrt(Math.max(0.2, 1 - bend.lengthSq() * 0.5));
  const p2 = base
    .clone()
    .add(new THREE.Vector3(0, tipY, 0))
    .addScaledVector(bend, h);
  const curve = new THREE.QuadraticBezierCurve3(base, p1, p2);
  const pts = curve.getPoints(segs);
  const r = right.clone().multiplyScalar(w / 2);
  const pos: number[] = [];
  const uv: number[] = [];
  const nr: number[] = [];
  const nArr = normal.clone().normalize().toArray();
  for (let i = 0; i < segs; i++) {
    const a = pts[i].clone().sub(r);
    const b = pts[i].clone().add(r);
    const c = pts[i + 1].clone().add(r);
    const d = pts[i + 1].clone().sub(r);
    const va = v0 + ((v1 - v0) * i) / segs;
    const vb = v0 + ((v1 - v0) * (i + 1)) / segs;
    for (const [v, uu, vv] of [
      [a, u0, va],
      [b, u1, va],
      [c, u1, vb],
      [a, u0, va],
      [c, u1, vb],
      [d, u0, vb],
    ] as const) {
      pos.push(v.x, v.y, v.z);
      uv.push(uu, vv);
      nr.push(...nArr);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nr, 3));
  return g;
}

/** 和 dir 垂直的隨機方向 */
function perpendicular(dir: THREE.Vector3, r: Rng): THREE.Vector3 {
  const any = Math.abs(dir.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
  const a = new THREE.Vector3().crossVectors(dir, any).normalize();
  const b = new THREE.Vector3().crossVectors(dir, a).normalize();
  const t = r() * Math.PI * 2;
  return a.multiplyScalar(Math.cos(t)).addScaledVector(b, Math.sin(t)).normalize();
}

/** 隨機的方向（單位向量） */
function randomDir(r: Rng): THREE.Vector3 {
  const z = r() * 2 - 1;
  const t = r() * Math.PI * 2;
  const s = Math.sqrt(1 - z * z);
  return new THREE.Vector3(Math.cos(t) * s, z, Math.sin(t) * s);
}

/** 橢球裡均勻的隨機點（拒絕取樣）；keep 可以再排除一些地方 */
function pointsInEllipsoid(
  count: number,
  center: THREE.Vector3,
  radii: THREE.Vector3,
  r: Rng,
  keep: (p: THREE.Vector3) => boolean = () => true,
): THREE.Vector3[] {
  const out: THREE.Vector3[] = [];
  for (let tries = 0; out.length < count && tries < count * 30; tries++) {
    const x = r() * 2 - 1;
    const y = r() * 2 - 1;
    const z = r() * 2 - 1;
    if (x * x + y * y + z * z > 1) continue;
    const p = new THREE.Vector3(center.x + x * radii.x, center.y + y * radii.y, center.z + z * radii.z);
    if (keep(p)) out.push(p);
  }
  return out;
}

/** 顏色稍微變一點（亮暗） */
const shade = (color: THREE.Color, k: number) => color.clone().multiplyScalar(k);

/** 圓管的邊數：越粗越多 */
const sidesFor = (radius: number, trunk: number) => (radius > trunk * 0.45 ? 7 : radius > trunk * 0.2 ? 4 : 3);

/**
 * 空間殖民長出來的枝幹 → 圓管（管線模型的粗細；樹幹根部稍微變粗）
 * @param barkNoise 樹皮的凹凸（0 沒有）
 */
function skinBranches(
  nodes: BranchNode[],
  trunk: number,
  bark: THREE.Color,
  noise: Noise3,
  barkNoise: number,
  flare: number,
): Part[] {
  const parts: Part[] = [];
  for (const full of branchChains(nodes)) {
    // 隔一個節點取一圈（頭尾保留）：形狀幾乎一樣，三角形少一半
    const chain = full.length > 3 ? full.filter((_, i) => i % 2 === 0 || i === full.length - 1) : full;
    const pts = chain.map((i) => nodes[i].pos);
    const radii = chain.map((i) => {
      const n = nodes[i];
      // 根部的板根：靠近地面時變粗
      const base =
        n.parent < 0 || nodes[n.parent].parent < 0 ? 1 + flare * Math.exp(-Math.max(0, n.pos.y) / (trunk * 3)) : 1;
      return n.radius * base;
    });
    if (pts.length < 2) continue;
    const sides = sidesFor(radii[0], trunk);
    const t = tube(
      pts,
      radii,
      sides,
      barkNoise > 0 && sides > 3
        ? (ring, a) => {
            const p = pts[ring];
            return 1 + barkNoise * noise(Math.cos(a) * 3 + p.x * 2, p.y * 6, Math.sin(a) * 3 + p.z * 2);
          }
        : undefined,
    );
    parts.push({ geometry: t.geometry, color: shade(bark, 0.92 + 0.08 * (radii[0] / trunk)), normals: 'smooth' });
  }
  return parts;
}

/** 葉片卡：在 at 附近，法線從 center 往外、偏上（整團樹葉的明暗柔和） */
function leafCard(
  at: THREE.Vector3,
  center: THREE.Vector3,
  size: number,
  growth: THREE.Vector3,
  cell: readonly number[],
  color: THREE.Color,
  r: Rng,
): Part {
  const normal = at
    .clone()
    .sub(center)
    .normalize()
    .multiplyScalar(0.75)
    .add(new THREE.Vector3(0, 0.45, 0));
  // 葉子大致順著枝的方向長，再隨機轉一點
  const up = growth.clone().multiplyScalar(0.6).add(randomDir(r)).normalize();
  return {
    geometry: card(at, perpendicular(up, r), up, size, size, cell, normal),
    color: shade(color, 0.82 + r() * 0.28),
    card: true,
  };
}

/** 枝梢（沒有子節點）與它的生長方向 */
function tips(nodes: BranchNode[]): { at: THREE.Vector3; dir: THREE.Vector3 }[] {
  const out: { at: THREE.Vector3; dir: THREE.Vector3 }[] = [];
  for (const n of nodes)
    if (!n.children.length && n.parent >= 0)
      out.push({ at: n.pos, dir: n.pos.clone().sub(nodes[n.parent].pos).normalize() });
  return out;
}

/** 葉片分給枝梢：每個枝梢至少一片，總數大約 total（不超過 max） */
function leavesOnTips(
  list: { at: THREE.Vector3; dir: THREE.Vector3 }[],
  total: number,
  max: number,
  place: (at: THREE.Vector3, dir: THREE.Vector3) => void,
  r: Rng,
): void {
  if (!list.length) return;
  const count = Math.min(max, Math.max(total, list.length));
  for (let k = 0; k < count; k++) {
    const t = list[k % list.length];
    place(t.at, t.dir);
  }
  void r;
}

/**
 * 產生一個物件的幾何（底部在 y = 0；頂點顏色）。每一種用業界常用的演算法：
 * - 闊葉樹、灌木：空間殖民演算法（Runions 2007）長出枝幹，管線模型的粗細，枝梢長葉片卡
 * - 松樹：Weber–Penn 參數模型（1995）：圓錐形的輪廓決定每一層枝的長度，輪生枝往下垂、枝梢上翹，
 *   側枝在同一個平面左右交錯（雲杉、冷杉的樣子），針葉卡沿著枝
 * - 草：一叢叢用 Vogel 螺旋排開，每片是 Bézier 彎曲的交叉卡片
 * - 花：葉序（黃金角）：莖的位置、莖上的葉、花瓣都照黃金角排；花瓣數是費氏數（5、8、13）
 * - 石頭：隨機平面切出的凸多面體（半空間交集）＋ fBm 雜訊的凹凸，底部切平
 * - 蘑菇：旋轉曲面（菇傘的剖面曲線、菌褶、菇柄底部膨大），一群用 Vogel 螺旋排
 * - 樹樁、倒木：沿曲線掃出的圓管（樹皮的雜訊紋路、板根），切面有年輪
 * - 水晶：晶簇：六方柱＋六面錐頂（石英的晶形），方向用黃金角分布在一個圓錐裡
 * @param kind 種類
 * @param params 參數（少的用預設值）
 * @param seed 形狀的種子
 */
export function generateFoliageShape(
  kind: FoliageShapeKind,
  params: FoliageShapeParams = {},
  seed = 1,
): THREE.BufferGeometry {
  const p = foliageShapeParams(kind, params);
  const num = (k: string) => p[k] as number;
  const col = (k: string) => new THREE.Color(p[k] as string);
  const r = rng(seed * 7919 + FOLIAGE_SHAPE_KINDS.indexOf(kind) * 104729);
  const noise = perlin3(seed * 13 + FOLIAGE_SHAPE_KINDS.indexOf(kind));
  const between = (a: number, b: number) => a + (b - a) * r();
  const parts: Part[] = [];
  const up = new THREE.Vector3(0, 1, 0);
  switch (kind) {
    case 'tree': {
      const h = num('height');
      const crown = num('crown');
      const trunk = num('trunk');
      const leafSize = num('leafSize');
      const leaf = col('color');
      // 樹冠：橢球（水平半徑 crown），頂端在 h；傾斜時整個樹冠往一邊偏
      const ry = Math.min(crown * 0.85, h * 0.36);
      const la = r() * Math.PI * 2;
      const lean = num('lean');
      const cy = h - ry;
      const center = new THREE.Vector3(Math.cos(la) * lean * cy, cy, Math.sin(la) * lean * cy);
      // 樹幹：從地面長到樹冠的下緣（稍微彎）
      const trunkTop = Math.max(h * 0.3, cy - ry * 0.45);
      const nodes: BranchNode[] = [];
      const steps = Math.max(3, Math.round(trunkTop / (crown * 0.22)));
      for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const wob = noise(t * 2, 0.5, 0.5) * h * 0.02;
        nodes.push({
          pos: new THREE.Vector3(center.x * t * t + wob, trunkTop * t, center.z * t * t - wob),
          parent: i - 1,
          children: [],
          radius: 0,
        });
        if (i > 0) nodes[i - 1].children.push(i);
      }
      // 吸引點：樹冠裡（樹枝數越多、點越多，枝越密）
      const count = 50 + num('branches') * 24;
      const points = pointsInEllipsoid(
        count,
        center,
        new THREE.Vector3(crown, ry, crown),
        r,
        (q) => q.y > trunkTop * 0.9,
      );
      const step = Math.max(0.08, crown * 0.16);
      spaceColonization(nodes, {
        points,
        step,
        influence: crown * 1.2,
        kill: step * 1.8,
        iterations: 80,
        tropism: new THREE.Vector3(0, 0.12, 0),
      });
      pipeRadii(nodes, 1, 2.5);
      const k = trunk / nodes[0].radius;
      for (const n of nodes) n.radius = Math.max(trunk * 0.06, n.radius * k);
      parts.push(...skinBranches(nodes, trunk, col('trunkColor'), noise, 0.08, 0.5));
      // 葉片：每個枝梢一團（「每枝葉片」×樹枝數 大約是總數）
      const total = Math.round(num('branches') * num('leaves') * 2);
      leavesOnTips(
        tips(nodes),
        total,
        520,
        (at, dir) => {
          const q = at.clone().addScaledVector(randomDir(r), leafSize * 0.5);
          parts.push(leafCard(q, center, leafSize * between(0.75, 1.2), dir, ATLAS.leaf, leaf, r));
        },
        r,
      );
      // 樹冠裡面補一些（從外面看不到空洞）
      for (let q = 0; q < Math.ceil(num('leaves') * 0.6); q++) {
        const at = center
          .clone()
          .add(
            new THREE.Vector3(randomDir(r).x * crown, randomDir(r).y * ry, randomDir(r).z * crown).multiplyScalar(
              0.55 * Math.cbrt(r()),
            ),
          );
        parts.push(leafCard(at, center, leafSize * between(0.9, 1.3), up, ATLAS.leaf, leaf, r));
      }
      return merge(parts, 'tree');
    }
    case 'pine': {
      // Weber–Penn：樹幹分段、輪生的第一層枝（長度照圓錐形的 ShapeRatio）、第二層側枝、針葉
      const h = num('height');
      const w = num('width');
      const whorls = num('whorls');
      const trunk = num('trunk');
      const leafSize = num('leafSize');
      const bark = col('trunkColor');
      const needle = col('color');
      const baseSize = 0.2; // 樹幹下面這一段沒有枝
      const trunkRadius = (y: number) => trunk * Math.max(0.04, 1 - y / h) ** 0.9;
      const trunkAt = (y: number) =>
        new THREE.Vector3(noise((y / h) * 2, 0.3, 0.1) * h * 0.012, y, noise(0.7, (y / h) * 2, 0.4) * h * 0.012);
      const tp: THREE.Vector3[] = [];
      const tr: number[] = [];
      for (let i = 0; i <= 8; i++) {
        const y = (h * i) / 8;
        tp.push(trunkAt(y));
        tr.push(trunkRadius(y) * (i === 0 ? 1.25 : 1));
      }
      parts.push({ geometry: tube(tp, tr, 7).geometry, color: bark, normals: 'smooth' });
      /** 沿著枝的針葉卡；roll：繞著枝轉幾度（幾張交叉成扇形，從上面、旁邊看都有針葉） */
      const needleCard = (a: THREE.Vector3, b: THREE.Vector3, width: number, roll = between(-0.45, 0.45)) => {
        const dir = b.clone().sub(a);
        const len = dir.length();
        dir.normalize();
        const side = new THREE.Vector3(-dir.z, 0, dir.x);
        if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
        side.normalize().applyAxisAngle(dir, roll);
        const mid = a.clone().lerp(b, 0.5);
        const normal = new THREE.Vector3(mid.x, 0, mid.z)
          .normalize()
          .multiplyScalar(0.55)
          .add(new THREE.Vector3(0, 0.75, 0));
        parts.push({
          geometry: card(mid, side, dir, width, len + leafSize * 0.4, ATLAS.needle, normal),
          color: shade(needle, between(0.82, 1.08)),
          card: true,
        });
      };
      for (let k = 0; k < whorls; k++) {
        const t = (k + 0.3 + 0.4 * r()) / whorls;
        const y = h * (baseSize + (1 - baseSize) * t * 0.92);
        // 圓錐形的 ShapeRatio：0.2 + 0.8 × 離樹頂的比例
        const ratio = (h - y) / (h * (1 - baseSize));
        const len = Math.max(leafSize * 0.5, w * (0.2 + 0.8 * ratio) * between(0.85, 1.1));
        const count = 4 + Math.floor(r() * 3);
        const rot = k * GOLDEN_ANGLE;
        for (let q = 0; q < count; q++) {
          const a = rot + (q / count) * Math.PI * 2 + (r() - 0.5) * 0.4;
          // 往下的角度：下面的枝比較垂
          const down = ((60 + 35 * ratio + (r() - 0.5) * 10) * Math.PI) / 180;
          const start = trunkAt(y);
          const pts = [start];
          let dir = new THREE.Vector3(Math.cos(a) * Math.sin(down), Math.cos(down), Math.sin(a) * Math.sin(down));
          for (let s = 1; s <= 3; s++) {
            // 重力讓枝往下彎，最後一段枝梢上翹
            const bend = s < 3 ? -0.18 * ratio : 0.25;
            dir = dir
              .clone()
              .add(new THREE.Vector3(0, bend, 0))
              .normalize();
            pts.push(pts[s - 1].clone().addScaledVector(dir, len / 3));
          }
          // Weber–Penn 的粗細：父枝在那裡的半徑 ×（枝長／樹高）^1.3
          const rad = Math.max(0.006, trunkRadius(y) * (len / h) ** 0.6 * 0.6);
          parts.push({
            geometry: tube(pts, [rad, rad * 0.7, rad * 0.45, rad * 0.15], rad > trunk * 0.2 ? 4 : 3).geometry,
            color: bark,
            normals: 'smooth',
          });
          // 針葉沿著主枝：每一段「每枝針葉」張，繞著枝交叉成扇形
          const fan = num('needles');
          for (let s = 0; s < 3; s++)
            for (let m = 0; m < fan; m++)
              needleCard(
                pts[s],
                pts[s + 1],
                leafSize * between(1.4, 1.8),
                ((m + 0.5) / fan - 0.5) * 2.4 + between(-0.15, 0.15),
              );
          // 第二層：在水平面上左右交錯的側枝
          const subs = Math.min(8, 2 + Math.floor(len / Math.max(0.12, leafSize * 0.45)));
          const main = pts[3].clone().sub(start).normalize();
          const lateral = new THREE.Vector3().crossVectors(main, up).normalize();
          for (let s = 0; s < subs; s++) {
            const along = 0.3 + (0.6 * (s + 0.5)) / subs;
            const seg = Math.min(2, Math.floor(along * 3));
            const at = pts[seg].clone().lerp(pts[seg + 1], along * 3 - seg);
            const side = s % 2 ? 1 : -1;
            const d2 = main
              .clone()
              .multiplyScalar(0.55)
              .addScaledVector(lateral, side * 0.85)
              .add(new THREE.Vector3(0, -0.08, 0))
              .normalize();
            const l2 = len * 0.38 * (1 - along * 0.55);
            const end = at.clone().addScaledVector(d2, l2);
            parts.push({
              geometry: tube([at, end], [rad * 0.35, rad * 0.1], 3).geometry,
              color: bark,
              normals: 'smooth',
            });
            needleCard(at, end, leafSize * between(1.1, 1.4), -0.7);
            needleCard(at, end, leafSize * between(1.1, 1.4), 0.7);
          }
        }
      }
      // 樹頂：幾張直立的針葉卡
      for (let q = 0; q < 3; q++) {
        const a = (q / 3) * Math.PI;
        parts.push({
          geometry: card(
            trunkAt(h * 0.88),
            new THREE.Vector3(Math.cos(a), 0, Math.sin(a)),
            up,
            leafSize * 0.6,
            h * 0.16,
            ATLAS.needle,
            up,
            true,
          ),
          color: needle,
          card: true,
        });
      }
      return merge(parts, 'tree');
    }
    case 'bush': {
      // 空間殖民：從地面幾根莖長出來，填滿扁扁的橢球
      const size = num('size');
      const flat = num('flat');
      const leaf = col('color');
      const center = new THREE.Vector3(0, size * flat * 0.75, 0);
      const nodes: BranchNode[] = [];
      const stems = 3 + Math.floor(r() * 3);
      for (let s = 0; s < stems; s++) {
        const [x, z] = vogel(s, stems, size * 0.25, r() * 6);
        nodes.push({ pos: new THREE.Vector3(x, 0, z), parent: -1, children: [], radius: 0 });
        const i = nodes.length - 1;
        nodes.push({
          pos: new THREE.Vector3(x * 1.4, size * flat * 0.25, z * 1.4),
          parent: i,
          children: [],
          radius: 0,
        });
        nodes[i].children.push(i + 1);
      }
      const points = pointsInEllipsoid(
        30 + num('cards') * 2,
        center,
        new THREE.Vector3(size, size * flat * 0.75, size),
        r,
        (q) => q.y > size * 0.12,
      );
      const step = Math.max(0.04, size * 0.16);
      spaceColonization(nodes, {
        points,
        step,
        influence: size * 1.1,
        kill: step * 1.7,
        iterations: 40,
        tropism: new THREE.Vector3(0, 0.08, 0),
      });
      pipeRadii(nodes, 1, 2.3);
      const maxR = Math.max(...nodes.filter((n) => n.parent < 0).map((n) => n.radius));
      const stemR = Math.max(0.012, size * 0.035);
      for (const n of nodes) n.radius = Math.max(stemR * 0.25, (n.radius / maxR) * stemR);
      parts.push(...skinBranches(nodes, stemR, shade(leaf, 0.45).lerp(new THREE.Color('#5a4030'), 0.5), noise, 0, 0));
      leavesOnTips(
        tips(nodes),
        Math.round(num('cards') * 1.6),
        200,
        (at, dir) => {
          const q = at.clone().addScaledVector(randomDir(r), num('leafSize') * 0.3);
          const s2 = num('leafSize') * between(0.75, 1.2);
          q.y = Math.max(q.y, s2 * 0.5); // 葉片卡不要插進地面
          parts.push(leafCard(q, center, s2, dir, ATLAS.leaf, leaf, r));
        },
        r,
      );
      return merge(parts, 'tree');
    }
    case 'grass': {
      // 一叢叢用 Vogel 螺旋排開；每叢三張交叉、往外彎的草葉卡
      const color = col('color');
      const clumps = num('clumps');
      const rot = r() * Math.PI * 2;
      for (let k = 0; k < clumps; k++) {
        const [x, z] = clumps === 1 ? [0, 0] : vogel(k, clumps, num('spread'), rot);
        const base = new THREE.Vector3(x, 0, z);
        const h = num('height') * between(0.75, 1.2);
        const t0 = r() * Math.PI;
        for (let q = 0; q < 3; q++) {
          const t = t0 + (q / 3) * Math.PI;
          const right = new THREE.Vector3(Math.cos(t), 0, Math.sin(t));
          // 往卡片的法線方向彎（從旁邊看是弧形；兩邊隨機）
          const bendDir = new THREE.Vector3(-right.z, 0, right.x).multiplyScalar(
            (r() < 0.5 ? -1 : 1) * between(0.1, 0.35),
          );
          parts.push({
            geometry: bentCard(base, right, h, num('width') * between(0.8, 1.2), bendDir, ATLAS.grass, up, 2),
            color: shade(color, between(0.88, 1.12)),
            card: true,
          });
        }
      }
      return merge(parts, 'low');
    }
    case 'flower': {
      const leaf = col('leafColor');
      const petal = col('color');
      const stems = num('stems');
      const rot = r() * Math.PI * 2;
      // 花瓣數：費氏數
      const petals = [5, 5, 8, 8, 13][Math.floor(r() * 5)];
      for (let k = 0; k < stems; k++) {
        const [x, z] = stems === 1 ? [0, 0] : vogel(k, stems, num('spread'), rot);
        const base = new THREE.Vector3(x, 0, z);
        const h = num('height') * between(0.7, 1.2);
        // 莖：Bézier 曲線，稍微往外彎
        const out = new THREE.Vector3(x, 0, z).normalize().multiplyScalar(h * between(0.05, 0.2));
        if (!Number.isFinite(out.x)) out.set(h * 0.08, 0, 0);
        const top = base.clone().add(new THREE.Vector3(out.x, h, out.z));
        const stem = bezier(
          base,
          base.clone().add(new THREE.Vector3(0, h * 0.4, 0)),
          top.clone().add(new THREE.Vector3(-out.x * 0.3, -h * 0.25, -out.z * 0.3)),
          top,
          3,
        );
        const sr = Math.max(0.004, num('petal') * 0.05);
        parts.push({ geometry: tube(stem, [sr, sr, sr * 0.9, sr * 0.8], 3).geometry, color: leaf, normals: 'smooth' });
        // 莖上的葉：互生，每片轉一個黃金角
        for (let m = 0; m < 2; m++) {
          const at = stem[1 + m].clone();
          const a = k * 1.3 + m * GOLDEN_ANGLE;
          const dir = new THREE.Vector3(Math.cos(a), 0.9, Math.sin(a)).normalize();
          const s2 = h * 0.32 * (1 - m * 0.25);
          parts.push({
            geometry: card(
              at.clone().addScaledVector(dir, s2 * 0.45),
              new THREE.Vector3(-dir.z, 0, dir.x).normalize(),
              dir,
              s2 * 0.5,
              s2,
              ATLAS.leaf,
              up,
            ),
            color: shade(leaf, between(0.85, 1.1)),
            card: true,
          });
        }
        // 花：花瓣照黃金角排（13 瓣時分兩圈），稍微往上翹成碗狀；整朵朝著莖的方向
        const ps = num('petal') * between(0.8, 1.2);
        const tilt = top.clone().sub(stem[2]).normalize().lerp(up, 0.5).normalize();
        const q = new THREE.Quaternion().setFromUnitVectors(up, tilt);
        const pos: number[] = [];
        for (let i = 0; i < petals; i++) {
          const a = i * GOLDEN_ANGLE + k;
          const ringScale = petals > 8 && i % 2 ? 0.75 : 1;
          const len = ps * ringScale;
          const half = (Math.PI / Math.min(petals, 8)) * 0.85;
          const v = (ang: number, rr: number, y: number) =>
            new THREE.Vector3(Math.cos(ang) * rr, y, Math.sin(ang) * rr).applyQuaternion(q).add(top);
          const c0 = v(a, 0, 0);
          const l = v(a - half, len * 0.55, len * 0.12);
          const tip = v(a, len, len * 0.32 + (ringScale < 1 ? len * 0.08 : 0));
          const rgt = v(a + half, len * 0.55, len * 0.12);
          for (const vv of [c0, rgt, tip, c0, tip, l]) pos.push(vv.x, vv.y, vv.z);
        }
        const head = new THREE.BufferGeometry();
        head.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        parts.push({ geometry: head, color: shade(petal, between(0.9, 1.1)) });
        parts.push({
          geometry: new THREE.IcosahedronGeometry(ps * 0.2, 0)
            .scale(1, 0.6, 1)
            .translate(top.x, top.y + ps * 0.06, top.z),
          color: col('centerColor'),
        });
      }
      return merge(parts, 'low');
    }
    case 'rock': {
      const color = col('color');
      const subdiv = [1, 2, 3][Math.round(num('detail'))] ?? 2;
      for (let k = 0; k < num('stones'); k++) {
        const size = num('size') * (k === 0 ? 1 : between(0.35, 0.65));
        // 半空間交集：隨機的切面（法線、離中心多遠）；每個頂點沿著自己的方向，碰到最近的切面為止
        const planes: { n: THREE.Vector3; d: number }[] = [];
        const cuts = 7 + Math.floor(r() * 6);
        for (let c = 0; c < cuts; c++) planes.push({ n: randomDir(r), d: between(0.62, 0.92) });
        planes.push({ n: new THREE.Vector3(0, -1, 0), d: 0.55 }); // 底部切平：放在地上很穩
        const g = new THREE.IcosahedronGeometry(1, subdiv);
        const pa = g.getAttribute('position');
        const sx = between(0.85, 1.2);
        const sz = between(0.85, 1.2);
        const off = k * 17.3;
        for (let i = 0; i < pa.count; i++) {
          const v = new THREE.Vector3(pa.getX(i), pa.getY(i), pa.getZ(i)).normalize();
          let t = 1;
          for (const pl of planes) {
            const c = v.dot(pl.n);
            if (c > 1e-4) t = Math.min(t, pl.d / c);
          }
          // fBm 的凹凸（看位置，同一個位置的頂點推一樣，不會裂開）
          const bump = 1 + num('rough') * fbm(noise, v.x * 2.2 + off, v.y * 2.2, v.z * 2.2, 4);
          v.multiplyScalar(t * bump);
          pa.setXYZ(i, v.x * size * sx, v.y * size * num('flat'), v.z * size * sz);
        }
        g.rotateY(r() * Math.PI);
        g.computeBoundingBox();
        const a = r() * Math.PI * 2;
        const d = k === 0 ? 0 : num('size') * between(0.8, 1.3);
        // 稍微埋進地面
        g.translate(Math.cos(a) * d, -g.boundingBox!.min.y - size * num('flat') * 0.08, Math.sin(a) * d);
        parts.push({ geometry: g, color: shade(color, between(0.85, 1.1)) });
      }
      break;
    }
    case 'mushroom': {
      const count = num('count');
      const rot = r() * Math.PI * 2;
      for (let k = 0; k < count; k++) {
        const [x, z] = k === 0 ? [0, 0] : vogel(k, count, num('spread'), rot);
        const scale = k === 0 ? 1 : between(0.45, 0.9);
        const h = num('height') * scale;
        const cap = num('cap') * scale;
        const stemR = cap * between(0.18, 0.26);
        // 菇柄：底部膨大、稍微彎向外面
        const lean = new THREE.Vector3(x, 0, z).normalize().multiplyScalar(h * 0.12);
        if (!Number.isFinite(lean.x)) lean.set(0, 0, 0);
        const base = new THREE.Vector3(x, -0.01, z);
        const top = new THREE.Vector3(x + lean.x, h, z + lean.z);
        const stemPts = bezier(
          base,
          base.clone().add(new THREE.Vector3(0, h * 0.4, 0)),
          top.clone().add(new THREE.Vector3(0, -h * 0.3, 0)),
          top,
          3,
        );
        const radii = stemPts.map((_, i) => stemR * (1 + 0.45 * (1 - i / 3) ** 3));
        parts.push({ geometry: tube(stemPts, radii, 6).geometry, color: col('stemColor'), normals: 'smooth' });
        // 菇傘：剖面曲線（超橢圓：鐘形到扁平）轉一圈
        const capH = cap * between(0.45, 0.8);
        const expo = between(1.6, 3);
        const profile: THREE.Vector2[] = [];
        const rim = cap;
        for (let i = 0; i <= 5; i++) {
          const t = i / 5; // 0：邊緣，1：頂
          const rr = rim * (1 - t ** expo) ** (1 / expo);
          profile.push(new THREE.Vector2(Math.max(1e-4, rr), capH * t - capH * 0.15));
        }
        profile[profile.length - 1].x = 0;
        const capGeo = new THREE.LatheGeometry(profile, 10);
        capGeo.translate(top.x, top.y, top.z);
        parts.push({ geometry: capGeo, color: shade(col('color'), between(0.9, 1.1)), normals: 'keep' });
        // 菌褶：傘的下面（顏色淡），從菇柄斜到邊緣
        const gill = new THREE.LatheGeometry(
          [new THREE.Vector2(rim, -capH * 0.15), new THREE.Vector2(stemR * 0.9, capH * 0.05)],
          10,
        );
        gill.translate(top.x, top.y, top.z);
        parts.push({ geometry: gill, color: shade(col('stemColor'), 0.85), normals: 'keep' });
      }
      break;
    }
    case 'stump': {
      const h = num('height');
      const rad = num('radius');
      const roots = num('roots');
      const rows = 7;
      const sides = 14;
      const tiltA = r() * Math.PI * 2;
      const tilt = rad * between(0.05, 0.25);
      const theta0 = r() * Math.PI * 2;
      // 半徑：板根（roots 個瓣，靠近地面時鼓出來）× 樹皮的縱向紋路（雜訊）
      const shape = (y: number, a: number) => {
        const lobe = roots > 0 ? Math.max(0, Math.cos(roots * (a - theta0))) ** 3 : 0;
        const flare = Math.exp(-Math.max(0, y) / (h * 0.25 + rad * 0.3));
        const barkRidge = 0.06 * noise(Math.cos(a) * 4, y * 3, Math.sin(a) * 4);
        return 1 + flare * (0.18 + 0.75 * lobe) + barkRidge;
      };
      const pts: THREE.Vector3[] = [];
      const radii: number[] = [];
      const ys: number[] = [];
      for (let i = 0; i < rows; i++) {
        const y = -0.05 + ((h + 0.05) * i) / (rows - 1);
        ys.push(y);
        pts.push(new THREE.Vector3(0, y, 0));
        radii.push(rad * (1 - 0.1 * (y / h)));
      }
      const t = tube(pts, radii, sides, (ring, a) => shape(ys[ring], a));
      // 切面稍微斜：最上面一圈照角度上下移
      const pa = t.geometry.getAttribute('position');
      const lastRing = t.rings[rows - 1];
      for (let s = 0; s < sides; s++) {
        const v = lastRing[s];
        v.y += Math.cos(Math.atan2(v.z, v.x) - tiltA) * tilt;
        pa.setXYZ((rows - 1) * sides + s, v.x, v.y, v.z);
      }
      parts.push({ geometry: t.geometry, color: col('color'), normals: 'smooth' });
      // 切面：年輪（一圈深、一圈淺；最外面一圈是樹皮的顏色）
      const top = col('topColor');
      const caps = capRings(lastRing, new THREE.Vector3(0, h, 0), 4, up);
      caps.forEach((g, i) =>
        parts.push({ geometry: g, color: i === 0 ? shade(col('color'), 0.9) : shade(top, i % 2 ? 1.05 : 0.86) }),
      );
      break;
    }
    case 'log': {
      const len = num('length');
      const rad = num('radius');
      // 中心線：稍微彎的 Bézier 曲線
      const bendZ = rad * between(-1, 1);
      const bendY = rad * between(0, 0.4);
      const a0 = new THREE.Vector3(-len / 2, 0, 0);
      const a3 = new THREE.Vector3(len / 2, 0, 0);
      const pts = bezier(
        a0,
        new THREE.Vector3(-len / 6, bendY, bendZ),
        new THREE.Vector3(len / 6, bendY, -bendZ * 0.5),
        a3,
        8,
      );
      const radii = pts.map((_, i) => rad * (1 - 0.15 * (i / 8)) * between(0.97, 1.03));
      // 樹皮：沿著樹幹的長條紋路（角度方向頻率高、長度方向頻率低的雜訊）
      const t = tube(
        pts,
        radii,
        10,
        (ring, a) => 1 + 0.07 * fbm(noise, Math.cos(a) * 5, ring * 0.35, Math.sin(a) * 5, 3),
      );
      parts.push({ geometry: t.geometry, color: col('color'), normals: 'smooth' });
      const end = col('endColor');
      for (const [ring, dir] of [
        [0, -1],
        [pts.length - 1, 1],
      ] as const) {
        const center = pts[ring];
        const outward = pts[ring]
          .clone()
          .sub(pts[ring - dir])
          .normalize();
        capRings(t.rings[ring], center, 3, outward).forEach((g, i) =>
          parts.push({ geometry: g, color: i === 0 ? shade(col('color'), 0.9) : shade(end, i % 2 ? 1.05 : 0.86) }),
        );
      }
      // 斷枝：從樹皮往外的短枝，斷口是切面的顏色
      for (let k = 0; k < num('branches'); k++) {
        const i = 2 + Math.floor(r() * (pts.length - 4));
        const a = between(-0.4, 0.4) * Math.PI + Math.PI / 2;
        const outDir = new THREE.Vector3(0, Math.sin(a), Math.cos(a))
          .normalize()
          .add(new THREE.Vector3(between(-0.3, 0.3), 0, 0))
          .normalize();
        const s0 = pts[i].clone().addScaledVector(outDir, radii[i] * 0.6);
        const s1 = s0.clone().addScaledVector(outDir, rad * between(0.8, 1.6));
        const bt = tube([s0, s1], [rad * 0.3, rad * 0.18], 5);
        parts.push({ geometry: bt.geometry, color: shade(col('color'), 0.92), normals: 'smooth' });
        for (const g of capRings(bt.rings[1], s1, 1, outDir)) parts.push({ geometry: g, color: end });
      }
      const merged = merge(parts, 'none');
      // 躺在地上：最低點稍微埋進地面
      merged.computeBoundingBox();
      merged.translate(0, -merged.boundingBox!.min.y - rad * 0.08, 0);
      merged.computeBoundingBox();
      merged.computeBoundingSphere();
      return merged;
    }
    case 'crystal': {
      const color = col('color');
      const count = num('count');
      const maxAngle = num('spread') * 1.2;
      const rot = r() * Math.PI * 2;
      for (let k = 0; k < count; k++) {
        // 方向：黃金角分布在圓錐裡（第一根接近直立）
        const cosT = 1 - ((k + (k === 0 ? 0.05 : 0.5)) / count) * (1 - Math.cos(maxAngle));
        const sinT = Math.sqrt(Math.max(0, 1 - cosT * cosT));
        const ph = k * GOLDEN_ANGLE + rot;
        const dir = new THREE.Vector3(Math.cos(ph) * sinT, cosT, Math.sin(ph) * sinT).normalize();
        const tiltRatio = maxAngle > 0 ? Math.acos(Math.min(1, cosT)) / maxAngle : 0;
        const h = num('height') * (k === 0 ? 1 : between(0.4, 0.85)) * (1 - 0.35 * tiltRatio);
        const w = num('width') * between(0.75, 1.15);
        const [bx, bz] = k === 0 ? [0, 0] : vogel(k, count, num('width') * 1.2, rot);
        const base = new THREE.Vector3(bx, 0, bz).addScaledVector(dir, -h * 0.12);
        // 六方柱＋六面的錐頂（石英）：每個面平的
        const side = new THREE.Vector3()
          .crossVectors(dir, Math.abs(dir.y) < 0.95 ? up : new THREE.Vector3(1, 0, 0))
          .normalize();
        const side2 = new THREE.Vector3().crossVectors(dir, side).normalize();
        const twist = r() * Math.PI;
        const ring = (along: number, radius: number) =>
          Array.from({ length: 6 }, (_, s) => {
            const a = twist + (s / 6) * Math.PI * 2;
            return base
              .clone()
              .addScaledVector(dir, along)
              .addScaledVector(side, Math.cos(a) * radius)
              .addScaledVector(side2, Math.sin(a) * radius);
          });
        const bottom = ring(0, w * 1.05);
        const shoulder = ring(h * between(0.62, 0.75), w * 0.92);
        const apex = base
          .clone()
          .addScaledVector(dir, h)
          .addScaledVector(side, w * between(-0.15, 0.15));
        const pos: number[] = [];
        const push = (...vs: THREE.Vector3[]) => {
          for (const v of vs) pos.push(v.x, v.y, v.z);
        };
        for (let s = 0; s < 6; s++) {
          const n2 = (s + 1) % 6;
          push(bottom[s], bottom[n2], shoulder[n2], bottom[s], shoulder[n2], shoulder[s]);
          push(shoulder[s], shoulder[n2], apex);
        }
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
        parts.push({ geometry: g, color: shade(color, between(0.8, 1.15)) });
      }
      break;
    }
  }
  return merge(parts, 'none');
}

/**
 * 物件的碰撞體大小（單位大小，乘上每一棵的大小）：依產生出來的幾何量
 * @param kind 種類
 * @param params 參數
 * @param geometry 產生出來的幾何
 */
export function foliageShapeCollider(
  kind: FoliageShapeKind,
  params: FoliageShapeParams,
  geometry: THREE.BufferGeometry,
): { shape: 'cylinder' | 'sphere'; radius: number; halfHeight: number; y: number } | null {
  const info = FOLIAGE_SHAPES[kind];
  if (info.collider === 'none') return null;
  geometry.computeBoundingBox();
  const box = geometry.boundingBox!;
  const size = box.getSize(new THREE.Vector3());
  if (info.collider === 'cylinder') {
    const p = foliageShapeParams(kind, params);
    const trunk = (p.trunk as number | undefined) ?? (p.radius as number | undefined) ?? 0.2;
    const h = kind === 'stump' ? size.y : size.y * 0.55;
    return { shape: 'cylinder', radius: Math.max(0.05, trunk), halfHeight: h / 2, y: h / 2 };
  }
  const radius = Math.max(0.05, Math.max(size.x, size.z) * 0.45);
  return { shape: 'sphere', radius, halfHeight: 0, y: box.min.y + size.y / 2 };
}
