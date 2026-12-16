# @engine/particles 的範例

## ParticleController
粒子模擬的控制器（`particlePlugin.controller`）：全部的粒子數、清除某個發射器的粒子。點畫面清除。

```ts
spawn.camera(world, { position: [0, 2, 5], target: [0, 1, 0] });
const fire = world.spawn(Transform, ParticleEmitter.with(ParticlePresets.fire()));
engine.timers.every(1, () => console.log('存活的粒子：', particlePlugin.controller.totalParticles));
addEventListener('pointerdown', () => {
  particlePlugin.controller.clear(fire);
  console.log('清除！');
});
engine.start();
```

## ParticlePlugin
粒子外掛（手冊的 `particlePlugin` 已經裝好）。

```ts
console.log('外掛：', particlePlugin.name, '，依賴：', particlePlugin.dependencies.join('、'));
console.log('控制器：', particlePlugin.controller === world.requireResource(ParticlesKey));
```

## ParticlePluginOptions
粒子外掛的設定。`gpu`（預設 true）：瀏覽器支援 WebGPU 時，粒子的移動、變老在 GPU 上算（compute 著色器），CPU 只負責發射，粒子很多也不佔遊戲的每一幀；WebGL2 一律在 CPU 上。`usesGpu(實體)` 看某個發射器用的是哪一種。

```ts
const options: ParticlePluginOptions = { gpu: true }; // new ParticlePlugin(options)；false：一律在 CPU 上算
spawn.camera(world, { position: [0, 2, 6], target: [0, 1, 0] });
const rain = world.spawn(Transform.at(0, 4, 0), ParticleEmitter.with({ ...ParticlePresets.sparks(), rate: 2000, maxParticles: 4000, shape: 'box', halfExtents: { x: 3, y: 0, z: 3 } }));
await render.ready;
engine.timers.after(0.5, () => console.log('設定：', options, '，圖形介面：', render.gpuApi, '，用 GPU 模擬：', particlePlugin.controller.usesGpu(rain)));
engine.start();
```

## create
自訂粒子繪製時用：粒子幾何、粒子材質、預設的圓形貼圖。

```ts
const tex = create.particleTexture();
console.log('圓形貼圖：', tex.image.width, 'x', tex.image.height);
const { geometry, attributes } = create.particleGeometry(100);
console.log('粒子幾何的屬性：', Object.keys(attributes), '，上限', geometry.instanceCount);
console.log('材質：', create.particleMaterial().type);
```

## PARTICLE_PRIORITY
粒子模擬在 update 階段的順序（補間是 100，粒子在它之後）。

```ts
console.log('補間：', TWEEN_PRIORITY, '→ 粒子：', PARTICLE_PRIORITY);
```

## ParticleEmitter
粒子發射器：發射速度、壽命、方向、顏色、大小……所有欄位都能在執行中修改。用 lil-gui 調整看看。

```ts
import GUI from 'lil-gui';

spawn.camera(world, { position: [0, 2, 6], target: [0, 1.5, 0] });
const e = world.spawn(Transform, ParticleEmitter.with({ rate: 80, lifetime: [1, 2], speed: [1, 3], spread: 0.4, size: [0.1, 0.2], sizeEnd: 0.2, color: '#66ccff', colorEnd: '#ff66cc', acceleration: { x: 0, y: -1, z: 0 } }));
const em = world.require(e, ParticleEmitter);
const gui = new GUI();
gui.add(em, 'rate', 0, 400, 1).name('每秒數量');
gui.add(em, 'spread', 0, Math.PI, 0.01).name('擴散角');
gui.add(em, 'sizeEnd', 0, 3, 0.05).name('結束大小倍率');
gui.add(em, 'stretch', 0, 1, 0.01).name('拉長');
gui.addColor(em, 'color').name('開始顏色');
gui.addColor(em, 'colorEnd').name('結束顏色');
gui.add(em, 'blending', ['additive', 'normal']).name('重疊方式');
engine.start();
```

## particleEmitterCodec
ParticleEmitter 在場景檔裡的寫法。

```ts
const data = { ...ParticleEmitter.create(), ...ParticlePresets.smoke() };
console.log(particleEmitterCodec.write(data));
```

## ParticlePresets
常用特效：火、煙、火花、爆炸。點畫面在隨機位置爆炸（一次性，播完自動刪除）。

```ts
spawn.camera(world, { position: [0, 3, 8], target: [0, 1, 0] });
world.spawn(Transform.at(-2.5, 0, 0), ParticleEmitter.with(ParticlePresets.fire()));
world.spawn(Transform.at(0, 0, 0), ParticleEmitter.with(ParticlePresets.smoke()));
world.spawn(Transform.at(2.5, 0.5, 0), ParticleEmitter.with(ParticlePresets.sparks()));
addEventListener('pointerdown', () => {
  world.spawn(Transform.at(Math.random() * 6 - 3, 2, 0), ParticleEmitter.with(ParticlePresets.explosion()));
  console.log('碰！');
});
engine.start();
```

## ParticlesKey
系統裡用 `world.requireResource(ParticlesKey)` 取得粒子控制器。

```ts
console.log('和外掛的控制器同一個：', world.requireResource(ParticlesKey) === particlePlugin.controller);
```

## play
`play.burst`：讓發射器立刻噴出一批粒子（受傷、撿到東西）。點畫面噴發。

```ts
spawn.camera(world, { position: [0, 2, 5], target: [0, 0.5, 0] });
const e = world.spawn(Transform, ParticleEmitter.with({ rate: 0, speed: [2, 4], spread: Math.PI, lifetime: [0.5, 1], color: '#ffd166', colorEnd: '#ff6b6b', acceleration: { x: 0, y: -6, z: 0 } }));
addEventListener('pointerdown', () => play.burst(world.require(e, ParticleEmitter), 60));
play.burst(world.require(e, ParticleEmitter), 60);
console.log('點畫面噴發 60 個粒子');
engine.start();
```

## ParticleEmitterData
發射器的資料。`space: 'local'` 讓粒子跟著發射器移動；`'world'` 留在原地（拖尾）。這裡兩個繞圈的發射器比較兩者。

```ts
spawn.camera(world, { position: [0, 4, 7], target: [0, 0, 0] });
const base: Partial<ParticleEmitterData> = { rate: 60, lifetime: 1.2, speed: 0.2, size: 0.15, color: '#4cc9f0', colorEnd: '#ffffff', opacityEnd: 0 };
const a = world.spawn(Transform, ParticleEmitter.with({ ...base, space: 'world' }));
const b = world.spawn(Transform, ParticleEmitter.with({ ...base, space: 'local', color: '#ff6b6b' }));
engine.on('update', (t) => {
  world.require(a, Transform).position.set(Math.cos(t.elapsed * 2) * 2 - 0.5, 0.5, Math.sin(t.elapsed * 2) * 2);
  world.require(b, Transform).position.set(Math.cos(t.elapsed * 2 + Math.PI) * 2 + 0.5, -0.5, Math.sin(t.elapsed * 2 + Math.PI) * 2);
  if (t.frame % 60 === 0) console.log('藍（world）存活', world.require(a, ParticleEmitter).aliveCount, '，紅（local）', world.require(b, ParticleEmitter).aliveCount);
});
engine.start();
```

## EmitterShape
發射位置的形狀：點、球、方塊、圓。點畫面切換。

```ts
spawn.camera(world, { position: [0, 3, 5], target: [0, 0, 0] });
const shapes: EmitterShape[] = ['point', 'sphere', 'box', 'circle'];
const e = world.spawn(Transform, ParticleEmitter.with({ rate: 200, speed: 0.1, lifetime: 1, radius: 1, halfExtents: { x: 1, y: 0.2, z: 1 }, size: 0.06, color: '#9acd32' }));
let i = 0;
addEventListener('pointerdown', () => {
  world.require(e, ParticleEmitter).shape = shapes[++i % shapes.length];
  console.log('形狀：', shapes[i % shapes.length]);
});
engine.start();
```

## Range
固定值，或 `[最小, 最大]` 之間隨機。

```ts
spawn.camera(world, { position: [0, 2, 6], target: [0, 1, 0] });
const fixed: Range = 2;
const random: Range = [0.5, 4];
world.spawn(Transform.at(-1.5, 0, 0), ParticleEmitter.with({ speed: fixed, spread: 0.2, color: '#4cc9f0' }));
world.spawn(Transform.at(1.5, 0, 0), ParticleEmitter.with({ speed: random, spread: 0.2, color: '#ff6b6b' }));
console.log('左：速度固定', fixed, '；右：速度在', random, '之間');
engine.start();
```

## loadParticleEffect
載入粒子編輯器（`/p-editor.html`）存的特效檔 `public/particles/名稱.particle.json`。這裡用 data 網址代替真的檔案。

```ts
spawn.camera(world, { position: [0, 2, 6], target: [0, 1, 0] });
const json = JSON.stringify({ format: 'hero-particles', version: 1, emitters: [{ name: '光點', emitter: { rate: 40, speed: [0.5, 1.5], spread: 40, color: '#9acd32', colorEnd: '#4cc9f0', intensity: 2 } }] });
const effect = await loadParticleEffect(`data:application/json,${encodeURIComponent(json)}`);
// 遊戲裡寫成：await loadParticleEffect('particles/magic.particle.json')
spawnParticleEffect(world, effect, { position: { x: 0, y: 0.5, z: 0 } });
console.log('發射器：', effect.emitters.map((e) => e.name));
engine.start();
```

## parseParticleEffect
檢查並讀取特效檔（文字或物件）；格式錯誤時拋出錯誤，訊息會說是第幾個發射器的哪裡錯。

```ts
const ok = parseParticleEffect({ format: 'hero-particles', version: 1, emitters: [{ name: '火', burst: 20, emitter: { rate: 30 } }] });
console.log('發射器：', ok.emitters[0].name, '，開始噴發', ok.emitters[0].burst);
try {
  parseParticleEffect({ format: 'hero-particles', version: 1, emitters: [{ name: '煙', emitter: { speed: 'fast' } }] });
} catch (error) {
  console.log('錯誤：', (error as Error).message);
}
```

## spawnParticleEffect
產生特效：一個原點實體，每個發射器是它的子實體。銷毀原點就移除整個特效；一次性的特效（不循環）跑完會自動清掉。點畫面放一個爆炸。

```ts
spawn.camera(world, { position: [0, 3, 8], target: [0, 1, 0] });
const explosion = parseParticleEffect({
  format: 'hero-particles',
  version: 1,
  emitters: [
    { name: '火球', burst: 100, emitter: { rate: 0, duration: 0, loop: false, autoDestroy: true, lifetime: [0.4, 1], speed: [2, 7], spread: 180, drag: 2.5, size: [0.2, 0.5], sizeEnd: 2, color: '#ffe08a', colorEnd: '#b3260a', intensity: 3 } },
    { name: '火花', burst: 40, emitter: { rate: 0, duration: 0, loop: false, autoDestroy: true, lifetime: [0.5, 1.2], speed: [6, 12], spread: 180, acceleration: [0, -9.8, 0], size: 0.05, stretch: 0.06, color: '#fff1b0', colorEnd: '#ff6a10', intensity: 5 } },
  ],
});
addEventListener('pointerdown', () => {
  const root = spawnParticleEffect(world, explosion, { position: { x: Math.random() * 4 - 2, y: 1, z: 0 } });
  console.log('爆炸！原點實體', root);
});
engine.start();
```

## stringifyParticleEffect
特效 → 檔案文字（兩格縮排、結尾換行），和粒子編輯器存的格式一樣。

```ts
const effect = parseParticleEffect({ format: 'hero-particles', version: 1, emitters: [{ name: '雪', offset: [0, 5, 0], emitter: { rate: 50, direction: [0, -1, 0] } }] });
console.log(stringifyParticleEffect(effect));
```

## ParticleEffect
粒子特效檔的內容：`format`、`version` 與發射器清單。可以讀進來之後改設定再產生。

```ts
spawn.camera(world, { position: [0, 2, 6], target: [0, 1, 0] });
const effect: ParticleEffect = parseParticleEffect({ format: 'hero-particles', version: 1, emitters: [{ name: '噴泉', emitter: { rate: 150, speed: [5, 6], spread: 8, acceleration: [0, -9.8, 0], size: 0.08, color: '#d8f2ff', colorEnd: '#5aa8e0', blending: 'normal' } }] });
effect.emitters[0].emitter.color = '#ffb347'; // 改成橘色
spawnParticleEffect(world, effect);
console.log(effect.format, '版本', effect.version, '，', effect.emitters.length, '個發射器');
engine.start();
```

## ParticleEffectEmitter
特效裡的一個發射器：名稱、`enabled`、相對位置 `offset`、開始噴發 `burst` 與 `emitter`（和場景檔的 ParticleEmitter 一樣的寫法：角度用度、顏色 `'#rrggbb'`、向量 `[x, y, z]`）。

```ts
spawn.camera(world, { position: [0, 2, 6], target: [0, 1, 0] });
const left: ParticleEffectEmitter = { name: '左', offset: [-1.5, 0, 0], emitter: { rate: 40, color: '#4cc9f0' } };
const right: ParticleEffectEmitter = { name: '右', offset: [1.5, 0, 0], burst: 50, emitter: { rate: 10, color: '#ff6b6b' } };
const off: ParticleEffectEmitter = { name: '關掉的', enabled: false, emitter: {} };
spawnParticleEffect(world, parseParticleEffect({ format: 'hero-particles', version: 1, emitters: [left, right, off] }));
console.log('左邊每秒 40 顆；右邊開始時先噴 50 顆；第三個關掉不產生');
engine.start();
```

## SpawnParticleEffectOptions
產生特效的選項：`position`、`parent`（跟著某個實體移動）、`override`（覆蓋每個發射器的欄位）。

```ts
spawn.camera(world, { position: [0, 3, 7], target: [0, 0.5, 0] });
const trail = parseParticleEffect({ format: 'hero-particles', version: 1, emitters: [{ name: '拖尾', emitter: { rate: 80, speed: 0.2, lifetime: 1, size: 0.15, color: '#9acd32', colorEnd: '#ffffff' } }] });
const ball = world.spawn(Transform);
const options: SpawnParticleEffectOptions = { parent: ball, position: { x: 0, y: 0.5, z: 0 }, override: { sizeEnd: 0 } };
spawnParticleEffect(world, trail, options);
engine.on('update', (t) => world.require(ball, Transform).position.set(Math.cos(t.elapsed * 2) * 2, 0, Math.sin(t.elapsed * 2) * 2));
engine.start();
```

## ParticleFx
粒子特效元件：指向粒子編輯器存的特效檔，載入後在這個實體的位置播放（3D 場景編輯器的素材面板可以直接把 `.particle.json` 拖進場景）。這裡用 data 網址代替真的檔案；點畫面讓特效跟著換位置。

```ts
spawn.camera(world, { position: [0, 2, 6], target: [0, 1, 0] });
const json = JSON.stringify({ format: 'hero-particles', version: 1, emitters: [{ name: '火', texture: 'builtin:star', emitter: { rate: 30, speed: [0.5, 1.2], spread: 20, acceleration: [0, 1, 0], size: [0.15, 0.25], color: '#ffd36b', colorEnd: '#ff3a10', intensity: 2 } }] });
const e = world.spawn(Transform, ParticleFx.with({ src: `data:application/json,${encodeURIComponent(json)}` }));
// 遊戲裡寫成：ParticleFx.with({ src: 'particles/fire.particle.json' })
addEventListener('pointerdown', () => {
  world.require(e, Transform).position.set(Math.random() * 4 - 2, 0, 0);
  console.log('移到', world.require(e, Transform).position.x.toFixed(1));
});
engine.start();
```

## ParticleFxData
粒子特效元件的資料：`src`（特效檔的網址）與 `repeat`（一次性的特效播完後重新播放）。`play.particleFx` 可以從頭再播。點畫面再播一次。

```ts
spawn.camera(world, { position: [0, 2, 7], target: [0, 1, 0] });
const json = JSON.stringify({ format: 'hero-particles', version: 1, emitters: [{ name: '爆', burst: 80, emitter: { rate: 0, duration: 0, loop: false, autoDestroy: true, lifetime: [0.4, 0.9], speed: [2, 6], spread: 180, drag: 2, size: [0.15, 0.4], sizeEnd: 2, color: '#ffe08a', colorEnd: '#b3260a', intensity: 3 } }] });
const data: ParticleFxData = { src: `data:application/json,${encodeURIComponent(json)}`, repeat: false };
const e = world.spawn(Transform.at(0, 1, 0), ParticleFx.with(data));
addEventListener('pointerdown', () => {
  play.particleFx(world, e);
  console.log('再播一次');
});
engine.start();
```

## loadParticleFrames
載入粒子的貼圖與影格（序列圖）：圖集的動畫（`{ anim }`），或排好格子的圖（`{ cols, rows, count }`）。特效檔寫 `frames` 時 `loadParticleEffect` 已經會載入，自己做發射器時才用。這裡畫一張 4 格的圖。

```ts
spawn.camera(world, { position: [0, 1.5, 5], target: [0, 1, 0] });
const sheet = document.createElement('canvas');
sheet.width = 128;
sheet.height = 32;
const g = sheet.getContext('2d')!;
['#ffe08a', '#ff9a3c', '#d9480f', '#5a4a40'].forEach((c, i) => {
  g.fillStyle = c;
  g.beginPath();
  g.arc(i * 32 + 16, 16, 6 + i * 3, 0, Math.PI * 2);
  g.fill();
});
const src = await loadParticleFrames(sheet.toDataURL(), { cols: 4, rows: 1 });
const e = world.spawn();
world.add(e, Transform, { position: new Vector3(0, 1, 0) });
world.add(e, ParticleEmitter, { rate: 20, lifetime: 1.2, speed: [0.5, 1.5], size: 0.5, texture: src.texture, frames: src.frames, frameMode: 'life' });
console.log('影格：', src.frames?.length);
engine.start();
```

## particleFramesIfReady
已經載入的貼圖與影格；還沒載入時 null（不等待，每一幀都可以呼叫）。

```ts
const url = document.createElement('canvas').toDataURL();
console.log('載入前：', particleFramesIfReady(url, { cols: 2, rows: 2 }));
await loadParticleFrames(url, { cols: 2, rows: 2 });
console.log('載入後：', particleFramesIfReady(url, { cols: 2, rows: 2 })?.frames?.length, '格');
```

## particleFrameIndex
一顆粒子現在用第幾格（著色器裡用同樣的算法）：`life` 一生播完一次、`fps` 照每秒格數重複、`random` 每顆固定隨機一格。

```ts
for (const t of [0, 0.3, 0.6, 0.99]) console.log(`壽命 ${t}：第`, particleFrameIndex('life', 8, t, 0, 0, 12, false), '格');
console.log('第 0.5 秒（每秒 12 格）：第', particleFrameIndex('fps', 8, 0, 0.5, 0, 12, false), '格');
console.log('隨機（亂數 0.7）：第', particleFrameIndex('random', 8, 0, 0, 0.7, 12, false), '格');
```

## MAX_PARTICLE_FRAMES
一個發射器最多幾格影格（64）；多的不用。

```ts
console.log(`8 × 10 的格子圖只用前 ${Math.min(80, MAX_PARTICLE_FRAMES)} 格`);
```

## ParticleFrame
一格影格：在貼圖上的範圍（`uv`：左、下、寬、高），去掉透明邊時 `quad` 是內容在粒子方塊上的位置。

```ts
const frames: ParticleFrame[] = [
  { uv: [0, 0.5, 0.5, 0.5] },
  { uv: [0.5, 0.5, 0.5, 0.5], quad: [0.1, 0.1, 0.8, 0.8] },
];
console.log(frames.length, '格；第 2 格只佔中間 80%');
```

## ParticleFrameMode
影格怎麼換：`'life'`（爆炸、煙）、`'fps'`（火焰、閃爍，搭配 `frameFps`、`frameRandomStart`）、`'random'`（碎片、葉子）。

```ts
const modes: ParticleFrameMode[] = ['life', 'fps', 'random'];
for (const m of modes) console.log(m, '→ 第', particleFrameIndex(m, 4, 0.5, 0.5, 0.9, 12, true), '格');
```

## ParticleFramesSpec
特效檔裡的 `frames`：圖集的動畫，或把貼圖切成格子。

```ts
const fromAtlas: ParticleFramesSpec = { anim: 'explosion' };
const grid: ParticleFramesSpec = { cols: 8, rows: 4, count: 30 };
const effect = parseParticleEffect({
  format: 'hero-particles',
  version: 1,
  emitters: [
    { name: '爆炸', frames: fromAtlas, emitter: { rate: 0 } },
    { name: '火焰', texture: 'textures/fx/flame.png', frames: grid, emitter: { frameMode: 'fps', frameFps: 24 } },
  ],
});
console.log(effect.emitters.map((e) => e.frames));
```

## ParticleFramesSource
`loadParticleFrames` 的結果：要給發射器的貼圖（`texture`）與影格（`frames`，單張圖時 null）。

```ts
const src: ParticleFramesSource = await loadParticleFrames(undefined);
console.log('預設的柔和圓點：', src.texture.name || '（貼圖）', '影格：', src.frames);
```
