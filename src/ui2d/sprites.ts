/**
 * 自己畫 2D（UICanvas、Canvas 2D）時用圖集的圖：
 *   const coin = await loadSprite('ui/coin.png');      // 打包後從圖集切，開發時是原圖；格子圖的一格寫 'fx/boom.png#3'
 *   ctx.drawImage(coin, x, y);
 *   const frame = spriteFrame('coin-spin', time);     // 動畫在這個時間的那一格（圖片路徑）
 *   if (frame) ctx.drawImage(await loadSprite(frame), x, y);
 * 載入過的圖會記住，同一張只載一次（每幀呼叫 loadSprite 也沒關係，回傳同一個 Promise）。
 */
import { atlasAnimationFrame, atlasReady, loadAtlasImage } from '../core/atlas';

const cache = new Map<string, Promise<CanvasImageSource>>();
const ready = new Map<string, CanvasImageSource>();

/**
 * 載入圖片：打包後在圖集裡的圖從圖集切（和原圖一樣大）、格子圖的一格從那張圖切，其他載入原圖
 * @param url 圖片網址（相對網站根目錄）
 */
export function loadSprite(url: string): Promise<CanvasImageSource> {
  let p = cache.get(url);
  if (!p) {
    p = atlasReady().then(async () => {
      const cut = loadAtlasImage(url);
      if (cut) return (await cut).image;
      const img = new Image();
      img.src = url;
      await img.decode();
      return img;
    });
    p.then(
      (img) => ready.set(url, img),
      () => cache.delete(url),
    );
    cache.set(url, p);
  }
  return p;
}

/**
 * 已經載入好的圖（每幀畫圖時用：還沒好時回傳 null，並開始載入）
 * @param url 圖片網址
 */
export function spriteIfReady(url: string): CanvasImageSource | null {
  const img = ready.get(url);
  if (img) return img;
  void loadSprite(url).catch(() => {});
  return null;
}

/**
 * 圖集動畫在某個時間點的那一格（圖片路徑，交給 loadSprite／spriteIfReady）；沒有這個動畫時 null
 * @param name 動畫名稱（圖集設定檔 animations 的鍵）
 * @param time 從開始播放經過的秒數
 */
export function spriteFrame(name: string, time: number): string | null {
  return atlasAnimationFrame(name, time)?.image ?? null;
}
