/**
 * 很大的 XML 場景檔在 Web Worker 裡解析（scene.worker.ts）：結果和直接解析一樣；XML 有錯時錯誤說明一樣；
 * 小檔案、沒有 Worker 時直接解析。假的 Worker 在同一個執行緒裡執行真的 scene.worker.ts。
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { loadSceneFile, parseSceneFile } from '../src/scene';
import { stringifySceneXml } from '../src/scene/SceneXml';
import { SCENE_WORKER_MIN } from '../src/scene/sceneWorker';

type Listener = (e: { data: unknown }) => void;
let loads = 0;
let sent = 0;

class FakeWorker {
  private readonly toMain: Listener[] = [];
  private readonly toWorker: Listener[] = [];
  private readonly loaded: Promise<unknown>;
  constructor() {
    const scope = {
      postMessage: (data: unknown) => setTimeout(() => this.toMain.forEach((fn) => fn({ data }))),
      addEventListener: (_t: string, fn: Listener) => this.toWorker.push(fn),
    };
    vi.stubGlobal('self', scope);
    this.loaded = import(/* @vite-ignore */ `../src/scene/scene.worker.ts?w=${++loads}`);
  }
  addEventListener(type: string, fn: Listener): void {
    if (type === 'message') this.toMain.push(fn);
  }
  postMessage(data: unknown): void {
    sent++;
    void this.loaded.then(() => setTimeout(() => this.toWorker.forEach((fn) => fn({ data }))));
  }
  terminate(): void {}
}

function bigScene(n: number): string {
  const entities = Array.from({ length: n }, (_, i) => ({
    id: `e${i}`,
    name: `方塊 ${i}`,
    components: { Transform: { position: [i, 0, -i], scale: [1, 2, 1] } },
  }));
  return stringifySceneXml(parseSceneFile({ format: 'hero-scene', version: 1, entities }));
}

function serve(files: Record<string, string>) {
  vi.stubGlobal('fetch', async (u: string) =>
    files[u] !== undefined ? new Response(files[u]) : new Response('', { status: 404 }),
  );
}

describe('場景檔在 Worker 裡解析', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sent = 0;
  });

  test('很大的 XML：送去 Worker 解析，結果和直接解析一樣', async () => {
    const xml = bigScene(800);
    expect(xml.length).toBeGreaterThan(SCENE_WORKER_MIN);
    vi.stubGlobal('Worker', FakeWorker);
    serve({ 'scenes/big.xml': xml });
    const data = await loadSceneFile('scenes/big.xml');
    expect(sent).toBe(1);
    const direct = parseSceneFile(xml);
    expect(data.entities).toEqual(direct.entities);
    expect(data.entities).toHaveLength(800);
  });

  test('XML 有錯：錯誤說明和直接解析一樣（有行號）', async () => {
    const xml = bigScene(800).replace('</Scene>', '<Entity id="x">');
    vi.stubGlobal('Worker', FakeWorker);
    serve({ 'scenes/bad.xml': xml });
    let direct = '';
    try {
      parseSceneFile(xml);
    } catch (e) {
      direct = (e as Error).message;
    }
    await expect(loadSceneFile('scenes/bad.xml')).rejects.toThrow(direct);
  });

  test('小檔案、沒有 Worker：直接解析', async () => {
    vi.stubGlobal('Worker', FakeWorker);
    serve({ 'scenes/small.xml': bigScene(3) });
    expect((await loadSceneFile('scenes/small.xml')).entities).toHaveLength(3);
    expect(sent).toBe(0);
    vi.stubGlobal('Worker', undefined);
    serve({ 'scenes/big.xml': bigScene(800) });
    expect((await loadSceneFile('scenes/big.xml')).entities).toHaveLength(800);
    expect(sent).toBe(0);
  });
});
