/**
 * 不用 import three 就能建立的物件：create.mesh／group／points、自訂頂點的幾何、toon／normal 材質、
 * 畫布貼圖、模型動畫片段 create.clip。
 */
import * as THREE from 'three';
import { describe, expect, test } from 'vitest';
import { create } from '../src';

describe('create.mesh／group／points', () => {
  test('網格：描述轉成幾何與材質，並套用名稱、位置、旋轉、縮放、陰影', () => {
    const m = create.mesh({ box: [1, 2, 3] }, '#ff0000', {
      name: 'arm',
      position: [1, 2, 3],
      rotation: [0, Math.PI, 0],
      scale: 2,
      castShadow: true,
    });
    expect(m).toBeInstanceOf(THREE.Mesh);
    expect(m.name).toBe('arm');
    expect(m.position.toArray()).toEqual([1, 2, 3]);
    expect(m.rotation.y).toBeCloseTo(Math.PI);
    expect(m.scale.toArray()).toEqual([2, 2, 2]);
    expect(m.castShadow).toBe(true);
    expect((m.material as THREE.MeshStandardMaterial).color.getHexString()).toBe('ff0000');
  });

  test('群組：第一個參數可以是設定，其他是子物件', () => {
    const a = create.mesh({ sphere: 0.5 });
    const b = create.mesh({ box: 1 });
    const g = create.group({ name: 'robot', position: [0, 1, 0] }, a, b);
    expect(g.name).toBe('robot');
    expect(g.position.y).toBe(1);
    expect(g.children).toEqual([a, b]);
  });

  test('點雲：接受 [x, y, z] 陣列或攤平的數字', () => {
    const p1 = create.points([
      [0, 0, 0],
      [1, 2, 3],
    ]);
    const p2 = create.points([0, 0, 0, 1, 2, 3], { size: 0.2, blending: 'additive' });
    expect(p1.geometry.getAttribute('position').count).toBe(2);
    expect(p2.geometry.getAttribute('position').getZ(1)).toBe(3);
    expect((p2.material as THREE.PointsMaterial).size).toBe(0.2);
    expect((p2.material as THREE.PointsMaterial).blending).toBe(THREE.AdditiveBlending);
  });

  test('線條：segments 每兩點一段、strip 連成一條、loop 補上第一點', () => {
    const pts: [number, number, number][] = [
      [0, 0, 0],
      [1, 0, 0],
      [1, 1, 0],
    ];
    const seg = create.lines([0, 0, 0, 1, 2, 3]);
    expect(seg).toBeInstanceOf(THREE.LineSegments);
    expect(seg.geometry.getAttribute('position').count).toBe(2);
    const strip = create.lines(pts, { mode: 'strip', color: '#ff0000', position: [0, 2, 0] });
    expect(strip).not.toBeInstanceOf(THREE.LineSegments);
    expect(strip).toBeInstanceOf(THREE.Line);
    expect(strip.material.color.getHexString()).toBe('ff0000');
    expect(strip.position.y).toBe(2);
    const loop = create.lines(pts, { mode: 'loop', colors: [1, 0, 0, 0, 1, 0, 0, 0, 1] });
    const pos = loop.geometry.getAttribute('position');
    expect(pos.count).toBe(4);
    expect([pos.getX(3), pos.getY(3), pos.getZ(3)]).toEqual([0, 0, 0]);
    expect(loop.geometry.getAttribute('color').count).toBe(4);
    expect(loop.material.vertexColors).toBe(true);
  });

  test('線條：additive 半透明、不寫深度；有 opacity 才半透明；dynamic 不被裁掉', () => {
    const glow = create.lines([0, 0, 0, 1, 0, 0], { blending: 'additive', opacity: 0, dynamic: true });
    expect(glow.material.blending).toBe(THREE.AdditiveBlending);
    expect(glow.material.transparent).toBe(true);
    expect(glow.material.depthWrite).toBe(false);
    expect(glow.material.opacity).toBe(0);
    expect(glow.frustumCulled).toBe(false);
    expect((glow.geometry.getAttribute('position') as THREE.BufferAttribute).usage).toBe(THREE.DynamicDrawUsage);
    const plain = create.lines([0, 0, 0, 1, 0, 0]);
    expect(plain.material.transparent).toBe(false);
    expect(plain.material.depthWrite).toBe(true);
  });

  test('邊框線：正多面體的稜線（八面體 12 條）', () => {
    const gem = create.edges({ octahedron: 1 }, { color: '#00ffff', blending: 'additive', scale: 2 });
    expect(gem).toBeInstanceOf(THREE.LineSegments);
    expect(gem.geometry.getAttribute('position').count).toBe(24);
    expect(gem.scale.x).toBe(2);
    expect(gem.material.blending).toBe(THREE.AdditiveBlending);
  });
});

describe('描述的新種類', () => {
  test('vertices：自訂頂點，沒給法線時自動計算；數量不對時說明', () => {
    const g = create.geometry({ vertices: [-1, 0, 0, 1, 0, 0, 0, 1, 0], colors: [1, 0, 0, 0, 1, 0, 0, 0, 1] });
    expect(g.getAttribute('position').count).toBe(3);
    expect(g.getAttribute('color').count).toBe(3);
    expect(g.getAttribute('normal').getZ(0)).toBeCloseTo(1);
    expect(() => create.geometry({ vertices: [0, 0] })).toThrow(/3 的倍數/);
    expect(() => create.geometry({ vertices: [0, 0, 0], colors: [1, 0] })).toThrow(/colors 要有 3 個數字/);
  });

  test('toon、normal 材質', () => {
    expect(create.material({ toon: { color: '#00ff00' } })).toBeInstanceOf(THREE.MeshToonMaterial);
    expect(create.material({ normal: { wireframe: true } }).wireframe).toBe(true);
  });

  test('貼圖可以給畫布，pixelated 為最近點取樣', () => {
    const canvas = { width: 4, height: 4 } as unknown as HTMLCanvasElement;
    const t = create.texture(canvas, { pixelated: true, repeat: 2 });
    expect(t).toBeInstanceOf(THREE.CanvasTexture);
    expect(t.magFilter).toBe(THREE.NearestFilter);
    expect(t.repeat.toArray()).toEqual([2, 2]);
    expect(t.colorSpace).toBe(THREE.SRGBColorSpace);
  });
});

describe('create.clip', () => {
  test('依屬性選擇軌道種類；rotation 轉成四元數', () => {
    const clip = create.clip('test', {
      'arm.rotation': {
        times: [0, 1],
        values: [
          [0, 0, 0],
          [0, 0, Math.PI / 2],
        ],
      },
      'arm.position': {
        times: [0, 2],
        values: [
          [0, 0, 0],
          [0, 1, 0],
        ],
      },
      'arm.visible': { times: [0, 1], values: [true, false] },
      'arm.material.opacity': { times: [0, 1], values: [1, 0], interpolation: 'step' },
      'arm.material.color': { times: [0, 1], values: ['#ff0000', '#0000ff'] },
    });
    const [rot, pos, vis, op, col] = clip.tracks;
    expect(clip.duration).toBe(2);
    expect(rot).toBeInstanceOf(THREE.QuaternionKeyframeTrack);
    expect(rot.name).toBe('arm.quaternion');
    expect(rot.values[6]).toBeCloseTo(Math.sin(Math.PI / 4)); // 第二個時間點的 z
    expect(pos).toBeInstanceOf(THREE.VectorKeyframeTrack);
    expect(vis).toBeInstanceOf(THREE.BooleanKeyframeTrack);
    expect(op).toBeInstanceOf(THREE.NumberKeyframeTrack);
    expect(op.getInterpolation()).toBe(THREE.InterpolateDiscrete);
    expect(col).toBeInstanceOf(THREE.ColorKeyframeTrack);
  });

  test('時間點和數值數量不一樣時說明', () => {
    expect(() => create.clip('bad', { '.position': { times: [0, 1], values: [[0, 0, 0]] } })).toThrow(/數量要一樣/);
  });

  test('播放：mixer 依名稱找到物件', () => {
    const arm = create.mesh({ box: 1 }, '#fff', { name: 'arm' });
    const root = create.group(arm);
    const clip = create.clip('up', {
      'arm.position': {
        times: [0, 1],
        values: [
          [0, 0, 0],
          [0, 2, 0],
        ],
      },
    });
    const mixer = new THREE.AnimationMixer(root);
    mixer.clipAction(clip).play();
    mixer.update(0.5);
    expect(arm.position.y).toBeCloseTo(1);
  });
});

describe('細節層級（LOD）', () => {
  test('依距離換物件', () => {
    const fine = create.mesh({ sphere: 1 }, '#fff');
    const rough = create.mesh({ box: 1 }, '#fff');
    const lod = create.lod(
      [
        [fine, 0],
        [rough, 30],
      ],
      { position: [0, 0, 0], name: 'tree' },
    );
    expect(lod).toBeInstanceOf(THREE.LOD);
    expect(lod.name).toBe('tree');
    const cam = new THREE.PerspectiveCamera();
    cam.position.set(0, 0, 10);
    cam.updateMatrixWorld();
    lod.updateMatrixWorld();
    lod.update(cam);
    expect([fine.visible, rough.visible]).toEqual([true, false]);
    cam.position.set(0, 0, 50);
    cam.updateMatrixWorld();
    lod.update(cam);
    expect([fine.visible, rough.visible]).toEqual([false, true]);
  });
});
