/**
 * 入口頁的背景：遠處的光點與對話框的 Liquid Glass（WebGPU；不支援時 three.js 改用 WebGL2）。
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
renderer.toneMapping = THREE.ACESFilmicToneMapping;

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

// ───────── Liquid Glass：中間的對話框邊緣像透鏡一樣折射背景（WebGPU；不支援時 three.js 改用 WebGL2） ─────────
// 背景先畫到一張貼圖，再在對話框的圓角矩形裡從折射過的位置取樣（和遊戲介面的 refraction 同一套數字：
// src/render/refraction.ts），邊緣加上高光。對話框本身是 HTML：CSS 只再加一點模糊與底色（濃淡跟著「外觀」的滑桿）
const dialogEl = document.querySelector<HTMLElement>('.dialog');
/** 邊緣最多偏移幾個像素 */
const REFRACTION = 22;
/** 邊緣高光的強度 */
const SPECULAR = 0.55;
const glassRect = tsl.uniform(new THREE.Vector4()); // 中心 x、y，半寬、半高（CSS 像素）
const glassOptics = tsl.uniform(new THREE.Vector4()); // 圓角、偏移、折射帶寬度、算法線用的圓角
const viewSize = tsl.uniform(new THREE.Vector2(1, 1));
const pipeline = new RenderPipeline(renderer);
{
  const { Fn, abs, clamp, dot, exp, float, length, max, min, normalize, screenUV, sign, sqrt, vec2, vec4 } = tsl;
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
    const c = color.sample(clamp(p.add(n.mul(amount)).div(viewSize), 0, 1));
    // 邊緣高光：貼著邊緣的一道亮光，迎光的左上最亮、右下次亮
    const L = normalize(vec2(-1, -1));
    const facing = max(dot(n, L), dot(n, L.negate()).mul(0.5));
    const spec = exp(d.div(1.6)).mul(facing).mul(inside).mul(SPECULAR);
    return vec4(c.rgb.add(spec), max(c.a, spec));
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
renderer.setAnimationLoop((now) => {
  timer.update(now);
  const dt = Math.min(timer.getDelta(), 0.05) * (reduceMotion ? 0.15 : 1);
  time += dt;
  stars.rotation.y = time * 0.01;
  // 鏡頭慢慢跟著滑鼠偏一點
  camera.position.x += (pointer.x * 1.6 - camera.position.x) * 0.04;
  camera.position.y += (-pointer.y * 1.0 - camera.position.y) * 0.04;
  camera.lookAt(0, 0, 0);
  updateGlass();
  pipeline.render();
  firstFrameDone();
});
