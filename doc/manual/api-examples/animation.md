# @engine/animation 的範例

## AnimationPlugin
動畫外掛（手冊的 `animationPlugin` 已經裝好）：補間（`tweens`）、時間軸、模型動畫、動畫狀態機。

```ts
console.log('外掛：', animationPlugin.name, '，依賴：', animationPlugin.dependencies);
console.log('補間：', animationPlugin.tweens === tweens, '，模型動畫控制器：', animationPlugin.animators.constructor.name);
```

## AnimatorController
管理每個實體的 AnimationMixer。`mixerOf` 拿到 three.js 的 mixer，可以直接操作。

```ts
spawn.camera(world, { position: [0, 1, 4], target: [0, 0.5, 0] });
spawn.defaultLights(world);
const root = create.group(create.mesh({ box: [0.2, 1, 0.2], offset: [0, 0.5, 0] }, '#ffa94f', { name: 'arm' }));
const wave = create.clip('wave', {
  'arm.rotation': { times: [0, 0.5, 1], values: [[0, 0, -0.6], [0, 0, 0.6], [0, 0, -0.6]] },
});
const e = world.spawn(Transform, SceneObject.with({ object: root }), Animator.with({ clips: [wave], play: 'wave' }));
engine.start();
engine.timers.after(0.5, () => {
  const mixer = animationPlugin.animators.mixerOf(e);
  console.log('mixer 的時間：', mixer?.time.toFixed(2));
  if (mixer) mixer.timeScale = 3; // 直接讓它變快
});
```

## Timeline
時間軸：把好幾段補間、等待、呼叫排在一起，用 `tweens.play` 播放。`at: '<'` 和上一段同時開始。

```ts
spawn.camera(world, { position: [0, 2, 6], target: [0, 0, 0] });
spawn.defaultLights(world);
const box = spawn.mesh(world, { geometry: { box: 0.8 }, material: '#4cc9f0', position: [-2, 0, 0] });
const t = world.require(box, Transform);
const tl = tweens
  .timeline()
  .to(t.position, { x: 2 }, { duration: 1, easing: 'cubicInOut' })
  .to(t.scale, { y: 2 }, { duration: 0.5, at: '<', easing: 'backOut' })
  .call(() => console.log('到右邊了'))
  .wait(0.3)
  .to(t.position, { x: -2 }, { duration: 1 })
  .to(t.scale, { y: 1 }, { duration: 0.5, at: '<' });
console.log('總長度：', tl.duration.toFixed(2), '秒');
tweens.play(tl, { repeat: Infinity });
engine.start();
```

## Tween
播放中的補間：暫停、繼續、停止，`finished` 在播完時完成。點畫面暫停／繼續。

```ts
spawn.camera(world, { position: [0, 2, 6], target: [0, 0, 0] });
spawn.defaultLights(world);
const ball = spawn.mesh(world, { geometry: { sphere: 0.4 }, material: '#ff6b6b', position: [-3, 0, 0] });
const tw = tweens.to(world.require(ball, Transform).position, { x: 3 }, { duration: 4, easing: 'linear' });
addEventListener('pointerdown', () => {
  if (tw.state === 'playing') tw.pause();
  else tw.resume();
  console.log('狀態：', tw.state);
});
tw.finished.then((done) => console.log('播完了？', done));
engine.start();
```

## TweenManager
補間管理（`tweens`）：`to` 補間到目標值、`fromTo` 指定起點、`delay` 等待、`killTweensOf` 停止某個物件的補間。點畫面讓方塊跳到隨機位置。

```ts
spawn.camera(world, { position: [0, 5, 6], target: [0, 0, 0] });
spawn.defaultLights(world);
spawn.grid(world);
const box = spawn.mesh(world, { geometry: { box: 0.6 }, material: '#9acd32', position: [0, 0.3, 0] });
const pos = world.require(box, Transform).position;
addEventListener('pointerdown', () => {
  tweens.killTweensOf(pos);
  tweens.to(pos, { x: Math.random() * 6 - 3, z: Math.random() * 6 - 3 }, { duration: 0.6, easing: 'backOut' });
  tweens.fromTo(pos, { y: 0.3 }, { y: 1.5 }, { duration: 0.3, yoyo: true, repeat: 1 });
});
(async () => {
  await tweens.delay(1);
  console.log('一秒後：正在播放的補間', tweens.count, '個');
})();
engine.start();
```

## AnimationStateMachine
動畫狀態機：依參數與觸發器自動切換動畫（idle → walk → jump）。用 lil-gui 調整速度、按按鈕觸發跳躍。

```ts
import GUI from 'lil-gui';

spawn.camera(world, { position: [0, 1.2, 4], target: [0, 0.6, 0] });
spawn.defaultLights(world);
const body = create.mesh({ capsule: [0.3, 0.6] }, '#4cc9f0', { name: 'body', position: [0, 0.6, 0] });
// 三個時間點：開始、中間、結束（高度 ys、寬度 sx；寬變大時高變小）
const clip = (name: string, len: number, ys: number[], sx: number[]) =>
  create.clip(name, {
    'body.position': { times: [0, len / 2, len], values: ys.map((y) => [0, y, 0]) },
    'body.scale': { times: [0, len / 2, len], values: sx.map((s) => [s, 2 - s, s]) },
  });
const clips = [clip('idle', 2, [0.6, 0.62, 0.6], [1, 1.03, 1]), clip('walk', 0.5, [0.6, 0.7, 0.6], [1, 0.95, 1]), clip('jump', 0.6, [0.6, 1.6, 0.6], [1.1, 0.9, 1])];
const e = world.spawn(Transform, SceneObject.with({ object: create.group(body) }), Animator.with({ clips }));
const sm = world.add(e, AnimationStateMachine, {
  definition: {
    initial: 'idle',
    states: { idle: { clip: 'idle' }, walk: { clip: 'walk' }, jump: { clip: 'jump', loop: false } },
    transitions: [
      { from: '*', to: 'jump', trigger: 'jump', fade: 0.1 },
      { from: 'jump', to: 'idle', onFinish: true },
      { from: 'idle', to: 'walk', when: (p) => Number(p.speed) > 0.1 },
      { from: 'walk', to: 'idle', when: (p) => Number(p.speed) <= 0.1 },
    ],
  },
  params: { speed: 0 },
});
const gui = new GUI();
gui.add(sm.params, 'speed', 0, 1, 0.01).name('速度');
gui.add({ jump: () => play.trigger(sm, 'jump') }, 'jump').name('跳！');
let last: string | null = null;
engine.on('update', () => sm.state !== last && console.log('狀態：', (last = sm.state)));
engine.start();
```

## Animator
模型動畫元件：播放模型（或自訂片段）的動畫。用 lil-gui 切換片段、速度、暫停。

```ts
import GUI from 'lil-gui';

spawn.camera(world, { position: [0, 1, 4], target: [0, 0.5, 0] });
spawn.defaultLights(world);
const cube = create.mesh({ box: 0.6 }, '#ffa94f', { name: 'cube' });
const clips = [
  create.clip('bounce', { 'cube.position': { times: [0, 0.5, 1], values: [[0, 0.3, 0], [0, 1.3, 0], [0, 0.3, 0]] } }),
  create.clip('pulse', { 'cube.scale': { times: [0, 0.3, 0.6], values: [[1, 1, 1], [1.5, 1.5, 1.5], [1, 1, 1]] } }),
];
const e = world.spawn(Transform, SceneObject.with({ object: create.group(cube) }), Animator.with({ clips, play: 'bounce', fade: 0.3 }));
const anim = world.require(e, Animator);
const gui = new GUI();
gui.add(anim, 'play', ['bounce', 'pulse']).name('片段');
gui.add(anim, 'speed', 0, 3, 0.1).name('速度');
gui.add(anim, 'paused').name('暫停');
engine.start();
```

## ANIMATOR_PRIORITY
模型動畫在 lateUpdate 的順序（變換計算是 1000，在它之前）。

```ts
console.log('動畫：', ANIMATOR_PRIORITY, '，狀態機：', STATE_MACHINE_PRIORITY, '（狀態機先決定要播什麼）');
```

## animatorCodec
Animator 在場景檔裡的寫法（自訂片段不能存，用模型附帶的動畫）。

```ts
console.log(animatorCodec.write({ ...Animator.create(), play: 'Run', speed: 1.5, loop: true }));
```

## animationStateMachineCodec
AnimationStateMachine 在場景檔裡的寫法：只存狀態機檔案的 `src`（輸入的值、目前的狀態是執行時的資料）。

```ts
const value = { ...AnimationStateMachine.create(), src: 'anims/soldier.animsm.json', state: 'run' };
console.log(animationStateMachineCodec.write(value));
```

## loadAnimationStateMachine
載入動畫狀態機檔案（`public/anims/名稱.animsm.json`）。通常不用自己載入：`AnimationStateMachine` 的 `src` 會自動載入；需要先檢查檔案、或多個角色共用同一份定義時才用。

```ts
// 遊戲裡是 loadAnimationStateMachine('anims/soldier.animsm.json')；這裡先把檔案內容做成網址，範例才能直接執行
const file: AnimSMFile = {
  format: 'hero-animsm',
  version: 1,
  initial: 'idle',
  inputs: { speed: { type: 'number' } },
  states: { idle: { clip: 'Idle' }, run: { clip: 'Run' } },
  transitions: [{ from: 'idle', to: 'run', conditions: [{ input: 'speed', op: '>', value: 0.1 }] }],
};
const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: 'application/json' }));
const def = await loadAnimationStateMachine(url);
console.log('狀態：', Object.keys(def.states).join('、'), '，一開始：', def.initial);
const e = world.spawn(Transform, Animator);
world.add(e, AnimationStateMachine, { definition: def });
```

## AnimationClipEvent
動畫事件（`world.events`）：片段播到標了事件的時間點時發出（glTF 沒有動畫事件，在 `Animator.clipEvents` 或動畫編輯器存的 `events` 檔案裡標）。只有目前的片段會觸發；循環、速度、倒著播都正確。用來播腳步聲、在攻擊打中的那一格做判定。

```ts
spawn.camera(world, { position: [0, 1.2, 3.5], target: [0, 0.6, 0] });
spawn.defaultLights(world);
const ball = create.mesh({ sphere: 0.25 }, '#ffd166', { name: 'ball' });
const bounce = create.clip('bounce', {
  'ball.position': { times: [0, 0.4, 0.8], values: [[0, 1.4, 0], [0, 0.25, 0], [0, 1.4, 0]] },
});
const e = world.spawn(
  Transform,
  SceneObject.with({ object: create.group(ball) }),
  Animator.with({ clips: [bounce], play: 'bounce', clipEvents: { bounce: [{ time: 0.4, name: 'land', int: 1 }] } }),
);
let count = 0;
world.events.on(AnimationClipEvent, ({ entity, clip, name, int }) => {
  if (entity === e && name === 'land' && count < 3) console.log(`${clip}：第 ${(count += int)} 次落地`);
});
engine.start();
```

## loadAnimationEvents
載入動畫事件檔案（`public/anims/名稱.animev.json`）。通常不用自己載入：`Animator` 的 `events` 會自動載入到 `clipEvents`。

```ts
// 遊戲裡是 loadAnimationEvents('anims/soldier.animev.json')；這裡先把檔案內容做成網址，範例才能直接執行
const file: AnimEventsFile = {
  format: 'hero-animev',
  version: 1,
  clips: { Walk: [{ time: 0.12, name: 'step', string: 'left' }, { time: 0.62, name: 'step', string: 'right' }] },
};
const url = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: 'application/json' }));
const loaded = await loadAnimationEvents(url);
console.log('Walk 的事件：', loaded.clips.Walk.map((ev) => `${ev.name}(${ev.string}) @ ${ev.time}s`).join('、'));
const e = world.spawn(Transform, Animator);
world.require(e, Animator).clipEvents = loaded.clips;
```

## AnimEventsFile
動畫事件檔案的內容：`clips` 是片段名稱 → 事件（依時間排序），加上 `format`、`version`，和動畫編輯器用的 `editor`（預覽的模型；遊戲不讀）。場景檔寫 `<Animator events="anims/名稱.animev.json"/>`。

```ts
const file: AnimEventsFile = {
  format: 'hero-animev',
  version: 1,
  clips: { Attack: [{ time: 0.4, name: 'hit', int: 10, sound: 'sounds/hit.wav' }] },
  editor: { model: 'models/Soldier.glb' },
};
console.log('Attack 在', file.clips.Attack[0].time, '秒打中，傷害', file.clips.Attack[0].int);
console.log(animatorCodec.write({ ...Animator.create(), play: 'Attack', events: 'anims/soldier.animev.json' }));
```

## AnimationEventDef
片段上的一個事件：`time`（秒）、`name`，可以附帶 `int`、`float`、`string`；`sound` 是觸發時播放的音效（有 `AudioPlugin` 時在角色的位置播放），`volume` 是音量。

```ts
const step: AnimationEventDef = { time: 0.12, name: 'step', string: 'left', sound: 'sounds/step.wav', volume: 0.6 };
const e = world.spawn(Transform, Animator.with({ clipEvents: { Walk: [step] } }));
console.log(world.require(e, Animator).clipEvents);
```

## AnimationClipEvents
片段名稱 → 這個片段的事件（`Animator.clipEvents` 的型別）。程式可以直接給，不用檔案。

```ts
const events: AnimationClipEvents = {
  Run: [
    { time: 0.1, name: 'step', string: 'left' },
    { time: 0.45, name: 'step', string: 'right' },
  ],
};
const e = world.spawn(Transform, Animator.with({ clipEvents: events }));
console.log('Run 有', world.require(e, Animator).clipEvents?.Run.length, '個事件');
```

## AnimSMFile
動畫狀態機檔案的內容：就是 `AnimationStateMachineDef`（全部是資料），加上 `format`、`version`，和動畫編輯器用的 `editor`（預覽的模型、節點位置；遊戲不讀）。

```ts
const file: AnimSMFile = {
  format: 'hero-animsm',
  version: 1,
  initial: 'idle',
  inputs: { wave: { type: 'trigger' } },
  states: { idle: { clip: 'Idle' }, wave: { clip: 'Wave', loop: false } },
  transitions: [
    { from: 'idle', to: 'wave', conditions: [{ input: 'wave' }] },
    { from: 'wave', to: 'idle', exitTime: 1 },
  ],
  editor: { model: 'models/Soldier.glb', positions: { idle: [0, 0], wave: [240, 0] } },
};
const e = world.spawn(Transform, Animator);
const sm = world.add(e, AnimationStateMachine, { definition: file });
tick.stateMachines(world);
console.log('目前：', sm.state);
```

## Easing
常用的緩動曲線：In 慢進、Out 慢出、InOut 兩端慢。這裡讓每顆球用不同的曲線移動。

```ts
spawn.camera(world, { position: [0, 0, 9], target: [0, 0, 0] });
spawn.defaultLights(world);
const names: EasingName[] = ['linear', 'quadOut', 'cubicInOut', 'expoOut', 'backOut', 'elasticOut', 'bounceOut'];
names.forEach((name, i) => {
  const y = 2.4 - i * 0.8;
  const ball = spawn.mesh(world, { geometry: { sphere: 0.25 }, material: `hsl(${i * 50}, 70%, 60%)`, position: [-3, y, 0] });
  tweens.to(world.require(ball, Transform).position, { x: 3 }, { duration: 2, easing: Easing[name], repeat: Infinity, yoyo: true });
});
console.log('由上到下：', names.join('、'));
console.log('quadOut(0.5) =', Easing.quadOut(0.5));
engine.start();
```

## math
`math.easing`：用名稱取得緩動函式（或直接傳函式）。

```ts
const f = math.easing('cubicOut');
console.log([0, 0.25, 0.5, 0.75, 1].map((t) => f(t).toFixed(3)).join(' → '));
```

## play
播放：`play.animation` 播模型動畫；動畫狀態機用 `play.setInput`、`play.getInput` 設定、讀取輸入，`play.fireTrigger`（同 `play.trigger`）觸發觸發器。

```ts
spawn.camera(world, { position: [0, 1, 4], target: [0, 0.5, 0] });
spawn.defaultLights(world);
const cube = create.mesh({ box: 0.6 }, '#9acd32', { name: 'cube' });
const spin = create.clip('spin', {
  'cube.rotation': { times: [0, 0.5, 1], values: [[0, 0, 0], [0, Math.PI, 0], [0, Math.PI * 2 - 0.001, 0]] },
});
const e = world.spawn(Transform.at(0, 0.5, 0), SceneObject.with({ object: create.group(cube) }), Animator.with({ clips: [spin] }));
addEventListener('pointerdown', () => {
  play.animation(world.require(e, Animator), 'spin', { loop: false, restart: true, speed: 2 });
  console.log('轉一圈');
});
console.log('點畫面播放');
engine.start();
```

## STATE_MACHINE_PRIORITY
動畫狀態機在 lateUpdate 的順序（在動畫播放之前）。

```ts
console.log('狀態機：', STATE_MACHINE_PRIORITY, '→ 動畫：', ANIMATOR_PRIORITY, '→ 變換：', TRANSFORM_PRIORITY);
```

## tick
`tick.stateMachines`：馬上更新狀態機（平常每幀自動更新）。

```ts
const e = world.spawn(Transform, Animator);
const sm = world.add(e, AnimationStateMachine, {
  definition: { initial: 'idle', states: { idle: { clip: 'idle' }, run: { clip: 'run' } }, transitions: [{ from: 'idle', to: 'run', when: (p) => p.running === true }] },
  params: { running: false },
});
tick.stateMachines(world);
console.log('一開始：', sm.state);
sm.params.running = true;
tick.stateMachines(world);
console.log('running = true 之後：', sm.state, '，Animator 要播：', world.require(e, Animator).play);
```

## TWEEN_PRIORITY
補間在 update 階段的順序（你的系統預設 0，先跑）。

```ts
console.log('補間的順序：', TWEEN_PRIORITY);
```

## TweensKey
系統裡用 `world.requireResource(TweensKey)` 取得補間管理。

```ts
console.log('和 tweens 同一個：', world.requireResource(TweensKey) === tweens);
```

## AnimationStateDef
狀態的設定：播放哪個片段、重複、速度、淡入秒數；`speedInput` 讓速度再乘上一個 number 輸入（每幀更新）。

```ts
const run: AnimationStateDef = { clip: 'Run', loop: true, speed: 0.4, speedInput: 'speed', fade: 0.2 };
const die: AnimationStateDef = { clip: 'Die', loop: false };
console.log({ run, die }, '速度 5 時播放速度是', 0.4 * 5);
```

## AnimationBlendDef
混合樹：狀態用 `blend` 代替 `clip`，依 number 輸入同時播好幾個片段。只有 `input` 是一維（走路到跑步依速度），再加 `inputY` 是二維（八方向移動）。混合中的片段共用播放進度，長度不同時會調整速度，讓腳步對齊。

```ts
const move: AnimationBlendDef = {
  input: 'speed',
  clips: [
    { clip: 'Idle', at: 0 },
    { clip: 'Walk', at: 1.5 },
    { clip: 'Run', at: 4 },
  ],
};
const strafe: AnimationBlendDef = {
  input: 'moveX',
  inputY: 'moveY',
  clips: [
    { clip: 'Idle', at: [0, 0] },
    { clip: 'Forward', at: [0, 1] },
    { clip: 'Back', at: [0, -1] },
    { clip: 'Left', at: [-1, 0] },
    { clip: 'Right', at: [1, 0] },
  ],
};
const state: AnimationStateDef = { blend: move, fade: 0.2 };
console.log(state, strafe.clips.length, '個方向');
```

## AnimationBlendClipDef
混合樹裡的一個片段與它的位置：一維是數字，二維是 `[x, y]`。輸入剛好在這個位置時只播這個片段。

```ts
const walk: AnimationBlendClipDef = { clip: 'Walk', at: 1.5 };
const right: AnimationBlendClipDef = { clip: 'StrafeRight', at: [1, 0] };
console.log(walk, right);
```

## blendWeights
算混合樹在某個輸入值的權重（片段名稱 → 權重，加起來是 1）；狀態機每幀用它，編輯器也用它畫目前的權重。

```ts
const move = { input: 'speed', clips: [{ clip: 'Walk', at: 1 }, { clip: 'Run', at: 4 }] };
console.log(blendWeights(move, 2.5)); // { Walk: 0.5, Run: 0.5 }
console.log(blendWeights(move, 9)); // { Walk: 0, Run: 1 }
```

## AnimationLayerDef
狀態機的圖層：疊在基本的狀態上面，有自己的狀態與轉換（輸入共用）。`mask` 只影響那些骨骼（預設包含子骨骼），`mode` 是覆蓋或疊加，`weight`、`weightInput` 決定比重。圖層的狀態可以什麼都不播，這時下面的動作照常。

```ts
const upperBody: AnimationLayerDef = {
  name: 'upper',
  mask: ['Spine1'], // 上半身：脊椎以上（包含手臂、頭）
  initial: 'none',
  states: { none: {}, attack: { clip: 'Attack', loop: false, fade: 0.1 } },
  transitions: [
    { from: 'none', to: 'attack', conditions: [{ input: 'attack' }] },
    { from: 'attack', to: 'none', exitTime: 1 },
  ],
};
const def: AnimationStateMachineDef = {
  initial: 'run',
  inputs: { attack: { type: 'trigger' } },
  states: { run: { clip: 'Run' } },
  transitions: [],
  layers: [upperBody],
};
console.log(def.layers?.length, '個圖層');
```

## AnimationLayerState
圖層執行時的狀態（`AnimationStateMachineData.layers`）：目前與上一個狀態、播放時間、這一幀的權重。

```ts
const sm = AnimationStateMachine.create();
for (const layer of sm.layers) console.log(layer.name, layer.state, layer.weight);
const layer: AnimationLayerState = { name: 'upper', state: 'none', previous: null, time: 0, weight: 1 };
console.log(layer);
```

## AnimationLayerMode
圖層怎麼和下面的動作合起來：`override` 依權重取代，`additive` 加在下面的動作上（呼吸、受傷抖動）。

```ts
const mode: AnimationLayerMode = 'additive';
console.log(mode);
```

## animatorLayer
不用狀態機時直接給 Animator 加圖層：`play` 是這層的片段，`mask` 是只影響的骨骼。

```ts
const animator = Animator.create();
animator.play = 'Run';
animator.layers.push(animatorLayer({ play: 'Wave', mask: ['RightArm'], weight: 1 }));
console.log(animator.layers[0].mode, animator.layers[0].maskChildren);
```

## AnimatorLayerData
Animator 的一個圖層：和 Animator 一樣有 play、blend、loop、speed、fade，另外有 weight、mode、mask；current、time、duration、finished 由系統填寫。

```ts
const layer: AnimatorLayerData = animatorLayer({ play: 'Aim', mask: ['Spine2'], weight: 0.5 });
layer.weight = 1; // 每幀可以改
console.log(layer.current, layer.finished);
```

## AnimationRootMotion
根骨骼位移的處理方式（`Animator.rootMotion`）：`'off'` 不處理、`'apply'` 片段裡根骨骼的水平位移與轉向移動實體的 Transform、`'delta'` 只寫到 `rootDelta`、`rootYaw`（給角色控制器或物理用）。

```ts
const animator = Animator.create();
const mode: AnimationRootMotion = 'delta';
animator.rootMotion = mode;
// 每幀：rootDelta 是這一幀該移動的量（加到 Transform.position），rootYaw 是轉向（弧度）
const velocity = animator.rootDelta.clone().divideScalar(1 / 60);
console.log(velocity.length(), animator.rootYaw);
```

## AnimationControlKey
動畫控制的資源鍵：不引用整個動畫模組就能設定狀態機的輸入、觸發、看目前的狀態（行為樹的動畫節點、腳本用）。AnimationPlugin 安裝時提供，沒有安裝時拿到 undefined。

```ts
const world = new World();
const control = world.getResource(AnimationControlKey);
console.log(control ? '有動畫' : '沒有 AnimationPlugin');
```

## AnimationControl
動畫控制：依實體設定輸入、觸發、讀目前的狀態，或直接播放片段。實體沒有狀態機（或 Animator）時回傳 false／null。

```ts
function attack(world: World, e: Entity): void {
  const anim: AnimationControl | undefined = world.getResource(AnimationControlKey);
  if (!anim) return;
  anim.setInput(e, 'speed', 0);
  anim.fireTrigger(e, 'attack');
  console.log(anim.getInput(e, 'speed'), anim.status(e)?.state);
}
console.log(typeof attack);
```

## AnimationStatus
`AnimationControl.status` 的結果：狀態機目前的狀態、進入狀態後的時間、目前的片段與播放進度、是否播完。

```ts
const s: AnimationStatus = { state: 'attack', stateTime: 0.3, clip: 'Attack', time: 0.3, duration: 0.6, finished: false };
const progress = s.duration > 0 ? s.stateTime / s.duration : 0;
console.log(`${s.state} ${Math.round(progress * 100)}%`);
```

## AnimationStateMachineData
狀態機元件的資料：狀態機檔案（`src`，自動載入成定義）或直接給的定義、輸入（參數）的目前值、目前與上一個狀態、進入目前狀態後片段播放的時間（`time`）。

```ts
const e = world.spawn(Transform, Animator);
const sm: AnimationStateMachineData = world.add(e, AnimationStateMachine, {
  definition: { initial: 'a', states: { a: { clip: 'A' }, b: { clip: 'B' } }, transitions: [{ from: 'a', to: 'b', trigger: 'go' }] },
});
tick.stateMachines(world);
play.trigger(sm, 'go');
tick.stateMachines(world);
console.log('目前：', sm.state, '，上一個：', sm.previous);
```

## AnimationStateMachineDef
狀態機的定義：一開始的狀態、輸入、所有狀態、轉換（依順序檢查，第一個成立的生效）。全部用資料（不用 `when` 函式）時可以存成檔案。

```ts
const def: AnimationStateMachineDef = {
  initial: 'idle',
  inputs: { attack: { type: 'trigger' } },
  states: { idle: { clip: 'Idle' }, attack: { clip: 'Attack', loop: false } },
  transitions: [
    { from: 'idle', to: 'attack', conditions: [{ input: 'attack' }] },
    { from: 'attack', to: 'idle', exitTime: 1 },
  ],
};
console.log('狀態：', Object.keys(def.states), '，轉換：', def.transitions.length, '條');
console.log('存成 JSON：', JSON.stringify(def).length, '個字');
```

## AnimationTransitionDef
轉換的條件：資料條件（conditions，全部成立才轉換）、離開時間（exitTime：片段播到這個比例才轉換）、程式判斷（when）、觸發器（trigger）、播完（onFinish）；`from: '*'` 代表任何狀態（`allowSelf` 時也會重新進入目前的狀態）。

```ts
const toHurt: AnimationTransitionDef = { from: '*', to: 'hurt', trigger: 'hit', fade: 0.05 };
const toFall: AnimationTransitionDef = { from: 'run', to: 'fall', when: (p) => p.grounded === false };
const e = world.spawn(Transform, Animator);
const sm = world.add(e, AnimationStateMachine, {
  definition: { initial: 'run', states: { run: { clip: 'Run' }, fall: { clip: 'Fall' }, hurt: { clip: 'Hurt' } }, transitions: [toHurt, toFall] },
  params: { grounded: true },
});
tick.stateMachines(world);
sm.params.grounded = false;
tick.stateMachines(world);
console.log('離開地面：', sm.state);
play.trigger(sm, 'hit');
tick.stateMachines(world);
console.log('被打：', sm.state);
```

## AnimatorData
Animator 的資料：要播的片段、重複、速度、淡入淡出；`current`、`time`、`duration`、`finished` 是播放狀態。

```ts
const cube = create.mesh({ box: 1 }, { normal: {} }, { name: 'c' });
const clip = create.clip('grow', { 'c.scale': { times: [0, 1.5], values: [[1, 1, 1], [2, 2, 2]] } });
const e = world.spawn(Transform, SceneObject.with({ object: create.group(cube) }), Animator.with({ clips: [clip], play: 'grow', loop: false }));
engine.timers.every(0.5, () => {
  const a: AnimatorData = world.require(e, Animator);
  console.log(`${a.current} ${a.time.toFixed(2)} / ${a.duration.toFixed(2)} 秒，播完：${a.finished}`);
});
engine.start();
```

## PlayAnimationOptions
`play.animation` 的設定：重複、速度、交叉淡化、從頭播放。

```ts
const anim = world.require(world.spawn(Transform, Animator), Animator);
const options: PlayAnimationOptions = { loop: false, speed: 2, fade: 0.25, restart: true };
play.animation(anim, 'Attack', options);
console.log('要播：', anim.play, '，loop', anim.loop, '，speed', anim.speed, '，fade', anim.fade);
```

## PlayOptions
播放的設定：重複次數、來回、不受時間縮放、綁定實體、每幀與播完的回呼。

```ts
const box = { x: 0 };
const options: PlayOptions = { repeat: 2, yoyo: true, onComplete: () => console.log('播完，x =', box.x.toFixed(2)) };
tweens.to(box, { x: 10 }, { duration: 0.3, ...options, onUpdate: () => engine.time.frame % 6 === 0 && console.log('x =', box.x.toFixed(1)) });
engine.time.timeScale = 0.5;
tweens.to({ y: 0 }, { y: 1 }, { duration: 0.5, unscaled: true, onComplete: () => console.log('unscaled：不受時間縮放') });
engine.start();
```

## StepOptions
時間軸上一段的設定：`at` 指定開始的時間（秒），`'<'` 和上一段同時開始；`delay` 相對於前一段結束。

```ts
const a = { v: 0 };
const b = { v: 0 };
const step: StepOptions = { duration: 1, at: 0.5 };
const tl = tweens.timeline().to(a, { v: 1 }, { duration: 1 }).to(b, { v: 1 }, step).call(() => console.log('全部完成'));
console.log('a 從 0 秒、b 從 0.5 秒開始，總長', tl.duration, '秒');
tweens.play(tl);
engine.start();
```

## TweenOptions
補間的設定：秒數、緩動曲線、延遲。

```ts
import GUI from 'lil-gui';

spawn.camera(world, { position: [0, 2, 6], target: [0, 0, 0] });
spawn.defaultLights(world);
const ball = spawn.mesh(world, { geometry: { sphere: 0.4 }, material: '#ffd166', position: [-2.5, 0, 0] });
const options: TweenOptions = { duration: 1, easing: 'bounceOut', delay: 0.2 };
const pos = world.require(ball, Transform).position;
const run = () => tweens.fromTo(pos, { x: -2.5 }, { x: 2.5 }, options);
const gui = new GUI();
gui.add(options, 'duration', 0.2, 3, 0.1).name('秒數');
gui.add(options, 'easing', Object.keys(Easing)).name('緩動');
gui.add(options, 'delay', 0, 1, 0.1).name('延遲');
gui.add({ run }, 'run').name('播放');
run();
engine.start();
```

## AnimationInputDef
狀態機的輸入：型別（bool、number、trigger）與預設值。宣告過的輸入，條件會檢查名稱與型別，`play.getInput` 在還沒設定時回傳預設值。

```ts
const e = world.spawn(Transform, Animator);
const speed: AnimationInputDef = { type: 'number', default: 0 };
const grounded: AnimationInputDef = { type: 'bool', default: true };
const sm = world.add(e, AnimationStateMachine, {
  definition: { initial: 'idle', inputs: { speed, grounded }, states: { idle: { clip: 'Idle' } }, transitions: [] },
});
tick.stateMachines(world);
console.log('speed =', play.getInput(sm, 'speed'), '，grounded =', play.getInput(sm, 'grounded'));
```

## AnimationInputType
輸入的型別：`bool`（開關）、`number`（數字）、`trigger`（觸發一次，用掉或過了這一幀就消失）。

```ts
const types: AnimationInputType[] = ['bool', 'number', 'trigger'];
for (const type of types) console.log(type, type === 'trigger' ? '用 play.fireTrigger' : '用 play.setInput');
```

## AnimationConditionDef
轉換的條件（資料）：輸入、比較方式、值。bool 省略 op 與 value 時是「等於 true」；trigger 只要寫輸入名稱。

```ts
const fast: AnimationConditionDef = { input: 'speed', op: '>', value: 3 };
const onGround: AnimationConditionDef = { input: 'grounded' }; // 等於 { op: '==', value: true }
const e = world.spawn(Transform, Animator);
const sm = world.add(e, AnimationStateMachine, {
  definition: {
    initial: 'walk',
    inputs: { speed: { type: 'number' }, grounded: { type: 'bool', default: true } },
    states: { walk: { clip: 'Walk' }, run: { clip: 'Run' } },
    transitions: [{ from: 'walk', to: 'run', conditions: [fast, onGround] }],
  },
});
tick.stateMachines(world);
play.setInput(sm, 'speed', 4);
tick.stateMachines(world);
console.log('速度 4、在地面上：', sm.state);
```

## AnimationConditionOp
條件的比較方式：`==`、`!=`、`<`、`<=`、`>`、`>=`（bool 當成 1 和 0 比較）。

```ts
const ops: AnimationConditionOp[] = ['==', '!=', '<', '<=', '>', '>='];
const slow: AnimationConditionDef = { input: 'speed', op: ops[3], value: 0.1 };
console.log('速度小於等於 0.1：', slow);
```

## AnimationStateChanged
動畫狀態換了的事件（`world.events`）：哪個實體、從哪個狀態（剛開始是 null）、到哪個狀態、因為定義裡第幾個轉換（剛開始是 null）。用來在進入、離開某個狀態時做事（播音效、開關攻擊判定）。

```ts
const e = world.spawn(Transform, Animator);
world.events.on(AnimationStateChanged, ({ entity, from, to, transition }) => {
  if (entity === e) console.log(`${from ?? '（開始）'} → ${to}`, transition === null ? '' : `（第 ${transition + 1} 個轉換）`);
});
const sm = world.add(e, AnimationStateMachine, {
  definition: {
    initial: 'idle',
    inputs: { jump: { type: 'trigger' } },
    states: { idle: { clip: 'Idle' }, jump: { clip: 'Jump', loop: false } },
    transitions: [{ from: 'idle', to: 'jump', conditions: [{ input: 'jump' }] }],
  },
});
tick.stateMachines(world);
play.fireTrigger(sm, 'jump');
tick.stateMachines(world);
```

## checkAnimationStateMachine
檢查狀態機的定義，回傳所有錯誤（空陣列表示沒問題）：找不到的狀態、沒宣告的輸入、型別不對的值、不對的比較方式。狀態機第一次執行時也會檢查，有錯誤就丟出例外。

```ts
const errors = checkAnimationStateMachine({
  initial: 'idle',
  inputs: { speed: { type: 'number' } },
  states: { idle: { clip: 'Idle' } },
  transitions: [{ from: 'idle', to: 'run', conditions: [{ input: 'sped', op: '>', value: 1 }] }],
});
for (const message of errors) console.log(message);
```

## AnimationParams
狀態機的參數：名稱 → 數字或布林。

```ts
const params: AnimationParams = { speed: 0.8, grounded: true };
const isRunning = (p: AnimationParams) => Number(p.speed) > 0.5 && p.grounded === true;
console.log('在跑嗎？', isRunning(params));
```

## EasingFn
緩動函式：輸入 0~1 的進度，輸出套用曲線後的進度。可以自己寫。

```ts
const steps: EasingFn = (t) => Math.floor(t * 4) / 4; // 一格一格跳
spawn.camera(world, { position: [0, 2, 6], target: [0, 0, 0] });
spawn.defaultLights(world);
const box = spawn.mesh(world, { geometry: { box: 0.6 }, material: '#ff6b6b', position: [-2, 0, 0] });
tweens.to(world.require(box, Transform).position, { x: 2 }, { duration: 2, easing: steps, repeat: Infinity, yoyo: true });
console.log([0, 0.3, 0.6, 0.9].map(steps));
engine.start();
```

## EasingName
緩動曲線的名稱。

```ts
const names: EasingName[] = ['sineIn', 'sineOut', 'backInOut'];
for (const n of names) console.log(n, Easing[n](0.25).toFixed(3));
```

## TweenProps
可以補間的欄位：物件裡數字型別的屬性。

```ts
const hero = { hp: 100, name: '勇者', speed: 3 };
const target: TweenProps<typeof hero> = { hp: 40, speed: 1 }; // name 是文字，不能補間
tweens.to(hero, target, { duration: 0.5, onComplete: () => console.log(hero) });
engine.start();
```

## TweenState
補間的狀態：播放中、暫停、播完、被停止。

```ts
const tw = tweens.to({ x: 0 }, { x: 1 }, { duration: 1 });
const states: TweenState[] = [tw.state];
tw.pause();
states.push(tw.state);
tw.stop();
states.push(tw.state);
console.log(states.join(' → '));
```

## create
`create.clip`：用資料建立模型動畫片段（不用 three.js）。鍵是「物件名稱.屬性」：position、scale、rotation（弧度）、visible、材質的數字或顏色。這隻小機器人揮手、點頭、眨眼。

```ts
spawn.camera(world, { position: [0, 1.4, 3.5], target: [0, 0.9, 0] });
spawn.defaultLights(world);
const robot = create.group(
  create.mesh({ box: [0.7, 1, 0.4] }, '#4cc9f0', { name: 'body', position: [0, 0.6, 0] }),
  create.mesh({ box: 0.45 }, '#ffd166', { name: 'head', position: [0, 1.4, 0] }),
  create.mesh({ box: [0.15, 0.6, 0.15], offset: [0, -0.25, 0] }, '#ff6b6b', { name: 'arm', position: [0.45, 1, 0] }),
  create.mesh({ sphere: 0.06 }, { basic: { color: '#000' } }, { name: 'eye', position: [0.1, 1.45, 0.23] }),
);
const hello = create.clip('hello', {
  'arm.rotation': { times: [0, 0.3, 0.6, 0.9, 1.2], values: [[0, 0, 0], [0, 0, 2.4], [0, 0, 1.8], [0, 0, 2.4], [0, 0, 0]], interpolation: 'smooth' },
  'head.rotation': { times: [0, 0.6, 1.2], values: [[0, 0, 0], [0.3, 0, 0], [0, 0, 0]] },
  'eye.visible': { times: [0, 1, 1.1], values: [true, false, true] },
  'body.material.color': { times: [0, 0.6, 1.2], values: ['#4cc9f0', '#9acd32', '#4cc9f0'] },
});
world.spawn(Transform, SceneObject.with({ object: robot }), Animator.with({ clips: [hello], play: 'hello' }));
console.log('片段長度：', hello.duration, '秒，軌道：', hello.tracks.map((t) => t.name));
engine.start();
```

## ClipTrack
`create.clip` 的一條軌道：時間點、每個時間點的值、內插方式（linear 直線、smooth 平滑曲線、step 一格一格跳）。點畫面切換內插方式比較。

```ts
spawn.camera(world, { position: [0, 1, 4], target: [0, 0.5, 0] });
spawn.defaultLights(world);
const ball = create.mesh({ sphere: 0.3 }, '#ffd166', { name: 'ball' });
const make = (interpolation: ClipTrack['interpolation']) => {
  const track: ClipTrack = { times: [0, 0.5, 1, 1.5, 2], values: [[-1.5, 0, 0], [-0.5, 1, 0], [0.5, 0, 0], [1.5, 1, 0], [-1.5, 0, 0]], interpolation };
  return create.clip(interpolation ?? 'linear', { 'ball.position': track });
};
const clips = [make('linear'), make('smooth'), make('step')];
const e = world.spawn(Transform, SceneObject.with({ object: create.group(ball) }), Animator.with({ clips, play: 'linear' }));
let i = 0;
addEventListener('pointerdown', () => {
  world.require(e, Animator).play = clips[++i % 3].name;
  console.log('內插：', clips[i % 3].name);
});
console.log('點畫面切換 linear／smooth／step');
engine.start();
```

## AnimationClip
模型動畫片段（three.js 的型別）：`create.clip` 建立，或 `Model` 載入的模型附帶（`model.animations`），交給 `Animator` 的 `clips` 播放。

```ts
const gltf = await assets.load('models/robot.gltf', 'gltf');
const fromModel: AnimationClip[] = gltf.animations;
const mine: AnimationClip = create.clip('nod', { 'Head.rotation': { times: [0, 0.5, 1], values: [[0, 0, 0], [0.4, 0, 0], [0, 0, 0]] } });
console.log('模型的片段：', fromModel.map((c) => `${c.name}（${c.duration} 秒）`));
console.log('自己做的：', mine.name, mine.duration, '秒');
spawn.camera(world, { position: [2, 2, 4], target: [0, 0.8, 0] });
spawn.defaultLights(world);
world.spawn(Transform, Model.with({ url: 'models/robot.gltf' }), Animator.with({ clips: [...fromModel, mine], play: 'nod' }));
engine.start();
```
