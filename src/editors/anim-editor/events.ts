/**
 * 動畫編輯器「事件」模式的資料處理（不碰畫面）：新檔案、檢查、顯示文字、排序、在遊戲裡使用的程式。
 * 檔案格式見 src/animation/eventsFile.ts。
 */
import {
  ANIMEV_FILE_FORMAT,
  ANIMEV_FILE_VERSION,
  type AnimEventsFile,
  type AnimationEventDef,
} from '../../animation/eventsFile';
import type { Issue } from './model';

/** 時間軸對齊的格數（每秒 30 格） */
export const FPS = 30;

/** 片段的名稱與長度（預覽的模型裡的） */
export interface ClipInfo {
  name: string;
  duration: number;
}

/** 新的事件檔案（沒有事件） */
export function newEventsFile(): AnimEventsFile {
  return { format: ANIMEV_FILE_FORMAT, version: ANIMEV_FILE_VERSION, clips: {} };
}

/** 對齊到格（1/30 秒），去掉浮點誤差 */
export const snapTime = (t: number) => Math.max(0, Math.round(t * FPS) / FPS);

/** 秒數顯示到小數三位 */
export const fmtTime = (t: number) => String(Math.round(t * 1000) / 1000);

/** 事件在時間軸上的文字：step（left） */
export function eventLabel(ev: AnimationEventDef): string {
  const extra = ev.string || (ev.int !== undefined ? String(ev.int) : ev.float !== undefined ? fmtTime(ev.float) : '');
  return `${ev.sound ? '♪ ' : ''}${ev.name || '（沒有名稱）'}${extra ? `（${extra}）` : ''}`;
}

/**
 * 片段的事件依時間排序（同時間保持原本的順序）；回傳 keep 排序後的索引
 * @param list 事件（直接修改）
 * @param keep 要追蹤的事件
 */
export function sortEvents(list: AnimationEventDef[], keep?: AnimationEventDef): number {
  const order = new Map(list.map((e, i) => [e, i]));
  list.sort((a, b) => a.time - b.time || order.get(a)! - order.get(b)!);
  return keep ? list.indexOf(keep) : -1;
}

/** 片段的事件（沒有時建立空陣列） */
export function eventsOf(file: AnimEventsFile, clip: string): AnimationEventDef[] {
  file.clips[clip] ??= [];
  return file.clips[clip];
}

/** 拿掉沒有事件的片段（存檔前） */
export function pruneEmpty(file: AnimEventsFile): void {
  for (const [clip, list] of Object.entries(file.clips)) if (!list.length) delete file.clips[clip];
}

/**
 * 加一個事件；回傳排序後的索引
 * @param file 事件檔案（直接修改）
 * @param clip 片段名稱
 * @param time 秒
 * @param name 名稱（預設用這個片段最後一個事件的名稱，沒有時 event）
 */
export function addEvent(file: AnimEventsFile, clip: string, time: number, name?: string): number {
  const list = eventsOf(file, clip);
  const ev: AnimationEventDef = { time, name: name ?? list[list.length - 1]?.name ?? 'event' };
  list.push(ev);
  return sortEvents(list, ev);
}

/**
 * 檢查事件
 * @param file 事件檔案
 * @param clips 預覽模型裡的片段（還沒載入是 null：不檢查片段與長度）
 * @param sounds 專案裡的音效（還沒讀到是 null：不檢查音效）
 */
export function checkEvents(
  file: AnimEventsFile,
  clips: readonly ClipInfo[] | null,
  sounds: readonly string[] | null,
): Issue[] {
  const out: Issue[] = [];
  for (const [clip, list] of Object.entries(file.clips)) {
    if (!list.length) continue;
    const info = clips?.find((c) => c.name === clip);
    if (clips && !info) out.push({ level: 'warn', message: `預覽的模型裡沒有片段「${clip}」`, clip });
    list.forEach((ev, event) => {
      const at = { clip, event };
      if (!ev.name.trim()) out.push({ level: 'error', message: '事件沒有名稱', ...at });
      if (info && ev.time > info.duration + 1e-6)
        out.push({
          level: 'warn',
          message: `時間 ${fmtTime(ev.time)} 秒超過片段的長度（${fmtTime(info.duration)} 秒），不會觸發`,
          ...at,
        });
      if (ev.sound && sounds && !sounds.includes(ev.sound.replace(/^\.?\//, '')))
        out.push({ level: 'warn', message: `找不到音效 ${ev.sound}`, ...at });
    });
  }
  return out;
}

/**
 * 「在遊戲裡使用」的範例程式（依這個檔案的事件名稱產生）
 * @param file 事件檔案
 * @param path 檔案的網址（anims/soldier.animev.json）
 */
export function eventsUsageCode(file: AnimEventsFile, path: string): string {
  const names = [...new Set(Object.values(file.clips).flatMap((l) => l.map((e) => e.name)))];
  const lines = [
    '// 場景檔（3D 場景編輯器的「動畫」元件選「事件」也可以）：',
    `// <Animator events="${path}"/>`,
    '',
    "import { AnimationClipEvent } from '@engine/animation';",
    '',
    'world.events.on(AnimationClipEvent, ({ entity, clip, name, int, float, string }) => {',
    '  if (entity !== 角色) return;',
  ];
  for (const n of names.length ? names : ['step'])
    lines.push(`  if (name === '${n}') console.log('${n}', clip, int, float, string);`);
  lines.push('});', '// 有 sound 的事件：裝了 AudioPlugin 時會自動在角色的位置播放');
  return lines.join('\n');
}
