/**
 * 星空：包住攝影機的大球（天空穹頂），在著色器裡畫出夜空的漸層、星星與銀河（TSL 節點）。
 *
 * - 夜空：地平線附近是霧的顏色（和遠處的沙丘接得起來），越往上越深
 * - 星星：兩層（又小又多的暗星、少數的亮星），顏色有偏暖、偏冷的差別，亮星會閃爍；
 *   把方向切成小格子，每格用雜湊決定有沒有星星、在格子裡的哪裡（不用貼圖，任何解析度都清楚）
 * - 銀河：斜斜跨過天空的一條淡淡光帶，帶裡的星星比較多，中間有暗的塵埃
 * - 地平線附近的星星被大氣擋住變淡；月亮旁邊被月光蓋過，看不到星星
 * - 流星：每隔幾秒，天空中劃過一道細細的光（頭亮、尾巴漸淡）；大多出現在鏡頭看得到的方向
 *
 * 穹頂每幀跟著攝影機移動（永遠在最遠處）；比月亮遠，所以月亮畫在星空前面。
 * 在場景的 setup 裡呼叫 spawnStars(world, 攝影機, 月亮)；換場景時一起移除。
 * starSettings 可以在執行中調整（後製面板的「星空」區塊就是改它）。
 */
import { type Entity, type World, define } from '@engine/ecs';
import { Color, Vector3, Vector4 } from '@engine/math';
import { spawn } from '@engine/render';
import { Transform, type TransformData } from '@engine/scene';
import { type ShaderNode, ShaderLibrary, tsl } from '@engine/shaders';
import { ecs } from './engine';

const { exp, float, floor, length, max, mix, normalize, pow, sin, smoothstep, uniform, vec3, vec4 } = tsl;

/** 星空的設定（修改後下一幀生效） */
export const starSettings = {
  /** 開關（關掉時只剩夜空的漸層） */
  enabled: true,
  /** 亮度：星星的亮度倍率 */
  brightness: 1,
  /** 數量：星星多寡的倍率 */
  density: 1,
  /** 閃爍：亮星閃爍的幅度 */
  twinkle: 1,
  /** 銀河：光帶的亮度 */
  milkyWay: 1,
  /** 流星：出現的頻率倍率（0 = 沒有流星；1 = 平均約 1.2 秒一顆） */
  meteors: 1,
};
/** 預設值（「還原」用） */
export const STAR_DEFAULTS = { ...starSettings };

/** 穹頂的半徑：比月亮（約 400 公尺）遠、比攝影機的最遠距離（場景檔 far = 1000）近 */
const DOME_RADIUS = 900;
/** 地平線的顏色：和場景檔的霧（fog color）一樣，遠處的沙丘才接得起來 */
const HORIZON = new Color('#182442');
/** 地平線上方一點：原本的背景色 */
const LOW_SKY = new Color('#1f2e5b');
/** 頭頂：最深的藍黑色 */
const ZENITH = new Color('#04081a');
/** 銀河的顏色（偏冷的白） */
const MILKY_WAY = new Color('#8fa3d8');
/** 銀河的方向：光帶是和這個方向垂直的大圓 */
// （斜斜跨過一開始的鏡頭上方的天空）
const MILKY_WAY_AXIS = new Vector3(-0.24, -0.78, 0.58).normalize();

const u = {
  enabled: uniform(1),
  brightness: uniform(1),
  density: uniform(1),
  twinkle: uniform(1),
  milkyWay: uniform(1),
  /** 朝向月亮的方向（月亮旁邊沒有星星） */
  toMoon: uniform(new Vector3(0.45, 0.28, 0.85).normalize()),
  /** 流星用的時間（秒；自己累加，和產生流星的程式用同一個時鐘） */
  time: uniform(0),
  /** 每顆流星：起點方向 + 開始時間（w），終點方向 + 持續秒數（w）；持續 0 = 沒有 */
  meteorFrom: Array.from({ length: 6 }, () => uniform(new Vector4(0, 1, 0, -100))),
  meteorTo: Array.from({ length: 6 }, () => uniform(new Vector4(0, 1, 0, 0))),
};

/** 同時最多幾顆流星 */
const MAX_METEORS = 6;
/** 平均幾秒出現一顆（meteors = 1 時） */
const METEOR_INTERVAL = 1.2;

/**
 * 一顆流星的亮度：天空中從 from 劃向 to 的一道光，頭在目前的位置、尾巴拖在後面
 * @returns 顏色（vec3，已經乘上亮度）
 */
function meteor(dir: ShaderNode, from: ShaderNode, to: ShaderNode): ShaderNode {
  const t = u.time.sub(from.w).div(max(to.w, 0.001));
  const alive = tsl.step(0, t).mul(tsl.step(t, 1)).mul(tsl.step(0.001, to.w));
  const tc = tsl.clamp(t, 0, 1);
  // 頭的位置與尾巴：沿著起點到終點的弧線（方向內插再正規化）
  const head = normalize(mix(from.xyz, to.xyz, tc));
  const tail = normalize(mix(from.xyz, to.xyz, max(tc.sub(0.35), 0)));
  // 到線段的距離（方向都是單位向量，小角度時距離 ≈ 角度）
  const ab = head.sub(tail);
  const along = tsl.clamp(tsl.dot(dir.sub(tail), ab).div(max(tsl.dot(ab, ab), 1e-8)), 0, 1);
  const dist = length(dir.sub(tail).sub(ab.mul(along)));
  // 頭比較粗、比較亮，尾巴越來越細、越淡
  // 很細（約 1 個像素寬）：頭的地方稍微粗一點
  const width = along.mul(0.00035).add(0.0002);
  const line = exp(dist.div(width).mul(dist.div(width)).negate());
  // 開始時亮起、最後淡出（燒完了）
  const life = smoothstep(0, 0.12, t).mul(float(1).sub(smoothstep(0.7, 1, t)));
  const color = mix(vec3(0.55, 0.8, 1), vec3(1, 0.96, 0.86), along);
  return color.mul(line.mul(along.mul(along)).mul(life).mul(alive).mul(10));
}

/**
 * 一層星星：方向 × scale 切成格子，每格有 chance 的機率有一顆星
 * @returns 亮度（float）與顏色（vec3）
 */
function starLayer(
  fn: { hash13: (p: ShaderNode) => ShaderNode },
  dir: ShaderNode,
  time: ShaderNode,
  scale: number,
  chance: ShaderNode,
  size: number,
  twinkleAmount: number,
): { light: ShaderNode; color: ShaderNode } {
  const p = dir.mul(scale);
  const cell = floor(p);
  const h = fn.hash13(cell);
  const has = smoothstep(float(1).sub(chance), float(1).sub(chance).add(0.002), h);
  // 星星在格子中間附近（不要貼著格子邊緣，才不會被切掉一半）
  const jitter = vec3(
    fn.hash13(cell.add(vec3(13.7, 2.1, 7.3))),
    fn.hash13(cell.add(vec3(3.9, 17.2, 5.5))),
    fn.hash13(cell.add(vec3(9.4, 6.6, 19.8))),
  )
    .mul(0.4)
    .add(0.3);
  const d = length(p.sub(cell.add(jitter)));
  // 中間很亮、往外很快變暗（點狀）
  const core = pow(max(float(1).sub(d.div(size)), 0), 3);
  // 亮度有大有小（星等）
  const magnitude = pow(fn.hash13(cell.add(vec3(21.1, 4.4, 1.7))), 3)
    .mul(0.85)
    .add(0.15);
  // 閃爍：每顆星自己的速度、相位
  const speed = fn
    .hash13(cell.add(vec3(1.3, 8.8, 14.2)))
    .mul(3)
    .add(1.5);
  const tw = sin(time.mul(speed).add(h.mul(80)))
    .mul(0.5)
    .add(0.5);
  const twinkle = float(1).sub(tw.mul(twinkleAmount).mul(u.twinkle));
  // 顏色：偏橘紅到偏藍白
  const temp = fn.hash13(cell.add(vec3(5.2, 12.9, 3.1)));
  const color = mix(vec3(1, 0.78, 0.6), vec3(0.75, 0.85, 1), temp);
  return { light: has.mul(core).mul(magnitude).mul(twinkle), color };
}

const library = new ShaderLibrary().define({
  name: 'starry-sky',
  base: 'basic',
  options: { side: 'back', fog: false, depthWrite: false },
  output: (c) => {
    const fn = c.fn;
    const dir = normalize(c.worldPosition.sub(c.cameraPosition));
    const up = max(dir.y, 0);

    // 夜空的漸層：地平線（霧的顏色）→ 原本的背景色 → 頭頂的深藍黑
    const horizon = vec3(HORIZON.r, HORIZON.g, HORIZON.b);
    const low = vec3(LOW_SKY.r, LOW_SKY.g, LOW_SKY.b);
    const zenith = vec3(ZENITH.r, ZENITH.g, ZENITH.b);
    let sky: ShaderNode = mix(horizon, low, smoothstep(0, 0.08, up));
    sky = mix(sky, zenith, smoothstep(0.08, 0.75, up));

    // 銀河：和軸垂直的大圓附近，用碎形雜訊做出雲狀的明暗與暗的塵埃帶
    const axis = vec3(MILKY_WAY_AXIS.x, MILKY_WAY_AXIS.y, MILKY_WAY_AXIS.z);
    const b = tsl.dot(dir, axis);
    const band = exp(b.div(0.17).mul(b.div(0.17)).negate());
    const cloud = fn.fbm3(dir.mul(4.5), 4);
    const dust = smoothstep(0.45, 0.7, fn.fbm3(dir.mul(11).add(vec3(3.1, 7.7, 1.9)), 3));
    const milky = band
      .mul(max(cloud.mul(1.4).sub(0.25), 0))
      .mul(float(1).sub(dust.mul(0.7)))
      .mul(u.milkyWay);

    // 看得到星星的程度：地平線附近被大氣擋住、月亮旁邊被月光蓋過
    const nearMoon = smoothstep(0.93, 0.995, tsl.dot(dir, u.toMoon));
    const visible = smoothstep(0.02, 0.25, up).mul(float(1).sub(nearMoon)).mul(u.enabled);

    // 兩層星星：暗星多（銀河裡更多）、亮星少
    const faint = starLayer(fn, dir, c.time, 260, band.mul(0.08).add(0.1).mul(u.density), 0.38, 0.25);
    const bright = starLayer(fn, dir, c.time.add(17), 90, float(0.035).mul(u.density), 0.32, 0.55);
    const stars = faint.color
      .mul(faint.light.mul(1.4))
      .add(bright.color.mul(bright.light.mul(3.2)))
      .mul(u.brightness);

    // 流星（只在地平線以上；月亮旁邊也看得到，比星星亮多了）
    let meteors: ShaderNode = vec3(0, 0, 0);
    for (let i = 0; i < MAX_METEORS; i++) meteors = meteors.add(meteor(dir, u.meteorFrom[i], u.meteorTo[i]));
    const rgb = sky
      .add(vec3(MILKY_WAY.r, MILKY_WAY.g, MILKY_WAY.b).mul(milky.mul(0.7).mul(visible)))
      .add(stars.mul(visible))
      .add(meteors.mul(smoothstep(0.0, 0.08, up)).mul(u.enabled));
    return vec4(rgb, 1);
  },
});

/** 穹頂跟著哪一台攝影機 */
const SkyDome = define.component('SkyDome', () => ({ camera: null as Entity | null }));

/**
 * 建立星空
 * @param world ECS 世界
 * @param camera 攝影機（穹頂跟著它移動）
 * @param moon 月亮（月亮旁邊沒有星星）；沒有時用預設的方向
 */
export function spawnStars(world: World, camera: Entity | null, moon: Entity | null): Entity {
  const dome = spawn.mesh(world, {
    name: '星空',
    geometry: { sphere: [DOME_RADIUS, 64, 32] },
    material: library.createMaterial('starry-sky'),
  });
  world.add(dome, SkyDome, { camera });
  const moonPos = moon === null ? undefined : world.get(moon, Transform)?.position;
  if (moonPos) u.toMoon.value.copy(moonPos).normalize();
  return dome;
}

// ───────── 流星 ─────────

let nextMeteor = 2;
let meteorSlot = 0;
const _fwd = new Vector3();
const _from = new Vector3();
const _side = new Vector3();
const _down = new Vector3();
const _dir = new Vector3();

/** 鏡頭的垂直視角的一半（場景檔的攝影機 fov = 55°） */
const HALF_FOV = (55 / 2) * (Math.PI / 180);

/**
 * 放一顆流星：起點在畫面看得到的那一片天空裡（鏡頭前方左右 40°、畫面上緣以下），
 * 往斜下方劃過 7～17°，持續 0.5～1.3 秒
 */
function launchMeteor(cam: TransformData | undefined): void {
  // 鏡頭看的方向（-Z 是前方）：水平角度與仰角
  _fwd.set(0, 0, -1);
  if (cam) _fwd.applyQuaternion(cam.rotation);
  const yaw = Math.atan2(_fwd.x, _fwd.z) + (Math.random() - 0.5) * ((80 * Math.PI) / 180);
  const pitch = Math.asin(Math.max(-1, Math.min(1, _fwd.y)));
  // 畫面裡看得到的天空：地平線上方一點（低處被沙丘擋住、星星也淡）到畫面上緣
  const deg = Math.PI / 180;
  let lo = Math.max(5 * deg, pitch - HALF_FOV);
  let hi = pitch + HALF_FOV - 2 * deg;
  if (hi < lo + 4 * deg) {
    // 鏡頭往下看、幾乎看不到天空：還是放在低空（轉上來時看得到）
    lo = 8 * deg;
    hi = 35 * deg;
  }
  // 偏上半部開始（流星往下劃，才有空間）
  const elevation = lo + (hi - lo) * (0.35 + Math.random() * 0.65);
  _from.set(Math.sin(yaw) * Math.cos(elevation), Math.sin(elevation), Math.cos(yaw) * Math.cos(elevation));
  // 前進方向：在天球的切平面上，往下偏（流星大多是斜斜往下落）
  _side.set(0, 1, 0).cross(_from).normalize();
  _down
    .copy(_from)
    .multiplyScalar(_from.y)
    .sub(new Vector3(0, 1, 0))
    .normalize(); // 切平面上往下的方向
  const sideways = (Math.random() < 0.5 ? -1 : 1) * (0.4 + Math.random() * 0.8);
  _dir.copy(_down).addScaledVector(_side, sideways).normalize();
  const length = (7 + Math.random() * 10) * (Math.PI / 180);
  const to = _from.clone().multiplyScalar(Math.cos(length)).addScaledVector(_dir, Math.sin(length)).normalize();
  const i = meteorSlot++ % MAX_METEORS;
  u.meteorFrom[i].value.set(_from.x, _from.y, _from.z, u.time.value);
  u.meteorTo[i].value.set(to.x, to.y, to.z, 0.5 + Math.random() * 0.8);
}

// 每幀：穹頂移到攝影機的位置（在攝影機繞轉控制之後），設定寫進 uniform
ecs.each(
  'sky-dome',
  [Transform, SkyDome],
  (_e, t, d, time) => {
    const cam = d.camera === null ? undefined : ecs.world.get(d.camera, Transform);
    if (cam) t.position.copy(cam.position);
    u.time.value += time.delta;
    if (starSettings.enabled && starSettings.meteors > 0) {
      nextMeteor -= time.delta * starSettings.meteors;
      if (nextMeteor <= 0) {
        launchMeteor(cam);
        // 間隔不規則：有時連著兩顆，有時等很久
        nextMeteor = -Math.log(1 - Math.random()) * METEOR_INTERVAL;
      }
    }
    const s = starSettings;
    u.enabled.value = s.enabled ? 1 : 0;
    u.brightness.value = s.brightness;
    u.density.value = s.density;
    u.twinkle.value = s.twinkle;
    u.milkyWay.value = s.milkyWay;
  },
  { phase: 'lateUpdate', priority: 1000 },
);
