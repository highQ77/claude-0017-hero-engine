/**
 * GPU 上的粒子（WebGPU）：每個粒子的位置、速度、年齡、壽命、大小、旋轉放在 GPU 的儲存緩衝區，
 * 每幀用 compute 著色器更新（加速度、阻力、移動、旋轉、變老），CPU 不再逐顆計算、也不再每幀上傳全部的屬性。
 *
 * CPU 只做「發射」：決定這一幀要發幾顆、每顆的初始值（隨機的位置、方向、速度、壽命…），寫進空的格子，
 * 只上傳那幾格（updateRanges）。CPU 另外記每一格什麼時候死掉（只有時間，很便宜），用來找空格、算存活數。
 *
 * 顏色、透明度、大小的漸變在著色器裡依「年齡 ÷ 壽命」算（發射器的設定是材質的值，改了馬上生效）。
 * 死掉的格子大小是 0（不畫）。WebGL2（瀏覽器不支援 WebGPU）與測試用 CPU 的版本（ParticleController）。
 */
import * as THREE from 'three';
import { MeshBasicNodeMaterial, type StorageInstancedBufferAttribute } from 'three/webgpu';
import {
  Fn,
  If,
  cameraProjectionMatrix,
  cos,
  float,
  instanceIndex,
  instancedArray,
  length,
  materialReference,
  mix,
  modelViewMatrix,
  positionGeometry,
  select,
  sin,
  uniform,
  vec2,
  type vec3,
  vec4,
} from 'three/tsl';
import { createFrameTable, defaultParticleTexture, frameSample } from './ParticleMaterial';

/** vec4 的儲存緩衝區 */
const vec4Array = (max: number) => instancedArray(max, 'vec4');
type Buffer = ReturnType<typeof vec4Array>;

/** 一個發射器在 GPU 上的粒子資料 */
export interface GpuParticleBuffers {
  /** xyz 位置、w 年齡 */
  posAge: Buffer;
  /** xyz 速度、w 壽命 */
  velLife: Buffer;
  /** x 大小、y 旋轉、z 旋轉速度、w 這顆的亂數（影格用） */
  misc: Buffer;
}

/** 每顆粒子用 3 個 vec4 */
export function createGpuParticleBuffers(max: number): GpuParticleBuffers {
  return { posAge: vec4Array(max), velLife: vec4Array(max), misc: vec4Array(max) };
}

/** 緩衝區在 CPU 這邊的陣列（寫新粒子用） */
export function bufferArray(b: Buffer): Float32Array {
  return (b.value as StorageInstancedBufferAttribute).array as Float32Array;
}

/** 標記第 i 格要上傳（只上傳寫過的格子：其他格子 CPU 的資料是舊的，整個上傳會蓋掉 GPU 算的結果） */
export function markSlot(b: Buffer, i: number): void {
  const attr = b.value as StorageInstancedBufferAttribute;
  const ranges = attr.updateRanges;
  const last = ranges[ranges.length - 1];
  // 和上一段相連就併在一起
  if (last && last.start + last.count === i * 4) last.count += 4;
  else attr.addUpdateRange(i * 4, 4);
  attr.needsUpdate = true;
}

/** 每幀的模擬參數 */
export interface GpuParticleUniforms {
  dt: { value: number };
  acceleration: { value: THREE.Vector3 };
  damp: { value: number };
}

/**
 * 更新粒子的 compute（每個發射器一個）：活著的粒子加速、阻力、移動、旋轉、變老
 * @returns compute 節點與它的參數
 */
export function createParticleCompute(buffers: GpuParticleBuffers, max: number) {
  const u = {
    dt: uniform(0),
    acceleration: uniform(new THREE.Vector3()),
    damp: uniform(1),
  };
  const node = Fn(() => {
    const pa = buffers.posAge.element(instanceIndex);
    const vl = buffers.velLife.element(instanceIndex);
    const ms = buffers.misc.element(instanceIndex);
    If(pa.w.lessThan(vl.w), () => {
      const v = vl.xyz.add(u.acceleration.mul(u.dt)).mul(u.damp).toVar();
      vl.assign(vec4(v, vl.w));
      pa.assign(vec4(pa.xyz.add(v.mul(u.dt)), pa.w.add(u.dt)));
      ms.assign(vec4(ms.x, ms.y.add(ms.z.mul(u.dt)), ms.z, ms.w));
    });
  })().compute(max);
  return { node, uniforms: u as unknown as GpuParticleUniforms };
}

/** GPU 粒子的材質：發射器的外觀設定是材質的值（每個發射器一份），節點圖共用（著色器只編譯一次） */
export type GpuParticleMaterial = MeshBasicNodeMaterial & {
  particleMap: THREE.Texture;
  particleStretch: number;
  particleColor: THREE.Color;
  particleColorEnd: THREE.Color;
  particleOpacity: number;
  particleOpacityEnd: number;
  particleFadeIn: number;
  particleIntensity: number;
  particleSizeEnd: number;
  /** 影格表（writeFrameTable 寫入）與格數 */
  particleFrames: THREE.Vector4[];
  particleFrameCount: number;
  /** 0 life、1 fps、2 random */
  particleFrameMode: number;
  particleFrameFps: number;
  /** 1：fps 時從隨機的一格開始 */
  particleFrameRandomStart: number;
};

/**
 * 繪製的節點圖：每個發射器的緩衝區不同，所以每個發射器一份；
 * 外觀設定用材質參照（材質的值），改了不用重新產生節點
 */
function particleNodes(buffers: GpuParticleBuffers) {
  const ref = (name: string, type: string) => materialReference(name, type) as unknown as ReturnType<typeof float>;
  const map = materialReference('particleMap', 'texture') as unknown as ReturnType<typeof vec4>;
  const stretch = ref('particleStretch', 'float');
  const color0 = materialReference('particleColor', 'color') as unknown as ReturnType<typeof vec3>;
  const color1 = materialReference('particleColorEnd', 'color') as unknown as ReturnType<typeof vec3>;
  const opacity0 = ref('particleOpacity', 'float');
  const opacity1 = ref('particleOpacityEnd', 'float');
  const fadeIn = ref('particleFadeIn', 'float');
  const intensity = ref('particleIntensity', 'float');
  const sizeEnd = ref('particleSizeEnd', 'float');
  const frameCount = ref('particleFrameCount', 'float');
  const frameMode = ref('particleFrameMode', 'float');
  const frameFps = ref('particleFrameFps', 'float');
  const frameRandomStart = ref('particleFrameRandomStart', 'float');

  const posAge = buffers.posAge.toAttribute();
  const velLife = buffers.velLife.toAttribute();
  const misc = buffers.misc.toAttribute();
  /** 壽命的進度 0～1 */
  const progress = posAge.w.div(velLife.w.max(1e-6)).clamp(0, 1);
  const alive = posAge.w.lessThan(velLife.w);

  const vertex = Fn(() => {
    const size = select(alive, misc.x.mul(float(1).add(sizeEnd.sub(1).mul(progress))), float(0));
    const mv = modelViewMatrix.mul(vec4(posAge.xyz, 1)).toVar();
    const viewVelocity = modelViewMatrix.mul(vec4(velLife.xyz, 0)).xy;
    const speed = length(viewVelocity);
    const corner = vec2(0, 0).toVar();
    If(stretch.greaterThan(0).and(speed.greaterThan(1e-4)), () => {
      // 沿螢幕上的移動方向拉長（和 CPU 版本的 ParticleMaterial 一樣）
      const dir = viewVelocity.div(speed);
      const perp = vec2(dir.y, dir.x.negate());
      corner.assign(
        dir
          .mul(positionGeometry.y)
          .mul(size)
          .mul(speed.mul(stretch).mul(10).add(1))
          .add(perp.mul(positionGeometry.x).mul(size)),
      );
    }).Else(() => {
      const c = cos(misc.y);
      const s = sin(misc.y);
      const p = positionGeometry.xy;
      corner.assign(vec2(c.mul(p.x).sub(s.mul(p.y)), s.mul(p.x).add(c.mul(p.y))).mul(size));
    });
    return cameraProjectionMatrix.mul(vec4(mv.xy.add(corner), mv.z, mv.w));
  })();

  const color = Fn(() => {
    const t = progress;
    const alpha = mix(opacity0, opacity1, t).toVar();
    If(fadeIn.greaterThan(0).and(t.lessThan(fadeIn)), () => {
      alpha.mulAssign(t.div(fadeIn));
    });
    // 第幾格（和 CPU 版本的 particleFrameIndex 一樣）
    const n = frameCount.max(1);
    const seed = misc.w;
    const lifeIndex = t.mul(n).floor().min(n.sub(1));
    const fpsIndex = posAge.w.mul(frameFps).add(seed.mul(n).mul(frameRandomStart)).floor().mod(n);
    const randomIndex = seed.mul(n).floor().min(n.sub(1));
    const index = select(frameMode.lessThan(0.5), lifeIndex, select(frameMode.lessThan(1.5), fpsIndex, randomIndex));
    return frameSample(map, index as unknown as ReturnType<typeof float>).mul(
      vec4(mix(color0, color1, t).mul(intensity), alpha),
    );
  })();
  return { vertex, color };
}

/** 建立 GPU 粒子的材質 */
export function createGpuParticleMaterial(buffers: GpuParticleBuffers): GpuParticleMaterial {
  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  }) as GpuParticleMaterial;
  material.particleMap = defaultParticleTexture();
  material.particleStretch = 0;
  material.particleColor = new THREE.Color(1, 1, 1);
  material.particleColorEnd = new THREE.Color(1, 1, 1);
  material.particleOpacity = 1;
  material.particleOpacityEnd = 0;
  material.particleFadeIn = 0;
  material.particleIntensity = 1;
  material.particleSizeEnd = 1;
  material.particleFrames = createFrameTable();
  material.particleFrameCount = 1;
  material.particleFrameMode = 0;
  material.particleFrameFps = 12;
  material.particleFrameRandomStart = 0;
  const nodes = particleNodes(buffers);
  material.vertexNode = nodes.vertex as never;
  material.colorNode = nodes.color as never;
  material.alphaTest = 0.003;
  return material;
}

/** 面片幾何（四個角；實例數 = 粒子上限，死掉的大小是 0） */
export function createGpuParticleGeometry(max: number): THREE.InstancedBufferGeometry {
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3),
  );
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  geometry.instanceCount = max;
  return geometry;
}
