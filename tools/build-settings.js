/**
 * 建置與發布設定（projects/<專案>/build.json）：App 名稱、版本號、識別碼、圖示、啟動畫面、各平台設定。
 *
 * node hero build（hero.js）、開發伺服器（tools/build-settings-plugin.ts：建置設定編輯器的 API、打包時放進啟動畫面）
 * 與建置設定編輯器（src/editors/build-editor）共用這一份：預設值、補齊缺少的欄位、檢查。
 * 只放純函式（不讀檔案），瀏覽器裡也能用。
 *
 * 沒有 build.json 的專案用預設值，和還沒有這個檔案時打包出來的一樣。
 * 簽章（android-signing.properties、ios-signing.properties）不放在這裡：密碼不能進版本控制，維持原本的檔案。
 */

/** 設定檔的檔名（在專案資料夾裡） */
export const BUILD_SETTINGS_FILE = 'build.json';
export const BUILD_FORMAT = 'hero-build';
export const BUILD_VERSION = 1;

/** 螢幕方向（Android、iOS） */
export const ORIENTATIONS = /** @type {const} */ (['auto', 'landscape', 'portrait']);
/** Windows 安裝程式的安裝位置：目前使用者（不用系統管理員權限）、所有使用者、讓玩家選 */
export const WIN_INSTALL_MODES = /** @type {const} */ (['currentUser', 'perMachine', 'both']);
/** Windows 沒有 WebView2 時：安裝程式下載（最小）、內含下載程式、內含完整的 WebView2（不用網路，約多 130 MB） */
export const WIN_WEBVIEW_MODES = /** @type {const} */ ([
  'downloadBootstrapper',
  'embedBootstrapper',
  'offlineInstaller',
]);

/**
 * @typedef {typeof ORIENTATIONS[number]} Orientation
 * @typedef {{
 *   format: string,
 *   version: number,
 *   app: { name: string, version: string, identifier: string, title: string },
 *   icon: string,
 *   splash: { enabled: boolean, background: string, image: string, imageSize: number, text: string, textColor: string, spinner: boolean, minDuration: number, fadeOut: number },
 *   desktop: { width: number, height: number, minWidth: number, minHeight: number, resizable: boolean, fullscreen: boolean },
 *   macos: { minimumSystemVersion: string },
 *   windows: { installMode: typeof WIN_INSTALL_MODES[number], webview: typeof WIN_WEBVIEW_MODES[number] },
 *   android: { fullscreen: boolean, orientation: Orientation, minSdkVersion: number },
 *   ios: { fullscreen: boolean, orientation: Orientation, minimumSystemVersion: string },
 * }} BuildSettings
 * @typedef {{ path: string, message: string }} SettingsError
 */

/**
 * 預設的設定（沒有 build.json 時就是這些，和以前打包出來的一樣）
 * @param {string} project 專案名稱
 * @returns {BuildSettings}
 */
export function defaultBuildSettings(project) {
  return {
    format: BUILD_FORMAT,
    version: BUILD_VERSION,
    app: {
      // App 名稱：Dock、工作列、手機桌面上看到的名稱
      name: project,
      version: '0.1.0',
      identifier: `com.heroengine.${project}`,
      // 視窗與網頁的標題；空的時候用 index.html 的 <title>
      title: '',
    },
    // 圖示（相對於專案資料夾的 PNG，建議 1024×1024）；檔案不存在時用引擎預設的
    icon: 'icon.png',
    splash: {
      enabled: false,
      background: '#12151c',
      // 圖片（相對於專案資料夾）；空的時候用圖示
      image: '',
      // 圖片大小：畫面短邊的百分比
      imageSize: 28,
      text: '',
      textColor: '#d8dccf',
      spinner: true,
      // 至少顯示多久（毫秒），遊戲很快就準備好時也不會一閃而過
      minDuration: 800,
      fadeOut: 400,
    },
    desktop: { width: 1280, height: 720, minWidth: 640, minHeight: 360, resizable: true, fullscreen: false },
    macos: { minimumSystemVersion: '10.13' },
    windows: { installMode: 'currentUser', webview: 'downloadBootstrapper' },
    android: { fullscreen: false, orientation: 'auto', minSdkVersion: 24 },
    ios: { fullscreen: false, orientation: 'auto', minimumSystemVersion: '14.0' },
  };
}

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 補齊缺少的欄位（讀檔後、編輯器載入時用）：型別不對的欄位用預設值，多出來的欄位拿掉
 * @param {unknown} raw build.json 的內容（沒有檔案時 undefined）
 * @param {string} project 專案名稱
 * @returns {BuildSettings}
 */
export function normalizeBuildSettings(raw, project) {
  const def = defaultBuildSettings(project);
  const src = isObject(raw) ? raw : {};
  /** @type {any} */
  const out = { format: BUILD_FORMAT, version: BUILD_VERSION };
  for (const [group, fields] of Object.entries(def)) {
    if (!isObject(fields)) {
      if (group === 'format' || group === 'version') continue;
      out[group] = typeof src[group] === typeof fields ? src[group] : fields;
      continue;
    }
    const given = isObject(src[group]) ? src[group] : {};
    out[group] = {};
    for (const [key, value] of Object.entries(fields))
      out[group][key] = typeof given[key] === typeof value ? given[key] : value;
  }
  return out;
}

/** 反向網域名稱：至少兩段，每段英文開頭，可以有英文、數字、連字號 */
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z][A-Za-z0-9-]*)+$/;
/** Android 套件名稱不能用的 Java 保留字 */
const JAVA_KEYWORDS = new Set(
  'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null'.split(
    ' ',
  ),
);
/** 檔名不能用的字（App 名稱會變成 .app 的資料夾名稱） */
const BAD_NAME_CHARS = /[/\\:*?"<>|]/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const SYSTEM_VERSION = /^\d+(\.\d+){0,2}$/;
/** 專案資料夾裡的圖片：不能往上一層、不能是絕對路徑 */
const PROJECT_IMAGE = /^(?![\\/])(?!.*\.\.)[\w\-./ ]+\.(png|jpe?g|webp)$/i;

/**
 * 檢查設定；回傳錯誤清單（沒有錯誤時是空陣列）。path 是欄位位置，例如 "app.version"
 * @param {BuildSettings} s 補齊過的設定（normalizeBuildSettings）
 * @returns {SettingsError[]}
 */
export function validateBuildSettings(s) {
  /** @type {SettingsError[]} */
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  const int = (path, v, min, max) => {
    if (!Number.isInteger(v) || v < min || v > max) err(path, `要是 ${min} 到 ${max} 的整數`);
  };

  const name = s.app.name.trim();
  if (!name) err('app.name', '不能是空的');
  else if (name.length > 50) err('app.name', '最多 50 個字');
  else if (BAD_NAME_CHARS.test(name)) err('app.name', '不能有 / \\ : * ? " < > |');
  else if (name !== s.app.name) err('app.name', '前後不能有空白');

  if (!/^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(s.app.version)) err('app.version', '格式是 主版本.次版本.修訂（例如 1.0.0）');

  const id = s.app.identifier;
  if (!IDENTIFIER.test(id))
    err('app.identifier', '反向網域名稱，例如 com.mystudio.mygame（至少兩段，每段英文開頭，可以有英文、數字、連字號）');
  else if (id.length > 150) err('app.identifier', '最多 150 個字');
  else {
    const keyword = id.split('.').find((part) => JAVA_KEYWORDS.has(part.toLowerCase().replace(/-/g, '_')));
    if (keyword) err('app.identifier', `「${keyword}」是 Java 的保留字，Android 不能用`);
  }

  if (s.app.title.length > 120) err('app.title', '最多 120 個字');

  if (s.icon && (!PROJECT_IMAGE.test(s.icon) || !/\.png$/i.test(s.icon))) err('icon', '專案資料夾裡的 PNG 圖片');
  if (s.splash.image && !PROJECT_IMAGE.test(s.splash.image))
    err('splash.image', '專案資料夾裡的 PNG、JPG 或 WebP 圖片');
  if (!COLOR.test(s.splash.background)) err('splash.background', '顏色格式是 #RRGGBB');
  if (!COLOR.test(s.splash.textColor)) err('splash.textColor', '顏色格式是 #RRGGBB');
  int('splash.imageSize', s.splash.imageSize, 0, 100);
  if (s.splash.text.length > 80) err('splash.text', '最多 80 個字');
  int('splash.minDuration', s.splash.minDuration, 0, 10000);
  int('splash.fadeOut', s.splash.fadeOut, 0, 3000);

  const d = s.desktop;
  int('desktop.width', d.width, 320, 7680);
  int('desktop.height', d.height, 240, 4320);
  int('desktop.minWidth', d.minWidth, 200, 7680);
  int('desktop.minHeight', d.minHeight, 150, 4320);
  if (Number.isInteger(d.minWidth) && Number.isInteger(d.width) && d.minWidth > d.width)
    err('desktop.minWidth', '不能比視窗寬度大');
  if (Number.isInteger(d.minHeight) && Number.isInteger(d.height) && d.minHeight > d.height)
    err('desktop.minHeight', '不能比視窗高度大');

  if (!SYSTEM_VERSION.test(s.macos.minimumSystemVersion))
    err('macos.minimumSystemVersion', '系統版本，例如 10.15、11.0');
  if (!WIN_INSTALL_MODES.includes(s.windows.installMode)) err('windows.installMode', '不認得的安裝方式');
  if (!WIN_WEBVIEW_MODES.includes(s.windows.webview)) err('windows.webview', '不認得的 WebView2 安裝方式');

  if (!ORIENTATIONS.includes(s.android.orientation)) err('android.orientation', '不認得的方向');
  int('android.minSdkVersion', s.android.minSdkVersion, 24, 36);

  if (!ORIENTATIONS.includes(s.ios.orientation)) err('ios.orientation', '不認得的方向');
  if (!SYSTEM_VERSION.test(s.ios.minimumSystemVersion)) err('ios.minimumSystemVersion', '系統版本，例如 14.0');
  else if (Number.parseFloat(s.ios.minimumSystemVersion) < 14) err('ios.minimumSystemVersion', 'Tauri 最低支援 iOS 14');
  return errors;
}

/**
 * Android 的套件名稱（Kotlin 的 package、applicationId）：識別碼的連字號換成底線
 * @param {string} identifier 識別碼
 */
export function androidPackageName(identifier) {
  return identifier.replace(/-/g, '_');
}

/** 啟動畫面在打包後的 index.html 裡的 id；引擎的 Engine.start 會發出 hero:start 事件，啟動畫面收到後淡出 */
export const SPLASH_ID = 'hero-splash';
/** 遊戲一直沒有呼叫 engine.start() 時，最多顯示多久（毫秒） */
const SPLASH_TIMEOUT = 30000;

const escapeHtml = (text) =>
  String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * 啟動畫面的 HTML（放在 <body> 最前面）：蓋住整個畫面，遊戲開始（hero:start）後再等兩幀（第一個畫面畫好），
 * 而且至少顯示 minDuration 毫秒，然後淡出並移除。打包時放進 index.html，建置設定編輯器的預覽也用它
 * @param {BuildSettings['splash']} splash 設定
 * @param {string} imageUrl 圖片網址（打包時是 data: 網址）；空字串時不放圖片
 * @param {{ preview?: boolean }} [options] preview：預覽用（不等 hero:start，minDuration 後就淡出）
 */
export function splashHtml(splash, imageUrl, options = {}) {
  const size = `${Math.max(0, Math.min(100, splash.imageSize))}vmin`;
  const img = imageUrl && splash.imageSize > 0 ? `<img src="${escapeHtml(imageUrl)}" alt="">` : '';
  const text = splash.text ? `<div class="${SPLASH_ID}-text">${escapeHtml(splash.text)}</div>` : '';
  const spinner = splash.spinner ? `<div class="${SPLASH_ID}-spin"></div>` : '';
  const id = SPLASH_ID;
  const css =
    `#${id}{position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2.4vmin;` +
    `background:${splash.background};color:${splash.textColor};font:600 clamp(14px,3vmin,28px)/1.4 system-ui,-apple-system,"PingFang TC","Noto Sans TC",sans-serif;` +
    `transition:opacity ${splash.fadeOut}ms ease;user-select:none;-webkit-user-select:none}` +
    `#${id} img{width:${size};height:${size};object-fit:contain;-webkit-user-drag:none}` +
    `.${id}-text{max-width:90vw;text-align:center}` +
    `.${id}-spin{width:3.2vmin;height:3.2vmin;min-width:18px;min-height:18px;border-radius:50%;border:2px solid currentColor;border-top-color:transparent;opacity:.6;animation:${id}-spin .9s linear infinite}` +
    `@keyframes ${id}-spin{to{transform:rotate(360deg)}}` +
    `@media (prefers-reduced-motion:reduce){.${id}-spin{animation-duration:2.4s}}`;
  // 遊戲開始後等兩幀：第一個畫面已經畫到畫布上，淡出時看到的是遊戲而不是空白
  const script =
    `(function(){var el=document.getElementById('${id}');if(!el)return;var t0=Date.now(),done=false;` +
    `function hide(){if(done)return;done=true;setTimeout(function(){el.style.opacity='0';` +
    `setTimeout(function(){el.remove();},${splash.fadeOut});},Math.max(0,${splash.minDuration}-(Date.now()-t0)));}` +
    `function frames(){requestAnimationFrame(function(){requestAnimationFrame(hide);});}` +
    (options.preview ? 'hide();' : `addEventListener('hero:start',frames);setTimeout(hide,${SPLASH_TIMEOUT});`) +
    '})();';
  return `<div id="${id}" aria-hidden="true">${img}${text}${spinner}</div><style>${css}</style><script>${script}</script>`;
}

/**
 * 存檔用的文字（固定的欄位順序、兩格縮排、最後換行）
 * @param {BuildSettings} s
 */
export function stringifyBuildSettings(s) {
  return `${JSON.stringify(s, null, 2)}\n`;
}
