/**
 * 連到執行中的遊戲（同一個瀏覽器裡，開發伺服器上的分頁或 iframe）：
 * BroadcastChannel('hero-runtime-debug')，遊戲那端是 src/scene/runtimeDebug.ts。
 */
import {
  RUNTIME_DEBUG_CHANNEL,
  type RuntimeDebugCommand,
  type RuntimeDebugMessage,
  type RuntimeDebugMethod,
  type RuntimeDebugMethods,
} from '../../scene/runtimeDebug';
import { TOOLS } from '../shared/tools';

export interface Game {
  id: string;
  title: string;
  url: string;
  embedded: boolean;
}

/** 超過這個時間沒有回答：當作斷線（例如中斷點停住、頁面當掉） */
const TIMEOUT = 3000;

/** 編輯器、手冊的頁面也用引擎做預覽，不列出來 */
export const isGamePage = (url: string): boolean => {
  const path = url.split('?')[0];
  return !TOOLS.some((t) => path === t.href || (t.href.endsWith('/') && path.startsWith(t.href)));
};

export class RuntimeLink {
  private readonly channel = new BroadcastChannel(RUNTIME_DEBUG_CHANNEL);
  private readonly waiting = new Map<
    string,
    { game: string; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: number }
  >();
  private counter = 0;
  /** 好幾個檢查器同時開著時，回答要認得是誰問的 */
  private readonly self = Math.random().toString(36).slice(2, 8);
  readonly games = new Map<string, Game>();
  /** 在遊戲畫面上點到實體（沒點到、取消時是 null） */
  onPicked: (game: string, e: number | null) => void = () => {};
  /** 遊戲清單改變 */
  onChange: () => void = () => {};

  constructor() {
    this.channel.onmessage = (event: MessageEvent<RuntimeDebugMessage>) => {
      const m = event.data;
      if (m.type === 'hello') {
        if (!isGamePage(m.url)) return;
        this.games.set(m.id, { id: m.id, title: m.title, url: m.url, embedded: m.embedded });
        this.onChange();
      } else if (m.type === 'picked') this.onPicked(m.id, m.e);
      else if (m.type === 'bye') this.forget(m.id);
      else if (m.type === 'reply') {
        const w = this.waiting.get(m.req);
        if (!w) return;
        clearTimeout(w.timer);
        this.waiting.delete(m.req);
        if (m.error !== undefined) w.reject(new Error(m.error));
        else w.resolve(m.result);
      }
    };
    this.refresh();
  }

  /** 重新找開著的遊戲 */
  refresh(): void {
    this.send({ type: 'list' });
  }

  /** 問一個遊戲；它回報錯誤、離開或太久沒回答時拋出錯誤 */
  ask<M extends RuntimeDebugMethod>(
    game: string,
    method: M,
    params: RuntimeDebugMethods[M][0],
  ): Promise<RuntimeDebugMethods[M][1]> {
    const req = `${this.self}-${++this.counter}`;
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.waiting.delete(req);
        reject(new Error('遊戲沒有回應'));
      }, TIMEOUT);
      this.waiting.set(req, { game, resolve: resolve as (v: unknown) => void, reject, timer });
      this.send({ type: 'request', id: game, req, method, params });
    });
  }

  private forget(id: string): void {
    this.games.delete(id);
    for (const [req, w] of [...this.waiting]) {
      if (w.game !== id) continue;
      clearTimeout(w.timer);
      this.waiting.delete(req);
      w.reject(new Error('遊戲已經關閉'));
    }
    this.onChange();
  }

  private send(m: RuntimeDebugCommand): void {
    this.channel.postMessage(m);
  }
}
