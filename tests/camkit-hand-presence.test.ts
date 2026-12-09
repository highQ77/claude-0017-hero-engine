import { describe, expect, it } from 'vitest';
import {
  HandPresence,
  handFocusRegions,
  type PoseArm,
  type PoseHand,
  type PresenceDetection,
} from '../src/packages/camkit/pose';

const W = 320;
const FACE = 30; // 臉寬（像素）
const MIRROR = true; // 鏡像：手部模型的標籤 Left 就是玩家的左手

/** 身體模型的一隻手（手心＝手腕） */
const pose = (x: number, y: number): PoseHand => ({
  found: true,
  active: true,
  x,
  y,
  wx: x,
  wy: y,
  v: 0.9,
  shoulder: null,
});
const none: PoseHand = { found: false, active: false, x: 0, y: 0, wx: 0, wy: 0, v: 0, shoulder: null };

/** 手臂：手肘與肩膀（上臂長 40 像素，手腕離手肘 max(40, 45) × 1.6 = 72 像素以內算接在這隻手臂上） */
const arm = (ex: number, ey: number, sx: number, sy: number): PoseArm => ({
  elbow: { x: ex, y: ey },
  shoulder: { x: sx, y: sy },
});
/** 玩家面對鏡頭（鏡像）：左肩在畫面左邊 (120, 150)、右肩 (200, 150) */
const ARMS_UP = { left: arm(100, 110, 120, 150), right: arm(220, 110, 200, 150) }; // 兩隻手都舉起來（手肘在肩膀外上方）
const ARMS_DOWN = { left: arm(110, 190, 120, 150), right: arm(210, 190, 200, 150) }; // 兩隻手都放下
const RIGHT_UP = { left: ARMS_DOWN.left, right: ARMS_UP.right }; // 只有右手舉起來
const NO_ARMS = { left: null, right: null };

/** 手部模型的一隻手：手腕在 (x, y)，手指根部在上面 20 像素（手心在手腕上面 16 像素） */
const det = (x: number, y: number, label: 'Left' | 'Right'): PresenceDetection => {
  const landmarks = Array.from({ length: 21 }, () => ({ x, y: y - 20, v: 1 }));
  landmarks[0] = { x, y, v: 1 };
  return { landmarks, label };
};

type Arms = { left: PoseArm | null; right: PoseArm | null };

/** 連續推 frames 格（每格 1/30 秒），回傳最後一格的結果 */
function run(
  p: HandPresence,
  frames: number,
  start: number,
  left: PoseHand,
  right: PoseHand,
  arms: Arms,
  dets: PresenceDetection[] | null,
) {
  let out = { left, right };
  for (let i = 0; i < frames; i++) out = p.push(left, right, arms, dets, start + i / 30, FACE, W, MIRROR);
  return out;
}

describe('HandPresence（handCheck：手部模型確認手在不在、用手肘分左右）', () => {
  it('雙手都舉起來：兩隻都在，各自在自己那一邊', () => {
    const p = new HandPresence();
    const out = run(p, 3, 0, pose(70, 60), pose(250, 60), ARMS_UP, [det(70, 60, 'Left'), det(250, 60, 'Right')]);
    expect(out.left.found && out.right.found).toBe(true);
    expect(out.left.x).toBe(70);
    expect(out.right.x).toBe(250);
  });

  it('雙手都在畫面外：身體模型還有位置也不算', () => {
    const p = new HandPresence();
    const out = run(p, 10, 0, pose(110, 235), pose(210, 235), ARMS_DOWN, []);
    expect(out.left.found).toBe(false);
    expect(out.right.found).toBe(false);
  });

  it('只舉右手、身體模型把兩個手腕都放在右手上：只有右手一顆', () => {
    const p = new HandPresence();
    const out = run(p, 10, 0, pose(250, 60), pose(250, 60), RIGHT_UP, [det(250, 60, 'Right')]);
    expect(out.right.found).toBe(true);
    expect(out.right.x).toBe(250);
    expect(out.left.found).toBe(false);
  });

  it('手部模型把同一隻手回報兩次（一左一右）：當成一隻，照手肘給右手', () => {
    const p = new HandPresence();
    const out = run(p, 10, 0, pose(250, 60), pose(250, 60), RIGHT_UP, [det(248, 61, 'Left'), det(252, 59, 'Right')]);
    expect(out.right.found).toBe(true);
    expect(out.left.found).toBe(false);
  });

  it('手部模型的標籤標反（手背、握拳）：照手肘，不換顏色', () => {
    const p = new HandPresence();
    const out = run(p, 10, 0, pose(70, 60), pose(250, 60), ARMS_UP, [det(70, 60, 'Right'), det(250, 60, 'Left')]);
    expect(out.left.x).toBe(70);
    expect(out.right.x).toBe(250);
  });

  it('身體模型的左右手腕標反：位置改用手部模型看到的（照手肘分），不換顏色', () => {
    const p = new HandPresence();
    // 身體模型的「左手」在 250（其實是右手）
    const out = run(p, 10, 0, pose(250, 60), pose(70, 60), ARMS_UP, [det(70, 60, 'Left'), det(250, 60, 'Right')]);
    expect(out.left.found && out.right.found).toBe(true);
    expect(out.left.x).toBeCloseTo(70);
    expect(out.right.x).toBeCloseTo(250);
  });

  it('只舉右手、手部模型標成 Left：還是右手', () => {
    const p = new HandPresence();
    const out = run(p, 10, 0, none, pose(250, 60), RIGHT_UP, [det(250, 60, 'Left')]);
    expect(out.right.found).toBe(true);
    expect(out.left.found).toBe(false);
  });

  it('離兩邊手肘都太遠的「手」（誤認）：不算', () => {
    const p = new HandPresence();
    const out = run(p, 10, 0, none, none, ARMS_DOWN, [det(160, 20, 'Left')]);
    expect(out.left.found).toBe(false);
    expect(out.right.found).toBe(false);
  });

  it('手部模型短暫沒看到（揮太快）：0.5 秒內還在，超過就不在', () => {
    const p = new HandPresence();
    run(p, 5, 0, pose(70, 60), pose(250, 60), ARMS_UP, [det(70, 60, 'Left'), det(250, 60, 'Right')]);
    const t0 = 4 / 30;
    let out = p.push(pose(75, 58), pose(250, 60), ARMS_UP, [det(250, 60, 'Right')], t0 + 0.4, FACE, W, MIRROR);
    expect(out.left.found).toBe(true);
    expect(out.left.x).toBe(75); // 和看到的位置對得上：照身體模型
    // 身體模型也看不清楚（v 0.6）：超過 0.5 秒就不在（看得很清楚、位置連續時會繼續算在，見下一項）
    out = p.push(
      { ...pose(75, 58), v: 0.6 },
      pose(250, 60),
      ARMS_UP,
      [det(250, 60, 'Right')],
      t0 + 0.6,
      FACE,
      W,
      MIRROR,
    );
    expect(out.left.found).toBe(false);
    expect(out.right.found).toBe(true);
  });

  it('手舉到畫面上緣、放在頭上，手部模型看不到：身體模型看得很清楚、位置連續時繼續算在（最多 4 秒）', () => {
    const p = new HandPresence();
    p.push(none, pose(245, 55), RIGHT_UP, [det(245, 55, 'Right')], 0, FACE, W, MIRROR);
    let out = { left: none, right: none };
    // 之後手部模型都沒看到，手慢慢來回移動
    for (let i = 1; i <= 110; i++) {
      out = p.push(none, pose(245 + 10 * Math.sin(i / 10), 55), RIGHT_UP, [], i / 30, FACE, W, MIRROR);
      if (i === 60) expect(out.right.found).toBe(true); // 2 秒
    }
    expect(out.right.found).toBe(true); // 3.67 秒
    for (let i = 111; i <= 125; i++) out = p.push(none, pose(250, 55), RIGHT_UP, [], i / 30, FACE, W, MIRROR);
    expect(out.right.found).toBe(false); // 4.17 秒：超過 4 秒
  });

  it('手部模型漏看時手在移動：比對上一格跟著的位置，不會因為離最後看到的位置太遠就不見', () => {
    const p = new HandPresence();
    p.push(none, pose(245, 55), RIGHT_UP, [det(245, 55, 'Right')], 0, FACE, W, MIRROR);
    let out = { left: none, right: none };
    // 0.4 秒內往左移動 60 像素（2 個臉寬，超過「對得上」的 1.5 個臉寬）
    for (let i = 1; i <= 12; i++) out = p.push(none, pose(245 - i * 5, 55), RIGHT_UP, [], i / 30, FACE, W, MIRROR);
    expect(out.right.found).toBe(true);
    expect(out.right.x).toBe(185);
  });

  // 錄影 4.13 秒（真的模型輸出）：手放在頭上、手部模型看不到時，身體模型有一格亂掉（手腕、手肘都跳走）
  it('跟著的時候身體模型有一格亂掉：留在原地等它回來，不會不見', () => {
    const p = new HandPresence();
    p.push(none, pose(245, 55), RIGHT_UP, [det(245, 55, 'Right')], 0, FACE, W, MIRROR);
    let out = { left: none, right: none };
    for (let i = 1; i <= 20; i++) out = p.push(none, pose(245, 55), RIGHT_UP, [], i / 30, FACE, W, MIRROR);
    expect(out.right.found).toBe(true);
    // 這一格跳到 (150, 60)
    out = p.push(none, pose(150, 60), RIGHT_UP, [], 21 / 30, FACE, W, MIRROR);
    expect(out.right.found).toBe(true);
    expect(out.right.x).toBe(245);
    // 回來了：繼續跟著
    for (let i = 22; i <= 30; i++) out = p.push(none, pose(247, 55), RIGHT_UP, [], i / 30, FACE, W, MIRROR);
    expect(out.right.found).toBe(true);
    expect(out.right.x).toBe(247);
    // 亂掉超過 0.2 秒都沒回來：不見
    for (let i = 31; i <= 40; i++) out = p.push(none, pose(150, 60), RIGHT_UP, [], i / 30, FACE, W, MIRROR);
    expect(out.right.found).toBe(false);
  });

  // 錄影 3.91 秒（真的模型輸出）：身體模型整個骨架亂掉一格，肩寬從 115 變 36，左右手肘對調
  it('身體模型亂掉的那一格（unreliable）：兩隻手留在上一格；手部模型那一格的結果下一格再配', () => {
    const p = new HandPresence();
    run(p, 5, 0, pose(70, 60), pose(250, 60), ARMS_UP, [det(70, 60, 'Left'), det(250, 60, 'Right')]);
    // 亂掉的一格：手肘對調、手腕都跑到中間；手部模型看到左手（在 72）
    const swapped = { left: ARMS_UP.right, right: ARMS_UP.left };
    let out = p.push(pose(150, 80), pose(150, 80), swapped, [det(72, 60, 'Right')], 5 / 30, FACE, W, MIRROR, true);
    expect(out.left.x).toBe(70);
    expect(out.right.x).toBe(250);
    // 下一格正常：那一格看到的手配給左手（照正常的手肘），右手不會跑到左手上
    out = p.push(pose(72, 60), pose(250, 60), ARMS_UP, null, 6 / 30, FACE, W, MIRROR);
    expect(out.left.x).toBe(72);
    expect(out.right.x).toBe(250);
  });

  // 錄影 4.55.10 PM 1.24 秒（真的模型輸出）：右手舉過頭、左手放下在畫面外。身體模型把左手肘亂放，
  // 前臂的長度剛好也接得上舉起來的手；身體模型的右手腕在那隻手上
  it('另一邊身體模型的手腕在這隻手上、這一邊沒有：手給另一邊（不會給亂放的手肘那一邊）', () => {
    const p = new HandPresence();
    const span = 100;
    const arms = {
      left: { elbow: { x: 101, y: 184 }, shoulder: { x: 100, y: 217 }, span },
      right: { elbow: { x: 214, y: 143 }, shoulder: { x: 196, y: 207 }, span },
    };
    const out = run(p, 5, 0, none, { ...pose(105, 80), v: 0.8 }, arms, [det(116, 71, 'Left')]);
    expect(out.right.found).toBe(true);
    expect(out.left.found).toBe(false);
  });

  it('兩邊的手腕都在這隻手上：給看得比較清楚的那一邊', () => {
    const p = new HandPresence();
    const span = 100;
    const arms = {
      left: { elbow: { x: 101, y: 184 }, shoulder: { x: 100, y: 217 }, span },
      right: { elbow: { x: 214, y: 143 }, shoulder: { x: 196, y: 207 }, span },
    };
    const out = run(p, 5, 0, { ...pose(112, 75), v: 0.5 }, { ...pose(105, 80), v: 0.8 }, arms, [det(116, 71, 'Left')]);
    expect(out.right.found).toBe(true);
    expect(out.left.found).toBe(false);
  });

  it('兩顆球疊在同一隻手上、手部模型那裡只看到一隻手：拿掉看得比較不清楚的那一邊', () => {
    const p = new HandPresence();
    // 一開始手部模型把這隻手給了左邊（沒有右手臂）
    const leftArm = { elbow: { x: 200, y: 110 }, shoulder: { x: 120, y: 150 }, span: 80 };
    run(p, 3, 0, { ...pose(250, 60), v: 0.6 }, none, { left: leftArm, right: null }, [det(250, 60, 'Left')]);
    // 之後右手臂看到了，手給右邊；左邊身體模型的手腕還猜在同一隻手上（0.6）
    let out = { left: none, right: none };
    for (let i = 3; i <= 8; i++)
      out = p.push(
        { ...pose(248, 58), v: 0.6 },
        pose(250, 60),
        { left: leftArm, right: ARMS_UP.right },
        [det(250, 60, 'Right')],
        i / 30,
        FACE,
        W,
        MIRROR,
      );
    expect(out.right.found).toBe(true);
    expect(out.left.found).toBe(false);
  });

  it('兩手真的靠在一起（不到 1 個臉寬、兩邊都看得清楚，錄影裡交叉時 0.9～1）：兩顆球都留著', () => {
    const p = new HandPresence();
    const out = run(
      p,
      5,
      0,
      { ...pose(146, 60), v: 0.9 },
      { ...pose(174, 60), v: 0.9 },
      { left: arm(110, 110, 120, 150), right: arm(210, 110, 200, 150) },
      [det(146, 60, 'Left'), det(174, 60, 'Right')],
    );
    expect(out.left.found).toBe(true);
    expect(out.right.found).toBe(true);
  });

  // 錄影 7 秒（真的模型輸出）：左手臂橫過來遮住頭，上臂朝向鏡頭，畫面上只有 61 像素，前臂卻有 129 像素
  it('上臂在畫面上很短（朝向鏡頭）：前臂能伸多遠看肩寬，手還接得上這隻手臂', () => {
    const p = new HandPresence();
    const span = 127;
    const arms = {
      left: { elbow: { x: 36, y: 207 }, shoulder: { x: 97, y: 214 }, span },
      right: { elbow: { x: 301, y: 200 }, shoulder: { x: 224, y: 211 }, span },
    };
    const out = run(p, 5, 0, pose(146, 140), pose(247, 80), arms, [det(146, 140, 'Right'), det(247, 80, 'Left')]);
    expect(out.left.found).toBe(true);
    expect(out.left.x).toBe(146);
    expect(out.right.x).toBe(247);
  });

  it('右手伸向鏡頭、橫過臉到畫面左邊（手臂比身體近，前臂在畫面上很長）：看手掌的大小，還是右手', () => {
    // 錄影：手肘在畫面右邊、手腕在畫面最左邊，離手肘 6 個臉寬（肩寬算出來的前臂最長約 3 個臉寬）；
    // 手掌也一樣變大（手腕到中指根部約 2 個臉寬）。左手放下、身體模型看不到左手肘
    const p = new HandPresence();
    const span = 66;
    const arms = { left: null, right: { elbow: { x: 230, y: 120 }, shoulder: { x: 200, y: 150 }, span } };
    const big = (x: number, y: number, label: 'Left' | 'Right'): PresenceDetection => {
      const landmarks = Array.from({ length: 21 }, () => ({ x: x - 10, y: y - 60, v: 1 }));
      landmarks[0] = { x, y, v: 1 };
      return { landmarks, label };
    };
    const out = run(p, 5, 0, none, pose(50, 100), arms, [big(50, 100, 'Left')]);
    expect(out.right.found).toBe(true);
    expect(out.left.found).toBe(false);
    // 手掌是一般大小（不是伸向鏡頭）：一樣離手肘太遠，接不上
    const q = new HandPresence();
    const far = run(q, 5, 0, none, none, arms, [det(50, 100, 'Left')]);
    expect(far.right.found).toBe(false);
  });

  it('手部模型看不到、身體模型看不清楚（手放下到畫面外）：0.5 秒後就不在；位置跳走沒回來：再等 0.2 秒', () => {
    const blurry = { ...pose(245, 55), v: 0.6 };
    let p = new HandPresence();
    p.push(none, pose(245, 55), RIGHT_UP, [det(245, 55, 'Right')], 0, FACE, W, MIRROR);
    let out = { left: none, right: none };
    for (let i = 1; i <= 20; i++) out = p.push(none, blurry, RIGHT_UP, [], i / 30, FACE, W, MIRROR);
    expect(out.right.found).toBe(false);
    p = new HandPresence();
    p.push(none, pose(245, 55), RIGHT_UP, [det(245, 55, 'Right')], 0, FACE, W, MIRROR);
    for (let i = 1; i <= 14; i++) p.push(none, pose(245, 55), RIGHT_UP, [], i / 30, FACE, W, MIRROR);
    // 位置跳走、沒有回來：先留在原地等 0.2 秒，之後不見
    for (let i = 15; i <= 23; i++) out = p.push(none, pose(160, 60), RIGHT_UP, [], i / 30, FACE, W, MIRROR);
    expect(out.right.found).toBe(false);
  });

  it('這一格沒有新的手部結果（Worker 還在算）：照之前看到的時間', () => {
    const p = new HandPresence();
    p.push(pose(70, 60), none, ARMS_UP, [det(70, 60, 'Left')], 0, FACE, W, MIRROR);
    const out = p.push(pose(72, 60), none, ARMS_UP, null, 0.1, FACE, W, MIRROR);
    expect(out.left.found).toBe(true);
  });

  it('身體模型沒有這隻手、手部模型看到：用手部模型的位置（手心）', () => {
    const p = new HandPresence();
    const out = p.push(none, pose(250, 60), ARMS_UP, [det(70, 60, 'Left'), det(250, 60, 'Right')], 0, FACE, W, MIRROR);
    expect(out.left.found).toBe(true);
    expect(out.left.x).toBe(70);
    expect(out.left.y).toBeCloseTo(44); // 手心：手腕與四根手指根部的平均
  });

  it('看不到手肘：用身體模型的手腕配對', () => {
    const p = new HandPresence();
    const out = run(p, 3, 0, pose(70, 60), pose(250, 60), NO_ARMS, [det(72, 60, 'Right'), det(248, 60, 'Left')]);
    expect(out.left.x).toBe(70);
    expect(out.right.x).toBe(250);
  });

  // 錄影 6.46 秒（真的模型輸出）：右手剛舉進畫面，身體模型還沒有手肘、手腕，手部模型回報兩隻：手 L(286,74)、前臂 R(280,142)
  it('手剛進畫面、只有手部模型的標籤（前臂也被當成一隻手）：不出現，等身體模型看到', () => {
    const p = new HandPresence();
    let out = p.push(none, none, NO_ARMS, [det(280, 142, 'Right'), det(286, 74, 'Left')], 0, FACE, W, MIRROR);
    expect(out.left.found).toBe(false);
    expect(out.right.found).toBe(false);
    // 下一格身體模型看到右手肘：手接在右手臂上 → 只有右手一顆，前臂不算
    const rightArm = { left: null, right: arm(274, 181, 230, 150) };
    out = p.push(none, none, rightArm, [det(280, 142, 'Right'), det(278, 100, 'Left')], 1 / 30, FACE, W, MIRROR);
    expect(out.right.found).toBe(true);
    expect(out.right.y).toBeLessThan(100);
    expect(out.left.found).toBe(false);
  });

  it('手部模型看到時還分不出左右、0.3 秒內身體模型看到手肘：馬上補上（不用等手部模型下一次看到）', () => {
    const p = new HandPresence();
    p.push(none, none, NO_ARMS, [det(278, 100, 'Left')], 0, FACE, W, MIRROR);
    const rightArm = { left: null, right: arm(274, 181, 230, 150) };
    let out = p.push(none, none, rightArm, null, 0.1, FACE, W, MIRROR);
    expect(out.right.found).toBe(true);
    expect(out.left.found).toBe(false);
    // 超過 0.3 秒才看到手肘：不補（那時看到的可能已經不在了）
    const q = new HandPresence();
    q.push(none, none, NO_ARMS, [det(278, 100, 'Left')], 0, FACE, W, MIRROR);
    out = q.push(none, none, rightArm, null, 0.4, FACE, W, MIRROR);
    expect(out.right.found).toBe(false);
  });

  it('已經看到的手、這一格身體模型兩樣都沒有：只靠手部模型延續（標籤不對也一樣）', () => {
    const p = new HandPresence();
    p.push(pose(70, 60), none, ARMS_UP, [det(70, 60, 'Left')], 0, FACE, W, MIRROR);
    const out = p.push(none, none, NO_ARMS, [det(74, 62, 'Right')], 0.1, FACE, W, MIRROR);
    expect(out.left.found).toBe(true);
    expect(out.left.x).toBeCloseTo(74);
    expect(out.right.found).toBe(false);
  });

  it('兩手在胸前靠近：照手肘分，不會兩顆疊成同一邊', () => {
    const p = new HandPresence();
    const close = { left: arm(110, 150, 120, 120), right: arm(210, 150, 200, 120) };
    const out = run(p, 5, 0, pose(150, 140), pose(170, 140), close, [det(150, 140, 'Right'), det(170, 140, 'Left')]);
    expect(out.left.x).toBe(150);
    expect(out.right.x).toBe(170);
  });

  // 錄影 6.6 秒：只舉右手（左手放下、左手肘在畫面外），右手肘上多一顆左手的球
  const RIGHT_ONLY = { left: null, right: ARMS_UP.right }; // 右手肘 (220, 110)
  it('只舉右手、手部模型把右手肘當成一隻 Left 的手：左手不出現（不會在右手肘上多一顆）', () => {
    const p = new HandPresence();
    const out = run(p, 10, 0, none, pose(250, 60), RIGHT_ONLY, [det(250, 60, 'Right'), det(221, 126, 'Left')]);
    expect(out.right.found).toBe(true);
    expect(out.right.x).toBe(250);
    expect(out.left.found).toBe(false);
  });

  it('身體模型把左手腕放在右手肘上、手部模型又把右手肘當成手：左手不出現', () => {
    const p = new HandPresence();
    const out = run(p, 10, 0, pose(222, 112), pose(250, 60), RIGHT_ONLY, [
      det(250, 60, 'Right'),
      det(222, 128, 'Left'),
    ]);
    expect(out.left.found).toBe(false);
    expect(out.right.found).toBe(true);
  });

  it('身體模型把左手腕放在右前臂上：左手不出現；右手肘被當成右手時也不算', () => {
    const p = new HandPresence();
    // 右前臂中段 (235, 85)
    let out = run(p, 10, 0, pose(235, 85), pose(250, 60), RIGHT_ONLY, [det(250, 60, 'Right')]);
    expect(out.left.found).toBe(false);
    // 手部模型只看到右手肘（手揮太快模糊）：不當成右手的新位置
    const q = new HandPresence();
    out = run(q, 3, 0, none, none, RIGHT_ONLY, [det(220, 126, 'Right')]);
    expect(out.right.found).toBe(false);
  });

  it('手部模型卡住、只用身體模型時：左手腕在右手肘上也不算', () => {
    const p = new HandPresence();
    const out = p.push(pose(222, 112), pose(250, 60), RIGHT_ONLY, null, 5, FACE, W, MIRROR);
    expect(out.left.found).toBe(false);
    expect(out.right.found).toBe(true);
  });

  it('雙手交叉、左手碰到右手肘（左手肘看得到、在前臂長度內）：左手還在', () => {
    const p = new HandPresence();
    const arms = { left: arm(180, 140, 120, 150), right: ARMS_UP.right };
    const out = run(p, 10, 0, pose(214, 116), pose(250, 60), arms, [det(214, 116, 'Left'), det(250, 60, 'Right')]);
    expect(out.left.found).toBe(true);
    expect(out.right.found).toBe(true);
  });

  it('手部模型超過 1 秒沒有結果（太慢、卡住）：只用身體模型', () => {
    const p = new HandPresence();
    p.push(pose(70, 60), pose(250, 60), ARMS_UP, [], 0, FACE, W, MIRROR);
    let out = p.push(pose(70, 60), pose(250, 60), ARMS_UP, null, 0.5, FACE, W, MIRROR);
    expect(out.left.found).toBe(false);
    out = p.push(pose(70, 60), pose(250, 60), ARMS_UP, null, 1.2, FACE, W, MIRROR);
    expect(out.left.found && out.right.found).toBe(true);
  });
});

describe('HandPresence：預測位置（兩手交叉、快速錯身時顏色不互換）', () => {
  /**
   * 兩手在胸前左右交叉：左手從 x=100 往右、右手從 x=220 往左，每秒 300 像素，在 x=160 交會後繼續走。
   * 身體模型只有一開始看得到（之後兩個手腕都亂掉，當作沒有），手肘也看不到，手部模型的標籤沒有用：只能靠位置的連續性
   */
  function cross(label: (side: 'left' | 'right') => 'Left' | 'Right') {
    const p = new HandPresence();
    const speed = 300;
    let out = { left: none, right: none };
    const track: { t: number; l: number; r: number; outL: number; outR: number }[] = [];
    for (let i = 0; i <= 12; i++) {
      const t = i / 30;
      const lx = 100 + speed * t;
      const rx = 220 - speed * t;
      // 身體模型只有一開始看得到（之後兩個手腕都亂掉，當作沒有）
      const poseOk = i < 2;
      out = p.push(
        poseOk ? pose(lx, 100) : none,
        poseOk ? pose(rx, 100) : none,
        NO_ARMS,
        [det(lx, 116, label('left')), det(rx, 116, label('right'))],
        t,
        FACE,
        W,
        MIRROR,
      );
      track.push({ t, l: lx, r: rx, outL: out.left.x, outR: out.right.x });
    }
    return { out, track };
  }

  it('標籤沒有用（兩隻都標成 Left）：交叉之後左手還在右邊繼續往右、右手往左', () => {
    const { out } = cross(() => 'Left');
    // 最後一格：左手在 220、右手在 100
    expect(out.left.found && out.right.found).toBe(true);
    expect(out.left.x).toBeCloseTo(220, 0);
    expect(out.right.x).toBeCloseTo(100, 0);
  });

  it('標籤一直標反：還是照預測的位置，不換顏色', () => {
    const { out } = cross((side) => (side === 'left' ? 'Right' : 'Left'));
    expect(out.left.x).toBeCloseTo(220, 0);
    expect(out.right.x).toBeCloseTo(100, 0);
  });
});

describe('handFocusRegions（handFocus：手部模型要看的範圍）', () => {
  // 右手肘 (220, 110)、右肩 (200, 150)
  it('有手腕和手肘：從手腕順著前臂往外推 0.6 個臉寬，邊長 3.2 個臉寬', () => {
    const f = handFocusRegions({ left: none, right: pose(250, 70) }, { left: none, right: none }, RIGHT_UP, FACE, W);
    expect(f.right!.size).toBeCloseTo(3.2 * FACE);
    // 手肘→手腕 (30, -40)，長 50：往外推 18 → (260.8, 55.6)
    expect(f.right!.x).toBeCloseTo(250 + 0.6 * 18);
    expect(f.right!.y).toBeCloseTo(70 - 0.8 * 18);
  });

  it('手腕接不上自己的手肘（身體模型把它放到另一隻手上）：改用手肘推估', () => {
    // 右手腕在 (80, 60)，離右手肘太遠
    const f = handFocusRegions({ left: none, right: pose(80, 60) }, { left: none, right: none }, RIGHT_UP, FACE, W);
    expect(f.right!.size).toBeCloseTo(4.6 * FACE);
    // 手肘順著上臂（肩膀→手肘 (20, -40)，長 44.7）往外 max(上臂長, 1.5 個臉寬) = 45
    const k = 45 / Math.hypot(20, 40);
    expect(f.right!.x).toBeCloseTo(220 + 20 * k);
    expect(f.right!.y).toBeCloseTo(110 - 40 * k);
  });

  it('確認過的手沒有、身體模型低門檻的手有：用它；什麼都沒有：null；沒有手肘：以手腕為中心', () => {
    const f = handFocusRegions({ left: none, right: none }, { left: none, right: pose(250, 70) }, RIGHT_UP, FACE, W);
    expect(f.right).not.toBeNull();
    expect(f.left!.size).toBeCloseTo(4.6 * FACE); // 左手沒有手腕、有手肘 (110, 190)：從手肘推估
    const g = handFocusRegions({ left: pose(60, 50), right: none }, { left: none, right: none }, NO_ARMS, 0, W);
    expect([g.left!.x, g.left!.y]).toEqual([60, 50]);
    expect(g.left!.size).toBeCloseTo(3.8 * W * 0.1);
    expect(g.right).toBeNull();
  });
});
