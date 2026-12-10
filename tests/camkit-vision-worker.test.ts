/**
 * classic 模式的影像處理放在 Web Worker（vision.worker.ts、visionBackend.ts）：
 * - 真的影像（不是範例影片）時在 Worker 裡處理，結果和主執行緒一樣能學背景、追蹤、量按鈕、給剪影
 * - Worker 出錯時改回主執行緒，照樣能用
 * - visionWorker: false、範例影片、model 模式不用 Worker
 *
 * 假的 Worker 在同一個執行緒裡執行真的 vision.worker.ts（每個 Worker 載入一份新的模組），訊息當下就送達。
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import * as input from '../src/input';
import { InputPlugin } from '../src/input';
import { PluginManager } from '../src/plugins';
import camkit, { CamKitKey, type CamKitOptions } from '../src/packages/camkit';
import { fakeScheduler } from './helpers';

// vitest 用 node 的 require 載入 opencv.js（見 tests/opencv.test.ts）
vi.mock('@techstark/opencv-js', async () => {
  const nodeModule = 'node:module';
  const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
    createRequire(url: string): (id: string) => unknown;
  };
  return { default: createRequire(import.meta.url)('@techstark/opencv-js') };
});

/** 「真的影像」：範例影片的畫面，但不是範例影片（照引擎時間播） */
const clock = vi.hoisted(() => ({ t: 0 }));
vi.mock('../src/packages/camkit/source', async (orig) => {
  const mod = (await orig()) as typeof import('../src/packages/camkit/source');
  return {
    ...mod,
    openSource: async (cv: never, spec: unknown, camera: never) => {
      if (spec !== 'fakeCamera') return mod.openSource(cv, spec as never, camera);
      const sample = await mod.openSource(cv, 'sample', camera);
      return {
        element: null,
        isSample: false,
        size: () => sample.size(),
        grab: (dst: never, W: number, H: number, mirror: boolean) => sample.grab(dst, W, H, mirror, clock.t),
        stop: () => sample.stop(),
      };
    },
  };
});

type Listener = (e: { data: unknown; preventDefault(): void; message?: string }) => void;
let workers: FakeWorker[] = [];
let failNext = false;
/** 每個 Worker 載入一份新的模組（網址不同） */
let loads = 0;

/** 假的 Worker：載入一份新的 vision.worker.ts，self 換成這個 Worker 的範圍 */
class FakeWorker {
  private readonly toMain = new Map<string, Listener[]>();
  private readonly toWorker: Listener[] = [];
  private ready = false;
  private queue: unknown[] = [];
  terminated = false;
  posted: string[] = [];

  constructor(readonly url: URL | string) {
    workers.push(this);
    const scope = {
      postMessage: (data: unknown) => {
        if (!this.terminated) for (const fn of this.toMain.get('message') ?? []) fn({ data, preventDefault() {} });
      },
      addEventListener: (_type: string, fn: Listener) => this.toWorker.push(fn),
      close: () => {
        this.terminated = true;
      },
    };
    vi.stubGlobal('self', scope);
    void import(/* @vite-ignore */ `../src/packages/camkit/vision.worker.ts?w=${++loads}`).then(() => {
      this.ready = true;
      for (const m of this.queue) this.deliver(m);
      this.queue = [];
    });
  }

  addEventListener(type: string, fn: Listener): void {
    const list = this.toMain.get(type) ?? [];
    list.push(fn);
    this.toMain.set(type, list);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.toMain.set(
      type,
      (this.toMain.get(type) ?? []).filter((f) => f !== fn),
    );
  }

  postMessage(data: { type: string }): void {
    this.posted.push(data.type);
    if (this.terminated) return;
    if (data.type === 'frame' && failNext) {
      failNext = false;
      for (const fn of this.toMain.get('error') ?? []) fn({ data: null, message: '假的錯誤', preventDefault() {} });
      return;
    }
    if (this.ready) this.deliver(data);
    else this.queue.push(data);
  }

  private deliver(data: unknown): void {
    for (const fn of this.toWorker) fn({ data, preventDefault() {} });
  }

  terminate(): void {
    this.terminated = true;
  }
}

async function install(options: CamKitOptions) {
  workers = [];
  clock.t = 0;
  const sched = fakeScheduler();
  const ecs = new EcsPlugin();
  const engine = new Engine({ scheduler: sched.scheduler, pauseOnHidden: false })
    .use(ecs)
    .use(new InputPlugin({ getGamepads: () => [] }));
  const plugins = new PluginManager(engine, { api: { input } });
  await plugins.install(camkit, { rate: 30, processWidth: 240, learnDelay: 0, ...options });
  engine.start();
  const cam = ecs.world.getResource(CamKitKey)!;
  const frames = (n: number) => {
    for (let i = 0; i < n; i++) {
      clock.t += 1 / 30;
      sched.frame(1000 / 30);
    }
  };
  const impl = cam as unknown as { vision: { inWorker: boolean } | null; silhouette: Uint8Array | null };
  // 開攝影機、啟動 Worker（載入 opencv.js）是非同步的
  await vi.waitFor(() => expect(cam.status).not.toBe('starting'), { timeout: 20000 });
  return { cam, impl, plugins, frames };
}

describe('classic 的影像處理在 Worker 裡', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    failNext = false;
  });

  test('真的影像：在 Worker 裡學背景、追蹤，有剪影，按鈕量得到', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const { cam, impl, plugins, frames } = await install({ source: 'fakeCamera' as never });
    expect(workers).toHaveLength(1);
    expect(workers[0].posted[0]).toBe('init');
    frames(2);
    expect(impl.vision?.inWorker).toBe(true);
    expect(workers[0].posted).toContain('setup');
    expect(cam.status).toBe('learning');
    // 範例影片：學背景、坐好之後開始追蹤
    frames(30 * 7);
    expect(cam.status).toBe('tracking');
    expect(impl.silhouette).not.toBeNull();
    expect(impl.silhouette!.some((v) => v === 255)).toBe(true);
    // 按鈕放在頭上：Worker 處理那一格時一起量，剪影佔滿按鈕
    const base = cam.baseline!;
    cam.addButton({ id: 'head', x: base.headX, y: base.top + 0.08, radius: 0.04, trigger: 'touch' });
    frames(5);
    const m = (impl.vision as unknown as { measure(id: string): { overlap: number } }).measure('head');
    expect(m.overlap).toBeGreaterThan(0.5);
    expect(workers[0].posted.filter((t) => t === 'frame').length).toBeGreaterThan(200);
    plugins.uninstall('camkit');
    expect(workers[0].posted.at(-1)).toBe('close');
  });

  test('重新學背景：沿用同一個 Worker，重新開始', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const { cam, plugins, frames } = await install({ source: 'fakeCamera' as never });
    frames(30 * 7);
    expect(cam.status).toBe('tracking');
    cam.relearn(0);
    frames(2);
    expect(cam.status).toBe('learning');
    expect(workers).toHaveLength(1);
    expect(workers[0].posted.filter((t) => t === 'setup')).toHaveLength(2);
    plugins.uninstall('camkit');
  });

  test('Worker 出錯：改回主執行緒，照樣追蹤', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { cam, impl, plugins, frames } = await install({ source: 'fakeCamera' as never });
    frames(3);
    expect(impl.vision?.inWorker).toBe(true);
    failNext = true;
    frames(3);
    expect(impl.vision?.inWorker).toBe(false);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('Worker 出錯'))).toBe(true);
    frames(30 * 8);
    expect(cam.status).toBe('tracking');
    plugins.uninstall('camkit');
  });

  test('visionWorker: false、範例影片、model 模式：不用 Worker', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    for (const options of [{ source: 'fakeCamera', visionWorker: false }, { source: 'sample' }] as CamKitOptions[]) {
      const { impl, plugins, frames } = await install(options);
      frames(3);
      expect(workers).toHaveLength(0);
      expect(impl.vision?.inWorker).toBe(false);
      plugins.uninstall('camkit');
    }
  });
});
