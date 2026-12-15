import * as THREE from 'three';
import { describe, expect, test } from 'vitest';
import {
  ChannelMap,
  Heightmap,
  applyHeightBrush,
  applyRamp,
  brushMask,
  brushShape,
  brushWeightAt,
  fillNoise,
  hydraulicErosion,
  paintChannel,
  stampFromImage,
  terrace,
  thermalErosion,
  applyPath,
  createRiverMesh,
  parseTerrainFile,
  samplePath,
  scatterFoliage,
  stringifyTerrainFile,
} from '../src/terrain';
import { createHeightTexture, createWaterMesh } from '../src/terrain/mesh';
import { foliageLod, impostorGeometry } from '../src/terrain/foliageImpostor';
import { defaultTerrainWater } from '../src/terrain/terrainFile';

const brush = { x: 0, z: 0, radius: 5, strength: 1, falloff: 0 };

describe('筆刷形狀與遮罩', () => {
  test('圓形回傳 null；其他形狀是 0～1、同一個種子一樣', () => {
    expect(brushShape('circle')).toBeNull();
    const a = brushShape('rock', 3, 32)!;
    const b = brushShape('rock', 3, 32)!;
    expect(a.size).toBe(32);
    expect(Array.from(a.data)).toEqual(Array.from(b.data));
    expect(Math.min(...a.data)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...a.data)).toBeLessThanOrEqual(1);
    expect(Array.from(brushShape('rock', 4, 32)!.data)).not.toEqual(Array.from(a.data));
  });

  test('形狀圖可以旋轉：方形的角在旋轉 45° 後超出範圍', () => {
    const stamp = brushShape('square', 1, 64)!;
    // 方形在 (4.2, 4.2)（接近角落）還有強度
    expect(brushWeightAt({ ...brush, stamp }, 4.2, 4.2)).toBeGreaterThan(0.5);
    // 轉 45° 後，角落轉到軸上，(4.2, 4.2) 變成在外面
    expect(brushWeightAt({ ...brush, stamp, angle: Math.PI / 4 }, 4.2, 4.2)).toBe(0);
    // 轉 45° 後，軸上 6 公尺（超過半徑）是方形的角
    expect(brushWeightAt({ ...brush, stamp, angle: Math.PI / 4 }, 6.5, 0)).toBeGreaterThan(0);
  });

  test('灰階圖變成形狀圖：白 1、黑 0', () => {
    const px = new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255]);
    const s = stampFromImage(px, 2, 2, 2);
    expect(Array.from(s.data)).toEqual([1, 0, 0, 1]);
  });

  test('遮罩：只畫在坡度範圍、貼圖層上', () => {
    const hm = new Heightmap(33, 33, 32, 32);
    // 左半邊平、右半邊陡
    for (let r = 0; r < 33; r++) for (let c = 0; c < 33; c++) hm.data[r * 33 + c] = c > 16 ? (c - 16) * 2 : 0;
    const steep = brushMask(hm, { slope: [40, 90], blend: 0 })!;
    expect(steep(-8, 0)).toBe(0);
    expect(steep(8, 0)).toBe(1);
    const splat = new ChannelMap(33, 33, 32, 32);
    splat.fill(255, 0, 0, 0);
    expect(brushMask(hm, { layer: { splat, index: 1 } })!(0, 0)).toBe(0);
    expect(brushMask(hm, { layer: { splat, index: 0 } })!(0, 0)).toBe(1);
    expect(brushMask(hm, {})).toBeNull();
    // 用遮罩畫植被：平的地方畫不到
    const map = new ChannelMap(33, 33, 32, 32);
    paintChannel(map, 0, { x: 0, z: 0, radius: 20, strength: 100, falloff: 0, mask: steep }, 1, false);
    expect(map.sample(-8, 0, 0)).toBe(0);
    expect(map.sample(8, 0, 0)).toBe(1);
  });
});

describe('高度工具', () => {
  test('梯田：變成一階一階的', () => {
    expect(terrace(0.2, 2, 1)).toBeCloseTo(0, 2);
    expect(terrace(2.2, 2, 1)).toBeCloseTo(2, 2);
    expect(terrace(5, 2, 0.8)).toBeGreaterThanOrEqual(4);
    const hm = new Heightmap(17, 17, 16, 16);
    for (let i = 0; i < hm.data.length; i++) hm.data[i] = (i % 17) * 0.5;
    for (let n = 0; n < 60; n++)
      applyHeightBrush(hm, 'terrace', { ...brush, radius: 40 }, 0.1, { step: 2, sharpness: 1 });
    // 平的階：同一階裡高度差不多
    expect(Math.abs(hm.at(1, 8) - hm.at(2, 8))).toBeLessThan(0.05);
  });

  test('蓋章：印上形狀，已經比較高的地方不變；負數往下挖', () => {
    const hm = new Heightmap(33, 33, 32, 32);
    hm.data[0] = 50;
    const stamp = brushShape('mountain', 1, 64)!;
    applyHeightBrush(hm, 'stamp', { ...brush, radius: 10, stamp }, 1, { target: 0, amount: 8 });
    expect(hm.sample(0, 0)).toBeGreaterThan(5);
    expect(hm.data[0]).toBe(50);
    applyHeightBrush(hm, 'stamp', { ...brush, radius: 3 }, 1, { target: 0, amount: -4 });
    expect(hm.sample(0, 0)).toBeCloseTo(-4, 1);
  });

  test('坡道：兩點之間平順地從 a 的高度到 b 的高度', () => {
    const hm = new Heightmap(41, 41, 40, 40);
    const rect = applyRamp(hm, { x: -15, z: 0, y: 0 }, { x: 15, z: 0, y: 10 }, 4, 0);
    expect(rect).not.toBeNull();
    expect(hm.sample(-15, 0)).toBeCloseTo(0, 3);
    expect(hm.sample(15, 0)).toBeCloseTo(10, 3);
    expect(hm.sample(0, 0)).toBeCloseTo(5, 3);
    // 坡道外面不變
    expect(hm.sample(0, 10)).toBe(0);
  });

  test('水力侵蝕：山坡出現溝壑（高度改變、總量大致不變），同樣的種子結果一樣', () => {
    const make = () => {
      const hm = new Heightmap(65, 65, 128, 128);
      fillNoise(hm, { height: 30, scale: 60, seed: 2 });
      return hm;
    };
    const a = make();
    const before = a.data.slice();
    const rect = hydraulicErosion(a, { droplets: 3000, seed: 5 });
    expect(rect).not.toBeNull();
    let changed = 0;
    let sumBefore = 0;
    let sumAfter = 0;
    for (let i = 0; i < before.length; i++) {
      if (Math.abs(before[i] - a.data[i]) > 1e-4) changed++;
      sumBefore += before[i];
      sumAfter += a.data[i];
    }
    expect(changed).toBeGreaterThan(100);
    expect(Math.abs(sumAfter - sumBefore) / sumBefore).toBeLessThan(0.05);
    const b = make();
    hydraulicErosion(b, { droplets: 3000, seed: 5 });
    expect(Array.from(b.data)).toEqual(Array.from(a.data));
  });

  test('侵蝕筆刷只改筆刷範圍裡的地方', () => {
    const hm = new Heightmap(65, 65, 64, 64);
    fillNoise(hm, { height: 20, scale: 20, seed: 1 });
    const before = hm.data.slice();
    applyHeightBrush(hm, 'erode', { x: 0, z: 0, radius: 6, strength: 1, falloff: 0.3 }, 1, { seed: 3 });
    for (let r = 0; r < 65; r++)
      for (let c = 0; c < 65; c++) {
        if (Math.hypot(hm.xOf(c), hm.zOf(r)) <= 6.5) continue;
        expect(hm.data[r * 65 + c]).toBe(before[r * 65 + c]);
      }
  });

  test('熱侵蝕：懸崖變得比休止角緩', () => {
    const hm = new Heightmap(33, 33, 32, 32);
    for (let r = 0; r < 33; r++) for (let c = 0; c < 33; c++) hm.data[r * 33 + c] = c >= 16 ? 10 : 0;
    const before = hm.slope(0, 0);
    thermalErosion(hm, { iterations: 200, talus: 30 });
    expect(hm.slope(0, 0)).toBeLessThan(before);
    let max = 0;
    for (let x = -10; x <= 10; x += 0.5) max = Math.max(max, hm.slope(x, 0));
    expect(max).toBeLessThan(45);
  });
});

describe('路與河', () => {
  const make = () => {
    const heights = new Heightmap(81, 81, 80, 80);
    fillNoise(heights, { height: 10, scale: 30, seed: 4 });
    const splat = new ChannelMap(81, 81, 80, 80);
    splat.fill(255, 0, 0, 0);
    const foliage = new ChannelMap(81, 81, 80, 80);
    foliage.fill(255, 255, 0, 0);
    return { heights, splat, foliage };
  };

  test('曲線穿過每一個控制點', () => {
    const line = samplePath(
      [
        [0, 0],
        [10, 5],
        [20, 0],
      ],
      0.5,
    );
    expect(line[0]).toMatchObject({ x: 0, z: 0, s: 0 });
    expect(line.some((p) => Math.hypot(p.x - 10, p.z - 5) < 1e-6)).toBe(true);
    expect(line[line.length - 1].x).toBeCloseTo(20);
    expect(line[line.length - 1].s).toBeGreaterThan(20);
  });

  test('路：路面平順（橫向是平的）、畫上路面、清掉植被；路外面不變', () => {
    const d = make();
    const before = d.heights.data.slice();
    const rect = applyPath(d, {
      name: '路',
      kind: 'road',
      points: [
        [-30, -10],
        [0, 10],
        [30, -5],
      ],
      width: 6,
      falloff: 3,
      layer: 2,
    });
    expect(rect).not.toBeNull();
    // 橫向（垂直路的方向）兩邊幾乎一樣高：在 (0, 10) 附近路是往 x 方向的
    expect(Math.abs(d.heights.sample(0, 8.5) - d.heights.sample(0, 11.5))).toBeLessThan(0.2);
    expect(d.splat.sample(0, 10, 2)).toBeGreaterThan(0.95);
    expect(d.foliage.sample(0, 10, 0)).toBe(0);
    expect(d.foliage.sample(0, 10, 1)).toBe(0);
    // 遠處不變
    const i = 5 * 81 + 75;
    expect(d.heights.data[i]).toBe(before[i]);
    expect(d.foliage.sample(35, 35, 0)).toBe(1);
  });

  test('河：挖下去，河床從上游一直往下', () => {
    const d = make();
    const path = {
      name: '河',
      kind: 'river' as const,
      points: [
        [-35, 0],
        [0, 5],
        [35, 0],
      ] as [number, number][],
      width: 6,
      depth: 2,
    };
    const before = d.heights.sample(0, 5);
    applyPath(d, path);
    expect(d.heights.sample(0, 5)).toBeLessThan(before);
    const line = samplePath(path.points, 1);
    let prev = Number.POSITIVE_INFINITY;
    for (const p of line) {
      const h = d.heights.sample(p.x, p.z);
      expect(h).toBeLessThanOrEqual(prev + 0.15);
      prev = Math.min(prev, h);
    }
    const mesh = createRiverMesh(path, d.heights)!;
    expect(mesh).toBeTruthy();
    // 水面在河床上面
    mesh.geometry.computeBoundingBox();
    expect(mesh.geometry.boundingBox!.max.y).toBeGreaterThan(d.heights.sample(0, 5));
  });

  test('地形檔案存讀 paths', () => {
    const f = parseTerrainFile({
      format: 'hero-terrain',
      version: 1,
      size: [10, 10],
      height: [0, 1],
      layers: [{ name: 'a', color: '#ffffff', tile: 1 }],
      paths: [
        {
          name: 'r',
          kind: 'river',
          points: [
            [0, 0],
            [1, 1],
          ],
          width: 2,
          depth: 1,
          layer: 0,
        },
      ],
    });
    expect(f.paths?.[0]).toMatchObject({ kind: 'river', width: 2, depth: 1, layer: 0 });
    expect(parseTerrainFile(stringifyTerrainFile(f)).paths).toEqual(f.paths);
    expect(() => parseTerrainFile({ ...f, paths: [{ kind: 'lake', points: [], width: 1 }] })).toThrow(/kind/);
  });
});

describe('植被規則與擺放', () => {
  const base = { name: 'x', density: 50, scale: [1, 1] as [number, number], align: 0, maxSlope: 90, seed: 1 };
  const heights = new Heightmap(65, 65, 64, 64);
  const density = new ChannelMap(65, 65, 64, 64);
  density.fill(255, 255, 0, 0);
  const positions = (m: Float32Array) => {
    const out: [number, number][] = [];
    for (let i = 0; i < m.length; i += 16) out.push([m[i + 12], m[i + 14]]);
    return out;
  };

  test('擺放的：位置、大小照擺的，高度貼著地面', () => {
    const hm = new Heightmap(65, 65, 64, 64);
    hm.data.fill(3);
    const m = scatterFoliage({ ...base, density: 0, placed: [[5, -4, 90, 2]] }, 0, hm, density);
    expect(m.length).toBe(16);
    expect([m[12], m[13], m[14]]).toEqual([5, 3, -4]);
    // 大小 2（矩陣第一行的長度）
    expect(Math.hypot(m[0], m[1], m[2])).toBeCloseTo(2);
  });

  test('跟著貼圖層：只長在那一層上（不看畫的密度）', () => {
    const splat = new ChannelMap(65, 65, 64, 64);
    // 左半邊第 0 層、右半邊第 1 層
    for (let y = 0; y < 65; y++)
      for (let x = 0; x < 65; x++) splat.data.set(x < 32 ? [255, 0, 0, 0] : [0, 255, 0, 0], (y * 65 + x) * 4);
    const empty = new ChannelMap(65, 65, 64, 64);
    const m = scatterFoliage({ ...base, rules: { layer: 1 } }, 0, heights, empty, undefined, undefined, { splat });
    const pts = positions(m);
    expect(pts.length).toBeGreaterThan(50);
    expect(pts.every(([x]) => x > -1)).toBe(true);
  });

  test('避開路：離路的邊緣幾公尺內不長', () => {
    const paths = [
      {
        name: 'r',
        kind: 'road' as const,
        points: [
          [-32, 0],
          [32, 0],
        ] as [number, number][],
        width: 4,
      },
    ];
    const m = scatterFoliage({ ...base, rules: { avoidPaths: 3 } }, 0, heights, density, undefined, undefined, {
      paths,
    });
    const pts = positions(m);
    expect(pts.length).toBeGreaterThan(50);
    expect(pts.every(([, z]) => Math.abs(z) >= 2 + 3 - 0.01)).toBe(true);
  });

  test('長在另一種植被附近', () => {
    const tree = { ...base, density: 0.5, seed: 3 };
    const bush = { ...base, density: 80, seed: 4, rules: { near: { foliage: 0, radius: 3 } } };
    const trees = positions(scatterFoliage(tree, 0, heights, density));
    expect(trees.length).toBeGreaterThan(0);
    const bushes = positions(
      scatterFoliage(bush, 1, heights, density, undefined, undefined, { foliage: [tree, bush], density }),
    );
    expect(bushes.length).toBeGreaterThan(0);
    for (const [x, z] of bushes) expect(trees.some(([tx, tz]) => Math.hypot(tx - x, tz - z) <= 3 + 1e-6)).toBe(true);
  });

  test('地形檔案存讀規則與擺放；規則指到不存在的層會報錯', () => {
    const raw = {
      format: 'hero-terrain',
      version: 1,
      size: [10, 10],
      height: [0, 1],
      layers: [{ name: 'a', color: '#ffffff', tile: 1 }],
      foliage: [
        { name: 't', density: 1, placed: [[1, 2, 45, 1.5]] },
        { name: 'b', density: 1, rules: { layer: 0, avoidPaths: 2, near: { foliage: 0, radius: 3 } } },
      ],
    };
    const f = parseTerrainFile(raw);
    expect(f.foliage[0].placed).toEqual([[1, 2, 45, 1.5]]);
    expect(f.foliage[1].rules).toEqual({ layer: 0, avoidPaths: 2, near: { foliage: 0, radius: 3 } });
    expect(parseTerrainFile(stringifyTerrainFile(f)).foliage).toEqual(f.foliage);
    expect(() => parseTerrainFile({ ...raw, foliage: [{ name: 'b', density: 1, rules: { layer: 3 } }] })).toThrow(
      /rules.layer/,
    );
  });
});

describe('水面的進階設定、洞', () => {
  const raw = {
    format: 'hero-terrain',
    version: 1,
    size: [10, 10],
    height: [0, 1],
    layers: [{ name: 'a', color: '#ffffff', tile: 1 }],
    holes: true,
    water: { level: 1, swell: 0.8, reflection: 0.3, sky: '#AABBCC', underwater: false },
  };

  test('存讀 holes 與水面的海浪、反射、天空、水面下', () => {
    const f = parseTerrainFile(raw);
    expect(f.holes).toBe(true);
    expect(f.water).toMatchObject({ swell: 0.8, reflection: 0.3, sky: '#aabbcc', underwater: false });
    expect(parseTerrainFile(stringifyTerrainFile(f))).toEqual(f);
    expect(() => parseTerrainFile({ ...raw, water: { level: 0, reflection: 2 } })).toThrow(/reflection/);
    expect(parseTerrainFile({ ...raw, holes: false }).holes).toBeUndefined();
  });

  test('有海浪的水面分成小格子；沒有時是一片', () => {
    const hm = new Heightmap(9, 9, 40, 40);
    const tex = createHeightTexture(hm);
    const flat = createWaterMesh(defaultTerrainWater(0), { texture: tex, heightmap: hm });
    const waves = createWaterMesh({ ...defaultTerrainWater(0), swell: 1 }, { texture: tex, heightmap: hm });
    expect(flat.geometry.getAttribute('position').count).toBe(4);
    expect(waves.geometry.getAttribute('position').count).toBeGreaterThan(100);
  });
});

describe('遠景的假植被', () => {
  test('交叉的兩片四邊形包住模型；距離決定畫哪一種', () => {
    const box = new THREE.Box3(new THREE.Vector3(-1, 0, -2), new THREE.Vector3(1, 6, 2));
    const g = impostorGeometry(box);
    g.computeBoundingBox();
    expect(g.boundingBox!.min.y).toBeCloseTo(0);
    expect(g.boundingBox!.max.y).toBeCloseTo(6);
    expect(g.index!.count).toBe(12);
    expect(foliageLod(10, 80, 200)).toBe('mesh');
    expect(foliageLod(100, 80, 200)).toBe('impostor');
    expect(foliageLod(250, 80, 200)).toBe('none');
    expect(foliageLod(100, 0, 0)).toBe('mesh');
  });

  test('存讀 impostor', () => {
    const f = parseTerrainFile({
      format: 'hero-terrain',
      version: 1,
      size: [10, 10],
      height: [0, 1],
      layers: [{ name: 'a', color: '#ffffff', tile: 1 }],
      foliage: [
        { name: '樹', color: '#228833', density: 1, scale: [1, 1], align: 0, maxSlope: 30, seed: 1, impostor: 90 },
      ],
    });
    expect(f.foliage[0].impostor).toBe(90);
    expect(parseTerrainFile(stringifyTerrainFile(f)).foliage[0].impostor).toBe(90);
  });
});

describe('河的水面朝上', () => {
  test('三角形的法線朝 +y（從上面看得到）', () => {
    const hm = new Heightmap(65, 65, 64, 64);
    const m = createRiverMesh(
      {
        name: '河',
        kind: 'river',
        points: [
          [-20, 0],
          [0, 5],
          [20, 0],
        ],
        width: 6,
      },
      hm,
    )!;
    const n = m.geometry.getAttribute('normal');
    for (let i = 0; i < n.count; i++) expect(n.getY(i)).toBeGreaterThan(0.5);
  });
});
