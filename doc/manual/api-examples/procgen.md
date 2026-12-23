# @engine/procgen 的範例

## createProcgenLevel
執行時生成：給生成設定（通常是程序生成工具存的 `.procgen.json`）和種子，十幾毫秒就生出整個關卡。網格登記在記憶體裡，`spawnSceneFile` 建立實體；地城的找路網格在 `level.settings.navGrid`。每次換種子就是新的一層。

```ts
spawn.camera(world, { position: [0, 70, 45], target: [0, 0, 0] });
spawn.light(world, { kind: 'hemisphere', intensity: 1.4 });
const file = parseProcgenFile({
  format: 'hero-procgen', version: 1, generator: 'dungeon', seed: 1,
  params: { cols: 40, rows: 40, rooms: 8, ceiling: 2.5 },
});
let level = createProcgenLevel(file, { seed: 1 });
let spawned = spawnSceneFile(world, level.scene);
ai.navGrid = navGridFromFile(level.settings.navGrid);
console.log(`種子 ${level.seed}：${(level.layout as DungeonLayout).rooms.length} 間房，${level.ms.toFixed(1)} 毫秒`);
engine.timers.every(3, () => {
  // 換一層：先刪掉實體，再釋放網格
  for (const e of spawned.entities.values()) if (world.isAlive(e)) world.destroy(e);
  level.dispose();
  level = createProcgenLevel(file, { seed: Math.floor(Math.random() * 1e6) });
  spawned = spawnSceneFile(world, level.scene);
  ai.navGrid = navGridFromFile(level.settings.navGrid);
  console.log('新的一層，種子', level.seed);
});
engine.start();
```

## loadProcgen
下載生成設定檔再生成（`createProcgenLevel` 的下載版）。這裡用 Blob 網址代替 `public/procgen/crypt.procgen.json`。

```ts
spawn.camera(world, { position: [0, 60, 40], target: [0, 0, 0] });
spawn.light(world, { kind: 'hemisphere', intensity: 1.4 });
const json = JSON.stringify({ format: 'hero-procgen', version: 1, generator: 'dungeon', seed: 'abc', params: { cols: 32, rows: 32, rooms: 6 } });
const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
const level = await loadProcgen(url, { seed: 'abc' });
spawnSceneFile(world, level.scene);
console.log('問題：', level.issues.length ? level.issues.map((i) => i.message) : '沒有');
engine.start();
```

## bakeProcgen
烘焙：生成後輸出預製物件（XML）、網格檔（`.mesh.bin`，檔名帶內容的雜湊）與資料檔（賽道的中心線、城市的道路圖）。程序生成工具的「烘焙」就是用它，再把檔案寫進 `public`。

```ts
const file = parseProcgenFile({ format: 'hero-procgen', version: 1, generator: 'track', seed: 7 });
const bake = bakeProcgen(file, 'oval');
for (const f of bake.files) console.log(f.path, typeof f.data === 'string' ? `${f.data.length} 字` : `${f.data.byteLength} 位元組`);
console.log('報告：', bake.report);
```

## procgenStarterScene
第一次烘焙時建立的場景：引用烘焙的預製物件，加上攝影機、太陽與天空光，攝影機依範圍擺好。

```ts
const scene = procgenStarterScene('prefabs/procgen/oval.xml', [-120, -90, 120, 90]);
console.log(stringifySceneXml(scene));
```

## generateLayout
只產生配置（不建網格）：編輯器的 2D 預覽、變化的縮圖、測試都用它。同樣的種子、參數，結果一定一樣。

```ts
const a = generateLayout({ generator: 'track', seed: 1, params: { count: 10 } });
const b = generateLayout({ generator: 'track', seed: 1, params: { count: 10 } });
const track = a.layout as TrackLayout;
console.log('長度', track.path.length.toFixed(0), '公尺；和 b 一樣：', track.path.length === (b.layout as TrackLayout).path.length);
console.log('問題：', a.issues, `花了 ${a.ms.toFixed(1)} 毫秒`);
```

## registerGenerator
登記自己的生成器：參數、配置、檢查、建造網格（`build` 回傳實體與網格）。登記後 `generateLayout`、`createProcgenLevel`、`bakeProcgen` 都能用。回傳取消登記的函式。

```ts
interface Rings { rings: { r: number; h: number }[] }
const off = registerGenerator<Rings>({
  id: 'rings',
  version: 1,
  label: '同心圓',
  params: [{ key: 'count', label: '圈數', kind: 'int', default: 5, min: 1, max: 20 }],
  style: [{ key: 'color', label: '顏色', kind: 'color', default: '#f0b35a' }],
  layout: (rng, p) => ({ rings: Array.from({ length: p.count as number }, (_, i) => ({ r: 2 + i * 2, h: rng.range(0.5, 3) })) }),
  build(l, _p, style) {
    const m = new MeshBuilder({ colors: true });
    m.color = rgb(style.color as string);
    for (const ring of l.rings) for (let a = 0; a < 24; a++) {
      const t = (a / 24) * Math.PI * 2;
      m.box(Math.cos(t) * ring.r, ring.h / 2, Math.sin(t) * ring.r, 0.6, ring.h, 0.6, -t);
    }
    return {
      entities: [{ id: 'rings', components: { Transform: {}, MeshRenderer: { geometry: { mesh: '@rings' }, material: { standard: { vertexColors: true } } } } }],
      meshes: { rings: m.build() },
    };
  },
  bounds: (l) => { const r = l.rings[l.rings.length - 1].r + 1; return [-r, -r, r, r]; },
});
spawn.camera(world, { position: [0, 14, 18], target: [0, 0, 0] });
spawn.defaultLights(world);
const level = createProcgenLevel(parseProcgenFile({ format: 'hero-procgen', version: 1, generator: 'rings', seed: 3 }));
spawnSceneFile(world, level.scene);
engine.timers.after(5, off);
engine.start();
```

## generatorOf
用名稱找登記的生成器（沒有時是 undefined）：看參數的說明、預設值。

```ts
const g = generatorOf('dungeon')!;
console.log(g.label, `版本 ${g.version}`);
for (const p of g.params) console.log(`${p.group ?? ''}／${p.label}（${p.key}）預設`, p.default);
```

## generators
所有登記的生成器（內建 track、dungeon、city，加上自己登記的）。

```ts
for (const g of generators()) console.log(g.id, g.label, g.description ?? '');
```

## forkRandom
從同一個亂數分出名字不同的亂數：加了一棵樹不會讓道路整個變掉（每個部分用自己的亂數）。

```ts
const rng = new Random(42);
const roads = forkRandom(rng, 'roads');
const trees = forkRandom(rng, 'trees');
console.log('道路', roads.next().toFixed(3), '樹', trees.next().toFixed(3));
console.log('同名的再分一次一樣：', forkRandom(rng, 'roads').next() === forkRandom(new Random(42), 'roads').next());
```

## resolveParams
參數補上預設值、超出範圍的夾住、型別不對的換成預設值。

```ts
const specs = generatorOf('city')!.params;
const p = resolveParams(specs, { size: 99999, parks: '很多' });
console.log('邊長', p.size, '公園比例', p.parks, '街區', p.block);
```

## checkParams
檢查參數：不認得的鍵、型別不對、超出範圍。沒問題時是空陣列。

```ts
const specs = generatorOf('track')!.params;
console.log(checkParams(specs, { count: 12 }));
console.log(checkParams(specs, { count: '十二', speed: 3 }));
```

## changedParams
只留和預設值不一樣的參數（存檔時檔案比較短，之後改預設值也跟得上）。

```ts
const specs = generatorOf('track')!.params;
console.log(changedParams(specs, { count: 12, radius: 80, trees: 140 }));
```

## paramVisible
參數有 `when` 時，只在其他參數是那個值時才顯示（例如賽道的「隨機」模式才有圈數、半徑）。

```ts
const specs = generatorOf('track')!.params;
const count = specs.find((s) => s.key === 'count')!;
console.log('隨機模式', paramVisible(count, { mode: 'random' }), '手動模式', paramVisible(count, { mode: 'manual' }));
```

## ParamSpec
一個參數的說明：面板依它畫出滑桿、勾選框、選單、顏色。

```ts
const spec: ParamSpec = { key: 'height', label: '高度', kind: 'number', default: 10, min: 1, max: 50, step: 0.5, group: '大小', hint: '公尺' };
console.log(resolveParams([spec], { height: 80 }));
```

## ParamKind
參數的種類：number、int、range、bool、choice、color、text、prefab、points、terrain（地形檔案）、material（材質檔）。

```ts
const kinds: ParamKind[] = ['number', 'int', 'range', 'bool', 'choice', 'color', 'text', 'prefab', 'points', 'terrain', 'material'];
console.log(kinds.join('、'));
```

## ParamValues
參數值（鍵 → 值）。

```ts
const values: ParamValues = { count: 12, mode: 'random' };
console.log(changedParams(generatorOf('track')!.params, values));
```

## parseProcgenFile
讀生成設定檔（物件或文字）；格式錯誤時丟出錯誤（參數的問題不算，生成時會用預設值）。

```ts
const file = parseProcgenFile('{"format":"hero-procgen","version":1,"generator":"city","seed":"downtown"}');
console.log(file.generator, file.seed, procgenOutput(file, 'downtown'));
try {
  parseProcgenFile({ format: 'hero-procgen', version: 1, generator: 'nope', seed: 1 });
} catch (error) {
  console.log('錯誤：', (error as Error).message);
}
```

## stringifyProcgenFile
生成設定寫成文字：補上生成器的版本，數字陣列寫在同一行（控制點），和程序生成工具存的一樣。

```ts
console.log(stringifyProcgenFile({
  format: 'hero-procgen', version: 1, generator: 'track', seed: 1,
  params: { mode: 'manual', points: [[0, 0], [80, 0], [80, 60], [0, 60]] },
}));
```

## checkProcgenFile
檢查生成設定檔的所有問題（欄位、輸出路徑、參數），沒問題時是空陣列。

```ts
console.log(checkProcgenFile({ format: 'hero-procgen', version: 1, generator: 'dungeon', seed: 1, params: { rooms: 'many' }, output: { prefab: '../x.xml' } }));
```

## procgenOutput
烘焙的輸出位置：沒寫時預製物件是 `prefabs/procgen/<名稱>.xml`、網格在 `procgen/<名稱>/`。

```ts
const file = parseProcgenFile({ format: 'hero-procgen', version: 1, generator: 'track', seed: 1, output: { meshes: 'tracks/oval/' } });
console.log(procgenOutput(file, 'oval'));
```

## PROCGEN_FILE_FORMAT
生成設定檔的 `format`（固定是 "hero-procgen"）。

```ts
console.log(PROCGEN_FILE_FORMAT, PROCGEN_FILE_VERSION);
```

## PROCGEN_FILE_VERSION
生成設定檔目前的版本。

```ts
const file: ProcgenFile = { format: PROCGEN_FILE_FORMAT, version: PROCGEN_FILE_VERSION, generator: 'track', seed: 1 };
console.log(checkProcgenFile(file));
```

## ProcgenFile
生成設定檔（`public/procgen/<名稱>.procgen.json`）：生成器、種子、參數、外觀、固定的東西、輸出位置。

```ts
const file: ProcgenFile = {
  format: 'hero-procgen', version: 1, name: '市中心', generator: 'city', seed: 'downtown',
  params: { size: 300 }, style: { roofColor: '#40464f' }, pins: { 'lot:12': 'park' },
  editor: { favorites: ['downtown', 7], view: '3d' },
};
console.log(stringifyProcgenFile(file));
```

## ProcgenOutput
烘焙的輸出位置（相對於 public）。`scene` 有寫時第一次烘焙建立場景（之後不覆蓋）。

```ts
const output: ProcgenOutput = { prefab: 'prefabs/levels/crypt.xml', meshes: 'levels/crypt/', scene: 'scenes/crypt.xml' };
console.log(procgenOutput({ format: 'hero-procgen', version: 1, generator: 'dungeon', seed: 1, output }, 'crypt'));
```

## ProcgenEditorSettings
程序生成工具自己的設定（收藏的種子、2D／3D），遊戲不用。

```ts
const editor: ProcgenEditorSettings = { favorites: [3, 8, 31], view: '2d' };
console.log(editor);
```

## ProcgenFileIssue
生成設定檔的一個問題：哪個欄位、說明。

```ts
const issues: ProcgenFileIssue[] = checkProcgenFile({ format: 'hero-procgen', version: 2, generator: 'track', seed: 1 });
for (const i of issues) console.log(`${i.path}：${i.message}`);
```

## ProcgenIssue
生成結果的問題（彎太急、房間走不到…）：level 是 error 或 warn，at 是位置（2D 預覽上標出來）。

```ts
const g = generateLayout({ generator: 'track', seed: 1, params: { mode: 'manual', points: [[0, 0], [20, 0], [20, 20], [0, 20]] } });
const issues: ProcgenIssue[] = g.issues;
for (const i of issues) console.log(i.level, i.message, i.at);
```

## ProcgenBuild
生成器 `build` 的結果：實體（幾何寫 `{ mesh: '@鍵' }` 引用 meshes 裡的網格）、網格、資料檔、場景設定。

```ts
const m = new MeshBuilder();
m.box(0, 0.5, 0, 1, 1, 1);
const build: ProcgenBuild = {
  entities: [{ id: 'box', components: { Transform: {}, MeshRenderer: { geometry: { mesh: '@box' }, material: '#88aaff' } } }],
  meshes: { box: m.build() },
  data: { note: { hello: 1 } },
};
console.log(build.entities.length, Object.keys(build.meshes));
```

## GeneratorDef
生成器的定義（`registerGenerator` 用）。內建的 `trackGenerator`、`dungeonGenerator`、`cityGenerator` 也是。

```ts
const def: GeneratorDef = generatorOf('city')!;
const l = def.layout(new Random(1), resolveParams(def.params), {});
console.log(def.label, '範圍', def.bounds(l), def.stats?.(l));
```

## GenerateInput
`generateLayout` 的輸入：生成器、種子、參數、固定的東西。

```ts
const input: GenerateInput = { generator: 'dungeon', seed: 5, params: { rooms: 6 }, pins: { 'room:2': 'shop' } };
console.log(generateLayout(input).issues);
```

## GeneratedLayout
`generateLayout` 的結果：生成器、配置、補上預設值的參數、問題、花的時間。

```ts
const g: GeneratedLayout = generateLayout({ generator: 'city', seed: 1 });
console.log(g.generator.id, g.generator.stats?.(g.layout), `${g.ms.toFixed(1)} 毫秒`);
```

## Draw2DOptions
生成器畫 2D 預覽的設定：一個螢幕像素是幾公尺、滑鼠指著的、選取的、問題。

```ts
const canvas = document.createElement('canvas');
canvas.width = canvas.height = 320;
document.body.append(canvas);
const ctx = canvas.getContext('2d')!;
const g = generateLayout({ generator: 'dungeon', seed: 3, params: { cols: 40, rows: 40 } });
const [x0, z0, x1, z1] = g.generator.bounds(g.layout);
const k = 320 / Math.max(x1 - x0, z1 - z0);
ctx.setTransform(k, 0, 0, k, -x0 * k, -z0 * k);
const options: Draw2DOptions = { pixel: 1 / k, hover: null, selected: null, issues: g.issues };
g.generator.draw2d?.(ctx, g.layout, options);
```

## BakedFile
烘焙出來的一個檔案：路徑（相對於 public）與內容（文字或二進位）。

```ts
const bake = bakeProcgen(parseProcgenFile({ format: 'hero-procgen', version: 1, generator: 'track', seed: 2 }), 'b');
const binaries: BakedFile[] = bake.files.filter((f) => f.data instanceof Uint8Array);
console.log(binaries.map((f) => f.path));
```

## ProcgenReport
烘焙的報告：實體、網格（大約是繪製次數）、三角形、頂點、碰撞體、燈、引用的預製物件、檔案大小、時間。

```ts
const report: ProcgenReport = bakeProcgen(parseProcgenFile({ format: 'hero-procgen', version: 1, generator: 'city', seed: 1 }), 'c').report;
console.log(`${report.meshes} 個網格、${report.triangles} 個三角形、${(report.bytes / 1024).toFixed(0)} KB`);
```

## ProcgenBakeResult
`bakeProcgen` 的結果：預製物件的路徑、檔案、場景設定、問題、報告、生成的配置。

```ts
const r: ProcgenBakeResult = bakeProcgen(parseProcgenFile({ format: 'hero-procgen', version: 1, generator: 'dungeon', seed: 1 }), 'd');
console.log(r.prefab, Object.keys(r.settings), r.issues.length);
```

## ProcgenLevel
執行時生成的關卡：種子、配置、場景、資料、場景設定；不用時 `dispose()` 釋放網格。

```ts
const level: ProcgenLevel = createProcgenLevel(parseProcgenFile({ format: 'hero-procgen', version: 1, generator: 'track', seed: 4 }));
const track = TrackPath.fromJSON(level.data.track);
console.log(`賽道 ${track.length.toFixed(0)} 公尺`);
level.dispose();
```

## ProcgenLevelOptions
`createProcgenLevel` 的設定：種子、覆蓋一部分參數（例如越深的樓層房間越多）。

```ts
const file = parseProcgenFile({ format: 'hero-procgen', version: 1, generator: 'dungeon', seed: 1 });
const floor = 3;
const options: ProcgenLevelOptions = { seed: `run-42/${floor}`, params: { rooms: 6 + floor * 2 } };
const level = createProcgenLevel(file, options);
console.log((level.layout as DungeonLayout).rooms.length, '間房');
level.dispose();
```

## MeshBuilder
組網格：加方塊、圓錐、擠出的多邊形，最後 `build()` 拿網格資料（頂點已經合併、算好法線）。生成器的 `build` 用它。

```ts
spawn.camera(world, { position: [6, 6, 8], target: [0, 1, 0] });
spawn.defaultLights(world);
const m = new MeshBuilder({ colors: true });
m.color = rgb('#8d7f72');
m.extrude([[-2, -2], [2, -2], [2, 2], [-2, 2]], 0, 0.3);
m.color = rgb('#6b8f3c');
m.cone(0, 0.3, 0, 1.2, 3, 8);
m.color = shade(rgb('#c0661f'), 0.8);
m.box(1.4, 0.8, 1.4, 0.6, 1, 0.6, Math.PI / 6);
const data = m.build();
console.log(`${m.vertexCount} 個頂點、${m.triangleCount} 個三角形`);
// 網格資料登記一個名稱，幾何描述寫 { mesh: 名稱 }（或用 encodeMeshFile 存成 .mesh.bin）
registerMeshData('example:tree', data);
spawn.mesh(world, { geometry: { mesh: 'example:tree' }, material: { standard: { vertexColors: true } } });
engine.start();
```

## MeshBuilderOptions
`MeshBuilder` 的設定：要不要輸出頂點顏色、貼圖座標。

```ts
const options: MeshBuilderOptions = { uvs: true };
const m = new MeshBuilder(options);
m.polygon([[0, 0], [4, 0], [4, 4], [0, 4]], 0, 0.5);
console.log(m.build().uvs?.length);
```

貼圖座標用 `'world'`：依位置自動算，1 單位是 1 公尺（水平的面用 x、z，牆用沿著牆的距離與高度）。

```ts
const wall = new MeshBuilder({ uvs: 'world' });
wall.box(0, 1, 0, 4, 2, 0.2);
console.log(Array.from(wall.build().uvs ?? []).slice(0, 8));
```

## rgb
十六進位顏色 → 線性的 [r, g, b]（頂點顏色用；和材質的顏色看起來一樣）。

```ts
console.log(rgb('#ff8000'), rgb('#808080'));
```

## shade
顏色乘上亮度（同一種顏色做出深淺）。

```ts
const wall = rgb('#c2b8a5');
console.log('亮面', shade(wall, 1.1), '暗面', shade(wall, 0.75));
```

## RGB
線性的顏色 [r, g, b]（0～1）。

```ts
const c: RGB = rgb('#9acd32');
console.log(c.map((v) => v.toFixed(3)));
```

## P2
平面上的點 [x, z]。

```ts
const square: P2[] = [[0, 0], [10, 0], [10, 10], [0, 10]];
console.log(signedArea(square));
```

## P3
空間裡的點 [x, y, z]。

```ts
const m = new MeshBuilder();
const a: P3 = [0, 0, 0];
m.tri(a, [0, 0, 1], [1, 0, 0]);
console.log(m.triangleCount);
```

## signedArea
多邊形的有號面積（x 往右、z 往下的畫面上，正的是順時針）：判斷多邊形的方向。

```ts
console.log(signedArea([[0, 0], [10, 0], [10, 10]]), signedArea([[0, 0], [10, 10], [10, 0]]));
```

## TrackPath
賽道的中心線：投影（車子離中心線多遠、跑了多遠）、沿線取點、前方的彎道。賽道生成器烘焙時輸出 `track.json`，遊戲的碰撞和 AI 都用它，畫面與碰撞永遠對齊。

```ts
spawn.camera(world, { position: [0, 120, 90], target: [0, 0, 0] });
const path = TrackPath.fromPoints([[-60, -30], [60, -30], [80, 0], [60, 30], [-60, 30], [-80, 0]], 1.5, { road: 6 });
console.log(`一圈 ${path.length.toFixed(0)} 公尺，最急的彎半徑 ${path.minRadius().toFixed(1)} 公尺`);
let s = 0;
engine.on('update', (t) => {
  s = (s + t.delta * 30) % path.length;
  const p = path.pointAt(s, 3); // 中心線右邊 3 公尺
  render.debug.sphere([p.x, 0.5, p.z], 1, { color: '#ffd166' });
  for (let i = 0; i < path.count; i += 4) render.debug.line([path.px[i], 0, path.pz[i]], [path.px[(i + 4) % path.count], 0, path.pz[(i + 4) % path.count]]);
});
const at = path.project(10, -27);
console.log(`(10, -27) 在第 ${at.s.toFixed(1)} 公尺、離中心線 ${at.lateral.toFixed(2)} 公尺；前方 30 公尺轉 ${path.turnAhead(at.s, 30).toFixed(2)} 弧度`);
engine.start();
```

## loadTrack
下載烘焙的中心線（`procgen/<名稱>/track.json`）。這裡用 Blob 網址代替。

```ts
const data = TrackPath.fromPoints([[0, 0], [100, 0], [100, 60], [0, 60]]).toJSON();
const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
const track = await loadTrack(url);
console.log(track.length.toFixed(0), '公尺，路面半寬', track.road);
```

## TrackPoint
`TrackPath.project` 的結果：沿線距離、離中心線（右正左負）、最近的點、切線。

```ts
const path = TrackPath.fromPoints([[0, 0], [100, 0], [100, 60], [0, 60]]);
const p: TrackPoint = path.project(50, 4);
console.log(p.s.toFixed(1), p.lateral.toFixed(2), [p.tx.toFixed(2), p.tz.toFixed(2)]);
```

## TrackFileData
`track.json` 的內容（`TrackPath.toJSON`）：寬度與中心線的點。

```ts
const data: TrackFileData = TrackPath.fromPoints([[0, 0], [60, 0], [60, 40], [0, 40]]).toJSON();
console.log(data.format, data.px.length, '個點');
```

## TrackWidths
賽道的寬度：路面半寬、路肩、護欄離中心線多遠。

```ts
const widths: TrackWidths = { road: 5, curb: 1, wall: 8 };
console.log(TrackPath.fromPoints([[0, 0], [60, 0], [60, 40], [0, 40]], 1.5, widths).wall);
```

## TrackLayout
賽道生成器的配置：控制點、中心線、每個點的彎道半徑、發車位置、樹。

```ts
const l = generateLayout({ generator: 'track', seed: 1 }).layout as TrackLayout;
console.log(l.control.length, '個控制點；發車位置', l.grid.slice(0, 2), '；', l.trees.length, '棵樹');
```

## trackGenerator
內建的賽道生成器（`generator: 'track'`）：隨機或手動控制點的封閉賽道，路面、路肩、護欄、起跑線、門架、樹。

```ts
console.log(trackGenerator.label, trackGenerator.params.map((p) => p.key).join(', '));
```

## dungeonGenerator
內建的地城生成器（`generator: 'dungeon'`）：房間（隨機散佈或 BSP）、走廊、洞穴、門、上鎖的頭目房、鑰匙、怪物、燈、找路網格。

```ts
spawn.camera(world, { position: [0, 80, 50], target: [0, 0, 0] });
spawn.light(world, { kind: 'hemisphere', intensity: 1.5 });
const level = createProcgenLevel(parseProcgenFile({ format: 'hero-procgen', version: 1, generator: dungeonGenerator.id, seed: 9, params: { method: 'bsp' } }));
spawnSceneFile(world, level.scene);
console.log(dungeonGenerator.stats?.(level.layout as DungeonLayout));
engine.start();
```

## DungeonLayout
地城的配置：格子、房間、連線、門、擺放的東西、起點與頭目房。

```ts
const l = generateLayout({ generator: 'dungeon', seed: 2 }).layout as DungeonLayout;
console.log(`${l.cols}×${l.rows} 格，${l.rooms.length} 間房，${l.doors.length} 扇門；起點 ${l.start}、頭目 ${l.boss}`);
```

## DungeonRoom
地城的一間房：位置、大小、角色、離起點幾間房。

```ts
const l = generateLayout({ generator: 'dungeon', seed: 2 }).layout as DungeonLayout;
const deepest: DungeonRoom = l.rooms.reduce((a, b) => (b.depth > a.depth ? b : a));
console.log(`最深的房間 ${deepest.id}（${DUNGEON_ROLE_NAMES[deepest.role]}），離起點 ${deepest.depth} 間`);
```

## DungeonDoor
門：位置（格子）、寬度、方向、通往哪間房、有沒有上鎖。

```ts
const l = generateLayout({ generator: 'dungeon', seed: 2 }).layout as DungeonLayout;
const locked: DungeonDoor | undefined = l.doors.find((d) => d.locked);
console.log('上鎖的門', locked);
```

## DungeonItem
擺放的東西：起點、出口、燈、怪物、寶箱、鑰匙（世界座標）。

```ts
const l = generateLayout({ generator: 'dungeon', seed: 2 }).layout as DungeonLayout;
const enemies: DungeonItem[] = l.items.filter((i) => i.kind === 'enemy');
console.log(enemies.length, '隻怪物', enemies.slice(0, 3));
```

## DungeonCell
格子的種類：solid 牆裡、room 房間、corridor 走廊、cave 洞穴。

```ts
const l = generateLayout({ generator: 'dungeon', seed: 2, params: { caves: 0.4 } }).layout as DungeonLayout;
const count = (kind: number) => l.cells.filter((c) => c === kind).length;
console.log('房間', count(DungeonCell.room), '走廊', count(DungeonCell.corridor), '洞穴', count(DungeonCell.cave));
```

## DUNGEON_ROLE_NAMES
房間角色的中文名稱。

```ts
for (const [role, name] of Object.entries(DUNGEON_ROLE_NAMES)) console.log(role, name);
```

## RoomRole
房間的角色：start 起點、boss 頭目、treasure 寶物（死路）、shop 商店、normal 一般。`pins` 寫 `{ "room:3": "shop" }` 固定某間房的角色。

```ts
const role: RoomRole = 'shop';
const g = generateLayout({ generator: 'dungeon', seed: 2, pins: { 'room:3': role } });
console.log((g.layout as DungeonLayout).rooms[3]?.role);
```

## cityGenerator
內建的城市街道生成器（`generator: 'city'`）：歪斜的棋盤道路、小路、人行道、地塊、建築（越靠近市中心越高）、公園、廣場、路燈、斑馬線、道路圖。

```ts
spawn.camera(world, { position: [120, 140, 180], target: [0, 0, 0] });
spawn.defaultLights(world, { shadows: true });
const level = createProcgenLevel(parseProcgenFile({ format: 'hero-procgen', version: 1, generator: cityGenerator.id, seed: 1, params: { size: 260 } }));
spawnSceneFile(world, level.scene);
console.log(cityGenerator.stats?.(level.layout as CityLayout));
engine.start();
```

## CityLayout
城市的配置：道路圖、街區、地塊、路燈、樹、市中心。

```ts
const l = generateLayout({ generator: 'city', seed: 1 }).layout as CityLayout;
console.log(`${l.roads.nodes.length} 個路口、${l.lots.length} 塊地、${l.lights.length} 盞路燈，市中心`, l.center);
```

## CityLot
一塊地：多邊形、用途、建築的底面與高度、有沒有臨路。

```ts
const l = generateLayout({ generator: 'city', seed: 1 }).layout as CityLayout;
const tallest: CityLot = l.lots.filter((lot) => lot.kind === 'building').reduce((a, b) => ((b.height ?? 0) > (a.height ?? 0) ? b : a));
console.log(`最高的建築 ${tallest.height?.toFixed(1)} 公尺、${tallest.floors} 層`);
```

## LotKind
地塊的用途：building、park、plaza。`pins` 寫 `{ "lot:12": "park" }` 固定。

```ts
const kind: LotKind = 'park';
const g = generateLayout({ generator: 'city', seed: 1, pins: { 'lot:12': kind } });
console.log((g.layout as CityLayout).lots[12]?.kind);
```

## RoadGraph
道路圖：路口與路段，`route` 找最短的路線（車子、行人沿著道路走）。城市烘焙時輸出 `roads.json`。

```ts
spawn.camera(world, { position: [0, 300, 120], target: [0, 0, 0] });
const l = generateLayout({ generator: 'city', seed: 1, params: { size: 300 } }).layout as CityLayout;
const roads = new RoadGraph(l.roads);
const route = roads.route(-140, -140, 140, 140)!;
console.log('路線經過', route.length, '個點；路口 0 的鄰居', roads.neighbors(0));
engine.on('update', () => {
  for (const [a, b] of roads.edges) render.debug.line([...roads.nodes[a], 0].map((v, i) => [roads.nodes[a][0], 0, roads.nodes[a][1]][i]) as [number, number, number], [roads.nodes[b][0], 0, roads.nodes[b][1]], { color: '#555' });
  for (let i = 1; i < route.length; i++) render.debug.line([route[i - 1][0], 1, route[i - 1][1]], [route[i][0], 1, route[i][1]], { color: '#ffd166' });
});
engine.start();
```

## loadRoadGraph
下載烘焙的道路圖（`procgen/<名稱>/roads.json`）。這裡用 Blob 網址代替。

```ts
const l = generateLayout({ generator: 'city', seed: 1 }).layout as CityLayout;
const url = URL.createObjectURL(new Blob([JSON.stringify(l.roads)], { type: 'application/json' }));
const roads = await loadRoadGraph(url);
console.log(roads.nodes.length, '個路口；離 (0, 0) 最近的是', roads.nearestNode(0, 0));
```

## RoadGraphData
`roads.json` 的內容：路口 [x, z]、路段 [a, b, 寬度, 種類]。

```ts
const data: RoadGraphData = { format: 'hero-roads', version: 1, nodes: [[0, 0], [50, 0], [50, 50]], edges: [[0, 1, 12, 0], [1, 2, 7, 1]] };
console.log(new RoadGraph(data).route(0, 0, 50, 50));
```

## insetPolygon
多邊形往內縮（人行道、地塊的退縮）；每個邊可以縮不同的距離。縮到沒有面積時是 null。

```ts
const block: P2[] = [[0, 0], [40, 0], [40, 30], [0, 30]];
console.log(insetPolygon(block, 3), insetPolygon(block, [3, 0, 3, 0]), insetPolygon(block, 20));
```

## styleMaterial
生成器的 `build` 用：style 選了材質檔時回傳 `{ material: 網址 }`，沒選時用自己的材質。烘焙結果只記網址，之後改材質檔不用重新烘焙。

```ts
const own = { standard: { color: '#8a7d70' } };
console.log(styleMaterial('', own), styleMaterial('materials/brick.material.json', own));
```

## terrainParam
生成設定指定的地形檔案（第一個 `terrain` 參數的值；沒有時 null）。呼叫的人要先載入這個地形，用 `ground` 傳給生成器。

```ts
const specs = generatorOf('track')!.params;
console.log(terrainParam(specs, resolveParams(specs, { terrain: 'terrain/hills.terrain.json' })));
console.log(terrainParam(specs, resolveParams(specs, {})));
```

## ProcgenGround
地面的高度（地形座標：地形的中心是 0）。遊戲、編輯器通常用 `groundFromHeights(地形.heights, 路徑)` 做出來；這裡用一個函式當作起伏的地形。

```ts
const ground: ProcgenGround = { height: (x, z) => 10 + 6 * Math.sin(x / 40) + 4 * Math.cos(z / 30), size: [600, 600], src: 'terrain/hills.terrain.json' };
const g = generateLayout({ generator: 'track', seed: 1, params: { terrain: 'terrain/hills.terrain.json', elevation: 'follow' }, ground });
console.log(g.generator.stats?.(g.layout));
```

## groundFromHeights
從高度圖（地形的 `Heightmap`，有 `sample`、`sizeX`、`sizeZ`）做出 `ProcgenGround`。

```ts
// 和 Heightmap 一樣形狀的物件（遊戲裡是 (await loadTerrain('terrain/hills.terrain.json')).heights）
const heights = { sizeX: 400, sizeZ: 400, sample: (x: number, z: number) => 5 + x * 0.02 };
const ground = groundFromHeights(heights, 'terrain/hills.terrain.json');
console.log(ground.size, ground.src, ground.height(100, 0));
```

## ProcgenContext
生成時的環境：呼叫的人準備好的資料（目前是地面的高度）。自訂的生成器在 `layout`、`build` 的最後一個參數拿到它。

```ts
const context: ProcgenContext = { ground: { height: () => 3, size: [100, 100] } };
console.log('有地形', !!context.ground, '高度', context.ground?.height(0, 0));
```

## contextOf
從 `generateLayout` 的輸入做出 `ProcgenContext`（有 `ground` 才放進去）。

```ts
console.log(contextOf({}), contextOf({ ground: { height: () => 0, size: [10, 10] } }).ground?.size);
```

## GroundEdit
生成器要求的整平：沿著一條線（賽道的中心線）把地面壓到目標高度 `py`，`flat` 公尺內完全壓平，再往外 `falloff` 公尺漸變回原本的地面；`offset` 是地形實體的位置。

```ts
const edit: GroundEdit = {
  src: 'terrain/hills.terrain.json', offset: [0, -12, 0],
  px: [-50, 50], pz: [0, 0], py: [0, 0], closed: false,
  flat: 12, falloff: 30, clear: 14,
};
console.log('離線 20 公尺的權重', groundWeight(20, edit.flat, edit.falloff).toFixed(2));
```

## GroundGrid
高度圖的形狀（地形的 `Heightmap`）：第 c 行在 x = -sizeX/2 + c × sizeX/(cols-1)。

```ts
const grid: GroundGrid = { cols: 3, rows: 3, sizeX: 20, sizeZ: 20, data: new Float32Array(9).fill(5) };
console.log(grid.data.length, '個格點，間距', grid.sizeX / (grid.cols - 1), '公尺');
```

## GroundHeights
查得到高度的高度圖（地形的 `Heightmap`）：`groundFromHeights` 的輸入。

```ts
const heights: GroundHeights = { sizeX: 100, sizeZ: 100, sample: (x, z) => Math.hypot(x, z) * 0.1 };
console.log(groundFromHeights(heights).height(30, 40));
```

## GroundChannels
通道圖的形狀（地形的 `ChannelMap`，例如植被密度）：每個像素 RGBA 四個 0～255 的值。

```ts
const map: GroundChannels = { width: 2, height: 2, sizeX: 10, sizeZ: 10, data: new Uint8Array(16).fill(255) };
console.log(map.data.length / 4, '個像素');
```

## groundWeight
整平的權重：離線 d 公尺的地方壓平多少（1 完全壓平，0 原本的地面），漸變用 smoothstep。

```ts
for (const d of [0, 10, 15, 20, 25, 30]) console.log(d, '公尺', groundWeight(d, 10, 20).toFixed(2));
```

## groundField
每個格點離線最近的距離與那裡的目標高度（只算線附近的格點，很快）。`applyGroundEdit`、`clearGroundEdit` 用它。

```ts
const edit: GroundEdit = { src: '', offset: [0, 0, 0], px: [-10, 10], pz: [0, 0], py: [2, 4], closed: false, flat: 2, falloff: 4, clear: 3 };
const { dist, y } = groundField(5, 5, 20, 20, edit, 8);
console.log('中間那一列的距離', Array.from(dist.slice(10, 15)), '目標高度', Array.from(y.slice(10, 15)));
```

## applyGroundEdit
套用整平：直接改高度圖（地形自己的高度）。執行時生成的賽道配合地形時，用它讓地形讓路。

```ts
const grid = { cols: 41, rows: 41, sizeX: 40, sizeZ: 40, data: new Float32Array(41 * 41).fill(8) };
const edit: GroundEdit = { src: '', offset: [0, 0, 0], px: [-15, 15], pz: [0, 0], py: [1, 1], closed: false, flat: 3, falloff: 6, clear: 4 };
console.log('改了', applyGroundEdit(grid, edit), '個格點');
const at = (x: number, z: number) => grid.data[(z + 20) * 41 + (x + 20)].toFixed(2);
console.log('線上', at(0, 0), '漸變中間', at(0, 6), '遠處', at(0, 15));
```

## clearGroundEdit
清掉線附近的植被：植被密度圖在 `clear` 公尺內的像素四個通道都變成 0。

```ts
const map = { width: 21, height: 21, sizeX: 40, sizeZ: 40, data: new Uint8Array(21 * 21 * 4).fill(200) };
const edit: GroundEdit = { src: '', offset: [0, 0, 0], px: [-15, 15], pz: [0, 0], py: [0, 0], closed: false, flat: 3, falloff: 6, clear: 4 };
console.log('清掉', clearGroundEdit(map, edit), '個像素');
```

## groundEditDistance
某一點（生成器的座標）離整平的線多遠：一棵一棵擺的植被、道具要不要拿掉。

```ts
const edit: GroundEdit = { src: '', offset: [0, 0, 0], px: [0, 100], pz: [0, 0], py: [0, 0], closed: false, flat: 12, falloff: 30, clear: 14 };
console.log(groundEditDistance(edit, 50, 8), groundEditDistance(edit, 120, 0));
```

## ProcgenBakeOptions
`bakeProcgen` 的設定：生成設定有 `terrain` 參數時，給載入好的地面高度。

```ts
const ground: ProcgenGround = { height: (x) => 4 + x * 0.01, size: [800, 800], src: 'terrain/hills.terrain.json' };
const options: ProcgenBakeOptions = { ground };
const file = parseProcgenFile({ format: 'hero-procgen', version: 1, generator: 'track', seed: 1, params: { terrain: 'terrain/hills.terrain.json' } });
const result = bakeProcgen(file, 'hills', options);
console.log('讓路後的地形寫到', result.groundOut, '地形的位置', result.ground?.offset);
```

## PROCGEN_TERRAIN_NAME
讓路後的地形寫在網格資料夾的這個檔名（`procgen/<名稱>/terrain.terrain.json`，旁邊是它的圖）。

```ts
console.log(`procgen/hills/${PROCGEN_TERRAIN_NAME}`);
```
