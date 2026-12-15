/**
 * 水面的海浪與波紋（waterWaves.ts）：隨機的 Gerstner 波、可以無縫重複的波紋貼圖；地形檔案的 water.wind、water.seed
 */
import { describe, expect, test } from 'vitest';
import { Heightmap, parseTerrainFile } from '../src/terrain';
import { createWaterMesh } from '../src/terrain/mesh';
import * as THREE from 'three';
import { gerstnerHeight, gerstnerWaves, waterRipplePixels } from '../src/terrain/waterWaves';

describe('Gerstner 海浪', () => {
  test('同一個種子一樣、不同的種子不一樣', () => {
    expect(gerstnerWaves(1, 30, 5)).toEqual(gerstnerWaves(1, 30, 5));
    expect(gerstnerWaves(1, 30, 5)).not.toEqual(gerstnerWaves(1, 30, 6));
    expect(gerstnerWaves(0, 30, 5)).toEqual([]);
  });

  test('振幅加起來是 swell，陡度加起來不超過 0.7（不會打結）', () => {
    for (const swell of [0.2, 1, 4]) {
      const waves = gerstnerWaves(swell, 0, 3);
      expect(waves.length).toBe(8);
      expect(waves.reduce((s, w) => s + w.amplitude, 0)).toBeCloseTo(swell, 6);
      expect(waves.reduce((s, w) => s + w.steepness * w.k * w.amplitude, 0)).toBeLessThanOrEqual(0.7 + 1e-9);
    }
  });

  test('深水的色散關係：ω² = g·k，長波跑得快；波長不短於網格能畫的（8 公尺）', () => {
    const waves = gerstnerWaves(1.5, 0, 9);
    for (const w of waves) {
      expect(w.omega ** 2).toBeCloseTo(9.81 * w.k, 6);
      expect((Math.PI * 2) / w.k).toBeGreaterThanOrEqual(8 - 1e-9);
    }
    const byLength = [...waves].sort((a, b) => a.k - b.k);
    expect(byLength[0].omega / byLength[0].k).toBeGreaterThan(byLength.at(-1)!.omega / byLength.at(-1)!.k);
  });

  test('方向集中在風向附近', () => {
    for (const wind of [0, 90, 225]) {
      const waves = gerstnerWaves(1, wind, 4);
      const wx = Math.cos((wind * Math.PI) / 180);
      const wz = Math.sin((wind * Math.PI) / 180);
      // 平均的方向和風向差不到 45°
      const mx = waves.reduce((s, w) => s + w.dirX, 0);
      const mz = waves.reduce((s, w) => s + w.dirZ, 0);
      expect((mx * wx + mz * wz) / Math.hypot(mx, mz)).toBeGreaterThan(Math.cos(Math.PI / 4));
    }
  });

  test('高度在 ±swell 之間，隨時間變化（不是靜止的）', () => {
    const waves = gerstnerWaves(0.8, 30, 2);
    let changed = false;
    for (let i = 0; i < 50; i++) {
      const x = i * 3.7;
      const h0 = gerstnerHeight(waves, x, i, 0);
      expect(Math.abs(h0)).toBeLessThanOrEqual(0.8 + 1e-9);
      if (Math.abs(gerstnerHeight(waves, x, i, 1.5) - h0) > 0.05) changed = true;
    }
    expect(changed).toBe(true);
  });
});

describe('波紋貼圖', () => {
  test('可以無縫重複：左右、上下的邊接得起來', () => {
    const size = 64;
    const p = waterRipplePixels(3, size);
    const h = (x: number, y: number) => p[(y * size + x) * 4 + 3];
    let inside = 0;
    let seam = 0;
    for (let i = 0; i < size; i++) {
      for (let k = 0; k < size - 1; k++) inside += Math.abs(h(k, i) - h(k + 1, i)) + Math.abs(h(i, k) - h(i, k + 1));
      seam += Math.abs(h(size - 1, i) - h(0, i)) + Math.abs(h(i, size - 1) - h(i, 0));
    }
    expect(seam / (2 * size)).toBeLessThan((inside / (2 * size * (size - 1))) * 2.5 + 1);
  });

  test('不同的種子花紋不一樣；斜率有正有負', () => {
    const a = waterRipplePixels(1, 32);
    const b = waterRipplePixels(2, 32);
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff += Math.abs(a[i] - b[i]);
    expect(diff / a.length).toBeGreaterThan(10);
    const xs = Array.from({ length: a.length / 4 }, (_, i) => a[i * 4]);
    expect(Math.min(...xs)).toBeLessThan(100);
    expect(Math.max(...xs)).toBeGreaterThan(155);
  });
});

describe('地形檔案的 water.wind、water.seed', () => {
  const file = (water: Record<string, unknown>) =>
    JSON.stringify({
      format: 'hero-terrain',
      version: 1,
      size: [64, 64],
      height: [-10, 20],
      layers: [{ name: 'a', color: '#ffffff', tile: 1 }],
      foliage: [],
      water: { level: 0, color: '#3fa7b8', deepColor: '#2f6f96', depth: 6, opacity: 0.8, waves: 0.5, ...water },
    });

  test('讀得進來；不合理的值有錯誤訊息', () => {
    expect(parseTerrainFile(file({ wind: 120, seed: 7 })).water).toMatchObject({ wind: 120, seed: 7 });
    expect(() => parseTerrainFile(file({ wind: 400 }))).toThrow(/wind/);
    expect(() => parseTerrainFile(file({ seed: 1.5 }))).toThrow(/seed/);
    expect(() => parseTerrainFile(file({ seed: 0 }))).toThrow(/seed/);
    expect(parseTerrainFile(file({ extend: 220 })).water?.extend).toBe(220);
    expect(() => parseTerrainFile(file({ extend: -1 }))).toThrow(/extend/);
  });
});

describe('水面延伸到地形外（extend）', () => {
  const hm = new Heightmap(17, 17, 64, 64);
  const tex = new THREE.DataTexture(new Float32Array(17 * 17 * 4), 17, 17);
  const water = { level: 0, color: '#3fa7b8', deepColor: '#2f6f96', depth: 6, opacity: 0.8, waves: 0.5, swell: 0.5 };
  const width = (m: THREE.Mesh) => {
    m.geometry.computeBoundingBox();
    const b = m.geometry.boundingBox!;
    return [b.max.x - b.min.x, b.max.z - b.min.z];
  };

  test('整塊的水面往四邊延伸；湖不受影響', () => {
    expect(width(createWaterMesh(water, { texture: tex, heightmap: hm }))).toEqual([64, 64]);
    expect(width(createWaterMesh({ ...water, extend: 100 }, { texture: tex, heightmap: hm }))).toEqual([264, 264]);
    const lake = createWaterMesh({ ...water, extend: 100 }, { texture: tex, heightmap: hm }, [-10, -10, 10, 10]);
    expect(width(lake)).toEqual([20, 20]);
  });
});
