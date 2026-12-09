import { describe, expect, it } from 'vitest';
import { HandsOnlyTracker } from '../src/packages/camkit/handsOnly';
import type { PresenceHand } from '../src/packages/camkit/pose';

const UNIT = 30; // 臉寬（像素）

/** 手部模型看到的一隻手（手心在 (x, y)） */
const hand = (x: number, y: number, labelSide: 'left' | 'right' = 'right'): PresenceHand => ({
  wx: x,
  wy: y + 15,
  x,
  y,
  labelSide,
  palm: 20,
});

describe('HandsOnlyTracker（handsOnly：只用手部模型找手）', () => {
  it('一隻手：照標籤；之後橫過畫面中線到另一邊（每格 1 個臉寬）還是同一隻，不停住、不跳到另一邊', () => {
    const t = new HandsOnlyTracker();
    let out = t.push([hand(250, 100, 'right')], 0, UNIT);
    expect(out.right.found).toBe(true);
    expect(out.left.found).toBe(false);
    // 每 0.05 秒（每秒 20 格）往左 30 像素，一路到畫面左邊；標籤中途變成 Left 也一樣
    for (let i = 1; i <= 7; i++) {
      const x = 250 - i * 30;
      out = t.push([hand(x, 100, i > 3 ? 'left' : 'right')], i * 0.05, UNIT);
      expect(out.right.found).toBe(true);
      expect(out.right.x).toBe(x);
      expect(out.left.found).toBe(false);
    }
  });

  it('漏看一兩格：照速度往前推（最多 0.1 秒），超過 0.25 秒就不在', () => {
    const t = new HandsOnlyTracker();
    t.push([hand(200, 100)], 0, UNIT);
    t.push([hand(180, 100)], 0.05, UNIT); // 速度 −400 × 0.6 = −240 像素／秒
    let out = t.push(null, 0.1, UNIT);
    expect(out.right.found).toBe(true);
    expect(out.right.x).toBeCloseTo(180 - 240 * 0.05);
    out = t.push(null, 0.25, UNIT);
    expect(out.right.x).toBeCloseTo(180 - 240 * 0.1); // 最多推 0.1 秒
    expect(t.push(null, 0.31, UNIT).right.found).toBe(false);
  });

  it('兩隻手同時出現：照畫面的左右（標籤不管），之後交叉也照預測的位置延續', () => {
    const t = new HandsOnlyTracker();
    // 標籤都標成 Right：還是畫面左邊的是左手
    let out = t.push([hand(220, 100, 'right'), hand(100, 100, 'right')], 0, UNIT);
    expect(out.left.x).toBe(100);
    expect(out.right.x).toBe(220);
    // 交叉：左手往右、右手往左，每格 30 像素
    for (let i = 1; i <= 6; i++) {
      out = t.push([hand(220 - i * 30, 100), hand(100 + i * 30, 100)], i * 0.05, UNIT);
      expect(out.left.x).toBe(100 + i * 30);
      expect(out.right.x).toBe(220 - i * 30);
    }
  });

  it('一隻手在追蹤時另一隻手在遠處出現：給另一邊', () => {
    const t = new HandsOnlyTracker();
    t.push([hand(250, 100, 'right')], 0, UNIT);
    const out = t.push([hand(40, 100, 'right')], 0.05, UNIT);
    // 離右手預測的位置太遠（超過 4 個臉寬）：是左手剛出現；右手還在（漏看）
    expect(out.left.found).toBe(true);
    expect(out.left.x).toBe(40);
    expect(out.right.found).toBe(true);
    expect(out.right.x).toBe(250);
  });

  it('reset：重新開始', () => {
    const t = new HandsOnlyTracker();
    t.push([hand(250, 100)], 0, UNIT);
    t.reset();
    expect(t.push(null, 0.01, UNIT).right.found).toBe(false);
  });
});
