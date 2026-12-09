/**
 * 入口頁（/portal.html）：置中的毛玻璃對話框列出 projects/ 裡的專案，點一下切換專案，也可以新增、匯入（別人的）、匯出成 zip、刪除、打包專案
 * （同 node hero create／remove／build：檔案操作共用 tools/project-files.js；打包在背景執行 node hero build，
 * 見 tools/project-build.ts）。
 * 切換＝ node hero select 名稱（寫進 .selected-project）＋ 開發伺服器換成那個專案後重新啟動（tools/project.ts 的 /__projects）。
 * 切換時不重新整理頁面（頁面沒有 Vite 用戶端）：等伺服器換好後就地更新列表，背景動畫不中斷、畫面不跳動。
 * 背景是一組旋轉的 3D 幾何物件（three.js），滑鼠移動時鏡頭會稍微跟著偏。
 */
import * as THREE from 'three';
import { RenderPipeline, WebGPURenderer } from 'three/webgpu';
import { refractionBand } from '../../render/refraction';
import { type ShaderNode, tsl } from '../../render/tsl';
import { showAlert, showPrompt } from '../shared/dialog';
import { h } from '../shared/dom';
import { request } from '../shared/http';
import { readZip } from './zip';

// ───────── 專案列表 ─────────

interface ProjectList {
  current: string;
  saved: string;
  default: string;
  platform?: string;
  projects: string[];
  details?: { name: string; summary: string }[];
}

/** 打包的狀態（tools/project-build.ts 的 BuildJob） */
interface BuildJob {
  name: string;
  /** build：打包；install：安裝到模擬器 */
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

const listEl = document.getElementById('list') as HTMLUListElement;
const statusEl = document.getElementById('status') as HTMLParagraphElement;
let current = '';
/** 預設專案（不能刪除） */
let defaultProject = '';
let switching = false;
/** 可以打包 macOS App（開發伺服器在 macOS 上） */
let canBuildMac = false;
/** 正在打包的專案（沒有時是 null） */
let building: BuildJob | null = null;
/** 專案名稱：小寫英文、數字、連字號（和 tools/project-files.js 的 VALID_NAME 一樣；伺服器會再檢查一次） */
const VALID_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const EDIT_ICON =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.5 2.5l3 3L6 13H3v-3z"/><path d="M9 4l3 3"/></svg>';
const BUILD_ICON =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 1.8l5.7 3.1v6.2L8 14.2l-5.7-3.1V4.9z"/><path d="M2.4 4.9L8 8l5.6-3.1M8 8v6.1"/></svg>';
const EXPORT_ICON =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2v8M4.8 6.8L8 10l3.2-3.2"/><path d="M2.5 10.5v2.5h11v-2.5"/></svg>';
const TRASH_ICON =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.8 7v4M9.2 7v4"/></svg>';

/** 標題下的說明列兼狀態列（固定一行高：換文字時對話框大小不變） */
const HINT = [
  document.createTextNode('選擇要開發的專案（同 '),
  h('code', '', 'node hero select'),
  document.createTextNode('）'),
];
function setStatus(text: string | Node[] = HINT, tone: '' | 'busy' | 'error' = ''): void {
  statusEl.className = `status${tone ? ` ${tone}` : ''}`;
  if (typeof text === 'string') statusEl.textContent = text;
  else statusEl.replaceChildren(...text);
  statusEl.title = statusEl.textContent ?? '';
}

/** official-demo-003-ui2d-ui3d → { num: '003', title: 'ui2d-ui3d' }；其他名稱沒有編號 */
function splitName(name: string): { num: string; title: string } {
  const m = /^(?:official-)?demo-(\d+)-(.+)$/.exec(name);
  return m ? { num: m[1], title: m[2] } : { num: name.slice(0, 2).toUpperCase(), title: name };
}

function item(name: string, summary: string): HTMLLIElement {
  const { num, title } = splitName(name);
  const btn = h('button', 'item');
  btn.type = 'button';
  btn.dataset.name = name;
  const text = h('span');
  text.append(h('span', 'name', title), h('span', summary ? 'summary' : 'summary empty', summary || '（沒有說明）'));
  btn.append(h('span', 'num', num), text, h('span', 'tag'));
  btn.addEventListener('click', () => void select(name, btn));
  const li = h('li');
  // 右邊的動作按鈕：編輯說明、刪除（預設專案是測試與手冊會用到的，不能刪）
  const actions = h('div', 'actions');
  const action = (cls: string, label: string, icon: string, run: () => void) => {
    const b = h('button', `act ${cls}`);
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.innerHTML = icon;
    b.addEventListener('click', run);
    actions.append(b);
  };
  action('build', `打包 ${name}（同 node hero build）`, BUILD_ICON, () =>
    openBuildMenu(name, actions.firstElementChild as HTMLButtonElement),
  );
  action('export', `匯出 ${name} 成 zip（給別人用「匯入專案」匯入）`, EXPORT_ICON, () => void exportZip(name));
  action('edit', `編輯 ${name} 的說明`, EDIT_ICON, () => void editSummary(name, btn));
  if (name !== defaultProject)
    action('del', `刪除專案 ${name}（同 node hero remove）`, TRASH_ICON, () => void remove(name));
  btn.style.paddingRight = `${actions.children.length * 34 + 18}px`;
  li.append(btn, actions);
  return li;
}

/** 標出目前的專案（就地改 class，不重建列表：畫面不會閃） */
function markCurrent(): void {
  for (const btn of listEl.querySelectorAll<HTMLButtonElement>('.item')) {
    const on = btn.dataset.name === current;
    const packing = building?.name === btn.dataset.name;
    btn.classList.toggle('current', on);
    btn.classList.toggle('busy', packing);
    btn.disabled = false;
    btn.toggleAttribute('aria-current', on);
    btn.title = on ? `${btn.dataset.name}（目前的專案）` : `切換到 ${btn.dataset.name}`;
    btn.querySelector('.tag')!.textContent = packing ? `${VERB(building!)}中` : on ? '目前' : '';
    // 打包時：不能再開始另一個打包，也不能刪除正在打包的專案
    for (const b of btn.nextElementSibling?.querySelectorAll('button') ?? [])
      b.disabled = (!!building && b.classList.contains('build')) || (packing && b.classList.contains('del'));
  }
  listEl.classList.remove('switching');
}

/** 讀取專案列表；列表一樣時只更新標示 */
async function load(): Promise<void> {
  let data: ProjectList;
  try {
    data = await request<ProjectList>('/__projects');
  } catch (error) {
    setStatus(`讀不到專案列表：${(error as Error).message}（請用 node hero dev 開啟）`, 'error');
    return;
  }
  current = data.current;
  defaultProject = data.default ?? '';
  canBuildMac = data.platform === 'darwin';
  const shown = [...listEl.querySelectorAll<HTMLButtonElement>('.item')].map((b) => b.dataset.name);
  if (shown.join('\n') !== data.projects.join('\n')) {
    const summaries = new Map((data.details ?? []).map((d) => [d.name, d.summary]));
    listEl.replaceChildren(...data.projects.map((name) => item(name, summaries.get(name) ?? '')));
  }
  markCurrent();
  if (!data.projects.length) setStatus('projects/ 裡還沒有專案。用 node hero create 名稱 建立');
  else if (data.saved && data.saved !== current)
    setStatus(`這次執行用的是環境變數 PROJECT 指定的專案（node hero select 存的是 ${data.saved}）`);
}

/** 切換專案：存成預設專案（同 node hero select），等開發伺服器換好專案後就地更新列表（不重新整理頁面） */
async function select(name: string, btn: HTMLButtonElement): Promise<void> {
  if (switching) return;
  if (name === current) {
    // 已經是目前的專案：只確認存成預設
    try {
      await request('/__projects/select', post({ name, save: true }));
      setStatus(`已選擇專案 ${name}`);
    } catch (error) {
      setStatus(`選擇專案失敗：${(error as Error).message}`, 'error');
    }
    return;
  }
  switching = true;
  for (const b of document.querySelectorAll<HTMLButtonElement>('.list button, #addBtn, #openBtn')) b.disabled = true;
  listEl.classList.add('switching');
  btn.classList.add('busy');
  btn.querySelector('.tag')!.textContent = '切換中';
  setStatus(`切換到 ${name}，開發伺服器重新啟動中…`, 'busy');
  try {
    await request('/__projects/select', post({ name, save: true }));
    let ok = false;
    for (let i = 0; i < 60 && !ok; i++) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        ok = (await request<ProjectList>('/__projects')).current === name;
      } catch {
        /* 重新啟動中 */
      }
    }
    if (!ok) throw new Error('開發伺服器沒有在時間內重新啟動');
    current = name;
    markCurrent();
    setStatus(`已切換到 ${name}`);
  } catch (error) {
    markCurrent();
    setStatus(`切換專案失敗：${(error as Error).message}`, 'error');
  } finally {
    switching = false;
    addBtn.disabled = openBtn.disabled = false;
    btn.focus();
  }
}

// ───────── 打包 ─────────

const TARGET_LABEL = (job: Pick<BuildJob, 'target' | 'fullscreen' | 'action'>) =>
  job.action === 'install'
    ? `安裝到 ${{ web: '網頁版', mac: 'macOS App', win: 'Windows App', android: 'Android', ios: 'iOS' }[job.target]} 模擬器`
    : `${{ web: '網頁版', mac: 'macOS App', win: 'Windows App', android: 'Android App', ios: 'iOS App' }[job.target]}${job.fullscreen ? '（全螢幕）' : ''}`;
/** 打包或安裝 */
const VERB = (job: Pick<BuildJob, 'action'>) => (job.action === 'install' ? '安裝' : '打包');
let menu: HTMLElement | null = null;

function closeMenu(): void {
  menu?.remove();
  menu = null;
}
document.addEventListener('pointerdown', (e) => {
  if (menu && !menu.contains(e.target as Node)) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && menu) {
    closeMenu();
    e.stopPropagation();
  }
});
addEventListener('resize', closeMenu);

/** 打包按鈕的選單：網頁版、macOS App（開發伺服器在 macOS 上時才有）、Windows App（macOS 上是跨平台編譯）、Android App、iOS App（macOS 上才有） */
function openBuildMenu(name: string, anchor: HTMLButtonElement): void {
  if (menu) return closeMenu();
  if (switching || building) return;
  const options: {
    label: string;
    hint: string;
    target: BuildJob['target'];
    fullscreen: boolean;
    action?: BuildJob['action'];
  }[] = [{ label: '網頁版', hint: `dist/${name}/web/`, target: 'web', fullscreen: false }];
  // 全螢幕、螢幕方向、App 名稱、圖示…都照建置設定（build.json）
  if (canBuildMac)
    options.push({ label: 'macOS App', hint: `dist/${name}/mac/（.app）`, target: 'mac', fullscreen: false });
  options.push(
    { label: 'Windows App', hint: `dist/${name}/win/（安裝程式與免安裝 .exe）`, target: 'win', fullscreen: false },
    {
      label: 'Android App',
      hint: `dist/${name}/android/（測試用 APK；有簽章設定時另有上架用 AAB）`,
      target: 'android',
      fullscreen: false,
    },
    {
      label: '安裝到 Android 模擬器',
      hint: '把打包好的 APK 裝進模擬器並打開（沒開模擬器時自動啟動；不重新打包）',
      target: 'android',
      fullscreen: false,
      action: 'install',
    },
  );
  if (canBuildMac)
    options.push(
      {
        label: 'iOS App',
        hint: `dist/${name}/ios/（模擬器用 .app；有簽章設定時是 iPhone 用 .ipa）`,
        target: 'ios',
        fullscreen: false,
      },
      {
        label: '安裝到 iOS 模擬器',
        hint: '把打包好的模擬器用 .app 裝進模擬器並打開（沒開模擬器時自動啟動；不重新打包）',
        target: 'ios',
        fullscreen: false,
        action: 'install',
      },
    );
  const el = h('div', 'menu');
  el.setAttribute('role', 'menu');
  el.append(h('div', 'menu-title', `打包 ${name}`));
  // 建置設定編輯器：設定這個專案（不用切換專案）
  const settings = h('a', 'menu-item settings');
  settings.setAttribute('role', 'menuitem');
  settings.href = `/build-editor.html?project=${encodeURIComponent(name)}`;
  settings.target = 'hero-build-editor';
  settings.append(
    h('span', '', '建置與發布設定…'),
    h('span', 'menu-hint', 'App 名稱、版本號、圖示、啟動畫面、全螢幕、螢幕方向、簽章'),
  );
  settings.addEventListener('click', closeMenu);
  el.append(settings);
  for (const o of options) {
    const b = h('button', 'menu-item');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.append(h('span', '', o.label), h('span', 'menu-hint', o.hint));
    b.addEventListener('click', () => {
      closeMenu();
      if (o.action === 'install') void install(name, o.target);
      else void build(name, o.target, o.fullscreen);
    });
    el.append(b);
  }
  el.append(h('div', 'menu-note', '先做格式、型別檢查與測試，全部通過才打包（要一點時間）'));
  document.body.append(el);
  // 放在按鈕下面、右邊對齊；下面放不下時放上面
  const r = anchor.getBoundingClientRect();
  const w = el.offsetWidth;
  const hgt = el.offsetHeight;
  el.style.left = `${Math.max(8, Math.min(innerWidth - w - 8, r.right - w))}px`;
  el.style.top = `${r.bottom + 6 + hgt > innerHeight - 8 ? Math.max(8, r.top - 6 - hgt) : r.bottom + 6}px`;
  menu = el;
  el.querySelector<HTMLButtonElement>('.menu-item')?.focus();
}

/** 開始打包（同 PROJECT=名稱 node hero build；不會切換專案），之後由 watchBuild 更新進度 */
async function build(name: string, target: BuildJob['target'], fullscreen: boolean): Promise<void> {
  try {
    const r = await request<{ job: BuildJob }>('/__projects/build', post({ name, target, fullscreen }));
    showBuild(r.job);
    watchBuild();
  } catch (error) {
    setStatus(`不能打包：${(error as Error).message}`, 'error');
  }
}

/** 把打包好的 App 安裝到模擬器（同 PROJECT=名稱 node hero install --android），進度和打包一樣由 watchBuild 更新 */
async function install(name: string, target: BuildJob['target']): Promise<void> {
  try {
    const r = await request<{ job: BuildJob }>('/__projects/install', post({ name, target }));
    showBuild(r.job);
    watchBuild();
  } catch (error) {
    setStatus(`不能安裝：${(error as Error).message}`, 'error');
  }
}

let watching = false;
/** 每秒問一次打包的進度，直到完成（開發伺服器重新啟動時暫時問不到，繼續等） */
function watchBuild(): void {
  if (watching) return;
  watching = true;
  const tick = async () => {
    let job: BuildJob | null = null;
    try {
      job = (await request<{ job: BuildJob | null }>('/__projects/build')).job;
    } catch {
      setTimeout(tick, 1000);
      return;
    }
    if (job) showBuild(job);
    if (job?.state === 'running') setTimeout(tick, 1000);
    else watching = false;
  };
  setTimeout(tick, 1000);
}

/** 依打包的狀態更新那一列與狀態列；剛結束時顯示結果 */
function showBuild(job: BuildJob): void {
  const was = building;
  building = job.state === 'running' ? job : null;
  if (!switching) markCurrent();
  const what = `${job.name}（${TARGET_LABEL(job)}）`;
  const verb = VERB(job);
  if (job.state === 'running') {
    if (!switching) setStatus(`${verb} ${what}：${job.step}…`, 'busy');
    return;
  }
  if (!was) return; // 打開頁面前就結束的打包：不再顯示
  const sec = Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 1000);
  if (job.state === 'done') {
    setStatus(`✓ ${what}${verb}完成（${sec} 秒）：${job.outputs.join('、') || `dist/${job.name}/`}`);
    return;
  }
  setStatus(`✗ ${what}${verb}失敗（在「${job.step}」）`, 'error');
  const tail = job.log.filter((l) => l.trim()).slice(-25);
  void showAlert(`在「${job.step}」失敗。最後的輸出：\n\n${tail.join('\n')}`, { title: `${verb} ${job.name} 失敗` });
}

// ───────── 編輯說明、新增、刪除專案 ─────────

/** 編輯專案說明：改寫 src/main.ts 開頭註解的第一行，改好後就地更新那一列 */
async function editSummary(name: string, btn: HTMLButtonElement): Promise<void> {
  if (switching) return;
  const el = btn.querySelector('.summary')!;
  const old = el.classList.contains('empty') ? '' : (el.textContent ?? '');
  const text = await showPrompt(
    `顯示在專案名稱下面的一句話（存在 projects/${name}/src/main.ts 開頭註解的第一行）`,
    old,
    {
      title: `${name} 的說明`,
      ok: '儲存',
      placeholder: '例如：太空射擊小遊戲',
      validate: (v) => {
        const t = v.trim();
        if (!t) return '請輸入說明';
        if (t.includes('*/')) return '不能有 */';
        if (t.length > 80) return '最多 80 個字';
        return null;
      },
    },
  );
  if (text === null || text.trim() === old) return;
  try {
    const r = await request<{ summary: string }>('/__projects/summary', post({ name, summary: text }));
    el.textContent = r.summary;
    el.classList.remove('empty');
    setStatus(`已更新 ${name} 的說明`);
  } catch (error) {
    setStatus(`更新說明失敗：${(error as Error).message}`, 'error');
  }
}

const addBtn = document.getElementById('addBtn') as HTMLButtonElement;
addBtn.addEventListener('click', () => void add());

/** 新增專案：輸入名稱，用範本建立（同 node hero create）；建立後不自動切換，點一下就切換 */
async function add(): Promise<void> {
  if (switching) return;
  const existing = new Set([...listEl.querySelectorAll<HTMLButtonElement>('.item')].map((b) => b.dataset.name));
  const name = await showPrompt('專案名稱（小寫英文、數字、連字號）：建立在 projects/<名稱>/', '', {
    title: '新增專案',
    ok: '建立',
    placeholder: 'my-game',
    validate: (v) => {
      const n = v.trim();
      if (!n) return '請輸入專案名稱';
      if (!VALID_NAME.test(n)) return '只能用小寫英文、數字和連字號（-），而且要以英文或數字開頭';
      if (existing.has(n)) return `已經有專案 ${n}`;
      return null;
    },
  });
  if (name === null) return;
  const n = name.trim();
  try {
    await request('/__projects/create', post({ name: n }));
  } catch (error) {
    setStatus(`建立專案失敗：${(error as Error).message}`, 'error');
    return;
  }
  await load();
  const btn = listEl.querySelector<HTMLButtonElement>(`.item[data-name="${CSS.escape(n)}"]`);
  if (btn) {
    btn.classList.add('fresh');
    btn.addEventListener('animationend', () => btn.classList.remove('fresh'), { once: true });
    btn.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    btn.focus();
  }
  setStatus(`已建立 projects/${n}/：點一下就切換到這個專案`);
}

/** 檔案大小的文字（KB、MB、GB） */
function sizeText(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

/**
 * 匯出專案成 <名稱>.zip（瀏覽器下載；開發伺服器邊壓縮邊傳，tools/project-export.ts）。
 * 先問伺服器能不能匯出（名稱、大小），有錯誤時顯示在狀態列；node_modules、dist 和 . 開頭的檔案不放進去
 */
async function exportZip(name: string): Promise<void> {
  const q = `name=${encodeURIComponent(name)}`;
  let info: { files: number; bytes: number };
  try {
    info = await request(`/__projects/export?${q}&check=1`);
  } catch (error) {
    setStatus(`不能匯出：${(error as Error).message}`, 'error');
    return;
  }
  const a = h('a');
  a.href = `/__projects/export?${q}`;
  a.download = `${name}.zip`;
  document.body.append(a);
  a.click();
  a.remove();
  setStatus(`下載 ${name}.zip（${info.files} 個檔案、${sizeText(info.bytes)}）`);
}

/** 刪除專案（同 node hero remove）：列出會刪掉的資料夾，輸入專案名稱確認 */
async function remove(name: string): Promise<void> {
  if (switching) return;
  let info: { targets: { path: string; files: number }[]; selected: boolean; switchTo: string };
  try {
    info = await request(`/__projects/remove?name=${encodeURIComponent(name)}`);
  } catch (error) {
    setStatus(`不能刪除：${(error as Error).message}`, 'error');
    return;
  }
  const lines = info.targets.map((t) => `・${t.path}（${t.files} 個檔案）`).join('\n');
  const answer = await showPrompt(
    `會刪掉：\n${lines}${info.switchTo ? `\n\n這是開發伺服器正在用的專案：會先切換到 ${info.switchTo} 再刪除` : ''}${info.selected ? `\n\n這是 node hero select 選的專案：刪除後改選 ${defaultProject}` : ''}\n\n⚠ 刪除後無法復原（不會放進垃圾桶）。請輸入專案名稱確認：`,
    '',
    {
      title: `刪除專案 ${name}`,
      ok: '刪除',
      danger: true,
      placeholder: name,
      validate: (v) => (v.trim() === name ? null : `請輸入 ${name}`),
    },
  );
  if (answer === null) return;
  if (info.switchTo) return removeCurrent(name, info.switchTo);
  try {
    const r = await request<{ reselected: string }>('/__projects/remove', post({ name }));
    await load();
    setStatus(`已刪除專案 ${name}${r.reselected ? `（目前選擇改為 ${r.reselected}）` : ''}`);
  } catch (error) {
    setStatus(`刪除專案失敗：${(error as Error).message}`, 'error');
  }
}

/** 刪除正在用的專案：伺服器先換成 switchTo、重新啟動後再刪；等兩件事都完成再更新列表 */
async function removeCurrent(name: string, switchTo: string): Promise<void> {
  switching = true;
  for (const b of document.querySelectorAll<HTMLButtonElement>('.list button, #addBtn, #openBtn')) b.disabled = true;
  listEl.classList.add('switching');
  const btn = listEl.querySelector<HTMLButtonElement>(`.item[data-name="${CSS.escape(name)}"]`);
  btn?.classList.add('busy');
  if (btn) btn.querySelector('.tag')!.textContent = '刪除中';
  setStatus(`切換到 ${switchTo} 後刪除 ${name}…`, 'busy');
  try {
    await request('/__projects/remove', post({ name }));
    let ok = false;
    for (let i = 0; i < 60 && !ok; i++) {
      await new Promise((r) => setTimeout(r, 400));
      try {
        const d = await request<ProjectList>('/__projects');
        ok = d.current === switchTo && !d.projects.includes(name);
      } catch {
        /* 重新啟動中 */
      }
    }
    if (!ok) throw new Error('開發伺服器沒有在時間內完成（請看終端機的訊息）');
    await load();
    setStatus(`已刪除專案 ${name}，目前的專案改為 ${switchTo}`);
  } catch (error) {
    await load();
    setStatus(`刪除專案失敗：${(error as Error).message}`, 'error');
  } finally {
    switching = false;
    addBtn.disabled = openBtn.disabled = false;
  }
}

// ───────── 匯入別人的專案 ─────────

const openBtn = document.getElementById('openBtn') as HTMLButtonElement;
/** 選資料夾、選 zip 用的隱藏欄位（瀏覽器的檔案選擇視窗） */
function filePicker(setup: (input: HTMLInputElement) => void, onPick: (files: File[]) => void): HTMLInputElement {
  const input = h('input');
  input.type = 'file';
  input.hidden = true;
  setup(input);
  input.addEventListener('change', () => onPick([...(input.files ?? [])]));
  document.body.append(input);
  return input;
}
const folderPicker = filePicker(
  (i) => {
    i.multiple = true;
    i.webkitdirectory = true;
  },
  (files) => void openFolder(files),
);
const zipPicker = filePicker(
  (i) => {
    i.accept = '.zip,application/zip';
  },
  (files) => files[0] && void openZip(files[0]),
);
const pick = (input: HTMLInputElement) => {
  input.value = '';
  input.click();
};

/** 「匯入專案」的選單：資料夾或 .zip 檔 */
openBtn.addEventListener('click', () => {
  if (menu) return closeMenu();
  if (switching) return;
  const el = h('div', 'menu');
  el.setAttribute('role', 'menu');
  el.append(h('div', 'menu-title', '匯入別人的專案'));
  const option = (label: string, hint: string, run: () => void) => {
    const b = h('button', 'menu-item');
    b.type = 'button';
    b.setAttribute('role', 'menuitem');
    b.append(h('span', '', label), h('span', 'menu-hint', hint));
    b.addEventListener('click', () => {
      closeMenu();
      run();
    });
    el.append(b);
  };
  option('選擇資料夾…', '專案資料夾（裡面有 index.html）', () => pick(folderPicker));
  option('選擇 .zip 檔…', '把專案資料夾壓縮成的 zip', () => pick(zipPicker));
  el.append(h('div', 'menu-note', '會複製到 projects/ 並切換過去；node_modules、dist、隱藏檔不會複製'));
  document.body.append(el);
  const r = openBtn.getBoundingClientRect();
  el.style.left = `${Math.max(8, Math.min(innerWidth - el.offsetWidth - 8, r.right - el.offsetWidth))}px`;
  el.style.top = `${r.bottom + 6}px`;
  menu = el;
  el.querySelector<HTMLButtonElement>('.menu-item')?.focus();
});

/** 略過的檔案與資料夾（和 tools/project-files.js 的 skipImportSegment 一樣；伺服器會再檢查一次） */
const skipSegment = (s: string) => s.startsWith('.') || s === 'node_modules' || s === 'dist' || s === '__MACOSX';

/** 要複製的一個檔案：專案裡的路徑、大小、內容（zip 裡的檔案用到時才解壓縮） */
interface SourceFile {
  path: string;
  size: number;
  blob(): Promise<Blob>;
}

/** 選的資料夾 */
function openFolder(files: File[]): Promise<void> {
  return openProject(
    files.map((f) => ({ path: f.webkitRelativePath || f.name, size: f.size, blob: async () => f })),
    '這個資料夾',
  );
}

/** 選的 zip 檔：先讀出檔案列表（內容複製時才解壓縮） */
async function openZip(file: File): Promise<void> {
  if (switching) return;
  setStatus(`讀取 ${file.name}…`, 'busy');
  let entries: Awaited<ReturnType<typeof readZip>>;
  try {
    entries = await readZip(file);
  } catch (error) {
    setStatus();
    await showAlert(`${file.name}：${(error as Error).message}`, { title: '不能匯入' });
    return;
  }
  setStatus();
  // zip 裡直接是專案的檔案（沒有外層資料夾）時，用 zip 的檔名當資料夾名稱
  const folder = file.name.replace(/\.zip$/i, '');
  const flat = entries.some((e) => e.path === 'index.html');
  return openProject(
    entries.map((e) => ({ path: flat ? `${folder}/${e.path}` : e.path, size: e.size, blob: () => e.read() })),
    `${file.name} `,
  );
}

/** 資料夾名稱 → 合法的專案名稱（小寫、其他字元換成連字號；已經有同名專案時加上 -2、-3…） */
function suggestName(folder: string, existing: Set<string | undefined>): string {
  const base =
    folder
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 56) || 'my-game';
  let name = base;
  for (let i = 2; existing.has(name); i++) name = `${base}-${i}`;
  return name;
}

/**
 * 匯入別人的專案：資料夾或 zip 裡最淺的、有 index.html 的那一層（例如解壓縮後多一層也沒關係）複製到 projects/<名稱>/，
 * 完成後切換過去。檔案一個一個傳到開發伺服器（tools/project-import.ts），全部傳完才放進 projects/。
 */
async function openProject(files: SourceFile[], kind: string): Promise<void> {
  if (!files.length || switching) return;
  const paths = files.map((f) => f.path);
  // 專案的最上層：最淺的 index.html 所在的資料夾
  const roots = paths
    .filter((p) => /(^|\/)index\.html$/.test(p) && !p.split('/').some(skipSegment))
    .map((p) => p.slice(0, -'index.html'.length))
    .sort((a, b) => a.split('/').length - b.split('/').length);
  if (!roots.length) {
    await showAlert(
      `${kind}裡找不到 index.html，不是 Hero Engine 的專案。\n專案資料夾是裡面有 index.html、src/、public/ 的那一個。`,
      {
        title: '不能匯入',
      },
    );
    return;
  }
  const root = roots[0];
  const items = files
    .map((file, i) => ({ file, path: paths[i] }))
    .filter((x) => x.path.startsWith(root))
    .map((x) => ({ ...x.file, path: x.path.slice(root.length) }))
    .filter((x) => !x.path.split('/').some(skipSegment));
  const folder = root.split('/').filter(Boolean).pop() ?? 'my-game';
  const existing = new Set([...listEl.querySelectorAll<HTMLButtonElement>('.item')].map((b) => b.dataset.name));
  const size = items.reduce((n, x) => n + x.size, 0);
  const name = await showPrompt(
    `「${folder}」有 ${items.length} 個檔案（${size < 1024 * 1024 ? `${Math.max(1, Math.round(size / 1024))} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`}），會複製到 projects/<名稱>/ 並切換過去。\n專案名稱（小寫英文、數字、連字號）：`,
    suggestName(folder, existing),
    {
      title: '匯入專案',
      ok: '匯入',
      validate: (v) => {
        const n = v.trim();
        if (!n) return '請輸入專案名稱';
        if (!VALID_NAME.test(n)) return '只能用小寫英文、數字和連字號（-），而且要以英文或數字開頭';
        if (existing.has(n)) return `已經有專案 ${n}`;
        return null;
      },
    },
  );
  if (name === null) return;
  const n = name.trim();

  switching = true;
  for (const b of document.querySelectorAll<HTMLButtonElement>('.list button, #addBtn, #openBtn')) b.disabled = true;
  let token = '';
  try {
    token = (await request<{ token: string }>('/__projects/import/begin', post({ name: n }))).token;
    let done = 0;
    // 同時傳幾個檔案（太多會讓開發伺服器忙不過來）
    const queue = [...items];
    const worker = async () => {
      for (let x = queue.shift(); x; x = queue.shift()) {
        const q = new URLSearchParams({ token, path: x.path });
        await request(`/__projects/import/file?${q}`, { method: 'PUT', body: await x.blob() });
        done++;
        setStatus(`匯入 ${n}：複製檔案 ${done}／${items.length}…`, 'busy');
      }
    };
    setStatus(`匯入 ${n}：複製檔案 0／${items.length}…`, 'busy');
    await Promise.all(Array.from({ length: 4 }, worker));
    await request('/__projects/import/commit', post({ token }));
    token = '';
  } catch (error) {
    if (token) await request('/__projects/import/cancel', post({ token })).catch(() => {});
    switching = false;
    markCurrent();
    addBtn.disabled = openBtn.disabled = false;
    setStatus(`匯入專案失敗：${(error as Error).message}`, 'error');
    return;
  }
  switching = false;
  await load();
  const btn = listEl.querySelector<HTMLButtonElement>(`.item[data-name="${CSS.escape(n)}"]`);
  if (!btn) {
    addBtn.disabled = openBtn.disabled = false;
    setStatus(`已複製到 projects/${n}/，但列表裡找不到它`, 'error');
    return;
  }
  btn.classList.add('fresh');
  btn.addEventListener('animationend', () => btn.classList.remove('fresh'), { once: true });
  btn.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  await select(n, btn);
}

const post = (body: object): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

// 上下鍵在專案之間移動（Enter／空白鍵 = 點一下）
listEl.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const items = [...listEl.querySelectorAll<HTMLButtonElement>('.item')];
  const i = items.indexOf(document.activeElement as HTMLButtonElement);
  items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
  e.preventDefault();
});

setStatus();
void load().then(async () => {
  (listEl.querySelector<HTMLButtonElement>('.item.current') ?? listEl.querySelector('.item'))?.focus();
  // 重新打開入口頁時，接著顯示還在進行的打包
  try {
    const { job } = await request<{ job: BuildJob | null }>('/__projects/build');
    if (job?.state === 'running') {
      showBuild(job);
      watchBuild();
    }
  } catch {
    /* 舊的開發伺服器沒有打包功能 */
  }
});

// ───────── 背景：遠處的光點（顏色是頁面的 CSS 漸層；光點用 WebGPU 畫，對話框的 Liquid Glass 才有東西可以折射） ─────────

const canvas = document.getElementById('bg') as HTMLCanvasElement;
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
// WebGPURenderer（setAnimationLoop 會先等它初始化完成）
const renderer = new WebGPURenderer({ canvas, antialias: true, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.toneMapping = THREE.ACESFilmicToneMapping;

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(0x101310, 0.045);
const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
camera.position.set(0, 0, 14);

const rand = (a: number, b: number) => a + Math.random() * (b - a);

// 遠處的光點
const starCount = 700;
const starPos = new Float32Array(starCount * 3);
for (let i = 0; i < starCount; i++) {
  const v = new THREE.Vector3().randomDirection().multiplyScalar(rand(10, 30));
  starPos.set([v.x, v.y, v.z], i * 3);
}
const stars = new THREE.Points(
  new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(starPos, 3)),
  new THREE.PointsMaterial({ color: 0xcfe6a8, size: 0.06, transparent: true, opacity: 0.7, sizeAttenuation: true }),
);
scene.add(stars);

// ───────── Liquid Glass：中間的對話框邊緣像透鏡一樣折射背景（WebGPU；不支援時 three.js 改用 WebGL2） ─────────
// 背景先畫到一張貼圖，再在對話框的圓角矩形裡從折射過的位置取樣（和遊戲介面的 refraction 同一套數字：
// src/render/refraction.ts），邊緣加上高光。對話框本身是 HTML：CSS 只再加一點模糊與底色（濃淡跟著「外觀」的滑桿）
const dialogEl = document.querySelector<HTMLElement>('.dialog');
/** 邊緣最多偏移幾個像素 */
const REFRACTION = 22;
/** 邊緣高光的強度 */
const SPECULAR = 0.55;
const glassRect = tsl.uniform(new THREE.Vector4()); // 中心 x、y，半寬、半高（CSS 像素）
const glassOptics = tsl.uniform(new THREE.Vector4()); // 圓角、偏移、折射帶寬度、算法線用的圓角
const viewSize = tsl.uniform(new THREE.Vector2(1, 1));
const pipeline = new RenderPipeline(renderer);
{
  const { Fn, abs, clamp, dot, exp, float, length, max, min, normalize, screenUV, sign, sqrt, vec2, vec4 } = tsl;
  const scenePass = tsl.pass(scene, camera);
  const color = scenePass.getTextureNode('output') as ShaderNode;
  pipeline.outputNode = Fn(() => {
    const p = screenUV.mul(viewSize);
    const rel = p.sub(glassRect.xy);
    // 圓角矩形的距離（裡面是負的）
    const q = abs(rel).sub(glassRect.zw).add(glassOptics.x);
    const d = length(max(q, 0))
      .add(min(max(q.x, q.y), 0))
      .sub(glassOptics.x);
    const inside = clamp(float(0.5).sub(d), 0, 1);
    // 往外的法線（用比較大的圓角算，折射帶裡連續）
    const n = normalize(max(abs(rel).sub(glassRect.zw).add(glassOptics.w), vec2(1e-3, 1e-3))).mul(sign(rel));
    // 偏移：折射帶內緣 0，沿圓形剖面到邊緣最大
    const t = clamp(float(1).add(d.div(max(glassOptics.z, 1e-3))), 0, 1);
    const amount = glassOptics.y.mul(float(1).sub(sqrt(float(1).sub(t.mul(t))))).mul(inside);
    const c = color.sample(clamp(p.add(n.mul(amount)).div(viewSize), 0, 1));
    // 邊緣高光：貼著邊緣的一道亮光，迎光的左上最亮、右下次亮
    const L = normalize(vec2(-1, -1));
    const facing = max(dot(n, L), dot(n, L.negate()).mul(0.5));
    const spec = exp(d.div(1.6)).mul(facing).mul(inside).mul(SPECULAR);
    return vec4(c.rgb.add(spec), max(c.a, spec));
  })();
}

/** 每幀：對話框目前的位置（開場動畫、視窗大小改變時跟著動） */
function updateGlass(): void {
  viewSize.value.set(innerWidth, innerHeight);
  const r = dialogEl?.getBoundingClientRect();
  if (!r || r.width <= 0 || r.height <= 0) {
    glassOptics.value.set(0, 0, 0, 0);
    glassRect.value.set(-1e4, -1e4, 0, 0);
    return;
  }
  const hw = r.width / 2;
  const hh = r.height / 2;
  const radius = Math.min(Number.parseFloat(getComputedStyle(dialogEl!).borderTopLeftRadius) || 0, hw, hh);
  const { band, normalRadius } = refractionBand(REFRACTION, hw, hh, radius);
  glassRect.value.set(r.left + hw, r.top + hh, hw, hh);
  glassOptics.value.set(radius, REFRACTION, band, normalRadius);
}

// 滑鼠視差
const pointer = new THREE.Vector2();
addEventListener('pointermove', (e) => {
  pointer.set((e.clientX / innerWidth) * 2 - 1, (e.clientY / innerHeight) * 2 - 1);
  moveEdgeGlow(e.clientX, e.clientY);
});

// 流光的柔光（框內）
if (dialogEl) dialogEl.append(Object.assign(document.createElement('div'), { className: 'edge-halo' }));

/** 外框的流光（index.html 的 .dialog::after 與 .edge-halo）：光暈中心跟著滑鼠，滑鼠離邊框越近越亮，離開視窗時淡出 */
function moveEdgeGlow(x: number, y: number): void {
  if (!dialogEl) return;
  const r = dialogEl.getBoundingClientRect();
  // 滑鼠到外框的距離（在框內時是到最近一邊的距離）
  const dx = Math.max(r.left - x, 0, x - r.right);
  const dy = Math.max(r.top - y, 0, y - r.bottom);
  const outside = Math.hypot(dx, dy);
  const inside = Math.min(x - r.left, r.right - x, y - r.top, r.bottom - y);
  const dist = outside > 0 ? outside : Math.max(0, inside);
  dialogEl.style.setProperty('--mx', `${x - r.left}px`);
  dialogEl.style.setProperty('--my', `${y - r.top}px`);
  dialogEl.style.setProperty('--glow', String(Math.max(0.35, 1 - dist / 260).toFixed(3)));
}
document.documentElement.addEventListener('pointerleave', () => dialogEl?.style.setProperty('--glow', '0'));

function resize(): void {
  const w = innerWidth;
  const hgt = innerHeight;
  renderer.setSize(w, hgt, false);
  camera.aspect = w / hgt;
  // 窄螢幕時往後退，讓物件不會被裁掉太多
  camera.position.z = w < hgt ? 20 : 14;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
resize();

// THREE.Timer：three.js r183 起取代 THREE.Clock（每幀先 update 再讀 getDelta）
const timer = new THREE.Timer();
let time = 0;
renderer.setAnimationLoop((now) => {
  timer.update(now);
  const dt = Math.min(timer.getDelta(), 0.05) * (reduceMotion ? 0.15 : 1);
  time += dt;
  stars.rotation.y = time * 0.01;
  // 鏡頭慢慢跟著滑鼠偏一點
  camera.position.x += (pointer.x * 1.6 - camera.position.x) * 0.04;
  camera.position.y += (-pointer.y * 1.0 - camera.position.y) * 0.04;
  camera.lookAt(0, 0, 0);
  updateGlass();
  pipeline.render();
});
