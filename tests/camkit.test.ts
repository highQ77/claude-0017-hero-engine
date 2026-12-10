import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import * as input from '../src/input';
import { InputKey, InputPlugin } from '../src/input';
import { PluginManager } from '../src/plugins';
import * as ui2d from '../src/ui2d';
import { UI2D, measure } from '../src/ui2d';
import { OpenCVKey, loadOpenCV } from '../src/packages/opencv';
import * as camkitModule from '../src/packages/camkit';
import camkit, {
  CAM_DEFAULT_THRESHOLDS,
  CamKitKey,
  type CamGesture,
  type CamHand,
  type CamKit,
  type CamPose,
  type DebugCanvas,
  type UICamButton,
} from '../src/packages/camkit';
import { CamButtonImpl } from '../src/packages/camkit/buttons';
import { type CamKitImpl, PROMPTS, promptFor } from '../src/packages/camkit/camkit';
import type { CV } from '../src/packages/camkit/cv';
import { ClapDetector } from '../src/packages/camkit/clap';
import { HandTracker, type SkinBlob } from '../src/packages/camkit/hand';
import { FingerTracker, readFingers } from '../src/packages/camkit/fingers';
import { HeadGesture, swings } from '../src/packages/camkit/headGesture';
import { MotionTracker, type MotionSample } from '../src/packages/camkit/motion';
import { modelPose, poseHands } from '../src/packages/camkit/pose';
import { PunchDetector, SteerTracker } from '../src/packages/camkit/steer';
import { Streak } from '../src/packages/camkit/streak';
import { brightnessGain, exposureConstraints, LightWatch } from '../src/packages/camkit/lighting';
import { Vision } from '../src/packages/camkit/vision';
import { DEFAULT_THRESHOLDS } from '../src/packages/camkit/defaults';
import { classifyPose, depthAmount, leanAmount, PoseFilter } from '../src/packages/camkit/posture';
import {
  renderSampleFrame,
  SAMPLE_BASIC,
  SAMPLE_GESTURES,
  SAMPLE_LOOP,
  sampleHands,
  sampleLabelAt,
  sampleLandmarks,
  SAMPLE_SCRIPT,
} from '../src/packages/camkit/sample';
import { camToUI, fitRect, parseFit, uiToCam } from '../src/packages/camkit/ui';
import { defaultMirror } from '../src/packages/camkit/source';
import { anchorPosition, type PxBody, topIn, UpperBody } from '../src/packages/camkit/upperBody';
import type { CamKitThresholds } from '../src/packages/camkit/types';
import { fakeScheduler } from './helpers';

// vitest 用 node 的 require 載入 opencv.js（見 tests/opencv.test.ts）
vi.mock('@techstark/opencv-js', async () => {
  const nodeModule = 'node:module';
  const { createRequire } = (await import(/* @vite-ignore */ nodeModule)) as {
    createRequire(url: string): (id: string) => unknown;
  };
  return { default: createRequire(import.meta.url)('@techstark/opencv-js') };
});

const th = (over: Partial<CamKitThresholds> = {}): (() => CamKitThresholds) => {
  const t = { ...CAM_DEFAULT_THRESHOLDS, ...over };
  return () => t;
};
const FRAME = 1 / 30;

// ───────── 範例影片 ─────────

describe('範例影片', () => {
  test('同一個時間畫出來的畫面一樣（雜訊也一樣），不同時間不一樣', async () => {
    const cv = (await loadOpenCV()) as CV;
    const a = new cv.Mat();
    const b = new cv.Mat();
    const c = new cv.Mat();
    try {
      renderSampleFrame(cv, a, 5.5);
      renderSampleFrame(cv, c, 9);
      renderSampleFrame(cv, b, 5.5);
      expect([a.cols, a.rows, a.type()]).toEqual([480, 360, cv.CV_8UC4]);
      const same = (x: typeof a, y: typeof a) => x.data.every((v: number, i: number) => v === y.data[i]);
      expect(same(a, b)).toBe(true);
      expect(same(a, c)).toBe(false);
    } finally {
      for (const m of [a, b, c]) m.delete();
    }
  }, 30_000);

  test('標籤時間表：33 秒一輪，依時間給出這一段的說明', () => {
    expect(SAMPLE_LOOP).toBe(33);
    expect(SAMPLE_SCRIPT[0]).toEqual({ time: 0, label: '空位（背景學習）' });
    const times = SAMPLE_SCRIPT.map((s) => s.time);
    expect([...times].sort((x, y) => x - y)).toEqual(times);
    expect(sampleLabelAt(4.2)).toBe('舉左手');
    expect(sampleLabelAt(10.5)).toBe('低頭閃躲');
    expect(sampleLabelAt(17.8)).toBe('向右滑動');
    expect(sampleLabelAt(28)).toBe('拍手三下');
    expect(sampleLabelAt(33 + 4.2)).toBe('舉左手');
  });
});

// ───────── 判斷規則（純函式） ─────────

/** 畫一個簡單的半身剪影：頭（圓）＋身體（到底邊）＋可選的舉起的手 */
function silhouette(
  W: number,
  H: number,
  o: { hx?: number; top?: number; arm?: 'left' | 'right'; armTop?: number } = {},
) {
  const m = new Uint8Array(W * H);
  const hx = o.hx ?? W / 2;
  const top = o.top ?? 30;
  const r = 15;
  const set = (x: number, y: number) => {
    if (x >= 0 && x < W && y >= 0 && y < H) m[y * W + x] = 255;
  };
  for (let y = top; y < top + 2 * r; y++)
    for (let x = Math.round(hx - r); x <= hx + r; x++) if ((x - hx) ** 2 + (y - top - r) ** 2 <= r * r) set(x, y);
  for (let y = top + 2 * r - 4; y < H; y++) for (let x = Math.round(hx - 40); x < hx + 40; x++) set(x, y);
  if (o.arm) {
    const ax = o.arm === 'left' ? hx - 35 : hx + 35;
    for (let y = o.armTop ?? 10; y < top + 2 * r; y++) for (let x = ax - 4; x < ax + 4; x++) set(x, y);
  }
  let x0 = W;
  let x1 = -1;
  let y0 = H;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++)
      if (m[y * W + x]) {
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
      }
  return { mask: m, box: { x: x0, y: y0, width: x1 - x0 + 1, height: H - y0 } };
}

describe('半身（upperBody）', () => {
  test('topIn：範圍內最高的剪影列，沒有時是 H', () => {
    const { mask } = silhouette(200, 150, { top: 30 });
    expect(topIn(mask, 200, 150, 95, 105)).toBe(30);
    expect(topIn(mask, 200, 150, 0, 5)).toBe(150);
  });

  test('坐好不動 calibrateTime 秒後校正（每秒 30 格時 15 格）：記下頭頂、頭的位置、肩寬', () => {
    const ub = new UpperBody(th());
    const { mask, box } = silhouette(200, 150);
    let r = ub.update(mask, 200, 150, box);
    let n = 1;
    while (!r.calibrated && n < 50) {
      r = ub.update(mask, 200, 150, box);
      n++;
    }
    expect(n).toBe(CAM_DEFAULT_THRESHOLDS.calibrateTime * 30 + 1);
    expect(r.base!.top).toBe(30);
    expect(r.base!.hx).toBeCloseTo(100, 0);
    expect(r.base!.w).toBe(box.width);
  });

  test('剪影沒碰到底邊（有人站著走過）不算坐著的人', () => {
    const ub = new UpperBody(th());
    const { mask, box } = silhouette(200, 150);
    const r = ub.update(mask, 200, 150, { ...box, height: box.height - 20 });
    expect(r.found).toBe(false);
  });

  test('舉起的手在頭旁邊：頭頂不變，手在 leftTop／rightTop', () => {
    const ub = new UpperBody(th());
    const still = silhouette(200, 150);
    for (let i = 0; i < 20; i++) ub.update(still.mask, 200, 150, still.box);
    const up = silhouette(200, 150, { arm: 'right', armTop: 8 });
    const r = ub.update(up.mask, 200, 150, up.box);
    expect(r.body!.top).toBe(30);
    expect(r.body!.rightTop).toBe(8);
    expect(r.body!.leftTop).toBeGreaterThan(30);
  });

  test('手伸到頭的正上方（一格往上跳很多）：沿用上一格的頭頂，不當成頭', () => {
    const ub = new UpperBody(th());
    const still = silhouette(200, 150);
    for (let i = 0; i < 20; i++) ub.update(still.mask, 200, 150, still.box);
    const { mask, box } = silhouette(200, 150);
    for (let y = 2; y < 30; y++) for (let x = 97; x < 104; x++) mask[y * 200 + x] = 255; // 正上方的手
    const r = ub.update(mask, 200, 150, { ...box, y: 2, height: 148 });
    expect(r.body!.top).toBe(30);
  });

  test('人離開超過 leaveTime 秒（每秒 30 格時 15 格）後清掉基準（left），換人要重新校正', () => {
    const ub = new UpperBody(th());
    const { mask, box } = silhouette(200, 150);
    for (let i = 0; i < 20; i++) ub.update(mask, 200, 150, box);
    expect(ub.base).not.toBeNull();
    let left = 0;
    for (let i = 0; i < CAM_DEFAULT_THRESHOLDS.leaveTime * 30; i++)
      left += ub.update(null, 200, 150, null).left ? 1 : 0;
    expect(ub.base).not.toBeNull(); // 短暫看不到不算離開
    const r = ub.update(null, 200, 150, null);
    expect([left, r.left, ub.base]).toEqual([0, true, null]);
  });

  test('anchor：依頭與肩寬擺放（範例影片的數字），超出畫面時往內收', () => {
    const base = { top: 97, hx: 236, w: 199, headW: 70, torsoW: 200 };
    const p = anchorPosition('aboveRight', base, 480, 360);
    expect(p.x * 480).toBeCloseTo(385, 0);
    expect(p.y * 360).toBeCloseTo(47, 0);
    const s = anchorPosition('shoulderLeft', base, 480, 360);
    expect(s.x * 480).toBeCloseTo(27, 0);
    expect(s.y * 360).toBeCloseTo(206, 0);
    // 人坐在畫面最右邊：右邊的位置收在畫面裡
    const edge = anchorPosition('shoulderRight', { top: 20, hx: 450, w: 199, headW: 70, torsoW: 200 }, 480, 360);
    expect(edge.x).toBe(0.95);
  });
});

describe('姿勢（posture）', () => {
  const base = { top: 100, hx: 240, w: 200, headW: 70, torsoW: 200 };
  const body = (o: Partial<PxBody> = {}): PxBody => ({
    box: { x: 140, y: 100, width: 200, height: 260 },
    top: 100,
    hx: 240,
    half: 60,
    leftTop: 360,
    rightTop: 360,
    headW: 70,
    torsoW: 200,
    headCx: 240,
    frameW: 480,
    seated: true,
    ...o,
  });
  const T = CAM_DEFAULT_THRESHOLDS;

  test('各種姿勢的規則（S = 肩寬）', () => {
    expect(classifyPose(body(), base, T, true)).toBe('neutral');
    expect(classifyPose(body({ box: { x: 0, y: 100, width: 370, height: 260 } }), base, T, true)).toBe('armsOpen');
    expect(classifyPose(body({ leftTop: 60, rightTop: 60 }), base, T, true)).toBe('raiseBoth');
    expect(classifyPose(body({ rightTop: 60 }), base, T, true)).toBe('raiseRight');
    expect(classifyPose(body({ top: 161 }), base, T, true)).toBe('duck');
    expect(classifyPose(body({ hx: 290 }), base, T, true)).toBe('leanRight');
    expect(classifyPose(body({ hx: 190 }), base, T, true)).toBe('leanLeft');
    // 剛好沒超過門檻
    expect(classifyPose(body({ top: 159, hx: 280, rightTop: 130 }), base, T, true)).toBe('neutral');
  });

  test('優先順序：張開雙臂 > 舉手 > 低頭 > 傾斜', () => {
    const wide = { x: 0, y: 60, width: 370, height: 300 };
    expect(classifyPose(body({ box: wide, leftTop: 60, rightTop: 60 }), base, T, true)).toBe('armsOpen');
    expect(classifyPose(body({ rightTop: 60, top: 170 }), base, T, true)).toBe('raiseRight');
    expect(classifyPose(body({ top: 170, hx: 300 }), base, T, true)).toBe('duck');
  });

  test('左右以玩家為準：不是鏡像時（範例影片）畫面右邊是左手', () => {
    expect(classifyPose(body({ rightTop: 60 }), base, T, false)).toBe('raiseLeft');
    expect(classifyPose(body({ hx: 290 }), base, T, false)).toBe('leanLeft');
    expect(leanAmount(320, base, true)).toBe(1);
    expect(leanAmount(280, base, true)).toBeCloseTo(0.5);
    expect(leanAmount(280, base, false)).toBeCloseTo(-0.5);
  });

  test('PoseFilter：連續 holdTime 秒才確認，換姿勢時傳回 [新, 舊]', () => {
    const f = new PoseFilter();
    const seen: unknown[] = [];
    for (const p of ['neutral', 'neutral', 'duck', 'neutral', 'neutral', 'neutral'] as CamPose[])
      seen.push(f.push(p, 0.1, 1 / 30));
    expect(seen).toEqual([null, null, null, null, null, ['neutral', 'none']]);
    expect(f.confirmed).toBe('neutral');
    expect(f.force('none')).toEqual(['none', 'neutral']);
    expect(f.force('none')).toBeNull();
  });
});

describe('用秒數計算（處理次數不同，時間一樣）', () => {
  test('Streak：累加每一格代表的時間，要夠久也要夠多格；不成立時從頭算', () => {
    const k = new Streak();
    for (let i = 0; i < 2; i++) k.push(true, 0.25);
    expect([k.seconds, k.frames, k.reached(0.5, 2), k.reached(0.5, 3)]).toEqual([0.5, 2, true, false]);
    k.push(false, 0.25);
    expect([k.seconds, k.frames, k.reached(0, 1)]).toEqual([0, 0, false]);
    // 浮點數誤差：6 × (1/30) 也算 0.2 秒
    for (let i = 0; i < 6; i++) k.push(true, 1 / 30);
    expect(k.reached(0.2, 1)).toBe(true);
  });

  test('確認姿勢：每秒 30 格時 0.2 秒是 6 格；每秒 10 格、4 格時至少要 3 格', () => {
    const confirmAt = (dt: number) => {
      const f = new PoseFilter();
      for (let i = 1; i <= 10; i++) if (f.push('duck', 0.2, dt)) return i;
      return -1;
    };
    expect([confirmAt(1 / 30), confirmAt(0.1), confirmAt(0.25)]).toEqual([6, 3, 3]);
  });

  test('校正、判定離開：每秒 10 格時 0.5 秒（校正 5 格、離開要超過 0.5 秒）', () => {
    const ub = new UpperBody(th());
    const { mask, box } = silhouette(200, 150);
    let n = 0;
    while (!ub.base && n < 30) {
      ub.update(mask, 200, 150, box, 0.1);
      n++;
    }
    expect(n).toBe(6); // 第一格沒有上一格可以比，之後 5 格 = 0.5 秒
    const lefts: boolean[] = [];
    for (let i = 0; i < 6; i++) lefts.push(ub.update(null, 200, 150, null, 0.1).left);
    expect(lefts).toEqual([false, false, false, false, false, true]);
  });

  test('頭頂一格往上跳的門檻依兩格的間隔放大：每秒 10 格時低頭後抬起來，頭頂跟得上', () => {
    const follow = (dt: number) => {
      const ub = new UpperBody(th());
      const still = silhouette(200, 150);
      for (let i = 0; i < 30; i++) ub.update(still.mask, 200, 150, still.box, dt);
      const low = silhouette(200, 150, { top: 50 }); // 低頭（肩寬 80，門檻每秒 30 格時 9.6、每秒 10 格時 28.8 像素）
      ub.update(low.mask, 200, 150, low.box, dt);
      return ub.update(still.mask, 200, 150, still.box, dt).body!.top; // 抬起來：一格往上 20 像素
    };
    expect(follow(0.1)).toBe(30);
    expect(follow(1 / 30)).toBe(50); // 每秒 30 格時一格跳 20 像素太多，當成手（沿用上一格）
  });
});

describe('揮手與滑動（motion）', () => {
  const W = 480;
  const H = 360;
  /** 一隻手的移動區域 */
  const hand = (x: number, y: number, o: Partial<MotionSample> = {}): MotionSample => ({
    area: 1500,
    x,
    y,
    sx: 15,
    sy: 10,
    ...o,
  });

  function run(track: (i: number) => MotionSample | null, frames: number) {
    const m = new MotionTracker(th());
    const out: { t: number; gesture: CamGesture }[] = [];
    for (let i = 0; i < frames; i++) {
      const g = m.push(i * FRAME, track(i), W, H);
      if (g) out.push({ t: i * FRAME, gesture: g.gesture });
    }
    return out;
  }

  test('手橫著往左移動：swipeLeft；往右：swipeRight', () => {
    expect(run((i) => hand(400 - i * 12, 150), 15).map((g) => g.gesture)).toEqual(['swipeLeft']);
    expect(run((i) => hand(80 + i * 12, 150), 15).map((g) => g.gesture)).toEqual(['swipeRight']);
  });

  test('不算滑動：身體邊緣（上下很長）、兩手同時動（左右很散）、移動太慢、上下移動太多', () => {
    expect(run((i) => hand(400 - i * 12, 150, { sy: 60 }), 15)).toEqual([]);
    expect(run((i) => hand(400 - i * 12, 150, { sx: 90 }), 15)).toEqual([]);
    expect(run((i) => hand(300 - i * 2, 150), 30)).toEqual([]);
    expect(run((i) => hand(400 - i * 12, 60 + i * 6), 15)).toEqual([]);
  });

  test('在頭頂附近左右揮動：wave；在畫面下半部揮動不算', () => {
    const wave = (y: number) => (i: number) => hand(240 + 60 * Math.sin(i * 0.8), y);
    const high = run(wave(80), 45);
    expect(high.length).toBeGreaterThan(0);
    expect(high.every((g) => g.gesture === 'wave')).toBe(true);
    expect(run(wave(200), 45)).toEqual([]);
  });

  test('手勢之後冷卻 1 秒；面積的範圍依處理解析度換算', () => {
    const out = run((i) => hand(240 + 60 * Math.sin(i * 0.8), 80), 90);
    expect(out.length).toBeGreaterThanOrEqual(2);
    expect(out[1].t - out[0].t).toBeGreaterThan(1);
    const m = new MotionTracker(th());
    expect([m.areaOk(250, 480, 360), m.areaOk(1500, 480, 360), m.areaOk(10000, 480, 360)]).toEqual([
      false,
      true,
      false,
    ]);
    expect(m.areaOk(1500 / 4, 240, 180)).toBe(true);
  });

  test('手舉起來準備滑動（重心從手肘斜斜移到手，往旁邊、往上）：不算滑動；幾乎水平才算', () => {
    // 每秒 20 次時範例影片 17.35～17.65 秒的移動區域：往右 107、往上 27 像素（上下移動不到 swipeVertical）
    const rise = [
      [326, 236],
      [333, 235],
      [354, 235],
      [362, 228],
      [381, 224],
      [388, 220],
      [433, 209],
    ];
    const m = new MotionTracker(th(), () => 20);
    const out = rise.map(([x, y], i) => m.push(i / 20, hand(x, y), W, H));
    expect(out.every((g) => g === null)).toBe(true);
    // 稍微斜一點的滑動還是算（上下 / 左右 ≤ 0.2）
    expect(run((i) => hand(400 - i * 12, 150 - i * 2), 15).map((g) => g.gesture)).toEqual(['swipeLeft']);
  });

  test('處理次數少（每秒 15 次）：兩格之間手移動得比較遠，面積上限與重心跳動的門檻跟著放大', () => {
    // 0.35 秒滑過 300 像素：每格 60 像素（每秒 30 次的門檻是 58 像素，會被當成換了一個東西在動）
    const swipe = (rate: number) => {
      const m = new MotionTracker(th(), () => rate);
      const out: CamGesture[] = [];
      for (let i = 0; i < 8; i++) {
        const g = m.push(i / 15, hand(420 - i * 60, 150, { area: 12000 }), W, H);
        if (g) out.push(g.gesture);
      }
      return out;
    };
    expect(swipe(15)).toEqual(['swipeLeft']);
    expect(swipe(30)).toEqual([]);
    expect(new MotionTracker(th(), () => 15).areaOk(12000, W, H)).toBe(true);
    expect(new MotionTracker(th()).areaOk(12000, W, H)).toBe(false);
  });
  test('一筆（停下來才算完）：往上滑、往下滑、斜劈；手從桌上舉起來、放回桌上不算', () => {
    const ref = { top: 100, S: 200, hx: 240 };
    /** 動 n 格（第 i 格的位置），再停 10 格；hands(i) 是第 i 格看到的手 */
    const stroke = (
      at: (i: number) => { x: number; y: number },
      n: number,
      hands: (i: number) => { x: number; y: number }[],
    ) => {
      const m = new MotionTracker(th());
      const out: { gesture: CamGesture; direction?: { x: number; y: number } }[] = [];
      for (let i = 0; i < n + 10; i++) {
        const p = at(Math.min(i, n - 1));
        const g = m.push(i * FRAME, i < n ? hand(p.x, p.y) : null, W, H, ref, i < n, hands(i));
        if (g) out.push({ gesture: g.gesture, direction: g.direction });
      }
      return out;
    };
    const follow = (at: (i: number) => { x: number; y: number }, n: number) => (i: number) => [at(Math.min(i, n - 1))];
    const up = (i: number) => ({ x: 320, y: 250 - i * 20 });
    const down = (i: number) => ({ x: 320, y: 110 + i * 20 });
    expect(stroke(up, 8, follow(up, 8)).map((g) => g.gesture)).toEqual(['swipeUp']);
    expect(stroke(down, 8, follow(down, 8)).map((g) => g.gesture)).toEqual(['swipeDown']);
    // 起點看不到手（從桌上舉起來）；停下來時手已經不在（一路放回桌上）
    expect(stroke(up, 8, (i) => (i < 2 ? [] : follow(up, 8)(i)))).toEqual([]);
    expect(stroke(down, 8, (i) => (i < 8 ? follow(down, 8)(i) : []))).toEqual([]);
    // 在臉的正前方上下移動（摸頭）不算
    const face = (i: number) => ({ x: 245, y: 250 - i * 20 });
    expect(stroke(face, 8, follow(face, 8))).toEqual([]);
    // 斜劈：從右上到左下
    const slash = (i: number) => ({ x: 380 - i * 25, y: 60 + i * 22 });
    const g = stroke(slash, 8, follow(slash, 8));
    expect(g.map((x) => x.gesture)).toEqual(['slash']);
    expect(g[0].direction!.x).toBeLessThan(-0.5);
    expect(g[0].direction!.y).toBeGreaterThan(0.5);
  });
});

describe('虛擬按鈕（buttons）', () => {
  const make = (def: Partial<ConstructorParameters<typeof CamButtonImpl>[0]> = {}) =>
    new CamButtonImpl({ id: 'b', x: 0.5, y: 0.5, ...def }, th(), () => ({ x: 0.2, y: 0.3 }));
  const input = (o: { overlap?: number; change?: number; cursorInside?: boolean } = {}) => ({
    overlap: 0,
    change: 0,
    cursorInside: false,
    ...o,
  });

  test('touch：重疊超過 touchRatio 就觸發，冷卻中不碰', () => {
    const b = make({ trigger: 'touch' });
    const events: string[] = [];
    b.on('press', () => events.push('press'));
    b.on('enter', () => events.push('enter'));
    b.on('leave', () => events.push('leave'));
    expect(b.step(0, input({ overlap: 0.1 }))).toBe(false);
    expect(b.progress).toBeCloseTo(0.5);
    expect(b.step(0.1, input({ overlap: 0.3 }))).toBe(true);
    expect(b.pressed).toBe(true);
    expect(b.step(0.5, input({ overlap: 0.3 }))).toBe(false); // 冷卻 1 秒
    expect(b.coolingDown).toBe(true);
    expect(b.step(1.2, input({ overlap: 0.3 }))).toBe(true);
    expect(events).toEqual(['enter', 'press', 'leave', 'enter', 'press']);
  });

  test('wave：能量累積（energy × 0.8 + 比例），超過 0.6 才觸發：手只是經過不會觸發', () => {
    const pass = make({ trigger: 'wave' });
    const passed = [0.3, 0.2, 0, 0, 0].map((c, i) => pass.step(i * FRAME, input({ change: c })));
    expect(passed.some(Boolean)).toBe(false);
    const wave = make({ trigger: 'wave' });
    const t: number[] = [];
    for (let i = 0; i < 10; i++) if (wave.step(i * FRAME, input({ change: 0.25 }))) t.push(i);
    // 0.25 → 0.45 → 0.61：第 3 格觸發
    expect(t).toEqual([2]);
  });

  test('dwell：游標停留 1.2 秒觸發；觸發後要移開再進來才能再按', () => {
    const b = make({ trigger: 'dwell' });
    const hits: number[] = [];
    for (let i = 0; i < 90; i++) if (b.step(i * FRAME, input({ cursorInside: true }))) hits.push(i);
    expect(hits).toEqual([36]);
    b.step(3.1, input());
    for (let i = 0; i < 40; i++) if (b.step(3.2 + i * FRAME, input({ cursorInside: true }))) hits.push(i);
    expect(hits).toEqual([36, 36]);
  });

  test('cooldown(秒)、set、anchor、圓形與方形的範圍', () => {
    const b = make({ trigger: 'touch', radius: 0.1 });
    b.step(0, input());
    b.cooldown(2);
    expect(b.step(1, input({ overlap: 1 }))).toBe(false);
    expect(b.step(2.1, input({ overlap: 1 }))).toBe(true);
    expect(b.shape(480, 360)).toMatchObject({ kind: 'circle', cx: 240, cy: 180, r: 48 });
    b.set({ radius: undefined, width: 0.25, height: 0.5, x: 0.25 });
    expect(b.shape(480, 360)).toMatchObject({ kind: 'rect', cx: 120, w: 120, h: 180 });
    b.set({ anchor: 'aboveLeft' });
    expect([b.x, b.y]).toEqual([0.2, 0.3]);
    const noAnchor = new CamButtonImpl({ id: 'n', anchor: 'aboveLeft' }, th(), () => null);
    expect([noAnchor.active, noAnchor.shape(480, 360)]).toEqual([false, null]);
  });
});

describe('拍手（clap）', () => {
  const S = 200;
  const hand = (x: number, y = 200) => ({ found: true, x, y });
  const lost = { found: false, x: 0, y: 0 };
  const input = (
    l: typeof lost,
    r: typeof lost,
    skin: { x: number; y: number; width: number; height: number }[] = [],
  ) => ({
    left: l,
    right: r,
    skin,
    S,
    H: 360,
  });

  test('分開後很快合起來（兩隻手都看得到）：拍一下；要再分開才算下一下', () => {
    const c = new ClapDetector(th());
    expect(c.push(0, input(hand(100), hand(380)))).toBeNull();
    expect(c.push(0.2, input(hand(230), hand(250)))).toEqual({ x: 240, y: 200 });
    expect(c.push(0.5, input(hand(235), hand(245)))).toBeNull();
    expect(c.push(0.7, input(hand(100), hand(380)))).toBeNull();
    expect(c.push(0.9, input(hand(235), hand(245)))).not.toBeNull();
  });

  test('合起來時兩隻手和身體的膚色連成一塊（都找不到）：兩手中間被膚色蓋住就算', () => {
    const c = new ClapDetector(th());
    c.push(0, input(hand(120, 280), hand(360, 280)));
    expect(c.push(0.1, input(lost, lost, [{ x: 180, y: 100, width: 120, height: 230 }]))).toEqual({ x: 240, y: 280 });
  });

  test('不算：兩手在頭的旁邊、合起來時和頭連成一塊（摸頭）；在頭下面（胸前）照樣算', () => {
    const head = { top: 100, hx: 240 };
    const touch = new ClapDetector(th());
    touch.push(0, { ...input(hand(120, 90), hand(360, 90)), head });
    expect(touch.push(0.1, { ...input(lost, lost, [{ x: 140, y: 40, width: 200, height: 160 }]), head })).toBeNull();
    const chest = new ClapDetector(th());
    chest.push(0, { ...input(hand(120, 290), hand(360, 290)), head });
    expect(
      chest.push(0.1, { ...input(lost, lost, [{ x: 180, y: 100, width: 120, height: 230 }]), head }),
    ).not.toBeNull();
  });

  test('不算：太慢合起來、手放在桌上（畫面底邊）、兩手中間沒有膚色、只是靠近一點', () => {
    const slow = new ClapDetector(th());
    slow.push(0, input(hand(100), hand(380)));
    expect(slow.push(1, input(hand(235), hand(245)))).toBeNull();
    const desk = new ClapDetector(th());
    desk.push(0, input(hand(100, 350), hand(380, 350)));
    expect(desk.push(0.2, input(hand(235, 350), hand(245, 350)))).toBeNull();
    const empty = new ClapDetector(th());
    empty.push(0, input(hand(120, 280), hand(360, 280)));
    expect(empty.push(0.1, input(lost, lost, [{ x: 0, y: 0, width: 50, height: 50 }]))).toBeNull();
    const near = new ClapDetector(th());
    near.push(0, input(hand(100), hand(380)));
    expect(near.push(0.2, input(hand(180), hand(300)))).toBeNull();
  });
});

describe('光線（lighting）', () => {
  test('鎖住曝光的設定：只帶攝影機支援的，鎖住時保留目前的值；都不支援時 null', () => {
    const caps = { exposureMode: ['continuous', 'manual'], whiteBalanceMode: ['continuous', 'manual'] };
    const settings = {
      exposureMode: 'continuous',
      exposureTime: 156,
      whiteBalanceMode: 'continuous',
      colorTemperature: 4600,
    };
    expect(exposureConstraints(caps, settings, true)).toEqual({
      exposureMode: 'manual',
      exposureTime: 156,
      whiteBalanceMode: 'manual',
      colorTemperature: 4600,
    });
    expect(exposureConstraints(caps, settings, false)).toEqual({
      exposureMode: 'continuous',
      whiteBalanceMode: 'continuous',
    });
    expect(exposureConstraints({ exposureMode: ['continuous', 'manual'] }, {}, true)).toEqual({
      exposureMode: 'manual',
    });
    expect(exposureConstraints({ exposureMode: ['continuous'] }, settings, true)).toBeNull();
    expect(exposureConstraints({}, settings, true)).toBeNull();
  });

  test('亮度補償的倍率：拉回學到的亮度，差很少時 1，太大時有上下限', () => {
    expect(brightnessGain(80, 100)).toBeCloseTo(1.25);
    expect(brightnessGain(125, 100)).toBeCloseTo(0.8);
    expect(brightnessGain(99, 100)).toBe(1);
    expect(brightnessGain(10, 200)).toBe(2);
    expect(brightnessGain(250, 50)).toBe(0.5);
    expect(brightnessGain(0, 100)).toBe(1);
  });

  test('光線大變化：剪影超過 lightArea 持續 lightTime 秒才觸發，中間掉下來重新計時', () => {
    const th = { ...DEFAULT_THRESHOLDS };
    const w = new LightWatch(() => th);
    expect(w.push(0, 0.8)).toBe(false);
    expect(w.push(1.9, 0.8)).toBe(false);
    expect(w.push(2, 0.8)).toBe(true);
    expect(w.push(2.1, 0.8)).toBe(false); // 觸發後重新計時
    expect(w.push(3, 0.3)).toBe(false);
    expect(w.push(3.1, 0.7)).toBe(false);
    expect(w.push(4.9, 0.7)).toBe(false);
    expect(w.push(5.2, 0.7)).toBe(true);
    th.lightTime = 0;
    expect(w.push(9, 0.9)).toBe(false);
  });

  describe('背景相減（Vision）', () => {
    const W = 160;
    const H = 120;
    let cv: CV;
    beforeAll(async () => {
      cv = (await loadOpenCV()) as unknown as CV;
    });

    /** 一格：有紋理的背景（亮度乘上 bright）、雜訊、可以加上人（深色方塊）與光斑 */
    const frame = (t: number, o: { bright?: number; person?: boolean; spot?: number } = {}) => {
      const m = new cv.Mat(H, W, cv.CV_8UC4);
      const d = m.data as Uint8Array;
      let seed = (t * 7919 + 13) | 0;
      const rnd = () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return (seed / 0x7fffffff - 0.5) * 6;
      };
      for (let y = 0; y < H; y++)
        for (let x = 0; x < W; x++) {
          let r = 90 + ((x * 3) % 60) + y * 0.4;
          let g = 110 + ((y * 5) % 40);
          let b = 70 + ((x + y) % 50);
          if (o.spot && x < 40 && y < 40) {
            r += o.spot;
            g += o.spot;
            b += o.spot;
          }
          if (o.person && x >= 60 && x < 100 && y >= 40) {
            r = 40;
            g = 30;
            b = 30;
          }
          const k = o.bright ?? 1;
          const i = (y * W + x) * 4;
          d[i] = Math.max(0, Math.min(255, r * k + rnd()));
          d[i + 1] = Math.max(0, Math.min(255, g * k + rnd()));
          d[i + 2] = Math.max(0, Math.min(255, b * k + rnd()));
          d[i + 3] = 255;
        }
      return m;
    };
    const PERSON = (40 * 80) / (W * H);
    const run = (
      th: typeof DEFAULT_THRESHOLDS,
      frames: { bright?: number; person?: boolean; spot?: number }[],
      opts: { compensate?: boolean } = {},
    ) => {
      const v = new Vision(cv, W, H, 20 / 30);
      let last = null as ReturnType<Vision['process']> | null;
      frames.forEach((f, i) => {
        const m = frame(i, f);
        last = v.process(m, th, false, { ...opts, frameTime: 1 / 30 });
        m.delete();
      });
      const gain = v.brightnessGain;
      v.delete();
      return { last: last!, gain };
    };
    const learn = Array.from({ length: 25 }, () => ({}));

    test('學背景用秒數，但至少 20 格（樣本太少時背景模型不準）', () => {
      const count = (learnTime: number, frameTime: number) => {
        const v = new Vision(cv, W, H, learnTime);
        let n = 0;
        for (let i = 0; i < 60; i++) {
          const m = frame(i);
          if (v.process(m, DEFAULT_THRESHOLDS, false, { frameTime }).learning) n++;
          m.delete();
        }
        v.delete();
        return n;
      };
      expect([count(4 / 3, 1 / 30), count(4 / 3, 0.1), count(0.1, 1 / 30), count(0, 1 / 30)]).toEqual([40, 20, 20, 0]);
    });

    test('整個畫面變亮（自動曝光、開燈）：補償後只剩人，沒補償時整個畫面都是剪影；變暗本來就當成影子', () => {
      const th = { ...DEFAULT_THRESHOLDS };
      const dark = [...learn, ...Array.from({ length: 10 }, () => ({ bright: 1.4, person: true }))];
      const on = run(th, dark);
      expect(on.gain).toBeLessThan(0.8);
      expect(on.last.silArea).toBeGreaterThan(PERSON * 0.8);
      expect(on.last.silArea).toBeLessThan(PERSON * 1.5);
      const off = run(th, dark, { compensate: false });
      expect(off.last.silArea).toBeGreaterThan(0.6);
      const darker = run(th, [...learn, ...Array.from({ length: 10 }, () => ({ bright: 0.7, person: true }))]);
      expect(darker.gain).toBeGreaterThan(1.3);
      expect(darker.last.silArea).toBeLessThan(PERSON * 1.5);
      // 光線沒變：倍率 1
      expect(run(th, [...learn, { person: true }, { person: true }]).gain).toBe(1);
    });

    test('選擇性更新背景：慢慢出現的光斑被學進背景，坐著不動的人不會', () => {
      const th = { ...DEFAULT_THRESHOLDS, backgroundAdapt: 1 };
      const still = [...learn, ...Array.from({ length: 150 }, () => ({ person: true, spot: 60 }))];
      const on = run(th, still);
      // 剩下人（光斑學進背景了）
      expect(on.last.silArea).toBeGreaterThan(PERSON * 0.8);
      expect(on.last.silArea).toBeLessThan(PERSON * 1.3);
      expect(on.last.box!.x).toBeGreaterThanOrEqual(55);
      // 不更新背景：光斑一直是剪影
      const off = run({ ...th, backgroundAdapt: 0 }, still);
      expect(off.last.silArea).toBeGreaterThan(PERSON + (40 * 40 * 0.8) / (W * H));
    });
  });
});

describe('手的游標（hand）', () => {
  const blob = (x: number, y: number, w: number, h: number): SkinBlob => {
    const pts: number[] = [];
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2;
      pts.push(Math.round(x + (Math.cos(a) * w) / 2), Math.round(y + (Math.sin(a) * h) / 2));
    }
    return { area: w * h * 0.78, x, y, r: { x: x - w / 2, y: y - h / 2, width: w, height: h }, pts };
  };

  test('認出臉，離畫面右肩最遠的膚色點是手；手舉到肩膀附近以上才啟用', () => {
    const h = new HandTracker(th());
    const face = blob(240, 120, 50, 60);
    const up = h.update([face, blob(380, 150, 30, 30)], 480, 360);
    expect(up.found).toBe(true);
    expect(up.x).toBeGreaterThan(370);
    expect(up.active).toBe(true);
    h.reset();
    const down = h.update([face, blob(300, 320, 30, 30)], 480, 360);
    expect([down.found, down.active]).toEqual([true, false]);
  });

  test('只有臉：沒有手；沒有膚色：清掉臉', () => {
    const h = new HandTracker(th());
    expect(h.update([blob(240, 120, 50, 60)], 480, 360).found).toBe(false);
    expect(h.update([], 480, 360).face).toBeNull();
  });

  test('左右兩側的手分開追蹤：臉左邊的是畫面左側的手、右邊的是右側的手；手放下時不啟用', () => {
    const h = new HandTracker(th());
    const face = blob(240, 120, 50, 60);
    const both = h.update([face, blob(110, 90, 20, 20), blob(380, 300, 20, 20)], 480, 360);
    expect(both.sides.left.found).toBe(true);
    expect(both.sides.left.x).toBeLessThan(120);
    expect(both.sides.left.active).toBe(true);
    expect(both.sides.right.found).toBe(true);
    expect(both.sides.right.x).toBeGreaterThan(360);
    expect(both.sides.right.active).toBe(false); // 手在桌上
    const one = h.update([face, blob(110, 90, 20, 20)], 480, 360);
    expect([one.sides.left.found, one.sides.right.found]).toEqual([true, false]);
  });

  test('游標平滑：每格往新位置移一半', () => {
    const h = new HandTracker(th());
    const face = blob(240, 120, 50, 60);
    const a = h.update([face, blob(380, 110, 20, 20)], 480, 360);
    const b = h.update([face, blob(400, 110, 20, 20)], 480, 360);
    expect(b.x - a.x).toBeCloseTo(10, 0);
  });
});

// ───────── 套件與範例影片（整段） ─────────

interface Run {
  cam: CamKit;
  poses: { t: number; pose: CamPose }[];
  gestures: { t: number; gesture: CamGesture }[];
  buttons: { t: number; id: string }[];
  statuses: string[];
  calibratedAt: number;
  /** 'Cam:' 綁定：這些時間（秒）動作是否成立 */
  duckDown: number[];
  wavePressed: number[];
  clapPressed: number[];
  startPressed: number[];
  prompts: Set<string | null>;
  /** 每一幀的左右手（以玩家為準） */
  hands: { t: number; left: CamHand; right: CamHand }[];
  plugins: PluginManager;
  ecs: EcsPlugin;
}

/** 舉手的那一刻（姿勢變成舉手時的手勢） */
const RAISE_MOMENTS: ReadonlySet<string> = new Set(['raiseLeft', 'raiseRight', 'raiseBoth']);

async function install(options: Parameters<typeof camkit.setup>[1], withUI = false) {
  const clock = fakeScheduler();
  const ecs = new EcsPlugin();
  const inputPlugin = new InputPlugin({ getGamepads: () => [] });
  const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false }).use(ecs).use(inputPlugin);
  const plugins = new PluginManager(engine, { api: withUI ? { ui2d, input } : { input } });
  await plugins.install(camkit, options);
  engine.start();
  const cam = ecs.world.getResource(CamKitKey)!;
  const frames = (n: number, each?: () => void) => {
    for (let i = 0; i < n; i++) {
      clock.frame(1000 / 30);
      each?.();
    }
  };
  return { engine, ecs, plugins, cam, frames, input: inputPlugin.input };
}

// ───────── 更多手勢 ─────────

describe('更多手勢：純函式', () => {
  test('swings：來回穿越中位數的次數；只往一邊偏一下（手經過頭的旁邊）不算', () => {
    const wave = Array.from({ length: 45 }, (_, i) => 10 * Math.sin((2 * Math.PI * 2 * i) / 30));
    expect(swings(wave, 2).crossings).toBeGreaterThanOrEqual(5);
    const pulse = Array.from({ length: 45 }, (_, i) => (i > 10 && i < 16 ? 12 : i > 30 && i < 36 ? 12 : 0));
    expect(swings(pulse, 2).crossings).toBe(0);
  });

  test('HeadGesture：頭上下來回是點頭、左右來回是搖頭；一直點只算一次；傾斜（擺很大）不算', () => {
    const run = (f: (t: number) => { top: number; hx: number }, seconds = 2.5) => {
      const h = new HeadGesture(th());
      const out: string[] = [];
      for (let i = 0; i < seconds * 30; i++) {
        const t = i * FRAME;
        const p = f(t);
        const g = h.push(t, p.top, p.hx, 200);
        if (g) out.push(g);
      }
      return out;
    };
    const osc = (t: number, a: number) => a * Math.sin(2 * Math.PI * 2 * t);
    expect(run((t) => ({ top: 100 + osc(t, 10), hx: 240 }))).toEqual(['nod']);
    expect(run((t) => ({ top: 100, hx: 240 + osc(t, 10) }))).toEqual(['shake']);
    // 傾斜左右：一次擺 50 像素（0.25 個肩寬以上）
    expect(run((t) => ({ top: 100, hx: 240 + osc(t / 2, 60) }))).toEqual([]);
    // 不動
    expect(run(() => ({ top: 100, hx: 240 }))).toEqual([]);
  });

  test('classifyPose：指向（一側伸出去或伸出畫面）、往前靠／往後仰（頭和胸口都變寬、變窄）', () => {
    const base = { top: 100, hx: 240, w: 200, headW: 70, torsoW: 200 };
    const body = (o: Partial<PxBody> = {}): PxBody => ({
      box: { x: 140, y: 100, width: 200, height: 260 },
      top: 100,
      hx: 240,
      half: 60,
      leftTop: 360,
      rightTop: 360,
      headW: 70,
      torsoW: 200,
      headCx: 240,
      frameW: 480,
      seated: true,
      ...o,
    });
    const T = CAM_DEFAULT_THRESHOLDS;
    // 畫面右邊伸出 1.2 個 S：鏡像時是玩家的右手
    expect(classifyPose(body({ box: { x: 140, y: 100, width: 340, height: 260 } }), base, T, true)).toBe('pointRight');
    expect(classifyPose(body({ box: { x: 140, y: 100, width: 340, height: 260 } }), base, T, false)).toBe('pointLeft');
    // 手伸出畫面（碰到右邊），頭在中間
    expect(classifyPose(body({ box: { x: 140, y: 100, width: 340, height: 260 }, frameW: 480 }), base, T, true)).toBe(
      'pointRight',
    );
    // 起身離開：剪影碰到左邊，但頭也靠近左邊，不算指向
    expect(classifyPose(body({ hx: 100, box: { x: 0, y: 100, width: 200, height: 260 } }), base, T, true)).not.toMatch(
      /^point/,
    );
    expect(classifyPose(body({ headW: 82, torsoW: 220 }), base, T, true)).toBe('leanForward');
    expect(classifyPose(body({ headW: 62, torsoW: 185 }), base, T, true)).toBe('leanBack');
    // 手放在頭上：頭變寬，但胸口沒有
    expect(classifyPose(body({ headW: 90, torsoW: 190 }), base, T, true)).toBe('neutral');
    expect(depthAmount(87.5, base)).toBeCloseTo(1, 5);
    expect(depthAmount(70, base)).toBe(0);
    expect(depthAmount(0, base)).toBe(0);
  });

  test('SteerTracker：兩手在胸前像握著方向盤；往玩家的右邊轉為正（鏡像、沒有鏡像都一樣）', () => {
    const s = new SteerTracker(th());
    const top = 100;
    const S = 200;
    const run = (left: { x: number; y: number }, right: { x: number; y: number }, mirror: boolean, inFront = true) => {
      s.reset();
      for (let i = 0; i < 10; i++)
        s.push({ found: true, ...left }, { found: true, ...right }, mirror, top, 240, S, FRAME, inFront);
      return { steering: s.steering, steer: s.steer };
    };
    // 鏡像：玩家的右手在畫面右邊；往右轉時右手往下
    const right = run({ x: 160, y: 230 }, { x: 320, y: 270 }, true);
    expect(right.steering).toBe(true);
    expect(right.steer).toBeGreaterThan(0.2);
    // 沒有鏡像：玩家的右手在畫面左邊
    expect(run({ x: 320, y: 230 }, { x: 160, y: 270 }, false).steer).toBeGreaterThan(0.2);
    expect(run({ x: 160, y: 270 }, { x: 320, y: 230 }, true).steer).toBeLessThan(-0.2);
    // 不算：手放在桌上、兩手偏到一邊（拉弓）、太近、手不在肩膀前面（摸肩膀）
    expect(run({ x: 160, y: 340 }, { x: 320, y: 340 }, true).steering).toBe(false);
    expect(run({ x: 300, y: 230 }, { x: 460, y: 230 }, true).steering).toBe(false);
    expect(run({ x: 230, y: 250 }, { x: 250, y: 250 }, true).steering).toBe(false);
    expect(run({ x: 160, y: 250 }, { x: 320, y: 250 }, true, false).steering).toBe(false);
  });

  test('PunchDetector：手腕很快往鏡頭推出去、停在肩膀前面才算；放下手（停在肩膀下面）不算', () => {
    const p = new PunchDetector(th());
    const sW = 120;
    const hand = (z: number, y = 200) => ({ x: 300, y, z, sx: 300, sy: 200, sz: 0 });
    const hits: string[] = [];
    for (let i = 0; i <= 9; i++) {
      const z = i < 3 ? -40 : -40 - Math.min(1, (i - 3) / 3) * 150;
      const r = p.push(i * FRAME, { left: hand(z), right: null }, sW);
      if (r) hits.push(r.hand);
    }
    expect(hits).toEqual(['left']);
    const lower = new PunchDetector(th());
    let low = 0;
    for (let i = 0; i <= 9; i++)
      if (lower.push(i * FRAME, { left: null, right: hand(-40 - i * 20, 200 + i * 20) }, sW)) low++;
    expect(low).toBe(0);
  });

  test('readFingers：範例影片的手形（張開、握拳、比一、比 V、比讚）與捏', () => {
    const shapeAt = (t: number) => {
      const hands = sampleHands(t, 480, 360, false, SAMPLE_GESTURES);
      return readFingers(hands.left!, 480);
    };
    expect(shapeAt(32.8).shape).toBe('open');
    expect(shapeAt(32.8).extended.filter(Boolean)).toHaveLength(5);
    expect(shapeAt(33.3).shape).toBe('fist');
    expect(shapeAt(33.8).shape).toBe('point');
    expect(shapeAt(34.3).shape).toBe('victory');
    expect(shapeAt(34.8).shape).toBe('thumbsUp');
    expect(shapeAt(35.6).pinchRatio).toBeLessThan(CAM_DEFAULT_THRESHOLDS.pinchClose);
    expect(shapeAt(35.3).pinchRatio).toBeGreaterThan(0.4);
    // 這支影片的右手沒有舉起來（在畫面外）；第一支影片沒有手指
    expect(sampleHands(33, 480, 360, false, SAMPLE_GESTURES).right).toBeNull();
    expect(sampleHands(5, 480, 360, false, SAMPLE_BASIC)).toEqual({ left: null, right: null });
  });

  test('FingerTracker：手形要連續一陣子才確認；捏有遲滯（放開要張得比捏住大）', () => {
    const f = new FingerTracker(th());
    const at = (t: number) => sampleHands(t, 480, 360, false, SAMPLE_GESTURES).left;
    const shapes: string[] = [];
    let pinches = 0;
    for (let t = 32.4; t < 36.2; t += FRAME) {
      const r = f.push(at(t), 480, 360, FRAME);
      if (r.shape) shapes.push(r.shape[0]);
      if (r.pinched) pinches++;
    }
    expect(shapes.filter((s) => s !== 'other')).toEqual([
      'open',
      'fist',
      'point',
      'victory',
      'thumbsUp',
      'open',
      'open',
    ]);
    expect(pinches).toBe(2);
    expect(f.push(null, 480, 360, FRAME).shape?.[0]).toBe('none');
    expect(f.state.found).toBe(false);
  });

  test('modelPose：範例影片的骨架（交叉、拉弓、摸頭、摸肩膀；其他時候 null）', () => {
    const at = (t: number, mirror = false) =>
      modelPose(sampleLandmarks(t, 480, 360, mirror, SAMPLE_GESTURES), 480, 360, mirror);
    expect(at(24.5)).toBe('crossArms');
    expect(at(26.2)).toBe('drawBowLeft');
    expect(at(26.2, true)).toBe('drawBowLeft'); // 鏡像時也是玩家的左手拿弓
    expect(at(28.1)).toBe('touchHead');
    expect(at(29.5)).toBe('touchShoulders');
    for (const t of [3.5, 12.4, 15.9, 19.5, 33]) expect(at(t), `${t}`).toBeNull();
  });
});

/** 第二支範例影片整段跑一次：事件與連續值 */
async function runGestures(options: Parameters<typeof camkit.setup>[1]) {
  const { cam, frames, plugins, input } = await install({ source: 'sampleGestures', fingers: true, ...options });
  const poses: { t: number; pose: string }[] = [];
  const gestures: { t: number; gesture: string; hand?: string; direction?: { x: number; y: number } }[] = [];
  const shapes: { t: number; hand: string; shape: string }[] = [];
  const buttons: { t: number; id: string }[] = [];
  const steer: { t: number; v: number }[] = [];
  const depth: { t: number; v: number }[] = [];
  const pressed = { fist: 0, pinch: 0, nod: 0 };
  input.actions.bind('fist', ['Cam:hand:fist']);
  input.actions.bind('pinch', ['Cam:pinch']);
  input.actions.bind('nod', ['Cam:nod']);
  cam.on('pose', (e) => cam.time < 36.6 && poses.push({ t: cam.time, pose: e.pose }));
  cam.on('gesture', (e) => gestures.push({ t: cam.time, ...e }));
  cam.on('handShape', (e) => shapes.push({ t: cam.time, hand: e.hand, shape: e.shape }));
  cam.on('button', (e) => buttons.push({ t: cam.time, id: e.id }));
  frames(40 * 30, () => {
    if (cam.steering) steer.push({ t: cam.time, v: cam.steer });
    depth.push({ t: cam.time, v: cam.depth });
    for (const k of ['fist', 'pinch', 'nod'] as const) if (input.actions.wasPressed(k)) pressed[k]++;
  });
  plugins.uninstall('camkit');
  return { poses, gestures, shapes, buttons, steer, depth, pressed };
}

describe('偵錯圖層的左右手：以畫面為準', () => {
  test('畫面左邊的手寫「左」（綠色）、右邊寫「右」（紅色）：沒有鏡像的範例影片、鏡像都一樣', async () => {
    for (const mirror of [false, true]) {
      const { cam, frames, plugins } = await install({ source: 'sample', mirror });
      let labels: { text: string; x: number; color: string }[] = [];
      frames(7 * 30, () => {
        if (cam.pose !== 'raiseBoth') return; // 舉雙手（範例影片 5.6 秒起）
        labels = [];
        const state: Record<string, unknown> = {};
        const ctx = new Proxy(state, {
          get: (t, k) =>
            k === 'fillText'
              ? (text: string, x: number) => labels.push({ text, x, color: String(t.fillStyle) })
              : k === 'measureText'
                ? () => ({ width: 0 })
                : k in t
                  ? t[k as string]
                  : () => {},
          set: (t, k, v) => {
            t[k as string] = v;
            return true;
          },
        });
        cam.drawDebug(ctx as unknown as DebugCanvas, 480, 360, ['hand']);
      });
      const l = labels.find((x) => x.text === '左')!;
      const r = labels.find((x) => x.text === '右')!;
      expect(l.x, `mirror ${mirror}`).toBeLessThan(r.x);
      expect([l.color, r.color]).toEqual(['#22dd66', '#ff4545']);
      // 資料還是以玩家為準：沒有鏡像時玩家的左手在畫面右邊
      expect(cam.hands.left.x > cam.hands.right.x, `mirror ${mirror}`).toBe(!mirror);
      plugins.uninstall('camkit');
    }
  }, 120_000);
});

describe('第二支範例影片（sampleGestures）整段', () => {
  test('範例影片預設鏡像（和攝影機一樣，像照鏡子）：指向左邊、拉弓時左手往畫面左邊伸', () => {
    expect(defaultMirror('sampleGestures')).toBe(true);
    expect(defaultMirror('sample')).toBe(true);
    expect(defaultMirror('camera')).toBe(true);
    /** 離鼻子最遠的手腕在鼻子的哪一邊（畫面座標，像素） */
    const reach = (t: number) => {
      const lm = sampleLandmarks(t, 480, 360, true, SAMPLE_GESTURES);
      const nose = lm[0].x;
      const far = [lm[15].x, lm[16].x].reduce((a, b) => (Math.abs(b - nose) > Math.abs(a - nose) ? b : a));
      return far - nose;
    };
    expect(reach(15.9)).toBeLessThan(-100);
    expect(reach(17.5)).toBeGreaterThan(100);
    expect(reach(26.2)).toBeLessThan(-100);
  });

  const label = (t: number) => sampleLabelAt(t, SAMPLE_GESTURES);
  /** 兩種偵測方式都有的 */
  const common = (r: Awaited<ReturnType<typeof runGestures>>) => {
    const g = (name: string) => r.gestures.filter((x) => x.gesture === name);
    expect(g('nod').map((x) => label(x.t))).toEqual(['點頭']);
    expect(g('shake').map((x) => label(x.t))).toEqual(['搖頭']);
    expect(g('swipeUp').map((x) => label(x.t))).toEqual(['往上滑']);
    expect(g('swipeDown').map((x) => label(x.t))).toEqual(['往下滑']);
    const slash = g('slash');
    expect(slash.map((x) => label(x.t))).toEqual(['斜劈']);
    // 預設鏡像：從畫面左上劈到右下
    expect(slash[0].direction!.x).toBeGreaterThan(0.4);
    expect(slash[0].direction!.y).toBeGreaterThan(0.4);
    expect(g('pinch').map((x) => [label(x.t), x.hand])).toEqual([
      ['捏一下', 'left'],
      ['捏一下', 'left'],
    ]);
    expect(r.buttons.map((b) => [label(b.t), b.id])).toEqual([['捏一下', 'sample:pinch']]);
    // 往前靠時 depth 是正的、往後仰時是負的
    const d = (from: number, to: number) => r.depth.filter((x) => x.t > from && x.t < to).map((x) => x.v);
    expect(Math.max(...d(8.2, 8.8))).toBeGreaterThan(0.4);
    expect(Math.min(...d(9.8, 10.4))).toBeLessThan(-0.3);
    // 方向盤：往右轉（19.6～19.9 秒）是正的、往左轉（20.3～20.6 秒）是負的，只在這一段
    expect(r.steer.filter((s) => label(s.t) !== '方向盤').map((s) => `${label(s.t)} ${s.t.toFixed(2)}`)).toEqual([]);
    expect(r.steer.filter((s) => s.t > 19.6 && s.t < 19.9 && s.v <= 0.3)).toEqual([]);
    expect(r.steer.filter((s) => s.t > 20.3 && s.t < 20.6 && s.v >= -0.3)).toEqual([]);
    // 手形（左手）
    expect(r.shapes.filter((s) => s.t > 32.9 && s.t < 35.2).map((s) => s.shape)).toEqual([
      'fist',
      'point',
      'victory',
      'thumbsUp',
      'open',
    ]);
    // 比手勢這一段只有左手舉起來（其他時候看得到的手是張開的）
    expect(r.shapes.filter((s) => s.t > 32.4 && s.t < 36.6 && s.hand !== 'left')).toEqual([]);
    expect(r.shapes.filter((s) => (s.t < 32.4 || s.t > 36.6) && s.shape !== 'open' && s.shape !== 'none')).toEqual([]);
    // 'Cam:hand:fist'、'Cam:pinch'、'Cam:nod' 綁在動作上
    expect(r.pressed).toEqual({ fist: 1, pinch: 2, nod: 1 });
  };

  test('classic：點頭、搖頭、前後、上下滑動、指向、方向盤、斜劈、手形、捏；交叉、摸頭、摸肩、出拳沒有', async () => {
    const r = await runGestures({ detector: 'classic' });
    common(r);
    expect(r.poses.map((p) => p.pose)).toEqual([
      'neutral',
      'leanForward',
      'neutral',
      'leanBack',
      'neutral',
      'raiseLeft',
      'neutral',
      'raiseLeft',
      'neutral',
      'pointLeft',
      'neutral',
      'pointRight',
      'neutral',
      'raiseLeft',
      'neutral',
      // 拉弓：classic 只看得到伸出去的手；摸肩膀：手肘往兩邊張開
      'pointLeft',
      'neutral',
      // 摸頭：先從兩側舉到頭的旁邊（舉雙手），classic 看不出摸頭
      'raiseBoth',
      'neutral',
      'armsOpen',
      'neutral',
    ]);
    expect(r.gestures.filter((g) => g.gesture === 'punch' || g.gesture === 'clap')).toEqual([]);
  }, 120_000);

  test('model：再加上雙手交叉、拉弓、摸頭、摸肩膀、出拳', async () => {
    const r = await runGestures({ detector: 'model' });
    common(r);
    expect(r.poses.map((p) => [label(p.t), p.pose]).filter(([, p]) => p !== 'neutral')).toEqual([
      ['往前靠', 'leanForward'],
      ['往後仰', 'leanBack'],
      ['往上滑', 'raiseLeft'],
      ['往下滑', 'raiseLeft'],
      ['指向左邊', 'pointLeft'],
      ['指向右邊', 'pointRight'],
      ['斜劈', 'raiseLeft'],
      ['雙手交叉', 'crossArms'],
      ['拉弓', 'drawBowLeft'],
      ['摸頭', 'raiseBoth'],
      ['摸頭', 'touchHead'],
      ['摸肩膀', 'touchShoulders'],
    ]);
    expect(r.gestures.filter((g) => g.gesture === 'punch').map((g) => [label(g.t), g.hand])).toEqual([
      ['出拳', 'left'],
    ]);
    expect(r.gestures.filter((g) => g.gesture === 'clap')).toEqual([]);
  }, 120_000);

  test('model、不鏡像（mirror: false）：左右以玩家為準，結果一樣（出拳、拉弓、手指都是左手）', async () => {
    const r = await runGestures({ detector: 'model', mirror: false });
    expect(r.poses.filter((p) => p.pose !== 'neutral').map((p) => p.pose)).toEqual([
      'leanForward',
      'leanBack',
      'raiseLeft',
      'raiseLeft',
      'pointLeft',
      'pointRight',
      'raiseLeft',
      'crossArms',
      'drawBowLeft',
      'raiseBoth',
      'touchHead',
      'touchShoulders',
    ]);
    expect(r.gestures.filter((g) => g.gesture === 'punch').map((g) => g.hand)).toEqual(['left']);
    expect(r.gestures.filter((g) => g.gesture === 'pinch').map((g) => g.hand)).toEqual(['left', 'left']);
    // 不鏡像時斜劈從畫面右上劈到左下
    expect(r.gestures.find((g) => g.gesture === 'slash')!.direction!.x).toBeLessThan(-0.4);
    // 往右轉一樣是正的
    expect(r.steer.filter((s) => s.t > 19.6 && s.t < 19.9).every((s) => s.v > 0.3)).toBe(true);
  }, 120_000);

  test('每秒 15 次：手勢一樣', async () => {
    const r = await runGestures({ detector: 'model', rate: 15 });
    const names = r.gestures.filter((g) => !RAISE_MOMENTS.has(g.gesture)).map((g) => g.gesture);
    expect(names).toEqual(['nod', 'shake', 'swipeUp', 'swipeDown', 'slash', 'punch', 'pinch', 'pinch']);
  }, 120_000);
});

describe('處理次數少時（範例影片整段）', () => {
  test('每秒 15、10 次：狀態、姿勢、手勢、按鈕和每秒 30 次一樣', async () => {
    for (const rate of [15, 10]) {
      const { cam, frames, plugins } = await install({ source: 'sample', rate });
      const poses: string[] = [];
      const gestures: string[] = [];
      const buttons: string[] = [];
      let calibratedAt = -1;
      // 起身離開（30.1 秒起）時頭往下、往旁邊移動，短暫出現的姿勢依處理次數不同，不比
      cam.on('pose', (e) => cam.time < 30.1 && poses.push(e.pose));
      cam.on('gesture', (e) => gestures.push(e.gesture));
      cam.on('button', (e) => buttons.includes(e.id) || buttons.push(e.id));
      cam.on('calibrated', () => (calibratedAt = cam.time));
      frames(33 * 30);
      const at = `rate ${rate}`;
      expect(calibratedAt, at).toBeGreaterThan(2.5);
      expect(calibratedAt, at).toBeLessThan(3.2);
      expect(poses, at).toEqual([
        'neutral',
        'raiseLeft',
        'raiseBoth',
        'neutral',
        'leanLeft',
        'neutral',
        'leanRight',
        'neutral',
        'duck',
        'neutral',
        'armsOpen',
        'raiseLeft',
        'neutral',
        'raiseRight',
        'neutral',
        'raiseLeft',
        'neutral',
        'raiseRight',
        'armsOpen',
        'neutral',
      ]);
      expect(cam.pose, at).toBe('none');
      expect(
        gestures.filter((g) => !RAISE_MOMENTS.has(g)),
        at,
      ).toEqual(['duck', 'wave', 'wave', 'swipeRight', 'clap', 'clap', 'clap']);
      expect(buttons, at).toEqual([
        'sample:waveLeft',
        'sample:waveRight',
        'sample:start',
        'sample:next',
        'sample:bubbleLeft',
        'sample:bubbleRight',
      ]);
      plugins.uninstall('camkit');
    }
  }, 120_000);

  test('每秒 20、15 次：揮手兩次、往右滑一次，不會把舉手準備滑動當成往左滑', async () => {
    for (const rate of [20, 15]) {
      const { cam, frames, plugins } = await install({ source: 'sample', rate });
      const moves: { t: number; gesture: CamGesture }[] = [];
      cam.on('gesture', (e) => {
        if (e.gesture !== 'duck' && e.gesture !== 'clap' && !RAISE_MOMENTS.has(e.gesture))
          moves.push({ t: cam.time, gesture: e.gesture });
      });
      frames(19 * 30);
      expect(
        moves.map((g) => g.gesture),
        `rate ${rate}`,
      ).toEqual(['wave', 'wave', 'swipeRight']);
      expect(sampleLabelAt(moves[2].t)).toBe('向右滑動');
      plugins.uninstall('camkit');
    }
  }, 120_000);
});

describe('身體關鍵點（detector: model）', () => {
  const W = 480;
  const H = 360;
  const th = { activeBelowShoulder: 0.8 };
  /** 面對鏡頭的人（沒有鏡像）：標籤「左」在畫面右邊 */
  const person = (o: { lw?: [number, number]; rw?: [number, number]; hide?: number[] } = {}) => {
    const p = Array.from({ length: 33 }, () => ({ x: 0, y: 0, v: 0 }));
    const set = (i: number, x: number, y: number) => (p[i] = { x, y, v: o.hide?.includes(i) ? 0 : 1 });
    set(0, 240, 110);
    set(7, 270, 105); // 左耳（畫面右）
    set(8, 210, 105);
    set(11, 320, 200); // 左肩
    set(12, 160, 200);
    const [lx, ly] = o.lw ?? [330, 330];
    const [rx, ry] = o.rw ?? [150, 330];
    for (const k of [15, 17, 19]) set(k, lx, ly);
    for (const k of [16, 18, 20]) set(k, rx, ry);
    return p;
  };

  test('左右手：沒有鏡像時標籤左 = 玩家的左手，鏡像時對調；游標是畫面右側的手；舉到肩膀附近才算舉起', () => {
    const lm = person({ lw: [340, 120] });
    const a = poseHands(lm, W, H, false, th);
    expect(a.left).toMatchObject({ found: true, active: true, x: 340, y: 120 });
    expect(a.right).toMatchObject({ found: true, active: false });
    expect(a.screenRight).toBe(a.left);
    expect(a.cursor).toBe(a.screenRight);
    expect(a.faceW).toBe(60);
    // 鏡像：模型看到左右顛倒的人，標籤「左」是玩家的右手
    const b = poseHands(lm, W, H, true, th);
    expect(b.right).toMatchObject({ found: true, active: true, x: 340 });
    expect(b.left).toMatchObject({ found: true, active: false });
    // 肩膀下方 0.8 個臉寬（48 像素）以內算舉起
    expect(poseHands(person({ lw: [330, 245] }), W, H, false, th).left.active).toBe(true);
    expect(poseHands(person({ lw: [330, 252] }), W, H, false, th).left.active).toBe(false);
  });

  test('雙手交叉：還是同一隻手（用標籤分，不是畫面的左右）；看不到的手、沒有人', () => {
    const crossed = poseHands(person({ lw: [150, 120], rw: [330, 120] }), W, H, false, th);
    expect(crossed.left.x).toBe(150);
    expect(crossed.right.x).toBe(330);
    expect(crossed.screenRight).toBe(crossed.left); // 畫面的左右用肩膀分
    const hidden = poseHands(person({ hide: [15, 17, 19] }), W, H, false, th);
    expect(hidden.left.found).toBe(false);
    expect(hidden.right.found).toBe(true);
    // 看不到耳朵：臉寬用肩寬的 0.45
    expect(poseHands(person({ hide: [7, 8] }), W, H, false, th).faceW).toBeCloseTo(160 * 0.45);
    expect(poseHands(null, W, H, false, th).left.found).toBe(false);
  });

  test('範例影片的骨架：標籤左在畫面右邊（鏡像時也是）；舉左手時玩家的左手舉起', () => {
    for (const mirror of [false, true]) {
      const lm = sampleLandmarks(5, W, H, mirror);
      expect(lm[11].x).toBeGreaterThan(lm[12].x);
      expect(lm[7].x).toBeGreaterThan(lm[8].x);
      const h = poseHands(lm, W, H, mirror, th);
      expect(h.left).toMatchObject({ found: true, active: true });
      expect(h.right.active).toBe(false);
    }
    // 空位：人在畫面外
    expect(sampleLandmarks(0.5, W, H, false).every((p) => p.v === 0)).toBe(true);
  });

  describe('範例影片整段（detector: model，用腳本的骨架，不載入模型）', () => {
    let r: {
      cam: CamKit;
      statuses: string[];
      events: string[];
      sources: Set<string>;
      claps: number[];
      skeleton: number;
      plugins: PluginManager;
    };
    beforeAll(async () => {
      const { cam, frames, plugins, input: inp } = await install({ source: 'sample', detector: 'model' });
      const statuses: string[] = [];
      const events: string[] = [];
      const sources = new Set<string>();
      const claps: number[] = [];
      let skeleton = 0;
      expect([cam.detector, cam.status, cam.countdown]).toEqual(['model', 'waiting', 0]);
      cam.on('status', (e) => statuses.push(e.status));
      cam.on('pose', (e) => events.push(e.pose));
      cam.on('gesture', (e) => events.push(`gesture:${e.gesture}`));
      cam.on('button', (e) => events.push(`button:${e.id}`));
      frames(33 * 30, () => {
        for (const h of [cam.hand, cam.hands.left, cam.hands.right]) if (h.found) sources.add(h.source);
        if (inp.wasPressed('Cam:clap')) claps.push(cam.time);
        if (Math.abs(cam.time - 6) < 0.02) {
          // 舉雙手時的偵錯圖層：畫出骨架的線
          let lines = 0;
          const ctx = new Proxy({} as Record<string, unknown>, {
            get: (_t, k) => (k === 'lineTo' ? () => lines++ : k === 'measureText' ? () => ({ width: 0 }) : () => {}),
            set: () => true,
          });
          cam.drawDebug(ctx as unknown as DebugCanvas, 480, 360, ['skeleton']);
          skeleton = lines;
        }
      });
      r = { cam, statuses, events, sources, claps, skeleton, plugins };
    }, 120_000);

    test('不學背景：一開始就是「沒有人」，坐進來後校正、辨識，離開後回到沒有人', () => {
      expect(r.statuses).toEqual(['calibrating', 'tracking', 'waiting']);
      expect(r.cam.lighting.changed).toBe(false);
    });

    test('姿勢、手勢、按鈕和 classic 一樣', () => {
      const order = (...names: string[]) => {
        let at = -1;
        for (const n of names) {
          at = r.events.indexOf(n, at + 1);
          expect(at, n).toBeGreaterThanOrEqual(0);
        }
      };
      order('raiseLeft', 'raiseBoth', 'leanLeft', 'leanRight', 'duck', 'armsOpen');
      order('button:sample:waveLeft', 'gesture:wave', 'button:sample:waveRight', 'gesture:swipeRight');
      order('button:sample:start', 'button:sample:next', 'button:sample:bubbleLeft', 'button:sample:bubbleRight');
      expect(r.events.filter((e) => e === 'gesture:clap')).toHaveLength(3);
      expect(r.claps).toHaveLength(3);
    });

    test('手來自身體關鍵點；偵錯圖層畫骨架', () => {
      expect([...r.sources]).toEqual(['pose']);
      expect(r.skeleton).toBe(7);
    });

    test('relearn()：沒有背景要學，不倒數；setDetector 換回 classic 重新學背景', async () => {
      r.cam.relearn();
      expect([r.cam.status, r.cam.countdown]).toEqual(['waiting', 0]);
      await r.cam.setDetector('classic');
      expect([r.cam.detector, r.cam.status]).toEqual(['classic', 'learning']);
      r.plugins.uninstall('camkit');
    });
  });

  test('提示：載入模型時', () => {
    expect(
      promptFor({
        status: 'starting',
        error: null,
        top: null,
        baselineTop: null,
        lightChanged: false,
        loadingModel: true,
      }),
    ).toBe(PROMPTS.loadingModel);
  });
});

describe('範例影片整段（套件安裝、sample 來源）', () => {
  let run: Run;
  beforeAll(async () => {
    const { cam, frames, input: inp, plugins, ecs } = await install({ source: 'sample' });
    const r: Run = {
      cam,
      poses: [],
      gestures: [],
      buttons: [],
      statuses: [],
      calibratedAt: -1,
      duckDown: [],
      wavePressed: [],
      clapPressed: [],
      startPressed: [],
      prompts: new Set(),
      hands: [],
      plugins,
      ecs,
    };
    cam.on('pose', (e) => r.poses.push({ t: cam.time, pose: e.pose }));
    cam.on('gesture', (e) => r.gestures.push({ t: cam.time, gesture: e.gesture }));
    cam.on('button', (e) => r.buttons.push({ t: cam.time, id: e.id }));
    cam.on('status', (e) => r.statuses.push(e.status));
    cam.on('calibrated', () => (r.calibratedAt = cam.time));
    cam.on('prompt', (e) => r.prompts.add(e.prompt));
    // 範例影片的按鈕（sampleButtons，預設有）：動作感應按鈕（kinect-gesture-half 第 5 步）、停留按鈕（第 6 步）、跟著玩家的泡泡
    expect(cam.buttons.map((b) => b.id)).toEqual([
      'sample:waveLeft',
      'sample:waveRight',
      'sample:start',
      'sample:next',
      'sample:bubbleLeft',
      'sample:bubbleRight',
    ]);
    // 畫面左邊的停留按鈕：舉雙手時畫面左側那隻手（不是游標）停在這裡
    cam.addButton({ id: 'leftDwell', x: 0.3375, y: 0.133, radius: 0.06, trigger: 'dwell', dwell: 0.6 });
    inp.actions.bind('duck', ['ArrowDown', 'Cam:duck']);
    inp.actions.bind('start', ['Enter', 'Cam:button:sample:start']);
    frames(33 * 30, () => {
      if (inp.actions.isDown('duck')) r.duckDown.push(cam.time);
      if (inp.wasPressed('Cam:wave')) r.wavePressed.push(cam.time);
      if (inp.wasPressed('Cam:clap')) r.clapPressed.push(cam.time);
      if (inp.actions.wasPressed('start')) r.startPressed.push(cam.time);
      r.hands.push({ t: cam.time, left: { ...cam.hands.left }, right: { ...cam.hands.right } });
    });
    run = r;
  }, 120_000);

  test('狀態：學背景（安裝後）→ 沒有人 → 校正 → 辨識 → 人離開後回到沒有人', () => {
    expect(run.statuses).toEqual(['waiting', 'calibrating', 'tracking', 'waiting']);
    expect(run.calibratedAt).toBeGreaterThan(2.5);
    expect(run.calibratedAt).toBeLessThan(3.2);
  });

  test('基準：頭頂、頭的位置、肩寬（和 kinect-gesture-half 一樣：頭頂 97、頭 236、肩寬 199 像素）', async () => {
    // 整段跑完人已經離開，基準清掉了：重新跑到校正
    // 和 kinect-gesture-half 比：用影片本身的座標（不鏡像）
    const { cam, frames, plugins } = await install({ source: 'sample', mirror: false });
    frames(105);
    const b = cam.baseline!;
    // 背景相減改用 RGB（選擇性更新背景要取背景影像，只支援 1、3 個通道）後差 1 像素
    expect(Math.abs(b.top * 360 - 97)).toBeLessThanOrEqual(1);
    expect(b.headX * 480).toBeCloseTo(236, 0);
    expect(b.width * 480).toBeCloseTo(199, 0);
    expect(cam.body?.seated).toBe(true);
    expect(cam.anchor('aboveRight')!.x * 480).toBeCloseTo(385, 0);
    plugins.uninstall('camkit');
  }, 60_000);

  test('姿勢依序：坐好 → 舉左手 → 舉雙手 → 向左傾 → 向右傾 → 低頭閃躲 → 張開雙臂', () => {
    const order = run.poses.filter((p) => p.pose !== 'neutral' && p.t < 12.5).map((p) => p.pose);
    expect(order).toEqual(['raiseLeft', 'raiseBoth', 'leanLeft', 'leanRight', 'duck', 'armsOpen']);
    expect(run.poses[0].pose).toBe('neutral');
    // 每個姿勢都在範例影片的那一段裡
    const at = (pose: CamPose) => run.poses.find((p) => p.pose === pose)!.t;
    expect(sampleLabelAt(at('raiseLeft'))).toBe('舉左手');
    expect(sampleLabelAt(at('raiseBoth'))).toBe('舉雙手');
    expect(sampleLabelAt(at('leanLeft'))).toBe('向左傾');
    expect(sampleLabelAt(at('leanRight'))).toBe('向右傾');
    expect(sampleLabelAt(at('duck'))).toBe('低頭閃躲');
    expect(sampleLabelAt(at('armsOpen'))).toBe('張開雙臂');
    expect(run.poses.at(-1)!.pose).toBe('none');
  });

  test('手勢：只有 13.7、16.3 秒的揮手與 17.8 秒的向右滑動（坐進來、傾斜、離開都不算滑動），低頭時有 duck', () => {
    const moves = run.gestures.filter(
      (g) => g.gesture !== 'duck' && g.gesture !== 'clap' && !RAISE_MOMENTS.has(g.gesture),
    );
    expect(moves.map((g) => g.gesture)).toEqual(['wave', 'wave', 'swipeRight']);
    expect(moves[0].t).toBeCloseTo(13.7, 0);
    expect(moves[1].t).toBeCloseTo(16.3, 0);
    expect(moves[2].t).toBeCloseTo(17.8, 0);
    const duck = run.gestures.find((g) => g.gesture === 'duck')!;
    expect(sampleLabelAt(duck.t)).toBe('低頭閃躲');
  });

  test('動作感應按鈕：左上 13.0 秒、右上 15.6 秒第一次觸發（範例影片預設鏡像）；舉手經過不會觸發', () => {
    const first = (id: string) => run.buttons.find((b) => b.id === id)!.t;
    expect(first('sample:waveLeft')).toBeCloseTo(13.0, 1);
    expect(first('sample:waveRight')).toBeCloseTo(15.6, 1);
    expect(run.buttons.filter((b) => b.id.startsWith('sample:wave') && b.t < 12.6)).toEqual([]);
  });

  test('停留按鈕：「開始」20.1 秒、「下一頁」22.2 秒，各觸發一次', () => {
    const of = (id: string) => run.buttons.filter((b) => b.id === id).map((b) => b.t);
    expect(of('sample:start')).toHaveLength(1);
    expect(of('sample:start')[0]).toBeCloseTo(20.1, 1);
    expect(of('sample:next')).toHaveLength(1);
    expect(of('sample:next')[0]).toBeCloseTo(22.2, 1);
  });

  test('停留按鈕：任何一隻舉起的手都按得到（畫面左邊的按鈕，用畫面左側的手：範例影片預設鏡像，是舉起來的左手）', () => {
    const at = run.buttons.filter((b) => b.id === 'leftDwell').map((b) => sampleLabelAt(b.t));
    expect(at).toEqual(['舉左手']);
  });

  test('anchor 的泡泡：碰泡泡那一段舉手碰到', () => {
    const at = (id: string) => run.buttons.filter((b) => b.id === id).map((b) => sampleLabelAt(b.t));
    expect(at('sample:bubbleRight')).toContain('碰泡泡');
    expect(at('sample:bubbleLeft')).toContain('碰泡泡');
    // 範例影片的按鈕只在用到的那一段出現：揮手經過泡泡的位置不會碰破它
    expect(new Set([...at('sample:bubbleRight'), ...at('sample:bubbleLeft')])).toEqual(new Set(['碰泡泡']));
    const waves = run.buttons.filter((b) => b.id.startsWith('sample:wave')).map((b) => sampleLabelAt(b.t));
    expect(new Set(waves)).toEqual(new Set(['在右上按鈕揮手', '在左上按鈕揮手']));
  });

  test("ActionMap：'Cam:duck' 在低頭時按著、'Cam:wave' 揮手那一幀、'Cam:button:start' 停留觸發那一幀", () => {
    expect(run.duckDown.length).toBeGreaterThan(10);
    // 坐著的那一段只有低頭時按著（起身離開時頭也會往下，那一段不看）
    expect(run.duckDown.filter((t) => t < 27).every((t) => sampleLabelAt(t) === '低頭閃躲')).toBe(true);
    expect(run.wavePressed.map((t) => Math.round(t * 10) / 10)).toEqual(
      run.gestures.filter((g) => g.gesture === 'wave').map((g) => Math.round(g.t * 10) / 10),
    );
    expect(run.startPressed).toHaveLength(1);
  });

  test('左右手：舉左手時左手在頭頂上（範例影片預設鏡像：在畫面左邊）、右手放下；舉雙手時兩隻都舉起', () => {
    // 每一段的中間（開頭、結尾手還在移動）
    const at = (from: number, to: number) => run.hands.filter((h) => h.t >= from && h.t < to);
    const head = run.cam.baseline?.headX ?? 244 / 480;
    expect(at(4.8, 5.2).length).toBeGreaterThan(8);
    for (const h of at(4.8, 5.2)) {
      expect(h.left.found && h.left.active).toBe(true);
      expect(h.left.x).toBeLessThan(head);
      expect(h.right.active).toBe(false);
    }
    // 坐好、手放在桌上：兩隻手都沒有舉起（脖子不算手）
    for (const h of at(3.2, 3.9)) expect(h.left.active || h.right.active).toBe(false);
    for (const h of at(6.3, 6.9)) {
      expect(h.left.active && h.right.active).toBe(true);
      expect(h.left.x).toBeLessThan(head);
      expect(h.right.x).toBeGreaterThan(head);
    }
  });

  test('舉手的那一刻（raiseLeft、raiseRight、raiseBoth 手勢）：姿勢從沒舉手變成舉手、或從舉一隻變成舉雙手；張開雙臂放下來不算', () => {
    const raised = (p: string) => RAISE_MOMENTS.has(p) || p === 'armsOpen';
    const expected: { t: number; gesture: string }[] = [];
    run.poses.forEach((p, i) => {
      const prev = i ? run.poses[i - 1].pose : 'none';
      if (
        p.pose === 'raiseBoth'
          ? prev !== 'raiseBoth' && prev !== 'armsOpen'
          : RAISE_MOMENTS.has(p.pose) && !raised(prev)
      )
        expected.push({ t: p.t, gesture: p.pose });
    });
    const moments = run.gestures.filter((g) => RAISE_MOMENTS.has(g.gesture));
    expect(moments).toEqual(expected);
    expect(moments.map((g) => g.gesture).slice(0, 3)).toEqual(['raiseLeft', 'raiseBoth', 'raiseRight']);
    // 12.9 秒張開雙臂後放下右手揮手：不算
    expect(moments.some((g) => g.t > 12.5 && g.t < 13.5)).toBe(false);
  });

  test("拍手：範例影片拍三下，各算一次（27.75、28.35、28.95 秒拍到），其他時候沒有；'Cam:clap' 那一幀按下", () => {
    const claps = run.gestures.filter((g) => g.gesture === 'clap').map((g) => g.t);
    expect(claps).toHaveLength(3);
    for (const [i, t] of [27.75, 28.35, 28.95].entries()) expect(Math.abs(claps[i] - t)).toBeLessThan(0.15);
    expect(claps.every((t) => sampleLabelAt(t) === '拍手三下')).toBe(true);
    expect(run.clapPressed.map((t) => Math.round(t * 100))).toEqual(claps.map((t) => Math.round(t * 100)));
  });

  test('提示：請坐到中間、請坐好不動，辨識中沒有提示', () => {
    expect([...run.prompts]).toEqual([PROMPTS.waiting, PROMPTS.calibrating, null]);
  });

  test('移除套件：關掉來源、釋放 Mat、拿掉資源與 Cam 裝置', async () => {
    const { cam, ecs, plugins } = run;
    const inp = ecs.world.getResource(InputKey)!;
    expect(inp.device('Cam')).toBeDefined();
    plugins.uninstall('camkit');
    expect(ecs.world.getResource(CamKitKey)).toBeUndefined();
    expect(inp.device('Cam')).toBeUndefined();
    expect(cam.status).toBe('idle');
    expect(cam.video).toBeNull();
    expect((cam as CamKitImpl).processSize).toEqual({ width: 0, height: 0 });
  });
});

describe('提示', () => {
  const state = (o: Partial<Parameters<typeof promptFor>[0]>) =>
    promptFor({ status: 'tracking', error: null, top: 0.3, baselineTop: 0.3, lightChanged: false, ...o });
  test('各種狀態的提示', () => {
    expect(state({ status: 'idle' })).toBeNull();
    expect(state({ status: 'starting' })).toBe('正在開啟攝影機…');
    expect(state({ status: 'learning' })).toBe('請離開座位，正在學習背景');
    expect(state({ status: 'waiting', top: null })).toBe('請坐到畫面中間');
    expect(state({ status: 'calibrating' })).toBe('請坐好不動');
    expect(state({ status: 'tracking' })).toBeNull();
    expect(state({ status: 'error', error: '找不到攝影機' })).toBe('找不到攝影機');
  });

  test('頭頂太靠近畫面上緣：太近了；剪影突然大於畫面 60%：光線改變了', () => {
    expect(state({ status: 'calibrating', top: 0.03 })).toBe('太近了，請往後坐');
    expect(state({ baselineTop: 0.05 })).toBe('太近了，請往後坐');
    expect(state({ lightChanged: true })).toBe('光線改變了，要重新學背景嗎？');
    expect(state({ status: 'learning', lightChanged: true })).toBe('請離開座位，正在學習背景');
    expect(state({ lightChanged: true, autoRelearn: true })).toBe('光線改變了，馬上重新學背景');
  });

  test('光線大變化持續 lightTime 秒：自動重新學背景（relearn 事件 reason: light）；autoRelearn: false 時只提示', async () => {
    for (const auto of [true, false]) {
      const { cam, frames, plugins } = await install({ source: 'sample', autoRelearn: auto });
      const impl = cam as CamKitImpl;
      frames(30 * 6); // 坐好、開始追蹤
      expect(cam.status).toBe('tracking');
      expect(cam.lighting).toEqual({ exposureLocked: false, gain: 1, changed: false });
      const events: string[] = [];
      cam.on('relearn', (e) => events.push(e.reason));
      // 剪影突然佔畫面 80%（開燈）
      const vision = (impl as unknown as { vision: { take: () => { silArea: number } | null } }).vision;
      const take = vision.take.bind(vision);
      vision.take = () => {
        const v = take();
        return v && { ...v, silArea: 0.8 };
      };
      frames(30);
      expect(cam.lighting.changed).toBe(true);
      expect(cam.prompt).toBe(auto ? PROMPTS.lightAuto : PROMPTS.light);
      frames(40);
      if (auto) {
        expect(events).toEqual(['light']);
        expect(cam.status).toBe('learning'); // 範例影片不倒數，直接學
      } else {
        expect(events).toEqual([]);
        expect(cam.prompt).toBe(PROMPTS.light);
      }
      cam.relearn();
      expect(events.at(-1)).toBe('manual');
      plugins.uninstall('camkit');
    }
  });
});

describe('鏡像、狀態控制', () => {
  test('mirror: true：畫面左右翻轉，座標跟著翻；鏡像時畫面左邊是左手，所以仍然是 raiseLeft', async () => {
    const { cam, frames, plugins } = await install({ source: 'sample', mirror: true });
    const poses: CamPose[] = [];
    cam.on('pose', (e) => poses.push(e.pose));
    frames(30 * 5.3);
    expect(cam.mirror).toBe(true);
    expect(poses).toContain('raiseLeft');
    expect(poses).not.toContain('raiseRight');
    expect(cam.body!.sideTop.left).toBeLessThan(cam.body!.top); // 舉起的手在畫面左邊
    expect(cam.baseline!.headX).toBeCloseTo(1 - 236 / 480, 1);
    plugins.uninstall('camkit');
  }, 60_000);

  test('relearn、recalibrate、stop／start、setSource；處理次數依 rate', async () => {
    const { cam, frames, plugins } = await install({ source: 'sample', rate: 15 });
    const before = cam.time;
    frames(30);
    // rate 15：30 幀處理 15 次，範例影片前進 15 × (1/15) 秒
    expect(cam.time - before).toBeCloseTo(14 / 15, 2);
    frames(30 * 3);
    expect(cam.status).toBe('tracking');
    cam.recalibrate();
    expect([cam.status, cam.baseline, cam.pose]).toEqual(['calibrating', null, 'none']);
    cam.relearn();
    expect(cam.status).toBe('learning');
    cam.stop();
    expect(cam.status).toBe('idle');
    await cam.start();
    expect(cam.status).toBe('learning');
    await cam.setSource('sample');
    expect(cam.status).toBe('learning');
    plugins.uninstall('camkit');
  }, 60_000);

  test('範例影片的按鈕：預設鏡像（座標左右對調）、mirror: false 時照影片本身、換成攝影機時拿掉、sampleButtons: false 時沒有', async () => {
    const plain = await install({ source: 'sample', mirror: false, autoStart: false });
    expect(plain.cam.button('sample:start')!.x).toBeCloseTo(370 / 480, 5);
    plain.plugins.uninstall('camkit');
    const mirrored = await install({ source: 'sample', autoStart: false });
    expect(mirrored.cam.mirror).toBe(true);
    const start = mirrored.cam.button('sample:start')!;
    expect(start.def.label).toBe('開始');
    expect(start.active).toBe(false); // 影片還沒到「開始」那一段
    expect(start.x).toBeCloseTo(1 - 370 / 480, 5);
    // waveLeft 在鏡像後的左上
    expect(mirrored.cam.button('sample:waveLeft')!.x).toBeCloseTo(1 - 404 / 480, 5);
    await mirrored.cam.setSource('camera');
    expect(mirrored.cam.buttons.filter((b) => b.id.startsWith('sample:'))).toEqual([]);
    mirrored.plugins.uninstall('camkit');

    const off = await install({ source: 'sample', sampleButtons: false, autoStart: false });
    expect(off.cam.buttons).toEqual([]);
    off.plugins.uninstall('camkit');
  });

  test('學背景前倒數（learnDelay、relearn(秒)）：倒數時不處理畫面，提示每秒更新；範例影片預設不倒數', async () => {
    const { cam, frames, plugins } = await install({ source: 'sample', learnDelay: 2 });
    expect([cam.status, cam.countdown, cam.prompt]).toEqual(['learning', 2, PROMPTS.countdown(2)]);
    const prompts: (string | null)[] = [];
    cam.on('prompt', (e) => prompts.push(e.prompt));
    frames(45); // 1.5 秒
    expect(cam.countdown).toBeGreaterThan(0.4);
    expect(cam.countdown).toBeLessThan(0.6);
    expect(cam.prompt).toBe(PROMPTS.countdown(1));
    expect(cam.time).toBe(0); // 還沒處理任何一格
    frames(30);
    expect(cam.countdown).toBe(0);
    expect(cam.prompt).toBe(PROMPTS.learning);
    expect(cam.time).toBeGreaterThan(0);
    expect(prompts).toEqual([PROMPTS.countdown(1), PROMPTS.learning]);
    cam.relearn(1);
    expect([cam.status, cam.countdown, cam.prompt]).toEqual(['learning', 1, PROMPTS.countdown(1)]);
    cam.relearn(0);
    expect([cam.countdown, cam.prompt]).toEqual([0, PROMPTS.learning]);
    plugins.uninstall('camkit');

    const sample = await install({ source: 'sample' });
    expect(sample.cam.countdown).toBe(0);
    sample.cam.relearn();
    expect(sample.cam.countdown).toBe(0);
    sample.plugins.uninstall('camkit');
  });

  test("沒有攝影機（node）：status 'error'、提示是錯誤說明", async () => {
    const { cam, plugins } = await install({ source: 'camera' });
    expect(cam.status).toBe('error');
    expect(cam.error).toMatch(/攝影機/);
    expect(cam.prompt).toBe(cam.error);
    plugins.uninstall('camkit');
  });

  test('autoStart: false 時不開始；prompts: false 時沒有提示', async () => {
    const { cam, frames, plugins } = await install({ source: 'sample', autoStart: false, prompts: false });
    expect(cam.status).toBe('idle');
    await cam.start();
    frames(5);
    expect([cam.status, cam.prompt]).toEqual(['learning', null]);
    plugins.uninstall('camkit');
  });

  test('只裝 camkit：opencv.js 由套件自己載入，不會另外放出 OpenCVKey（要用 cv 時另外安裝 opencv 套件）', async () => {
    const ecs = new EcsPlugin();
    const engine = new Engine({ scheduler: fakeScheduler().scheduler, pauseOnHidden: false }).use(ecs);
    const plugins = new PluginManager(engine, { api: {} });
    await plugins.install(camkit, { source: 'sample', autoStart: false });
    expect(ecs.world.getResource(CamKitKey)).toBeDefined();
    expect(ecs.world.getResource(OpenCVKey)).toBeUndefined();
    expect(plugins.has('opencv')).toBe(false);
    plugins.uninstall('camkit');
  });

  test('公開的 API 沒有 opencv', () => {
    expect(Object.keys(camkitModule).sort()).toEqual(['CAM_DEFAULT_THRESHOLDS', 'CamKitKey', 'default']);
    expect(camkit.requires).not.toContain('opencv');
  });
});

// ───────── 介面元件 ─────────

describe('介面座標 ↔ 攝影機座標', () => {
  test('cover 鋪滿並裁切、contain 完整顯示並留邊', () => {
    const box = { x: 0, y: 0, width: 800, height: 400 };
    expect(fitRect(box, 4 / 3, 'cover')).toEqual({ x: 0, y: -100, width: 800, height: 600 });
    const c = fitRect(box, 4 / 3, 'contain');
    expect(c.x).toBeCloseTo(400 - 800 / 3);
    expect([c.y, c.height]).toEqual([0, 400]);
    expect(c.width).toBeCloseTo(1600 / 3);
    const r = fitRect(box, 4 / 3, 'cover');
    expect(camToUI(r, 0.5, 0.5)).toEqual({ x: 400, y: 200 });
    expect(uiToCam(r, 400, 0)).toEqual({ x: 0.5, y: 1 / 6 });
  });

  test('fill 拉伸鋪滿整個框（不裁切、不留邊）；介面檔的 fit 不認得時當作 contain', () => {
    const box = { x: 10, y: 20, width: 800, height: 400 };
    const f = fitRect(box, 4 / 3, 'fill');
    expect(f).toEqual(box);
    expect(camToUI(f, 0, 1)).toEqual({ x: 10, y: 420 });
    expect(uiToCam(f, 810, 220)).toEqual({ x: 1, y: 0.5 });
    expect(parseFit('fill')).toBe('fill');
    expect(parseFit('cover')).toBe('cover');
    expect(parseFit('stretch')).toBe('contain');
    expect(parseFit(undefined)).toBe('contain');
  });
});

describe('<UICamView>、<UICamButton>', () => {
  let plugins: PluginManager | null = null;
  afterEach(() => {
    plugins?.uninstall('camkit');
    plugins = null;
  });

  async function setup(xml: string, frameCount = 0) {
    const env = await install({ source: 'sample' }, true);
    plugins = env.plugins;
    env.frames(frameCount);
    const presses: string[] = [];
    const ui = await UI2D.create({
      container: null,
      width: 800,
      height: 600,
      measure: measure.fixed(0.5),
      autoTick: false,
      handlers: { started: () => presses.push('handler') },
    });
    ui.loadString(xml);
    return { ...env, ui, presses };
  }

  test('照排版放的按鈕：位置換算成攝影機座標，大小跟著元件', async () => {
    const { cam, ui } = await setup(
      `<UI><UICamView id="view"/><UICamButton id="next" position="absolute" top="40" right="40" width="120" height="90" label="下一頁" trigger="wave"/></UI>`,
    );
    ui.tick(0.016);
    const b = cam.button('next')!;
    expect(b.trigger).toBe('wave');
    expect(b.x).toBeCloseTo(700 / 800);
    expect(b.y).toBeCloseTo(85 / 600);
    expect(b.def.width).toBeCloseTo(120 / 800);
    expect(b.def.height).toBeCloseTo(90 / 600);
    expect(ui.get('view')).toBeInstanceOf(ui2d.UICanvas);
  }, 30_000);

  test('anchor 的按鈕：校正前不顯示，校正後跟著玩家擺放', async () => {
    const env = await setup(
      `<UI><UICamButton id="start" anchor="aboveRight" width="80" height="60" label="開始"/></UI>`,
    );
    const el = env.ui.require<UICamButton>('start');
    env.ui.tick(0.016);
    expect(el.visible).toBe(false);
    expect(el.camButton.active).toBe(false);
    env.frames(105);
    env.ui.tick(0.016);
    expect(el.visible).toBe(true);
    // 沒有 <UICamView>：攝影機畫面鋪滿 800×600（4:3 剛好）；範例影片預設鏡像（頭在 244），aboveRight 在 (393, 47)/(480, 360)
    expect(Number(el.get('left')) + 40).toBeCloseTo((393 / 480) * 800, -1);
    expect(Number(el.get('top')) + 30).toBeCloseTo((47 / 360) * 600, -1);
    expect(el.camButton.trigger).toBe('dwell');
  }, 60_000);

  test('滑鼠也能按：press 事件（onPress）、cam 的 button 事件、Cam:button:<id>', async () => {
    const env = await setup(
      `<UI><UICamButton id="go" position="absolute" left="100" top="100" width="100" height="60" label="開始" onPress="started"/></UI>`,
    );
    env.ui.tick(0.016);
    const fromCam: string[] = [];
    env.cam.on('button', (e) => fromCam.push(e.id));
    env.ui.handlePointer('down', 150, 130);
    env.ui.handlePointer('up', 150, 130);
    expect(env.presses).toEqual(['handler']);
    expect(fromCam).toEqual(['go']);
    env.frames(1);
    expect(env.input.wasPressed('Cam:button:go')).toBe(true);
    // 冷卻中再按不觸發
    env.ui.handlePointer('down', 150, 130);
    env.ui.handlePointer('up', 150, 130);
    expect(env.presses).toEqual(['handler']);
  }, 30_000);

  test('移除元件時拿掉虛擬按鈕；移除套件後不能再用 <UICamView>', async () => {
    const env = await setup(`<UI><UICamButton id="x" label="X"/></UI>`);
    expect(env.cam.button('x')).toBeDefined();
    env.ui.require('x').destroy();
    expect(env.cam.button('x')).toBeUndefined();
    env.plugins.uninstall('camkit');
    plugins = null;
    const ui = await UI2D.create({
      container: null,
      width: 100,
      height: 100,
      measure: measure.fixed(0.5),
      autoTick: false,
    });
    expect(() => ui.loadString('<UI><UICamView/></UI>')).toThrow(/不認識的元件 <UICamView>/);
  }, 30_000);
});
