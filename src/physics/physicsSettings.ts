/**
 * 專案的物理設定檔：public/physics/project.physics.json（格式 hero-physics，物理編輯器存的）。
 * 一個專案一份，所有場景共用：碰撞層與「誰會碰誰」的矩陣、物理材質、重力。
 *
 *   {
 *     "format": "hero-physics", "version": 1,
 *     "gravity": [0, -9.81, 0],
 *     "layers": ["default", "player", "enemy"],          // 最多 16 個，順序就是編號；第 0 個固定是 default
 *     "pairs": { "player|enemy": "overlap" },             // 只寫和預設（collide）不同的組合
 *     "materials": { "ice": { "friction": 0.02, "frictionCombine": "min" } },
 *     "defaults": { "layer": "default", "material": null }
 *   }
 *
 * 碰撞體用名稱引用：Collider 的 layer、material。執行時換算成 Rapier 的碰撞群組與摩擦、彈性（resolvePhysicsSettings）。
 * 這個檔案不引用 Rapier、three，開發伺服器的外掛（tools/physics-files-plugin.ts）也用它檢查內容。
 */
import { isObject } from '../scene/json';

/** 物理設定檔的格式名稱 */
export const PHYSICS_FORMAT = 'hero-physics';
/** 物理設定檔的版本 */
export const PHYSICS_VERSION = 1;
/** 物理設定檔的預設網址（相對於 public） */
export const PHYSICS_SETTINGS_URL = 'physics/project.physics.json';
/** 碰撞層最多幾個（Rapier 的碰撞群組是 16 位元） */
export const MAX_LAYERS = 16;

/** 兩個碰撞層的關係：碰撞、只偵測（穿過去，但有碰撞事件）、不碰撞 */
export type LayerRelation = 'collide' | 'overlap' | 'ignore';
/** 所有的關係 */
export const LAYER_RELATIONS: readonly LayerRelation[] = ['collide', 'overlap', 'ignore'];

/** 兩個碰撞體的摩擦（彈性）怎麼合成一個：平均、取小、相乘、取大 */
export type CombineRule = 'average' | 'min' | 'multiply' | 'max';
/** 合併規則，依優先度由低到高（兩邊的規則不同時用後面的；順序和 Rapier 的 CoefficientCombineRule 一樣） */
export const COMBINE_RULES: readonly CombineRule[] = ['average', 'min', 'multiply', 'max'];

/** 物理材質 */
export interface PhysicsMaterial {
  /** 摩擦力（0 像冰，1 以上很澀），預設 0.5 */
  friction?: number;
  /** 彈性（0 不彈，1 完全彈回），預設 0 */
  restitution?: number;
  /** 摩擦力的合併規則，預設 average */
  frictionCombine?: CombineRule;
  /** 彈性的合併規則，預設 average */
  restitutionCombine?: CombineRule;
  /** 密度；省略時用碰撞體自己的 density */
  density?: number;
}

/** 物理設定檔的內容 */
export interface PhysicsSettings {
  /** 格式名稱 */
  format: typeof PHYSICS_FORMAT;
  /** 版本 */
  version: number;
  /** 重力（公尺／秒²），預設 [0, -9.81, 0] */
  gravity?: [number, number, number];
  /** 碰撞層的名稱（順序就是編號；第 0 個是 default） */
  layers: string[];
  /** 兩層的關係：'player|enemy' → 'overlap'（左右順序不重要；沒寫的是 collide） */
  pairs?: Record<string, LayerRelation>;
  /** 物理材質：名稱 → 內容 */
  materials?: Record<string, PhysicsMaterial>;
  /** 碰撞體沒有寫 layer、material 時用的 */
  defaults?: {
    /** 碰撞層，預設 default */
    layer?: string;
    /** 物理材質；null 是用碰撞體自己的摩擦、彈性 */
    material?: string | null;
  };
  /** 編輯器用的資料（遊戲不看） */
  editor?: Record<string, unknown>;
}

const NAME = /^[A-Za-z_][\w-]*$/;
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** 層、材質的名稱可不可以用（英文字母或 _ 開頭，後面是英數字、-、_） */
export const isPhysicsName = (name: string): boolean => NAME.test(name) && name.length <= 40;

/** 兩層的鍵（依層的順序排，'player|enemy' 和 'enemy|player' 是同一個） */
export function pairKey(layers: readonly string[], a: string, b: string): string {
  return layers.indexOf(a) <= layers.indexOf(b) ? `${a}|${b}` : `${b}|${a}`;
}

/** 兩層的關係 */
export function relationOf(file: PhysicsSettings, a: string, b: string): LayerRelation {
  return file.pairs?.[`${a}|${b}`] ?? file.pairs?.[`${b}|${a}`] ?? 'collide';
}

/** 新的物理設定（沒有設定檔時編輯器用它開始） */
export function createPhysicsSettings(): PhysicsSettings {
  return {
    format: PHYSICS_FORMAT,
    version: PHYSICS_VERSION,
    gravity: [0, -9.81, 0],
    layers: ['default', 'player', 'enemy', 'trigger', 'terrain'],
    pairs: {},
    materials: {},
    defaults: { layer: 'default', material: null },
  };
}

const MATERIAL_RANGES: Record<string, [number, number]> = {
  friction: [0, 10],
  restitution: [0, 1],
  density: [0.0001, 100000],
};

/**
 * 檢查物理設定檔；回傳所有錯誤（沒有錯誤時是空陣列）
 * @param data 讀進來的 JSON
 */
export function checkPhysicsSettings(data: unknown): string[] {
  if (!isObject(data)) return ['物理設定檔要是 JSON 物件'];
  const errors: string[] = [];
  const known = ['format', 'version', 'gravity', 'layers', 'pairs', 'materials', 'defaults', 'editor'];
  for (const k of Object.keys(data)) if (!known.includes(k)) errors.push(`不認得的欄位「${k}」`);
  if (data.format !== PHYSICS_FORMAT) errors.push(`format 要是 "${PHYSICS_FORMAT}"`);
  if (!isNum(data.version) || data.version < 1) errors.push('version 要是正整數');
  else if (data.version > PHYSICS_VERSION)
    errors.push(`這個物理設定檔是版本 ${data.version}，比引擎支援的（${PHYSICS_VERSION}）新，請更新引擎`);
  const g = data.gravity;
  if (g !== undefined && !(Array.isArray(g) && g.length === 3 && g.every(isNum)))
    errors.push('gravity 要是三個數字 [x, y, z]');

  const layers = new Set<string>();
  if (!Array.isArray(data.layers) || !data.layers.length) errors.push('layers 要是碰撞層名稱的陣列（至少有 default）');
  else {
    if (data.layers.length > MAX_LAYERS) errors.push(`碰撞層最多 ${MAX_LAYERS} 個，現在有 ${data.layers.length} 個`);
    if (data.layers[0] !== 'default') errors.push('第 0 個碰撞層要是 "default"');
    data.layers.forEach((n, i) => {
      if (typeof n !== 'string' || !isPhysicsName(n))
        errors.push(`layers[${i}]：${JSON.stringify(n)} 不能當名稱（英文字母開頭，只能用英數字、-、_）`);
      else if (layers.has(n)) errors.push(`碰撞層「${n}」重複了`);
      else layers.add(n);
    });
  }

  if (data.pairs !== undefined) {
    if (!isObject(data.pairs)) errors.push('pairs 要是物件（"層|層" → 關係）');
    else {
      const seen = new Map<string, unknown>();
      for (const [key, v] of Object.entries(data.pairs)) {
        const names = key.split('|');
        if (names.length !== 2) {
          errors.push(`pairs「${key}」要寫成 "層|層"`);
          continue;
        }
        for (const n of new Set(names)) if (!layers.has(n)) errors.push(`pairs「${key}」：沒有碰撞層「${n}」`);
        if (!LAYER_RELATIONS.includes(v as LayerRelation))
          errors.push(`pairs「${key}」要是 ${LAYER_RELATIONS.join('、')}，收到 ${JSON.stringify(v)}`);
        const sorted = [...names].sort().join('|');
        if (seen.has(sorted)) errors.push(`pairs「${key}」寫了兩次（左右順序不同也是同一組）`);
        seen.set(sorted, v);
      }
    }
  }

  const materials = new Set<string>();
  if (data.materials !== undefined) {
    if (!isObject(data.materials)) errors.push('materials 要是物件（名稱 → 材質）');
    else
      for (const [name, m] of Object.entries(data.materials)) {
        materials.add(name);
        if (!isPhysicsName(name)) errors.push(`物理材質「${name}」的名稱不能用（英文字母開頭，只能用英數字、-、_）`);
        if (!isObject(m)) {
          errors.push(`物理材質「${name}」要是物件`);
          continue;
        }
        for (const [k, v] of Object.entries(m)) {
          const range = Object.hasOwn(MATERIAL_RANGES, k) ? MATERIAL_RANGES[k] : undefined;
          if (range) {
            if (!isNum(v) || v < range[0] || v > range[1])
              errors.push(`物理材質「${name}」的 ${k} 要是 ${range[0]}～${range[1]} 的數字，收到 ${JSON.stringify(v)}`);
          } else if (k === 'frictionCombine' || k === 'restitutionCombine') {
            if (!COMBINE_RULES.includes(v as CombineRule))
              errors.push(`物理材質「${name}」的 ${k} 要是 ${COMBINE_RULES.join('、')}，收到 ${JSON.stringify(v)}`);
          } else errors.push(`物理材質「${name}」：不認得的欄位「${k}」`);
        }
      }
  }

  if (data.defaults !== undefined) {
    if (!isObject(data.defaults)) errors.push('defaults 要是物件 { layer, material }');
    else {
      const { layer, material, ...rest } = data.defaults;
      for (const k of Object.keys(rest)) errors.push(`defaults：不認得的欄位「${k}」`);
      if (layer !== undefined && !layers.has(layer as string))
        errors.push(`defaults.layer：沒有碰撞層 ${JSON.stringify(layer)}`);
      if (material !== undefined && material !== null && !materials.has(material as string))
        errors.push(`defaults.material：沒有物理材質 ${JSON.stringify(material)}`);
    }
  }
  if (data.editor !== undefined && !isObject(data.editor)) errors.push('editor 要是物件');
  return errors;
}

/**
 * 讀取物理設定檔（文字或已經解析的 JSON）；不正確時丟出錯誤（列出全部的問題）
 * @param input 檔案內容
 */
export function parsePhysicsSettings(input: string | unknown): PhysicsSettings {
  let data: unknown = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch (error) {
      throw new Error(`不是正確的 JSON：${(error as Error).message}`);
    }
  }
  const errors = checkPhysicsSettings(data);
  if (errors.length) throw new Error(errors.join('\n'));
  return data as PhysicsSettings;
}

/**
 * 物理設定檔轉成文字（順序固定、只寫和預設不同的；數字陣列寫在同一行）
 * @param file 物理設定
 */
export function stringifyPhysicsSettings(file: PhysicsSettings): string {
  const pairs: Record<string, LayerRelation> = {};
  file.layers.forEach((a, i) => {
    for (const b of file.layers.slice(i)) {
      const r = relationOf(file, a, b);
      if (r !== 'collide') pairs[`${a}|${b}`] = r;
    }
  });
  const materials: Record<string, PhysicsMaterial> = {};
  for (const [name, m] of Object.entries(file.materials ?? {})) {
    const out: PhysicsMaterial = { friction: m.friction ?? 0.5, restitution: m.restitution ?? 0 };
    if (m.frictionCombine && m.frictionCombine !== 'average') out.frictionCombine = m.frictionCombine;
    if (m.restitutionCombine && m.restitutionCombine !== 'average') out.restitutionCombine = m.restitutionCombine;
    if (m.density !== undefined) out.density = m.density;
    materials[name] = out;
  }
  const out: Record<string, unknown> = {
    format: PHYSICS_FORMAT,
    version: PHYSICS_VERSION,
    gravity: file.gravity ?? [0, -9.81, 0],
    layers: file.layers,
    pairs,
    materials,
    defaults: { layer: file.defaults?.layer ?? 'default', material: file.defaults?.material ?? null },
  };
  if (file.editor && Object.keys(file.editor).length) out.editor = file.editor;
  const text = JSON.stringify(out, null, 2);
  return `${text.replace(/\[\s+([-\d.e,\s]+?)\s+\]/g, (_m, inner: string) => `[${inner.split(/,\s*/).join(', ')}]`)}\n`;
}

// ───────── 換算 ─────────

/** 一層換算成 Rapier 的碰撞群組（collision：會不會接觸、有沒有事件；solver：會不會推開） */
export interface LayerGroups {
  /** 碰撞群組 */
  collision: number;
  /** 推開的群組 */
  solver: number;
}

/** 換算好的物理設定（物理世界用） */
export interface ResolvedSettings {
  /** 原本的內容 */
  file: PhysicsSettings;
  /** 層的名稱 → 碰撞群組 */
  layers: ReadonlyMap<string, LayerGroups>;
  /** 沒有寫 layer 時用的層 */
  defaultLayer: LayerGroups;
  /** 材質 */
  materials: ReadonlyMap<string, PhysicsMaterial>;
  /** 沒有寫 material 時用的材質 */
  defaultMaterial: PhysicsMaterial | null;
}

/**
 * 把設定換算成碰撞群組。沒有用到的編號（例如只有 5 層時的 5～15 號）一律會碰撞：程式用 collision.groups 給的群組照常有效
 * @param file 物理設定
 */
export function resolvePhysicsSettings(file: PhysicsSettings): ResolvedSettings {
  const layers = new Map<string, LayerGroups>();
  file.layers.forEach((a, i) => {
    let collide = 0xffff;
    let solve = 0xffff;
    file.layers.forEach((b, j) => {
      const r = relationOf(file, a, b);
      if (r === 'ignore') collide &= ~(1 << j);
      if (r !== 'collide') solve &= ~(1 << j);
    });
    const member = (1 << i) << 16;
    layers.set(a, { collision: (member | collide) >>> 0, solver: (member | solve) >>> 0 });
  });
  const materials = new Map(Object.entries(file.materials ?? {}));
  const everything = { collision: 0xffffffff, solver: 0xffffffff };
  return {
    file,
    layers,
    defaultLayer: layers.get(file.defaults?.layer ?? 'default') ?? layers.get('default') ?? everything,
    materials,
    defaultMaterial: (file.defaults?.material && materials.get(file.defaults.material)) || null,
  };
}

// ───────── 載入與快取 ─────────

const normalize = (url: string) => url.replace(/^\.?\//, '');
/** null：下載過、沒有這個檔案 */
const cache = new Map<string, PhysicsSettings | null>();
const pending = new Map<string, Promise<PhysicsSettings | null>>();
const requested = new Set<string>();
const listeners = new Set<(url: string, file: PhysicsSettings | null) => void>();

function fetchSettings(url: string): Promise<PhysicsSettings | null> {
  requested.add(url);
  let p = pending.get(url);
  if (!p) {
    p = (async () => {
      let text: string;
      try {
        const res = await fetch(url, { cache: 'no-cache' });
        if (res.status === 404) text = '';
        else if (!res.ok) throw new Error(`下載物理設定檔 ${url} 失敗（${res.status}）`);
        else text = await res.text();
      } catch (error) {
        // 沒有網路環境（Node 的測試、伺服器）：相對網址不能下載，當成沒有設定檔
        if (typeof document === 'undefined') text = '';
        else throw error;
      }
      // 沒有這個檔案：有些伺服器（包含開發伺服器）找不到檔案時回傳首頁的 HTML
      const file = !text.trim() || text.trimStart().startsWith('<') ? null : parse(url, text);
      // 下載期間編輯器已經登記了新的內容：用新的
      if (!cache.has(url)) cache.set(url, file);
      return cache.get(url) ?? null;
    })().finally(() => pending.delete(url));
    pending.set(url, p);
  }
  return p;
}

function parse(url: string, text: string): PhysicsSettings {
  try {
    return parsePhysicsSettings(text);
  } catch (error) {
    throw new Error(`物理設定檔 ${url} 不正確：${(error as Error).message}`);
  }
}

/**
 * 下載物理設定檔（同一個網址只下載一次）；沒有這個檔案時是 null
 * @param url 網址（相對於 public），預設 'physics/project.physics.json'
 */
export function loadPhysicsSettings(url: string = PHYSICS_SETTINGS_URL): Promise<PhysicsSettings | null> {
  const key = normalize(url);
  const ready = cache.get(key);
  return ready !== undefined ? Promise.resolve(ready) : fetchSettings(key);
}

/**
 * 已經載入（或登記）的物理設定；還沒載入或沒有檔案時是 null
 * @param url 網址
 */
export function physicsSettingsData(url: string = PHYSICS_SETTINGS_URL): PhysicsSettings | null {
  return cache.get(normalize(url)) ?? null;
}

/**
 * 直接登記物理設定（不用下載；程式產生的設定、編輯器預覽、測試用），用到它的物理世界馬上更新
 * @param file 物理設定；null 是沒有設定
 * @param url 網址，預設 'physics/project.physics.json'
 */
export function registerPhysicsSettings(file: PhysicsSettings | null, url: string = PHYSICS_SETTINGS_URL): void {
  const key = normalize(url);
  if (file) parsePhysicsSettings(file);
  cache.set(key, file);
  for (const fn of [...listeners]) fn(key, file);
}

/**
 * 物理設定改了的時候通知（物理外掛用它更新）；回傳取消的函式
 * @param fn 收到通知的函式：網址、新的內容
 */
export function onPhysicsSettingsChanged(fn: (url: string, file: PhysicsSettings | null) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

// Vite 開發伺服器：tools/physics-files-plugin.ts 在設定檔存檔時送出（打包後整段會被去掉）
if (import.meta.hot) {
  import.meta.hot.on('hero:file-changed', (data: { path: string }) => {
    const key = normalize(data.path);
    if (!key.endsWith('.physics.json') || !requested.has(key)) return;
    cache.delete(key);
    fetchSettings(key).then(
      (file) => {
        for (const fn of [...listeners]) fn(key, file);
      },
      (error: Error) => console.warn(`[physics] ${error.message}`),
    );
  });
}
