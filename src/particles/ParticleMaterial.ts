import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import {
  Fn,
  If,
  attribute,
  cameraProjectionMatrix,
  cos,
  type float,
  int,
  length,
  materialReference,
  modelViewMatrix,
  positionGeometry,
  select,
  sin,
  uv,
  vec2,
  vec4,
} from 'three/tsl';
import { MAX_PARTICLE_FRAMES, type ParticleFrame } from './components';

type FloatNode = ReturnType<typeof float>;
type Vec4Node = ReturnType<typeof vec4>;

/** 影格表：每格兩個 vec4（貼圖的 uv 範圍、圖在面片上的範圍），固定長度（所有材質共用同一份著色器） */
export function createFrameTable(): THREE.Vector4[] {
  const table: THREE.Vector4[] = [];
  for (let i = 0; i < MAX_PARTICLE_FRAMES * 2; i++) table.push(new THREE.Vector4(0, 0, 1, 1));
  return table;
}

/**
 * 把影格寫進影格表；回傳格數（null 是整張貼圖一格）
 * @param table createFrameTable 建立的表
 * @param frames 發射器的 frames
 */
export function writeFrameTable(table: THREE.Vector4[], frames: readonly ParticleFrame[] | null): number {
  const n = frames?.length ? Math.min(frames.length, MAX_PARTICLE_FRAMES) : 0;
  if (!n) {
    table[0].set(0, 0, 1, 1);
    table[1].set(0, 0, 1, 1);
    return 1;
  }
  for (let i = 0; i < n; i++) {
    const f = frames![i];
    table[i * 2].set(f.uv[0], f.uv[1], f.uv[2], f.uv[3]);
    const q = f.quad ?? [0, 0, 1, 1];
    table[i * 2 + 1].set(q[0], q[1], q[2], q[3]);
  }
  return n;
}

/**
 * 從影格表取第 index 格的顏色：面片的 uv 換成那一格在貼圖上的位置；圖不是滿版（去掉了透明邊）時，面片上圖以外的地方是透明的
 * @param map 貼圖（材質參照）
 * @param index 第幾格（float）
 */
export function frameSample(map: Vec4Node, index: FloatNode): Vec4Node {
  const frames = materialReference('particleFrames', 'vec4') as unknown as { element(i: unknown): Vec4Node };
  const i = int(index).mul(2);
  const rect = frames.element(i);
  const quad = frames.element(i.add(1));
  const local = uv().sub(quad.xy).div(quad.zw);
  const inside = local.x
    .greaterThanEqual(0)
    .and(local.x.lessThanEqual(1))
    .and(local.y.greaterThanEqual(0))
    .and(local.y.lessThanEqual(1));
  const texUv = rect.xy.add(local.clamp(0, 1).mul(rect.zw));
  const sampled = (map as unknown as { context(c: object): Vec4Node }).context({ getUV: () => texUv });
  return select(inside, sampled, vec4(0)) as unknown as Vec4Node;
}

let defaultTexture: THREE.DataTexture | null = null;

/** 內建貼圖：柔和的白色圓點（程式產生，不需要圖檔） */
export function defaultParticleTexture(): THREE.DataTexture {
  if (defaultTexture) return defaultTexture;
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5) / size - 0.5;
      const dy = (y + 0.5) / size - 0.5;
      const d = Math.min(1, Math.sqrt(dx * dx + dy * dy) * 2);
      const a = (1 - d) ** 2; // 中心最亮，往外平滑衰減
      const i = (y * size + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = 255;
      data[i + 3] = Math.round(a * 255);
    }
  }
  defaultTexture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  defaultTexture.magFilter = THREE.LinearFilter;
  defaultTexture.minFilter = THREE.LinearFilter;
  defaultTexture.needsUpdate = true;
  return defaultTexture;
}

/**
 * 粒子材質（節點材質）：面向攝影機的面片，可依速度拉長、加法混合。
 * uniforms.map（貼圖）、uniforms.stretch（依速度拉長的程度）可以改。
 */
export type ParticleMaterial = THREE.Material & {
  uniforms: { map: { value: THREE.Texture }; stretch: { value: number } };
  /** 影格表（writeFrameTable 寫入；每顆粒子的格由 frame 屬性決定） */
  particleFrames: THREE.Vector4[];
};

/** 建立粒子材質 */
export function createParticleMaterial(): ParticleMaterial {
  return createParticleNodeMaterial();
}

/**
 * 所有粒子材質共用同一份節點圖（模組層級只建一次）。
 * 效能：每個發射器各自建節點的話，著色器程式的快取鍵都不同，每次放特效（例如爆炸）都要重新產生、編譯一次著色器，畫面會卡一下。
 * 共用節點圖之後快取鍵相同，只編譯一次；每個材質不同的值（貼圖、拉長程度）用材質參照，繪製時才從各自的材質讀。
 */
let sharedNodes: { vertex: unknown; color: unknown } | null = null;

function particleNodes() {
  if (sharedNodes) return sharedNodes;
  // 型別定義把材質參照當成一般節點，實際上可以照 float、貼圖使用
  const map = materialReference('particleMap', 'texture') as unknown as ReturnType<typeof vec4>; // 用預設的 uv 取樣
  const stretch = materialReference('particleStretch', 'float') as unknown as ReturnType<typeof float>;
  const vertex = Fn(() => {
    const offset = attribute('offset', 'vec3');
    const velocity = attribute('velocity', 'vec3');
    const sizeRotation = attribute('sizeRotation', 'vec2');
    const size = sizeRotation.x;
    const mv = modelViewMatrix.mul(vec4(offset, 1)).toVar();
    const viewVelocity = modelViewMatrix.mul(vec4(velocity, 0)).xy;
    const speed = length(viewVelocity);
    const corner = vec2(0, 0).toVar();
    If(stretch.greaterThan(0).and(speed.greaterThan(1e-4)), () => {
      // 沿螢幕上的移動方向拉長
      const dir = viewVelocity.div(speed);
      // 垂直方向要是 (dir.y, -dir.x)：(-dir.y, dir.x) 會讓面片鏡像翻面，變成背面被剔除，拉長的粒子就看不見
      const perp = vec2(dir.y, dir.x.negate());
      corner.assign(
        dir
          .mul(positionGeometry.y)
          .mul(size)
          .mul(speed.mul(stretch).mul(10).add(1))
          .add(perp.mul(positionGeometry.x).mul(size)),
      );
    }).Else(() => {
      const c = cos(sizeRotation.y);
      const s = sin(sizeRotation.y);
      // 和 GLSL 的 mat2(c, s, -s, c) * p 一樣
      const p = positionGeometry.xy;
      corner.assign(vec2(c.mul(p.x).sub(s.mul(p.y)), s.mul(p.x).add(c.mul(p.y))).mul(size));
    });
    return cameraProjectionMatrix.mul(vec4(mv.xy.add(corner), mv.z, mv.w));
  })();
  const color = frameSample(map, attribute('frame', 'float') as unknown as FloatNode).mul(attribute('color', 'vec4'));
  sharedNodes = { vertex, color };
  return sharedNodes;
}

/** 面向攝影機、可依速度拉長；色調映射與顏色轉換由節點材質自動處理 */
function createParticleNodeMaterial(): ParticleMaterial {
  const material = new MeshBasicNodeMaterial({
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  }) as MeshBasicNodeMaterial & {
    particleMap: THREE.Texture;
    particleStretch: number;
    particleFrames: THREE.Vector4[];
  };
  material.particleMap = defaultParticleTexture();
  material.particleStretch = 0;
  material.particleFrames = createFrameTable();
  const nodes = particleNodes();
  material.vertexNode = nodes.vertex as never;
  material.colorNode = nodes.color as never;
  material.alphaTest = 0.003;
  // 和 ShaderMaterial 一樣的介面：uniforms.map.value、uniforms.stretch.value（實際存在材質的 particleMap、particleStretch）
  (material as unknown as ParticleMaterial).uniforms = {
    map: {
      get value() {
        return material.particleMap;
      },
      set value(v: THREE.Texture) {
        material.particleMap = v;
      },
    },
    stretch: {
      get value() {
        return material.particleStretch;
      },
      set value(v: number) {
        material.particleStretch = v;
      },
    },
  };
  return material as unknown as ParticleMaterial;
}

/**
 * 建立實例化的面片幾何與每個粒子的屬性
 * @param max 最多幾個粒子
 */
export function createParticleGeometry(max: number) {
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3),
  );
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  const attr = (itemSize: number) => {
    const a = new THREE.InstancedBufferAttribute(new Float32Array(max * itemSize), itemSize);
    a.setUsage(THREE.DynamicDrawUsage);
    return a;
  };
  const attributes = {
    offset: attr(3),
    velocity: attr(3),
    color: attr(4),
    sizeRotation: attr(2),
    /** 這顆粒子用第幾格（影格） */
    frame: attr(1),
  };
  for (const [name, a] of Object.entries(attributes)) geometry.setAttribute(name, a);
  geometry.instanceCount = 0;
  return { geometry, attributes };
}
