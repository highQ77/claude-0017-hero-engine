/**
 * official-demo-011-animodel：3D 模型動畫（有骨架的 glTF）的完整用法。
 *
 * 模型是 public/models/Soldier.glb（Mixamo 的骨架，附帶 Idle、Walk、Run、TPose 四個片段）。
 * 六個分頁，每一頁是一個場景（切換分頁時換場景）：
 *   ① 片段（clip）：Model 載入模型與片段，Animator 播放、速度、交叉淡化、循環、暫停
 *   ② 混合樹（blend）：動畫編輯器存的狀態機檔案（anims/soldier.animsm.json），輸入 speed 連續混合 Idle／Walk／Run；
 *      地面依速度往後捲（跑步機）
 *   ③ 圖層（layer）：anims/soldier-upper.animsm.json 的上半身圖層（骨骼遮罩）蓋在走路上，權重跟著輸入
 *   ④ 移動與事件（root）：Soldier 的片段是「原地」動作（Hips 不往前），所以由程式依輸入 speed 移動角色；
 *      混合樹的位置（Walk 1.7、Run 4.3）就是片段裡腳著地時的速度（公尺／秒），腳不會滑。
 *      事件檔案 anims/soldier.animev.json 在著地的那一格發出 step 事件（自動播放腳步聲），程式在腳的位置留下腳印。
 *      片段本身會往前走（Mixamo 下載時不勾 In Place）時改用 Animator 的 rootMotion: 'apply'，不用自己移動。
 *   ⑤ 行為樹（bt）：ai/soldier.bt.json 用動畫節點驅動同一個狀態機，程式不用寫邏輯
 *   ⑥ 布娃娃（ragdoll）：physics/ragdolls/soldier.ragdoll.json（物理編輯器做的），點士兵把他打倒，再混回動畫站起來
 *
 * 程式寫的補間、時間軸、create.clip 組動作、程式裡定義的狀態機在 official-demo-001-animation。
 * 介面在 public/ui/scene.xml（左邊的說明面板）；這裡是每一頁的 3D 內容與按鈕的處理函式。
 */
import { Brain } from '@engine/ai';
import {
  AnimationClipEvent,
  AnimationStateMachine,
  type AnimationStateMachineData,
  Animator,
  type AnimatorData,
  blendWeights,
  play,
} from '@engine/animation';
import { Model } from '@engine/assets';
import { type Entity, NULL_ENTITY } from '@engine/ecs';
import { Vector3 } from '@engine/math';
import { Collider, RigidBody } from '@engine/physics';
import { PluginManager } from '@engine/plugins';
import perfMonitor from '@engine/packages/perf-monitor';
import { Ragdoll, RagdollPart } from '@engine/ragdoll';
import { OrbitControl, type OrbitControlData, SceneObject, spawn } from '@engine/render';
import { type Scene, Transform, math } from '@engine/scene';
import * as ui2d from '@engine/ui2d';
import type { UILabel, UIProgressBar, UISelect, UISlider, UIStackView, UIToggle } from '@engine/ui2d';
import { engine, input, physics, ragdolls, render, scenes, ui, world } from './engine';

const MODEL = 'models/Soldier.glb';
const SM = 'anims/soldier.animsm.json';
const SM_UPPER = 'anims/soldier-upper.animsm.json';
const EVENTS = 'anims/soldier.animev.json';
const BT = 'ai/soldier.bt.json';
const RAGDOLL = 'physics/ragdolls/soldier.ragdoll.json';

// ───────── 共用：舞台（燈光、地面）、每頁的攝影機、士兵 ─────────

for (const e of Object.values(spawn.defaultLights(world, { shadows: true }))) scenes.persist(e);
scenes.persist(
  spawn.mesh(world, {
    geometry: { circle: 12 },
    material: '#262c22',
    rotation: [-Math.PI / 2, 0, 0],
    receiveShadow: true,
  }),
);
// 地板的碰撞體（布娃娃那一頁用）
scenes.persist(
  world.spawn(
    Transform.at(0, -0.5, 0),
    Collider.with({ shape: 'cylinder', radius: 12, halfHeight: 0.5, events: false }),
  ),
);

/** 這一頁的攝影機（可以用滑鼠轉動；換頁時跟著場景移除） */
function camera(position: [number, number, number], target: [number, number, number]): Entity {
  const cam = spawn.camera(world, { position, target, fov: 45 });
  world.add(cam, OrbitControl, {
    target: new Vector3(...target),
    minDistance: 2,
    maxDistance: 20,
    maxPolarAngle: Math.PI / 2 - 0.05,
    wheelNeedsFocus: true,
  });
  return cam;
}

/** 一個士兵：模型（片段跟著載入）＋ Animator；yaw 是面向（弧度） */
function soldier(x: number, z: number, yaw: number, animator: Partial<AnimatorData> = {}): Entity {
  const e = world.spawn(
    Transform.at(x, 0, z),
    Model.with({ url: MODEL, castShadow: true }),
    Animator.with({ fade: 0.3, ...animator }),
  );
  math.setRotation(world.require(e, Transform), [0, yaw, 0]);
  return e;
}

/** 混合樹最快的片段（Run）的位置：超過時還是播 Run，速度不再增加 */
const MAX_SPEED = 4.3;
/** 角色這一幀實際的移動速度（公尺／秒）：在 move 狀態時就是輸入 speed（混合樹的位置是片段的移動速度） */
function groundSpeed(sm: AnimationStateMachineData | undefined): number {
  const speed = sm?.state === 'move' ? Number(sm.params.speed) : 0;
  return Math.max(0, Math.min(MAX_SPEED, speed || 0));
}

/** 每幀要做的事（只在目前這一頁執行；換頁時清掉） */
let pageUpdate: ((dt: number) => void) | null = null;
engine.on('update', (time) => pageUpdate?.(time.delta));

/** 標籤的文字有變才更新（每幀呼叫也不會重新排版） */
function text(id: string, value: string): void {
  const label = ui.get<UILabel>(id);
  if (label && label.text !== value) label.setText(value);
}
/** 進度條（0～1） */
function bar(id: string, v: number): void {
  const b = ui.get<UIProgressBar>(id);
  if (b) b.value = Math.round(Math.max(0, Math.min(1, v)) * 100);
}
const num = (id: string) => Number(ui.require<UISlider>(id).value);
const checked = (id: string) => ui.require<UIToggle>(id).checked;
const smOf = (e: Entity): AnimationStateMachineData | undefined =>
  world.isAlive(e) ? world.get(e, AnimationStateMachine) : undefined;

// ───────── ① 播放片段 ─────────

const clipPage = { cut: NULL_ENTITY, fade: NULL_ENTITY };
const clipAnimators = (): AnimatorData[] =>
  [clipPage.cut, clipPage.fade].filter((e) => world.isAlive(e)).map((e) => world.require(e, Animator));

const clipScene: Scene = {
  name: 'clip',
  setup() {
    camera([0, 1.6, -4.6], [0, 0.95, 0]);
    // 士兵面向 -z（模型原本的方向），攝影機在前方看著它們
    const common: Partial<AnimatorData> = {
      play: ui.require<UISelect>('clipName').value,
      speed: num('clipSpeed'),
      loop: checked('clipLoop'),
      paused: checked('clipPaused'),
    };
    clipPage.cut = soldier(0.9, 0, 0, { ...common, fade: 0 });
    clipPage.fade = soldier(-0.9, 0, 0, { ...common, fade: num('clipFade') });
    pageUpdate = () => {
      const a = world.isAlive(clipPage.fade) ? world.get(clipPage.fade, Animator) : undefined;
      if (!a?.current) return text('clipInfo', '載入中…');
      const d = a.duration || 1;
      // 循環時 time 會一直加上去（倒著播時是負的），進度取餘數
      const t = a.loop ? ((a.time % d) + d) % d : a.time;
      text('clipInfo', `${a.current}　${t.toFixed(2)} / ${d.toFixed(2)} 秒${a.finished ? '（播完了）' : ''}`);
      bar('clipProgress', t / d);
    };
  },
};

// ───────── ② 狀態機檔案與混合樹 ─────────

const blendPage = { e: NULL_ENTITY, stripes: [] as Entity[] };

const blendScene: Scene = {
  name: 'blend',
  setup() {
    camera([3.2, 1.7, -2.6], [0, 0.9, 0]);
    blendPage.e = soldier(0, 0, 0);
    world.add(blendPage.e, AnimationStateMachine, {
      src: SM,
      params: { speed: num('blendSpeed'), pose: checked('blendPose') },
    });
    // 地上的橫條：往角色的反方向移動，看起來像跑步機
    blendPage.stripes = Array.from({ length: 14 }, (_, i) =>
      spawn.mesh(world, {
        geometry: { box: [1.6, 0.02, 0.12] },
        material: i % 2 ? '#3d4a33' : '#55663f',
        position: [0, 0.01, -7 + i],
        receiveShadow: true,
      }),
    );
    pageUpdate = (dt) => {
      const sm = smOf(blendPage.e);
      if (!sm?.definition) return;
      // 權重：和引擎混合時用的是同一個函式
      const move = sm.definition.states.move?.blend;
      const w = move ? blendWeights(move, Number(sm.params.speed)) : {};
      const inMove = sm.state === 'move';
      bar('wIdle', inMove ? (w.Idle ?? 0) : 0);
      bar('wWalk', inMove ? (w.Walk ?? 0) : 0);
      bar('wRun', inMove ? (w.Run ?? 0) : 0);
      text('blendState', sm.state ?? '-');
      // 角色面向 -z：地面往 +z 移動，速度和腳步一樣
      const step = groundSpeed(sm) * dt;
      for (const s of blendPage.stripes) {
        const t = world.require(s, Transform);
        t.position.z += step;
        if (t.position.z < -7) t.position.z += 14;
        if (t.position.z > 7) t.position.z -= 14;
      }
    };
  },
};

// ───────── ③ 圖層與骨骼遮罩 ─────────

const layerPage = { base: NULL_ENTITY, upper: NULL_ENTITY };

const layerScene: Scene = {
  name: 'layer',
  setup() {
    camera([0, 1.6, -4.6], [0, 0.95, 0]);
    const speed = num('layerSpeed');
    layerPage.base = soldier(0.9, 0, 0);
    world.add(layerPage.base, AnimationStateMachine, { src: SM, params: { speed } });
    layerPage.upper = soldier(-0.9, 0, 0);
    world.add(layerPage.upper, AnimationStateMachine, {
      src: SM_UPPER,
      params: { speed, raise: checked('layerRaise'), arms: num('layerArms') },
    });
    pageUpdate = () => {
      const sm = smOf(layerPage.upper);
      const l = sm?.layers[0];
      if (!sm || !l) return text('layerInfo', '載入中…');
      text(
        'layerInfo',
        `基本：${sm.state}（speed ${Number(sm.params.speed).toFixed(2)}）\n` +
          `圖層 ${l.name}：${l.state}　權重 ${l.weight.toFixed(2)}`,
      );
    };
  },
};

// ───────── ④ 根骨骼位移與動畫事件 ─────────

const rootPage = {
  e: NULL_ENTITY,
  cam: NULL_ENTITY,
  speed: 0,
  last: new Vector3(),
  prints: [] as Entity[],
  log: [] as string[],
};

const rootScene: Scene = {
  name: 'root',
  setup() {
    rootPage.cam = camera([0, 3.2, -5.5], [0, 0.9, 0]);
    rootPage.speed = 0;
    rootPage.log = [];
    text('eventLog', ' ');
    // events：事件檔案（動畫編輯器的「事件」模式存的）
    rootPage.e = soldier(0, 0, 0, { events: EVENTS });
    world.add(rootPage.e, AnimationStateMachine, { src: SM, params: { speed: 0 } });
    // 地上的格線：看得出角色移動了多少
    spawn.grid(world, { size: 24, divisions: 24, color: '#343c2e', position: [0, 0.005, 0] });
    rootPage.last.set(0, 0, 0);
    pageUpdate = (dt) => {
      const sm = smOf(rootPage.e);
      if (!sm) return;
      const t = world.require(rootPage.e, Transform);
      // 速度：按住 W 加速、S 減速；轉彎：A、D（程式只轉實體，往前走多遠由動畫決定）
      const up = input.isDown('KeyW') || input.isDown('ArrowUp');
      const down = input.isDown('KeyS') || input.isDown('ArrowDown');
      rootPage.speed = Math.max(0, Math.min(MAX_SPEED, rootPage.speed + ((up ? 2.5 : 0) - (down ? 3.5 : 0)) * dt));
      play.setInput(sm, 'speed', rootPage.speed);
      const turn =
        (input.isDown('KeyA') || input.isDown('ArrowLeft') ? 1 : 0) -
        (input.isDown('KeyD') || input.isDown('ArrowRight') ? 1 : 0);
      if (turn) math.rotate(t, [0, turn * 1.8 * dt, 0]);
      // 往面向的方向（模型面向 -z）走：速度和片段的腳步一樣
      const v = groundSpeed(sm) * (checked('rootOn') ? 1 : 0);
      const yaw = 2 * Math.atan2(t.rotation.y, t.rotation.w);
      t.position.x -= Math.sin(yaw) * v * dt;
      t.position.z -= Math.cos(yaw) * v * dt;
      // 走到圓形地面的邊緣時傳回中間
      if (t.position.length() > 11) t.position.set(0, 0, 0);
      // 攝影機跟著角色平移（滑鼠轉的角度保留）
      const move = t.position.clone().sub(rootPage.last);
      rootPage.last.copy(t.position);
      const camT = world.require(rootPage.cam, Transform);
      camT.position.add(move);
      const orbit: OrbitControlData = world.require(rootPage.cam, OrbitControl);
      orbit.target?.add(move);
      text(
        'rootInfo',
        `輸入 speed ${rootPage.speed.toFixed(2)}　移動 ${v.toFixed(2)} 公尺／秒　狀態 ${sm.state ?? '-'}`,
      );
    };
  },
  teardown() {
    for (const p of rootPage.prints) if (world.isAlive(p)) world.destroy(p);
    rootPage.prints = [];
  },
};

// 動畫事件：片段播到標了事件的那一格（腳步聲已經由 AudioPlugin 在角色的位置播放）
const _foot = new Vector3();
world.events.on(AnimationClipEvent, ({ entity, clip, name, string, time }) => {
  if (entity !== rootPage.e || name !== 'step') return;
  rootPage.log.unshift(`${clip.padEnd(4)} ${time.toFixed(2)}s  ${name} ${string}`);
  rootPage.log.length = Math.min(rootPage.log.length, 7);
  text('eventLog', rootPage.log.join('\n'));
  // 腳印：腳的骨骼的世界座標
  const bone = world
    .get(entity, SceneObject)
    ?.object?.getObjectByName(string === 'left' ? 'mixamorigLeftFoot' : 'mixamorigRightFoot');
  if (!bone) return;
  bone.getWorldPosition(_foot);
  // 角色只繞上方向轉，四元數的 y、w 就是轉向
  const q = world.require(entity, Transform).rotation;
  const yaw = 2 * Math.atan2(q.y, q.w);
  const print = spawn.mesh(world, {
    geometry: { box: [0.11, 0.01, 0.26] },
    material: string === 'left' ? '#9acd32' : '#ffb347',
    position: [_foot.x, 0.012, _foot.z],
    rotation: [0, yaw, 0],
  });
  rootPage.prints.push(print);
  if (rootPage.prints.length > 24) {
    const old = rootPage.prints.shift();
    if (old !== undefined && world.isAlive(old)) world.destroy(old);
  }
});

// ───────── ⑤ 行為樹控制動畫 ─────────

const btPage = { main: NULL_ENTITY };

const btScene: Scene = {
  name: 'bt',
  setup() {
    camera([0, 2.2, -6], [0, 0.9, 0]);
    // 同一個行為樹檔案，每個實體有自己的黑板；vars 覆蓋黑板的初始值
    const make = (x: number, vars: Record<string, unknown>) => {
      const e = soldier(x, 0, 0);
      world.add(e, AnimationStateMachine, { src: SM });
      world.add(e, Brain, { src: BT, vars });
      return e;
    };
    btPage.main = make(0, {});
    make(-1.8, { walk: 1.2, run: 3.2 });
    make(1.8, { walk: 2.4, run: 5 });
    pageUpdate = () => {
      const sm = smOf(btPage.main);
      if (!sm?.state) return;
      const speed = Number(sm.params.speed);
      const pose = Boolean(sm.params.pose);
      // 從狀態機的輸入與狀態推算行為樹做到哪一步
      const step = sm.state === 'tpose' ? (pose ? 4 : 5) : pose ? 3 : speed > 3 ? 1 : speed > 0 ? 0 : 2;
      for (let i = 0; i < 6; i++) {
        const label = ui.get<UILabel>(`bt${i}`);
        const color = i === step ? '#ffd166' : '#e9f6d2';
        if (label && label.get('color') !== color) label.set('color', color);
      }
      text('btState', sm.state);
      text('btSpeed', `speed ${speed.toFixed(1)}　pose ${pose}`);
    };
  },
};

// ───────── ⑥ 布娃娃 ─────────

const ragdollPage = { soldiers: [] as Entity[] };

/** 倒下：打開 Ragdoll 的 active，從 push 的方向推一下（bone：打到哪根骨頭） */
function knock(e: Entity, push: Vector3, bone?: string): void {
  world.require(e, Ragdoll).active = true;
  ragdolls.applyImpulse(e, push, bone);
}
/** 站起來：物理的姿勢花 blend 秒混回動畫 */
function standUp(): void {
  for (const e of ragdollPage.soldiers) {
    const r = world.require(e, Ragdoll);
    r.blend = num('ragdollBlend');
    r.active = false;
  }
}

const ragdollScene: Scene = {
  name: 'ragdoll',
  setup() {
    camera([0, 2.4, -6.5], [0, 0.8, 0]);
    ragdollPage.soldiers = [0, 1.7, 4.3].map((speed, i) => {
      const e = soldier((i - 1) * 1.8, 0, 0);
      world.add(e, AnimationStateMachine, { src: SM, params: { speed } });
      // 站著時用膠囊當碰撞體（點得到）；倒下時引擎會自動關掉它，換成每一段骨頭的碰撞體
      world.add(e, RigidBody, { type: 'kinematic' });
      world.add(e, Collider, { shape: 'capsule', radius: 0.3, halfHeight: 0.6, offset: { x: 0, y: 0.9, z: 0 } });
      world.add(e, Ragdoll, { src: RAGDOLL });
      return e;
    });
    let press: { x: number; y: number } | null = null;
    pageUpdate = () => {
      if (input.wasPressed('Mouse:Left')) press = { x: input.pointer.x, y: input.pointer.y };
      if (input.wasReleased('Mouse:Left') && press) {
        // 點一下（幾乎沒移動）：從攝影機往滑鼠的方向打
        const click = Math.hypot(input.pointer.x - press.x, input.pointer.y - press.y) < 6;
        press = null;
        const cam = render.activeCameraObject;
        if (click && cam) {
          const from = cam.getWorldPosition(new Vector3());
          const dir = new Vector3(input.pointer.ndcX, input.pointer.ndcY, 0.5).unproject(cam).sub(from).normalize();
          const hit = physics.raycast(from, dir, 50);
          const part = hit && world.get(hit.entity, RagdollPart);
          const push = dir.multiplyScalar(num('ragdollForce'));
          // 已經倒下的：打到哪一段就推哪一段；站著的：打倒
          if (part) ragdolls.applyImpulse(part.owner, push.multiplyScalar(0.3), part.bone);
          else if (hit && ragdollPage.soldiers.includes(hit.entity)) knock(hit.entity, push);
        }
      }
      text(
        'ragdollInfo',
        ragdollPage.soldiers.map((e, i) => `士兵 ${i + 1}：${world.get(e, Ragdoll)?.status ?? '-'}`).join('\n'),
      );
    };
  },
};

// ───────── 分頁切換 ─────────

scenes.register(clipScene, blendScene, layerScene, rootScene, btScene, ragdollScene);
let currentPage = '';
function showPage(name: string): void {
  if (name === currentPage) return;
  if (currentPage) scenes.unload(currentPage);
  pageUpdate = null;
  currentPage = name;
  scenes.load(name, { additive: true });
}

ui.setHandlers({
  page: () => showPage(ui.require<UIStackView>('pages').selectedPage?.id ?? 'clip'),
  // ① 片段
  clipPlay: (e) => clipAnimators().forEach((a) => play.animation(a, String(e.value))),
  clipSpeed: (e) => clipAnimators().forEach((a) => (a.speed = Number(e.value))),
  clipFade: (e) => world.isAlive(clipPage.fade) && (world.require(clipPage.fade, Animator).fade = Number(e.value)),
  clipLoop: (e) =>
    clipAnimators().forEach((a) => {
      // 換 loop 要重新開始播放才會套用（restart）
      play.animation(a, a.play ?? 'Idle', { loop: (e.target as UIToggle).checked, restart: true });
    }),
  clipPause: (e) => clipAnimators().forEach((a) => (a.paused = (e.target as UIToggle).checked)),
  // ② 混合樹
  blendSpeed: (e) => {
    const sm = smOf(blendPage.e);
    if (sm) play.setInput(sm, 'speed', Number(e.value));
  },
  blendPose: (e) => {
    const sm = smOf(blendPage.e);
    if (sm) play.setInput(sm, 'pose', (e.target as UIToggle).checked);
  },
  // ③ 圖層
  layerSpeed: (e) =>
    [layerPage.base, layerPage.upper].forEach((x) => {
      const sm = smOf(x);
      if (sm) play.setInput(sm, 'speed', Number(e.value));
    }),
  layerRaise: (e) => {
    const sm = smOf(layerPage.upper);
    if (sm) play.setInput(sm, 'raise', (e.target as UIToggle).checked);
  },
  layerArms: (e) => {
    const sm = smOf(layerPage.upper);
    if (sm) play.setInput(sm, 'arms', Number(e.value));
  },
  // ⑥ 布娃娃
  ragdollFall: () => {
    for (const e of ragdollPage.soldiers) if (!world.require(e, Ragdoll).active) knock(e, new Vector3());
  },
  ragdollBlast: () => {
    // 從前面的地上往後上方炸飛
    for (const e of ragdollPage.soldiers) {
      const x = world.require(e, Transform).position.x;
      knock(e, new Vector3(x * 0.3, 0.8, 1).normalize().multiplyScalar(num('ragdollForce') * 1.5));
    }
  },
  ragdollStand: () => standUp(),
});

// 效能監視器（FPS、每幀時間、各階段 CPU、GPU 繪製統計）：按 ` 鍵顯示／隱藏
await new PluginManager(engine, { api: { ui2d } }).install(perfMonitor, { toggleKey: 'Backquote' });

showPage('clip');
engine.start();
