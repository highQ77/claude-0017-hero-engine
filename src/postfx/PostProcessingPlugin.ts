import * as THREE from 'three';
import { RenderPipeline, type WebGPURenderer } from 'three/webgpu';
import { bloom } from 'three/examples/jsm/tsl/display/BloomNode.js';
import GTAONode from 'three/examples/jsm/tsl/display/GTAONode.js';
import { NodeMaterial } from 'three/webgpu';
import DepthOfFieldNode from 'three/examples/jsm/tsl/display/DepthOfFieldNode.js';
import { film } from 'three/examples/jsm/tsl/display/FilmNode.js';
import { fxaa } from 'three/examples/jsm/tsl/display/FXAANode.js';
import { smaa } from 'three/examples/jsm/tsl/display/SMAANode.js';
import type { Engine, Plugin } from '../core/Engine';
import type { EcsPlugin, World } from '../ecs';
import type { OverlayCompositor, RenderPlugin } from '../render/RenderPlugin';
import {
  type EnvironmentSettings,
  blendEnvironment,
  environmentSettings,
  getEnvironment,
  getEnvironmentView,
  getSceneEnvironmentLayer,
  loadPanorama,
  setEnvironment,
  setEnvironmentView,
  setSceneEnvironmentLayer,
  stopEnvironmentTransition,
  transitionEnvironment,
} from '../render/environment';
import { Transform } from '../scene';
import { ColorGradeEffect, colorGradeEffect } from './ColorGradeEffect';
import { type Easing, blendSettings, blendStops, smoothEasing } from './blend';
import { gradeFeatures, gradeUniformValues } from './grade';
import type { LutData } from './lut';
import { lutTexture } from './lutTexture';
import {
  type PostFxPresetBase,
  type PostFxPresetFile,
  cachedPostFxPreset,
  loadPostFxPreset,
  normalizePresetUrl,
  presetEnvironment,
  presetSettings,
  setCachedPostFxPreset,
} from './postfxFile';
import { PostFxVolume, postFxVolumeCodec, volumeWeight } from './PostFxVolume';
import { startPostFxDebug } from './postfxDebug';
import { type DayCycleOptions, type DayCycleState, dayCycleSpan, parseDayCycleKeys } from './dayCycle';
import {
  type AntialiasMode,
  type DeepPartial,
  type PassStage,
  type PostFxSettings,
  type ToneMappingName,
  assignSettings,
  cloneSettings,
  defaultPostFxSettings,
  mergeSettings,
} from './settings';
import { ShaderLibrary, type CustomEffect, type PostFxPass } from '../shaders/ShaderLibrary';
import { ShadersKey } from '../shaders/keys';
import { type ShaderNode, tsl } from '../shaders/tsl';
import { createLogger } from '../core/Logger';
import { PostFxKey } from './keys';
import { registerSceneCodecs, registerScenePreloader, registerSceneSettings } from '../scene/SceneFile';
import { postfxSettings } from './sceneSettings';
export { PostFxKey } from './keys';

export type {
  AntialiasMode,
  DeepPartial,
  PassStage,
  PostFxEffect,
  PostFxSettings,
  RGBTriple,
  ToneMappingName,
} from './settings';
export { defaultPostFxSettings } from './settings';

const log = createLogger('postfx');

/** 節點圖網址整理成相對於 public 的寫法（shaders/crt.shader.json） */
const normalizeUrl = (url: string) => url.replace(/^\.?\//, '');

/** LUT 檔（.cube、圖片） */
const LUT_FILE = /\.(cube|png|jpe?g|webp)$/i;

/** 安裝中的後製外掛（開發時節點圖存檔後通知它們重新載入） */
const installed = new Set<PostProcessingPlugin>();
if (import.meta.hot) {
  import.meta.hot.on('hero:file-changed', (data: { path: string }) => {
    if (data.path.endsWith('.shader.json')) for (const p of installed) p.reloadGraph(data.path);
    // 後製預設檔、LUT 存檔後：清掉快取，用到它們的外掛重新套用
    if (data.path.endsWith('.postfx.json')) {
      setCachedPostFxPreset(data.path, null);
      for (const p of installed) p.reloadPreset(data.path);
    }
    if (LUT_FILE.test(data.path))
      void import('./lut').then(({ setCachedLut }) => {
        setCachedLut(data.path, null);
        for (const p of installed) p.reloadLut(data.path);
      });
  });
}

const TONE_MAPPING: Record<ToneMappingName, THREE.ToneMapping> = {
  none: THREE.NoToneMapping,
  linear: THREE.LinearToneMapping,
  reinhard: THREE.ReinhardToneMapping,
  cineon: THREE.CineonToneMapping,
  aces: THREE.ACESFilmicToneMapping,
  agx: THREE.AgXToneMapping,
  neutral: THREE.NeutralToneMapping,
};

/** 一條建好的後製管線（效果組合改變時重建；數值每幀寫進 uniform） */
interface Chain {
  signature: string;
  pipeline: RenderPipeline;
  scenePass: ShaderNode;
  bloom: ShaderNode | null;
  ao: ShaderNode | null;
  /** 這條管線自己的 uniform */
  u: Record<
    'aoIntensity' | 'focus' | 'focalLength' | 'bokeh' | 'filmIntensity' | 'filmGray' | 'comparePos',
    ShaderNode
  >;
  grade: CustomEffect | null;
  /** settings.effects 建立的效果：第幾項 → 效果 */
  effects: { index: number; pass: CustomEffect }[];
  /** 釋放管線時要一起釋放的節點 */
  owned: { dispose?: () => void }[];
  /** 色調映射前的中間貼圖（效果之間的顏色先畫成貼圖）：解析度跟著 3D 畫面 */
  sceneTextures: ShaderNode[];
}

/** 環境光遮蔽的解析度（相對於 3D 畫面）：遮蔽是柔和的明暗，一半解析度看不出差別，成本只有四分之一 */
const AO_RESOLUTION = 0.5;

// biome-ignore lint/suspicious/noExplicitAny: mixin 的建構子參數必須是 any[]
type EffectNodeClass = new (...args: any[]) => ShaderNode;

/**
 * three.js 的效果節點（環境光遮蔽 GTAO、景深）被重新 setup 時（例如同一個效果在不同的繪製層級畫），
 * 每次都重新產生它們內部的著色器（還會產生新的 uniform 名稱）並標記材質要更新；
 * Safari（WebGL 2）因此要重新編譯（一次幾百毫秒，畫面會頓一下）。
 * 這裡第一次 setup 之後，沿用已經編譯好的材質：新產生的著色器設定在用完即丟的材質上
 */
function stableSetup<T extends EffectNodeClass>(Base: T): T {
  return class extends Base {
    private setUpOnce = false;

    setup(builder: unknown): unknown {
      if (!this.setUpOnce) {
        this.setUpOnce = true;
        return super.setup(builder);
      }
      const self = this as unknown as Record<string, unknown>;
      const keep: [string, unknown][] = [];
      for (const key of Object.keys(self))
        if (key.endsWith('Material') && self[key] instanceof NodeMaterial) {
          keep.push([key, self[key]]);
          self[key] = new NodeMaterial();
        }
      try {
        return super.setup(builder);
      } finally {
        for (const [key, material] of keep) {
          (self[key] as NodeMaterial).dispose();
          self[key] = material;
        }
      }
    }
  };
}

/** 環境光遮蔽（重新 setup 時沿用已經編譯好的材質，見 stableSetup） */
const StableGTAONode = stableSetup(GTAONode as unknown as EffectNodeClass);
/** 景深（重新 setup 時沿用已經編譯好的材質，見 stableSetup） */
const StableDepthOfFieldNode = stableSetup(DepthOfFieldNode as unknown as EffectNodeClass);

/** 保留幾條用過的管線（切換回來時不用重建） */
const MAX_CACHED_CHAINS = 6;
/** 放到一旁、預先編譯時的解析度（只是為了編譯著色器、縮小緩衝區） */
const TINY_SCALE = 0.1;

/**
 * 接下來新建的繪製管線改在背景編譯（three.js 的 compileAsync 用的方式：WebGPU 的 createRenderPipelineAsync、
 * WebGL2 的 KHR_parallel_shader_compile），還沒編譯好的物件這次先不畫。回傳還原的函式。
 * three.js 沒有公開這個開關，這裡包住內部的 _pipelines.getForRender；找不到時維持同步編譯
 */
function compileInBackground(renderer: WebGPURenderer, pending: Promise<void>[]): () => void {
  type GetForRender = (renderObject: unknown, promises?: Promise<void>[] | null) => unknown;
  const pipelines = (renderer as unknown as { _pipelines?: { getForRender?: GetForRender } })._pipelines;
  const original = pipelines?.getForRender;
  if (!pipelines || typeof original !== 'function') return () => {};
  const own = Object.hasOwn(pipelines, 'getForRender');
  pipelines.getForRender = (renderObject, promises) => original.call(pipelines, renderObject, promises ?? pending);
  return () => {
    if (own) pipelines.getForRender = original;
    else delete pipelines.getForRender;
  };
}

/** 釋放一條管線 */
function releaseChain(c: Chain): void {
  for (const node of c.owned) node.dispose?.();
  c.pipeline.dispose();
}

/** 景深模糊大小的基準畫面高度（像素）：maxBlur 在這個高度時，模糊半徑是 maxBlur × 100 像素 */
const DOF_REFERENCE_HEIGHT = 500;

const _pos = new THREE.Vector3();
const _camPos = new THREE.Vector3();

/**
 * 後製外掛：光暈、環境光遮蔽、景深、底片顆粒、暗角、調色、反鋸齒、色調映射。
 * 需先安裝 RenderPlugin。設定可以在執行中隨時修改，下一幀生效。
 *
 * 全部效果都關閉時直接繪製，不會有額外成本。
 */
export class PostProcessingPlugin implements Plugin {
  readonly name = 'postfx';
  readonly dependencies = ['render'] as const;
  /** 目前的後製設定（直接修改欄位即可，例如 settings.bloom.enabled = false） */
  readonly settings: PostFxSettings;
  private render: RenderPlugin | null = null;
  private world: World | null = null;
  private chain: Chain | null = null;
  /**
   * 用過的管線（識別字串 → 管線）：切換回同樣的效果組合時直接用，不用重建。
   * 重建會產生新的著色器程式碼，Safari（WebGL 2）每次都要重新編譯（一次幾百毫秒，畫面會頓一下）。
   * 放回這裡時先縮到很小的解析度，不佔記憶體
   */
  private readonly cache = new Map<string, Chain>();
  /** 等著預先建立的效果組合（每幀在繪製時處理一個） */
  private readonly prewarmQueue: { variant: DeepPartial<PostFxSettings>; done: () => void }[] = [];
  /** 放到一旁、等這一幀畫完再縮小緩衝區的管線（見 renderTiny） */
  private readonly pendingTiny = new Set<Chain>();
  /** 預先建立的著色器還在背景編譯（編譯完才做下一個） */
  private compiling = false;
  private readonly custom: { pass: PostFxPass; stage: PassStage; id: number }[] = [];
  private nextId = 1;
  private offResize: (() => void) | null = null;
  /** 沒有 ShaderPlugin 時，後製自己的著色器庫 */
  private ownLibrary: ShaderLibrary | null = null;
  /** settings.effects 的節點圖：網址 → 載入狀態與註冊的名稱 */
  private readonly graphs = new Map<string, { status: 'loading' | 'ready' | 'error'; name: string }>();
  /** 已經試過從 EffectPresets 註冊的名稱（找不到的只警告一次） */
  private readonly presetTried = new Set<string>();
  /** 取消登記場景設定 */
  private offSettings: () => void = () => {};
  private engine: Engine | null = null;
  /** 這一幀實際用來繪製的設定：settings，或疊上後製範圍（PostFxVolume）之後的結果 */
  private view: PostFxSettings;
  /** 疊上後製範圍用的設定（重複使用，不每幀配置） */
  private readonly volumeView: PostFxSettings;
  /** LUT 檔：路徑 → 3D 貼圖（載入中的沒有 texture） */
  private readonly luts = new Map<string, { texture: THREE.Data3DTexture | null; size: number; failed?: boolean }>();
  /** 進行中的漸變（apply 的 duration） */
  private transition: {
    from: PostFxSettings;
    to: PostFxSettings;
    time: number;
    duration: number;
    easing: Easing;
    done: () => void;
  } | null = null;
  /** apply 的序號（後呼叫的蓋掉先呼叫、還在載入的） */
  private applyId = 0;
  /** 場景設定引用的預設檔（存檔後重新套用用） */
  private sceneSrc: { src: string; overrides: DeepPartial<PostFxSettings>; id: number } | null = null;
  private offPreload: () => void = () => {};
  private offCodecs: () => void = () => {};
  private offDebug: () => void = () => {};
  /** 目前套用的預設檔（apply、場景設定的 src；直接改 settings 不會清掉它） */
  preset: string | null = null;
  /**
   * 比較模式（後製編輯器用，不存檔）：split 時畫面左邊是「只有色調映射與曝光」的原始畫面，
   * 右邊是完成的畫面，分隔線在 position（0~1，從左邊算）
   */
  readonly compare: {
    /** off：不比較；split：左右比較 */
    mode: 'off' | 'split';
    /** 分隔線的位置（0~1，從左邊算） */
    position: number;
  } = { mode: 'off', position: 0.5 };
  /** 後製範圍（PostFxVolume）的效果：false 時不套用（編輯器預覽用） */
  volumesEnabled = true;
  /**
   * 調色時一定放進著色器的部分（旗標，例如 'wlsh'，見 gradeFeatures）：中性的值顏色不變，
   * 編輯器拖曳滑桿經過中性值時才不會換著色器（重新編譯會卡一下）。遊戲用預設的空字串（只放用到的部分）
   */
  gradeHold = '';

  /**
   * @param settings 一開始的後製設定（沒給的用預設值）
   */
  constructor(settings: DeepPartial<PostFxSettings> = {}) {
    this.settings = mergeSettings(defaultPostFxSettings(), settings);
    this.view = this.settings;
    this.volumeView = cloneSettings(this.settings);
  }

  // ───────── 預設檔與漸變 ─────────

  /**
   * 套用一組設定：預設檔的路徑、讀進來的預設檔，或設定物件（寫法和 settings 一樣，只寫要改的）。
   * duration 大於 0 時從目前的畫面慢慢漸變過去（數字、顏色內插；效果的開關不會突然跳，見 blend.ts）。
   * 漸變前會先預先編譯會用到的效果組合、載入 LUT，第一次切換也不會頓一下。
   * 中途再呼叫 apply 時，從目前的樣子接著漸變；先前的 Promise 也會結束。
   * 引擎還沒開始（engine.start 之前）時直接套用，不漸變。
   * @param preset 預設檔的路徑（例如 'postfx/night.postfx.json'）、預設檔，或設定
   * @param options duration：漸變秒數（預設 0，立刻套用）；easing：曲線（預設慢進慢出）；
   *   base：沒寫的欄位回到預設值（defaults）或沿用目前的值（current），預設看檔案（設定物件是 current）；
   *   prewarm：false 時不先編譯（預設 true）
   * @example
   * await postfx.apply('postfx/night.postfx.json', { duration: 2 });
   * postfx.apply({ color: { enabled: true, saturation: 0 } }, { duration: 0.5 });
   */
  async apply(
    preset: string | PostFxPresetFile | DeepPartial<PostFxSettings>,
    options: {
      /** 漸變秒數（預設 0：立刻套用） */
      duration?: number;
      /** 漸變的曲線（預設慢進慢出） */
      easing?: Easing;
      /** 沒寫的欄位：defaults 回到預設值、current 沿用目前的值（預設看檔案；設定物件是 current） */
      base?: PostFxPresetBase;
      /** false：漸變前不先預先編譯（預設 true） */
      prewarm?: boolean;
    } = {},
  ): Promise<void> {
    const id = ++this.applyId;
    let file: Pick<PostFxPresetFile, 'settings' | 'base'>;
    let url: string | null = null;
    if (typeof preset === 'string') {
      url = normalizePresetUrl(preset);
      file = cachedPostFxPreset(url) ?? (await loadPostFxPreset(url));
      if (id !== this.applyId) return; // 載入時又呼叫了 apply
    } else if ('format' in preset && 'settings' in preset) file = preset as PostFxPresetFile;
    else file = { settings: preset as DeepPartial<PostFxSettings>, base: 'current' };
    const target = presetSettings(file, this.settings, options.base);
    // 外觀預設檔的光線（environment）：undefined 不改、null 關掉
    const envTarget = this.render
      ? presetEnvironment(file as PostFxPresetFile, getEnvironment(this.render), options.base)
      : undefined;
    if (target.lut.enabled && target.lut.src) await this.ensureLut(target.lut.src);
    if (envTarget?.skyMode === 'hdr' && envTarget.hdr) await loadPanorama(envTarget.hdr).catch(() => {});
    if (id !== this.applyId) return;
    // 引擎還沒開始時沒有畫面可以漸變（也不會前進）：直接套用
    const duration = this.drawing ? Math.max(0, options.duration ?? 0) : 0;
    this.endTransition();
    const startEnvironment = () =>
      envTarget !== undefined && this.render
        ? transitionEnvironment(this.render, envTarget, { duration, easing: options.easing })
        : Promise.resolve();
    if (duration === 0) {
      assignSettings(this.settings, target);
      void startEnvironment();
      this.preset = url;
      return;
    }
    const from = cloneSettings(this.settings);
    if (options.prewarm !== false && this.render) await this.prewarm(blendStops(from, target));
    if (id !== this.applyId) return;
    this.preset = url;
    const envDone = startEnvironment();
    await new Promise<void>((done) => {
      this.endTransition();
      this.transition = {
        from: cloneSettings(this.settings),
        to: target,
        time: 0,
        duration,
        easing: options.easing ?? smoothEasing,
        done,
      };
    });
    await envDone;
  }

  /** 正在漸變中（apply 的 duration） */
  get transitioning(): boolean {
    return this.transition !== null;
  }

  /** 停止漸變：停在目前的樣子，先前 apply 的 Promise 結束 */
  stopTransition(): void {
    this.applyId++;
    this.endTransition();
    if (this.render) stopEnvironmentTransition(this.render);
  }

  private endTransition(): void {
    const t = this.transition;
    this.transition = null;
    t?.done();
  }

  /** 每幀推進漸變 */
  private stepTransition(): void {
    const t = this.transition;
    if (!t) return;
    t.time += this.engine?.time.unscaledDelta ?? 0;
    const k = Math.min(1, t.time / t.duration);
    // 對焦的實體是遊戲自己設定的，漸變不動它
    const focusOn = this.settings.dof.focusOn;
    blendSettings(this.settings, t.from, t.to, t.easing(k));
    if (k >= 1) assignSettings(this.settings, t.to);
    this.settings.dof.focusOn = focusOn;
    if (k >= 1) this.endTransition();
  }

  // ───────── 日夜循環 ─────────

  private cycle:
    | (DayCycleState & {
        id: number;
        hours: number[];
        looks: { settings: PostFxSettings; environment: EnvironmentSettings | null | undefined }[];
      })
    | null = null;
  private cycleId = 0;

  /**
   * 日夜循環：一天裡的幾個時間點各有一個外觀預設檔，時間在兩個時間點之間時，後製與光線在兩個預設檔之間內插；
   * 太陽的位置照實際的時間（見 dayCycle.ts）。開著時每幀蓋掉 settings 與真實光影（要用 apply 先 stopDayCycle）。
   * 會先載入、預先編譯所有預設檔。
   * @param options keys：時間點與預設檔；hour：從幾點開始；secondsPerHour：遊戲裡的一小時是幾秒（預設 60）；paused
   * @example
   * await postfx.startDayCycle({
   *   keys: [{ hour: 6, preset: 'postfx/dawn.postfx.json' }, { hour: 13, preset: 'postfx/noon.postfx.json' },
   *          { hour: 17.5, preset: 'postfx/dusk.postfx.json' }, { hour: 22, preset: 'postfx/night.postfx.json' }],
   *   hour: 8,
   *   secondsPerHour: 20,
   * });
   */
  async startDayCycle(options: DayCycleOptions): Promise<void> {
    const id = ++this.cycleId;
    const keys = [...options.keys].sort((a, b) => a.hour - b.hour);
    if (!keys.length) throw new Error('startDayCycle：至少要有一個時間點');
    const files = await Promise.all(keys.map((k) => loadPostFxPreset(k.preset)));
    if (id !== this.cycleId) return;
    const looks = files.map((f) => ({
      settings: presetSettings(f, this.settings),
      environment: presetEnvironment(f, null, 'defaults'),
    }));
    await Promise.all(
      looks.filter((l) => l.settings.lut.enabled && l.settings.lut.src).map((l) => this.ensureLut(l.settings.lut.src)),
    );
    for (const l of looks)
      if (l.environment?.skyMode === 'hdr' && l.environment.hdr) void loadPanorama(l.environment.hdr).catch(() => {});
    if (this.render) await this.prewarm(looks.map((l) => l.settings));
    if (id !== this.cycleId) return;
    this.stopTransition();
    this.cycle = {
      id,
      hours: keys.map((k) => k.hour),
      looks,
      hour: options.hour ?? keys[0].hour,
      secondsPerHour: Math.max(0.001, options.secondsPerHour ?? 60),
      paused: options.paused ?? false,
    };
    this.stepDayCycle(0);
  }

  /** 停止日夜循環（停在目前的樣子） */
  stopDayCycle(): void {
    this.cycleId++;
    this.cycle = null;
  }

  /** 進行中的日夜循環（可以直接改 hour、secondsPerHour、paused）；沒有時 null */
  get dayCycle(): DayCycleState | null {
    return this.cycle;
  }

  /** 每幀推進日夜循環 */
  private stepDayCycle(dt: number): void {
    const c = this.cycle;
    if (!c) return;
    if (!c.paused) c.hour += dt / c.secondsPerHour;
    c.hour = ((c.hour % 24) + 24) % 24;
    const { a, b, k } = dayCycleSpan(c.hours, c.hour);
    const A = c.looks[a];
    const B = c.looks[b];
    const focusOn = this.settings.dof.focusOn;
    blendSettings(this.settings, A.settings, B.settings, k);
    this.settings.dof.focusOn = focusOn;
    if (!this.render) return;
    if (A.environment && B.environment) {
      const env = blendEnvironment(A.environment, B.environment, k);
      env.hour = c.hour;
      setEnvironment(this.render, env);
    } else {
      const cur = getEnvironment(this.render);
      if (cur && cur.hour !== c.hour) setEnvironment(this.render, { ...cur, hour: c.hour });
    }
  }

  /**
   * 預先載入並編譯這些預設檔（遊戲載入完成後呼叫：之後切換到它們時不會頓一下）
   * @param urls 預設檔的路徑
   */
  async prewarmPresets(urls: string[]): Promise<void> {
    const files = await Promise.all(urls.map((u) => loadPostFxPreset(u)));
    const targets = files.map((f) => presetSettings(f, this.settings));
    // 外觀預設檔的全景圖也先載入
    for (const f of files)
      if (f.environment && f.environment.skyMode === 'hdr' && f.environment.hdr)
        void loadPanorama(f.environment.hdr).catch(() => {});
    await Promise.all(targets.filter((t) => t.lut.enabled && t.lut.src).map((t) => this.ensureLut(t.lut.src)));
    await this.prewarm(targets);
  }

  /**
   * 預設檔改了（開發時存檔後自動呼叫）：正在用它時重新套用
   * @param url 預設檔的路徑
   */
  reloadPreset(url: string): void {
    const key = normalizePresetUrl(url);
    if (this.sceneSrc?.src === key) {
      const { src, overrides } = this.sceneSrc;
      void loadPostFxPreset(src).then((file) => {
        if (this.sceneSrc?.src !== src) return;
        assignSettings(this.settings, mergeSettings(presetSettings(file, this.settings), overrides));
        if (this.render) setSceneEnvironmentLayer(this.render, 'preset', file.environment);
      });
    } else if (this.preset === key) void this.apply(key);
  }

  /**
   * LUT 檔改了（開發時存檔後自動呼叫）：重新載入
   * @param url LUT 檔的路徑
   */
  reloadLut(url: string): void {
    const key = normalizeUrl(url);
    const entry = this.luts.get(key);
    if (!entry) return;
    this.luts.delete(key);
    void this.ensureLut(key).then(() => entry.texture?.dispose());
  }

  /**
   * 場景設定 postfx 的 src：套用預設檔與覆寫的欄位（見 sceneSettings.ts；場景載入時自動呼叫）
   * @param src 預設檔的路徑
   * @param overrides 場景檔同一個節點上寫的欄位（蓋在預設檔上面）
   * @returns 恢復原本設定的函式（場景卸載時呼叫）
   */
  applySceneSrc(src: string, overrides: DeepPartial<PostFxSettings>): () => void {
    const key = normalizePresetUrl(src);
    const before = cloneSettings(this.settings);
    const prevPreset = this.preset;
    const prevScene = this.sceneSrc;
    const id = ++this.applyId;
    this.endTransition();
    const entry = { src: key, overrides, id };
    this.sceneSrc = entry;
    const render = this.render;
    const prevEnvLayer = render ? getSceneEnvironmentLayer(render, 'preset') : undefined;
    let touchedEnv = false;
    const run = (file: PostFxPresetFile) => {
      if (this.sceneSrc !== entry) return;
      assignSettings(this.settings, mergeSettings(presetSettings(file, this.settings), overrides));
      this.preset = key;
      // 外觀預設檔的光線：放在場景的「預設檔」那一層（場景設定 environment 蓋在它上面）
      if (render && (file.environment !== undefined || touchedEnv)) {
        touchedEnv = true;
        setSceneEnvironmentLayer(render, 'preset', file.environment);
      }
    };
    // 先套覆寫的欄位；預設檔（通常 loadSceneFile 時已經先載入了）好了再整組套用
    assignSettings(this.settings, mergeSettings(this.settings, overrides));
    const cached = cachedPostFxPreset(key);
    if (cached) run(cached);
    else
      loadPostFxPreset(key)
        .then((file) => {
          if (id === this.applyId) run(file);
        })
        .catch((error: Error) => log.warn(error.message));
    return () => {
      if (this.sceneSrc === entry) this.sceneSrc = prevScene;
      if (render && touchedEnv) setSceneEnvironmentLayer(render, 'preset', prevEnvLayer);
      this.endTransition();
      const focusOn = this.settings.dof.focusOn;
      assignSettings(this.settings, before);
      this.settings.dof.focusOn = focusOn;
      this.preset = prevPreset;
    };
  }

  // ───────── LUT ─────────

  /** 載入 LUT 並建立貼圖（已經有了就直接回傳） */
  private async ensureLut(url: string): Promise<void> {
    const key = normalizeUrl(url);
    const entry = this.luts.get(key);
    if (entry?.texture || entry?.failed) return;
    if (!entry) this.luts.set(key, { texture: null, size: 0 });
    try {
      // 讀取、解析 LUT 的程式用到時才載入（沒用 LUT 的遊戲不包含）
      const { cachedLut, loadLut } = await import('./lut');
      const data = cachedLut(key) ?? (await loadLut(key));
      this.setLutTexture(key, data);
    } catch (error) {
      this.luts.set(key, { texture: null, size: 0, failed: true });
      log.warn(`LUT ${key} 載入失敗：${(error as Error).message}`);
    }
  }

  private setLutTexture(key: string, data: LutData): void {
    const cur = this.luts.get(key);
    if (cur?.texture) return;
    this.luts.set(key, { texture: lutTexture(data), size: data.size });
  }

  /**
   * 直接給 LUT 的內容（編輯器預覽還沒存檔的 LUT、遊戲自己產生的 LUT）；之後 settings.lut.src 用這個路徑
   * @param url 代表這個 LUT 的路徑
   * @param data LUT
   */
  setLut(url: string, data: LutData): void {
    const key = normalizeUrl(url);
    const old = this.luts.get(key)?.texture;
    this.luts.set(key, { texture: lutTexture(data), size: data.size });
    old?.dispose();
  }

  /** 這一幀可以用的 LUT（開著、已經載入）；還沒載入時開始載入，好了自動加進管線 */
  private readyLut(s: PostFxSettings): { texture: THREE.Data3DTexture; size: number } | null {
    if (!s.lut.enabled || !s.lut.src) return null;
    const key = normalizeUrl(s.lut.src);
    const entry = this.luts.get(key);
    if (entry?.texture) return { texture: entry.texture, size: entry.size };
    if (!entry) void this.ensureLut(key);
    return null;
  }

  // ───────── 後製範圍 ─────────

  /** 這一幀用的設定：settings 疊上攝影機所在的後製範圍 */
  private computeView(camera: THREE.Camera): PostFxSettings {
    if (!this.world || !this.volumesEnabled) {
      this.setVolumeEnvironment(null);
      return this.settings;
    }
    const active: { priority: number; weight: number; target: PostFxSettings; file: PostFxPresetFile }[] = [];
    let any = false;
    this.world.query([PostFxVolume, Transform]).each((_e, v, t) => {
      if (!v.preset || !v.enabled) return;
      if (!any) {
        camera.updateMatrixWorld();
        _camPos.setFromMatrixPosition(camera.matrixWorld);
        any = true;
      }
      const w = volumeWeight(v, t.worldMatrix, _camPos);
      if (w <= 0) return;
      const file = cachedPostFxPreset(v.preset);
      if (!file) {
        void loadPostFxPreset(v.preset).catch((error: Error) => log.warn(`後製範圍：${error.message}`));
        return;
      }
      active.push({ priority: v.priority, weight: w, target: presetSettings(file, this.settings), file });
    });
    active.sort((a, b) => a.priority - b.priority);
    this.volumeEnvironment(active);
    if (!active.length) return this.settings;
    const out = this.volumeView;
    assignSettings(out, this.settings);
    out.dof.focusOn = this.settings.dof.focusOn;
    for (const a of active) {
      if (a.target.lut.enabled && a.target.lut.src) void this.ensureLut(a.target.lut.src);
      blendSettings(out, cloneSettings(out), a.target, a.weight);
    }
    return out;
  }

  /** 後製範圍的預設檔有 environment 時：光線也跟著漸變（以目前的光線為基準，只改預設檔寫的欄位） */
  private volumeEnvironment(active: { weight: number; file: PostFxPresetFile }[]): void {
    const base = this.render && active.length ? getEnvironment(this.render) : null;
    let env: EnvironmentSettings | null = null;
    // 場景沒開真實光影時，範圍的光線不套用（沒有可以漸變的起點）
    if (base)
      for (const a of active) {
        const e = a.file.environment;
        if (!e) continue;
        const from = env ?? base;
        env = blendEnvironment(from, environmentSettings(e, from), a.weight);
      }
    this.setVolumeEnvironment(env);
  }

  private volumeEnvSet = false;
  private setVolumeEnvironment(env: EnvironmentSettings | null): void {
    if (!this.render || (!env && !this.volumeEnvSet)) return;
    setEnvironmentView(this.render, env);
    this.volumeEnvSet = env !== null;
  }

  /**
   * 全螢幕效果用的著色器庫：有安裝 ShaderPlugin 時就是它（和 shaders.defineEffect、shaders.createEffect 同一個），
   * 沒有時是後製自己的。內建的調色（postfx.colorGrade）與 settings.effects 都在這裡註冊
   */
  get shaderLibrary(): ShaderLibrary {
    return this.world?.getResource(ShadersKey) ?? (this.ownLibrary ??= new ShaderLibrary());
  }

  /**
   * 重新載入 settings.effects 裡的節點圖（開發時存檔後自動呼叫）
   * @param url 節點圖檔的網址
   */
  reloadGraph(url: string): void {
    const key = normalizeUrl(url);
    const st = this.graphs.get(key);
    if (!st || st.status === 'loading') return;
    void this.loadGraph(key, st.name);
  }

  /** 目前的效果清單（除錯用），例如 ['render', 'bloom', 'output', 'grade']；直接繪製時為空 */
  get passNames(): string[] {
    if (!this.chain) return [];
    // 識別字串裡有定義的版本（重建用）：顯示時拿掉
    return this.chain.signature
      .split('|')[0]
      .split(',')
      .map((n) => n.replace(/^(fx:\d+:.*|custom\d+|grade(?:\.\w+)?):\d+$/, '$1').replace(/^overlay:.*$/, 'overlay'));
  }

  /**
   * 加入自訂效果：shaders.createEffect 建立的效果，或自己實作 PostFxPass（apply 拿到前一個效果的顏色節點，回傳新的）。
   * stage：scene（預設，色調映射之前，線性、高動態範圍）或 display（之後，畫面上的顏色）
   * @param pass 效果（shaders.createEffect 建立的，或自己實作 PostFxPass）
   * @param stage display（預設，色調映射之後）或 scene（之前，線性、高動態範圍）
   */
  addPass(pass: PostFxPass, stage: PassStage = 'scene'): void {
    this.custom.push({ pass, stage, id: this.nextId++ });
  }

  /**
   * 移除自訂效果（不會釋放它，由加入者負責）
   * @param pass 要移除的效果
   */
  removePass(pass: PostFxPass): void {
    const i = this.custom.findIndex((c) => c.pass === pass);
    if (i !== -1) this.custom.splice(i, 1);
  }

  /**
   * @param engine 引擎
   */
  install(engine: Engine): void {
    const self = this;
    installed.add(this);
    this.engine = engine;
    const render = engine.getPlugin<RenderPlugin>('render')!;
    this.render = render;
    // 介面由後製最後輸出時一起疊上去（省下一次全螢幕的合成）
    render.setDrawHandler((scene, camera, overlay) => this.draw(scene, camera, overlay ?? null), {
      compositesOverlays: true,
    });
    this.offResize = render.onResize(() => {});
    const ecs = engine.getPlugin<EcsPlugin>('ecs');
    if (ecs) {
      this.world = ecs.world;
      ecs.world.setResource(PostFxKey, this);
      this.offSettings = registerSceneSettings(
        ecs.world,
        postfxSettings(() => this.settings, defaultPostFxSettings, this),
      );
      this.offCodecs = registerSceneCodecs(ecs.world, [postFxVolumeCodec as never]);
    }
    // 載入場景檔時先下載場景設定引用的預設檔（場景開始時就是對的樣子）
    this.offPreload = registerScenePreloader((data) => {
      const urls: string[] = [];
      const v = data.settings?.postfx as { src?: unknown } | undefined;
      if (typeof v?.src === 'string') urls.push(v.src);
      const cycle = data.settings?.dayCycle as { keys?: unknown } | undefined;
      if (typeof cycle?.keys === 'string')
        try {
          urls.push(...parseDayCycleKeys(cycle.keys).map((k) => k.preset));
        } catch {
          // 格式錯誤：套用場景設定時會報錯
        }
      if (!urls.length) return undefined;
      // 外觀預設檔的全景圖也一起下載
      return Promise.all(
        urls.map((u) =>
          loadPostFxPreset(u).then((f) =>
            f.environment && f.environment.skyMode === 'hdr' && f.environment.hdr
              ? loadPanorama(f.environment.hdr).then(() => {})
              : undefined,
          ),
        ),
      ).then(() => {});
    });
    // 開發時：後製編輯器可以讀取、即時調整這個遊戲的後製（BroadcastChannel）
    if (import.meta.hot)
      this.offDebug = startPostFxDebug({
        settings: this.settings,
        get preset() {
          return self.preset;
        },
        set preset(v) {
          self.preset = v;
        },
        stopTransition: () => {
          this.stopDayCycle();
          this.stopTransition();
        },
        environment: {
          get: () => getEnvironment(render),
          set: (s) => setEnvironment(render, s),
        },
      });
  }

  uninstall(): void {
    installed.delete(this);
    this.offSettings();
    this.offSettings = () => {};
    this.offCodecs();
    this.offCodecs = () => {};
    this.offPreload();
    this.offPreload = () => {};
    this.offDebug();
    this.offDebug = () => {};
    this.stopTransition();
    this.stopDayCycle();
    for (const l of this.luts.values()) l.texture?.dispose();
    this.luts.clear();
    this.engine = null;
    this.render?.setDrawHandler(null);
    this.offResize?.();
    this.offResize = null;
    this.disposeChain();
    for (const job of this.prewarmQueue.splice(0)) job.done();
    if (this.world?.getResource(PostFxKey) === this) this.world.removeResource(PostFxKey);
    this.render = null;
    this.world = null;
  }

  // ───────── 繪製 ─────────

  /**
   * 繪製一幀（畫到目前的繪製目標）。有後製效果時回傳 'encoded'：已經做過色調映射、轉成 sRGB；
   * 有 overlay 時把介面一起疊上去、直接畫到畫布，回傳 'composited'
   */
  /**
   * 這一幀用的色調映射與曝光：開著真實光影（setEnvironment、場景設定 environment）時用它的
   * （天空的亮度是照它的曝光調的），曝光再乘上後製的 exposure；沒有時用後製的設定
   */
  private toneMapping(): { name: ToneMappingName; exposure: number } {
    const s = this.view;
    const env = this.render ? getEnvironmentView(this.render) : null;
    if (env) return { name: env.toneMapping, exposure: env.exposure * s.exposure };
    return { name: s.toneMapping, exposure: s.exposure };
  }

  private draw(
    scene: THREE.Scene,
    camera: THREE.Camera,
    overlay: OverlayCompositor | null = null,
  ): 'encoded' | 'composited' | undefined {
    const render = this.render!;
    const renderer = render.renderer as WebGPURenderer;
    this.stepDayCycle(this.engine?.time.delta ?? 0);
    this.stepTransition();
    this.view = this.computeView(camera);
    const tone = this.toneMapping();
    renderer.toneMapping = TONE_MAPPING[tone.name];
    renderer.toneMappingExposure = tone.exposure;
    try {
      return this.drawFrame(scene, camera, overlay);
    } finally {
      // 這一幀畫完之後才做：預先建立（每幀一個）、縮小放到一旁的管線
      this.afterFrame(scene, camera, overlay);
    }
  }

  private drawFrame(
    scene: THREE.Scene,
    camera: THREE.Camera,
    overlay: OverlayCompositor | null,
  ): 'encoded' | 'composited' | undefined {
    const render = this.render!;
    const renderer = render.renderer as WebGPURenderer;
    const signature = this.signature(camera, overlay);
    if (signature === null) {
      // 沒有任何效果：直接繪製（色調映射由繪製器處理）
      if (this.chain) this.park(this.chain);
      this.chain = null;
      renderer.toneMapping = TONE_MAPPING[this.toneMapping().name];
      renderer.render(scene, camera);
      return undefined;
    }
    if (this.chain?.signature !== signature) {
      if (this.chain) this.park(this.chain);
      const cached = this.cache.get(signature);
      this.cache.delete(signature);
      this.chain = cached ?? this.build(signature, scene, camera, overlay);
      renderer.toneMapping = TONE_MAPPING[this.toneMapping().name];
    }
    const c = this.chain!;
    this.update(camera);
    // 動態解析度：3D 場景的解析度比例（介面維持完整解析度）
    const scale = render.pixelRatio / Math.max(renderer.getPixelRatio(), 1e-6);
    c.scenePass.setResolutionScale(scale);
    // 環境光遮蔽：three.js 的 GTAO 依畫布大小配置（不跟著 3D 畫面的解析度），這裡自己跟著，再減半
    if (c.ao) c.ao.resolutionScale = AO_RESOLUTION * scale;
    for (const t of c.sceneTextures) t.setResolutionScale(scale);
    c.pipeline.render();
    // 介面：有 overlay 時已經在管線最後疊上去；沒有時由 RenderPlugin 最後疊上去（不受色調映射、後製影響）
    return overlay ? 'composited' : 'encoded';
  }

  /**
   * 這一幀畫完之後：縮小放到一旁的管線、預先建立一個效果組合（每幀一個）。
   * 這些都要畫到畫布（和實際繪製相同的條件，最後一步的著色器才會共用），
   * 但只畫在 1 像素的範圍、不清除畫布，所以看不到：
   * Safari（WebGPU）一幀裡畫布畫了好幾次時，顯示的是第一次畫的內容，
   * 以前先畫這些（3D 只有 1/10 解析度）再畫這一幀，Safari 會看到一格一格的畫面
   */
  private afterFrame(scene: THREE.Scene, camera: THREE.Camera, overlay: OverlayCompositor | null): void {
    const job = this.compiling ? undefined : this.prewarmQueue.shift();
    if (!job && this.pendingTiny.size === 0) return;
    const renderer = this.render!.renderer as WebGPURenderer;
    const viewport = renderer.getViewport(new THREE.Vector4());
    const autoClear = renderer.autoClear;
    renderer.setViewport(0, 0, 1, 1);
    renderer.autoClear = false;
    // 這裡新建的著色器都在背景編譯（不卡住畫面；Safari 同步編譯一個組合要很久）
    const pending: Promise<void>[] = [];
    const restore = compileInBackground(renderer, pending);
    /** 有新的著色器在編譯的管線：編譯完再畫一次（有些效果畫過才決定最終的著色器，例如環境光遮蔽） */
    const again: Chain[] = [];
    const run = (c: Chain | null, fn: () => void) => {
      const before = pending.length;
      fn();
      if (c && pending.length > before) again.push(c);
    };
    try {
      for (const c of [...this.pendingTiny]) {
        this.pendingTiny.delete(c);
        // 還在保留區（沒被釋放、也沒有又被拿出來用）才縮小
        if (this.cache.get(c.signature) === c) run(c, () => this.renderTiny(c));
      }
      if (job) {
        let chain: Chain | null = null;
        run(null, () => (chain = this.prewarmOne(job.variant, scene, camera, overlay)));
        if (chain && pending.length) again.push(chain);
      }
    } finally {
      restore();
      renderer.setViewport(viewport);
      renderer.autoClear = autoClear;
    }
    if (!pending.length) {
      job?.done();
      return;
    }
    this.compiling = true;
    void Promise.all(pending).then(() => {
      this.compiling = false;
      for (const c of again) this.pendingTiny.add(c);
      job?.done();
    });
  }

  /** 實際使用的反鋸齒方式（auto 依像素比決定） */
  get resolvedAntialias(): Exclude<AntialiasMode, 'auto'> {
    const mode = this.view.antialias;
    const pr = this.render?.pixelRatio ?? 1;
    const resolved = mode === 'auto' ? (pr <= 1.25 ? 'msaa' : 'fxaa') : mode;
    // 環境光遮蔽要讀深度貼圖：多重取樣（MSAA）的深度貼圖不能讀，改用 FXAA
    return resolved === 'msaa' && this.view.ao.enabled ? 'fxaa' : resolved;
  }

  /** 效果組合的識別字串；組合改變時才重建管線。沒有任何效果時回傳 null */
  private signature(camera: THREE.Camera, overlay: OverlayCompositor | null = null): string | null {
    const s = { ...this.view, antialias: this.resolvedAntialias };
    const lib = this.shaderLibrary;
    const names = ['render'];
    if (s.ao.enabled) names.push('ao');
    if (s.dof.enabled) names.push('dof');
    if (s.bloom.enabled) names.push('bloom');
    const effects = this.readyEffects();
    const fx = (e: { index: number; name: string }) => `fx:${e.index}:${e.name}:${lib.version(e.name)}`;
    const custom = (c: { id: number; pass: PostFxPass }) => `custom${c.id}:${c.pass.version ?? 0}`;
    for (const e of effects) if (e.stage === 'scene') names.push(fx(e));
    for (const c of this.custom) if (c.stage === 'scene' && c.pass.enabled !== false) names.push(custom(c));
    names.push('output');
    if (s.film.enabled) names.push('film');
    const lut = this.readyLut(s);
    if (s.color.enabled || s.vignette.enabled || lut) {
      const features = gradeFeatures(s.color, lut !== null, this.gradeHold);
      const def = features ? colorGradeEffect(features) : ColorGradeEffect;
      if (!lib.has(def.name)) lib.defineEffect(def);
      names.push(`grade${features ? `.${features}` : ''}:${lib.version(def.name)}`);
    }
    for (const e of effects) if (e.stage === 'display') names.push(fx(e));
    for (const c of this.custom) if (c.stage === 'display' && c.pass.enabled !== false) names.push(custom(c));
    if (s.antialias === 'fxaa') names.push('fxaa');
    if (s.antialias === 'smaa') names.push('smaa');
    if (this.compare.mode === 'split' && names.length > 2) names.push('compare');
    // 只有 render + output（以及 msaa / 無反鋸齒）等同直接繪製；要疊介面時還是用管線（介面在最後一起輸出）
    if (names.length === 2 && !overlay) return null;
    if (overlay) names.push(`overlay:${overlay.key}`);
    const msaa = s.antialias === 'msaa' ? `msaa${s.msaaSamples}` : 'single';
    return `${names.join(',')}|${msaa}|${this.toneMapping().name}|${camera.uuid}`;
  }

  private build(
    signature: string,
    scene: THREE.Scene,
    camera: THREE.Camera,
    overlay: OverlayCompositor | null = null,
  ): Chain {
    const render = this.render!;
    const renderer = render.renderer as WebGPURenderer;
    const s = { ...this.view, antialias: this.resolvedAntialias };
    const { pass, renderOutput, rtt, uniform } = tsl;
    const { vec4, mix, dot, vec3, float } = tsl;
    const owned: { dispose?: () => void }[] = [];
    const u = {
      aoIntensity: uniform(s.ao.intensity),
      focus: uniform(s.dof.focus),
      focalLength: uniform(0),
      bokeh: uniform(0),
      filmIntensity: uniform(s.film.intensity),
      filmGray: uniform(s.film.grayscale ? 1 : 0),
      comparePos: uniform(this.compare.position),
    };
    const names = signature.split('|')[0].split(',');
    const samples = s.antialias === 'msaa' ? Math.max(0, Math.round(s.msaaSamples)) : 0;
    const scenePass = pass(scene, camera, { samples });
    owned.push(scenePass);
    // 環境光遮蔽的法線由深度重建（不另外輸出法線）：半透明的東西（沙塵、煙霧粒子）不寫深度，
    // 如果也輸出法線，它們會蓋掉後面物體的法線，畫面出現一塊塊奇怪的圓形陰影
    let color: ShaderNode = scenePass.getTextureNode('output');
    const chain: Chain = {
      signature,
      pipeline: new RenderPipeline(renderer),
      scenePass,
      bloom: null,
      ao: null,
      u,
      grade: null,
      effects: [],
      owned,
      sceneTextures: [],
    };

    // 色調映射前的效果要讀「前一步的顏色」時，先畫成貼圖：解析度跟著 3D 畫面（動態解析度）。
    // 不這樣做的話 three.js 會自動用整個畫布大小的貼圖，後面的效果（景深、光暈…）都以完整解析度跑
    let beforeOutput = true;
    const sceneTexture = (n: ShaderNode): ShaderNode => {
      if (!beforeOutput || n.isTextureNode || n.isSampleNode) return n;
      const t = rtt(n);
      chain.sceneTextures.push(t);
      owned.push(t);
      return t;
    };

    for (const name of names.slice(1)) {
      if (name === 'dof' || name === 'bloom' || name.startsWith('fx:') || name.startsWith('custom'))
        color = sceneTexture(color);
      if (name === 'ao') {
        const aoNode = new StableGTAONode(scenePass.getTextureNode('depth'), null, camera) as ShaderNode;
        aoNode.radius.value = s.ao.radius;
        chain.ao = aoNode;
        owned.push(aoNode);
        const occlusion = (aoNode as ShaderNode).getTextureNode().r;
        color = vec4(color.rgb.mul(mix(float(1), occlusion, u.aoIntensity)), color.a);
      } else if (name === 'dof') {
        const node = new StableDepthOfFieldNode(
          tsl.convertToTexture(color),
          scenePass.getViewZNode(),
          u.focus,
          u.focalLength,
          u.bokeh,
        ) as ShaderNode;
        owned.push(node as ShaderNode);
        // 景深只處理顏色；alpha 沿用景深前的畫面（景深的輸出沒有保留 alpha：3D 網頁面板挖的洞會變成黑色）
        color = vec4((node as ShaderNode).rgb, color.a);
      } else if (name === 'bloom') {
        const node = bloom(color, s.bloom.strength, s.bloom.radius, s.bloom.threshold);
        chain.bloom = node;
        owned.push(node);
        // 只加顏色、保留原本的 alpha（直接相加的話，光暈的 alpha 也會加上去：
        // 3D 網頁面板挖的洞（alpha 0）會變成不透明的黑色）
        color = vec4(color.rgb.add((node as ShaderNode).rgb), color.a);
      } else if (name === 'output') {
        // 色調映射、轉成 sRGB：之後的效果處理的是畫面上的顏色
        color = renderOutput(color);
        beforeOutput = false;
      } else if (name === 'film') {
        const node = film(color, u.filmIntensity);
        const rgb = (node as ShaderNode).rgb;
        color = vec4(mix(rgb, vec3(dot(rgb, vec3(0.2126, 0.7152, 0.0722))), u.filmGray), color.a);
      } else if (name.startsWith('grade')) {
        // grade:<版本> 或 grade.<旗標>:<版本>
        const features = /^grade(?:\.(\w+))?:/.exec(name)?.[1] ?? '';
        const def = features ? colorGradeEffect(features) : ColorGradeEffect;
        const lib = this.shaderLibrary;
        if (!lib.has(def.name)) lib.defineEffect(def);
        chain.grade = lib.createEffect(def.name);
        color = chain.grade.apply(color);
      } else if (name === 'compare') {
        // 比較：左邊是只有色調映射的原始畫面，右邊是完成的畫面，中間一條線
        const { abs, screenSize, screenUV, select: sel, step } = tsl;
        const original = renderOutput(scenePass.getTextureNode('output'));
        const x = screenUV.x;
        const split = mix(original, color, step(u.comparePos, x));
        const onLine = abs(x.sub(u.comparePos)).mul(screenSize.x).lessThan(1);
        color = sel(onLine, vec4(1, 1, 1, 1), split);
      } else if (name === 'fxaa') {
        color = fxaa(color);
      } else if (name === 'smaa') {
        color = smaa(color);
      } else if (name.startsWith('fx:')) {
        // settings.effects：fx:<第幾項>:<註冊的名稱>:<版本>
        const [, index, registered] = /^fx:(\d+):(.*):\d+$/.exec(name)!;
        const effect = this.shaderLibrary.createEffect(registered);
        chain.effects.push({ index: Number(index), pass: effect });
        color = effect.apply(color);
      } else if (name.startsWith('overlay:') && overlay) {
        // 介面（最後一步：反鋸齒之後，介面不會被模糊）
        color = overlay.composite(color);
      } else if (name.startsWith('custom')) {
        const id = Number(/^custom(\d+):/.exec(name)![1]);
        const custom = this.custom.find((c) => c.id === id);
        if (custom) color = custom.pass.apply(color);
      }
    }

    chain.pipeline.outputNode = color;
    // 色調映射與顏色轉換已經在 renderOutput 做過了
    chain.pipeline.outputColorTransform = false;
    return chain;
  }

  /** 每幀把設定值寫進效果 */
  private update(camera: THREE.Camera, c: Chain = this.chain!): void {
    const s = this.view;
    if (c.bloom) {
      c.bloom.strength.value = s.bloom.strength;
      c.bloom.radius.value = s.bloom.radius;
      c.bloom.threshold.value = s.bloom.threshold;
    }
    if (c.ao) c.ao.radius.value = s.ao.radius;
    c.u.aoIntensity.value = s.ao.intensity;
    c.u.focus.value = this.focusDistance(camera);
    // 舊的景深參數換算：aperture 越大越快變模糊（多遠完全模糊，世界單位）、maxBlur 是模糊程度
    c.u.focalLength.value = 0.02 / Math.max(s.dof.aperture, 1e-5);
    // three.js 景深的模糊半徑是「像素」：依實際繪製的高度換算，畫面多大、像素比多少看起來都一樣
    // （以 500 像素高為基準；否則 2 倍像素比的螢幕、全螢幕時模糊只剩一半以下，幾乎看不出來）
    const heightPx = (this.render?.size.height ?? DOF_REFERENCE_HEIGHT) * (this.render?.pixelRatio ?? 1);
    c.u.bokeh.value = s.dof.maxBlur * 100 * (heightPx / DOF_REFERENCE_HEIGHT);
    c.u.filmIntensity.value = s.film.intensity;
    c.u.filmGray.value = s.film.grayscale ? 1 : 0;
    if (c.grade) {
      const u = c.grade.uniforms;
      u.gradeEnabled.value = s.color.enabled ? 1 : 0;
      u.brightness.value = s.color.brightness;
      u.contrast.value = s.color.contrast;
      u.saturation.value = s.color.saturation;
      (u.tint.value as THREE.Color).set(s.color.tint);
      u.vignetteEnabled.value = s.vignette.enabled ? 1 : 0;
      u.vignetteOffset.value = s.vignette.offset;
      u.vignetteDarkness.value = s.vignette.darkness;
      // 進階調色（有這些 uniform 的效果才寫）
      if (u.wb || u.shadowTint || u.hueCos) {
        const pre = gradeUniformValues(s.color);
        if (u.wb) (u.wb.value as THREE.Vector3).fromArray(pre.wb);
        if (u.shadowTint) {
          (u.shadowTint.value as THREE.Vector3).fromArray(pre.shadowTint);
          (u.highlightTint.value as THREE.Vector3).fromArray(pre.highlightTint);
          u.splitBalance.value = s.color.splitBalance;
        }
        if (u.hueCos) {
          u.hueCos.value = pre.hueCos;
          u.hueSin.value = pre.hueSin;
          u.vibrance.value = s.color.vibrance;
        }
      }
      if (u.lift) {
        (u.lift.value as THREE.Vector3).fromArray(s.color.lift);
        (u.gamma.value as THREE.Vector3).fromArray(s.color.gamma.map((g) => Math.max(g, 1e-3)));
        (u.gain.value as THREE.Vector3).fromArray(s.color.gain);
      }
      if (u.lut) {
        const lut = this.readyLut(s);
        if (lut) {
          u.lut.value = lut.texture;
          u.lutSize.value = lut.size;
        }
        u.lutIntensity.value = s.lut.enabled ? s.lut.intensity : 0;
      }
    }
    c.u.comparePos.value = this.compare.position;
    for (const { index, pass } of c.effects) {
      const e = s.effects[index];
      if (e && typeof e === 'object' && e.uniforms) setUniforms(pass, e.uniforms);
    }
  }

  /** 釋放目前的管線與所有保留的管線 */
  private disposeChain(): void {
    if (this.chain) releaseChain(this.chain);
    this.chain = null;
    for (const c of this.cache.values()) releaseChain(c);
    this.cache.clear();
  }

  /** 管線先放到一旁（之後切換回這個組合時直接用）：縮到很小的解析度；保留太多時釋放最久沒用的 */
  private park(c: Chain, shrink = true): void {
    if (shrink) this.pendingTiny.add(c); // 這一幀畫完再縮小（afterFrame）
    this.cache.delete(c.signature);
    this.cache.set(c.signature, c);
    while (this.cache.size > MAX_CACHED_CHAINS) {
      const [key, old] = this.cache.entries().next().value as [string, Chain];
      this.cache.delete(key);
      releaseChain(old);
    }
  }

  /**
   * 以很小的 3D 解析度畫一次，把管線的緩衝區縮小（放到一旁時）。
   * 畫到目前的繪製目標（在繪製中呼叫：這一幀接著畫的畫面會整個蓋掉）：和實際繪製相同的條件，不會多編譯著色器
   */
  private renderTiny(c: Chain): void {
    const renderer = this.render!.renderer as WebGPURenderer;
    const toneMapping = renderer.toneMapping;
    // 色調映射的方式寫在識別字串裡（和建立時一樣，才不會產生不同的著色器）
    const name = c.signature.split('|')[2] as ToneMappingName;
    if (name in TONE_MAPPING) renderer.toneMapping = TONE_MAPPING[name];
    try {
      c.scenePass.setResolutionScale(TINY_SCALE);
      for (const t of c.sceneTextures) t.setResolutionScale(TINY_SCALE);
      if (c.ao) c.ao.resolutionScale = TINY_SCALE;
      c.pipeline.render();
    } finally {
      renderer.toneMapping = toneMapping;
    }
  }

  // ───────── 預先編譯 ─────────

  /**
   * 預先編譯效果組合的著色器。第一次開啟某個組合時（例如切換風格預設）要先編譯著色器，畫面會頓一下；
   * 遊戲載入完成後呼叫，把之後會用到的組合先畫一次（每幀一個，分散成本；畫完立刻被那一幀的畫面蓋掉，看不到）。
   * 每一項是要和目前設定合併的設定（寫法和 settings 一樣）。建好的管線會保留起來，切換到這個組合時直接用
   * （最多保留 6 條，縮到很小的解析度，不佔記憶體）。
   * 引擎還沒開始（engine.start 之前）時排進佇列、馬上結束，開始繪製後才編譯（不會卡住等不到）。
   * @param variants 之後會用到的設定組合（各自和目前的設定合併）
   * @example
   * await postfx.prewarm([{ bloom: { enabled: true } }, { dof: { enabled: true }, film: { enabled: true } }]);
   */
  async prewarm(variants: DeepPartial<PostFxSettings>[]): Promise<void> {
    if (!this.drawing) {
      for (const variant of variants) this.prewarmQueue.push({ variant, done: () => {} });
      return;
    }
    await Promise.all(
      variants.map((variant) => new Promise<void>((done) => this.prewarmQueue.push({ variant, done }))),
    );
  }

  /** 引擎正在跑（每幀繪製）：預先編譯、漸變才會前進 */
  private get drawing(): boolean {
    return this.engine?.state === 'running' && this.render !== null;
  }

  /**
   * 預先建立一個效果組合的管線，畫一次（編譯著色器），放進保留區。
   * 畫到目前的繪製目標（和實際繪製時相同的條件，最後一步的著色器才會共用；3D 場景用很小的解析度）
   */
  private prewarmOne(
    variant: DeepPartial<PostFxSettings>,
    scene: THREE.Scene,
    camera: THREE.Camera,
    overlay: OverlayCompositor | null,
  ): Chain | null {
    const renderer = this.render!.renderer as WebGPURenderer;
    const saved = this.view;
    const toneMapping = renderer.toneMapping;
    this.view = mergeSettings(saved, variant);
    try {
      const signature = this.signature(camera, overlay);
      if (signature === null || signature === this.chain?.signature || this.cache.has(signature)) return null;
      const chain = this.build(signature, scene, camera, overlay);
      this.update(camera, chain);
      chain.scenePass.setResolutionScale(TINY_SCALE);
      for (const t of chain.sceneTextures) t.setResolutionScale(TINY_SCALE);
      if (chain.ao) chain.ao.resolutionScale = TINY_SCALE;
      renderer.toneMapping = TONE_MAPPING[this.toneMapping().name];
      // 著色器在背景編譯；編譯完 afterFrame 會再畫一次（有些效果第一次畫完才決定最終的著色器）
      chain.pipeline.render();
      this.park(chain, false);
      return chain;
    } finally {
      this.view = saved;
      renderer.toneMapping = toneMapping;
    }
  }

  // ───────── settings.effects ─────────

  /** settings.effects 裡已經可以用的效果（還在載入的先略過；第一次遇到時開始載入） */
  private readyEffects(): { index: number; name: string; stage: PassStage }[] {
    const out: { index: number; name: string; stage: PassStage }[] = [];
    this.view.effects.forEach((e, index) => {
      const obj = typeof e === 'string' ? { name: e } : e;
      if (!obj || obj.enabled === false) return;
      const name = obj.graph ? this.graphEffect(obj.graph, obj.name) : obj.name ? this.namedEffect(obj.name) : null;
      if (name) out.push({ index, name, stage: obj.stage === 'scene' ? 'scene' : 'display' });
    });
    return out;
  }

  /** 已註冊的效果名稱；沒有時試著從 EffectPresets 註冊（非同步，完成後管線自動重建） */
  private namedEffect(name: string): string | null {
    const lib = this.shaderLibrary;
    if (lib.has(name)) return name;
    if (this.presetTried.has(name)) return null;
    this.presetTried.add(name);
    // 用到時才載入內建效果（沒用的遊戲不會打包進來）
    void import('../shaders/presets').then(({ EffectPresets }) => {
      const make = (EffectPresets as Record<string, (() => Parameters<ShaderLibrary['defineEffect']>[0]) | undefined>)[
        name
      ];
      if (!make) {
        log.warn(
          `找不到效果「${name}」：先用 shaders.defineEffect 註冊，或用內建的 ${Object.keys(EffectPresets).join('、')}`,
        );
        return;
      }
      if (!lib.has(name)) lib.defineEffect({ ...make(), name });
    });
    return null;
  }

  /** 節點圖效果註冊的名稱；第一次遇到時開始載入（完成後管線自動重建） */
  private graphEffect(url: string, name?: string): string | null {
    const key = normalizeUrl(url);
    const st = this.graphs.get(key);
    if (st) return st.status === 'ready' ? st.name : null;
    const fileName = key
      .split('/')
      .pop()!
      .replace(/(\.shader)?\.json$/, '');
    void this.loadGraph(key, name ?? fileName);
    return null;
  }

  private async loadGraph(url: string, name: string): Promise<void> {
    const prev = this.graphs.get(url);
    this.graphs.set(url, { status: 'loading', name });
    try {
      // 節點圖的編譯器很大：用到時才載入
      const { loadShaderGraphEffect } = await import('../shaders/graph/file');
      const def = await loadShaderGraphEffect(url, name);
      const lib = this.shaderLibrary;
      if (lib.has(name)) lib.update(name, def);
      else lib.defineEffect(def);
      this.graphs.set(url, { status: 'ready', name });
      // 重新載入：重建管線，效果用新的貼圖、uniform 預設值重新建立
      if (prev?.status === 'ready') this.disposeChain();
    } catch (error) {
      this.graphs.set(url, { status: 'error', name });
      log.warn(`後製效果 ${url} 載入失敗：${(error as Error).message}`);
    }
  }

  /** 景深對焦距離：有 focusOn 時為攝影機到該實體的距離 */
  private focusDistance(camera: THREE.Camera): number {
    const s = this.view.dof;
    const t = s.focusOn !== null ? this.world?.get(s.focusOn, Transform) : undefined;
    if (!t) return s.focus;
    _pos.setFromMatrixPosition(t.worldMatrix);
    // 管線在這之後才繪製：先更新攝影機的世界矩陣（第一幀還沒更新過）
    camera.updateMatrixWorld();
    _camPos.setFromMatrixPosition(camera.matrixWorld);
    return _pos.distanceTo(_camPos);
  }
}

/** 把設定裡的 uniform 值寫進效果（顏色可以是文字、數字；向量可以是陣列） */
function setUniforms(pass: CustomEffect, values: Record<string, unknown>): void {
  const u = pass.uniforms as Record<string, { value: unknown }>;
  for (const [key, value] of Object.entries(values)) {
    const target = u[key];
    if (!target) continue;
    const cur = target.value as {
      isColor?: boolean;
      set?: (...a: unknown[]) => void;
      fromArray?: (a: number[]) => void;
    };
    if (cur?.isColor && (typeof value === 'string' || typeof value === 'number')) cur.set!(value);
    else if (Array.isArray(value) && cur?.fromArray) cur.fromArray(value as number[]);
    else target.value = value;
  }
}
