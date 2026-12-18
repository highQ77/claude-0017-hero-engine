import * as THREE from 'three';
import { MeshBasicNodeMaterial, WebGPURenderer } from 'three/webgpu';
import {
  Fn,
  Loop,
  abs,
  clamp,
  float,
  length,
  max,
  min,
  rtt,
  screenUV,
  select,
  step,
  texture as textureNode,
  uniform,
  uniformArray,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { type ShaderNode, tsl } from './tsl';
import { gaussianBlur } from 'three/examples/jsm/tsl/display/GaussianBlurNode.js';
import type { Engine, Plugin } from '../core/Engine';
import { createLogger } from '../core/Logger';
import type { EcsPlugin, Entity, World } from '../ecs';
import { AdaptiveResolution, type AdaptiveResolutionOptions } from './AdaptiveResolution';
import { Binding } from './Binding';
import { createCameraSpec, createMeshSpec, followShadowLights, lightSpec, sceneObjectSpec } from './bindings';
import { RenderResources, createGeometry, isGeometryDesc } from './descriptors';
import { loadMaterialFile, materialFilesOf } from './materialFile';
import { loadMeshFile, meshFilesOf } from './meshFile';
import { MeshGeometryKey } from '../scene/keys';
import { registerSceneCodecs, registerScenePreloader, registerSceneSettings } from '../scene/SceneFile';
import { DebugDraw } from './DebugDraw';
import { CameraRig } from './CameraRig';
import { ALL_LAYERS, CameraLayers, CameraViewport, LayerNames, RenderLayer } from './Layers';
import {
  getEnvironment,
  getSceneEnvironmentLayer,
  loadPanorama,
  setEnvironment,
  setSceneEnvironmentLayer,
} from './environment';
import { type ShadowQuality, setShadowQuality, shadowQuality } from './shadowQuality';
import { bakedLightingSystem } from './bakedLighting';
import { lightProbeSystem } from './lightProbes';
import { renderSettings } from './sceneSettings';
import { renderCodecs } from './sceneCodecs';
import { Camera, Light, MeshRenderer } from './components';
import { OrbitController, autoOrbitControl, type OrbitControlData } from './OrbitControls';
import { RenderKey } from './keys';
import { refractionBand } from './refraction';
export { RenderKey } from './keys';
export { refractionBand, refractionOffset } from './refraction';

const _size = new THREE.Vector2();
const _quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

const _fillColor = new THREE.Color();

/**
 * CSS 顏色 → sRGB 的 [r, g, b, a]（0～1）；看不懂時 null。透明度很低（幾乎透明）也當成沒有
 * @param css CSS 顏色（#rgb、#rrggbb、#rrggbbaa、rgb()、rgba()、顏色名稱）
 */
function parseFill(css: string): [number, number, number, number] | null {
  const v = css.trim();
  let alpha = 1;
  let base = v;
  const rgba = /^rgba?\(([^)]*)\)$/i.exec(v);
  if (rgba) {
    const parts = rgba[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length >= 4) alpha = parts[3].endsWith('%') ? Number.parseFloat(parts[3]) / 100 : Number(parts[3]);
    base = `rgb(${parts.slice(0, 3).join(',')})`;
  } else if (/^#[0-9a-f]{8}$/i.test(v)) {
    alpha = Number.parseInt(v.slice(7), 16) / 255;
    base = v.slice(0, 7);
  } else if (v === 'transparent') return null;
  if (!Number.isFinite(alpha) || alpha < 0.05) return null;
  try {
    _fillColor.setStyle(base, THREE.SRGBColorSpace);
  } catch {
    return null;
  }
  const c = _fillColor.getRGB(new THREE.Color(), THREE.SRGBColorSpace);
  return [c.r, c.g, c.b, Math.min(1, alpha)];
}

/**
 * 把介面疊到畫面的顏色上。shown：畫面上的顏色（已經轉成 sRGB）；ui：介面的緩衝區（線性、預乘 alpha）。
 * 介面先還原顏色、轉成 sRGB、再乘回 alpha，在 sRGB 空間混合（和一般網頁的半透明混合一樣）
 */
function compositeOverlay(
  shown: ShaderNode,
  ui: THREE.Texture,
  holes?: ScreenHoleUniforms,
  glass?: { regions: ScreenHoleUniforms; blurred: ShaderNode; sharp?: ShaderNode },
): ShaderNode {
  const { sRGBTransferOETF, mix } = tsl;
  const u = textureNode(ui, screenUV);
  const uiRgb = sRGBTransferOETF(u.rgb.div(max(u.a, 1e-5))).mul(u.a);
  const inv = u.a.oneMinus();
  // 毛玻璃（setBackdropBlur）：這些範圍裡，介面後面的 3D 畫面改用模糊過的；介面半透明的底色疊在上面
  const g = glass ? regionMask(glass.regions) : null;
  if (glass && g) {
    // 模糊很少的範圍（Liquid Glass）：用清楚的畫面（折射過的位置），模糊越多越接近模糊的畫面
    let behind = glass.blurred;
    if (glass.sharp) {
      const frost = clamp(topRegionOptics(glass.regions).w.div(CLEAR_BLUR), 0, 1);
      behind = mix(glass.sharp, glass.blurred, frost);
    }
    shown = mix(shown, behind, g.x);
  }
  // 畫面上的洞（setScreenHoles）：3D 畫面在洞裡變透明（預乘 alpha：顏色和 alpha 一起乘），露出畫布下面的網頁元素；
  // 介面照常疊在上面（介面自己在洞的範圍裡清掉了它下面的東西，之後畫的元件仍會蓋住網頁）。
  // 毛玻璃蓋在網頁上：網頁有代表顏色（fill）時不挖洞，顯示引擎模糊的畫面（網頁用代表顏色代替，和旁邊的毛玻璃連續、沒有接縫）；
  // 沒有代表顏色時照樣挖洞，網頁由瀏覽器模糊（2D 介面的網頁層在那裡放一塊 CSS backdrop-filter）
  let s = shown;
  if (holes) {
    const h = regionMask(holes);
    let cut = h.x;
    if (g) cut = cut.mul(float(1).sub(g.x.mul(step(h.y.add(0.5), g.y)).mul(h.z)));
    s = shown.mul(cut.oneMinus());
  }
  return vec4(uiRgb.add(s.rgb.mul(inv)), u.a.add(s.a.mul(inv)));
}

/** 毛玻璃範圍的上限（setBackdropBlur） */
export const MAX_BACKDROP_BLUR = 16;

/**
 * 自己的模糊半徑小於這個值（CSS 像素）的毛玻璃看得到清楚的畫面（Liquid Glass 幾乎透明）：
 * 0 是清楚的、這個值以上是模糊的，中間混合（模糊的畫面是低解析度做的，很小的模糊也會糊掉，所以另外取清楚的）
 */
const CLEAR_BLUR = 4;

/** 毛玻璃：模糊核的 sigma（固定；模糊的程度用取樣間距調整，不用重建著色器） */
const GLASS_SIGMA = 4;
/**
 * 毛玻璃：模糊在幾分之一的解析度做（越小越省、也越模糊）。
 * 實測（WebKit、2 倍像素比）：1/4 每幀約 3 ms，1/8 約 1 ms，模糊半徑 20 以上看不出差別
 */
const GLASS_SCALE = 0.125;
/** 毛玻璃逐層累積（setBackdropLayers）的解析度：很模糊，用更低的解析度就夠 */
const BACKDROP_SCALE = 0.125;
/**
 * 毛玻璃逐層模糊：最上面幾個毛玻璃圖層各自模糊「它下面的所有東西」；更下面的毛玻璃共用一份
 * （大多被上面的蓋住，看不出差別）。結構固定：開關視窗不用重建著色器，成本也不隨視窗數量增加
 */
const BACKDROP_STOPS = 4;
/** 每一段最多疊幾張圖層的貼圖（一次處理裡取樣；多的從最下面的開始省略） */
const BACKDROP_GROUP = 6;
/** 段數：最下面一段（第一個毛玻璃之下）＋下面的毛玻璃共用的一段＋每個最上面的毛玻璃一段 */
const BACKDROP_STAGES = BACKDROP_STOPS + 1;

/** 毛玻璃的一段：圖層範圍 [from, to)，與要填進前一段模糊的繪製順序範圍 (lo, hi]（null：不用） */
export interface BackdropBound {
  from: number;
  to: number;
  mix: [number, number] | null;
}

/**
 * 把圖層分成固定的 BACKDROP_STAGES 段（純計算，方便測試）：
 * 第 0 段＝第一個毛玻璃圖層之下；第 1 段＝下面的毛玻璃圖層（共用第 0 段的模糊）；
 * 之後每段的最後是最上面的毛玻璃之一（用前一段累積的畫面模糊）。最上面的 BACKDROP_STOPS 個毛玻璃圖層各自分段。
 * @param layerOrders 每個圖層的繪製順序（由下往上，遞增）
 * @param glassOrders 每個毛玻璃範圍的繪製順序（屬於 lo < order <= 圖層順序 的那個圖層）
 * @returns bounds：每一段的範圍（固定 BACKDROP_STAGES 個）；glassStage：每個毛玻璃要用第幾段的模糊
 */
export function partitionBackdrop(
  layerOrders: readonly number[],
  glassOrders: readonly number[],
): { bounds: BackdropBound[]; glassStage: number[] } {
  // 每一層的繪製順序範圍 (lo, hi]，與裡面有沒有毛玻璃
  const lo: number[] = [];
  let prev = -1;
  for (const o of layerOrders) {
    lo.push(prev);
    prev = Math.max(prev, o);
  }
  const layerOf = (o: number) => layerOrders.findIndex((order, k) => o > lo[k] && o <= order);
  const hasGlass = layerOrders.map((_, i) => glassOrders.some((o) => layerOf(o) === i));
  const glassIdx = hasGlass.flatMap((h, i) => (h ? [i] : []));
  const stops = glassIdx.slice(-BACKDROP_STOPS);
  const firstGlass = glassIdx[0] ?? layerOrders.length;
  const bounds: BackdropBound[] = [
    { from: 0, to: firstGlass, mix: null },
    { from: firstGlass, to: stops[0] ?? firstGlass, mix: null },
  ];
  if (bounds[1].to > bounds[1].from) bounds[1].mix = [lo[bounds[1].from], lo[bounds[1].to]];
  for (let j = 1; j < BACKDROP_STOPS; j++) {
    const a = stops[j - 1];
    const b = stops[j];
    if (a === undefined || b === undefined) bounds.push({ from: 0, to: 0, mix: null });
    else bounds.push({ from: a, to: b, mix: [lo[a], layerOrders[a]] });
  }
  // 每個毛玻璃用第幾段的模糊：最上面的毛玻璃 → 它前面那一段；下面的毛玻璃 → 第 0 段
  const glassStage = glassOrders.map((o) => {
    const j = stops.indexOf(layerOf(o));
    return j >= 0 ? j + 1 : 0;
  });
  return { bounds, glassStage };
}

/** 畫面上的洞的預設上限（RenderOptions.maxScreenHoles 可以調整） */
export const MAX_SCREEN_HOLES = 8;

/**
 * 畫面上的洞（CSS 像素，畫布左上角為原點）：介面合成時 3D 畫面在這裡變透明，露出畫布下面的 HTML 元素
 * （2D 介面的 <UIWeb> 用；見 RenderPlugin.setScreenHoles）
 */
export interface ScreenHole {
  /** 左上角 X（CSS 像素） */
  x: number;
  /** 左上角 Y（CSS 像素） */
  y: number;
  /** 寬（CSS 像素） */
  width: number;
  /** 高（CSS 像素） */
  height: number;
  /** 圓角半徑（CSS 像素，預設 0） */
  radius?: number;
  /** 透明的程度（0～1，預設 1：完全透明；淡入淡出時用） */
  strength?: number;
  /**
   * 繪製順序（越大越晚畫，預設 0）。洞和毛玻璃重疊時比較：毛玻璃比較晚畫（蓋在網頁上面）的地方不挖洞，
   * 改顯示模糊的 3D 畫面（引擎模糊不到畫布下面的網頁）
   */
  order?: number;
  /**
   * 洞裡網頁的代表顏色（CSS 顏色，通常是網頁元件的 background）。引擎看不到畫布下面的網頁，
   * 毛玻璃模糊下面的圖層時用這個顏色代替網頁，網頁旁邊的毛玻璃才會帶到它的顏色（沒有時當成透明）
   */
  fill?: string;
  /**
   * 毛玻璃才用：Liquid Glass 邊緣的折射（CSS 像素，邊緣最多偏移多少；0 或沒有：不折射）。
   * 邊緣附近像透鏡一樣，看到的是範圍外面一點的畫面被擠進來（見 refractedUV）
   */
  refraction?: number;
  /**
   * 毛玻璃才用：這個範圍自己的模糊半徑（CSS 像素；沒有時是 setBackdropBlur 的 blur）。
   * 小於 CLEAR_BLUR 的範圍看得到清楚的畫面（沒有分層繪製時，見 setBackdropBlur）
   */
  blur?: number;
}

/** 洞的著色器參數（節點）與它們的數值（每幀改數值，不用重建著色器） */
interface ScreenHoleUniforms {
  /** 每個洞：中心 x、y 與半寬、半高（CSS 像素） */
  rects: ShaderNode;
  /** 每個洞：圓角半徑、強度 */
  params: ShaderNode;
  /** 洞的數量 */
  count: ShaderNode;
  /** 畫面大小（CSS 像素） */
  size: ShaderNode;
  /** rects 的數值 */
  rectValues: THREE.Vector4[];
  /** params 的數值 */
  paramValues: THREE.Vector4[];
  /** count 的數值 */
  countValue: { value: number };
  /** size 的數值 */
  sizeValue: THREE.Vector2;
  /** 每個洞的代表顏色（sRGB 的 rgb，a：1 有顏色、0 沒有） */
  fills: ShaderNode;
  /** fills 的數值 */
  fillValues: THREE.Vector4[];
  /** 每個範圍的折射（毛玻璃用）：x 邊緣的偏移、y 折射帶的寬度、z 算法線用的圓角、w 自己的模糊半徑（CSS 像素） */
  optics: ShaderNode;
  /** optics 的數值 */
  opticsValues: THREE.Vector4[];
}

/** 建立洞的著色器參數 */
function createHoleUniforms(max: number): ScreenHoleUniforms {
  const rectValues = Array.from({ length: max }, () => new THREE.Vector4());
  const paramValues = Array.from({ length: max }, () => new THREE.Vector4());
  const sizeValue = new THREE.Vector2(1, 1);
  const fillValues = Array.from({ length: max }, () => new THREE.Vector4());
  const opticsValues = Array.from({ length: max }, () => new THREE.Vector4());
  const count = uniform(0, 'int');
  return {
    optics: uniformArray(opticsValues, 'vec4') as unknown as ShaderNode,
    opticsValues,
    fills: uniformArray(fillValues, 'vec4') as unknown as ShaderNode,
    fillValues,
    rects: uniformArray(rectValues, 'vec4') as unknown as ShaderNode,
    params: uniformArray(paramValues, 'vec4') as unknown as ShaderNode,
    count: count as unknown as ShaderNode,
    size: uniform(sizeValue) as unknown as ShaderNode,
    rectValues,
    paramValues,
    countValue: count as unknown as { value: number },
    sizeValue,
  };
}

/**
 * 這個像素在範圍裡的程度（x：0～1；圓角矩形的距離場，邊緣有一個像素的反鋸齒），
 * 蓋住這個像素的範圍裡最晚畫的繪製順序（y；沒有時 -1），與那個範圍有沒有代表顏色（z：fills 的 a）
 */
function regionMask(h: ScreenHoleUniforms): ShaderNode {
  return Fn(() => {
    const p = screenUV.mul(h.size);
    const m = float(0).toVar();
    const top = float(-1).toVar();
    const fill = float(0).toVar();
    Loop(h.count, ({ i }: { i: ShaderNode }) => {
      const r = h.rects.element(i) as ShaderNode;
      const k = h.params.element(i) as ShaderNode;
      const q = abs(p.sub(r.xy)).sub(r.zw).add(k.x);
      const d = length(max(q, 0))
        .add(min(max(q.x, q.y), 0))
        .sub(k.x);
      const a = clamp(float(0.5).sub(d), 0, 1).mul(k.y) as ShaderNode;
      m.assign(max(m, a));
      const later = a.greaterThan(0.01).and(k.z.greaterThan(top)) as ShaderNode;
      fill.assign(select(later, (h.fills.element(i) as ShaderNode).w, fill));
      top.assign(select(later, k.z, top));
    });
    return vec3(m, top, fill);
  })() as ShaderNode;
}
/**
 * 這個像素被「繪製順序比 order 晚」的洞蓋住的程度（0～1）。
 * 分層繪製的介面用：洞（網頁）比這一層晚畫時，這一層在洞裡不顯示（和整張畫在一起時網頁清掉它下面的東西一樣）
 */
function holeCoverAbove(h: ScreenHoleUniforms, order: ShaderNode): ShaderNode {
  return Fn(() => {
    const p = screenUV.mul(h.size);
    const m = float(0).toVar();
    Loop(h.count, ({ i }: { i: ShaderNode }) => {
      const r = h.rects.element(i) as ShaderNode;
      const k = h.params.element(i) as ShaderNode;
      const q = abs(p.sub(r.xy)).sub(r.zw).add(k.x);
      const d = length(max(q, 0))
        .add(min(max(q.x, q.y), 0))
        .sub(k.x);
      const a = clamp(float(0.5).sub(d), 0, 1)
        .mul(k.y)
        .mul(step(order.add(0.5), k.z));
      m.assign(max(m, a));
    });
    return m;
  })() as ShaderNode;
}

/** 蓋住這個像素、最晚畫的那個範圍的 params.w（沒有時 0；毛玻璃用第幾段的模糊） */
function topRegionW(h: ScreenHoleUniforms): ShaderNode {
  return Fn(() => {
    const p = screenUV.mul(h.size);
    const top = float(-1).toVar();
    const w = float(0).toVar();
    Loop(h.count, ({ i }: { i: ShaderNode }) => {
      const r = h.rects.element(i) as ShaderNode;
      const k = h.params.element(i) as ShaderNode;
      const q = abs(p.sub(r.xy)).sub(r.zw).add(k.x);
      const d = length(max(q, 0))
        .add(min(max(q.x, q.y), 0))
        .sub(k.x);
      const hit = d.lessThan(0.5).and(k.z.greaterThan(top));
      w.assign(select(hit as ShaderNode, k.w, w));
      top.assign(select(hit as ShaderNode, k.z, top));
    });
    return w;
  })() as ShaderNode;
}

/** 蓋住這個像素、最晚畫的那個範圍的 optics（沒有時全是 0） */
function topRegionOptics(h: ScreenHoleUniforms): ShaderNode {
  return Fn(() => {
    const p = screenUV.mul(h.size);
    const top = float(-1).toVar();
    const out = vec4(0, 0, 0, 0).toVar();
    Loop(h.count, ({ i }: { i: ShaderNode }) => {
      const r = h.rects.element(i) as ShaderNode;
      const k = h.params.element(i) as ShaderNode;
      const q = abs(p.sub(r.xy)).sub(r.zw).add(k.x);
      const d = length(max(q, 0))
        .add(min(max(q.x, q.y), 0))
        .sub(k.x);
      const hit = d.lessThan(0.5).and(k.z.greaterThan(top));
      out.assign(select(hit as ShaderNode, h.optics.element(i) as ShaderNode, out));
      top.assign(select(hit as ShaderNode, k.z, top));
    });
    return out;
  })() as ShaderNode;
}

/**
 * 毛玻璃取樣的位置（螢幕座標 0～1）：在有折射的範圍裡（optics.x > 0），靠近邊緣的像素往外偏移（沿著邊緣的法線），
 * 看到的是範圍外面一點的畫面被擠進來，像透鏡的邊緣（Liquid Glass）。蓋住這個像素、最晚畫的範圍決定怎麼折射
 */
function refractedUV(h: ScreenHoleUniforms): ShaderNode {
  const { max: vmax, normalize, sign, sqrt } = tsl;
  return Fn(() => {
    const p = screenUV.mul(h.size);
    const top = float(-1).toVar();
    const offset = vec2(0, 0).toVar();
    Loop(h.count, ({ i }: { i: ShaderNode }) => {
      const r = h.rects.element(i) as ShaderNode;
      const k = h.params.element(i) as ShaderNode;
      const o = h.optics.element(i) as ShaderNode;
      const rel = p.sub(r.xy);
      const q = abs(rel).sub(r.zw).add(k.x);
      const d = length(max(q, 0))
        .add(min(max(q.x, q.y), 0))
        .sub(k.x);
      // 法線：用比較大的圓角算（折射帶裡連續），朝外
      const qn = vmax(abs(rel).sub(r.zw).add(o.z), vec2(1e-3, 1e-3));
      const n = normalize(qn).mul(sign(rel));
      const t = clamp(float(1).add(d.div(max(o.y, 1e-3))), 0, 1);
      const amount = o.x.mul(float(1).sub(sqrt(float(1).sub(t.mul(t))))).mul(k.y);
      const hit = d.lessThan(0.5).and(k.z.greaterThan(top));
      offset.assign(select(hit as ShaderNode, n.mul(amount), offset));
      top.assign(select(hit as ShaderNode, k.z, top));
    });
    return clamp(p.add(offset).div(h.size), 0, 1);
  })() as ShaderNode;
}

/**
 * 這個像素在「繪製順序在 (lo, hi] 之間」、有代表顏色的洞裡時，最晚畫的那個洞的顏色（sRGB rgb）與程度（a）
 * （毛玻璃模糊下面的圖層時，用來代替引擎看不到的網頁）
 */
function holeFillInRange(h: ScreenHoleUniforms, lo: ShaderNode, hi: ShaderNode): ShaderNode {
  return Fn(() => {
    const p = screenUV.mul(h.size);
    const top = float(-1).toVar();
    const out = vec4(0, 0, 0, 0).toVar();
    Loop(h.count, ({ i }: { i: ShaderNode }) => {
      const r = h.rects.element(i) as ShaderNode;
      const k = h.params.element(i) as ShaderNode;
      const f = h.fills.element(i) as ShaderNode;
      const q = abs(p.sub(r.xy)).sub(r.zw).add(k.x);
      const d = length(max(q, 0))
        .add(min(max(q.x, q.y), 0))
        .sub(k.x);
      const a = clamp(float(0.5).sub(d), 0, 1).mul(k.y).mul(f.w) as ShaderNode;
      const inRange = k.z.greaterThan(lo.add(0.5)).and(k.z.lessThan(hi.add(0.5)));
      const hit = a.greaterThan(0.001).and(inRange).and(k.z.greaterThan(top));
      out.assign(select(hit as ShaderNode, vec4(f.xyz, a), out));
      top.assign(select(hit as ShaderNode, k.z, top));
    });
    return out;
  })() as ShaderNode;
}

/** 這個像素被「繪製順序在 (lo, hi] 之間」的範圍蓋住的程度（0～1；毛玻璃分給各介面圖層用） */
function rangeCover(h: ScreenHoleUniforms, lo: ShaderNode, hi: ShaderNode): ShaderNode {
  return Fn(() => {
    const p = screenUV.mul(h.size);
    const m = float(0).toVar();
    Loop(h.count, ({ i }: { i: ShaderNode }) => {
      const r = h.rects.element(i) as ShaderNode;
      const k = h.params.element(i) as ShaderNode;
      const q = abs(p.sub(r.xy)).sub(r.zw).add(k.x);
      const d = length(max(q, 0))
        .add(min(max(q.x, q.y), 0))
        .sub(k.x);
      const inRange = step(lo.add(0.5), k.z).mul(step(k.z, hi.add(0.5)));
      m.assign(max(m, clamp(float(0.5).sub(d), 0, 1).mul(inRange)));
    });
    return m;
  })() as ShaderNode;
}

/**
 * 毛玻璃後面的介面圖層（RenderPlugin.setBackdropLayers）：介面分層繪製時，每一層的貼圖與它在畫面上的位置。
 * 毛玻璃模糊的是「3D 畫面＋比它早畫的所有圖層」
 */
export interface BackdropLayer {
  /** 圖層的貼圖（2D 畫布的貼圖：上下翻轉、未預乘 alpha） */
  texture: THREE.Texture;
  /** 貼圖在畫面上的範圍（CSS 像素） */
  x: number;
  y: number;
  width: number;
  height: number;
  /** 透明度 */
  opacity: number;
  /** 這一層最後畫的東西的繪製順序 */
  order: number;
}

/** 一段裡的一張圖層貼圖的著色器參數（數值每幀更新，不用重建著色器） */
interface BackdropSlot {
  /** 目前的貼圖 */
  texture: THREE.Texture;
  /** 著色器裡取樣這張貼圖的節點（換貼圖時一起改） */
  nodes: { value: THREE.Texture }[];
  /** 貼圖在畫面上的範圍（CSS 像素） */
  rect: { value: THREE.Vector4 } & ShaderNode;
  opacity: { value: number } & ShaderNode;
  /** 這一層最後畫的東西的繪製順序（比它晚畫的網頁的位置不疊） */
  hi: { value: number } & ShaderNode;
  /** 前一層最後的繪製順序（這一層的網頁在 (lo, hi] 之間：用網頁的代表顏色填上） */
  lo: { value: number } & ShaderNode;
}

/** 一段：先在前一段的毛玻璃範圍填上前一段的模糊，再疊上這一段的圖層 */
interface BackdropStage {
  slots: BackdropSlot[];
  /** 前一段的模糊要填進哪些毛玻璃（繪製順序在 (lo, hi] 之間的） */
  mixLo: { value: number } & ShaderNode;
  mixHi: { value: number } & ShaderNode;
}

const EMPTY_TEXTURE = new THREE.Texture();

const log = createLogger('render');

/**
 * 繪製器：three.js 的 WebGPURenderer。瀏覽器不支援 WebGPU 時，它會自動改用 WebGL2 畫（render.gpuApi 是 'webgl2'），
 * 遊戲不用另外處理。材質是 three.js 的節點材質（一般的材質會自動轉換），自訂著色器用 TSL（見 @engine/shaders）
 */
export type EngineRenderer = WebGPURenderer;

/**
 * 是不是 WebGPURenderer（測試用的替身不是）
 * @param renderer 繪製器
 */
export function isWebGPURenderer(renderer: unknown): renderer is WebGPURenderer {
  // 只認 true（測試用的替身可能對任何屬性都回傳函式）
  return (renderer as { isWebGPURenderer?: unknown } | null)?.isWebGPURenderer === true;
}

/**
 * 接管繪製的函式（例如後製）：畫到目前的繪製目標（renderer.getRenderTarget()）。
 * 回傳 'encoded' 表示畫出來的已經是色調映射、轉成 sRGB 之後的顏色（RenderPlugin 不再轉換）
 */
export type DrawHandler = (
  scene: THREE.Scene,
  camera: THREE.Camera,
  overlay?: OverlayCompositor | null,
) => 'encoded' | 'composited' | undefined | void;

/**
 * 把疊加圖層（介面等）疊到畫面上的節點函式（setDrawHandler 時 compositesOverlays: true 才會拿到）。
 * 接管繪製的外掛在最後輸出的顏色（已經轉成 sRGB）上呼叫 composite，直接畫到畫布，回傳 'composited'：
 * 省下「先畫到全螢幕緩衝區、再合成一次」的成本
 */
export interface OverlayCompositor {
  /** 介面緩衝區換了時會變（用來判斷要不要重建） */
  readonly key: string;
  /**
   * color：畫面上的顏色（sRGB，vec4 節點）；回傳疊上介面後的顏色
   * @param color 畫面上的顏色（sRGB，vec4 節點）
   */
  composite(color: ShaderNode): ShaderNode;
}

/** 射線檢測的結果 */
export interface RaycastHit {
  /** 點到的實體 */
  entity: Entity;
  /** 點到的 three.js 物件 */
  object: THREE.Object3D;
  /** 點到的位置（世界座標） */
  point: THREE.Vector3;
  /** 從攝影機到點到的位置的距離 */
  distance: number;
  /** 打到的面的法線（若有） */
  normal: THREE.Vector3 | null;
  /** 點到的貼圖座標（0～1，左下為 0,0；幾何沒有 uv 時是 null）：例如換算成畫在貼圖上的位置 */
  uv: THREE.Vector2 | null;
}

/** RenderPlugin 的設定 */
export interface RenderOptions {
  /** 畫布放在哪個元素裡，預設 document.body（此時尺寸跟隨視窗） */
  container?: HTMLElement;
  /**
   * 畫面上的洞最多幾個（setScreenHoles；2D 介面的 <UIWeb> 同時顯示的數量），預設 8，最多 64。
   * 每個像素都要檢查每個洞，數量越多介面合成越慢（只在有洞時）
   */
  maxScreenHoles?: number;
  /** 使用既有的畫布 */
  canvas?: HTMLCanvasElement;
  /** 自行提供繪製器（例如設定不同的 WebGPURenderer，或測試用的替身） */
  renderer?: EngineRenderer;
  /** 反鋸齒（預設 true） */
  antialias?: boolean;
  /** 預設為裝置像素比，最高 2 */
  pixelRatio?: number;
  /** 背景顏色，null 為透明 */
  background?: THREE.ColorRepresentation | null;
  /** 啟用陰影 */
  shadows?: boolean;
  /**
   * 動態解析度：畫面跟不上目標 FPS 時自動降低繪製解析度，流暢時再慢慢調回來。
   * true 為目標 60 FPS；也可以傳設定。
   * 只降低 3D 場景的解析度（畫在較小的緩衝區再放大到畫布）；畫布本身維持原本的像素比，
   * 介面（UI2D 等疊加圖層）照樣以完整解析度繪製，文字維持清晰。
   */
  adaptiveResolution?: boolean | AdaptiveResolutionOptions;
  /** 固定尺寸；不給則自動跟隨容器 */
  size?: { width: number; height: number };
  /**
   * 攝影機繞轉控制：自動在目前的攝影機加上 OrbitControl（滑鼠拖曳轉動、滾輪縮放、右鍵平移）。
   * 使用者第一次操作前不會動攝影機。true 用預設設定；也可以傳設定（例如 { target, maxDistance }）。
   */
  orbitControls?: boolean | Partial<OrbitControlData>;
}

/** 控制攝影機的系統在 lateUpdate 的優先度（遊戲的 lateUpdate 系統預設 0，會先執行） */
export const ORBIT_CONTROL_PRIORITY = 900;

/** 陰影跟著攝影機（followShadows）用的暫存 */
const _followCenter = new THREE.Vector3();
const _followDir = new THREE.Vector3();
const _followPos = new THREE.Vector3();
const _followRight = new THREE.Vector3();
const _followUp = new THREE.Vector3();
const _followLight = new THREE.Vector3();
const _followRot = new THREE.Quaternion();
const _followMat = new THREE.Matrix4();

/** 同步 three.js 物件的優先度（使用者的 render 階段系統預設 0，會先執行） */
export const RENDER_SYNC_PRIORITY = 900;
/** 實際繪製的優先度 */
export const RENDER_DRAW_PRIORITY = 1000;
/** 攝影機跟隨的順序（lateUpdate：繞轉控制之後、Transform 系統之前） */
export const CAMERA_FOLLOW_PRIORITY = 950;
/** 攝影機晃動的順序（render：攝影機同步之後、繪製之前） */
export const CAMERA_SHAKE_PRIORITY = 950;

/**
 * 繪製外掛：把 ECS 中的網格、攝影機、燈光、任意物件同步到 three.js 並繪製。
 * 需先安裝 EcsPlugin 與 ScenePlugin。
 */
export class RenderPlugin implements Plugin {
  readonly name = 'render';
  readonly dependencies = ['ecs', 'scene'] as const;

  /** three.js 場景（扁平結構，位置由 Transform 決定） */
  readonly scene = new THREE.Scene();
  /** 除錯繪製：debug.line／ray／box／sphere／point／path（畫在畫面上，不是場景的一部分） */
  readonly debug = new DebugDraw();
  /** 繪製圖層的名稱與編號（RenderLayer、CameraLayers 用名字，這裡換成 three.js 的編號） */
  readonly layers = new LayerNames();
  /** 移除 RenderLayer 時要恢復成 default 的實體 */
  private readonly layerReset = new Set<Entity>();
  private offLayerHook: () => void = () => {};

  private _renderer: EngineRenderer | null = null;
  /** WebGPURenderer 要先非同步初始化，完成前不繪製 */
  private initialized = true;
  private _ready: Promise<void> = Promise.resolve();
  private ownsRenderer = false;
  private appendedCanvas = false;
  /** 取消登記場景檔存讀規則 */
  private offCodecs: () => void = () => {};
  private world: World | null = null;
  private ecs: EcsPlugin | null = null;
  private width = 1;
  private height = 1;
  private _activeCamera: Entity | null = null;
  private cleanupResize: (() => void) | null = null;
  private readonly raycaster = new THREE.Raycaster();
  private readonly ndc = new THREE.Vector2();
  private drawHandler: DrawHandler | null = null;
  /** 接管繪製的外掛會自己疊介面（setDrawHandler 的 compositesOverlays） */
  private handlerComposites = false;
  /** 接管繪製的外掛自己疊介面時，介面先畫到這裡 */
  private overlayFrame: { target: THREE.RenderTarget; compositor: OverlayCompositor } | null = null;
  /** 畫面上的洞（setScreenHoles）：介面合成時 3D 畫面變透明的地方 */
  private readonly holes: ScreenHoleUniforms;
  /** 毛玻璃的範圍（setBackdropBlur） */
  private readonly glass: ScreenHoleUniforms = createHoleUniforms(MAX_BACKDROP_BLUR);
  /** 毛玻璃的取樣間距（模糊半徑） */
  private readonly glassSpread = uniform(1);
  /** 目前有沒有毛玻璃（沒有時不做模糊，不花時間） */
  private glassActive = false;
  /** 有沒有幾乎不模糊的毛玻璃（Liquid Glass：要另外取清楚的畫面） */
  private glassClear = false;
  /**
   * 每秒最多畫幾幀（0：不限制，跟著螢幕更新）。畫面變化很慢時（例如閒置時只有桌布在慢慢流動）調低可以省電；
   * 遊戲暫停時補畫（draw()）不受影響
   */
  maxFrameRate = 0;
  private lastFrameTime = 0;
  /** 毛玻璃後面的介面圖層（依繪製順序；空的時候只模糊 3D 畫面） */
  private backdropLayers: BackdropLayer[] = [];
  /** 逐層模糊每一段的處理（著色器建立時記下，每幀依用到哪幾段開關：沒用到的不畫） */
  private backdropRuntime: {
    rtts: { autoUpdate: boolean }[];
    blurs: { updateBeforeType: string }[];
    ready: boolean;
  }[] = [];
  /** 逐層模糊每一段的著色器參數（固定 BACKDROP_STAGES 段） */
  private readonly backdropStages: BackdropStage[] = Array.from({ length: BACKDROP_STAGES }, () => ({
    slots: Array.from({ length: BACKDROP_GROUP }, () => ({
      texture: EMPTY_TEXTURE,
      nodes: [],
      rect: uniform(new THREE.Vector4()) as unknown as BackdropSlot['rect'],
      opacity: uniform(0) as unknown as BackdropSlot['opacity'],
      hi: uniform(2e9) as unknown as BackdropSlot['hi'],
      lo: uniform(2e9) as unknown as BackdropSlot['lo'],
    })),
    mixLo: uniform(2e9) as unknown as BackdropStage['mixLo'],
    mixHi: uniform(2e9) as unknown as BackdropStage['mixHi'],
  }));
  private adaptive: AdaptiveResolution | null = null;
  /** MeshRenderer 用描述建立的幾何、材質（共用、自動釋放） */
  readonly resources = new RenderResources();
  /** 3D 場景的解析度比例（動態解析度調整；1 = 和畫布一樣） */
  private _scale = 1;
  /** 降低解析度時，3D 場景先畫在這裡再放大到畫布 */
  private lowRes: {
    /** 3D 場景先畫在這裡 */
    target: THREE.RenderTarget;
    scene: THREE.Scene;
    camera: THREE.OrthographicCamera;
    material: THREE.Material;
    width: number;
    height: number;
  } | null = null;
  /** WebGPU 有介面時的緩衝區：3D 畫面、介面、合成用的平面（依色調映射方式） */
  private frame: {
    target: THREE.RenderTarget;
    ui: THREE.RenderTarget;
    quads: Map<string, THREE.Mesh>;
  } | null = null;
  private engine: Engine | null = null;
  private readonly overlays: { scene: THREE.Scene; camera: THREE.Camera; order: number }[] = [];
  private readonly beforeDrawListeners = new Set<() => void>();
  private readonly resizeListeners = new Set<(width: number, height: number) => void>();

  private meshes: Binding<unknown, THREE.Mesh> | null = null;
  private cameras: Binding<unknown, THREE.PerspectiveCamera | THREE.OrthographicCamera> | null = null;
  private cameraRig: CameraRig | null = null;
  private lights: Binding<unknown, THREE.Light> | null = null;
  private objects: Binding<unknown, THREE.Object3D> | null = null;

  /**
   * 所有 RenderPlugin 的預設選項（建構時的選項優先）。
   * 例如使用手冊的範例環境設定 RenderPlugin.defaults.orbitControls = { wheelNeedsFocus: true }，所有範例都能轉動攝影機。
   */
  static defaults: Partial<RenderOptions> = {};

  private readonly options: RenderOptions;
  private orbit: OrbitController | null = null;

  /**
   * @param options 放在哪個元素、畫布、反鋸齒、像素比、背景色、陰影、自動調整解析度、固定大小、攝影機滑鼠控制
   */
  constructor(options: RenderOptions = {}) {
    this.options = { ...RenderPlugin.defaults, ...options };
    this.holes = createHoleUniforms(this.maxScreenHoles);
  }

  /** 畫面上的洞最多幾個（RenderOptions.maxScreenHoles，預設 8） */
  get maxScreenHoles(): number {
    return Math.min(64, Math.max(1, Math.floor(this.options.maxScreenHoles ?? MAX_SCREEN_HOLES)));
  }

  /**
   * 陰影品質（off／low／medium／high／ultra，預設 high）：所有燈的陰影貼圖上限，low 時點光源不投射陰影，
   * off 時關掉所有陰影（見 shadowQuality.ts）。設定選單、慢的裝置用；場景設定 <lighting quality="…"/>
   */
  get shadowQuality(): ShadowQuality {
    return shadowQuality();
  }
  set shadowQuality(quality: ShadowQuality) {
    setShadowQuality(quality);
    if (this._renderer && this.options.shadows) this._renderer.shadowMap.enabled = quality !== 'off';
  }

  /** 這一幀經過的真實秒數（不受時間縮放影響；引擎還沒開始時 0）：真實光影的漸變用 */
  get frameDelta(): number {
    return this.engine?.time.unscaledDelta ?? 0;
  }

  /** three.js 繪製器（進階用途）：WebGPURenderer */
  get renderer(): EngineRenderer {
    if (!this._renderer) throw new Error('RenderPlugin 尚未安裝');
    return this._renderer;
  }

  /**
   * 實際用的圖形介面：'webgpu'，或 'webgl2'（瀏覽器不支援 WebGPU 時 WebGPURenderer 自動改用）。
   * 初始化完成（ready）之前是 null
   */
  get gpuApi(): 'webgpu' | 'webgl2' | null {
    const r = this._renderer;
    if (!r || !this.initialized || !isWebGPURenderer(r)) return null;
    return (r.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend ? 'webgpu' : 'webgl2';
  }

  /** 繪製器準備好了（WebGPURenderer 要非同步初始化；完成前不繪製）。初始化失敗時 reject */
  get ready(): Promise<void> {
    return this._ready;
  }

  /** 畫布的大小（CSS 像素） */
  get size(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  /** 畫面的寬高比 */
  get aspect(): number {
    return this.width / Math.max(this.height, 1);
  }

  /** 目前負責繪製的攝影機實體 */
  get activeCamera(): Entity | null {
    return this._activeCamera;
  }

  /**
   * 取得實體對應的 three.js 物件（例如要直接操作材質或做點選）
   * @param e 實體
   * @param kind 要哪一種：mesh（預設）、camera、light，或 object（任何物件）
   */
  getObject(e: Entity, kind: 'mesh' | 'camera' | 'light' | 'object' = 'mesh'): THREE.Object3D | undefined {
    const binding = { mesh: this.meshes, camera: this.cameras, light: this.lights, object: this.objects }[kind];
    return binding?.get(e);
  }

  /**
   * 讓有 CameraFollow 的攝影機下一幀直接跳到跟隨位置（傳送、切換場景之後，不要慢慢滑過去）
   * @param camera 攝影機的實體
   */
  snapCamera(camera: Entity): void {
    this.cameraRig?.snap(camera);
  }

  /**
   * 由 three.js 物件反查實體（點選用）
   * @param object three.js 物件（例如射線打到的）
   */
  entityOf(object: THREE.Object3D | null): Entity | null {
    for (let o = object; o; o = o.parent) {
      if (o.userData.entity !== undefined) return o.userData.entity as Entity;
    }
    return null;
  }

  /**
   * 從畫面座標發出射線，回傳所有打到的實體（由近到遠）。
   * ndcX、ndcY 為 -1~1（可直接用 input.pointer.ndcX / ndcY）。
   * 使用上一次繪製時的位置，也就是玩家眼睛看到的畫面。
   * @param ndcX 畫面 X（-1 左、1 右，可以用 input.pointer.ndcX）
   * @param ndcY 畫面 Y（-1 下、1 上）
   * @param filter 只留下符合的命中
   */
  raycast(ndcX: number, ndcY: number, filter?: (hit: RaycastHit) => boolean): RaycastHit[] {
    const camera = this._activeCamera !== null ? this.cameras?.get(this._activeCamera) : undefined;
    if (!camera) return [];
    this.raycaster.setFromCamera(this.ndc.set(ndcX, ndcY), camera);
    this.raycaster.layers.mask = camera.layers.mask; // 只選得到這台攝影機看得到的圖層
    const hits: RaycastHit[] = [];
    for (const i of this.raycaster.intersectObjects(this.scene.children, true)) {
      const entity = this.entityOf(i.object);
      if (entity === null) continue;
      const hit: RaycastHit = {
        entity,
        object: i.object,
        point: i.point,
        distance: i.distance,
        normal: i.face ? i.face.normal.clone().transformDirection(i.object.matrixWorld) : null,
        uv: i.uv ? i.uv.clone() : null,
      };
      if (!filter || filter(hit)) hits.push(hit);
    }
    return hits;
  }

  /**
   * 點選：回傳最近的一個實體
   * @param ndcX 畫面 X（-1 左、1 右，可以用 input.pointer.ndcX）
   * @param ndcY 畫面 Y（-1 下、1 上）
   * @param filter 只考慮符合的命中
   */
  pick(ndcX: number, ndcY: number, filter?: (hit: RaycastHit) => boolean): RaycastHit | null {
    return this.raycast(ndcX, ndcY, filter)[0] ?? null;
  }

  /**
   * 設定畫布大小（固定尺寸時用；預設跟著容器）
   * @param width 寬（CSS 像素）
   * @param height 高（CSS 像素）
   */
  setSize(width: number, height: number): void {
    this.width = Math.max(1, Math.floor(width));
    this.height = Math.max(1, Math.floor(height));
    this._renderer?.setSize(this.width, this.height);
    for (const listener of [...this.resizeListeners]) listener(this.width, this.height);
    // 改尺寸會清空畫布：立刻補畫一次（遊戲暫停時畫面才不會變黑）
    if (this.cameras) this.draw();
  }

  /**
   * 每次畫面繪製前呼叫（3D 畫面與介面之前）。例如更新要給 3D 物件用的貼圖：
   * 在這裡更新，同一幀就看得到。回傳取消監聽的函式。
   * @param listener 每次繪製前呼叫
   */
  onBeforeDraw(listener: () => void): () => void {
    this.beforeDrawListeners.add(listener);
    return () => this.beforeDrawListeners.delete(listener);
  }

  /**
   * 監聽畫面尺寸改變（CSS 像素）
   * @param listener 尺寸改變時呼叫：寬、高（CSS 像素）
   */
  onResize(listener: (width: number, height: number) => void): () => void {
    this.resizeListeners.add(listener);
    return () => this.resizeListeners.delete(listener);
  }

  /**
   * 接管實際繪製（例如後製外掛）。傳 null 恢復成直接繪製。
   * 同時只能有一個接管者。
   * @param handler 接管繪製的函式；null 恢復成直接繪製
   * @param options 是否由接管者自己疊加介面
   */
  setDrawHandler(
    handler: DrawHandler | null,
    options: {
      /** true：接管者自己把疊加圖層（介面等）疊到畫面上（handler 會拿到 overlay） */
      compositesOverlays?: boolean;
    } = {},
  ): void {
    if (handler && this.drawHandler && handler !== this.drawHandler) {
      throw new Error('已經有其他外掛接管繪製');
    }
    this.drawHandler = handler;
    this.handlerComposites = !!handler && !!options.compositesOverlays;
  }

  /**
   * 疊加圖層：在 3D 畫面（含後製）之後繪製，例如 2D 介面。
   * order 小的先畫。回傳移除函式。
   * @param scene 要疊上去的場景
   * @param camera 繪製它的攝影機
   * @param order 順序：小的先畫
   */
  addOverlay(scene: THREE.Scene, camera: THREE.Camera, order = 0): () => void {
    const entry = { scene, camera, order };
    this.overlays.push(entry);
    this.overlays.sort((a, b) => a.order - b.order);
    return () => {
      const i = this.overlays.indexOf(entry);
      if (i !== -1) this.overlays.splice(i, 1);
    };
  }

  /** 3D 場景的繪製像素比（動態解析度會調整它；後製用它配置緩衝區） */
  get pixelRatio(): number {
    return (this._renderer?.getPixelRatio() ?? 1) * this._scale;
  }

  /** 畫布的像素比（固定；介面等疊加圖層用這個解析度繪製） */
  get canvasPixelRatio(): number {
    return this._renderer?.getPixelRatio() ?? 1;
  }

  /** 3D 場景相對於畫布的解析度比例（1 = 一樣清晰） */
  get renderScale(): number {
    return this._scale;
  }

  /**
   * 固定 3D 場景的解析度比例（0.1～1；介面維持畫布的解析度，一樣清晰）。
   * 畫面很柔和、不需要細節時（例如漸層的桌布）調低可以省下大量繪製成本；開啟動態解析度時由它自動調整
   */
  set renderScale(value: number) {
    const v = Math.min(1, Math.max(0.1, value));
    if (v === this._scale) return;
    this._scale = v;
    for (const listener of [...this.resizeListeners]) listener(this.width, this.height); // 通知後製重新配置緩衝區
  }

  /** 動態解析度（沒有開啟時為 null） */
  get adaptiveResolution(): AdaptiveResolution | null {
    return this.adaptive;
  }

  private adaptResolution(realDelta: number): void {
    const ratio = this.adaptive?.update(realDelta);
    if (ratio === null || ratio === undefined || !this._renderer) return;
    // 畫布不變，只改 3D 場景的解析度比例（介面維持清晰）
    this._scale = Math.min(1, ratio / this._renderer.getPixelRatio());
    for (const listener of [...this.resizeListeners]) listener(this.width, this.height); // 通知後製重新配置緩衝區
  }

  /**
   * 直接繪製（沒有後製）且解析度降低時：3D 場景畫在較小的繪製目標（線性色彩、還沒色調映射），
   * 再用節點材質放大鋪滿畫面；色調映射、顏色轉換在鋪滿時才做（和直接畫到畫面一樣）。
   */
  private drawLowRes(renderer: EngineRenderer, camera: THREE.Camera): void {
    const sw = Math.max(1, Math.round(this.width * this.pixelRatio));
    const sh = Math.max(1, Math.round(this.height * this.pixelRatio));
    if (!this.lowRes || this.lowRes.width !== sw || this.lowRes.height !== sh) {
      this.disposeLowRes();
      // 反鋸齒：和直接畫到畫面一樣
      const samples = (this.options.antialias ?? true) ? 4 : 0;
      const target = new THREE.RenderTarget(sw, sh, { type: THREE.HalfFloatType, depthBuffer: true, samples });
      target.texture.minFilter = target.texture.magFilter = THREE.LinearFilter;
      const material = new MeshBasicNodeMaterial({ depthTest: false, depthWrite: false });
      // 用螢幕座標取樣：WebGPU 與 WebGL2（WebGPURenderer 的備援）的繪製目標上下方向不同，screenUV 兩邊都對
      material.colorNode = textureNode(target.texture, screenUV);
      const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
      quad.frustumCulled = false;
      const scene = new THREE.Scene();
      scene.add(quad);
      const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      this.lowRes = { target, scene, camera: cam, material, width: sw, height: sh };
    }
    const lr = this.lowRes;
    const output = renderer.getRenderTarget();
    renderer.setRenderTarget(lr.target);
    renderer.render(this.scene, camera);
    renderer.setRenderTarget(output);
    renderer.render(lr.scene, lr.camera);
  }

  private disposeLowRes(): void {
    if (!this.lowRes) return;
    this.lowRes.target.dispose();
    this.lowRes.material.dispose();
    (this.lowRes.scene.children[0] as THREE.Mesh).geometry.dispose();
    this.lowRes = null;
  }

  /** 引擎狀態（暫停時疊加圖層需要自己補畫） */
  get engineState(): string {
    return this.engine?.state ?? 'idle';
  }

  /** 目前負責繪製的 three.js 攝影機 */
  get activeCameraObject(): THREE.Camera | undefined {
    return this._activeCamera !== null ? this.cameras?.get(this._activeCamera) : undefined;
  }

  /**
   * 陰影範圍跟著攝影機的平行光（Light.shadowFollow）：把燈光搬到攝影機前方（方向不變，照明一樣），
   * 陰影的正交範圍就涵蓋攝影機附近。位置對齊陰影貼圖的像素，攝影機移動時陰影邊緣不會閃
   */
  private followShadows(camera: THREE.Camera): void {
    if (!followShadowLights.size) return;
    camera.getWorldPosition(_followCenter);
    camera.getWorldDirection(_followDir);
    for (const light of followShadowLights) {
      if (!light.parent) continue;
      const area = (light.userData.shadowArea as number) || 20;
      // 範圍的中心在攝影機前方 1/4 個範圍
      const center = _followPos.copy(_followCenter).addScaledVector(_followDir, area / 4);
      light.updateMatrixWorld(true);
      _followRot.setFromRotationMatrix(light.matrixWorld);
      const right = _followRight.set(1, 0, 0).applyQuaternion(_followRot);
      const up = _followUp.set(0, 1, 0).applyQuaternion(_followRot);
      const dir = _followLight.set(0, 0, -1).applyQuaternion(_followRot);
      // 對齊陰影貼圖的像素（燈光座標的 x、y）
      const texel = area / Math.max(1, light.shadow.mapSize.x);
      const cx = Math.round(center.dot(right) / texel) * texel;
      const cy = Math.round(center.dot(up) / texel) * texel;
      const cz = center.dot(dir);
      center.copy(right).multiplyScalar(cx).addScaledVector(up, cy).addScaledVector(dir, cz);
      // 燈光放在中心「往光源方向」一個範圍遠（擋光的東西在範圍內才有影子）
      const world = center.addScaledVector(dir, -area);
      const parentInv = _followMat.copy(light.parent.matrixWorld).invert();
      const local = world.applyMatrix4(parentInv);
      light.matrix.setPosition(local);
      light.matrixWorldNeedsUpdate = true;
      light.updateMatrixWorld(true);
      const cam = light.shadow.camera;
      cam.near = 0.1;
      cam.far = area * 2.5;
      cam.updateProjectionMatrix();
    }
  }

  /**
   * 預先編譯場景裡所有材質的著色器與繪製管線（WebGPU 第一次畫到某個材質時要編譯，畫面會卡一下）。
   * 在載入畫面的最後呼叫（場景、模型都載入之後），進遊戲後就不會在第一次看到某個東西時卡頓。
   *
   * 同一種組合（材質、頂點屬性、實例化、陰影）的網格共用同一個繪製管線，所以每一種只編譯一個代表：
   * 植被、樹林這種成千上萬個網格的場景也很快，而且看不到的（隱藏的、在攝影機後面的）也一起編譯好。
   * 繪製器還沒初始化完時先等它；沒有攝影機時用一台暫時的攝影機
   * @param options onProgress：每編譯好一批時呼叫（已完成、總共幾種）；everything：整個場景照原本的方式編譯
   *   （只編譯看得到的，每個網格都處理，比較慢）
   * @example
   * await render.precompile({ onProgress: (done, total) => bar.set(done / total) });
   */
  async precompile(options: PrecompileOptions = {}): Promise<void> {
    await this.ready;
    const r = this._renderer as {
      compileAsync?: (s: THREE.Object3D, c: THREE.Camera, target?: THREE.Scene) => Promise<unknown>;
    } | null;
    if (!r?.compileAsync) return;
    // 實體的網格、Transform 還沒同步到 three.js 的物件（還沒畫過第一幀）：先同步一次
    if (this.world) this.sync();
    const camera = this.activeCameraObject ?? new THREE.PerspectiveCamera();
    if (options.everything) {
      await r.compileAsync(this.scene, camera);
      options.onProgress?.(1, 1);
      return;
    }
    this.scene.updateMatrixWorld(true);
    const reps = precompileRepresentatives(this.scene);
    const cam = camera.clone();
    cam.layers.enableAll();
    const total = reps.length;
    let done = 0;
    options.onProgress?.(0, total);
    // 全部一起開始（WebGPU 的管線在背景平行編譯，大的著色器不會擋住小的），好一個算一個
    await Promise.all(
      reps.map(async (o) => {
        // 暫時看得到、不做視錐剔除（隱藏的植被區塊、攝影機後面的也編譯），編譯完還原
        const { visible, frustumCulled } = o;
        o.visible = true;
        o.frustumCulled = false;
        try {
          await r.compileAsync!(o, cam, this.scene);
        } finally {
          o.visible = visible;
          o.frustumCulled = frustumCulled;
          options.onProgress?.(++done, total);
        }
      }),
    );
  }

  /**
   * @param engine 引擎
   */
  install(engine: Engine): void {
    this.engine = engine;
    const ecs = engine.getPlugin<EcsPlugin>('ecs')!;
    const world = ecs.world;
    this.ecs = ecs;
    this.world = world;
    const opts = this.options;

    // 繪製器：WebGPURenderer（瀏覽器不支援 WebGPU 時它會自動改用 WebGL2）
    this.ownsRenderer = !opts.renderer;
    const renderer: EngineRenderer =
      opts.renderer ?? new WebGPURenderer({ canvas: opts.canvas, antialias: opts.antialias ?? true });
    this._renderer = renderer;
    if (isWebGPURenderer(renderer) && !(renderer as { _initialized?: boolean })._initialized) {
      // WebGPURenderer 要先非同步初始化（取得 GPU）；完成前 draw() 不繪製
      this.initialized = false;
      this._ready = renderer.init().then(
        () => {
          this.initialized = true;
          log.info(
            `繪製方式：WebGPURenderer（${this.gpuApi === 'webgpu' ? 'WebGPU' : '這個瀏覽器不支援 WebGPU，改用 WebGL2'}）`,
          );
        },
        (error: unknown) => {
          log.error('WebGPURenderer 初始化失敗（瀏覽器不支援 WebGPU，也不支援 WebGL2？）', error);
          throw error;
        },
      );
      this._ready.catch(() => {}); // 沒人等的時候不要出現「未處理的 Promise 錯誤」：上面已經記錄
    }
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio : 1;
    renderer.setPixelRatio(opts.pixelRatio ?? Math.min(dpr, 2));
    if (opts.shadows) {
      renderer.shadowMap.enabled = true;
      // three.js r186 起 PCFShadowMap 就是柔和陰影（PCFSoftShadowMap 已移除，用它會出現警告）
      renderer.shadowMap.type = THREE.PCFShadowMap;
    }
    if (opts.background !== null) this.scene.background = new THREE.Color(opts.background ?? 0x111111);

    // 畫布放進頁面、尺寸
    const container = opts.container ?? (typeof document !== 'undefined' ? document.body : undefined);
    if (container && !renderer.domElement.parentElement) {
      container.appendChild(renderer.domElement);
      this.appendedCanvas = true;
    }
    if (opts.size) this.setSize(opts.size.width, opts.size.height);
    else if (container) this.followContainer(container);

    // 綁定
    this.meshes = new Binding(world, this.scene, createMeshSpec(this.resources));
    this.cameras = new Binding(
      world,
      this.scene,
      createCameraSpec((e) => this.cameraAspect(e)),
    );
    this.lights = new Binding(world, this.scene, lightSpec);
    this.objects = new Binding(world, this.scene, sceneObjectSpec);

    world.setResource(RenderKey, this);
    // 場景檔的存讀規則（有安裝場景外掛時）
    const offCodecs = registerSceneCodecs(world, renderCodecs);
    const offSettings = registerSceneSettings(
      world,
      renderSettings(
        () => this.scene,
        {
          get: () => getEnvironment(this),
          set: (s) => setEnvironment(this, s),
          layer: {
            get: () => getSceneEnvironmentLayer(this, 'scene'),
            set: (v) => setSceneEnvironmentLayer(this, 'scene', v),
          },
        },
        { get: () => this.shadowQuality, set: (q) => (this.shadowQuality = q) },
      ),
    );
    // 載入場景檔時先下載場景設定 environment 的全景圖（場景開始時就有天空）
    const offPreload = registerScenePreloader((data) => {
      const env = data.settings?.environment as { skyMode?: unknown; hdr?: unknown } | undefined;
      return env && env.skyMode === 'hdr' && typeof env.hdr === 'string' && env.hdr
        ? loadPanorama(env.hdr).catch(() => {})
        : undefined;
    });
    // 網格檔（幾何描述 { mesh }，程序生成工具烘焙的）：先下載，建立實體時就有幾何
    const offMeshPreload = registerScenePreloader((data) => {
      const urls = meshFilesOf(data);
      return urls.length ? Promise.all(urls.map((u) => loadMeshFile(u))) : undefined;
    });
    // 材質檔（材質描述 { material }，材質編輯器存的）：先下載，物件一出現就是正確的材質
    const offMaterialPreload = registerScenePreloader((data) => {
      const urls = materialFilesOf(data);
      return urls.length ? Promise.all(urls.map((u) => loadMaterialFile(u).catch(() => {}))) : undefined;
    });
    this.offCodecs = () => {
      offCodecs();
      offSettings();
      offPreload();
      offMeshPreload();
      offMaterialPreload();
    };
    // 提供實體的網格幾何給其他模組（例如物理從網格建立碰撞體），它們不必依賴繪製模組
    world.setResource(MeshGeometryKey, {
      geometryOf: (e) => {
        const source = world.get(e, MeshRenderer)?.geometry;
        if (!source) return null;
        return isGeometryDesc(source)
          ? { geometry: createGeometry(source), temporary: true }
          : { geometry: source, temporary: false };
      },
    });
    if (opts.adaptiveResolution) {
      const settings = opts.adaptiveResolution === true ? {} : opts.adaptiveResolution;
      this.adaptive = new AdaptiveResolution(renderer.getPixelRatio(), settings);
    }
    ecs.addSystem({
      name: 'render-sync',
      phase: 'render',
      priority: RENDER_SYNC_PRIORITY,
      run: (_w, time) => {
        this.adaptResolution(time.realDelta);
        this.sync();
      },
    });
    // 烘焙的光影（BakedLighting）：模型載入完成、設定改了就套用
    const baked = bakedLightingSystem(world, (e) => this.getObject(e, 'object') ?? this.getObject(e, 'mesh'));
    ecs.addSystem({
      name: 'baked-lighting',
      phase: 'render',
      priority: RENDER_SYNC_PRIORITY + 1,
      run: () => baked(performance.now() / 1000),
    });
    // 光照探針（LightProbeGrid）：依攝影機的位置換環境光
    const probes = lightProbeSystem(world, this);
    ecs.addSystem({ name: 'light-probes', phase: 'render', priority: RENDER_SYNC_PRIORITY + 2, run: probes });
    ecs.addSystem({
      name: 'render-draw',
      phase: 'render',
      priority: RENDER_DRAW_PRIORITY,
      run: () => {
        if (this.frameDue()) this.draw();
      },
    });

    // 移除 RenderLayer：下一次同步時恢復成 default 圖層
    this.offLayerHook = world.onRemove(RenderLayer, (e) => this.layerReset.add(e));

    // 攝影機跟隨（CameraFollow）與晃動（CameraShake、shakeCamera）
    const rig = (this.cameraRig = new CameraRig(world));
    ecs.addSystem({
      name: 'camera-follow',
      phase: 'lateUpdate',
      priority: CAMERA_FOLLOW_PRIORITY,
      run: (_w, time) => rig.updateFollow(time.delta),
    });
    ecs.addSystem({
      name: 'camera-shake',
      phase: 'render',
      priority: CAMERA_SHAKE_PRIORITY,
      run: (_w, time) => rig.updateShake(time.delta, (e) => this.cameras?.get(e)),
    });

    // 攝影機繞轉控制（畫布要能接收事件；測試用的替身繪製器沒有）
    const canvas = renderer.domElement as HTMLCanvasElement | undefined;
    if (typeof window !== 'undefined' && typeof canvas?.addEventListener === 'function') {
      this.orbit = new OrbitController(world, canvas, () => this._activeCamera ?? this.pickCamera());
      const auto = opts.orbitControls;
      ecs.addSystem({
        name: 'orbit-control',
        phase: 'lateUpdate',
        priority: ORBIT_CONTROL_PRIORITY,
        run: (w, time) => {
          if (auto) {
            const cam = this._activeCamera ?? this.pickCamera();
            if (cam !== null) autoOrbitControl(w, cam, auto === true ? {} : auto);
          }
          this.orbit?.update(time.realDelta);
        },
      });
    }
  }

  uninstall(): void {
    this.offCodecs();
    this.offCodecs = () => {};
    this.ecs?.removeSystem('render-draw').removeSystem('render-sync');
    this.ecs?.removeSystem('camera-follow').removeSystem('camera-shake');
    this.cameraRig?.dispose();
    this.cameraRig = null;
    this.offLayerHook();
    this.offLayerHook = () => {};
    this.layerReset.clear();
    if (this.orbit) {
      this.ecs?.removeSystem('orbit-control');
      this.orbit.dispose();
      this.orbit = null;
    }
    for (const b of [this.meshes, this.cameras, this.lights, this.objects]) b?.dispose();
    this.meshes = this.cameras = this.lights = this.objects = null;
    this.cleanupResize?.();
    this.cleanupResize = null;
    this.drawHandler = null;
    this.resizeListeners.clear();
    this.overlays.length = 0;
    this.debug.object.removeFromParent();
    this.debug.clear();
    this.disposeLowRes();
    this.disposeFrames();
    this.resources.dispose();
    if (this.world?.getResource(RenderKey) === this) {
      this.world.removeResource(RenderKey);
      this.world.removeResource(MeshGeometryKey);
    }
    if (this._renderer) {
      if (this.appendedCanvas) this._renderer.domElement.remove();
      if (this.ownsRenderer) this._renderer.dispose();
    }
    this._renderer = null;
    this.world = this.ecs = null;
  }

  /** 把 ECS 資料同步到 three.js 物件 */
  sync(): void {
    this.meshes!.sync();
    this.cameras!.sync();
    this.lights!.sync();
    this.objects!.sync();
    this.syncLayers();
    this.resources.sweep(); // 沒有實體在用的描述資源（例如剛換完場景）
    this._activeCamera = this.pickCamera();
  }

  /** 攝影機的寬高比：畫在一塊範圍裡的（CameraViewport）用那塊範圍的比例 */
  private cameraAspect(e: Entity): number {
    const v = this.world?.get(e, CameraViewport);
    if (!v) return this.aspect;
    return (v.width * this.width) / Math.max(v.height * this.height, 1);
  }

  /** 把 RenderLayer、CameraLayers 套用到 three.js 物件（模型的子物件也一起） */
  private syncLayers(): void {
    const world = this.world!;
    const apply = (e: Entity, mask: number) => {
      for (const b of [this.meshes, this.objects, this.lights]) {
        const obj = b?.get(e);
        if (obj) obj.traverse((o) => void (o.layers.mask = mask));
      }
    };
    for (const e of this.layerReset) if (world.isAlive(e) && !world.has(e, RenderLayer)) apply(e, 1);
    this.layerReset.clear();
    world.query([RenderLayer]).each((e, l) => apply(e, this.layers.mask(l.layers)));
    // 燈光預設照亮所有圖層（three.js 也用圖層過濾燈光：不這樣做的話，只畫其他圖層的攝影機會看不到光）
    world.query([Light]).each((e) => {
      if (world.has(e, RenderLayer)) return;
      const light = this.lights?.get(e);
      if (light) light.layers.mask = ALL_LAYERS;
    });
    world.query([Camera]).each((e) => {
      const cam = this.cameras?.get(e);
      if (!cam) return;
      const l = world.get(e, CameraLayers);
      cam.layers.mask = l ? this.layers.mask(l.layers) : 1;
    });
  }

  /** 畫一幀（平常由主迴圈自動呼叫）；WebGPURenderer 初始化完成前不畫 */
  draw(): void {
    if (!this.initialized) return;
    const renderer = this.renderer;
    for (const listener of [...this.beforeDrawListeners]) listener();
    this.holes.sizeValue.set(this.width, this.height);
    this.glass.sizeValue.set(this.width, this.height);
    const camera = this.activeCameraObject;
    if (camera) this.followShadows(camera);
    if (this.debug.object.parent !== this.scene) this.scene.add(this.debug.object);
    this.debug._beforeDraw();
    // 接管繪製的外掛（後製）自己疊介面：介面先畫好，後製最後輸出時一起寫到畫布（不用再多一個全螢幕緩衝區與合成）。
    // 有額外的畫面（CameraViewport）時不行：它們要畫在 3D 畫面之後、介面之前
    if (
      camera &&
      this.drawHandler &&
      this.handlerComposites &&
      this.overlays.length &&
      isWebGPURenderer(renderer) &&
      !this.hasViewports()
    ) {
      const overlay = this.overlayCompositor(renderer as WebGPURenderer);
      (renderer as WebGPURenderer).setRenderTarget(null);
      if (this.drawHandler(this.scene, camera, overlay) === 'composited') {
        this.debug._afterDraw();
        return;
      }
    }
    // WebGPU 有介面時：3D 畫面先畫到自己的緩衝區，最後一次寫到畫布（見 drawFrameWebGPU）
    const frame = this.overlays.length && isWebGPURenderer(renderer) ? this.frameTarget(renderer) : null;
    if (frame) (renderer as WebGPURenderer).setRenderTarget(frame);
    let encoded = false;
    if (!camera) renderer.clear();
    else if (this.drawHandler) encoded = this.drawHandler(this.scene, camera) === 'encoded';
    else if (this._scale < 1) this.drawLowRes(renderer, camera);
    else {
      this.disposeLowRes();
      renderer.render(this.scene, camera);
    }
    this.drawViewports(renderer);
    if (frame) this.drawFrameWebGPU(renderer as WebGPURenderer, frame, encoded);
    else if (this.overlays.length) {
      // 疊加圖層：不清除畫面，直接畫在上面
      const autoClear = renderer.autoClear;
      renderer.autoClear = false;
      renderer.setRenderTarget?.(null);
      for (const o of this.overlays) renderer.render(o.scene, o.camera);
      renderer.autoClear = autoClear;
    }
    this.debug._afterDraw(); // 只畫一幀的拿掉
  }

  /**
   * 設定畫面上的洞：介面（疊加圖層）合成時，3D 畫面在這些範圍裡變透明，露出畫布下面的 HTML 元素；
   * 介面照常疊在上面。2D 介面的 <UIWeb>（網頁元件）用它；最多 maxScreenHoles 個，多的忽略。
   * 只在有疊加圖層（介面）時有效；下一次繪製時生效。
   * @param holes 洞的範圍（CSS 像素，畫布左上角為原點）；空陣列表示沒有洞
   */
  setScreenHoles(holes: readonly ScreenHole[]): void {
    const n = Math.min(holes.length, this.holes.rectValues.length);
    const rects = this.holes.rectValues;
    const params = this.holes.paramValues;
    for (let i = 0; i < n; i++) {
      const h = holes[i];
      const hw = Math.max(0, h.width) / 2;
      const hh = Math.max(0, h.height) / 2;
      rects[i].set(h.x + hw, h.y + hh, hw, hh);
      params[i].set(Math.min(h.radius ?? 0, hw, hh), Math.min(1, Math.max(0, h.strength ?? 1)), h.order ?? 0, 0);
      const fill = this.holes.fillValues[i];
      const c = h.fill ? parseFill(h.fill) : null;
      if (c) fill.set(c[0], c[1], c[2], c[3]);
      else fill.set(0, 0, 0, 0);
    }
    this.holes.countValue.value = n;
  }

  /**
   * 著色器節點：這個像素被「繪製順序比 order 晚」的洞（setScreenHoles）蓋住的程度（0～1）。
   * 介面分層繪製時，下面的圖層在網頁的位置要變透明（網頁比它晚畫）
   * @param order 這一層最後畫的東西的繪製順序（uniform 節點）
   */
  screenHoleCoverAbove(order: ShaderNode): ShaderNode {
    return holeCoverAbove(this.holes, order);
  }

  /**
   * 著色器節點：這個像素被「繪製順序比 order 晚」的毛玻璃（setBackdropBlur）蓋住的程度（0～1）。
   * 介面圖層在比它晚畫的毛玻璃下面要變透明，只顯示模糊過的（setBackdropLayers）
   * @param order 這一層最後畫的東西的繪製順序（uniform 節點）
   */
  screenGlassCoverAbove(order: ShaderNode): ShaderNode {
    return holeCoverAbove(this.glass, order);
  }

  /**
   * 設定毛玻璃的範圍：介面（疊加圖層）合成時，這些範圍裡介面後面的 3D 畫面變模糊（介面半透明的底色疊在上面）。
   * 2D 介面元件的 backdropBlur 屬性用它；最多 MAX_BACKDROP_BLUR 個，多的忽略。下一次繪製時生效。
   * 模糊 3D 畫面（介面分層繪製時，連下面的介面圖層一起，見 setBackdropLayers）；有後製時模糊的是後製之後的畫面。
   * 範圍有 refraction 時邊緣像透鏡一樣折射（Liquid Glass，見 refractedUV）；範圍自己的 blur 很小（小於 CLEAR_BLUR）時
   * 看得到清楚的 3D 畫面（介面分層繪製時仍然用低解析度累積的畫面：下面的圖層要看得到）。
   * @param regions 範圍（CSS 像素，畫布左上角為原點；radius 圓角、strength 0～1 模糊的程度、refraction 邊緣折射的偏移）；空陣列表示關閉
   * @param blur 模糊半徑（CSS 像素，預設 20）
   */
  setBackdropBlur(regions: readonly ScreenHole[], blur = 20): void {
    const n = Math.min(regions.length, MAX_BACKDROP_BLUR);
    let clear = false;
    for (let i = 0; i < n; i++) {
      const h = regions[i];
      const hw = Math.max(0, h.width) / 2;
      const hh = Math.max(0, h.height) / 2;
      this.glass.rectValues[i].set(h.x + hw, h.y + hh, hw, hh);
      this.glass.paramValues[i].set(
        Math.min(h.radius ?? 0, hw, hh),
        Math.min(1, Math.max(0, h.strength ?? 1)),
        h.order ?? 0,
        0,
      );
      const refraction = Math.max(0, h.refraction ?? 0);
      const { band, normalRadius } = refractionBand(refraction, hw, hh, h.radius ?? 0);
      const own = Math.max(0, h.blur ?? blur);
      this.glass.opticsValues[i].set(band > 0 ? refraction : 0, band, normalRadius, own);
      if (own < CLEAR_BLUR) clear = true;
    }
    this.glass.countValue.value = n;
    this.glassClear = clear;
    this.updateBackdrop();
    // 模糊在低解析度做：取樣間距換算成那個解析度的像素
    (this.glassSpread as unknown as { value: number }).value = Math.max(
      0.1,
      (blur * GLASS_SCALE * this.pixelRatioValue) / GLASS_SIGMA,
    );
    this.glassActive = n > 0;
  }

  /**
   * 毛玻璃後面的介面圖層（2D 介面分層繪製時每幀設定）：每個毛玻璃模糊「3D 畫面＋比它早畫的所有圖層」，
   * 例如視窗蓋在另一個視窗、桌面圖示上，下面的東西都會變模糊。空陣列：只模糊 3D 畫面。
   * 圖層數量、哪幾層有毛玻璃改變時才重建著色器；位置、透明度、貼圖只改數值
   * @param layers 依繪製順序
   */
  setBackdropLayers(layers: readonly BackdropLayer[]): void {
    this.backdropLayers = [...layers];
    this.updateBackdrop();
  }

  /**
   * 依目前的圖層與毛玻璃分段（每幀，只改數值）：
   * 第 0 段＝第一個毛玻璃圖層之下；第 1 段＝下面的毛玻璃圖層（共用第 0 段的模糊）；
   * 之後每段的最後是最上面的毛玻璃之一（用前一段累積的畫面模糊）。
   * 每個毛玻璃範圍記下要用第幾段的模糊（params.w）
   */
  private updateBackdrop(): void {
    const layers = this.backdropLayers;
    const g = this.glass;
    const count = g.countValue.value;
    const glassOrders: number[] = [];
    for (let r = 0; r < count; r++) glassOrders.push(g.paramValues[r].z);
    const { bounds, glassStage } = partitionBackdrop(
      layers.map((l) => l.order),
      glassOrders,
    );
    bounds.forEach((bd, si) => {
      const st = this.backdropStages[si];
      st.mixLo.value = bd.mix ? bd.mix[0] : 2e9;
      st.mixHi.value = bd.mix ? bd.mix[1] : 2e9;
      // 圖層太多時省略最下面的（保留最靠近上面的 BACKDROP_GROUP 張）
      const from = Math.max(bd.from, bd.to - BACKDROP_GROUP);
      st.slots.forEach((slot, k) => {
        const l = layers[from + k];
        const use = l && from + k < bd.to;
        const tex = use ? l.texture : EMPTY_TEXTURE;
        if (slot.texture !== tex) {
          slot.texture = tex;
          for (const n of slot.nodes) n.value = tex;
        }
        slot.opacity.value = use ? l.opacity : 0;
        if (use) slot.rect.value.set(l.x, l.y, l.width, l.height);
        slot.hi.value = use ? l.order : 2e9;
        slot.lo.value = use ? (from + k > 0 ? Math.max(...layers.slice(0, from + k).map((x) => x.order)) : -1) : 2e9;
      });
    });
    const used = new Set<number>();
    for (let r = 0; r < count; r++) {
      g.paramValues[r].w = glassStage[r];
      if (g.paramValues[r].y > 0.001) used.add(glassStage[r]);
    }
    // 沒有毛玻璃用到的段不模糊；最上面用到的那段之後連合成都不用
    const top = used.size ? Math.max(...used) : -1;
    for (const rt of this.backdropRuntime) {
      if (!rt.ready) continue;
      rt.blurs.forEach((b, si) => {
        b.updateBeforeType = used.has(si) ? 'frame' : 'none';
        rt.rtts[si].autoUpdate = si <= top;
      });
    }
  }

  /** 著色器的結構（固定）；"" 表示沒有分層，只模糊 3D 畫面 */
  private get backdropKey(): string {
    return this.backdropLayers.length && this.glassActive ? 'stages' : '';
  }

  /** 要不要另外取清楚的畫面（有幾乎不模糊的毛玻璃、沒有分層繪製時） */
  private get clearGlass(): boolean {
    return this.glassActive && this.glassClear && !this.backdropKey;
  }

  /**
   * 毛玻璃看到的模糊畫面（低解析度逐段累積）：每一段先在前一段的毛玻璃範圍填上前一段的模糊，
   * 再一次疊上這一段的圖層，然後模糊。每個毛玻璃從它那一段的模糊取樣（params.w）
   * @param color 3D 畫面的顏色
   * @param srgb color 是不是已經轉成 sRGB（後製最後輸出時是）
   * @param key backdropKey
   */
  private backdropNode(color: ShaderNode, srgb: boolean, key: string): ShaderNode {
    if (!key) return this.blurNode(color);
    const { mix, sRGBTransferEOTF, sRGBTransferOETF } = tsl;
    const low = (n: ShaderNode): ShaderNode =>
      (rtt(n) as unknown as { setResolutionScale(s: number): ShaderNode }).setResolutionScale(BACKDROP_SCALE);
    const at = (t: ShaderNode): ShaderNode => (t as unknown as { sample(uv: ShaderNode): ShaderNode }).sample(screenUV);
    const p = screenUV.mul(this.holes.size);
    let input: ShaderNode = vec4(color.rgb, 1);
    const blurred: ShaderNode[] = [];
    const runtime = {
      rtts: [] as { autoUpdate: boolean }[],
      blurs: [] as { updateBeforeType: string }[],
      ready: false,
    };
    // 建立著色器時要全部啟用：three.js 在建立的那一刻決定哪些節點每幀更新，那時暫停的之後打開也不會恢復。
    // 畫過一陣子之後才開始依需要暫停
    setTimeout(() => {
      runtime.ready = true;
      this.updateBackdrop();
    }, 1000);
    // 後製可能留著較早建立的那一份：保留最近幾份
    this.backdropRuntime.push(runtime);
    if (this.backdropRuntime.length > 4) this.backdropRuntime.shift();
    this.backdropStages.forEach((st, si) => {
      let col = (si === 0 ? input : at(input)).rgb as ShaderNode;
      if (si > 0) col = mix(col, blurred[si - 1].rgb, rangeCover(this.glass, st.mixLo, st.mixHi));
      for (const slot of st.slots) {
        // 貼圖在畫面上的位置換算成貼圖座標（貼圖上下翻轉）
        const uv = p.sub(slot.rect.xy).div(max(slot.rect.zw, vec2(1, 1)));
        const inside = step(0, uv.x).mul(step(uv.x, 1)).mul(step(0, uv.y)).mul(step(uv.y, 1));
        const ts = textureNode(slot.texture, vec2(uv.x, uv.y.oneMinus())) as ShaderNode;
        // 換貼圖時一起改（後製可能留著較早建立的那一份著色器：保留最近幾份的節點）
        slot.nodes.push(ts as unknown as { value: THREE.Texture });
        if (slot.nodes.length > 16) slot.nodes.splice(0, slot.nodes.length - 16);
        const a = ts.a.mul(slot.opacity).mul(inside).mul(holeCoverAbove(this.holes, slot.hi).oneMinus());
        col = mix(col, srgb ? sRGBTransferOETF(ts.rgb) : ts.rgb, a);
        // 這一層的網頁（貼圖上是透明的洞）：用網頁的代表顏色填上，模糊時旁邊才會帶到它的顏色
        const web = holeFillInRange(this.holes, slot.lo, slot.hi);
        col = mix(col, srgb ? web.rgb : sRGBTransferEOTF(web.rgb), web.a.mul(slot.opacity));
      }
      input = low(vec4(col, 1));
      runtime.rtts.push(input as unknown as { autoUpdate: boolean });
      const b = this.makeBlur(input, BACKDROP_SCALE);
      runtime.blurs.push(b.node);
      blurred.push(b.sample);
    });
    // 每個像素：最上面那個毛玻璃要的那一段
    const w = topRegionW(this.glass);
    let out = blurred[blurred.length - 1];
    for (let si = blurred.length - 2; si >= 0; si--)
      out = select(w.lessThan(si + 0.5) as ShaderNode, blurred[si], out) as ShaderNode;
    return out;
  }

  /** 這一幀要不要畫（maxFrameRate） */
  private frameDue(): boolean {
    if (this.maxFrameRate <= 0) return true;
    const now = performance.now();
    // 留 2 ms 的誤差：螢幕 60 Hz、限制 30 幀時，每兩幀畫一次
    if (now - this.lastFrameTime < 1000 / this.maxFrameRate - 2) return false;
    this.lastFrameTime = now;
    return true;
  }

  /** 繪製器的像素比（毛玻璃換算用） */
  private get pixelRatioValue(): number {
    return this._renderer?.getPixelRatio() ?? 1;
  }

  /** 有沒有疊加圖層（介面等） */
  get hasOverlays(): boolean {
    return this.overlays.length > 0;
  }

  /**
   * 把疊加圖層（介面等）畫到 target：透明背景、線性色彩、預乘 alpha（WebGPU 合成介面用）
   * @param target 要畫進去的繪製目標
   */
  drawOverlaysInto(target: THREE.RenderTarget): void {
    const renderer = this.renderer as WebGPURenderer;
    const prevTarget = renderer.getRenderTarget();
    const autoClear = renderer.autoClear;
    const clearColor = renderer.getClearColor(new THREE.Color());
    const clearAlpha = renderer.getClearAlpha();
    renderer.setRenderTarget(target);
    renderer.setClearColor(0x000000, 0);
    renderer.clear();
    renderer.autoClear = false;
    for (const o of this.overlays) renderer.render(o.scene, o.camera);
    renderer.autoClear = autoClear;
    renderer.setClearColor(clearColor, clearAlpha);
    renderer.setRenderTarget(prevTarget);
  }

  private disposeFrames(): void {
    if (this.frame) {
      this.frame.target.dispose();
      this.frame.ui.dispose();
      for (const q of this.frame.quads.values()) {
        q.geometry.dispose();
        (q.material as THREE.Material).dispose();
      }
      this.frame = null;
    }
    this.overlayFrame?.target.dispose();
    this.overlayFrame = null;
  }

  /** 介面先畫到自己的緩衝區，再交給接管繪製的外掛在最後輸出時疊上去 */
  private overlayCompositor(renderer: WebGPURenderer): OverlayCompositor {
    const size = renderer.getDrawingBufferSize(_size);
    let o = this.overlayFrame;
    if (!o) {
      const target = new THREE.RenderTarget(size.x, size.y, { type: THREE.HalfFloatType, depthBuffer: false });
      o = this.overlayFrame = { target, compositor: this.makeCompositor(target, false, '', false) };
    }
    // 毛玻璃開關改變：換一個合成方式（key 不同，後製會重建；沒有毛玻璃時不做模糊）
    const clear = this.clearGlass;
    const want = this.compositorKey(o.target, this.glassActive, this.backdropKey, clear);
    if (o.compositor.key !== want)
      o.compositor = this.makeCompositor(o.target, this.glassActive, this.backdropKey, clear);
    if (o.target.width !== size.x || o.target.height !== size.y) o.target.setSize(size.x, size.y);
    this.drawOverlaysInto(o.target);
    return o.compositor;
  }

  /** 後製最後一步疊介面的方式（glass：加上毛玻璃，要多模糊一次畫面） */
  private makeCompositor(
    target: THREE.RenderTarget,
    glass: boolean,
    backdrop: string,
    clear: boolean,
  ): OverlayCompositor {
    return {
      key: this.compositorKey(target, glass, backdrop, clear),
      composite: (color: ShaderNode) =>
        compositeOverlay(
          color,
          target.texture,
          this.holes,
          glass
            ? {
                regions: this.glass,
                blurred: this.backdropNode(color, true, backdrop),
                // 清楚的畫面：後製的輸出先轉成貼圖，才能從折射過的位置取樣
                sharp: clear
                  ? ((rtt(color) as unknown as { sample(uv: ShaderNode): ShaderNode }).sample(
                      refractedUV(this.glass),
                    ) as ShaderNode)
                  : undefined,
              }
            : undefined,
        ),
    };
  }

  private compositorKey(target: THREE.RenderTarget, glass: boolean, backdrop: string, clear: boolean): string {
    return `ui${target.texture.id}${glass ? 'g' : ''}${glass && backdrop ? `|${backdrop}` : ''}${clear ? '|clear' : ''}`;
  }

  /** 把畫面模糊（毛玻璃用）：低解析度的高斯模糊，用螢幕座標取樣 */
  private blurNode(color: ShaderNode, scale = GLASS_SCALE): ShaderNode {
    return this.makeBlur(color, scale).sample;
  }

  /** 模糊節點本身（可以暫停：updateBeforeType = 'none'）與它在螢幕座標的取樣 */
  private makeBlur(color: ShaderNode, scale: number): { node: { updateBeforeType: string }; sample: ShaderNode } {
    // 取樣間距是以 GLASS_SCALE 換算的：解析度不同時跟著調整，模糊的範圍才一樣
    const spread = scale === GLASS_SCALE ? this.glassSpread : (this.glassSpread as ShaderNode).mul(scale / GLASS_SCALE);
    // 不是貼圖的節點（例如後製輸出的顏色）：先在低解析度轉成貼圖（否則會先以全解析度轉一次，多一次全螢幕的處理）
    const src = (color as unknown as { isTextureNode?: boolean }).isTextureNode
      ? color
      : (rtt(color) as unknown as { setResolutionScale(s: number): ShaderNode }).setResolutionScale(scale);
    const blur = gaussianBlur(src, spread, GLASS_SIGMA, { resolutionScale: scale }) as unknown as {
      getTextureNode(): ShaderNode;
      updateBeforeType: string;
    };
    // 從折射過的位置取樣（沒有折射的範圍就是這個像素自己的位置）
    return { node: blur, sample: blur.getTextureNode().sample(refractedUV(this.glass)) as ShaderNode };
  }

  /** 有沒有要畫的額外畫面（CameraViewport） */
  private hasViewports(): boolean {
    const world = this.world;
    if (!world) return false;
    let found = false;
    world.query([Camera, CameraViewport]).each((_e, c, v) => {
      if (c.enabled && v.enabled && v.width > 0 && v.height > 0) found = true;
    });
    return found;
  }

  /** WebGPU 有介面時，3D 畫面先畫到這裡（線性、高動態範圍；反鋸齒時多重取樣） */
  private frameTarget(renderer: WebGPURenderer): THREE.RenderTarget {
    const size = renderer.getDrawingBufferSize(_size);
    // 3D 解析度降低時（renderScale < 1），場景已經在低解析度的緩衝區畫好（有自己的反鋸齒），
    // 這裡只是把它放大貼上：不用多重取樣（Safari 上全解析度的多重取樣很貴，約 36 → 60 幀）
    const samples = (this.options.antialias ?? true) && this._scale >= 1 ? 4 : 0;
    let f = this.frame;
    if (!f || f.target.samples !== samples) {
      // 換掉時連介面緩衝區、合成用的四邊形一起釋放（舊的材質還指著舊的貼圖）。
      // 下一幀才釋放：這一幀稍早可能已經綁定過舊的緩衝區
      if (f) {
        const old = f;
        requestAnimationFrame(() => {
          old.target.dispose();
          old.ui.dispose();
          for (const q of old.quads.values()) {
            q.geometry.dispose();
            (q.material as THREE.Material).dispose();
          }
        });
      }
      const target = new THREE.RenderTarget(size.x, size.y, { type: THREE.HalfFloatType, depthBuffer: true, samples });
      const ui = new THREE.RenderTarget(size.x, size.y, { type: THREE.HalfFloatType, depthBuffer: false });
      f = this.frame = { target, ui, quads: new Map() };
    }
    if (f.target.width !== size.x || f.target.height !== size.y) {
      f.target.setSize(size.x, size.y);
      f.ui.setSize(size.x, size.y);
    }
    return f.target;
  }

  /**
   * WebGPU 有介面時的最後一步：3D 畫面做色調映射、轉成 sRGB，再疊上介面，一次寫到畫布。
   *
   * 為什麼不直接把介面畫在畫面上：WebGPURenderer 的色調映射是在最後整個畫面輸出時做的，介面也會被調色
   * （材質的 toneMapped: false 沒有用）；而反鋸齒時，同一幀第二次畫到畫布會讀到空的多重取樣緩衝區，蓋掉 3D 畫面。
   * 介面在 sRGB 空間混合（和一般網頁的半透明混合一樣，顏色不變）
   */
  private drawFrameWebGPU(renderer: WebGPURenderer, frame: THREE.RenderTarget, encoded: boolean): void {
    const f = this.frame!;
    renderer.setRenderTarget(null);
    this.drawOverlaysInto(f.ui);
    const toneMapping = renderer.toneMapping;
    const glass = this.glassActive;
    const backdrop = glass ? this.backdropKey : '';
    const clear = this.clearGlass;
    const key = `${encoded ? 'encoded' : toneMapping}${glass ? '|glass' : ''}${backdrop ? `|${backdrop}` : ''}${clear ? '|clear' : ''}`;
    let quad = f.quads.get(key);
    if (!quad) {
      const { renderOutput } = tsl;
      const material = new MeshBasicNodeMaterial({ depthTest: false, depthWrite: false });
      material.outputNode = Fn(() => {
        const sceneColor = textureNode(frame.texture, screenUV);
        // 3D 畫面：色調映射（曝光由繪製器每幀讀）＋ 轉成 sRGB；後製已經做過的就不再轉
        const toShown = (c: ShaderNode) => (encoded ? c : renderOutput(c, toneMapping, THREE.SRGBColorSpace));
        const shown = toShown(sceneColor);
        // 毛玻璃：模糊 3D 畫面（只在有毛玻璃時做）
        const blurred = glass
          ? toShown(this.backdropNode(textureNode(frame.texture, screenUV), false, backdrop))
          : null;
        // 幾乎不模糊的毛玻璃（Liquid Glass）：從折射過的位置取清楚的畫面
        const sharp = clear ? toShown(textureNode(frame.texture, refractedUV(this.glass))) : undefined;
        return compositeOverlay(
          shown,
          f.ui.texture,
          this.holes,
          blurred ? { regions: this.glass, blurred, sharp } : undefined,
        );
      })();
      quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
      quad.frustumCulled = false;
      f.quads.set(key, quad);
    }
    // 顏色在著色器裡已經轉好：畫的時候不再做色調映射、色彩轉換
    const colorSpace = renderer.outputColorSpace;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.outputColorSpace = THREE.ColorManagement.workingColorSpace;
    renderer.render(quad, _quadCamera);
    renderer.toneMapping = toneMapping;
    renderer.outputColorSpace = colorSpace;
  }

  /** 額外的畫面（CameraViewport）：主畫面之後、介面之前，畫在畫面的一塊範圍裡 */
  private drawViewports(renderer: EngineRenderer): void {
    const world = this.world;
    if (!world) return;
    const views: { cam: THREE.Camera; v: import('./Layers').CameraViewportData }[] = [];
    world.query([Camera, CameraViewport]).each((e, c, v) => {
      const cam = this.cameras?.get(e);
      if (cam && c.enabled && v.enabled && v.width > 0 && v.height > 0) views.push({ cam, v });
    });
    if (!views.length || typeof renderer.setScissor !== 'function') return;
    views.sort((a, b) => a.v.order - b.v.order);
    const autoClear = renderer.autoClear;
    const background = this.scene.background;
    const clearColor = renderer.getClearColor(new THREE.Color());
    const clearAlpha = renderer.getClearAlpha();
    renderer.autoClear = false;
    renderer.setScissorTest(true);
    for (const { cam, v } of views) {
      // 畫面比例 → CSS 像素（原點在左下角）
      const x = v.x * this.width;
      const w = v.width * this.width;
      const h = v.height * this.height;
      const y = this.height - (v.y + v.height) * this.height;
      renderer.setViewport(x, y, w, h);
      renderer.setScissor(x, y, w, h);
      if (v.background !== null) {
        renderer.setClearColor(v.background, 1);
        renderer.clear(true, true);
      } else renderer.clear(false, true); // 透明：只清深度，直接疊在主畫面上
      this.scene.background = v.background !== null ? null : background;
      renderer.render(this.scene, cam);
      this.scene.background = background;
    }
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, this.width, this.height);
    renderer.setClearColor(clearColor, clearAlpha);
    renderer.autoClear = autoClear;
  }

  private pickCamera(): Entity | null {
    let best: Entity | null = null;
    let bestPriority = -Infinity;
    this.world!.query([Camera]).each((e, c) => {
      // 畫在一塊範圍裡的攝影機（CameraViewport）是額外的畫面，不當主畫面
      if (c.enabled && c.priority > bestPriority && this.cameras!.get(e) && !this.world!.has(e, CameraViewport)) {
        best = e;
        bestPriority = c.priority;
      }
    });
    return best;
  }

  private followContainer(container: HTMLElement): void {
    const isBody = container === document.body;
    const measure = () => {
      if (isBody) this.setSize(window.innerWidth, window.innerHeight);
      else this.setSize(container.clientWidth, container.clientHeight);
    };
    measure();
    if (isBody || typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      this.cleanupResize = () => window.removeEventListener('resize', measure);
    } else {
      const observer = new ResizeObserver(measure);
      observer.observe(container);
      this.cleanupResize = () => observer.disconnect();
    }
  }
}

/** render.precompile 的選項 */
export interface PrecompileOptions {
  /**
   * 每編譯好一批時呼叫（載入畫面的進度）
   * @param done 已經編譯好的種類
   * @param total 總共幾種
   */
  onProgress?: (done: number, total: number) => void;
  /** 整個場景照 three.js 的方式編譯（只有看得到的、每個網格都處理；比較慢） */
  everything?: boolean;
}

/**
 * 場景裡每一種「材質＋頂點屬性＋實例化＋陰影」組合的一個代表（共用同一個繪製管線的只留一個）
 * @param scene 場景
 */
export function precompileRepresentatives(scene: THREE.Object3D): THREE.Object3D[] {
  const reps = new Map<string, THREE.Object3D>();
  // 上層被隱藏的（整組不畫的輔助物件）不編譯；自己被隱藏的（例如還沒進入顯示距離的植被區塊）要編譯
  const hiddenParent = (o: THREE.Object3D) => {
    for (let p = o.parent; p; p = p.parent) if (!p.visible) return true;
    return false;
  };
  scene.traverse((o) => {
    const m = o as THREE.Mesh & {
      isPoints?: boolean;
      isLine?: boolean;
      isSprite?: boolean;
      isInstancedMesh?: boolean;
      isBatchedMesh?: boolean;
      isSkinnedMesh?: boolean;
    };
    if (!(m.isMesh || m.isPoints || m.isLine || m.isSprite)) return;
    const mats = (Array.isArray(m.material) ? m.material : [m.material]).filter(Boolean);
    if (!mats.length) return;
    const g = m.geometry as THREE.BufferGeometry | undefined;
    // 沒有頂點的（還沒建立好的幾何、只是當容器的網格）平常不會畫，不用編譯
    if (!m.isSprite && (!g?.attributes.position?.count || g.drawRange.count === 0)) return;
    if (hiddenParent(o)) return;
    const key = [
      o.type,
      mats.map((x) => x.uuid).join('+'),
      g ? Object.keys(g.attributes).sort().join(',') : '',
      g?.index ? 'i' : '',
      g ? Object.keys(g.morphAttributes).length : 0,
      m.isInstancedMesh ? `inst${(m as unknown as THREE.InstancedMesh).instanceColor ? 'c' : ''}` : '',
      m.isSkinnedMesh ? 'skin' : '',
      m.isBatchedMesh ? 'batch' : '',
      m.castShadow ? 'cs' : '',
      m.receiveShadow ? 'rs' : '',
    ].join('|');
    if (!reps.has(key)) reps.set(key, o);
  });
  return [...reps.values()];
}
