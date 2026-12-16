/**
 * 後製範圍（PostFxVolume）：場景裡的一塊範圍，攝影機進去時套用一個預設檔（水下、洞穴、毒氣區…）。
 *
 * - 形狀：box（方塊，size 是長寬高，跟著實體的位置、旋轉、縮放）、sphere（球，radius）、global（整個場景）
 * - blend：範圍外面多遠開始漸變（公尺）；0 時一進去就完整套用
 * - priority：重疊時數字大的後套用（蓋在前面的上面）；weight：最多套用多少（0~1）
 * 範圍只影響畫面，不改 postfx.settings（遊戲改的設定照常有效，範圍疊在它上面）。
 */
import { Matrix4, Vector3 } from 'three';
import { defineComponent } from '../ecs/Component';
import { type ComponentCodec, plainCodec } from '../scene/SceneFile';

/** 範圍的形狀 */
export type PostFxVolumeShape = 'box' | 'sphere' | 'global';
export const POSTFX_VOLUME_SHAPES: readonly PostFxVolumeShape[] = ['box', 'sphere', 'global'];

/** 後製範圍的欄位（場景檔 <PostFxVolume preset="…" shape="box" size="20 6 20" blend="2"/>） */
export interface PostFxVolumeData {
  /** 套用的預設檔（相對於 public，例如 'postfx/underwater.postfx.json'） */
  preset: string;
  /** 形狀 */
  shape: PostFxVolumeShape;
  /** 方塊的長寬高（實體自己的座標，會跟著縮放） */
  size: { x: number; y: number; z: number };
  /** 球的半徑（會跟著縮放） */
  radius: number;
  /** 範圍外面多遠開始漸變（公尺） */
  blend: number;
  /** 重疊時數字大的後套用 */
  priority: number;
  /** 最多套用多少（0~1） */
  weight: number;
  /** false：暫時不套用 */
  enabled: boolean;
}

/** 後製範圍元件 */
export const PostFxVolume = defineComponent<PostFxVolumeData>('PostFxVolume', () => ({
  preset: '',
  shape: 'box',
  size: { x: 10, y: 10, z: 10 },
  radius: 5,
  blend: 2,
  priority: 0,
  weight: 1,
  enabled: true,
}));

/** PostFxVolume 的場景檔存讀規則 */
export const postFxVolumeCodec: ComponentCodec<PostFxVolumeData> = plainCodec(PostFxVolume, {
  triples: ['size'],
  choices: { shape: POSTFX_VOLUME_SHAPES },
});

const _inv = new Matrix4();
const _local = new Vector3();
const _scale = new Vector3();

/**
 * 攝影機在這個範圍裡套用多少（0~1，已經乘上 weight）
 * @param v 範圍
 * @param worldMatrix 實體的世界矩陣
 * @param point 攝影機的世界座標
 */
export function volumeWeight(v: PostFxVolumeData, worldMatrix: Matrix4, point: Vector3): number {
  if (!v.enabled || v.weight <= 0) return 0;
  if (v.shape === 'global') return Math.min(1, v.weight);
  _local.copy(point).applyMatrix4(_inv.copy(worldMatrix).invert());
  _scale.setFromMatrixScale(worldMatrix);
  // 距離換回世界的公尺（縮放不均勻時用平均）
  const scale = (Math.abs(_scale.x) + Math.abs(_scale.y) + Math.abs(_scale.z)) / 3;
  let outside: number;
  if (v.shape === 'sphere') outside = (_local.length() - v.radius) * scale;
  else {
    const qx = Math.max(Math.abs(_local.x) - v.size.x / 2, 0);
    const qy = Math.max(Math.abs(_local.y) - v.size.y / 2, 0);
    const qz = Math.max(Math.abs(_local.z) - v.size.z / 2, 0);
    outside = Math.hypot(qx, qy, qz) * scale;
  }
  const w = outside <= 0 ? 1 : v.blend > 0 ? Math.max(0, 1 - outside / v.blend) : 0;
  return w * Math.min(1, v.weight);
}
