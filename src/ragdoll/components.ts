import type { Entity } from '../ecs/Entity';
import { defineComponent } from '../ecs/Component';
import { type ComponentCodec, plainCodec } from '../scene/SceneFile';

/** 布娃娃的狀態：還沒開始、設定載入中、正在當布娃娃、正在混回動畫、出錯 */
export type RagdollStatus = 'idle' | 'loading' | 'active' | 'blending' | 'error';

/**
 * 布娃娃：角色（有骨架的 Model）倒下時由物理控制骨頭。
 * active 改成 true：用當下的姿勢建立剛體與關節，動畫不再影響骨頭；改回 false：花 blend 秒混回動畫。
 */
export interface RagdollData {
  /**
   * 布娃娃設定檔（'physics/ragdolls/soldier.ragdoll.json'，物理編輯器做的）；
   * 空字串：依骨頭名稱自動產生（Mixamo、VRM、Unreal、Rigify）
   */
  src: string;
  /** 正在當布娃娃 */
  active: boolean;
  /** 恢復時花幾秒混回動畫 */
  blend: number;
  /** 恢復時把實體搬到倒下的位置（false 會回到原本站的地方） */
  follow: boolean;
  /** 目前的狀態（系統填寫） */
  status: RagdollStatus;
  /** 出錯的原因（系統填寫） */
  error: string | null;
}

/** 布娃娃元件（和 Model 放在同一個實體） */
export const Ragdoll = defineComponent<RagdollData>('Ragdoll', () => ({
  src: '',
  active: false,
  blend: 0.3,
  follow: true,
  status: 'idle',
  error: null,
}));

/** 布娃娃的一段（系統建立的實體）：射線、碰撞事件打到時查是哪個角色的哪根骨頭 */
export interface RagdollPartData {
  /** 角色（有 Ragdoll 的實體） */
  owner: Entity;
  /** 骨頭的名稱 */
  bone: string;
}

/** 布娃娃的一段（系統加上的，不用自己加） */
export const RagdollPart = defineComponent<RagdollPartData>('RagdollPart', () => ({ owner: -1 as Entity, bone: '' }));

/** Ragdoll：{ src, active, blend, follow } */
export const ragdollCodec: ComponentCodec<RagdollData> = plainCodec(Ragdoll, { skip: ['status', 'error'] });
