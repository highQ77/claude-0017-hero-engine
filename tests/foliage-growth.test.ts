/**
 * 產生植被用的演算法（foliageGrowth.ts）：雜訊、葉序、空間殖民、管線模型、掃出圓管
 */
import * as THREE from 'three';
import { describe, expect, test } from 'vitest';
import {
  type BranchNode,
  GOLDEN_ANGLE,
  branchChains,
  capRings,
  fbm,
  perlin3,
  pipeRadii,
  spaceColonization,
  tube,
  vogel,
} from '../src/terrain/foliageGrowth';
import { generateFoliageShape } from '../src/terrain/foliageShapes';

describe('雜訊與葉序', () => {
  test('Perlin：同樣的種子一樣、在格點上是 0、範圍大約 -1～1、平滑', () => {
    const a = perlin3(3);
    const b = perlin3(3);
    expect(a(1.3, 2.7, 0.4)).toBe(b(1.3, 2.7, 0.4));
    expect(perlin3(4)(1.3, 2.7, 0.4)).not.toBe(a(1.3, 2.7, 0.4));
    expect(a(2, 5, 7)).toBeCloseTo(0, 10);
    let lo = 0;
    let hi = 0;
    for (let i = 0; i < 2000; i++) {
      const v = fbm(a, i * 0.137, i * 0.071, i * 0.053);
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    expect(lo).toBeGreaterThan(-1.01);
    expect(hi).toBeLessThan(1.01);
    expect(hi - lo).toBeGreaterThan(0.5);
    expect(Math.abs(a(0.5, 0.5, 0.5) - a(0.501, 0.5, 0.5))).toBeLessThan(0.01);
  });

  test('Vogel 螺旋：都在圓盤裡、每個點相隔黃金角、彼此不會太近', () => {
    expect(GOLDEN_ANGLE).toBeCloseTo((137.5077 * Math.PI) / 180, 4);
    const pts = Array.from({ length: 50 }, (_, i) => vogel(i, 50, 2));
    for (const [x, z] of pts) expect(Math.hypot(x, z)).toBeLessThanOrEqual(2);
    let minD = Infinity;
    for (let i = 0; i < pts.length; i++)
      for (let j = i + 1; j < pts.length; j++)
        minD = Math.min(minD, Math.hypot(pts[i][0] - pts[j][0], pts[i][1] - pts[j][1]));
    // 50 個點在半徑 2 的圓盤：平均間距大約 0.5，最近的也不會擠在一起
    expect(minD).toBeGreaterThan(0.2);
  });
});

describe('空間殖民與管線模型', () => {
  const grow = () => {
    const nodes: BranchNode[] = [
      { pos: new THREE.Vector3(0, 0, 0), parent: -1, children: [1], radius: 0 },
      { pos: new THREE.Vector3(0, 1, 0), parent: 0, children: [], radius: 0 },
    ];
    const r = (() => {
      let s = 1;
      return () => (s = (s * 16807) % 2147483647) / 2147483647;
    })();
    const points: THREE.Vector3[] = [];
    while (points.length < 150) {
      const p = new THREE.Vector3(r() * 2 - 1, r() * 2 - 1, r() * 2 - 1);
      if (p.length() <= 1) points.push(p.add(new THREE.Vector3(0, 2.5, 0)));
    }
    spaceColonization(nodes, { points, step: 0.2, influence: 1.5, kill: 0.35, iterations: 60 });
    return nodes;
  };

  test('枝長向吸引點、填滿樹冠；子節點的索引比父節點大、每一節一樣長', () => {
    const nodes = grow();
    expect(nodes.length).toBeGreaterThan(30);
    let top = 0;
    for (let i = 1; i < nodes.length; i++) {
      const n = nodes[i];
      expect(n.parent).toBeLessThan(i);
      expect(nodes[n.parent].children).toContain(i);
      if (i > 1) expect(n.pos.distanceTo(nodes[n.parent].pos)).toBeCloseTo(0.2, 5);
      top = Math.max(top, n.pos.y);
    }
    // 長到樹冠的上半部
    expect(top).toBeGreaterThan(3);
    // 有分岔
    expect(nodes.some((n) => n.children.length > 1)).toBe(true);
  });

  test('管線模型：父枝的 r^2.5 = 子枝的和；根最粗、枝梢最細', () => {
    const nodes = grow();
    pipeRadii(nodes, 0.01, 2.5);
    for (const n of nodes) {
      if (!n.children.length) expect(n.radius).toBeCloseTo(0.01, 12);
      else {
        const sum = n.children.reduce((s, c) => s + nodes[c].radius ** 2.5, 0);
        expect(n.radius ** 2.5).toBeCloseTo(sum, 10);
      }
    }
    expect(nodes[0].radius).toBeCloseTo(Math.max(...nodes.map((n) => n.radius)), 12);
  });

  test('分成連續的枝：每個節點都在某一條裡，分岔的枝從分岔點開始', () => {
    const nodes = grow();
    pipeRadii(nodes, 0.01);
    const chains = branchChains(nodes);
    const seen = new Set<number>();
    for (const c of chains) {
      for (let k = 1; k < c.length; k++) expect(nodes[c[k]].parent).toBe(c[k - 1]);
      for (const i of c) seen.add(i);
    }
    expect(seen.size).toBe(nodes.length);
    // 第一條是主幹：從根開始，沿著最粗的子枝
    expect(chains[0][0]).toBe(0);
  });
});

describe('掃出圓管、封口', () => {
  test('每一圈離中心線的距離是半徑；沒有接縫（頂點數 = 圈數 × 邊數）', () => {
    const pts = [new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(1, 2, 0)];
    const t = tube(pts, [0.3, 0.2, 0.1], 6);
    expect(t.geometry.getAttribute('position').count).toBe(18);
    expect(t.geometry.index!.count).toBe(2 * 6 * 6);
    t.rings.forEach((ring, i) => {
      for (const v of ring) expect(v.distanceTo(pts[i])).toBeCloseTo([0.3, 0.2, 0.1][i], 5);
    });
    // 平行移動座標系：圈和中心線的切線垂直
    const tangent = new THREE.Vector3(1, 2, 0).sub(new THREE.Vector3(0, 0, 0)).normalize();
    for (const v of t.rings[1]) expect(v.clone().sub(pts[1]).dot(tangent)).toBeCloseTo(0, 5);
  });

  test('封口分成幾圈（年輪），三角形朝外', () => {
    const t = tube([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 1, 0)], [1, 1], 8);
    const caps = capRings(t.rings[1], new THREE.Vector3(0, 1, 0), 3, new THREE.Vector3(0, 1, 0));
    expect(caps).toHaveLength(3);
    for (const g of caps) {
      g.computeVertexNormals();
      const n = g.getAttribute('normal');
      for (let i = 0; i < n.count; i++) expect(n.getY(i)).toBeGreaterThan(0.99);
    }
  });
});

describe('物件用到這些演算法', () => {
  const size = (g: THREE.BufferGeometry) => {
    g.computeBoundingBox();
    return g.boundingBox!.getSize(new THREE.Vector3());
  };

  test('闊葉樹：樹冠大小決定寬度、高度參數決定高度；樹枝數越多枝越多', () => {
    const narrow = size(generateFoliageShape('tree', { crown: 1 }));
    const wide = size(generateFoliageShape('tree', { crown: 3 }));
    expect(wide.x).toBeGreaterThan(narrow.x * 1.8);
    const tall = size(generateFoliageShape('tree', { height: 10 }));
    expect(tall.y).toBeGreaterThan(8);
    expect(tall.y).toBeLessThan(12);
    const few = generateFoliageShape('tree', { branches: 2 }).getAttribute('position').count;
    const many = generateFoliageShape('tree', { branches: 16 }).getAttribute('position').count;
    expect(many).toBeGreaterThan(few * 1.5);
  });

  test('松樹：圓錐形（下面的枝比上面寬）', () => {
    const g = generateFoliageShape('pine', { height: 8, width: 2 });
    const p = g.getAttribute('position');
    let low = 0;
    let high = 0;
    for (let i = 0; i < p.count; i++) {
      const rr = Math.hypot(p.getX(i), p.getZ(i));
      if (p.getY(i) < 4) low = Math.max(low, rr);
      else if (p.getY(i) > 6) high = Math.max(high, rr);
    }
    expect(low).toBeGreaterThan(high * 1.3);
  });

  test('石頭：底部切平（很多頂點在同一個最低的高度）；水晶最高的是主晶', () => {
    const g = generateFoliageShape('rock', { rough: 0 });
    g.computeBoundingBox();
    const minY = g.boundingBox!.min.y;
    const p = g.getAttribute('position');
    let flat = 0;
    for (let i = 0; i < p.count; i++) if (p.getY(i) < minY + 1e-3) flat++;
    expect(flat).toBeGreaterThan(6);
    const c = size(generateFoliageShape('crystal', { height: 2, count: 6 }));
    expect(c.y).toBeGreaterThan(1.6);
    expect(c.y).toBeLessThan(2.2);
  });
});
