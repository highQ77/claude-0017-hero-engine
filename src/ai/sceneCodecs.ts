/**
 * AI 元件的場景檔存讀規則（AIPlugin 安裝時登記）：
 * - SteeringAgent：速度、轉向力、減速距離、保持距離、轉身…（目標、速度向量是執行時的資料，不存）
 * - PathFollower：重新找路的間隔、距離、經過路徑點的距離（目的地、路徑是執行時的資料，不存）
 * - Brain：見 BrainLoader.ts 的 brainCodec（src、tickRate、enabled、vars）
 */
import { type ComponentCodec, plainCodec } from '../scene/SceneFile';
import { brainCodec } from './BrainLoader';
import { PathFollower, SteeringAgent } from './components';

/** SteeringAgent：{ mode, maxSpeed, maxForce, slowRadius, stopDistance, separation, separationRadius, faceMovement, turnSpeed, planar } */
export const steeringAgentCodec = plainCodec(SteeringAgent, {
  skip: ['target', 'targetEntity', 'velocity', 'arrived', 'wanderAngle'],
  choices: { mode: ['idle', 'seek', 'arrive', 'flee', 'pursue', 'evade', 'wander'] },
});

/** PathFollower：{ repathInterval, repathDistance, waypointRadius } */
export const pathFollowerCodec = plainCodec(PathFollower, {
  skip: ['destination', 'targetEntity', 'path', 'index', 'status'],
});

/** AI 模組提供的所有存讀規則 */
export const aiCodecs: readonly ComponentCodec<never>[] = [
  steeringAgentCodec,
  pathFollowerCodec,
  brainCodec,
] as unknown as ComponentCodec<never>[];
