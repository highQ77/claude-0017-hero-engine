/**
 * 物理材質面板：在 3D 場景編輯器的畫面上浮動的視窗，裡面是嵌入模式的物理編輯器（iframe，physics-editor.html?embed=1）。
 * 編輯碰撞體用的物理材質：每次修改都送回編輯中的物理設定（試玩中馬上看得到），也可以新增、複製一份給這個物件。
 */
import type { PhysicsSettings } from '../../physics/physicsSettings';
import type { PhysicsEmbedReply, PhysicsEmbedRequest, PhysicsEnvelope } from '../shared/physicsEmbed';
import { FloatingPanel } from './floatingPanel';

/** 物理材質面板需要編輯器提供的東西 */
export interface PhysicsPanelHooks {
  /** 物件的碰撞體用的物理材質（沒有指定時空字串；物件或碰撞體不見了時 undefined） */
  read(id: string): string | undefined;
  /** 物件的碰撞體改用這份材質（記一步復原） */
  assign(id: string, material: string): void;
  /** 物理設定改了；dirty：還沒存檔 */
  settings(file: PhysicsSettings | null, dirty: boolean): void;
  /** 場景裡用到這份材質的物件名稱 */
  usersOf(material: string): string[];
}

export class PhysicsPanel extends FloatingPanel {
  private ready = false;
  /** 從哪個物件打開的 */
  private target: string | null = null;
  private material = '';
  private dirty = false;
  private lastUsers = '';
  /** 等嵌入的編輯器回答能不能關 */
  private closing: ((closed: boolean) => void) | null = null;

  /**
   * @param host 放面板的元素（畫面區域）
   * @param hooks 讀寫物件的碰撞體
   */
  constructor(
    host: HTMLElement,
    private readonly hooks: PhysicsPanelHooks,
  ) {
    super(host, {
      store: 'hero-s3d/physics-panel',
      title: '物理材質',
      src: '/physics-editor.html?embed=1',
      frameTitle: '物理編輯器',
      className: 'phys-panel',
    });
    addEventListener('message', (e: MessageEvent) => {
      if (e.origin !== location.origin || !this.iframe || e.source !== this.iframe.contentWindow) return;
      const msg = (e.data as Partial<PhysicsEnvelope<PhysicsEmbedReply>> | null)?.heroPhysics;
      if (msg && typeof msg === 'object' && typeof msg.type === 'string') this.onReply(msg);
    });
  }

  /**
   * 編輯物件的碰撞體用的物理材質（沒有指定時：挑一份或新增）
   * @param id 物件
   */
  open(id: string): void {
    this.closing?.(false);
    this.target = id;
    this.material = this.hooks.read(id) ?? '';
    this.show('');
    this.refreshTitle();
    this.sendOpen();
  }

  /** 場景改了：物件換了材質時跟著換，更新用到的物件 */
  refresh(): void {
    if (!this.isOpen) return;
    if (this.target !== null) {
      const now = this.hooks.read(this.target);
      if (now === undefined) {
        this.target = null;
        return this.sendOpen();
      }
      if (now !== this.material) {
        this.material = now;
        this.refreshTitle();
        return this.sendOpen();
      }
    }
    const users = this.hooks.usersOf(this.material);
    if (JSON.stringify(users) === this.lastUsers) return;
    this.lastUsers = JSON.stringify(users);
    this.send({ type: 'users', users });
  }

  close(): Promise<boolean> {
    if (!this.isOpen) return Promise.resolve(true);
    if (!this.ready) {
      this.hide();
      return Promise.resolve(true);
    }
    this.closing?.(false);
    return new Promise((resolve) => {
      this.closing = (closed) => {
        this.closing = null;
        resolve(closed);
      };
      this.send({ type: 'close' });
    });
  }

  private hide(): void {
    this.el.hidden = true;
    this.target = null;
  }

  private refreshTitle(): void {
    this.titleEl.textContent = `物理材質 ${this.material || '（沒有指定）'}${this.dirty ? ' ●' : ''}`;
  }

  private sendOpen(): void {
    const users = this.hooks.usersOf(this.material);
    this.lastUsers = JSON.stringify(users);
    this.send({ type: 'open', material: this.material, target: this.target, users });
  }

  /** 還沒載入完成時不送：準備好時會送目前的狀態 */
  private send(req: PhysicsEmbedRequest): void {
    if (this.ready)
      this.iframe?.contentWindow?.postMessage(
        { heroPhysics: req } satisfies PhysicsEnvelope<PhysicsEmbedRequest>,
        location.origin,
      );
  }

  private onReply(msg: PhysicsEmbedReply): void {
    if (msg.type === 'ready') {
      this.ready = true;
      if (this.isOpen) this.sendOpen();
    } else if (msg.type === 'settings') {
      this.dirty = msg.dirty;
      this.refreshTitle();
      this.hooks.settings(msg.file, msg.dirty);
    } else if (msg.type === 'assign') {
      if (msg.target === this.target) this.hooks.assign(msg.target, msg.material);
    } else if (msg.type === 'closed') {
      this.hide();
      this.closing?.(true);
    }
  }
}
