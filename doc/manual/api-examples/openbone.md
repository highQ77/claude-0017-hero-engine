# @engine/openbone 的範例

範例用的動畫檔是 `anim/walker.obonb`（和 OpenBone 預覽器的預設檔案相同：走路、待機、跳躍，狀態機 `character`）。播放器用 three.js 的 WebGPURenderer 繪製：支援 WebGPU 時用 WebGPU，不支援時（例如舊版 Safari）自動改用 WebGL2。

## UIOpenBone
介面元件 `<UIOpenBone>`：在 2D 介面裡播放骨骼動畫。先呼叫一次 `registerUIOpenBone()`；`whenReady()` 等檔案載入好，`player` 是播放器。按按鈕切換走路、跳躍，或直接點角色的身體跳、點地面切換走路（狀態機的點擊監聽）。

```ts
registerUIOpenBone();
ui.loadString(`<UI dir="h" gap="14" padding="14" background="#1b1f18">
  <UIOpenBone id="hero" src="anim/walker.obonb" width="250" height="250" background="#262b22" radius="12"/>
  <UILayout gap="8">
    <UIButton text="走路／停下" onClick="walk"/>
    <UIButton text="跳" onClick="jump"/>
  </UILayout>
</UI>`);
const hero = ui.require<UIOpenBone>('hero');
ui.setHandlers({
  walk: async () => {
    const player = await hero.whenReady();
    player.setInput('walk', !player.stateMachine?.input('walk'));
  },
  jump: () => hero.player?.fireTrigger('jump'),
});
hero.on('animationEvent', (e) => console.log('動畫事件', (e.value as OBoneFiredEvent).name));
engine.start();
```

## registerUIOpenBone
註冊 `<UIOpenBone>`（引擎的模組沒有副作用，不會自動註冊）。註冊後 3D 介面面板也能用：面板裡的角色一樣可以點。

```ts
registerUIOpenBone();
spawn.camera(world, { position: [0.8, 1.5, 3], target: [0, 1.1, 0] });
spawn.grid(world);
world.spawn(Transform.at(0, 1.1, 0), UIPanel3D.with({
  xml: `<UI width="360" height="360">
    <UIOpenBone src="anim/walker.obonb" width="100%" height="100%" background="#1e221ccc" radius="16"/>
  </UI>`,
  worldWidth: 1.6,
}));
engine.start();
```

## OBonePlayer
不經過介面直接用播放器：給它一張自己的畫布（`canvas` 選項），每幀 `update(秒)` 推進時間、`render(寬, 高)` 畫在那張畫布上。這裡讓角色一直走。

```ts height=300
const canvas = document.createElement('canvas');
canvas.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;background:#1b1f18';
document.body.append(canvas);
const player = await OBonePlayer.load('anim/walker.obonb', { canvas });
player.setInput('walk', true);
let last = performance.now();
function frame(now: number) {
  player.update((now - last) / 1000);
  last = now;
  player.render(canvas.clientWidth * devicePixelRatio, canvas.clientHeight * devicePixelRatio);
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
console.log('繪製：', player.backend, '｜動畫', player.animationNames.join('、'), '｜狀態機', player.stateMachineNames.join('、'));
```

## OBonePlayerOptions
建立播放器的設定：一開始播哪一段動畫（或哪個狀態機）、是否循環、是否執行檔案裡的腳本、是否播放事件的音效。

```ts console
const player = await OBonePlayer.load('anim/walker.obonb', { animation: 'jump', loop: false, scripts: false, audio: false });
console.log('播放', player.track?.anim.name, '循環', player.track?.loop, '狀態機', player.stateMachine);
for (let i = 0; i < 90; i++) player.update(1 / 60);
console.log('1.5 秒後停在', player.track?.sampleTime.toFixed(2), '/', player.track?.anim.duration.toFixed(2), '秒');
```

## OBoneFiredEvent
動畫事件：`player.onEvent` 收到（介面元件是 `animationEvent` 事件）。走路動畫每一步觸發一次 footstep，`string` 是哪隻腳。

```ts console
const player = await OBonePlayer.load('anim/walker.obonb', { animation: 'walk', audio: false });
player.onEvent.add((e: OBoneFiredEvent) => console.log(`${e.name}（${e.string}）在 ${e.animation} 的 ${e.time.toFixed(2)} 秒`));
for (let i = 0; i < 120; i++) player.update(1 / 60);
```

## OBoneInputValue
狀態機輸入的值：bool、number（trigger 也是 bool，用掉就變回 false）。這裡打開 walk，腳本會讓 speed 慢慢變成 1。

```ts console
const player = await OBonePlayer.load('anim/walker.obonb', { audio: false });
const sm = player.stateMachine!;
player.setInput('walk', true);
for (let i = 0; i < 4; i++) {
  for (let f = 0; f < 15; f++) player.update(1 / 60);
  const speed: OBoneInputValue | undefined = sm.input('speed');
  console.log(`${(i + 1) * 0.25} 秒：speed =`, Number(speed).toFixed(2), '狀態', sm.stateNames.join());
}
```

## OBoneFit
舞台怎麼放進元件：`contain` 完整顯示（預設）、`cover` 填滿裁切、`fill` 拉伸、`none` 原尺寸。寫在 `<UIOpenBone fit="…">` 或 `player.fit`。

```ts
registerUIOpenBone();
const fits: OBoneFit[] = ['contain', 'cover', 'fill', 'none'];
ui.loadString(`<UI dir="h" gap="10" padding="12" background="#1b1f18">
  ${fits.map((f) => `<UILayout gap="4" align="center">
    <UIOpenBone src="anim/walker.obonb" fit="${f}" width="150" height="230" background="#262b22" radius="8"/>
    <UILabel color="#c4cbba">${f}</UILabel>
  </UILayout>`).join('')}
</UI>`);
engine.start();
```

## decodeOBone
解析檔案內容：`.obonb` 的位元組、JSON 文字或物件都可以（內嵌的圖片、音效是 `{ mime, bytes }`）。

```ts console
const bytes = await (await fetch('anim/walker.obonb')).arrayBuffer();
const doc = decodeOBone(bytes);
console.log(doc.name, `${doc.width}×${doc.height}`, `${(bytes.byteLength / 1024).toFixed(0)} KB`);
console.log('骨頭：', doc.skeleton.bones.map((b) => b.name).join('、'));
console.log('圖集：', doc.atlas?.pages.map((p) => `${p.width}×${p.height}`).join('、'));
```

## loadOBone
下載並解析檔案（只讀資料，不建立播放器；要播放用 `OBonePlayer.load`）。

```ts console
const doc = await loadOBone('anim/walker.obonb');
for (const a of doc.animations) console.log(a.name, `${a.duration} 秒`, `${a.timelines.length} 條時間軸`, `${a.events.length} 個事件`);
```

## OBoneDocument
解析後的動畫文件：舞台大小與原點、骨架（骨頭、插槽、皮膚、IK）、動畫、狀態機、腳本、圖集、音效。

```ts console
const doc: OBoneDocument = await loadOBone('anim/walker.obonb');
console.log('舞台', doc.width, 'x', doc.height, '原點', doc.originX, doc.originY);
const sm = doc.stateMachines[0];
console.log('狀態機', sm.name, '輸入', sm.inputs.map((i) => `${i.name}(${i.type})`).join('、'));
console.log('狀態', sm.layers[0].states.map((s) => `${s.name}[${s.type}]`).join('、'));
```

## OBoneFormatError
檔案格式錯誤（不是 OpenBone 檔案、檔案不完整、版本不支援）。

```ts console
try {
  decodeOBone('{"format":"spine"}');
} catch (error) {
  console.log(error instanceof OBoneFormatError, (error as Error).message);
}
const bytes = new Uint8Array(await (await fetch('anim/walker.obonb')).arrayBuffer());
try {
  decodeOBone(bytes.subarray(0, 1000));
} catch (error) {
  console.log('截斷的檔案：', (error as Error).message);
}
```

## hasWebGPU
這個瀏覽器有沒有 WebGPU 的 API。沒有也能播放：OpenBone 會改用 WebGL2 繪製。有 API 也可能沒有可用的顯示卡，實際用哪一個看 `backend`。

```ts console
console.log('WebGPU API：', hasWebGPU() ? '有' : '沒有');
const renderer = await OBoneRenderer.shared();
console.log('實際使用：', renderer.backend);
```

## OBoneRenderer
繪製器（three.js 的 WebGPURenderer）。所有 `<UIOpenBone>` 預設共用一個（`OBoneRenderer.shared()`），整個網頁只多一個 GPU context。`OBoneRenderer.forceWebGL = true` 讓之後建立的共用繪製器強制用 WebGL2（看看不支援 WebGPU 的瀏覽器的樣子）；已經建立過時先呼叫 `resetShared()`，再 `reload()` 已經在播的元件。

```ts
registerUIOpenBone();
OBoneRenderer.forceWebGL = true;
OBoneRenderer.resetShared();
ui.loadString(`<UI padding="12" background="#1b1f18">
  <UIOpenBone id="hero" src="anim/walker.obonb" width="250" height="250" background="#262b22" radius="12"/>
</UI>`);
ui.require<UIOpenBone>('hero').whenReady().then((p) => console.log('繪製：', p.backend));
engine.start();
```

## OBoneBackend
實際使用的繪圖 API：`'webgpu'`，或瀏覽器不支援 WebGPU 時的 `'webgl2'`（`player.backend`）。

```ts console
const renderer = await OBoneRenderer.shared();
const backend: OBoneBackend = renderer.backend;
console.log('OpenBone 用', backend === 'webgpu' ? 'WebGPU' : 'WebGL2', '繪製');
```

## OpenBonePlugin
OpenBone 的畫面圖層外掛：安裝後 `<UIOpenBone layer="…">` 可以畫在 2D 介面上層、介面下層，或 3D 場景下層（用引擎的繪製器畫，不經過介面畫布）。這裡角色在介面下層：右下角的介面面板蓋住它，它蓋住後面轉動的方塊。

```ts
registerUIOpenBone();
engine.use(new OpenBonePlugin());
spawn.camera(world, { position: [0, 0, 5], target: [0, 0, 0] });
spawn.defaultLights(world);
const box = spawn.mesh(world, { geometry: { box: 1.4 }, material: '#4a90d9', position: [0.4, 0, 0] });
ecs.addSystem({ name: 'spin', run: (w, t) => { const tr = w.get(box, Transform)!; tr.rotation.multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 1, 0).normalize(), t.delta)); } });
ui.loadString(`<UI>
  <UIOpenBone src="anim/walker.obonb" layer="belowUI" width="100%" height="100%"/>
  <UILayout position="absolute" right="16" bottom="16" padding="10" radius="10" background="#2a3424e6">
    <UILabel color="#c8f07a">介面面板（蓋在角色上面）</UILabel>
  </UILayout>
</UI>`);
engine.start();
```

## OBoneLayer
`<UIOpenBone>` 的 `layer` 屬性：`ui`（預設，畫在介面裡）、`aboveUI`、`belowUI`、`belowScene`。執行中也可以換（`set('layer', …)`）。點按鈕換層，看角色和面板、3D 方塊的前後關係。

```ts
registerUIOpenBone();
engine.use(new OpenBonePlugin());
spawn.camera(world, { position: [0, 0, 5], target: [0, 0, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { box: 1.4 }, material: '#4a90d9', position: [0.4, 0, 0] });
const layers: OBoneLayer[] = ['ui', 'aboveUI', 'belowUI', 'belowScene'];
let i = 0;
ui.loadString(`<UI>
  <UIOpenBone id="hero" src="anim/walker.obonb" width="100%" height="100%"/>
  <UILayout position="absolute" right="16" bottom="16" padding="10" gap="6" radius="10" background="#2a3424e6">
    <UILabel id="name" color="#c8f07a">layer = ui</UILabel>
    <UIButton text="換一層" onClick="next"/>
  </UILayout>
</UI>`);
ui.setHandlers({
  next: () => {
    const layer = layers[++i % layers.length];
    ui.require<UIOpenBone>('hero').set('layer', layer);
    ui.require<UILabel>('name').setText(`layer = ${layer}`);
  },
});
engine.start();
```

## OBoneScreenLayer
畫在畫面上的圖層（`ui` 以外的三種），`openbone.add` 用。這裡不經過介面，把同一個角色放在 3D 場景下層（當成背景）。

```ts
const openbone = new OpenBonePlugin();
engine.use(openbone);
spawn.camera(world, { position: [0, 0, 5], target: [0, 0, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { sphere: 0.9 }, material: '#d94a6a' });
const layer: OBoneScreenLayer = 'belowScene';
openbone.add(await OBonePlayer.load('anim/walker.obonb', { audio: false }), { layer });
engine.start();
```

## OBoneScreenOptions
`openbone.add` 的設定：哪一層、畫面上的範圍（CSS 像素；寬高沒寫時到畫面邊緣）、要不要由外掛推進播放器。

```ts
const openbone = new OpenBonePlugin();
engine.use(openbone);
spawn.camera(world, { position: [0, 0, 5], target: [0, 0, 0] });
const options: OBoneScreenOptions = { layer: 'aboveUI', x: 10, y: 10, width: 140, height: 140 };
const player = await OBonePlayer.load('anim/walker.obonb', { audio: false });
player.setInput('walk', true);
openbone.add(player, options);
ui.loadString(`<UI padding="16" align="end" justify="end"><UILabel color="#fff">左上角的小角色在介面上層</UILabel></UI>`);
engine.start();
```

## OBoneScreenItem
`openbone.add` 回傳的項目：`options` 可以隨時改（移動、換層），`remove()` 拿掉。這裡讓角色左右來回移動，3 秒後拿掉。

```ts
const openbone = new OpenBonePlugin();
engine.use(openbone);
spawn.camera(world, { position: [0, 0, 5], target: [0, 0, 0] });
const player = await OBonePlayer.load('anim/walker.obonb', { audio: false });
player.setInput('walk', true);
const item: OBoneScreenItem = openbone.add(player, { layer: 'aboveUI', x: 0, y: 40, width: 160, height: 160 });
let t = 0;
ecs.addSystem({ name: 'move', run: (_w, time) => { t += time.delta; item.options.x = 100 + Math.sin(t) * 80; } });
engine.timers.after(3, () => {
  item.remove();
  console.log('拿掉了，還剩', openbone.list.length, '個');
});
engine.start();
```

## OBONE_ABOVE_UI_ORDER
介面上層的疊加順序（`render.addOverlay` 的 order）：2D 介面是 100、場景轉場的淡出淡入是 200，所以介面上層的角色仍然會被轉場蓋住。

```ts console
console.log('介面下層', OBONE_BELOW_UI_ORDER, '< 2D 介面', UI_OVERLAY_ORDER, '< 介面上層', OBONE_ABOVE_UI_ORDER);
```

## OBONE_BELOW_UI_ORDER
介面下層的疊加順序：比 2D 介面（100）小，在 3D 場景之後、介面之前。自己的疊加圖層想放在角色和介面之間時，order 用兩者之間的數字。

```ts console
const between = (OBONE_BELOW_UI_ORDER + UI_OVERLAY_ORDER) / 2;
console.log('角色（', OBONE_BELOW_UI_ORDER, '）→ 自己的圖層（', between, '）→ 2D 介面（', UI_OVERLAY_ORDER, '）');
```
