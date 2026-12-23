/**
 * 3D 場景編輯器的物理材質面板（physicsPanel.ts）與嵌在裡面的物理編輯器（physics-editor.html?embed=1）之間的訊息（postMessage）。
 * 每次修改都送出整份編輯中的物理設定，場景編輯器試玩中的物理直接套用；存檔、放棄後回到磁碟上的版本。
 */
import type { PhysicsSettings } from '../../physics/physicsSettings';

/** 3D 場景編輯器 → 嵌入的物理編輯器 */
export type PhysicsEmbedRequest =
  /** 編輯物理材質；material 空白或專案裡沒有時顯示挑選與新增。target：從哪個物件打開的，users：用到它的物件名稱 */
  | { type: 'open'; material: string; target: string | null; users: string[] }
  /** 用到這份材質的物件（場景改了時更新） */
  | { type: 'users'; users: string[] }
  /** 要關閉：沒有沒存的修改（或使用者同意放棄）時回 closed */
  | { type: 'close' };

/** 嵌入的物理編輯器 → 3D 場景編輯器 */
export type PhysicsEmbedReply =
  /** 載入完成，可以接收要求 */
  | { type: 'ready' }
  /** 目前的物理設定；dirty：還沒存檔（不是時就是磁碟上的內容，null 是專案沒有設定檔） */
  | { type: 'settings'; file: PhysicsSettings | null; dirty: boolean }
  /** 物件改用這份材質（挑選、新增、複製一份） */
  | { type: 'assign'; target: string; material: string }
  /** 可以關閉了 */
  | { type: 'closed' };

/** postMessage 的外層（和其他訊息分開） */
export interface PhysicsEnvelope<T> {
  heroPhysics: T;
}
