/**
 * 頁首的「工具」按鈕：點了打開毛玻璃視窗，裡面依分類列出所有工具（App 圖示的樣子），
 * 滑鼠移過（或用鍵盤移到）顯示說明。工具的資料在 tools.ts。
 *
 * 開發伺服器在每個編輯器頁面的入口前面載入這個檔案（tools/project.ts），
 * 它把頁面裡的 <nav class="editor-nav"></nav> 換成「工具」與「外觀」（appearance.ts：淺色／深色）按鈕，各編輯器不用自己引用。
 *
 * 背景遮罩和視窗是 <body> 底下的兄弟元素（不是包在遮罩裡）：遮罩有 opacity、backdrop-filter 時，
 * 裡面的元素的 backdrop-filter 只看得到遮罩，毛玻璃就模糊不到後面的編輯器。
 */
import { appearanceButton } from './appearance';
import { h } from './dom';
import { TOOLS, TOOL_CATEGORIES, toolForPath, type ToolInfo } from './tools';

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 24×24、白色線條的圖示 */
function icon(content: string, className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = content; // 只有 tools.ts 裡寫死的內容
  return svg;
}

/** 按鈕上的圖示：九個小方塊 */
const GRID_ICON = [0, 1, 2]
  .flatMap((r) =>
    [0, 1, 2].map((c) => `<rect x="${3.5 + c * 6.5}" y="${3.5 + r * 6.5}" width="4" height="4" rx="1.2"/>`),
  )
  .join('');

const current = toolForPath(location.pathname);

let opened: { close: () => void } | null = null;

function openLauncher(button: HTMLButtonElement): void {
  if (opened) return;
  const backdrop = h('div', 'tl-backdrop');
  const win = h('div', 'tl-window');
  win.setAttribute('role', 'dialog');
  win.setAttribute('aria-modal', 'true');
  win.setAttribute('aria-label', '工具');
  const tip = h('div', 'tl-tip');
  tip.setAttribute('role', 'tooltip');
  tip.id = 'tl-tip';

  // ───── 標題列 ─────
  const head = h('div', 'tl-head');
  head.append(h('div', 'tl-title', '工具'), h('div', 'tl-sub', '點一下在另一個分頁打開（已經開著就切過去）'));
  const closeBtn = h('button', 'tl-close');
  closeBtn.type = 'button';
  closeBtn.title = '關閉（Esc）';
  closeBtn.setAttribute('aria-label', '關閉');
  closeBtn.append(icon('<path d="M6 6l12 12M18 6 6 18"/>', 'tl-close-icon'));
  head.append(closeBtn);

  // ───── 分類與工具 ─────
  const body = h('div', 'tl-body');
  const tiles: HTMLAnchorElement[] = [];
  for (const cat of TOOL_CATEGORIES) {
    const tools = TOOLS.filter((t) => t.category === cat.id);
    if (!tools.length) continue;
    const section = h('section', 'tl-cat');
    const grid = h('div', 'tl-grid');
    for (const t of tools) {
      const a = tile(t);
      tiles.push(a);
      grid.append(a);
    }
    section.append(h('h3', 'tl-cat-name', cat.name), grid);
    body.append(section);
  }
  win.append(head, body);

  // ───── 提示框 ─────
  let tipFor: HTMLElement | null = null;
  let tipTimer = 0;
  const showTip = (a: HTMLAnchorElement, t: ToolInfo, delay: number) => {
    clearTimeout(tipTimer);
    tipTimer = window.setTimeout(() => {
      tip.replaceChildren(
        h('div', 'tl-tip-title', t.title),
        h('div', 'tl-tip-desc', t.desc),
        ...(t.files ? [h('div', 'tl-tip-files', t.files)] : []),
        h('div', 'tl-tip-foot', t === current ? '● 目前的頁面' : '在另一個分頁打開'),
      );
      tip.classList.add('shown');
      tipFor = a;
      a.setAttribute('aria-describedby', tip.id);
      // 放在圖示下面置中，下面放不下就放上面；左右不超出畫面
      const r = a.getBoundingClientRect();
      const tw = tip.offsetWidth;
      const th = tip.offsetHeight;
      const left = Math.min(Math.max(8, r.left + r.width / 2 - tw / 2), innerWidth - tw - 8);
      const below = r.bottom + 8 + th <= innerHeight - 8;
      tip.style.left = `${left}px`;
      tip.style.top = `${below ? r.bottom + 8 : r.top - th - 8}px`;
      tip.dataset.side = below ? 'below' : 'above';
    }, delay);
  };
  const hideTip = (a?: HTMLElement) => {
    if (a && a !== tipFor) return;
    clearTimeout(tipTimer);
    tip.classList.remove('shown');
    tipFor?.removeAttribute('aria-describedby');
    tipFor = null;
  };

  function tile(t: ToolInfo): HTMLAnchorElement {
    const a = h('a', 'tl-tile');
    a.href = t.href;
    a.dataset.tool = t.id;
    const art = h('span', 'tl-icon');
    art.style.setProperty('--c1', t.colors[0]);
    art.style.setProperty('--c2', t.colors[1]);
    art.append(icon(t.icon, 'tl-glyph'));
    a.append(art, h('span', 'tl-name', t.name));
    a.setAttribute('aria-label', `${t.title}：${t.desc}`);
    if (t === current) {
      a.classList.add('current');
      a.setAttribute('aria-current', 'page');
      a.addEventListener('click', (e) => {
        e.preventDefault();
        close();
      });
    } else {
      a.target = t.target;
      a.addEventListener('click', (e) => {
        close();
        // ⌘/Ctrl、Shift、中鍵：交給瀏覽器（新分頁、新視窗）
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
        // 有些 App 的內嵌網頁（WebView）不能開新視窗，點了沒反應：開不了時在這個分頁打開
        e.preventDefault();
        const w = window.open(t.href, t.target);
        if (!w) location.href = t.href;
      });
    }
    // 已經有提示框時（從一個圖示移到另一個）馬上換，第一次稍微等一下
    a.addEventListener('pointerenter', () => showTip(a, t, tipFor ? 0 : 280));
    a.addEventListener('pointerleave', () => hideTip(a));
    a.addEventListener('focus', () => showTip(a, t, 0));
    a.addEventListener('blur', () => hideTip(a));
    return a;
  }

  /** 往 (dx, dy) 方向最近的圖示（偏離方向的距離算重一點，才會優先找同一列／同一欄） */
  const nearest = (from: HTMLElement, dx: number, dy: number) => {
    const center = (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    };
    const c = center(from);
    let best: HTMLAnchorElement | undefined;
    let bestScore = Infinity;
    for (const a of tiles) {
      if (a === from) continue;
      const p = center(a);
      const along = (p.x - c.x) * dx + (p.y - c.y) * dy;
      if (along <= 4) continue;
      const across = Math.abs((p.x - c.x) * dy) + Math.abs((p.y - c.y) * dx);
      const score = along + across * 2.5;
      if (score < bestScore) {
        bestScore = score;
        best = a;
      }
    }
    return best;
  };

  // ───── 鍵盤：Esc 關閉、方向鍵在圖示之間移動、Tab 留在視窗裡 ─────
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    const dir = { ArrowRight: [1, 0], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowUp: [0, -1] }[e.key];
    if (dir) {
      e.preventDefault();
      const from = tiles.find((a) => a === document.activeElement);
      (from ? nearest(from, dir[0], dir[1]) : tiles[0])?.focus();
    } else if (e.key === 'Tab') {
      const focusables = [closeBtn, ...tiles];
      const at = focusables.indexOf(document.activeElement as HTMLAnchorElement);
      if (e.shiftKey && at <= 0) {
        e.preventDefault();
        focusables[focusables.length - 1].focus();
      } else if (!e.shiftKey && at === focusables.length - 1) {
        e.preventDefault();
        focusables[0].focus();
      }
    }
  };

  function close(): void {
    if (opened !== handle) return;
    opened = null;
    hideTip();
    document.removeEventListener('keydown', onKey, true);
    removeEventListener('resize', close);
    button.setAttribute('aria-expanded', 'false');
    backdrop.classList.add('closing');
    win.classList.add('closing');
    setTimeout(() => {
      backdrop.remove();
      win.remove();
      tip.remove();
    }, 140);
    if (win.contains(document.activeElement)) button.focus({ preventScroll: true });
  }
  const handle = { close };
  opened = handle;

  backdrop.addEventListener('pointerdown', close);
  closeBtn.addEventListener('click', close);
  body.addEventListener('scroll', () => hideTip());
  document.addEventListener('keydown', onKey, true);
  addEventListener('resize', close);
  document.body.append(backdrop, win, tip);
  button.setAttribute('aria-expanded', 'true');
  (tiles.find((a) => a.classList.contains('current')) ?? tiles[0])?.focus({ preventScroll: true });
}

/** 把頁面裡的 <nav class="editor-nav"> 換成「工具」與「外觀」按鈕 */
export function mountToolLauncher(root: ParentNode = document): void {
  for (const nav of root.querySelectorAll<HTMLElement>('nav.editor-nav')) {
    if (nav.dataset.mounted) continue;
    nav.dataset.mounted = '1';
    const button = h('button', 'tl-button');
    button.type = 'button';
    button.title = '所有工具：編輯器、專案、發布、文件';
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-expanded', 'false');
    button.append(icon(GRID_ICON, 'tl-button-icon'), h('span', '', '工具'));
    button.addEventListener('click', () => (opened ? opened.close() : openLauncher(button)));
    nav.replaceChildren(button, appearanceButton());
  }
}

mountToolLauncher();
