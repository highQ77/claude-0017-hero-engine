/**
 * 粒子特效檔（public/particles/<名稱>.particle.json，粒子編輯器 /p-editor.html 存的檔案）：
 * 一個特效由一到多個發射器組成（例如爆炸 = 閃光 + 火花 + 煙），每個發射器有名稱、相對位置和 ParticleEmitter 的設定。
 *
 * 檔案格式：
 *   {
 *     "format": "hero-particles",
 *     "version": 1,
 *     "emitters": [
 *       { "name": "火焰", "offset": [0, 0, 0], "burst": 0, "emitter": { ...和場景檔的 ParticleEmitter 一樣的寫法 } },
 *       { "name": "煙", "enabled": false, ... }   // enabled: false 的發射器不會產生（編輯時暫時關掉）
 *     ]
 *   }
 * burst：產生時一次噴出幾顆（爆炸、撞擊；省略是 0）。
 * texture：貼圖，'builtin:star' 這類內建貼圖，或 public/ 裡圖片的路徑（'textures/particles/smoke.png'）；省略是柔和圓點（textures.ts）。
 * frames：影格（序列圖的爆炸、火焰）：{ "anim": "圖集的動畫名稱" }，或 { "cols": 8, "rows": 4, "count": 30 }（texture 是排好格子的圖）；
 *   怎麼換格寫在 emitter 的 frameMode（life／fps／random）、frameFps、frameRandomStart。
 * emitter 的寫法見 sceneCodecs.ts 的 particleEmitterCodec（角度用度、顏色 '#rrggbb'、向量 [x, y, z]、省略的欄位用預設值）。
 *
 * 遊戲裡：
 *   const fire = await loadParticleEffect('particles/fire.particle.json');
 *   spawnParticleEffect(world, fire, { position: { x: 0, y: 1, z: 0 } });
 */
import type { Entity, World } from '../ecs';
import { HierarchyKey, Transform } from '../scene';
import { ParticleEmitter, type ParticleEmitterData } from './components';
import { particleEmitterCodec } from './sceneCodecs';
import { type ParticleFramesSpec, loadParticleFrames, particleFramesIfReady } from './textures';

/** 特效檔的 format 欄位 */
export const PARTICLE_EFFECT_FORMAT = 'hero-particles';
/** 目前的檔案版本 */
export const PARTICLE_EFFECT_VERSION = 1;

/** 特效裡的一個發射器（檔案格式） */
export interface ParticleEffectEmitter {
  /** 名稱（給人看的；產生的實體不會用到） */
  name: string;
  /** false：不產生這個發射器（編輯時暫時關掉）；省略是 true */
  enabled?: boolean;
  /** 相對特效原點的位置 [x, y, z]；省略是 [0, 0, 0] */
  offset?: [number, number, number];
  /** 產生時一次噴出幾顆（爆炸、撞擊）；省略是 0 */
  burst?: number;
  /** 貼圖：'builtin:star' 這類內建貼圖，或圖片的路徑（相對網站根目錄，例如 'textures/particles/smoke.png'）；省略是柔和圓點 */
  texture?: string;
  /** 影格：圖集的動畫（{ anim }），或 texture 是排好格子的圖（{ cols, rows, count }） */
  frames?: ParticleFramesSpec;
  /** ParticleEmitter 的設定（場景檔的寫法） */
  emitter: Record<string, unknown>;
}

/** 粒子特效檔 */
export interface ParticleEffect {
  /** 固定是 'hero-particles'（用來認出這是粒子特效檔） */
  format: typeof PARTICLE_EFFECT_FORMAT;
  /** 檔案版本（目前是 1；比引擎支援的新時讀取會失敗） */
  version: number;
  /** 組成特效的發射器（依序產生） */
  emitters: ParticleEffectEmitter[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 把一個發射器的設定（檔案寫法）轉成 ParticleEmitter 的欄位；格式錯誤時拋出錯誤
 * @param data 檔案裡的 emitter
 * @param warn 記錄警告（例如不認識的欄位）
 */
export function readParticleEmitter(
  data: Record<string, unknown>,
  warn: (message: string) => void = () => {},
): Partial<ParticleEmitterData> {
  return particleEmitterCodec.read(data, { entity: '', component: 'ParticleEmitter', warn });
}

/**
 * 把 ParticleEmitter 的欄位轉成檔案寫法（和預設值一樣的欄位省略）
 * @param data 發射器的設定（沒給的欄位用預設值）
 */
export function writeParticleEmitter(data: Partial<ParticleEmitterData>): Record<string, unknown> {
  return particleEmitterCodec.write({ ...ParticleEmitter.create(), ...data }) as Record<string, unknown>;
}

/**
 * 檢查並讀取特效檔；格式錯誤時拋出錯誤（訊息會說是第幾個發射器的哪裡錯）
 * @param input 檔案文字，或已經解析的物件
 * @param warn 記錄警告（不會中斷，例如不認識的欄位）
 */
export function parseParticleEffect(input: unknown, warn: (message: string) => void = () => {}): ParticleEffect {
  const data = typeof input === 'string' ? (JSON.parse(input) as unknown) : input;
  if (!isObject(data)) throw new Error('粒子特效檔要是物件');
  if (data.format !== PARTICLE_EFFECT_FORMAT)
    throw new Error(`不是粒子特效檔（format 要是 "${PARTICLE_EFFECT_FORMAT}"）`);
  const version = data.version ?? PARTICLE_EFFECT_VERSION;
  if (typeof version !== 'number' || version > PARTICLE_EFFECT_VERSION)
    throw new Error(`粒子特效檔的版本 ${String(version)} 比引擎支援的新（${PARTICLE_EFFECT_VERSION}），請更新引擎`);
  if (!Array.isArray(data.emitters)) throw new Error('emitters 要是陣列');
  const emitters = data.emitters.map((raw, i): ParticleEffectEmitter => {
    const where = `第 ${i + 1} 個發射器`;
    if (!isObject(raw)) throw new Error(`${where}要是物件`);
    const name = raw.name === undefined ? `發射器 ${i + 1}` : raw.name;
    if (typeof name !== 'string') throw new Error(`${where}的 name 要是文字`);
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean')
      throw new Error(`${where}（${name}）的 enabled 要是 true 或 false`);
    let offset: [number, number, number] | undefined;
    if (raw.offset !== undefined) {
      const o = raw.offset;
      if (!Array.isArray(o) || o.length !== 3 || !o.every((n) => typeof n === 'number' && Number.isFinite(n)))
        throw new Error(`${where}（${name}）的 offset 要是 [x, y, z]`);
      offset = [o[0], o[1], o[2]];
    }
    const burst = raw.burst ?? 0;
    if (typeof burst !== 'number' || !Number.isInteger(burst) || burst < 0)
      throw new Error(`${where}（${name}）的 burst 要是 0 以上的整數`);
    if (raw.texture !== undefined && (typeof raw.texture !== 'string' || !raw.texture.trim()))
      throw new Error(`${where}（${name}）的 texture 要是貼圖的路徑或 'builtin:名稱'`);
    let frames: ParticleFramesSpec | undefined;
    if (raw.frames !== undefined) {
      const f = raw.frames;
      const bad = () => new Error(`${where}（${name}）的 frames 要是 { anim: '動畫名稱' } 或 { cols, rows, count }`);
      if (!isObject(f)) throw bad();
      if (f.anim !== undefined) {
        if (typeof f.anim !== 'string' || !f.anim) throw bad();
        frames = { anim: f.anim };
      } else {
        const int = (v: unknown, max: number) => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= max;
        if (!int(f.cols, 64) || !int(f.rows, 64)) throw bad();
        if (f.count !== undefined && !int(f.count, (f.cols as number) * (f.rows as number))) throw bad();
        frames = {
          cols: f.cols as number,
          rows: f.rows as number,
          ...(f.count !== undefined ? { count: f.count as number } : {}),
        };
      }
    }
    const emitter = raw.emitter ?? {};
    if (!isObject(emitter)) throw new Error(`${where}（${name}）的 emitter 要是物件`);
    try {
      readParticleEmitter(emitter, (m) => warn(`${where}（${name}）：${m}`));
    } catch (error) {
      throw new Error(`${where}（${name}）：${(error as Error).message}`);
    }
    return {
      name,
      ...(raw.enabled === false ? { enabled: false } : {}),
      ...(offset?.some((n) => n !== 0) ? { offset } : {}),
      ...(burst > 0 ? { burst } : {}),
      ...(typeof raw.texture === 'string' ? { texture: raw.texture } : {}),
      ...(frames ? { frames } : {}),
      emitter,
    };
  });
  return { format: PARTICLE_EFFECT_FORMAT, version: PARTICLE_EFFECT_VERSION, emitters };
}

/**
 * 特效檔 → 文字（兩格縮排、結尾換行；存檔用）
 * @param effect 特效
 */
export function stringifyParticleEffect(effect: ParticleEffect): string {
  return `${JSON.stringify(effect, null, 2)}\n`;
}

/**
 * 載入特效檔（相對網址從網站根目錄算，例如 'particles/fire.particle.json'），也先載入用到的貼圖，
 * 之後 spawnParticleEffect 馬上就有貼圖。貼圖載入失敗時只警告，改用柔和圓點。
 * @param url 特效檔的網址
 */
export async function loadParticleEffect(url: string): Promise<ParticleEffect> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`載入粒子特效 ${url} 失敗（HTTP ${res.status}）`);
  let effect: ParticleEffect;
  try {
    effect = parseParticleEffect(await res.text());
  } catch (error) {
    throw new Error(`粒子特效 ${url}：${(error as Error).message}`);
  }
  await Promise.all(
    effect.emitters
      .filter((e) => e.texture || e.frames)
      .map((e) =>
        loadParticleFrames(e.texture, e.frames).catch((error: Error) =>
          console.warn(`粒子特效 ${url}：${error.message}`),
        ),
      ),
  );
  return effect;
}

/** 設定發射器的貼圖與影格：已經載入的馬上套用，還沒載入的載入後再套用（這段時間是柔和圓點） */
function applyTexture(world: World, e: Entity, ref: string | undefined, frames: ParticleFramesSpec | undefined): void {
  const ready = particleFramesIfReady(ref, frames);
  const apply = (src: { texture: import('three').Texture; frames: ParticleEmitterData['frames'] }) => {
    const em = world.isAlive(e) ? world.get(e, ParticleEmitter) : undefined;
    if (!em) return;
    em.texture = src.texture;
    em.frames = src.frames;
  };
  if (ready) return apply(ready);
  loadParticleFrames(ref, frames).then(apply, (error: Error) => console.warn(error.message));
}

/** spawnParticleEffect 的選項 */
export interface SpawnParticleEffectOptions {
  /** 特效原點的位置（有 parent 時是相對 parent） */
  position?: { x: number; y: number; z: number };
  /** 掛在哪個實體下面（跟著它移動；它被銷毀時特效也一起銷毀） */
  parent?: Entity;
  /** 覆蓋每個發射器的部分欄位（例如 { loop: false }） */
  override?: Partial<ParticleEmitterData>;
}

/**
 * 產生特效：建立一個原點實體（Transform），每個發射器是它的子實體（Transform + ParticleEmitter）。
 * 銷毀回傳的實體就會移除整個特效。需要 EcsPlugin、ScenePlugin、ParticlePlugin。
 * 全部發射器都是一次性（loop: false 且 autoDestroy: true）時，粒子跑完後原點實體也會自動銷毀。
 * @param world ECS 世界
 * @param effect loadParticleEffect／parseParticleEffect 讀到的特效
 * @param options 位置、父實體、覆蓋的欄位
 * @returns 特效的原點實體
 */
export function spawnParticleEffect(
  world: World,
  effect: ParticleEffect,
  options: SpawnParticleEffectOptions = {},
): Entity {
  const root = world.spawn(Transform);
  const p = options.position;
  if (p) world.get(root, Transform)!.position.set(p.x, p.y, p.z);
  const hierarchy = world.requireResource(HierarchyKey);
  if (options.parent !== undefined) hierarchy.setParent(root, options.parent);
  const children: Entity[] = [];
  for (const em of effect.emitters) {
    if (em.enabled === false) continue;
    const data = { ...readParticleEmitter(em.emitter), burstCount: em.burst ?? 0, ...options.override };
    const child = world.spawn(Transform, ParticleEmitter.with(data));
    if ((em.texture || em.frames) && !options.override?.texture) applyTexture(world, child, em.texture, em.frames);
    const o = em.offset;
    if (o) world.get(child, Transform)!.position.set(o[0], o[1], o[2]);
    hierarchy.setParent(child, root);
    children.push(child);
  }
  // 一次性的特效：子實體都自動銷毀後，原點實體也一起銷毀（不留下空實體）
  const oneShot =
    children.length > 0 &&
    children.every((c) => {
      const em = world.get(c, ParticleEmitter)!;
      return em.autoDestroy && !em.loop;
    });
  if (oneShot) {
    const off = world.onDestroy((e) => {
      if (!children.includes(e)) return;
      children.splice(children.indexOf(e), 1);
      if (children.length) return;
      off();
      if (world.isAlive(root)) world.defer(() => world.isAlive(root) && world.destroy(root));
    });
  }
  return root;
}
