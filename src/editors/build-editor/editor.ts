/**
 * 建置與發布設定編輯器（/build-editor.html）：編輯專案的 build.json（App 名稱、版本號、識別碼、圖示、啟動畫面、
 * 視窗大小、各平台設定）與簽章設定，預覽圖示與啟動畫面，也可以直接打包。
 *
 * - 設定的格式、預設值、檢查與啟動畫面的 HTML 在 tools/build-settings.js（node hero build、打包時放進啟動畫面的外掛共用）
 * - 讀寫檔案：tools/build-settings-plugin.ts 的 /__build-settings
 * - 打包：和入口頁一樣用 /__projects/build、/__projects/install（tools/project-build.ts，在背景執行 node hero build）
 * - 網址的 ?project=名稱 可以設定別的專案（不用切換專案；入口頁的打包選單用它打開）
 */
import {
  ORIENTATIONS,
  WIN_INSTALL_MODES,
  WIN_WEBVIEW_MODES,
  androidPackageName,
  normalizeBuildSettings,
  splashHtml,
  validateBuildSettings,
  type BuildSettings,
  type SettingsError,
} from '../../../tools/build-settings.js';
import { showAlert, showConfirm } from '../shared/dialog';
import { h } from '../shared/dom';
import { request } from '../shared/http';

// ───────── 資料 ─────────

interface SigningStatus {
  android: {
    configured: boolean;
    storeFile: string;
    storeFileExists: boolean;
    keyAlias: string;
    hasStorePassword: boolean;
    hasKeyPassword: boolean;
  };
  ios: { configured: boolean; developmentTeam: string; exportMethod: string };
}

interface Loaded {
  project: string;
  current: string;
  platform: string;
  exists: boolean;
  settings: BuildSettings;
  pageTitle: string;
  images: string[];
  signing: SigningStatus;
}

/** 打包的狀態（tools/project-build.ts 的 BuildJob） */
interface BuildJob {
  name: string;
  action?: 'build' | 'install';
  target: 'web' | 'mac' | 'win' | 'android' | 'ios';
  fullscreen: boolean;
  state: 'running' | 'done' | 'failed';
  step: string;
  log: string[];
  outputs: string[];
  startedAt: number;
  endedAt?: number;
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const formEl = $<HTMLDivElement>('form');
const tocEl = $<HTMLElement>('toc');
const projectSelect = $<HTMLSelectElement>('projectSelect');
const saveBtn = $<HTMLButtonElement>('saveBtn');
const revertBtn = $<HTMLButtonElement>('revertBtn');
const docName = $<HTMLSpanElement>('docName');

let data: Loaded | null = null;
let settings: BuildSettings | null = null;
/** 上次儲存（或讀取）的內容：比較有沒有改過 */
let savedText = '';
let errors: SettingsError[] = [];
/** 圖片換過時加在網址後面（瀏覽器不會用舊的快取） */
let imageVersion = Date.now();

const post = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const dirty = () => !!settings && JSON.stringify(settings) !== savedText;

/** 讀寫 settings 裡的欄位：'app.name' */
function getPath(path: string): unknown {
  return path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], settings);
}
function setPath(path: string, value: unknown): void {
  const keys = path.split('.');
  const last = keys.pop()!;
  const obj = keys.reduce<Record<string, unknown>>((o, k) => o[k] as Record<string, unknown>, settings as never);
  obj[last] = value;
}

const imageUrl = (name: string) =>
  `/__build-settings/file?project=${encodeURIComponent(data!.project)}&name=${encodeURIComponent(name)}&v=${imageVersion}`;
/** 專案的圖示（找不到時用引擎預設的） */
const iconUrl = () =>
  settings!.icon && data!.images.includes(settings!.icon) ? imageUrl(settings!.icon) : '/__build-settings/default-icon';

// ───────── 欄位 ─────────

interface Field {
  path: string;
  label: string;
  type: 'text' | 'number' | 'toggle' | 'select' | 'color' | 'range' | 'image';
  hint?: string | (() => string);
  placeholder?: string | (() => string);
  options?: [string, string][];
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  wide?: boolean;
  /** 圖片欄位：可以是空的（空的時候的說明） */
  emptyLabel?: string;
  /** 圖片欄位：只能選 PNG */
  pngOnly?: boolean;
}

interface Section {
  id: string;
  title: string;
  tag?: string;
  desc: string;
  fields: Field[];
  /** 欄位下面再放的東西（簽章） */
  extra?: () => HTMLElement;
}

const ORIENTATION_LABELS: Record<(typeof ORIENTATIONS)[number], string> = {
  auto: '跟著手機轉（橫、直都可以）',
  landscape: '固定橫向',
  portrait: '固定直向',
};

const SECTIONS: Section[] = [
  {
    id: 'app',
    title: 'App',
    desc: '所有平台共用：名稱、版本號、識別碼。',
    fields: [
      {
        path: 'app.name',
        label: 'App 名稱',
        type: 'text',
        hint: 'Dock、工作列、手機桌面上看到的名稱（macOS 的 .app 也用這個名稱）',
      },
      { path: 'app.version', label: '版本號', type: 'text', placeholder: '1.0.0', hint: '主版本.次版本.修訂' },
      {
        path: 'app.identifier',
        label: '識別碼（Bundle ID）',
        type: 'text',
        wide: true,
        placeholder: 'com.mystudio.mygame',
        hint: () =>
          `反向網域名稱，商店與系統用它分辨不同的 App（上架後不要再改）。Android 套件名稱：${androidPackageName(settings!.app.identifier)}；改了之後第一次打包 Android／iOS 會重新建立專案`,
      },
      {
        path: 'app.title',
        label: '視窗與網頁標題',
        type: 'text',
        wide: true,
        placeholder: () => data?.pageTitle || '（index.html 的 <title>）',
        hint: '空的時候用 index.html 的 <title>',
      },
    ],
  },
  {
    id: 'icon',
    title: '圖示',
    desc: '一張圖產生所有平台需要的大小（macOS 的 .icns、Windows 的 .ico、Android、iOS），網頁版也當成網頁圖示。',
    fields: [
      {
        path: 'icon',
        label: '圖示圖片',
        type: 'image',
        wide: true,
        pngOnly: true,
        emptyLabel: '（引擎預設圖示）',
        hint: '專案資料夾裡的 PNG，建議 1024×1024 的正方形、不透明的底（iOS 會把透明的地方變成黑色）',
      },
    ],
  },
  {
    id: 'splash',
    title: '啟動畫面',
    desc: '打開遊戲到第一個畫面出來之前顯示（網頁版與所有 App）。',
    fields: [
      { path: 'splash.enabled', label: '顯示啟動畫面', type: 'toggle', wide: true },
      { path: 'splash.background', label: '背景顏色', type: 'color' },
      { path: 'splash.textColor', label: '文字顏色', type: 'color' },
      {
        path: 'splash.image',
        label: '圖片',
        type: 'image',
        wide: true,
        emptyLabel: '（用圖示）',
        hint: '專案資料夾裡的 PNG、JPG 或 WebP（會嵌在網頁裡，太大的圖片會讓網頁變大）',
      },
      {
        path: 'splash.imageSize',
        label: '圖片大小',
        type: 'range',
        min: 0,
        max: 80,
        step: 1,
        unit: '%',
        hint: '畫面短邊的百分比；0 是不放圖片',
      },
      {
        path: 'splash.text',
        label: '文字',
        type: 'text',
        placeholder: '例如：Loading…',
        hint: '圖片下面的一行字（可以空著）',
      },
      { path: 'splash.spinner', label: '轉圈圈的讀取符號', type: 'toggle' },
      {
        path: 'splash.minDuration',
        label: '至少顯示',
        type: 'range',
        min: 0,
        max: 5000,
        step: 100,
        unit: 'ms',
        hint: '遊戲很快就準備好時也不會一閃而過',
      },
      { path: 'splash.fadeOut', label: '淡出時間', type: 'range', min: 0, max: 2000, step: 50, unit: 'ms' },
    ],
  },
  {
    id: 'desktop',
    title: '桌面版',
    tag: 'macOS · Windows',
    desc: '視窗的大小與全螢幕。',
    fields: [
      { path: 'desktop.width', label: '視窗寬度', type: 'number', min: 320, max: 7680, unit: 'px' },
      { path: 'desktop.height', label: '視窗高度', type: 'number', min: 240, max: 4320, unit: 'px' },
      { path: 'desktop.minWidth', label: '最小寬度', type: 'number', min: 200, max: 7680, unit: 'px' },
      { path: 'desktop.minHeight', label: '最小高度', type: 'number', min: 150, max: 4320, unit: 'px' },
      { path: 'desktop.resizable', label: '可以調整視窗大小', type: 'toggle' },
      {
        path: 'desktop.fullscreen',
        label: '打開時就是全螢幕',
        type: 'toggle',
        hint: 'macOS 用 ⌃⌘F 離開；Windows 無邊框、蓋住工作列（Alt+F4 關閉）',
      },
      {
        path: 'macos.minimumSystemVersion',
        label: 'macOS 最低版本',
        type: 'text',
        placeholder: '10.13',
      },
      {
        path: 'windows.installMode',
        label: 'Windows 安裝位置',
        type: 'select',
        options: WIN_INSTALL_MODES.map((m) => [
          m,
          {
            currentUser: '目前的使用者（不用管理員權限）',
            perMachine: '所有使用者（要管理員權限）',
            both: '安裝時讓玩家選',
          }[m],
        ]),
      },
      {
        path: 'windows.webview',
        label: 'Windows 沒有 WebView2 時',
        type: 'select',
        wide: true,
        options: WIN_WEBVIEW_MODES.map((m) => [
          m,
          {
            downloadBootstrapper: '安裝時從網路下載（安裝程式最小）',
            embedBootstrapper: '安裝程式內含下載程式（約多 2 MB，仍需網路）',
            offlineInstaller: '安裝程式內含完整的 WebView2（約多 130 MB，不用網路）',
          }[m],
        ]),
        hint: 'Windows 10／11 大多已經內建 WebView2',
      },
    ],
  },
  {
    id: 'android',
    title: 'Android',
    desc: '64 位元 ARM 的 APK（測試用）；有簽章設定時另有上架用的 AAB。',
    fields: [
      { path: 'android.fullscreen', label: '全螢幕（隱藏狀態列與導覽列）', type: 'toggle', wide: true },
      {
        path: 'android.orientation',
        label: '螢幕方向',
        type: 'select',
        options: ORIENTATIONS.map((o) => [o, ORIENTATION_LABELS[o]]),
      },
      {
        path: 'android.minSdkVersion',
        label: '最低 Android 版本（API）',
        type: 'select',
        options: [
          [24, 'API 24（Android 7.0）'],
          [26, 'API 26（Android 8.0）'],
          [28, 'API 28（Android 9）'],
          [29, 'API 29（Android 10）'],
          [30, 'API 30（Android 11）'],
          [31, 'API 31（Android 12）'],
          [33, 'API 33（Android 13）'],
          [34, 'API 34（Android 14）'],
          [35, 'API 35（Android 15）'],
        ].map(([v, l]) => [String(v), String(l)]),
      },
    ],
    extra: () => androidSigning(),
  },
  {
    id: 'ios',
    title: 'iOS',
    desc: '沒有簽章設定時是模擬器用的 .app；有簽章設定時是 iPhone 用的 .ipa。只能在 macOS 上打包。',
    fields: [
      { path: 'ios.fullscreen', label: '全螢幕（隱藏狀態列）', type: 'toggle', wide: true },
      {
        path: 'ios.orientation',
        label: '螢幕方向',
        type: 'select',
        options: ORIENTATIONS.map((o) => [o, ORIENTATION_LABELS[o]]),
        hint: '固定方向時，iPad 不能用分割畫面',
      },
      { path: 'ios.minimumSystemVersion', label: '最低 iOS 版本', type: 'text', placeholder: '14.0' },
    ],
    extra: () => iosSigning(),
  },
];

/** 每個欄位的元素（顯示錯誤用） */
const fieldEls = new Map<string, { wrap: HTMLElement; err: HTMLElement }>();

function renderForm(): void {
  const scroll = $<HTMLDivElement>('formCol').scrollTop;
  fieldEls.clear();
  formEl.replaceChildren();
  tocEl.replaceChildren();
  for (const sec of SECTIONS) {
    const card = h('section', 'card');
    card.id = `sec-${sec.id}`;
    const title = h('h2', '', sec.title);
    if (sec.tag) title.append(h('span', 'tag', sec.tag));
    card.append(title, h('p', 'desc', sec.desc));
    const grid = h('div', 'fields');
    for (const f of sec.fields) grid.append(renderField(f));
    card.append(grid);
    if (sec.extra) card.append(sec.extra());
    formEl.append(card);
    const a = h('a', '', sec.title);
    a.href = `#sec-${sec.id}`;
    a.dataset.section = sec.id;
    a.addEventListener('click', (e) => {
      e.preventDefault();
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    tocEl.append(a);
  }
  $<HTMLDivElement>('formCol').scrollTop = scroll;
  showErrors();
}

function renderField(f: Field): HTMLElement {
  const wrap = h('div', `field${f.wide ? ' wide' : ''}${f.type === 'toggle' ? ' toggle' : ''}`);
  const id = `f-${f.path.replace(/\./g, '-')}`;
  const label = h('label', '', f.label);
  label.htmlFor = id;
  const value = getPath(f.path);
  const text = (v: string | (() => string) | undefined) => (typeof v === 'function' ? v() : (v ?? ''));
  const hint = h('div', 'hint', text(f.hint));
  const err = h('div', 'err');
  /** 改了之後：更新提示（有些提示跟著值變） */
  const changed = () => {
    hint.textContent = text(f.hint);
    onChange();
  };
  let control: HTMLElement;
  switch (f.type) {
    case 'toggle': {
      const input = h('input');
      input.type = 'checkbox';
      input.id = id;
      input.checked = value as boolean;
      input.addEventListener('change', () => {
        setPath(f.path, input.checked);
        changed();
      });
      control = input;
      break;
    }
    case 'select': {
      const sel = h('select');
      sel.id = id;
      for (const [v, l] of f.options ?? []) sel.append(new Option(l, v));
      sel.value = String(value);
      sel.addEventListener('change', () => {
        setPath(f.path, typeof value === 'number' ? Number(sel.value) : sel.value);
        changed();
      });
      control = sel;
      break;
    }
    case 'color': {
      const row = h('div', 'row');
      const color = h('input');
      color.type = 'color';
      color.value = String(value);
      const txt = h('input');
      txt.type = 'text';
      txt.id = id;
      txt.value = String(value);
      txt.spellcheck = false;
      txt.className = 'mono';
      color.addEventListener('input', () => {
        txt.value = color.value;
        setPath(f.path, color.value);
        changed();
      });
      txt.addEventListener('input', () => {
        if (/^#[0-9a-fA-F]{6}$/.test(txt.value)) color.value = txt.value;
        setPath(f.path, txt.value.trim());
        changed();
      });
      row.append(color, txt);
      control = row;
      break;
    }
    case 'range': {
      const row = h('div', 'row');
      const input = h('input');
      input.type = 'range';
      input.id = id;
      input.min = String(f.min ?? 0);
      input.max = String(f.max ?? 100);
      input.step = String(f.step ?? 1);
      input.value = String(value);
      const val = h('span', 'val', `${value}${f.unit ?? ''}`);
      input.addEventListener('input', () => {
        setPath(f.path, Number(input.value));
        val.textContent = `${input.value}${f.unit ?? ''}`;
        changed();
      });
      row.append(input, val);
      control = row;
      break;
    }
    case 'image':
      control = imagePicker(f, id, changed);
      break;
    default: {
      const input = h('input');
      input.type = f.type === 'number' ? 'number' : 'text';
      input.id = id;
      input.value = String(value);
      input.spellcheck = false;
      if (f.min !== undefined) input.min = String(f.min);
      if (f.max !== undefined) input.max = String(f.max);
      input.placeholder = text(f.placeholder);
      input.addEventListener('input', () => {
        setPath(f.path, f.type === 'number' ? (input.value === '' ? Number.NaN : Number(input.value)) : input.value);
        changed();
      });
      if (f.type === 'number' && f.unit) {
        const row = h('div', 'row');
        row.append(input, h('span', 'val', f.unit));
        control = row;
      } else control = input;
    }
  }
  if (f.type === 'toggle') wrap.append(control, label, hint);
  else wrap.append(label, control, hint);
  wrap.append(err);
  if (!hint.textContent) hint.hidden = true;
  fieldEls.set(f.path, { wrap, err });
  return wrap;
}

/** 圖片欄位：縮圖、專案資料夾裡的圖片選單、上傳 */
function imagePicker(f: Field, id: string, changed: () => void): HTMLElement {
  const box = h('div', 'image-pick');
  const thumb = h('div', 'thumb');
  const img = h('img');
  img.alt = '';
  thumb.append(img);
  const col = h('div', 'col');
  const row = h('div', 'row');
  const sel = h('select');
  sel.id = id;
  const current = String(getPath(f.path) ?? '');
  const images = data!.images.filter((n) => !f.pngOnly || /\.png$/i.test(n));
  sel.append(new Option(f.emptyLabel ?? '（沒有）', ''));
  for (const n of images) sel.append(new Option(n, n));
  if (current && !images.includes(current))
    sel.append(
      new Option(
        f.path === 'icon' ? `${current}（還沒有這個檔案：用引擎預設圖示）` : `${current}（找不到這個檔案）`,
        current,
      ),
    );
  sel.value = current;
  const update = () => {
    const v = sel.value;
    img.src = v && data!.images.includes(v) ? imageUrl(v) : f.path === 'icon' || !v ? iconUrl() : '';
  };
  sel.addEventListener('change', () => {
    setPath(f.path, sel.value);
    update();
    changed();
  });
  const up = h('button', '', '上傳圖片…');
  up.type = 'button';
  up.title = '選一張圖片，複製到專案資料夾';
  up.addEventListener('click', () => void upload(f));
  row.append(sel, up);
  col.append(row);
  box.append(thumb, col);
  update();
  return box;
}

/** 上傳圖片到專案資料夾（同名時先問要不要覆蓋），然後選它 */
async function upload(f: Field): Promise<void> {
  const input = h('input');
  input.type = 'file';
  input.accept = f.pngOnly ? 'image/png' : 'image/png,image/jpeg,image/webp';
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    const ext = (/\.(png|jpe?g|webp)$/i.exec(file.name)?.[1] ?? '').toLowerCase();
    if (!ext || (f.pngOnly && ext !== 'png')) {
      await showAlert(f.pngOnly ? '圖示要用 PNG 圖片' : '只能用 PNG、JPG 或 WebP 圖片', { title: '不能用這個檔案' });
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      await showAlert('圖片最多 8 MB', { title: '圖片太大' });
      return;
    }
    // 檔名：圖示預設叫 icon.png；其他用原本的名稱（只留英數字、連字號、底線）
    const base =
      file.name
        .replace(/\.[^.]+$/, '')
        .replace(/[^\w-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'image';
    const name = f.path === 'icon' ? 'icon.png' : `${base}.${ext}`;
    if (
      data!.images.includes(name) &&
      !(await showConfirm(`專案資料夾裡已經有 ${name}，要換成新的嗎？`, {
        title: '覆蓋圖片',
        ok: '覆蓋',
        danger: true,
      }))
    )
      return;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const r = await request<{ images: string[] }>(
        '/__build-settings/file',
        post({ project: data!.project, name, data: btoa(bin) }),
      );
      data!.images = r.images;
      imageVersion = Date.now();
      setPath(f.path, name);
      renderForm();
      onChange();
      setStatus(`已存到 projects/${data!.project}/${name}`);
    } catch (error) {
      await showAlert((error as Error).message, { title: '上傳失敗' });
    }
  });
  input.click();
}

// ───────── 簽章 ─────────

function passwordInput(has: boolean): HTMLInputElement {
  const input = h('input');
  input.type = 'password';
  input.autocomplete = 'new-password';
  input.placeholder = has ? '已設定（留空不改）' : '';
  return input;
}

function fieldBox(label: string, control: HTMLElement, hint = '', wide = false): HTMLElement {
  const wrap = h('div', `field${wide ? ' wide' : ''}`);
  wrap.append(h('label', '', label), control);
  if (hint) wrap.append(h('div', 'hint', hint));
  return wrap;
}

function androidSigning(): HTMLElement {
  const st = data!.signing.android;
  const box = h('div', 'signing');
  const head = h('h3', '', '上架用的簽章（Google Play）');
  const badge = !st.configured
    ? h('span', 'badge', '沒有設定：打包測試用的 APK（除錯金鑰）')
    : st.storeFileExists
      ? h('span', 'badge ok', '已設定：打包上架用的 AAB 與 APK')
      : h('span', 'badge warn', `找不到金鑰檔 ${st.storeFile}`);
  const note = h('div', 'hint');
  note.innerHTML =
    '存在專案的 <code>android-signing.properties</code>（已列在 .gitignore，不會進版本控制）。還沒有金鑰時，在專案資料夾執行：<br><code>keytool -genkeypair -v -keystore upload.keystore -alias upload -keyalg RSA -keysize 2048 -validity 10000</code>';
  const grid = h('div', 'fields');
  const storeFile = h('input');
  storeFile.value = st.storeFile;
  storeFile.placeholder = 'upload.keystore';
  const keyAlias = h('input');
  keyAlias.value = st.keyAlias;
  keyAlias.placeholder = 'upload';
  const storePassword = passwordInput(st.hasStorePassword);
  const keyPassword = passwordInput(st.hasKeyPassword);
  grid.append(
    fieldBox('金鑰檔（storeFile）', storeFile, '相對於專案資料夾'),
    fieldBox('金鑰別名（keyAlias）', keyAlias),
    fieldBox('金鑰庫密碼（storePassword）', storePassword),
    fieldBox('金鑰密碼（keyPassword）', keyPassword),
  );
  const actions = h('div', 'actions');
  if (st.configured) {
    const del = h('button', 'danger', '移除簽章設定');
    del.type = 'button';
    del.addEventListener('click', async () => {
      if (
        await showConfirm('刪除 android-signing.properties（金鑰檔不會刪掉）？之後打包的是測試用的 APK。', {
          title: '移除 Android 簽章設定',
          ok: '移除',
          danger: true,
        })
      )
        await saveSigning({ android: null });
    });
    actions.append(del);
  }
  const save = h('button', 'primary', '儲存簽章設定');
  save.type = 'button';
  save.addEventListener(
    'click',
    () =>
      void saveSigning({
        android: {
          storeFile: storeFile.value,
          keyAlias: keyAlias.value,
          storePassword: storePassword.value,
          keyPassword: keyPassword.value,
        },
      }),
  );
  actions.append(save);
  box.append(head, badge, note, grid, actions);
  return box;
}

function iosSigning(): HTMLElement {
  const st = data!.signing.ios;
  const box = h('div', 'signing');
  const badge = st.configured
    ? h('span', 'badge ok', `已設定：打包 iPhone 用的 .ipa（${st.developmentTeam}）`)
    : h('span', 'badge', '沒有設定：打包模擬器用的 .app（不需要 Apple 開發者帳號）');
  const grid = h('div', 'fields');
  const team = h('input');
  team.value = st.developmentTeam;
  team.placeholder = 'ABCDE12345';
  team.className = 'mono';
  const method = h('select');
  for (const [v, l] of [
    ['debugging', '開發測試：裝到登記過的 iPhone'],
    ['release-testing', 'TestFlight／Ad Hoc 測試'],
    ['app-store-connect', '上架：上傳到 App Store Connect'],
  ])
    method.append(new Option(l, v));
  method.value = st.exportMethod;
  grid.append(
    fieldBox('開發團隊 ID', team, '10 個大寫英文或數字（developer.apple.com 的 Membership）'),
    fieldBox('匯出方式', method),
  );
  const actions = h('div', 'actions');
  if (st.configured) {
    const del = h('button', 'danger', '移除簽章設定');
    del.type = 'button';
    del.addEventListener('click', async () => {
      if (
        await showConfirm('刪除 ios-signing.properties？之後打包的是模擬器用的 .app。', {
          title: '移除 iOS 簽章設定',
          ok: '移除',
          danger: true,
        })
      )
        await saveSigning({ ios: null });
    });
    actions.append(del);
  }
  const save = h('button', 'primary', '儲存簽章設定');
  save.type = 'button';
  save.addEventListener(
    'click',
    () => void saveSigning({ ios: { developmentTeam: team.value.trim().toUpperCase(), exportMethod: method.value } }),
  );
  actions.append(save);
  box.append(h('h3', '', '簽章（iPhone、TestFlight、App Store）'), badge, grid, actions);
  return box;
}

async function saveSigning(body: { android?: unknown; ios?: unknown }): Promise<void> {
  try {
    const r = await request<{ signing: SigningStatus }>(
      '/__build-settings/signing',
      post({ project: data!.project, ...body }),
    );
    data!.signing = r.signing;
    renderForm();
    setStatus('已儲存簽章設定');
  } catch (error) {
    await showAlert((error as Error).message, { title: '不能儲存簽章設定' });
  }
}

// ───────── 檢查、狀態 ─────────

function showErrors(): void {
  for (const { wrap, err } of fieldEls.values()) {
    wrap.classList.remove('bad');
    err.textContent = '';
  }
  const badSections = new Set<string>();
  for (const e of errors) {
    const el = fieldEls.get(e.path);
    if (el) {
      el.wrap.classList.add('bad');
      el.err.textContent = e.message;
    }
    badSections.add(SECTIONS.find((s) => s.fields.some((f) => f.path === e.path))?.id ?? '');
  }
  for (const a of tocEl.querySelectorAll<HTMLAnchorElement>('a'))
    a.classList.toggle('bad', badSections.has(a.dataset.section ?? ''));
}

const statusEl = $<HTMLSpanElement>('status');
let statusTimer = 0;
/** 頁首的一行狀態（幾秒後消失） */
function setStatus(text: string): void {
  statusEl.textContent = text;
  clearTimeout(statusTimer);
  statusTimer = window.setTimeout(() => {
    statusEl.textContent = '';
  }, 4000);
}

function updateTitle(): void {
  const d = dirty();
  docName.textContent = `projects/${data?.project ?? ''}/build.json${data && !data.exists && !d ? '（還沒有，用預設值）' : ''}`;
  docName.classList.toggle('dirty', d);
  saveBtn.disabled = !d || errors.length > 0;
  saveBtn.title = errors.length ? `有 ${errors.length} 個錯誤，修正後才能儲存` : '儲存到專案的 build.json（⌘/Ctrl+S）';
  revertBtn.disabled = !d;
  document.title = `${d ? '● ' : ''}建置與發布設定 · ${data?.project ?? ''}`;
  updateTargets();
}

let previewTimer = 0;
function onChange(): void {
  errors = validateBuildSettings(settings!);
  showErrors();
  updateTitle();
  updateIconPreview();
  clearTimeout(previewTimer);
  previewTimer = window.setTimeout(updateSplashPreview, 250);
}

// ───────── 預覽 ─────────

function updateIconPreview(): void {
  const box = $<HTMLDivElement>('iconPreview');
  const url = iconUrl();
  box.replaceChildren(
    ...(
      [
        ['mac', 'macOS'],
        ['win', 'Windows'],
        ['android', 'Android'],
        ['ios', 'iOS'],
      ] as const
    ).map(([cls, plat]) => {
      const cell = h('div', `icon-cell ${cls}`);
      const img = h('img');
      img.src = url;
      img.alt = '';
      cell.append(img, h('span', 'label', settings!.app.name || '—'), h('span', 'plat', plat));
      return cell;
    }),
  );
  const note = $<HTMLParagraphElement>('iconNote');
  note.className = 'icon-note';
  if (!(settings!.icon && data!.images.includes(settings!.icon))) {
    note.textContent = settings!.icon
      ? `專案裡還沒有 ${settings!.icon}：打包時用引擎預設的圖示（按「上傳圖片…」加上自己的）`
      : '沒有設定圖示：打包時用引擎預設的圖示';
    note.classList.add('warn');
    return;
  }
  const probe = new Image();
  probe.onload = () => {
    const { naturalWidth: w, naturalHeight: hh } = probe;
    const issues: string[] = [];
    if (w !== hh) issues.push('不是正方形（會被壓扁）');
    if (Math.min(w, hh) < 512) issues.push('太小（建議 1024×1024，至少 512×512）');
    note.textContent = `${settings!.icon}：${w}×${hh}${issues.length ? `，${issues.join('、')}` : ''}`;
    note.classList.toggle('warn', issues.length > 0);
  };
  probe.src = url;
}

type FrameKind = 'desktop' | 'landscape' | 'portrait';
const FRAMES: Record<FrameKind, { label: string; w: number; h: number }> = {
  desktop: { label: '電腦', w: 1280, h: 720 },
  landscape: { label: '手機橫向', w: 844, h: 390 },
  portrait: { label: '手機直向', w: 390, h: 844 },
};
let frameKind: FrameKind = 'desktop';

function renderFrameButtons(): void {
  const group = $<HTMLDivElement>('splashFrame');
  group.replaceChildren();
  for (const [kind, f] of Object.entries(FRAMES) as [FrameKind, (typeof FRAMES)[FrameKind]][]) {
    const b = h('button', kind === frameKind ? 'on' : '', f.label);
    b.type = 'button';
    b.addEventListener('click', () => {
      frameKind = kind;
      renderFrameButtons();
      updateSplashPreview();
    });
    group.append(b);
  }
}

function updateSplashPreview(): void {
  if (!settings) return;
  const s = settings.splash;
  const frame = FRAMES[frameKind];
  const stage = $<HTMLDivElement>('splashStage');
  const iframe = $<HTMLIFrameElement>('splashFrame0');
  const maxW = Math.max(200, stage.parentElement!.clientWidth - 48);
  const scale = Math.min(maxW / frame.w, 300 / frame.h);
  stage.style.width = `${Math.round(frame.w * scale)}px`;
  stage.style.height = `${Math.round(frame.h * scale)}px`;
  iframe.style.width = `${frame.w}px`;
  iframe.style.height = `${frame.h}px`;
  iframe.style.transform = `scale(${scale})`;
  stage.classList.toggle('off', !s.enabled);
  const image = s.image ? (data!.images.includes(s.image) ? imageUrl(s.image) : '') : iconUrl();
  const abs = image ? new URL(image, location.href).href : '';
  // 後面放一個假的遊戲畫面：看得出啟動畫面淡出後接著是遊戲
  const game =
    '<style>html,body{margin:0;height:100%;overflow:hidden}body{display:grid;place-items:center;background:radial-gradient(circle at 50% 40%,#3a5a2a,#141a10);color:#c8f07a;font:700 6vmin system-ui,sans-serif}</style><div>遊戲畫面</div>';
  iframe.srcdoc = `<!doctype html><html><head><meta charset="utf-8"></head><body>${s.enabled ? splashHtml(s, abs, { preview: true }) : ''}${game}</body></html>`;
}

$<HTMLButtonElement>('replayBtn').addEventListener('click', updateSplashPreview);
addEventListener('resize', () => {
  clearTimeout(previewTimer);
  previewTimer = window.setTimeout(updateSplashPreview, 150);
});

// ───────── 讀取、儲存 ─────────

async function load(project: string): Promise<void> {
  formEl.replaceChildren(h('p', 'loading', '讀取中…'));
  try {
    data = await request<Loaded>(`/__build-settings?project=${encodeURIComponent(project)}`);
  } catch (error) {
    formEl.replaceChildren(h('p', 'loading', `讀取失敗：${(error as Error).message}`));
    return;
  }
  settings = normalizeBuildSettings(data.settings, data.project);
  savedText = JSON.stringify(settings);
  imageVersion = Date.now();
  const url = new URL(location.href);
  if (data.project === data.current) url.searchParams.delete('project');
  else url.searchParams.set('project', data.project);
  history.replaceState(null, '', url);
  projectSelect.value = data.project;
  renderForm();
  onChange();
  updateSplashPreview();
}

async function save(): Promise<void> {
  if (!settings || !dirty()) return;
  errors = validateBuildSettings(settings);
  if (errors.length) {
    showErrors();
    await showAlert(errors.map((e) => `${e.path}：${e.message}`).join('\n'), { title: '設定有錯誤' });
    return;
  }
  try {
    const r = await request<{ settings: BuildSettings }>(
      '/__build-settings',
      post({ project: data!.project, settings }),
    );
    settings = r.settings;
    savedText = JSON.stringify(settings);
    data!.exists = true;
    updateTitle();
    setStatus('已儲存');
  } catch (error) {
    await showAlert((error as Error).message, { title: '不能儲存' });
  }
}

saveBtn.addEventListener('click', () => void save());
revertBtn.addEventListener('click', async () => {
  if (!dirty()) return;
  if (!(await showConfirm('放棄還沒儲存的修改？', { title: '還原', ok: '放棄修改', danger: true }))) return;
  settings = JSON.parse(savedText) as BuildSettings;
  renderForm();
  onChange();
});
addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    void save();
  }
});
addEventListener('beforeunload', (e) => {
  if (dirty()) e.preventDefault();
});

projectSelect.addEventListener('change', async () => {
  const next = projectSelect.value;
  if (
    dirty() &&
    !(await showConfirm(`${data!.project} 的設定還沒儲存，要放棄嗎？`, {
      title: '換專案',
      ok: '放棄修改',
      danger: true,
    }))
  ) {
    projectSelect.value = data!.project;
    return;
  }
  await load(next);
});

// ───────── 打包 ─────────

const TARGET_NAMES = { web: '網頁版', mac: 'macOS App', win: 'Windows App', android: 'Android App', ios: 'iOS App' };
let job: BuildJob | null = null;

interface TargetButton {
  label: string;
  sub: string;
  target: BuildJob['target'];
  action: 'build' | 'install';
  mac?: boolean;
}
const TARGETS: TargetButton[] = [
  { label: '網頁版', sub: 'web/', target: 'web', action: 'build' },
  { label: 'macOS App', sub: '.app', target: 'mac', action: 'build', mac: true },
  { label: 'Windows App', sub: '.exe', target: 'win', action: 'build' },
  { label: 'Android App', sub: '.apk', target: 'android', action: 'build' },
  { label: 'iOS App', sub: '.app／.ipa', target: 'ios', action: 'build', mac: true },
  { label: '裝到 Android 模擬器', sub: '', target: 'android', action: 'install' },
  { label: '裝到 iOS 模擬器', sub: '', target: 'ios', action: 'install', mac: true },
];

function updateTargets(): void {
  const box = $<HTMLDivElement>('targets');
  if (!data) return;
  const running = job?.state === 'running';
  const blocked = dirty() ? '先儲存設定再打包' : errors.length ? '設定有錯誤' : running ? '正在打包，請等它完成' : '';
  box.replaceChildren();
  for (const t of TARGETS) {
    if (t.mac && data.platform !== 'darwin') continue;
    const b = h('button', '', t.label);
    b.type = 'button';
    if (t.sub) b.append(h('span', 'sub', t.sub));
    b.disabled = !!blocked;
    b.title =
      blocked ||
      (t.action === 'install'
        ? '把打包好的 App 裝進模擬器並打開（沒開模擬器時自動啟動；不重新打包）'
        : `打包 ${data.project} 的${TARGET_NAMES[t.target]}（同 node hero build --${t.target}）`);
    b.addEventListener('click', () => void startJob(t));
    box.append(b);
  }
  $<HTMLParagraphElement>('buildNote').textContent = blocked
    ? `${blocked}。`
    : '先做格式、型別檢查與測試，全部通過才打包（要一點時間）。全螢幕照上面的設定。';
}

async function startJob(t: TargetButton): Promise<void> {
  try {
    const url = t.action === 'install' ? '/__projects/install' : '/__projects/build';
    const r = await request<{ job: BuildJob }>(url, post({ name: data!.project, target: t.target, fullscreen: false }));
    showJob(r.job);
    watchJob();
  } catch (error) {
    await showAlert((error as Error).message, { title: t.action === 'install' ? '不能安裝' : '不能打包' });
  }
}

let watching = false;
function watchJob(): void {
  if (watching) return;
  watching = true;
  const tick = async () => {
    try {
      const r = await request<{ job: BuildJob | null }>('/__projects/build');
      if (r.job) showJob(r.job);
      if (r.job?.state !== 'running') {
        watching = false;
        return;
      }
    } catch {
      /* 開發伺服器重新啟動中：繼續等 */
    }
    setTimeout(tick, 1000);
  };
  setTimeout(tick, 1000);
}

function showJob(j: BuildJob): void {
  job = j;
  const box = $<HTMLDivElement>('job');
  box.hidden = false;
  const verb = j.action === 'install' ? '安裝' : '打包';
  const what = `${j.name} · ${j.action === 'install' ? `${TARGET_NAMES[j.target]}→模擬器` : TARGET_NAMES[j.target]}`;
  const sec = Math.round(((j.endedAt ?? Date.now()) - j.startedAt) / 1000);
  const head = h('div', 'head');
  if (j.state === 'running') head.append(h('span', 'spin'), h('span', '', `${verb}中：${what}`));
  else if (j.state === 'done') head.append(h('span', 'ok', `✓ ${verb}完成：${what}（${sec} 秒）`));
  else head.append(h('span', 'fail', `✗ ${verb}失敗：${what}`));
  const parts: HTMLElement[] = [head];
  if (j.state !== 'done') parts.push(h('div', 'step', `${j.state === 'running' ? '目前' : '停在'}：${j.step}`));
  if (j.state === 'done' && j.outputs.length) {
    const ul = h('ul');
    for (const o of j.outputs) ul.append(h('li', '', o.trim()));
    parts.push(ul);
  }
  if (j.state !== 'done') {
    const pre = h('pre');
    pre.textContent = j.log
      .filter((l) => l.trim())
      .slice(-30)
      .join('\n');
    parts.push(pre);
    requestAnimationFrame(() => {
      pre.scrollTop = pre.scrollHeight;
    });
  }
  box.replaceChildren(...parts);
  updateTargets();
  if (j.state === 'done' && j.action !== 'install') void showAtlasReport(j.name, box);
}

/** 圖集的打包報告（node hero build 時打包；見 tools/atlas-build-plugin.ts） */
async function showAtlasReport(project: string, box: HTMLElement): Promise<void> {
  let r: { lines: string[]; removed: string[]; kept: { path: string; reason: string }[]; time: number };
  try {
    r = await request(`/__atlas/report?project=${encodeURIComponent(project)}`);
  } catch {
    return; // 沒有圖集
  }
  if (!r.lines.length || job?.name !== project) return;
  const details = h('details', 'atlas-report');
  const sum = h('summary', '', `圖集（${r.lines.filter((l) => !l.startsWith(' ')).length} 份）`);
  const pre = h('pre');
  pre.textContent = [
    ...r.lines,
    ...(r.removed.length ? [`輸出拿掉的原圖：${r.removed.length} 個（介面、特效檔查圖集）`] : []),
    ...r.kept.map((k) => `保留原圖：${k.path}（${k.reason}）`),
  ].join('\n');
  details.append(sum, pre);
  box.querySelector('.atlas-report')?.remove();
  box.append(details);
}

// ───────── 開始 ─────────

async function init(): Promise<void> {
  renderFrameButtons();
  const want = new URL(location.href).searchParams.get('project');
  try {
    const list = await request<{ current: string; projects: string[] }>('/__projects');
    for (const p of list.projects) projectSelect.append(new Option(p === list.current ? `${p}（目前）` : p, p));
    await load(want && list.projects.includes(want) ? want : list.current);
  } catch (error) {
    formEl.replaceChildren(h('p', 'loading', `讀取失敗：${(error as Error).message}`));
    return;
  }
  try {
    const r = await request<{ job: BuildJob | null }>('/__projects/build');
    if (r.job && (r.job.state === 'running' || r.job.name === data?.project)) {
      showJob(r.job);
      if (r.job.state === 'running') watchJob();
    }
  } catch {
    /* 沒有打包功能 */
  }
}

void init();
