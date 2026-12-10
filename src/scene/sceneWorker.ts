/**
 * 場景檔的 Web Worker（scene.worker.ts）在主執行緒這邊的介面：很大的 XML（SCENE_WORKER_MIN 以上）才送過去，
 * 小檔案直接解析比較快（送過去、送回來也要時間）。整個網頁共用一個 Worker，用到時才啟動；
 * 不能用 Worker、Worker 出錯時傳回 null，呼叫的地方自己解析。
 */
import type { SceneXmlRequest, SceneXmlResponse } from './scene.worker';

/** 多大的 XML 才送去 Worker 解析（字元數） */
export const SCENE_WORKER_MIN = 64 * 1024;

let worker: Worker | null = null;
let broken = false;
let nextId = 0;
const waiting = new Map<number, (r: SceneXmlResponse | null) => void>();

function fail(): void {
  broken = true;
  worker?.terminate();
  worker = null;
  for (const w of waiting.values()) w(null);
  waiting.clear();
}

/**
 * 在 Worker 裡把 XML 場景檔解析成資料（還沒檢查內容）
 * @returns 資料；XML 有錯時丟出錯誤；不能用 Worker 時 null
 */
export async function sceneXmlInWorker(text: string): Promise<Record<string, unknown> | null> {
  if (broken || typeof Worker === 'undefined' || text.length < SCENE_WORKER_MIN) return null;
  if (!worker) {
    const w = (worker = new Worker(new URL('./scene.worker.ts', import.meta.url), { type: 'module' }));
    w.addEventListener('message', (e: MessageEvent<SceneXmlResponse>) => {
      const done = waiting.get(e.data.id);
      waiting.delete(e.data.id);
      done?.(e.data);
    });
    w.addEventListener('error', (e) => {
      e.preventDefault();
      console.warn(`[scene] 場景檔的 Worker 出錯，之後在主執行緒上解析：${e.message}`);
      fail();
    });
  }
  const id = ++nextId;
  const r = await new Promise<SceneXmlResponse | null>((resolve) => {
    waiting.set(id, resolve);
    worker!.postMessage({ id, text } satisfies SceneXmlRequest);
  });
  if (!r) return null;
  if (r.type === 'error') throw new Error(r.message);
  return r.data;
}
