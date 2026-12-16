/**
 * 粒子編輯器的資料：編輯中的特效（EffectModel）與特效檔（src/particles/effectFile.ts）互相轉換，
 * 以及右邊面板的欄位定義、左邊的範本。
 *
 * 編輯時每個欄位都是確定的值（範圍一律是 [最小, 最大]、角度用度、顏色 '#rrggbb'），比較好做滑桿與復原；
 * 存檔時經過 writeParticleEmitter（場景檔同一套規則）轉成檔案寫法，和預設值一樣的欄位會省略。
 */
import { Color } from 'three';
import {
  type EmitterShape,
  ParticleEmitter,
  type ParticleEffect,
  type ParticleEmitterData,
  type ParticleFrameMode,
  type ParticleFramesSpec,
  type Range,
} from '../../particles';
import {
  PARTICLE_EFFECT_FORMAT,
  PARTICLE_EFFECT_VERSION,
  readParticleEmitter,
  writeParticleEmitter,
} from '../../particles/effectFile';

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];

/** 編輯中的一個發射器 */
export interface EmitterModel {
  name: string;
  enabled: boolean;
  /** 相對特效原點的位置 */
  offset: Vec3;
  /** 開始時一次噴出的數量（爆炸、撞擊） */
  burst: number;
  /** 貼圖：'builtin:名稱'、public 裡圖片的路徑；空字串是柔和圓點（預設） */
  texture: string;
  /** 影格：圖集的動畫（{ anim }）或 texture 是排好格子的圖（{ cols, rows, count }）；null 是單張圖 */
  frames: ParticleFramesSpec | null;
  /** 影格怎麼換：life 一生播完一次、fps 照每秒格數重複、random 每顆隨機一格 */
  frameMode: ParticleFrameMode;
  frameFps: number;
  frameRandomStart: boolean;

  maxParticles: number;
  rate: number;
  /** true：不停發射（duration 不用） */
  infinite: boolean;
  duration: number;
  loop: boolean;

  lifetime: Vec2;
  speed: Vec2;
  direction: Vec3;
  /** 擴散角（度） */
  spread: number;

  shape: EmitterShape;
  radius: number;
  halfExtents: Vec3;

  acceleration: Vec3;
  drag: number;

  size: Vec2;
  sizeEnd: number;
  /** 起始旋轉（度） */
  rotation: Vec2;
  /** 旋轉速度（度／秒） */
  angularVelocity: Vec2;
  stretch: number;

  color: string;
  colorEnd: string;
  opacity: number;
  opacityEnd: number;
  fadeIn: number;
  intensity: number;
  blending: 'additive' | 'normal';
  space: 'world' | 'local';
}

/** 編輯中的特效 */
export interface EffectModel {
  emitters: EmitterModel[];
}

/** 一個特效最多幾個發射器 */
export const MAX_EMITTERS = 8;

const DEG = 180 / Math.PI;
const hex = (c: ParticleEmitterData['color']) => `#${new Color(c).getHexString()}`;
const range = (r: Range, k = 1): Vec2 => (typeof r === 'number' ? [r * k, r * k] : [r[0] * k, r[1] * k]);
const vec = (v: { x: number; y: number; z: number }): Vec3 => [v.x, v.y, v.z];
/** 弧度換成度：取到小數 2 位（0.25 弧度 → 14.32°，不要 14.3239…） */
const tidy = (n: number) => Math.round(n * 100) / 100;

/**
 * 引擎的發射器設定 → 編輯用
 * @param data 發射器設定（沒有的欄位用預設值）
 * @param extra 名稱、位置等
 */
export function emitterFromData(
  data: Partial<ParticleEmitterData>,
  extra: Partial<Pick<EmitterModel, 'name' | 'enabled' | 'offset' | 'burst' | 'texture' | 'frames'>> = {},
): EmitterModel {
  const d = { ...ParticleEmitter.create(), ...data };
  return {
    name: extra.name ?? '發射器',
    enabled: extra.enabled ?? true,
    offset: extra.offset ?? [0, 0, 0],
    burst: extra.burst ?? d.burstCount,
    texture: extra.texture ?? '',
    frames: extra.frames ?? null,
    frameMode: d.frameMode,
    frameFps: d.frameFps,
    frameRandomStart: d.frameRandomStart,
    maxParticles: d.maxParticles,
    rate: d.rate,
    infinite: !Number.isFinite(d.duration),
    duration: Number.isFinite(d.duration) ? d.duration : 2,
    loop: d.loop,
    lifetime: range(d.lifetime),
    speed: range(d.speed),
    direction: vec(d.direction),
    spread: tidy(d.spread * DEG),
    shape: d.shape,
    radius: d.radius,
    halfExtents: vec(d.halfExtents),
    acceleration: vec(d.acceleration),
    drag: d.drag,
    size: range(d.size),
    sizeEnd: d.sizeEnd,
    rotation: range(d.rotation, DEG).map(tidy) as Vec2,
    angularVelocity: range(d.angularVelocity, DEG).map(tidy) as Vec2,
    stretch: d.stretch,
    color: hex(d.color),
    colorEnd: hex(d.colorEnd),
    opacity: d.opacity,
    opacityEnd: d.opacityEnd,
    fadeIn: d.fadeIn,
    intensity: d.intensity,
    blending: d.blending,
    space: d.space,
  };
}

/** [a, a] → a；其他 → [最小, 最大] */
const toRange = (v: Vec2, k = 1): Range => {
  const lo = Math.min(v[0], v[1]) * k;
  const hi = Math.max(v[0], v[1]) * k;
  return lo === hi ? lo : [lo, hi];
};

/**
 * 編輯用 → 引擎的發射器設定（不含 burstCount：開始時另外噴發）。
 * 不循環的發射器設成 autoDestroy（遊戲裡跑完自動清掉）。
 * @param m 發射器
 */
export function emitterToData(m: EmitterModel): Partial<ParticleEmitterData> {
  return {
    maxParticles: m.maxParticles,
    rate: m.rate,
    duration: m.infinite ? Infinity : m.duration,
    loop: m.loop,
    lifetime: toRange(m.lifetime),
    speed: toRange(m.speed),
    direction: { x: m.direction[0], y: m.direction[1], z: m.direction[2] },
    spread: m.spread / DEG,
    shape: m.shape,
    radius: m.radius,
    halfExtents: { x: m.halfExtents[0], y: m.halfExtents[1], z: m.halfExtents[2] },
    acceleration: { x: m.acceleration[0], y: m.acceleration[1], z: m.acceleration[2] },
    drag: m.drag,
    size: toRange(m.size),
    sizeEnd: m.sizeEnd,
    rotation: toRange(m.rotation, 1 / DEG),
    angularVelocity: toRange(m.angularVelocity, 1 / DEG),
    stretch: m.stretch,
    color: m.color,
    colorEnd: m.colorEnd,
    opacity: m.opacity,
    opacityEnd: m.opacityEnd,
    fadeIn: m.fadeIn,
    intensity: m.intensity,
    blending: m.blending,
    space: m.space,
    frameMode: m.frameMode,
    frameFps: m.frameFps,
    frameRandomStart: m.frameRandomStart,
    autoDestroy: !m.loop,
  };
}

/**
 * 編輯中的特效 → 特效檔
 * @param model 特效
 */
export function effectToFile(model: EffectModel): ParticleEffect {
  return {
    format: PARTICLE_EFFECT_FORMAT,
    version: PARTICLE_EFFECT_VERSION,
    emitters: model.emitters.map((m) => ({
      name: m.name,
      ...(m.enabled ? {} : { enabled: false }),
      ...(m.offset.some((n) => n !== 0) ? { offset: [...m.offset] as Vec3 } : {}),
      ...(m.burst > 0 ? { burst: Math.round(m.burst) } : {}),
      ...(m.texture ? { texture: m.texture } : {}),
      ...(m.frames ? { frames: { ...m.frames } } : {}),
      emitter: writeParticleEmitter(emitterToData(m)),
    })),
  };
}

/**
 * 特效檔 → 編輯中的特效
 * @param effect 特效檔（parseParticleEffect 檢查過的）
 */
export function effectFromFile(effect: ParticleEffect): EffectModel {
  return {
    emitters: effect.emitters.map((e) => {
      return emitterFromData(readParticleEmitter(e.emitter), {
        name: e.name,
        enabled: e.enabled !== false,
        offset: e.offset ? [...e.offset] : [0, 0, 0],
        burst: e.burst ?? 0,
        texture: e.texture ?? '',
        frames: e.frames ? { ...e.frames } : null,
      });
    }),
  };
}

// ───────── 欄位定義（右邊面板） ─────────

/** 數字欄位 */
export interface NumberField {
  label: string;
  min: number;
  max: number;
  step: number;
  unit?: string;
  /** 滑桿用對數刻度（範圍很大的欄位） */
  log?: boolean;
  hint?: string;
}

type NumberKey = {
  [K in keyof EmitterModel]: EmitterModel[K] extends number ? K : never;
}[keyof EmitterModel];
type RangeKey = { [K in keyof EmitterModel]: EmitterModel[K] extends Vec2 ? K : never }[keyof EmitterModel];
type VecKey = { [K in keyof EmitterModel]: EmitterModel[K] extends Vec3 ? K : never }[keyof EmitterModel];

export const NUMBER_FIELDS: Record<NumberKey, NumberField> = {
  burst: { label: '開始噴發', min: 0, max: 1000, step: 1, unit: '顆', hint: '開始時一次噴出的數量（爆炸、撞擊）' },
  maxParticles: {
    label: '數量上限',
    min: 1,
    max: 5000,
    step: 1,
    log: true,
    hint: '同時存在的粒子上限（太多會影響效能）',
  },
  rate: { label: '每秒發射', min: 0, max: 1000, step: 1, unit: '顆', log: false },
  duration: { label: '持續時間', min: 0, max: 20, step: 0.05, unit: '秒', hint: '發射幾秒後停止（循環時從頭開始）' },
  spread: { label: '擴散角', min: 0, max: 180, step: 1, unit: '°', hint: '0：直線；180：四面八方' },
  radius: { label: '半徑', min: 0, max: 10, step: 0.01 },
  drag: { label: '空氣阻力', min: 0, max: 10, step: 0.05, hint: '每秒減少的速度比例' },
  sizeEnd: { label: '結束大小', min: 0, max: 10, step: 0.05, unit: '倍', hint: '消失前的大小倍率' },
  stretch: { label: '拉長', min: 0, max: 1, step: 0.005, hint: '沿速度方向拉長（火花、雨滴）；0 不拉長' },
  opacity: { label: '起始', min: 0, max: 1, step: 0.01 },
  opacityEnd: { label: '結束', min: 0, max: 1, step: 0.01 },
  fadeIn: { label: '淡入', min: 0, max: 1, step: 0.01, hint: '壽命的前多少比例從透明淡入（煙霧常用）' },
  intensity: { label: '亮度', min: 0, max: 10, step: 0.05, hint: '大於 1 搭配光暈（Bloom）會發光' },
  frameFps: { label: '每秒格數', min: 1, max: 60, step: 1, unit: '格', hint: '影格「照速度重複」時每秒換幾格' },
};

/** 影格怎麼換 */
export const FRAME_MODES: readonly (readonly [ParticleFrameMode, string])[] = [
  ['life', '一生播完一次（爆炸、煙）'],
  ['fps', '照速度重複（火焰、閃爍）'],
  ['random', '每顆隨機一格（碎片、葉子）'],
];

export const RANGE_FIELDS: Record<RangeKey, NumberField> = {
  lifetime: { label: '壽命', min: 0.01, max: 20, step: 0.01, unit: '秒' },
  speed: { label: '速度', min: 0, max: 50, step: 0.05 },
  size: { label: '大小', min: 0, max: 10, step: 0.01, hint: '起始大小（世界單位，1 = 1 公尺）' },
  rotation: { label: '起始角度', min: -360, max: 360, step: 1, unit: '°' },
  angularVelocity: { label: '旋轉速度', min: -720, max: 720, step: 1, unit: '°/s' },
};

export const VEC_FIELDS: Record<VecKey, NumberField> = {
  offset: { label: '位置', min: -20, max: 20, step: 0.05, hint: '相對特效原點的位置' },
  direction: { label: '方向', min: -1, max: 1, step: 0.05, hint: '發射方向（相對發射器）' },
  halfExtents: { label: '半邊長', min: 0, max: 20, step: 0.05 },
  acceleration: { label: '加速度', min: -50, max: 50, step: 0.1, hint: '重力是 y = -9.8；火焰往上可以給正值' },
};

export const SHAPES: readonly (readonly [EmitterShape, string])[] = [
  ['point', '點'],
  ['sphere', '球'],
  ['circle', '圓（水平）'],
  ['box', '方塊'],
];
export const BLENDINGS: readonly (readonly [EmitterModel['blending'], string])[] = [
  ['additive', '疊加發光（火、火花）'],
  ['normal', '一般透明（煙、雪）'],
];
export const SPACES: readonly (readonly [EmitterModel['space'], string])[] = [
  ['world', '世界（移動時拖出軌跡）'],
  ['local', '跟著發射器移動'],
];

// ───────── 範本 ─────────

const em = (name: string, data: Partial<ParticleEmitterData>, burst = 0, offset: Vec3 = [0, 0, 0]) =>
  emitterFromData(data, { name, burst, offset });

/** 範本的設定（貼圖另外在 TEMPLATE_TEXTURES） */
const BASE_TEMPLATES: readonly { id: string; label: string; make: () => EffectModel }[] = [
  {
    id: 'fire',
    label: '火焰',
    make: () => ({
      emitters: [
        em('火焰', {
          rate: 60,
          lifetime: [0.5, 1],
          speed: [0.6, 1.2],
          spread: 0.25,
          shape: 'circle',
          radius: 0.15,
          acceleration: { x: 0, y: 1.5, z: 0 },
          size: [0.25, 0.4],
          sizeEnd: 0.2,
          angularVelocity: [-2, 2],
          color: 0xffd36b,
          colorEnd: 0xff3a10,
          opacity: 0.9,
          intensity: 2.5,
        }),
        em(
          '煙',
          {
            rate: 8,
            lifetime: [1.5, 2.5],
            speed: [0.4, 0.7],
            spread: 0.2,
            shape: 'circle',
            radius: 0.15,
            acceleration: { x: 0.1, y: 0.3, z: 0 },
            drag: 0.3,
            size: [0.3, 0.4],
            sizeEnd: 3,
            rotation: [0, Math.PI * 2],
            angularVelocity: [-0.4, 0.4],
            color: 0x5a5550,
            colorEnd: 0x2a2826,
            opacity: 0.35,
            fadeIn: 0.25,
            blending: 'normal',
          },
          0,
          [0, 0.6, 0],
        ),
      ],
    }),
  },
  {
    id: 'smoke',
    label: '煙霧',
    make: () => ({
      emitters: [
        em('煙霧', {
          rate: 12,
          lifetime: [2, 3.5],
          speed: [0.3, 0.6],
          spread: 0.3,
          shape: 'circle',
          radius: 0.2,
          acceleration: { x: 0.15, y: 0.3, z: 0 },
          drag: 0.3,
          size: [0.3, 0.5],
          sizeEnd: 4,
          rotation: [0, Math.PI * 2],
          angularVelocity: [-0.4, 0.4],
          color: 0x7a7a7a,
          colorEnd: 0x3a3a3a,
          opacity: 0.45,
          fadeIn: 0.15,
          blending: 'normal',
        }),
      ],
    }),
  },
  {
    id: 'sparks',
    label: '火花',
    make: () => ({
      emitters: [
        em('火花', {
          rate: 40,
          lifetime: [0.3, 0.7],
          speed: [3, 7],
          spread: 0.9,
          acceleration: { x: 0, y: -9.8, z: 0 },
          drag: 0.5,
          size: [0.03, 0.06],
          sizeEnd: 0.5,
          stretch: 0.08,
          color: 0xfff1b0,
          colorEnd: 0xff7a1a,
          intensity: 4,
        }),
      ],
    }),
  },
  {
    id: 'explosion',
    label: '爆炸',
    make: () => ({
      emitters: [
        em(
          '閃光',
          {
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: [0.12, 0.2],
            speed: 0,
            size: [1.6, 2],
            sizeEnd: 1.6,
            color: 0xfff4d0,
            colorEnd: 0xffa040,
            intensity: 4,
          },
          3,
        ),
        em(
          '火球',
          {
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: [0.4, 1.1],
            speed: [2, 9],
            spread: Math.PI,
            shape: 'sphere',
            radius: 0.2,
            drag: 2.5,
            size: [0.2, 0.55],
            sizeEnd: 2,
            rotation: [0, Math.PI * 2],
            color: 0xffe08a,
            colorEnd: 0xb3260a,
            intensity: 3,
          },
          120,
        ),
        em(
          '火花',
          {
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: [0.5, 1.2],
            speed: [6, 14],
            spread: Math.PI,
            acceleration: { x: 0, y: -9.8, z: 0 },
            drag: 0.8,
            size: [0.03, 0.06],
            sizeEnd: 0.4,
            stretch: 0.06,
            color: 0xfff1b0,
            colorEnd: 0xff6a10,
            intensity: 5,
          },
          60,
        ),
        em(
          '煙',
          {
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: [1.5, 2.8],
            speed: [0.5, 2],
            spread: Math.PI,
            shape: 'sphere',
            radius: 0.4,
            acceleration: { x: 0, y: 0.6, z: 0 },
            drag: 1.2,
            size: [0.6, 1],
            sizeEnd: 3,
            rotation: [0, Math.PI * 2],
            angularVelocity: [-0.5, 0.5],
            color: 0x4a4540,
            colorEnd: 0x2a2826,
            opacity: 0.5,
            fadeIn: 0.1,
            blending: 'normal',
          },
          25,
        ),
      ],
    }),
  },
  {
    id: 'magic',
    label: '魔法光點',
    make: () => ({
      emitters: [
        em('光點', {
          rate: 30,
          lifetime: [1, 2],
          speed: [0.2, 0.6],
          spread: Math.PI,
          shape: 'sphere',
          radius: 0.6,
          acceleration: { x: 0, y: 0.4, z: 0 },
          drag: 0.5,
          size: [0.05, 0.12],
          sizeEnd: 0,
          color: 0xc9a2ff,
          colorEnd: 0x4f7bff,
          fadeIn: 0.2,
          intensity: 3,
        }),
        em('光環', {
          rate: 40,
          lifetime: [0.6, 1],
          speed: [0.1, 0.2],
          spread: 0.2,
          shape: 'circle',
          radius: 0.7,
          size: [0.08, 0.14],
          sizeEnd: 0.3,
          color: 0xffffff,
          colorEnd: 0xa06bff,
          intensity: 2,
        }),
      ],
    }),
  },
  {
    id: 'heal',
    label: '治療',
    make: () => ({
      emitters: [
        em('上升光點', {
          rate: 25,
          lifetime: [0.8, 1.4],
          speed: [0.8, 1.4],
          spread: 0.1,
          shape: 'circle',
          radius: 0.5,
          size: [0.06, 0.12],
          sizeEnd: 0.2,
          color: 0xb8ffb0,
          colorEnd: 0x2fd46a,
          fadeIn: 0.2,
          intensity: 2.5,
        }),
      ],
    }),
  },
  {
    id: 'fountain',
    label: '噴泉',
    make: () => ({
      emitters: [
        em('水柱', {
          maxParticles: 800,
          rate: 200,
          lifetime: [1.2, 1.6],
          speed: [5.5, 6.5],
          spread: 0.12,
          acceleration: { x: 0, y: -9.8, z: 0 },
          size: [0.06, 0.1],
          sizeEnd: 1.5,
          stretch: 0.03,
          color: 0xd8f2ff,
          colorEnd: 0x5aa8e0,
          opacity: 0.8,
          opacityEnd: 0.2,
          blending: 'normal',
        }),
      ],
    }),
  },
  {
    id: 'snow',
    label: '下雪',
    make: () => ({
      emitters: [
        em(
          '雪',
          {
            maxParticles: 1500,
            rate: 120,
            lifetime: [6, 8],
            speed: [0.6, 1],
            direction: { x: 0, y: -1, z: 0 },
            spread: 0.3,
            shape: 'box',
            halfExtents: { x: 6, y: 0.1, z: 6 },
            size: [0.08, 0.15],
            rotation: [0, Math.PI * 2],
            angularVelocity: [-0.8, 0.8],
            sizeEnd: 1,
            color: 0xffffff,
            colorEnd: 0xe8f0ff,
            opacity: 0.9,
            opacityEnd: 0.6,
            fadeIn: 0.05,
            blending: 'normal',
          },
          0,
          [0, 6, 0],
        ),
      ],
    }),
  },
  {
    id: 'rain',
    label: '下雨',
    make: () => ({
      emitters: [
        em(
          '雨',
          {
            maxParticles: 2000,
            rate: 600,
            lifetime: [0.7, 0.9],
            speed: [9, 11],
            direction: { x: 0.08, y: -1, z: 0 },
            spread: 0.02,
            shape: 'box',
            halfExtents: { x: 6, y: 0.1, z: 6 },
            size: [0.015, 0.025],
            sizeEnd: 1,
            stretch: 0.06,
            color: 0xbcd6ee,
            colorEnd: 0xbcd6ee,
            opacity: 0.55,
            opacityEnd: 0.55,
            blending: 'normal',
          },
          0,
          [0, 8, 0],
        ),
      ],
    }),
  },
  {
    id: 'fireflies',
    label: '螢火蟲',
    make: () => ({
      emitters: [
        em('螢火蟲', {
          rate: 6,
          lifetime: [3, 5],
          speed: [0.1, 0.3],
          spread: Math.PI,
          shape: 'box',
          halfExtents: { x: 3, y: 1, z: 3 },
          drag: 0.2,
          size: [0.05, 0.08],
          sizeEnd: 1,
          color: 0xe6ff7a,
          colorEnd: 0x9cff3a,
          fadeIn: 0.3,
          intensity: 4,
        }),
      ],
    }),
  },
  {
    id: 'dust',
    label: '揚塵',
    make: () => ({
      emitters: [
        em(
          '揚塵',
          {
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: [0.8, 1.4],
            speed: [1, 2.5],
            direction: { x: 0, y: 0.3, z: 0 },
            spread: Math.PI / 2,
            shape: 'circle',
            radius: 0.3,
            acceleration: { x: 0, y: -0.5, z: 0 },
            drag: 2,
            size: [0.25, 0.45],
            sizeEnd: 2.5,
            rotation: [0, Math.PI * 2],
            angularVelocity: [-1, 1],
            color: 0xc9a87a,
            colorEnd: 0x9a7f5c,
            opacity: 0.6,
            fadeIn: 0.05,
            blending: 'normal',
          },
          40,
        ),
      ],
    }),
  },
  {
    id: 'firework',
    label: '煙火',
    make: () => ({
      emitters: [
        em(
          '綻放',
          {
            maxParticles: 800,
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: [1.2, 1.8],
            speed: [4, 6],
            spread: Math.PI,
            shape: 'sphere',
            radius: 0.05,
            acceleration: { x: 0, y: -2.5, z: 0 },
            drag: 1.2,
            size: [0.05, 0.08],
            sizeEnd: 0.3,
            stretch: 0.04,
            color: 0xfff3c4,
            colorEnd: 0xff3d7f,
            intensity: 5,
          },
          220,
          [0, 4, 0],
        ),
        em(
          '閃爍',
          {
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: [1.6, 2.4],
            speed: [2, 4],
            spread: Math.PI,
            acceleration: { x: 0, y: -1.5, z: 0 },
            drag: 1,
            size: [0.03, 0.05],
            color: 0xffffff,
            colorEnd: 0x7ad7ff,
            fadeIn: 0.4,
            intensity: 4,
          },
          80,
          [0, 4, 0],
        ),
      ],
    }),
  },
  {
    id: 'electric',
    label: '電擊',
    make: () => ({
      emitters: [
        em('電弧', {
          rate: 90,
          lifetime: [0.05, 0.15],
          speed: [4, 10],
          spread: Math.PI,
          shape: 'sphere',
          radius: 0.3,
          size: [0.02, 0.04],
          sizeEnd: 0.5,
          stretch: 0.12,
          color: 0xffffff,
          colorEnd: 0x4fb8ff,
          intensity: 6,
        }),
        em('電光', {
          rate: 20,
          lifetime: [0.08, 0.16],
          speed: 0,
          shape: 'sphere',
          radius: 0.2,
          size: [0.4, 0.7],
          sizeEnd: 0.6,
          color: 0xbfe6ff,
          colorEnd: 0x2a6bff,
          opacity: 0.6,
          intensity: 3,
        }),
      ],
    }),
  },
  {
    id: 'splash',
    label: '水花',
    make: () => ({
      emitters: [
        em(
          '水滴',
          {
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: [0.6, 1.1],
            speed: [2.5, 5],
            spread: 0.7,
            shape: 'circle',
            radius: 0.2,
            acceleration: { x: 0, y: -9.8, z: 0 },
            size: [0.05, 0.1],
            sizeEnd: 0.6,
            stretch: 0.04,
            color: 0xe6f6ff,
            colorEnd: 0x6fb6e8,
            opacity: 0.85,
            opacityEnd: 0.3,
            blending: 'normal',
          },
          70,
        ),
        em(
          '水霧',
          {
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: [0.5, 0.9],
            speed: [0.5, 1.2],
            direction: { x: 0, y: 0.3, z: 0 },
            spread: Math.PI / 2,
            shape: 'circle',
            radius: 0.3,
            drag: 2,
            size: [0.25, 0.4],
            sizeEnd: 2,
            color: 0xffffff,
            colorEnd: 0xcfe8f7,
            opacity: 0.35,
            blending: 'normal',
          },
          20,
        ),
      ],
    }),
  },
  {
    id: 'coins',
    label: '金幣噴發',
    make: () => ({
      emitters: [
        em(
          '金幣',
          {
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: [1, 1.4],
            speed: [3.5, 5.5],
            spread: 0.5,
            acceleration: { x: 0, y: -9.8, z: 0 },
            size: [0.12, 0.16],
            sizeEnd: 1,
            rotation: [0, Math.PI * 2],
            angularVelocity: [-8, 8],
            color: 0xffe066,
            colorEnd: 0xffb020,
            opacityEnd: 0.8,
            intensity: 2,
          },
          30,
        ),
        em(
          '閃光',
          {
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: [0.3, 0.6],
            speed: [1, 3],
            spread: Math.PI,
            size: [0.03, 0.06],
            sizeEnd: 0,
            color: 0xffffff,
            colorEnd: 0xffe066,
            intensity: 4,
          },
          25,
        ),
      ],
    }),
  },
  {
    id: 'levelup',
    label: '升級',
    make: () => ({
      emitters: [
        em(
          '光柱',
          {
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: [0.8, 1.3],
            speed: [2, 3.5],
            spread: 0.05,
            shape: 'circle',
            radius: 0.6,
            drag: 1,
            size: [0.08, 0.14],
            sizeEnd: 0.2,
            stretch: 0.05,
            color: 0xfff7cc,
            colorEnd: 0xffb400,
            fadeIn: 0.1,
            intensity: 4,
          },
          120,
        ),
        em(
          '光點',
          {
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: [1, 1.8],
            speed: [0.3, 1],
            spread: Math.PI,
            shape: 'sphere',
            radius: 0.8,
            acceleration: { x: 0, y: 0.8, z: 0 },
            size: [0.04, 0.08],
            sizeEnd: 0,
            color: 0xffffff,
            colorEnd: 0xffd23f,
            fadeIn: 0.2,
            intensity: 3,
          },
          60,
          [0, 1, 0],
        ),
      ],
    }),
  },
  {
    id: 'portal',
    label: '傳送光柱',
    make: () => ({
      emitters: [
        em('光柱', {
          rate: 80,
          lifetime: [1, 1.6],
          speed: [1.2, 2],
          spread: 0.02,
          shape: 'circle',
          radius: 0.7,
          size: [0.05, 0.1],
          sizeEnd: 0.3,
          stretch: 0.05,
          color: 0x9ef0ff,
          colorEnd: 0x3a5bff,
          fadeIn: 0.15,
          intensity: 3,
        }),
        em('地面光', {
          rate: 30,
          lifetime: [0.5, 0.9],
          speed: [0.05, 0.15],
          spread: Math.PI / 2,
          shape: 'circle',
          radius: 0.8,
          size: [0.15, 0.3],
          sizeEnd: 0.4,
          color: 0x6fe3ff,
          colorEnd: 0x4b2bff,
          opacity: 0.6,
          intensity: 2,
        }),
      ],
    }),
  },
  {
    id: 'thruster',
    label: '推進器',
    make: () => ({
      emitters: [
        em(
          '焰心',
          {
            rate: 150,
            lifetime: [0.12, 0.2],
            speed: [5, 7],
            direction: { x: 0, y: -1, z: 0 },
            spread: 0.08,
            size: [0.18, 0.25],
            sizeEnd: 0.2,
            color: 0xffffff,
            colorEnd: 0x3aa0ff,
            intensity: 4,
            space: 'local',
          },
          0,
          [0, 1.5, 0],
        ),
        em(
          '尾煙',
          {
            rate: 25,
            lifetime: [1, 1.8],
            speed: [2, 3],
            direction: { x: 0, y: -1, z: 0 },
            spread: 0.2,
            drag: 1.5,
            size: [0.2, 0.3],
            sizeEnd: 4,
            rotation: [0, Math.PI * 2],
            color: 0x9aa3ad,
            colorEnd: 0x4a4f55,
            opacity: 0.35,
            fadeIn: 0.2,
            blending: 'normal',
          },
          0,
          [0, 1.1, 0],
        ),
      ],
    }),
  },
  {
    id: 'steam',
    label: '蒸汽',
    make: () => ({
      emitters: [
        em('蒸汽', {
          rate: 30,
          lifetime: [1.2, 2],
          speed: [1.2, 2],
          spread: 0.15,
          shape: 'circle',
          radius: 0.1,
          acceleration: { x: 0.3, y: 0.5, z: 0 },
          drag: 0.8,
          size: [0.15, 0.25],
          sizeEnd: 5,
          rotation: [0, Math.PI * 2],
          angularVelocity: [-0.6, 0.6],
          color: 0xffffff,
          colorEnd: 0xdde3ea,
          opacity: 0.4,
          fadeIn: 0.1,
          blending: 'normal',
        }),
      ],
    }),
  },
  {
    id: 'poison',
    label: '毒氣',
    make: () => ({
      emitters: [
        em('毒霧', {
          rate: 14,
          lifetime: [2.5, 4],
          speed: [0.1, 0.3],
          spread: Math.PI / 2,
          shape: 'circle',
          radius: 0.8,
          acceleration: { x: 0, y: 0.1, z: 0 },
          size: [0.6, 1],
          sizeEnd: 2.5,
          rotation: [0, Math.PI * 2],
          angularVelocity: [-0.3, 0.3],
          color: 0x7dd33a,
          colorEnd: 0x3d5a1a,
          opacity: 0.35,
          fadeIn: 0.3,
          blending: 'normal',
        }),
        em('氣泡', {
          rate: 6,
          lifetime: [1, 1.8],
          speed: [0.3, 0.6],
          spread: 0.3,
          shape: 'circle',
          radius: 0.6,
          size: [0.06, 0.12],
          sizeEnd: 1.4,
          color: 0xc6ff6b,
          colorEnd: 0x6bd42a,
          fadeIn: 0.2,
          intensity: 2,
        }),
      ],
    }),
  },
  {
    id: 'bubbles',
    label: '泡泡',
    make: () => ({
      emitters: [
        em('泡泡', {
          rate: 10,
          lifetime: [2.5, 4],
          speed: [0.4, 0.8],
          spread: 0.25,
          shape: 'circle',
          radius: 0.4,
          acceleration: { x: 0, y: 0.15, z: 0 },
          size: [0.1, 0.25],
          sizeEnd: 1.3,
          color: 0xd9f3ff,
          colorEnd: 0xb3a6ff,
          opacity: 0.55,
          opacityEnd: 0.2,
          fadeIn: 0.1,
          intensity: 1.3,
        }),
      ],
    }),
  },
  {
    id: 'leaves',
    label: '落葉',
    make: () => ({
      emitters: [
        em(
          '落葉',
          {
            rate: 14,
            lifetime: [6, 8],
            speed: [0.6, 1],
            direction: { x: 0.4, y: -1, z: 0 },
            spread: 0.4,
            shape: 'box',
            halfExtents: { x: 4, y: 0.2, z: 4 },
            drag: 0.2,
            size: [0.2, 0.32],
            sizeEnd: 1,
            rotation: [0, Math.PI * 2],
            angularVelocity: [-2, 2],
            color: 0xd9a03a,
            colorEnd: 0x9b4a1c,
            opacityEnd: 0.6,
            fadeIn: 0.05,
            blending: 'normal',
          },
          0,
          [0, 5, 0],
        ),
      ],
    }),
  },
  {
    id: 'sakura',
    label: '櫻花',
    make: () => ({
      emitters: [
        em(
          '花瓣',
          {
            rate: 30,
            lifetime: [5, 7],
            speed: [0.5, 0.9],
            direction: { x: 0.6, y: -1, z: 0.2 },
            spread: 0.5,
            shape: 'box',
            halfExtents: { x: 4, y: 0.2, z: 4 },
            acceleration: { x: 0.15, y: 0, z: 0 },
            drag: 0.2,
            size: [0.1, 0.16],
            sizeEnd: 1,
            rotation: [0, Math.PI * 2],
            angularVelocity: [-3, 3],
            color: 0xffd6e5,
            colorEnd: 0xff9ec2,
            opacityEnd: 0.5,
            fadeIn: 0.05,
            blending: 'normal',
          },
          0,
          [0, 5, 0],
        ),
      ],
    }),
  },
  {
    id: 'frost',
    label: '冰晶',
    make: () => ({
      emitters: [
        em('冰晶', {
          rate: 40,
          lifetime: [1, 1.8],
          speed: [0.2, 0.6],
          spread: Math.PI,
          shape: 'sphere',
          radius: 0.7,
          acceleration: { x: 0, y: -0.3, z: 0 },
          size: [0.04, 0.09],
          sizeEnd: 0.2,
          rotation: [0, Math.PI * 2],
          angularVelocity: [-1.5, 1.5],
          color: 0xffffff,
          colorEnd: 0x7fd4ff,
          fadeIn: 0.2,
          intensity: 3,
        }),
        em('寒氣', {
          rate: 10,
          lifetime: [1.5, 2.5],
          speed: [0.1, 0.3],
          spread: Math.PI,
          shape: 'sphere',
          radius: 0.5,
          acceleration: { x: 0, y: -0.2, z: 0 },
          size: [0.4, 0.6],
          sizeEnd: 2,
          rotation: [0, Math.PI * 2],
          color: 0xd8f3ff,
          colorEnd: 0x9fc9e8,
          opacity: 0.25,
          fadeIn: 0.3,
          blending: 'normal',
        }),
      ],
    }),
  },
  {
    id: 'embers',
    label: '火星餘燼',
    make: () => ({
      emitters: [
        em('餘燼', {
          rate: 30,
          lifetime: [2, 3.5],
          speed: [0.5, 1.2],
          spread: 0.5,
          shape: 'circle',
          radius: 0.4,
          acceleration: { x: 0.2, y: 0.4, z: 0 },
          drag: 0.4,
          size: [0.05, 0.09],
          sizeEnd: 0.4,
          color: 0xffc04a,
          colorEnd: 0xff2a00,
          fadeIn: 0.1,
          intensity: 5,
        }),
      ],
    }),
  },
  {
    id: 'sandstorm',
    label: '沙塵暴',
    make: () => ({
      emitters: [
        em(
          '沙塵',
          {
            maxParticles: 1500,
            rate: 70,
            lifetime: [2.5, 3.5],
            speed: [4, 6],
            direction: { x: 1, y: 0.05, z: 0.1 },
            spread: 0.15,
            shape: 'box',
            halfExtents: { x: 0.2, y: 1.5, z: 5 },
            size: [0.3, 0.6],
            sizeEnd: 2,
            rotation: [0, Math.PI * 2],
            angularVelocity: [-1, 1],
            color: 0xd2b07a,
            colorEnd: 0xa88655,
            opacity: 0.18,
            opacityEnd: 0,
            fadeIn: 0.2,
            blending: 'normal',
          },
          0,
          [-6, 1.5, 0],
        ),
        em(
          '沙粒',
          {
            maxParticles: 1500,
            rate: 200,
            lifetime: [1.5, 2.5],
            speed: [7, 10],
            direction: { x: 1, y: 0, z: 0 },
            spread: 0.1,
            shape: 'box',
            halfExtents: { x: 0.2, y: 1.5, z: 5 },
            size: [0.015, 0.03],
            stretch: 0.03,
            color: 0xe8cf9a,
            colorEnd: 0xb89462,
            opacity: 0.8,
            opacityEnd: 0.3,
            blending: 'normal',
          },
          0,
          [-6, 1.5, 0],
        ),
      ],
    }),
  },
  {
    id: 'shockwave',
    label: '衝擊波',
    make: () => ({
      emitters: [
        em(
          '波紋',
          {
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: 0.6,
            speed: 0,
            size: 0.5,
            sizeEnd: 12,
            color: 0xe8f6ff,
            colorEnd: 0x6ab8ff,
            opacity: 0.9,
            intensity: 2.5,
          },
          1,
          [0, 0.8, 0],
        ),
        em(
          '塵土',
          {
            rate: 0,
            duration: 0,
            loop: false,
            lifetime: [0.6, 1],
            speed: [4, 6],
            direction: { x: 0, y: 0.05, z: 0 },
            spread: Math.PI / 2,
            shape: 'circle',
            radius: 0.3,
            drag: 3,
            size: [0.3, 0.5],
            sizeEnd: 2.5,
            rotation: [0, Math.PI * 2],
            color: 0xb5a58a,
            colorEnd: 0x7d705c,
            opacity: 0.5,
            blending: 'normal',
          },
          50,
        ),
      ],
    }),
  },
  {
    id: 'energyball',
    label: '能量球',
    make: () => ({
      emitters: [
        em(
          '核心',
          {
            maxParticles: 50,
            rate: 12,
            lifetime: [0.4, 0.6],
            speed: 0,
            size: [0.7, 0.85],
            sizeEnd: 0.9,
            angularVelocity: [-1, 1],
            color: 0xffffff,
            colorEnd: 0x58a6ff,
            opacity: 0.8,
            fadeIn: 0.3,
            intensity: 2.2,
            space: 'local',
          },
          0,
          [0, 1.2, 0],
        ),
        em(
          '電光',
          {
            rate: 90,
            lifetime: [0.4, 0.6],
            speed: [2.5, 4],
            spread: Math.PI,
            shape: 'sphere',
            radius: 0.5,
            drag: 3,
            size: [0.06, 0.11],
            sizeEnd: 0,
            stretch: 0.05,
            color: 0xd4ecff,
            colorEnd: 0x3a7bff,
            intensity: 4,
          },
          0,
          [0, 1.2, 0],
        ),
      ],
    }),
  },
  {
    id: 'bokeh',
    label: '散景光斑',
    make: () => ({
      emitters: [
        em(
          '光斑',
          {
            rate: 6,
            lifetime: [4, 6],
            speed: [0.05, 0.15],
            spread: Math.PI,
            shape: 'box',
            halfExtents: { x: 3, y: 1.5, z: 1 },
            size: [0.4, 0.9],
            sizeEnd: 1.1,
            color: 0xffb3d9,
            colorEnd: 0x7fe0ff,
            opacity: 0.5,
            fadeIn: 0.3,
            intensity: 1.5,
          },
          0,
          [0, 1.6, 0],
        ),
      ],
    }),
  },
  {
    id: 'stars',
    label: '星空閃爍',
    make: () => ({
      emitters: [
        em(
          '星星',
          {
            maxParticles: 800,
            rate: 60,
            lifetime: [2, 4],
            speed: 0,
            shape: 'box',
            halfExtents: { x: 6, y: 1.5, z: 6 },
            size: [0.15, 0.35],
            sizeEnd: 0.6,
            color: 0xffffff,
            colorEnd: 0xbcd4ff,
            fadeIn: 0.5,
            intensity: 3,
          },
          0,
          [0, 3, 0],
        ),
      ],
    }),
  },
  {
    id: 'floatdust',
    label: '飄浮灰塵',
    make: () => ({
      emitters: [
        em(
          '灰塵',
          {
            maxParticles: 600,
            rate: 25,
            lifetime: [5, 8],
            speed: [0.03, 0.1],
            spread: Math.PI,
            shape: 'box',
            halfExtents: { x: 3, y: 1.5, z: 3 },
            acceleration: { x: 0.02, y: -0.01, z: 0 },
            size: [0.03, 0.07],
            sizeEnd: 1,
            rotation: [0, Math.PI * 2],
            color: 0xfff2d6,
            colorEnd: 0xd9c7a3,
            opacity: 0.7,
            opacityEnd: 0,
            fadeIn: 0.3,
            intensity: 1.5,
          },
          0,
          [0, 1.5, 0],
        ),
      ],
    }),
  },
  {
    id: 'shadow',
    label: '暗影',
    make: () => ({
      emitters: [
        em('黑霧', {
          rate: 18,
          lifetime: [1.5, 2.5],
          speed: [0.3, 0.7],
          spread: 0.4,
          shape: 'circle',
          radius: 0.5,
          acceleration: { x: 0, y: 0.4, z: 0 },
          drag: 0.5,
          size: [0.5, 0.8],
          sizeEnd: 2.5,
          rotation: [0, Math.PI * 2],
          angularVelocity: [-0.8, 0.8],
          color: 0x6a3a8c,
          colorEnd: 0x1c0d28,
          opacity: 0.6,
          fadeIn: 0.2,
          blending: 'normal',
        }),
        em('紫光', {
          rate: 40,
          lifetime: [0.8, 1.4],
          speed: [0.6, 1.2],
          spread: 0.5,
          shape: 'circle',
          radius: 0.5,
          size: [0.08, 0.14],
          sizeEnd: 0,
          color: 0xd18bff,
          colorEnd: 0x6a1bb5,
          fadeIn: 0.2,
          intensity: 4,
        }),
      ],
    }),
  },
  {
    id: 'blank',
    label: '空白',
    make: () => ({ emitters: [em('發射器', {})] }),
  },
];

/** 範本用的內建貼圖：範本 id → { 發射器名稱: 貼圖名稱 }（沒列的用柔和圓點） */
const TEMPLATE_TEXTURES: Record<string, Record<string, string>> = {
  fire: { 煙: 'smoke' },
  smoke: { 煙霧: 'smoke' },
  explosion: { 煙: 'smoke' },
  magic: { 光點: 'sparkle', 光環: 'star' },
  heal: { 上升光點: 'sparkle' },
  snow: { 雪: 'snowflake' },
  fireflies: { 螢火蟲: 'glow' },
  dust: { 揚塵: 'smoke' },
  firework: { 閃爍: 'sparkle' },
  splash: { 水霧: 'smoke' },
  coins: { 金幣: 'circle', 閃光: 'sparkle' },
  levelup: { 光點: 'star' },
  portal: { 地面光: 'ring' },
  thruster: { 尾煙: 'smoke' },
  steam: { 蒸汽: 'smoke' },
  poison: { 毒霧: 'smoke', 氣泡: 'ring' },
  bubbles: { 泡泡: 'ring' },
  leaves: { 落葉: 'leaf' },
  sakura: { 花瓣: 'leaf' },
  frost: { 冰晶: 'sparkle', 寒氣: 'smoke' },
  sandstorm: { 沙塵: 'smoke' },
  shockwave: { 波紋: 'softring', 塵土: 'smoke' },
  energyball: { 核心: 'doublehalo' },
  bokeh: { 光斑: 'bokeh' },
  stars: { 星星: 'corehalo' },
  floatdust: { 灰塵: 'grain' },
  shadow: { 黑霧: 'smoke', 紫光: 'core' },
};

/** 左邊的範本 */
export const TEMPLATES: readonly { id: string; label: string; make: () => EffectModel }[] = BASE_TEMPLATES.map((t) => ({
  ...t,
  make: () => {
    const model = t.make();
    const textures = TEMPLATE_TEXTURES[t.id] ?? {};
    for (const m of model.emitters) if (textures[m.name]) m.texture = `builtin:${textures[m.name]}`;
    return model;
  },
}));

/** 新發射器（加入按鈕） */
export const newEmitter = (n: number): EmitterModel => em(`發射器 ${n}`, {});

/** 把 v 限制在範圍內並對齊步長 */
export function clampField(f: NumberField, v: number): number {
  const c = Math.min(f.max, Math.max(f.min, v));
  const decimals = Math.max(0, -Math.floor(Math.log10(f.step)));
  return Number(c.toFixed(Math.min(6, decimals)));
}
