/**
 * OpenBone 的畫面圖層：骨骼動畫直接用引擎的繪製器（RenderPlugin 的 WebGPURenderer；不支援 WebGPU 時 WebGL2）畫在畫面上，
 * 可以選擇畫在哪一層：
 *
 *   aboveUI      2D 介面（UI2D）上層：蓋住介面（場景轉場的淡出淡入仍然在最上面）
 *   belowUI      2D 介面下層、3D 場景上層：介面蓋在角色上面，角色蓋在 3D 場景上面
 *   belowScene   3D 場景下層：當成 3D 場景的背景（每幀先畫到一張貼圖，再設成 render.scene.background）
 *
 * 兩種用法：
 * - <UIOpenBone layer="aboveUI|belowUI|belowScene">：位置、大小照介面的排版（元件本身仍然收得到點擊）
 * - openbone.add(player, { layer, x, y, width, height })：自己指定畫面上的範圍（CSS 像素；寬高 0 是整個畫面）
 *
 * 沒有安裝這個外掛時，<UIOpenBone> 的 layer 不起作用（照常畫在介面裡）；3D 介面面板裡的元件也一樣。
 */
import {
  type Color,
  DoubleSide,
  Mesh,
  MeshBasicNodeMaterial,
  OrthographicCamera,
  PlaneGeometry,
  RenderTarget,
  HalfFloatType,
  Scene,
  type Texture,
  Vector2,
  Vector4,
} from 'three/webgpu';
import type { Engine, Plugin } from '../core';
import { createLogger } from '../core/Logger';
import type { RenderPlugin } from '../render/RenderPlugin';
import { tsl } from '../render/tsl';
import type { UIElement } from '../ui2d/elements';
import type { UIPlugin } from '../ui2d/UIPlugin';
import type { OBonePlayer } from './player';
import { layeredElements, type UIOpenBone } from './UIOpenBone';

const log = createLogger('openbone');

/**
 * 骨骼動畫畫在哪一層：
 * ui（UIOpenBone 預設：畫在介面裡，和其他元件一起排序）、aboveUI（介面上層）、
 * belowUI（介面下層、3D 場景上層）、belowScene（3D 場景下層，當成背景）
 */
export type OBoneLayer = 'ui' | 'aboveUI' | 'belowUI' | 'belowScene';

/** 畫在畫面上的圖層（ui 以外） */
export type OBoneScreenLayer = Exclude<OBoneLayer, 'ui'>;

/** 介面上層的疊加順序（2D 介面是 100、場景轉場的淡出淡入是 200） */
export const OBONE_ABOVE_UI_ORDER = 150;
/** 介面下層的疊加順序（在 3D 場景之後、2D 介面之前） */
export const OBONE_BELOW_UI_ORDER = 50;

/** openbone.add 的設定 */
export interface OBoneScreenOptions {
  /** 畫在哪一層 */
  layer: OBoneScreenLayer;
  /** 範圍的左邊（CSS 像素，畫布左上角為原點） */
  x?: number;
  /** 範圍的上邊 */
  y?: number;
  /** 範圍的寬（0 或沒寫：到畫面右邊） */
  width?: number;
  /** 範圍的高（0 或沒寫：到畫面下邊） */
  height?: number;
  /** 由外掛每幀推進播放器（預設 true；自己呼叫 player.update 時設 false） */
  update?: boolean;
}

/** openbone.add 加入的一個動畫 */
export interface OBoneScreenItem {
  /** 播放器 */
  readonly player: OBonePlayer;
  /** 設定（可以隨時修改：換層、移動、改大小） */
  readonly options: OBoneScreenOptions;
  /** 從畫面上拿掉（不會釋放播放器） */
  remove(): void;
}

/** 一個要畫的東西（外掛加入的，或介面元件） */
interface Drawable {
  player: OBonePlayer;
  layer: OBoneScreenLayer;
  /** 畫面上的範圍（CSS 像素） */
  rect: { x: number; y: number; width: number; height: number };
}

/** 一層：場景與正交攝影機（座標是 CSS 像素，Y 向下） */
interface LayerScene {
  scene: Scene;
  camera: OrthographicCamera;
}

function makeLayer(): LayerScene {
  return { scene: new Scene(), camera: new OrthographicCamera(0, 1, 0, 1, -10, 10) };
}

/** 元件和它的上層都看得到 */
function shown(el: UIElement): boolean {
  for (let e: UIElement | null = el; e; e = e.parent) if (!e.visible || e.forceHidden) return false;
  return true;
}

function rootOf(el: UIElement): UIElement {
  let e = el;
  while (e.parent) e = e.parent;
  return e;
}

/**
 * OpenBone 的畫面圖層外掛：讓骨骼動畫畫在 2D 介面上層、介面下層，或 3D 場景下層。需先安裝 RenderPlugin。
 * @example
 * const openbone = new OpenBonePlugin();
 * engine.use(openbone);
 * // XML：<UIOpenBone src="anim/walker.obonb" layer="belowUI" width="300" height="300"/>
 * // 或不經過介面：
 * const player = await OBonePlayer.load('anim/walker.obonb');
 * openbone.add(player, { layer: 'belowScene', x: 0, y: 0, width: 400, height: 400 });
 */
export class OpenBonePlugin implements Plugin {
  readonly name = 'openbone';
  readonly dependencies = ['render'] as const;
  private engine: Engine | null = null;
  private render: RenderPlugin | null = null;
  private readonly items: OBoneScreenItem[] = [];
  private readonly above = makeLayer();
  private readonly below = makeLayer();
  private readonly back = makeLayer();
  /** 3D 場景下層：畫到這張貼圖，再當成場景的背景 */
  private backTarget: RenderTarget | null = null;
  /** 3D 場景原本的背景（belowScene 用完時還原） */
  private savedBackground: Color | Texture | null | undefined = undefined;
  /** 背景色（sRGB 值）：畫在 belowScene 貼圖的最底下 */
  private readonly backColor = tsl.uniform(new Vector4(0, 0, 0, 0));
  private readonly backQuad: Mesh;
  /** 目前由這個外掛畫的介面元件 */
  private readonly claimed = new Set<UIOpenBone>();
  private cleanup: (() => void)[] = [];
  private lastTime = 0;
  private warnedBackground = false;

  constructor() {
    const m = new MeshBasicNodeMaterial({ depthTest: false, depthWrite: false, side: DoubleSide });
    m.colorNode = tsl.vec4(this.backColor);
    this.backQuad = new Mesh(new PlaneGeometry(1, 1), m);
    this.backQuad.frustumCulled = false;
    this.backQuad.renderOrder = -1;
  }

  /**
   * @param engine 引擎
   */
  install(engine: Engine): void {
    this.engine = engine;
    const render = engine.getPlugin<RenderPlugin>('render')!;
    this.render = render;
    this.cleanup.push(
      render.addOverlay(this.above.scene, this.above.camera, OBONE_ABOVE_UI_ORDER),
      render.addOverlay(this.below.scene, this.below.camera, OBONE_BELOW_UI_ORDER),
      render.onBeforeDraw(() => this.prepare()),
    );
  }

  /**
   * @param _engine 引擎
   */
  uninstall(_engine: Engine): void {
    for (const fn of this.cleanup) fn();
    this.cleanup = [];
    for (const el of this.claimed) this.release(el);
    this.claimed.clear();
    this.restoreBackground();
    this.backTarget?.dispose();
    this.backTarget = null;
    this.engine = null;
    this.render = null;
  }

  /**
   * 把播放器畫在畫面上的一層
   * @param player 播放器
   * @param options 哪一層、畫面上的範圍
   * @returns 加入的項目（remove() 拿掉）
   */
  add(player: OBonePlayer, options: OBoneScreenOptions): OBoneScreenItem {
    const item: OBoneScreenItem = {
      player,
      options: { ...options },
      remove: () => {
        const i = this.items.indexOf(item);
        if (i >= 0) this.items.splice(i, 1);
        player.mesh.removeFromParent();
      },
    };
    this.items.push(item);
    return item;
  }

  /** 加入的所有項目 */
  get list(): readonly OBoneScreenItem[] {
    return this.items;
  }

  /** 讓介面元件回到畫在介面裡 */
  private release(el: UIOpenBone): void {
    el.screenHost = null;
    el.player?.mesh.removeFromParent();
    if (!el.isDestroyed) el.invalidate();
  }

  /** 每幀繪製前：推進時間、做三角形、擺到各層 */
  private prepare(): void {
    const render = this.render;
    if (!render) return;
    const now = performance.now();
    const dt = this.lastTime ? Math.min(0.1, (now - this.lastTime) / 1000) : 0;
    this.lastTime = now;
    const { width: W, height: H } = render.size;
    const list: Drawable[] = [];
    for (const item of this.items) {
      const o = item.options;
      if (o.update !== false) item.player.update(dt);
      const x = o.x ?? 0;
      const y = o.y ?? 0;
      list.push({
        player: item.player,
        layer: o.layer,
        rect: { x, y, width: o.width || W - x, height: o.height || H - y },
      });
    }
    this.collectElements(list, W, H);
    // 擺放：每一層依加入順序（介面元件依介面的順序）
    const order = { aboveUI: 0, belowUI: 0, belowScene: 0 };
    let hasBack = false;
    for (const d of list) {
      const { player, rect } = d;
      if (rect.width < 1 || rect.height < 1) {
        player.mesh.removeFromParent();
        continue;
      }
      const p = player.placement(rect.x, rect.y, rect.width, rect.height);
      // 線寬用實體像素算（介面座標 × 畫布像素比）
      player.buildFrame(p.scaleX * render.canvasPixelRatio);
      const layer = d.layer === 'aboveUI' ? this.above : d.layer === 'belowUI' ? this.below : this.back;
      const mesh = player.mesh;
      if (mesh.parent !== layer.scene) layer.scene.add(mesh);
      mesh.position.set(p.x, p.y, 0);
      mesh.scale.set(p.scaleX, p.scaleY, 1);
      mesh.renderOrder = order[d.layer]++;
      if (d.layer === 'belowScene') hasBack = true;
    }
    for (const l of [this.above, this.below, this.back]) {
      // CSS 像素、Y 向下：上邊是 0、下邊是 H。
      // 3D 場景下層畫到貼圖再當背景：背景取樣時上下顛倒（WebGPU、WebGL2 都一樣），這裡先倒過來畫
      const flip = l === this.back;
      l.camera.left = 0;
      l.camera.right = W;
      l.camera.top = flip ? H : 0;
      l.camera.bottom = flip ? 0 : H;
      l.camera.updateProjectionMatrix();
    }
    if (hasBack) this.drawBackground(W, H);
    else this.restoreBackground();
  }

  /** 介面裡 layer 不是 ui 的 <UIOpenBone>（只限這個引擎的 2D 介面） */
  private collectElements(list: Drawable[], W: number, H: number): void {
    const ui = this.engine?.getPlugin<UIPlugin>('ui2d')?.ui;
    const root = ui?.root ?? null;
    const seen = new Set<UIOpenBone>();
    if (root && ui) {
      const sx = W / Math.max(1, ui.size.width);
      const sy = H / Math.max(1, ui.size.height);
      for (const el of layeredElements) {
        if (el.isDestroyed || rootOf(el) !== root) continue;
        const layer = el.layer;
        if (layer === 'ui') continue;
        seen.add(el);
        if (el.screenHost !== this) {
          el.screenHost = this;
          this.claimed.add(el);
          el.invalidate(); // 介面裡不再畫角色
        }
        const player = el.player;
        if (!player || !shown(el)) {
          player?.mesh.removeFromParent();
          continue;
        }
        const r = el.absoluteRect;
        list.push({ player, layer, rect: { x: r.x * sx, y: r.y * sy, width: r.width * sx, height: r.height * sy } });
      }
    }
    // 換回 ui、移除、換到別的介面的元件：還給介面
    for (const el of [...this.claimed])
      if (!seen.has(el)) {
        this.claimed.delete(el);
        this.release(el);
      }
  }

  /** 3D 場景下層：畫到貼圖，設成場景的背景 */
  private drawBackground(W: number, H: number): void {
    const render = this.render!;
    const renderer = render.renderer;
    const scene = render.scene;
    if (this.savedBackground === undefined) {
      this.savedBackground = scene.background as Color | Texture | null;
      const bg = this.savedBackground as { isColor?: boolean } | null;
      if (bg && !bg.isColor && !this.warnedBackground) {
        this.warnedBackground = true;
        log.warn('3D 場景的背景是貼圖（天空盒等）：belowScene 的動畫會取代它，只保留純色背景');
      }
    }
    // 底色：原本的背景色（three.js 的顏色本來就是線性值，貼圖裡也存線性值）
    const saved = this.savedBackground as Color | null;
    if (saved && (saved as { isColor?: boolean }).isColor) this.backColor.value.set(saved.r, saved.g, saved.b, 1);
    else this.backColor.value.set(0, 0, 0, saved ? 1 : 0);
    const quad = this.backQuad;
    if (quad.parent !== this.back.scene) this.back.scene.add(quad);
    quad.position.set(W / 2, H / 2, 0);
    quad.scale.set(W, H, 1);
    const size = renderer.getDrawingBufferSize(new Vector2());
    const w = Math.max(1, Math.round(size.x));
    const h = Math.max(1, Math.round(size.y));
    let target = this.backTarget;
    if (!target) {
      // 存線性值（和 3D 場景一樣，輸出時才轉 sRGB）；半精度避免暗部色階
      target = new RenderTarget(w, h, { samples: 4, type: HalfFloatType });
      this.backTarget = target;
    } else if (target.width !== w || target.height !== h) target.setSize(w, h);
    const prevTarget = renderer.getRenderTarget();
    const autoClear = renderer.autoClear;
    renderer.setRenderTarget(target);
    renderer.autoClear = true;
    renderer.render(this.back.scene, this.back.camera);
    renderer.autoClear = autoClear;
    renderer.setRenderTarget(prevTarget);
    scene.background = target.texture;
  }

  private restoreBackground(): void {
    if (this.savedBackground === undefined) return;
    const scene = this.render?.scene;
    if (scene && scene.background === this.backTarget?.texture) scene.background = this.savedBackground;
    this.savedBackground = undefined;
  }
}
