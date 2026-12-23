/** 效能分析器：遊戲端的量測、場景盤點，以及統計與建議 */
import {
  BoxGeometry,
  DataTexture,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  PerspectiveCamera,
  PointLight,
  Scene,
} from 'three';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Engine } from '../src/core';
import { EcsPlugin, World } from '../src/ecs';
import {
  type AdviceInput,
  type Summary,
  advise,
  growth,
  percentile,
  summarize,
  systemStats,
} from '../src/editors/profiler/analysis';
import { WINDOW, frameAt } from '../src/editors/profiler/charts';
import { Name } from '../src/scene';
import { type ProfileFrame, Profiler, countDraws, phaseTimes } from '../src/scene/profiler';
import { type ProfileScene, type SceneSource, profileScene } from '../src/scene/profilerScene';
import { fakeScheduler } from './helpers';

afterEach(() => void vi.useRealTimers());

function setup() {
  const engine = new Engine({ scheduler: fakeScheduler().scheduler, pauseOnHidden: false });
  const ecs = new EcsPlugin();
  engine.use(ecs);
  return { engine, ecs };
}

/** 忙碌等待（毫秒） */
const busy = (ms: number) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

describe('量測每一幀', () => {
  test('沒有人來拿時不量；開始後記下每個系統的時間與固定步長次數', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { engine, ecs } = setup();
    ecs.addSystem({ name: 'slow', run: () => busy(3) });
    ecs.addSystem({ name: 'quick', phase: 'lateUpdate', run: () => {} });
    const p = new Profiler(engine);
    engine.loop.step(1 / 60);
    expect(engine.loop.probe).toBeNull();

    expect(p.read(0).frames).toEqual([]);
    expect(p.recording).toBe(true);
    engine.loop.step(2 / 60 + 1e-6);
    engine.loop.step(1 / 60);
    const r = p.read(0);
    expect(r.frames.map((f) => f.n)).toEqual([1, 2]);
    expect(r.frames[0].interval).toBeCloseTo(33.33, 1);
    expect(r.frames[0].fixedSteps).toBeGreaterThanOrEqual(2);
    const slow = r.systems.findIndex((s) => s.name === 'slow');
    expect(r.systems[slow].phase).toBe('update');
    expect(r.frames[0].systems[slow]).toBeGreaterThanOrEqual(2.9);
    expect(r.frames[0].cpu).toBeGreaterThanOrEqual(r.frames[0].systems[slow]);
    expect(r.systems.map((s) => s.name)).toContain('quick');
    // 只給還沒拿過的
    expect(p.read(1).frames.map((f) => f.n)).toEqual([2]);
    // 兩秒沒來拿：自動停
    vi.advanceTimersByTime(2100);
    expect(p.recording).toBe(false);
    expect(engine.loop.probe).toBeNull();
  });

  test('量測中加入的系統排在後面，前面的幀沒有那一格', () => {
    const { engine, ecs } = setup();
    const p = new Profiler(engine);
    p.read(0);
    engine.loop.step(1 / 60);
    ecs.addSystem({ name: 'later', phase: 'render', run: () => busy(1) });
    engine.loop.step(1 / 60);
    const { systems, frames } = p.read(0);
    p.stop();
    const i = systems.findIndex((s) => s.name === 'later');
    expect(frames[0].systems[i]).toBeUndefined();
    expect(frames[1].systems[i]).toBeGreaterThan(0.9);
    expect(phaseTimes(systems, frames[1])[4]).toBeGreaterThan(0.9);
  });

  test('繪製器比分析器晚準備好：接上後才開始算，GPU 計時停止後還原', async () => {
    const { engine } = setup();
    let ready = false;
    const renderer = {
      info: {
        render: { drawCalls: 0, triangles: 0 },
        memory: { geometries: 1, textures: 2, total: 300 },
        reset() {},
      },
      hasFeature() {
        if (!ready) throw new Error('還沒初始化');
        return true;
      },
      backend: { trackTimestamp: false, timestampQueryPool: {}, resolveTimestampsAsync: async () => 2.5 },
    };
    const p = new Profiler(engine);
    p.read(0);
    engine.loop.step(1 / 60);
    engine.use({
      name: 'render',
      install() {},
      get renderer() {
        return renderer;
      },
    } as never);
    engine.on('render', () => void (renderer.info.render.drawCalls += 7));
    engine.loop.step(1 / 60);
    expect(p.read(0).gpuTiming).toBe(false);
    ready = true;
    engine.loop.step(1 / 60);
    await new Promise((r) => setTimeout(r));
    const r = p.read(0);
    expect(r.frames.map((f) => f.calls)).toEqual([0, 7, 7]);
    expect(r.frames[2]).toMatchObject({ geometries: 1, textures: 2, gpuBytes: 300 });
    expect(r.gpuTiming).toBe(true);
    expect(r.gpu).toEqual([[3, 2.5]]);
    expect(renderer.backend.trackTimestamp).toBe(true);
    p.stop();
    expect(renderer.backend.trackTimestamp).toBe(false);
  });

  test('繪製統計在幀的中間歸零也不會漏算；停止後還原', () => {
    const info = {
      render: { drawCalls: 5, triangles: 100 },
      memory: { geometries: 0, textures: 0 },
      reset() {
        this.render.drawCalls = 0;
        this.render.triangles = 0;
      },
    };
    const original = info.reset;
    const c = countDraws(info);
    info.render.drawCalls += 3;
    info.render.triangles += 30;
    info.reset();
    info.render.drawCalls += 2;
    info.render.triangles += 20;
    expect(c.take()).toEqual({ calls: 5, triangles: 50 });
    expect(c.take()).toEqual({ calls: 0, triangles: 0 });
    c.restore();
    expect(info.reset).toBe(original);
  });
});

describe('場景盤點', () => {
  test('每個實體的三角形、貼圖、陰影、看不看得到；同樣的網格找得出來', () => {
    const world = new World();
    const scene = new Scene();
    const camera = new PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.z = 10;
    camera.updateMatrixWorld();
    const box = new BoxGeometry(); // 12 個三角形
    const map = new DataTexture(new Uint8Array(64 * 32 * 4), 64, 32);
    map.name = 'wood';
    const material = new MeshStandardMaterial({ map });
    const add = (o: Object3D, name: string) => {
      const e = world.spawn(Name.with({ value: name }));
      o.userData.entity = e;
      scene.add(o);
      return e;
    };
    for (let i = 0; i < 12; i++) add(new Mesh(box, material), `box${i}`);
    const model = new Object3D();
    const hidden = new Mesh(new BoxGeometry(), new MeshStandardMaterial());
    hidden.visible = false;
    const shown = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ transparent: true }));
    shown.castShadow = true;
    model.add(shown, hidden);
    model.position.z = 50; // 攝影機後面
    add(model, 'model');
    const light = new PointLight();
    light.castShadow = true;
    const lamp = add(light, 'lamp');
    scene.updateMatrixWorld(true);

    const source: SceneSource = {
      activeCameraObject: camera,
      entityOf(o) {
        for (let x = o; x; x = x.parent) if (x.userData.entity !== undefined) return x.userData.entity;
        return null;
      },
      size: { width: 800, height: 600 },
      pixelRatio: 2,
      adaptive: false,
    };
    const r = profileScene(scene, source, world);
    expect(r.objectCount).toBe(13);
    const first = r.objects.find((o) => o.name === 'box0')!;
    expect(first).toMatchObject({ triangles: 12, calls: 1, inView: true, castShadow: false });
    expect(r.textures[first.textures[0]]).toMatchObject({ name: 'wood', slot: 'map', width: 64, height: 32 });
    expect(r.textures[0].users).toHaveLength(5);
    // 藏起來的子網格不算
    expect(r.objects.find((o) => o.name === 'model')).toMatchObject({
      triangles: 12,
      meshes: 1,
      inView: false,
      transparent: true,
      castShadow: true,
    });
    expect(r.repeats).toHaveLength(1);
    expect(r.repeats[0]).toMatchObject({ count: 12, triangles: 144 });
    expect(r.lights).toEqual([
      { e: lamp, name: 'lamp', type: 'PointLight', castShadow: true, shadowMapSize: 512, shadowPasses: 6 },
    ]);
    expect([r.width, r.height]).toEqual([1600, 1200]);
  });
});

const frame = (n: number, over: Partial<ProfileFrame> = {}): ProfileFrame => ({
  n,
  interval: 16.7,
  cpu: 4,
  systems: Float32Array.from([1, 3]),
  fixedSteps: 1,
  calls: 100,
  triangles: 1000,
  geometries: 10,
  textures: 5,
  gpuBytes: 0,
  heap: null,
  ...over,
});
const many = (count: number, over: (i: number) => Partial<ProfileFrame> = () => ({})) =>
  Array.from({ length: count }, (_, i) => frame(i + 1, over(i)));

describe('統計', () => {
  test('FPS、GPU（只算量到的幀）、掉幀、系統排行', () => {
    const frames = many(100, (i) => (i < 5 ? { interval: 60 } : {}));
    const s = summarize(
      frames,
      new Map([
        [1, 4],
        [2, 6],
      ]),
      1000 / 60,
    );
    expect(s.gpu).toBe(5);
    expect(s.dropped).toBeCloseTo(0.05);
    expect(s.fps).toBeCloseTo(1000 / (0.05 * 60 + 0.95 * 16.7));
    const stats = systemStats(
      [
        { name: 'a', phase: 'update' },
        { name: 'b', phase: 'render' },
      ],
      frames,
    );
    expect(stats.map((x) => x.name)).toEqual(['b', 'a']);
    expect(stats[0].share).toBeCloseTo(0.75);
    // 載入時的一次大停頓：平均被拉高，中位數不變
    const load = summarize(
      [frame(1, { interval: 0 }), ...many(99), frame(101, { interval: 9000, cpu: 9000 })],
      new Map(),
      16.7,
    );
    expect(load.interval).toBeGreaterThan(90);
    expect([load.intervalMid, load.cpuMid]).toEqual([16.7, 4]);
    expect(summarize([], new Map(), 16).fps).toBe(0);
  });

  test('百分位；一直增加（鋸齒狀的記憶體回收不算）', () => {
    expect(percentile([3, 1, 2, 4], 0.5)).toBe(3);
    const saw = Array.from({ length: 90 }, (_, i) => 100 + (i % 10));
    expect(growth(saw)).toBe(0);
    expect(growth(saw.map((v, i) => v + i))).toBeGreaterThan(40);
    expect(growth([1, 2, 3])).toBe(0);
  });

  test('滑鼠的位置 → 第幾幀（新的在右邊）', () => {
    expect(frameAt(299.5, 300, 10)).toBe(9);
    expect(frameAt(290.5, 300, 10)).toBe(0);
    expect(frameAt(100, 300, 10)).toBe(-1);
    expect(frameAt(20, 340, WINDOW, 40)).toBe(-1);
    expect(frameAt(40.5, 340, WINDOW, 40)).toBe(0);
  });
});

describe('建議', () => {
  const scene = (over: Partial<ProfileScene> = {}): ProfileScene => ({
    objectCount: 0,
    objects: [],
    repeats: [],
    textures: [],
    lights: [],
    width: 1280,
    height: 720,
    pixelRatio: 1,
    adaptive: false,
    ...over,
  });
  const run = (summary: Partial<Summary>, over: Partial<AdviceInput> = {}) =>
    advise({
      summary: { ...summarize(many(120), new Map(), 1000 / 60), ...summary },
      systems: [],
      history: [],
      scene: scene(),
      budget: 1000 / 60,
      ...over,
    });
  const ids = (list: { id: string }[]) => list.map((a) => a.id);

  test('順暢、場景簡單：沒有建議；資料太少也不給', () => {
    expect(run({})).toEqual([]);
    expect(run({ frames: 10, intervalMid: 100 })).toEqual([]);
  });

  test('慢的時候分得出 CPU、GPU 或都不是', () => {
    expect(run({ intervalMid: 30, cpuMid: 25, gpuMid: 5 })[0]).toMatchObject({
      id: 'bottleneck',
      title: 'CPU 跟不上 60 FPS',
    });
    expect(run({ intervalMid: 30, cpuMid: 5, gpuMid: 25 })[0].title).toBe('GPU 跟不上 60 FPS');
    expect(ids(run({ intervalMid: 30, cpuMid: 3, gpuMid: 3 }))).toEqual(['elsewhere']);
    expect(ids(run({ dropped: 0.1 }))).toEqual(['spikes']);
  });

  test('慢的系統、記憶體與貼圖一直增加', () => {
    const systems = [{ name: 'ai', phase: 'update' as const, avg: 9, mid: 9, max: 12, share: 0.8 }];
    expect(run({}, { systems })[0]).toMatchObject({ id: 'system:update:ai', level: 'serious' });
    const history = many(120, (i) => ({ heap: i * 1048576, textures: i }));
    expect(ids(run({}, { history }))).toEqual(['heap', 'leak']);
  });

  test('場景的問題：順暢時是參考，慢的時候是警告；帶著可以框出來的實體', () => {
    const s = scene({
      width: 2880,
      height: 1800,
      pixelRatio: 2,
      repeats: [{ count: 300, triangles: 3600, entities: [7, 8], name: 'tree' }],
      textures: [
        { name: 'big.png', slot: 'map', width: 4096, height: 4096, bytes: 89e6, compressed: false, users: ['a'] },
        { name: 'sky.png', slot: 'map', width: 4096, height: 4096, bytes: 89e6, compressed: false, users: ['b'] },
      ],
      lights: [{ e: 3, name: 'lamp', type: 'PointLight', castShadow: true, shadowMapSize: 4096, shadowPasses: 6 }],
    });
    const calm = run({}, { scene: s });
    expect(calm.every((a) => a.level === 'info')).toBe(true);
    expect(calm.find((a) => a.id === 'instances')?.entities).toEqual([7, 8]);
    expect(ids(calm).sort()).toEqual(['big-textures', 'compress', 'instances', 'shadow-size', 'shadows']);
    const slow = run({ intervalMid: 30, gpuMid: 25 }, { scene: s });
    expect(slow.find((a) => a.id === 'shadows')?.level).toBe('warning');
    expect(ids(slow)).toContain('resolution');
  });
});
