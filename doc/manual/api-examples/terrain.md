# @engine/terrain 的範例

## Terrain
地形元件：`src` 是地形編輯器存的 `terrain/<名稱>.terrain.json`（高度圖、貼圖混合在旁邊的 PNG）；也可以直接給 `data`（程式產生的地形）。這裡用雜訊產生一座小山，依坡度、高度自動上色。

```ts
const file = parseTerrainFile({
  format: 'hero-terrain', version: 1, size: [80, 80], height: [0, 20],
  layers: [
    { name: '草', color: '#5f7f34', tile: 20 },
    { name: '岩石', color: '#7d776c', tile: 12 },
    { name: '雪', color: '#f2f4f8', tile: 8 },
  ],
  autoPaint: [{ layer: 1, slope: [28, 90], blend: 8 }, { layer: 2, height: [14, 99], blend: 2 }],
});
const data = createTerrainData(file, 129);
fillNoise(data.heights, { height: 18, scale: 40, seed: 4 });
terrain.autoPaint(data.heights, data.splat, file.autoPaint);
world.spawn(Transform, Terrain.with({ data, castShadow: true }));
spawn.defaultLights(world, { shadows: true });
const cam = spawn.camera(world, { position: [0, 35, 60], target: [0, 5, 0] });
world.add(cam, OrbitControl, { target: new Vector3(0, 5, 0), maxDistance: 150 });
engine.start();
```

## TerrainComponentData
Terrain 元件的欄位：`src`、陰影設定，以及系統填寫的 `status`、`error`、`data`。這裡載入手冊附的 `terrain/hills.terrain.json`。

```ts
const e = world.spawn(Transform, Terrain.with({ src: 'terrain/hills.terrain.json' }));
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 35, 60], target: [0, 5, 0] });
engine.start();
engine.timers.after(1, () => {
  const t: TerrainComponentData = world.require(e, Terrain);
  console.log('狀態：', t.status, '，高度圖：', t.data?.heights.cols, 'x', t.data?.heights.rows);
});
```

## TerrainStatus
地形的載入狀態：`idle`（沒有 src 也沒有 data）、`loading`、`ready`、`error`。

```ts
const e = world.spawn(Transform, Terrain);
engine.start();
engine.timers.after(0.2, () => {
  const s: TerrainStatus = world.require(e, Terrain).status;
  console.log('沒有給 src、data：', s);
});
```

## terrain
地形的小工具：`heightAt` 查世界座標的地面高度（角色、物品放在地上）、`normalAt` 查地面的法線、`autoPaint` 依規則重新上色。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [40, 40], height: [0, 10] }), 65);
fillNoise(data.heights, { height: 8, scale: 15, seed: 2 });
const ground = world.spawn(Transform, Terrain.with({ data }));
const ball = spawn.mesh(world, { geometry: { sphere: 0.6 }, material: '#ffb347' });
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 22, 30], target: [0, 3, 0] });
engine.on('update', (time) => {
  const t = world.require(ball, Transform);
  const x = Math.cos(time.elapsed * 0.4) * 14;
  const z = Math.sin(time.elapsed * 0.4) * 14;
  // 球貼著地面滾：高度 + 半徑
  t.position.set(x, terrain.heightAt(world, ground, x, z) + 0.6, z);
});
// 法線：地面朝哪個方向（坡度）
const n = new Vector3();
engine.timers.every(1, () => {
  const p = world.require(ball, Transform).position;
  if (terrain.normalAt(world, ground, p.x, p.z, n)) console.log('坡度：', ((Math.acos(n.y) * 180) / Math.PI).toFixed(1), '度');
});
engine.start();
```

## TerrainPlugin
地形外掛（手冊的 `terrainPlugin` 已經裝好）。需要 EcsPlugin、ScenePlugin、RenderPlugin；有 AssetPlugin 時貼圖用資源管理器載入。

```ts
console.log('外掛：', terrainPlugin.name, '，依賴：', terrainPlugin.dependencies.join('、'));
console.log('控制器：', terrainPlugin.controller === world.requireResource(TerrainKey));
```

## TerrainKey
地形控制器的資源鍵：`world.requireResource(TerrainKey).viewOf(e)` 拿到建立好的網格（編輯器即時更新用）。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [10, 10], height: [0, 5] }), 17);
const e = world.spawn(Transform, Terrain.with({ data }));
engine.start();
engine.timers.after(0.1, () => {
  const view = world.requireResource(TerrainKey).viewOf(e);
  console.log('頂點：', view?.mesh.geometry.getAttribute('position').count);
});
```

## TerrainController
Terrain 的載入與建立（`terrainPlugin.controller`）：`viewOf(e)` 是建立好的網格、材質與資料（換層的顏色馬上生效）；程式改了高度或貼圖混合後呼叫 `refresh(e, rect)`，改了植被密度或植被種類後呼叫 `refreshFoliage(e, rect)`，`foliageCounts(e)` 是每種植被幾棵。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [30, 30], height: [0, 6] }), 65);
fillNoise(data.heights, { height: 5, scale: 10 });
const e = world.spawn(Transform, Terrain.with({ data }));
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 18, 26], target: [0, 2, 0] });
engine.start();
engine.timers.every(1, () => {
  const view = terrainPlugin.controller.viewOf(e);
  view?.material.colors[0].setHSL(Math.random(), 0.4, 0.45);
});
```

## TerrainView
建立好的地形物件：網格（`mesh`）、材質與可以即時改的顏色、重複次數（`material`）、用到的資料（`data`）。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [20, 20], height: [0, 4] }), 33);
const e = world.spawn(Transform, Terrain.with({ data }));
engine.start();
engine.timers.after(0.1, () => {
  const view: TerrainView | null = terrainPlugin.controller.viewOf(e);
  console.log('材質：', view?.material.material.name, '，層數：', view?.material.colors.length);
});
```

## terrainCodec
Terrain 的場景檔存讀規則：只存 `src` 與陰影設定（地形資料在地形檔案裡）。

```ts
const e = world.spawn(Transform, Terrain.with({ src: 'terrain/island.terrain.json', castShadow: true }));
console.log(terrainCodec.write(world.require(e, Terrain)));
```

## TERRAIN_PRIORITY
套用地形載入結果的順序（update 階段的前面，和模型一樣）。

```ts
console.log('模型：', MODEL_PRIORITY, '，地形：', TERRAIN_PRIORITY);
```

## TerrainData
載入後的地形：設定（`file`）、高度圖（`heights`）、貼圖混合（`splat`）、植被密度（`foliage`）。

```ts
const data: TerrainData = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [50, 50], height: [-2, 10] }), 65);
console.log('高度圖：', data.heights.cols, 'x', data.heights.rows, '，貼圖混合：', data.splat.width, 'x', data.splat.height);
```

## createTerrainData
建立新的地形資料：平地（高度 0，在範圍內），貼圖全部是第一層。第二個參數是高度圖每邊的格點數。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [100, 100], height: [0, 30] }), 257);
console.log('格子大小：', data.heights.cellX.toFixed(3), '公尺；第一層的權重：', data.splat.sample(0, 0, 0));
```

## loadTerrain
載入地形檔案與旁邊的 PNG（遊戲裡通常用 `Terrain.with({ src })`，它會呼叫這個函式）。

```ts
const data = await loadTerrain('terrain/hills.terrain.json');
console.log(data.file.layers.map((l) => l.name), '，最高', data.heights.range()[1].toFixed(1), '公尺');
```

## LoadTerrainOptions
`loadTerrain` 的設定。`worker`（預設 true）：解碼 PNG、換成高度圖、算網格頂點在 Web Worker 裡做，大地形載入時畫面不會卡；瀏覽器不支援或出錯時自動在主執行緒上做。植被整個重建（載入、改了植被種類）時每一棵的位置也在 Worker 裡算，畫筆刷時只重算那一小塊、馬上看得到。

```ts
const options: LoadTerrainOptions = { worker: false }; // 一律在主執行緒上（偵錯、比較用）
const t0 = performance.now();
const data = await loadTerrain('terrain/hills.terrain.json', undefined, options);
console.log(`主執行緒上載入：${(performance.now() - t0).toFixed(1)} 毫秒，${data.heights.cols}×${data.heights.rows} 個格點`);
const t1 = performance.now();
await loadTerrain('terrain/hills.terrain.json');
console.log(`Worker 裡載入：${(performance.now() - t1).toFixed(1)} 毫秒（這段時間主執行緒可以繼續跑遊戲）`);
```

## TerrainFile
地形檔案的內容：大小、高度範圍、貼圖層、自動上色規則、植被種類。

```ts
const file: TerrainFile = parseTerrainFile({ format: 'hero-terrain', version: 1, size: [200, 120], height: [-5, 40] });
console.log(`${file.size[0]}×${file.size[1]} 公尺，高度 ${file.height[0]}～${file.height[1]}，${file.layers.length} 層`);
```

## parseTerrainFile
讀取地形檔案（JSON 文字或物件），格式不對時說明是哪裡。

```ts
try {
  parseTerrainFile({ format: 'hero-terrain', version: 1, size: [10, 10], height: [0, 5], layers: [{ color: 'green' }] });
} catch (e) {
  console.log((e as Error).message);
}
```

## stringifyTerrainFile
把地形檔案轉成 JSON 文字（欄位順序固定，方便版本控制比較差異）。

```ts
const file = parseTerrainFile({ format: 'hero-terrain', version: 1, size: [10, 10], height: [0, 5] });
console.log(stringifyTerrainFile(file));
```

## TerrainLayerDef
一層貼圖：名稱、顏色、貼圖（可以省略）、在整塊地形上重複幾次。有貼圖時顏色會乘上去。

```ts
const grass: TerrainLayerDef = { name: '草', color: '#ffffff', texture: 'textures/grass.jpg', tile: 30 };
const rock: TerrainLayerDef = { name: '岩石', color: '#7d776c', tile: 10 };
console.log([grass, rock].map((l) => l.name));
```

## TerrainAutoPaintRule
自動上色的規則：高度、坡度範圍裡畫上哪一層，邊緣漸變的寬度；後面的規則蓋過前面的。

```ts
const rules: TerrainAutoPaintRule[] = [
  { layer: 1, slope: [30, 90], blend: 8 }, // 陡坡：岩石
  { layer: 2, height: [25, 999], blend: 3 }, // 高處：雪
  { layer: 3, height: [-99, 1], amount: 0.8 }, // 低處：沙
];
console.log(rules.length, '條規則');
```

## TerrainFoliageDef
一種植被（樹、草、石頭）：模型或內建形狀、密度（每 100 平方公尺幾棵）、大小範圍、貼齊地面的程度、最大坡度、高度範圍、種子、多遠以內才畫、碰撞體。在哪裡長由植被密度圖（`data.foliage`，每個通道一種）決定。這裡在一塊小山上畫一圈松樹和整片的草。

```ts
const pine: TerrainFoliageDef = { name: '松樹', shape: 'pine', density: 6, scale: [0.8, 1.4], align: 0, maxSlope: 30, seed: 1 };
const grass: TerrainFoliageDef = { name: '草', shape: 'grass', density: 150, scale: [0.7, 1.3], align: 1, maxSlope: 35, seed: 2, distance: 40 };
const file = parseTerrainFile({ format: 'hero-terrain', version: 1, size: [40, 40], height: [0, 8], foliage: [pine, grass] });
const data = createTerrainData(file, 65);
fillNoise(data.heights, { height: 4, scale: 15, seed: 2 });
data.foliage = new ChannelMap(65, 65, 40, 40);
for (let y = 0; y < 65; y++)
  for (let x = 0; x < 65; x++) {
    const d = Math.hypot(x - 32, y - 32);
    data.foliage.data[(y * 65 + x) * 4] = d > 14 && d < 24 ? 255 : 0; // 松樹：一圈
    data.foliage.data[(y * 65 + x) * 4 + 1] = 255; // 草：整片
  }
world.spawn(Transform, Terrain.with({ data }));
spawn.defaultLights(world, { shadows: true });
const cam = spawn.camera(world, { position: [0, 22, 34], target: [0, 2, 0] });
world.add(cam, OrbitControl, { target: new Vector3(0, 2, 0) });
engine.start();
```

## TerrainFoliageShape
內建的植被形狀：`tree`（樹）、`pine`（松樹）、`bush`（灌木）、`grass`（草）、`rock`（石頭）。低多邊形、用頂點顏色，`color` 換主要的顏色。

```ts
// 一塊地形最多 4 種植被：這裡放樹、松樹、灌木、石頭（草見 TerrainFoliageDef）
const shapes: TerrainFoliageShape[] = ['tree', 'pine', 'bush', 'rock'];
const file = parseTerrainFile({
  format: 'hero-terrain', version: 1, size: [24, 6], height: [0, 1],
  foliage: shapes.map((shape, i) => ({ name: shape, shape, density: 30, seed: i + 1 })),
});
const data = createTerrainData(file, 49);
data.foliage = new ChannelMap(49, 13, 24, 6);
// 由左到右每 6 公尺一種
for (let y = 0; y < 13; y++) for (let x = 0; x < 49; x++) data.foliage.data[(y * 49 + x) * 4 + Math.min(3, Math.floor(x / 12))] = 255;
world.spawn(Transform, Terrain.with({ data }));
spawn.defaultLights(world, { shadows: true });
spawn.camera(world, { position: [0, 8, 14], target: [0, 1, 0] });
engine.start();
```

## scatterFoliage
植被散佈的位置（地形的區域座標，16 個數字一棵的矩陣）：同一張密度圖、同一個種子，結果一定一樣。遊戲可以用它知道樹在哪裡（例如撿樹枝的地點）。

```ts
const data = await loadTerrain('terrain/hills.terrain.json');
const trees = scatterFoliage(data.file.foliage[0], 0, data.heights, data.foliage!);
console.log('樹：', trees.length / 16, '棵；第一棵在', trees[12].toFixed(1), trees[13].toFixed(1), trees[14].toFixed(1));
```

## FoliageRect
散佈的範圍（地形的區域座標）：只要這塊範圍裡的植被。

```ts
const data = await loadTerrain('terrain/hills.terrain.json');
const rect: FoliageRect = { x0: -10, z0: -10, x1: 10, z1: 10 };
const grass = scatterFoliage(data.file.foliage[2], 2, data.heights, data.foliage!, rect);
console.log('中間 20×20 公尺的草：', grass.length / 16, '株');
```

## Heightmap
高度圖：每個格點的高度。`sample` 取任何位置的高度（和網格的三角形一致），`slope` 是坡度（度）。

```ts
const hm = new Heightmap(5, 5, 8, 8);
hm.data[12] = 4; // 中間的格點
console.log('中心：', hm.sample(0, 0), '，旁邊 1 公尺：', hm.sample(1, 0), '，坡度：', hm.slope(1, 0).toFixed(1), '度');
```

## GridRect
格點的範圍（行、列，含頭尾）：筆刷回傳改到的範圍，網格、貼圖只更新那裡。

```ts
const hm = new Heightmap(33, 33, 32, 32);
const rect: GridRect | null = applyHeightBrush(hm, 'raise', { x: 0, z: 0, radius: 4, strength: 1, falloff: 0.5 }, 0.1);
console.log('改到的範圍：', rect);
```

## TerrainBrush
筆刷：中心、半徑（公尺）、強度（每秒的量）、軟邊（0 硬、1 從中心就開始變弱）。

```ts
const brush: TerrainBrush = { x: 5, z: -3, radius: 6, strength: 2, falloff: 0.6 };
const hm = new Heightmap(41, 41, 40, 40);
applyHeightBrush(hm, 'raise', brush, 1);
console.log('中心升高到', hm.sample(5, -3).toFixed(2), '公尺');
```

## HeightTool
高度筆刷的種類：`raise` 升高、`lower` 降低、`smooth` 平滑、`flatten` 整平、`noise` 雜訊。

```ts
const tools: HeightTool[] = ['raise', 'lower', 'smooth', 'flatten', 'noise'];
const hm = new Heightmap(21, 21, 20, 20);
for (const tool of tools) applyHeightBrush(hm, tool, { x: 0, z: 0, radius: 5, strength: 2, falloff: 0.5 }, 0.2, { target: 1 });
console.log('最低、最高：', hm.range().map((h) => h.toFixed(2)));
```

## HeightToolOptions
高度筆刷的額外設定：整平的目標高度、雜訊的大小與種子。

```ts
const options: HeightToolOptions = { noiseScale: 4, seed: 7 };
const hm = new Heightmap(41, 41, 40, 40);
applyHeightBrush(hm, 'noise', { x: 0, z: 0, radius: 20, strength: 3, falloff: 0.3 }, 1, options);
console.log('起伏：', hm.range().map((h) => h.toFixed(2)));
```

## applyHeightBrush
用筆刷改高度（滑鼠按著時每幀呼叫一次）。遊戲也可以用：這裡點地面挖一個坑。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [40, 40], height: [-10, 10] }), 129);
const ground = world.spawn(Transform, Terrain.with({ data }));
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 25, 30], target: [0, 0, 0] });
engine.start();
addEventListener('pointerdown', (ev) => {
  const hit = render.raycast(ev.clientX, ev.clientY)[0];
  if (!hit) return;
  const rect = applyHeightBrush(data.heights, 'lower', { x: hit.point.x, z: hit.point.z, radius: 3, strength: 4, falloff: 0.7 }, 0.5);
  if (rect) terrainPlugin.controller.refresh(ground, rect);
});
```

## fillNoise
整塊地形填上碎形雜訊（新增地形時用）：`height` 是最高的起伏，`scale` 是一個山丘大約多寬。

```ts
const hm = new Heightmap(65, 65, 64, 64);
fillNoise(hm, { height: 12, scale: 20, seed: 3 });
console.log('最低、最高：', hm.range().map((h) => h.toFixed(2)));
```

## ChannelMap
通道圖：每個像素 4 個 0～255 的值。貼圖混合每個通道是一層的權重，植被每個通道是一種植被的密度。

```ts
const map = new ChannelMap(32, 32, 50, 50);
map.fill(255, 0, 0, 0);
console.log('(0, 0) 第一層的權重：', map.sample(0, 0, 0));
```

## paintLayer
畫貼圖層（最多 8 層：第 1～4 層在 `splat`、第 5～8 層在 `splat2`），這一層增加時其他層依比例減少，8 層加起來是 255（地形編輯器的「貼圖」筆刷）。4 層以內（沒有 `splat2`）時和 `paintChannel` 一樣。

```ts
const file = parseTerrainFile({ format: 'hero-terrain', version: 1, size: [32, 32], height: [0, 10], layers: Array.from({ length: 6 }, (_, i) => ({ name: `L${i + 1}`, color: '#888888', tile: 4 })) });
const data = createTerrainData(file, 33);
data.splat2 = new ChannelMap(33, 33, 32, 32);
paintLayer(data.splat, data.splat2, 5, { x: 0, z: 0, radius: 4, strength: 2, falloff: 0.3 }, 0.5);
console.log('中心第 6 層的權重：', data.splat2.sample(0, 0, 1).toFixed(2), '，第 1 層：', data.splat.sample(0, 0, 0).toFixed(2));
```

## paintChannel
用筆刷畫通道圖：貼圖混合（`normalize`，其他層一起減少），或植被密度（只改那個通道，強度負數是擦掉）。

```ts
const map = new ChannelMap(41, 41, 40, 40);
map.fill(255, 0, 0, 0);
paintChannel(map, 1, { x: 0, z: 0, radius: 6, strength: 2, falloff: 0.5 }, 0.3, true);
console.log('中心的四層：', [0, 1, 2, 3].map((k) => map.sample(0, 0, k).toFixed(2)));
```

## heightmapToPng
高度圖存成 16 位元灰階 PNG（給定的高度範圍對應 0～65535）。

```ts
const hm = new Heightmap(17, 17, 16, 16);
fillNoise(hm, { height: 5, scale: 6 });
const bytes = await heightmapToPng(hm, [0, 5]);
console.log('PNG：', bytes.length, '位元組');
```

## channelMapToPng
通道圖存成 RGBA PNG（不經過 canvas，alpha 是 0 時 RGB 也保留）。

```ts
const map = new ChannelMap(16, 16, 10, 10);
map.fill(0, 128, 0, 0);
const img = await decodePng(await channelMapToPng(map));
console.log(img.width, 'x', img.height, '，第一個像素：', [...img.data.subarray(0, 4)]);
```

## encodePng
把影像編碼成 PNG：8／16 位元，灰階、灰階＋alpha、RGB、RGBA。

```ts
const data = new Uint16Array([0, 21845, 43690, 65535]);
const bytes = await encodePng({ width: 2, height: 2, channels: 1, depth: 16, data });
console.log('16 位元灰階 PNG：', bytes.length, '位元組');
```

## decodePng
解碼 PNG（調色盤的 PNG 換成 RGB 或 RGBA）；不支援交錯的 PNG。

```ts
const bytes = await encodePng({ width: 1, height: 1, channels: 3, depth: 8, data: new Uint8Array([255, 128, 0]) });
const img = await decodePng(bytes);
console.log(img.channels, '個通道', img.depth, '位元：', [...img.data]);
```

## PngImage
解碼後的影像：寬、高、通道數、位元數與樣本（8 位元 `Uint8Array`、16 位元 `Uint16Array`）。

```ts
const img: PngImage = { width: 2, height: 1, channels: 1, depth: 8, data: new Uint8Array([0, 255]) };
const back = await decodePng(await encodePng(img));
console.log(back.width, back.height, [...back.data]);
```

## FillNoiseOptions
`fillNoise` 的設定：最高的起伏、一個山丘大約多寬、種子、疊幾層（越多細節越多）。

```ts
const smooth: FillNoiseOptions = { height: 10, scale: 30, octaves: 2 };
const rough: FillNoiseOptions = { height: 10, scale: 30, octaves: 7, seed: 1 };
for (const o of [smooth, rough]) {
  const hm = new Heightmap(65, 65, 64, 64);
  fillNoise(hm, o);
  console.log(o.octaves, '層：', hm.range().map((h) => h.toFixed(2)));
}
```

## StickToTerrain
貼著地形：每幀把實體的高度設成腳下地形的高度（加上 `offset`）。給沒有物理的角色、AI（轉向移動只在水平面上）用。這裡一顆球在山丘上來回走。

```ts
const ground = world.spawn(Transform, Terrain.with({ src: 'terrain/hills.terrain.json' }));
const ball = spawn.mesh(world, { geometry: { sphere: 0.8 }, material: '#ffaa33', position: [0, 30, 0] });
world.add(ball, StickToTerrain, { offset: 0.8 });
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 40, 55], target: [0, 5, 0] });
engine.start();
engine.timers.every(0, () => {
  world.require(ball, Transform).position.x = Math.sin(engine.time.elapsed * 0.4) * 30;
});
console.log('地形：', world.has(ground, Terrain));
```

## StickToTerrainData
StickToTerrain 的欄位：離地面的高度、啟用。

```ts
const d: StickToTerrainData = StickToTerrain.create();
console.log('預設：offset', d.offset, '，enabled', d.enabled);
```

## stickToTerrainCodec
StickToTerrain 的場景檔存讀規則（TerrainPlugin 安裝時登記）：`<StickToTerrain offset="0.6"/>`。

```ts
console.log('元件名稱：', stickToTerrainCodec.type.name);
```

## decodeR16
讀 r16（`.r16`、`.raw`）高度圖：沒有檔頭的 16 位元灰階、little-endian，World Machine、Gaea、Unity 匯出的格式。回傳的影像和 `decodePng` 一樣，可以給 `heightmapFromPng`（地形編輯器的「匯入高度圖」就是這樣做的）。這裡自己做一個 4×4 的斜坡。

```ts
const bytes = new Uint8Array(4 * 4 * 2);
const view = new DataView(bytes.buffer);
for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) view.setUint16((r * 4 + c) * 2, (c / 3) * 65535, true);
const img = decodeR16(bytes);
console.log('大小：', img.width, '×', img.height, '，', img.depth, '位元');
console.log('第一列：', Array.from(img.data.slice(0, 4)).join(', '));
```

## generateFoliageShape
程式產生植被與小物件的幾何（低多邊形、頂點顏色，底部在 y = 0）：`tree`、`pine`、`bush`、`grass`、`flower`、`rock`、`mushroom`、`stump`、`log`、`crystal`。參數少的用預設值；同樣的參數、同樣的種子形狀一樣。地形植被的 `shape`、`params`、`shapeSeed` 用的就是它（地形編輯器的物件庫）。

```ts
spawn.camera(world, { position: [0, 3, 9], target: [0, 1.5, 0] });
spawn.defaultLights(world);
const kinds = ['tree', 'pine', 'bush', 'flower', 'rock', 'mushroom', 'stump', 'crystal'] as const;
kinds.forEach((kind, i) => {
  const mesh = create.mesh(generateFoliageShape(kind, {}, 7), create.material({ standard: { vertexColors: true, flatShading: true } }), {
    position: [(i - 3.5) * 1.6, 0, 0],
  });
  world.spawn(Transform, SceneObject.with({ object: mesh }));
});
engine.start();
```
