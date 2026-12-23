/**
 * 布娃娃設定檔：public/physics/ragdolls/名稱.ragdoll.json（格式 hero-ragdoll，物理編輯器的「布娃娃」存的）。
 *
 * 只寫主要的骨頭（骨盆、脊椎、頭、手臂、腿，十幾段），其他骨頭跟著最近的父骨頭。
 * 座標都是「模型空間」：模型檔的原點、方向與大小（公尺），模型擺在原本的姿勢（rest pose）時的樣子。
 * 每一段記下骨頭那時的旋轉（rest），關節的 0 度就是這個姿勢。
 *
 * 這個檔案不引用 three、Rapier，開發伺服器的外掛（tools/physics-files-plugin.ts）也用它檢查內容。
 */
import { isObject } from '../scene/json';

/** 布娃娃設定檔的格式名稱 */
export const RAGDOLL_FORMAT = 'hero-ragdoll';
/** 布娃娃設定檔的版本 */
export const RAGDOLL_VERSION = 1;

type V3 = [number, number, number];

/** 和父段之間的關節：ball（球窩：肩膀、髖部、脖子）或 hinge（鉸鏈：膝蓋、手肘） */
export interface RagdollJoint {
  /** 種類 */
  type: 'ball' | 'hinge';
  /** ball：骨頭伸出去的方向；hinge：轉動的軸（模型空間） */
  axis: V3;
  /** ball：可以往旁邊擺幾度 */
  swing?: number;
  /** ball：繞著骨頭扭轉的範圍（度） */
  twist?: [number, number];
  /** hinge：彎曲的範圍（度） */
  limits?: [number, number];
}

/** 布娃娃的一段 */
export interface RagdollBone {
  /** 骨頭的名稱（和模型裡的一樣） */
  bone: string;
  /** 接在哪一段上（那一段的 bone）；根（骨盆）不寫 */
  parent?: string;
  /** 模型原本的姿勢時，骨頭在模型空間的旋轉（四元數 x、y、z、w） */
  rest: [number, number, number, number];
  /** 形狀 */
  shape: 'capsule' | 'box' | 'sphere';
  /** 形狀的長邊（區域 Y 軸）朝哪裡（模型空間），預設 [0, 1, 0] */
  direction?: V3;
  /** 形狀中心相對於骨頭的位移（模型空間，公尺） */
  offset?: V3;
  /** 膠囊、球的半徑 */
  radius?: number;
  /** 膠囊中間直線段的長度 */
  length?: number;
  /** 方塊的長寬高（Y 是 direction 的方向） */
  size?: V3;
  /** 質量的比例（全部加起來不用剛好是 1） */
  mass: number;
  /** 和 parent 的關節（根沒有） */
  joint?: RagdollJoint;
}

/** 布娃娃設定檔的內容 */
export interface RagdollFile {
  /** 格式名稱 */
  format: typeof RAGDOLL_FORMAT;
  /** 版本 */
  version: number;
  /** 設定時用的模型（骨頭名稱一樣的模型都可以用） */
  model?: string;
  /** 總質量（公斤） */
  totalMass: number;
  /** 碰撞層（物理設定檔的名稱）；空的是和所有東西碰撞 */
  layer?: string;
  /** 物理材質（物理設定檔的名稱） */
  material?: string;
  /** 布娃娃的各段、不同的布娃娃之間要不要互相碰撞，預設 false（有寫 layer 時由碰撞層的矩陣決定） */
  selfCollision?: boolean;
  /** 每一段；父段要在前面 */
  bones: RagdollBone[];
  /** 編輯器用的資料（遊戲不看） */
  editor?: Record<string, unknown>;
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isVec = (v: unknown, n: number): boolean => Array.isArray(v) && v.length === n && v.every(isNum);
const isRange = (v: unknown): boolean =>
  isVec(v, 2) && (v as number[])[0] <= (v as number[])[1] && (v as number[])[0] >= -180 && (v as number[])[1] <= 180;
const isAxis = (v: unknown): boolean => isVec(v, 3) && Math.hypot(...(v as V3)) > 1e-6;

/**
 * 檢查布娃娃設定檔；回傳所有錯誤（沒有錯誤時是空陣列）
 * @param data 讀進來的 JSON
 */
export function checkRagdollFile(data: unknown): string[] {
  if (!isObject(data)) return ['布娃娃設定檔要是 JSON 物件'];
  const errors: string[] = [];
  if (data.format !== RAGDOLL_FORMAT) errors.push(`format 要是 "${RAGDOLL_FORMAT}"`);
  if (!isNum(data.version) || data.version < 1) errors.push('version 要是正整數');
  else if (data.version > RAGDOLL_VERSION)
    errors.push(`這個布娃娃設定檔是版本 ${data.version}，比引擎支援的（${RAGDOLL_VERSION}）新，請更新引擎`);
  if (!isNum(data.totalMass) || data.totalMass <= 0) errors.push('totalMass 要是大於 0 的數字（公斤）');
  for (const k of ['model', 'layer', 'material'])
    if (data[k] !== undefined && typeof data[k] !== 'string') errors.push(`${k} 要是文字`);
  if (data.selfCollision !== undefined && typeof data.selfCollision !== 'boolean')
    errors.push('selfCollision 要是 true 或 false');
  if (!Array.isArray(data.bones) || !data.bones.length) {
    errors.push('bones 要是陣列，至少有一段（骨盆）');
    return errors;
  }
  const seen = new Set<string>();
  data.bones.forEach((b, i) => {
    if (!isObject(b) || typeof b.bone !== 'string' || !b.bone) {
      errors.push(`bones[${i}] 要是物件，要有 bone（骨頭名稱）`);
      return;
    }
    const at = `「${b.bone}」`;
    if (seen.has(b.bone)) errors.push(`${at}重複了`);
    if (i === 0) {
      if (b.parent !== undefined) errors.push(`${at}是第一段（根），不能有 parent`);
    } else {
      if (typeof b.parent !== 'string') errors.push(`${at}缺少 parent（只有第一段是根）`);
      else if (!seen.has(b.parent)) errors.push(`${at}的 parent「${b.parent}」要寫在它前面`);
      const j = b.joint;
      if (!isObject(j) || (j.type !== 'ball' && j.type !== 'hinge'))
        errors.push(`${at}的 joint.type 要是 ball 或 hinge`);
      else {
        if (!isAxis(j.axis)) errors.push(`${at}的 joint.axis 要是方向 [x, y, z]`);
        if (j.swing !== undefined && !(isNum(j.swing) && j.swing >= 0 && j.swing <= 179))
          errors.push(`${at}的 joint.swing 要是 0～179 度`);
        if (j.twist !== undefined && !isRange(j.twist))
          errors.push(`${at}的 joint.twist 要是 [最小, 最大]（-180～180 度）`);
        if (j.limits !== undefined && !isRange(j.limits))
          errors.push(`${at}的 joint.limits 要是 [最小, 最大]（-180～180 度）`);
      }
    }
    seen.add(b.bone);
    if (!isVec(b.rest, 4) || Math.abs(Math.hypot(...(b.rest as number[])) - 1) > 0.01)
      errors.push(`${at}的 rest 要是四元數 [x, y, z, w]`);
    if (b.direction !== undefined && !isAxis(b.direction)) errors.push(`${at}的 direction 要是方向 [x, y, z]`);
    if (b.offset !== undefined && !isVec(b.offset, 3)) errors.push(`${at}的 offset 要是 [x, y, z]`);
    if (!isNum(b.mass) || b.mass <= 0) errors.push(`${at}的 mass 要大於 0`);
    if (b.shape === 'box') {
      if (!isVec(b.size, 3) || (b.size as number[]).some((n) => n <= 0))
        errors.push(`${at}的 size 要是大於 0 的 [x, y, z]`);
    } else if (b.shape === 'capsule' || b.shape === 'sphere') {
      if (!isNum(b.radius) || b.radius <= 0) errors.push(`${at}的 radius 要大於 0`);
      if (b.shape === 'capsule' && (!isNum(b.length) || b.length < 0)) errors.push(`${at}的 length 不能是負的`);
    } else errors.push(`${at}的 shape 要是 capsule、box、sphere`);
  });
  if (data.editor !== undefined && !isObject(data.editor)) errors.push('editor 要是物件');
  return errors;
}

/**
 * 讀取布娃娃設定檔（文字或已經解析的 JSON）；不正確時丟出錯誤（列出全部的問題）
 * @param input 檔案內容
 */
export function parseRagdollFile(input: string | unknown): RagdollFile {
  let data: unknown = input;
  if (typeof input === 'string') {
    try {
      data = JSON.parse(input);
    } catch (error) {
      throw new Error(`不是正確的 JSON：${(error as Error).message}`);
    }
  }
  const errors = checkRagdollFile(data);
  if (errors.length) throw new Error(errors.join('\n'));
  return data as RagdollFile;
}

/**
 * 布娃娃設定檔轉成文字（數字取到小數四位，數字陣列寫在同一行）
 * @param file 布娃娃設定
 */
export function stringifyRagdollFile(file: RagdollFile): string {
  const { editor, ...rest } = file;
  const out = { ...rest, ...(editor && Object.keys(editor).length ? { editor } : {}) };
  const round = (_k: string, v: unknown) => (typeof v === 'number' ? Math.round(v * 1e4) / 1e4 + 0 : v);
  const text = JSON.stringify(out, round, 2);
  return `${text.replace(/\[\s+([-\d.e,\s]+?)\s+\]/g, (_m, inner: string) => `[${inner.split(/,\s*/).join(', ')}]`)}\n`;
}

// ───────── 載入與快取 ─────────

const normalize = (url: string) => url.replace(/^\.?\//, '');
const cache = new Map<string, Promise<RagdollFile>>();

/**
 * 下載布娃娃設定檔（同一個網址只下載一次）
 * @param url 網址（相對於 public，例如 'physics/ragdolls/soldier.ragdoll.json'）
 */
export function loadRagdollFile(url: string): Promise<RagdollFile> {
  const key = normalize(url);
  let p = cache.get(key);
  if (!p) {
    p = fetch(key, { cache: 'no-cache' })
      .then((r) => {
        if (!r.ok) throw new Error(`下載布娃娃設定檔 ${key} 失敗（${r.status}）`);
        return r.text();
      })
      .then((text) => {
        try {
          return parseRagdollFile(text);
        } catch (error) {
          throw new Error(`布娃娃設定檔 ${key} 不正確：${(error as Error).message}`);
        }
      });
    cache.set(key, p);
    // 失敗的不留著：下一次再試
    p.catch(() => cache.get(key) === p && cache.delete(key));
  }
  return p;
}

/**
 * 直接登記布娃娃設定的內容（不用下載；程式產生的設定、編輯器預覽、測試用）
 * @param url 網址（Ragdoll 的 src 寫的）
 * @param file 布娃娃設定
 */
export function registerRagdollFile(url: string, file: RagdollFile): void {
  cache.set(normalize(url), Promise.resolve(parseRagdollFile(file)));
}

// Vite 開發伺服器：設定檔存檔後，下一次變成布娃娃時用新的（打包後整段會被去掉）
if (import.meta.hot)
  import.meta.hot.on('hero:file-changed', (data: { path: string }) => {
    if (data.path.endsWith('.ragdoll.json')) cache.delete(normalize(data.path));
  });
