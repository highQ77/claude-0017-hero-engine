/**
 * terrain 模組的資源鍵（不包含其他程式：其他模組只需要鍵時引用這裡，不會連帶包含整個模組）。
 */
import { defineResource } from '../ecs/Resource';
import type { TerrainController } from './Terrain';

/** 地形的控制器（編輯器取得建立好的網格用）：world.requireResource(TerrainKey).viewOf(e) */
export const TerrainKey = defineResource<TerrainController>('Terrain');
