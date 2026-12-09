import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { tsl } from '../render/tsl';
import type { Engine, Plugin } from '../core/Engine';
import type { EcsPlugin, World } from '../ecs';
import type { RenderPlugin } from '../render/RenderPlugin';
import type { ScreenFader, UIRenderer } from './CanvasRenderer';
import { UI2D, type UI2DOptions } from './UI2D';
import { UIPainter, parseShadow, type Context2D } from './UIPainter';
import { UIScrollView, type Rect, type UICanvasLayers, type UIElement } from './elements';
import { num } from './draw';
import { UICanvas } from './widgets/canvas';
import type { UIWeb } from './widgets/web';
import { type UITextureCopier, UITextureRenderer } from './UITexture';
import { UIKey } from './keys';
import { UIWebLayer } from './web2d';
import { BackdropBlurSync } from './glass';
import { DomTextInputBridge } from './textInputBridge';
import { UITextInput } from './widgets/textInput';
export { UIKey } from './keys';

/** 介面疊加圖層的順序（越大越上面） */
export const UI_OVERLAY_ORDER = 100;
/** 全螢幕淡入淡出層：在介面上面 */
export const FADE_OVERLAY_ORDER = 200;

/**
 * 用一個全螢幕面片做淡入淡出：只改材質的透明度，不會重畫介面的畫布。
 * （用介面圖層做的話，每一幀都要重畫並上傳整張介面貼圖，高解析度螢幕會掉幀）
 */
class GpuScreenFader implements ScreenFader {
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly material = new THREE.MeshBasicMaterial({
    color: 0x000000,
    transparent: true,
    opacity: 0,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  private readonly quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.material);
  private readonly removeOverlay: () => void;

  constructor(private readonly render3d: RenderPlugin) {
    this.quad.frustumCulled = false;
    this.quad.visible = false;
    this.scene.add(this.quad);
    this.removeOverlay = render3d.addOverlay(this.scene, this.camera, FADE_OVERLAY_ORDER);
  }

  set(opacity: number, color?: string): void {
    const o = Math.min(1, Math.max(0, opacity));
    if (color !== undefined) this.material.color.setStyle(color);
    this.material.opacity = o;
    this.quad.visible = o > 0;
    // 遊戲暫停時主迴圈不會繪製：補畫一次
    if (this.render3d.engineState !== 'running') this.render3d.draw();
  }

  dispose(): void {
    this.removeOverlay();
    this.quad.geometry.dispose();
    this.material.dispose();
  }
}

/** 只走訪、不畫的 2D context（檢查「有沒有東西蓋在畫布上面」用） */
function nullContext(): Context2D {
  const noop = () => {};
  const gradient = { addColorStop: noop };
  const target: Record<string | symbol, unknown> = {
    measureText: (t: string) => ({ width: t.length * 6, actualBoundingBoxAscent: 0, actualBoundingBoxDescent: 0 }),
    createLinearGradient: () => gradient,
    createRadialGradient: () => gradient,
    createConicGradient: () => gradient,
    createPattern: () => null,
    getTransform: () => new DOMMatrix(),
  };
  return new Proxy(target, {
    get: (t, key) => (key in t ? t[key] : noop),
    set: (t, key, value) => {
      t[key] = value;
      return true;
    },
  }) as unknown as Context2D;
}

/** 元件還在這棵介面樹裡嗎 */
function isInTree(el: UIElement, root: UIElement): boolean {
  let p: UIElement | null = el;
  while (p.parent) p = p.parent;
  return p === root;
}

/** 畫布分層的四邊形（所有畫布共用一個平面） */
const LAYER_PLANE = new THREE.PlaneGeometry(1, 1);

/** 一塊畫布的四邊形：貼圖、圓角（和介面一樣裁成圓角）、透明度 */
interface CanvasLayerMesh extends THREE.Mesh {
  userData: {
    size: { value: THREE.Vector2 };
    radius: { value: number };
    scale: { value: number };
    opacity: { value: number };
  };
}

/**
 * encoded：貼圖存的是預乘 alpha 的 sRGB 值（共用模式的 WebGL2D 輸出貼圖），在這裡還原成線性、未預乘的顏色
 */
function createLayerMesh(texture: THREE.Texture, encoded: boolean): CanvasLayerMesh {
  const { abs, clamp, float, length, max, min, sRGBTransferEOTF, texture: textureNode, uniform, uv, vec4 } = tsl;
  const size = uniform(new THREE.Vector2(1, 1));
  const radius = uniform(0);
  const scale = uniform(1);
  const opacity = uniform(1);
  // 圓角矩形的距離（CSS 像素）：邊緣一個實體像素的反鋸齒
  const p = uv().sub(0.5).mul(size);
  const q = abs(p).sub(size.mul(0.5)).add(radius);
  const d = length(max(q, 0))
    .add(min(max(q.x, q.y), 0))
    .sub(radius);
  const mask = clamp(float(0.5).sub(d.mul(scale)), 0, 1);
  const raw = textureNode(texture);
  const c = encoded ? vec4(sRGBTransferEOTF(raw.rgb.div(max(raw.a, 1e-5))), raw.a) : raw;
  const material = new MeshBasicNodeMaterial({ transparent: true, depthTest: false, depthWrite: false });
  material.toneMapped = false;
  material.colorNode = vec4(c.rgb, c.a.mul(mask).mul(opacity));
  const mesh = new THREE.Mesh(LAYER_PLANE, material) as unknown as CanvasLayerMesh;
  mesh.userData = { size, radius, scale, opacity };
  mesh.frustumCulled = false;
  mesh.renderOrder = 100000; // 介面（含分層繪製的每一層）之上
  return mesh;
}

/** UIPlugin 的設定 */
export interface UIPluginOptions extends Omit<UI2DOptions, 'container' | 'renderer'> {
  /** 建立時就載入的介面檔 */
  scene?: string;
}

/** 介面圖層的四邊形的著色器參數 */
interface UILayerUniforms {
  /** 透明度（圖層元件與上層的 opacity、alpha） */
  opacity: { value: number };
  /** 這一層最後畫的東西的繪製順序（比它晚畫的網頁的位置，這一層不顯示） */
  order: { value: number };
  /** 1：這一層包含在毛玻璃的模糊裡，比它晚畫的毛玻璃下面不顯示（只看得到模糊過的） */
  underGlass: { value: number };
}

/**
 * 介面圖層的材質：畫布貼圖 × 透明度；比這一層晚畫的網頁（畫面上的洞）的位置變透明
 * （整張畫在一起時，網頁元件會清掉它下面畫的東西；分層之後下面的圖層要在這裡挖掉）
 */
function createUILayerMaterial(
  texture: THREE.Texture,
  render3d: RenderPlugin,
): { material: THREE.Material; uniforms: UILayerUniforms } {
  const { float, texture: textureNode, uniform, vec4 } = tsl;
  const opacity = uniform(1);
  const order = uniform(1e9);
  const underGlass = uniform(1);
  const c = textureNode(texture);
  const { max } = tsl;
  const cover = max(render3d.screenHoleCoverAbove(order), render3d.screenGlassCoverAbove(order).mul(underGlass));
  const material = new MeshBasicNodeMaterial({ transparent: true, depthTest: false, depthWrite: false });
  material.toneMapped = false;
  material.colorNode = vec4(c.rgb, c.a.mul(opacity).mul(float(1).sub(cover)));
  return {
    material,
    uniforms: {
      opacity: opacity as unknown as { value: number },
      order: order as unknown as { value: number },
      underGlass: underGlass as unknown as { value: number },
    },
  };
}

/** 圖層陰影的著色器參數 */
interface ShadowUniforms {
  /** 四邊形的大小（介面像素，沒有縮放前） */
  size: { value: THREE.Vector2 };
  /** 陰影的矩形：中心相對四邊形中心的位移、半寬半高 */
  rect: { value: THREE.Vector4 };
  /** 圓角、模糊 */
  shape: { value: THREE.Vector2 };
  /** 顏色（線性）與透明度 */
  color: { value: THREE.Vector4 };
  opacity: { value: number };
  order: { value: number };
}

/**
 * 圖層的陰影（GPU 畫）：圓角矩形的距離場，邊緣柔化成模糊的樣子。
 * 和 2D 畫布的 shadowBlur 一樣：模糊 b 的陰影從邊緣往內外各 b 漸變。網頁、毛玻璃的遮擋和圖層一樣
 */
function createShadowMaterial(render3d: RenderPlugin): { material: THREE.Material; uniforms: ShadowUniforms } {
  const { abs, clamp, float, length, max, min, smoothstep, uniform, uv, vec2, vec4 } = tsl;
  const size = uniform(new THREE.Vector2(1, 1));
  const rect = uniform(new THREE.Vector4());
  const shape = uniform(new THREE.Vector2());
  const color = uniform(new THREE.Vector4(0, 0, 0, 0.4));
  const opacity = uniform(1);
  const order = uniform(1e9);
  // 四邊形裡的像素位置（左上原點）→ 相對陰影矩形中心
  const p = vec2(uv().x, uv().y.oneMinus()).mul(size).sub(size.mul(0.5)).sub(rect.xy);
  const q = abs(p).sub(rect.zw).add(shape.x);
  const d = length(max(q, 0))
    .add(min(max(q.x, q.y), 0))
    .sub(shape.x);
  const blur = max(shape.y, float(0.5));
  const a = float(1).sub(smoothstep(blur.negate(), blur, d));
  const cover = max(render3d.screenHoleCoverAbove(order), render3d.screenGlassCoverAbove(order));
  const material = new MeshBasicNodeMaterial({ transparent: true, depthTest: false, depthWrite: false });
  material.toneMapped = false;
  material.colorNode = vec4(color.xyz, clamp(a.mul(color.w).mul(opacity).mul(float(1).sub(cover)), 0, 1));
  return {
    material,
    uniforms: {
      size: size as unknown as ShadowUniforms['size'],
      rect: rect as unknown as ShadowUniforms['rect'],
      shape: shape as unknown as ShadowUniforms['shape'],
      color: color as unknown as ShadowUniforms['color'],
      opacity: opacity as unknown as ShadowUniforms['opacity'],
      order: order as unknown as ShadowUniforms['order'],
    },
  };
}

const _shadowColor = new THREE.Color();

/** 是不是分層繪製的元件（layer="true"） */
function isLayerElement(el: UIElement): boolean {
  const v = el.attrs.layer;
  return v !== undefined && v !== 'false' && v !== '0';
}

/** 圖層的畫布大小以這個大小（CSS 像素）為單位往上取：改變大小時不用每次重新配置 */
const LAYER_STEP = 64;

/** 一個介面圖層：layer="true" 的元件，或兩個圖層之間的其他介面（自己的畫布、貼圖與四邊形） */
interface UILayerTarget {
  target: UITextureRenderer;
  mesh: THREE.Mesh;
  uniforms: UILayerUniforms;
  /** 還沒處理的重畫範圍（隱藏中累積；畫布自己的 CSS 像素）：undefined 沒有、null 整張 */
  pending: Rect[] | null | undefined;
  /** 圖層元件上次畫的大小（改變時整張重畫） */
  size?: { width: number; height: number; margin: number };
  /** 畫布的大小（CSS 像素，往上取到 LAYER_STEP 的倍數） */
  alloc?: { width: number; height: number };
  /** 貼圖在畫面上的範圍與透明度（毛玻璃逐層模糊用） */
  screen?: { x: number; y: number; width: number; height: number; opacity: number };
  /** 圖層的陰影（GPU 畫；元件有 shadow 屬性時才有） */
  shadow?: { mesh: THREE.Mesh; uniforms: ShadowUniforms };
}

/** 這次繪製的分層：圖層元件與它們之間的介面（依繪製順序） */
interface LayerPlan {
  layers: { el: UIElement; opacity: number; minOrder: number; maxOrder: number }[];
  segments: { members: UIElement[]; visible: boolean; maxOrder: number }[];
}

/**
 * 引擎內的介面顯示層：把介面畫在一張畫布上，當作貼圖疊在 3D 畫面上（正交攝影機）。
 * 不使用 HTML 元素；介面有變動時才重畫畫布，平常每幀只畫一個面片。
 */
class EngineUIRenderer implements UIRenderer {
  private readonly target: UITextureRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quad: THREE.Mesh;
  private removeOverlay: (() => void) | null = null;
  readonly fader: GpuScreenFader;
  private ui: UI2D | null = null;
  /** 分層顯示中的畫布 → 疊在介面上的四邊形 */
  private readonly layers = new Map<UICanvas, CanvasLayerMesh>();
  /** 檢查畫布上面有沒有東西用（只走訪、不畫） */
  private readonly probe = new UIPainter(() => undefined);
  /** 支援分層繪製（layer="true" 的元件畫在自己的貼圖上） */
  readonly layered = true;
  /** 圖層裡的捲動區捲動時平移已經畫好的內容（見 shiftScroll） */
  readonly scrollShift = true;
  /** 分層繪製用的繪圖器 */
  private painter: UIPainter | null = null;
  /** 分層繪製：圖層元件 → 它的貼圖與四邊形 */
  private readonly uiLayers = new Map<UIElement, UILayerTarget>();
  /** 分層繪製：圖層之間的介面用的貼圖（另外還有原本的 target 與 quad） */
  private readonly segmentPool: UILayerTarget[] = [];
  /** 原本的 target 與 quad（分層時當作其中一段；材質換成會挖掉網頁位置的） */
  private main: UILayerTarget | null = null;
  private plainMain: THREE.Material | null = null;
  /** 圖層之間的元件上次畫在哪一張貼圖（換到別張時兩張都整張重畫） */
  private memberOf = new WeakMap<UIElement, UILayerTarget>();
  private readonly render3d: RenderPlugin;
  private readonly probeCtx = nullContext();
  /** 畫布畫了新內容、要在這次繪製前交給顯示層（canvasLayers.flushBeforeDraw） */
  private readonly pendingFlush = new Set<() => void>();
  /** 正在送出 pendingFlush（繪製前） */
  private flushing = false;
  /**
   * 畫布分層：UICanvas 的內容用它自己的貼圖疊在介面上，畫圖時介面不用重畫、不用上傳。
   * 每次介面重畫前決定哪些畫布可以分層（見 updateLayers）
   */
  readonly canvasLayers: UICanvasLayers;

  constructor(render3d: RenderPlugin) {
    this.render3d = render3d;
    this.canvasLayers = {
      isLayered: (el) => this.layers.has(el as UICanvas),
      // 畫布的貼圖已經標記要更新；遊戲暫停時主迴圈不會繪製：補畫一次
      contentChanged: () => {
        // 繪製前送出的（flushing）：接著就要畫了，不用補畫
        if (render3d.engineState !== 'running' && !this.flushing) render3d.draw();
      },
      // 3D 畫面用 WebGL 2（不支援 WebGPU 的瀏覽器）：畫布借用它的 WebGL 直接畫，疊上介面、貼到 3D 都不用複製
      flushBeforeDraw: (flush) => {
        this.pendingFlush.add(flush);
      },
      sharedGL: () => {
        if (render3d.gpuApi !== 'webgl2') return null;
        const renderer = render3d.renderer;
        const gl = (renderer.backend as unknown as { gl?: WebGL2RenderingContext }).gl;
        return gl ? { gl, resetState: () => renderer.resetState() } : null;
      },
    };
    this.fader = new GpuScreenFader(render3d);
    this.target = new UITextureRenderer(
      (ui) => {
        this.quad.visible = !!ui.root;
        // 遊戲暫停時主迴圈不會繪製：補畫一次，介面變化才看得到
        if (render3d.engineState !== 'running') render3d.draw();
      },
      // 局部更新：繪製器初始化完成後才能複製貼圖
      () => (render3d.gpuApi ? (render3d.renderer as unknown as UITextureCopier) : null),
    );
    this.quad = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.MeshBasicMaterial({
        map: this.target.texture,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        toneMapped: false, // 介面顏色不受色調映射影響
      }),
    );
    this.quad.frustumCulled = false;
    this.scene.add(this.quad);
    this.removeOverlay = render3d.addOverlay(this.scene, this.camera, UI_OVERLAY_ORDER);
  }

  /** 統計：完整上傳與局部上傳的次數（效能分析用） */
  get uploadStats() {
    return this.target.uploadStats;
  }

  attach(ui: UI2D): void {
    this.ui = ui;
    this.target.attach(ui);
    this.painter = new UIPainter((url) => ui.imageSource(url));
  }

  render(): void {
    this.updateLayers();
    const ui = this.ui;
    const plan = ui?.root ? this.planLayers(ui.root) : null;
    const shifts = ui ? ui.consumeScrollShifts() : new Map<UIScrollView, { dx: number; dy: number }>();
    if (!ui || !plan || (plan.layers.length === 0 && this.uiLayers.size === 0)) {
      // 沒有分層：捲動區整個重畫
      for (const list of shifts.keys()) ui?.invalidate(list);
      if (this.main) this.leaveLayered();
      this.target.render();
      return;
    }
    this.renderLayered(ui, plan, shifts);
  }

  /**
   * 捲動區在圖層裡可不可以直接平移已經畫好的像素：
   * 捲動區沒有圓角與背景圖、上層（到圖層為止）沒有背景圖與縮放、沒有東西畫在它上面、不碰到圖層的圓角
   */
  private canShift(ui: UI2D, list: UIScrollView, layer: UIElement): boolean {
    if (num(list.attrs.radius, 0) > 0 || list.attrs.bgImage) return false;
    for (let p: UIElement | null = list; p && p !== layer; p = p.parent) {
      if (p.attrs.bgImage || (p !== list && p.scale !== 1)) return false;
    }
    if (layer.attrs.bgImage) return false;
    const open = ui.paintState.openSelect;
    if (open && ui.layerOf(open) === layer) return false;
    const r = list.absoluteRect;
    // 圖層的圓角：捲動區碰到四個角的範圍時不平移（角落的像素不是均勻的背景）
    const o = layer.absoluteRect;
    const rad = num(layer.attrs.radius, 0);
    if (rad > 0) {
      const nearX = r.x < o.x + rad || r.x + r.width > o.x + o.width - rad;
      const nearY = r.y < o.y + rad || r.y + r.height > o.y + o.height - rad;
      if (nearX && nearY) return false;
    }
    // 依繪製順序，捲動區之後畫、和它重疊的東西（有底色、框線、文字、圖片的）
    let after = false;
    let covered = false;
    const hit = (a: Rect) => a.x < r.x + r.width && a.x + a.width > r.x && a.y < r.y + r.height && a.y + a.height > r.y;
    const visit = (el: UIElement): void => {
      if (covered || !el.visible) return;
      if (el === list) {
        after = true;
        return;
      }
      if (after) {
        const a = el.attrs;
        const paints =
          el.type !== 'UILayout' || a.background !== undefined || a.border !== undefined || a.shadow !== undefined;
        if (paints && hit(el.absoluteRect)) {
          covered = true;
          return;
        }
      }
      for (const c of el.children) visit(c);
    };
    visit(layer);
    return !covered;
  }

  // ───────── 分層繪製 ─────────

  /**
   * 依繪製順序找出圖層元件，和它們之間的其他介面。繪製順序的編號和 walkVisible 一樣（網頁、毛玻璃比較順序用）
   */
  private planLayers(root: UIElement): LayerPlan {
    const plan: LayerPlan = { layers: [], segments: [] };
    let order = 0;
    let members: UIElement[] = [];
    let visible = false;
    const endSegment = (maxOrder: number) => {
      plan.segments.push({ members, visible, maxOrder });
      members = [];
      visible = false;
    };
    // 圖層裡的元件只要編號（和 walkVisible 一樣：看得到、透明度大於 0 的才算）
    const count = (el: UIElement, opacity: number): void => {
      if (!el.visible) return;
      const o = opacity * (el.attrs.opacity !== undefined ? num(el.attrs.opacity, 1) : 1) * Math.max(0, el.alpha);
      if (o <= 0.001) return;
      order++;
      for (const c of el.children) count(c, o);
    };
    // 圖層之間的元件：隱藏的也記進內容（顯示、隱藏時排版的比對會標記重畫；換段落時才整段重畫）
    const visit = (el: UIElement, opacity: number, inScroll: boolean, shown: boolean): void => {
      const isShown = shown && el.visible;
      const o = opacity * (el.attrs.opacity !== undefined ? num(el.attrs.opacity, 1) : 1) * Math.max(0, el.alpha);
      if (!inScroll && isLayerElement(el)) {
        if (!isShown) return;
        endSegment(order - 1);
        const start = order;
        count(el, opacity);
        plan.layers.push({ el, opacity: Math.max(0, o), minOrder: start, maxOrder: Math.max(start, order - 1) });
        return;
      }
      members.push(el);
      const counted = isShown && o > 0.001;
      if (counted) {
        order++;
        visible = true;
      }
      const scroll = inScroll || el instanceof UIScrollView;
      for (const c of el.children) visit(c, counted ? o : 0, scroll, counted);
    };
    visit(root, 1, false, true);
    endSegment(1e9);
    return plan;
  }

  /** 圖層的畫布往外多留的邊界（陰影、框線；CSS 像素） */
  private marginOf(el: UIElement): number {
    // 圖層本身的陰影由 GPU 畫（不佔貼圖）：只留框線、反鋸齒的空間
    return Math.ceil(4 + num((el.attrs.border ?? '0').split(/\s+/)[0], 0));
  }

  /** 建立一個圖層的貼圖與四邊形 */
  private createTarget(): UILayerTarget {
    const render3d = this.render3d;
    const target = new UITextureRenderer(undefined, () =>
      render3d.gpuApi ? (render3d.renderer as unknown as UITextureCopier) : null,
    );
    const { material, uniforms } = createUILayerMaterial(target.texture, render3d);
    const mesh = new THREE.Mesh(LAYER_PLANE, material);
    mesh.frustumCulled = false;
    this.scene.add(mesh);
    return { target, mesh, uniforms, pending: null };
  }

  /**
   * 分層繪製的元件目前的畫面（縮圖用：例如工作列的視窗預覽）。網頁元件的範圍是透明的（網頁不在畫布上）
   * @param el 圖層元件（layer="true"）
   * @returns 畫布與元件在畫布裡的範圍（畫布像素）；沒有時 null
   */
  layerSnapshot(
    el: UIElement,
  ): { canvas: HTMLCanvasElement | OffscreenCanvas; x: number; y: number; width: number; height: number } | null {
    const t = this.uiLayers.get(el);
    if (!t?.size || !t.target.hasPainted) return null;
    const c = t.target.canvas;
    const k = c.width / Math.max(1, t.alloc?.width ?? c.width);
    const m = t.size.margin * k;
    return { canvas: c, x: m, y: m, width: t.size.width * k, height: t.size.height * k };
  }

  /** 這次顯示的圖層（每次 3D 繪製前更新它們的位置） */
  private placed: UIElement[] = [];

  /**
   * 擺放圖層的四邊形：以元件中心縮放（scale），整張畫布對應到畫面上的範圍；透明度
   * @param el 圖層元件
   * @param t 它的貼圖與四邊形
   * @param opacity 透明度（含上層的）
   */
  /** 毛玻璃逐層模糊：依繪製順序的貼圖與它最後畫的東西的順序 */
  private backdropOrder: { target: UILayerTarget; order: number }[] = [];

  /** 把每一層目前的位置交給繪製外掛（毛玻璃逐層模糊） */
  private pushBackdrop(): void {
    this.render3d.setBackdropLayers(
      this.backdropOrder.map(({ target: t, order }) => ({
        texture: t.target.texture,
        x: t.screen?.x ?? 0,
        y: t.screen?.y ?? 0,
        width: t.screen?.width ?? 1,
        height: t.screen?.height ?? 1,
        opacity: t.mesh.visible ? (t.screen?.opacity ?? 1) : 0,
        order,
      })),
    );
  }

  private place(el: UIElement, t: UILayerTarget, opacity: number): void {
    const ui = this.ui;
    if (!ui || !t.size || !t.alloc) return;
    const { width, height } = ui.size;
    const r = el.absoluteRect;
    const m = t.size.margin;
    const aw = t.alloc.width;
    const ah = t.alloc.height;
    const sc = Math.max(0, el.scale);
    const cx = r.x + r.width / 2;
    const cy = r.y + r.height / 2;
    const qx = cx + (r.x - m + aw / 2 - cx) * sc;
    const qy = cy + (r.y - m + ah / 2 - cy) * sc;
    t.mesh.scale.set(((aw * sc) / width) * 2, ((ah * sc) / height) * 2, 1);
    t.mesh.position.set((qx / width) * 2 - 1, 1 - (qy / height) * 2, 0);
    t.mesh.visible = opacity > 0.001 && sc > 0;
    t.uniforms.opacity.value = Math.min(1, opacity);
    t.screen = {
      x: qx - (aw * sc) / 2,
      y: qy - (ah * sc) / 2,
      width: aw * sc,
      height: ah * sc,
      opacity: Math.min(1, opacity),
    };
    this.placeShadow(el, t, r, sc, opacity);
  }

  /** 圖層的陰影：四邊形蓋住陰影的範圍（元件的範圍往外擴模糊的兩倍＋位移），跟著元件縮放 */
  private placeShadow(
    el: UIElement,
    t: UILayerTarget,
    r: { x: number; y: number; width: number; height: number },
    sc: number,
    opacity: number,
  ): void {
    const sh = parseShadow(el.attrs.shadow);
    if (!sh || sh.blur + Math.abs(sh.x) + Math.abs(sh.y) <= 0) {
      if (t.shadow) t.shadow.mesh.visible = false;
      return;
    }
    if (!t.shadow) {
      const { material, uniforms } = createShadowMaterial(this.render3d);
      const mesh = new THREE.Mesh(LAYER_PLANE, material);
      mesh.frustumCulled = false;
      mesh.renderOrder = t.mesh.renderOrder - 1;
      this.scene.add(mesh);
      t.shadow = { mesh, uniforms };
    }
    const { width, height } = this.ui!.size;
    const e = sh.blur * 2 + Math.max(Math.abs(sh.x), Math.abs(sh.y)) + 2;
    const w = r.width + e * 2;
    const h = r.height + e * 2;
    const cx = r.x + r.width / 2;
    const cy = r.y + r.height / 2;
    const m = t.shadow.mesh;
    m.scale.set(((w * sc) / width) * 2, ((h * sc) / height) * 2, 1);
    m.position.set((cx / width) * 2 - 1, 1 - (cy / height) * 2, 0);
    m.visible = t.mesh.visible;
    const u = t.shadow.uniforms;
    u.size.value.set(w, h);
    u.rect.value.set(sh.x, sh.y, r.width / 2, r.height / 2);
    u.shape.value.set(Math.min(num(el.attrs.radius, 0), r.width / 2, r.height / 2), sh.blur);
    // 顏色：rgba(...) 的透明度另外取出
    const m4 = /rgba?\(([^)]+)\)/.exec(sh.color);
    const parts = m4 ? m4[1].split(',').map((v) => v.trim()) : null;
    const alpha = parts && parts.length > 3 ? Number.parseFloat(parts[3]) : 1;
    _shadowColor.setStyle(parts ? `rgb(${parts.slice(0, 3).join(',')})` : sh.color);
    u.color.value.set(_shadowColor.r, _shadowColor.g, _shadowColor.b, Number.isFinite(alpha) ? alpha : 1);
    u.opacity.value = Math.min(1, opacity);
  }

  /**
   * 每次 3D 繪製前：圖層跟著元件目前的位置、縮放、透明度（和毛玻璃、網頁同一時間更新，動畫中不會差一幀）。
   * 大小改變的等下次重畫再處理
   */
  syncLayers(): void {
    // 畫布這一幀畫的新內容：先交給顯示層（分層的標記貼圖要更新；沒分層的要求介面重畫）
    if (this.pendingFlush.size) {
      const list = [...this.pendingFlush];
      this.pendingFlush.clear();
      this.flushing = true;
      try {
        for (const flush of list) flush();
      } finally {
        this.flushing = false;
      }
    }
    for (const el of this.placed) {
      const t = this.uiLayers.get(el);
      if (!t?.size || el.isDestroyed || !el.visible) continue;
      const r = el.absoluteRect;
      if (r.width !== t.size.width || r.height !== t.size.height) continue;
      let o = 1;
      for (let p: UIElement | null = el; p; p = p.parent)
        o *= (p.attrs.opacity !== undefined ? num(p.attrs.opacity, 1) : 1) * Math.max(0, p.alpha);
      this.place(el, t, o);
    }
    if (this.backdropOrder.length) this.pushBackdrop();
  }

  private disposeTarget(t: UILayerTarget): void {
    if (t.shadow) {
      this.scene.remove(t.shadow.mesh);
      (t.shadow.mesh.material as THREE.Material).dispose();
    }
    this.scene.remove(t.mesh);
    (t.mesh.material as THREE.Material).dispose();
    t.target.dispose();
  }

  /** 不再有圖層：換回原本的材質，整張重畫（原本在圖層裡的東西要畫回來） */
  private leaveLayered(): void {
    this.backdropOrder = [];
    this.render3d.setBackdropLayers([]);
    if (this.plainMain) this.quad.material = this.plainMain;
    (this.main?.mesh.material as THREE.Material | undefined)?.dispose();
    this.main = null;
    this.memberOf = new WeakMap();
    for (const t of this.segmentPool) this.disposeTarget(t);
    this.segmentPool.length = 0;
    this.quad.renderOrder = 0;
    this.target.markDirty();
  }

  private renderLayered(ui: UI2D, plan: LayerPlan, shifts: Map<UIScrollView, { dx: number; dy: number }>): void {
    const root = ui.root!;
    const painter = this.painter!;
    const { width, height } = ui.size;
    const pr = ui.pixelRatio;
    // 圖層的重畫範圍要先取（整張重畫時是 null）
    const layerDamage = ui.consumeLayerDamage();
    const regions = ui.consumeDamage();
    const state = ui.paintState;
    const isLayer = new Set(plan.layers.map((l) => l.el));
    const skip = (el: UIElement) => isLayer.has(el);
    if (!this.main) {
      this.plainMain = this.quad.material as THREE.Material;
      const { material, uniforms } = createUILayerMaterial(this.target.texture, this.render3d);
      this.quad.material = material;
      this.main = { target: this.target, mesh: this.quad, uniforms, pending: undefined };
      this.target.markDirty();
    }
    let changed = false;

    // 圖層之間的介面：每一段用一張全螢幕的貼圖。依裡面的元件找回上次用的那張（換順序時不用重畫）
    const n = plan.layers.length;
    const pool = [this.main, ...this.segmentPool];
    const claimed = new Set<UILayerTarget>();
    const assigned = plan.segments.map((seg) => {
      if (!seg.visible) return null;
      for (const el of seg.members) {
        const t = this.memberOf.get(el);
        if (t && pool.includes(t) && !claimed.has(t)) {
          claimed.add(t);
          return t;
        }
      }
      return null;
    });
    const full = new Set<UILayerTarget>();
    plan.segments.forEach((seg, k) => {
      if (!seg.visible || assigned[k]) return;
      let t = pool.find((p) => !claimed.has(p));
      if (!t) {
        t = this.createTarget();
        this.segmentPool.push(t);
        pool.push(t);
      }
      claimed.add(t);
      assigned[k] = t;
    });
    // 元件換到別張貼圖：兩張都整張重畫
    plan.segments.forEach((seg, k) => {
      const t = assigned[k];
      if (!t) return;
      for (const el of seg.members) {
        const old = this.memberOf.get(el);
        if (old !== t) {
          if (old) {
            full.add(t);
            full.add(old);
          }
          this.memberOf.set(el, t);
        }
      }
    });
    plan.segments.forEach((seg, k) => {
      const t = assigned[k];
      if (!t) return;
      const paintState = {
        ...state,
        skip,
        paintAfter: plan.layers[k - 1]?.el ?? null,
        paintBefore: plan.layers[k]?.el ?? null,
        noOverlays: k < n,
      };
      const paint = (ctx: Context2D, r?: Rect) => painter.paint(ctx, root, width, height, pr, paintState, r);
      if (t.target.draw(width, height, pr, full.has(t) ? null : regions, paint)) changed = true;
      if (t !== this.main) {
        t.mesh.scale.set(2, 2, 1);
        t.mesh.position.set(0, 0, 0);
      }
      t.mesh.renderOrder = 3 * k;
      t.mesh.visible = true;
      t.uniforms.order.value = seg.maxOrder;
      t.uniforms.opacity.value = 1;
    });
    // 毛玻璃逐層模糊：每一層在比它晚畫的毛玻璃下面不顯示，只看得到模糊過的（材質預設就是這樣）
    // 沒用到的：原本的那張隱藏（內容保留），其他的釋放
    for (const t of pool) {
      if (claimed.has(t)) continue;
      if (t === this.main) {
        t.mesh.visible = false;
        t.target.markDirty();
      } else {
        this.disposeTarget(t);
        this.segmentPool.splice(this.segmentPool.indexOf(t), 1);
      }
    }

    // 圖層：累積重畫範圍（隱藏中的也累積，顯示時再畫）
    const addPending = (t: UILayerTarget, list: Rect[] | null | undefined, margin: number) => {
      if (list === undefined || t.pending === null) return;
      if (list === null) {
        t.pending = null;
        return;
      }
      t.pending = [...(t.pending ?? []), ...list.map((r) => ({ ...r, x: r.x + margin, y: r.y + margin }))];
    };
    for (const [el, t] of this.uiLayers) {
      if (el.isDestroyed || !isInTree(el, root)) {
        this.disposeTarget(t);
        this.uiLayers.delete(el);
        continue;
      }
      if (!isLayer.has(el)) {
        t.mesh.visible = false;
        addPending(t, layerDamage ? layerDamage.get(el) : null, t.size?.margin ?? 0);
      }
    }
    plan.layers.forEach((layer, k) => {
      const el = layer.el;
      let t = this.uiLayers.get(el);
      if (!t) {
        t = this.createTarget();
        this.uiLayers.set(el, t);
      }
      const r = el.absoluteRect;
      const margin = this.marginOf(el);
      if (!t.size || t.size.width !== r.width || t.size.height !== r.height || t.size.margin !== margin) {
        t.size = { width: r.width, height: r.height, margin };
        t.pending = null;
      } else addPending(t, layerDamage ? layerDamage.get(el) : null, margin);
      // 畫布的大小：放得下就沿用（縮放視窗時不用每跨過一格就重新配置 GPU 貼圖）；
      // 要變大時多留 15%，小到不到七成時才縮小
      const fit = (need: number, cur: number | undefined) =>
        cur !== undefined && need <= cur && need >= cur * 0.7
          ? cur
          : Math.max(
              LAYER_STEP,
              Math.ceil((need * (cur !== undefined && need > cur ? 1.15 : 1)) / LAYER_STEP) * LAYER_STEP,
            );
      const aw = fit(r.width + margin * 2, t.alloc?.width);
      const ah = fit(r.height + margin * 2, t.alloc?.height);
      const origin = { x: r.x - margin, y: r.y - margin };
      const paintState = { ...state, subtree: el, origin, noOverlays: true, gpuShadow: true };
      // 即時縮放中：先用 1 倍像素比畫（每一步要重畫、上傳的像素少很多），結束時再畫清晰的
      const lpr = el.liveResize ? Math.min(1, pr) : pr;
      let pending = t.pending;
      t.pending = [];
      // 這個圖層裡捲動的捲動區：平移已經畫好的像素，只重畫露出來的部分與捲軸
      const sameSize =
        t.target.canvas.width === Math.max(1, Math.round(aw * lpr)) &&
        t.target.canvas.height === Math.max(1, Math.round(ah * lpr));
      for (const [list, d] of shifts) {
        if (ui.layerOf(list) !== el) continue;
        shifts.delete(list);
        if (pending === null) continue; // 整張重畫
        const a = list.absoluteRect;
        const rect = { x: a.x - origin.x, y: a.y - origin.y, width: a.width, height: a.height };
        const extra: Rect[] = [];
        if (sameSize && this.canShift(ui, list, el) && t.target.shift(rect, d.dx, d.dy, lpr)) {
          const { x, y, width: w, height: h } = rect;
          if (d.dy > 0) extra.push({ x, y, width: w, height: d.dy + 1 });
          if (d.dy < 0) extra.push({ x, y: y + h + d.dy - 1, width: w, height: -d.dy + 1 });
          if (d.dx > 0) extra.push({ x, y, width: d.dx + 1, height: h });
          if (d.dx < 0) extra.push({ x: x + w + d.dx - 1, y, width: -d.dx + 1, height: h });
          // 捲軸、四邊（對不齊像素的邊緣）
          extra.push({ x: x + w - 10, y, width: 10, height: h }, { x, y: y + h - 10, width: w, height: 10 });
          extra.push({ x: x - 1, y: y - 1, width: w + 2, height: 3 }, { x: x - 1, y: y - 1, width: 3, height: h + 2 });
          // 這次本來就要重畫的範圍：平移之後的位置也要重畫（舊的內容被搬過去了）
          for (const p of pending ?? []) extra.push({ ...p, x: p.x + d.dx, y: p.y + d.dy });
        } else extra.push({ x: rect.x - 2, y: rect.y - 2, width: rect.width + 4, height: rect.height + 4 });
        pending = [...(pending ?? []), ...extra];
      }
      const drew = t.target.draw(aw, ah, lpr, pending ?? null, (ctx, reg) =>
        painter.paint(
          ctx,
          root,
          aw,
          ah,
          lpr,
          paintState,
          reg
            ? { x: reg.x + origin.x, y: reg.y + origin.y, width: reg.width, height: reg.height }
            : { x: origin.x, y: origin.y, width: aw, height: ah },
        ),
      );
      if (drew) changed = true;
      t.alloc = { width: aw, height: ah };
      t.mesh.renderOrder = 3 * k + 2;
      t.uniforms.order.value = layer.maxOrder;
      this.place(el, t, layer.opacity); // 第一次有陰影時在這裡建立
      if (t.shadow) {
        t.shadow.mesh.renderOrder = 3 * k + 1;
        // 陰影在元件自己（之後畫的網頁、毛玻璃）的下面不顯示：只露在元件外面
        t.shadow.uniforms.order.value = layer.minOrder - 0.5;
      }
    });
    // 沒有畫到的圖層裡的捲動區（例如圖層這次不顯示）：整個重畫
    for (const list of shifts.keys()) ui.invalidate(list);
    this.placed = plan.layers.map((l) => l.el);
    // 毛玻璃逐層模糊用：依繪製順序的每一張貼圖
    this.backdropOrder = [];
    plan.segments.forEach((seg, k) => {
      const t = assigned[k];
      if (t) {
        t.screen = { x: 0, y: 0, width, height, opacity: 1 };
        this.backdropOrder.push({ target: t, order: seg.maxOrder });
      }
      const layer = plan.layers[k];
      const lt = layer && this.uiLayers.get(layer.el);
      if (lt) this.backdropOrder.push({ target: lt, order: layer.maxOrder });
    });
    this.pushBackdrop();
    void changed;
    // 遊戲暫停時主迴圈不會繪製：補畫一次（移動圖層也要）
    if (this.render3d.engineState !== 'running') this.render3d.draw();
  }

  /**
   * 決定哪些畫布分層顯示，並擺好它們的四邊形（介面重畫前呼叫：排版、蓋在上面的東西改變時介面一定會重畫）。
   * 不能分層的（有東西蓋在上面、在捲動區裡、還沒畫過）照舊複製進介面。
   * 分層與否改變時，標記那塊重畫（介面要改成畫或不畫畫布的內容）
   */
  private updateLayers(): void {
    const ui = this.ui;
    const next = new Map<UICanvas, { x: number; y: number; w: number; h: number; radius: number; opacity: number }>();
    if (ui?.root) {
      const { width, height } = ui.size;
      const visit = (el: UIElement, opacity: number, clipped: boolean): void => {
        if (!el.visible) return;
        const o = opacity * (el.attrs.opacity !== undefined ? num(el.attrs.opacity, 1) : 1) * Math.max(0, el.alpha);
        if (o <= 0.001) return;
        // 在介面圖層（layer="true"）裡的畫布畫進圖層的貼圖
        if (!clipped && isLayerElement(el)) clipped = true;
        if (el instanceof UICanvas && !clipped && el.hasContext) {
          const r = el.absoluteRect;
          if (r.width > 0 && r.height > 0 && !this.covered(ui, el, r, width, height))
            next.set(el, { x: r.x, y: r.y, w: r.width, h: r.height, radius: num(el.attrs.radius, 0), opacity: o });
        }
        for (const c of el.children) visit(c, o, clipped || el instanceof UIScrollView);
      };
      visit(ui.root, 1, false);
    }
    // 分層與否改變：那一塊要重畫；剛改成分層的要把最新內容上傳到它的貼圖
    for (const [el, mesh] of this.layers)
      if (!next.has(el)) {
        this.scene.remove(mesh);
        (mesh.material as THREE.Material).dispose();
        this.layers.delete(el);
        if (!el.isDestroyed) ui?.damage(el);
      }
    for (const [el, r] of next) {
      let mesh = this.layers.get(el);
      if (!mesh) {
        const layer = el.layerTexture;
        if (!layer.encoded) layer.texture.needsUpdate = true; // 共用模式的貼圖本來就在 GPU 上
        mesh = createLayerMesh(layer.texture, layer.encoded);
        this.scene.add(mesh);
        this.layers.set(el, mesh);
        ui?.damage(el);
      }
      // 介面座標（CSS 像素，左上原點）→ 正交攝影機的 -1..1
      const { width, height } = ui!.size;
      mesh.scale.set((r.w / width) * 2, (r.h / height) * 2, 1);
      mesh.position.set(((r.x + r.w / 2) / width) * 2 - 1, 1 - ((r.y + r.h / 2) / height) * 2, 0);
      const u = mesh.userData;
      u.size.value.set(r.w, r.h);
      u.radius.value = Math.min(r.radius, r.w / 2, r.h / 2);
      u.scale.value = ui!.pixelRatio;
      u.opacity.value = r.opacity;
    }
  }

  /** 畫布上面有沒有東西（在它之後才畫、而且碰到它的範圍；下拉選單、提示也算） */
  private covered(
    ui: UI2D,
    el: UIElement,
    r: { x: number; y: number; width: number; height: number },
    w: number,
    h: number,
  ): boolean {
    this.probe.paint(this.probeCtx, ui.root!, w, h, 1, { ...ui.paintState, paintAfter: el }, r);
    return this.probe.paintedCount > 0;
  }

  dispose(): void {
    for (const mesh of this.layers.values()) (mesh.material as THREE.Material).dispose();
    this.layers.clear();
    for (const t of this.uiLayers.values()) this.disposeTarget(t);
    this.uiLayers.clear();
    for (const t of this.segmentPool) this.disposeTarget(t);
    this.segmentPool.length = 0;
    if (this.main) {
      if (this.plainMain) this.quad.material = this.plainMain;
      (this.main.mesh.material as THREE.Material).dispose();
      this.main = null;
    }
    this.removeOverlay?.();
    this.removeOverlay = null;
    this.fader.dispose();
    this.render3d.setBackdropLayers([]);
    this.target.dispose();
    this.quad.geometry.dispose();
    (this.quad.material as THREE.Material).dispose();
  }
}

/**
 * 2D 介面外掛：介面由引擎繪製並疊在 3D 畫面上；點到介面的滑鼠事件不會傳給遊戲，
 * 透明的地方則照常穿透到遊戲。需先安裝 RenderPlugin。
 * Yoga 需要非同步載入，請用 create()：
 * @example
 * const uiPlugin = await UIPlugin.create({ scene: 'ui/scene.xml', handlers: { pause: () => engine.pause() } });
 * engine.use(uiPlugin);
 */
export class UIPlugin implements Plugin {
  readonly name = 'ui2d';
  readonly dependencies = ['render'] as const;
  private world: World | null = null;
  private cleanup: (() => void)[] = [];
  /**
   * 處理滑鼠、觸控（預設 true）。false 時介面只顯示、不攔截任何指標事件，
   * 點擊全部穿透到下面的遊戲（例如 3D 場景編輯器預覽介面時）。
   */
  interactive = true;
  private web: UIWebLayer | null = null;
  private render3d: RenderPlugin | null = null;
  private engineRenderer: EngineUIRenderer | null = null;
  private _uiScale = 1;

  /**
   * 介面縮放（1 = 原本大小；1.25 = 放大 25%）：整個介面一起放大縮小，仍然清晰（畫布的像素比跟著調整）。
   * 介面的排版以「畫面大小 ÷ 縮放」計算
   */
  get uiScale(): number {
    return this._uiScale;
  }

  set uiScale(value: number) {
    const v = Math.min(3, Math.max(0.5, value));
    if (v === this._uiScale) return;
    this._uiScale = v;
    const render = this.render3d;
    if (!render) return;
    this.ui.pixelRatio = render.renderer.getPixelRatio() * v;
    this.ui.resize(render.size.width / v, render.size.height / v);
  }

  private constructor(/** 介面（也可以用 world.requireResource(UIKey) 取得） */ readonly ui: UI2D) {}

  /**
   * @param options 大小、像素比、事件處理函式、斷點、量文字的方式等設定
   */
  static async create(options: UIPluginOptions = {}): Promise<UIPlugin> {
    // 先以無畫面模式建立（可以先載入介面），安裝到引擎時才接上顯示層
    const ui = await UI2D.create({ ...options, container: null, renderer: null });
    if (options.scene) await ui.load(options.scene);
    return new UIPlugin(ui);
  }

  /**
   * @param engine 引擎
   */
  install(engine: Engine): void {
    const render = engine.getPlugin<RenderPlugin>('render')!;
    const ui = this.ui;
    this.render3d = render;
    ui.pixelRatio = render.renderer.getPixelRatio() * this._uiScale;
    const uiRenderer = new EngineUIRenderer(render);
    this.engineRenderer = uiRenderer;
    ui.setRenderer(uiRenderer);
    // 分層繪製的圖層：每次繪製前跟著元件目前的位置
    this.cleanup.push(render.onBeforeDraw(() => uiRenderer.syncLayers()));
    ui.resize(render.size.width / this._uiScale, render.size.height / this._uiScale);
    this.cleanup.push(render.onResize((w, h) => ui.resize(w / this._uiScale, h / this._uiScale)));

    const ecs = engine.getPlugin<EcsPlugin>('ecs');
    if (ecs) {
      this.world = ecs.world;
      ecs.world.setResource(UIKey, ui);
    }
    if (typeof window !== 'undefined') this.attachInput(render.renderer.domElement);
    // 網頁元件（<UIWeb>）：HTML 元素在畫布下面，每次繪製前跟著元件的位置
    if (typeof document !== 'undefined') {
      const web = (this.web = new UIWebLayer(ui, render));
      this.cleanup.push(
        render.onBeforeDraw(() => web.update()),
        () => web.dispose(),
      );
      // 毛玻璃（backdropBlur 屬性）：每次繪製前把範圍交給繪製外掛
      const glass = new BackdropBlurSync(ui, render);
      this.cleanup.push(
        render.onBeforeDraw(() => glass.update()),
        () => render.setBackdropBlur([]),
      );
      // 文字輸入框（<UITextInput>）的鍵盤輸入：看不見的 <input> 接收（輸入法可以打中文）
      const bridge = new DomTextInputBridge(ui, () => render.renderer.domElement as HTMLCanvasElement);
      UITextInput.bridge = bridge;
      this.cleanup.push(() => {
        if (UITextInput.bridge === bridge) UITextInput.bridge = null;
        bridge.dispose();
      });
    }
  }

  /**
   * 分層繪製的元件（layer="true"）目前的畫面縮圖（例如工作列的視窗預覽）。網頁元件的範圍是透明的
   * @param el 圖層元件
   * @param maxWidth 縮圖的最大寬度（像素）
   * @returns 縮圖的畫布；元件還沒畫過時 null
   */
  snapshot(el: UIElement, maxWidth = 240): HTMLCanvasElement | null {
    const s = this.engineRenderer?.layerSnapshot(el);
    if (!s || typeof document === 'undefined') return null;
    const k = Math.min(1, maxWidth / Math.max(1, s.width));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(s.width * k));
    c.height = Math.max(1, Math.round(s.height * k));
    c.getContext('2d')?.drawImage(s.canvas as CanvasImageSource, s.x, s.y, s.width, s.height, 0, 0, c.width, c.height);
    return c;
  }

  /** 滑鼠目前所在的網頁元件（<UIWeb>；沒有時是 null） */
  get activeWeb(): UIWeb | null {
    return this.web?.activeElement ?? null;
  }

  uninstall(): void {
    for (const fn of this.cleanup.splice(0)) fn();
    if (this.world?.getResource(UIKey) === this.ui) this.world.removeResource(UIKey);
    this.world = null;
    this.ui.destroy();
  }

  /**
   * 在 window 的捕獲階段先處理指標事件：點到介面就停止傳遞，
   * 遊戲的輸入外掛（掛在畫布與 window 冒泡階段）就不會收到。
   */
  private attachInput(canvas: HTMLCanvasElement): void {
    const ui = this.ui;
    let capturing = false;
    const local = (e: { clientX: number; clientY: number }) => {
      const r = canvas.getBoundingClientRect();
      // 畫布可能被 CSS 縮放（例如編輯器的預覽視窗）、介面可能縮放（uiScale）：換算回介面座標
      const sx = r.width / Math.max(1, ui.size.width);
      const sy = r.height / Math.max(1, ui.size.height);
      return {
        x: (e.clientX - r.left) / sx,
        y: (e.clientY - r.top) / sy,
        inside: e.clientX >= r.left && e.clientY >= r.top && e.clientX <= r.right && e.clientY <= r.bottom,
      };
    };
    const listen = <K extends keyof WindowEventMap>(
      type: K,
      fn: (e: WindowEventMap[K]) => void,
      opts: AddEventListenerOptions = {},
    ) => {
      const options = { capture: true, ...opts };
      // interactive 為 false 時不處理（取消、失去焦點照常處理，避免卡在拖曳中）
      const always = type === 'pointercancel' || type === 'blur';
      const handler = ((e: WindowEventMap[K]) => {
        if (always || this.interactive) fn(e);
      }) as EventListener;
      window.addEventListener(type, handler, options);
      this.cleanup.push(() => window.removeEventListener(type, handler, options));
    };
    // 蓋在畫布上的 HTML 元素（例如 lil-gui 調整面板、對話框）：點擊交給它們，不要被介面攔截
    const onOtherElement = (e: Event) => e.target instanceof Element && e.target !== canvas;
    listen('pointerdown', (e) => {
      const p = local(e);
      if (!p.inside || onOtherElement(e)) return;
      if (ui.handlePointer('down', p.x, p.y)) {
        capturing = true;
        e.stopPropagation();
      }
    });
    listen('pointermove', (e) => {
      const p = local(e);
      const used = ui.handlePointer('move', p.x, p.y);
      canvas.style.cursor = ui.cursor;
      if (capturing && used) e.stopPropagation(); // 拖曳捲動中
    });
    listen('pointerup', (e) => {
      const p = local(e);
      ui.handlePointer('up', p.x, p.y);
      if (capturing) {
        capturing = false;
        e.stopPropagation();
      }
    });
    listen(
      'wheel',
      (e) => {
        const p = local(e);
        if (!p.inside || onOtherElement(e)) return;
        if (ui.handleWheel(e.deltaX, e.deltaY, p.x, p.y)) {
          e.stopPropagation();
          e.preventDefault();
        }
      },
      { passive: false },
    );
    canvas.addEventListener('pointerleave', () => this.interactive && ui.handlePointer('leave', 0, 0));
    // 鍵盤操作介面（ui.keyboardNavigation 開啟時）：文字輸入框、網頁裡打字時不處理
    listen('keydown', (e) => {
      if (!ui.keyboardNavigation || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (ui.handleKey(e.key, e.shiftKey)) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
    // 收不到放開事件的情況：觸控被瀏覽器取消、視窗失去焦點 → 中斷拖曳，介面不會卡在拖曳中
    const cancel = () => {
      capturing = false;
      ui.cancelPointer();
    };
    listen('pointercancel', cancel);
    listen('blur', cancel);
    // 觸控拖曳（滑桿、搖桿、物品）時不要讓瀏覽器拿去捲動或縮放頁面
    canvas.style.touchAction = 'none';
  }
}
