/**
 * 內建植被形狀的物理材質：程式產生的表面貼圖（foliageSurfaces.ts）、合併零件時加的屬性（surf、occl、tubeUv、axis）、
 * 每一種形狀的材質設定（foliageShapeMaterial）
 */
import * as THREE from 'three';
import { describe, expect, test } from 'vitest';
import { foliageShapeMaterial } from '../src/terrain/foliage';
import { FOLIAGE_SHAPE_KINDS, generateFoliageShape } from '../src/terrain/foliageShapes';
import { type FoliageSurface, SHAPE_SURFACES, surfacePixels } from '../src/terrain/foliageSurfaces';

const SURFACES: FoliageSurface[] = ['bark', 'rock', 'wood', 'soft'];

describe('表面貼圖', () => {
  test.each(SURFACES)('%s：可以無縫重複（左右、上下的邊接得起來）', (kind) => {
    const size = 64;
    const p = surfacePixels(kind, size);
    const h = (x: number, y: number) => p[(y * size + x) * 4 + 2];
    let inside = 0;
    let seamX = 0;
    let seamY = 0;
    for (let i = 0; i < size; i++) {
      for (let k = 0; k < size - 1; k++) inside += Math.abs(h(k, i) - h(k + 1, i));
      seamX += Math.abs(h(size - 1, i) - h(0, i));
      seamY += Math.abs(h(i, size - 1) - h(i, 0));
    }
    const step = inside / (size * (size - 1));
    // 接縫的落差和相鄰像素差不多（沒有接好時會差好幾倍）
    expect(seamX / size, 'x').toBeLessThan(step * 2.5 + 1);
    expect(seamY / size, 'y').toBeLessThan(step * 2.5 + 1);
  });

  test.each(SURFACES)('%s：法線、高度、粗糙度在合理的範圍', (kind) => {
    const p = surfacePixels(kind, 32);
    let rough = 0;
    let minH = 255;
    let maxH = 0;
    for (let i = 0; i < p.length; i += 4) {
      // 法線的 x、y 長度不超過 1
      expect(Math.hypot(p[i] - 127.5, p[i + 1] - 127.5)).toBeLessThanOrEqual(128.5);
      minH = Math.min(minH, p[i + 2]);
      maxH = Math.max(maxH, p[i + 2]);
      rough += p[i + 3] / 255;
    }
    expect(maxH - minH, '有起伏').toBeGreaterThan(40);
    rough /= p.length / 4;
    expect(rough).toBeGreaterThan(0.4);
    expect(rough).toBeLessThan(1);
  });
});

/** 幾何用了幾個頂點緩衝區（交錯放在同一個緩衝區的算一個） */
function vertexBuffers(g: THREE.BufferGeometry): number {
  const buffers = new Set<unknown>();
  for (const a of Object.values(g.attributes))
    buffers.add(
      (a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute
        ? (a as THREE.InterleavedBufferAttribute).data
        : a,
    );
  return buffers.size;
}

describe('合併零件時加的屬性', () => {
  test.each(FOLIAGE_SHAPE_KINDS)('%s：頂點緩衝區不超過 7 個（WebGPU 最多 8 個，每一棵的矩陣還要一個）', (kind) => {
    const g = generateFoliageShape(kind, {}, 2);
    expect(vertexBuffers(g)).toBeLessThanOrEqual(7);
    for (const name of ['surf', 'occl', 'tubeUv', 'axis', 'sway'])
      expect(g.getAttribute(name).count, name).toBe(g.getAttribute('position').count);
  });

  test('表面的種類：樹有葉片卡與圓管，石頭只有實心零件，樹樁有圓管與切面', () => {
    const kinds = (kind: (typeof FOLIAGE_SHAPE_KINDS)[number]) => {
      const s = generateFoliageShape(kind, {}, 1).getAttribute('surf');
      return new Set(Array.from({ length: s.count }, (_, i) => s.getX(i)));
    };
    expect([...kinds('tree')].sort()).toEqual([0, 1]);
    expect([...kinds('rock')]).toEqual([2]);
    expect([...kinds('stump')].sort()).toEqual([1, 2]);
  });

  test('圓管的 UV：接縫那一格接起來（沒有一個三角形橫跨整張貼圖）', () => {
    const g = generateFoliageShape('stump', {}, 1);
    const surf = g.getAttribute('surf');
    const uv = g.getAttribute('tubeUv');
    let maxU = 0;
    for (let i = 0; i < uv.count; i += 3) {
      if (surf.getX(i) !== 1) continue;
      const us = [uv.getX(i), uv.getX(i + 1), uv.getX(i + 2)];
      expect(Math.max(...us) - Math.min(...us)).toBeLessThan(1.6);
      maxU = Math.max(maxU, ...us);
    }
    // 樹樁很粗：繞一圈重複好幾次
    expect(maxU).toBeGreaterThan(3);
  });

  test('烘焙的遮蔽：0～1，樹冠裡面比外面暗，草的根部比尖端暗', () => {
    const tree = generateFoliageShape('tree', {}, 1);
    const occl = tree.getAttribute('occl');
    const surf = tree.getAttribute('surf');
    const pos = tree.getAttribute('position');
    const cards: { d: number; o: number }[] = [];
    const box = new THREE.Box3();
    for (let i = 0; i < pos.count; i++)
      if (surf.getX(i) === 0) box.expandByPoint(new THREE.Vector3().fromBufferAttribute(pos, i));
    const center = box.getCenter(new THREE.Vector3());
    for (let i = 0; i < occl.count; i++) {
      expect(occl.getX(i)).toBeGreaterThan(0);
      expect(occl.getX(i)).toBeLessThanOrEqual(1);
      if (surf.getX(i) === 0)
        cards.push({ d: new THREE.Vector3().fromBufferAttribute(pos, i).distanceTo(center), o: occl.getX(i) });
    }
    cards.sort((a, b) => a.d - b.d);
    const avg = (xs: { o: number }[]) => xs.reduce((s, x) => s + x.o, 0) / xs.length;
    const q = Math.floor(cards.length / 4);
    expect(avg(cards.slice(0, q))).toBeLessThan(avg(cards.slice(-q)));

    const grass = generateFoliageShape('grass', {}, 1);
    const go = grass.getAttribute('occl');
    const gp = grass.getAttribute('position');
    let low = 1;
    let high = 0;
    for (let i = 0; i < gp.count; i++)
      if (gp.getY(i) < 0.02) low = Math.min(low, go.getX(i));
      else high = Math.max(high, go.getX(i));
    expect(low).toBeLessThan(high);
  });
});

describe('材質', () => {
  type NodeMat = THREE.Material & {
    isNodeMaterial?: boolean;
    roughnessNode: unknown;
    aoNode: unknown;
    normalNode: unknown;
    colorNode: unknown;
    emissiveNode: unknown;
  };

  test.each(FOLIAGE_SHAPE_KINDS)('%s：物理材質（金屬度 0），顏色、粗糙度、AO、法線都由節點算', (kind) => {
    const m = foliageShapeMaterial(kind) as NodeMat & { metalness: number; flatShading: boolean };
    expect(m.isNodeMaterial).toBe(true);
    expect(m.metalness).toBe(0);
    expect(m.flatShading).toBe(false);
    for (const k of ['roughnessNode', 'aoNode', 'normalNode', 'colorNode'] as const) expect(m[k], k).toBeTruthy();
    expect(m.userData.localNormal).toBeTruthy();
    // 封閉的實心形狀只畫正面
    expect(m.side).toBe(kind === 'rock' || kind === 'crystal' ? THREE.FrontSide : THREE.DoubleSide);
  });

  test('水晶：清漆、折射率、薄膜干涉，邊緣發光', () => {
    const m = foliageShapeMaterial('crystal') as NodeMat & {
      isMeshPhysicalNodeMaterial?: boolean;
      clearcoat: number;
      ior: number;
      iridescence: number;
    };
    expect(m.isMeshPhysicalNodeMaterial).toBe(true);
    expect(m.clearcoat).toBe(1);
    expect(m.ior).toBeGreaterThan(1.4);
    expect(m.iridescence).toBeGreaterThan(0);
    expect(m.emissiveNode).toBeTruthy();
  });

  test('每一種形狀的表面設定都對得上產生的零件', () => {
    for (const kind of FOLIAGE_SHAPE_KINDS) {
      const s = generateFoliageShape(kind, {}, 1).getAttribute('surf');
      const used = new Set(Array.from({ length: s.count }, (_, i) => s.getX(i)));
      // 有圓管（1）的形狀要設定圓管的表面（花、蘑菇的莖也算）；草、水晶沒有圓管
      if (used.has(1)) expect(SHAPE_SURFACES[kind].tube, kind).toBeDefined();
    }
  });
});
