/**
 * hero-museum：螺旋藝廊。圓形塔樓中間是挑空的中庭，螺旋梯沿著外牆往上繞，作品（public/works）依序掛在牆上。
 *
 * - 建築（tower.ts）：樓梯、外牆、玻璃欄杆、扶手都用程式產生；天窗的光往下投射陰影
 * - 參觀：W／S（↑／↓）沿著樓梯上下走（不會轉視角），拖曳滑鼠或 A／D 旋轉視角；點一幅畫走到它前面看
 * - 看畫時：←／→ 上一件、下一件，Esc 或「回到樓梯」繼續走（A／D 或拖曳也會回到樓梯）
 * - 自動導覽（T）：從目前的位置往上，在每幅畫前停留幾秒
 */
import type { Entity } from '@engine/ecs';
import { Color, Vector3 } from '@engine/math';
import { create, spawn } from '@engine/render';
import { Transform, create as sceneCreate, load, math, previewScene } from '@engine/scene';
import type { UIButton, UILabel } from '@engine/ui2d';
import { assets, engine, input, render, scenes, ui, world } from './engine';
import {
  INNER_R,
  type MeshData,
  WALK_R,
  WALL_R,
  WORK_HEIGHT,
  WORK_SIZE,
  balustersMesh,
  carpetMesh,
  carpetTrimMesh,
  cylinderMesh,
  framesMesh,
  handrailMesh,
  LABEL_COLS,
  LABEL_H,
  LABEL_W,
  labelText,
  labelsMesh,
  pictureLightsMesh,
  lampGlowMesh,
  lampWashMesh,
  helixBand,
  stairHeight,
  stairsMesh,
  stepCount,
  topAngle,
  towerHeight,
  workAngle,
  workTitle,
} from './tower';
import { LightShaft } from './lightShaft';
import { WORKS } from './works';

const STEPS = stepCount(WORKS.length);
const TOP = topAngle(WORKS.length);
const HEIGHT = towerHeight(WORKS.length);
/** 眼睛的高度 */
const EYE = 1.62;
/** 走路速度（公尺／秒，沿著走道） */
const WALK_SPEED = 1.6;

// ───────── 建築 ─────────

const vc = (roughness: number, extra: Record<string, unknown> = {}) => ({
  standard: { color: '#ffffff', roughness, vertexColors: true, ...extra },
});
const mesh = (data: MeshData, material: object, cast = true) =>
  spawn.mesh(world, {
    geometry: create.geometry(data),
    material: material as never,
    castShadow: cast,
    receiveShadow: true,
  });

/** 提示卡的編號圖集：每格一張卡（黑底、白字置中），格子的比例和卡片一樣 */
const labelAtlas = (() => {
  let cached: ReturnType<typeof create.texture> | undefined;
  return (count: number) => {
    if (cached) return cached;
    const cw = 384;
    const ch = Math.round((cw * LABEL_H) / LABEL_W);
    const rows = Math.ceil(count / LABEL_COLS);
    const c = document.createElement('canvas');
    c.width = cw * LABEL_COLS;
    c.height = ch * rows;
    const g = c.getContext('2d')!;
    g.fillStyle = '#141414';
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = '#f4f1ea';
    g.font = `600 ${Math.round(ch * 0.56)}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (let i = 0; i < count; i++) {
      const x = (i % LABEL_COLS) * cw + cw / 2;
      const y = Math.floor(i / LABEL_COLS) * ch + ch / 2;
      g.fillText(labelText(i), x, y + ch * 0.03);
    }
    cached = create.texture(c);
    return cached;
  };
})();

/** 畫燈打下來的光：燈罩下方最亮，往下扇形散開、越來越淡 */
function lampWashTexture() {
  const w = 128;
  const h = 256;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  const img = g.createImageData(w, h);
  for (let y = 0; y < h; y++) {
    const v = y / (h - 1); // 0 是上面（燈罩）
    const spread = 0.16 + 0.34 * v ** 0.7; // 光往下散開
    const fall = (1 - v) ** 1.6 * Math.min(1, v / 0.02); // 往下淡出；最上面一小段淡入
    for (let x = 0; x < w; x++) {
      const u = (x / (w - 1) - 0.5) / spread;
      const across = Math.exp(-(u ** 4)); // 中間平、邊緣柔和
      const a = Math.min(1, across * fall);
      const k = (y * w + x) * 4;
      img.data[k] = img.data[k + 1] = img.data[k + 2] = 255;
      img.data[k + 3] = Math.round(a * 255);
    }
  }
  g.putImageData(img, 0, 0);
  return create.texture(c);
}

/** 牆面的灰泥質感（畫布上畫細微的雜點，白色乘上材質顏色） */
function plasterTexture() {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  const img = g.createImageData(size, size);
  let seed = 5;
  for (let i = 0; i < img.data.length; i += 4) {
    seed = (seed * 16807) % 2147483647;
    const v = 244 + ((seed / 2147483647) * 2 - 1) * 5;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  return create.texture(c);
}

/** 地毯的織紋：細密的經緯線與絨毛的雜點（白色乘上材質的紅色） */
function carpetTexture() {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d')!;
  const img = g.createImageData(size, size);
  let seed = 9;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const weave = (x % 4 < 2 ? 0 : 10) + (y % 4 < 2 ? 0 : 8);
      // 兩側各有一條較深的邊線（地毯的織邊）
      const border = x < 14 || x > size - 15 ? -40 : x < 20 || x > size - 21 ? 18 : 0;
      const v = 205 + weave + border + (rand() * 2 - 1) * 22;
      const i = (y * size + x) * 4;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = Math.max(0, Math.min(255, v));
      img.data[i + 3] = 255;
    }
  g.putImageData(img, 0, 0);
  return create.texture(c);
}

/** 作品的實體 → 第幾件 */
const workOf = new Map<Entity, number>();
let sculpture: Entity | undefined;
/** 天窗灑下來的光柱 */
let shaft: LightShaft | null = null;

function buildMuseum(): void {
  // 地板（深色拋光石材）與中庭地面的圓形圖案
  spawn.mesh(world, {
    geometry: { circle: [WALL_R, 96] },
    material: { standard: { color: '#3b3632', roughness: 0.32, metalness: 0.05 } },
    rotation: [-Math.PI / 2, 0, 0],
    receiveShadow: true,
  });
  spawn.mesh(world, {
    geometry: { circle: [INNER_R - 0.3, 96] },
    material: { standard: { color: '#5a524a', roughness: 0.25 } },
    rotation: [-Math.PI / 2, 0, 0],
    position: [0, 0.005, 0],
    receiveShadow: true,
  });
  // 外牆（從裡面看）：灰泥
  mesh(
    cylinderMesh(WALL_R, 0, HEIGHT, true, new Color('#f1ebe1'), 24),
    {
      standard: { color: '#f3ede3', roughness: 0.95, vertexColors: true, map: plasterTexture(), repeat: [1, 1] },
    },
    false,
  );
  // 樓梯
  mesh(stairsMesh(STEPS), vc(0.6));
  // 紅地毯（織紋貼圖，每公尺重複 2 次）、兩側的金色滾邊、每一階的黃銅壓條
  mesh(
    carpetMesh(STEPS, new Color('#ffffff')),
    {
      standard: { color: '#8e1620', roughness: 0.95, map: carpetTexture(), repeat: [1, 2] },
    },
    false,
  );
  mesh(carpetTrimMesh(STEPS, new Color('#c49a45')), vc(0.35, { metalness: 0.8 }), false);
  // 中庭的玻璃欄杆（雙面、半透明）、扶手（黃銅）、立柱
  spawn.mesh(world, {
    geometry: create.geometry(helixBand(STEPS, INNER_R + 0.04, 0.05, 1.0, new Color('#cfe6f0'))),
    material: {
      standard: {
        color: '#d8eef7',
        roughness: 0.05,
        metalness: 0.1,
        transparent: true,
        opacity: 0.16,
        vertexColors: true,
      },
    },
  });
  mesh(handrailMesh(STEPS, INNER_R + 0.04, 1.04, 0.06, new Color('#b8893c')), vc(0.3, { metalness: 0.75 }));
  mesh(balustersMesh(STEPS, INNER_R + 0.04, 1.0, new Color('#4a4640')), vc(0.4, { metalness: 0.5 }));
  // 天花板與天窗（中庭正上方發光）
  spawn.mesh(world, {
    geometry: { circle: [WALL_R, 96] },
    material: { standard: { color: '#e9e3d9', roughness: 0.9, side: 'double' } },
    rotation: [Math.PI / 2, 0, 0],
    position: [0, HEIGHT, 0],
  });
  spawn.mesh(world, {
    geometry: { circle: [INNER_R + 0.4, 64] },
    material: { standard: { color: '#ffffff', emissive: '#f4f8ff', emissiveIntensity: 4.5 } },
    rotation: [Math.PI / 2, 0, 0],
    position: [0, HEIGHT - 0.02, 0],
  });
  // 從天窗往下打的光柱（體積光）：只到雕塑上方（雕塑中心 HEIGHT × 0.45，外半徑約 1.3）
  shaft = new LightShaft(world, HEIGHT - 0.05, INNER_R + 0.4, HEIGHT * 0.45 + 1.5);
  // 中庭懸吊的雕塑（金色、慢慢旋轉）與吊線
  sculpture = spawn.mesh(world, {
    geometry: { torusKnot: [1.0, 0.28] },
    material: { standard: { color: '#d6a74a', roughness: 0.28, metalness: 0.85 } },
    position: [0, HEIGHT * 0.45, 0],
    castShadow: true,
  });
  spawn.mesh(world, {
    geometry: { cylinder: [0.01, HEIGHT * 0.55 - 1.3, 6] },
    material: '#2b2b2b',
    position: [0, HEIGHT * 0.45 + 1.3 + (HEIGHT * 0.55 - 1.3) / 2, 0],
  });
  // 作品：畫框（深色木頭）與畫燈各自合成一個網格（一次繪製），畫各自一張貼圖
  mesh(framesMesh(WORKS.length, 0.04, new Color('#2a211b')), vc(0.5, { metalness: 0.1 }), false);
  // 作品編號提示卡（黑底白字 No.001），畫框右下角的右邊、底部對齊；全部一個網格、一張圖集
  spawn.mesh(world, {
    geometry: create.geometry(labelsMesh(WORKS.length)),
    material: {
      standard: {
        color: '#ffffff',
        roughness: 0.9,
        map: labelAtlas(WORKS.length),
        // 帶一點自發光：樓梯光線暗的地方字也看得清楚
        emissive: '#ffffff',
        emissiveMap: labelAtlas(WORKS.length),
        emissiveIntensity: 0.25,
      },
    },
    receiveShadow: true,
  });
  // 畫燈：黃銅的底座、支架、燈罩；燈罩底面發光；燈光往下打在畫上（疊加發光的扇形光）
  mesh(pictureLightsMesh(WORKS.length, new Color('#b8903f')), vc(0.3, { metalness: 0.9 }), false);
  mesh(lampGlowMesh(WORKS.length, new Color('#111111')), vc(0.5, { emissive: '#fff0d0', emissiveIntensity: 5 }), false);
  spawn.mesh(world, {
    geometry: create.geometry(lampWashMesh(WORKS.length)),
    material: {
      basic: {
        color: '#ffe3b8',
        map: lampWashTexture(),
        transparent: true,
        opacity: 0.3,
        blending: 'additive',
        depthWrite: false,
      },
    },
    renderOrder: 3,
  });
  WORKS.forEach((file, i) => {
    const a = workAngle(i);
    const y = stairHeight(a) + WORK_HEIGHT;
    const facing = Math.atan2(-Math.cos(a), -Math.sin(a)); // 面向中庭
    const url = `works/${file}`;
    const canvas = spawn.mesh(world, {
      geometry: { plane: WORK_SIZE },
      // 畫自己帶一點亮度（像畫燈打在上面），走道光線比較暗的地方也看得清楚
      material: {
        standard: {
          color: '#ffffff',
          // 霧面（畫布、版畫紙不反光）：粗糙度 1、幾乎不反射環境貼圖（天窗的亮光才不會蓋住畫）
          roughness: 1,
          envMapIntensity: 0.15,
          map: url,
          emissive: '#ffffff',
          emissiveMap: url,
          emissiveIntensity: 0.15,
        },
      },
      position: [Math.cos(a) * (WALL_R - 0.075), y, Math.sin(a) * (WALL_R - 0.075)],
      rotation: [0, facing, 0],
      receiveShadow: true,
    });
    workOf.set(canvas, i);
  });
  // 燈光：沿著螺旋每半圈一盞暖色的燈（照亮走道與畫；環境光由環境貼圖負責，燈不用多，每個畫面要算的燈少）
  for (let a = Math.PI / 2; a < TOP; a += Math.PI) {
    spawn.light(world, {
      kind: 'point',
      color: '#ffe8cc',
      intensity: 10,
      distance: 13,
      position: [Math.cos(a) * 4, stairHeight(a) + 3.3, Math.sin(a) * 4],
    });
  }
  // 天窗的光：從上往下，投射樓梯、欄杆、雕塑的陰影
  spawn.light(world, {
    kind: 'directional',
    color: '#f4f6ff',
    intensity: 3.4,
    castShadow: true,
    shadowMapSize: 2048,
    shadowArea: 15,
    position: [1.2, HEIGHT + 12, 0.8],
    target: [0, 0, 0],
  });
}

// ───────── 參觀：走路、看畫、自動導覽 ─────────

let camera: Entity | undefined;
/** 走在螺旋上的位置（角度） */
let theta = 0.26;
/** 視線：相對行進方向往牆的那一側轉多少（弧度），上下仰角 */
let yaw = -0.95;
let pitch = 0.08;
/** 正在看的作品（null 是在走路） */
let focus: number | null = null;
/** 自動導覽：下一次換畫的時間 */
let touring = false;
let tourTimer = 0;
const TOUR_DWELL = 4.5;

const camPos = new Vector3();
const camLook = new Vector3();
const wantPos = new Vector3();
const wantLook = new Vector3();
let firstFrame = true;

/** 走路時的攝影機位置與視線 */
function walkTarget(): void {
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  wantPos.set(c * WALK_R, stairHeight(theta) + EYE, s * WALK_R);
  // 行進方向（θ 增加）與往牆的方向
  const tx = -s;
  const tz = c;
  const hx = tx * Math.cos(yaw) + c * Math.sin(yaw);
  const hz = tz * Math.cos(yaw) + s * Math.sin(yaw);
  wantLook.set(
    wantPos.x + hx * Math.cos(pitch),
    wantPos.y + Math.sin(pitch) + 0.08, // 往上走：視線稍微往上
    wantPos.z + hz * Math.cos(pitch),
  );
}

/** 看畫時：站在畫的正前方 2.3 公尺 */
function focusTarget(i: number): void {
  const a = workAngle(i);
  const y = stairHeight(a) + WORK_HEIGHT;
  // 稍微往下看：畫在畫面裡偏上，下方的作品資訊不會擋到畫
  wantPos.set(Math.cos(a) * (WALL_R - 2.6), y - 0.05, Math.sin(a) * (WALL_R - 2.6));
  wantLook.set(Math.cos(a) * WALL_R, y - 0.32, Math.sin(a) * WALL_R);
}

/** 目前位置最近的作品 */
const nearestWork = () => Math.max(0, Math.min(WORKS.length - 1, Math.round(theta / ((Math.PI * 2) / 12) - 0.5)));

function showWork(i: number): void {
  focus = Math.max(0, Math.min(WORKS.length - 1, i));
  ui.require<UILabel>('workTitle').setText(workTitle(WORKS[focus]));
  ui.require<UILabel>('workIndex').setText(`第 ${focus + 1} / ${WORKS.length} 件`);
}

/** 回到樓梯：站在那幅畫前面，視線維持正對著牆（和看畫時同一個方向，畫面不會跳） */
function leaveWork(): void {
  if (focus === null) return;
  theta = workAngle(focus);
  yaw = Math.PI / 2;
  pitch = -0.08;
  focus = null;
}

function setTouring(on: boolean): void {
  touring = on;
  tourTimer = 0;
  ui.require<UIButton>('tourBtn').setText(on ? '■ 停止導覽' : '▶ 自動導覽');
  if (on) showWork(focus ?? nearestWork());
}

/** 點一下畫面（按下到放開幾乎沒移動）；拖曳是環顧，不算點擊 */
let press: { x: number; y: number } | null = null;
let last = { x: 0, y: 0 };
function handlePointer(): void {
  const p = input.pointer;
  if (input.wasPressed('Mouse:Left')) {
    press = { x: p.x, y: p.y };
    last = { x: p.x, y: p.y };
  }
  if (input.isDown('Mouse:Left') && press) {
    const dx = p.x - last.x;
    const dy = p.y - last.y;
    last = { x: p.x, y: p.y };
    if (Math.hypot(p.x - press.x, p.y - press.y) > 6) {
      // 拖曳：環顧（看畫時拖曳就回到走路）
      if (focus !== null) leaveWork();
      if (touring) setTouring(false);
      yaw -= dx * 0.004; // 往右拖：視線往右轉
      pitch = Math.max(-0.9, Math.min(0.9, pitch - dy * 0.003));
    }
  }
  if (input.wasReleased('Mouse:Left') && press) {
    const moved = Math.hypot(p.x - press.x, p.y - press.y);
    press = null;
    if (moved < 6) {
      const hit = render.pick(p.ndcX, p.ndcY, (h) => workOf.has(h.entity));
      if (hit) {
        if (touring) setTouring(false);
        showWork(workOf.get(hit.entity)!);
      }
    }
  }
}

engine.on('update', (time) => {
  if (camera === undefined) return;
  const dt = Math.min(time.delta, 1 / 20);
  const key = (...ids: string[]) => ids.some((id) => input.isDown(id));
  handlePointer();

  // 走路：W／S、↑／↓
  const walk = (key('KeyW', 'ArrowUp') ? 1 : 0) - (key('KeyS', 'ArrowDown') ? 1 : 0);
  if (walk !== 0) {
    if (touring) setTouring(false);
    leaveWork();
    theta = Math.max(0, Math.min(TOP, theta + (walk * WALK_SPEED * dt) / WALK_R));
  }
  // A／D：旋轉視角（A 往左、D 往右）；看畫時按就回到樓梯再轉（和拖曳一樣）
  const turn = (key('KeyD') ? 1 : 0) - (key('KeyA') ? 1 : 0);
  if (turn !== 0) {
    if (touring) setTouring(false);
    leaveWork();
    // yaw 變大是往牆那邊轉；往上走時牆在左手邊，所以往右轉是 yaw 變小
    yaw -= turn * 1.5 * dt;
  }
  // 看畫時：←／→ 上一件、下一件（方向鍵不轉視角）
  if (focus !== null) {
    if (input.wasPressed('ArrowRight')) showWork(focus + 1);
    else if (input.wasPressed('ArrowLeft')) showWork(focus - 1);
  }
  if (input.wasPressed('Escape')) {
    if (touring) setTouring(false);
    leaveWork();
  }
  if (input.wasPressed('KeyT')) setTouring(!touring);

  // 自動導覽：每幅畫停留幾秒；到最後一件就停
  if (touring && focus !== null) {
    tourTimer += dt;
    if (tourTimer > TOUR_DWELL) {
      tourTimer = 0;
      if (focus >= WORKS.length - 1) setTouring(false);
      else showWork(focus + 1);
    }
  }

  // 攝影機：平滑地移到目標
  if (focus !== null) focusTarget(focus);
  else walkTarget();
  if (firstFrame) {
    camPos.copy(wantPos);
    camLook.copy(wantLook);
    firstFrame = false;
  }
  const k = 1 - Math.exp(-dt * (focus !== null ? 2.5 : 8));
  camPos.lerp(wantPos, k);
  camLook.lerp(wantLook, 1 - Math.exp(-dt * (focus !== null ? 3 : 12)));
  const t = world.get(camera, Transform);
  if (t) {
    t.position.copy(camPos);
    math.lookAt(t, camLook);
  }

  // 介面
  ui.require('workPanel').visible = focus !== null;
  ui.require<UILabel>('height').setText(`高度 ${Math.max(0, camPos.y - EYE).toFixed(1)} m`);

  shaft?.update(camPos.x, camPos.z, dt);

  // 雕塑慢慢旋轉
  if (sculpture !== undefined) {
    const st = world.get(sculpture, Transform);
    st?.rotation.setFromAxisAngle(UP, time.elapsed * 0.15);
  }
});
const UP = new Vector3(0, 1, 0);

ui.setHandlers({
  prevWork: () => focus !== null && showWork(focus - 1),
  nextWork: () => focus !== null && showWork(focus + 1),
  backToStairs: () => {
    if (touring) setTouring(false);
    leaveWork();
  },
  tour: () => setTouring(!touring),
});

scenes.register(
  sceneCreate.sceneFromFile('main', await load.sceneFile('scenes/main.xml'), {
    setup(_w, spawned) {
      camera = spawned.entities.get('camera');
      buildMuseum();
    },
    teardown() {
      camera = sculpture = undefined;
      shaft = null;
      workOf.clear();
      firstFrame = true;
    },
  }),
);
// 環境貼圖（scripts/make-env.mjs 產生）：天窗、暖色牆面、深色地板。金屬有反光、陰影裡有柔和的補光
const env = await assets.load('textures/interior.hdr', 'hdr');
render.scene.environment = env;
render.scene.environmentIntensity = 0.22;
scenes.load(previewScene() ?? 'main');

engine.start();
