# @engine/postfx 的範例

## PostProcessingPlugin
後製外掛（`postfx`）：光暈、環境光遮蔽、景深、底片顆粒、暗角、調色、反鋸齒。直接改 `postfx.settings`，下一幀生效。用 lil-gui 調整。

```ts
import GUI from 'lil-gui';

spawn.camera(world, { position: [0, 2, 6], target: [0, 0.5, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { plane: 10 }, material: '#555555', rotation: [-Math.PI / 2, 0, 0] });
for (let i = 0; i < 5; i++)
  spawn.mesh(world, { geometry: { sphere: 0.4 }, material: { standard: { color: '#222', emissive: `hsl(${i * 60}, 90%, 55%)`, emissiveIntensity: 3 } }, position: [i * 1.2 - 2.4, 0.4, 0] });
const s = postfx.settings;
s.toneMapping = 'aces';
s.bloom.enabled = true;
const gui = new GUI();
gui.add(s, 'toneMapping', ['none', 'linear', 'reinhard', 'cineon', 'aces', 'agx', 'neutral']).name('色調映射');
gui.add(s, 'exposure', 0.2, 3, 0.05).name('曝光');
const b = gui.addFolder('光暈');
b.add(s.bloom, 'enabled').name('開啟');
b.add(s.bloom, 'strength', 0, 3, 0.05).name('強度');
b.add(s.bloom, 'threshold', 0, 1, 0.01).name('門檻');
const v = gui.addFolder('暗角');
v.add(s.vignette, 'enabled').name('開啟');
v.add(s.vignette, 'darkness', 0, 2, 0.05).name('暗度');
const f = gui.addFolder('底片顆粒');
f.add(s.film, 'enabled').name('開啟');
f.add(s.film, 'grayscale').name('黑白');
engine.timers.after(0.5, () => console.log('效果清單：', postfx.passNames.join(' → ')));
engine.start();
```

切換畫面風格：`postfx.apply` 套用後製編輯器做的預設檔（`public/postfx/名稱.postfx.json`），`duration` 秒內慢慢漸變過去。這裡用暫時的網址代替檔案；點畫面在白天、夜晚之間切換。`prewarmPresets` 先編譯會用到的效果組合，第一次切換也不會頓一下。

```ts
spawn.camera(world, { position: [0, 1.5, 5], target: [0, 0.5, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { plane: 12 }, material: '#777777', rotation: [-Math.PI / 2, 0, 0] });
for (let i = 0; i < 4; i++)
  spawn.mesh(world, { geometry: { box: 0.8 }, material: `hsl(${i * 80}, 70%, 55%)`, position: [i * 1.4 - 2.1, 0.4, 0] });
const file = (settings: object) =>
  URL.createObjectURL(new Blob([JSON.stringify({ format: 'hero-postfx', version: 1, settings })], { type: 'application/json' }));
const day = file({ color: { enabled: true, saturation: 1.15, tint: '#fff4e0' } });
const night = file({
  exposure: 0.6,
  vignette: { enabled: true, darkness: 1.4 },
  color: { enabled: true, saturation: 0.4, temperature: -0.5, lift: [0, 0.01, 0.04] },
});
await postfx.prewarmPresets([day, night]);
await postfx.apply(day);
let isDay = true;
addEventListener('pointerdown', async () => {
  isDay = !isDay;
  await postfx.apply(isDay ? day : night, { duration: 1.5 });
  console.log('換好了：', isDay ? '白天' : '夜晚');
});
console.log('點畫面切換白天／夜晚');
engine.start();
```

## ColorGradeEffect
內建的調色加暗角（合併成一次全螢幕繪製），是 ShaderLibrary 的全螢幕效果（名稱 `postfx.colorGrade`）：開啟 `settings.color` 或 `settings.vignette` 時由後製註冊、建立。可以讀它的定義，也可以用 `shaders.update` 在執行中修改（`color` 函式，TSL）。

```ts
spawn.camera(world, { position: [0, 1.5, 4], target: [0, 0.5, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { torusKnot: [0.7, 0.25] }, material: '#4cc9f0', position: [0, 0.8, 0] });
postfx.settings.color.enabled = true;
postfx.settings.color.saturation = 1.4;
postfx.settings.vignette.enabled = true;
console.log('效果名稱：', ColorGradeEffect.name, '，uniform：', Object.keys(ColorGradeEffect.uniforms ?? {}).join('、'));
// 管線建立後（下一幀）就註冊好了：把暗角改成藍色調
engine.timers.after(0.5, () => {
  console.log('已註冊：', shaders.has(ColorGradeEffect.name));
  const original = ColorGradeEffect.color;
  shaders.update(ColorGradeEffect.name, {
    color: (c: EffectContext) => {
      const graded = original(c);
      const d = c.uv.sub(0.5);
      return tsl.vec4(tsl.mix(graded.rgb, tsl.vec3(0.1, 0.2, 0.6), d.dot(d)), graded.a);
    },
  });
});
engine.start();
```

## create
`create.postFxSettings`：預設的後製設定（全部效果關閉）。可以用來「恢復預設」。

```ts
const defaults = create.postFxSettings();
console.log('預設的光暈：', defaults.bloom, '，反鋸齒：', defaults.antialias);
postfx.settings.bloom.strength = 3;
Object.assign(postfx.settings.bloom, defaults.bloom); // 恢復預設
console.log('恢復後：', postfx.settings.bloom.strength);
```

## PostFxKey
系統裡用 `world.requireResource(PostFxKey)` 取得後製外掛。

```ts
const fx = world.requireResource(PostFxKey);
console.log('和 postfx 同一個：', fx === postfx, '，色調映射：', fx.settings.toneMapping);
```

## PostFxSettings
後製設定的所有欄位。這裡用景深對焦在移動的球上（`dof.focusOn`）、加上調色。

```ts
import GUI from 'lil-gui';

spawn.camera(world, { position: [0, 1.5, 6], target: [0, 0.5, 0] });
spawn.defaultLights(world);
for (let i = 0; i < 6; i++) spawn.mesh(world, { geometry: { box: 0.6 }, material: '#9acd32', position: [i - 2.5, 0.3, -i * 1.5 + 2] });
const ball = spawn.mesh(world, { geometry: { sphere: 0.3 }, material: '#ff6b6b', position: [0, 0.5, 0] });
const s: PostFxSettings = postfx.settings;
s.dof.enabled = true;
s.dof.focusOn = ball;
s.dof.aperture = 0.02;
s.color.enabled = true;
engine.on('update', (t) => (world.require(ball, Transform).position.z = Math.sin(t.elapsed * 0.7) * 4 - 1));
const gui = new GUI();
gui.add(s.dof, 'enabled').name('景深');
gui.add(s.dof, 'aperture', 0, 0.05, 0.001).name('光圈');
gui.add(s.color, 'saturation', 0, 2, 0.05).name('飽和度');
gui.add(s.color, 'contrast', 0.5, 1.5, 0.05).name('對比');
gui.addColor(s.color, 'tint').name('色調');
engine.start();
```

## AntialiasMode
反鋸齒方式：`auto` 依螢幕自動選、`msaa`、`fxaa`、`smaa`、`none`。

```ts
const modes: AntialiasMode[] = ['auto', 'fxaa', 'smaa', 'none'];
spawn.camera(world, { position: [0, 1, 3], target: [0, 0, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { torusKnot: [0.6, 0.15] }, material: '#ffffff' });
let i = 0;
addEventListener('pointerdown', () => {
  postfx.settings.antialias = modes[++i % modes.length];
  setTimeout(() => console.log('設定', postfx.settings.antialias, '→ 實際', postfx.resolvedAntialias), 100);
});
console.log('點畫面切換反鋸齒；目前實際使用：', postfx.resolvedAntialias);
engine.start();
```

## PassStage
自訂效果放在哪個階段：`scene` 在色調映射前（線性顏色），`display` 在之後（最終顏色）。這裡在 display 加一個掃描線效果（`PostFxPass`：`apply` 拿到前一個效果的顏色節點，回傳新的顏色）。

```ts
const { sin, vec4, screenUV, time } = tsl;
spawn.camera(world, { position: [0, 1, 3], target: [0, 0, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { torusKnot: [0.6, 0.2] }, material: '#ffa94f' });
const scanlines: PostFxPass = {
  enabled: true,
  apply: (input) => vec4(input.rgb.mul(sin(screenUV.y.mul(600).add(time.mul(5))).mul(0.2).add(0.8)), input.a),
};
const stage: PassStage = 'display';
postfx.addPass(scanlines, stage);
engine.timers.after(0.3, () => console.log('效果清單：', postfx.passNames));
engine.start();
```

## ToneMappingName
色調映射：把很亮的顏色壓回螢幕能顯示的範圍。點畫面切換，看高亮的地方怎麼變。

```ts
spawn.camera(world, { position: [0, 1, 4], target: [0, 0, 0] });
spawn.light(world, { kind: 'point', intensity: 60, position: [1, 2, 2] });
spawn.mesh(world, { geometry: { sphere: 0.8 }, material: '#ffcc88' });
const names: ToneMappingName[] = ['none', 'linear', 'reinhard', 'cineon', 'aces', 'agx', 'neutral'];
let i = 0;
addEventListener('pointerdown', () => {
  postfx.settings.toneMapping = names[++i % names.length];
  console.log('色調映射：', postfx.settings.toneMapping);
});
console.log('點畫面切換');
engine.start();
```

## PostFxEffect
`postfx.settings.effects` 的一項：效果名稱（`shaders.defineEffect` 註冊的、內建的 `EffectPresets`），或 `{ graph: '節點圖檔' }`（著色器編輯器做的全螢幕效果，自動載入）。物件寫法可以加 `uniforms`（每幀寫入）、`stage`、`enabled`。載入完成後自動加進後製，點畫面切換。

```ts
spawn.camera(world, { position: [0, 1.5, 4], target: [0, 0.5, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { torusKnot: [0.7, 0.25] }, material: '#ffb347', position: [0, 0.8, 0] });
const crt: PostFxEffect = { graph: 'shaders/crt.shader.json' };
const lists: PostFxEffect[][] = [[crt], ['pixelate'], [{ name: 'chromaticAberration', uniforms: { amount: 0.01 } }, crt], []];
let i = 0;
postfx.settings.effects = lists[0];
addEventListener('pointerdown', () => {
  postfx.settings.effects = lists[++i % lists.length];
  console.log('effects：', JSON.stringify(postfx.settings.effects));
});
engine.timers.after(1, () => console.log('效果清單：', postfx.passNames.join(' → ')));
engine.start();
```

## PostFxPresetFile
後製預設檔的內容（`.postfx.json`）：`settings` 只寫要改的欄位；`base` 決定沒寫的欄位回到預設值（`defaults`）還是沿用目前的值（`current`）。也可以直接把物件交給 `postfx.apply`。

```ts
spawn.camera(world, { position: [0, 1, 3], target: [0, 0, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { torusKnot: [0.6, 0.2] }, material: '#4cc9f0' });
const mono: PostFxPresetFile = {
  format: 'hero-postfx',
  version: 1,
  name: '黑白',
  settings: { color: { enabled: true, saturation: 0, contrast: 1.2 }, vignette: { enabled: true } },
};
await postfx.apply(mono, { duration: 1 });
console.log('目前的飽和度：', postfx.settings.color.saturation);
engine.start();
```

## PostFxPresetEnvironment
外觀預設檔的光線（`environment` 欄位）：寫了時套用預設檔也換真實光影（天空、太陽、霧、曝光），和後製用同樣的秒數漸變；`false` 關掉真實光影；沒寫時不改光線。3D 場景編輯器的「☀ 光線」可以把目前的光線存進預設檔。

```ts
spawn.camera(world, { position: [0, 2, 6], target: [0, 1, 0] });
spawn.mesh(world, { geometry: { torusKnot: [0.8, 0.25] }, material: '#e0e0e0', position: [0, 1.2, 0] });
const dusk: PostFxPresetEnvironment = { hour: 17.6, haze: 5, exposure: 0.7 };
const look: PostFxPresetFile = {
  format: 'hero-postfx',
  version: 1,
  name: '黃昏',
  settings: { bloom: { enabled: true, strength: 0.4 }, color: { enabled: true, saturation: 1.1 } },
  environment: dusk,
};
engine.start();
await postfx.apply({ format: 'hero-postfx', version: 1, settings: {}, environment: { hour: 12 } });
await postfx.apply(look, { duration: 4 }); // 太陽在 4 秒內落到黃昏的位置
```

## PostFxPresetBase
`defaults`：沒寫的欄位回到預設值（一般的風格）；`current`：只改寫在檔案裡的欄位（疊加用的小預設，例如受傷時畫面變紅，不會關掉原本的光暈）。點畫面受傷一下。

```ts
spawn.camera(world, { position: [0, 1, 3], target: [0, 0, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { sphere: 0.7 }, material: { standard: { color: '#222', emissive: '#ffd166', emissiveIntensity: 3 } } });
postfx.settings.bloom.enabled = true;
const base: PostFxPresetBase = 'current';
const hurt: PostFxPresetFile = { format: 'hero-postfx', version: 1, base, settings: { color: { enabled: true, tint: '#ff6b6b' } } };
const healed: PostFxPresetFile = { ...hurt, settings: { color: { tint: '#ffffff' } } };
addEventListener('pointerdown', async () => {
  await postfx.apply(hurt, { duration: 0.1 });
  await postfx.apply(healed, { duration: 0.6 });
  console.log('光暈還開著：', postfx.settings.bloom.enabled);
});
console.log('點畫面');
engine.start();
```

## PostFxPresetSettings
預設檔裡 `settings` 的型別：和 `postfx.settings` 一樣的欄位，但全部可以省略（只寫要改的）。

```ts
const warm: PostFxPresetSettings = { color: { enabled: true, temperature: 0.4 } };
const cool: PostFxPresetSettings = { color: { enabled: true, temperature: -0.4 }, exposure: 0.9 };
spawn.camera(world, { position: [0, 1, 3], target: [0, 0, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { box: 1 }, material: '#dddddd' });
let i = 0;
addEventListener('pointerdown', () => void postfx.apply(++i % 2 ? warm : cool, { duration: 0.5 }));
console.log('點畫面切換冷暖');
engine.start();
```

## parsePostFxFile
讀預設檔的文字（JSON），檢查格式；不對時丟出錯誤，訊息會列出所有問題。

```ts
const file = parsePostFxFile('{"format":"hero-postfx","version":1,"settings":{"exposure":1.2}}');
console.log('曝光：', file.settings.exposure);
try {
  parsePostFxFile('{"format":"hero-postfx","version":1,"settings":{"exposure":"亮"}}');
} catch (error) {
  console.log('錯誤：', (error as Error).message);
}
```

## stringifyPostFxFile
預設檔寫成文字：欄位順序固定、數字陣列寫在同一行，和後製編輯器存的檔案一樣（版本控制的差異比較乾淨）。

```ts
const text = stringifyPostFxFile({
  format: 'hero-postfx',
  version: 1,
  name: '夜晚',
  settings: { exposure: 0.6, color: { enabled: true, lift: [0, 0.01, 0.04] } },
});
console.log(text);
```

## checkPostFxFile
檢查預設檔（已經是物件時），回傳所有問題（沒有問題時是空陣列）。

```ts
const problems = checkPostFxFile({ format: 'hero-postfx', version: 1, settings: { bloom: { strength: '很亮' }, toneMapping: 'film' } });
console.log(problems.length ? problems.join('\n') : '沒有問題');
```

## loadPostFxPreset
下載預設檔（同一個檔案只下載一次，之後用快取；開發時存檔後自動重新下載）。通常不用自己呼叫：`postfx.apply('postfx/名稱.postfx.json')` 會載入。

```ts
const url = URL.createObjectURL(
  new Blob([JSON.stringify({ format: 'hero-postfx', version: 1, name: '電影', settings: { film: { enabled: true } } })]),
);
const file = await loadPostFxPreset(url);
console.log('名稱：', file.name, '，設定：', JSON.stringify(file.settings));
console.log('第二次是同一個：', (await loadPostFxPreset(url)) === file);
```

## PostFxVolume
後製範圍：攝影機進到範圍裡時套用一個預設檔（水下、洞穴、毒氣區），邊緣 `blend` 公尺內慢慢漸變。這裡攝影機前後移動，穿過一個藍綠色的方塊範圍。

```ts
const cam = spawn.camera(world, { position: [0, 1.5, 8], target: [0, 1, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { plane: 20 }, material: '#c2a878', rotation: [-Math.PI / 2, 0, 0] });
for (let i = 0; i < 5; i++) spawn.mesh(world, { geometry: { box: 0.6 }, material: '#ff8c42', position: [i - 2, 0.3, -3] });
const water = URL.createObjectURL(
  new Blob([JSON.stringify({ format: 'hero-postfx', version: 1, settings: { color: { enabled: true, tint: '#4fb3bf', saturation: 0.6 }, dof: { enabled: true, focus: 2, aperture: 0.01 } } })]),
);
const zone = spawn.entity(world, { position: [0, 1, 0], name: '水下' });
world.add(zone, PostFxVolume, { preset: water, shape: 'box', size: { x: 6, y: 4, z: 6 }, blend: 1.5 });
engine.on('update', (t) => (world.require(cam, Transform).position.z = Math.cos(t.elapsed * 0.4) * 8));
engine.start();
```

## PostFxVolumeData
後製範圍的欄位：`preset`、`shape`（`box`／`sphere`／`global`）、`size`、`radius`、`blend`、`priority`（重疊時大的蓋在上面）、`weight`（最多套用多少）、`enabled`。

```ts
const cam = spawn.camera(world, { position: [0, 1.5, 6], target: [0, 1, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { sphere: 1 }, material: '#9acd32', position: [0, 1, 0] });
const gray = URL.createObjectURL(new Blob([JSON.stringify({ format: 'hero-postfx', version: 1, settings: { color: { enabled: true, saturation: 0 } } })]));
const data: Partial<PostFxVolumeData> = { preset: gray, shape: 'sphere', radius: 3, blend: 2, weight: 0.8 };
world.add(spawn.entity(world, { position: [0, 1, 0] }), PostFxVolume, data);
engine.on('update', (t) => (world.require(cam, Transform).position.x = Math.sin(t.elapsed * 0.5) * 7));
engine.start();
```

## PostFxVolumeShape
範圍的形狀：`box`（方塊，`size` 是長寬高）、`sphere`（球，`radius`）、`global`（整個場景，常搭配 `priority`、`weight` 做全場景的疊加）。

```ts
const shapes: PostFxVolumeShape[] = ['box', 'sphere', 'global'];
spawn.camera(world, { position: [0, 1.5, 5], target: [0, 0.5, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { torusKnot: [0.6, 0.2] }, material: '#ffa94f', position: [0, 0.8, 0] });
const sepia = URL.createObjectURL(new Blob([JSON.stringify({ format: 'hero-postfx', version: 1, settings: { color: { enabled: true, saturation: 0.2, tint: '#e8c79a' } } })]));
const zone = spawn.entity(world, { position: [0, 0, 0] });
world.add(zone, PostFxVolume, { preset: sepia, shape: 'global', weight: 0.7 });
console.log('形狀：', shapes.join('、'), '；這裡用 global（整個場景都套用 70%）');
engine.start();
```

## RGBTriple
三個數字（紅、綠、藍）：調色的陰影（`lift`，加上去）、中間調（`gamma`）、亮部（`gain`，乘上去）。

```ts
spawn.camera(world, { position: [0, 1, 3], target: [0, 0.3, 0] });
spawn.defaultLights(world);
for (let i = 0; i < 6; i++) spawn.mesh(world, { geometry: { box: 0.4 }, material: `hsl(0, 0%, ${10 + i * 16}%)`, position: [i * 0.5 - 1.25, 0.2, 0] });
const shadows: RGBTriple = [0, 0.02, 0.06]; // 暗部偏藍
const highlights: RGBTriple = [1.08, 1.02, 0.92]; // 亮部偏暖
Object.assign(postfx.settings.color, { enabled: true, lift: shadows, gain: highlights });
engine.start();
```

## LutData
LUT（色彩查找表）的資料：`size`（每一邊幾格，常見 32）、`data`（RGB 浮點數，紅色變化最快）。`postfx.setLut(名稱, 資料)` 交給後製，`settings.lut.src` 用同一個名稱。這裡自己算一個「反相」的 LUT。

```ts
spawn.camera(world, { position: [0, 1, 3], target: [0, 0, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { torusKnot: [0.6, 0.2] }, material: '#4cc9f0' });
const size = 16;
const data = new Float32Array(size * size * size * 3);
for (let b = 0, i = 0; b < size; b++)
  for (let g = 0; g < size; g++)
    for (let r = 0; r < size; r++, i += 3) data.set([1 - r / (size - 1), 1 - g / (size - 1), 1 - b / (size - 1)], i);
const invert: LutData = { size, data };
postfx.setLut('invert', invert);
Object.assign(postfx.settings.lut, { enabled: true, src: 'invert', intensity: 0.5 });
engine.start();
```

## parseCube
讀 `.cube` 檔（Photoshop、DaVinci Resolve、Premiere 匯出的 LUT）。後製編輯器也能直接匯入 `.cube`，存成 `public/postfx/luts/` 的 PNG。

```ts
const cube = `TITLE "warm"
LUT_3D_SIZE 2
0 0 0
1 0.1 0
0 0.9 0
1 1 0
0 0 0.8
1 0.1 0.8
0 0.9 0.8
1 1 0.8`;
const lut = parseCube(cube);
console.log('大小：', lut.size, '，格數：', lut.data.length / 3);
spawn.camera(world, { position: [0, 1, 3], target: [0, 0, 0] });
spawn.defaultLights(world);
spawn.mesh(world, { geometry: { sphere: 0.8 }, material: '#cccccc' });
postfx.setLut('warm', lut);
Object.assign(postfx.settings.lut, { enabled: true, src: 'warm' });
engine.start();
```

## loadLut
下載 LUT：`.cube`，或 PNG 條（後製編輯器存的 `*.lut.png`：32 張 32×32 的切片橫排，1024×32）。通常不用自己呼叫：設定 `settings.lut.src` 時後製會載入。

```ts
// 畫一張 4×4×4 的 PNG 條（16×4）：每格的顏色就是它的座標（不改變顏色的 LUT）
const canvas = new OffscreenCanvas(16, 4);
const ctx = canvas.getContext('2d')!;
for (let b = 0; b < 4; b++)
  for (let g = 0; g < 4; g++)
    for (let r = 0; r < 4; r++) {
      ctx.fillStyle = `rgb(${(r / 3) * 255}, ${(g / 3) * 255}, ${(b / 3) * 255})`;
      ctx.fillRect(b * 4 + r, g, 1, 1);
    }
const url = URL.createObjectURL(await canvas.convertToBlob({ type: 'image/png' }));
const lut = await loadLut(url);
console.log('大小：', lut.size, '，最後一格：', Array.from(lut.data.slice(-3)).map((v) => v.toFixed(2)).join(' '));
```

## DayCycleKey
日夜循環的一個時間點：幾點（`hour`）用哪個外觀預設檔（`preset`）。兩個時間點之間的後製與光線自動內插，太陽照實際的時間移動。

```ts
const keys: DayCycleKey[] = [
  { hour: 6, preset: 'postfx/dawn.postfx.json' },
  { hour: 13, preset: 'postfx/noon.postfx.json' },
  { hour: 17.5, preset: 'postfx/dusk.postfx.json' },
  { hour: 22, preset: 'postfx/night.postfx.json' },
];
await postfx.startDayCycle({ keys });
engine.start();
```

## DayCycleOptions
`postfx.startDayCycle` 的設定：`keys`、從幾點開始（`hour`）、遊戲裡的一小時是幾秒（`secondsPerHour`，預設 60）、`paused`。場景檔：`<dayCycle keys="6 postfx/dawn.postfx.json, 13 postfx/noon.postfx.json" hour="8" secondsPerHour="30"/>`。

```ts
const options: DayCycleOptions = {
  keys: [
    { hour: 7, preset: 'postfx/morning.postfx.json' },
    { hour: 20, preset: 'postfx/night.postfx.json' },
  ],
  hour: 17, // 從傍晚開始
  secondsPerHour: 5, // 2 分鐘一天
};
await postfx.startDayCycle(options);
engine.start();
```

## DayCycleState
進行中的日夜循環（`postfx.dayCycle`）：可以直接改 `hour`（跳到某個時間）、`secondsPerHour`、`paused`。換別的預設檔（`apply`）前先 `postfx.stopDayCycle()`。

```ts
await postfx.startDayCycle({
  keys: [
    { hour: 6, preset: 'postfx/dawn.postfx.json' },
    { hour: 20, preset: 'postfx/night.postfx.json' },
  ],
});
engine.start();
const cycle: DayCycleState | null = postfx.dayCycle;
engine.on('update', () => {
  if (!cycle) return;
  if (input.wasPressed('KeyP')) cycle.paused = !cycle.paused; // 按 P 暫停時間
  if (input.wasPressed('KeyN')) cycle.hour = 21; // 按 N 跳到晚上
  if (input.wasPressed('KeyF')) cycle.secondsPerHour = cycle.secondsPerHour === 60 ? 2 : 60; // 按 F 快轉
});
```
