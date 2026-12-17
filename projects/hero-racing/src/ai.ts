/**
 * AI 駕駛：沿著賽道中心線往前看一段距離，朝那個點轉向；前面的彎越急，目標速度越低。
 * 每個 AI 有自己的「車道」（偏離中心線的距離，會慢慢飄動），開起來不會排成一直線。
 */
import type { Car, CarControls } from './car';
import type { Track } from './track';

/**
 * 三輛 AI 的設定（難度在這裡調）：
 * - speed：極速是玩家的幾倍
 * - skill：過彎的積極程度（越大彎道越少減速；約 2 時幾乎不減速，是這台車的極限，一圈約 17.5 秒）
 * - lane：偏好的車道（離中心線，公尺）
 * 目前的一圈約 19.0、18.5、18.1 秒（玩家要開得很乾淨才贏得了）
 */
export const AI_PROFILES = [
  { name: '藍隊', color: '#2f7fe0', speed: 0.985, skill: 1.45, lane: 3 },
  { name: '黃隊', color: '#f2b705', speed: 1, skill: 1.55, lane: -1.5 },
  { name: '紫隊', color: '#8e44d6', speed: 1.015, skill: 1.65, lane: 2 },
] as const;

/** 追趕平衡：AI 領先玩家超過這個距離（公尺）時稍微放慢，落後超過時稍微加快，比賽保持緊張 */
export const CATCH_UP_GAP = 40;
/** 追趕平衡的極速調整幅度 */
export const CATCH_UP = 0.05;

export class AIDriver {
  private laneTime = Math.random() * 100;
  /** 沒有前進多久了（卡住時重生） */
  stuck = 0;

  /**
   * @param skill 過彎的積極程度：越高彎道越敢衝（見 AI_PROFILES）
   * @param lane 偏好的車道（離中心線，公尺）
   */
  constructor(
    private readonly car: Car,
    private readonly track: Track,
    private readonly skill = 0.95,
    private readonly lane = 0,
  ) {}

  /** 這一幀的操作 */
  drive(dt: number): CarControls {
    const car = this.car;
    const speed = car.speed;
    const s = car.at.s;
    this.laneTime += dt;
    const road = this.track.road;
    const lane = Math.max(-road + 2, Math.min(road - 2, this.lane + Math.sin(this.laneTime * 0.25) * 2));
    // 往前看：速度越快看越遠
    const look = this.track.pointAt(s + 7 + Math.max(0, speed) * 0.45, lane);
    const fx = -Math.sin(car.heading);
    const fz = -Math.cos(car.heading);
    const dx = look.x - car.x;
    const dz = look.z - car.z;
    // 目標在車頭方向的右邊還是左邊（外積），以及夾角
    const cross = fx * dz - fz * dx;
    const dot = fx * dx + fz * dz;
    const angle = Math.atan2(cross, dot); // 正的在右邊（例如車頭朝 -Z、目標在 +X）
    const steer = Math.max(-1, Math.min(1, angle * 2.4));
    // 前面的彎有多急 → 目標速度
    const turn = Math.max(
      this.track.turnAhead(s, 25 + speed * 0.6),
      this.track.turnAhead(s + 15, 25 + speed * 0.6) * 0.8,
    );
    const target = car.spec.maxSpeed * Math.max(0.42, 1 - (turn / 1.4) * (1.15 - this.skill * 0.55));
    const throttle = speed < target ? 1 : speed > target + 3 ? -0.6 : 0.2;
    return { throttle, steer, handbrake: false };
  }
}
