# WebOS 檢查工具

Hero WebOS（`projects/hero-webos`）的自動檢查。腳本自己編譯、自己提供網頁，**不用開發伺服器**，也不會動 `node hero dev` 的 `.vite` 快取（編譯快取與結果都在系統暫存資料夾的 `hero-webos-check/`）。

| 腳本         | 做什麼                                                                                                                                                         | 瀏覽器                                |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `e2e.mjs`    | 功能檢查：開關視窗、記事本存檔與取代、檔案、小畫家復原、瀏覽器分頁書籤、工作列、放大縮小、貼齊、Alt+\`、換主題、鍵盤、重新整理後恢復。任何一項失敗時結束碼是 1 | Chrome（無畫面）                      |
| `perf.mjs`   | 效能：平常、拖曳視窗、縮放視窗、開關視窗、開始選單、沒有毛玻璃時，每幀的平均／95%／最慢（毫秒）                                                                | WebKit（Safari 的核心，會開一個視窗） |
| `themes.mjs` | 四種設計系統 × 淺色／深色的截圖（視窗、開始選單）                                                                                                              | Chrome（無畫面）                      |

## 準備

需要 `playwright-core` 和瀏覽器（專案沒有把它列為相依套件）：

```sh
npm i -D playwright-core
npx playwright install webkit       # perf.mjs 用；Chrome 用電腦上安裝的 Google Chrome
```

或不裝進專案：把 `playwright-core` 裝在別的地方，用環境變數指過去：

```sh
PLAYWRIGHT_CORE=/某處/node_modules/playwright-core/index.mjs node tools/webos-check/e2e.mjs
```

## 執行

```sh
node tools/webos-check/e2e.mjs
node tools/webos-check/perf.mjs
node tools/webos-check/themes.mjs
SKIP_BUILD=1 node tools/webos-check/e2e.mjs   # 沿用上次的編譯結果（只改了檢查腳本時）
```

截圖存在系統暫存資料夾的 `hero-webos-check/shots/`（macOS 是 `$TMPDIR/hero-webos-check/shots/`）。

## 自己寫檢查

`lib.mjs` 提供：

- `build()`：編譯 WebOS
- `open({ browser, headed, width, height, settings })`：開瀏覽器、清掉之前的資料、套用設定（例如 `{ design: 'carbon', mode: 'dark' }`），回傳 `{ browser, page, errors }`
- `place(page, { 應用程式id: [x, y] })`：把視窗移到指定位置
- `frames(page, async () => { … })`：量這段時間的幀時間
- `shotPath(名稱)`：截圖的路徑

頁面裡的 `window.webos` 有 `ui`、`wm`（視窗管理）、`shell`、`settings`、`applyTheme`；網頁應用程式用 `page.frames()` 找（網址含 `/apps/<id>/`）。
