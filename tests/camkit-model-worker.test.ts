/**
 * MediaPipe 在 Web Worker 裡偵測：
 * - CamKit：一格送去偵測後，結果回來才分析「同一格」；等的時候不擷取新的一格；結果太久沒回來就放掉重送
 * - mediapipe.ts 的 Worker 用戶端（假的 Worker）：send／take、晚回來的舊結果不要、Worker 出錯改在主執行緒上
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import * as input from '../src/input';
import { InputPlugin } from '../src/input';
import { PluginManager } from '../src/plugins';
import camkit, { CamKitKey } from '../src/packages/camkit';
import type { PoseDetection, PoseModel } from '../src/packages/camkit/mediapipe';
import type { WorkerRequest, WorkerResponse } from '../src/packages/camkit/mediapipe.worker';
import { fakeScheduler } from './helpers';

// vitest 用 node 的 require 載入 opencv.js（見 tests/opencv.test.ts）
vi.mock('@techstark/opencv-js', async () => {
  const nodeModule = 'node:module';
  const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
    createRequire(url: string): (id: string) => unknown;
  };
  return { default: createRequire(import.meta.url)('@techstark/opencv-js') };
});

// 主執行緒上的偵測本體（真的 MediaPipe 在 Node 裡跑不起來）：假的，記錄有沒有被用到
const core = vi.hoisted(() => ({ created: 0, detected: 0 }));
vi.mock('../src/packages/camkit/mediapipeCore', () => ({
  createPoseCore: async () => {
    core.created++;
    return {
      delegate: 'CPU' as const,
      detect: (_rgba: Uint8Array, W: number, H: number) => {
        core.detected++;
        return { landmarks: null, mask: new Uint8Array(W * H) };
      },
      close() {},
    };
  },
  createHandCore: async () => ({ delegate: 'CPU' as const, detect: () => [], close() {} }),
}));

const W = 480;
const H = 360;

describe('CamKit：送去 Worker 偵測的一格', () => {
  test('結果回來才分析同一格；等的時候不擷取新的一格；每個結果只分析一次', async () => {
    const clock = fakeScheduler();
    const ecs = new EcsPlugin();
    const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false })
      .use(ecs)
      .use(new InputPlugin({ getGamepads: () => [] }));
    const plugins = new PluginManager(engine, { api: { input } });
    await plugins.install(camkit, { source: 'sample', detector: 'model', rate: 30, processWidth: W });
    engine.start();
    const cam = ecs.world.getResource(CamKitKey)!;
    const frame = () => clock.frame(1000 / 60);
    for (let i = 0; i < 10; i++) frame();

    // 換成「真的影像」的來源與 Worker 那樣晚回來的模型
    let grabs = 0;
    const source = {
      element: null,
      isSample: false,
      size: () => ({ width: W, height: H }),
      grab(dst: { data: Uint8Array }) {
        grabs++;
        dst.data[0] = grabs; // 第幾格
        return true;
      },
      stop() {},
    };
    const sent: number[] = [];
    let ready: PoseDetection | null = null;
    const model: PoseModel = {
      delegate: 'GPU',
      inWorker: true,
      send(rgba) {
        sent.push(rgba[0]);
        return true;
      },
      take() {
        const r = ready;
        ready = null;
        return r;
      },
      close() {},
    };
    const impl = cam as unknown as {
      source: unknown;
      model: PoseModel;
      frame: { data: Uint8Array } | null;
      analyzeFrame(...args: unknown[]): void;
    };
    impl.source = source;
    impl.model = model;
    const analyzed: { frameId: number; detection: unknown }[] = [];
    const original = impl.analyzeFrame.bind(cam);
    impl.analyzeFrame = (...args: unknown[]) => {
      analyzed.push({ frameId: impl.frame!.data[0], detection: args[4] });
      original(...args);
    };

    // 一格送出後，結果沒回來：不分析、也不再擷取（等了好幾幀）
    for (let i = 0; i < 6; i++) frame();
    expect(sent).toEqual([1]);
    expect(grabs).toBe(1);
    expect(analyzed).toHaveLength(0);

    // 結果回來：分析的是送出的那一格，用的是它的結果
    const result = { landmarks: null, mask: new Uint8Array(W * H) };
    ready = result;
    frame();
    expect(analyzed).toEqual([{ frameId: 1, detection: result }]);

    // 接著送下一格；結果只分析一次
    for (let i = 0; i < 4; i++) frame();
    expect(sent).toEqual([1, 2]);
    expect(analyzed).toHaveLength(1);
    ready = { landmarks: null, mask: new Uint8Array(W * H) };
    frame();
    expect(analyzed.map((a) => a.frameId)).toEqual([1, 2]);

    // 結果一直沒回來（Worker 掉了）：超過 1 秒放掉，重送新的一格
    for (let i = 0; i < 80; i++) frame();
    expect(sent.length).toBeGreaterThanOrEqual(4);
    expect(analyzed).toHaveLength(2);
    engine.stop();
  }, 60_000);
});

// ───────── mediapipe.ts 的 Worker 用戶端 ─────────

/** 假的 Worker：init 回 ready；frame 先存起來，測試決定什麼時候回 */
class FakeWorker {
  static last: FakeWorker | null = null;
  static failInit = false;
  readonly frames: Extract<WorkerRequest, { type: 'frame' }>[] = [];
  readonly url: string;
  terminated = false;
  private listeners: Record<string, ((e: unknown) => void)[]> = {};
  constructor(url: URL, opts: { type: string }) {
    this.url = String(url);
    expect(opts.type).toBe('module');
    FakeWorker.last = this;
  }
  addEventListener(type: string, fn: (e: unknown) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  removeEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }
  postMessage(msg: WorkerRequest) {
    if (msg.type === 'init') {
      queueMicrotask(() =>
        this.reply(FakeWorker.failInit ? { type: 'error', message: 'no gpu' } : { type: 'ready', delegate: 'GPU' }),
      );
    } else if (msg.type === 'frame') this.frames.push(msg);
  }
  terminate() {
    this.terminated = true;
  }
  reply(data: WorkerResponse) {
    for (const fn of this.listeners.message ?? []) fn({ data });
  }
  crash() {
    for (const fn of this.listeners.error ?? []) fn({ message: 'boom', preventDefault() {} });
  }
}

describe('mediapipe.ts：Worker 用戶端', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    FakeWorker.failInit = false;
    core.created = core.detected = 0;
  });

  const setup = async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('location', { href: 'http://localhost/game/' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { createPoseModel } = await import('../src/packages/camkit/mediapipe');
    return createPoseModel;
  };
  const rgba = (id: number) => {
    const a = new Uint8Array(W * H * 4);
    a[0] = id;
    return a;
  };
  const poseReply = (t: number, maskValue = 255): WorkerResponse => ({
    type: 'pose',
    landmarks: [{ x: 1, y: 2, z: 0, v: 1 }],
    mask: new Uint8Array(W * H).fill(maskValue).buffer,
    t,
    W,
    H,
    delegate: 'GPU',
  });

  test('send 送出畫面複本與完整網址；結果回來前 take 是 null；上一格還在算時不送', async () => {
    const createPoseModel = await setup();
    const model = await createPoseModel();
    const w = FakeWorker.last!;
    expect(w.url).toContain('mediapipe.worker');
    expect(model.inWorker).toBe(true);
    expect(model.delegate).toBe('GPU');

    const a = rgba(7);
    expect(model.send(a, W, H, 100)).toBe(true);
    a[0] = 99; // 送出後改原本的畫面：不影響送出去的
    expect(new Uint8Array(w.frames[0].buffer)[0]).toBe(7);
    expect(model.take()).toBeNull();
    expect(model.send(rgba(8), W, H, 133)).toBe(false); // 還在算

    w.reply(poseReply(100));
    const r = model.take()!;
    expect(r.landmarks).toEqual([{ x: 1, y: 2, z: 0, v: 1 }]);
    expect(r.mask?.length).toBe(W * H);
    expect(model.take()).toBeNull(); // 只能拿一次
    expect(model.send(rgba(9), W, H, 166)).toBe(true);
  });

  test('等太久重送後，舊的那一格晚回來：不要', async () => {
    const createPoseModel = await setup();
    const model = await createPoseModel();
    const w = FakeWorker.last!;
    const now = vi.spyOn(performance, 'now');
    now.mockReturnValue(0);
    model.send(rgba(1), W, H, 100);
    now.mockReturnValue(1500); // 超過 1 秒
    expect(model.send(rgba(2), W, H, 200)).toBe(true);
    w.reply(poseReply(100, 0));
    expect(model.take()).toBeNull();
    w.reply(poseReply(200));
    expect(model.take()?.mask?.[0]).toBe(255);
    now.mockRestore();
  });

  test('Worker 啟動失敗：改在主執行緒上（send 當下就有結果）', async () => {
    const createPoseModel = await setup();
    FakeWorker.failInit = true;
    const model = await createPoseModel();
    expect(FakeWorker.last!.terminated).toBe(true);
    expect(model.inWorker).toBe(false);
    expect(model.send(rgba(1), W, H, 100)).toBe(true);
    expect(model.take()?.mask?.length).toBe(W * H);
    expect(core.detected).toBe(1);
  });

  test('執行中 Worker 出錯：換成主執行緒，之後照常偵測', async () => {
    const createPoseModel = await setup();
    const model = await createPoseModel();
    const w = FakeWorker.last!;
    model.send(rgba(1), W, H, 100);
    w.crash();
    expect(w.terminated).toBe(true);
    expect(model.inWorker).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(core.created).toBe(1);
    expect(model.send(rgba(2), W, H, 200)).toBe(true);
    expect(model.take()).not.toBeNull();
  });

  test('modelWorker: false（useWorker false）：不建立 Worker', async () => {
    const createPoseModel = await setup();
    FakeWorker.last = null;
    const model = await createPoseModel(false);
    expect(FakeWorker.last).toBeNull();
    expect(model.inWorker).toBe(false);
  });
});
