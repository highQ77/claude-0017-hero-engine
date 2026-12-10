/**
 * 外觀：淺色／深色／跟著系統，以及玻璃的濃淡（macOS 27 Golden Gate 的「外觀」滑桿）。
 *
 * - 設定存在 localStorage（APPEARANCE_KEY），所有編輯器共用；別的分頁改了，這裡也跟著換。
 * - 開發伺服器在頁面最前面放一段同步的小程式（tools/project.ts 的 APPEARANCE_BOOT），
 *   頁面畫出來之前就套用，不會先閃一下別的顏色；這個模組負責之後的切換與按鈕。
 * - 色票在 theme.css：<html data-theme="light|dark"> 強制指定，沒有時跟著系統；--glass-tint 是玻璃的濃淡。
 * - 用 canvas 畫圖的編輯器讀 CSS 變數的顏色用 cssColor()，外觀改變時（THEME_EVENT）重畫。
 * - appearance.css 用 ?inline 讀成字串、自己放進 <style>：開發時一般的 CSS 模組會載入 Vite 的用戶端（/@vite/client），
 *   入口頁就會在切換專案、開發伺服器重新啟動時整頁重新整理（入口頁刻意不放 Vite 的用戶端，見 tools/project.ts）。
 */
import css from './appearance.css?inline';
import { h } from './dom';
import { storage } from './storage';

if (!document.querySelector('style[data-appearance]')) {
  const style = h('style');
  style.dataset.appearance = '';
  style.textContent = css;
  document.head.append(style);
}

export type AppearanceMode = 'auto' | 'light' | 'dark';
export interface Appearance {
  mode: AppearanceMode;
  /** 玻璃的濃淡：0 透明 ～ 1 有色 */
  tint: number;
}

export const APPEARANCE_KEY = 'editor:appearance';
/** 外觀改變時在 window 上發出的事件（淺色／深色換了、系統外觀換了、玻璃濃淡換了） */
export const THEME_EVENT = 'editor-themechange';

const DEFAULT: Appearance = { mode: 'auto', tint: 0.5 };
const dark = matchMedia('(prefers-color-scheme: dark)');

export function getAppearance(): Appearance {
  const v = storage.getJson<Partial<Appearance>>(APPEARANCE_KEY, {});
  const mode = v.mode === 'light' || v.mode === 'dark' ? v.mode : 'auto';
  const tint = typeof v.tint === 'number' && Number.isFinite(v.tint) ? Math.min(1, Math.max(0, v.tint)) : DEFAULT.tint;
  return { mode, tint };
}

/** 目前實際用的是不是深色 */
export function isDark(): boolean {
  const { mode } = getAppearance();
  return mode === 'dark' || (mode === 'auto' && dark.matches);
}

function apply(a: Appearance): void {
  const root = document.documentElement;
  if (a.mode === 'auto') delete root.dataset.theme;
  else root.dataset.theme = a.mode;
  root.style.setProperty('--glass-tint', String(a.tint));
  dispatchEvent(new CustomEvent(THEME_EVENT, { detail: { ...a, dark: isDark() } }));
}

export function setAppearance(patch: Partial<Appearance>): void {
  const next = { ...getAppearance(), ...patch };
  storage.set(APPEARANCE_KEY, JSON.stringify(next));
  apply(next);
}

/** 外觀改變時呼叫 fn（回傳取消的函式） */
export function onThemeChange(fn: () => void): () => void {
  addEventListener(THEME_EVENT, fn);
  return () => removeEventListener(THEME_EVENT, fn);
}

let probe: HTMLElement | null = null;
/**
 * CSS 變數算出來的顏色（rgb()／rgba() 字串，canvas 可以直接用）。
 * 色票用 light-dark() 寫成，直接讀變數會拿到沒算過的文字，要放到元素上讓瀏覽器算。
 */
export function cssColor(name: string): string {
  if (!probe) {
    probe = document.createElement('span');
    probe.style.display = 'none';
    document.body.append(probe);
  }
  probe.style.color = '';
  probe.style.color = name.startsWith('--') ? `var(${name})` : name;
  return getComputedStyle(probe).color;
}

// 系統外觀換了（跟著系統時）、別的分頁改了設定
dark.addEventListener('change', () => apply(getAppearance()));
addEventListener('storage', (e) => {
  if (e.key === APPEARANCE_KEY) apply(getAppearance());
});
apply(getAppearance());

// ───────── 頁首的「外觀」按鈕 ─────────

const SVG_NS = 'http://www.w3.org/2000/svg';
/** 半黑半白的圓 */
const ICON = '<path d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 2v14a7 7 0 0 1 0-14Z"/>';

const MODES: { id: AppearanceMode; name: string }[] = [
  { id: 'auto', name: '自動' },
  { id: 'light', name: '淺色' },
  { id: 'dark', name: '深色' },
];

let openPop: { close: () => void } | null = null;

function openPopover(button: HTMLButtonElement): void {
  if (openPop) return;
  const pop = h('div', 'ap-pop');
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', '外觀');

  const modes = h('div', 'ap-modes');
  modes.setAttribute('role', 'radiogroup');
  modes.setAttribute('aria-label', '外觀');
  const modeButtons = MODES.map((m) => {
    const b = h('button', 'ap-mode');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.dataset.mode = m.id;
    b.append(h('span', `ap-swatch ${m.id}`), h('span', '', m.name));
    b.addEventListener('click', () => {
      setAppearance({ mode: m.id });
      sync();
    });
    return b;
  });
  modes.append(...modeButtons);

  const tint = h('input');
  tint.type = 'range';
  tint.min = '0';
  tint.max = '1';
  tint.step = '0.05';
  tint.setAttribute('aria-label', '玻璃的濃淡');
  tint.addEventListener('input', () => setAppearance({ tint: Number(tint.value) }));
  const tintRow = h('div', 'ap-tint-row');
  tintRow.append(h('span', '', '透明'), tint, h('span', '', '有色'));
  const tintBox = h('div', 'ap-tint');
  tintBox.append(h('div', 'ap-title', 'Liquid Glass'), tintRow);

  pop.append(h('div', 'ap-title', '外觀'), modes, tintBox);

  function sync(): void {
    const a = getAppearance();
    for (const b of modeButtons) b.setAttribute('aria-checked', String(b.dataset.mode === a.mode));
    tint.value = String(a.tint);
  }
  sync();

  // 放在按鈕下面，靠右對齊；下面放不下（例如入口頁的按鈕在視窗底部）就放上面；不超出畫面
  document.body.append(pop);
  const r = button.getBoundingClientRect();
  const ph = pop.offsetHeight;
  const below = r.bottom + 8 + ph <= innerHeight - 8;
  const top = below ? r.bottom + 8 : r.top - 8 - ph;
  pop.style.top = `${Math.max(8, Math.min(top, innerHeight - ph - 8))}px`;
  pop.style.left = `${Math.max(8, Math.min(r.right - pop.offsetWidth, innerWidth - pop.offsetWidth - 8))}px`;

  const onDown = (e: PointerEvent) => {
    if (!pop.contains(e.target as Node) && !button.contains(e.target as Node)) close();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      button.focus({ preventScroll: true });
    }
  };
  function close(): void {
    if (openPop !== handle) return;
    openPop = null;
    document.removeEventListener('pointerdown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    removeEventListener('resize', close);
    removeEventListener(THEME_EVENT, sync);
    button.setAttribute('aria-expanded', 'false');
    pop.classList.add('closing');
    setTimeout(() => pop.remove(), 120);
  }
  const handle = { close };
  openPop = handle;
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  addEventListener('resize', close);
  addEventListener(THEME_EVENT, sync);
  button.setAttribute('aria-expanded', 'true');
  (modeButtons.find((b) => b.getAttribute('aria-checked') === 'true') ?? modeButtons[0]).focus({ preventScroll: true });
}

/** 「外觀」按鈕（toolLauncher.ts 放在「工具」按鈕旁邊） */
export function appearanceButton(): HTMLButtonElement {
  const button = h('button', 'ap-button');
  button.type = 'button';
  button.title = '外觀：淺色／深色、玻璃的濃淡';
  button.setAttribute('aria-label', '外觀');
  button.setAttribute('aria-haspopup', 'dialog');
  button.setAttribute('aria-expanded', 'false');
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'ap-icon');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = ICON;
  button.append(svg);
  button.addEventListener('click', () => (openPop ? openPop.close() : openPopover(button)));
  return button;
}
