# 編輯器

開發時用的工具，每個編輯器一個資料夾（不屬於遊戲執行期的引擎，打包遊戲時不會包含）：

| 資料夾            | 編輯器                                                                                                                                                                                              | 頁面                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `ui-editor/`      | 2D 介面（XML）編輯器                                                                                                                                                                                | `ui-editor/index.html`，開發時在 `/ui-editor.html`           |
| `s3d-editor/`     | 3D 場景編輯器（場景檔 `public/scenes/*.xml`）                                                                                                                                                       | `s3d-editor/index.html`，開發時在 `/s3d-editor.html`         |
| `shader-editor/`  | 著色器編輯器（節點式，節點圖檔 `public/shaders/*.shader.json`）                                                                                                                                     | `shader-editor/index.html`，開發時在 `/shader-editor.html`   |
| `se-editor/`      | 音效編輯器（Tone.js 合成，存成 `public/sounds/*.sfx.json` 與 `.wav`）                                                                                                                               | `se-editor/index.html`，開發時在 `/se-editor.html`           |
| `p-editor/`       | 粒子編輯器（特效檔 `public/particles/*.particle.json`，遊戲用 `loadParticleEffect` 載入）                                                                                                           | `p-editor/index.html`，開發時在 `/p-editor.html`             |
| `bt-editor/`      | 行為樹編輯器（AI，`public/ai/*.bt.json`，遊戲用 `loadBehaviorTree` 或 `<Brain src>` 載入）                                                                                                          | `bt-editor/index.html`，開發時在 `/bt-editor.html`           |
| `anim-editor/`    | 動畫編輯器：狀態機（`public/anims/*.animsm.json`：混合樹、圖層與骨骼遮罩）與事件（`*.animev.json`），預覽可以看根骨骼位移                                                                           | `anim-editor/index.html`，開發時在 `/anim-editor.html`       |
| `terrain-editor/` | 地形編輯器（`public/terrain/*.terrain.json` ＋ 高度圖、貼圖混合的 PNG）：升高、降低、平滑、整平、雜訊筆刷，畫貼圖層，依高度、坡度自動上色                                                           | `terrain-editor/index.html`，開發時在 `/terrain-editor.html` |
| `postfx-editor/`  | 後製／調色預設編輯器（`public/postfx/*.postfx.json`、LUT `public/postfx/luts/`）：色調映射、光暈、景深、調色、LUT，遊戲用 `postfx.apply` 切換                                                       | `postfx-editor/index.html`，開發時在 `/postfx-editor.html`   |
| `atlas-editor/`   | 貼圖／圖集編輯器（`public/atlases/*.atlas.json`）：哪些小圖在發布時打包成圖集、九宮格、中心點、格子圖、影格動畫，試打包與 TexturePacker 匯出                                                        | `atlas-editor/index.html`，開發時在 `/atlas-editor.html`     |
| `procgen-editor/` | 程序生成工具（`public/procgen/*.procgen.json`）：賽道、地城、城市街道的生成器，調參數、換種子、2D 配置與 3D 預覽、檢查，烘焙成預製物件與 `.mesh.bin` 網格檔；賽道可以配合地形（地形讓路或跟著起伏） | `procgen-editor/index.html`，開發時在 `/procgen-editor.html` |
| `obone-viewer/`   | OpenBone 骨骼動畫預覽器（`.obonb`／`.obon`；UI2D 上層／UI2D／UI2D 下層、3D 場景裡的 UI3D、3D 場景下層五個畫面）                                                                                     | `obone-viewer/index.html`，開發時在 `/obone-viewer.html`     |
| `build-editor/`   | 建置與發布設定（`projects/<專案>/build.json`：App 名稱、版本號、識別碼、圖示、啟動畫面、各平台設定；簽章；直接打包）                                                                                | `build-editor/index.html`，開發時在 `/build-editor.html`     |
| `portal/`         | 入口頁：列出專案，點一下切換；也能新增、刪除專案（同 `node hero select／create／remove`）                                                                                                           | `portal/index.html`，開發時在 `/portal.html`                 |

3D 場景編輯器工具列的 📁 選單可以切換專案（`tools/project.ts` 的 `/__projects`：開發伺服器換成那個專案後重新啟動，只影響這次執行）。入口頁 `portal/` 用同一個 API 並加上 `save: true`，同時寫進 `.selected-project`（等同 `node hero select`）；專案說明（專案名稱下面那一行）可以在入口頁編輯，存在專案 `src/main.ts` 開頭註解的第一行（`/__projects/summary`）；新增、刪除專案用 `/__projects/create`、`/__projects/remove`，檔案操作和 `node hero create／remove` 共用 `tools/project-files.js`（刪除一樣要輸入專案名稱確認；預設專案不能刪，刪除這次執行正在用的專案時會先切換到預設專案）。

粒子編輯器的預覽用引擎本身（`ParticlePlugin`、後製的光暈），產生特效和遊戲一樣走 `spawnParticleEffect`；特效檔的格式與讀寫在引擎的 `src/particles/effectFile.ts`、粒子貼圖（內建貼圖與圖片載入）在 `src/particles/textures.ts`，讀寫檔案、列出與匯入圖片透過 `tools/particle-files-plugin.ts`。

行為樹編輯器的預覽用引擎本身（`AIPlugin` 的找路與轉向移動），但不經過 `Brain`：預覽自己每幀呼叫 `tree.tick`，才能暫停、單步、記錄每個節點這一次的結果。檔案格式、檢查與建立樹在引擎的 `src/ai/btFile.ts`，節點種類（內建節點與 `registerBTNode`）在 `src/ai/btNodes.ts`，`Brain.src` 的自動載入在 `src/ai/BrainLoader.ts`；讀寫檔案與掃描專案程式裡的自訂節點透過 `tools/bt-files-plugin.ts`（掃描規則在 `tools/bt-scan.ts`，只讀文字、不執行程式）。掃描到的自訂節點在編輯器裡登記成「預覽時回傳指定結果」的假節點。子樹（`subtree` 節點）的檔案由編輯器讀進來，預覽與檢查都用它們。「連到遊戲」透過 `BroadcastChannel('hero-bt-debug')` 和同一個瀏覽器裡的遊戲分頁溝通（遊戲那端是 `src/ai/btDebug.ts`，AIPlugin 只在開發伺服器時建立）。

3D 場景編輯器的 AI 角色：素材面板的「行為樹（AI）」拖到物件上加上 `Brain`（與 `SteeringAgent`、`PathFollower`）；屬性面板的 AI 大腦列出行為樹的黑板欄位，每個角色的值存在 `Brain.vars`，位置欄位可以在畫面上點選（`viewport.pickPoints`、`viewport.setMarkers`）。編輯時 `AIPlugin.running` 是 false（角色不會自己走），試玩時才打開；專案的自訂節點在場景編輯器裡登記成替代品（條件成立、動作成功）。

OpenBone 預覽器用引擎的 `src/openbone`（骨架、IK、網格、動畫、狀態機、腳本、事件音效；用 three.js 的 WebGPURenderer 繪製，不支援 WebGPU 的瀏覽器自動改用 WebGL2，工具列的「強制 WebGL2」可以在 Chrome 裡看 WebGL2 的樣子，畫面左下角顯示目前用哪一個）。五個畫面放同一個動畫：「UI2D 上層」「UI2D」「UI2D 下層」「3D 場景下層」是 `<UIOpenBone layer="aboveUI|ui|belowUI|belowScene">`（`ui` 以外由 `OpenBonePlugin` 用引擎的繪製器畫在畫面圖層；右下角的介面面板用來看和介面的前後關係），「3D 場景裡的 UI3D」是 3D 介面面板（UIPanel3D）裡的 `<UIOpenBone>`；每個畫面的 3D 場景都有一個轉動的圓環，看得出角色在 3D 場景前面還是後面。播放控制同時套用到所有畫面，點角色觸發的狀態機動作也會轉給其他畫面（`OBoneStateMachine.onAction`）；音效、事件記錄與狀態機輸入面板跟著「UI2D」。預設播放同資料夾的 `walker.obonb`，開啟或拖進來的檔案只在瀏覽器裡讀取（blob 網址），不會寫進專案。`.obonb` 的格式（精簡的二進位 JSON）寫在 `src/openbone/format.ts` 開頭。

建置與發布設定編輯器編輯專案的 `build.json`（沒有這個檔案時用預設值，和以前打包出來的一樣）：格式、預設值、檢查與啟動畫面的 HTML 在 `tools/build-settings.js`，`node hero build`（`hero.js`：Tauri 設定、Android 的 App 名稱與螢幕方向、iOS 的 `Info.ios.plist`）、打包網頁版時放進標題／網頁圖示／啟動畫面的外掛（`tools/build-settings-plugin.ts`）與編輯器共用同一份。讀寫檔案、上傳圖片、簽章設定（`android-signing.properties`、`ios-signing.properties`；密碼不回傳給頁面，留空表示不改）透過 `/__build-settings`；打包和入口頁一樣用 `/__projects/build`。網址的 `?project=名稱` 可以設定別的專案（入口頁打包選單的「建置與發布設定…」用它打開）。啟動畫面在遊戲呼叫 `engine.start()`（`Engine` 發出 `hero:start` 事件）後再等兩幀才淡出。識別碼改了以後，`hero.js` 會重新建立 Tauri 的 Android／Xcode 專案（`.tauri/<專案>/src-tauri/gen/`，用過的識別碼記在 `.hero-identifier`）。

後製編輯器的預覽用引擎本身（`PostProcessingPlugin`；`preview.ts` 建一個只有預覽用的引擎，內建測試場景在 `testScene.ts`），設定的值直接交給 `postfx.settings`，比較模式（`postfx.compare`）、拖曳時不換著色器（`postfx.gradeHold`）是外掛給編輯器的開關。預設檔的格式、檢查、讀寫與快取在引擎的 `src/postfx/postfxFile.ts`，調色的 CPU 版（烘焙 LUT 用，和著色器同一套公式）在 `src/postfx/grade.ts`，LUT 的讀寫在 `src/postfx/lut.ts`（編輯器的匯入、PNG 編碼在 `postfx-editor/lutIO.ts`），漸變的規則在 `src/postfx/blend.ts`，範圍在 `src/postfx/PostFxVolume.ts`。讀寫檔案、改名時更新場景的引用、列出 LUT、節點圖效果、場景透過 `tools/postfx-files-plugin.ts`（`/__postfx`）。「連到遊戲」透過 `BroadcastChannel('hero-postfx-debug')`（遊戲那端是 `src/postfx/postfxDebug.ts`，後製外掛只在開發伺服器時建立）。UI 檢查：`node tools/check-postfx-editor.mjs`（開發伺服器要開著）。

圖集編輯器的打包預覽（`atlas-editor/packPreview.ts`）和發布時的打包用同一套排列（引擎的 `src/core/atlasPack.ts`：MaxRects、去透明邊、縮放、邊緣延伸）。設定檔的格式、檢查、萬用字元、動畫的展開在 `src/core/atlasFile.ts`，執行時的對照表（`registerAtlases`、`atlasRegion`、`loadAtlasImage`…；介面的圖片、九宮格預設、`UIImage anim`，粒子的影格都查它）在 `src/core/atlas.ts`。讀寫設定檔、列出圖片、掃描用到的地方、試打包透過 `tools/atlas-files-plugin.ts`（`/__atlas`；開發時也提供 `/__atlas/runtime` 給引擎，網址加 `?atlas=1` 時先打包、從頁面切圖，模擬發布後）；發布時的打包在 `tools/atlas-build-plugin.ts`（頁面、對照表、拿掉原圖、報告）、`tools/atlas-build.ts`、`tools/atlas-usage.ts`（原圖能不能拿掉的規則），PNG 的讀寫在 `tools/png.ts`（不用另外的套件）。九宮格編輯器在 `shared/sliceEditor.ts`（介面編輯器與圖集編輯器共用；介面編輯器裡圖片屬於某個圖集時多一個「存到圖集設定」）。UI 檢查：`node tools/check-atlas-editor.mjs`（開發伺服器要開著，專案要有圖集）。

程序生成工具的生成器、烘焙與執行時生成在引擎的 `src/procgen`（`generator.ts` 生成器的登記與 `generateLayout`、`params.ts` 參數、`procgenFile.ts` 設定檔、`meshBuilder.ts` 組網格、`track.ts`／`dungeon.ts`／`city.ts` 三個生成器、`bake.ts` 烘焙與 `createProcgenLevel`）；網格檔 `.mesh.bin` 與幾何描述 `{ mesh }` 在 `src/render/meshFile.ts`（`RenderPlugin` 登記場景的預先載入，載入場景時先下載網格檔）。編輯器的 2D 預覽由各生成器的 `draw2d` 畫，3D 預覽（`procgen-editor/preview3d.ts`）用 `createProcgenLevel` 生成、不寫檔。讀寫設定檔、改名（一起搬移輸出並改引用）、烘焙寫檔（`writeBake`：內容沒變不重寫、刪掉這次沒用到的舊網格檔、場景只在不存在時建立）透過 `tools/procgen-files-plugin.ts`（`/__procgen`）。3D 場景編輯器打開含 `{ mesh }` 的場景時先下載網格檔，選到 `prefabs/procgen/` 的預製物件時有「程序生成」按鈕。賽道配合地形：生成器拿到的地面高度與整平的要求在 `src/procgen/ground.ts`（`ProcgenGround`、`GroundEdit`、`applyGroundEdit`；procgen 不引用 terrain，只用高度圖的形狀），參數種類 `terrain` 選地形檔案（`/__procgen/terrains` 列出）；編輯器的 `procgen-editor/ground.ts` 載入地形（地形存檔後自動重新載入），烘焙時另外寫讓路後的地形（`procgen/<名稱>/terrain.terrain.json` 與旁邊的圖，原本的地形不改），3D 預覽也顯示讓路後的地形。UI 檢查：`node tools/check-procgen-editor.mjs`（開發伺服器要開著，專案要有生成設定檔）。

著色器編輯器移植自 Shader Composer：節點定義與編譯器放在引擎的 `src/shaders/graph`（遊戲用 `loadShaderGraph` 載入同一份檔案），預覽用 three.js 與引擎的 `ShaderLibrary`，讀寫檔案透過 `tools/shader-files-plugin.ts`。

3D 場景編輯器的光線模式（工具列「☀ 光線」）：面板在 `s3d-editor/lightingPanel.ts`，畫面上的輔助（燈的範圍、陰影範圍、探針格子、亮度熱圖、時間預覽）在 `s3d-editor/lighting.ts`（`viewport.lighting`）。光線的設定與漸變在引擎的 `src/render/environmentSettings.ts`（沒有 three，開發伺服器也能用）與 `src/render/environment.ts`，陰影品質在 `src/render/shadowQuality.ts`，烘焙的光照貼圖在 `src/render/bakedLighting.ts`，光照探針在 `src/render/lightProbes.ts`（檔案格式 `lightProbeFile.ts`；烘焙結果透過 `/__postfx/probes/` 存到 `public/probes/`）。外觀預設檔的 `environment` 在 `src/postfx/postfxFile.ts`，日夜循環在 `src/postfx/dayCycle.ts`。場景檔（XML）只改一段設定的文字用 `shared/sceneXml.ts`。UI 檢查：`node tools/check-lighting-mode.mjs`（開發伺服器要開著；用有外觀預設檔的專案，例如 official-demo-012-terrain）。

UI 編輯器和 3D 場景編輯器開在同一個瀏覽器時會即時同步：UI 編輯器的每個修改（還沒存檔也會）都會顯示在 3D 場景編輯器的 UI 層（`ui-sync.ts`、`s3d-editor/uilayer.ts`）。3D 場景編輯器的「編輯 UI」用 `/ui-editor.html?file=檔名` 打開指定的介面檔。

所有編輯器（含入口頁）的外觀一致，設計語言是 macOS 27 Golden Gate（Liquid Glass）：共用的色票、按鈕、輸入框、下拉選單、分段按鈕、面板標題、分頁、捲軸，以及頁首的標誌與「工具」按鈕都在 `shared/theme.css`，色票在 `shared/tokens.css`（使用手冊也用同一份，開發伺服器把兩份一起放進頁面）。有淺色與深色兩套：色票用 `light-dark()` 寫，預設跟著系統，頁首「工具」旁邊的「外觀」按鈕（`shared/appearance.ts`）可以指定淺色／深色、調整玻璃的濃淡（`--glass-tint`），所有編輯器與使用手冊共用這個設定；開發伺服器在頁面最前面放一段小程式先套用，不會閃一下別的顏色。頁面自己的樣式不要寫死深色的值，改用 `tokens.css` 的變數（系統色 `--red`、`--yellow`…、`--hover`、`--canvas`、`--code-bg`、`--syn-*`…）；用 canvas 畫圖時用 `cssColor()` 讀顏色、`onThemeChange()` 重畫。「工具」按鈕打開毛玻璃視窗，依分類（場景與介面、材質特效與聲音、角色與動畫、專案）列出所有編輯器、入口頁與使用手冊，滑鼠移過顯示用途與存成的檔案；工具清單在 `shared/tools.ts`，視窗在 `shared/toolLauncher.ts`（開發伺服器在每個頁面的入口前面載入它，把頁面裡空的 `<nav class="editor-nav">` 換成按鈕）。開發伺服器把 `shared/theme.css` 放進每個頁面的 `<!-- editor-theme -->` 位置（在頁面自己的 `<style>` 之前），各編輯器的 `index.html` 只寫自己特有的樣式。共用的程式小工具（`h`、`request`、`storage`…）也在 `shared/`。

不要用瀏覽器原生的 `alert`／`confirm`／`prompt`：改用 `shared/dialog.ts` 的 `showAlert`、`showConfirm`、`showPrompt`（外觀一致；`showPrompt` 可以傳 `validate` 在框裡直接顯示錯誤；危險動作傳 `danger: true`）。

新增編輯器：

1. 在這裡建立資料夾，例如 `scene-editor/`：頁面是 `scene-editor/index.html`，程式入口是 `scene-editor/editor.ts`（頁面用 `<script type="module" src="./editor.ts">` 載入）。
   頁面的 `<head>` 裡要有 `<!-- editor-theme -->`（共用外觀放在這裡），頁首放 `.brand`（標誌）與空的 `<nav class="editor-nav" aria-label="工具"></nav>`（「工具」按鈕會放在這裡）。
2. 在 `tools/project.ts` 的 `EDITORS` 加上資料夾名稱，每個專案的開發伺服器就會有這個頁面（例如 `/scene-editor.html`）；
   在 `shared/tools.ts` 的 `TOOLS` 加上一項（分類、名稱、說明、存成的檔案、圖示與顏色），「工具」視窗才會有它（測試會檢查）。
   要讀寫專案檔案時，比照 `tools/ui-files-plugin.ts`、`tools/scene-files-plugin.ts` 寫一個開發伺服器外掛（共用的小工具在 `tools/dev-http.ts`）。
3. 編輯器的面板、輸入欄位自己用 DOM 寫，不使用 lil-gui（lil-gui 只用在遊戲執行時的除錯面板）。

編輯器可以引用引擎的任何模組；引擎的模組不能引用編輯器（`tests/module-deps.test.ts` 不檢查 `editors/`，但引擎模組引用這裡會被當成不允許的相依）。
