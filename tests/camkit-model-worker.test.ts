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
import type { HandDetection, HandModel, PoseDetection, PoseModel } from '../src/packages/camkit/mediapipe';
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

describe('CamKit：攝影機有新的一格才處理（hasNewFrame）', () => {
  test('間隔到了、有新的一格就處理；沒有新的一格時等（最多 3 個間隔）', async () => {
    const clock = fakeScheduler();
    const ecs = new EcsPlugin();
    const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false })
      .use(ecs)
      .use(new InputPlugin({ getGamepads: () => [] }));
    const plugins = new PluginManager(engine, { api: { input } });
    await plugins.install(camkit, { source: 'sample', rate: 30, processWidth: W });
    engine.start();
    const cam = ecs.world.getResource(CamKitKey)!;
    const frame = () => clock.frame(1000 / 60);
    for (let i = 0; i < 10; i++) frame();
    let fresh = false;
    let grabs = 0;
    const source = {
      element: null,
      isSample: false,
      size: () => ({ width: W, height: H }),
      grab() {
        grabs++;
        fresh = false;
        return true;
      },
      stop() {},
      hasNewFrame: () => fresh,
    };
    (cam as unknown as { source: unknown }).source = source;
    // 攝影機一直沒有新的一格：1/30 秒的間隔過了也不處理，等到 3 個間隔（0.1 秒）才照時間處理
    grabs = 0;
    for (let i = 0; i < 5; i++) frame();
    expect(grabs).toBe(0);
    let waited = 5;
    while (grabs === 0 && waited < 20) {
      frame();
      waited++;
    }
    expect(grabs).toBe(1);
    expect(waited).toBe(6); // 6 幀 = 0.1 秒 = 3 個間隔
    // 有新的一格：間隔到了（3/4 個間隔以上）馬上處理
    fresh = true;
    frame();
    expect(grabs).toBe(1); // 剛處理過，間隔還沒到
    frame();
    expect(grabs).toBe(2);
    // 同一格不處理兩次
    for (let i = 0; i < 4; i++) frame();
    expect(grabs).toBe(2);
    engine.stop();
  }, 60_000);
});

describe('CamKit：手部模型的結果', () => {
  test('在分析之後、下一格送出之前才回來的結果不會被清掉，下一次分析時用', async () => {
    const clock = fakeScheduler();
    const ecs = new EcsPlugin();
    const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false })
      .use(ecs)
      .use(new InputPlugin({ getGamepads: () => [] }));
    const plugins = new PluginManager(engine, { api: { input } });
    await plugins.install(camkit, { source: 'sample', detector: 'model', rate: 30, processWidth: W, handCheck: true });
    engine.start();
    const cam = ecs.world.getResource(CamKitKey)!;
    const frame = () => clock.frame(1000 / 60);
    for (let i = 0; i < 10; i++) frame();

    const source = {
      element: null,
      isSample: false,
      size: () => ({ width: W, height: H }),
      grab: () => true,
      stop() {},
    };
    // 身體模型：馬上有結果
    let poseReady: PoseDetection | null = null;
    const pose: PoseModel = {
      delegate: 'GPU',
      inWorker: true,
      send() {
        poseReady = { landmarks: null, mask: new Uint8Array(W * H) };
        return true;
      },
      take() {
        const r = poseReady;
        poseReady = null;
        return r;
      },
      close() {},
    };
    // 手部模型：和 Worker 一樣，send 會清掉還沒拿走的結果
    let handResult: HandDetection[] | null = null;
    const hand: HandModel = {
      delegate: 'GPU',
      inWorker: true,
      send() {
        handResult = null;
        return true;
      },
      take() {
        const r = handResult;
        handResult = null;
        return r;
      },
      close() {},
    };
    const impl = cam as unknown as {
      source: unknown;
      model: PoseModel;
      handModel: HandModel;
      present: boolean;
      handsNow: HandDetection[] | null;
      analyzeFrame(...args: unknown[]): void;
    };
    impl.source = source;
    impl.model = pose;
    impl.handModel = hand;
    const seen: (HandDetection[] | null)[] = [];
    const original = impl.analyzeFrame.bind(cam);
    impl.analyzeFrame = (...args: unknown[]) => {
      impl.present = true; // 假的身體模型沒有人：當作有人（手部模型只在有人時送）
      original(...args);
      seen.push(impl.handsNow);
    };
    impl.present = true;
    // 每次分析之後（下一格送出之前）手部的結果才回來
    const one: HandDetection[] = [{ landmarks: [], label: 'Left' }];
    for (let i = 0; i < 30 && seen.length < 3; i++) {
      frame();
      if (seen.length > 0) handResult = one;
    }
    expect(seen.length).toBeGreaterThanOrEqual(3);
    // 第一次分析之後回來的，第二次分析時拿得到
    expect(seen.slice(1).every((h) => h === one)).toBe(true);
    engine.stop();
  }, 60_000);
});

describe('CamKit：手臂遮住臉（身體模型找不到人，手部模型還看得到手）', () => {
  test('人還在、手的球跟著手部模型；手部模型也看不到超過 1 秒後才算離開', async () => {
    const clock = fakeScheduler();
    const ecs = new EcsPlugin();
    const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false })
      .use(ecs)
      .use(new InputPlugin({ getGamepads: () => [] }));
    const plugins = new PluginManager(engine, { api: { input } });
    await plugins.install(camkit, { source: 'sample', detector: 'model', rate: 30, processWidth: W, handCheck: true });
    engine.start();
    const cam = ecs.world.getResource(CamKitKey)!;
    const frame = () => clock.frame(1000 / 30);
    for (let i = 0; i < 10; i++) frame();

    const source = {
      element: null,
      isSample: false,
      size: () => ({ width: W, height: H }),
      grab: () => true,
      stop() {},
    };
    // 身體模型：找不到人（臉被手臂遮住）
    let poseReady: PoseDetection | null = null;
    const pose: PoseModel = {
      delegate: 'GPU',
      inWorker: false,
      send() {
        poseReady = { landmarks: null, mask: new Uint8Array(W * H) };
        return true;
      },
      take() {
        const r = poseReady;
        poseReady = null;
        return r;
      },
      close() {},
    };
    // 手部模型：看得到右手，往右移動（每格 4 像素）
    let handX = 300;
    let seeHand = true;
    let handResult: HandDetection[] | null = null;
    const det = (x: number): HandDetection => {
      const landmarks = Array.from({ length: 21 }, () => ({ x, y: 80, z: 0, v: 1 }));
      landmarks[0] = { x, y: 100, z: 0, v: 1 };
      return { landmarks, label: 'Right' };
    };
    const hand: HandModel = {
      delegate: 'GPU',
      inWorker: false,
      send() {
        handX += 4;
        handResult = seeHand ? [det(handX)] : [];
        return true;
      },
      take() {
        const r = handResult;
        handResult = null;
        return r;
      },
      close() {},
    };
    const impl = cam as unknown as {
      source: unknown;
      model: PoseModel;
      handModel: HandModel;
      present: boolean;
      upper: { prev: unknown };
      handPresence: { seen: Record<string, unknown>; motion: Record<string, unknown> };
      lastFaceW: number;
      handsSeenAt: number;
      engineTime: number;
    };
    impl.source = source;
    impl.model = pose;
    impl.handModel = hand;
    impl.present = true;
    impl.upper.prev = { w: 200, top: 40 }; // 之前有人
    impl.lastFaceW = 60;
    // 臉被遮住之前：右手在 (300, 92) 附近、往右移動（HandPresence 已經確認過）
    const t0 = impl.engineTime;
    impl.handsSeenAt = t0;
    impl.handPresence.seen.right = { t: t0, hand: { wx: 300, wy: 100, x: 300, y: 84, labelSide: 'right' } };
    impl.handPresence.motion.right = { x: 300, y: 84, vx: 120, vy: 0, t: t0 };

    // 遮住臉 1.5 秒：人還在，右手的球跟著手部模型往右
    const xs: number[] = [];
    for (let i = 0; i < 45; i++) {
      frame();
      if (cam.hands.right.found) xs.push(cam.hands.right.x * W);
    }
    expect(impl.present).toBe(true);
    expect(cam.status).not.toBe('waiting');
    expect(xs.length).toBeGreaterThan(35);
    expect(xs[xs.length - 1]).toBeGreaterThan(xs[0] + 100);
    expect(cam.hands.left.found).toBe(false);

    // 手部模型也看不到了：1 秒（還在）+ 0.5 秒（離開的判斷）之後才算離開
    seeHand = false;
    for (let i = 0; i < 20; i++) frame();
    expect(impl.present).toBe(true);
    for (let i = 0; i < 40; i++) frame();
    expect(impl.present).toBe(false);
    engine.stop();
  }, 60_000);
});

describe('CamKit：手部模型只看手附近（handFocus）', () => {
  test('送出兩隻手附近的範圍（上下疊起來），結果換回整個畫面的座標；每 8 次送一次整個畫面', async () => {
    const clock = fakeScheduler();
    const ecs = new EcsPlugin();
    const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false })
      .use(ecs)
      .use(new InputPlugin({ getGamepads: () => [] }));
    const plugins = new PluginManager(engine, { api: { input } });
    await plugins.install(camkit, { source: 'sample', detector: 'model', processWidth: W, handFocus: true });
    const cam = ecs.world.getResource(CamKitKey)!;

    const grabbed: { S: number; regions: unknown[]; mirror: boolean }[] = [];
    const source = {
      element: null,
      isSample: false,
      size: () => ({ width: W, height: H }),
      grab: () => true,
      grabTiles(_dst: Uint8Array, S: number, regions: unknown[], mirror: boolean) {
        grabbed.push({ S, regions, mirror });
        return true;
      },
      stop() {},
    };
    const sends: { W: number; H: number; tiles?: readonly boolean[] }[] = [];
    let result: HandDetection[] | null = null;
    const hand: HandModel = {
      delegate: 'GPU',
      inWorker: true,
      busy: false,
      send(_rgba, w, h, _t, tiles) {
        sends.push({ W: w, H: h, tiles });
        return true;
      },
      take() {
        const r = result;
        result = null;
        return r;
      },
      close() {},
    };
    const impl = cam as unknown as {
      handModel: HandModel;
      mirror: boolean;
      focus: Record<'left' | 'right', { x: number; y: number; size: number } | null>;
      sendHands(source: unknown, rgba: Uint8Array, W: number, H: number): void;
      takeHands(): HandDetection[] | null;
    };
    impl.handModel = hand;
    impl.mirror = true;
    const rgba = new Uint8Array(W * H * 4);
    impl.focus = { left: { x: 100, y: 80, size: 128 }, right: null };

    // 第 1 次：整個畫面
    impl.sendHands(source, rgba, W, H);
    expect(sends[0]).toEqual({ W, H, tiles: undefined });
    // 第 2 次：分格；左手的範圍換成畫面比例
    impl.sendHands(source, rgba, W, H);
    expect(sends[1]).toEqual({ W: 256, H: 512, tiles: [true, false] });
    expect(grabbed[0].regions[0]).toEqual({ x: 36 / W, y: 16 / H, width: 128 / W, height: 128 / H });
    expect(grabbed[0].regions[1]).toBeNull();
    expect(grabbed[0].mirror).toBe(true);
    // 結果：格子裡 (128, 64) → 畫面 (36 + 64, 16 + 32)
    result = [{ label: 'Left', tile: 0, landmarks: [{ x: 128, y: 64, z: 10, v: 1 }] }];
    const hands = impl.takeHands()!;
    expect(hands[0].landmarks[0]).toEqual({ x: 100, y: 48, z: 5, v: 1 });
    expect(hands[0].tile).toBeUndefined();
    // 第 3～8 次分格，第 9 次整個畫面
    for (let i = 0; i < 7; i++) impl.sendHands(source, rgba, W, H);
    expect(sends.map((x) => x.tiles === undefined)).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
    // 兩隻手都不知道在哪裡：整個畫面
    impl.focus = { left: null, right: null };
    impl.sendHands(source, rgba, W, H);
    expect(sends[9].tiles).toBeUndefined();
    // Worker 還在算：不準備也不送
    (hand as { busy: boolean }).busy = true;
    impl.focus = { left: { x: 100, y: 80, size: 128 }, right: null };
    const before = grabbed.length;
    impl.sendHands(source, rgba, W, H);
    expect(sends.length).toBe(10);
    expect(grabbed.length).toBe(before);
    plugins.uninstall('camkit');
  }, 60_000);

  test('handsOnly：兩隻手都追蹤到時只送手附近；有一隻手不見時每兩次送一次整個畫面', async () => {
    const clock = fakeScheduler();
    const ecs = new EcsPlugin();
    const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false })
      .use(ecs)
      .use(new InputPlugin({ getGamepads: () => [] }));
    const plugins = new PluginManager(engine, { api: { input } });
    await plugins.install(camkit, { source: 'sample', detector: 'model', processWidth: W, handFocus: true });
    const cam = ecs.world.getResource(CamKitKey)!;
    const source = {
      element: null,
      isSample: false,
      size: () => ({ width: W, height: H }),
      grab: () => true,
      grabTiles: () => true,
      stop() {},
    };
    // 兩隻手：畫面上的位置（像素）；看得到哪幾隻
    const at = { left: { x: 120, y: 120 }, right: { x: 360, y: 120 } };
    let visible: ('left' | 'right')[] = ['left', 'right'];
    const handAt = (x: number, y: number, label: 'Left' | 'Right', tile?: number): HandDetection => ({
      label,
      ...(tile === undefined ? {} : { tile }),
      landmarks: Array.from({ length: 21 }, (_, i) => ({ x, y: i === 0 ? y + 20 : y, z: 0, v: 1 })),
    });
    const sends: (readonly boolean[] | undefined)[] = [];
    let result: HandDetection[] | null = null;
    const impl = cam as unknown as {
      handModel: HandModel;
      mirror: boolean;
      lastFaceW: number;
      focus: Record<'left' | 'right', { x: number; y: number; size: number } | null>;
      processHandsOnly(source: unknown, rgba: Uint8Array, W: number, H: number, now: number): void;
    };
    // 鏡像：玩家的左手在畫面左邊，標籤是 'Right'
    const label = { left: 'Right', right: 'Left' } as const;
    impl.handModel = {
      delegate: 'GPU',
      inWorker: true,
      busy: false,
      send(_rgba, _w, _h, _t, tiles) {
        sends.push(tiles);
        if (!tiles) result = visible.map((side) => handAt(at[side].x, at[side].y, label[side]));
        else {
          // 分格：格子的中心是範圍的中心（手就在上次的位置）
          const regions = [impl.focus.left, impl.focus.right];
          result = [];
          regions.forEach((r, i) => {
            const side = i === 0 ? 'left' : 'right';
            if (r && visible.includes(side)) result!.push(handAt(128, 128, label[side], i));
          });
        }
        return true;
      },
      take() {
        const r = result;
        result = null;
        return r;
      },
      close() {},
    };
    impl.mirror = true;
    impl.lastFaceW = 40;
    cam.handsOnly = true;
    const rgba = new Uint8Array(W * H * 4);
    let now = 0;
    const step = (n: number) => {
      for (let i = 0; i < n; i++) impl.processHandsOnly(source, rgba, W, H, (now += 0.05));
    };

    // 一開始不知道手在哪裡：整個畫面；兩隻手都追蹤到之後大多只送手附近（每 8 次一次整個畫面）
    step(24);
    expect(sends[0]).toBeUndefined();
    expect(cam.hands.left.found && cam.hands.right.found).toBe(true);
    const last16 = sends.slice(-16);
    expect(last16.filter((t) => t === undefined).length).toBe(2);
    expect(last16.filter((t) => t?.[0] && t[1]).length).toBe(14);
    // 範圍：手掌的中心、4.5 個臉寬見方
    expect(impl.focus.left!.size).toBe(4.5 * 40);
    expect(Math.abs(impl.focus.left!.x - 120)).toBeLessThan(2);

    // 右手不見了：每兩次送一次整個畫面
    visible = ['left'];
    step(40);
    expect(cam.hands.right.found).toBe(false);
    expect(sends.slice(-16).filter((t) => t === undefined).length).toBe(8);
    // 右手回來：整個畫面那一次就找到
    visible = ['left', 'right'];
    step(6);
    expect(cam.hands.right.found).toBe(true);
    plugins.uninstall('camkit');
  }, 60_000);
});

// ───────── mediapipe.ts 的 Worker 用戶端 ─────────

/** 假的 Worker：init 回 ready；frame 先存起來，測試決定什麼時候回 */
class FakeWorker {
  static last: FakeWorker | null = null;
  static failInit = false;
  readonly frames: Extract<WorkerRequest, { type: 'frame' }>[] = [];
  readonly inits: Extract<WorkerRequest, { type: 'init' }>[] = [];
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
      this.inits.push(msg);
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

  test('手部模型分格偵測（handFocus）：init 帶格數、frame 帶哪幾格；送出後 busy', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('location', { href: 'http://localhost/game/' });
    const { createHandModel } = await import('../src/packages/camkit/mediapipe');
    const model = await createHandModel(true, 2);
    const w = FakeWorker.last!;
    expect(w.inits[0].tiles).toBe(2);
    expect(model.busy).toBe(false);
    expect(model.send(new Uint8Array(256 * 512 * 4), 256, 512, 100, [true, false])).toBe(true);
    expect(w.frames[0].tiles).toEqual([true, false]);
    expect([w.frames[0].W, w.frames[0].H]).toEqual([256, 512]);
    expect(model.busy).toBe(true);
    w.reply({ type: 'hands', hands: [], t: 100, W: 256, H: 512, delegate: 'GPU' });
    expect(model.busy).toBe(false);
    // 不分格時不帶 tiles
    model.send(rgba(1), W, H, 133);
    expect(w.frames[1].tiles).toBeUndefined();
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

describe('CamKit：handsOnly（只用手部模型找手）', () => {
  test('不送身體模型；cam.hands 跟著手部模型，手橫過中線也是同一隻；關掉後回到身體模型', async () => {
    const clock = fakeScheduler();
    const ecs = new EcsPlugin();
    const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false })
      .use(ecs)
      .use(new InputPlugin({ getGamepads: () => [] }));
    const plugins = new PluginManager(engine, { api: { input } });
    await plugins.install(camkit, { source: 'sample', detector: 'model', rate: 30, processWidth: W, handCheck: true });
    engine.start();
    const cam = ecs.world.getResource(CamKitKey)!;
    const frame = () => clock.frame(1000 / 30);
    for (let i = 0; i < 10; i++) frame();

    const source = {
      element: null,
      isSample: false,
      size: () => ({ width: W, height: H }),
      grab: () => true,
      stop() {},
    };
    let poseSends = 0;
    let poseReady: PoseDetection | null = null;
    const pose: PoseModel = {
      delegate: 'GPU',
      inWorker: false,
      send() {
        poseSends++;
        poseReady = { landmarks: null, mask: new Uint8Array(W * H) };
        return true;
      },
      take() {
        const r = poseReady;
        poseReady = null;
        return r;
      },
      close() {},
    };
    // 手部模型：送出的那一格，下一格拿得到；手心在 handX（手腕在下面 10 像素）
    let handX = W * 0.8;
    let handResult: HandDetection[] | null = null;
    const detection = (x: number): HandDetection => {
      const landmarks = Array.from({ length: 21 }, () => ({ x, y: H * 0.4, v: 1 }));
      landmarks[0] = { x, y: H * 0.4 + 10, v: 1 };
      return { landmarks, label: 'Right' };
    };
    let tiles: readonly boolean[] | undefined;
    const hand: HandModel = {
      delegate: 'GPU',
      inWorker: true,
      busy: false,
      send(_rgba, _W, _H, _t, t) {
        tiles = t;
        handResult = [detection(handX)];
        return true;
      },
      take() {
        const r = handResult;
        handResult = null;
        return r;
      },
      close() {},
    };
    const impl = cam as unknown as { source: unknown; model: PoseModel; handModel: HandModel };
    impl.source = source;
    impl.model = pose;
    impl.handModel = hand;

    cam.handsOnly = true;
    poseSends = 0;
    for (let i = 0; i < 3; i++) frame();
    expect(cam.hands.right.found).toBe(true);
    expect(cam.hands.right.source).toBe('hand');
    expect(cam.hands.right.x).toBeCloseTo(0.8, 2);
    // 一格往左 0.05 個畫面寬（標籤一直是 Right）：一路到畫面左邊，還是右手
    for (let i = 0; i < 12; i++) {
      handX -= W * 0.05;
      frame();
      expect(cam.hands.right.found).toBe(true);
      expect(cam.hands.left.found).toBe(false);
    }
    expect(cam.hands.right.x).toBeLessThan(0.3);
    expect(poseSends).toBe(0);
    expect(tiles).toBeUndefined(); // 整個畫面，不是手附近的小格

    cam.handsOnly = false;
    expect(cam.hands.right.found).toBe(false);
    for (let i = 0; i < 3; i++) frame();
    expect(poseSends).toBeGreaterThan(0);
    engine.stop();
  }, 60_000);
  test('體感按鈕：停留（dwell）照手的位置判斷、會觸發；碰（touch）要剪影，handsOnly 時不判斷', async () => {
    const clock = fakeScheduler();
    const ecs = new EcsPlugin();
    const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false })
      .use(ecs)
      .use(new InputPlugin({ getGamepads: () => [] }));
    const plugins = new PluginManager(engine, { api: { input } });
    await plugins.install(camkit, { source: 'sample', detector: 'model', rate: 30, processWidth: W, handCheck: true });
    engine.start();
    const cam = ecs.world.getResource(CamKitKey)!;
    const frame = () => clock.frame(1000 / 30);
    for (let i = 0; i < 10; i++) frame();

    // 手一直在 (0.8, 0.4)（手部模型：送出的那一格，下一格拿得到）
    let handResult: HandDetection[] | null = null;
    const landmarks = Array.from({ length: 21 }, () => ({ x: W * 0.8, y: H * 0.4, v: 1 }));
    landmarks[0] = { x: W * 0.8, y: H * 0.4 + 10, v: 1 };
    const hand: HandModel = {
      delegate: 'GPU',
      inWorker: true,
      busy: false,
      send() {
        handResult = [{ landmarks, label: 'Right' }];
        return true;
      },
      take() {
        const r = handResult;
        handResult = null;
        return r;
      },
      close() {},
    };
    const impl = cam as unknown as { source: unknown; handModel: HandModel };
    impl.source = {
      element: null,
      isSample: false,
      size: () => ({ width: W, height: H }),
      grab: () => true,
      stop() {},
    };
    impl.handModel = hand;

    const dwell = cam.addButton({ id: 'dwellHere', x: 0.8, y: 0.4, radius: 0.08, trigger: 'dwell', dwell: 0.3 });
    const far = cam.addButton({ id: 'dwellFar', x: 0.2, y: 0.4, radius: 0.08, trigger: 'dwell', dwell: 0.3 });
    const touch = cam.addButton({ id: 'touchHere', x: 0.8, y: 0.4, radius: 0.08, trigger: 'touch' });
    const pressed: string[] = [];
    for (const b of [dwell, far, touch]) b.on('press', () => pressed.push(b.id));

    cam.handsOnly = true;
    for (let i = 0; i < 4; i++) frame();
    expect(cam.hands.right.found).toBe(true);
    expect(dwell.hover).toBe(true);
    expect(dwell.progress).toBeGreaterThan(0);
    expect(far.hover).toBe(false);
    for (let i = 0; i < 12; i++) frame();
    expect(pressed).toEqual(['dwellHere']);
    expect(touch.progress).toBe(0);
    engine.stop();
  }, 60_000);
});
