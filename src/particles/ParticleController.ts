import * as THREE from 'three';
import type { Entity, World } from '../ecs';
import { Parent, Transform } from '../scene';
import {
  type ParticleFrame,
  ParticleEmitter,
  type ParticleEmitterData,
  type Range,
  particleFrameIndex,
} from './components';
import {
  type ParticleMaterial,
  createParticleGeometry,
  createParticleMaterial,
  defaultParticleTexture,
  writeFrameTable,
} from './ParticleMaterial';
import {
  type GpuParticleBuffers,
  type GpuParticleMaterial,
  type GpuParticleUniforms,
  bufferArray,
  createGpuParticleBuffers,
  createGpuParticleGeometry,
  createGpuParticleMaterial,
  createParticleCompute,
  markSlot,
} from './gpuParticles';

/** 執行 compute 的繪製器（WebGPU 時才有） */
export interface ParticleComputeRenderer {
  compute(node: unknown): unknown;
}

/** GPU 粒子（WebGPU）：模擬在 compute 著色器裡，CPU 只記每一格什麼時候死掉 */
interface GpuState {
  buffers: GpuParticleBuffers;
  compute: { node: unknown; uniforms: GpuParticleUniforms };
  renderer: ParticleComputeRenderer;
  /** 每一格死掉的時間（clock；0：空的） */
  death: Float32Array;
  /** 這個發射器自己的時間（秒，受時間縮放影響） */
  clock: number;
  /** 下一次從哪一格開始找空格 */
  head: number;
}

/** 每個發射器的粒子資料（結構化陣列，避免為每個粒子建立物件） */
interface Pool {
  max: number;
  count: number;
  px: Float32Array;
  py: Float32Array;
  pz: Float32Array;
  vx: Float32Array;
  vy: Float32Array;
  vz: Float32Array;
  age: Float32Array;
  life: Float32Array;
  size: Float32Array;
  rot: Float32Array;
  spin: Float32Array;
  /** 每顆的亂數（影格的隨機起點、random 模式） */
  seed: Float32Array;
  mesh: THREE.Mesh;
  /** CPU 版本的材質（GPU 版本時 null） */
  material: ParticleMaterial | null;
  /** CPU 版本的繪製屬性（GPU 版本時 null） */
  attributes: ReturnType<typeof createParticleGeometry>['attributes'] | null;
  /** GPU 版本（WebGPU）；CPU 版本時 null */
  gpu: GpuState | null;
  /** 還沒發射完的小數部分 */
  carry: number;
  elapsed: number;
  /** 影格表目前寫的是哪一組（換了才重寫）與格數 */
  frames: ParticleFrame[] | null | undefined;
  frameCount: number;
  colorCache: {
    a: THREE.ColorRepresentation | null;
    b: THREE.ColorRepresentation | null;
    ca: THREE.Color;
    cb: THREE.Color;
  };
}

const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _v = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _color = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);
const _m = new THREE.Matrix4();
/** 剛發射的一顆粒子的初始值 */
const _spawn = { px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0, life: 0, size: 0, rot: 0, spin: 0, seed: 0 };
/** 留著重複使用的 GPU 粒子（依上限分）：特效常常一放就移除，重新建立要重新產生著色器的節點 */
const GPU_SPARE_PER_SIZE = 8;
const _local = new THREE.Matrix4();

/** 依父子層級算出實體現在的世界矩陣（不等 lateUpdate 的 Transform 系統） */
function freshWorldMatrix(world: World, e: Entity, out: THREE.Matrix4): THREE.Matrix4 {
  out.identity();
  for (let cur: Entity | undefined = e; cur !== undefined; ) {
    const t = world.get(cur, Transform);
    if (!t) break;
    out.premultiply(_local.compose(t.position, t.rotation, t.scale));
    const p: { entity: Entity } | undefined = world.get(cur, Parent);
    cur = p && world.isAlive(p.entity) ? p.entity : undefined;
  }
  return out;
}

function rand(r: Range): number {
  return typeof r === 'number' ? r : r[0] + Math.random() * (r[1] - r[0]);
}

/** 在以 dir 為中心、半角 spread 的圓錐內取一個隨機方向 */
function randomInCone(dir: THREE.Vector3, spread: number, out: THREE.Vector3): THREE.Vector3 {
  const cosMax = Math.cos(Math.min(spread, Math.PI));
  const cos = cosMax + Math.random() * (1 - cosMax);
  const sin = Math.sqrt(1 - cos * cos);
  const phi = Math.random() * Math.PI * 2;
  // 以 dir 為 Z 軸建立正交基底
  _a.copy(Math.abs(dir.y) < 0.99 ? UP : _b.set(1, 0, 0))
    .cross(dir)
    .normalize();
  _b.copy(dir).cross(_a);
  return out
    .copy(dir)
    .multiplyScalar(cos)
    .addScaledVector(_a, Math.cos(phi) * sin)
    .addScaledVector(_b, Math.sin(phi) * sin);
}

/**
 * 粒子模擬：每幀發射、移動、淘汰粒子，並寫入繪製用的屬性。
 * 粒子用 three.js 的實例化繪製，每個發射器只需要一次繪製呼叫。
 *
 * 兩種版本：WebGPU 時移動、變老在 GPU 的 compute 著色器裡做（gpuParticles.ts，CPU 只發射）；
 * WebGL2、還沒初始化完的繪製器、測試時在 CPU 上逐顆計算。發射器建立時決定用哪一種。
 */
export class ParticleController {
  private readonly pools = new Map<Entity, Pool>();
  private readonly spare = new Map<number, Pool[]>();
  private readonly off: () => void;

  /**
   * @param world ECS 世界
   * @param scene three.js 場景（粒子加在這裡）
   * @param computeRenderer 可以跑 compute 的繪製器（WebGPU 而且初始化完成時傳回；否則 null，用 CPU 版本）
   */
  constructor(
    private readonly world: World,
    private readonly scene: THREE.Scene,
    private readonly computeRenderer: () => ParticleComputeRenderer | null = () => null,
  ) {
    this.off = world.onRemove(ParticleEmitter, (e) => this.release(e));
  }

  /** 全部發射器的存活粒子數 */
  get totalParticles(): number {
    let n = 0;
    for (const p of this.pools.values()) n += p.count;
    return n;
  }

  /**
   * 立即清除某個發射器的所有粒子
   * @param e 發射器的實體
   */
  clear(e: Entity): void {
    const pool = this.pools.get(e);
    if (!pool) return;
    pool.count = 0;
    if (pool.gpu) this.killAllGpu(pool.gpu);
  }

  /**
   * 發射器用的是不是 GPU 版本（測試、偵錯用）
   * @param e 發射器的實體
   */
  usesGpu(e: Entity): boolean {
    return !!this.pools.get(e)?.gpu;
  }

  /**
   * 推進模擬（受時間縮放影響）
   * @param dt 這一幀的時間（秒）
   */
  update(dt: number): void {
    this.world.query([ParticleEmitter, Transform]).each((e, em, t) => {
      let pool = this.pools.get(e);
      if (pool && pool.max !== em.maxParticles) {
        this.release(e);
        pool = undefined;
      }
      let matrix = t.worldMatrix;
      if (!pool) {
        pool = this.create(e, em);
        // 第一幀：世界矩陣要到 lateUpdate 才算，剛產生的實體還是單位矩陣（開始噴發會跑到原點），自己算一次
        matrix = freshWorldMatrix(this.world, e, _m);
      }

      matrix.decompose(_p, _q, _s);
      // 先推進既有粒子，再發射新的（新粒子從年齡 0、發射點開始）
      if (pool.gpu) {
        this.simulateGpu(pool, pool.gpu, em, dt);
        this.emit(pool, em, dt);
        this.fillGpu(pool, em);
      } else {
        this.simulate(pool, em, dt);
        this.emit(pool, em, dt);
        this.fill(pool, em);
      }
      em.aliveCount = pool.count;

      // 一次性特效結束 → 銷毀實體
      const finished = !em.loop && pool.elapsed >= em.duration && em.burstCount === 0;
      if (em.autoDestroy && finished && pool.count === 0) this.world.defer(() => this.world.destroy(e));
    });
  }

  /** 繪製前：local 空間的發射器跟隨實體位置 */
  syncMatrices(): void {
    for (const [e, pool] of this.pools) {
      const em = this.world.get(e, ParticleEmitter);
      const t = this.world.get(e, Transform);
      if (!em || !t) continue;
      if (em.space === 'local') pool.mesh.matrix.copy(t.worldMatrix);
      else pool.mesh.matrix.identity();
      pool.mesh.matrixWorldNeedsUpdate = true;
    }
  }

  /** 移除所有粒子 */
  dispose(): void {
    this.off();
    for (const e of [...this.pools.keys()]) this.release(e);
    for (const list of this.spare.values()) for (const p of list) this.destroy(p);
    this.spare.clear();
  }

  // ───────── 內部 ─────────

  private create(e: Entity, em: ParticleEmitterData): Pool {
    const max = Math.max(1, Math.floor(em.maxParticles));
    const renderer = this.computeRenderer();
    if (renderer) {
      const pool = this.spare.get(max)?.pop() ?? this.createGpu(max, renderer);
      pool.count = 0;
      pool.carry = 0;
      pool.elapsed = 0;
      pool.mesh.userData.entity = e;
      this.scene.add(pool.mesh);
      this.pools.set(e, pool);
      return pool;
    }
    const { geometry, attributes } = createParticleGeometry(max);
    const material = createParticleMaterial();
    const mesh = new THREE.Mesh(geometry, material);
    mesh.frustumCulled = false; // 粒子範圍會變動，不做視錐剔除
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = 10; // 透明物件之後再畫
    mesh.userData.entity = e;
    this.scene.add(mesh);
    const f = () => new Float32Array(max);
    const pool: Pool = {
      max,
      count: 0,
      px: f(),
      py: f(),
      pz: f(),
      vx: f(),
      vy: f(),
      vz: f(),
      age: f(),
      life: f(),
      size: f(),
      rot: f(),
      spin: f(),
      seed: f(),
      mesh,
      material,
      attributes,
      gpu: null,
      carry: 0,
      elapsed: 0,
      frames: undefined,
      frameCount: 1,
      colorCache: { a: null, b: null, ca: new THREE.Color(), cb: new THREE.Color() },
    };
    this.pools.set(e, pool);
    return pool;
  }

  /** 建立 GPU 版本（儲存緩衝區、compute、材質） */
  private createGpu(max: number, renderer: ParticleComputeRenderer): Pool {
    const buffers = createGpuParticleBuffers(max);
    const mesh = new THREE.Mesh(createGpuParticleGeometry(max), createGpuParticleMaterial(buffers));
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = 10;
    const empty = new Float32Array(0);
    return {
      max,
      count: 0,
      px: empty,
      py: empty,
      pz: empty,
      vx: empty,
      vy: empty,
      vz: empty,
      age: empty,
      life: empty,
      size: empty,
      rot: empty,
      spin: empty,
      seed: empty,
      mesh,
      material: null,
      attributes: null,
      gpu: {
        buffers,
        compute: createParticleCompute(buffers, max),
        renderer,
        death: new Float32Array(max),
        clock: 0,
        head: 0,
      },
      carry: 0,
      elapsed: 0,
      frames: undefined,
      frameCount: 1,
      colorCache: { a: null, b: null, ca: new THREE.Color(), cb: new THREE.Color() },
    };
  }

  /** GPU：推進時間、跑 compute，依死掉的時間算存活數 */
  private simulateGpu(pool: Pool, g: GpuState, em: ParticleEmitterData, dt: number): void {
    g.clock += dt;
    const u = g.compute.uniforms;
    u.dt.value = dt;
    u.acceleration.value.set(em.acceleration.x, em.acceleration.y, em.acceleration.z);
    u.damp.value = em.drag > 0 ? Math.exp(-em.drag * dt) : 1;
    if (pool.count > 0 && dt > 0) g.renderer.compute(g.compute.node);
    let alive = 0;
    const d = g.death;
    for (let i = 0; i < d.length; i++) if (d[i] > g.clock) alive++;
    pool.count = alive;
  }

  /** GPU：外觀設定寫進材質（著色器依年齡算顏色、大小） */
  private fillGpu(pool: Pool, em: ParticleEmitterData): void {
    const m = pool.mesh.material as GpuParticleMaterial;
    const cache = pool.colorCache;
    if (cache.a !== em.color) {
      m.particleColor.set(em.color);
      cache.a = em.color;
    }
    if (cache.b !== em.colorEnd) {
      m.particleColorEnd.set(em.colorEnd);
      cache.b = em.colorEnd;
    }
    m.particleMap = em.texture ?? defaultParticleTexture();
    if (pool.frames !== em.frames) {
      pool.frames = em.frames;
      pool.frameCount = writeFrameTable(m.particleFrames, em.frames);
    }
    m.particleFrameCount = pool.frameCount;
    m.particleFrameMode = em.frameMode === 'fps' ? 1 : em.frameMode === 'random' ? 2 : 0;
    m.particleFrameFps = em.frameFps;
    m.particleFrameRandomStart = em.frameRandomStart ? 1 : 0;
    m.particleStretch = em.stretch;
    m.particleOpacity = em.opacity;
    m.particleOpacityEnd = em.opacityEnd;
    m.particleFadeIn = em.fadeIn;
    m.particleIntensity = em.intensity;
    m.particleSizeEnd = em.sizeEnd;
    const blending = em.blending === 'additive' ? THREE.AdditiveBlending : THREE.NormalBlending;
    if (m.blending !== blending) {
      m.blending = blending;
      m.needsUpdate = true;
    }
  }

  /** GPU：全部的格子都死掉（壽命改成 0，整個上傳：都死了，舊資料無所謂） */
  private killAllGpu(g: GpuState): void {
    g.death.fill(0);
    g.head = 0;
    for (const b of [g.buffers.posAge, g.buffers.velLife, g.buffers.misc]) {
      bufferArray(b).fill(0);
      const attr = b.value as THREE.BufferAttribute;
      attr.clearUpdateRanges();
      attr.needsUpdate = true;
    }
  }

  /** 存一顆剛發射的粒子（_spawn）；滿了傳回 false */
  private store(pool: Pool): boolean {
    const g = pool.gpu;
    if (!g) {
      if (pool.count >= pool.max) return false;
      const i = pool.count++;
      pool.px[i] = _spawn.px;
      pool.py[i] = _spawn.py;
      pool.pz[i] = _spawn.pz;
      pool.vx[i] = _spawn.vx;
      pool.vy[i] = _spawn.vy;
      pool.vz[i] = _spawn.vz;
      pool.age[i] = 0;
      pool.life[i] = _spawn.life;
      pool.size[i] = _spawn.size;
      pool.rot[i] = _spawn.rot;
      pool.spin[i] = _spawn.spin;
      pool.seed[i] = _spawn.seed;
      return true;
    }
    // GPU：從上次的位置往後找一個空格
    const d = g.death;
    let i = -1;
    for (let k = 0; k < pool.max; k++) {
      const j = (g.head + k) % pool.max;
      if (d[j] <= g.clock) {
        i = j;
        break;
      }
    }
    if (i < 0) return false;
    g.head = (i + 1) % pool.max;
    d[i] = g.clock + _spawn.life;
    const pa = bufferArray(g.buffers.posAge);
    const vl = bufferArray(g.buffers.velLife);
    const ms = bufferArray(g.buffers.misc);
    const o = i * 4;
    pa[o] = _spawn.px;
    pa[o + 1] = _spawn.py;
    pa[o + 2] = _spawn.pz;
    pa[o + 3] = 0;
    vl[o] = _spawn.vx;
    vl[o + 1] = _spawn.vy;
    vl[o + 2] = _spawn.vz;
    vl[o + 3] = _spawn.life;
    ms[o] = _spawn.size;
    ms[o + 1] = _spawn.rot;
    ms[o + 2] = _spawn.spin;
    ms[o + 3] = _spawn.seed;
    markSlot(g.buffers.posAge, i);
    markSlot(g.buffers.velLife, i);
    markSlot(g.buffers.misc, i);
    pool.count++;
    return true;
  }

  private emit(pool: Pool, em: ParticleEmitterData, dt: number): void {
    let n = 0;
    if (em.burstCount > 0) {
      n += em.burstCount;
      em.burstCount = 0;
    }
    if (em.playing) {
      // 不循環時只計算 duration 之內的那段時間，避免浮點誤差多發射一個
      const activeDt = em.loop ? dt : Math.max(0, Math.min(dt, em.duration - pool.elapsed));
      if (activeDt > 0 && em.rate > 0) {
        pool.carry += em.rate * activeDt;
        const whole = Math.floor(pool.carry);
        pool.carry -= whole;
        n += whole;
      }
      pool.elapsed += dt;
      if (em.loop && Number.isFinite(em.duration) && em.duration > 0 && pool.elapsed >= em.duration) {
        pool.elapsed %= em.duration;
      }
    }
    n = Math.min(n, pool.max - pool.count); // 滿了就不再發射
    if (n <= 0) return;

    const world = em.space === 'world';
    _dir.set(em.direction.x, em.direction.y, em.direction.z);
    if (_dir.lengthSq() === 0) _dir.set(0, 1, 0);
    _dir.normalize();

    for (let k = 0; k < n; k++) {
      // 位置：在發射形狀內取點（實體的區域座標）
      switch (em.shape) {
        case 'sphere': {
          randomInCone(UP, Math.PI, _v).multiplyScalar(em.radius * Math.cbrt(Math.random()));
          break;
        }
        case 'circle': {
          const r = em.radius * Math.sqrt(Math.random());
          const a = Math.random() * Math.PI * 2;
          _v.set(Math.cos(a) * r, 0, Math.sin(a) * r);
          break;
        }
        case 'box':
          _v.set(
            (Math.random() * 2 - 1) * em.halfExtents.x,
            (Math.random() * 2 - 1) * em.halfExtents.y,
            (Math.random() * 2 - 1) * em.halfExtents.z,
          );
          break;
        default:
          _v.set(0, 0, 0);
      }
      if (world) _v.multiply(_s).applyQuaternion(_q).add(_p); // 轉成世界座標
      _spawn.px = _v.x;
      _spawn.py = _v.y;
      _spawn.pz = _v.z;

      // 速度：圓錐內的隨機方向
      randomInCone(_dir, em.spread, _v).multiplyScalar(rand(em.speed));
      if (world) _v.applyQuaternion(_q);
      _spawn.vx = _v.x;
      _spawn.vy = _v.y;
      _spawn.vz = _v.z;
      _spawn.life = Math.max(0.001, rand(em.lifetime));
      _spawn.size = rand(em.size);
      _spawn.rot = rand(em.rotation);
      _spawn.spin = rand(em.angularVelocity);
      _spawn.seed = Math.random();
      if (!this.store(pool)) break;
    }
  }

  private simulate(pool: Pool, em: ParticleEmitterData, dt: number): void {
    const ax = em.acceleration.x * dt,
      ay = em.acceleration.y * dt,
      az = em.acceleration.z * dt;
    const damp = em.drag > 0 ? Math.exp(-em.drag * dt) : 1;
    let i = 0;
    while (i < pool.count) {
      pool.age[i] += dt;
      if (pool.age[i] >= pool.life[i]) {
        // 死亡：把最後一個搬過來補位，保持陣列連續
        const last = --pool.count;
        if (i !== last) {
          pool.px[i] = pool.px[last];
          pool.py[i] = pool.py[last];
          pool.pz[i] = pool.pz[last];
          pool.vx[i] = pool.vx[last];
          pool.vy[i] = pool.vy[last];
          pool.vz[i] = pool.vz[last];
          pool.age[i] = pool.age[last];
          pool.life[i] = pool.life[last];
          pool.size[i] = pool.size[last];
          pool.rot[i] = pool.rot[last];
          pool.spin[i] = pool.spin[last];
          pool.seed[i] = pool.seed[last];
        }
        continue; // 補過來的這個還沒處理
      }
      pool.vx[i] = (pool.vx[i] + ax) * damp;
      pool.vy[i] = (pool.vy[i] + ay) * damp;
      pool.vz[i] = (pool.vz[i] + az) * damp;
      pool.px[i] += pool.vx[i] * dt;
      pool.py[i] += pool.vy[i] * dt;
      pool.pz[i] += pool.vz[i] * dt;
      pool.rot[i] += pool.spin[i] * dt;
      i++;
    }
  }

  /** 依壽命進度計算大小、顏色、透明度，寫入繪製屬性 */
  private fill(pool: Pool, em: ParticleEmitterData): void {
    const cache = pool.colorCache;
    if (cache.a !== em.color) {
      cache.ca.set(em.color);
      cache.a = em.color;
    }
    if (cache.b !== em.colorEnd) {
      cache.cb.set(em.colorEnd);
      cache.b = em.colorEnd;
    }

    const m = pool.material!;
    // texture 改回 null 時要換回預設的圓點（不能留著上一張貼圖）
    m.uniforms.map.value = em.texture ?? defaultParticleTexture();
    m.uniforms.stretch.value = em.stretch;
    if (pool.frames !== em.frames) {
      pool.frames = em.frames;
      pool.frameCount = writeFrameTable(m.particleFrames, em.frames);
    }
    const frameCount = pool.frameCount;
    const blending = em.blending === 'additive' ? THREE.AdditiveBlending : THREE.NormalBlending;
    if (m.blending !== blending) {
      m.blending = blending;
      m.needsUpdate = true;
    }

    const { offset, velocity, color, sizeRotation, frame } = pool.attributes!;
    const fr = frame.array as Float32Array;
    const o = offset.array as Float32Array,
      v = velocity.array as Float32Array;
    const c = color.array as Float32Array,
      sr = sizeRotation.array as Float32Array;
    for (let i = 0; i < pool.count; i++) {
      const t = pool.age[i] / pool.life[i];
      o[i * 3] = pool.px[i];
      o[i * 3 + 1] = pool.py[i];
      o[i * 3 + 2] = pool.pz[i];
      v[i * 3] = pool.vx[i];
      v[i * 3 + 1] = pool.vy[i];
      v[i * 3 + 2] = pool.vz[i];
      _color.copy(cache.ca).lerp(cache.cb, t);
      let alpha = em.opacity + (em.opacityEnd - em.opacity) * t;
      if (em.fadeIn > 0 && t < em.fadeIn) alpha *= t / em.fadeIn;
      c[i * 4] = _color.r * em.intensity;
      c[i * 4 + 1] = _color.g * em.intensity;
      c[i * 4 + 2] = _color.b * em.intensity;
      c[i * 4 + 3] = alpha;
      sr[i * 2] = pool.size[i] * (1 + (em.sizeEnd - 1) * t);
      sr[i * 2 + 1] = pool.rot[i];
      fr[i] = particleFrameIndex(
        em.frameMode,
        frameCount,
        t,
        pool.age[i],
        pool.seed[i],
        em.frameFps,
        em.frameRandomStart,
      );
    }
    // 只上傳有用到的部分（不建立陣列：每幀每個發射器都會跑）
    markUsed(offset, pool.count);
    markUsed(velocity, pool.count);
    markUsed(color, pool.count);
    markUsed(sizeRotation, pool.count);
    markUsed(frame, pool.count);
    (pool.mesh.geometry as THREE.InstancedBufferGeometry).instanceCount = pool.count;
  }

  private release(e: Entity): void {
    const pool = this.pools.get(e);
    if (!pool) return;
    pool.mesh.removeFromParent();
    this.pools.delete(e);
    const g = pool.gpu;
    if (g) {
      // GPU 版本：清空後留著給下一個同樣上限的發射器用
      const list = this.spare.get(pool.max) ?? [];
      if (list.length < GPU_SPARE_PER_SIZE) {
        this.killAllGpu(g);
        pool.colorCache.a = pool.colorCache.b = null;
        pool.frames = undefined;
        list.push(pool);
        this.spare.set(pool.max, list);
        return;
      }
    }
    this.destroy(pool);
  }

  /** 釋放幾何、材質與 GPU 的緩衝區 */
  private destroy(pool: Pool): void {
    pool.mesh.geometry.dispose();
    (pool.mesh.material as THREE.Material).dispose();
    const g = pool.gpu;
    if (g) {
      // 儲存緩衝區不屬於幾何：從繪製器的屬性快取移除，GPU 的記憶體才會釋放
      const attrs = (g.renderer as { _attributes?: { delete(a: unknown): void } | null })._attributes;
      for (const b of [g.buffers.posAge, g.buffers.velLife, g.buffers.misc]) attrs?.delete(b.value);
    }
  }
}

/** 標記屬性的前 count 個要上傳 */
function markUsed(a: THREE.BufferAttribute, count: number): void {
  a.clearUpdateRanges();
  a.addUpdateRange(0, count * a.itemSize);
  a.needsUpdate = true;
}
