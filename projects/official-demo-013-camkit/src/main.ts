/**
 * official-demo-013-camkit：用一般的攝影機做體感遊戲（CamKit 套件，坐在電腦前用上半身玩）。
 *
 * - 選單：校正後頭的兩側出現 <UICamButton>（停留觸發）；左右滑動換分頁、揮手回到選單
 * - 碰泡泡：泡泡出現在 anchor 的位置（頭頂斜上方、肩膀外側、頭的旁邊），用手碰（touch）就破
 * - 閃避（3D）：左右傾斜（cam.lean）或雙手握方向盤（cam.steer）移動躲石頭、低頭（Cam:duck）鑽過橫桿、舉手（Cam:raise…）接星星；
 *   用 ActionMap 和鍵盤綁在一起，沒有攝影機也能玩
 * - 設定：攝影機／範例影片（兩支）、偵錯圖層、重新學背景、重新校正、傾斜的門檻
 *
 * 遊戲只用 CamKit 的姿勢、數字與事件；影像處理封裝在套件裡面。
 */
import type { Entity } from '@engine/ecs';
import { Transform, create, load, previewScene } from '@engine/scene';
import { spawn } from '@engine/render';
import type { CamGesture, CamPose, CamStatus, UICamView } from '@engine/packages/camkit';
import type { UIElement, UIEvent, UILabel, UIProgressBar, UIRadioButton, UIStackView } from '@engine/ui2d';
import { cam, engine, input, scenes, ui, world } from './engine';

/** 碰泡泡一局幾秒 */
const BUBBLE_TIME = 45;
/** 泡泡沒被碰到，幾秒後換位置 */
const BUBBLE_LIFE = 3.5;
/** 閃避：路的半寬（玩家能走的範圍） */
const ROAD = 2.6;

const STATUS_TEXT: Record<CamStatus, string> = {
  idle: '停止',
  starting: '開啟攝影機…',
  learning: '學背景中',
  waiting: '等你坐好',
  calibrating: '校正中',
  tracking: '追蹤中',
  error: '錯誤',
};
const POSE_TEXT: Record<CamPose, string> = {
  none: '—',
  neutral: '坐好',
  raiseLeft: '舉左手',
  raiseRight: '舉右手',
  raiseBoth: '舉雙手',
  armsOpen: '張開雙臂',
  leanLeft: '往左傾',
  leanRight: '往右傾',
  duck: '低頭',
  pointLeft: '指向左邊',
  pointRight: '指向右邊',
  leanForward: '往前靠',
  leanBack: '往後仰',
  crossArms: '雙手交叉',
  drawBowLeft: '拉弓（左手拿弓）',
  drawBowRight: '拉弓（右手拿弓）',
  touchHead: '摸頭',
  touchShoulders: '摸肩膀',
};
const GESTURE_TEXT: Record<CamGesture, string> = {
  swipeLeft: '往左滑',
  swipeRight: '往右滑',
  wave: '揮手',
  duck: '閃躲',
  clap: '拍手',
  swipeUp: '往上滑',
  swipeDown: '往下滑',
  slash: '斜劈',
  nod: '點頭',
  shake: '搖頭',
  raiseLeft: '舉起左手',
  raiseRight: '舉起右手',
  raiseBoth: '舉起雙手',
  punch: '出拳',
  pinch: '捏',
};

// 動作綁定：鍵盤與身體同時可以用
input.actions.bind('duck', ['ArrowDown', 'KeyS', 'Cam:duck']);
input.actions.bind('reach', ['ArrowUp', 'KeyW', 'Cam:raiseBoth', 'Cam:raiseLeft', 'Cam:raiseRight']);
input.actions.bindAxis('steer', { negative: ['ArrowLeft', 'KeyA'], positive: ['ArrowRight', 'KeyD'] });

const el = <T extends UIElement = UIElement>(id: string) => ui.require<T>(id);
const show = (id: string, visible: boolean) => el(id).set('hidden', visible ? 'false' : 'true');
const pages = el<UIStackView>('pages');
const page = () => pages.selectedPage?.id ?? 'menu';

type Game = 'none' | 'bubbles' | 'dodge';
let game: Game = 'none';

// ───────── 右邊的畫面：依分頁與遊戲切換 ─────────
function layoutStage(): void {
  const p = page();
  const dodging = p === 'dodge';
  show('camView', !dodging);
  show('camMini', dodging);
  show('menuLayer', p === 'menu');
  show('bubbleLayer', p === 'bubbles');
  show('hud', game !== 'none');
}

// ───────── 碰泡泡 ─────────
const bubble = {
  score: 0,
  best: 0,
  left: 0,
  /** 每個位置：出現中的話，還剩幾秒 */
  life: [0, 0, 0, 0, 0, 0],
  next: 0,
  last: -1,
};

function setBubble(i: number, visible: boolean): void {
  bubble.life[i] = visible ? BUBBLE_LIFE : 0;
  show(`bubble${i}`, visible);
}

function startBubbles(): void {
  stopGame();
  game = 'bubbles';
  bubble.score = 0;
  bubble.left = BUBBLE_TIME;
  bubble.next = 0;
  el<UILabel>('hudTitle').setText('碰泡泡');
  if (page() !== 'bubbles') pages.show('bubbles', true);
  layoutStage();
}

function updateBubbles(dt: number): void {
  if (cam.status !== 'tracking') return; // 人離開或還沒校正：暫停
  bubble.left -= dt;
  for (let i = 0; i < 6; i++) {
    if (bubble.life[i] <= 0) continue;
    bubble.life[i] -= dt;
    if (bubble.life[i] <= 0) setBubble(i, false);
  }
  // 同時最多兩個；隨機換位置（不要剛破掉的那一個）
  bubble.next -= dt;
  const showing = bubble.life.filter((l) => l > 0).length;
  if (showing < 2 && bubble.next <= 0) {
    const free = [0, 1, 2, 3, 4, 5].filter((i) => bubble.life[i] <= 0 && i !== bubble.last);
    setBubble(free[Math.floor(Math.random() * free.length)], true);
    bubble.next = 0.6 + Math.random() * 0.6;
  }
  if (bubble.left <= 0) {
    bubble.best = Math.max(bubble.best, bubble.score);
    ui.toast(`時間到！碰破 ${bubble.score} 個泡泡`, { color: '#9acd32' });
    stopGame();
  }
}

function pop(e: UIEvent): void {
  const i = Number(e.target.id?.slice('bubble'.length));
  if (game !== 'bubbles' || !(bubble.life[i] > 0)) return;
  bubble.score++;
  bubble.last = i;
  setBubble(i, false);
}

// ───────── 閃避（3D） ─────────
type Thing = { entity: Entity; kind: 'rock' | 'bar' | 'star'; x: number; z: number };
const dodge = {
  things: [] as Thing[],
  distance: 0,
  lives: 3,
  stars: 0,
  speed: 8,
  next: 0,
  x: 0,
  /** 被撞到後幾秒內無敵（閃爍） */
  hurt: 0,
};
let player: Entity | null = null;

function clearThings(): void {
  for (const t of dodge.things) world.destroy(t.entity);
  dodge.things.length = 0;
}

function startDodge(): void {
  stopGame();
  game = 'dodge';
  Object.assign(dodge, { distance: 0, lives: 3, stars: 0, speed: 8, next: 1, x: 0, hurt: 0 });
  el<UILabel>('hudTitle').setText('閃避');
  if (page() !== 'dodge') pages.show('dodge', true);
  layoutStage();
}

function spawnThing(): void {
  const r = Math.random();
  const kind: Thing['kind'] = r < 0.45 ? 'rock' : r < 0.75 ? 'bar' : 'star';
  const x = kind === 'bar' ? 0 : (Math.random() * 2 - 1) * (ROAD - 0.5);
  const z = -40;
  const entity =
    kind === 'rock'
      ? spawn.mesh(world, {
          geometry: { box: [1.3, 1.2, 1.3] },
          material: '#8f8a80',
          castShadow: true,
          position: [x, 0.7, z],
        })
      : kind === 'bar'
        ? spawn.mesh(world, {
            geometry: { box: [ROAD * 2 + 1, 0.35, 0.35] },
            material: '#e0762f',
            castShadow: true,
            position: [0, 1.55, z],
          })
        : spawn.mesh(world, { geometry: { sphere: 0.35 }, material: '#ffd166', position: [x, 2.6, z] });
  dodge.things.push({ entity, kind, x, z });
}

function hurt(): void {
  dodge.lives--;
  dodge.hurt = 1.2;
  if (dodge.lives <= 0) {
    ui.toast(`撞到了！跑了 ${Math.floor(dodge.distance)} 公尺、接到 ${dodge.stars} 顆星星`, { color: '#ffd166' });
    stopGame();
  }
}

function updateDodge(dt: number): void {
  if (player === null) return;
  // 人離開座位（沒有在追蹤，但攝影機有在運作）：暫停；沒有攝影機時用鍵盤照樣玩
  if (cam.status === 'waiting' || cam.status === 'calibrating') return;
  const ducking = input.actions.isDown('duck');
  const reaching = input.actions.isDown('reach');
  // 左右：身體傾斜，或兩手在胸前握著方向盤（cam.steering 時用 cam.steer）
  const body = cam.steering ? cam.steer : cam.lean * 1.4;
  const steer = Math.max(-1, Math.min(1, body + input.actions.axis('steer')));
  dodge.x = Math.max(-ROAD, Math.min(ROAD, dodge.x + steer * 6 * dt));
  const t = world.require(player, Transform);
  t.position.x = dodge.x;
  t.scale.y = ducking ? 0.45 : reaching ? 1.25 : 1;
  t.position.y = 0.85 * t.scale.y;

  dodge.speed = Math.min(20, dodge.speed + dt * 0.25);
  dodge.distance += dodge.speed * dt;
  dodge.hurt = Math.max(0, dodge.hurt - dt);
  dodge.next -= dt;
  if (dodge.next <= 0) {
    spawnThing();
    dodge.next = Math.max(0.7, 1.6 - dodge.distance / 800);
  }
  for (let i = dodge.things.length - 1; i >= 0; i--) {
    const th = dodge.things[i];
    const before = th.z;
    th.z += dodge.speed * dt;
    world.require(th.entity, Transform).position.z = th.z;
    // 經過玩家（z = 0）的那一幀判斷
    if (before < 0 && th.z >= 0) {
      if (th.kind === 'rock' && Math.abs(th.x - dodge.x) < 1.15 && dodge.hurt === 0) hurt();
      if (th.kind === 'bar' && !ducking && dodge.hurt === 0) hurt();
      if (th.kind === 'star' && reaching && Math.abs(th.x - dodge.x) < 1.4) {
        dodge.stars++;
        world.destroy(th.entity);
        dodge.things.splice(i, 1);
        continue;
      }
    }
    if (th.z > 8) {
      world.destroy(th.entity);
      dodge.things.splice(i, 1);
    }
    if (game !== 'dodge') return;
  }
}

function stopGame(): void {
  game = 'none';
  for (let i = 0; i < 6; i++) setBubble(i, false);
  clearThings();
  layoutStage();
}

// ───────── 介面的事件 ─────────
ui.setHandlers({
  page: () => {
    // 換到別的分頁就結束遊戲
    if ((game === 'bubbles' && page() !== 'bubbles') || (game === 'dodge' && page() !== 'dodge')) stopGame();
    layoutStage();
  },
  goBubbles: startBubbles,
  goDodge: startDodge,
  startBubbles,
  startDodge,
  pop,
  source: (e) => void cam.setSource(e.value === 'sample' || e.value === 'sampleGestures' ? e.value : 'camera'),
  debug: (e) => el<UICamView>('camView').set('overlay', e.checked ? 'debug' : 'silhouette'),
  detector: (e) => void cam.setDetector(e.value === 'model' ? 'model' : 'classic'),
  relearn: () => cam.relearn(),
  recalibrate: () => cam.recalibrate(),
  leanThreshold: (e) => cam.setThresholds({ lean: Number(e.value) }),
});

// 手勢：左滑下一頁、右滑上一頁、揮手回到選單（遊戲進行中不換）
cam.on('gesture', (e) => {
  el<UILabel>('gesture').setText(GESTURE_TEXT[e.gesture]);
  if (game !== 'none') return;
  if (e.gesture === 'swipeLeft') pages.next();
  else if (e.gesture === 'swipeRight') pages.prev();
  else if (e.gesture === 'wave' && page() !== 'menu') pages.show('menu', true);
});

// 打不開攝影機（沒有攝影機、沒有權限）：改用範例影片；身體偵測模型載入失敗：改回 classic
cam.on('status', (e) => {
  if (e.status !== 'error') return;
  if (cam.detector === 'model' && cam.error?.includes('身體偵測模型')) {
    ui.toast(`${cam.error}：改回 classic`, { color: '#ffd166' });
    el<UIRadioButton>('detClassic').set('checked', 'true');
    el<UIRadioButton>('detModel').set('checked', 'false');
    void cam.setDetector('classic');
    return;
  }
  ui.toast(`${cam.error ?? '打不開攝影機'}：改用範例影片`, { color: '#ffd166' });
  el<UIRadioButton>('srcSample').set('checked', 'true');
  el<UIRadioButton>('srcCamera').set('checked', 'false');
  void cam.setSource('sample');
});

scenes.register(
  create.sceneFromFile('main', await load.sceneFile('scenes/main.xml'), {
    setup(_w, spawned) {
      player = spawned.entities.get('player') ?? null;
      layoutStage();
      engine.on('update', (time) => {
        const dt = Math.min(time.delta, 0.1);
        if (game === 'bubbles') updateBubbles(dt);
        if (game === 'dodge') updateDodge(dt);

        // ───────── 面板上的數值 ─────────
        // 學背景前的倒數（攝影機預設 3 秒）：這段時間請離開座位
        el<UILabel>('status').setText(
          cam.countdown > 0 ? `倒數 ${Math.ceil(cam.countdown)} 秒` : STATUS_TEXT[cam.status],
        );
        el<UILabel>('statusInfo').setText(cam.error ?? cam.prompt ?? (cam.status === 'tracking' ? '開始玩吧' : ''));
        el<UILabel>('pose').setText(POSE_TEXT[cam.pose]);
        el<UIProgressBar>('lean').value = 50 + cam.lean * 50;
        el<UILabel>('fps').setText(cam.fps.toFixed(0));
        el<UILabel>('bubbleScore').setText(String(bubble.score));
        el<UILabel>('bubbleTime').setText(
          `${Math.max(0, Math.ceil(game === 'bubbles' ? bubble.left : BUBBLE_TIME))} 秒`,
        );
        el<UILabel>('bubbleBest').setText(`最高分 ${bubble.best}`);
        el<UILabel>('dodgeScore').setText(`${Math.floor(dodge.distance)} 公尺`);
        el<UILabel>('dodgeLives').setText('♥'.repeat(Math.max(0, dodge.lives)) || '—');
        el<UILabel>('dodgeStars').setText(`星星 ${dodge.stars}`);
        if (game === 'bubbles') el<UILabel>('hudText').setText(`${bubble.score} 個　${Math.ceil(bubble.left)} 秒`);
        if (game === 'dodge')
          el<UILabel>('hudText').setText(`${Math.floor(dodge.distance)} 公尺　${'♥'.repeat(dodge.lives)}`);
      });
    },
  }),
);
scenes.load(previewScene() ?? 'main');
engine.start();
// 介面建好後才開攝影機（瀏覽器會詢問權限）
await cam.start();
