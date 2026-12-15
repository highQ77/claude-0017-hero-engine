import { describe, expect, test } from 'vitest';
import { Walker } from '../src/editors/terrain-editor/playtest';

const idle = { forward: 0, right: 0, jump: false, run: false, yaw: 0 };
const inside = (x: number, z: number) => Math.abs(x) < 50 && Math.abs(z) < 50;
const run = (w: Walker, input: Partial<typeof idle>, seconds: number) => {
  for (let t = 0; t < seconds; t += 1 / 60) w.step({ ...idle, ...input }, 1 / 60);
};

describe('試玩的角色', () => {
  test('平地上往前走（yaw 0 時往 -z）、站在地面上', () => {
    const w = new Walker(() => 2, 0, 0, { inside });
    run(w, { forward: 1 }, 1);
    expect(w.z).toBeCloseTo(-4, 1);
    expect(w.y).toBeCloseTo(2, 5);
    expect(w.grounded).toBe(true);
  });

  test('太陡的牆走不上去，緩坡可以', () => {
    // x > 5 是 60° 的牆；z < 0 是 20° 的坡
    const ground = (x: number, z: number) =>
      (x > 5 ? (x - 5) * Math.tan(Math.PI / 3) : 0) + Math.max(0, -z) * Math.tan(Math.PI / 9);
    const w = new Walker(ground, 0, 0, { inside, maxSlope: 40 });
    run(w, { right: 1 }, 3);
    expect(w.x).toBeLessThan(5.2);
    const w2 = new Walker(ground, 0, 0, { inside, maxSlope: 40 });
    run(w2, { forward: 1 }, 2);
    expect(w2.z).toBeLessThan(-6);
    expect(w2.y).toBeGreaterThan(2);
  });

  test('跳起來會落回地面；出不了地圖', () => {
    const w = new Walker(() => 0, 0, 48, { inside });
    w.step({ ...idle, jump: true }, 1 / 60);
    run(w, {}, 0.2);
    expect(w.y).toBeGreaterThan(0.5);
    run(w, {}, 1);
    expect(w.y).toBeCloseTo(0, 5);
    run(w, { forward: -1 }, 2);
    expect(w.z).toBeLessThan(50);
  });

  test('掉進洞裡回到起點；深水裡浮在水面', () => {
    const hole = new Walker((x) => (x > 2 && x < 6 ? Number.NaN : 0), 0, 0, { inside });
    run(hole, { right: 1 }, 1);
    expect(hole.y).toBeLessThan(-0.5);
    run(hole, {}, 5);
    expect(Math.abs(hole.x)).toBeLessThan(3);
    const swim = new Walker(() => -10, 0, 0, { inside, water: 0 });
    run(swim, { forward: 1 }, 1);
    expect(swim.swimming).toBe(true);
    expect(swim.y).toBeCloseTo(-1.2, 5);
    expect(swim.z).toBeGreaterThan(-3); // 游得比走得慢
  });
});
