/**
 * 場景檔的 Web Worker：很大的 XML 場景檔在這裡解析成資料（sceneXmlToData），主執行緒不用等。
 * 檢查內容（parseSceneFile）還是在主執行緒上做（錯誤說明和直接解析一樣）。
 *
 * 訊息：xml { id, text } → data { id, data } 或 error { id, message }
 */
import { sceneXmlToData } from './SceneXml';

/** 主執行緒送來的訊息 */
export interface SceneXmlRequest {
  id: number;
  text: string;
}

/** 回給主執行緒的訊息 */
export type SceneXmlResponse =
  | { type: 'data'; id: number; data: Record<string, unknown> }
  | { type: 'error'; id: number; message: string };

interface WorkerScope {
  postMessage(message: SceneXmlResponse): void;
  addEventListener(type: 'message', fn: (e: MessageEvent<SceneXmlRequest>) => void): void;
}
const scope = self as unknown as WorkerScope;

scope.addEventListener('message', (e) => {
  const { id, text } = e.data;
  try {
    scope.postMessage({ type: 'data', id, data: sceneXmlToData(text) });
  } catch (err) {
    scope.postMessage({ type: 'error', id, message: (err as Error)?.message ?? String(err) });
  }
});
