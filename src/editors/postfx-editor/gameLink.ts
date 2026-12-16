/**
 * 連到遊戲（同一個瀏覽器裡、開發伺服器上的遊戲分頁）：BroadcastChannel('hero-postfx-debug')，
 * 遊戲那端是 src/postfx/postfxDebug.ts（PostProcessingPlugin 在開發時自動建立）。
 * - 列出開著的遊戲（hello）
 * - 從遊戲取得目前的後製設定
 * - 即時套用：編輯器每次改動都送過去；停止時遊戲恢復原本的設定
 */
import { POSTFX_DEBUG_CHANNEL, type PostFxDebugCommand, type PostFxDebugMessage } from '../../postfx/postfxDebug';
import type { PostFxPresetEnvironment, PostFxPresetSettings } from '../../postfx/postfxFile';

/** 一個開著的遊戲分頁 */
export interface GameTab {
  id: string;
  title: string;
  url: string;
  preset: string | null;
}

export class GameLink {
  private readonly channel: BroadcastChannel | null =
    typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(POSTFX_DEBUG_CHANNEL);
  readonly games = new Map<string, GameTab>();
  /** 即時套用到哪個遊戲（null：沒有） */
  liveId: string | null = null;
  /** 遊戲清單改變 */
  onChange: () => void = () => {};
  private waiting = new Map<
    string,
    (s: { settings: PostFxPresetSettings; environment: PostFxPresetEnvironment; preset: string | null }) => void
  >();

  constructor() {
    if (!this.channel) return;
    this.channel.onmessage = (event: MessageEvent<PostFxDebugMessage>) => {
      const m = event.data;
      if (m.type === 'hello') {
        this.games.set(m.id, { id: m.id, title: m.title, url: m.url, preset: m.preset });
        this.onChange();
      } else if (m.type === 'bye') {
        this.games.delete(m.id);
        if (this.liveId === m.id) this.liveId = null;
        this.onChange();
      } else if (m.type === 'settings') {
        this.waiting.get(m.id)?.({ settings: m.settings, environment: m.environment, preset: m.preset });
        this.waiting.delete(m.id);
      }
    };
    this.refresh();
    addEventListener('pagehide', () => this.stopLive());
  }

  private send(m: PostFxDebugCommand): void {
    this.channel?.postMessage(m);
  }

  /** 重新列出開著的遊戲 */
  refresh(): void {
    this.games.clear();
    this.onChange();
    this.send({ type: 'list' });
  }

  /** 取得遊戲目前的設定（1.5 秒沒回應時失敗） */
  get(
    id: string,
  ): Promise<{ settings: PostFxPresetSettings; environment: PostFxPresetEnvironment; preset: string | null }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error('遊戲沒有回應（分頁關掉了？）'));
      }, 1500);
      this.waiting.set(id, (s) => {
        clearTimeout(timer);
        resolve(s);
      });
      this.send({ type: 'get', id });
    });
  }

  /** 開始即時套用到這個遊戲 */
  startLive(id: string, settings: PostFxPresetSettings, environment?: PostFxPresetEnvironment): void {
    if (this.liveId && this.liveId !== id) this.stopLive();
    this.liveId = id;
    this.update(settings, environment);
  }

  /** 送出新的設定（有開即時套用時）；environment：外觀預設檔的光線（省略時不改遊戲的光線） */
  update(settings: PostFxPresetSettings, environment?: PostFxPresetEnvironment): void {
    if (this.liveId) this.send({ type: 'live', id: this.liveId, settings, environment });
  }

  /** 停止即時套用（遊戲恢復原本的設定） */
  stopLive(): void {
    if (this.liveId) this.send({ type: 'stop', id: this.liveId });
    this.liveId = null;
  }
}
