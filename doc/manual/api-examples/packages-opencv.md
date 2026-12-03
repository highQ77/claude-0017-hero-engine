# packages/opencv 的範例

## default
OpenCV 套件：安裝時載入 opencv.js（約 10 MB，第一次要等幾秒），cv 放在資源 `OpenCVKey`。

```ts
import opencv, { OpenCVKey } from '@engine/packages/opencv';

spawn.camera(world);
const t0 = performance.now();
await new PluginManager(engine, { api: engineApi }).install(opencv);
const cv = world.getResource(OpenCVKey)!;
console.log(`opencv.js 已就緒（${((performance.now() - t0) / 1000).toFixed(1)} 秒）`);
console.log(cv.getBuildInformation().split('\n')[1]);
engine.start();
```

## OpenCVKey
程式取得 cv：`world.getResource(OpenCVKey)`。這裡在畫布上畫幾個圖形，用 OpenCV 找輪廓、數出有幾個。

```ts
import opencv, { OpenCVKey } from '@engine/packages/opencv';

spawn.camera(world);
await new PluginManager(engine, { api: engineApi }).install(opencv);
const cv = world.getResource(OpenCVKey)!;

const canvas = document.createElement('canvas');
canvas.width = 240;
canvas.height = 160;
const g = canvas.getContext('2d')!;
g.fillStyle = '#000';
g.fillRect(0, 0, 240, 160);
g.fillStyle = '#fff';
g.fillRect(20, 30, 50, 50);
g.beginPath();
g.arc(130, 80, 30, 0, Math.PI * 2);
g.fill();
g.fillRect(180, 20, 40, 110);

const src = cv.imread(canvas);
const gray = new cv.Mat();
const contours = new cv.MatVector();
const hierarchy = new cv.Mat();
cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
cv.threshold(gray, gray, 128, 255, cv.THRESH_BINARY);
cv.findContours(gray, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
for (let i = 0; i < contours.size(); i++) {
  const r = cv.boundingRect(contours.get(i));
  console.log(`輪廓 ${i + 1}：x=${r.x} y=${r.y} 寬=${r.width} 高=${r.height}`);
}
console.log('共', contours.size(), '個');
// cv.Mat 用完要 delete，釋放 WebAssembly 的記憶體
for (const m of [src, gray, contours, hierarchy]) m.delete();
engine.start();
```

## loadOpenCV
不經過套件管理，直接載入 opencv.js：第一次才下載，之後傳回同一個 cv。

```ts
import { loadOpenCV } from '@engine/packages/opencv';

spawn.camera(world);
const cv = await loadOpenCV();
const m = cv.Mat.eye(3, 3, cv.CV_32F);
console.log('3×3 單位矩陣：', Array.from(m.data32F));
m.delete();
console.log('再載入一次是同一個：', (await loadOpenCV()) === cv);
engine.start();
```

## OpenCV
cv 物件的型別（來自 @techstark/opencv-js），寫函式時用來標註參數。

```ts
import { loadOpenCV, type OpenCV } from '@engine/packages/opencv';

/** 算一張圖的平均亮度（0～255） */
function brightness(cv: OpenCV, canvas: HTMLCanvasElement): number {
  const src = cv.imread(canvas);
  const gray = new cv.Mat();
  cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
  const value = cv.mean(gray)[0];
  src.delete();
  gray.delete();
  return value;
}

spawn.camera(world);
const canvas = document.createElement('canvas');
canvas.width = canvas.height = 64;
const g = canvas.getContext('2d')!;
g.fillStyle = '#808080';
g.fillRect(0, 0, 64, 64);
console.log('平均亮度：', brightness(await loadOpenCV(), canvas).toFixed(1));
engine.start();
```
