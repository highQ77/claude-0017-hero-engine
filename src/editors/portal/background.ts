/**
 * 入口頁的背景：遠處的光點、模擬的水面（滑鼠劃過激起漣漪）與對話框的 Liquid Glass（WebGPU；不支援時 three.js 改用 WebGL2）。
 * 由 editor.ts 在專案列表畫好之後才用 import() 載入：three.js 有好幾 MB，放在入口的相依裡，
 * 列表要等它下載、解析完才出現，剛打開入口頁時對話框會空一下。
 */
import * as THREE from 'three';
import { RenderPipeline, WebGPURenderer } from 'three/webgpu';
import { refractionBand } from '../../render/refraction';
import { type ShaderNode, tsl } from '../../render/tsl';

// ───────── 遠處的光點（顏色是頁面的 CSS 漸層；光點用 WebGPU 畫，對話框的 Liquid Glass 才有東西可以折射） ─────────

const canvas = document.getElementById('bg') as HTMLCanvasElement;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
// WebGPURenderer（setAnimationLoop 會先等它初始化完成）
const renderer = new WebGPURenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
// 不做色調映射：背景的漸層要和 CSS 的顏色一模一樣
renderer.toneMapping = THREE.NoToneMapping;

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(0x101310, 0.045);
const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
camera.position.set(0, 0, 14);

const rand = (a: number, b: number) => a + Math.random() * (b - a);

// 遠處的光點
const starCount = 700;
const starPos = new Float32Array(starCount * 3);
for (let i = 0; i < starCount; i++) {
  const v = new THREE.Vector3().randomDirection().multiplyScalar(rand(10, 30));
  starPos.set([v.x, v.y, v.z], i * 3);
}
const stars = new THREE.Points(
  new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(starPos, 3)),
  new THREE.PointsMaterial({ color: 0xcfe6a8, size: 0.06, transparent: true, opacity: 0.7, sizeAttenuation: true }),
);
scene.add(stars);

// ───────── 水面：二維波動方程（高度場），滑鼠劃過、點一下、偶爾的雨滴激起漣漪 ─────────
// 每一格的下一刻 = 四周鄰居的平均 × 2 − 上一刻（再乘上衰減），在 CPU 上算（256 格寬，WebGPU、WebGL2 都一樣）；
// 每一幀把斜率、高度放進貼圖，畫面照斜率折射背景，迎光的地方亮、背光的地方暗
const SIM_W = 256;
let simH = 144;
let cur = new Float32Array(SIM_W * simH);
let prev = new Float32Array(SIM_W * simH);
let waterData = new Uint8Array(SIM_W * simH * 4);
let waterTex = new THREE.DataTexture(waterData, SIM_W, simH, THREE.RGBAFormat, THREE.UnsignedByteType);
/** 衰減（每一步留下多少）：越接近 1 漣漪傳得越遠 */
const DAMPING = 0.985;
/** 漣漪的強度（減少動態效果時小一點） */
const RIPPLE = reduceMotion ? 0.35 : 1;

function setupWaterTexture(t: THREE.DataTexture): void {
  t.colorSpace = THREE.NoColorSpace;
  t.magFilter = t.minFilter = THREE.LinearFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
}
setupWaterTexture(waterTex);
const waterNode = tsl.texture(waterTex);

/** 視窗比例改了：格子的列數跟著變（格子是正方形），之前的漣漪清掉 */
function resizeWater(): void {
  const h = Math.max(16, Math.round((SIM_W * innerHeight) / Math.max(1, innerWidth)));
  if (h === simH) return;
  simH = h;
  cur = new Float32Array(SIM_W * simH);
  prev = new Float32Array(SIM_W * simH);
  waterData = new Uint8Array(SIM_W * simH * 4);
  const old = waterTex;
  waterTex = new THREE.DataTexture(waterData, SIM_W, simH, THREE.RGBAFormat, THREE.UnsignedByteType);
  setupWaterTexture(waterTex);
  waterNode.value = waterTex;
  old.dispose();
}

/**
 * 在螢幕上的 (x, y)（CSS 像素）丟一顆水滴：半徑 radius 格、高度 strength 的小圓丘（餘弦的形狀，邊緣平順）
 */
function drop(x: number, y: number, radius: number, strength: number): void {
  const cx = (x / innerWidth) * SIM_W;
  const cy = (y / innerHeight) * simH;
  const r = Math.ceil(radius);
  for (let j = -r; j <= r; j++)
    for (let i = -r; i <= r; i++) {
      const gx = Math.floor(cx) + i;
      const gy = Math.floor(cy) + j;
      if (gx < 1 || gy < 1 || gx >= SIM_W - 1 || gy >= simH - 1) continue;
      const d = Math.hypot(gx - cx, gy - cy) / radius;
      if (d >= 1) continue;
      cur[gy * SIM_W + gx] += strength * RIPPLE * 0.5 * (1 + Math.cos(Math.PI * d));
    }
}

/** 往前算一步（邊緣固定是 0：漣漪碰到螢幕邊緣反彈） */
function stepWater(): void {
  const w = SIM_W;
  for (let y = 1; y < simH - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      prev[i] = ((cur[i - 1] + cur[i + 1] + cur[i - w] + cur[i + w]) * 0.5 - prev[i]) * DAMPING;
    }
  const t = cur;
  cur = prev;
  prev = t;
}

/** 斜率（R、G：0～255 存 −1～1）與高度（B）放進貼圖 */
function uploadWater(): void {
  const w = SIM_W;
  for (let y = 0; y < simH; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const dx = (cur[Math.min(w - 1, x + 1) + y * w] - cur[Math.max(0, x - 1) + y * w]) * 0.5;
      const dy = (cur[x + Math.min(simH - 1, y + 1) * w] - cur[x + Math.max(0, y - 1) * w]) * 0.5;
      const o = i * 4;
      // 斜率乘 4 再存（小的漣漪也有足夠的精度；著色器除回來）
      waterData[o] = Math.max(0, Math.min(255, dx * 4 * 127.5 + 127.5));
      waterData[o + 1] = Math.max(0, Math.min(255, dy * 4 * 127.5 + 127.5));
      waterData[o + 2] = Math.max(0, Math.min(255, cur[i] * 127.5 + 127.5));
      waterData[o + 3] = 255;
    }
  waterTex.needsUpdate = true;
}

// 滑鼠劃過：沿著移動的路徑每隔幾格丟一顆小水滴，移動越快越強；點一下是一大圈
let lastPointer: { x: number; y: number; t: number } | null = null;
addEventListener('pointermove', (e) => {
  const now = performance.now();
  if (lastPointer) {
    const dist = Math.hypot(e.clientX - lastPointer.x, e.clientY - lastPointer.y);
    const speed = dist / Math.max(1, now - lastPointer.t); // 像素／毫秒
    const strength = Math.min(0.5, 0.1 + speed * 0.15);
    const cell = innerWidth / SIM_W;
    const n = Math.min(24, Math.ceil(dist / (cell * 2)));
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      drop(
        lastPointer.x + (e.clientX - lastPointer.x) * t,
        lastPointer.y + (e.clientY - lastPointer.y) * t,
        2.2,
        strength / Math.sqrt(n),
      );
    }
  }
  lastPointer = { x: e.clientX, y: e.clientY, t: now };
});
addEventListener('pointerdown', (e) => drop(e.clientX, e.clientY, 4, 0.9));
document.documentElement.addEventListener('pointerleave', () => {
  lastPointer = null;
});

/** 沒動滑鼠時偶爾的雨滴（隨機的位置、大小、間隔） */
let nextRain = 0.5;
function rain(dt: number): void {
  if (reduceMotion) return;
  nextRain -= dt;
  if (nextRain > 0) return;
  nextRain = rand(0.25, 1.6);
  drop(rand(0, innerWidth), rand(0, innerHeight), rand(1.5, 3), rand(0.15, 0.4));
}

// ───────── 頁面背景的顏色：從 CSS 的色票讀（淺色、深色主題不同；切換主題時重新讀） ─────────
const pageColors = {
  bg: tsl.uniform(new THREE.Color()),
  orange: tsl.uniform(new THREE.Color()),
  blue: tsl.uniform(new THREE.Color()),
  pink: tsl.uniform(new THREE.Color()),
};
const probe = Object.assign(document.createElement('div'), { hidden: true });
document.body.append(probe);
const swatch = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', {
  willReadFrequently: true,
})!;
/** CSS 變數算出來的顏色（light-dark()、color-mix() 都由瀏覽器算好；用 2D 畫布換成 sRGB） */
function cssColor(name: string, out: THREE.Color): void {
  probe.style.color = `var(${name})`;
  swatch.clearRect(0, 0, 1, 1);
  swatch.fillStyle = getComputedStyle(probe).color;
  swatch.fillRect(0, 0, 1, 1);
  const [r, g, b] = swatch.getImageData(0, 0, 1, 1).data;
  // 存 sRGB 原本的數值（不轉成線性）：漸層和 CSS 一樣在 sRGB 混色，著色器混好再轉成線性
  out.setRGB(r / 255, g / 255, b / 255, THREE.LinearSRGBColorSpace);
}
function readPageColors(): void {
  cssColor('--bg', pageColors.bg.value);
  cssColor('--orange', pageColors.orange.value);
  cssColor('--blue', pageColors.blue.value);
  cssColor('--pink', pageColors.pink.value);
}
readPageColors();
// 「外觀」切換主題（<html data-theme>）、系統的深淺色改變
new MutationObserver(readPageColors).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ['data-theme', 'style', 'class'],
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', readPageColors);

// ───────── Liquid Glass：中間的對話框邊緣像透鏡一樣折射背景（WebGPU；不支援時 three.js 改用 WebGL2） ─────────
// 背景先畫到一張貼圖，再在對話框的圓角矩形裡從折射過的位置取樣（和遊戲介面的 refraction 同一套數字：
// src/render/refraction.ts），邊緣加上高光。對話框本身是 HTML：CSS 只再加一點模糊與底色（濃淡跟著「外觀」的滑桿）
const dialogEl = document.querySelector<HTMLElement>('.dialog');
/** 邊緣最多偏移幾個像素 */
const REFRACTION = 22;
/** 邊緣高光的強度 */
const SPECULAR = 0.55;
/** 水面折射背景最多偏移幾個像素 */
const WATER_REFRACTION = 28;
/** 水面斜率換成明暗的倍數 */
const WATER_SHADE = 5;
const glassRect = tsl.uniform(new THREE.Vector4()); // 中心 x、y，半寬、半高（CSS 像素）
const glassOptics = tsl.uniform(new THREE.Vector4()); // 圓角、偏移、折射帶寬度、算法線用的圓角
const viewSize = tsl.uniform(new THREE.Vector2(1, 1));
const pipeline = new RenderPipeline(renderer);
{
  const {
    Fn,
    abs,
    clamp,
    dot,
    exp,
    float,
    length,
    max,
    min,
    mix,
    normalize,
    screenUV,
    sign,
    smoothstep,
    sqrt,
    vec2,
    vec4,
  } = tsl;
  const scenePass = tsl.pass(scene, camera);
  const color = scenePass.getTextureNode('output') as ShaderNode;
  pipeline.outputNode = Fn(() => {
    const p = screenUV.mul(viewSize);
    const rel = p.sub(glassRect.xy);
    // 圓角矩形的距離（裡面是負的）
    const q = abs(rel).sub(glassRect.zw).add(glassOptics.x);
    const d = length(max(q, 0))
      .add(min(max(q.x, q.y), 0))
      .sub(glassOptics.x);
    const inside = clamp(float(0.5).sub(d), 0, 1);
    // 往外的法線（用比較大的圓角算，折射帶裡連續）
    const n = normalize(max(abs(rel).sub(glassRect.zw).add(glassOptics.w), vec2(1e-3, 1e-3))).mul(sign(rel));
    // 偏移：折射帶內緣 0，沿圓形剖面到邊緣最大
    const t = clamp(float(1).add(d.div(max(glassOptics.z, 1e-3))), 0, 1);
    const amount = glassOptics.y.mul(float(1).sub(sqrt(float(1).sub(t.mul(t))))).mul(inside);
    // 頁面的背景（和 index.html 的 body 一樣的三個橢圓漸層＋底色），畫在畫布裡：畫布整片不透明。
    // 畫布透明時，對話框的背景模糊（backdrop-filter）附近那一塊和其他地方合成半透明顏色的方式不一樣，
    // 水波紋在那一塊的邊界會斷掉；而且畫在這裡，水波也折射漸層
    const backdrop = (uv: ShaderNode) => {
      const px = uv.mul(viewSize);
      // CSS 的 radial-gradient(寬% 高% at x% y%, 顏色 a0, transparent 70%)：橢圓的半徑是畫面的百分比
      const layer = (cx: number, cy: number, rx: number, ry: number, a0: number) => {
        const q = px.sub(vec2(cx, cy).mul(viewSize)).div(vec2(rx, ry).mul(viewSize));
        return clamp(float(1).sub(length(q).div(0.7)), 0, 1).mul(a0);
      };
      let col = pageColors.bg as ShaderNode;
      col = mix(col, pageColors.pink, layer(0.75, 0.2, 0.5, 0.5, 0.14));
      col = mix(col, pageColors.blue, layer(0.9, 1, 0.7, 0.7, 0.24));
      col = mix(col, pageColors.orange, layer(0.15, 0.05, 0.7, 0.6, 0.26));
      // sRGB → 線性；再疊上光點（場景的畫面，透明的地方是 0）
      const linear = tsl.sRGBTransferEOTF(vec4(col, 1)).rgb;
      const stars = color.sample(uv);
      return linear.mul(float(1).sub(stars.a)).add(stars.rgb);
    };
    // 水面：這一點的斜率；背景照斜率折射，迎光（左上）的斜面亮、背光的暗
    const L = normalize(vec2(-1, -1));
    const orange = tsl.sRGBTransferEOTF(vec4(pageColors.orange, 1)).rgb;
    const water = (uv: ShaderNode) => {
      const wv = waterNode.sample(uv);
      const g = wv.xy.mul(2).sub(1).div(4);
      const bg = backdrop(clamp(uv.add(g.mul(WATER_REFRACTION).div(viewSize)), 0, 1));
      const lit = dot(g, L.negate()).mul(WATER_SHADE);
      const light = smoothstep(0.01, 0.35, lit);
      const dark = smoothstep(0.01, 0.35, lit.negate());
      // 波紋是半透明的橘色（主題的 --orange）：迎光的斜面疊比較多、背光的少一點，再稍微暗一點（整片不透明，不靠透明度）
      const tint = light.mul(0.45).add(dark.mul(0.25));
      return mix(bg, orange, tint).mul(float(1).sub(dark.mul(0.08)));
    };
    const c = water(clamp(p.add(n.mul(amount)).div(viewSize), 0, 1));
    // 邊緣高光：貼著邊緣的一道亮光，迎光的左上最亮、右下次亮
    // （d 先限制在 4 以內：離對話框遠的地方 exp 會溢位成無限大，乘上 0 變成 NaN，那些像素會畫壞）
    const facing = max(dot(n, L), dot(n, L.negate()).mul(0.5));
    const spec = exp(min(d, 4).div(1.6)).mul(facing).mul(inside).mul(SPECULAR);
    return vec4(c.add(spec), 1);
  })();
}

/** 每幀：對話框目前的位置（開場動畫、視窗大小改變時跟著動） */
function updateGlass(): void {
  viewSize.value.set(innerWidth, innerHeight);
  const r = dialogEl?.getBoundingClientRect();
  if (!r || r.width <= 0 || r.height <= 0) {
    glassOptics.value.set(0, 0, 0, 0);
    glassRect.value.set(-1e4, -1e4, 0, 0);
    return;
  }
  const hw = r.width / 2;
  const hh = r.height / 2;
  const radius = Math.min(Number.parseFloat(getComputedStyle(dialogEl!).borderTopLeftRadius) || 0, hw, hh);
  const { band, normalRadius } = refractionBand(REFRACTION, hw, hh, radius);
  glassRect.value.set(r.left + hw, r.top + hh, hw, hh);
  glassOptics.value.set(radius, REFRACTION, band, normalRadius);
}

// 滑鼠視差
const pointer = new THREE.Vector2();
addEventListener('pointermove', (e) => {
  pointer.set((e.clientX / innerWidth) * 2 - 1, (e.clientY / innerHeight) * 2 - 1);
  moveEdgeGlow(e.clientX, e.clientY);
});

// 流光的柔光（框內）
if (dialogEl) dialogEl.append(Object.assign(document.createElement('div'), { className: 'edge-halo' }));

/** 外框的流光（index.html 的 .dialog::after 與 .edge-halo）：光暈中心跟著滑鼠，滑鼠離邊框越近越亮，離開視窗時淡出 */
function moveEdgeGlow(x: number, y: number): void {
  if (!dialogEl) return;
  const r = dialogEl.getBoundingClientRect();
  // 滑鼠到外框的距離（在框內時是到最近一邊的距離）
  const dx = Math.max(r.left - x, 0, x - r.right);
  const dy = Math.max(r.top - y, 0, y - r.bottom);
  const outside = Math.hypot(dx, dy);
  const inside = Math.min(x - r.left, r.right - x, y - r.top, r.bottom - y);
  const dist = outside > 0 ? outside : Math.max(0, inside);
  dialogEl.style.setProperty('--mx', `${x - r.left}px`);
  dialogEl.style.setProperty('--my', `${y - r.top}px`);
  dialogEl.style.setProperty('--glow', String(Math.max(0.35, 1 - dist / 260).toFixed(3)));
}
document.documentElement.addEventListener('pointerleave', () => dialogEl?.style.setProperty('--glow', '0'));

function resize(): void {
  const w = innerWidth;
  const hgt = innerHeight;
  renderer.setSize(w, hgt, false);
  camera.aspect = w / hgt;
  // 窄螢幕時往後退，讓物件不會被裁掉太多
  camera.position.z = w < hgt ? 20 : 14;
  camera.updateProjectionMatrix();
  resizeWater();
}
addEventListener('resize', resize);
resize();

/** 第一幀畫好（WebGPU 初始化完成、背景出現）時完成；入口頁等它才淡出載入畫面 */
let firstFrameDone: () => void;
export const firstFrame = new Promise<void>((r) => {
  firstFrameDone = r;
});

// THREE.Timer：three.js r183 起取代 THREE.Clock（每幀先 update 再讀 getDelta）
const timer = new THREE.Timer();
let time = 0;
let waterTime = 0;
renderer.setAnimationLoop((now) => {
  timer.update(now);
  const dt = Math.min(timer.getDelta(), 0.05) * (reduceMotion ? 0.15 : 1);
  time += dt;
  stars.rotation.y = time * 0.01;
  // 水面：固定每秒 60 步（畫面掉幀時一幀最多補 3 步）
  rain(dt);
  waterTime += dt;
  for (let k = 0; k < 3 && waterTime >= 1 / 60; k++, waterTime -= 1 / 60) stepWater();
  waterTime = Math.min(waterTime, 1 / 60);
  uploadWater();
  // 鏡頭慢慢跟著滑鼠偏一點
  camera.position.x += (pointer.x * 1.6 - camera.position.x) * 0.04;
  camera.position.y += (-pointer.y * 1.0 - camera.position.y) * 0.04;
  camera.lookAt(0, 0, 0);
  updateGlass();
  pipeline.render();
  firstFrameDone();
});
