/**
 * 表面的光影細節：在烘焙好的光影（Blender 的光照貼圖 × AO）上面，再加上即時算的細節（TSL 節點）。
 *
 * 沙漠、船身、船帆都是基本材質 + 烘焙貼圖：光影已經烘焙好，不受場景燈光影響，所以近看是平的。
 * 這裡不改烘焙的結果，只在最後的顏色上疊加（材質的 output）：
 *
 * - 沙地：被風吹出的波紋與細沙顆粒（程式產生的凹凸），依烘焙時的太陽方向算出明暗；
 *   照得到光的地方，有零星的沙粒反光閃爍（換角度時會跟著閃）；斜看遠處時帶一點夜空的冷色反光
 * - 船身：木紋與木板的接縫、微弱的光澤
 * - 船帆：背對月亮時，月光從布料透過來（越薄、越正對月亮越亮）
 * - 全部：月光從月亮的方向補一點冷色的光；幽靈發出的青白色光照亮附近的沙地與船身
 * - 即時陰影：幽靈擋住太陽時投下的影子（場景檔「太陽」的陰影貼圖），落在沙地、船身、船帆上。
 *   基本材質不計算直接光，燈光的陰影不會自己套上去，所以在這裡直接讀陰影貼圖（three.js 的 shadow 節點）；
 *   只壓暗烘焙時照得到太陽的地方：烘焙的陰影裡本來就沒有太陽，不會暗兩次
 *
 * 「照得到光」用烘焙顏色的亮度判斷（陰影裡的沙比較暗）：陰影裡不會有反光、凹凸的明暗也比較淡，
 * 和烘焙的陰影一致。疊加的部分自己乘上霧（和場景檔的霧一樣是線性霧），遠處不會突兀。
 *
 * 使用：
 *   surfaceMaterial('sand', 舊的基本材質)   → 換成有細節的材質
 *   surfaceOutput('sails')                  → 給已經有自訂頂點動畫的船帆材質（sails.ts）
 *   setSurfaceLights(太陽照射的方向, 月亮位置, 太陽的實體)、updateGhostLights(幽靈位置) 每次場景建好、每幀更新
 *   trackShadowReceiver(材質)               → 其他用 surfaceOutput 的材質（船帆），太陽換了的時候一起重建
 * surfaceSettings 可以在執行中調整（後製面板的「材質與光影」區塊就是改它）。
 */
import type { Entity } from '@engine/ecs';
import { Color, Vector3, Vector4 } from '@engine/math';
import type { MeshBasicMaterial } from '@engine/render';
import { type CustomMaterial, type ShaderContext, type ShaderNode, ShaderLibrary, tsl } from '@engine/shaders';
import { ecs, render } from './engine';

const {
  abs,
  clamp,
  cos,
  dot,
  float,
  floor,
  fract,
  length,
  max,
  mix,
  normalize,
  pow,
  sin,
  smoothstep,
  uniform,
  vec3,
  vec4,
} = tsl;

/** 表面細節的整體設定（修改後下一幀生效；0 = 關閉那一項） */
export const surfaceSettings = {
  /** 凹凸：沙的波紋、木紋的明暗強度 */
  relief: 1,
  /** 沙粒反光：閃爍的強度 */
  sparkle: 1,
  /** 光澤：沙與木頭表面的反光強度 */
  specular: 1,
  /** 月光：從月亮方向補的冷色光 */
  moonlight: 1,
  /** 幽靈的光：照亮附近地面、船身的強度 */
  ghostLight: 1,
  /** 船帆透光：背對月亮時月光透過布料的強度 */
  sailGlow: 1,
  /** 即時陰影：幽靈的影子有多深（1 = 和烘焙的陰影差不多深） */
  shadows: 1,
};
/** 預設值（「還原」用） */
export const SURFACE_DEFAULTS = { ...surfaceSettings };

/** 幽靈最多幾隻（著色器裡的光源數量是固定的） */
export const MAX_GHOST_LIGHTS = 6;
/** 幽靈光的顏色（和幽靈身體一樣的青白色） */
const GHOST_LIGHT_COLOR = new Color('#9fd8ff');
/** 幽靈光照得到的範圍（公尺：超過這個距離就照不到；幽靈飛在 11～20 公尺高，低飛時地上才有一圈光） */
const GHOST_LIGHT_RANGE = 20;
/** 即時陰影最暗的地方剩下多少（擋住太陽後只剩天空的光；烘焙的陰影大約是這個亮度） */
const SHADOW_FLOOR = 0.35;
/**
 * 陰影貼圖的設定（場景檔「太陽」的 castShadow、shadowMapSize、shadowArea 之外的部分）
 * - bias、normalBias：消除表面的條紋（shadow acne），又不讓影子和物體分開（peter panning）。
 *   陰影範圍 130 公尺、2048 像素，一格約 6 公分：normalBias 取一格左右
 * - radius：邊緣柔和的程度（取樣半徑，單位是陰影貼圖的格子）
 */
const SHADOW_BIAS = -0.0005;
const SHADOW_NORMAL_BIAS = 0.06;
const SHADOW_RADIUS = 4;
/** 霧（和場景檔 main.xml 的 fog 一樣）：疊加的部分自己套霧 */
const FOG_NEAR = 60;
const FOG_FAR = 260;
/** 風向（水平，和 dust.ts 一樣）：沙的波紋和風向垂直 */
const WIND = new Vector3(1, 0, 0.35).normalize();
/** 船身的方向（船頭朝 +X，模型轉了約 28°）：木紋沿著船身 */
const SHIP_DIR = new Vector3(Math.cos((28 * Math.PI) / 180), 0, -Math.sin((28 * Math.PI) / 180));

// ───────── 共用的 uniform（所有材質同一份，每幀更新） ─────────

const u = {
  /** 朝向太陽的方向（烘焙時的光；照射方向的反方向） */
  toSun: uniform(new Vector3(-0.4, 0.8, -0.4).normalize()),
  /** 太陽光的顏色 */
  sunColor: uniform(new Color('#fff1d6')),
  /** 月亮的位置 */
  moonPos: uniform(new Vector3(195, 120, 333)),
  /** 月光的顏色 */
  moonColor: uniform(new Color('#9fb6ff')),
  /** 月光透過船帆的顏色（布料把光染成暖一點的白） */
  sailLight: uniform(new Color('#e8e2d0')),
  /** 夜空反光的顏色 */
  skyColor: uniform(new Color('#2b3f80')),
  relief: uniform(1),
  sparkle: uniform(1),
  specular: uniform(1),
  moonlight: uniform(1),
  ghostLight: uniform(1),
  sailGlow: uniform(1),
  shadows: uniform(1),
  time: uniform(0),
  ghostColor: uniform(GHOST_LIGHT_COLOR),
  /** 每隻幽靈：xyz = 位置，w = 亮度（0 = 沒有） */
  ghosts: Array.from({ length: MAX_GHOST_LIGHTS }, () => uniform(new Vector4(0, -1000, 0, 0))),
};

/**
 * 設定光的方向：烘焙時太陽的照射方向（場景檔「太陽」的 -Z）、月亮的位置、投射即時陰影的太陽
 * @param sunDir 太陽光照射的方向（單位向量，從太陽往地面）
 * @param moonPosition 月亮的世界座標
 * @param sun 場景檔的「太陽」（平行光；castShadow 開著才有即時陰影）
 */
export function setSurfaceLights(sunDir: Vector3, moonPosition: Vector3 | null, sun: Entity | null = null): void {
  u.toSun.value.copy(sunDir).negate().normalize();
  if (moonPosition) u.moonPos.value.copy(moonPosition);
  sunEntity = sun;
}

// ───────── 即時陰影：讀太陽的陰影貼圖 ─────────

/** 平行光（只用到陰影的部分） */
interface ShadowLight {
  id: number;
  isDirectionalLight?: boolean;
  castShadow: boolean;
  shadow: { bias: number; normalBias: number; radius: number };
}
let sunEntity: Entity | null = null;
let sunLight: ShadowLight | null = null;
/** 太陽的陰影（1 = 照得到、0 = 被擋住）；所有材質共用一個：陰影貼圖每幀只畫一次 */
let sunShadowNode: ShaderNode | null = null;
/** 用到陰影的材質：太陽換了（場景重新載入）時要重建著色器 */
const receivers = new Set<ShadowReceiver>();
/** 材質（只用到重建著色器的部分） */
interface ShadowReceiver {
  needsUpdate: boolean;
  customProgramCacheKey(): string;
}

/**
 * 登記用 surfaceOutput 的材質（surfaceMaterial 建立的會自動登記）：太陽換了的時候一起重建
 * @param material 材質
 */
export function trackShadowReceiver(material: ShadowReceiver): void {
  if (receivers.has(material)) return;
  receivers.add(material);
  // three.js 判斷要不要重新編譯著色器時看的是快取鍵（不看 version）：鍵裡帶著目前的太陽，
  // 太陽換了（第一次找到、場景重新載入）才會重新建立著色器、接上新的陰影
  const base = material.customProgramCacheKey.bind(material);
  material.customProgramCacheKey = () => `${base()}|sun-shadow:${sunLight?.id ?? 'none'}`;
}

/** 這一點照得到太陽嗎（建立著色器時才決定用哪個陰影；還沒有太陽時永遠照得到） */
const sunVisibility = () => tsl.Fn(() => sunShadowNode ?? float(1))();

// 每幀找場景的「太陽」（燈光物件在場景建好後的第一幀才有；場景重新載入會換一個）
ecs.addSystem({
  name: 'surface-shadow',
  run: () => {
    const obj = sunEntity === null ? undefined : (render.getObject(sunEntity, 'light') as unknown as ShadowLight);
    const light = obj?.isDirectionalLight && obj.castShadow ? obj : null;
    if (light === sunLight) return;
    sunLight = light;
    sunShadowNode = null;
    if (light) {
      light.shadow.bias = SHADOW_BIAS;
      light.shadow.normalBias = SHADOW_NORMAL_BIAS;
      light.shadow.radius = SHADOW_RADIUS;
      sunShadowNode = tsl.shadow(light);
    }
    for (const m of receivers) m.needsUpdate = true;
  },
});

/**
 * 更新幽靈的光（每幀）：位置與亮度
 * @param ghosts 每隻幽靈的位置（最多 MAX_GHOST_LIGHTS 隻，其餘關掉）
 */
export function updateGhostLights(ghosts: readonly Vector3[]): void {
  u.ghosts.forEach((g, i) => {
    const p = ghosts[i];
    if (p) g.value.set(p.x, p.y, p.z, 1);
    else g.value.set(0, -1000, 0, 0);
  });
}

// ───────── 著色器的小工具 ─────────

/** 亮度（相對亮度，線性空間） */
const luminance = (c: ShaderNode) => dot(c, vec3(0.2126, 0.7152, 0.0722));

/** 遠處淡出（避免細節在遠處變成閃爍的雜訊）：near 之內完整、far 之外沒有 */
const fadeOut = (dist: ShaderNode, near: number, far: number) => float(1).sub(smoothstep(near, far, dist));

/** 線性霧：疊加的部分乘上它（1 = 沒有霧） */
const fogKeep = (dist: ShaderNode) => float(1).sub(smoothstep(FOG_NEAR, FOG_FAR, dist));

/** 幽靈的光：所有幽靈照到這一點的光（vec3，乘上表面的顏色） */
function ghostLighting(p: ShaderNode, n: ShaderNode): ShaderNode {
  let total: ShaderNode = vec3(0, 0, 0);
  for (const g of u.ghosts) {
    const d = g.xyz.sub(p);
    const dist = length(d);
    // 在 GHOST_LIGHT_RANGE 之內柔和地衰減，超過就完全沒有（不會把整片沙漠照亮）
    const fall = float(1).sub(smoothstep(0, GHOST_LIGHT_RANGE, dist));
    const att = g.w.mul(fall.mul(fall));
    const facing = max(dot(n, d.div(max(dist, 0.001))), 0)
      .mul(0.8)
      .add(0.2);
    total = total.add(att.mul(facing));
  }
  return u.ghostColor.mul(total).mul(u.ghostLight);
}

/**
 * 用凹凸的斜率偏轉法線：只加上和表面平行的部分（垂直的部分可能剛好抵消法線，變成長度 0、正規化後是 NaN）
 */
function perturb(n: ShaderNode, slope: ShaderNode): ShaderNode {
  return normalize(n.add(slope.sub(n.mul(dot(n, slope)))));
}

/** 高光（Blinn-Phong，能量大致守恆：越尖的高光越亮） */
function specularTerm(n: ShaderNode, toLight: ShaderNode, v: ShaderNode, shininess: number): ShaderNode {
  // 加一點點往上的量：光線和視線剛好相反時，長度 0 的向量正規化會變成 NaN
  const hv = normalize(toLight.add(v).add(vec3(0, 1e-4, 0)));
  return pow(max(dot(n, hv), 0), shininess).mul((shininess + 8) / (8 * Math.PI));
}

// ───────── 各種表面 ─────────

export type SurfaceKind = 'sand' | 'hull' | 'sails';

/** 表面的反射率（估計值，幽靈光、月光照到時用；烘焙的顏色已經包含光，不能直接當反射率） */
const ALBEDO: Record<SurfaceKind, Color> = {
  sand: new Color('#d8b583'),
  hull: new Color('#5a4838'),
  sails: new Color('#d6ccb4'),
};

/** 沙地的高度（公尺）與它的水平梯度：被風吹出的波紋 + 細沙顆粒 */
function sandRelief(p: ShaderNode, dist: ShaderNode): { gx: ShaderNode; gz: ShaderNode } {
  const xz = p.xz;
  // 波紋：和風向垂直的一道道沙紋，用低頻雜訊扭曲（不會是完美的直線），間距約 1 公尺
  const along = dot(xz, tsl.vec2(WIND.x, WIND.z));
  const warp = tsl.vec2(xz.x.mul(0.07), xz.y.mul(0.07));
  const bend = tsl.vec2(xz.x.mul(0.21).add(13.1), xz.y.mul(0.21).sub(4.7));
  const phase = along.mul(6).add(fbm(warp).mul(14)).add(fbm(bend).mul(4));
  // 沙紋的剖面不對稱（迎風面緩、背風面陡）：sin + 一點二倍頻
  const k = 6 * 0.03; // 頻率 × 振幅
  const slope = cos(phase)
    .add(cos(phase.mul(2)).mul(0.35))
    .mul(k);
  // 沙紋的強弱也有變化（有些地方被吹平了）
  // 遠處的波紋比像素還細，會變成條紋（摩爾紋）：20 公尺外漸漸淡掉
  const strength = smoothstep(0.25, 0.75, fbm(tsl.vec2(xz.x.mul(0.035).add(7), xz.y.mul(0.035)))).mul(
    fadeOut(dist, 20, 60),
  );
  let gx = slope.mul(WIND.x).mul(strength);
  let gz = slope.mul(WIND.z).mul(strength);
  // 細沙顆粒：高頻雜訊的差分
  const e = 0.02;
  const q = p.mul(22);
  const h0 = noise3(q);
  const grain = fadeOut(dist, 4, 18).mul(0.004 / e);
  gx = gx.add(
    noise3(q.add(vec3(e * 22, 0, 0)))
      .sub(h0)
      .mul(grain),
  );
  gz = gz.add(
    noise3(q.add(vec3(0, 0, e * 22)))
      .sub(h0)
      .mul(grain),
  );
  return { gx, gz };
}

// 著色器共用函式的捷徑（型別寬鬆）
const fbm = (p: ShaderNode) => fns.fbm2(p, 3);
const noise3 = (p: ShaderNode) => fns.noise3(p);
let fns: ShaderContext['fn'];

/** 沙粒反光：把空間切成小格子，少數格子裡有一顆朝向隨機的「鏡面沙粒」，剛好反射到光時閃一下 */
function sparkles(p: ShaderNode, n: ShaderNode, v: ShaderNode, toLight: ShaderNode, dist: ShaderNode): ShaderNode {
  const SCALE = 18; // 每公尺幾格
  const cell = floor(p.mul(SCALE));
  const h = fns.hash13(cell);
  // 約 4% 的格子有反光沙粒；朝向在表面法線附近隨機
  const has = smoothstep(0.955, 0.96, h);
  const jitter = vec3(
    fns.hash13(cell.add(vec3(17.1, 3.3, 9.7))),
    fns.hash13(cell.add(vec3(5.9, 29.4, 1.3))),
    fns.hash13(cell.add(vec3(8.2, 11.6, 23.8))),
  ).sub(0.5);
  const facet = normalize(n.add(jitter.mul(0.9)));
  // 格子裡只有中間一小點會亮（沙粒很小）
  const local = fract(p.mul(SCALE)).sub(0.5);
  const dot2 = float(1).sub(smoothstep(0.12, 0.3, length(local)));
  const glint = pow(max(dot(facet, normalize(toLight.add(v).add(vec3(0, 1e-4, 0)))), 0), 900);
  return has
    .mul(dot2)
    .mul(glint)
    .mul(fadeOut(dist, 6, 40))
    .mul(40);
}

/**
 * 疊加細節後的顏色（材質的 output 用）
 * @param kind 表面種類
 */
export function surfaceOutput(kind: SurfaceKind): (c: ShaderContext, color: ShaderNode) => ShaderNode {
  return (c, color) => {
    fns = c.fn;
    const p = c.worldPosition;
    const ng = normalize(c.worldNormal.add(vec3(0, 1e-5, 0)));
    const v = c.viewDir;
    const dist = length(c.cameraPosition.sub(p));
    const baked = color.rgb;
    const albedo = vec3(ALBEDO[kind].r, ALBEDO[kind].g, ALBEDO[kind].b);
    const toMoon = normalize(u.moonPos.sub(p));
    const near = fadeOut(dist, 25, 110);

    // 細節法線（只在近處，遠處的細節小於像素會閃爍）
    let n: ShaderNode = ng;
    let tint: ShaderNode = float(1);
    if (kind === 'sand') {
      const g = sandRelief(p, dist);
      n = perturb(ng, vec3(g.gx, 0, g.gz).mul(u.relief).negate());
    } else if (kind === 'hull') {
      // 木紋：沿著船身方向拉長的雜訊；木板接縫：每 0.3 公尺一條暗線
      const along = dot(p.xz, tsl.vec2(SHIP_DIR.x, SHIP_DIR.z));
      const grainCoord = vec3(along.mul(0.6), p.y.mul(18), along.mul(0.05).add(p.y.mul(3)));
      const grain = fns.fbm3(grainCoord, 3);
      // 到最近一條接縫的距離（0～0.5），接縫附近變暗
      const toSeam = float(0.5).sub(abs(fract(p.y.mul(3.3)).sub(0.5)));
      const seam = smoothstep(0.0, 0.04, toSeam);
      tint = mix(
        float(1),
        grain
          .mul(0.45)
          .add(0.78)
          .mul(mix(float(0.72), float(1), seam)),
        u.relief.mul(near),
      );
      const e = 0.01;
      const gy = fns
        .fbm3(grainCoord.add(vec3(0, e * 18, 0)), 3)
        .sub(grain)
        .mul(0.08 / e);
      n = perturb(ng, vec3(0, gy.mul(u.relief).mul(near), 0));
    } else {
      // 船帆：布料的經緯紋路（很細，只影響明暗一點點）
      const weave = sin(p.y.mul(90))
        .mul(sin(p.x.add(p.z).mul(90)))
        .mul(0.06);
      tint = float(1).add(weave.mul(u.relief).mul(fadeOut(dist, 5, 25)));
    }

    // 照得到太陽嗎：烘焙顏色的亮度相對於反射率（陰影裡暗）
    const lit = smoothstep(0.08, 0.3, luminance(baked).div(max(luminance(albedo), 0.01)));
    // 凹凸的明暗：細節法線對太陽的角度，相對於原本表面的角度
    const ndl = max(dot(n, u.toSun), 0);
    const ndlFlat = max(dot(ng, u.toSun), 0.25);
    const relief = clamp(ndl.div(ndlFlat), 0.45, 1.7);
    // 陰影裡也有一點（天空光從上方來）
    const sky = clamp(n.y.div(max(ng.y, 0.3)), 0.75, 1.15);
    let rgb: ShaderNode = baked.mul(tint).mul(mix(sky, relief, lit));

    // 即時陰影：被幽靈擋住太陽的地方（只在烘焙時照得到太陽的地方壓暗）
    const sunVis = mix(float(1), float(sunVisibility()), u.shadows);
    const shadowed = float(1).sub(sunVis).mul(lit);
    rgb = rgb.mul(mix(float(1), float(SHADOW_FLOOR), shadowed));
    // 照得到太陽的程度（光澤、沙粒反光用）
    const sunLit = lit.mul(sunVis);

    // 光澤與沙粒反光（只在照得到光的地方）
    const shininess = kind === 'sand' ? 24 : kind === 'hull' ? 40 : 8;
    const strength = kind === 'sand' ? 0.05 : kind === 'hull' ? 0.04 : 0.015;
    let add: ShaderNode = u.sunColor.mul(
      specularTerm(n, u.toSun, v, shininess).mul(strength).mul(sunLit).mul(u.specular),
    );
    if (kind === 'sand') {
      add = add.add(u.sunColor.mul(sparkles(p, ng, v, u.toSun, dist).mul(sunLit).mul(u.sparkle)));
      // 月光下的沙粒也會閃（冷色、弱一點；月光從另一個方向來，所以陰影裡也看得到）
      add = add.add(
        u.moonColor.mul(
          sparkles(p.add(vec3(0.37, 0, 0.71)), ng, v, toMoon, dist)
            .mul(0.35)
            .mul(u.sparkle),
        ),
      );
      // 斜看時的夜空反光（菲涅耳）：遠處的沙帶一點藍
      add = add.add(u.skyColor.mul(fns.fresnel(v, ng, 5).mul(0.35)));
    }

    // 月光：從月亮的方向補一點冷色的光
    const moonDiffuse = max(dot(n, toMoon), 0);
    add = add.add(albedo.mul(u.moonColor).mul(moonDiffuse.mul(0.06).mul(u.moonlight)));

    // 船帆透光：從背面看向月亮（月亮在帆的後面），月光透過布料
    if (kind === 'sails') {
      const back = pow(max(dot(v.negate(), toMoon), 0), 6);
      const thin = fns.noise3(p.mul(1.7)).mul(0.5).add(0.5);
      add = add.add(albedo.mul(u.sailLight).mul(back.mul(thin).mul(0.3).mul(u.sailGlow)));
    }

    // 幽靈的光
    add = add.add(albedo.mul(ghostLighting(p, n)).mul(0.8));

    rgb = rgb.add(add.mul(fogKeep(dist)));
    return vec4(rgb, color.a);
  };
}

// ───────── 材質 ─────────

const library = new ShaderLibrary();
for (const kind of ['sand', 'hull', 'sails'] as const)
  library.define({ name: `surface-${kind}`, base: 'basic', output: surfaceOutput(kind) });

/**
 * 換成有細節的材質（同樣的烘焙底色、光照貼圖、AO）
 * @param kind 表面種類
 * @param old 原本的基本材質（會被釋放）
 */
export function surfaceMaterial(kind: SurfaceKind, old: MeshBasicMaterial): CustomMaterial {
  const material = library.createMaterial(
    `surface-${kind}`,
    {},
    {
      name: old.name,
      map: old.map,
      lightMap: old.lightMap,
      lightMapIntensity: old.lightMapIntensity,
      aoMap: old.aoMap,
      aoMapIntensity: old.aoMapIntensity,
      side: old.side,
    },
  );
  old.dispose();
  trackShadowReceiver(material);
  return material;
}

// 每幀把設定寫進 uniform
ecs.addSystem({
  name: 'surface-settings',
  run: (_w, time) => {
    const s = surfaceSettings;
    u.relief.value = s.relief;
    u.sparkle.value = s.sparkle;
    u.specular.value = s.specular;
    u.moonlight.value = s.moonlight;
    u.ghostLight.value = s.ghostLight;
    u.sailGlow.value = s.sailGlow;
    u.shadows.value = s.shadows;
    u.time.value += time.delta;
  },
});
