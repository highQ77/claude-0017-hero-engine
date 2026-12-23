/**
 * ragdoll 模組的資源鍵（不包含其他程式：其他模組只需要鍵時引用這裡，不會連帶包含整個模組）。
 */
import { defineResource } from '../ecs/Resource';
import type { Ragdolls } from './Ragdolls';

/** 讓系統取得布娃娃的控制（推一下、查各段的實體）：world.requireResource(RagdollsKey) */
export const RagdollsKey = defineResource<Ragdolls>('Ragdolls');
