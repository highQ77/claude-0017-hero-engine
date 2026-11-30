/**
 * 介面動畫：視窗、開始選單的開關。
 * 動畫的元件都是分層繪製（layer="true"）：只改透明度（alpha）、縮放（scale）、位移（offsetX/Y），
 * 由 GPU 移動貼圖，不用重畫介面（Safari 也順）。
 */
import type { UIElement } from '@engine/ui2d';
import { ui } from './engine';

/** 動畫的一個狀態 */
export interface Pose {
  /** 透明度（0～1） */
  alpha?: number;
  /** 縮放（以元件中心為準） */
  scale?: number;
  /** 水平位移（像素） */
  x?: number;
  /** 垂直位移（像素） */
  y?: number;
}

/** 緩動：先快後慢 */
export const easeOut = (k: number): number => 1 - (1 - k) ** 3;
/** 緩動：先慢後快 */
export const easeIn = (k: number): number => k * k * k;
/** 緩動：先快後慢，最後稍微超過一點再回來（彈出） */
export const easeOutBack = (k: number): number => {
  const c = 1.4;
  return 1 + (c + 1) * (k - 1) ** 3 + c * (k - 1) ** 2;
};

const running = new WeakMap<UIElement, { frame: number; done: () => void }>();

/** 減少動態效果（設定、或系統的「減少動態效果」）：動畫直接跳到結束 */
let reduced = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * 開關「減少動態效果」
 * @param on 開啟時動畫直接跳到結束
 */
export function setReducedMotion(on: boolean): void {
  reduced = on;
}

/** 目前的狀態 */
export function poseOf(el: UIElement): Required<Pose> {
  return { alpha: el.alpha, scale: el.scale, x: el.offsetX, y: el.offsetY };
}

/**
 * 立刻設定狀態
 * @param el 元件
 * @param pose 狀態
 */
export function setPose(el: UIElement, pose: Pose): void {
  if (pose.alpha !== undefined) el.alpha = pose.alpha;
  if (pose.scale !== undefined) el.scale = pose.scale;
  if (pose.x !== undefined) el.offsetX = pose.x;
  if (pose.y !== undefined) el.offsetY = pose.y;
  ui.moved(el);
}

/**
 * 從目前的狀態動畫到 to（同一個元件的上一個動畫會被取消）
 * @param el 元件
 * @param to 目標狀態
 * @param ms 時間（毫秒）
 * @param ease 緩動
 * @returns 動畫結束時完成（被取消時也完成）
 */
export function animate(el: UIElement, to: Pose, ms: number, ease = easeOut): Promise<void> {
  const from = poseOf(el);
  const target = { ...from, ...to };
  const prev = running.get(el);
  if (prev) {
    cancelAnimationFrame(prev.frame);
    prev.done();
  }
  if (reduced) {
    setPose(el, target);
    return Promise.resolve();
  }
  return new Promise((done) => {
    const start = performance.now();
    const entry = { frame: 0, done };
    running.set(el, entry);
    const step = (now: number) => {
      if (el.isDestroyed) {
        running.delete(el);
        done();
        return;
      }
      const k = Math.min(1, (now - start) / ms);
      const e = ease(k);
      setPose(el, {
        alpha: from.alpha + (target.alpha - from.alpha) * Math.min(1, Math.max(0, e)),
        scale: from.scale + (target.scale - from.scale) * e,
        x: from.x + (target.x - from.x) * e,
        y: from.y + (target.y - from.y) * e,
      });
      if (k < 1) entry.frame = requestAnimationFrame(step);
      else {
        running.delete(el);
        done();
      }
    };
    entry.frame = requestAnimationFrame(step);
  });
}
