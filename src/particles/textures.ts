/**
 * 粒子貼圖：特效檔（effectFile.ts）的 texture 欄位指向的貼圖。
 *
 * - 'builtin:名稱'：程式產生的內建貼圖（白色、用透明度畫形狀，顏色由粒子的 color 決定；不需要圖檔）
 * - 其他：圖片的網址，相對網站根目錄（例如 'textures/particles/smoke.png'，檔案放在專案的 public/ 裡）
 *
 * 自己的圖片建議用白色（或灰階）加透明背景的 PNG：粒子顏色會乘上圖片顏色。
 * 載入過的貼圖會快取，同一張圖只載入一次。
 */
import * as THREE from 'three';
import {
  type AtlasRegion,
  atlasAnimation,
  atlasReady,
  atlasRegion,
  atlasSheet,
  loadAtlasImage,
  onAtlasChange,
} from '../core/atlas';
import { parseFrameRef, sheetFrameRects } from '../core/atlasFile';
import { MAX_PARTICLE_FRAMES, type ParticleFrame } from './components';
import { defaultParticleTexture } from './ParticleMaterial';

/** 內建貼圖的前綴 */
export const BUILTIN_PREFIX = 'builtin:';

/** 內建貼圖：名稱與說明（編輯器的選擇面板用） */
export const BUILTIN_PARTICLE_TEXTURES = [
  { name: 'dot', label: '柔和圓點' },
  { name: 'softer', label: '極柔圓點' },
  { name: 'tight', label: '緊緻圓點' },
  { name: 'core', label: '亮核光點' },
  { name: 'corehalo', label: '亮核寬暈' },
  { name: 'feather', label: '羽化圓' },
  { name: 'featherthin', label: '細羽化圓' },
  { name: 'bokeh', label: '散景圓' },
  { name: 'softring', label: '柔光環' },
  { name: 'doublehalo', label: '雙層光暈' },
  { name: 'ovalh', label: '橫橢圓光點' },
  { name: 'ovalv', label: '直橢圓光點' },
  { name: 'grain', label: '顆粒柔點' },
  { name: 'sphere', label: '球體光點' },
  { name: 'glow', label: '光暈' },
  { name: 'circle', label: '實心圓' },
  { name: 'ring', label: '圓環' },
  { name: 'star', label: '星星' },
  { name: 'sparkle', label: '十字閃光' },
  { name: 'smoke', label: '煙霧' },
  { name: 'square', label: '方塊' },
  { name: 'heart', label: '愛心' },
  { name: 'snowflake', label: '雪花' },
  { name: 'leaf', label: '葉子' },
] as const;

export type BuiltinParticleTexture = (typeof BUILTIN_PARTICLE_TEXTURES)[number]['name'];

const SIZE = 128;

/** 0～1 之間平滑（抗鋸齒的邊緣） */
const smooth = (edge0: number, edge1: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};
/** 邊緣柔化的寬度（以半徑 1 計） */
const AA = 2 / SIZE;

/** 固定種子的雜訊（煙霧用；每次產生都一樣） */
function valueNoise(): (x: number, y: number) => number {
  const N = 16;
  let seed = 7;
  const grid = Array.from({ length: N * N }, () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  });
  const at = (x: number, y: number) => grid[(((y % N) + N) % N) * N + (((x % N) + N) % N)];
  return (x, y) => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const fx = x - xi;
    const fy = y - yi;
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const top = at(xi, yi) + (at(xi + 1, yi) - at(xi, yi)) * sx;
    const bottom = at(xi, yi + 1) + (at(xi + 1, yi + 1) - at(xi, yi + 1)) * sx;
    return top + (bottom - top) * sy;
  };
}

/** 各內建貼圖的形狀：x、y 在 -1～1（中心 0），回傳不透明度 0～1 */
const SHAPES: Record<Exclude<BuiltinParticleTexture, 'dot'>, () => (x: number, y: number) => number> = {
  // ── 柔和圓點的變化 ──
  /** 從中心線性淡到邊緣（比預設更散） */
  softer: () => (x, y) => Math.max(0, 1 - Math.hypot(x, y)) ** 1.2,
  /** 高斯衰減、集中在中間 */
  tight: () => (x, y) => {
    const d = Math.hypot(x, y);
    return Math.exp(-d * d * 9) * (1 - smooth(0.9, 1, d));
  },
  /** 很亮的小核心 ＋ 淡淡的光暈 */
  core: () => (x, y) => {
    const d = Math.hypot(x, y);
    return Math.min(1, Math.exp(-d * d * 60) + Math.exp(-d * d * 6) * 0.3) * (1 - smooth(0.9, 1, d));
  },
  /** 小核心 ＋ 很寬的光暈（遠處的燈、星光） */
  corehalo: () => (x, y) => {
    const d = Math.hypot(x, y);
    return Math.min(1, Math.exp(-d * d * 80) + 0.45 / (1 + d * d * 40)) * (1 - smooth(0.85, 1, d));
  },
  /** 實心圓、外圈三成羽化 */
  feather: () => (x, y) => 1 - smooth(0.45, 0.95, Math.hypot(x, y)),
  /** 實心圓、細細的羽化邊 */
  featherthin: () => (x, y) => 1 - smooth(0.72, 0.92, Math.hypot(x, y)),
  /** 散景：半透明的圓，邊緣比較亮 */
  bokeh: () => (x, y) => {
    const d = Math.hypot(x, y);
    const disk = 1 - smooth(0.82, 0.88, d);
    return disk * (0.45 + 0.55 * smooth(0.55, 0.85, d));
  },
  /** 柔和的光環（中間空、內外都淡出） */
  softring: () => (x, y) => {
    const d = Math.hypot(x, y);
    return Math.exp(-(((d - 0.6) / 0.16) ** 2)) * (1 - smooth(0.92, 1, d));
  },
  /** 兩層光暈：亮的內圈 ＋ 淡的外圈 */
  doublehalo: () => (x, y) => {
    const d = Math.hypot(x, y);
    return Math.min(1, Math.exp(-d * d * 14) + Math.exp(-(((d - 0.62) / 0.12) ** 2)) * 0.45) * (1 - smooth(0.9, 1, d));
  },
  /** 橫向的柔和橢圓 */
  ovalh: () => (x, y) => {
    const d = Math.hypot(x, y * 2.2);
    return Math.max(0, 1 - d) ** 2;
  },
  /** 直向的柔和橢圓 */
  ovalv: () => (x, y) => {
    const d = Math.hypot(x * 2.2, y);
    return Math.max(0, 1 - d) ** 2;
  },
  /** 帶顆粒雜訊的柔點（灰塵、沙） */
  grain: () => {
    let seed = 11;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const grid = Array.from({ length: SIZE * SIZE }, rand);
    return (x, y) => {
      const d = Math.hypot(x, y);
      const px = Math.min(SIZE - 1, Math.floor(((x + 1) / 2) * SIZE));
      const py = Math.min(SIZE - 1, Math.floor(((y + 1) / 2) * SIZE));
      return Math.max(0, 1 - d) ** 1.5 * (0.45 + grid[py * SIZE + px] * 0.75);
    };
  },
  /** 有明暗的球（左上亮、右下暗；用透明度表現） */
  sphere: () => (x, y) => {
    const d = Math.hypot(x, y);
    if (d >= 0.9) return 0;
    const z = Math.sqrt(1 - (d / 0.9) ** 2);
    const light = Math.max(0, (-x * 0.5 + y * 0.5) / 0.9 + z * 0.7);
    return (1 - smooth(0.86, 0.9, d)) * Math.min(1, 0.25 + light * 0.75);
  },
  // ── 其他形狀 ──
  glow: () => (x, y) => {
    const d = Math.hypot(x, y);
    return Math.max(0, Math.exp(-d * d * 4) - 0.02) * (1 - smooth(0.9, 1, d));
  },
  circle: () => (x, y) => 1 - smooth(0.9 - AA, 0.9 + AA, Math.hypot(x, y)),
  ring: () => (x, y) => {
    const d = Math.hypot(x, y);
    return smooth(0.55 - AA, 0.55 + AA, d) * (1 - smooth(0.85 - AA, 0.85 + AA, d));
  },
  star: () => {
    // 五角星（直邊）：把角度摺到一個尖角與凹處之間的扇形，看點在「尖角 → 凹處」這條邊的哪一側
    const k = Math.PI / 5;
    const R = 0.95;
    const r = 0.4;
    const tx = R;
    const ty = 0;
    const nx = r * Math.cos(k);
    const ny = r * Math.sin(k);
    // 邊的法線（朝外），長度 1
    let ex = ny - ty;
    let ey = -(nx - tx);
    const len = Math.hypot(ex, ey);
    ex /= len;
    ey /= len;
    if (ex * -tx + ey * -ty > 0) {
      ex = -ex;
      ey = -ey;
    }
    return (x, y) => {
      const d = Math.hypot(x, y);
      let a = Math.atan2(x, y); // 從正上方算起，尖角朝上
      a = Math.abs((((a % (2 * k)) + 2 * k) % (2 * k)) - k);
      a = k - a; // 0 在尖角、k 在凹處
      const px = d * Math.cos(a);
      const py = d * Math.sin(a);
      const dist = (px - tx) * ex + (py - ty) * ey; // > 0 在外面
      return 1 - smooth(-AA * 1.5, AA * 1.5, dist);
    };
  },
  sparkle: () => (x, y) => {
    const d = Math.hypot(x, y);
    const core = Math.exp(-d * d * 30);
    const ray = (u: number, v: number) => Math.exp(-(v * v) * 900) * Math.max(0, 1 - Math.abs(u));
    const glow = Math.exp(-d * d * 6) * 0.35;
    return Math.min(1, core + ray(x, y) + ray(y, x) + glow) * (1 - smooth(0.95, 1, d));
  },
  smoke: () => {
    const noise = valueNoise();
    return (x, y) => {
      const d = Math.hypot(x, y);
      const u = (x + 1) * 3;
      const v = (y + 1) * 3;
      const n = noise(u, v) * 0.5 + noise(u * 2, v * 2) * 0.3 + noise(u * 4, v * 4) * 0.2;
      return Math.max(0, (1 - d) ** 1.5 * (0.35 + n * 0.9));
    };
  },
  square: () => (x, y) => {
    // 圓角方塊
    const q = Math.hypot(Math.max(Math.abs(x) - 0.6, 0), Math.max(Math.abs(y) - 0.6, 0));
    return 1 - smooth(0.2 - AA, 0.2 + AA, q);
  },
  heart: () => (x, y) => {
    // 隱函數愛心：(x² + y² - 1)³ - x² y³ ≤ 0（放大、往上移一點置中）。
    // 函數值在邊界附近變化快慢不一，不能用固定寬度柔化（上緣會糊掉），改成每個像素取 4×4 個點算覆蓋比例
    const inside = (sx: number, sy: number) => {
      const px = sx * 1.3;
      const py = sy * 1.3 + 0.25;
      return (px * px + py * py - 1) ** 3 - px * px * py ** 3 <= 0;
    };
    const step = 2 / SIZE / 4;
    let n = 0;
    for (let i = 0; i < 4; i++) for (let k = 0; k < 4; k++) if (inside(x + (i - 1.5) * step, y + (k - 1.5) * step)) n++;
    return n / 16;
  },
  snowflake: () => (x, y) => {
    const d = Math.hypot(x, y);
    if (d > 0.95) return 0;
    let a = Math.atan2(y, x);
    const k = Math.PI / 3;
    a = (((a % k) + k) % k) - k / 2; // 摺到一個 60° 的扇形
    const ax = Math.cos(a) * d;
    const ay = Math.abs(Math.sin(a) * d);
    let v = 1 - smooth(0.04, 0.07, ay); // 主軸
    // 兩對小枝（斜 60°）
    for (const at of [0.45, 0.7]) {
      const bx = ax - at;
      if (bx < 0) continue;
      const dist = Math.abs(ay - bx * Math.tan(Math.PI / 3)) * Math.cos(Math.PI / 3);
      if (bx < 0.22) v = Math.max(v, 1 - smooth(0.03, 0.055, dist));
    }
    return v * (1 - smooth(0.85, 0.95, d)) + (1 - smooth(0.12, 0.16, d));
  },
  leaf: () => (x, y) => {
    // 兩端尖的葉子（兩個圓的交集），斜放，中間一條葉脈
    const c = Math.SQRT1_2;
    const u = (x + y) * c;
    const v = (y - x) * c;
    const R = 1;
    const off = 0.62;
    const inside = Math.max(Math.hypot(u, v - off), Math.hypot(u, v + off));
    const shape = 1 - smooth(R - AA * 2, R + AA * 2, inside);
    const vein = smooth(0.015, 0.04, Math.abs(v)) * 0.35 + 0.65;
    return shape * vein;
  },
};

const builtinCache = new Map<string, THREE.Texture>();

/**
 * 內建貼圖（產生一次後快取）；名稱不存在時回傳 null
 * @param name 內建貼圖的名稱，例如 'star'
 */
export function builtinParticleTexture(name: string): THREE.Texture | null {
  if (name === 'dot') return defaultParticleTexture();
  const cached = builtinCache.get(name);
  if (cached) return cached;
  const make = SHAPES[name as keyof typeof SHAPES];
  if (!make) return null;
  const shape = make();
  const data = new Uint8Array(SIZE * SIZE * 4);
  for (let py = 0; py < SIZE; py++) {
    for (let px = 0; px < SIZE; px++) {
      const x = ((px + 0.5) / SIZE) * 2 - 1;
      const y = 1 - ((py + 0.5) / SIZE) * 2; // 上面是 +y
      const i = ((SIZE - 1 - py) * SIZE + px) * 4; // DataTexture 第一列在下面
      data[i] = data[i + 1] = data[i + 2] = 255;
      data[i + 3] = Math.round(Math.min(1, Math.max(0, shape(x, y))) * 255);
    }
  }
  const tex = new THREE.DataTexture(data, SIZE, SIZE, THREE.RGBAFormat);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  builtinCache.set(name, tex);
  return tex;
}

const imageCache = new Map<string, THREE.Texture>();
const imageLoading = new Map<string, Promise<THREE.Texture>>();

/**
 * 載入粒子貼圖（內建或圖片）；載入過的直接回傳
 * @param ref 'builtin:名稱' 或圖片的網址
 */
export function loadParticleTexture(ref: string): Promise<THREE.Texture> {
  const ready = particleTextureIfReady(ref);
  if (ready) return Promise.resolve(ready);
  if (ref.startsWith(BUILTIN_PREFIX)) return Promise.reject(new Error(`沒有內建的粒子貼圖「${ref}」`));
  let p = imageLoading.get(ref);
  if (!p) {
    p = new THREE.TextureLoader().loadAsync(ref).then(
      (tex) => {
        tex.colorSpace = THREE.SRGBColorSpace;
        imageCache.set(ref, tex);
        imageLoading.delete(ref);
        return tex;
      },
      () => {
        imageLoading.delete(ref);
        throw new Error(`載入粒子貼圖 ${ref} 失敗`);
      },
    );
    imageLoading.set(ref, p);
  }
  return p;
}

/**
 * 已經可以用的貼圖（內建的，或載入過的圖片）；還沒載入時回傳 null
 * @param ref 'builtin:名稱' 或圖片的網址
 */
export function particleTextureIfReady(ref: string): THREE.Texture | null {
  if (ref.startsWith(BUILTIN_PREFIX)) return builtinParticleTexture(ref.slice(BUILTIN_PREFIX.length));
  return imageCache.get(ref) ?? null;
}

/**
 * 忘記載入過的圖片（檔案換了內容時，下次重新載入）
 * @param ref 圖片的網址；省略時全部忘記
 */
export function forgetParticleTexture(ref?: string): void {
  for (const [key, tex] of imageCache) {
    if (ref !== undefined && key !== ref) continue;
    tex.dispose();
    imageCache.delete(key);
  }
}

// ───────── 影格：圖集、格子圖、影格動畫 ─────────

/** 特效檔裡發射器的影格設定 */
export interface ParticleFramesSpec {
  /** 圖集設定檔裡的動畫名稱 */
  anim?: string;
  /** 貼圖是排好格子的圖：幾欄 */
  cols?: number;
  /** 幾列 */
  rows?: number;
  /** 實際幾格（最後一列沒排滿時；省略是欄 × 列） */
  count?: number;
}

/** 貼圖與影格（設給發射器的 texture、frames） */
export interface ParticleFramesSource {
  /** 貼圖（圖集的頁面、格子圖或單張圖） */
  texture: THREE.Texture;
  /** 每一格在貼圖上的範圍；單張圖時 null */
  frames: ParticleFrame[] | null;
}

const frameCache = new Map<string, ParticleFramesSource>();
const frameLoading = new Map<string, Promise<ParticleFramesSource>>();
const pageTextures = new Map<string, Promise<THREE.Texture>>();

/** 影格的快取鍵 */
function framesKey(texture: string | undefined, spec: ParticleFramesSpec | undefined): string {
  return JSON.stringify([texture ?? '', spec ?? null]);
}

/** 載入圖集的一頁（每頁只載一次） */
function loadPageTexture(url: string): Promise<THREE.Texture> {
  let p = pageTextures.get(url);
  if (!p) {
    p = new THREE.TextureLoader().loadAsync(url).then((tex) => {
      tex.colorSpace = THREE.SRGBColorSpace;
      return tex;
    });
    p.catch(() => pageTextures.delete(url));
    pageTextures.set(url, p);
  }
  return p;
}

/** 圖集裡的一塊 → 影格（貼圖的 uv、去掉透明邊後在面片上的範圍；貼圖的 flipY：uv 的 v 從下往上） */
function regionFrame(r: AtlasRegion): ParticleFrame {
  const w = r.w / r.scale;
  const h = r.h / r.scale;
  return {
    uv: [r.x / r.pageWidth, 1 - (r.y + r.h) / r.pageHeight, r.w / r.pageWidth, r.h / r.pageHeight],
    quad: [r.trimX / r.width, 1 - (r.trimY + h) / r.height, w / r.width, h / r.height],
  };
}

/** 整張圖裡的一塊（像素，左上角起算）→ 影格 */
function rectFrame(x: number, y: number, w: number, h: number, width: number, height: number): ParticleFrame {
  return { uv: [x / width, 1 - (y + h) / height, w / width, h / height] };
}

/** 載入圖片（瀏覽器）；圖集裡的圖、格子圖的一格從圖集切 */
async function loadFrameImage(url: string): Promise<{ image: CanvasImageSource; width: number; height: number }> {
  const cut = loadAtlasImage(url);
  if (cut) return cut;
  const img = new Image();
  img.src = url;
  await img.decode();
  return { image: img, width: img.naturalWidth, height: img.naturalHeight };
}

/**
 * 一串影格（圖片網址）→ 貼圖與每一格的範圍：
 * 都在圖集的同一頁時用那一頁；都是同一張格子圖的格時用那張圖；不然在畫布上排成一張（開發時的影格動畫）
 */
async function loadFrameList(urls: readonly string[]): Promise<ParticleFramesSource> {
  const list = urls.slice(0, MAX_PARTICLE_FRAMES);
  const regions = list.map((u) => atlasRegion(u));
  if (regions.length && regions.every((r) => r && r.page === regions[0]!.page)) {
    const page = regions[0]!.page;
    const texture = await loadPageTexture(new URL(page, document.baseURI).href);
    return { texture, frames: regions.map((r) => regionFrame(r!)) };
  }
  const refs = list.map(parseFrameRef);
  const sheet = refs[0] && refs[0].index !== null ? atlasSheet(refs[0].image) : null;
  if (sheet && refs.every((r) => r.image === refs[0].image && r.index !== null)) {
    const texture = await loadParticleTexture(refs[0].image);
    const img = texture.image as { width: number; height: number };
    const rects = sheetFrameRects(sheet, img.width, img.height);
    return {
      texture,
      frames: refs.map((r) => {
        const rect = rects[r.index!] ?? rects[0];
        return rectFrame(rect.x, rect.y, rect.w, rect.h, img.width, img.height);
      }),
    };
  }
  // 排成一張：每格一樣大（最大的那格），盡量接近正方形
  const images = await Promise.all(list.map(loadFrameImage));
  const cw = Math.max(1, ...images.map((i) => i.width));
  const ch = Math.max(1, ...images.map((i) => i.height));
  const cols = Math.ceil(Math.sqrt(images.length));
  const rows = Math.ceil(images.length / cols);
  const canvas = document.createElement('canvas');
  canvas.width = cols * cw;
  canvas.height = rows * ch;
  const g = canvas.getContext('2d')!;
  const frames = images.map((img, i) => {
    const x = (i % cols) * cw;
    const y = Math.floor(i / cols) * ch;
    g.drawImage(img.image, x, y);
    return rectFrame(x, y, img.width, img.height, canvas.width, canvas.height);
  });
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return { texture, frames };
}

/**
 * 載入發射器的貼圖與影格：
 * - frames.anim：圖集設定檔的影格動畫
 * - frames.cols／rows：貼圖是排好格子的圖
 * - 只有 texture：圖集裡的圖（打包後）用圖集的那一頁＋那一塊；格子圖的一格（'fx/boom.png#3'）；其他整張圖
 * @param texture 'builtin:名稱' 或圖片的網址
 * @param spec 影格的設定
 */
export function loadParticleFrames(
  texture: string | undefined,
  spec?: ParticleFramesSpec,
): Promise<ParticleFramesSource> {
  const key = framesKey(texture, spec);
  const ready = frameCache.get(key);
  if (ready) return Promise.resolve(ready);
  let p = frameLoading.get(key);
  if (p) return p;
  p = (async (): Promise<ParticleFramesSource> => {
    await atlasReady();
    if (spec?.anim) {
      const anim = atlasAnimation(spec.anim);
      if (!anim) throw new Error(`圖集裡沒有動畫「${spec.anim}」`);
      return loadFrameList(anim.frames);
    }
    if (!texture) return { texture: defaultParticleTexture(), frames: null };
    if (texture.startsWith(BUILTIN_PREFIX)) return { texture: await loadParticleTexture(texture), frames: null };
    if (spec?.cols && spec.rows) {
      const count = Math.min(spec.count ?? spec.cols * spec.rows, spec.cols * spec.rows, MAX_PARTICLE_FRAMES);
      // 打包後格子圖的每一格在圖集裡
      if (atlasRegion(`${texture}#0`)) return loadFrameList(Array.from({ length: count }, (_, i) => `${texture}#${i}`));
      const tex = await loadParticleTexture(texture);
      const img = tex.image as { width: number; height: number };
      const rects = sheetFrameRects({ cols: spec.cols, rows: spec.rows, count }, img.width, img.height);
      return { texture: tex, frames: rects.map((r) => rectFrame(r.x, r.y, r.w, r.h, img.width, img.height)) };
    }
    if (atlasRegion(texture) || parseFrameRef(texture).index !== null) return loadFrameList([texture]);
    return { texture: await loadParticleTexture(texture), frames: null };
  })().then(
    (source) => {
      frameCache.set(key, source);
      frameLoading.delete(key);
      return source;
    },
    (error: Error) => {
      frameLoading.delete(key);
      throw error;
    },
  );
  frameLoading.set(key, p);
  return p;
}

/**
 * 已經載入的貼圖與影格；還沒載入時 null
 * @param texture 'builtin:名稱' 或圖片的網址
 * @param spec 影格的設定
 */
export function particleFramesIfReady(
  texture: string | undefined,
  spec?: ParticleFramesSpec,
): ParticleFramesSource | null {
  if (!spec && texture && !atlasRegion(texture) && parseFrameRef(texture).index === null) {
    const tex = particleTextureIfReady(texture);
    return tex ? { texture: tex, frames: null } : null;
  }
  return frameCache.get(framesKey(texture, spec)) ?? null;
}

// 開發時圖集的設定改了：影格重新算
onAtlasChange(() => {
  frameCache.clear();
  frameLoading.clear();
});
