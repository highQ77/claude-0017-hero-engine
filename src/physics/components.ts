import type { BufferGeometry } from 'three';
import type { HeightfieldShape } from '../scene/keys';
import type { Entity } from '../ecs/Entity';
import { defineComponent } from '../ecs/Component';

/** 剛體種類：dynamic（受力與重力影響）、fixed（不動）、kinematic（由程式移動，會推開其他物體） */
export type RigidBodyType = 'dynamic' | 'fixed' | 'kinematic';

/**
 * 剛體：讓實體受物理模擬控制。
 * - dynamic：受重力與碰撞影響，位置由物理寫回 Transform
 * - fixed：不會動（地板、牆壁），改 Transform 可以搬移它
 * - kinematic：由你改 Transform 來移動（電梯、移動平台），會推開其他物體
 *
 * 剛體實體最好沒有父節點；有父節點時會自動換算座標。
 * 建立後才修改的欄位：只有 type 以外的數值會即時套用。
 */
export interface RigidBodyData {
  /** 剛體種類（預設 dynamic） */
  type: RigidBodyType;
  /** 移動的阻力（越大越快停下） */
  linearDamping: number;
  /** 旋轉的阻力 */
  angularDamping: number;
  /** 重力倍率（0 為不受重力） */
  gravityScale: number;
  /** 連續碰撞偵測：高速物體（子彈）避免穿牆 */
  ccd: boolean;
  /** 可旋轉的軸，例如角色只允許繞 Y 軸轉：{ x: false, y: true, z: false } */
  rotations: { x: boolean; y: boolean; z: boolean };
  /** 靜止一段時間後休眠以節省效能 */
  canSleep: boolean;
}

/** 剛體元件：讓實體受物理模擬（需要 Collider） */
export const RigidBody = defineComponent<RigidBodyData>('RigidBody', () => ({
  type: 'dynamic',
  linearDamping: 0,
  angularDamping: 0.05,
  gravityScale: 1,
  ccd: false,
  rotations: { x: true, y: true, z: true },
  canSleep: true,
}));

/**
 * 碰撞形狀：方塊、球、膠囊、圓柱、圓錐、凸包（用網格）、三角網格（用網格，只能是固定的）、
 * 高度場（地形，只能是固定的）
 */
export type ColliderShape =
  | 'box'
  | 'sphere'
  | 'capsule'
  | 'cylinder'
  | 'cone'
  | 'convexHull'
  | 'trimesh'
  | 'heightfield';

/**
 * 碰撞形狀。掛在剛體實體上，或剛體的子孫實體上（組合形狀）。
 * 沒有任何剛體時，就是一個固定不動的碰撞體。
 *
 * 大小會乘上實體的世界縮放（在建立時計算）。
 * 形狀相關欄位建立後修改不會生效；摩擦、彈性、密度、感應器、碰撞層、物理材質可以即時修改。
 */
export interface ColliderData {
  /** 碰撞形狀（預設 box） */
  shape: ColliderShape;
  /** box 的半邊長 */
  halfExtents: { x: number; y: number; z: number };
  /** sphere、capsule、cylinder、cone 的半徑 */
  radius: number;
  /** capsule、cylinder、cone 沿 Y 軸的半高 */
  halfHeight: number;
  /** convexHull、trimesh 用的幾何；null 時使用同一實體 MeshRenderer 的幾何（需要安裝 RenderPlugin） */
  geometry: BufferGeometry | null;
  /**
   * heightfield 用的高度；null 時使用同一實體的地形（需要安裝 TerrainPlugin，地形載入後才建立）。
   * 地形的 Terrain 元件預設自動加上這個碰撞體。
   */
  heightfield: HeightfieldShape | null;
  /** 相對於實體的位移 */
  offset: { x: number; y: number; z: number };
  /** 摩擦力 */
  friction: number;
  /** 彈性 0~1 */
  restitution: number;
  /** 密度（決定質量） */
  density: number;
  /** 感應器：只偵測重疊、不產生碰撞（例如觸發區域、拾取物） */
  sensor: boolean;
  /**
   * 碰撞層的名稱（物理設定檔 physics/project.physics.json 的 layers，物理編輯器裡設定誰會碰誰）；
   * 空字串用設定檔的 defaults.layer。groups 有設定（不是預設值）時不看這個
   */
  layer: string;
  /**
   * 物理材質的名稱（物理設定檔的 materials）；有設定時摩擦、彈性用材質的，不看 friction、restitution。
   * 空字串用設定檔的 defaults.material（通常是沒有）
   */
  material: string;
  /** 碰撞群組，用 collisionGroups() 產生；預設與所有物體碰撞（改用 layer） */
  groups: number;
  /** 是否回報碰撞事件 */
  events: boolean;
}

/** 碰撞體元件：沒有剛體時是固定的碰撞體（地板、牆） */
export const Collider = defineComponent<ColliderData>('Collider', () => ({
  shape: 'box',
  halfExtents: { x: 0.5, y: 0.5, z: 0.5 },
  radius: 0.5,
  halfHeight: 0.5,
  geometry: null,
  heightfield: null,
  offset: { x: 0, y: 0, z: 0 },
  friction: 0.5,
  restitution: 0,
  density: 1,
  sensor: false,
  layer: '',
  material: '',
  groups: 0xffffffff,
  events: true,
}));

/**
 * 產生碰撞群組（0~15 號）。
 * @param memberships 自己屬於哪些群組
 * @param filters 會和哪些群組碰撞
 * @example
 * const PLAYER = 0, ENEMY = 1, BULLET = 2;
 * collision.groups([BULLET], [ENEMY]); // 子彈只打敵人
 */
export function collisionGroups(memberships: number[], filters: number[]): number {
  const mask = (list: number[]) =>
    list.reduce((m, g) => {
      if (g < 0 || g > 15) throw new Error(`碰撞群組必須是 0~15：${g}`);
      return m | (1 << g);
    }, 0);
  return ((mask(memberships) << 16) | mask(filters)) >>> 0;
}

/**
 * 關節種類：
 * - fixed：焊死（保持建立時的相對位置與角度）
 * - ball：球窩，可以往各方向轉（吊燈、鎖鏈、肩膀）
 * - hinge：鉸鏈，只繞 axis 轉（門、輪子、吊橋的木板）
 * - slider：滑軌，只沿 axis 移動（抽屜、升降台）
 * - rope：繩子，兩點的距離不超過 length
 * - spring：彈簧，兩點拉回 length 的距離
 */
export type JointType = 'fixed' | 'ball' | 'hinge' | 'slider' | 'rope' | 'spring';

/**
 * 關節：把這個實體的剛體和另一個剛體接在一起。放在其中一邊（自己或祖先要有 RigidBody），另一邊用 target 指定。
 * 一個實體一個關節；要好幾個時放在子實體上（子實體算同一個剛體）。
 * 角度的單位是度，距離是公尺。
 */
export interface JointData {
  /** 種類（預設 hinge） */
  type: JointType;
  /** 另一邊：場景檔裡的實體 id（同一個預製物件裡直接寫裡面的 id）；空字串是固定在世界上 */
  target: string;
  /** 另一邊的實體（程式直接指定時用，優先於 target；不存進場景檔） */
  targetEntity: Entity | null;
  /** 接點：這個實體的區域座標 */
  anchor: { x: number; y: number; z: number };
  /** 自動算另一邊的接點：建立時和 anchor 同一個位置（繩子、彈簧的兩個接點不同，一律用 targetAnchor） */
  autoAnchor: boolean;
  /** 另一邊的接點：target 的區域座標（固定在世界上時是世界座標） */
  targetAnchor: { x: number; y: number; z: number };
  /** 鉸鏈、滑軌的軸，球窩限制角度時的中心方向（這個實體的區域座標） */
  axis: { x: number; y: number; z: number };
  /** 限制活動範圍：鉸鏈、滑軌、球窩（繞軸扭轉）用 min～max，球窩另外用 swing */
  limited: boolean;
  /** 最小角度（度）或位移（公尺） */
  min: number;
  /** 最大角度（度）或位移（公尺） */
  max: number;
  /** 球窩：軸可以往旁邊擺多少度（大約值，斜的方向會多一點） */
  swing: number;
  /** 馬達：鉸鏈、滑軌自己動（自動門、風車、升降台） */
  motor: boolean;
  /** 馬達的速度（度／秒、公尺／秒） */
  motorVelocity: number;
  /** 馬達要停在哪裡（度、公尺）；motorStiffness 大於 0 時才有作用 */
  motorPosition: number;
  /** 拉向 motorPosition 的力道；0 是只看速度 */
  motorStiffness: number;
  /** 追上速度的力道（越大越快到達、越不容易被擋住） */
  motorDamping: number;
  /** 繩子的最大距離、彈簧的自然長度（公尺） */
  length: number;
  /** 彈簧的硬度 */
  stiffness: number;
  /** 彈簧的阻尼（越大越快停下來） */
  damping: number;
  /** 接在一起的兩個物體之間要不要碰撞 */
  collide: boolean;
}

/** 關節元件：把兩個剛體接在一起（門、吊橋、繩子、彈簧） */
export const Joint = defineComponent<JointData>('Joint', () => ({
  type: 'hinge',
  target: '',
  targetEntity: null,
  anchor: { x: 0, y: 0, z: 0 },
  autoAnchor: true,
  targetAnchor: { x: 0, y: 0, z: 0 },
  axis: { x: 0, y: 1, z: 0 },
  limited: false,
  min: -90,
  max: 90,
  swing: 45,
  motor: false,
  motorVelocity: 0,
  motorPosition: 0,
  motorStiffness: 0,
  motorDamping: 100,
  length: 1,
  stiffness: 50,
  damping: 2,
  collide: false,
}));
