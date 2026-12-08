import { describe, expect, it, test } from 'vitest';
import { HandIdentity, HandStabilizer, type PoseHand } from '../src/packages/camkit/pose';

const hand = (x: number, y: number) => ({ found: true, active: true, x, y });
const lost = { found: false, active: false, x: 0, y: 0 };
const FACE = 40; // 臉寬：兩手相距超過 2.2 × 40 = 88 像素時以標籤為準

describe('HandIdentity（model 模式兩手靠近時不交換左右）', () => {
  it('標籤正常時照標籤', () => {
    const id = new HandIdentity();
    const out = id.push(hand(100, 200), hand(140, 200), FACE);
    expect(out.left.x).toBe(100);
    expect(out.right.x).toBe(140);
  });

  it('兩手靠近、同高時標籤翻了：換回來，而且翻著的那幾格都維持', () => {
    const id = new HandIdentity();
    id.push(hand(100, 200), hand(140, 200), FACE);
    // 模型把標籤對調（左手的點標成右手）
    let out = id.push(hand(142, 201), hand(101, 199), FACE);
    expect(out.left.x).toBe(101);
    expect(out.right.x).toBe(142);
    out = id.push(hand(144, 202), hand(103, 198), FACE);
    expect(out.left.x).toBe(103);
    // 模型的標籤翻回正確：一樣接得上
    out = id.push(hand(105, 198), hand(146, 202), FACE);
    expect(out.left.x).toBe(105);
    expect(out.right.x).toBe(146);
  });

  it('兩手一起移動（沒有翻）時不換', () => {
    const id = new HandIdentity();
    id.push(hand(100, 200), hand(140, 200), FACE);
    const out = id.push(hand(115, 210), hand(155, 210), FACE);
    expect(out.left.x).toBe(115);
  });

  it('兩手分開時以標籤為準（就算之前換過）', () => {
    const id = new HandIdentity();
    id.push(hand(100, 200), hand(140, 200), FACE);
    id.push(hand(142, 200), hand(100, 200), FACE); // 換回來
    const out = id.push(hand(60, 200), hand(200, 200), FACE); // 相距 140 > 88
    expect(out.left.x).toBe(60);
    expect(out.right.x).toBe(200);
  });

  it('有一隻手看不到時重新開始，之後照標籤', () => {
    const id = new HandIdentity();
    id.push(hand(100, 200), hand(140, 200), FACE);
    id.push(hand(142, 200), hand(100, 200), FACE); // 換回來
    id.push(hand(100, 200), lost, FACE);
    const out = id.push(hand(142, 200), hand(100, 200), FACE);
    expect(out.left.x).toBe(142);
  });
});

describe('HandStabilizer：手的位置穩定', () => {
  const W = 480;
  const H = 360;
  const FACE = 60;
  /** 一隻手（手心＝手腕；v 是看得到的程度） */
  const hand = (wx: number, wy: number, v = 1, found = true, x = wx, y = wy): PoseHand => ({
    found,
    active: true,
    x,
    y,
    shoulder: null,
    wx,
    wy,
    v,
  });
  const lost = hand(0, 0, 0, false);

  test('手放下到畫面外：手腕出了畫面就不見；在邊緣看不太清楚時不會一下出現一下消失', () => {
    const s = new HandStabilizer();
    // 新出現：看不太清楚、或在邊緣，都不採用
    expect(s.push(hand(200, 200, 0.4), lost, FACE, W, H).left.found).toBe(false);
    expect(s.push(hand(200, 355), lost, FACE, W, H).left.found).toBe(false);
    expect(s.push(hand(200, 200), lost, FACE, W, H).left.found).toBe(true);
    // 追蹤中：看得到的程度掉到 0.35（weakLeft 才有）、往下移到邊緣，還是同一隻手
    expect(s.push(hand(200, 300, 0.35), lost, FACE, W, H).left).toMatchObject({ found: true, y: 300 });
    expect(s.push(hand(200, 358, 0.35), lost, FACE, W, H).left).toMatchObject({ found: true, y: 358 });
    // 手腕出了畫面：留在原地幾格，之後不見
    const out = hand(200, 380, 0.35);
    for (let i = 0; i < 3; i++) expect(s.push(out, lost, FACE, W, H).left).toMatchObject({ found: true, y: 358 });
    expect(s.push(out, lost, FACE, W, H).left.found).toBe(false);
    // 不見後在邊緣猜的位置（看不太清楚）不會再出現
    expect(s.push(hand(200, 350, 0.45), lost, FACE, W, H).left.found).toBe(false);
  });

  test('短暫偵測不到（3 格以內）：留在原地，不會閃一下消失', () => {
    const s = new HandStabilizer();
    s.push(hand(100, 100), hand(300, 100), FACE, W, H);
    const r = s.push(lost, hand(300, 100), FACE, W, H);
    expect(r.left).toMatchObject({ found: true, x: 100, y: 100 });
    expect(s.push(hand(110, 100), hand(300, 100), FACE, W, H).left).toMatchObject({ found: true, x: 110 });
  });

  test('看不太清楚時一格跳很遠：不採用；看得清楚時照樣跟上', () => {
    const s = new HandStabilizer();
    s.push(hand(100, 100), lost, FACE, W, H);
    expect(s.push(hand(400, 300, 0.4), lost, FACE, W, H).left).toMatchObject({ x: 100, y: 100 });
    expect(s.push(hand(400, 300, 0.9), lost, FACE, W, H).left).toMatchObject({ x: 400, y: 300 });
  });

  test('兩手靠近時，被擋住的手跳到另一隻手上：不採用，留在原地；兩隻手一起慢慢靠近照樣跟著', () => {
    const s = new HandStabilizer();
    s.push(hand(200, 200), hand(260, 200), FACE, W, H);
    // 右手腕被擋住，模型把它放到左手上（跳了 60 像素）
    const r = s.push(hand(202, 200), hand(204, 200), FACE, W, H);
    expect(r.left).toMatchObject({ x: 202 });
    expect(r.right).toMatchObject({ found: true, x: 260 });
    // 兩隻手慢慢靠在一起（每格移動不多）：照樣跟著
    const t = new HandStabilizer();
    t.push(hand(220, 200), hand(240, 200), FACE, W, H);
    const m = t.push(hand(225, 200), hand(235, 200), FACE, W, H);
    expect([m.left.x, m.right.x]).toEqual([225, 235]);
  });

  test('手心：手指一下看得到一下看不到（手心在手腕和手指平均之間跳）時，手心平滑地移動', () => {
    const s = new HandStabilizer();
    s.push(hand(200, 200, 1, true, 200, 180), lost, FACE, W, H); // 看得到手指：手心在手腕上方 20
    const r = s.push(hand(200, 200, 1, true, 200, 200), lost, FACE, W, H); // 看不到手指：手心＝手腕
    expect(r.left.y).toBeCloseTo(186); // 只往手腕移 30%
  });
});
