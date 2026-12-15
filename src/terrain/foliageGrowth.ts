/**
 * 產生植被與小物件用的演算法（foliageShapes.ts 用）：都是業界、論文裡常用的做法。
 *
 * - 雜訊：Perlin 改良版雜訊（Perlin 2002）與 fBm（分形布朗運動，幾層雜訊疊起來）：樹皮、石頭的凹凸
 * - 葉序：黃金角 137.5°（Vogel 1979）：花瓣、草叢、蘑菇群均勻又自然地排開
 * - 樹枝：空間殖民演算法（Space Colonization，Runions、Lane、Prusinkiewicz 2007）：
 *   樹冠裡撒吸引點，樹枝一步一步往附近的點長，長到的點拿掉；樹枝自然地填滿樹冠、不會互相穿過
 * - 樹枝粗細：管線模型（pipe model，達文西法則）：父枝的截面積 ≈ 子枝截面積的和（r^2.5 = Σ r_i^2.5）
 * - 樹枝的網格：沿著曲線掃出圓管（generalized cylinder），用平行移動座標系（parallel transport frames）
 *   讓圓管不會扭轉；接在一起的枝幹是一條連續的管子
 */
import * as THREE from 'three';

/** 0～1 的亂數 */
export type Rng = () => number;

/**
 * 固定的亂數（mulberry32）：同樣的種子同樣的序列
 * @param seed 種子
 */
export function rng(seed: number): Rng {
  let a = (Math.floor(seed) * 2654435761) >>> 0 || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 三維雜訊（大約 -1～1） */
export type Noise3 = (x: number, y: number, z: number) => number;

/**
 * Perlin 改良版雜訊（Ken Perlin 2002）：平滑、沒有方向性，同樣的種子同樣的結果
 * @param seed 種子
 */
export function perlin3(seed: number): Noise3 {
  const r = rng(seed * 31 + 7);
  const p = new Uint8Array(512);
  const base = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [base[i], base[j]] = [base[j], base[i]];
  }
  for (let i = 0; i < 512; i++) p[i] = base[i & 255];
  const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  const grad = (h: number, x: number, y: number, z: number) => {
    const k = h & 15;
    const u = k < 8 ? x : y;
    const v = k < 4 ? y : k === 12 || k === 14 ? x : z;
    return ((k & 1) === 0 ? u : -u) + ((k & 2) === 0 ? v : -v);
  };
  return (x, y, z) => {
    const X = Math.floor(x) & 255;
    const Y = Math.floor(y) & 255;
    const Z = Math.floor(z) & 255;
    x -= Math.floor(x);
    y -= Math.floor(y);
    z -= Math.floor(z);
    const u = fade(x);
    const v = fade(y);
    const w = fade(z);
    const A = p[X] + Y;
    const AA = p[A] + Z;
    const AB = p[A + 1] + Z;
    const B = p[X + 1] + Y;
    const BA = p[B] + Z;
    const BB = p[B + 1] + Z;
    return lerp(
      lerp(
        lerp(grad(p[AA], x, y, z), grad(p[BA], x - 1, y, z), u),
        lerp(grad(p[AB], x, y - 1, z), grad(p[BB], x - 1, y - 1, z), u),
        v,
      ),
      lerp(
        lerp(grad(p[AA + 1], x, y, z - 1), grad(p[BA + 1], x - 1, y, z - 1), u),
        lerp(grad(p[AB + 1], x, y - 1, z - 1), grad(p[BB + 1], x - 1, y - 1, z - 1), u),
        v,
      ),
      w,
    );
  };
}

/**
 * fBm（分形布朗運動）：頻率加倍、振幅減半的幾層雜訊疊起來（大約 -1～1）
 * @param noise 雜訊
 * @param x 位置
 * @param y 位置
 * @param z 位置
 * @param octaves 幾層
 */
export function fbm(noise: Noise3, x: number, y: number, z: number, octaves = 4): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let f = 1;
  for (let o = 0; o < octaves; o++) {
    sum += noise(x * f, y * f, z * f) * amp;
    norm += amp;
    amp *= 0.5;
    f *= 2.03; // 不是剛好 2：各層的格子不會對齊
  }
  return sum / norm;
}

/** 黃金角（弧度，137.5°） */
export const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

/**
 * Vogel 的葉序螺旋：圓盤裡 n 個點的第 i 個（均勻、不規則、沒有明顯的排列方向）
 * @param i 第幾個（0 起）
 * @param n 總共幾個
 * @param radius 圓盤的半徑
 * @param rotate 整體轉動（弧度）
 */
export function vogel(i: number, n: number, radius: number, rotate = 0): [x: number, z: number] {
  const rr = radius * Math.sqrt((i + 0.5) / Math.max(1, n));
  const a = i * GOLDEN_ANGLE + rotate;
  return [Math.cos(a) * rr, Math.sin(a) * rr];
}

/** 樹枝的一個節點 */
export interface BranchNode {
  /** 位置 */
  pos: THREE.Vector3;
  /** 父節點（-1：根） */
  parent: number;
  /** 子節點 */
  children: number[];
  /** 半徑（pipeRadii 算出來） */
  radius: number;
}

/** 空間殖民演算法的設定 */
export interface ColonizeOptions {
  /** 吸引點（樹冠的形狀） */
  points: THREE.Vector3[];
  /** 每一步長多長 */
  step: number;
  /** 吸引點影響多遠的節點 */
  influence: number;
  /** 節點長到多近時拿掉吸引點 */
  kill: number;
  /** 最多幾步 */
  iterations: number;
  /** 向性（加到生長方向上：往上是向光性、往下是重力） */
  tropism?: THREE.Vector3;
}

/**
 * 空間殖民演算法（Runions 2007）：從已有的節點（樹幹）開始，每一步每個吸引點找最近的節點，
 * 節點往吸引它的點的平均方向長一節；節點長到夠近時拿掉那個點。沒有點、或不再長時停止
 * @param nodes 開始的節點（會加上長出來的節點；子節點的索引一定比父節點大）
 * @param o 設定
 */
export function spaceColonization(nodes: BranchNode[], o: ColonizeOptions): BranchNode[] {
  const pts = o.points;
  const alive = new Uint8Array(pts.length).fill(1);
  const cell = Math.max(o.influence, 1e-4);
  const grid = new Map<number, number[]>();
  const cellKey = (x: number, y: number, z: number) => (x + 512) * 1048576 + (y + 512) * 1024 + (z + 512);
  const addToGrid = (i: number) => {
    const p = nodes[i].pos;
    const k = cellKey(Math.floor(p.x / cell), Math.floor(p.y / cell), Math.floor(p.z / cell));
    const list = grid.get(k);
    if (list) list.push(i);
    else grid.set(k, [i]);
  };
  for (let i = 0; i < nodes.length; i++) addToGrid(i);
  const kill2 = o.kill * o.kill;
  const minGap2 = (o.step * 0.2) ** 2;
  for (let it = 0; it < o.iterations; it++) {
    const pull = new Map<number, THREE.Vector3>();
    for (let k = 0; k < pts.length; k++) {
      if (!alive[k]) continue;
      const p = pts[k];
      const cx = Math.floor(p.x / cell);
      const cy = Math.floor(p.y / cell);
      const cz = Math.floor(p.z / cell);
      let best = -1;
      let bestD = o.influence * o.influence;
      for (let dx = -1; dx <= 1; dx++)
        for (let dy = -1; dy <= 1; dy++)
          for (let dz = -1; dz <= 1; dz++) {
            const list = grid.get(cellKey(cx + dx, cy + dy, cz + dz));
            if (!list) continue;
            for (const i of list) {
              const d = nodes[i].pos.distanceToSquared(p);
              if (d < bestD) {
                bestD = d;
                best = i;
              }
            }
          }
      if (best < 0) continue;
      if (bestD < kill2) {
        alive[k] = 0;
        continue;
      }
      const dir = p.clone().sub(nodes[best].pos).normalize();
      const acc = pull.get(best);
      if (acc) acc.add(dir);
      else pull.set(best, dir);
    }
    if (!pull.size) break;
    let grew = 0;
    for (const [i, dir] of pull) {
      dir.normalize();
      if (o.tropism) dir.add(o.tropism).normalize();
      if (!Number.isFinite(dir.x) || dir.lengthSq() < 1e-6) continue;
      const pos = nodes[i].pos.clone().addScaledVector(dir, o.step);
      // 兩邊的點一樣拉時會在原地來回：已經有很近的子節點就不再長
      if (nodes[i].children.some((c) => nodes[c].pos.distanceToSquared(pos) < minGap2)) continue;
      const j = nodes.length;
      nodes.push({ pos, parent: i, children: [], radius: 0 });
      nodes[i].children.push(j);
      addToGrid(j);
      grew++;
    }
    if (!grew) break;
  }
  return nodes;
}

/**
 * 管線模型（pipe model，達文西法則）：從枝梢往回算，父枝的 r^e = Σ 子枝的 r^e
 * @param nodes 節點（子節點的索引比父節點大）
 * @param tip 枝梢的半徑
 * @param exponent 指數（2 是截面積相加；實際的樹大約 2～3，常用 2.5）
 */
export function pipeRadii(nodes: BranchNode[], tip: number, exponent = 2.5): void {
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    if (!n.children.length) {
      n.radius = tip;
      continue;
    }
    let s = 0;
    for (const c of n.children) s += nodes[c].radius ** exponent;
    n.radius = s ** (1 / exponent);
  }
}

/**
 * 把樹枝分成一條一條連續的枝（每個節點沿著最粗的子枝走下去；其他子枝開新的一條，從分岔的節點開始）
 * @param nodes 節點
 */
export function branchChains(nodes: BranchNode[]): number[][] {
  const chains: number[][] = [];
  const queue: [from: number, start: number][] = [];
  for (let i = 0; i < nodes.length; i++) if (nodes[i].parent < 0) queue.push([-1, i]);
  while (queue.length) {
    const [from, start] = queue.shift()!;
    const chain = from >= 0 ? [from] : [];
    let cur = start;
    for (;;) {
      chain.push(cur);
      const ch = nodes[cur].children;
      if (!ch.length) break;
      let main = ch[0];
      for (const c of ch) if (nodes[c].radius > nodes[main].radius) main = c;
      for (const c of ch) if (c !== main) queue.push([cur, c]);
      cur = main;
    }
    chains.push(chain);
  }
  return chains;
}

/** 掃出來的圓管：幾何與每一圈的頂點位置（封口用） */
export interface Tube {
  /** 幾何（有索引；圓周接起來，沒有接縫） */
  geometry: THREE.BufferGeometry;
  /** 每一圈的頂點位置 */
  rings: THREE.Vector3[][];
}

/**
 * 沿著折線掃出圓管（generalized cylinder）：平行移動座標系，圓管不會扭轉
 * @param points 中心線
 * @param radii 每一點的半徑
 * @param sides 圓周分幾邊
 * @param shape 每一圈、每一個角度的半徑倍率（樹皮的凹凸、板根）；省略時是圓的
 * @param tubeTile 樹皮貼圖繞一圈大約幾公尺重複一次（UV 用）
 */
export function tube(
  points: readonly THREE.Vector3[],
  radii: readonly number[],
  sides: number,
  shape?: (ring: number, angle: number) => number,
  tubeTile = 0.32,
): Tube {
  const n = points.length;
  const tangents = points.map((_, i) => {
    const a = points[Math.max(0, i - 1)];
    const b = points[Math.min(n - 1, i + 1)];
    const t = b.clone().sub(a);
    return t.lengthSq() > 1e-12 ? t.normalize() : new THREE.Vector3(0, 1, 0);
  });
  // 第一圈的法線：和切線垂直、固定的方向（同樣的輸入同樣的結果）
  const t0 = tangents[0];
  let normal = new THREE.Vector3()
    .crossVectors(t0, Math.abs(t0.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0))
    .normalize();
  const pos: number[] = [];
  const axis: number[] = [];
  const uvs: number[] = [];
  const rings: THREE.Vector3[][] = [];
  const q = new THREE.Quaternion();
  // 貼圖的 UV：u 繞一圈重複整數次（接縫對得起來），v 是沿著中心線的長度；照根部的周長讓貼圖大約是正方形
  const around = Math.max(1, Math.round((Math.PI * 2 * radii[0]) / tubeTile));
  const tileV = Math.max(1e-3, (Math.PI * 2 * radii[0]) / around);
  let along = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0) {
      q.setFromUnitVectors(tangents[i - 1], tangents[i]);
      normal = normal.applyQuaternion(q).normalize();
      along += points[i].distanceTo(points[i - 1]);
    }
    const binormal = new THREE.Vector3().crossVectors(tangents[i], normal).normalize();
    const ring: THREE.Vector3[] = [];
    for (let s = 0; s < sides; s++) {
      const a = (s / sides) * Math.PI * 2;
      const r = radii[i] * (shape ? shape(i, a) : 1);
      const v = points[i]
        .clone()
        .addScaledVector(normal, Math.cos(a) * r)
        .addScaledVector(binormal, Math.sin(a) * r);
      ring.push(v);
      pos.push(v.x, v.y, v.z);
      axis.push(tangents[i].x, tangents[i].y, tangents[i].z);
      uvs.push(s / sides, along / tileV, around);
    }
    rings.push(ring);
  }
  const index: number[] = [];
  for (let i = 0; i < n - 1; i++)
    for (let s = 0; s < sides; s++) {
      const a = i * sides + s;
      const b = i * sides + ((s + 1) % sides);
      const c = a + sides;
      const d = b + sides;
      index.push(a, c, b, b, c, d);
    }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  // 樹皮貼圖用：沿著中心線的方向（法線貼圖的切線座標）；tubeUv 是（第幾分之一圈 0～1、沿著長度、繞一圈重複幾次）：
  // 接縫那一格的三角形從接近 1 跳回 0，換成沒有索引的三角形之後再接起來（foliageShapes 的 merge）
  g.setAttribute('axis', new THREE.Float32BufferAttribute(axis, 3));
  g.setAttribute('tubeUv', new THREE.Float32BufferAttribute(uvs, 3));
  g.setIndex(index);
  return { geometry: g, rings };
}

/**
 * 封口：圓管一端的一圈頂點縮到中心，分成幾圈（年輪）；回傳每一圈的幾何（由外往內）
 * @param rim 那一圈的頂點
 * @param center 中心
 * @param rings 分幾圈
 * @param outward 封口朝外的方向（決定三角形的方向）
 */
export function capRings(
  rim: readonly THREE.Vector3[],
  center: THREE.Vector3,
  rings: number,
  outward: THREE.Vector3,
): THREE.BufferGeometry[] {
  const out: THREE.BufferGeometry[] = [];
  const m = rim.length;
  // 頂點順序：照 rim 的方向算出來的法線和 outward 反向時翻過來
  const nrm = new THREE.Vector3().subVectors(rim[0], center).cross(new THREE.Vector3().subVectors(rim[1 % m], center));
  const flip = nrm.dot(outward) < 0;
  const at = (k: number, s: number) => center.clone().lerp(rim[k % m], s);
  for (let ring = 0; ring < rings; ring++) {
    const s1 = 1 - ring / rings;
    const s0 = 1 - (ring + 1) / rings;
    const pos: number[] = [];
    for (let k = 0; k < m; k++) {
      const a1 = at(k, s1);
      const b1 = at(k + 1, s1);
      const a0 = at(k, s0);
      const b0 = at(k + 1, s0);
      const tris = s0 > 0 ? [a1, b1, b0, a1, b0, a0] : [a1, b1, a0];
      if (flip) for (let t = 0; t < tris.length; t += 3) [tris[t + 1], tris[t + 2]] = [tris[t + 2], tris[t + 1]];
      for (const v of tris) pos.push(v.x, v.y, v.z);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    out.push(g);
  }
  return out;
}

/**
 * 三次 Bézier 曲線上的 n + 1 個點
 * @param p0 起點
 * @param p1 控制點
 * @param p2 控制點
 * @param p3 終點
 * @param n 分幾段
 */
export function bezier(
  p0: THREE.Vector3,
  p1: THREE.Vector3,
  p2: THREE.Vector3,
  p3: THREE.Vector3,
  n: number,
): THREE.Vector3[] {
  const curve = new THREE.CubicBezierCurve3(p0, p1, p2, p3);
  return curve.getPoints(n);
}
