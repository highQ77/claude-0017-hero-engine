/**
 * 行為樹編輯器、動畫編輯器「連到遊戲」的共用部分：網址參數、嵌在執行期檢查器裡（?embed=1）。
 *   ?live=<遊戲代號>|<實體>　打開後直接連到這個角色（檔案由角色用的那個決定）
 *   ?embed=1　　　　　　　　只留節點圖、即時狀態與儲存；預覽停下來
 * 檢查器和編輯器在同一個網站：嵌入時檢查器直接呼叫 iframe 裡的 window.liveEditor。
 */

export interface LiveEditor {
  /** 改看另一個角色（清單裡還沒有時，等遊戲回報） */
  connect(game: string, entity: number): void;
  /** 有沒有還沒存的修改 */
  isDirty(): boolean;
}

export type LiveTarget = { game: string; entity: number };

export const liveKey = (t: LiveTarget): string => `${t.game}|${t.entity}`;

/** `代號|實體` → 目標；格式不對時 null */
export function parseLive(text: string | null): LiveTarget | null {
  const m = /^([^|]+)\|(\d+)$/.exec(text ?? '');
  return m ? { game: m[1], entity: Number(m[2]) } : null;
}

/** 編輯器的網址 */
export function liveUrl(page: string, target: LiveTarget, embed: boolean): string {
  return `/${page}.html?${embed ? 'embed=1&' : ''}live=${encodeURIComponent(liveKey(target))}`;
}

/** 嵌入時的版面：第一排工具列收起來，檔名與儲存移到第二排（樣式在各自的 index.html） */
export function setupEmbed(): boolean {
  if (new URLSearchParams(location.search).get('embed') !== '1') return false;
  document.body.classList.add('embed');
  const row = document.querySelectorAll('header .bar-row')[1];
  row.append(document.getElementById('docName')!, document.getElementById('saveBtn')!);
  return true;
}

export function exposeLiveEditor(api: LiveEditor): void {
  (window as unknown as { liveEditor: LiveEditor }).liveEditor = api;
}
