/**
 * 車子：街機風的操控（不用物理引擎）。
 * 外觀：GT-R 的模型（public/models/gtr-r35-race.glb，從 gtr-r35.glb 減面而來：tools/decimate-car.py）；
 * 車漆依每台車的顏色換掉（Model.materials），車輪、煞車卡鉗是模型裡的節點，每幀轉動、轉向。
 * 網址加 ?car=classic 改用原本方塊、圓柱拼出來的車（carModel.ts）。
 *
 * 操控：油門／煞車（倒車）、轉向（速度越快轉得越少）、側向抓地力（放開時甩尾：手煞車）。
 * 甩尾：高速時拉手煞車再轉向 → 車尾滑出去、轉得更急，速度只掉一點；甩尾時累積氮氣。
 * 氮氣：按住時用掉氮氣量，極速、加速度變大，排氣管噴火（AI 不用）。
 * 地面：用賽道的 project 算離中心線多遠 → 路面、路肩、草地（減速、抓地力變差、揚起塵土）。
 * 撞牆（軟牆）：推回賽道、去掉撞向牆的速度、保留沿著牆的速度，車頭稍微轉向牆的方向，噴火花。
 * 坡道（丘陵賽道）：車子的高度是路面的高度（賽道的 project 回傳 y），車頭跟著坡度抬起、壓低，上坡慢、下坡快。
 */
import type { Entity, World } from '@engine/ecs';
import { Euler, type Quaternion, Vector3 } from '@engine/math';
import { ParticleEmitter, type ParticleEmitterData, play } from '@engine/particles';
import { Model } from '@engine/assets';
import { type Object3D, SceneObject, type SpawnMeshOptions, spawn } from '@engine/render';
import { type Hierarchy, HierarchyKey, Transform } from '@engine/scene';
import { bodyGeometry, glassGeometry, roofGeometry } from './carModel';
import type { Track, TrackPoint } from './track';

/** 車子的模型（減面後的 GT-R；原始檔 gtr-r35.glb 太大，不直接用） */
export const CAR_MODEL_URL = 'models/gtr-r35-race.glb';
/** 用原本拼出來的車（網址 ?car=classic） */
const CLASSIC = typeof location !== 'undefined' && new URLSearchParams(location.search).get('car') === 'classic';
/** 車子用模型（不是 ?car=classic） */
export const carUsesModel = !CLASSIC;

/** 模型的玻璃換成一般的半透明材質：擋風玻璃（深色，看得到車內）、車燈罩、尾燈罩 */
const GLASS = {
  PlasticGlassWhitewindshield: {
    physical: { color: '#10161d', roughness: 0.02, metalness: 0.2, clearcoat: 1, transparent: true, opacity: 0.6 },
  },
  PlasticGlassWhite: { physical: { color: '#ffffff', roughness: 0, clearcoat: 1, transparent: true, opacity: 0.18 } },
  PlasticGlassRed: { physical: { color: '#b0101a', roughness: 0.05, clearcoat: 1, transparent: true, opacity: 0.55 } },
} as const;

/** 模型裡會動的節點：車輪（轉動＋前輪轉向）、煞車卡鉗（只有前面的跟著轉向） */
interface ModelWheel {
  node: Object3D;
  /** 原本的旋轉（模型裡的） */
  base: Quaternion;
  front: boolean;
  spins: boolean;
}

/** 車子的性能（AI 可以給不同的數值） */
export interface CarSpec {
  /** 最高速度（公尺／秒；40 ≈ 144 km/h） */
  maxSpeed: number;
  /** 加速度 */
  accel: number;
  /** 煞車減速度 */
  brake: number;
  /** 轉向速度（弧度／秒，最大轉向時） */
  steer: number;
  /** 側向抓地力（越大越不會滑） */
  grip: number;
}

export const DEFAULT_SPEC: CarSpec = { maxSpeed: 40, accel: 16, brake: 30, steer: 2.1, grip: 7 };

/** 這一幀的操作 */
export interface CarControls {
  /** -1 ~ 1：正的是油門，負的是煞車（停下後倒車） */
  throttle: number;
  /** -1 ~ 1：負的左轉、正的右轉 */
  steer: number;
  /** 手煞車（甩尾：高速時配合轉向） */
  handbrake: boolean;
  /** 氮氣加速（按住；氮氣量用完就沒有） */
  nitro?: boolean;
}

/** 氮氣：極速是平常的幾倍 */
export const NITRO_SPEED = 1.3;
/** 氮氣：加速度是平常的幾倍 */
const NITRO_ACCEL = 2.2;
/** 氮氣：每秒用掉多少（滿的可以用約 3 秒） */
const NITRO_USE = 0.33;
/** 氮氣：甩尾時每秒累積多少（側滑越大越多） */
const DRIFT_GAIN = 0.3;
/** 氮氣：不甩尾時每秒自己恢復多少 */
const NITRO_REGEN = 0.015;
/** 甩尾的最低速度（公尺／秒） */
const DRIFT_SPEED = 12;
/** 甩尾：速度方向每秒轉向車頭多少（越大越快抓回來） */
const DRIFT_GRIP = 2.4;
/** 甩尾：車頭和速度方向最多差幾度（弧度；超過就不再側滑更多，不會打轉） */
const DRIFT_MAX_SLIP = 0.6;
/** 甩尾：每秒損失多少比例的速度 */
const DRIFT_LOSS = 0.1;

/** 車子的碰撞半徑（車寬 1.8、車長 4 的近似圓） */
export const CAR_RADIUS = 1.2;
const REVERSE_MAX = 9;
/** 重力加速度（坡道上沿著車頭方向的分量讓車子上坡變慢、下坡變快） */
const GRAVITY = 9.8;
const UP = new Vector3(0, 1, 0);
const _euler = new Euler();

export class Car {
  /** 位置（XZ）、速度、車頭方向（弧度，0 是 -Z 方向） */
  x = 0;
  z = 0;
  /** 高度（路面的高度；平的賽道一直是 0） */
  y = 0;
  /** 車頭往上抬的角度（弧度；上坡是正的，外觀用、平滑過） */
  pitch = 0;
  vx = 0;
  vz = 0;
  heading = 0;
  /** 平滑後的轉向（給車輪、車身傾斜用） */
  private steerVis = 0;
  private wheelSpin = 0;
  /** 在賽道上的位置（每幀更新） */
  readonly at: TrackPoint;
  /** 目前在草地上 */
  onGrass = false;
  /** 這一幀撞牆的力道（0 是沒撞；攝影機震動、音效用） */
  impact = 0;
  /** 正貼著護欄（擦牆的聲音） */
  touchingWall = false;
  /** 側滑的速度（公尺／秒；輪胎尖叫的音量） */
  slide = 0;
  /** 正在急煞車（有速度時踩煞車或拉手煞車） */
  braking = false;
  /** 這一幀的油門（-1 ~ 1；引擎聲的負載） */
  throttle = 0;
  /** 氮氣量（0 ~ 1） */
  nitro = 0.5;
  /** 正在用氮氣加速 */
  boosting = false;
  /** 正在甩尾（高速拉手煞車＋轉向） */
  drifting = false;

  readonly root: Entity;
  private readonly body: Entity;
  private readonly wheels: Entity[] = [];
  /** 模型的實體（?car=classic 時沒有） */
  private model: Entity | null = null;
  /** 模型裡的車輪（模型載入後才有） */
  private modelWheels: ModelWheel[] | null = null;
  private readonly dust: Entity;
  private readonly smoke: Entity;
  private readonly sparks: Entity;
  private readonly flame: Entity;
  private readonly hierarchy: Hierarchy;

  constructor(
    private readonly world: World,
    private readonly track: Track,
    color: string,
    readonly spec: CarSpec = DEFAULT_SPEC,
  ) {
    this.at = track.project(0, 0);
    this.hierarchy = world.requireResource(HierarchyKey);
    this.root = world.spawn(Transform);
    // 車身（轉彎側傾時轉這個）；車輪、粒子也掛在它下面
    this.body = this.child(this.root);
    if (CLASSIC) this.buildClassic(color);
    else this.buildModel(color);
    // 粒子：草地上的塵土、甩尾的輪胎煙、撞牆的火花（都留在世界空間：車子開走後還在原地）
    this.dust = this.emitter([0, 0.3, 1.8], {
      rate: 0,
      lifetime: [0.6, 1.1],
      speed: [0.5, 1.5],
      direction: { x: 0, y: 1, z: 0.5 },
      spread: 0.8,
      shape: 'box',
      halfExtents: { x: 0.9, y: 0.1, z: 0.2 },
      drag: 1.5,
      size: [0.35, 0.6],
      sizeEnd: 2.5,
      color: '#9c8a62',
      colorEnd: '#6f6448',
      opacity: 0.55,
      opacityEnd: 0,
      blending: 'normal',
    });
    this.smoke = this.emitter([0, 0.3, 1.4], {
      rate: 0,
      lifetime: [0.8, 1.4],
      speed: [0.3, 0.8],
      direction: { x: 0, y: 1, z: 0 },
      spread: 0.6,
      shape: 'box',
      halfExtents: { x: 0.9, y: 0.1, z: 0.1 },
      drag: 1,
      size: [0.4, 0.6],
      sizeEnd: 3,
      color: '#d8d8d8',
      colorEnd: '#9a9a9a',
      opacity: 0.4,
      opacityEnd: 0,
      fadeIn: 0.1,
      blending: 'normal',
    });
    this.sparks = this.emitter([0, 0.6, 0], {
      rate: 0,
      lifetime: [0.25, 0.6],
      speed: [4, 9],
      spread: 1,
      acceleration: { x: 0, y: -9.8, z: 0 },
      drag: 0.5,
      size: [0.04, 0.07],
      sizeEnd: 0.4,
      stretch: 0.07,
      color: '#fff1b0',
      colorEnd: '#ff7a1a',
      intensity: 4,
    });
    // 氮氣：排氣管往後噴的藍白色火焰
    this.flame = this.emitter([0, 0.32, 2.45], {
      rate: 0,
      lifetime: [0.08, 0.18],
      speed: [6, 10],
      direction: { x: 0, y: 0, z: 1 },
      spread: 0.12,
      shape: 'box',
      halfExtents: { x: 0.42, y: 0.02, z: 0.02 },
      size: [0.22, 0.32],
      sizeEnd: 0.05,
      stretch: 0.04,
      color: '#c8e8ff',
      colorEnd: '#3a6cff',
      intensity: 6,
    });
  }

  /** 外觀：GT-R 模型，車漆換成這台車的顏色；車輪等模型載入後再找（syncModelWheels） */
  private buildModel(color: string): void {
    const e = this.child(this.body);
    // 模型的車頭朝 +Z，遊戲的車頭朝 -Z：轉半圈
    this.world.get(e, Transform)!.rotation.setFromAxisAngle(UP, Math.PI);
    this.world.add(e, Model, {
      url: CAR_MODEL_URL,
      castShadow: true,
      receiveShadow: true,
      materials: {
        CarpaintMetallicBlack: {
          physical: { color, metalness: 0.55, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.03 },
        },
        // 模型的玻璃用 transmission（透光，要多畫一次畫面，和後製一起用時 WebGPU 會報錯），換成一般的半透明
        ...GLASS,
      },
    });
    this.model = e;
  }

  /** 模型載入好了沒（載入畫面等它） */
  get ready(): boolean {
    return this.model === null || this.world.get(this.model, Model)?.status !== 'loading';
  }

  /** 找出模型裡的車輪、煞車卡鉗節點（載入後第一次 sync 時） */
  private findModelWheels(): ModelWheel[] | null {
    const object = this.model !== null ? this.world.get(this.model, SceneObject)?.object : null;
    if (!object) return null;
    const wheels: ModelWheel[] = [];
    object.traverse((node) => {
      const m = /^(Wheel|WheelBrake)\.(Ft|Bk)\./.exec(node.name);
      if (m) wheels.push({ node, base: node.quaternion.clone(), front: m[2] === 'Ft', spins: m[1] === 'Wheel' });
    });
    return wheels;
  }

  /** 外觀（?car=classic）：車身放樣、方塊、圓柱拼出來 */
  private buildClassic(color: string): void {
    const part = (
      geometry: SpawnMeshOptions['geometry'],
      material: SpawnMeshOptions['material'],
      extra: Partial<SpawnMeshOptions> = {},
    ) =>
      spawn.mesh(this.world, {
        parent: this.body,
        geometry,
        material,
        castShadow: true,
        receiveShadow: true,
        ...extra,
      });
    // 車漆：金屬漆＋亮光漆（clearcoat），反射天空與太陽
    const paint = { physical: { color, metalness: 0.55, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.03 } };
    const black = { standard: { color: '#0e0f11', roughness: 0.55, metalness: 0.2 } };
    const chrome = { standard: { color: '#c9ced6', roughness: 0.18, metalness: 1 } };
    part(bodyGeometry(), paint);
    part(roofGeometry(), paint);
    // 深色玻璃：很光滑，主要看到反射
    part(glassGeometry(), {
      physical: { color: '#0b1016', roughness: 0.04, metalness: 0.1, clearcoat: 1, clearcoatRoughness: 0 },
    });
    // 底盤（車底的黑色，從側面看得到一點）
    part({ box: [1.7, 0.16, 4.1] }, black, { position: [0, 0.22, 0] });
    // 前面的進氣口、後面的擾流板
    part({ box: [1.1, 0.12, 0.05] }, black, { position: [0, 0.34, -2.24] });
    part({ box: [1.8, 0.05, 0.42] }, paint, { position: [0, 1.02, 1.98] });
    for (const sx of [-0.55, 0.55]) part({ box: [0.06, 0.2, 0.22] }, black, { position: [sx, 0.9, 1.98] });
    // 後照鏡
    for (const sx of [-0.98, 0.98]) part({ box: [0.14, 0.1, 0.2] }, paint, { position: [sx, 0.92, -0.62] });
    // 排氣管
    for (const sx of [-0.42, 0.42])
      part({ cylinder: [0.06, 0.18, 12] }, chrome, { position: [sx, 0.32, 2.3], rotation: [Math.PI / 2, 0, 0] });
    // 車燈：前白後紅（自己發光，開了光暈會亮）
    for (const sx of [-0.55, 0.55])
      part(
        { box: [0.42, 0.08, 0.08] },
        { standard: { color: '#ffffff', emissive: '#fff4d6', emissiveIntensity: 4 } },
        { position: [sx, 0.5, -2.16], castShadow: false },
      );
    part(
      { box: [1.5, 0.07, 0.06] },
      { standard: { color: '#ff2020', emissive: '#ff1010', emissiveIntensity: 3 } },
      { position: [0, 0.7, 2.26], castShadow: false },
    );
    // 車輪：輪胎（橡膠）＋輪框（金屬）＋煞車卡鉗；前兩個會轉向（0、1）
    for (const [wx, wz] of [
      [-0.86, -1.38],
      [0.86, -1.38],
      [-0.86, 1.38],
      [0.86, 1.38],
    ]) {
      const hub = this.child(this.body);
      this.world.get(hub, Transform)!.position.set(wx, 0.36, wz);
      const side = Math.sign(wx);
      spawn.mesh(this.world, {
        parent: hub,
        geometry: { cylinder: [0.36, 0.28, 24] },
        material: { standard: { color: '#141414', roughness: 0.92 } },
        rotation: [0, 0, Math.PI / 2],
        castShadow: true,
        receiveShadow: true,
      });
      spawn.mesh(this.world, {
        parent: hub,
        geometry: { cylinder: [0.24, 0.3, 18] },
        material: chrome,
        rotation: [0, 0, Math.PI / 2],
      });
      // 輪輻（五支，跟著輪胎轉，看得出在滾動）
      for (let k = 0; k < 5; k++)
        spawn.mesh(this.world, {
          parent: hub,
          geometry: { box: [0.04, 0.44, 0.06] },
          material: { standard: { color: '#3a3d42', roughness: 0.4, metalness: 0.8 } },
          position: [side * 0.155, 0, 0],
          rotation: [(k / 5) * Math.PI * 2, 0, 0],
        });
      spawn.mesh(this.world, {
        parent: hub,
        geometry: { box: [0.08, 0.16, 0.22] },
        material: { standard: { color: '#d8262a', roughness: 0.4 } },
        position: [side * 0.08, 0.12, wz < 0 ? 0.1 : -0.1],
      });
      this.wheels.push(hub);
    }
  }

  /** 新的子實體（只有 Transform） */
  private child(parent: Entity): Entity {
    const e = this.world.spawn(Transform);
    this.hierarchy.setParent(e, parent);
    return e;
  }

  /** 掛在車身上的粒子發射器 */
  private emitter(at: [number, number, number], data: Partial<ParticleEmitterData>): Entity {
    const e = this.child(this.body);
    this.world.add(e, ParticleEmitter, { maxParticles: 300, ...data });
    this.world.get(e, Transform)!.position.set(...at);
    return e;
  }

  /** 移除車子（連同車身、車輪、粒子） */
  dispose(): void {
    if (this.world.isAlive(this.root)) this.world.destroy(this.root);
  }

  /** 目前的速度（公尺／秒，沿著車頭方向；倒車是負的） */
  get speed(): number {
    return this.vx * -Math.sin(this.heading) + this.vz * -Math.cos(this.heading);
  }

  /** 放到賽道上 s 的位置、離中心線 lateral，車頭朝行進方向，靜止 */
  place(s: number, lateral: number): void {
    const p = this.track.pointAt(s, lateral);
    this.x = p.x;
    this.z = p.z;
    this.vx = this.vz = 0;
    this.heading = Math.atan2(-p.tx, -p.tz);
    this.track.project(this.x, this.z, -1, this.at);
    this.y = this.at.y;
    this.pitch = Math.atan(this.slope());
    this.sync();
  }

  /** 沿著車頭方向的坡度（上坡是正的）：賽道的坡度 × 車頭和行進方向的夾角 */
  slope(): number {
    const fx = -Math.sin(this.heading);
    const fz = -Math.cos(this.heading);
    return this.at.grade * (fx * this.at.tx + fz * this.at.tz);
  }

  /**
   * 推進 dt 秒
   * @param c 操作
   */
  update(c: CarControls, dt: number): void {
    const spec = this.spec;
    const grass = this.onGrass;
    // 1. 轉向：低速時轉不太動，高速時轉得少一點；倒車時方向相反
    const speed = this.speed;
    const steerFactor = Math.min(1, Math.abs(speed) / 6) * (1 - 0.35 * Math.min(1, Math.abs(speed) / spec.maxSpeed));
    // 甩尾：高速拉手煞車再轉向（不在草地上）：車頭多轉一點
    this.drifting = c.handbrake && Math.abs(c.steer) > 0.2 && speed > DRIFT_SPEED && !grass;
    const steerRate = spec.steer * (this.drifting ? 1.35 : 1);
    this.heading -= c.steer * steerRate * steerFactor * Math.sign(speed || 1) * dt;
    // 2. 速度拆成「車頭方向」與「側向」
    const fx = -Math.sin(this.heading);
    const fz = -Math.cos(this.heading);
    const rx = -fz;
    const rz = fx;
    let vf = this.vx * fx + this.vz * fz;
    let vr = this.vx * rx + this.vz * rz;
    // 3. 油門、煞車、倒車；氮氣：按住、有氮氣、踩油門時，極速與加速度變大
    this.boosting = !!c.nitro && this.nitro > 0 && c.throttle > 0;
    if (this.boosting) this.nitro = Math.max(0, this.nitro - NITRO_USE * dt);
    const boost = this.boosting ? NITRO_SPEED : 1;
    const maxSpeed = spec.maxSpeed * (grass ? 0.55 : 1) * boost;
    if (c.throttle > 0) {
      // 越接近最高速度加速越慢（平方：中低速加速有力）
      const accel = spec.accel * (this.boosting ? NITRO_ACCEL : 1);
      vf += accel * c.throttle * Math.max(0, 1 - (vf / maxSpeed) ** 2) * dt;
    } else if (c.throttle < 0) {
      if (vf > 0.5) vf = Math.max(0, vf - spec.brake * -c.throttle * dt);
      else vf = Math.max(-REVERSE_MAX, vf - spec.accel * 0.6 * -c.throttle * dt);
    }
    // 坡道：重力沿著車頭方向的分量（上坡減速、下坡加速）
    const slope = this.slope();
    vf -= GRAVITY * (slope / Math.sqrt(1 + slope * slope)) * dt;
    // 空氣阻力與滾動阻力；草地阻力大；超過草地的最高速度時慢慢降下來
    const drag = grass ? 1.2 : 0.05;
    vf -= vf * drag * dt;
    if (c.throttle === 0) vf -= Math.sign(vf) * Math.min(Math.abs(vf), 2 * dt);
    if (vf > maxSpeed) vf = Math.max(maxSpeed, vf - 20 * dt);
    // 4. 側向抓地力：手煞車、草地時變差
    if (this.drifting) {
      // 甩尾：速度方向慢慢轉向車頭，速度大小大致保留；側滑角有上限（不會打轉）
      const v = Math.hypot(vf, vr) * (1 - DRIFT_LOSS * dt);
      vr *= Math.exp(-DRIFT_GRIP * dt);
      const maxSide = Math.tan(DRIFT_MAX_SLIP) * Math.max(0, vf);
      if (Math.abs(vr) > maxSide) vr = Math.sign(vr) * maxSide;
      const m = Math.hypot(vf, vr) || 1;
      vf *= v / m;
      vr *= v / m;
    } else {
      const grip = spec.grip * (c.handbrake ? 0.18 : 1) * (grass ? 0.5 : 1);
      vr *= Math.exp(-grip * dt);
      if (c.handbrake) vf -= vf * 0.6 * dt;
    }
    this.slide = Math.abs(vr);
    // 氮氣：甩尾時累積（側滑越大越多），平常慢慢恢復
    if (this.drifting) this.nitro = Math.min(1, this.nitro + DRIFT_GAIN * Math.min(1, this.slide / 4) * dt);
    else if (!this.boosting) this.nitro = Math.min(1, this.nitro + NITRO_REGEN * dt);
    this.braking = (c.throttle < 0 && vf > 6) || (c.handbrake && Math.abs(vf) > 8);
    this.throttle = c.throttle;
    this.vx = fx * vf + rx * vr;
    this.vz = fz * vf + rz * vr;
    // 5. 移動
    this.x += this.vx * dt;
    this.z += this.vz * dt;
    this.collideWalls();
    // 高度跟著路面；車頭的仰角平滑一點（坡度在樣本之間是一段一段的）
    this.y = this.at.y;
    this.pitch += (Math.atan(this.slope()) - this.pitch) * Math.min(1, dt * 12);
    this.onGrass = Math.abs(this.at.lateral) > this.track.road + this.track.curb;
    // 外觀用的轉向、車輪轉動
    this.steerVis += (c.steer - this.steerVis) * Math.min(1, dt * 10);
    this.wheelSpin += (vf / 0.36) * dt;
    this.effects(Math.abs(vr), c.handbrake);
  }

  /** 軟牆：推回賽道、去掉撞向牆的速度、車頭稍微轉向牆的方向 */
  private collideWalls(): void {
    const at = this.track.project(this.x, this.z, this.at.index, this.at);
    const limit = this.track.wall - CAR_RADIUS;
    this.impact = 0;
    this.touchingWall = false;
    this.collideEnds();
    if (Math.abs(at.lateral) <= limit) return;
    this.touchingWall = true;
    const side = Math.sign(at.lateral); // 1：撞右邊的牆
    const over = Math.abs(at.lateral) - limit;
    // 推回
    this.x -= at.rx * side * over;
    this.z -= at.rz * side * over;
    at.lateral -= side * over;
    // 撞向牆的速度（往外的分量）
    const into = (this.vx * at.rx + this.vz * at.rz) * side;
    if (into > 0) {
      this.vx -= at.rx * side * into * 1.25; // 去掉往外的速度，再稍微彈回來
      this.vz -= at.rz * side * into * 1.25;
      this.impact = into;
      // 撞得越正，損失越多速度
      const loss = Math.min(0.5, into * 0.04);
      this.vx *= 1 - loss;
      this.vz *= 1 - loss;
    }
    // 擦牆的摩擦：沿著牆滑行時慢慢減速
    this.vx *= 0.995;
    this.vz *= 0.995;
    // 車頭轉向沿著牆的方向（只轉一點點，玩家不會因為擦牆就失控）
    const along = Math.sign(this.vx * at.tx + this.vz * at.tz) || 1;
    const target = Math.atan2(-at.tx * along, -at.tz * along);
    let diff = target - this.heading;
    diff = Math.atan2(Math.sin(diff), Math.cos(diff));
    if (Math.abs(diff) < Math.PI / 2) this.heading += diff * 0.15;
  }

  /** 單程的賽道：頭尾橫著的護欄，車子不能開出去 */
  private collideEnds(): void {
    const track = this.track;
    const at = this.at;
    if (track.closed || (at.s > CAR_RADIUS + 1 && at.s < track.length - CAR_RADIUS - 1)) return;
    // 沿著行進方向超出頭尾多少（投影到頭尾的樣本時，沿線距離停在 0 或 length）
    const f = (this.x - at.x) * at.tx + (this.z - at.z) * at.tz;
    const s = at.s + f;
    const lo = CAR_RADIUS;
    const hi = track.length - CAR_RADIUS;
    if (s >= lo && s <= hi) return;
    const dir = s < lo ? 1 : -1; // 推回的方向：1 往前、-1 往後
    const over = s < lo ? lo - s : s - hi;
    this.x += at.tx * dir * over;
    this.z += at.tz * dir * over;
    const into = -(this.vx * at.tx + this.vz * at.tz) * dir;
    if (into > 0) {
      this.vx += at.tx * dir * into * 1.25;
      this.vz += at.tz * dir * into * 1.25;
      this.impact = into;
    }
    this.touchingWall = true;
    track.project(this.x, this.z, at.index, at);
  }

  /** 塵土、輪胎煙、火花 */
  private effects(slide: number, handbrake: boolean): void {
    const speed = Math.abs(this.speed);
    const dust = this.world.get(this.dust, ParticleEmitter)!;
    dust.rate = this.onGrass && speed > 3 ? Math.min(60, speed * 2) : 0;
    const smoke = this.world.get(this.smoke, ParticleEmitter)!;
    smoke.rate = !this.onGrass && speed > 8 && (slide > 3 || (handbrake && speed > 12)) ? 35 : 0;
    if (this.impact > 1.5) play.burst(this.world.get(this.sparks, ParticleEmitter)!, Math.min(40, 8 + this.impact * 3));
    this.world.get(this.flame, ParticleEmitter)!.rate = this.boosting ? 220 : 0;
  }

  /** 把位置、方向寫到實體上（每幀繪製前） */
  sync(): void {
    const t = this.world.get(this.root, Transform)!;
    t.position.set(this.x, this.y, this.z);
    // 車頭方向（繞 Y 轉）再加上坡度（繞車子自己的 X 轉：正的是車頭往上）
    if (this.pitch === 0) t.rotation.setFromAxisAngle(UP, this.heading);
    else t.rotation.setFromEuler(_euler.set(this.pitch, this.heading, 0, 'YXZ'));
    // 車身側傾：轉彎時往外傾（只是外觀）
    const b = this.world.get(this.body, Transform)!;
    const lean = -this.steerVis * Math.min(1, Math.abs(this.speed) / 30) * 0.06;
    b.rotation.setFromEuler(_euler.set(0, 0, lean));
    for (const [i, hub] of this.wheels.entries()) {
      const steerAngle = i < 2 ? -this.steerVis * 0.45 : 0;
      this.world.get(hub, Transform)!.rotation.setFromEuler(_euler.set(-this.wheelSpin, steerAngle, 0, 'YXZ'));
    }
    if (this.model !== null) {
      this.modelWheels ??= this.findModelWheels();
      // 模型裡（車頭朝 +Z）：往前滾是繞 +X 轉正的角度；轉向繞 Y（轉半圈不影響）
      for (const w of this.modelWheels ?? []) {
        const steerAngle = w.front ? -this.steerVis * 0.45 : 0;
        w.node.quaternion.setFromEuler(_euler.set(w.spins ? this.wheelSpin : 0, steerAngle, 0, 'YXZ')).multiply(w.base);
      }
    }
  }
}
