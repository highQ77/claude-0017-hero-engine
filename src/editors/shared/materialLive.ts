/**
 * 材質編輯器與 3D 場景編輯器之間的訊息。
 *
 * - 即時預覽（BroadcastChannel，同一個開發伺服器的所有分頁）：材質編輯器每次修改送出編輯中的內容，
 *   3D 場景編輯器用它暫時取代那個材質檔（還沒存檔也看得到）；放棄修改時送 revert，回到磁碟上的版本。
 *   材質編輯器開在新分頁或嵌在 3D 場景編輯器裡（iframe）都一樣。
 * - 嵌入（iframe 的 postMessage）：3D 場景編輯器的浮動面板控制裡面的材質編輯器（開哪個材質檔、
 *   直接編輯物件自己的材質、關閉前確認），材質編輯器回報狀態、修改與存檔。
 */
import type { MaterialFile } from '../../render/materialFile';

/** 即時預覽的頻道名稱 */
export const MATERIAL_LIVE_CHANNEL = 'hero-material-live';

/** 即時預覽的訊息 */
export type MaterialLiveMessage =
  /** 編輯中（還沒存檔）的內容 */
  | { type: 'preview'; url: string; file: MaterialFile }
  /** 放棄修改：回到磁碟上的版本 */
  | { type: 'revert'; url: string };

/** 3D 場景編輯器 → 嵌入的材質編輯器 */
export type EmbedRequest =
  /** 打開材質檔；target：從哪個物件打開的（顯示「複製一份給這個物件」），users：用到它的物件名稱 */
  | { type: 'open-file'; name: string; target: string | null; users: string[] }
  /** 直接編輯物件自己的材質（材質描述）；key 代表哪個物件的哪個材質 */
  | { type: 'open-inline'; key: string; label: string; desc: unknown }
  /** 物件自己的材質在場景那邊改了（復原、重做、屬性面板） */
  | { type: 'inline-update'; key: string; desc: unknown }
  /** 用到這個材質檔的物件（場景改了時更新） */
  | { type: 'users'; users: string[] }
  /** 要關閉：沒有沒存的修改（或使用者同意放棄）時回 closed */
  | { type: 'close' };

/** 嵌入的材質編輯器 → 3D 場景編輯器 */
export type EmbedReply =
  /** 載入完成，可以接收要求 */
  | { type: 'ready' }
  /** 標題與有沒有沒存的修改 */
  | { type: 'state'; title: string; dirty: boolean }
  /** 物件自己的材質改了（done：放開滑桿，記一步復原） */
  | { type: 'inline-change'; key: string; desc: unknown; done: boolean }
  /** 物件改用這個材質檔（存成材質檔、複製一份給這個物件） */
  | { type: 'assign'; key: string; url: string }
  /** 編輯物件自己的材質時，復原、重做交給場景 */
  | { type: 'undo' }
  | { type: 'redo' }
  /** 可以關閉了 */
  | { type: 'closed' };

/** postMessage 的外層（和其他訊息分開） */
export interface EmbedEnvelope<T> {
  heroMaterial: T;
}
