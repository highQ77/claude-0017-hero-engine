/**
 * 虛擬按鈕：touch（剪影重疊）、wave（變化像素的能量累積）、dwell（游標停留）三種觸發的狀態機與冷卻
 * （純函式，不用 opencv：vision.ts 量出重疊、變化比例，這裡決定要不要觸發）。
 */
import type { CamAnchor, CamButton, CamButtonDef, CamButtonEvents, CamKitThresholds, CamTrigger } from './types';

/** 一格量到的數字 */
export interface ButtonInput {
  /** 剪影佔按鈕面積的比例（0～1） */
  overlap: number;
  /** 前後格有變化的像素佔按鈕面積的比例（0～1） */
  change: number;
  /** 手的游標在按鈕裡（而且游標啟用中） */
  cursorInside: boolean;
  /** pinch：這一格有手指在按鈕裡捏下去 */
  pinched?: boolean;
}

/** 按鈕的範圍（像素，處理解析度） */
export interface PxShape {
  /** circle：圓心 cx、cy，半徑 r；rect：中心與寬高 */
  kind: 'circle' | 'rect';
  cx: number;
  cy: number;
  w: number;
  h: number;
  r: number;
}

type Listener = (e: { button: CamButton }) => void;

/** 碰到多少算 hover（剪影重疊比例） */
const HOVER_OVERLAP = 0.05;

export class CamButtonImpl implements CamButton {
  def: CamButtonDef;
  progress = 0;
  hover = false;
  pressed = false;
  /** 由 <UICamButton> 建立（按鈕自己畫，<UICamView> 不畫） */
  fromUI = false;
  /** anchor 算出的位置（畫面座標）；沒有 anchor 時不用 */
  anchored: { x: number; y: number } | null = null;
  private energy = 0;
  private until = -Infinity;
  private since = 0;
  private armed = true;
  private now = 0;
  private readonly listeners = new Map<keyof CamButtonEvents, Set<Listener>>();

  constructor(
    def: CamButtonDef,
    private readonly th: () => CamKitThresholds,
    private readonly anchorOf: (name: CamAnchor) => { x: number; y: number } | null,
  ) {
    this.def = { ...def };
    this.refreshAnchor();
  }

  get id(): string {
    return this.def.id;
  }

  get trigger(): CamTrigger {
    return this.def.trigger ?? 'touch';
  }

  get x(): number {
    if (this.def.anchor) return this.anchored?.x ?? Number.NaN;
    return this.def.x ?? 0.5;
  }

  get y(): number {
    if (this.def.anchor) return this.anchored?.y ?? Number.NaN;
    return this.def.y ?? 0.5;
  }

  get active(): boolean {
    return this.def.enabled !== false && Number.isFinite(this.x) && Number.isFinite(this.y);
  }

  get coolingDown(): boolean {
    return this.now < this.until;
  }

  /** 重新算 anchor 的位置（校正、重新校正後） */
  refreshAnchor(): void {
    this.anchored = this.def.anchor ? this.anchorOf(this.def.anchor) : null;
  }

  set(def: Partial<Omit<CamButtonDef, 'id'>>): void {
    const triggerChanged = def.trigger !== undefined && def.trigger !== this.def.trigger;
    this.def = { ...this.def, ...def, id: this.def.id };
    if ('anchor' in def) this.refreshAnchor();
    if (triggerChanged) this.resetState();
  }

  cooldown(seconds: number): void {
    this.until = this.now + seconds;
    this.progress = 0;
    this.energy = 0;
  }

  on<K extends keyof CamButtonEvents>(type: K, fn: (e: CamButtonEvents[K]) => void): () => void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(fn as Listener);
    return () => this.off(type, fn);
  }

  off<K extends keyof CamButtonEvents>(type: K, fn: (e: CamButtonEvents[K]) => void): void {
    this.listeners.get(type)?.delete(fn as Listener);
  }

  private emit(type: keyof CamButtonEvents): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ button: this });
  }

  /**
   * 不經過攝影機直接觸發（介面按鈕被滑鼠、觸控按下）；冷卻中不觸發
   * @returns 有沒有觸發
   */
  firePress(): boolean {
    if (this.now < this.until || this.def.enabled === false) return false;
    this.until = this.now + (this.def.cooldown ?? this.th().cooldown);
    this.emit('press');
    return true;
  }

  /** 清掉累積的狀態（換觸發方式、重新學背景） */
  resetState(): void {
    this.energy = 0;
    this.progress = 0;
    this.armed = true;
    this.pressed = false;
    if (this.hover) {
      this.hover = false;
      this.emit('leave');
    }
  }

  /**
   * 範圍（像素）；位置還沒決定時 null
   * @param W 處理的寬
   * @param H 處理的高
   */
  shape(W: number, H: number): PxShape | null {
    if (!this.active) return null;
    const cx = this.x * W;
    const cy = this.y * H;
    if (this.def.radius !== undefined) {
      const r = this.def.radius * W;
      return { kind: 'circle', cx, cy, w: 2 * r, h: 2 * r, r };
    }
    const w = (this.def.width ?? 0.2) * W;
    const h = (this.def.height ?? 0.2) * H;
    return { kind: 'rect', cx, cy, w, h, r: 0 };
  }

  /**
   * 一格：依量到的數字更新狀態
   * @param t 時間（秒）
   * @param input 這一格量到的數字；按鈕沒有作用（停用、還沒有位置）時 null
   * @returns 這一格是否觸發
   */
  step(t: number, input: ButtonInput | null): boolean {
    this.now = t;
    this.pressed = false;
    const th = this.th();
    let hover = false;
    if (input) {
      const cooling = t < this.until;
      const cooldown = this.def.cooldown ?? th.cooldown;
      switch (this.trigger) {
        case 'touch': {
          // 冷卻中不碰（例如泡泡破掉、還沒出現）
          const need = this.def.touchRatio ?? th.touch;
          hover = !cooling && input.overlap > HOVER_OVERLAP;
          this.progress = cooling ? 0 : Math.min(1, input.overlap / need);
          if (!cooling && input.overlap > need) this.pressed = true;
          break;
        }
        case 'wave': {
          const need = this.def.energy ?? th.energyTrigger;
          this.energy = this.energy * th.energyDecay + input.change;
          hover = input.overlap > HOVER_OVERLAP;
          this.progress = Math.min(1, this.energy / need);
          if (this.energy > need && !cooling) this.pressed = true;
          break;
        }
        case 'dwell': {
          const on = input.cursorInside;
          if (on !== this.hover) {
            this.since = t;
            this.armed = true;
          }
          hover = on;
          const dwell = this.def.dwell ?? th.dwell;
          this.progress = on && this.armed && !cooling ? Math.min(1, (t - this.since) / dwell) : 0;
          // 觸發後要移開再進來才能再按
          if (on && this.armed && !cooling && this.progress >= 1) {
            this.armed = false;
            this.pressed = true;
          }
          break;
        }
        case 'pinch': {
          // 手指捏的位置在按鈕上就亮起來，捏下去就觸發
          hover = input.cursorInside;
          this.progress = hover && !cooling ? 0.5 : 0;
          if (input.pinched && !cooling) {
            this.progress = 1;
            this.pressed = true;
          }
          break;
        }
      }
      if (this.pressed) this.until = t + cooldown;
    } else {
      this.progress = 0;
      this.energy = 0;
    }
    if (hover !== this.hover) {
      this.hover = hover;
      this.emit(hover ? 'enter' : 'leave');
    }
    if (this.pressed) this.emit('press');
    return this.pressed;
  }
}
