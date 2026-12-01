/**
 * <UIOpenBone>：在介面裡播放 OpenBone 骨骼動畫（.obonb／.obon）。
 * 2D 介面（UIPlugin）與 3D 介面面板（UIPanel3D）都可以用：骨架由 three.js 的 WebGPURenderer 畫
 * （WebGPU；瀏覽器不支援時 WebGL2），再畫進介面（和 UICanvas 沒分層時一樣），所以 3D 面板裡也看得到、點得到。
 *
 * 使用前要註冊一次（引擎的模組沒有副作用，不會自動註冊）：
 * @example
 * registerUIOpenBone();
 * // XML：
 * // <UIOpenBone id="hero" src="anim/walker.obonb" stateMachine="character" width="240" height="240"/>
 * const hero = ui.require<UIOpenBone>('hero');
 * hero.whenReady().then((player) => player.setInput('walk', true));
 */
import { createLogger } from '../core/Logger';
import { UIElement, type Attrs, type PointerCapture } from '../ui2d/elements';
import { num } from '../ui2d/draw';
import { registerUIComponent } from '../ui2d/registry';
import { OBonePlayer, type OBoneFit } from './player';
import type { OBoneFiredEvent } from './stateMachine';

const log = createLogger('openbone');

/** 畫在哪一層（和 OpenBonePlugin 的 OBoneLayer 相同；寫在這裡是為了不互相引用） */
type Layer = 'ui' | 'aboveUI' | 'belowUI' | 'belowScene';
const LAYERS: readonly Layer[] = ['ui', 'aboveUI', 'belowUI', 'belowScene'];

/** layer 不是 ui 的元件（OpenBonePlugin 每幀從這裡找自己介面裡的元件） */
export const layeredElements = new Set<UIOpenBone>();

/** 播放器畫布的最大邊長（實體像素） */
const MAX_TEXTURE = 2048;

const bool = (v: string | undefined, fallback: boolean): boolean =>
  v === undefined ? fallback : v !== 'false' && v !== '0';

/**
 * OpenBone 骨骼動畫元件。屬性：
 * - src：檔案網址（.obonb 或 .obon）
 * - stateMachine：狀態機名稱（沒寫 animation 時預設用第一個狀態機）
 * - animation：直接播放的動畫（寫了就不用狀態機）；loop（預設 true）
 * - speed：播放速度（預設 1）；paused：暫停
 * - fit：contain（預設）、cover、fill、none
 * - stageBackground：舞台背景色（沒寫時用檔案的 background；透明時看得到元件的 background）
 * - showBones、showHitAreas：顯示骨頭、點擊範圍（除錯）
 * - scripts：執行檔案裡的腳本（預設 true）；muted：不播事件的音效
 * - layer：畫在哪一層。ui（預設）畫在介面裡；aboveUI 介面上層、belowUI 介面下層（3D 場景上層）、
 *   belowScene 3D 場景下層（當成背景）。後三種要安裝 OpenBonePlugin，位置大小照排版，元件仍然收得到點擊；
 *   belowUI、belowScene 時元件自己不要有背景色（會蓋住角色）。3D 介面面板裡永遠是 ui
 *
 * 事件：ready（event.value 是播放器）、animationEvent（event.value 是動畫事件 { name, string, … }）、error
 */
export class UIOpenBone extends UIElement {
  /** 播放器（載入完成前是 null） */
  player: OBonePlayer | null = null;
  /** 載入錯誤訊息 */
  error: string | null = null;
  private loadingSrc = '';
  /** 已經套用到播放器的 animation／stateMachine／loop 屬性（改了才切換） */
  private appliedPlay = '';
  private loadId = 0;
  private ticking = false;
  private readyWaiters: ((p: OBonePlayer) => void)[] = [];
  /** 最後一次繪製的大小（介面座標）：點擊換算用 */
  private lastSize = { width: 1, height: 1 };
  /** 正在把這個元件畫在畫面圖層的 OpenBonePlugin（null：畫在介面裡） */
  screenHost: object | null = null;

  /** 畫在哪一層（layer 屬性） */
  get layer(): Layer {
    const v = this.attrs.layer as Layer | undefined;
    return v && LAYERS.includes(v) ? v : 'ui';
  }

  override defaults(): Attrs {
    return { width: '240', height: '240', fit: 'contain' };
  }

  /** 檔案網址（已解析相對路徑） */
  get src(): string {
    return this.attrs.src ? this.ctx.resolveUrl(this.attrs.src, this) : '';
  }

  /**
   * 換檔案，回傳自己（可以串接）
   * @param src 檔案網址
   */
  setSrc(src: string): this {
    return this.set('src', src);
  }

  /** 重新載入檔案（例如改了 OBoneRenderer.forceWebGL 之後） */
  reload(): void {
    this.load(this.src);
    this.ctx.requestLayout();
  }

  /** 等播放器載入完成 */
  whenReady(): Promise<OBonePlayer> {
    if (this.player) return Promise.resolve(this.player);
    return new Promise((resolve) => this.readyWaiters.push(resolve));
  }

  override applyLayout(): void {
    super.applyLayout();
    const src = this.src;
    if (src !== this.loadingSrc) this.load(src);
    if (this.layer === 'ui') layeredElements.delete(this);
    else layeredElements.add(this);
    this.syncAttrs();
  }

  /** 屬性 → 播放器 */
  private syncAttrs(): void {
    const p = this.player;
    if (!p) return;
    const a = this.attrs;
    p.speed = num(a.speed, 1);
    p.paused = bool(a.paused, false);
    p.fit = (['contain', 'cover', 'fill', 'none'].includes(a.fit ?? '') ? a.fit : 'contain') as OBoneFit;
    p.showBones = bool(a.showBones, false);
    p.showHitAreas = bool(a.showHitAreas, false);
    p.audio.muted = bool(a.muted, false);
    p.background = a.stageBackground !== undefined ? a.stageBackground || null : (p.doc.background ?? null);
    // animation／stateMachine／loop 屬性改了才切換：程式直接呼叫 player.play、useStateMachine 換的動作，
    // 之後重新排版時不會被屬性換回去
    const loop = bool(a.loop, true);
    const key = `${a.animation ?? ''}|${a.stateMachine ?? ''}|${loop}`;
    if (key === this.appliedPlay) {
      this.startTicking();
      this.invalidate();
      return;
    }
    this.appliedPlay = key;
    if (a.animation) {
      const t = p.track;
      if (!t || (t.anim.name !== a.animation && t.anim.id !== a.animation) || t.loop !== loop)
        p.play(a.animation, loop);
    } else {
      const smName = a.stateMachine || p.stateMachineNames[0] || null;
      const sm = p.stateMachine;
      if (smName) {
        if (!sm || (sm.name !== smName && sm.data.id !== smName)) p.useStateMachine(smName);
      } else if (!p.track && p.animationNames[0]) p.play(p.animationNames[0], loop);
    }
    this.startTicking();
    this.invalidate();
  }

  private load(src: string): void {
    this.loadingSrc = src;
    const id = ++this.loadId;
    this.player?.dispose();
    this.player = null;
    this.error = null;
    this.appliedPlay = '';
    if (!src) return;
    const a = this.attrs;
    OBonePlayer.load(src, {
      animation: a.animation || null,
      stateMachine: a.stateMachine || null,
      loop: bool(a.loop, true),
      scripts: bool(a.scripts, true),
      audio: !bool(a.muted, false),
    }).then(
      (player) => {
        if (id !== this.loadId || this.isDestroyed) {
          player.dispose();
          return;
        }
        this.player = player;
        player.onEvent.add((e: OBoneFiredEvent) => this.emit('animationEvent', { value: e }));
        this.syncAttrs();
        this.emit('ready', { value: player });
        for (const fn of this.readyWaiters.splice(0)) fn(player);
      },
      (error: Error) => {
        if (id !== this.loadId) return;
        this.error = error.message;
        log.warn(`OpenBone 載入失敗：${src}：${error.message}（第 ${this.line} 行）`);
        this.emit('error', { value: error.message });
        this.invalidate();
      },
    );
  }

  private startTicking(): void {
    if (this.ticking || !this.player) return;
    this.ticking = true;
    this.ctx.animate?.(this);
  }

  override tick(dt: number): boolean {
    const p = this.player;
    if (!p || this.isDestroyed) {
      this.ticking = false;
      return false;
    }
    p.update(dt);
    // 畫在畫面圖層時介面不用重畫（外掛每幀自己畫）
    if (!this.screenHost) this.ctx.damage?.(this, 0);
    return true;
  }

  override paintContent(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
  ): void {
    this.lastSize = { width: w, height: h };
    const p = this.player;
    if (!p) {
      if (this.error || this.ctx.editorHints) {
        ctx.save();
        ctx.fillStyle = this.error ? '#ff6b6b' : 'rgba(255,255,255,0.5)';
        ctx.font = '12px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(
          this.error ? 'OpenBone 載入失敗' : this.loadingSrc ? '載入中…' : 'UIOpenBone',
          x + w / 2,
          y + h / 2,
        );
        ctx.restore();
      }
      return;
    }
    if (w < 1 || h < 1 || this.screenHost) return;
    // 介面畫布的實際像素比（2D 介面的像素比、3D 面板的解析度倍率都算進去）
    const m = ctx.getTransform();
    const scale = Math.hypot(m.a, m.b) || 1;
    const k = Math.min(scale, MAX_TEXTURE / Math.max(w, h));
    const pw = Math.max(1, Math.round(w * k));
    const ph = Math.max(1, Math.round(h * k));
    p.render(pw, ph);
    // 共用的繪製器：畫面在畫布左上角，下一個播放器畫之前要複製走
    ctx.drawImage(p.canvas, 0, 0, p.renderedWidth, p.renderedHeight, x, y, w, h);
  }

  /** 接收滑鼠（pointerEvents="none" 時穿透） */
  override get interactive(): boolean {
    return this.attrs.pointerEvents !== 'none';
  }

  /** 介面座標 → 元件裡的座標 */
  private local(x: number, y: number): { x: number; y: number; w: number; h: number } {
    const r = this.absoluteRect;
    return { x: x - r.x, y: y - r.y, w: r.width || this.lastSize.width, h: r.height || this.lastSize.height };
  }

  /**
   * 按下：觸發狀態機的 down 監聽；放開在同一個元件上時觸發 up 與 click 監聽，也觸發元件的 click 事件
   * @param x X（介面座標）
   * @param y Y（介面座標）
   */
  override pointerDown(x: number, y: number): PointerCapture | null {
    if (this.attrs.pointerEvents === 'none') return null;
    const p = this.player;
    if (p) {
      const l = this.local(x, y);
      p.pointer('down', l.x, l.y, l.w, l.h);
    }
    return {
      move: () => {},
      up: (ux, uy, target) => {
        const pl = this.player;
        if (pl) {
          const l = this.local(ux, uy);
          pl.pointer('up', l.x, l.y, l.w, l.h);
          if (target === this) pl.pointer('click', l.x, l.y, l.w, l.h);
        }
        if (target === this) this.emit('click');
      },
    };
  }

  /**
   * 滑鼠停在可以點的地方（狀態機的監聽範圍）時顯示手指游標
   * @param x X（介面座標）
   * @param y Y（介面座標）
   */
  override cursorAt(x: number, y: number): string | undefined {
    const p = this.player;
    if (!p) return undefined;
    const l = this.local(x, y);
    return p.hitsListener(l.x, l.y, l.w, l.h) ? 'pointer' : undefined;
  }

  override destroy(): void {
    layeredElements.delete(this);
    this.loadId++;
    this.player?.dispose();
    this.player = null;
    super.destroy();
  }
}

/**
 * 註冊 <UIOpenBone> 元件（之後 XML 裡就能寫 <UIOpenBone>）；重複呼叫沒有關係
 */
export function registerUIOpenBone(): void {
  registerUIComponent('UIOpenBone', UIOpenBone);
}
