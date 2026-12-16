# @engine/core 的範例

## Engine
引擎是整個遊戲的核心：安裝外掛、啟動主迴圈、暫停與恢復。手冊的 `engine` 已經裝好所有外掛；這裡在畫面上放一個會轉的方塊，並用引擎事件印出狀態變化。點畫面暫停、再點一次繼續。

```ts
spawn.camera(world, { position: [0, 1.5, 4], target: [0, 0, 0] });
spawn.defaultLights(world);
const box = spawn.mesh(world, { geometry: { box: 1 }, material: '#9acd32' });

engine.addListener('pause', () => console.log('暫停，狀態：', engine.state));
engine.addListener('resume', () => console.log('繼續，狀態：', engine.state));
engine.on('update', (time) => math.rotate(world.require(box, Transform), [0, time.delta, 0]));
addEventListener('pointerdown', () => (engine.state === 'running' ? engine.pause() : engine.resume()));

engine.start();
console.log('狀態：', engine.state, '，外掛數：', ['ecs', 'render', 'physics'].filter((n) => engine.hasPlugin(n)).length);
```

## Loop
主迴圈依階段（input → fixedUpdate → update → lateUpdate → render）呼叫回呼。這裡用一個獨立的 `Loop` 手動推進三幀，看看每個階段的執行順序，以及固定步長的累積。

```ts
const time = new Time(1 / 60, 1);
const loop = new Loop(time, { maxFixedSteps: 5, maxDelta: 0.25 });
for (const phase of PHASES) loop.on(phase, () => console.log(`幀 ${time.frame}：${phase}`));
loop.step(1 / 60);
loop.step(1 / 30); // 這一幀比較久：fixedUpdate 會補跑兩次
console.log('固定步長：', time.fixedDelta.toFixed(4), '秒');
```

## Pool
物件池重複使用物件，避免一直建立、丟掉（子彈、特效）。`acquire` 拿一個、`release` 放回去。

```ts
let made = 0;
const bullets = new Pool({ create: () => ({ id: ++made, x: 0 }), onRelease: (b) => (b.x = 0) });
const a = bullets.acquire();
const b = bullets.acquire();
bullets.release(a);
const c = bullets.acquire(); // 拿到的是剛放回去的 a
console.log('c 就是 a：', c === a, '，建立過', made, '個，使用中', bullets.inUse, '個');
console.log('b 的編號：', b.id);
```

## SaveError
讀到壞掉或版本不對的存檔時會丟出 `SaveError`，`slot` 是出問題的存檔欄位。

```ts
const storage = memoryStorage();
storage.setItem('demo/slot1', '這不是 JSON');
const save = createSave({ name: 'demo', storage });
try {
  save.read('slot1');
} catch (error) {
  if (error instanceof SaveError) console.log('存檔壞了：', error.slot, error.message);
}
```

## SaveFile
`createSave` 建立的存檔：寫入、讀取、列出、刪除。這裡用記憶體當儲存空間，重新整理不會留下資料。

```ts
const save = createSave<{ level: number; coins: number }>({ name: 'my-game', storage: memoryStorage() });
save.write('slot1', { level: 3, coins: 120 });
save.write('auto', { level: 4, coins: 80 });
console.log('讀取：', save.read('slot1'));
console.log('所有存檔：', save.list().map((s) => s.slot));
save.remove('auto');
console.log('還有 auto 嗎？', save.has('auto'));
```

## Time
`engine.time` 提供每幀的間隔、經過時間與時間縮放。這裡讓方塊用 `time.delta` 轉動，並用 lil-gui 調整 `timeScale`（0.2 是慢動作）。

```ts
import GUI from 'lil-gui';

spawn.camera(world, { position: [0, 1.5, 4], target: [0, 0, 0] });
spawn.defaultLights(world);
const box = spawn.mesh(world, { geometry: { box: 1 }, material: '#4cc9f0' });
engine.on('update', (time) => math.rotate(world.require(box, Transform), [0, time.delta * 2, 0]));
engine.timers.every(1, () => console.log(`經過 ${engine.time.elapsed.toFixed(1)} 秒，FPS ${Math.round(engine.time.fps)}`), { realtime: true });

const gui = new GUI();
gui.add(engine.time, 'timeScale', 0, 2, 0.1).name('時間縮放');
engine.start();
```

## Timers
`engine.timers.after` 幾秒後執行一次，`every` 每隔幾秒執行；回傳的計時器可以取消。

```ts
let n = 0;
const tick = engine.timers.every(0.5, () => console.log('滴答', ++n));
engine.timers.after(2.2, () => {
  tick.cancel();
  console.log('停止，還在等的計時器：', engine.timers.count);
});
engine.start();
```

## createLogger
每個模組建立自己的記錄器，訊息前面會加上模組名稱；可以用 `setLogLevel` 決定要顯示到哪個等級。

```ts
const log = createLogger('inventory');
log.info('撿到', 3, '個金幣');
log.warn('背包快滿了');
log.debug('這行預設不顯示（等級是 debug）');
```

## createPool
`createPool` 和 `new Pool` 一樣，比較好讀。`prewarm` 先建立幾個，遊戲中途就不會卡一下。

```ts
const pool = createPool({ create: () => ({ hp: 100 }), max: 10 });
pool.prewarm(5);
console.log('閒置', pool.free, '個');
const enemy = pool.acquire();
console.log('拿出一個之後：閒置', pool.free, '個，使用中', pool.inUse, '個', enemy);
```

## createSave
建立存檔。`version` 改了之後，用 `migrate` 把舊存檔轉成新格式。

```ts
const storage = memoryStorage();
createSave({ name: 'rpg', version: 1, storage }).write('slot1', { gold: 50 });

// 新版：gold 改名成 coins
const save = createSave<{ coins: number }>({
  name: 'rpg',
  version: 2,
  storage,
  migrate: (data, from) => (from === 1 ? { coins: (data as { gold: number }).gold } : (data as { coins: number })),
});
console.log('讀到舊存檔（自動轉換）：', save.read('slot1'));
```

## getLogLevel
取得目前的最低記錄等級。

```ts
console.log('目前的等級：', getLogLevel());
setLogLevel('warn');
console.log('改成：', getLogLevel());
```

## memoryStorage
只存在記憶體裡的儲存空間：測試、或瀏覽器不能用 localStorage 時使用。

```ts
const storage = memoryStorage();
storage.setItem('a', '1');
storage.setItem('b', '2');
console.log('所有的鍵：', storage.keys(), '，a =', storage.getItem('a'));
storage.removeItem('a');
console.log('刪掉 a 之後：', storage.keys());
```

## onLog
收到每一則記錄（例如顯示在遊戲裡的除錯視窗）。回傳取消的函式。

```ts
const off = onLog((entry) => console.log(`[收到] ${entry.level} ${entry.module}：`, ...entry.args));
const log = createLogger('shop');
log.info('買了一把劍');
log.error('金幣不夠');
off();
log.info('取消之後就收不到了');
```

## setLogLevel
設定全域的最低等級：`'debug'` 顯示全部，`'silent'` 全部不顯示。

```ts
const log = createLogger('demo');
setLogLevel('debug');
log.debug('現在看得到 debug 訊息');
setLogLevel('error');
log.warn('這則警告不會顯示');
log.error('只顯示錯誤');
setLogLevel('info');
```

## browserScheduler
瀏覽器的排程（requestAnimationFrame），引擎預設用它推進每一幀。也可以自己用來排下一幀。

```ts
const start = browserScheduler.now();
browserScheduler.request(() => console.log(`下一幀在 ${(browserScheduler.now() - start).toFixed(1)} 毫秒後`));
const id = browserScheduler.request(() => console.log('這個被取消了，不會印出'));
browserScheduler.cancel(id);
```

## create
`create` 是建立物件的小工具分類（core 的部分：設定、記錄器、物件池、存檔）。

```ts
const config = create.config({ timeScale: 0.5 });
console.log('時間縮放：', config.timeScale, '，固定步長：', config.fixedDelta.toFixed(4));
const pool = create.pool({ create: () => ({}) });
console.log('物件池閒置：', pool.free);
create.logger('demo').info('用 create.logger 建立的記錄器');
```

## DEFAULT_CONFIG
預設的引擎設定。`new Engine({ … })` 沒寫的欄位用這些值。

```ts
console.log(DEFAULT_CONFIG);
console.log('預設每秒固定步長次數：', Math.round(1 / DEFAULT_CONFIG.fixedDelta));
```

## ENGINE_VERSION
引擎的版本；套件用 `engine: '^0.1.0'` 宣告相容的範圍。

```ts
console.log('Hero Engine 版本：', ENGINE_VERSION);
```

## PHASES
每一幀依序執行的更新階段。系統、`engine.on` 都是註冊到其中一個階段。

```ts
PHASES.forEach((phase, i) => console.log(i + 1, phase));
```

## EngineConfig
引擎的全域設定，`engine.config` 可以讀到目前的值。

```ts
const config: EngineConfig = engine.config;
console.log('固定步長', config.fixedDelta.toFixed(4), '秒；分頁隱藏時暫停：', config.pauseOnHidden);
```

## EngineOptions
`new Engine(options)` 的設定：EngineConfig 的任何欄位，加上可以替換的排程器。

```ts
const options: EngineOptions = { timeScale: 0.5, pauseOnHidden: false };
const myEngine = new Engine(options);
console.log('時間縮放：', myEngine.time.timeScale, '，狀態：', myEngine.state);
myEngine.destroy();
```

## EveryOptions
`timers.every` 的設定：`immediate: true` 一開始就先執行一次。

```ts
const options: EveryOptions = { immediate: true };
let n = 0;
const t = engine.timers.every(1, () => console.log('第', ++n, '次'), options);
engine.timers.after(2.5, () => t.cancel());
engine.start();
```

## LogEntry
`onLog` 收到的一則記錄：等級、模組、內容。

```ts
onLog((entry: LogEntry) => console.log(`等級=${entry.level} 模組=${entry.module} 內容=`, entry.args));
createLogger('save').warn('存檔空間快滿了', { used: 0.9 });
```

## Logger
記錄器有 debug、info、warn、error 四個等級。

```ts
const log: Logger = createLogger('network');
console.log('模組：', log.module);
log.info('連線成功');
log.warn('延遲 300ms');
log.error('斷線');
```

## LoopOptions
`new Loop` 的設定：每幀最多補跑幾次固定步長、每幀最長的時間。

```ts
const options: LoopOptions = { maxFixedSteps: 2, maxDelta: 0.1 };
const time = new Time(1 / 60, 1);
const loop = new Loop(time, options);
let fixed = 0;
loop.on('fixedUpdate', () => fixed++);
loop.step(1); // 卡了一秒：最多只算 0.1 秒、補跑 2 次
console.log('fixedUpdate 執行了', fixed, '次');
```

## Plugin
外掛有名稱、依賴，以及 install／uninstall。這裡寫一個每秒印出幀數的外掛。

```ts
class FpsLogger implements Plugin {
  readonly name = 'fps-logger';
  private off: (() => void) | null = null;
  install(engine: Engine): void {
    this.off = engine.timers.every(1, () => console.log('FPS', Math.round(engine.time.fps))).cancel;
  }
  uninstall(): void {
    this.off?.();
  }
}
engine.use(new FpsLogger());
console.log('裝好了嗎？', engine.hasPlugin('fps-logger'));
engine.start();
```

## PoolOptions
物件池的設定：建立、拿出來、放回去、上限與丟掉。

```ts
const options: PoolOptions<{ active: boolean }> = {
  create: () => ({ active: false }),
  onAcquire: (o) => (o.active = true),
  onRelease: (o) => (o.active = false),
  max: 2,
  destroy: () => console.log('超過上限，丟掉一個'),
};
const pool = createPool(options);
const items = [pool.acquire(), pool.acquire(), pool.acquire()];
for (const item of items) pool.release(item);
console.log('閒置', pool.free, '個（上限 2）');
```

## SaveInfo
`save.list()` 回傳的每個存檔資訊：欄位、存檔時間、版本。

```ts
const save = createSave({ name: 'demo', storage: memoryStorage() });
save.write('slot1', { hp: 10 });
for (const info of save.list() as SaveInfo[])
  console.log(info.slot, '存於', info.savedAt.toLocaleTimeString(), '版本', info.version);
```

## SaveOptions
存檔的設定：遊戲名稱、版本、轉換、檢查、儲存空間。`validate` 回傳 false 時讀取會失敗。

```ts
const options: SaveOptions<{ hp: number }> = {
  name: 'demo',
  storage: memoryStorage(),
  validate: (d) => typeof (d as { hp?: unknown }).hp === 'number',
};
const save = createSave(options);
save.write('ok', { hp: 5 });
console.log('讀取：', save.read('ok'));
```

## SaveStorage
自己提供儲存空間（例如存到伺服器、或桌面版的檔案）。這裡用 Map 實作一個。

```ts
const map = new Map<string, string>();
const storage: SaveStorage = {
  getItem: (k) => map.get(k) ?? null,
  setItem: (k, v) => void map.set(k, v),
  removeItem: (k) => void map.delete(k),
  keys: () => [...map.keys()],
};
createSave({ name: 'custom', storage }).write('slot1', { level: 2 });
console.log('存到 Map 裡的鍵：', storage.keys());
```

## Scheduler
排程器決定「下一幀」什麼時候來。測試時可以換成手動推進的排程器。

```ts
const queue: ((now: number) => void)[] = [];
let now = 0;
const manual: Scheduler = { request: (cb) => queue.push(cb), cancel: () => {}, now: () => now };
const myEngine = new Engine({ scheduler: manual, pauseOnHidden: false });
myEngine.on('update', (t) => console.log('第', t.frame, '幀，經過', t.elapsed.toFixed(3), '秒'));
myEngine.start();
for (let i = 0; i < 3; i++) {
  now += 16;
  queue.shift()?.(now);
}
myEngine.destroy();
```

## TimerHandle
`after`、`every` 回傳的計時器：`cancel()` 取消，`active` 看它還會不會觸發。

```ts
const handle: TimerHandle = engine.timers.after(10, () => console.log('不會執行'));
console.log('取消前：', handle.active);
handle.cancel();
console.log('取消後：', handle.active);
```

## TimerOptions
`realtime: true` 不受時間縮放影響；`owner` 可以一次取消同一個擁有者的計時器。

```ts
const owner = { name: '敵人 A' };
const options: TimerOptions = { owner, realtime: true };
engine.timers.every(0.3, () => console.log(owner.name, '攻擊'), options);
engine.timers.after(1, () => {
  engine.timers.cancelOwner(owner);
  console.log('敵人 A 被打倒，它的計時器都取消了');
});
engine.time.timeScale = 0.2; // 遊戲變慢，但 realtime 的計時器照常
engine.start();
```

## EngineState
引擎的狀態：`idle`、`running`、`paused`、`destroyed`。

```ts
const myEngine = new Engine({ pauseOnHidden: false });
const states: EngineState[] = [myEngine.state];
myEngine.start();
states.push(myEngine.state);
myEngine.pause();
states.push(myEngine.state);
myEngine.destroy();
states.push(myEngine.state);
console.log(states.join(' → '));
```

## LogLevel
記錄等級：`debug` < `info` < `warn` < `error`，`silent` 全部不顯示。

```ts
const levels: LogLevel[] = ['debug', 'info', 'warn', 'error', 'silent'];
const log = createLogger('demo');
for (const level of levels) {
  setLogLevel(level);
  console.log(`等級 ${level}：`);
  log.warn('  一則警告');
}
setLogLevel('info');
```

## Phase
更新階段的型別，`engine.on(階段, 函式)` 用。

```ts
const phase: Phase = 'lateUpdate';
engine.on(phase, (time) => {
  if (time.frame === 3) console.log(`${phase} 在第 3 幀執行`);
});
engine.start();
```

## PhaseCallback
每個階段呼叫的函式，參數是 `Time`。

```ts
const everySecond: PhaseCallback = (time) => {
  if (Math.floor(time.elapsed) !== Math.floor(time.elapsed - time.delta)) console.log('經過', Math.floor(time.elapsed), '秒');
};
engine.on('update', everySecond);
engine.start();
```

## registerAtlases
登記圖集的對照表：哪張圖在哪一頁的哪裡、九宮格、格子圖、影格動畫。`node hero build` 打包後自動呼叫，開發伺服器也會自動登記（`public/atlases/*.atlas.json`），平常不用自己寫；這裡用一張畫出來的頁面示範。

```ts
const page = document.createElement('canvas');
page.width = 64;
page.height = 32;
const g = page.getContext('2d')!;
g.fillStyle = '#ff6b6b';
g.fillRect(0, 0, 32, 32);
g.fillStyle = '#4cc9f0';
g.fillRect(32, 0, 32, 32);
registerAtlases({
  pages: [{ url: page.toDataURL(), width: 64, height: 32 }],
  // 圖片 → [頁, x, y, 寬, 高, 原寬, 原高, 去掉的左邊, 上邊, 縮放]
  images: { 'ui/red.png': [0, 0, 0, 32, 32, 32, 32, 0, 0, 1], 'ui/blue.png': [0, 32, 0, 32, 32, 32, 32, 0, 0, 1] },
  animations: {
    blink: { frames: ['ui/red.png', 'ui/blue.png'], durations: [0.5, 0.5], loop: true, mode: 'forward', fps: 2 },
  },
});
console.log('ui/blue.png 在：', atlasRegion('ui/blue.png'));
console.log('動畫：', atlasAnimationNames());
```

## atlasReady
等圖集的對照表準備好（開發時要向伺服器拿；打包後一開始就有）。引擎載入圖片前會自己等，平常不用呼叫。

```ts
await atlasReady();
console.log('圖集的動畫：', atlasAnimationNames().join('、') || '（沒有）');
```

## onAtlasChange
圖集改了時呼叫（開發時存了 `.atlas.json`、或 `registerAtlases`）；回傳取消的函式。介面、粒子用它重新載入圖片。

```ts
const off = onAtlasChange(() => console.log('圖集改了，動畫：', atlasAnimationNames()));
registerAtlases({ pages: [], images: {}, animations: { idle: { frames: ['ui/a.png'], durations: [0.1], loop: true, mode: 'forward', fps: 10 } } });
off();
```

## atlasRegion
一張圖在圖集裡的位置（頁、範圍、原尺寸、去掉的透明邊）；不在圖集裡時 null。網址可以是 `ui/a.png`、`/ui/a.png`、`./ui/a.png`，格子圖的一格寫 `fx/boom.png#3`。

```ts
registerAtlases({
  pages: [{ url: 'assets/atlas-ui-0.png', width: 256, height: 128 }],
  images: { 'ui/coin.png': [0, 10, 20, 24, 22, 32, 32, 4, 5, 1] },
});
const r = atlasRegion('/ui/coin.png')!;
console.log(`頁面 ${r.page} (${r.x}, ${r.y}) ${r.w}×${r.h}，原圖 ${r.width}×${r.height}，去掉左 ${r.trimX}、上 ${r.trimY}`);
console.log('不在圖集裡：', atlasRegion('ui/other.png'));
```

## atlasSprite
圖集設定檔裡一張圖的設定：九宮格（`slice`、`sliceWidth`）與中心點（`pivot`）。介面的 `bgImage` 沒寫 `bgSlice` 時用這裡的九宮格。

```ts
registerAtlases({ pages: [], images: {}, sprites: { 'ui/panel.png': { slice: '12', pivot: [0.5, 1] } } });
console.log('九宮格：', atlasSprite('ui/panel.png')?.slice, '中心點：', atlasSprite('ui/panel.png')?.pivot);
```

## atlasSheet
格子圖的切法（幾欄幾列、幾格、邊距與間距）；`UIImage src="fx/boom.png#3"` 與粒子的影格用它切。

```ts
registerAtlases({ pages: [], images: {}, sheets: { 'fx/boom.png': { cols: 8, rows: 4, count: 30 } } });
const s = atlasSheet('fx/boom.png')!;
console.log(`${s.cols} × ${s.rows}，共 ${s.count} 格`);
```

## atlasAnimation
影格動畫（展開萬用字元與格子圖之後的影格、每格幾秒、重複、方向）；沒有時 null。

```ts
registerAtlases({
  pages: [],
  images: {},
  animations: { 'coin-spin': { frames: ['ui/coin-0.png', 'ui/coin-1.png', 'ui/coin-2.png'], durations: [0.08, 0.08, 0.2], loop: true, mode: 'pingpong', fps: 12 } },
});
const a = atlasAnimation('coin-spin')!;
console.log(`${a.frames.length} 格、${a.mode}、一輪 ${a.durations.reduce((x, y) => x + y, 0)} 秒`);
```

## atlasAnimationNames
所有影格動畫的名稱（編輯器的下拉選單用）。

```ts
registerAtlases({
  pages: [],
  images: {},
  animations: {
    walk: { frames: ['a.png', 'b.png'], durations: [0.1, 0.1], loop: true, mode: 'forward', fps: 10 },
    jump: { frames: ['c.png'], durations: [0.1], loop: false, mode: 'forward', fps: 10 },
  },
});
console.log(atlasAnimationNames());
```

## atlasAnimationFrame
動畫播到某個時間時是第幾格、哪張圖、播完了沒（自己畫的時候用；`UIImage anim` 已經會播）。

```ts
registerAtlases({
  pages: [],
  images: {},
  animations: { blink: { frames: ['ui/on.png', 'ui/off.png'], durations: [0.3, 0.1], loop: false, mode: 'forward', fps: 10 } },
});
for (const t of [0, 0.35, 1]) console.log(`${t} 秒：`, atlasAnimationFrame('blink', t));
```

## loadAtlasImage
從圖集的頁面切出一張圖（原尺寸的畫布，去掉的透明邊補回來）；不在圖集裡時 null。介面、粒子載入圖片時自動用它。

```ts
const page = document.createElement('canvas');
page.width = page.height = 32;
const g = page.getContext('2d')!;
g.fillStyle = '#9acd32';
g.fillRect(4, 4, 24, 24);
registerAtlases({ pages: [{ url: page.toDataURL(), width: 32, height: 32 }], images: { 'ui/leaf.png': [0, 4, 4, 24, 24, 40, 40, 8, 8, 1] } });
const img = await loadAtlasImage('ui/leaf.png');
console.log('切出來：', img && `${img.width}×${img.height}`, '；沒有的：', await loadAtlasImage('ui/none.png'));
```

## parseAtlasFile
讀圖集設定檔（`public/atlases/名稱.atlas.json`，圖集編輯器存的）；格式不對時丟出錯誤，說明哪裡錯。

```ts
const file = parseAtlasFile(`{
  "format": "hero-atlas", "version": 1, "images": ["ui/icons/*.png"],
  "sprites": { "ui/panel.png": { "slice": "12" } },
  "animations": { "coin-spin": { "frames": ["ui/coin/*.png"], "fps": 14 } }
}`);
console.log(file.images, Object.keys(file.animations ?? {}));
try {
  parseAtlasFile('{ "format": "hero-atlas", "version": 1, "images": "ui" }');
} catch (error) {
  console.log('錯誤：', (error as Error).message);
}
```

## stringifyAtlasFile
把設定寫成檔案的文字：和預設一樣的打包選項、空的欄位省略，圖片的設定照路徑排序（版本控制的差異比較乾淨）。

```ts
const text = stringifyAtlasFile({
  format: 'hero-atlas',
  version: 1,
  images: ['ui/*.png'],
  pack: { maxSize: 2048, padding: 4 },
  sprites: { 'ui/z.png': { slice: '8' }, 'ui/a.png': { pivot: [0.5, 1] } },
});
console.log(text);
```

## checkAtlasFile
檢查設定（不丟錯誤）：回傳每個問題的位置與說明，編輯器顯示在設定面板。

```ts
const problems = checkAtlasFile({
  format: 'hero-atlas',
  version: 1,
  images: [],
  sheets: { 'fx/boom.png': { cols: 0, rows: 4 } },
  animations: { 'bad name!': { frames: [] } },
});
for (const p of problems) console.log(`${p.path}：${p.message}`);
```

## AtlasData
圖集的對照表（`registerAtlases` 的參數）：頁面、每張圖的位置，以及九宮格、格子圖、動畫的設定。

```ts
const data: AtlasData = {
  pages: [{ url: 'assets/atlas-ui-0-1a2b3c4d.png', width: 512, height: 256 }],
  images: { 'ui/coin.png': [0, 0, 0, 32, 32, 32, 32, 0, 0, 1] },
  sprites: { 'ui/frame.png': { slice: '10' } },
};
registerAtlases(data);
console.log('頁數：', data.pages?.length, '；coin 在', atlasRegion('ui/coin.png')?.page);
```

## AtlasImage
`loadAtlasImage` 回傳的圖：和原圖一樣大的畫布（去掉的透明邊補回來），可以直接 `drawImage`。

```ts
registerAtlases({ pages: [{ url: document.createElement('canvas').toDataURL(), width: 300, height: 150 }], images: { 'a.png': [0, 0, 0, 20, 20, 32, 32, 6, 6, 1] } });
const img: AtlasImage | null = await loadAtlasImage('a.png');
if (img) {
  const c = document.createElement('canvas');
  c.getContext('2d')!.drawImage(img.image, 0, 0);
  console.log(`原尺寸 ${img.width}×${img.height}`);
}
```

## AtlasRegion
`atlasRegion` 回傳的位置（物件形式，加上頁面的尺寸）。

```ts
registerAtlases({ pages: [{ url: 'p.png', width: 128, height: 64 }], images: { 'a.png': [0, 8, 8, 16, 16, 16, 16, 0, 0, 1] } });
const r: AtlasRegion | null = atlasRegion('a.png');
if (r) console.log('貼圖座標 u：', r.x / r.pageWidth, '～', (r.x + r.w) / r.pageWidth);
```

## AtlasFile
圖集設定檔的內容：打包哪些圖、排除哪些、打包選項，以及九宮格、格子圖、動畫。

```ts
const file: AtlasFile = {
  format: 'hero-atlas',
  version: 1,
  name: '介面',
  images: ['ui/**/*.png'],
  exclude: ['ui/backgrounds/*'],
  pack: { maxSize: 1024, trim: true },
  sheets: { 'ui/fx/sparkle.png': { cols: 4, rows: 2 } },
  animations: { sparkle: { frames: ['ui/fx/sparkle.png'], fps: 16 } },
};
console.log(stringifyAtlasFile(file));
```

## AtlasSpriteSettings
一張圖的設定：九宮格（和 `bgSlice`、`bgSliceWidth` 一樣的寫法）與中心點（0～1，左上角是 0, 0）。

```ts
const button: AtlasSpriteSettings = { slice: '10 12', sliceWidth: '8', pivot: [0.5, 0.5] };
registerAtlases({ pages: [], images: {}, sprites: { 'ui/button.png': button } });
console.log(atlasSprite('ui/button.png'));
```

## AtlasSheet
格子圖的切法：幾欄幾列、幾格（最後一列沒排滿時）、四周的邊距、格子之間的間距（像素）。

```ts
const sheet: AtlasSheet = { cols: 6, rows: 2, count: 11, margin: 1, spacing: 2 };
registerAtlases({ pages: [], images: {}, sheets: { 'fx/smoke.png': sheet } });
console.log('一共', atlasSheet('fx/smoke.png')?.count, '格');
```

## AtlasAnimationDef
設定檔裡的一個動畫：影格可以寫萬用字元（依檔名的數字排序）、整張格子圖、`#2-5` 一段格子，或 `{ image, duration }` 讓某一格停久一點。

```ts
const def: AtlasAnimationDef = {
  frames: ['ui/hero/run-*.png', { image: 'ui/hero/land.png', duration: 0.3 }],
  fps: 12,
  loop: false,
  mode: 'forward',
};
console.log(stringifyAtlasFile({ format: 'hero-atlas', version: 1, images: [], animations: { run: def } }));
```

## ResolvedAtlasAnimation
展開後的動畫（`atlasAnimation` 回傳）：每一格的圖、每一格幾秒。

```ts
registerAtlases({
  pages: [],
  images: {},
  animations: { hit: { frames: ['a.png', 'b.png'], durations: [0.05, 0.2], loop: false, mode: 'forward', fps: 20 } },
});
const anim: ResolvedAtlasAnimation | null = atlasAnimation('hit');
console.log(anim?.frames.map((f, i) => `${f} ${anim.durations[i]} 秒`));
```
