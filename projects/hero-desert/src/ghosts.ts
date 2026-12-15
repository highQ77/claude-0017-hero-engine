/**
 * 幽靈：在幽靈船周圍飄來飄去。
 * 每隻幽靈沿著繞船的橢圓軌道飛，半徑、高度會慢慢起伏，身體上下浮動、微微伸縮，臉朝前進的方向。
 * 影子：身體投射即時陰影（場景檔「太陽」的陰影貼圖），由 surfaces.ts 疊在沙地、船身、船帆烘焙的光影上。
 * 在場景的 setup 裡呼叫 spawnGhosts(world)；換場景時會和場景一起移除。
 */
import { type World, define } from '@engine/ecs';
import { Color, MathUtils, Vector3 } from '@engine/math';
import { type GeometryDesc, create, spawn } from '@engine/render';
import { Transform, math } from '@engine/scene';
import { ecs } from './engine';
import { ShaderLibrary, tsl } from '@engine/shaders';
import { MAX_GHOST_LIGHTS, updateGhostLights } from './surfaces';

const { abs, dot, float, max, normalize, pow, vec3, vec4 } = tsl;

/** 幽靈的數量 */
export const GHOST_COUNT = 5;
/** 繞行的中心（船身中央的地面位置） */
const CENTER = new Vector3(3, 0, 0);
/** 軌道橢圓的旋轉角度：和船身的方向一致（船頭朝 +X，模型轉了約 28°） */
const ORBIT_YAW = MathUtils.degToRad(28);
/** 幽靈的亮度：超過光暈門檻（場景檔 bloom 的 threshold = 2.5）一點點，身體會帶一圈淡淡的光 */
const GHOST_BRIGHTNESS = 3;
/** 幽靈的大小（倍率；原本是 1.6） */
const GHOST_SCALE = 1.1;

/** 幽靈的移動資料 */
interface GhostData {
  /** 目前在軌道上的角度（弧度） */
  angle: number;
  /** 繞行速度（弧度／秒，負數 = 反方向繞） */
  speed: number;
  /** 軌道沿船身方向的半徑（公尺） */
  radiusX: number;
  /** 軌道橫向的半徑（公尺） */
  radiusZ: number;
  /** 飛行的平均高度（公尺） */
  height: number;
  /** 讓每隻的起伏錯開 */
  phase: number;
  /** 經過的時間（秒） */
  time: number;
}

const Ghost = define.component<GhostData>('Ghost', () => ({
  angle: 0,
  speed: 0.2,
  radiusX: 30,
  radiusZ: 20,
  height: 14,
  phase: 0,
  time: 0,
}));

// ───────── 外觀：半透明發光的身體（下襬是波浪）＋兩個黑眼睛＋張開的嘴 ─────────

/** 身體：圓頭往下展開成裙襬（剖面繞 Y 軸轉一圈）；下緣再用正弦波做出飄動的波浪 */
function bodyGeometry(): GeometryDesc {
  const profile: [r: number, y: number][] = [];
  for (let i = 0; i <= 12; i++) {
    const a = (i / 12) * (Math.PI / 2); // 頭頂到頭的側面（四分之一圓）
    profile.push([Math.sin(a), 1 + Math.cos(a)]);
  }
  profile.push([1.05, 0.4], [1.2, -0.4], [1.35, -1]);
  const SEGMENTS = 32;
  const vertices: number[] = [];
  const indices: number[] = [];
  for (let j = 0; j < SEGMENTS; j++) {
    const a = (j / SEGMENTS) * Math.PI * 2;
    for (const [r, y] of profile) {
      // 下襬波浪：越靠下緣，上下起伏越大
      const wave = y < 0.4 ? Math.sin(a * 6) * 0.35 * ((0.4 - y) / 1.4) : 0;
      vertices.push(Math.cos(a) * r, y + wave, Math.sin(a) * r);
    }
  }
  const n = profile.length;
  for (let j = 0; j < SEGMENTS; j++) {
    const a = j * n;
    const b = ((j + 1) % SEGMENTS) * n;
    for (let i = 0; i < n - 1; i++) indices.push(a + i, a + i + 1, b + i, b + i, a + i + 1, b + i + 1);
  }
  return { vertices, indices };
}

const geometries = {
  body: create.geometry(bodyGeometry()),
  eye: create.geometry({ sphere: [0.18, 12, 8] }),
  mouth: create.geometry({ sphere: [0.22, 12, 8] }),
};

/**
 * 身體：疊加發光的半透明靈體。邊緣（側面看過去比較厚的地方）比較亮、中間比較透，
 * 身體裡有慢慢往上飄的明暗（像煙霧在流動）
 */
const bodyLibrary = new ShaderLibrary().define({
  name: 'ghost-body',
  base: 'basic',
  options: {
    color: new Color('#bfe8ff').multiplyScalar(GHOST_BRIGHTNESS),
    transparent: true,
    opacity: 0.5,
    blending: 'additive', // 疊加：看起來是透光的靈體
    depthWrite: false,
    side: 'double',
  },
  output: (c, color) => {
    // 雙面：背面的法線朝裡，用絕對值
    const facing = abs(dot(c.viewDir, normalize(c.worldNormal.add(vec3(0, 1e-5, 0)))));
    // max(…, 0)：浮點誤差會讓 facing 略大於 1，負數的次方是 NaN（後製的光暈會把 NaN 擴散成黑色方塊）
    const rim = pow(max(float(1).sub(facing), 0), 2.5);
    const swirl = c.fn.noise3(c.worldPosition.mul(0.8).add(vec3(0, c.time.mul(-0.7), 0)));
    const k = rim.mul(1.1).add(0.25).mul(swirl.mul(0.5).add(0.75));
    return vec4(color.rgb.mul(k), color.a);
  },
});
const bodyMaterial = bodyLibrary.createMaterial('ghost-body');
const faceMaterial = create.material({ basic: { color: '#05070c', fog: false } });

/** 建立一隻幽靈（臉朝 -Z，也就是前進的方向） */
function spawnGhost(world: World, data: Partial<GhostData>): void {
  const ghost = spawn.mesh(world, {
    name: '幽靈',
    geometry: geometries.body,
    material: bodyMaterial,
    renderOrder: 10, // 半透明的身體在船之後畫
    castShadow: true, // 即時陰影（surfaces.ts 疊在沙地、船身上）
  });
  world.add(ghost, Ghost, data);
  for (const x of [-0.38, 0.38]) {
    spawn.mesh(world, {
      geometry: geometries.eye,
      material: faceMaterial,
      position: [x, 1.25, -0.88],
      scale: [1, 1.4, 0.6],
      parent: ghost,
    });
  }
  spawn.mesh(world, {
    geometry: geometries.mouth,
    material: faceMaterial,
    position: [0, 0.7, -0.92],
    scale: [1, 1.3, 0.5],
    parent: ghost,
  });
}

/** 在船的周圍放 GHOST_COUNT 隻幽靈：平均分散在軌道上，速度、高度、方向各不相同 */
export function spawnGhosts(world: World): void {
  for (let i = 0; i < GHOST_COUNT; i++) {
    spawnGhost(world, {
      angle: (i / GHOST_COUNT) * Math.PI * 2,
      speed: (0.12 + Math.random() * 0.1) * (i % 2 === 0 ? 1 : -1),
      radiusX: 26 + Math.random() * 8,
      radiusZ: 16 + Math.random() * 6,
      height: 11 + Math.random() * 9,
      phase: Math.random() * Math.PI * 2,
    });
  }
}

// ───────── 每幀移動 ─────────

const cosYaw = Math.cos(ORBIT_YAW);
const sinYaw = Math.sin(ORBIT_YAW);
const ahead = new Vector3();

/** 軌道上某個角度的位置（寫進 out） */
function orbitPoint(g: GhostData, angle: number, out: Vector3): Vector3 {
  const wobble = Math.sin(g.time * 0.35 + g.phase) * 4; // 半徑慢慢一進一出
  const x = Math.cos(angle) * (g.radiusX + wobble);
  const z = Math.sin(angle) * (g.radiusZ + wobble);
  return out.set(
    CENTER.x + x * cosYaw + z * sinYaw,
    CENTER.y + g.height + Math.sin(g.time * 1.2 + g.phase) * 1.2 + Math.sin(g.time * 0.27 + g.phase) * 3,
    CENTER.z - x * sinYaw + z * cosYaw,
  );
}

/** 幽靈的光（照亮附近的沙地、船身）：每幀收集位置交給 surfaces.ts */
const lightPositions: Vector3[] = [];
ecs.addSystem({
  name: 'ghost-lights',
  phase: 'lateUpdate',
  run: (world) => {
    let i = 0;
    world.query([Transform, Ghost]).each((_e, t) => {
      if (i >= MAX_GHOST_LIGHTS) return;
      // 光從身體中間發出（原點在身體下半部）
      (lightPositions[i] ??= new Vector3()).copy(t.position).add(BODY_CENTER);
      i++;
    });
    lightPositions.length = i;
    updateGhostLights(lightPositions);
  },
});
const BODY_CENTER = new Vector3(0, 0.8 * GHOST_SCALE, 0);

ecs.each('ghost-wander', [Transform, Ghost], (_e, t, g, time) => {
  g.time += time.delta;
  g.angle += g.speed * time.delta;
  orbitPoint(g, g.angle, t.position);
  // 臉朝前進的方向：看向軌道上稍微前面一點的位置
  math.lookAt(t, orbitPoint(g, g.angle + Math.sign(g.speed) * 0.05, ahead));
  // 身體微微伸縮，像在呼吸
  const s = 1 + Math.sin(g.time * 2.4 + g.phase) * 0.06;
  t.scale.set(GHOST_SCALE / s, GHOST_SCALE * s, GHOST_SCALE / s);
});
