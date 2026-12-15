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

## brushWeightAt
筆刷在 (x, z) 的強度（0～1）：圓形、形狀（stamp）、旋轉、遮罩都算進去。自己寫工具時用它決定每一點改多少。

```ts
const b: TerrainBrush = { x: 0, z: 0, radius: 4, strength: 1, falloff: 0.5, stamp: brushShape('rock', 1, 64), angle: 0.6 };
for (const x of [0, 2, 3.9, 5]) console.log(`x = ${x}：`, brushWeightAt(b, x, 0).toFixed(2));
```

## BrushStamp
筆刷的形狀：size × size 的強度（0～1，第 0 列在 −z）。`brushShape` 產生內建形狀，`stampFromImage` 從灰階圖轉。

```ts
const size = 32;
const data = new Float32Array(size * size);
// 一個十字
for (let i = 0; i < size; i++) data[16 * size + i] = data[i * size + 16] = 1;
const stamp: BrushStamp = { size, data };
const hm = new Heightmap(65, 65, 32, 32);
applyHeightBrush(hm, 'stamp', { x: 0, z: 0, radius: 10, strength: 1, falloff: 0, stamp }, 0.1, { amount: 3 });
console.log('中心的高度：', hm.sample(0, 0), '，斜對角：', hm.sample(5, 5));
```

## BrushShapeKind
內建的筆刷形狀：circle（一般的圓）、square、rock（岩塊）、mountain（山峰）、crater（火山口）、dunes（沙丘）、splatter（噴濺）。

```ts
const kinds: BrushShapeKind[] = ['square', 'rock', 'mountain', 'crater'];
for (const k of kinds) console.log(k, brushShape(k, 1, 32) ? '有形狀' : '圓形');
```

## BRUSH_SHAPE_KINDS
所有內建筆刷形狀的名稱（依序；做選單用）。

```ts
console.log(BRUSH_SHAPE_KINDS.join('、'));
```

## BRUSH_SHAPES
筆刷形狀的中文名稱（kind → 名稱）。

```ts
for (const k of BRUSH_SHAPE_KINDS) console.log(k, '→', BRUSH_SHAPES[k]);
```

## brushShape
產生內建的筆刷形狀（同樣的種子、大小會快取）；`circle` 回傳 null（一般的圓形筆刷）。給 TerrainBrush 的 `stamp`。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [60, 60], height: [0, 20] }), 129);
applyHeightBrush(data.heights, 'stamp', { x: 0, z: 0, radius: 20, strength: 1, falloff: 0, stamp: brushShape('mountain', 3, 128) }, 0.1, { amount: 12 });
world.spawn(Transform, Terrain.with({ data }));
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 40, 60], target: [0, 4, 0] });
engine.start();
```

## stampFromImage
灰階圖（RGBA，例如 canvas 的 getImageData）轉成筆刷形狀：白色最強、黑色沒有。

```ts
const canvas = document.createElement('canvas');
canvas.width = canvas.height = 64;
const g = canvas.getContext('2d')!;
g.fillStyle = '#000';
g.fillRect(0, 0, 64, 64);
g.fillStyle = '#fff';
g.font = 'bold 56px sans-serif';
g.fillText('H', 14, 54);
const img = g.getImageData(0, 0, 64, 64);
const stamp = stampFromImage(img.data, 64, 64, 64);
console.log('中間一列有幾點是白的：', Array.from(stamp.data.subarray(32 * 64, 33 * 64)).filter((v) => v > 0.5).length);
```

## brushMask
筆刷的遮罩：只畫在某個坡度、高度範圍，或某一層貼圖上。回傳的函式給 TerrainBrush 的 `mask`。

```ts
const file = parseTerrainFile({
  format: 'hero-terrain', version: 1, size: [60, 60], height: [0, 20],
  layers: [{ name: '草', color: '#5f7f34', tile: 20 }, { name: '岩石', color: '#7d776c', tile: 12 }],
});
const data = createTerrainData(file, 129);
fillNoise(data.heights, { height: 16, scale: 25, seed: 5 });
// 只在 25° 以上的斜坡畫岩石
const mask = brushMask(data.heights, { slope: [25, 90] });
paintLayer(data.splat, null, 1, { x: 0, z: 0, radius: 30, strength: 1, falloff: 0, mask }, 1);
world.spawn(Transform, Terrain.with({ data }));
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 40, 60], target: [0, 4, 0] });
engine.start();
```

## BrushMaskOptions
brushMask 的條件：`slope`（度）、`height`（公尺）、`layer`（貼圖層）、`blend`（邊緣漸變）。

```ts
const hm = new Heightmap(33, 33, 32, 32);
fillNoise(hm, { height: 10, scale: 12, seed: 1 });
const options: BrushMaskOptions = { height: [4, 100], blend: 1 };
const mask = brushMask(hm, options);
console.log('(0, 0) 高', hm.sample(0, 0).toFixed(1), '公尺，遮罩：', mask?.(0, 0).toFixed(2));
```

## terrace
一個高度變成梯田的高度：往下取整到 `step` 的倍數，`sharpness`（0～1）越大階梯越硬。筆刷的 `terrace` 工具就是用它。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [60, 60], height: [0, 20] }), 129);
fillNoise(data.heights, { height: 16, scale: 30, seed: 2 });
for (let i = 0; i < data.heights.data.length; i++) data.heights.data[i] = terrace(data.heights.data[i], 2, 0.8);
world.spawn(Transform, Terrain.with({ data }));
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 40, 60], target: [0, 4, 0] });
engine.start();
```

## RampPoint
坡道的端點：地形座標與那一端的高度。

```ts
const hm = new Heightmap(65, 65, 64, 64);
const a: RampPoint = { x: -20, z: 0, y: 0 };
const b: RampPoint = { x: 20, z: 0, y: 8 };
applyRamp(hm, a, b, 6, 3);
console.log('中間的高度：', hm.sample(0, 0).toFixed(2));
```

## applyRamp
從 a 拉一條平順的斜坡到 b（寬 width 公尺，兩側 falloff 公尺漸變回原本的地面）。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [60, 60], height: [0, 20] }), 129);
for (let i = 0; i < data.heights.data.length; i++) data.heights.data[i] = data.heights.xOf(i % 129) > 10 ? 10 : 0;
const rect = applyRamp(data.heights, { x: -10, z: 0, y: 0 }, { x: 10, z: 0, y: 10 }, 6, 4);
console.log('改到的範圍：', rect);
world.spawn(Transform, Terrain.with({ data }));
spawn.defaultLights(world);
spawn.camera(world, { position: [-30, 30, 40], target: [0, 4, 0] });
engine.start();
```

## hydraulicErosion
水力侵蝕：模擬很多雨滴從山上流下，帶走泥土、在平緩的地方堆積，山上出現溝壑。同樣的種子結果一樣。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [80, 80], height: [0, 30] }), 129);
fillNoise(data.heights, { height: 24, scale: 40, seed: 7 });
hydraulicErosion(data.heights, { droplets: 129 * 129, seed: 1 });
terrain.autoPaint(data.heights, data.splat, []);
world.spawn(Transform, Terrain.with({ data }));
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 50, 70], target: [0, 6, 0] });
engine.start();
```

## HydraulicErosionOptions
水力侵蝕的設定：`droplets`（雨滴數）、`seed`、`brush`（只在筆刷範圍裡）等。

```ts
const hm = new Heightmap(65, 65, 64, 64);
fillNoise(hm, { height: 12, scale: 20, seed: 3 });
const before = hm.data.slice();
const options: HydraulicErosionOptions = { droplets: 2000, seed: 9, brush: { x: 0, z: 0, radius: 15, strength: 1, falloff: 0.5 } };
hydraulicErosion(hm, options);
let changed = 0;
for (let i = 0; i < hm.data.length; i++) if (Math.abs(hm.data[i] - before[i]) > 1e-4) changed++;
console.log('改到的格點：', changed);
```

## thermalErosion
熱侵蝕：比休止角（talus）陡的地方土石往下滑，懸崖邊緣變圓、山腳堆出碎石坡。

```ts
const hm = new Heightmap(65, 65, 64, 64);
for (let i = 0; i < hm.data.length; i++) hm.data[i] = hm.xOf(i % 65) > 0 ? 10 : 0; // 一道懸崖
thermalErosion(hm, { iterations: 40, talus: 35 });
console.log('懸崖邊的高度：', [-2, -1, 0, 1, 2].map((x) => hm.sample(x, 0).toFixed(1)).join(' '));
```

## ThermalErosionOptions
熱侵蝕的設定：`iterations`（次數）、`talus`（休止角，度）、`amount`（每次移動的比例）、`brush`。

```ts
const hm = new Heightmap(33, 33, 32, 32);
fillNoise(hm, { height: 14, scale: 8, seed: 4 });
const options: ThermalErosionOptions = { iterations: 20, talus: 30, amount: 0.5 };
thermalErosion(hm, options);
console.log('侵蝕後最高：', Math.max(...hm.data).toFixed(1));
```

## TerrainPathDef
路或河的設定（地形檔案的 `paths`）：`kind`、控制點、寬度、路面畫哪一層、河的深度與顏色。

```ts
const road: TerrainPathDef = { name: '小路', kind: 'road', points: [[-20, -10], [0, 0], [20, 5]], width: 4, layer: 1 };
const river: TerrainPathDef = { name: '小河', kind: 'river', points: [[-25, 20], [0, 15], [25, 22]], width: 6, depth: 1.5 };
const file = parseTerrainFile({
  format: 'hero-terrain', version: 1, size: [60, 60], height: [0, 10],
  layers: [{ name: '草', color: '#5f7f34', tile: 20 }, { name: '泥土', color: '#8a6b47', tile: 10 }],
  paths: [road, river],
});
console.log(file.paths?.map((p) => `${p.name}（${p.kind}）`).join('、'));
```

## samplePath
控制點連成平滑的曲線（Catmull-Rom），每 `step` 公尺取一點；`s` 是從起點算的距離。

```ts
const pts = samplePath([[0, 0], [10, 10], [20, 0]], 2);
console.log('取了', pts.length, '點，總長', pts[pts.length - 1].s.toFixed(1), '公尺');
```

## PathSample
曲線上的一點：地形座標與從起點算的距離。

```ts
const first: PathSample = samplePath([[0, 0], [10, 0]], 1)[0];
console.log(first.x, first.z, first.s);
```

## applyPath
把路或河畫進地形：路壓平地面、畫路面；河挖出河道（從第一點往最後一點一路往下）；都會清掉上面的植被。

```ts
const file = parseTerrainFile({
  format: 'hero-terrain', version: 1, size: [60, 60], height: [0, 12],
  layers: [{ name: '草', color: '#5f7f34', tile: 20 }, { name: '泥土', color: '#8a6b47', tile: 10 }],
});
const data = createTerrainData(file, 129);
fillNoise(data.heights, { height: 8, scale: 25, seed: 6 });
const road: TerrainPathDef = { name: '小路', kind: 'road', points: [[-25, -20], [0, 0], [25, 10]], width: 4, layer: 1 };
applyPath(data, road);
world.spawn(Transform, Terrain.with({ data }));
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 40, 50], target: [0, 2, 0] });
engine.start();
```

## createRiverMesh
河的水面（沿著河道的帶狀網格，水往下游流）。地形的 `paths` 裡的河 TerrainPlugin 會自動建立；自己產生地形時可以直接用。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [60, 60], height: [0, 12] }), 129);
for (let i = 0; i < data.heights.data.length; i++) data.heights.data[i] = 6 - data.heights.xOf(i % 129) * 0.1;
const river: TerrainPathDef = { name: '小河', kind: 'river', points: [[-25, 0], [0, 6], [25, 0]], width: 6, depth: 1.5 };
applyPath(data, river);
world.spawn(Transform, Terrain.with({ data }));
const water = createRiverMesh(river, data.heights);
world.spawn(Transform, SceneObject.with({ object: water }));
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 30, 40], target: [0, 3, 0] });
engine.start();
```

## TerrainWaterDef
水面的設定（地形檔案的 `water`）：水位、淺水與深水的顏色、波紋；`swell` 是會起伏的海浪，`reflection`、`sky` 反射天空，`underwater` 是攝影機在水裡時的霧氣。

```ts
const water: TerrainWaterDef = {
  level: 0, color: '#3fa7c4', deepColor: '#0d3550', depth: 4, opacity: 0.85, waves: 0.6,
  swell: 0.6, reflection: 0.7, sky: '#a8d0f0',
};
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [80, 80], height: [-8, 12], water }), 129);
fillNoise(data.heights, { height: 14, scale: 30, seed: 8 });
for (let i = 0; i < data.heights.data.length; i++) data.heights.data[i] -= 4;
world.spawn(Transform, Terrain.with({ data }));
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 25, 60], target: [0, 0, 0] });
engine.start();
```

## isHole
(x, z) 是不是在洞裡（地形座標）。洞畫在 `data.holes` 的第一個通道（255 是洞），那裡不畫地面、沒有碰撞、heightAt 是 NaN。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [40, 40], height: [0, 10] }), 65);
data.holes = new ChannelMap(65, 65, 40, 40);
paintChannel(data.holes, 0, { x: 0, z: 0, radius: 4, strength: 1, falloff: 0 }, 10, false);
console.log('中心是洞：', isHole(data.holes, 0, 0), '，旁邊：', isHole(data.holes, 10, 0));
```

## holeCells
每一格是不是洞（物理用：有洞時碰撞體改用三角形網格，洞的格子沒有三角形）；沒有洞時 null。

```ts
const hm = new Heightmap(33, 33, 32, 32);
const holes = new ChannelMap(33, 33, 32, 32);
paintChannel(holes, 0, { x: 0, z: 0, radius: 3, strength: 1, falloff: 0 }, 10, false);
const cells = holeCells(holes, hm);
console.log('洞的格子：', cells?.reduce((a, v) => a + v, 0));
```

## ElevationGrid
真實地形的高度格點（公尺）：decodeHgt、decodeTerrarium 讀出來的，elevationToHeightmap 換成地形的高度圖。

```ts
const g: ElevationGrid = { cols: 2, rows: 2, data: new Float32Array([100, 120, 140, 180]), min: 100, max: 180 };
const hm = elevationToHeightmap(g, 3, 3, 10, 10);
console.log(Array.from(hm.data).map((v) => v.toFixed(0)).join(' '));
```

## decodeHgt
讀 SRTM 的 .hgt（NASA 的數值地形：1201×1201 或 3601×3601 的 big-endian 16 位元整數）；沒有資料的點用周圍補。

```ts
const res = await fetch('terrain/N25E121.hgt');
if (res.ok) {
  const e = decodeHgt(new Uint8Array(await res.arrayBuffer()));
  console.log(`${e.cols}×${e.rows}，${e.min}～${e.max} 公尺`);
} else console.log('把 .hgt 放在 public/terrain/ 試試看');
```

## decodeTerrarium
讀 Terrarium 編碼的高程 PNG（高度 = R × 256 + G + B / 256 − 32768 公尺；常見的高程圖磚格式）。

```ts
// 一個像素 1234 公尺
const v = 1234 + 32768;
const img: PngImage = { width: 1, height: 1, channels: 3, depth: 8, data: new Uint8Array([Math.floor(v / 256), v % 256, 0]) };
console.log(decodeTerrarium(img).data[0], '公尺');
```

## looksLikeTerrarium
是不是 Terrarium 編碼的圖（8 位元彩色、不是灰階）；地形編輯器匯入時用它判斷要不要當成高程。

```ts
const gray: PngImage = { width: 1, height: 1, channels: 3, depth: 8, data: new Uint8Array([90, 90, 90]) };
const color: PngImage = { width: 1, height: 1, channels: 3, depth: 8, data: new Uint8Array([128, 12, 40]) };
console.log(looksLikeTerrarium(gray), looksLikeTerrarium(color));
```

## elevationToHeightmap
高度格點 → 地形的高度圖：重新取樣成 cols × rows，最低點是 0，`verticalScale` 放大或縮小高度。

```ts
const g: ElevationGrid = { cols: 3, rows: 3, data: new Float32Array([0, 50, 0, 50, 300, 50, 0, 50, 0]), min: 0, max: 300 };
const heights = elevationToHeightmap(g, 129, 129, 80, 80, { verticalScale: 0.05 });
const file = parseTerrainFile({ format: 'hero-terrain', version: 1, size: [80, 80], height: [0, 20] });
world.spawn(Transform, Terrain.with({ data: { file, heights, splat: createTerrainData(file, 129).splat, foliage: null } }));
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 40, 60], target: [0, 5, 0] });
engine.start();
```

## TerrainTiles
區塊清單（`<名稱>.tiles.json`）：每一塊的大小與每一塊的檔案、中心位置。地形編輯器的「切成區塊」產生。

```ts
const tiles: TerrainTiles = {
  format: 'hero-terrain-tiles', version: 1, tileSize: [200, 200],
  tiles: [{ file: 'world_0_0.terrain.json', x: -100, z: 0 }, { file: 'world_1_0.terrain.json', x: 100, z: 0 }],
};
console.log(stringifyTerrainTiles(tiles));
```

## TerrainTileDef
清單裡的一塊：地形檔案（和清單同一個資料夾）與中心位置。

```ts
const t: TerrainTileDef = { file: 'world_2_3.terrain.json', x: 500, z: 700 };
console.log(`${t.file} 在 (${t.x}, ${t.z})`);
```

## parseTerrainTiles
讀區塊清單（文字或物件），格式不對時丟出錯誤。

```ts
const res = await fetch('terrain/world.tiles.json');
try {
  const tiles = parseTerrainTiles(await res.text());
  console.log('共', tiles.tiles.length, '塊，每塊', tiles.tileSize.join('×'), '公尺');
} catch (e) {
  console.log('還沒有區塊清單：在地形編輯器按「切成區塊」', (e as Error).message);
}
```

## stringifyTerrainTiles
區塊清單 → JSON 文字（存檔用）。

```ts
const text = stringifyTerrainTiles({ format: 'hero-terrain-tiles', version: 1, tileSize: [100, 100], tiles: [] });
console.log(text);
```

## splitTerrainData
把一塊地形切成 n × n 塊（相鄰的區塊共用邊上的格點，接縫高度一樣）。每邊的格數（cols − 1）要能被 n 整除。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [200, 200], height: [0, 30] }), 257);
fillNoise(data.heights, { height: 25, scale: 60, seed: 1 });
for (const p of splitTerrainData(data, 2)) {
  // 每一塊放在它的中心（和原本整塊的位置一樣）
  world.spawn(Transform.at(p.x * 1.05, 0, p.z * 1.05), Terrain.with({ data: p.data }));
}
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 120, 200], target: [0, 0, 0] });
engine.start();
```

## mergeTerrainTiles
把切開的區塊合回一整塊（`splitTerrainData` 的反向）：區塊要排成完整的 N×N。擺放的植被、河換回整張地圖的座標，回傳每邊幾塊與整張地圖的中心（世界座標）。地形編輯器打開大地圖就是用它。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [200, 200], height: [0, 30] }), 257);
fillNoise(data.heights, { height: 25, scale: 60, seed: 1 });
// 切成 2×2，放在世界的 (500, 0)
const pieces = splitTerrainData(data, 2).map((p) => ({ x: p.x + 500, z: p.z, data: p.data }));
const merged = mergeTerrainTiles(pieces);
console.log(`${merged.n}×${merged.n} 塊，中心 ${merged.center.join(', ')}，格點 ${merged.data.heights.cols}`);
world.spawn(Transform, Terrain.with({ data: merged.data }));
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 120, 200], target: [0, 0, 0] });
engine.start();
```

## TerrainEdges
切成區塊時每一塊記下的「邊外面一格的高度」（地形檔案的 `edges`；相鄰區塊的）。法線在邊上用兩邊的高度算，區塊的接縫光影接得上。`splitTerrainData` 會自動填好。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [100, 100], height: [0, 20] }), 65);
fillNoise(data.heights, { height: 15, scale: 30, seed: 2 });
const [first] = splitTerrainData(data, 2);
const edges: TerrainEdges | undefined = first.data.file.edges;
console.log('右邊外面一格有', edges?.right?.length, '個高度；左邊（地圖的邊）', edges?.left ? '有' : '沒有');
```

## TerrainTilePiece
切出來的一塊：第幾欄、第幾列、中心位置與地形資料。

```ts
const data = createTerrainData(parseTerrainFile({ format: 'hero-terrain', version: 1, size: [100, 100], height: [0, 10] }), 65);
const pieces: TerrainTilePiece[] = splitTerrainData(data, 4);
console.log(pieces.map((p) => `(${p.i},${p.j}) ${p.data.heights.cols}×${p.data.heights.rows}`).join(' '));
```

## TerrainStreamer
很大的地圖：讀區塊清單，攝影機附近的區塊才載入（每一塊是一個有 Terrain 的實體），走遠了就卸載。`terrainGroundAt`、StickToTerrain、物理都照常用。

```ts
world.spawn(Transform, TerrainStreamer.with({ src: 'terrain/world.tiles.json', loadDistance: 300, unloadDistance: 450 }));
spawn.defaultLights(world);
const cam = spawn.camera(world, { position: [0, 60, 120], target: [0, 0, 0] });
world.add(cam, OrbitControl, { target: new Vector3(0, 0, 0), maxDistance: 2000 });
engine.start();
```

## TerrainStreamerData
TerrainStreamer 的欄位：清單網址、載入與卸載的距離；系統填寫 `status`、`error`、`loaded`（目前載入的區塊）。

```ts
const e = world.spawn(Transform, TerrainStreamer.with({ src: 'terrain/world.tiles.json' }));
engine.start();
engine.timers.after(1, () => {
  const s: TerrainStreamerData = world.require(e, TerrainStreamer);
  console.log('狀態：', s.status, s.error?.message ?? '', '，載入了', s.loaded.size, '塊');
});
```

## planTiles
要載入、卸載哪些區塊（近的先載）：TerrainStreamer 每幀用它決定；自己管理區塊時也可以用。

```ts
const tiles = parseTerrainTiles({
  format: 'hero-terrain-tiles', version: 1, tileSize: [100, 100],
  tiles: [{ file: 'a.terrain.json', x: 0, z: 0 }, { file: 'b.terrain.json', x: 100, z: 0 }, { file: 'c.terrain.json', x: 600, z: 0 }],
});
const plan = planTiles(tiles, new Set(['c.terrain.json']), 20, 0, 120, 200);
console.log('載入：', plan.load.map((t) => t.file), '卸載：', plan.unload);
```

## streamTerrain
依攝影機的位置載入、卸載區塊（TerrainPlugin 每幀自動呼叫；沒有 TerrainPlugin 時自己呼叫）。

```ts
world.spawn(Transform, TerrainStreamer.with({ src: 'terrain/world.tiles.json', loadDistance: 200 }));
// TerrainPlugin 已經每幀呼叫；這裡示範手動呼叫一次
streamTerrain(world);
engine.start();
```

## createFoliageImpostor
把植被畫成遠景用的假植被（兩片交叉的圖）：一棵從幾千個三角形變成 4 個。地形的植被設 `impostor`（公尺）會自動用。

```ts
// 左邊是真的模型，右邊是畫成圖的假植被
const tree = create.mesh(generateFoliageShape('tree', {}, 1), '#3f7a2e');
world.spawn(Transform.at(-3, 0, 0), SceneObject.with({ object: tree }));
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 4, 12], target: [0, 3, 0] });
engine.start();
engine.timers.after(0.2, () => {
  const imp = createFoliageImpostor(render.renderer, [{ geometry: tree.geometry, material: tree.material }], 256);
  world.spawn(Transform.at(3, 0, 0), SceneObject.with({ object: create.mesh(imp.geometry, imp.material) }));
});
```

## FoliageImpostor
假植被：交叉的四邊形（geometry）、貼著畫好的圖的材質（material）、貼圖；不用時 `dispose()`。

```ts
const cone = create.mesh({ cone: [1, 3] }, '#2f6a2a');
cone.geometry.translate(0, 1.5, 0);
spawn.defaultLights(world);
spawn.camera(world, { position: [0, 2, 8], target: [0, 1.5, 0] });
engine.start();
engine.timers.after(0.2, () => {
  const imp: FoliageImpostor = createFoliageImpostor(render.renderer, [{ geometry: cone.geometry, material: cone.material }]);
  world.spawn(Transform, SceneObject.with({ object: create.mesh(imp.geometry, imp.material) }));
  // 5 秒後釋放
  engine.timers.after(5, () => imp.dispose());
});
```

## foliageLod
一塊植被要畫什麼：近處畫真的模型、`impostor` 公尺以外畫假的、`max`（顯示距離）以外不畫。

```ts
for (const d of [10, 90, 250]) console.log(`${d} 公尺：`, foliageLod(d, 80, 200));
```

## planeHeight
斜面在 (x, z) 的高度：斜面通過兩點，和兩點連線垂直的方向是水平的（兩點外面照樣延伸）。斜面整平筆刷（`plane`）整平到這個高度。

```ts
const plane = { x0: -10, z0: 0, y0: 0, x1: 10, z1: 0, y1: 5 };
console.log(planeHeight(plane, 0, 3)); // 2.5
console.log(planeHeight(plane, 20, 0)); // 7.5（連線外面照樣延伸）
```

## BrushPlane
斜面：兩點 (x0, y0, z0)、(x1, y1, z1)。給高度筆刷 `plane` 用（`options.plane`）。

```ts
const hm = new Heightmap(65, 65, 64, 64);
const plane: BrushPlane = { x0: -20, z0: 0, y0: 0, x1: 20, z1: 0, y1: 8 };
// 整平到斜面：每次畫一點，接近斜面的高度
for (let i = 0; i < 30; i++)
  applyHeightBrush(hm, 'plane', { x: 0, z: 0, radius: 10, strength: 3, falloff: 0.5 }, 1 / 30, { plane });
console.log(hm.sample(0, 0).toFixed(2)); // 接近 4
```

## waterLevelAt
(x, z) 的水位：涵蓋這一點的湖（`lakes`）與水面（`water`）裡最高的那個；沒有水時 null。角色要不要游泳、攝影機在不在水裡用它判斷。

```ts
const file = parseTerrainFile({
  format: 'hero-terrain',
  version: 1,
  size: [100, 100],
  height: [0, 30],
  layers: [],
  water: { level: 1, color: '#3fa7b8', deepColor: '#0d3550', depth: 6, opacity: 0.85, waves: 0.5 },
  lakes: [{ name: '山上的湖', rect: [-10, -10, 10, 10], level: 12 }],
});
console.log(waterLevelAt(file, 0, 0)); // 12（湖）
console.log(waterLevelAt(file, 40, 40)); // 1（海）
```

## TerrainLakeDef
另外的水面（湖、池塘）：範圍 `rect` 裡、水位 `level` 以下的地方有水；顏色等沒寫的設定和水面一樣。地形編輯器「水面」面板的「＋ 湖」新增。

```ts
const lake: TerrainLakeDef = { name: '山上的湖', rect: [-15, -10, 15, 10], level: 12, color: '#336699' };
const file = parseTerrainFile({
  format: 'hero-terrain',
  version: 1,
  size: [100, 100],
  height: [0, 30],
  layers: [],
  lakes: [lake],
});
console.log(file.lakes?.[0].level);
```

## TerrainPropDef
擺在地形上的模型（建築、道具）：位置貼著地面（地面改了跟著移動），轉向（度）、大小、離地高度；有物理時有三角網格的碰撞體（`collider: false` 不要）。地形編輯器的「物件」模式擺放。

```ts
const house: TerrainPropDef = { model: 'models/house.glb', x: 12, z: -4, rot: 90, scale: 1.5 };
const file = parseTerrainFile({
  format: 'hero-terrain',
  version: 1,
  size: [100, 100],
  height: [0, 30],
  layers: [],
  props: [house, { model: 'models/rock.glb', x: -8, z: 3, collider: false }],
});
console.log(file.props?.length);
```

## propMatrix
模型在地形的區域座標裡的矩陣：位置是 (x, 地面 + y, z)，再轉向、縮放。

```ts
const hm = new Heightmap(65, 65, 64, 64);
hm.data.fill(3);
const m = propMatrix({ model: 'models/house.glb', x: 5, z: 5, rot: 45, y: 0.5 }, hm);
console.log(new THREE.Vector3().setFromMatrixPosition(m)); // (5, 3.5, 5)
```

## propFootprint
模型底下的長方形（地形座標）：模型的外框乘上大小、轉向。整平地基用。

```ts
const box = new THREE.Box3(new THREE.Vector3(-3, 0, -2), new THREE.Vector3(3, 4, 2));
const fp = propFootprint({ model: 'models/house.glb', x: 10, z: 0, rot: 90, scale: 2 }, box);
console.log(fp.halfX, fp.halfZ, fp.angle); // 6、4、π/2
```

## PropFootprint
模型底下的長方形：中心 (x, z)、半寬 `halfX`、半深 `halfZ`、轉向 `angle`（弧度）。

```ts
const fp: PropFootprint = { x: 0, z: 0, halfX: 5, halfZ: 3, angle: Math.PI / 6 };
const hm = new Heightmap(65, 65, 64, 64);
for (let i = 0; i < hm.data.length; i++) hm.data[i] = (i % 65) * 0.2;
flattenFootprint(hm, fp, footprintHeight(hm, fp), 3);
console.log(hm.sample(0, 0).toFixed(2));
```

## footprintHeight
長方形裡地面的平均高度（地基的高度）。

```ts
const hm = new Heightmap(65, 65, 64, 64);
for (let i = 0; i < hm.data.length; i++) hm.data[i] = (i % 65) * 0.1;
console.log(footprintHeight(hm, { x: 0, z: 0, halfX: 4, halfZ: 4, angle: 0 }).toFixed(2));
```

## flattenFootprint
整平一塊地基：長方形裡整平到某個高度，外面 `margin` 公尺內平順地接回原本的地面。回傳改到的範圍（給 `controller.refresh`）。

```ts
const hm = new Heightmap(65, 65, 64, 64);
for (let i = 0; i < hm.data.length; i++) hm.data[i] = Math.sin(i * 0.05) * 2;
const fp = { x: 0, z: 0, halfX: 6, halfZ: 4, angle: 0 };
const rect = flattenFootprint(hm, fp, footprintHeight(hm, fp), 3);
console.log(rect, hm.sample(0, 0).toFixed(2), hm.sample(5, 3).toFixed(2)); // 兩點一樣高
```

## bakeGeometry
物件底下所有網格的三角形合成一份（套上矩陣）：給三角網格的碰撞體（`Collider` 的 `trimesh`）用。

```ts
const group = new THREE.Group();
group.add(create.mesh({ box: [2, 1, 2] }, '#888888'));
const g = bakeGeometry(group, new THREE.Matrix4().makeTranslation(0, 5, 0));
console.log(g?.getAttribute('position').count); // 36（12 個三角形）
```

## createRoadObject
一條路的網格：路面（`mesh`，貼著地面、兩側有路緣）、橋（`bridge`，橋面從起點的地面直直拉到終點，有欄杆與橋墩）、隧道口（`tunnel`）。Terrain 依地形檔案的 paths 自動建立；有物理時橋、隧道口有碰撞體。

```ts
const hm = new Heightmap(65, 65, 64, 64);
for (let r = 0; r < 65; r++) for (let c = 0; c < 65; c++) hm.data[r * 65 + c] = Math.abs(c - 32) < 8 ? 0 : 8;
const bridge = createRoadObject(
  { name: '橋', kind: 'road', points: [[-14, 0], [14, 0]], width: 4, bridge: true },
  hm,
);
if (bridge) world.spawn(Transform, SceneObject.with({ object: bridge }));
spawn.defaultLights(world);
spawn.camera(world, { position: [20, 15, 25], target: [0, 5, 0] });
engine.start();
```

## brushClipAt
對稱繪製用的「半平面」：`clip` 是幾條線（`[nx, nz]`，經過原點），點在線的正面時是 1、背面是 0、剛好在線上是 0.5。筆刷的 `clip` 設了它，筆刷只畫在正面（對稱軸附近不會畫兩次）。

```ts
const clip: [number, number][] = [[1, 0]]; // 只畫 x ≥ 0 這一半
console.log(brushClipAt(clip, 3, 0), brushClipAt(clip, -3, 0), brushClipAt(clip, 0, 5)); // 1 0 0.5
```

## TerrainLakeMask
照地形填滿的湖的形狀：範圍 `rect` 切成 `size` 格（欄、列），`bits` 是一格一位元的 base64（逐列排）。地形編輯器「水面」的「＋ 點一下填滿」產生。

```ts
const mask: TerrainLakeMask = encodeLakeMask(2, 2, (c, r) => c === r);
const lake: TerrainLakeDef = { name: '斜的湖', rect: [-10, -10, 10, 10], level: 3, mask };
console.log(lakeContains(lake, -5, -5), lakeContains(lake, 5, -5)); // true false
```

## encodeLakeMask
做湖的形狀：範圍切成 cols × rows 格，`has(c, r)` 說那一格有沒有水（存成一格一位元的 base64，逐列排）。

```ts
const mask = encodeLakeMask(4, 2, (c) => c < 2);
console.log(mask.size, mask.bits);
```

## lakeMaskCell
湖的形狀的第 (c, r) 格有沒有水（沒有 mask 時整個範圍都是）。

```ts
const lake = { mask: encodeLakeMask(3, 1, (c) => c !== 1) };
console.log(lakeMaskCell(lake, 0, 0), lakeMaskCell(lake, 1, 0)); // true false
```

## lakeContains
點 (x, z) 在不在湖的範圍裡（有 mask 時照形狀）。

```ts
console.log(lakeContains({ rect: [0, 0, 10, 10] }, 5, 5), lakeContains({ rect: [0, 0, 10, 10] }, 15, 5)); // true false
```

## resampleLakeMask
把湖的形狀換到另一個範圍（切區塊、合併時）：`inside(x, z)` 說那一點有沒有水，`cell` 是格子大小。

```ts
const lake: TerrainLakeDef = { name: '湖', rect: [-10, -10, 10, 10], level: 1 };
const piece = resampleLakeMask([0, -10, 10, 10], [1, 1], (x, z) => lakeContains(lake, x, z) && x < 5);
console.log(piece.rect, piece.mask.size);
```

## lakeCellSize
湖的形狀的一格多大（公尺；沒有 mask 時 null）。

```ts
const lake = { rect: [0, 0, 20, 10] as [number, number, number, number], mask: encodeLakeMask(10, 5, () => true) };
console.log(lakeCellSize(lake)); // [2, 2]
```

## floodLake
從 (x, z) 往外找比水位低、連在一起的地方，做成湖的形狀（照地形填滿）。`blocked(c, r)` 可以擋住某些格子（例如洞）；一格水也沒有時 null。

```ts
const hm = new Heightmap(65, 65, 64, 64);
for (let r = 0; r < 65; r++) for (let c = 0; c < 65; c++) hm.data[r * 65 + c] = Math.hypot(c - 20, r - 32) * 0.3;
const lake = floodLake(hm, -12, 0, 3);
console.log(lake?.rect, lake?.cells);
```

## refloodLake
水位改了：從湖裡最低的地方重新填一次（沒有 mask 的湖只回傳原本的範圍）。

```ts
const hm = new Heightmap(65, 65, 64, 64);
for (let r = 0; r < 65; r++) for (let c = 0; c < 65; c++) hm.data[r * 65 + c] = Math.hypot(c - 32, r - 32) * 0.3;
const first = floodLake(hm, 0, 0, 2)!;
const lake: TerrainLakeDef = { name: '池塘', rect: first.rect, mask: first.mask, level: 4 };
console.log(refloodLake(hm, lake)?.rect); // 水位高了，範圍變大
```

## lakeQuads
湖的形狀合成幾個長方形（畫水面用；沒有 mask 時就是範圍）。

```ts
const lake = { rect: [0, 0, 4, 4] as [number, number, number, number], mask: encodeLakeMask(2, 2, (c, r) => r === 0 || c === 0) };
console.log(lakeQuads(lake));
```

## groundNormal
地面在 (x, z) 的法線（物件 `tilt` 傾斜時用）。

```ts
const hm = new Heightmap(33, 33, 32, 32);
for (let r = 0; r < 33; r++) for (let c = 0; c < 33; c++) hm.data[r * 33 + c] = c * 0.5;
console.log(groundNormal(hm, 0, 0).toArray().map((v) => v.toFixed(2)));
```

## propsAlongPath
沿著路排列物件（路燈、圍欄）：每隔 `spacing` 公尺一個，離路中心 `offset` 公尺，轉向跟著路。

```ts
const lamps = propsAlongPath([[-20, 0], [0, 10], [20, 0]], { model: 'models/lamp.glb', spacing: 8, offset: 4, side: 'both' });
console.log(lamps.length, lamps[0]);
```

## distributeProps
把幾個物件排成一直線、間距平均（頭尾兩個不動：離最遠的兩個）。

```ts
const list: TerrainPropDef[] = [
  { model: 'a.glb', x: 0, z: 0 },
  { model: 'a.glb', x: 7, z: 1 },
  { model: 'a.glb', x: 3, z: -2 },
  { model: 'a.glb', x: 20, z: 0 },
];
distributeProps(list);
console.log(list.map((p) => [p.x, p.z]));
```

## TerrainDecalDef
貼花：貼在地表上的圖（輪胎痕、裂縫、泥坑、燒焦、落葉，或專案的圖片），不佔一層貼圖；貼著地面，地面改了跟著變。

```ts
const file = parseTerrainFile({
  format: 'hero-terrain', version: 1, size: [40, 40], height: [0, 5], layers: [{ name: '草', color: '#5f7f34' }],
  decals: [
    { kind: 'tracks', x: 0, z: 0, size: [2.5, 14], rot: 30 },
    { kind: 'puddle', x: 6, z: 4, opacity: 0.8 },
  ],
});
world.spawn(Transform, Terrain.with({ data: createTerrainData(file, 65) }));
spawn.defaultLights(world);
```

## DecalKind
內建的貼花種類：`tracks`（輪胎痕）、`crack`（裂縫）、`puddle`（泥坑）、`scorch`（燒焦）、`leaves`（落葉）。

```ts
const kind: DecalKind = 'scorch';
console.log(DECALS[kind].label, DECALS[kind].size);
```

## DECAL_KINDS
內建的貼花種類（順序和地形編輯器的選單一樣）。

```ts
console.log(DECAL_KINDS.map((k) => DECALS[k].label).join('、'));
```

## DECALS
每種貼花的名稱、預設大小（寬、長，公尺）。

```ts
for (const k of DECAL_KINDS) console.log(k, DECALS[k].label, DECALS[k].size);
```

## drawDecal
用程式畫一張內建的貼花（256×256 的畫布，透明的地方不畫；沒有 document 時 null）。

```ts
const canvas = drawDecal('crack');
if (canvas) document.body.append(canvas);
```

## decalTexture
貼花的貼圖：內建的種類（畫一次就共用）或 `image` 的網址。

```ts
const tex = decalTexture({ kind: 'leaves' });
console.log(tex?.colorSpace);
```

## decalSize
貼花的大小（沒寫時用種類的預設）。

```ts
console.log(decalSize({ kind: 'puddle' }), decalSize({ kind: 'puddle', size: [6, 3] }));
```

## decalGeometry
貼著地面的網格（旋轉過的格子，比地面高一點點）；給了舊的網格且格數一樣時沿用。

```ts
const hm = new Heightmap(33, 33, 32, 32);
for (let i = 0; i < hm.data.length; i++) hm.data[i] = Math.sin(i * 0.3) * 0.5;
const g = decalGeometry({ kind: 'crack', x: 0, z: 0, rot: 45 }, hm);
console.log(g.getAttribute('position').count);
```

## createDecalMesh
一個貼花的網格（半透明、不寫深度、蓋在地面上；滑鼠點不到）。Terrain 依地形檔案的 decals 自動建立。

```ts
const hm = new Heightmap(33, 33, 32, 32);
const mesh = createDecalMesh({ kind: 'scorch', x: 0, z: 0 }, hm);
world.spawn(Transform, SceneObject.with({ object: mesh }));
```

## TerrainHoleRimDef
洞的邊緣放一圈岩石：大小（倍數）、間距（公尺）、顏色。挖洞、補洞時跟著變。

```ts
const file = parseTerrainFile({
  format: 'hero-terrain', version: 1, size: [40, 40], height: [0, 5], layers: [{ name: '草', color: '#5f7f34' }],
  holes: true, holeRim: { size: 1.2, spacing: 2, color: '#6b665c' },
});
console.log(file.holeRim);
```

## HoleRimPoint
洞口的一顆石頭：位置、大小、轉向（弧度）。

```ts
const p: HoleRimPoint = { x: 2, z: -1, scale: 0.9, rot: 1.2 };
console.log(p);
```

## holeRimPoints
洞口旁邊（不是洞、旁邊有洞的格子）的位置，每隔 `spacing` 公尺最多一顆。

```ts
const holes = new ChannelMap(33, 33, 32, 32);
for (let r = 12; r < 20; r++) for (let c = 12; c < 20; c++) holes.data[(r * 33 + c) * 4] = 255;
console.log(holeRimPoints(holes, 1.5).length);
```

## createHoleRim
洞口的一圈石頭（InstancedMesh，程式產生的石頭）；Terrain 依地形檔案的 `holeRim` 自動建立。

```ts
const hm = new Heightmap(33, 33, 32, 32);
const holes = new ChannelMap(33, 33, 32, 32);
for (let r = 12; r < 20; r++) for (let c = 12; c < 20; c++) holes.data[(r * 33 + c) * 4] = 255;
const rim = createHoleRim({ size: 1 }, holes, hm);
if (rim) world.spawn(Transform, SceneObject.with({ object: rim }));
spawn.defaultLights(world);
```
