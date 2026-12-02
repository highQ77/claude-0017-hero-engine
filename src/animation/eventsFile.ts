/**
 * 動畫事件檔案（public/anims/<名稱>.animev.json，動畫編輯器的「事件」模式存的檔案）。
 *
 * glTF 沒有動畫事件，所以在這裡標：片段播到某個時間點時通知遊戲（腳步聲、攻擊打中的那一格、特效）。
 *   {
 *     "format": "hero-animev",
 *     "version": 1,
 *     "clips": {
 *       "Walk": [
 *         { "time": 0.12, "name": "step", "string": "left", "sound": "sounds/step.wav", "volume": 0.6 },
 *         { "time": 0.62, "name": "step", "string": "right", "sound": "sounds/step.wav", "volume": 0.6 }
 *       ],
 *       "Attack": [{ "time": 0.4, "name": "hit", "int": 10 }]
 *     },
 *     "editor": { "model": "models/Soldier.glb" }
 *   }
 * - time 是秒（片段開始算）；name 之外的欄位都可以省略
 * - editor 只給動畫編輯器用（預覽的模型），遊戲不讀
 *
 * 遊戲裡：場景檔 <Animator events="anims/soldier.animev.json"/>，或 world.add(e, Animator, { events: '…' })，
 * 收到事件：world.events.on(AnimationClipEvent, ({ entity, name }) => …)
 */
import { compactJson } from './jsonFormat';

/** 檔案的 format 欄位 */
export const ANIMEV_FILE_FORMAT = 'hero-animev';
/** 目前的檔案版本 */
export const ANIMEV_FILE_VERSION = 1;

/** 片段上的一個事件 */
export interface AnimationEventDef {
  /** 片段播到第幾秒時觸發 */
  time: number;
  /** 事件名稱（例如 step、hit） */
  name: string;
  /** 附帶的整數 */
  int?: number;
  /** 附帶的小數 */
  float?: number;
  /** 附帶的文字 */
  string?: string;
  /** 觸發時播放的音效（網址；有 AudioPlugin 時在角色的位置播放） */
  sound?: string;
  /** 音效音量（0～1，預設 1） */
  volume?: number;
}

/** 片段名稱 → 這個片段的事件 */
export type AnimationClipEvents = Record<string, AnimationEventDef[]>;

/** 動畫編輯器用的資料（遊戲不讀） */
export interface AnimEventsEditorData {
  /** 預覽用的模型（相對 public） */
  model?: string;
}

/** 動畫事件檔案 */
export interface AnimEventsFile {
  /** 固定是 'hero-animev' */
  format: typeof ANIMEV_FILE_FORMAT;
  /** 檔案版本（目前 1） */
  version: number;
  /** 片段名稱 → 這個片段的事件（依時間排序） */
  clips: AnimationClipEvents;
  /** 動畫編輯器用的資料（遊戲不讀） */
  editor?: AnimEventsEditorData;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function parseEvent(where: string, raw: unknown): AnimationEventDef {
  if (!isObject(raw)) throw new Error(`${where}要是物件 { time, name, … }`);
  if (!isNum(raw.time) || raw.time < 0) throw new Error(`${where}的 time 要是 0 以上的秒數`);
  if (typeof raw.name !== 'string' || !raw.name.trim()) throw new Error(`${where}要有名稱（name）`);
  const out: AnimationEventDef = { time: raw.time, name: raw.name };
  if (raw.int !== undefined) {
    if (!Number.isInteger(raw.int)) throw new Error(`${where}的 int 要是整數`);
    out.int = raw.int as number;
  }
  if (raw.float !== undefined) {
    if (!isNum(raw.float)) throw new Error(`${where}的 float 要是數字`);
    out.float = raw.float;
  }
  if (raw.string !== undefined) {
    if (typeof raw.string !== 'string') throw new Error(`${where}的 string 要是文字`);
    out.string = raw.string;
  }
  if (raw.sound !== undefined && raw.sound !== '') {
    if (typeof raw.sound !== 'string') throw new Error(`${where}的 sound 要是音效的網址`);
    out.sound = raw.sound;
  }
  if (raw.volume !== undefined) {
    if (!isNum(raw.volume) || raw.volume < 0) throw new Error(`${where}的 volume 要是 0 以上的數字`);
    out.volume = raw.volume;
  }
  return out;
}

/**
 * 檢查並讀取動畫事件檔案（每個片段的事件依時間排序）
 * @param input 檔案文字，或已經解析的物件
 */
export function parseAnimEventsFile(input: unknown): AnimEventsFile {
  const data = typeof input === 'string' ? (JSON.parse(input) as unknown) : input;
  if (!isObject(data)) throw new Error('動畫事件檔案要是物件');
  if (data.format !== ANIMEV_FILE_FORMAT) throw new Error(`不是動畫事件檔案（format 要是 "${ANIMEV_FILE_FORMAT}"）`);
  const version = data.version ?? ANIMEV_FILE_VERSION;
  if (typeof version !== 'number' || version > ANIMEV_FILE_VERSION)
    throw new Error(`動畫事件檔案的版本 ${String(version)} 比引擎支援的新（${ANIMEV_FILE_VERSION}），請更新引擎`);
  const rawClips = data.clips ?? {};
  if (!isObject(rawClips)) throw new Error('clips 要是物件（片段名稱 → 事件陣列）');
  const clips: AnimationClipEvents = {};
  for (const [clip, list] of Object.entries(rawClips)) {
    if (!Array.isArray(list)) throw new Error(`片段「${clip}」的事件要是陣列`);
    const events = list.map((e, i) => parseEvent(`片段「${clip}」的第 ${i + 1} 個事件`, e));
    if (events.length) clips[clip] = events.sort((a, b) => a.time - b.time);
  }
  const file: AnimEventsFile = { format: ANIMEV_FILE_FORMAT, version: ANIMEV_FILE_VERSION, clips };
  if (isObject(data.editor) && typeof data.editor.model === 'string' && data.editor.model)
    file.editor = { model: data.editor.model };
  return file;
}

/**
 * 動畫事件檔案 → 文字（兩格縮排，短的物件、陣列寫成一行；結尾換行；存檔用）
 * @param file 動畫事件檔案
 */
export function stringifyAnimEventsFile(file: AnimEventsFile): string {
  return `${compactJson(JSON.parse(JSON.stringify(file)), '')}\n`;
}

/**
 * 載入動畫事件檔案（相對網址從網站根目錄算，例如 'anims/soldier.animev.json'）
 * @param url 檔案的網址
 */
export async function loadAnimationEvents(url: string): Promise<AnimEventsFile> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`載入動畫事件 ${url} 失敗（HTTP ${res.status}）`);
  try {
    return parseAnimEventsFile(await res.text());
  } catch (error) {
    throw new Error(`動畫事件 ${url}：${(error as Error).message}`);
  }
}
