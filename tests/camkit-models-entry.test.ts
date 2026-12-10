/**
 * MediaPipe 放在另一個入口（@engine/packages/camkit/model）：
 * - camkit 本身不引用 mediapipe（只用型別），只用 classic 的遊戲打包結果裡沒有 MediaPipe 的檔案
 * - 要用模型卻沒給 models：安裝時提醒、start 時說清楚怎麼加
 * - 給了 models：用它建立偵測器
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import * as input from '../src/input';
import { InputPlugin } from '../src/input';
import { PluginManager } from '../src/plugins';
import camkit, { CamKitKey, type CamKitOptions } from '../src/packages/camkit';
import type { CamKitModels } from '../src/packages/camkit/model';
import type { HandModel, PoseModel } from '../src/packages/camkit/mediapipe';
import { fakeScheduler } from './helpers';

// vitest 用 node 的 require 載入 opencv.js（見 tests/opencv.test.ts）
vi.mock('@techstark/opencv-js', async () => {
  const nodeModule = 'node:module';
  const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
    createRequire(url: string): (id: string) => unknown;
  };
  return { default: createRequire(import.meta.url)('@techstark/opencv-js') };
});

/** camkit 的原始碼（檔名 → 內容） */
const SOURCES = import.meta.glob(['../src/packages/camkit.ts', '../src/packages/camkit/*.ts'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
/** MediaPipe 的檔案（只有 model.ts 引用它們） */
const MEDIAPIPE_FILES = /\/(model|mediapipe|mediapipeCore|mediapipe\.worker)\.ts$/;

/** 實際執行的 import（import type、export type 不算） */
const runtimeImports = (code: string) =>
  [
    ...code.matchAll(/^\s*(?:import|export)\s+(?!type\b)[^;]*?from\s+['"]([^'"]+)['"]/gm),
    ...code.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g),
  ].map((m) => m[1]);

describe('MediaPipe 只在 camkit/model 引用', () => {
  test('camkit 的其他檔案（與 camkit.ts 入口）不在執行時引用 mediapipe', () => {
    const files = Object.keys(SOURCES).filter((f) => !MEDIAPIPE_FILES.test(f));
    expect(files.length).toBeGreaterThan(10);
    const bad = files.flatMap((f) =>
      runtimeImports(SOURCES[f])
        .filter((s) => /mediapipe|\/model$|tasks-vision|\.task\b/.test(s))
        .map((s) => `${f}: ${s}`),
    );
    expect(bad).toEqual([]);
  });

  test('model.ts 用到時才動態載入 mediapipe', () => {
    const code = SOURCES['../src/packages/camkit/model.ts'];
    expect(runtimeImports(code)).toEqual(['./mediapipe', './mediapipe']);
    expect(code).toMatch(/import\('\.\/mediapipe'\)/);
  });
});

const W = 480;
const H = 360;

async function install(options: CamKitOptions) {
  const clock = fakeScheduler();
  const ecs = new EcsPlugin();
  const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false })
    .use(ecs)
    .use(new InputPlugin({ getGamepads: () => [] }));
  const pm = new PluginManager(engine, { api: { input } });
  await pm.install(camkit, { source: 'sample', rate: 30, processWidth: W, ...options });
  const cam = ecs.world.getResource(CamKitKey)!;
  return { cam, pm };
}
/** start() 走「真的影像」的路：把來源換成不是範例影片的假來源 */
function realSource(cam: object) {
  const impl = cam as { sourceSpec: unknown };
  impl.sourceSpec = { width: W, height: H };
}

const fakeModel = <R>(): PoseModel & HandModel =>
  ({
    delegate: 'CPU',
    inWorker: false,
    send: () => true,
    take: () => null as R | null,
    close() {},
  }) as unknown as PoseModel & HandModel;

vi.mock('../src/packages/camkit/source', async (orig) => {
  const mod = (await orig()) as typeof import('../src/packages/camkit/source');
  return {
    ...mod,
    openSource: async (cv: unknown, spec: unknown, camera: unknown) =>
      spec && typeof spec === 'object' && 'width' in spec
        ? {
            element: null,
            isSample: false,
            label: '',
            size: () => ({ width: W, height: H }),
            grab: () => false,
            stop() {},
          }
        : mod.openSource(cv as never, spec as never, camera as never),
  };
});

describe('models 選項', () => {
  afterEach(() => vi.restoreAllMocks());

  test("detector: 'model' 沒給 models：安裝時提醒，start 時 status 是 error、說明怎麼加", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { cam, pm } = await install({ detector: 'model', autoStart: false });
    expect(warn.mock.calls.some((c) => String(c[0]).includes('@engine/packages/camkit/model'))).toBe(true);
    realSource(cam);
    await cam.start();
    expect(cam.status).toBe('error');
    expect(cam.error).toContain("import camkitModel from '@engine/packages/camkit/model'");
    expect(cam.error).toContain('models: camkitModel');
    pm.uninstall('camkit');
  });

  test('fingers 沒給 models：錯誤訊息說的是 fingers', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { cam, pm } = await install({ fingers: true, autoStart: false });
    realSource(cam);
    await cam.start();
    expect(cam.status).toBe('error');
    expect(cam.error).toMatch(/^fingers /);
    pm.uninstall('camkit');
  });

  test('classic、沒有手指：不需要 models，不提醒', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { cam, pm } = await install({ autoStart: false });
    expect(warn.mock.calls.some((c) => String(c[0]).includes('camkit/model'))).toBe(false);
    realSource(cam);
    await cam.start();
    expect(cam.status).not.toBe('error');
    pm.uninstall('camkit');
  });

  test('給了 models：用它建立身體與手部偵測器', async () => {
    const calls: string[] = [];
    const models: CamKitModels = {
      pose: async (useWorker) => {
        calls.push(`pose ${useWorker}`);
        return fakeModel();
      },
      hand: async (useWorker, tiles) => {
        calls.push(`hand ${useWorker} ${tiles}`);
        return fakeModel();
      },
    };
    const { cam, pm } = await install({
      detector: 'model',
      handCheck: true,
      handFocus: true,
      autoStart: false,
      models,
    });
    realSource(cam);
    await cam.start();
    expect(cam.error).toBeNull();
    expect(cam.status).not.toBe('error');
    expect(calls).toEqual(['pose true', 'hand true 2']);
    pm.uninstall('camkit');
  });
});
