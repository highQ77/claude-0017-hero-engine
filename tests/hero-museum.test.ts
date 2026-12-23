/// <reference types="vite/client" />
/**
 * 範例專案 hero-museum（螺旋藝廊）：作品清單和 public/works 的檔案一致；每幅畫都掛在樓梯上方、塔裡面，
 * 參觀者走的路線在樓梯上（不在中庭、不撞牆）。
 */
import { describe, expect, test } from 'vitest';
import {
  INNER_R,
  RISE_PER_TURN,
  WALK_R,
  WALL_R,
  WORK_HEIGHT,
  WORK_SIZE,
  stairHeight,
  stepCount,
  topAngle,
  towerHeight,
  workAngle,
  workTitle,
  LABEL_H,
  labelText,
  labelsMesh,
} from '../projects/hero-museum/src/tower';
import { WORKS } from '../projects/hero-museum/src/works';

const files = Object.keys(import.meta.glob('../projects/hero-museum/public/works/*.{png,webp,ktx2}')).map(
  (p) => p.split('/').pop()!,
);

describe('hero-museum', () => {
  test('作品清單和 public/works 的檔案一樣（沒有漏掉、沒有重複、沒有不存在的）', () => {
    expect(new Set(WORKS).size).toBe(WORKS.length);
    expect([...WORKS].sort()).toEqual([...files].sort());
  });

  test('每幅畫都在樓梯上方、天花板下面，上下相鄰的兩圈不會重疊', () => {
    const top = towerHeight(WORKS.length);
    for (let i = 0; i < WORKS.length; i++) {
      const a = workAngle(i);
      expect(a).toBeLessThan(topAngle(WORKS.length));
      const y = stairHeight(a) + WORK_HEIGHT;
      expect(y + WORK_SIZE / 2).toBeLessThan(top);
    }
    // 同一個方向上一圈、下一圈的畫：中間至少留 1 公尺
    expect(RISE_PER_TURN - WORK_SIZE).toBeGreaterThan(1);
    expect(stepCount(WORKS.length)).toBeGreaterThan(0);
  });

  test('參觀者走在樓梯上：離中庭的欄杆、外牆都有距離', () => {
    expect(WALK_R - INNER_R).toBeGreaterThan(1);
    expect(WALL_R - WALK_R).toBeGreaterThan(1.5);
  });

  test('作品名稱：檔名轉成標題', () => {
    expect(workTitle('abstract-ink-flow-005.png')).toBe('Abstract Ink Flow 005');
    expect(workTitle('moon-008.png')).toBe('Moon 008');
    expect(workTitle('moon-008.ktx2')).toBe('Moon 008');
  });

  test('提示卡：編號三位數，卡片底部和畫框底部對齊', () => {
    expect(labelText(0)).toBe('No.001');
    expect(labelText(31)).toBe('No.032');
    const m = labelsMesh(WORKS.length);
    expect(m.vertices.length).toBe(WORKS.length * 6 * 3);
    for (let i = 0; i < WORKS.length; i++) {
      const ys = Array.from({ length: 6 }, (_, k) => m.vertices[(i * 6 + k) * 3 + 1]);
      const frameBottom = stairHeight(workAngle(i)) + WORK_HEIGHT - WORK_SIZE / 2 - 0.04;
      expect(Math.min(...ys)).toBeCloseTo(frameBottom, 6);
      expect(Math.max(...ys)).toBeCloseTo(frameBottom + LABEL_H, 6);
    }
  });
});
