/**
 * 載入畫面（index.html 的 #loading）：程式一下載就顯示，main.ts 依序做每個步驟，全部好了才淡出、出現 GO。
 *
 * 步驟（和 index.html 的清單一樣）：遊戲程式 → 引擎與介面 → 賽道資料 → 天空與場景 → 音效與音樂 →
 * 賽道與車子 → 地形與植被 → 貼圖 → 編譯著色器 → 準備畫面。
 * 每個步驟有權重（大約花的時間），進度條是完成的權重加上目前步驟的部分進度。
 * 出錯時顯示錯誤與「重新整理」按鈕，不會卡在一個看不出原因的畫面。
 */

/** 步驟：id、顯示的文字、權重 */
const STEPS = [
  ['code', '下載遊戲程式', 2],
  ['engine', '啟動引擎與介面', 1],
  ['track', '下載賽道資料', 2],
  ['scene', '下載天空與場景', 2],
  ['sounds', '下載音效與音樂', 2],
  ['car', '下載車子模型', 2],
  ['build', '建立賽道與車子', 1],
  ['terrain', '產生地形與植被', 4],
  ['textures', '載入貼圖', 1],
  ['shaders', '編譯著色器', 3],
  ['warmup', '準備畫面', 1],
] as const;

/** 步驟的 id */
export type LoadingStep = (typeof STEPS)[number][0];

const total = STEPS.reduce((sum, [, , w]) => sum + w, 0);
const done = new Set<LoadingStep>();
const partial = new Map<LoadingStep, number>();
const box = typeof document !== 'undefined' ? document.getElementById('loading') : null;
const $ = (id: string) => document.getElementById(id);

/** 進度條、百分比、目前在做什麼 */
function render(now?: string): void {
  if (!box) return;
  let sum = 0;
  for (const [id, , w] of STEPS) sum += done.has(id) ? w : w * (partial.get(id) ?? 0);
  const pct = Math.min(100, Math.round((sum / total) * 100));
  ($('loadingFill') as HTMLElement).style.width = `${pct}%`;
  ($('loadingPct') as HTMLElement).textContent = `${pct}%`;
  box.setAttribute('aria-valuenow', String(pct));
  if (now) ($('loadingNow') as HTMLElement).textContent = now;
  for (const li of box.querySelectorAll<HTMLElement>('li[data-step]')) {
    const id = li.dataset.step as LoadingStep;
    li.classList.toggle('ok', done.has(id));
    li.classList.toggle('active', !done.has(id) && (partial.has(id) || li.classList.contains('active')));
  }
}

/** 開始一個步驟（清單上轉圈圈） */
function begin(id: LoadingStep): void {
  if (!partial.has(id)) partial.set(id, 0);
  const label = STEPS.find(([s]) => s === id)![1];
  box?.querySelector(`li[data-step="${id}"]`)?.classList.add('active');
  render(`${label}…`);
}

/** 完成一個步驟（清單上打勾） */
function finishStep(id: LoadingStep): void {
  done.add(id);
  partial.delete(id);
  box?.querySelector(`li[data-step="${id}"]`)?.classList.remove('active');
  render();
}

/**
 * 做一個步驟：顯示在載入畫面上，完成時打勾；失敗時載入畫面顯示錯誤（再丟出去）
 * @param id 步驟
 * @param work 要等的事（Promise，或回傳 Promise 的函式）
 */
export async function step<T>(id: LoadingStep, work: Promise<T> | (() => Promise<T>)): Promise<T> {
  begin(id);
  try {
    const result = await (typeof work === 'function' ? work() : work);
    finishStep(id);
    return result;
  } catch (error) {
    fail(error);
    throw error;
  }
}

/**
 * 目前步驟的部分進度（例如貼圖載入了幾張）
 * @param id 步驟
 * @param fraction 0 ~ 1
 * @param detail 顯示的文字（省略時不換）
 */
export function progress(id: LoadingStep, fraction: number, detail?: string): void {
  if (done.has(id)) return;
  partial.set(id, Math.max(0, Math.min(1, fraction)));
  render(detail);
}

/**
 * 顯示這次的賽道
 * @param text 例如「賽道：山谷賽道（單程 1.6 公里）」
 */
export function setTrack(text: string): void {
  const el = box && $('loadingTrack');
  if (el) el.textContent = text;
}

/** 載入失敗：顯示錯誤與「重新整理」按鈕 */
export function fail(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const w = window as unknown as { __loadingFail?: (m: string) => void };
  w.__loadingFail?.(message);
}

/** 全部好了：進度 100%，淡出後移除 */
export async function finish(): Promise<void> {
  for (const [id] of STEPS) done.add(id);
  render('準備好了！');
  if (!box) return;
  await new Promise((r) => setTimeout(r, 250));
  box.classList.add('done');
  clearInterval((window as unknown as { __loadingTips?: number }).__loadingTips);
  setTimeout(() => box.remove(), 700);
}

/** 等到條件成立（每一幀檢查一次） */
export function until(check: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const tick = () => (check() ? resolve() : requestAnimationFrame(tick));
    tick();
  });
}

/** 等幾幀（讓畫面真的畫過幾次：第一次用到的繪製管線、陰影圖都建立好） */
export function frames(n: number): Promise<void> {
  return new Promise((resolve) => {
    let left = n;
    const tick = () => (--left <= 0 ? resolve() : requestAnimationFrame(tick));
    requestAnimationFrame(tick);
  });
}

/** 有沒有 isTexture 的物件（three.js 的貼圖） */
interface TextureLike {
  isTexture?: boolean;
  isRenderTargetTexture?: boolean;
  isDepthTexture?: boolean;
  isFramebufferTexture?: boolean;
  image?: unknown;
}

/**
 * 等場景裡所有材質用到的圖片貼圖都下載好（圖片貼圖在背景載入，載入前 image 是空的）。
 * 最多等 timeout 秒（下載失敗的貼圖不會讓遊戲進不去）
 * @param scene three.js 的場景
 * @param onProgress 已經好的、總共幾張
 * @param timeout 最多等幾秒
 */
export async function texturesLoaded(
  scene: { traverse(fn: (o: unknown) => void): void },
  onProgress: (ready: number, all: number) => void,
  timeout = 10,
): Promise<void> {
  const start = performance.now();
  for (;;) {
    const all = new Set<TextureLike>();
    scene.traverse((o) => {
      const mat = (o as { material?: unknown }).material;
      for (const m of Array.isArray(mat) ? mat : mat ? [mat] : []) {
        for (const v of Object.values(m as Record<string, unknown>)) {
          const t = v as TextureLike | null;
          if (t?.isTexture && !t.isRenderTargetTexture && !t.isDepthTexture && !t.isFramebufferTexture) all.add(t);
        }
      }
    });
    let ready = 0;
    for (const t of all) {
      const img = t.image as { complete?: boolean } | null | undefined;
      if (img && img.complete !== false) ready++;
    }
    onProgress(ready, all.size);
    if (ready >= all.size || performance.now() - start > timeout * 1000) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

// 這個檔案一執行，遊戲程式就下載好了
finishStep('code');
