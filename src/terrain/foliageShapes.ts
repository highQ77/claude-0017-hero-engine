/**
 * 程式產生的植被與小物件（底部在 y = 0）：樹、松樹、灌木、草、花叢、石頭、蘑菇、樹樁、倒木、水晶。
 *
 * 和業界的做法一樣（SpeedTree、Unreal／Unity 的植被）：樹是「主幹 → 樹枝 → 葉片卡」，葉片卡是貼了葉片圖
 * （foliageAtlas.ts，帶透明度）的四邊形，透明的地方挖掉；葉片卡的法線是「從樹冠中心往外」，整團樹葉的明暗柔和。
 * 草、花是交叉的卡片。石頭、蘑菇、樹樁、倒木、水晶是實心的低多邊形（貼圖用圖集裡的白色）。
 * 顏色來自頂點顏色（葉片圖是灰階）；每個頂點還有 sway（風吹時晃多少：越高、越靠葉子越大）。
 * 每一種有自己的參數（高度、大小、層數、顏色…）與形狀的種子：同樣的參數、同樣的種子，形狀一樣；
 * 換種子就是另一個樣子（地形編輯器的「物件庫」預覽、調整）。
 */
import * as THREE from 'three';
import { ATLAS, ATLAS_SOLID } from './foliageAtlas';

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

/** 固定的亂數（mulberry32）：同樣的種子同樣的序列 */
function rng(seed: number): () => number {
  let a = (Math.floor(seed) * 2654435761) >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Part {
  geometry: THREE.BufferGeometry;
  color: THREE.Color;
  /** 葉片卡：幾何自己有 UV、法線（不重算）；沒有時是實心零件（UV 用圖集的白色、法線自己算） */
  card?: boolean;
}

const _v = new THREE.Vector3();

/** 幾個零件合成一個幾何：position、normal、uv、color、sway（風吹時晃多少：越高越大，葉片多一點） */
function merge(parts: Part[], sway: 'tree' | 'low' | 'none'): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const uvs: number[] = [];
  const col: number[] = [];
  const isCard: boolean[] = [];
  for (const { geometry, color, card } of parts) {
    const g = geometry.index ? geometry.toNonIndexed() : geometry;
    if (!card) g.computeVertexNormals();
    const p = g.getAttribute('position');
    const nn = g.getAttribute('normal');
    const uv = g.getAttribute('uv');
    for (let i = 0; i < p.count; i++) {
      pos.push(p.getX(i), p.getY(i), p.getZ(i));
      nor.push(nn.getX(i), nn.getY(i), nn.getZ(i));
      if (card && uv) uvs.push(uv.getX(i), uv.getY(i));
      else uvs.push(ATLAS_SOLID[0], ATLAS_SOLID[1]);
      col.push(color.r, color.g, color.b);
      isCard.push(!!card);
    }
    if (g !== geometry) g.dispose();
    geometry.dispose();
  }
  let top = 0;
  for (let i = 1; i < pos.length; i += 3) top = Math.max(top, pos[i]);
  const sw = isCard.map((card, i) => {
    if (sway === 'none') return 0;
    const t = Math.max(0, pos[i * 3 + 1] / Math.max(top, 1e-3));
    // 樹：樹幹下半幾乎不動，越高越晃；葉片再多晃一點。草、花：根部不動、尖端晃
    return sway === 'tree' ? t * t * (card ? 1 : 0.6) : t;
  });
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  out.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  out.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  out.setAttribute('sway', new THREE.Float32BufferAttribute(sw, 1));
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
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

/** 從 a 到 b 的圓柱（樹枝；粗細從 r0 到 r1） */
function limb(a: THREE.Vector3, b: THREE.Vector3, r0: number, r1: number, sides = 5): THREE.BufferGeometry {
  const len = a.distanceTo(b);
  const g = new THREE.CylinderGeometry(r1, r0, len, sides, 1);
  g.translate(0, len / 2, 0);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), _v.subVectors(b, a).normalize());
  g.applyQuaternion(q).translate(a.x, a.y, a.z);
  return g;
}

/** 和 dir 垂直的隨機方向 */
function perpendicular(dir: THREE.Vector3, r: () => number): THREE.Vector3 {
  const any = Math.abs(dir.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
  const a = new THREE.Vector3().crossVectors(dir, any).normalize();
  const b = new THREE.Vector3().crossVectors(dir, a).normalize();
  const t = r() * Math.PI * 2;
  return a.multiplyScalar(Math.cos(t)).addScaledVector(b, Math.sin(t)).normalize();
}

/** 隨機的方向（單位向量） */
function randomDir(r: () => number): THREE.Vector3 {
  const z = r() * 2 - 1;
  const t = r() * Math.PI * 2;
  const s = Math.sqrt(1 - z * z);
  return new THREE.Vector3(Math.cos(t) * s, z, Math.sin(t) * s);
}

/** 每個頂點依位置推一點（不規則；同一個位置的頂點推一樣，不會裂開） */
function jitter(g: THREE.BufferGeometry, amount: number, r: () => number): THREE.BufferGeometry {
  const p = g.getAttribute('position');
  const seen = new Map<string, [number, number, number]>();
  for (let i = 0; i < p.count; i++) {
    const key = `${p.getX(i).toFixed(4)},${p.getY(i).toFixed(4)},${p.getZ(i).toFixed(4)}`;
    let d = seen.get(key);
    if (!d) seen.set(key, (d = [(r() - 0.5) * amount, (r() - 0.5) * amount, (r() - 0.5) * amount]));
    p.setXYZ(i, p.getX(i) + d[0], p.getY(i) + d[1], p.getZ(i) + d[2]);
  }
  return g;
}

/** 顏色稍微變一點（亮暗） */
const shade = (color: THREE.Color, k: number) => color.clone().multiplyScalar(k);

/**
 * 產生一個物件的幾何（低多邊形、頂點顏色；底部在 y = 0）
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
  const between = (a: number, b: number) => a + (b - a) * r();
  const parts: Part[] = [];
  switch (kind) {
    case 'tree': {
      const h = num('height');
      const trunkTop = h * 0.62;
      const lean = num('lean');
      const la = r() * Math.PI * 2;
      const topPos = new THREE.Vector3(Math.cos(la) * lean * trunkTop, trunkTop, Math.sin(la) * lean * trunkTop);
      const bark = col('trunkColor');
      const leaf = col('color');
      parts.push({ geometry: limb(new THREE.Vector3(), topPos, num('trunk'), num('trunk') * 0.55, 7), color: bark });
      const crown = num('crown');
      const center = topPos.clone().add(new THREE.Vector3(0, crown * 0.55, 0));
      const leafSize = num('leafSize');
      const addLeaves = (at: THREE.Vector3, count: number, radius: number) => {
        for (let q = 0; q < count; q++) {
          const p = at.clone().addScaledVector(randomDir(r), radius * Math.sqrt(r()));
          const normal = p
            .clone()
            .sub(center)
            .normalize()
            .multiplyScalar(0.75)
            .add(new THREE.Vector3(0, 0.45, 0));
          const up = randomDir(r);
          const s2 = leafSize * between(0.75, 1.2);
          parts.push({
            geometry: card(p, perpendicular(up, r), up, s2, s2, ATLAS.leaf, normal),
            color: shade(leaf, between(0.82, 1.1)),
            card: true,
          });
        }
      };
      for (let k = 0; k < num('branches'); k++) {
        const t = k / Math.max(1, num('branches') - 1);
        const start = new THREE.Vector3().lerpVectors(new THREE.Vector3(), topPos, 0.55 + 0.45 * t);
        const a = r() * Math.PI * 2;
        const dir = new THREE.Vector3(Math.cos(a), between(0.35, 1.1), Math.sin(a)).normalize();
        const end = start.clone().addScaledVector(dir, crown * between(0.75, 1.15));
        parts.push({ geometry: limb(start, end, num('trunk') * 0.42, num('trunk') * 0.12), color: bark });
        addLeaves(end, Math.ceil(num('leaves') * 0.65), leafSize * 0.8);
        addLeaves(start.clone().lerp(end, 0.6), Math.floor(num('leaves') * 0.35), leafSize * 0.6);
      }
      // 樹冠中間補一些（從外面看不到空洞）
      addLeaves(center, Math.ceil(num('leaves') * 0.8), crown * 0.55);
      return merge(parts, 'tree');
    }
    case 'pine': {
      const h = num('height');
      const w = num('width');
      const whorls = num('whorls');
      const bark = col('trunkColor');
      const needle = col('color');
      parts.push({
        geometry: limb(new THREE.Vector3(), new THREE.Vector3(0, h, 0), num('trunk'), 0.01, 7),
        color: bark,
      });
      const leafSize = num('leafSize');
      for (let k = 0; k < whorls; k++) {
        const t = k / Math.max(1, whorls - 1);
        const y = h * (0.22 + 0.72 * t);
        const reach = Math.max(leafSize * 0.4, w * (1 - t * 0.85) * between(0.85, 1.1));
        const count = 5 + Math.floor(r() * 3);
        const offset = r() * Math.PI;
        for (let q = 0; q < count; q++) {
          const a = offset + (q / count) * Math.PI * 2 + (r() - 0.5) * 0.4;
          const start = new THREE.Vector3(0, y, 0);
          const end = new THREE.Vector3(Math.cos(a) * reach, y - reach * between(0.15, 0.35), Math.sin(a) * reach);
          parts.push({ geometry: limb(start, end, num('trunk') * 0.3, 0.008, 4), color: bark });
          const dir = end.clone().sub(start).normalize();
          // 針葉卡：沿著樹枝、幾乎水平，稍微往上翹
          const side = new THREE.Vector3(-dir.z, 0, dir.x).normalize();
          for (let m = 0; m < num('needles'); m++) {
            const along = (m + 0.5) / num('needles');
            const p = start.clone().lerp(end, 0.25 + along * 0.75);
            const len = Math.max(leafSize * 0.5, (reach * 0.8) / num('needles') + leafSize * 0.5);
            const tilt = side.clone().applyAxisAngle(dir, between(-0.5, 0.5));
            const normal = new THREE.Vector3(p.x, 0, p.z)
              .normalize()
              .multiplyScalar(0.55)
              .add(new THREE.Vector3(0, 0.75, 0));
            parts.push({
              geometry: card(p, tilt, dir, leafSize * between(0.8, 1.15), len, ATLAS.needle, normal),
              color: shade(needle, between(0.82, 1.08)),
              card: true,
            });
          }
        }
      }
      // 樹頂：幾張直立的針葉卡
      for (let q = 0; q < 3; q++) {
        const a = (q / 3) * Math.PI;
        parts.push({
          geometry: card(
            new THREE.Vector3(0, h * 0.9, 0),
            new THREE.Vector3(Math.cos(a), 0, Math.sin(a)),
            new THREE.Vector3(0, 1, 0),
            leafSize * 0.6,
            h * 0.2,
            ATLAS.needle,
            new THREE.Vector3(0, 1, 0),
            true,
          ),
          color: needle,
          card: true,
        });
      }
      return merge(parts, 'tree');
    }
    case 'bush': {
      const size = num('size');
      const flat = num('flat');
      const leaf = col('color');
      const center = new THREE.Vector3(0, size * flat * 0.7, 0);
      for (let q = 0; q < 4; q++) {
        const a = r() * Math.PI * 2;
        parts.push({
          geometry: limb(
            new THREE.Vector3(),
            new THREE.Vector3(Math.cos(a) * size * 0.3, size * flat * 0.6, Math.sin(a) * size * 0.3),
            0.025,
            0.01,
            4,
          ),
          color: col('color').multiplyScalar(0.45),
        });
      }
      for (let q = 0; q < num('cards'); q++) {
        const d = randomDir(r);
        const p = center
          .clone()
          .add(new THREE.Vector3(d.x * size, d.y * size * flat, d.z * size).multiplyScalar(Math.cbrt(r())));
        const up = randomDir(r);
        const normal = p
          .clone()
          .sub(center)
          .normalize()
          .multiplyScalar(0.7)
          .add(new THREE.Vector3(0, 0.5, 0));
        const s2 = num('leafSize') * between(0.75, 1.2);
        // 葉片卡不要插進地面
        p.y = Math.max(p.y, s2 * 0.5);
        parts.push({
          geometry: card(p, perpendicular(up, r), up, s2, s2, ATLAS.leaf, normal),
          color: shade(leaf, between(0.8, 1.1)),
          card: true,
        });
      }
      return merge(parts, 'tree');
    }
    case 'grass': {
      const color = col('color');
      for (let k = 0; k < num('clumps'); k++) {
        const a = r() * Math.PI * 2;
        const d = num('spread') * Math.sqrt(r());
        const base = new THREE.Vector3(Math.cos(a) * d, 0, Math.sin(a) * d);
        const h = num('height') * between(0.75, 1.2);
        const rot = r() * Math.PI;
        // 三張交叉的卡片（從哪個方向看都有草）
        for (let q = 0; q < 3; q++) {
          const t = rot + (q / 3) * Math.PI;
          parts.push({
            geometry: card(
              base,
              new THREE.Vector3(Math.cos(t), 0, Math.sin(t)),
              new THREE.Vector3(0, 1, 0),
              num('width') * between(0.8, 1.2),
              h,
              ATLAS.grass,
              new THREE.Vector3(0, 1, 0),
              true,
            ),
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
      for (let k = 0; k < num('stems'); k++) {
        const a = r() * Math.PI * 2;
        const d = num('spread') * Math.sqrt(r());
        const base = new THREE.Vector3(Math.cos(a) * d, 0, Math.sin(a) * d);
        const h = num('height') * between(0.7, 1.2);
        const rot = r() * Math.PI;
        // 莖葉：兩張交叉的草葉卡
        for (let q = 0; q < 2; q++) {
          const t = rot + (q / 2) * Math.PI;
          parts.push({
            geometry: card(
              base,
              new THREE.Vector3(Math.cos(t), 0, Math.sin(t)),
              new THREE.Vector3(0, 1, 0),
              h * 0.5,
              h * 0.9,
              ATLAS.grass,
              new THREE.Vector3(0, 1, 0),
              true,
            ),
            color: shade(leaf, between(0.85, 1.1)),
            card: true,
          });
        }
        // 花朵：朝上的卡片（稍微斜一點）＋花心
        const top = base.clone().add(new THREE.Vector3(0, h, 0));
        const tilt = new THREE.Vector3(between(-0.3, 0.3), 1, between(-0.3, 0.3)).normalize();
        const side = perpendicular(tilt, r);
        const fwd = new THREE.Vector3().crossVectors(tilt, side).normalize();
        const ps = num('petal') * between(0.8, 1.2);
        parts.push({
          geometry: card(top, side, fwd, ps, ps, ATLAS.flower, tilt),
          color: shade(petal, between(0.9, 1.1)),
          card: true,
        });
        parts.push({
          geometry: new THREE.IcosahedronGeometry(ps * 0.14, 0).translate(top.x, top.y + ps * 0.03, top.z),
          color: col('centerColor'),
        });
      }
      return merge(parts, 'low');
    }
    case 'rock': {
      const color = col('color');
      for (let k = 0; k < num('stones'); k++) {
        const size = num('size') * (k === 0 ? 1 : between(0.35, 0.65));
        const g = new THREE.IcosahedronGeometry(size, num('detail'));
        jitter(g, size * num('rough') * 2, r);
        g.scale(between(0.85, 1.2), num('flat'), between(0.85, 1.2)).rotateY(r() * Math.PI);
        const a = r() * Math.PI * 2;
        const d = k === 0 ? 0 : num('size') * between(0.8, 1.3);
        g.translate(Math.cos(a) * d, size * num('flat') * 0.45, Math.sin(a) * d);
        parts.push({ geometry: g, color: shade(color, between(0.85, 1.1)) });
      }
      break;
    }
    case 'mushroom': {
      for (let k = 0; k < num('count'); k++) {
        const a = r() * Math.PI * 2;
        const d = k === 0 ? 0 : num('spread') * between(0.3, 1);
        const x = Math.cos(a) * d;
        const z = Math.sin(a) * d;
        const h = num('height') * (k === 0 ? 1 : between(0.5, 0.9));
        const cap = num('cap') * (k === 0 ? 1 : between(0.5, 0.9));
        parts.push({
          geometry: new THREE.CylinderGeometry(cap * 0.22, cap * 0.3, h, 6).translate(x, h / 2, z),
          color: col('stemColor'),
        });
        const g = new THREE.SphereGeometry(cap, 7, 4, 0, Math.PI * 2, 0, Math.PI / 2);
        g.scale(1, 0.6, 1).translate(x, h * 0.92, z);
        parts.push({ geometry: g, color: shade(col('color'), between(0.9, 1.1)) });
      }
      break;
    }
    case 'stump': {
      const h = num('height');
      const rad = num('radius');
      const g = new THREE.CylinderGeometry(rad * 0.9, rad, h, 8, 1, true);
      jitter(g, rad * 0.08, r);
      parts.push({ geometry: g.translate(0, h / 2, 0), color: col('color') });
      parts.push({
        geometry: new THREE.CircleGeometry(rad * 0.9, 8).rotateX(-Math.PI / 2).translate(0, h, 0),
        color: col('topColor'),
      });
      for (let k = 0; k < num('roots'); k++) {
        const a = (k / Math.max(1, num('roots'))) * Math.PI * 2 + r() * 0.5;
        const len = rad * between(0.8, 1.4);
        const root = new THREE.ConeGeometry(rad * 0.28, len, 5);
        root.rotateZ(Math.PI / 2 + 0.35).rotateY(-a);
        root.translate(Math.cos(a) * (rad + len * 0.35), rad * 0.15, Math.sin(a) * (rad + len * 0.35));
        parts.push({ geometry: root, color: shade(col('color'), 0.9) });
      }
      break;
    }
    case 'log': {
      const len = num('length');
      const rad = num('radius');
      const g = new THREE.CylinderGeometry(rad * between(0.85, 1), rad, len, 8, 3, true);
      jitter(g, rad * 0.1, r);
      g.rotateZ(Math.PI / 2).translate(0, rad * 0.9, 0);
      parts.push({ geometry: g, color: col('color') });
      for (const side of [-1, 1])
        parts.push({
          geometry: new THREE.CircleGeometry(rad * 0.95, 8)
            .rotateY((side * Math.PI) / 2)
            .translate((side * len) / 2, rad * 0.9, 0),
          color: col('endColor'),
        });
      for (let k = 0; k < num('branches'); k++) {
        const x = between(-len * 0.35, len * 0.35);
        const b = new THREE.CylinderGeometry(rad * 0.15, rad * 0.3, rad * 1.6, 5);
        b.rotateX(between(-0.9, 0.9)).translate(x, rad * 1.6, between(-0.1, 0.1) * rad);
        parts.push({ geometry: b, color: shade(col('color'), 0.9) });
      }
      break;
    }
    case 'crystal': {
      const color = col('color');
      for (let k = 0; k < num('count'); k++) {
        const h = num('height') * (k === 0 ? 1 : between(0.4, 0.85));
        const w = num('width') * between(0.7, 1.2);
        const g = new THREE.CylinderGeometry(0, w, h * 0.3, 6).translate(0, h * 0.85, 0);
        const body = new THREE.CylinderGeometry(w, w * 1.1, h * 0.7, 6).translate(0, h * 0.35, 0);
        const tilt = k === 0 ? 0 : num('spread') * between(0.4, 1);
        const a = r() * Math.PI * 2;
        for (const part of [g, body]) {
          part.rotateZ(tilt).rotateY(a);
          parts.push({ geometry: part, color: shade(color, between(0.8, 1.15)) });
        }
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
