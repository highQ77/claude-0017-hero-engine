/**
 * 日夜循環：一天裡的幾個時間點各有一個外觀預設檔（日出、正午、黃昏、夜晚…），
 * 時間在兩個時間點之間時，後製與光線在兩個預設檔之間內插；太陽的位置照實際的時間。
 *
 *   await postfx.startDayCycle({
 *     keys: [{ hour: 6, preset: 'postfx/dawn.postfx.json' }, { hour: 12, preset: 'postfx/noon.postfx.json' }, …],
 *     hour: 8, secondsPerHour: 30,
 *   });
 *   postfx.dayCycle!.hour = 18;   // 跳到傍晚
 *
 * 場景檔：<Settings><dayCycle keys="6 postfx/dawn.postfx.json, 12 postfx/noon.postfx.json" hour="8" secondsPerHour="30"/></Settings>
 */

/** 循環裡的一個時間點 */
export interface DayCycleKey {
  /** 幾點（0～24） */
  hour: number;
  /** 外觀預設檔的路徑 */
  preset: string;
}

/** startDayCycle 的設定 */
export interface DayCycleOptions {
  /** 時間點（至少一個；順序不拘） */
  keys: DayCycleKey[];
  /** 從幾點開始（預設是第一個時間點） */
  hour?: number;
  /** 遊戲裡的一小時是幾秒（預設 60：一天 24 分鐘） */
  secondsPerHour?: number;
  /** true：時間不走（只用 hour 手動調） */
  paused?: boolean;
}

/** 進行中的日夜循環（可以直接改 hour、secondsPerHour、paused） */
export interface DayCycleState {
  /** 現在幾點（0～24） */
  hour: number;
  /** 遊戲裡的一小時是幾秒 */
  secondsPerHour: number;
  /** true：時間不走 */
  paused: boolean;
}

/**
 * 時間落在哪兩個時間點之間（跨過午夜也可以）：a、b 是 keys 的索引，k 是 0～1 的進度
 * @param hours 每個時間點的時間（已經由小到大排好）
 * @param hour 現在幾點
 */
export function dayCycleSpan(hours: number[], hour: number): { a: number; b: number; k: number } {
  const n = hours.length;
  if (n === 0) throw new Error('日夜循環至少要有一個時間點');
  if (n === 1) return { a: 0, b: 0, k: 0 };
  let a = n - 1;
  for (let i = 0; i < n; i++) if (hours[i] <= hour) a = i;
  const b = (a + 1) % n;
  const span = (((hours[b] - hours[a]) % 24) + 24) % 24 || 24;
  const into = (((hour - hours[a]) % 24) + 24) % 24;
  return { a, b, k: Math.min(1, into / span) };
}

/**
 * 場景檔的 keys 文字（"6 postfx/dawn.postfx.json, 12 postfx/noon.postfx.json"）→ 時間點；格式錯誤時拋出錯誤
 * @param text 文字
 */
export function parseDayCycleKeys(text: string): DayCycleKey[] {
  const keys = text
    .split(/[,;\n]/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((part) => {
      const m = /^(\d+(?:\.\d+)?)\s+(\S+)$/.exec(part);
      if (!m) throw new Error(`keys 的「${part}」要是「時間 預設檔」，例如 "6 postfx/dawn.postfx.json"`);
      const hour = Number(m[1]);
      if (hour > 24) throw new Error(`keys 的時間要是 0～24，收到 ${hour}`);
      return { hour, preset: m[2] };
    });
  if (!keys.length) throw new Error('keys 至少要有一個時間點');
  return keys;
}
