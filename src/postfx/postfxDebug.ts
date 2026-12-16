/**
 * 開發時，後製編輯器和遊戲分頁之間的連線（同一個瀏覽器的 BroadcastChannel('hero-postfx-debug')）。
 * 只在開發伺服器時建立（PostProcessingPlugin 安裝時，import.meta.hot 存在才呼叫）。
 *
 * 編輯器 → 遊戲：
 *   { type: 'list' }                              每個遊戲回 hello
 *   { type: 'get', id }                           回 settings（目前的設定，存檔的寫法）與 environment（真實光影；false 沒開）
 *   { type: 'live', id, settings, environment? }  即時套用（第一次時記下原本的設定）；environment 省略時不改光線
 *   { type: 'stop', id }                          恢復原本的設定
 * 遊戲 → 編輯器：
 *   { type: 'hello', id, title, url, preset }     頁面載入、收到 list 時
 *   { type: 'settings', id, settings, preset }
 *   { type: 'bye', id }                           頁面關閉、外掛移除時
 */
import { type EnvironmentSettings, environmentDiff, environmentSettings } from '../render/environmentSettings';
import { type PostFxPresetEnvironment, type PostFxPresetSettings, presetSettings, settingsDiff } from './postfxFile';
import { type PostFxSettings, assignSettings, cloneSettings } from './settings';

export const POSTFX_DEBUG_CHANNEL = 'hero-postfx-debug';

/** 編輯器送給遊戲的訊息 */
export type PostFxDebugCommand =
  | { type: 'list' }
  | { type: 'get'; id: string }
  | { type: 'live'; id: string; settings: PostFxPresetSettings; environment?: PostFxPresetEnvironment }
  | { type: 'stop'; id: string };

/** 遊戲送給編輯器的訊息 */
export type PostFxDebugMessage =
  | { type: 'hello'; id: string; title: string; url: string; preset: string | null }
  | {
      type: 'settings';
      id: string;
      settings: PostFxPresetSettings;
      environment: PostFxPresetEnvironment;
      preset: string | null;
    }
  | { type: 'bye'; id: string };

/** 連線需要的外掛功能 */
interface Host {
  readonly settings: PostFxSettings;
  preset: string | null;
  stopTransition(): void;
  /** 真實光影（沒有繪製外掛時省略） */
  environment?: {
    get(): EnvironmentSettings | null;
    set(settings: EnvironmentSettings | null): void;
  };
}

/**
 * 開始和後製編輯器連線；回傳結束的函式
 * @param host 後製外掛
 */
export function startPostFxDebug(host: Host): () => void {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel(POSTFX_DEBUG_CHANNEL);
  const id = Math.random().toString(36).slice(2, 10);
  /** 即時調整前的設定（stop 時恢復） */
  let original: PostFxSettings | null = null;
  /** 即時調整前的真實光影（undefined：沒改過） */
  let originalEnv: EnvironmentSettings | null | undefined;
  const send = (m: PostFxDebugMessage) => channel.postMessage(m);
  const hello = () =>
    send({
      type: 'hello',
      id,
      title: typeof document !== 'undefined' ? document.title : '',
      url: typeof location !== 'undefined' ? location.pathname : '',
      preset: host.preset,
    });
  channel.onmessage = (event: MessageEvent<PostFxDebugCommand>) => {
    const m = event.data;
    if (m.type === 'list') return hello();
    if (m.id !== id) return;
    if (m.type === 'get') {
      const env = host.environment?.get() ?? null;
      send({
        type: 'settings',
        id,
        settings: settingsDiff(host.settings),
        environment: env ? environmentDiff(env) : false,
        preset: host.preset,
      });
    } else if (m.type === 'live') {
      host.stopTransition();
      original ??= cloneSettings(host.settings);
      const focusOn = host.settings.dof.focusOn;
      assignSettings(host.settings, presetSettings({ settings: m.settings, base: 'defaults' }, host.settings));
      host.settings.dof.focusOn = focusOn;
      if (m.environment !== undefined && host.environment) {
        if (originalEnv === undefined) originalEnv = host.environment.get();
        host.environment.set(m.environment === false ? null : environmentSettings(m.environment));
      }
    } else if (m.type === 'stop' && original) {
      const focusOn = host.settings.dof.focusOn;
      assignSettings(host.settings, original);
      host.settings.dof.focusOn = focusOn;
      original = null;
      if (originalEnv !== undefined) host.environment?.set(originalEnv);
      originalEnv = undefined;
    }
  };
  const bye = () => send({ type: 'bye', id });
  if (typeof addEventListener === 'function') addEventListener('pagehide', bye);
  hello();
  return () => {
    bye();
    if (typeof removeEventListener === 'function') removeEventListener('pagehide', bye);
    channel.close();
  };
}
