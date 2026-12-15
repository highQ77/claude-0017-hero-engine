/**
 * 一筆一筆畫高度（beginStroke、paintHeights、endStroke）：
 * - 畫的時候碰撞體、植被不重建，放開滑鼠才更新
 * - GPU 筆刷（WebGPU）：compute 只算筆刷的範圍、改好的那一塊放回 A；放開滑鼠時讀回 CPU（去掉每列的對齊）、
 *   複製回原本的高度貼圖、著色器改回讀它（這裡沒有 GPU：假的繪製器記錄呼叫）
 */
import { describe, expect, test, vi } from 'vitest';
import * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, Transform } from '../src/scene';
import { RenderPlugin } from '../src/render';
import { Heightmap, Terrain, TerrainKey, TerrainPlugin, createTerrainData, parseTerrainFile } from '../src/terrain';
import { GpuHeightBrush } from '../src/terrain/gpuBrush';
import { fakeScheduler } from './helpers';

const FILE = parseTerrainFile({ format: 'hero-terrain', version: 1, size: [64, 64], height: [-10, 30] });

function setup() {
  const clock = fakeScheduler();
  const ecs = new EcsPlugin();
  const fakeRenderer = {
    domElement: { parentElement: null, remove() {} },
    shadowMap: {},
    setPixelRatio() {},
    setSize() {},
    render() {},
    clear() {},
    dispose() {},
  } as unknown as import('three/webgpu').WebGPURenderer;
  const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false });
  engine
    .use(ecs)
    .use(new ScenePlugin())
    .use(new RenderPlugin({ renderer: fakeRenderer, size: { width: 10, height: 10 } }))
    .use(new TerrainPlugin());
  engine.start();
  return { world: ecs.world, clock, controller: ecs.world.requireResource(TerrainKey) };
}

describe('一筆一筆畫高度', () => {
  test('畫的時候碰撞體不重建，放開滑鼠才更新；高度在 CPU 上改（沒有 WebGPU）', async () => {
    const { world, clock, controller } = setup();
    const data = createTerrainData(FILE, 65);
    const e = world.spawn(Transform, Terrain.with({ data }));
    clock.frame(16);
    const rebuild = vi.spyOn(controller as unknown as { rebuildCollider(e: number): void }, 'rebuildCollider');
    controller.beginStroke(e);
    for (let i = 0; i < 5; i++)
      controller.paintHeights(e, 'raise', { x: 0, z: 0, radius: 4, strength: 2, falloff: 0 }, 0.1);
    expect(data.heights.sample(0, 0)).toBeCloseTo(1, 5);
    expect(rebuild).not.toHaveBeenCalled();
    const rect = await controller.endStroke(e);
    expect(rect).not.toBeNull();
    expect(rebuild).toHaveBeenCalledTimes(1);
    // 不在一筆裡：照舊每次都更新
    controller.refresh(e, rect);
    expect(rebuild).toHaveBeenCalledTimes(2);
  });
});

describe('GPU 筆刷', () => {
  test('compute 只算筆刷的範圍；讀回 CPU（去掉每列的對齊）、複製回高度貼圖、著色器改回讀它', async () => {
    const hm = new Heightmap(65, 65, 64, 64);
    const heights = new THREE.DataTexture(hm.data, 65, 65);
    const display = { value: heights as THREE.Texture };
    const calls: string[] = [];
    let count = 0;
    const renderer = {
      compute: (node: { count: number }) => {
        count = node.count;
        calls.push('compute');
      },
      copyTextureToTexture: (src: THREE.Texture, dst: THREE.Texture, region?: THREE.Box2, pos?: THREE.Vector2) =>
        calls.push(
          `copy ${src === heights ? 'heights' : 'gpu'}→${dst === heights ? 'heights' : 'gpu'}${region ? ` ${region.min.x},${region.min.y}-${region.max.x},${region.max.y} @${pos!.x},${pos!.y}` : ''}`,
        ),
      backend: {
        // 每一列對齊 256 位元組（64 個 float）：值 = 第幾列 × 100 + 第幾欄
        copyTextureToBuffer: async (_t: THREE.Texture, x: number, y: number, w: number, h: number) => {
          const data = new Float32Array((h - 1) * 64 + w);
          for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) data[r * 64 + c] = (y + r) * 100 + (x + c);
          return data;
        },
      },
    };
    const brush = new GpuHeightBrush(renderer, hm, heights, display);
    brush.begin();
    expect(display.value).not.toBe(heights);
    expect(calls).toEqual(['copy heights→gpu']);
    const rect = brush.apply('raise', { x: 0, z: 0, radius: 3, strength: 1, falloff: 0 }, 0.1)!;
    expect(rect).toEqual({ c0: 29, r0: 29, c1: 35, r1: 35 });
    expect(count).toBe(7 * 7);
    expect(calls.at(-1)).toBe('copy gpu→gpu 29,29-36,36 @29,29');
    brush.apply('smooth', { x: 10, z: 0, radius: 2, strength: 1, falloff: 0 }, 0.1);
    const done = await brush.end();
    expect(done).toEqual({ c0: 29, r0: 29, c1: 44, r1: 35 });
    // 讀回 CPU：對齊的空白去掉了
    expect(hm.data[29 * 65 + 29]).toBe(29 * 100 + 29);
    expect(hm.data[35 * 65 + 44]).toBe(35 * 100 + 44);
    expect(hm.data[0]).toBe(0);
    expect(calls.at(-1)).toBe('copy gpu→heights 29,29-45,36 @29,29');
    expect(display.value).toBe(heights);
    // 第四輪：雜訊、梯田、推移、收縮、斜面整平也在 GPU 上算；侵蝕、蓋章還是 CPU
    expect(GpuHeightBrush.supports('noise')).toBe(true);
    expect(GpuHeightBrush.supports('erode')).toBe(false);
  });
});
