#!/usr/bin/env node
/**
 * Hero Engine 專案指令（node hero ...）：
 *
 *   node hero create <專案名稱>   建立空專案（projects/<專案名稱>/）
 *   node hero select [專案名稱]   選擇要預覽、編譯的專案（不給名稱時列出所有專案）
 *   node hero remove <專案名稱>   刪除專案（projects/、dist/、.tauri/ 裡的這個專案；刪除前會要求輸入專案名稱確認）
 *   node hero dev                 預覽目前選擇的專案（開發伺服器；入口頁 /portal 可以切換、新增、匯入、刪除、打包專案；/doc 是使用手冊）
 *   node hero build [--web|--mac|--win] 檢查（格式、程式、型別、測試）後發佈目前選擇的專案：
 *                                   --web（預設）網頁版 → dist/<專案名稱>/web/
 *                                   --mac         macOS App（Tauri）→ dist/<專案名稱>/mac/<專案名稱>.app
 *                                   --win         Windows App（Tauri）→ dist/<專案名稱>/win/（安裝程式與免安裝的 .exe）
 *                                   -f            桌面版打開時就是全螢幕（-f 同 --fullscreen）
 *   node hero api                 產生引擎的 API 列表（tips/api.txt）
 *
 * dev、build 後面的參數會交給 Vite，例如 node hero dev --port 3000
 * 暫時改用別的專案：PROJECT=名稱 node hero dev
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  DEFAULT_PROJECT,
  ROOT,
  SELECTION_FILE,
  projectDir,
  projectExists,
  selectedProject,
} from './tools/current-project.js';
import {
  TAURI_WORK,
  VALID_NAME,
  createProject,
  listProjects,
  removeError,
  removeProject,
  removeTargets,
} from './tools/project-files.js';

const bin = (pkg, file) => join(ROOT, 'node_modules', pkg, file);
const VITE = bin('vite', 'bin/vite.js');
const TSC = bin('typescript', 'bin/tsc');
const VITEST = bin('vitest', 'vitest.mjs');
const BIOME = bin('@biomejs/biome', 'bin/biome');
const TAURI = bin('@tauri-apps/cli', 'tauri.js');
/** 桌面版外殼的範本（Rust）：編譯時複製到 .tauri/<專案>/src-tauri/ */
const TAURI_TEMPLATE = join(ROOT, 'tools', 'tauri');

function fail(message) {
  console.error(`✗ ${message}`);
  process.exit(1);
}

function checkName(name, command) {
  if (!name) fail(`請給專案名稱：node hero ${command} <專案名稱>`);
  if (!VALID_NAME.test(name))
    fail(`專案名稱「${name}」不合法：只能用小寫英文、數字和連字號（-），而且要以英文或數字開頭`);
}

/** 執行子程式（繼承終端機輸出），失敗就結束 */
function run(label, file, args, env = {}, cwd = ROOT) {
  if (!existsSync(file)) fail(`找不到 ${relative(ROOT, file)}，請先執行 npm install`);
  if (label) console.log(`\n▶ ${label}`);
  const result = spawnSync(process.execPath, [file, ...args], {
    cwd,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  if (result.error) fail(result.error.message);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

/** 目前專案（不存在就提示） */
function currentProject() {
  const name = selectedProject();
  if (!projectExists(name)) fail(`找不到專案「${name}」。用 node hero select 查看並選擇專案`);
  return name;
}

// ───────── 指令 ─────────

function create(name) {
  checkName(name, 'create');
  try {
    createProject(name);
  } catch (error) {
    fail(error.message);
  }
  console.log(`✓ 已建立專案 projects/${name}/`);
  console.log('    index.html          頁面');
  console.log('    tsconfig.json       TypeScript 設定（VS Code 程式碼提示）');
  console.log('    src/engine.ts       引擎與外掛設定（要用哪些外掛）');
  console.log('    src/main.ts         遊戲程式');
  console.log('    public/scenes/main.xml 場景檔（3D 場景編輯器：/s3d-editor.html）');
  console.log('    public/ui/scene.xml 介面檔（UI 編輯器：/ui-editor.html）');
  console.log(`\n下一步：node hero select ${name}，然後 node hero dev`);
}

function select(name) {
  if (!name) {
    const current = selectedProject();
    const projects = listProjects();
    if (!projects.length) return console.log('還沒有任何專案。用 node hero create <專案名稱> 建立');
    console.log('專案（● 目前選擇）：');
    for (const p of projects) console.log(`  ${p === current ? '●' : ' '} ${p}`);
    if (process.env.PROJECT) console.log(`\n（環境變數 PROJECT=${process.env.PROJECT} 優先）`);
    return;
  }
  checkName(name, 'select');
  if (!projectExists(name)) {
    const projects = listProjects();
    fail(`找不到專案「${name}」。現有專案：${projects.join('、') || '（無）'}`);
  }
  writeFileSync(SELECTION_FILE, `${name}\n`);
  console.log(`✓ 已選擇專案 ${name}（node hero dev 預覽、node hero build 編譯）`);
}

/** 刪除專案：列出要刪除的東西，輸入專案名稱確認後才刪除（無法復原） */
async function remove(name) {
  checkName(name, 'remove');
  if (!projectExists(name)) {
    const projects = listProjects();
    fail(`找不到專案「${name}」。現有專案：${projects.join('、') || '（無）'}`);
  }
  const error = removeError(name);
  if (error) fail(error);

  let selected = '';
  try {
    selected = readFileSync(SELECTION_FILE, 'utf8').trim();
  } catch {
    /* 還沒選過 */
  }
  console.log(`即將刪除專案「${name}」：`);
  for (const { dir, files } of removeTargets(name)) console.log(`  ${relative(ROOT, dir)}/（${files} 個檔案）`);
  if (selected === name) console.log(`\n這是目前選擇的專案：刪除後改選 ${DEFAULT_PROJECT}`);
  console.log('\n⚠ 刪除後無法復原（不會放進垃圾桶）。');

  if (!process.stdin.isTTY) fail('需要在終端機裡執行才能確認刪除（已取消）');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // Ctrl+C、Ctrl+D 也算取消（不要印出錯誤）
  const abort = new AbortController();
  rl.on('SIGINT', () => abort.abort());
  let answer = '';
  try {
    answer = (
      await rl.question(`請輸入專案名稱「${name}」確認刪除（直接按 Enter 取消）：`, { signal: abort.signal })
    ).trim();
  } catch {
    answer = '';
    console.log('');
  } finally {
    rl.close();
  }
  if (answer !== name) {
    console.log('已取消，沒有刪除任何檔案');
    return;
  }

  removeProject(name);
  console.log(`✓ 已刪除專案 ${name}${selected === name ? `（目前選擇改為 ${DEFAULT_PROJECT}）` : ''}`);
}

function dev(args) {
  const name = currentProject();
  console.log(`▶ 預覽專案 ${name}`);
  console.log('    /               遊戲進行畫面');
  console.log('    /portal         專案選擇的入口頁');
  console.log('    /s3d-editor     遊戲 3D 編輯器');
  console.log('    /ui-editor      遊戲 2D 介面編輯器');
  console.log('    /shader-editor  著色器編輯器');
  console.log('    /se-editor      音效編輯器');
  console.log('    /doc            使用手冊與 API 參考');
  run('', VITE, args, { PROJECT: name });
}

/** 發佈的平台：--web（預設）、--mac、--win */
const BUILD_TARGETS = ['web', 'mac', 'win'];
/** 平台的其他寫法 */
const TARGET_ALIASES = { windows: 'win' };
/** 還沒支援的平台（給清楚的說明，而不是當成 Vite 的參數） */
const LATER_TARGETS = ['ios', 'android', 'linux'];
/** 桌面版選項：App 打開時就是全螢幕 */
const FULLSCREEN_FLAGS = ['-f', '--fullscreen'];
/** Windows 版的 Rust 目標（64 位元 Windows） */
const WIN_TARGET = 'x86_64-pc-windows-msvc';

const TARGET_NAMES = { web: '網頁版', mac: 'macOS App', win: 'Windows App' };

function build(args) {
  const known = [...BUILD_TARGETS, ...Object.keys(TARGET_ALIASES), ...LATER_TARGETS];
  const flags = args.filter((a) => a.startsWith('--') && known.includes(a.slice(2)));
  const later = flags.map((a) => a.slice(2)).filter((t) => LATER_TARGETS.includes(t));
  if (later.length) fail(`還不支援發佈到 ${later.join('、')}（目前可以用 --web、--mac、--win）`);
  const targets = flags.length ? [...new Set(flags.map((a) => TARGET_ALIASES[a.slice(2)] ?? a.slice(2)))] : ['web'];
  const fullscreen = args.some((a) => FULLSCREEN_FLAGS.includes(a));
  if (fullscreen && !targets.includes('mac') && !targets.includes('win'))
    fail('-f（全螢幕）只用在桌面版：node hero build --mac -f、--win -f（網頁版請在遊戲裡用 Fullscreen API）');
  const viteArgs = args.filter((a) => !flags.includes(a) && !FULLSCREEN_FLAGS.includes(a));
  const name = currentProject();
  // 先檢查桌面版需要的工具：不要等網頁版編譯完才發現不能做
  if (targets.includes('mac')) checkMacTools();
  if (targets.includes('win')) checkWinTools();
  const labels = targets.map((t) => `${TARGET_NAMES[t]}${t !== 'web' && fullscreen ? '，全螢幕' : ''}`);
  console.log(`▶ 發佈專案 ${name}（${labels.join('、')}）`);
  // 格式與程式檢查（Biome）：格式不符或有錯誤時停止；修正用 npm run fix
  run('格式與程式檢查', BIOME, ['ci']);
  run('型別檢查', TSC, ['--noEmit']);
  run('測試', VITEST, ['run']);
  // 網頁版：桌面版也是用它包起來的，所以一定會先編譯
  const webDir = join(ROOT, 'dist', name, 'web');
  run('打包網頁版', VITE, ['build', '--outDir', webDir, '--emptyOutDir', ...viteArgs], { PROJECT: name });
  const done = [`網頁版：dist/${name}/web/（放到網站的任何路徑；要用網頁伺服器開，不能直接雙擊 index.html）`];
  const full = fullscreen ? '（全螢幕）' : '';
  if (targets.includes('mac')) done.push(`macOS App${full}：${relative(ROOT, buildMac(name, webDir, { fullscreen }))}`);
  if (targets.includes('win')) {
    const out = buildWin(name, webDir, { fullscreen });
    done.push(`Windows App${full}：${out.map((f) => relative(ROOT, f)).join('、')}`);
  }
  console.log(`\n✓ 發佈完成\n${done.map((d) => `    ${d}`).join('\n')}`);
}

/** 有沒有這個指令（執行 --version 成功） */
function hasCommand(cmd, args = ['--version']) {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return !r.error && r.status === 0;
}

/** Rust（cargo）與 Tauri CLI：桌面版都要 */
function checkRustTools(flag) {
  if (!hasCommand('cargo')) fail(`${flag} 需要 Rust：請先安裝（https://rustup.rs），裝好後重新開終端機`);
  if (!existsSync(TAURI)) fail('找不到 Tauri CLI（@tauri-apps/cli），請先執行 npm install');
}

/** macOS App 需要的工具：macOS、Rust（cargo）、Tauri CLI */
function checkMacTools() {
  if (process.platform !== 'darwin') fail('--mac 只能在 macOS 上編譯');
  checkRustTools('--mac');
}

/** 在 Windows 以外的電腦編譯 Windows App（跨平台編譯） */
const winCross = () => process.platform !== 'win32';

/**
 * Windows App 需要的工具：
 * - Windows 上：Rust（MSVC）、Tauri CLI
 * - macOS／Linux（跨平台編譯，Tauri 的做法）：rustup 加上 Windows 的目標、cargo-xwin（第一次編譯時下載
 *   Microsoft 的 C 執行環境與 Windows SDK）、LLVM 的 lld（連結 Windows 程式）、NSIS（製作安裝程式）
 */
function checkWinTools() {
  checkRustTools('--win');
  if (!winCross()) return;
  const missing = [];
  const sysroot = spawnSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).stdout?.trim() ?? '';
  if (!sysroot || !existsSync(join(sysroot, 'lib', 'rustlib', WIN_TARGET)))
    missing.push(
      `Rust 的 Windows 目標：rustup target add ${WIN_TARGET}（Homebrew 的 Rust 不能加目標，要改用 rustup：brew install rustup）`,
    );
  if (!hasCommand('cargo', ['xwin', '--version'])) missing.push('cargo-xwin：cargo install --locked cargo-xwin');
  if (!hasCommand('lld-link', ['--version']) && !hasCommand('ld.lld', ['--version']))
    missing.push('LLVM 的 lld：brew install lld（或 brew install llvm，並把它的 bin 加到 PATH）');
  if (!hasCommand('makensis', ['-VERSION'])) missing.push('NSIS（製作安裝程式）：brew install nsis');
  if (missing.length)
    fail(
      `在 ${process.platform === 'darwin' ? 'macOS' : 'Linux'} 上編譯 Windows App 還缺：\n${missing.map((m) => `    - ${m}`).join('\n')}`,
    );
}

/** 頁面的標題（視窗標題用）；沒有時用專案名稱 */
function pageTitle(name) {
  const html = readFileSync(join(projectDir(name), 'index.html'), 'utf8');
  return /<title>([^<]*)<\/title>/i.exec(html)?.[1].trim() || name;
}

/**
 * 準備桌面版的外殼（macOS、Windows 共用）：.tauri/<專案>/src-tauri/ 放好 tools/tauri/ 的範本、設定與圖示
 * @returns 工作資料夾（.tauri/<專案>/）
 */
function prepareShell(name, webDir, { fullscreen, bundleTargets }) {
  const work = join(TAURI_WORK, name);
  const shell = join(work, 'src-tauri');
  mkdirSync(join(shell, 'src'), { recursive: true });
  for (const f of ['Cargo.toml', 'build.rs', 'src/main.rs']) cpSync(join(TAURI_TEMPLATE, f), join(shell, f));
  const conf = {
    $schema: 'https://schema.tauri.app/config/2',
    productName: name,
    version: JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version ?? '0.1.0',
    identifier: `com.heroengine.${name}`,
    build: { frontendDist: relative(shell, webDir) },
    app: {
      windows: [
        {
          title: pageTitle(name),
          width: 1280,
          height: 720,
          minWidth: 640,
          minHeight: 360,
          center: true,
          // 全螢幕：離開全螢幕時回到上面的 1280×720 視窗
          fullscreen,
        },
      ],
      security: { csp: null },
    },
    bundle: {
      active: true,
      targets: bundleTargets,
      icon: [
        'icons/32x32.png',
        'icons/128x128.png',
        'icons/128x128@2x.png',
        'icons/icon.icns',
        'icons/icon.ico',
        'icons/icon.png',
      ],
      category: 'Game',
      // Windows：WebView2（Windows 10／11 大多已經內建）沒有時，安裝程式自動下載安裝
      windows: { webviewInstallMode: { type: 'downloadBootstrapper', silent: true } },
    },
  };
  writeFileSync(join(shell, 'tauri.conf.json'), `${JSON.stringify(conf, null, 2)}\n`);
  // 圖示：專案有 icon.png（建議 1024×1024）就用它，沒有就用引擎預設的
  const icon = existsSync(join(projectDir(name), 'icon.png'))
    ? join(projectDir(name), 'icon.png')
    : join(TAURI_TEMPLATE, 'icon.png');
  run('產生 App 圖示', TAURI, ['icon', icon, '--output', join(shell, 'icons')], {}, work);
  return work;
}

/** 編譯 Rust 時共用的環境變數 */
const CARGO_ENV = () => ({
  CARGO_TARGET_DIR: join(TAURI_WORK, 'target'),
  // 依「這台電腦的 Rust 版本」挑套件版本：Rust 比較舊時自動用還支援它的舊版（不用升級 Rust）
  CARGO_RESOLVER_INCOMPATIBLE_RUST_VERSIONS: 'fallback',
});

/**
 * 用 Tauri 把網頁版包成 macOS App：
 * 1. 在 .tauri/<專案>/src-tauri/ 放好外殼（tools/tauri/ 的範本、這個專案的設定與圖示）
 * 2. tauri build（第一次要下載、編譯 Rust 套件，比較久；之後很快）
 * 3. 把 <專案>.app 複製到 dist/<專案>/mac/
 * fullscreen：App 打開時就是全螢幕（macOS 原生全螢幕；玩家可以用 ⌃⌘F 或選單「顯示方式」離開）
 */
function buildMac(name, webDir, { fullscreen = false } = {}) {
  const work = prepareShell(name, webDir, { fullscreen, bundleTargets: ['app'] });
  const target = join(TAURI_WORK, 'target');
  run(
    '編譯 macOS App（第一次要下載、編譯 Rust 套件，可能要幾分鐘）',
    TAURI,
    ['build', '--bundles', 'app'],
    CARGO_ENV(),
    work,
  );
  const app = join(target, 'release', 'bundle', 'macos', `${name}.app`);
  if (!existsSync(app)) fail(`編譯完成但找不到 ${relative(ROOT, app)}`);
  const outDir = join(ROOT, 'dist', name, 'mac');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, `${name}.app`);
  cpSync(app, out, { recursive: true, verbatimSymlinks: true });
  return out;
}

/**
 * 用 Tauri 把網頁版包成 Windows App（64 位元）：
 * - <專案>-setup.exe：安裝程式（NSIS；沒有 WebView2 時自動安裝）
 * - <專案>.exe：免安裝版（遊戲檔案都包在裡面；需要 WebView2，Windows 10／11 大多已經內建）
 * 在 macOS／Linux 上用 cargo-xwin 跨平台編譯（第一次會下載 Microsoft 的 C 執行環境與 Windows SDK，比較久）。
 * fullscreen：App 打開時就是全螢幕（無邊框、蓋住工作列；Alt+F4 關閉）
 * @returns 輸出的檔案
 */
function buildWin(name, webDir, { fullscreen = false } = {}) {
  const work = prepareShell(name, webDir, { fullscreen, bundleTargets: ['nsis'] });
  const cross = winCross();
  run(
    `編譯 Windows App（${cross ? '跨平台編譯；' : ''}第一次要下載、編譯 Rust 套件，可能要幾分鐘）`,
    TAURI,
    ['build', '--bundles', 'nsis', ...(cross ? ['--runner', 'cargo-xwin', '--target', WIN_TARGET] : [])],
    CARGO_ENV(),
    work,
  );
  const release = join(TAURI_WORK, 'target', ...(cross ? [WIN_TARGET] : []), 'release');
  const nsisDir = join(release, 'bundle', 'nsis');
  const setup = existsSync(nsisDir) ? readdirSync(nsisDir).find((f) => f.endsWith('-setup.exe')) : undefined;
  // 主程式的檔名：Tauri 2 用 productName（專案名稱）；舊版用 Cargo 的套件名稱
  const exe = [`${name}.exe`, 'hero-game.exe'].map((f) => join(release, f)).find((f) => existsSync(f));
  if (!setup || !exe) fail(`編譯完成但找不到 Windows 的輸出（${relative(ROOT, release)}）`);
  const outDir = join(ROOT, 'dist', name, 'win');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const outSetup = join(outDir, `${name}-setup.exe`);
  const outExe = join(outDir, `${name}.exe`);
  cpSync(join(nsisDir, setup), outSetup);
  cpSync(exe, outExe);
  return [outSetup, outExe];
}

/** API 列表：從原始碼整理引擎所有可用的 API，寫到 tips/api.txt */
function api() {
  const script = join(ROOT, 'tools', 'gen-api.mjs');
  if (!existsSync(script)) fail('找不到 tools/gen-api.mjs');
  run('', script, []);
}

function help() {
  console.log(`Hero Engine 專案指令

  node hero create <專案名稱>   建立空專案（projects/<專案名稱>/）
  node hero select [專案名稱]   選擇要預覽、編譯的專案（不給名稱時列出所有專案）
  node hero remove <專案名稱>   刪除專案（刪除前會要求輸入專案名稱確認）
  node hero dev                 預覽目前選擇的專案（入口頁 /portal 可以切換、新增、匯入、刪除、打包專案；/doc 是使用手冊）
  node hero build               發佈網頁版（預設，同 --web）→ dist/<專案名稱>/web/
  node hero build --mac         發佈 macOS App（Tauri，需要 Rust）→ dist/<專案名稱>/mac/
  node hero build --mac -f      同上，App 打開時就是全螢幕（-f 同 --fullscreen）
  node hero build --win         發佈 Windows App（Tauri；在 macOS 上跨平台編譯，需要 rustup、cargo-xwin、lld、NSIS）→ dist/<專案名稱>/win/
  node hero build --win -f      同上，App 打開時就是全螢幕
  node hero api                 產生引擎的 API 列表（tips/api.txt）

目前選擇：${selectedProject()}${existsSync(SELECTION_FILE) ? '' : `（預設 ${DEFAULT_PROJECT}）`}`);
}

const [command, ...rest] = process.argv.slice(2);
switch (command) {
  case 'create':
    create(rest[0]);
    break;
  case 'select':
    select(rest[0]);
    break;
  case 'remove':
    await remove(rest[0]);
    break;
  case 'dev':
    dev(rest);
    break;
  case 'build':
    build(rest);
    break;
  case 'api':
    api();
    break;
  case undefined:
  case 'help':
  case '-h':
  case '--help':
    help();
    break;
  default:
    console.error(`不認識的指令「${command}」\n`);
    help();
    process.exit(1);
}
