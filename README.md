# Hero Engine

HERO 遊戲引擎 = Threejs 繪圖引擎 x Claude 引擎實作 x William77 組織與規劃

以 TypeScript 撰寫、建立在 [three.js](https://threejs.org/) 之上的網頁 3D 遊戲引擎，用 WebGPU 繪製（瀏覽器不支援時自動改用 WebGL2），自訂著色器與後製特效用 TSL 節點。採用 ECS（實體、元件、系統）架構，功能以外掛形式組合，內建場景、介面、著色器與音效編輯器，遊戲可以發佈成網頁版、macOS App、Windows App、Android App 或 iOS App。

**免費開源**：採用 [MIT 授權](LICENSE)，可以自由使用、修改、散布，也可以用來製作商業遊戲。

![遊戲DEMO](readme/demo.png)
![專案頁面](readme/portal.png)
![3D場景編輯](readme/scene3d.png)
![2D介面編輯](readme/ui2d.png)
![著色器編輯](readme/shader.png)
![音效編輯](readme/se.png)

## 功能

| 模組                 | 說明                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------- |
| `core`               | 引擎主體、外掛系統、遊戲迴圈                                                            |
| `ecs`                | 實體、元件、系統、資源                                                                  |
| `scene`              | 父子關係、Transform、場景檔（XML）與預製物件                                            |
| `render`             | 繪製（WebGPU／WebGL）、陰影、動態解析度、繪製圖層                                       |
| `postfx` / `shaders` | 後製效果、自訂著色器與節點圖材質                                                        |
| `animation`          | 補間、時間軸、動畫狀態機                                                                |
| `openbone`           | OpenBone 骨骼動畫（.obonb／.obon）：骨架、網格變形、IK、動畫狀態機，介面裡用 `<UIOpenBone>` |
| `physics`            | 物理（[Rapier](https://rapier.rs/)）：剛體、碰撞層、物理材質、關節                                |
| `ragdoll`            | 布娃娃：角色倒下時由物理控制骨頭，再混回動畫                                                  |
| `terrain`            | 地形：高度圖、貼圖混合、植被，搭配物理的高度場碰撞體與尋路格子                          |
| `particles`          | 粒子系統                                                                                |
| `audio`              | 音效與 3D 音效                                                                          |
| `input`              | 鍵盤、滑鼠、觸控、按鍵綁定                                                              |
| `assets`             | 資源載入與管理                                                                          |
| `scripts`            | 掛在實體上的腳本                                                                        |
| `ai`                 | 行為樹、狀態機、找路（NavGrid）、轉向、感知                                             |
| `procgen`            | 程序生成：賽道、地城、城市街道的生成器，烘焙成預製物件或執行時生成                        |
| `ui2d` / `ui3d`      | 2D 介面（XML、[Yoga](https://www.yogalayout.dev/) 排版、RWD、小地圖）與 3D 空間中的介面 |
| `web3d`              | 3D 空間中的真正網頁（iframe 或 HTML，前面的物體會擋住網頁） |
| `text3d`             | 3D 文字                                                                                 |
| `network`            | 多人連線（WebSocket，搭配轉送伺服器）                                                   |
| `plugins`            | 套件管理（`PluginManager`），例如 `@engine/packages/perf-monitor`、`@engine/packages/d3-chart`（d3.js 互動圖表）、`@engine/packages/opencv`（opencv.js 電腦視覺）、`@engine/packages/camkit`（體感：用一般的攝影機辨識上半身的姿勢（舉手、指向、傾斜、前後、低頭，model 還有交叉、拉弓、摸頭、摸肩）、手勢（揮手、四個方向的滑動、斜劈、點頭、搖頭、拍手，model 還有出拳）、雙手方向盤、手形與捏（`fingers: true`，MediaPipe 手部模型）、虛擬按鈕，`<UICamView>`、`<UICamButton>`、`'Cam:'` 動作綁定；偵測方式 classic（背景相減＋膚色）或 model（MediaPipe 身體關鍵點，用到時才下載）；影像處理封裝在套件裡） |

## 需求

- Node.js（建議 v20 以上）
- 發佈 macOS App 時另外需要 macOS 與 [Rust](https://rustup.rs)
- 發佈 Android App 時需要 rustup（加上 `aarch64-linux-android` 目標）與 Android Studio 的 SDK、NDK
- 發佈 iOS App 時需要 macOS、Xcode、rustup（加上 iOS 目標）、iOS 平台（模擬器系統）、xcodegen 與 CocoaPods（見使用手冊「打包發佈」）
- 發佈 Windows App 時需要 Rust；在 macOS 上跨平台編譯另外需要 rustup 的 Windows 目標、cargo-xwin、lld、NSIS（見使用手冊「打包發佈」）

## 快速開始

```sh
npm install
node hero dev          # 預覽目前選擇的專案（預設 official-demo-000-start）
```

開發伺服器啟動後可以開啟：

| 網址             | 用途                         |
| ---------------- | ---------------------------- |
| `/`              | 遊戲畫面                     |
| `/portal`        | 入口頁：切換、新增、匯入（別人的）、刪除、打包專案 |
| `/s3d-editor`    | 3D 場景編輯器                |
| `/ui-editor`     | 2D 介面編輯器                |
| `/shader-editor` | 著色器編輯器                 |
| `/material-editor` | 材質編輯器（`.material.json`）：PBR、不受光照、卡通、節點圖的實例 |
| `/physics-editor` | 物理編輯器：碰撞層、物理材質、重力、布娃娃 |
| `/runtime-inspector` | 執行期檢查器：連到執行中的遊戲，看、改實體與元件並寫回場景檔，在畫面上點選，行為樹與動畫狀態機即時除錯，暫停、逐幀，開關系統 |
| `/profiler` | 效能分析器：每幀各系統的時間、GPU 時間、繪製呼叫、三角形與記憶體的圖表，最耗資源的物件與貼圖，最佳化建議 |
| `/asset-browser` | 資源瀏覽器：`public/` 所有檔案的縮圖、預覽、大小、被哪裡用到，找出沒用到與重複的檔案，壓縮貼圖（WebP、KTX2）與模型（meshopt），都可以復原 |
| `/se-editor`     | 音效編輯器                   |
| `/p-editor`      | 粒子編輯器                   |
| `/bt-editor`     | 行為樹編輯器（AI）           |
| `/obone-viewer`  | OpenBone 骨骼動畫預覽器      |
| `/doc`           | 使用手冊與 API 參考          |

## 專案指令（`node hero`）

```sh
node hero create <專案名稱>   # 建立空專案 projects/<專案名稱>/
node hero select [專案名稱]   # 選擇要預覽、編譯的專案（不給名稱時列出所有專案）
node hero remove <專案名稱>   # 刪除專案（需輸入名稱確認，無法復原）
node hero dev                 # 預覽目前選擇的專案
node hero build [--web|--mac|--win|--android|--ios] # 檢查後發佈：網頁版（預設）、macOS App、Windows App、Android App、iOS App（加 -f：打開時全螢幕）
node hero install --android   # 把打包好的 APK 安裝到 Android 模擬器並打開（沒開模擬器時自動啟動）
node hero install --ios       # 把打包好的 .app 安裝到 iOS 模擬器並打開（只能在 macOS 上）
node hero api                 # 產生引擎的 API 列表（tips/api.txt）
```

- 專案名稱只能用小寫英文、數字和連字號（`-`），並以英文或數字開頭。
- `dev`、`build` 後面的其他參數會交給 Vite，例如 `node hero dev --port 3000`。
- 暫時改用別的專案：`PROJECT=名稱 node hero dev`。

### 發佈

`node hero build` 會依序執行格式與程式檢查（Biome）、型別檢查（tsc）、測試（Vitest），全部通過才打包：

| 參數            | 輸出                                                                                                      |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| `--web`（預設） | `dist/<專案名稱>/web/`                                                                                    |
| `--mac`         | `dist/<專案名稱>/mac/<專案名稱>.app`（以 [Tauri](https://tauri.app/) 包裝；第一次編譯 Rust 套件會比較久） |
| `--mac -f`      | 同上，App 打開時就是全螢幕（`-f` 同 `--fullscreen`；玩家可以按 ⌃⌘F 離開）                                |
| `--win`         | `dist/<專案名稱>/win/`：安裝程式 `<專案名稱>-setup.exe` 與免安裝的 `<專案名稱>.exe`                        |
| `--win -f`      | 同上，App 打開時就是全螢幕（Alt+F4 關閉）                                                                 |
| `--android`     | `dist/<專案名稱>/android/`：測試用 APK；專案有 `android-signing.properties` 時輸出上架用 AAB 與 APK        |
| `--android -f`  | 同上，隱藏狀態列與導覽列                                                                                  |
| `--ios`         | `dist/<專案名稱>/ios/`：模擬器用 `<專案名稱>-simulator.app`；專案有 `ios-signing.properties` 時是 iPhone 用的 `<專案名稱>.ipa` |
| `--ios -f`      | 同上，隱藏狀態列                                                                                          |

App 的圖示：專案目錄放 `icon.png`（建議 1024×1024）就會使用，否則用引擎預設圖示。

## npm scripts

```sh
npm run dev        # 同 node hero dev
npm run build      # 同 node hero build
npm run typecheck  # 型別檢查
npm test           # 執行測試（Vitest）
npm run lint       # 程式檢查（Biome）
npm run format     # 格式化
npm run fix        # 自動修正格式與可修正的問題
npm run check      # CI 用的完整檢查
npm run relay      # 啟動多人連線的轉送伺服器（預設連接埠 8787，可用 PORT 改）
```

## 撰寫遊戲

每個遊戲是 `projects/` 底下的一個專案：

```
projects/<專案名稱>/
├── index.html              頁面（<title> 也是 macOS App 的視窗標題）
├── tsconfig.json           沿用根目錄設定，單獨開啟資料夾時也有程式碼提示
├── src/
│   ├── engine.ts           引擎與外掛設定（要用哪些外掛）
│   └── main.ts             遊戲程式
└── public/
    ├── scenes/main.xml     場景檔（3D 場景編輯器）
    └── ui/scene.xml        介面檔（UI 編輯器）
```

引擎從 `@engine` 引用，可以用總入口，也可以分模組引用：

```ts
import * as hero from '@engine';
import { Engine } from '@engine/core';
import { RenderPlugin } from '@engine/render';

const engine = new Engine({ debug: import.meta.env.DEV });
engine.use(new RenderPlugin({ shadows: true }));
```

外掛依照順序安裝，有相依的要放在後面。完整寫法可參考 `projects/official-demo-000-start/src/engine.ts`。

### 範例專案

| 專案                              | 內容                           |
| --------------------------------- | ------------------------------ |
| `official-demo-000-start`         | 用到引擎所有功能的完整範例遊戲 |
| `official-demo-001-animation`     | 動畫：補間、時間軸、程式組的動作、程式裡定義的狀態機 |
| `official-demo-002-physics`       | 物理：剛體、材質、施力與射線、碰撞事件與碰撞層、關節（吊橋、門、繩子、升降台） |
| `official-demo-003-ui2d-ui3d`     | 2D／3D 介面、UICanvas 畫布     |
| `official-demo-004-transition`    | 場景轉場                       |
| `official-demo-005-postfx-shader` | 後製與著色器                   |
| `official-demo-006-ai`            | AI                             |
| `official-demo-007-network`       | 多人連線                       |
| `official-demo-008-d3`            | d3.js 互動圖表：12 種圖（2D 介面與 3D 看板） |
| `official-demo-009-web3d`         | 3D 網頁面板：iframe 網頁、HTML 表單放進 3D 場景 |
| `official-demo-010-particles`     | 粒子特效：粒子編輯器做的特效檔放進場景（ParticleFx）、點地面產生爆炸 |
| `official-demo-011-animodel`      | 3D 模型動畫：有骨架的 glb 片段、動畫編輯器的狀態機檔案（混合樹、上半身圖層）、腳步事件、行為樹控制動畫、布娃娃 |
| `official-demo-012-terrain`       | 地形：地形編輯器做的島（四層貼圖、樹、松樹、草、石頭）、玩家貼著地面走、AI 用地形烘焙的尋路格子繞過陡坡與海、球沿著高度場碰撞體滾下山、遊戲中挖坑堆土 |
| `official-demo-013-camkit`        | 體感（CamKit）：攝影機畫面與體感按鈕的選單（停留觸發、滑動與揮手換頁）、碰泡泡（按鈕跟著玩家擺放）、閃避（傾斜或雙手方向盤移動、低頭、舉手接星星，和鍵盤一起綁定）、兩支範例影片／攝影機、偵測方式 classic／model、偵錯圖層 |
| `official-demo-014-procgen`       | 程序生成：每一層都是新種子的地城（執行時生成，怪物沿著生成的找路網格追玩家、鑰匙與上鎖的門、出口），烘焙好的城市街道（預製物件＋`.mesh.bin`，車子用道路圖找路） |
| `hero-racing`                     | 賽車：程序生成工具烘焙的兩條賽道（T 切換）、程式產生的車身（不用 3D 建模軟體）、HDR 天空反射、跟著車子的陰影、環境光遮蔽、電影感後製（暗角、顆粒、景深）、程式合成的音效（引擎換檔、輪胎尖叫、撞牆、倒數）、街機操控與甩尾、軟牆碰撞、3 輛 AI、計圈與名次 |
| `hero-webos`                      | Hero WebOS：網頁桌面（毛玻璃視窗、工作列、開始選單、內建應用程式） |

## 目錄結構

```
.
├── hero.js            專案指令（node hero ...）
├── src/               引擎原始碼（各模組、套件 packages/、編輯器 editors/）
├── projects/          遊戲專案
├── tests/             測試（Vitest）
├── doc/               使用手冊（範例可以直接編輯、執行；見 doc/README.md）
├── tools/             Vite 外掛、專案範本、Tauri 外殼、API 產生工具
├── server/relay.mjs   多人連線的轉送伺服器
├── tips/              API 列表等參考資料（不納入版本控制）
└── dist/              發佈輸出（不納入版本控制）
```

## 使用手冊

```sh
npm run dev            # 使用手冊在 http://localhost:5173/doc（和遊戲同一個開發伺服器；入口頁的「文件」也能打開）
```

手冊分成「說明文件」與「API」兩個分頁。API 參考是從引擎原始碼自動產生的，每個 API 都有可以編輯、執行的範例。詳見 [`doc/README.md`](doc/README.md)。

## 授權

Hero Engine 是免費的開源軟體，採用 [MIT 授權](LICENSE)：

- ✅ 可以免費用於個人或商業專案
- ✅ 可以修改、重新散布原始碼
- ✅ 用 Hero Engine 製作的遊戲不需要開源
- 📌 唯一的條件：散布引擎的原始碼或其大部分內容時，要保留 LICENSE 裡的版權聲明與授權條文

軟體依「現狀」提供，不附帶任何保證。

使用的第三方套件各有自己的授權（three.js、Rapier、Yoga、lil-gui 等），請參閱 `node_modules` 中各套件的授權檔。OpenBone 骨骼動畫（`@engine/openbone`）是引擎自己的程式（MIT）；opencv.js 與 MediaPipe（含姿勢模型、手部模型）是 Apache License 2.0，發布用到它們的遊戲時要附上授權條文與 NOTICE；MediaPipe 會把使用統計（不含影像）傳給 Google，詳見使用手冊「簡介」的「授權」。
