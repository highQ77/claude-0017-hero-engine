# packages/camkit 的範例

## default
CamKit 體感套件：只要安裝 camkit（影像處理程式庫 opencv.js 由套件自己載入、封裝在裡面，CamKit 的 API 不會用到它；遊戲要自己做影像處理時可以另外安裝 opencv 套件，共用同一份）。範例都用 `source: 'sample'`（內建的範例影片：書房、坐進來的玩家，33 秒一輪），沒有攝影機也能看；換成 `'camera'` 就是自己的攝影機。`<UICamView>` 顯示畫面與提示。

```ts height=360
import camkit, { CamKitKey } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample' });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView overlay="debug"/></UI>`);
cam.on('status', (e) => console.log('狀態：', e.status));
cam.on('pose', (e) => console.log(`${cam.time.toFixed(1)} 秒 姿勢：${e.pose}`));
engine.start();
```

## CamKitKey
取得 CamKit：`world.getResource(CamKitKey)`（安裝 camkit 套件後才有）。這裡每秒印一次目前的狀態、姿勢與傾斜量。

```ts height=360
import camkit, { CamKitKey } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample' });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView/></UI>`);
let next = 0;
engine.on('update', () => {
  if (cam.time < next) return;
  next = cam.time + 1;
  console.log(`${cam.time.toFixed(0)} 秒：${cam.status}，${cam.pose}，傾斜 ${cam.lean.toFixed(2)}（${cam.sampleLabel}）`);
});
engine.start();
```

## CAM_DEFAULT_THRESHOLDS
預設的門檻（S = 肩寬、W／H = 畫面寬高）。調整時只寫要改的：安裝時 `thresholds: { lean: 0.3 }`，或之後 `cam.setThresholds({ … })`。

```ts
import { CAM_DEFAULT_THRESHOLDS } from '@engine/packages/camkit';

console.log('傾斜：頭移動超過', CAM_DEFAULT_THRESHOLDS.lean, '個肩寬');
console.log('舉手：比頭頂高', CAM_DEFAULT_THRESHOLDS.raise, '個肩寬');
console.log('停留按鈕：', CAM_DEFAULT_THRESHOLDS.dwell, '秒');
```

## CamKit
CamKit 的狀態、辨識結果與控制：`status`、`pose`、`lean`（左右傾斜）、`depth`（往前靠、往後仰）、`steer`／`steering`（雙手方向盤）、`body`、`hand`、`fingers`、`baseline`；`relearn(秒)` 重新學背景（先倒數 `learnDelay` 秒讓玩家離開座位，`countdown` 是剩下的秒數）、`recalibrate()` 重新校正、`setSource()` 換來源、`setDetector()` 換偵測方式（`detector`）。按「重新校正」後要再坐好不動一下。

```ts height=360
import camkit, { CamKitKey } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample' });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI>
  <UICamView overlay="debug"/>
  <UILayout position="absolute" left="10" top="10" gap="6" dir="h">
    <UIButton id="re" text="重新校正" onClick="recalibrate"/>
  </UILayout>
  <UILabel id="info" position="absolute" left="10" bottom="10" color="#fff" fontSize="14"/>
</UI>`);
ui.setHandlers({ recalibrate: () => cam.recalibrate() });
engine.on('update', () => {
  const b = cam.body;
  ui.require<UILabel>('info').setText(
    `${cam.status}｜${cam.pose}｜傾斜 ${cam.lean.toFixed(2)}｜前後 ${cam.depth.toFixed(2)}｜頭頂 ${b ? b.top.toFixed(2) : '-'}｜${cam.fps.toFixed(0)} fps`,
  );
});
engine.start();
```

## CamKitOptions
安裝的設定：來源、偵測方式（`detector`：`'classic'` 預設、`'model'` 身體關鍵點模型）、鏡像、處理解析度（越小越快）、每秒處理次數（只影響效能，各種時間都用秒數計算）、學背景幾秒（`learnTime`，預設約 1.3）、學背景前倒數幾秒（`learnDelay`，攝影機預設 3、範例影片 0）、姿勢要連續幾秒才確認（`holdTime`，預設 0.2）、門檻、提示、自動開始、範例影片的按鈕（`sampleButtons`，預設 true：來源是範例影片時自動加上影片裡的人會去按的按鈕，id 是 `sample:waveLeft`、`sample:waveRight`、`sample:start`、`sample:next`、`sample:bubbleLeft`、`sample:bubbleRight`；自己放按鈕時設成 false）、光線（`lockExposure` 學背景時鎖住攝影機的自動曝光與白平衡、`compensateBrightness` 亮度補償、`autoRelearn` 光線大變化時自動重新學背景，預設都是 true）、手指（`fingers`，預設 false：另外載入手部模型，約 7.8 MB，辨識手形與捏；範例影片不下載）、MediaPipe 在 Web Worker 裡偵測（`modelWorker`，預設 true；不能用時自動改在主執行緒上）。

```ts height=360
import camkit, { CamKitKey, type CamKitOptions } from '@engine/packages/camkit';

spawn.camera(world);
const options: CamKitOptions = {
  source: 'sample',
  processWidth: 320, // 比預設的 480 快
  rate: 20,
  holdTime: 0.15, // 姿勢連續 0.15 秒就確認（預設 0.2）
  thresholds: { lean: 0.15 }, // 稍微傾斜就算
  autoStart: false,
  autoRelearn: false, // 光線大變化時只提示，不自動重新學背景
};
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, options);
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView overlay="silhouette"/></UI>`);
console.log('autoStart: false → 狀態', cam.status);
await cam.start();
cam.on('pose', (e) => console.log(e.pose));
engine.start();
```

## CamKitThresholds
門檻的型別。這裡把「舉手」改得更容易：手舉到耳朵旁邊（比頭頂低一點）就算。

```ts height=360
import camkit, { CamKitKey, type CamKitThresholds } from '@engine/packages/camkit';

spawn.camera(world);
const easy: Partial<CamKitThresholds> = { raise: -0.2 };
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample', thresholds: easy });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView overlay="debug"/></UI>`);
console.log('舉手門檻：', cam.thresholds.raise);
cam.on('pose', (e) => console.log(`${cam.time.toFixed(1)} 秒：${e.pose}`));
engine.start();
```

## CamDetector
偵測方式：`'classic'`（預設，背景相減找人、膚色找手；不用下載模型）或 `'model'`（MediaPipe Pose 身體關鍵點模型的人像遮罩與手的關鍵點；不用學背景、不怕光線與長袖；第一次用攝影機時下載約 21 MB）。安裝時 `detector`，之後 `cam.setDetector()` 換。model 播範例影片時用影片腳本的骨架代替模型（程式畫的人形模型認不出來），不會下載。

```ts height=360
import camkit, { CamKitKey, type CamDetector } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample' });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView overlay="debug"/></UI>`);
const show = () => console.log(`${cam.detector}：狀態 ${cam.status}，手 ${cam.hands.left.source}`);
show(); // classic：先學背景
setTimeout(async () => {
  const next: CamDetector = 'model';
  await cam.setDetector(next); // 重新開始；model 不用學背景
  show();
}, 8000);
engine.start();
```

## CamLighting
光線處理的狀態（`cam.lighting`）：攝影機的自動曝光鎖住了沒（`exposureLocked`，範例影片和不支援的攝影機是 false）、這一格的亮度補償倍率（`gain`，1 是沒有補償）、光線是不是突然大變化（`changed`，持續 `lightTime` 秒就自動重新學背景）。背景跟著慢慢變的速度是門檻 `backgroundAdapt`（秒，預設 10）。

```ts height=360
import camkit, { CamKitKey, type CamLighting } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample', thresholds: { backgroundAdapt: 5 } });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView/></UI>`);
const show = (l: CamLighting) =>
  `曝光${l.exposureLocked ? '鎖住' : '自動'}、補償 ×${l.gain.toFixed(2)}${l.changed ? '、光線大變化' : ''}`;
setInterval(() => console.log(`${cam.time.toFixed(1)} 秒：${show(cam.lighting)}`), 3000);
cam.on('relearn', (e) => console.log('重新學背景：', e.reason));
engine.start();
```

## CamStatus
狀態：`idle` → `starting` → `learning`（請離開座位）→ `waiting`（沒有人）→ `calibrating`（請坐好不動）→ `tracking`。出錯時 `error`，看 `cam.error`。

```ts height=360
import camkit, { CamKitKey, type CamStatus } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample' });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView/></UI>`);
const names: Record<CamStatus, string> = {
  idle: '還沒開始',
  starting: '開攝影機',
  learning: '學背景',
  waiting: '等人坐進來',
  calibrating: '校正中',
  tracking: '辨識中',
  error: '出錯了',
};
cam.on('status', (e) => console.log(`${names[e.previous]} → ${names[e.status]}`));
engine.start();
```

## CamPose
持續的姿勢：要連續 0.2 秒（`holdTime`）才確認，換姿勢時觸發 `pose` 事件；每一幀也可以直接問 `cam.pose`。左右以玩家為準。`crossArms`、`drawBowLeft`／`drawBowRight`（拉弓，左右是拿弓的手）、`touchHead`、`touchShoulders` 要用身體關鍵點，只有 `detector: 'model'` 有。第二支範例影片 `'sampleGestures'` 在 7.8 秒往前靠、9.3 秒往後仰、15.3 秒指向左邊、16.9 秒指向右邊、23.5 秒雙手交叉、25.3 秒拉弓、27.1 秒摸頭、28.7 秒摸肩膀。

```ts height=360
import camkit, { CamKitKey, type CamPose } from '@engine/packages/camkit';
import camkitModel from '@engine/packages/camkit/model';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
// 第二支範例影片、model：指向、前後、交叉、拉弓、摸頭、摸肩膀都看得到（第一支 'sample' 是舉手、傾斜、低頭、張開雙臂）
await plugins.install(camkit, { source: 'sampleGestures', detector: 'model', models: camkitModel });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView overlay="silhouette"/><UILabel id="pose" position="absolute" left="12" top="10" fontSize="28" color="#fff"/></UI>`);
const text: Record<CamPose, string> = {
  none: '', neutral: '坐好', raiseLeft: '舉左手', raiseRight: '舉右手', raiseBoth: '舉雙手',
  armsOpen: '張開雙臂', pointLeft: '指向左邊', pointRight: '指向右邊', leanLeft: '向左傾', leanRight: '向右傾',
  leanForward: '往前靠', leanBack: '往後仰', duck: '低頭閃躲',
  crossArms: '雙手交叉', drawBowLeft: '拉弓（左手拿弓）', drawBowRight: '拉弓（右手拿弓）',
  touchHead: '摸頭', touchShoulders: '摸肩膀',
};
cam.on('pose', (e) => {
  ui.require<UILabel>('pose').setText(text[e.pose]);
  console.log(`${cam.time.toFixed(1)} 秒（${cam.sampleLabel}）：${e.pose}`);
});
engine.start();
```

## CamGesture
一次性的動作：`swipeLeft`、`swipeRight`、`swipeUp`、`swipeDown`、`slash`（斜劈，方向在 `direction`）、`wave`、`nod`（點頭）、`shake`（搖頭）、`duck`（從坐好低頭的那一刻）、`raiseLeft`／`raiseRight`／`raiseBoth`（舉手的那一刻）、`clap`（雙手拍掌，每拍一下一次；`x`、`y` 是兩手合起來的位置）、`punch`（出拳，只有 `detector: 'model'`）、`pinch`（拇指和食指捏一下，要 `fingers: true`）；`punch`、`pinch` 的 `hand` 是哪一隻手。範例影片在 4 秒舉左手，13.7、16.3 秒揮手，17.8 秒向右滑動，27.7～28.9 秒拍手三下；其他手勢在第二支範例影片 `'sampleGestures'`（這個範例用它）：4 秒點頭、6 秒搖頭、11 秒往上滑、13.2 秒往下滑、21.6 秒斜劈、30.3 秒出拳、35.5 與 36 秒捏。

```ts height=360
import camkit, { CamKitKey, type CamGesture } from '@engine/packages/camkit';
import camkitModel from '@engine/packages/camkit/model';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
// 第二支範例影片、model、手指：點頭、搖頭、上下滑、斜劈、出拳、捏都看得到
await plugins.install(camkit, { source: 'sampleGestures', detector: 'model', fingers: true, models: camkitModel });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView/></UI>`);
const text: Record<CamGesture, string> = {
  swipeLeft: '← 滑動',
  swipeRight: '滑動 →',
  swipeUp: '↑ 滑動',
  swipeDown: '↓ 滑動',
  slash: '斜劈',
  wave: '揮手 👋',
  nod: '點頭',
  shake: '搖頭',
  duck: '閃躲！',
  raiseLeft: '舉起左手',
  raiseRight: '舉起右手',
  raiseBoth: '舉起雙手',
  clap: '拍手 👏',
  punch: '出拳',
  pinch: '捏',
};
cam.on('gesture', (e) => {
  const extra = [
    e.x !== undefined ? `x = ${e.x.toFixed(2)}` : '',
    e.hand ? `${e.hand === 'left' ? '左手' : '右手'}` : '',
    e.direction ? `方向 (${e.direction.x.toFixed(2)}, ${e.direction.y.toFixed(2)})` : '',
  ].filter(Boolean);
  console.log(`${cam.time.toFixed(1)} 秒（${cam.sampleLabel}）：${text[e.gesture]}（${extra.join('，')}）`);
});
engine.start();
```

## CamHandShape
手形（`fingers: true` 時）：`open`（張開）、`fist`（握拳）、`point`（比一）、`victory`（比 V）、`thumbsUp`（比讚）、`other`、`none`（找不到手）。連續 0.15 秒才確認，改變時觸發 `handShape` 事件；也可以綁在動作上：`'Cam:hand:fist'`（握拳時按著）。第二支範例影片 32.6～35 秒左手依序張開、握拳、比一、比 V、比讚。

```ts height=360
import camkit, { CamKitKey, type CamHandShape } from '@engine/packages/camkit';
import camkitModel from '@engine/packages/camkit/model';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sampleGestures', fingers: true, models: camkitModel });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView overlay="debug"/></UI>`);
const text: Record<CamHandShape, string> = {
  none: '（沒有手）', open: '張開 ✋', fist: '握拳 ✊', point: '比一 ☝', victory: '比 V ✌', thumbsUp: '比讚 👍', other: '其他',
};
cam.on('handShape', (e) => console.log(`${cam.time.toFixed(1)} 秒 ${e.hand === 'left' ? '左手' : '右手'}：${text[e.shape]}`));
input.actions.bind('grab', ['Space', 'Cam:hand:fist']);
engine.on('update', () => input.actions.wasPressed('grab') && console.log('抓！'));
engine.start();
```

## CamFingers
一隻手的手指：`cam.fingers.left`／`right`（以玩家為準）的 `found`、`x`、`y`（手心）、`shape`、`extended`（拇指到小指哪幾根伸直）、`count`（伸直幾根）、`pinch`（拇指和食指捏著）、`pinchX`、`pinchY`。要安裝時 `fingers: true`（另外載入 MediaPipe 手部模型，約 7.8 MB；classic、model 都可以用）。捏一下是 `pinch` 手勢，`trigger: 'pinch'` 的按鈕在捏的位置按下。第二支範例影片 35.5、36 秒在按鈕上捏兩下。

```ts height=360
import camkit, { CamKitKey, type CamFingers } from '@engine/packages/camkit';
import camkitModel from '@engine/packages/camkit/model';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sampleGestures', fingers: true, sampleButtons: false, models: camkitModel });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView overlay="debug"/></UI>`);
cam.addButton({ id: 'ok', x: 0.64, y: 0.51, radius: 0.08, label: '捏我', trigger: 'pinch' });
cam.on('button', (e) => console.log(`${cam.time.toFixed(1)} 秒：捏了按鈕 ${e.id}`));
const describe = (f: Readonly<CamFingers>) => (f.found ? `${f.shape}（${f.count} 根）${f.pinch ? ' 捏著' : ''}` : '-');
let was = '';
engine.on('update', () => {
  const now = `左手 ${describe(cam.fingers.left)}｜右手 ${describe(cam.fingers.right)}`;
  if (now !== was) console.log(`${cam.time.toFixed(1)} 秒 ${now}`);
  was = now;
});
engine.start();
```

## CamBody
這一格看到的身體（畫面座標）：外框、頭頂、頭的位置、頭兩側的最高點（舉起的手）、面積、是否碰到底邊。沒有人時 `cam.body` 是 null。

```ts height=360
import camkit, { CamKitKey, type CamBody } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample' });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView overlay="debug"/></UI>`);
const describe = (b: CamBody) =>
  `頭頂 ${b.top.toFixed(2)}，頭 ${b.headX.toFixed(2)}，左側最高 ${b.sideTop.left.toFixed(2)}，右側 ${b.sideTop.right.toFixed(2)}，寬 ${b.box.width.toFixed(2)}` +
  (b.shoulders ? `，兩肩寬 ${b.shoulders.width.toFixed(2)}（model 才有）` : '');
let next = 3;
engine.on('update', () => {
  if (cam.time < next || !cam.body) return;
  next = cam.time + 1.5;
  console.log(`${cam.time.toFixed(1)} 秒：${describe(cam.body)}`);
});
engine.start();
```

## CamBaseline
坐好時的基準：頭頂、頭的位置、肩寬（坐好不動約半秒後記下，`calibrated` 事件）。所有門檻都是「幾個肩寬」，坐得遠近不同也不用改。

```ts height=360
import camkit, { CamKitKey, type CamBaseline } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample' });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView overlay="debug"/></UI>`);
cam.on('calibrated', (e) => {
  const b: CamBaseline = e.baseline;
  console.log(`已校正：頭頂 ${b.top.toFixed(3)}，頭的位置 ${b.headX.toFixed(3)}，肩寬 ${b.width.toFixed(3)}（畫面寬的比例）`);
});
cam.on('leave', () => console.log('人離開了，基準清掉：', cam.baseline));
engine.start();
```

## CamHand
手（classic 用膚色、model 用身體關鍵點，`source` 是 `'skin'` 或 `'pose'`）：`found` 找到手、`active` 手舉到肩膀附近以上（手放在桌上時停用）、`x`、`y` 平滑後的位置（畫面座標）。`cam.hand` 是游標（畫面右側的手；停留按鈕游標、左手、右手都接受）；`cam.hands.left`、`cam.hands.right` 是分開追蹤的左右手（以玩家為準，和姿勢的左右一樣）。這裡左手畫綠色圈、右手畫紅色圈、游標畫白點：範例影片 4 秒舉左手、5.6 秒舉雙手、19～23 秒左手停在兩個位置上。畫面座標換成介面座標用 `<UICamView>` 的 `videoRect`（畫面在介面上的範圍）。

```ts height=360
import camkit, { CamKitKey, type CamHand, type UICamView } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample' });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView id="view"/><UICanvas id="c" position="absolute" left="0" top="0" width="100%" height="100%" background="#00000000" pointerEvents="none"/></UI>`);
const view = ui.require<UICamView>('view');
const canvas = ui.require<UICanvas>('c');
engine.on('update', () => {
  const g = canvas.getContext();
  g.clearRect(0, 0, canvas.width, canvas.height);
  const r = view.videoRect;
  const at = (h: CamHand) => [r.x + h.x * r.width, r.y + h.y * r.height] as const;
  for (const [h, color] of [
    [cam.hands.left, '#22dd66'],
    [cam.hands.right, '#ff4545'],
  ] as const) {
    if (!h.found) continue;
    const [x, y] = at(h);
    g.globalAlpha = h.active ? 1 : 0.4; // 手放下時淡一點
    g.strokeStyle = color;
    g.lineWidth = 4;
    g.beginPath();
    g.arc(x, y, 18, 0, Math.PI * 2);
    g.stroke();
  }
  g.globalAlpha = 1;
  if (cam.hand.found && cam.hand.active) {
    const [x, y] = at(cam.hand);
    g.fillStyle = '#ffffff';
    g.beginPath();
    g.arc(x, y, 5, 0, Math.PI * 2);
    g.fill();
  }
});
engine.start();
```

## CamAnchor
跟著玩家擺放的位置：手搆得到、頭碰不到。`cam.anchor(名稱)` 傳回畫面座標（還沒校正時 null）。Left／Right 是畫面的左右。

```ts height=360
import camkit, { CamKitKey, type CamAnchor } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample' });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView overlay="silhouette"/></UI>`);
const names: CamAnchor[] = ['aboveLeft', 'aboveRight', 'shoulderLeft', 'shoulderRight', 'sideLeft', 'sideRight'];
cam.on('calibrated', () => {
  for (const n of names) {
    const p = cam.anchor(n)!;
    console.log(`${n}：(${p.x.toFixed(2)}, ${p.y.toFixed(2)})`);
  }
});
engine.start();
```

## CamTrigger
虛擬按鈕的觸發方式：`touch`（剪影碰到，碰泡泡）、`wave`（在按鈕上揮動，手只是經過不會觸發）、`dwell`（任何一隻舉起的手停留 1.2 秒：游標、左手、右手都算，畫面兩邊的按鈕都按得到）、`pinch`（拇指和食指在按鈕上捏一下；要 `fingers: true`，見 `CamFingers`）。

```ts height=360
import camkit, { CamKitKey, type CamTrigger } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample', sampleButtons: false }); // 自己的按鈕：不加範例影片的按鈕
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView overlay="debug"/></UI>`);
const buttons: [string, number, number, CamTrigger][] = [
  ['右上', 0.84, 0.16, 'wave'],
  ['左上', 0.16, 0.16, 'wave'],
  ['開始', 0.77, 0.33, 'dwell'],
];
for (const [id, x, y, trigger] of buttons) cam.addButton({ id, x, y, width: 0.2, height: 0.2, trigger });
cam.on('button', (e) => console.log(`${cam.time.toFixed(1)} 秒：${e.id}（${e.trigger}）`));
engine.start();
```

## CamButtonDef
按鈕的設定：位置（`x`、`y` 或 `anchor`）、大小（`width`／`height` 方形或 `radius` 圓形，畫面的比例）、顯示的文字（`label`，`<UICamView>` 畫按鈕時用）、觸發方式、冷卻、停留秒數、重疊比例、能量門檻、啟用。

```ts height=360
import camkit, { CamKitKey, type CamButtonDef } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample', sampleButtons: false }); // 自己的按鈕：不加範例影片的按鈕
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView overlay="debug"/></UI>`);
const bubbles: CamButtonDef[] = [
  { id: '左上泡泡', anchor: 'aboveLeft', radius: 0.06, trigger: 'touch', cooldown: 2 },
  { id: '右上泡泡', anchor: 'aboveRight', radius: 0.06, trigger: 'touch', cooldown: 2 },
  { id: '左肩泡泡', anchor: 'shoulderLeft', radius: 0.055, trigger: 'touch', cooldown: 2 },
  { id: '右肩泡泡', anchor: 'shoulderRight', radius: 0.055, trigger: 'touch', cooldown: 2 },
];
let score = 0;
for (const def of bubbles) cam.addButton(def).on('press', () => console.log(`碰到${def.id}，得分 ${++score}`));
engine.start();
```

## CamButton
`cam.addButton` 傳回的按鈕：`progress`、`hover`、`pressed`、`set()` 移動或改大小、`cooldown(秒)`、`on('press' | 'enter' | 'leave')`。這裡的泡泡在玩家右上方左右飄動，破掉 2 秒後才出現。

```ts height=360
import camkit, { CamKitKey, type CamButton } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample', sampleButtons: false }); // 自己的按鈕：不加範例影片的按鈕
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView overlay="debug"/></UI>`);
const bubble: CamButton = cam.addButton({ id: 'bubble', x: 0.8, y: 0.13, radius: 0.06, trigger: 'touch' });
bubble.on('enter', () => console.log('碰到了…'));
bubble.on('press', () => {
  console.log(`${cam.time.toFixed(1)} 秒：破了！`);
  bubble.cooldown(2);
});
engine.on('update', (time) => bubble.set({ x: 0.8 + 0.03 * Math.sin(time.elapsed * 2) }));
engine.start();
```

## CamButtonEvents
按鈕的事件：`press`（觸發）、`enter`（開始碰到、游標移進來）、`leave`（離開）。

```ts height=360
import camkit, { CamKitKey, type CamButtonEvents } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample', sampleButtons: false }); // 自己的按鈕：不加範例影片的按鈕
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView overlay="debug"/></UI>`);
const start = cam.addButton({ id: 'start', x: 370 / 480, y: 120 / 360, radius: 34 / 480, trigger: 'dwell' });
const log = (type: keyof CamButtonEvents) => (e: CamButtonEvents[typeof type]) =>
  console.log(`${cam.time.toFixed(1)} 秒：${e.button.id} ${type}`);
start.on('enter', log('enter'));
start.on('press', log('press'));
start.on('leave', log('leave'));
engine.start();
```

## CamKitEvents
CamKit 的所有事件：`status`、`calibrated`、`pose`、`gesture`、`handShape`（手形改變，要 `fingers: true`）、`button`、`enter`、`leave`、`relearn`（重新學背景：`manual` 呼叫 `relearn()`、`light` 光線大變化自動）、`prompt`。`on` 傳回取消收聽的函式。

```ts height=360
import camkit, { CamKitKey, type CamKitEvents } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample' });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView/></UI>`);
const show = <K extends keyof CamKitEvents>(type: K) =>
  cam.on(type, (e: CamKitEvents[K]) => console.log(`${cam.time.toFixed(1)} 秒 ${type}`, JSON.stringify(e)));
show('enter');
show('leave');
show('relearn');
show('prompt');
const offGesture = show('gesture');
setTimeout(() => {
  offGesture();
  console.log('不再收聽 gesture');
}, 15_000);
engine.start();
```

## CamSource
影像來源：`'camera'`、`'sample'`（範例影片，33 秒）、`'sampleGestures'`（第二支範例影片，40 秒：點頭、搖頭、前後、上下滑動、指向、方向盤、斜劈、交叉、拉弓、摸頭、摸肩、出拳、手形與捏）、`<video>`、`<canvas>`、`MediaStream`。`cam.setSource()` 可以隨時換（重新學背景）。

```ts height=360
import camkit, { CamKitKey, type CamSource } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample' });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI>
  <UICamView/>
  <UILayout position="absolute" left="10" top="10" dir="h" gap="6">
    <UIButton text="範例影片" onClick="sample"/>
    <UIButton text="更多手勢" onClick="gestures"/>
    <UIButton text="我的攝影機" onClick="camera"/>
  </UILayout>
</UI>`);
const use = (source: CamSource) => cam.setSource(source).then(() => console.log('來源：', source, cam.status, cam.error ?? ''));
ui.setHandlers({ sample: () => use('sample'), gestures: () => use('sampleGestures'), camera: () => use('camera') });
engine.start();
```

## CamDebugLayer
偵錯圖層：`silhouette`（剪影）、`head`（頭的範圍與外框）、`baseline`（基準線）、`sides`（頭兩側最高點）、`hand`（畫面左邊的手綠色圈「左」、右邊的手紅色圈「右」，以畫面為準；游標白點、肩膀）、`buttons`、`skeleton`（身體關鍵點的骨架，`detector: 'model'` 時才有）、`fingers`（手指的關鍵點、手形與捏的位置，`fingers: true` 時才有）。`cam.drawDebug(ctx, 寬, 高, 圖層)` 畫在任何畫布上，座標是 0～寬、0～高：疊在 `<UICamView>` 上時先移到它的 `videoRect`。

```ts height=360
import camkit, { CamKitKey, type CamDebugLayer, type UICamView } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample' });
const cam = world.getResource(CamKitKey)!;
ui.loadString(`<UI><UICamView id="view"/><UICanvas id="c" position="absolute" left="0" top="0" width="100%" height="100%" background="#00000000" pointerEvents="none"/></UI>`);
const view = ui.require<UICamView>('view');
const canvas = ui.require<UICanvas>('c');
const layers: CamDebugLayer[] = ['head', 'baseline', 'sides', 'hand'];
engine.on('update', () => {
  const g = canvas.getContext();
  g.clearRect(0, 0, canvas.width, canvas.height);
  const r = view.videoRect; // 攝影機畫面在介面上的範圍
  g.save();
  g.translate(r.x, r.y);
  cam.drawDebug(g, r.width, r.height, layers);
  g.restore();
});
engine.start();
```

## DebugCanvas
`drawDebug` 用到的繪圖方法：瀏覽器 canvas 的 `getContext('2d')`、`UICanvas` 的 `getContext()` 都可以。這裡畫在網頁上一般的 `<canvas>`。

```ts height=360
import camkit, { CamKitKey, type DebugCanvas } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample' });
const cam = world.getResource(CamKitKey)!;
const el = document.createElement('canvas');
el.width = 320;
el.height = 240;
el.style.cssText = 'position:absolute;left:8px;top:8px;background:#000;border-radius:6px';
document.body.append(el);
const g: DebugCanvas = el.getContext('2d')!;
engine.on('update', () => {
  if (cam.video) el.getContext('2d')!.drawImage(cam.video, 0, 0, 320, 240);
  cam.drawDebug(g, 320, 240);
});
engine.start();
```

## UICamView
`<UICamView>`：攝影機畫面（繼承 UICanvas，預設鋪滿整個介面、鏡像跟著 `cam.mirror`）。屬性：`fit`（預設 `contain`：整個畫面放進元件裡、比例不變、多的地方留黑邊；`cover`：鋪滿元件、裁掉超出的部分）、`overlay="none|silhouette|debug"`、`dim`（剪影以外變暗 0～1）、`prompts`（顯示提示，預設 true）、`buttons`（畫出程式加上的按鈕與範例影片的按鈕：文字、停留的圓弧、揮動的能量條、觸發時閃一下，預設 true；`<UICamButton>` 自己畫，不在這裡畫）。`videoRect` 是畫面在介面上的範圍。

```ts height=360
import camkit, { type UICamView } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample' });
ui.loadString(`<UI><UICamView id="cam" fit="contain" dim="0.6" overlay="silhouette"/></UI>`);
const view = ui.require<UICamView>('cam');
setTimeout(() => console.log('畫面範圍：', JSON.stringify(view.videoRect)), 500);
engine.start();
```

## UICamButton
`<UICamButton>`：體感按鈕（繼承 UIButton）。`anchor` 跟著玩家擺放（校正前不顯示），沒有 anchor 時照一般排版。`trigger`（預設 dwell）、`dwell`、`cooldown`、`shape="circle"`；事件 `press`（`onPress`）、`enter`、`leave`。也可以用滑鼠按（開發時不用坐到鏡頭前）。

```ts height=360
import camkit, { type UICamButton } from '@engine/packages/camkit';

spawn.camera(world);
const plugins = new PluginManager(engine, { api: engineApi });
await plugins.install(camkit, { source: 'sample', sampleButtons: false }); // 自己的按鈕：不加範例影片的按鈕
ui.loadString(`<UI>
  <UICamView/>
  <UICamButton id="start" anchor="sideRight" width="90" height="56" label="開始" onPress="start"/>
  <UICamButton id="menu" anchor="aboveLeft" width="90" height="56" label="選單" trigger="wave"/>
  <UICamButton id="next" position="absolute" top="20" right="20" width="110" height="56" label="下一頁" trigger="wave"/>
</UI>`);
ui.setHandlers({ start: () => console.log('開始！') });
for (const id of ['menu', 'next']) ui.require<UICamButton>(id).on('press', () => console.log(id, '觸發'));
engine.start();
```
