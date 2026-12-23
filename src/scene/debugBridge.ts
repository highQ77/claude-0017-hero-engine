/**
 * 編輯器即時除錯的共用部分（只在開發時）：遊戲裡某一種元件的清單，與被看的那一個的即時狀態。
 * 行為樹（ai/btDebug.ts）、動畫狀態機（animation/animDebug.ts）用它，各有自己的 BroadcastChannel。
 *
 * 編輯器沒有連線時，遊戲只有每秒檢查一次清單；同時只看一個實體，狀態每秒最多送 10 次。
 */
import type { Entity, World } from '../ecs';

const ids = new WeakMap<World, string>();

/** 這個遊戲在除錯連線裡的代號：執行期檢查器、行為樹、動畫狀態機的連線用同一個，才能互相打開 */
export function debugIdOf(world: World): string {
  let id = ids.get(world);
  if (!id) ids.set(world, (id = Math.random().toString(36).slice(2, 10)));
  return id;
}

/** 送狀態的最短間隔（毫秒） */
const STATE_MS = 100;

/** 清單裡的一項 */
export interface DebugListItem {
  entity: number;
  /** 實體名稱（Name 元件；沒有時是空字串） */
  name: string;
  /** 用的檔案（用程式設定時是空字串） */
  src: string;
}

/** 編輯器 → 遊戲，兩種連線都有的訊息 */
export type DebugWatchCommand =
  | { type: 'hello' }
  | { type: 'watch'; game: string; entity: number }
  | { type: 'unwatch' };

/** 遊戲這一端 */
export abstract class DebugBridge<M extends { type: string }> {
  protected readonly game: string;
  protected watching: Entity | null = null;
  private readonly channel: BroadcastChannel;
  private lastSent = Number.NEGATIVE_INFINITY;
  private lastList = '';
  private elapsed = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    protected readonly world: World,
    channel: string,
  ) {
    this.game = debugIdOf(world);
    this.channel = new BroadcastChannel(channel);
    this.channel.onmessage = (ev: MessageEvent<M | DebugWatchCommand>) => {
      const m = ev.data as DebugWatchCommand;
      if (m.type === 'hello') this.sendList(true);
      else if (m.type === 'watch') {
        this.watching = m.game === this.game ? (m.entity as Entity) : null;
        if (this.watching === null) return;
        this.onWatch(this.watching);
        this.flush(); // 馬上送一次：遊戲暫停時也看得到
      } else if (m.type === 'unwatch') this.watching = null;
      else this.onMessage(ev.data as M);
    };
  }

  /** 每幀（要看的系統執行之後） */
  update(dt: number): void {
    this.elapsed += dt;
    // 清單：每秒檢查一次有沒有變
    if (Math.floor(this.elapsed) !== Math.floor(this.elapsed - dt)) this.sendList(false);
    if (this.watching === null || this.timer !== undefined) return;
    const wait = STATE_MS - (performance.now() - this.lastSent);
    if (wait <= 0) this.flush();
    // 太快：晚一點補送。遊戲剛好在這之後暫停、逐幀時，最後一幀的狀態也看得到
    else this.timer = setTimeout(() => this.flush(), wait);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.watching = null;
    this.post(this.byeMessage());
    this.channel.close();
  }

  /** 目前的清單 */
  protected abstract list(): DebugListItem[];
  protected abstract listMessage(list: DebugListItem[]): M;
  protected abstract byeMessage(): M;
  /** 某個實體現在的狀態；沒有可以看的時 null */
  protected abstract stateMessage(e: Entity): M | null;
  /** 開始看一個實體 */
  protected onWatch(_e: Entity): void {}
  /** 其他訊息 */
  protected onMessage(_m: M): void {}

  protected sendList(force: boolean): void {
    const list = this.list();
    const sig = JSON.stringify(list);
    if (!force && sig === this.lastList) return;
    this.lastList = sig;
    this.post(this.listMessage(list));
  }

  protected post(m: M): void {
    try {
      this.channel.postMessage(m);
    } catch {
      /* 頻道關了、內容不能傳送：略過 */
    }
  }

  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.watching === null || !this.world.isAlive(this.watching)) return;
    const m = this.stateMessage(this.watching);
    if (!m) return;
    this.lastSent = performance.now();
    this.post(m);
  }
}
