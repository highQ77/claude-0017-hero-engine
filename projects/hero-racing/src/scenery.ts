/**
 * 畫面的光影與環境：
 * - 天空：HDR 全景圖（public/textures/sky.hdr，scripts/make-sky.mjs 產生）同時當背景與環境貼圖：
 *   車漆、玻璃、金屬反射天空與太陽，陰影裡也有天空的藍色環境光（不是一片死黑）
 * - 太陽：暖色平行光，跟著玩家的車移動（陰影貼圖只需要涵蓋車子附近，解析度高、邊緣柔和）
 * - 程式產生的貼圖：柏油的顆粒與補丁、草地的深淺變化（畫在畫布上，不需要圖檔）
 * - 遠山：一圈低多邊形的山，被霧淡化，畫面有景深
 */
import type { Entity, World } from '@engine/ecs';
import { Color, Vector3 } from '@engine/math';
import { type Texture, create, spawn } from '@engine/render';
import { Transform, math } from '@engine/scene';
import { assets, render } from './engine';
import type { MeshData } from './track';

/** 太陽方向（指向太陽的單位向量）：和 scripts/make-sky.mjs 的 SUN 一樣，天空裡的太陽和陰影才對得上 */
export const SUN_DIR = new Vector3(0.55, 0.62, -0.56).normalize();

/** 載入天空，當背景與環境貼圖 */
export async function loadSky(): Promise<void> {
  const sky = await assets.load('textures/sky.hdr', 'hdr');
  render.scene.background = sky;
  render.scene.environment = sky;
  // 環境光的強度（反射與天空光）；太陽另外由平行光負責
  render.scene.environmentIntensity = 0.85;
  render.scene.backgroundIntensity = 1;
}

/** 太陽（平行光）：投射陰影，每幀移到車子附近 */
export function spawnSun(world: World): Entity {
  return spawn.light(world, {
    kind: 'directional',
    color: '#fff1dc',
    intensity: 3.2,
    castShadow: true,
    shadowMapSize: 2048,
    shadowArea: 46,
    position: [0, 60, 0],
    target: [0, 0, 0],
  });
}

const _sunPos = new Vector3();
const _sunTarget = new Vector3();
/** 太陽跟著 (x, z) 移動：位置在那裡往太陽方向 80 公尺，看著那一點 */
export function followSun(world: World, sun: Entity, x: number, z: number): void {
  const t = world.get(sun, Transform);
  if (!t) return;
  _sunTarget.set(x, 0, z);
  _sunPos.copy(SUN_DIR).multiplyScalar(80).add(_sunTarget);
  t.position.copy(_sunPos);
  math.lookAt(t, _sunTarget);
}

// ───────── 程式產生的貼圖 ─────────

/** 固定種子的亂數（每次產生的貼圖都一樣） */
function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
}

function canvas(size: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  return [c, c.getContext('2d')!];
}

/** 柏油：細顆粒、深淺不一的補丁、路中間淡淡的輪胎磨痕（白色乘上材質顏色） */
export function asphaltTexture(): Texture {
  const size = 512;
  const [c, g] = canvas(size);
  const rand = random(7);
  g.fillStyle = '#8a8a8a';
  g.fillRect(0, 0, size, size);
  // 大片的深淺補丁
  for (let i = 0; i < 40; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 30 + rand() * 90;
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    const v = rand() < 0.5 ? 0 : 255;
    grad.addColorStop(0, `rgba(${v},${v},${v},${0.05 + rand() * 0.06})`);
    grad.addColorStop(1, `rgba(${v},${v},${v},0)`);
    g.fillStyle = grad;
    g.fillRect(x - r, y - r, r * 2, r * 2);
  }
  // 輪胎磨痕：路面兩條常走的線（u 方向是路寬：0.3、0.7 附近）
  for (const u of [0.3, 0.7]) {
    const grad = g.createLinearGradient((u - 0.12) * size, 0, (u + 0.12) * size, 0);
    grad.addColorStop(0, 'rgba(0,0,0,0)');
    grad.addColorStop(0.5, 'rgba(0,0,0,0.12)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
  }
  // 細顆粒（碎石）
  const img = g.getImageData(0, 0, size, size);
  for (let i = 0; i < img.data.length; i += 4) {
    const n = (rand() - 0.5) * 46 + (rand() < 0.02 ? 50 : 0);
    for (let k = 0; k < 3; k++) img.data[i + k] = Math.max(0, Math.min(255, img.data[i + k] + n));
  }
  g.putImageData(img, 0, 0);
  return create.texture(c, { repeat: [1, 1] });
}

/** 草地：深淺不一的綠、細碎的草葉（白綠乘上材質顏色） */
export function grassTexture(): Texture {
  const size = 512;
  const [c, g] = canvas(size);
  const rand = random(11);
  g.fillStyle = '#7fa860';
  g.fillRect(0, 0, size, size);
  for (let i = 0; i < 60; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 40 + rand() * 120;
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    const tone = rand() < 0.5 ? '40,70,25' : '170,190,110';
    grad.addColorStop(0, `rgba(${tone},${0.05 + rand() * 0.06})`);
    grad.addColorStop(1, `rgba(${tone},0)`);
    g.fillStyle = grad;
    // 補丁畫到邊緣時，另一邊也畫一次：貼圖重複時接縫不明顯
    for (const dx of [-size, 0, size])
      for (const dy of [-size, 0, size]) g.fillRect(x - r + dx, y - r + dy, r * 2, r * 2);
  }
  // 草葉：短的斜線
  for (let i = 0; i < 9000; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const l = 2 + rand() * 4;
    const shade = rand();
    g.strokeStyle = shade < 0.5 ? `rgba(45,80,30,${0.25 + rand() * 0.3})` : `rgba(190,215,130,${0.15 + rand() * 0.25})`;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + (rand() - 0.5) * 2, y - l);
    g.stroke();
  }
  return create.texture(c);
}

// ───────── 遠山 ─────────

/** 一圈低多邊形的遠山（中心在賽道附近），偏藍灰、被霧淡化 */
export function mountainMesh(cx: number, cz: number): MeshData {
  const rand = random(23);
  const vertices: number[] = [];
  const colors: number[] = [];
  const base = new Color('#5f7486');
  const snow = new Color('#dfe8ef');
  for (let i = 0; i < 46; i++) {
    const a = (i / 46) * Math.PI * 2 + rand() * 0.08;
    const dist = 300 + rand() * 90;
    const x = cx + Math.cos(a) * dist;
    const z = cz + Math.sin(a) * dist;
    const h = 35 + rand() * 75;
    const r = 55 + rand() * 50;
    const sides = 6;
    const top = [x + (rand() - 0.5) * 20, h, z + (rand() - 0.5) * 20];
    for (let k = 0; k < sides; k++) {
      const a0 = (k / sides) * Math.PI * 2;
      const a1 = ((k + 1) / sides) * Math.PI * 2;
      const b0 = [x + Math.cos(a0) * r, -2, z + Math.sin(a0) * r];
      const b1 = [x + Math.cos(a1) * r, -2, z + Math.sin(a1) * r];
      vertices.push(...b0, ...top, ...b1);
      // 山頂偏白（積雪），山腳是基本色；每個面深淺不同，打光後更有立體感
      const shade = 0.85 + rand() * 0.3;
      const peak = h > 80 ? snow : base;
      for (const c of [base, peak, base]) colors.push(c.r * shade, c.g * shade, c.b * shade);
    }
  }
  return { vertices, colors };
}
