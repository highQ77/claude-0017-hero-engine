/**
 * 地形控制器的 busy、whenIdle（載入畫面用：地形下載好、植被產生好才進遊戲）：
 * 剛加上的地形在下一幀才開始，算忙碌；建好之後不忙；載入失敗也不會讓 whenIdle 永遠等下去。
 */
import { describe, expect, test } from 'vitest';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { RenderPlugin } from '../src/render';
import { ScenePlugin, Transform } from '../src/scene';
import { Terrain, TerrainKey, TerrainPlugin, createTerrainData, parseTerrainFile } from '../src/terrain';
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

describe('地形控制器的 busy、whenIdle', () => {
  test('沒有地形時不忙；剛加上的地形算忙，下一幀建好就不忙，whenIdle 完成', async () => {
    const { world, clock, controller } = setup();
    expect(controller.busy).toBe(false);
    world.spawn(Transform, Terrain.with({ data: createTerrainData(FILE, 33) }));
    expect(controller.busy).toBe(true);
    let idle = false;
    void controller.whenIdle().then(() => (idle = true));
    clock.frame(16);
    await Promise.resolve();
    expect(controller.busy).toBe(false);
    expect(idle).toBe(true);
  });

  test('載入失敗：狀態是 error，不算忙，whenIdle 一樣完成', async () => {
    const { world, clock, controller } = setup();
    const e = world.spawn(Transform, Terrain.with({ src: 'not-found/none.terrain.json' }));
    let idle = false;
    void controller.whenIdle().then(() => (idle = true));
    for (let i = 0; i < 200 && !idle; i++) {
      clock.frame(16);
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(world.get(e, Terrain)!.status).toBe('error');
    expect(controller.busy).toBe(false);
    expect(idle).toBe(true);
  });
});
