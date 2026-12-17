/**
 * hero-racing：程式生成賽道的賽車範例。
 *
 * - 賽道（track.ts）：程序生成工具烘焙的賽道（經典、山谷；T 切換）：預製物件是外觀，中心線算碰撞
 * - 車子（car.ts）：街機風操控、甩尾、草地減速、軟牆（擦牆會順著滑過去）、塵土／輪胎煙／火花
 * - AI（ai.ts）：沿著賽道往前看、依彎道急緩調整速度
 * - 音效（sound.ts）：引擎（換檔）、輪胎尖叫、草地、風切、擦牆、撞牆、倒數、圈數、完賽、按鈕
 * - 這裡：比賽流程（按 GO → 倒數 → 3 圈 → 名次、圈速、完賽）、追車攝影機、HUD、重生
 *
 * 操作：W／↑ 油門、S／↓ 煞車（停下後倒車）、A D／← → 轉向、空白鍵 手煞車（甩尾）、R 重生、C 切換視角、V 電影感、M 靜音、
 *       Enter 開始／再跑一次、T 換賽道（開始畫面）
 */
import type { Entity } from '@engine/ecs';
import { Vector3 } from '@engine/math';
import { create, spawn } from '@engine/render';
import { Transform, create as sceneCreate, load, math, previewScene, spawnSceneFile } from '@engine/scene';
import type { UILabel } from '@engine/ui2d';
import { AI_PROFILES, AIDriver, CATCH_UP, CATCH_UP_GAP } from './ai';
import { CAR_RADIUS, Car, type CarControls, DEFAULT_SPEC } from './car';
import { engine, input, scenes, ui, world } from './engine';
import { cinematicOn, setCinematic } from './cinematic';
import { mountainMesh } from './scenery';
import { AIEngineAudio, PlayerAudio, playMusic, preloadSounds, sfx, toggleMute } from './sound';
import { TRACKS, loadRaceTrack, trackFromUrl } from './track';

/** 圈數 */
const LAPS = 3;
/** 倒數秒數 */
const COUNTDOWN = 3;

/** 這次跑的賽道（?track=名稱） */
const trackName = trackFromUrl();
const { track, scene: trackScene } = await loadRaceTrack(trackName);

interface Racer {
  name: string;
  car: Car;
  ai: AIDriver | null;
  /** 跑了多遠（公尺，起跑線是 0；起跑格在線後面所以一開始是負的） */
  progress: number;
  lastS: number;
  /** 每一圈的時間（秒） */
  laps: number[];
  lapStart: number;
  /** 完賽時間（秒）；還沒完賽是 null */
  finish: number | null;
  /** 卡住偵測：上次記錄的進度與時間 */
  checkProgress: number;
  checkTime: number;
  /** 原本的極速（追趕平衡從這個值調整） */
  baseSpeed: number;
}

let racers: Racer[] = [];
let camera: Entity | undefined;
/** 比賽時間（GO 之後開始算） */
let clock = -COUNTDOWN;
/** ready：等玩家按 GO（攝影機繞著車子轉）；countdown：倒數；racing：比賽中；finished：玩家完賽 */
let state: 'ready' | 'countdown' | 'racing' | 'finished' = 'ready';
let viewMode: 'chase' | 'high' = 'chase';
let wrongWay = 0;
let shake = 0;
/** 聲音（按 GO 之後才建立：瀏覽器要先有使用者操作才能出聲） */
let playerAudio: PlayerAudio | null = null;
let aiAudio: AIEngineAudio[] = [];
/** 倒數上一次嗶的數字 */
let lastBeep = 0;

// ───────── 場景：賽道與車子 ─────────

function buildTrack(): void {
  // 程序生成工具烘焙的賽道：地面、路面、路肩、草地、護欄、起跑線、門架、樹（public/prefabs/procgen/<名稱>.xml）
  spawnSceneFile(world, trackScene);
  // 遠山（不投射陰影，霧會把它淡化）：圍著賽道的中心
  let x0 = Infinity;
  let z0 = Infinity;
  let x1 = -Infinity;
  let z1 = -Infinity;
  for (let i = 0; i < track.count; i++) {
    x0 = Math.min(x0, track.px[i]);
    x1 = Math.max(x1, track.px[i]);
    z0 = Math.min(z0, track.pz[i]);
    z1 = Math.max(z1, track.pz[i]);
  }
  spawn.mesh(world, {
    geometry: create.geometry(mountainMesh((x0 + x1) / 2, (z0 + z1) / 2)),
    material: { standard: { color: '#ffffff', roughness: 1, metalness: 0, vertexColors: true } },
  });
}

/** 換下一條賽道（重新載入頁面，網址加上 ?track=名稱） */
function nextTrack(): void {
  const i = TRACKS.findIndex(([n]) => n === trackName);
  const url = new URL(location.href);
  url.searchParams.delete('procgen');
  url.searchParams.set('track', TRACKS[(i + 1) % TRACKS.length][0]);
  location.href = url.toString();
}

/** 建立 4 輛車（第一輛是玩家，紅色）並放到起跑格；AI 的設定在 ai.ts 的 AI_PROFILES */
function createRacers(): void {
  for (const r of racers) r.car.dispose();
  const entries = [{ name: '你', color: '#e23b3b', speed: 1, skill: 0, lane: 0 }, ...AI_PROFILES];
  racers = entries.map((p, i) => {
    const spec = { ...DEFAULT_SPEC, maxSpeed: DEFAULT_SPEC.maxSpeed * p.speed };
    const car = new Car(world, track, p.color, spec);
    const ai = i === 0 ? null : new AIDriver(car, track, p.skill, p.lane);
    return {
      name: p.name,
      car,
      ai,
      progress: 0,
      lastS: 0,
      laps: [],
      lapStart: 0,
      finish: null,
      checkProgress: 0,
      checkTime: 0,
      baseSpeed: spec.maxSpeed,
    };
  });
  resetRace();
}

/**
 * 回到起跑格
 * @param countdown true：直接開始倒數（再跑一次）；false：等玩家按 GO
 */
function resetRace(countdown = false): void {
  clock = -COUNTDOWN;
  state = countdown ? 'countdown' : 'ready';
  lastBeep = 0;
  wrongWay = 0;
  // 起跑格：起跑線後面兩排交錯；玩家在第三格（前面有兩輛 AI 可以追，後面一輛）
  const grid = [
    [-21, -3], // 玩家
    [-7, -3],
    [-14, 3],
    [-28, 3],
  ];
  racers.forEach((r, i) => {
    const [back, lateral] = grid[i];
    r.car.place(track.length + back, lateral);
    r.progress = back;
    r.lastS = r.car.at.s;
    r.laps = [];
    r.lapStart = 0;
    r.finish = null;
    r.checkProgress = r.progress;
    r.checkTime = 0;
  });
  snapCamera();
}

/**
 * 開始畫面、完賽結果：顯示與否完全依比賽狀態決定（每幀更新），兩個不會同時出現；
 * 介面檔重新載入（元件回到預設狀態）時也會馬上改回正確的樣子
 */
function updateOverlays(): void {
  const start = ui.get('start');
  const results = ui.get('results');
  if (start && start.visible !== (state === 'ready')) start.visible = state === 'ready';
  if (results && results.visible !== (state === 'finished')) results.visible = state === 'finished';
  // 載入完成（賽道、車子都建好了）：「載入中…」換成 GO
  const ready = racers.length > 0;
  for (const [id, show] of [
    ['loading', !ready],
    ['goBtn', ready],
    ['goHint', ready],
  ] as const) {
    const el = ui.get(id);
    if (el && el.visible !== show) el.visible = show;
  }
  // 開始畫面顯示這次的賽道（介面檔重新載入時也補上）
  const trackBtn = ui.get<UILabel>('trackBtn');
  const label = `賽道：${TRACKS.find(([n]) => n === trackName)![1]}（T 換）`;
  if (trackBtn && trackBtn.text !== label) trackBtn.setText(label);
}

/** 按 GO：開始倒數，開始播放引擎聲 */
function startRace(): void {
  if (state !== 'ready' || !racers.length) return;
  sfx('click');
  state = 'countdown';
  clock = -COUNTDOWN;
  lastBeep = 0;
  snapCamera();
  playMusic();
  if (!playerAudio) {
    playerAudio = new PlayerAudio();
    aiAudio = racers.filter((r) => r.ai).map((r) => new AIEngineAudio(r.car));
  }
}

function stopAudio(): void {
  playerAudio?.stop();
  for (const a of aiAudio) a.stop();
  playerAudio = null;
  aiAudio = [];
}

// ───────── 每幀 ─────────

const NO_INPUT: CarControls = { throttle: 0, steer: 0, handbrake: false };

function playerControls(): CarControls {
  const key = (...ids: string[]) => ids.some((id) => input.isDown(id));
  const throttle = (key('KeyW', 'ArrowUp') ? 1 : 0) - (key('KeyS', 'ArrowDown') ? 1 : 0);
  const steer = (key('KeyD', 'ArrowRight') ? 1 : 0) - (key('KeyA', 'ArrowLeft') ? 1 : 0);
  return { throttle, steer, handbrake: key('Space') };
}

/** 放回賽道中央（目前的位置往前一點），車頭朝行進方向 */
function respawn(r: Racer): void {
  if (!r.ai) sfx('whoosh', 0.7);
  r.car.place(r.car.at.s + 2, 0);
  r.lastS = r.car.at.s;
  r.checkTime = 0;
  r.checkProgress = r.progress;
}

function step(dt: number): void {
  const racing = state === 'racing' || state === 'finished';
  for (const r of racers) {
    // 倒數時不能動；AI 完賽後繼續開，玩家完賽後放開油門慢慢停下
    let controls = NO_INPUT;
    if (racing) controls = r.ai ? r.ai.drive(dt) : r.finish === null ? playerControls() : NO_INPUT;
    r.car.update(controls, dt);
  }
  collideCars();
}

/** 車子之間：圓形分開、交換撞擊方向的速度 */
function collideCars(): void {
  for (let i = 0; i < racers.length; i++)
    for (let j = i + 1; j < racers.length; j++) {
      const a = racers[i].car;
      const b = racers[j].car;
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const d = Math.hypot(dx, dz);
      const min = CAR_RADIUS * 2;
      if (d >= min || d < 1e-4) continue;
      const nx = dx / d;
      const nz = dz / d;
      const push = (min - d) / 2;
      a.x -= nx * push;
      a.z -= nz * push;
      b.x += nx * push;
      b.z += nz * push;
      const rel = (b.vx - a.vx) * nx + (b.vz - a.vz) * nz;
      if (rel < 0) {
        const imp = -rel * 0.65;
        a.vx -= nx * imp;
        a.vz -= nz * imp;
        b.vx += nx * imp;
        b.vz += nz * imp;
      }
    }
}

/** 進度、圈數、完賽、卡住重生 */
function updateRace(dt: number): void {
  for (const r of racers) {
    const s = r.car.at.s;
    let delta = s - r.lastS;
    if (delta > track.length / 2) delta -= track.length;
    if (delta < -track.length / 2) delta += track.length;
    r.lastS = s;
    if (state === 'ready' || state === 'countdown' || r.finish !== null) continue;
    const lapBefore = Math.floor(r.progress / track.length);
    r.progress += delta;
    const lapNow = Math.floor(r.progress / track.length);
    if (lapNow > lapBefore && lapNow >= 1 && lapNow > r.laps.length) {
      r.laps.push(clock - r.lapStart);
      r.lapStart = clock;
      if (r.laps.length >= LAPS) {
        r.finish = clock;
        if (!r.ai) finishRace();
      } else if (!r.ai) sfx('lap', 0.8);
    }
    // 追趕平衡：領先玩家太多就稍微放慢，落後太多就稍微加快（玩家完賽後不再調整）
    if (r.ai && racers[0].finish === null) {
      const gap = r.progress - racers[0].progress;
      const k = gap > CATCH_UP_GAP ? 1 - CATCH_UP : gap < -CATCH_UP_GAP ? 1 + CATCH_UP : 1;
      r.car.spec.maxSpeed = r.baseSpeed * k;
    }
    // AI 卡住（3 秒沒前進 5 公尺）：重生
    r.checkTime += dt;
    if (r.checkTime > 3) {
      if (r.ai && r.progress - r.checkProgress < 5) respawn(r);
      r.checkTime = 0;
      r.checkProgress = r.progress;
    }
  }
}

/** 名次：完賽的依完賽時間，其他依進度 */
function standings(): Racer[] {
  return [...racers].sort((a, b) => {
    if (a.finish !== null && b.finish !== null) return a.finish - b.finish;
    if (a.finish !== null) return -1;
    if (b.finish !== null) return 1;
    return b.progress - a.progress;
  });
}

const fmt = (t: number) => {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(2).padStart(5, '0')}`;
};

function finishRace(): void {
  state = 'finished';
  sfx('finish', 0.9);
  const player = racers[0];
  const place = standings().indexOf(player) + 1;
  const best = Math.min(...player.laps);
  ui.require<UILabel>('resultTitle').setText(place === 1 ? '🏆 第 1 名！' : `第 ${place} 名`);
  ui.require<UILabel>('resultText').setText(
    `總時間 ${fmt(player.finish ?? 0)}\n最佳單圈 ${fmt(best)}\n\n${player.laps.map((t, i) => `第 ${i + 1} 圈  ${fmt(t)}`).join('\n')}`,
  );
}

// ───────── 攝影機 ─────────

const camPos = new Vector3();
const camLook = new Vector3();
const _want = new Vector3();
const _look = new Vector3();

function cameraTarget(): void {
  const car = racers[0].car;
  const fx = -Math.sin(car.heading);
  const fz = -Math.cos(car.heading);
  if (viewMode === 'chase') {
    _want.set(car.x - fx * 8.5, 3.6, car.z - fz * 8.5);
    _look.set(car.x + fx * 6, 1, car.z + fz * 6);
  } else {
    _want.set(car.x - fx * 18, 16, car.z - fz * 18);
    _look.set(car.x + fx * 8, 0, car.z + fz * 8);
  }
}

/** 攝影機直接跳到車子後面（開始、重來時） */
function snapCamera(): void {
  if (!racers.length) return;
  cameraTarget();
  camPos.copy(_want);
  camLook.copy(_look);
}

/** 等開始時：攝影機慢慢繞著玩家的車轉 */
function orbitTarget(time: number): void {
  const car = racers[0].car;
  const a = time * 0.25 + Math.PI * 0.75;
  _want.set(car.x + Math.sin(a) * 8.5, 2.6, car.z + Math.cos(a) * 8.5);
  _look.set(car.x, 0.8, car.z);
}

function updateCamera(dt: number, time: number): void {
  if (camera === undefined) return;
  if (state === 'ready') orbitTarget(time);
  else cameraTarget();
  const k = 1 - Math.exp(-dt * (viewMode === 'chase' ? 6 : 3));
  camPos.lerp(_want, k);
  camLook.lerp(_look, 1 - Math.exp(-dt * 10));
  const t = world.get(camera, Transform);
  if (!t) return;
  t.position.copy(camPos);
  if (shake > 0) {
    t.position.x += (Math.random() - 0.5) * shake;
    t.position.y += (Math.random() - 0.5) * shake;
    shake = Math.max(0, shake - dt * 2);
  }
  math.lookAt(t, camLook);
}

// ───────── HUD ─────────

let hudTimer = 0;
function updateHud(dt: number): void {
  hudTimer += dt;
  const banner = ui.require<UILabel>('banner');
  if (state === 'ready') banner.visible = false;
  else if (state === 'countdown') {
    const n = Math.ceil(-clock);
    banner.setText(n > 0 ? String(n) : 'GO!');
    banner.visible = true;
  } else if (clock < 1 && state === 'racing') {
    banner.setText('GO!');
    banner.visible = true;
  } else if (wrongWay > 1 && state === 'racing') {
    banner.setText('逆向！按 R 重生');
    banner.visible = true;
  } else banner.visible = false;
  if (hudTimer < 0.1) return;
  hudTimer = 0;
  const player = racers[0];
  const lap = Math.min(LAPS, Math.max(1, player.laps.length + 1));
  ui.require<UILabel>('lap').setText(`第 ${lap} / ${LAPS} 圈`);
  ui.require<UILabel>('pos').setText(`名次 ${standings().indexOf(player) + 1} / ${racers.length}`);
  const time = player.finish ?? Math.max(0, clock);
  ui.require<UILabel>('time').setText(fmt(time));
  ui.require<UILabel>('best').setText(player.laps.length ? `最佳 ${fmt(Math.min(...player.laps))}` : '最佳 --:--.--');
  ui.require<UILabel>('speed').setText(String(Math.round(Math.abs(player.car.speed) * 3.6)));
  ui.require<UILabel>('surface').setText(player.car.onGrass ? '草地：減速' : '');
}

// ───────── 主迴圈 ─────────

/** 每一小步最多 1/120 秒：高速時也不會一步跨過護欄 */
const SUB_STEP = 1 / 120;

engine.on('update', (time) => {
  if (!racers.length) return;
  const dt = Math.min(time.delta, 1 / 20);
  if (input.wasPressed('KeyC')) viewMode = viewMode === 'chase' ? 'high' : 'chase';
  if (input.wasPressed('KeyV')) setCinematic(!cinematicOn(), racers[0].car.root);
  if (input.wasPressed('KeyR') && state === 'racing') respawn(racers[0]);
  if (input.wasPressed('KeyM')) toggleMute();
  if (input.wasPressed('KeyT') && state === 'ready') nextTrack();
  if (input.wasPressed('Enter')) {
    if (state === 'ready') startRace();
    else if (state === 'finished') restart();
  }

  if (state !== 'ready') clock += dt;
  // 倒數：3、2、1 各嗶一聲，GO 是高音
  if (state === 'countdown') {
    const n = Math.ceil(-clock);
    if (n > 0 && n !== lastBeep) {
      lastBeep = n;
      sfx('beep', 0.7);
    }
    if (clock >= 0) {
      state = 'racing';
      sfx('go', 0.8);
    }
  }
  const steps = Math.max(1, Math.ceil(dt / SUB_STEP));
  for (let i = 0; i < steps; i++) step(dt / steps);
  updateRace(dt);

  // 逆向：沿著賽道方向的速度是負的
  const p = racers[0].car;
  const along = p.vx * p.at.tx + p.vz * p.at.tz;
  const wasWrong = wrongWay > 1;
  wrongWay = along < -3 ? wrongWay + dt : 0;
  if (!wasWrong && wrongWay > 1 && state === 'racing') sfx('warn', 0.6);
  if (p.impact > 3) shake = Math.min(0.5, p.impact * 0.04);

  for (const r of racers) r.car.sync();
  updateCamera(dt, time.elapsed);
  updateHud(dt);
  updateOverlays();
  playerAudio?.update(p, dt, state === 'racing' || state === 'finished');
  for (const a of aiAudio) a.update();
});

/** 再跑一次：直接倒數 */
function restart(): void {
  sfx('click');
  resetRace(true);
}

ui.setHandlers({ go: () => startRace(), restart, track: nextTrack });

scenes.register(
  sceneCreate.sceneFromFile('main', await load.sceneFile('scenes/main.xml'), {
    setup(_w, spawned) {
      camera = spawned.entities.get('camera');
      buildTrack();
      createRacers();
      // 電影感預設關閉（按 V 開啟；景深對焦在玩家的車上）
      setCinematic(false, racers[0].car.root);
    },
    teardown() {
      stopAudio();
      for (const r of racers) r.car.dispose();
      racers = [];
      camera = undefined;
    },
  }),
);
// 音效先下載（按 GO 後馬上能播）；天空的 HDR 全景圖由場景檔的 environment 載入（載入場景前先下載）
await preloadSounds();
scenes.load(previewScene() ?? 'main');

engine.start();
