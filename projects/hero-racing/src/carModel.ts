/**
 * 車子的外形：用一串「截面」放樣（loft）成平滑的車身，不需要 3D 建模軟體。
 * 每個截面是一個圓角四邊形（超橢圓）：位置 z、寬、底與頂的高度、頂部寬度（上窄下寬）。
 * 依序連起來就是車身；頭尾加上蓋子。頂點共用、法線平滑，打光後看得出弧面。
 *
 * 座標：車頭朝 -Z，y 朝上，單位公尺（車長約 4.5、寬 1.9）。
 */

/** 一個截面 */
interface Section {
  /** 前後位置（車頭是負的） */
  z: number;
  /** 下半部的半寬 */
  hw: number;
  /** 頂部的半寬（上窄下寬：擋風玻璃、車頂往內收） */
  topHw: number;
  /** 底部、頂部的高度 */
  y0: number;
  y1: number;
}

/** 幾何描述（vertices ＋ indices，給 MeshRenderer 的 geometry） */
export interface LoftGeometry {
  vertices: number[];
  indices: number[];
}

/**
 * 放樣：每個截面取 segments 個點（超橢圓：exponent 越大越方），依序連成管狀，頭尾加蓋
 * @param sections 截面（依 z 由小到大）
 * @param exponent 圓角程度：2 是橢圓，4～6 是圓角四邊形
 */
function loft(sections: readonly Section[], exponent: number, segments = 28): LoftGeometry {
  const vertices: number[] = [];
  const indices: number[] = [];
  const p = 2 / exponent;
  for (const s of sections) {
    const mid = (s.y0 + s.y1) / 2;
    const hh = (s.y1 - s.y0) / 2;
    for (let k = 0; k < segments; k++) {
      const a = (k / segments) * Math.PI * 2;
      const c = Math.cos(a);
      const sn = Math.sin(a);
      const px = Math.sign(c) * Math.abs(c) ** p;
      const py = Math.sign(sn) * Math.abs(sn) ** p;
      const w = s.hw + (s.topHw - s.hw) * ((py + 1) / 2);
      vertices.push(px * w, mid + py * hh, s.z);
    }
  }
  // 側面：相鄰兩個截面之間連成四邊形。截面上的點從右側往上逆時針排、截面往 +Z 排：
  // (b - a)（沿著截面往上）×（c - a)（往後）朝外
  for (let i = 0; i < sections.length - 1; i++)
    for (let k = 0; k < segments; k++) {
      const a = i * segments + k;
      const b = i * segments + ((k + 1) % segments);
      const c = (i + 1) * segments + k;
      const d = (i + 1) * segments + ((k + 1) % segments);
      indices.push(a, b, c, b, d, c);
    }
  // 頭尾的蓋子：中心點連到一圈
  const cap = (ring: number, front: boolean) => {
    const s = sections[ring];
    const center = vertices.length / 3;
    vertices.push(0, (s.y0 + s.y1) / 2, s.z);
    for (let k = 0; k < segments; k++) {
      const a = ring * segments + k;
      const b = ring * segments + ((k + 1) % segments);
      // 車頭的蓋子朝 -Z、車尾朝 +Z
      if (front) indices.push(center, b, a);
      else indices.push(center, a, b);
    }
  };
  cap(0, true);
  cap(sections.length - 1, false);
  return { vertices, indices };
}

/** 車身：低車鼻、往後漸高的引擎蓋、飽滿的側面、略為上翹的車尾 */
export function bodyGeometry(): LoftGeometry {
  return loft(
    [
      { z: -2.28, hw: 0.62, topHw: 0.5, y0: 0.3, y1: 0.46 },
      { z: -2.18, hw: 0.8, topHw: 0.7, y0: 0.24, y1: 0.55 },
      { z: -1.95, hw: 0.9, topHw: 0.8, y0: 0.21, y1: 0.62 },
      { z: -1.45, hw: 0.93, topHw: 0.84, y0: 0.2, y1: 0.7 },
      { z: -0.85, hw: 0.94, topHw: 0.86, y0: 0.2, y1: 0.78 },
      { z: 0, hw: 0.95, topHw: 0.86, y0: 0.2, y1: 0.8 },
      { z: 0.9, hw: 0.96, topHw: 0.86, y0: 0.2, y1: 0.82 },
      { z: 1.6, hw: 0.95, topHw: 0.86, y0: 0.22, y1: 0.85 },
      { z: 2.05, hw: 0.9, topHw: 0.8, y0: 0.26, y1: 0.86 },
      { z: 2.28, hw: 0.8, topHw: 0.7, y0: 0.32, y1: 0.8 },
    ],
    5,
  );
}

/** 車窗（深色玻璃）：從擋風玻璃底部到後窗，頂部往內收 */
export function glassGeometry(): LoftGeometry {
  return loft(
    [
      { z: -0.95, hw: 0.8, topHw: 0.79, y0: 0.74, y1: 0.8 },
      { z: -0.4, hw: 0.8, topHw: 0.62, y0: 0.74, y1: 1.16 },
      { z: 0.35, hw: 0.8, topHw: 0.62, y0: 0.74, y1: 1.22 },
      { z: 1.0, hw: 0.78, topHw: 0.6, y0: 0.76, y1: 1.12 },
      { z: 1.7, hw: 0.76, topHw: 0.72, y0: 0.8, y1: 0.86 },
    ],
    3.2,
  );
}

/** 車頂（和車身同色，蓋在玻璃上面） */
export function roofGeometry(): LoftGeometry {
  return loft(
    [
      { z: -0.25, hw: 0.56, topHw: 0.5, y0: 1.12, y1: 1.18 },
      { z: -0.1, hw: 0.62, topHw: 0.56, y0: 1.14, y1: 1.24 },
      { z: 0.6, hw: 0.62, topHw: 0.56, y0: 1.15, y1: 1.25 },
      { z: 0.85, hw: 0.58, topHw: 0.52, y0: 1.12, y1: 1.19 },
    ],
    4,
  );
}
