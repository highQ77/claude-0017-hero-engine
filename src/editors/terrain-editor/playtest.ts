/**
 * 試玩：放一個角色在地形上走走看（WASD 走、Shift 跑、空白鍵跳），檢查坡度、洞、水的深度對不對。
 * Walker 是純計算（測試用得到）；畫面與鍵盤在 view.ts。
 */

/** 地面：高度（公尺），洞裡是 NaN */
export type GroundFn = (x: number, z: number) => number;

/** 角色的設定 */
export interface WalkerOptions {
  /** 走路的速度（公尺／秒，預設 4） */
  speed?: number;
  /** 跑步的速度（預設 9） */
  runSpeed?: number;
  /** 走得上去的最大坡度（度，預設 40） */
  maxSlope?: number;
  /** 跳躍的初速（公尺／秒，預設 5.5） */
  jump?: number;
  /** 重力（預設 20） */
  gravity?: number;
  /** 水位（null：沒有水；函式：每個地方的水位，例如湖）；比膝蓋深時用游的（慢、浮在水面） */
  water?: number | null | ((x: number, z: number) => number | null);
  /** 在不在地形範圍裡（範圍外走不過去） */
  inside: (x: number, z: number) => boolean;
}

/** 這一幀的輸入 */
export interface WalkerInput {
  /** 往前（1）、往後（-1） */
  forward: number;
  /** 往右（1）、往左（-1） */
  right: number;
  /** 按下跳（這一幀） */
  jump: boolean;
  /** 跑步 */
  run: boolean;
  /** 攝影機的方向（弧度；0 時往前是 -z） */
  yaw: number;
}

/** 游泳時頭露出水面：腳在水面下這麼深 */
const SWIM_DEPTH = 1.2;

export class Walker {
  x: number;
  y: number;
  z: number;
  vy = 0;
  grounded = false;
  swimming = false;
  /** 掉進洞裡、掉出地圖時回到這裡 */
  private readonly start: { x: number; y: number; z: number };
  private readonly o: Required<Omit<WalkerOptions, 'water'>>;
  /** (x, z) 的水位（沒有水時 null） */
  private readonly waterAt: (x: number, z: number) => number | null;

  constructor(
    private readonly ground: GroundFn,
    x: number,
    z: number,
    options: WalkerOptions,
  ) {
    this.o = {
      speed: 4,
      runSpeed: 9,
      maxSlope: 40,
      jump: 5.5,
      gravity: 20,
      ...options,
    };
    const w = options.water ?? null;
    this.waterAt = typeof w === 'function' ? w : () => w;
    const g = ground(x, z);
    this.x = x;
    this.z = z;
    this.y = Number.isFinite(g) ? g : 0;
    this.grounded = Number.isFinite(g);
    const water = this.waterAt(x, z);
    if (water !== null) this.y = Math.max(this.y, water - SWIM_DEPTH);
    this.start = { x, y: this.y, z };
  }

  /** 走得過去嗎（坡度太陡、出了範圍時不行；往下走一定可以） */
  private canStep(fx: number, fz: number, tx: number, tz: number): boolean {
    if (!this.o.inside(tx, tz)) return false;
    if (!this.grounded || this.swimming) return true;
    const from = this.ground(fx, fz);
    const to = this.ground(tx, tz);
    if (!Number.isFinite(to) || !Number.isFinite(from)) return true; // 洞：走進去會掉下去
    const run = Math.hypot(tx - fx, tz - fz);
    if (run < 1e-6) return true;
    return Math.atan2(to - from, run) * (180 / Math.PI) <= this.o.maxSlope;
  }

  /**
   * 前進一幀
   * @param input 輸入
   * @param dt 秒
   */
  step(input: WalkerInput, dt: number): void {
    const o = this.o;
    let speed = input.run ? o.runSpeed : o.speed;
    if (this.swimming) speed *= 0.45;
    const sin = Math.sin(input.yaw);
    const cos = Math.cos(input.yaw);
    let mx = -sin * input.forward + cos * input.right;
    let mz = -cos * input.forward - sin * input.right;
    const len = Math.hypot(mx, mz);
    if (len > 1) {
      mx /= len;
      mz /= len;
    }
    const dx = mx * speed * dt;
    const dz = mz * speed * dt;
    if (dx || dz) {
      // 太陡時沿著能走的方向滑（只走 x、只走 z）
      if (this.canStep(this.x, this.z, this.x + dx, this.z + dz)) {
        this.x += dx;
        this.z += dz;
      } else if (dx && this.canStep(this.x, this.z, this.x + dx, this.z)) this.x += dx;
      else if (dz && this.canStep(this.x, this.z, this.x, this.z + dz)) this.z += dz;
    }
    if (input.jump && (this.grounded || this.swimming)) {
      this.vy = o.jump;
      this.grounded = false;
    }
    this.vy -= o.gravity * dt;
    this.y += this.vy * dt;
    const g = this.ground(this.x, this.z);
    this.swimming = false;
    const water = this.waterAt(this.x, this.z);
    if (water !== null && this.y < water - SWIM_DEPTH && (!Number.isFinite(g) || g < water - SWIM_DEPTH)) {
      // 水深：浮在水面
      this.y = water - SWIM_DEPTH;
      if (this.vy < 0) this.vy = 0;
      this.swimming = true;
    }
    if (Number.isFinite(g) && this.y <= g) {
      this.y = g;
      this.vy = 0;
      this.grounded = true;
    } else if (!this.swimming) this.grounded = Number.isFinite(g) && this.y - g < 0.05;
    // 掉進洞裡（或地形底下）太深：回到起點
    if (this.y < this.start.y - 80) this.respawn();
  }

  /** 回到起點 */
  respawn(): void {
    this.x = this.start.x;
    this.y = this.start.y;
    this.z = this.start.z;
    this.vy = 0;
  }
}
