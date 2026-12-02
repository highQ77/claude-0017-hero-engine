#!/usr/bin/env node
/**
 * Hero Engine 專案指令（node hero ...）：
 *
 *   node hero create <專案名稱>   建立空專案（projects/<專案名稱>/）
 *   node hero select [專案名稱]   選擇要預覽、編譯的專案（不給名稱時列出所有專案）
 *   node hero remove <專案名稱>   刪除專案（projects/、dist/、.tauri/ 裡的這個專案；刪除前會要求輸入專案名稱確認）
 *   node hero dev                 預覽目前選擇的專案（開發伺服器；入口頁 /portal 可以切換、新增、匯入、刪除、打包專案；/doc 是使用手冊）
 *   node hero build [--web|--mac|--win|--android|--ios] 檢查（格式、程式、型別、測試）後發佈目前選擇的專案：
 *                                   --web（預設）網頁版 → dist/<專案名稱>/web/
 *                                   --mac         macOS App（Tauri）→ dist/<專案名稱>/mac/<專案名稱>.app
 *                                   --win         Windows App（Tauri）→ dist/<專案名稱>/win/（安裝程式與免安裝的 .exe）
 *                                   --android     Android App（Tauri）→ dist/<專案名稱>/android/（測試用 APK；有簽章設定時另有上架用 AAB）
 *                                   --ios         iOS App（Tauri，只能在 macOS 上）→ dist/<專案名稱>/ios/（模擬器用 .app；有簽章設定時是 .ipa）
 *                                   -f            App 打開時就是全螢幕（-f 同 --fullscreen；不加時照 build.json 的設定）
 *                                 App 名稱、版本號、識別碼、圖示、啟動畫面、視窗大小、各平台設定在 projects/<專案>/build.json
 *                                 （建置設定編輯器 /build-editor.html；沒有這個檔案時用預設值）
 *   node hero install --android   把打包好的 APK（dist/<專案名稱>/android/）安裝到 Android 模擬器並打開
 *                                 （沒有開著的模擬器時，啟動 Android Studio 建立的第一台虛擬裝置）
 *   node hero install --ios       把打包好的模擬器用 .app（dist/<專案名稱>/ios/）安裝到 iOS 模擬器並打開
 *                                 （沒有開著的模擬器時，啟動最新 iOS 版本的 iPhone；只能在 macOS 上）
 *   node hero api                 產生引擎的 API 列表（tips/api.txt）
 *
 * dev、build 後面的參數會交給 Vite，例如 node hero dev --port 3000
 * 暫時改用別的專案：PROJECT=名稱 node hero dev
 */
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, join, relative, resolve } from 'node:path';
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
import {
  BUILD_SETTINGS_FILE,
  androidPackageName,
  normalizeBuildSettings,
  validateBuildSettings,
} from './tools/build-settings.js';

// rustup 裝的 Rust（cargo、rustc、cargo-xwin）在 ~/.cargo/bin：從編輯器、App 啟動的開發伺服器常常沒有讀 shell 的設定，
// PATH 裡沒有它，入口頁打包時就找不到 Rust。存在但不在 PATH 時補上
{
  const cargoBin = join(
    process.env.CARGO_HOME ?? join(process.env.HOME ?? process.env.USERPROFILE ?? '', '.cargo'),
    'bin',
  );
  const paths = (process.env.PATH ?? '').split(delimiter);
  if (existsSync(cargoBin) && !paths.includes(cargoBin)) process.env.PATH = [cargoBin, ...paths].join(delimiter);
}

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

/**
 * 專案的建置與發布設定（projects/<專案>/build.json；沒有時是預設值，格式見 tools/build-settings.js）。
 * 有錯誤時停止（用建置設定編輯器 /build-editor.html 修正）
 */
function buildSettings(name) {
  const file = join(projectDir(name), BUILD_SETTINGS_FILE);
  let raw;
  if (existsSync(file)) {
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      fail(`${relative(ROOT, file)} 不是正確的 JSON：${error.message}`);
    }
  }
  const settings = normalizeBuildSettings(raw, name);
  const errors = validateBuildSettings(settings);
  if (errors.length)
    fail(
      `${relative(ROOT, file)} 有錯誤（用建置設定編輯器 /build-editor.html 修正）：\n${errors.map((e) => `    ${e.path}：${e.message}`).join('\n')}`,
    );
  return settings;
}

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
  console.log('    /p-editor       粒子編輯器');
  console.log('    /bt-editor      行為樹編輯器（AI）');
  console.log('    /obone-viewer   OpenBone 骨骼動畫預覽器（.obonb，UI2D／UI3D）');
  console.log('    /doc            使用手冊與 API 參考');
  run('', VITE, args, { PROJECT: name });
}

/** 發佈的平台：--web（預設）、--mac、--win、--android、--ios */
const BUILD_TARGETS = ['web', 'mac', 'win', 'android', 'ios'];
/** 平台的其他寫法 */
const TARGET_ALIASES = { windows: 'win' };
/** 還沒支援的平台（給清楚的說明，而不是當成 Vite 的參數） */
const LATER_TARGETS = ['linux'];
/** 桌面版選項：App 打開時就是全螢幕 */
const FULLSCREEN_FLAGS = ['-f', '--fullscreen'];
/** Windows 版的 Rust 目標（64 位元 Windows） */
const WIN_TARGET = 'x86_64-pc-windows-msvc';

const TARGET_NAMES = { web: '網頁版', mac: 'macOS App', win: 'Windows App', android: 'Android App', ios: 'iOS App' };

function build(args) {
  const known = [...BUILD_TARGETS, ...Object.keys(TARGET_ALIASES), ...LATER_TARGETS];
  const flags = args.filter((a) => a.startsWith('--') && known.includes(a.slice(2)));
  const later = flags.map((a) => a.slice(2)).filter((t) => LATER_TARGETS.includes(t));
  if (later.length) fail(`還不支援發佈到 ${later.join('、')}（目前可以用 --web、--mac、--win、--android、--ios）`);
  const targets = flags.length ? [...new Set(flags.map((a) => TARGET_ALIASES[a.slice(2)] ?? a.slice(2)))] : ['web'];
  const fullscreen = args.some((a) => FULLSCREEN_FLAGS.includes(a));
  if (fullscreen && targets.every((t) => t === 'web'))
    fail(
      '-f（全螢幕）只用在 App：node hero build --mac -f、--win -f、--android -f、--ios -f（網頁版請在遊戲裡用 Fullscreen API）',
    );
  const viteArgs = args.filter((a) => !flags.includes(a) && !FULLSCREEN_FLAGS.includes(a));
  const name = currentProject();
  const settings = buildSettings(name);
  // 全螢幕：-f 時一律全螢幕，否則照 build.json 的各平台設定
  const full = (target) =>
    fullscreen || (target === 'mac' || target === 'win' ? settings.desktop.fullscreen : !!settings[target]?.fullscreen);
  // 先檢查桌面版需要的工具：不要等網頁版編譯完才發現不能做
  if (targets.includes('mac')) checkMacTools();
  if (targets.includes('win')) checkWinTools();
  if (targets.includes('android')) checkAndroidTools(name);
  if (targets.includes('ios')) checkIosTools(name);
  const labels = targets.map((t) => `${TARGET_NAMES[t]}${t !== 'web' && full(t) ? '，全螢幕' : ''}`);
  console.log(`▶ 發佈專案 ${name}（${settings.app.name} ${settings.app.version}；${labels.join('、')}）`);
  // 格式與程式檢查（Biome）：格式不符或有錯誤時停止；修正用 npm run fix
  run('格式與程式檢查', BIOME, ['ci']);
  run('型別檢查', TSC, ['--noEmit']);
  run('測試', VITEST, ['run']);
  // 網頁版：桌面版也是用它包起來的，所以一定會先編譯
  const webDir = join(ROOT, 'dist', name, 'web');
  run('打包網頁版', VITE, ['build', '--outDir', webDir, '--emptyOutDir', ...viteArgs], { PROJECT: name });
  const done = [`網頁版：dist/${name}/web/（放到網站的任何路徑；要用網頁伺服器開，不能直接雙擊 index.html）`];
  const tag = (t) => (full(t) ? '（全螢幕）' : '');
  if (targets.includes('mac'))
    done.push(
      `macOS App${tag('mac')}：${relative(ROOT, buildMac(name, webDir, settings, { fullscreen: full('mac') }))}`,
    );
  if (targets.includes('win')) {
    const out = buildWin(name, webDir, settings, { fullscreen: full('win') });
    done.push(`Windows App${tag('win')}：${out.map((f) => relative(ROOT, f)).join('、')}`);
  }
  if (targets.includes('android')) {
    const { files, signed } = buildAndroid(name, webDir, settings, { fullscreen: full('android') });
    done.push(
      `Android App${tag('android')}：${files.map((f) => relative(ROOT, f)).join('、')}${signed ? '' : `（測試用：用除錯金鑰簽章，可以直接安裝到手機；要上架請見 ${ANDROID_SIGNING_FILE}）`}`,
    );
  }
  if (targets.includes('ios')) {
    const { file, signed, exportMethod } = buildIos(name, webDir, settings, { fullscreen: full('ios') });
    done.push(
      `iOS App${tag('ios')}：${relative(ROOT, file)}${signed ? `（${IOS_EXPORT_METHODS[exportMethod]}）` : `（模擬器用：xcrun simctl install booted ${relative(ROOT, file)}；要裝到 iPhone 或上架請見 ${IOS_SIGNING_FILE}）`}`,
    );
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
  // macOS 上 Rust 連結（包括 Android、iOS、Windows 的編譯腳本）要用 Xcode 的工具與 SDK：
  // 沒裝命令列工具、或 Xcode 更新後還沒同意授權時，要到 Rust 連結時才失敗，訊息又長又難懂，先檢查
  if (process.platform === 'darwin') {
    const r = spawnSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { encoding: 'utf8' });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
    if (/license/i.test(out))
      fail(
        `${flag} 需要先同意 Xcode 的授權（Xcode 安裝或更新後要同意一次）：在終端機執行 sudo xcodebuild -license accept`,
      );
    if (r.error || r.status !== 0)
      fail(`${flag} 需要 Xcode 的命令列工具：在終端機執行 xcode-select --install\n  ${out.trim()}`);
  }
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

/** Android 版的 Rust 目標（64 位元 ARM：現在的手機都是；Apple Silicon 的模擬器也是） */
const ANDROID_RUST_TARGET = 'aarch64-linux-android';
/** 上架用的簽章設定（放在專案資料夾，已經列在 .gitignore） */
const ANDROID_SIGNING_FILE = 'android-signing.properties';

/** 找第一個存在的路徑 */
const firstExisting = (...paths) => paths.find((p) => p && existsSync(p));

/**
 * Android 編譯需要的環境：Android SDK、NDK（取 ndk/ 裡最新的版本）、Java（沒設定 JAVA_HOME 時用 Android Studio 內建的）
 * @returns 要加的環境變數；找不到的項目是 undefined
 */
function androidEnv() {
  const home = process.env.HOME ?? '';
  const sdk = firstExisting(
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(home, 'Library', 'Android', 'sdk'),
    join(home, 'Android', 'Sdk'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),
  );
  const ndkDir = sdk && join(sdk, 'ndk');
  const latestNdk =
    ndkDir && existsSync(ndkDir)
      ? readdirSync(ndkDir)
          .filter((d) => existsSync(join(ndkDir, d, 'source.properties')))
          .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
          .at(-1)
      : undefined;
  const ndk = firstExisting(process.env.NDK_HOME, latestNdk && join(ndkDir, latestNdk));
  const java = firstExisting(
    process.env.JAVA_HOME,
    '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'Android', 'Android Studio', 'jbr'),
  );
  return { ANDROID_HOME: sdk, NDK_HOME: ndk, JAVA_HOME: java };
}

/**
 * Android App 需要的工具：Rust（rustup，加上 Android 的目標）、Tauri CLI、Android SDK、NDK、Java（JDK 17 以上）
 * @param name 專案名稱（檢查上架用的簽章設定）
 */
function checkAndroidTools(name) {
  checkRustTools('--android');
  const env = androidEnv();
  const missing = [];
  const sysroot = spawnSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).stdout?.trim() ?? '';
  if (!sysroot || !existsSync(join(sysroot, 'lib', 'rustlib', ANDROID_RUST_TARGET)))
    missing.push(
      `Rust 的 Android 目標：rustup target add ${ANDROID_RUST_TARGET}（Homebrew 的 Rust 不能加目標，要改用 rustup：brew uninstall rust && brew install rustup && rustup default stable）`,
    );
  if (!env.ANDROID_HOME)
    missing.push('Android SDK：安裝 Android Studio（https://developer.android.com/studio），或設定 ANDROID_HOME');
  else if (!env.NDK_HOME)
    missing.push('Android NDK：Android Studio →「Settings → Android SDK → SDK Tools」勾選「NDK (Side by side)」安裝');
  if (!env.JAVA_HOME) missing.push('Java（JDK 17 以上）：安裝 Android Studio（內建），或設定 JAVA_HOME');
  if (missing.length) fail(`編譯 Android App 還缺：\n${missing.map((m) => `    - ${m}`).join('\n')}`);
  const signing = join(projectDir(name), ANDROID_SIGNING_FILE);
  if (existsSync(signing)) readSigning(name); // 設定有錯就先停下來
}

/**
 * 讀上架用的簽章設定（projects/<專案>/android-signing.properties）：
 *   storeFile=upload.keystore     金鑰檔（相對於專案資料夾）
 *   storePassword=…
 *   keyAlias=upload
 *   keyPassword=…
 * @returns 設定（storeFile 換成絕對路徑）；沒有設定檔時 null
 */
function readSigning(name) {
  const file = join(projectDir(name), ANDROID_SIGNING_FILE);
  if (!existsSync(file)) return null;
  const props = readProperties(file);
  const need = ['storeFile', 'storePassword', 'keyAlias', 'keyPassword'];
  const lack = need.filter((k) => !props[k]);
  if (lack.length) fail(`${relative(ROOT, file)} 缺少：${lack.join('、')}`);
  props.storeFile = resolve(projectDir(name), props.storeFile);
  if (!existsSync(props.storeFile)) fail(`找不到金鑰檔 ${props.storeFile}（${relative(ROOT, file)} 的 storeFile）`);
  return props;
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
function prepareShell(name, webDir, settings, { fullscreen, bundleTargets, extra = {} }) {
  const work = join(TAURI_WORK, name);
  const shell = join(work, 'src-tauri');
  mkdirSync(join(shell, 'src'), { recursive: true });
  for (const f of ['Cargo.toml', 'build.rs', 'src/main.rs', 'src/lib.rs'])
    cpSync(join(TAURI_TEMPLATE, f), join(shell, f));
  const { app, desktop } = settings;
  const conf = {
    $schema: 'https://schema.tauri.app/config/2',
    productName: app.name,
    version: app.version,
    identifier: app.identifier,
    build: { frontendDist: relative(shell, webDir) },
    app: {
      windows: [
        {
          title: app.title || pageTitle(name),
          width: desktop.width,
          height: desktop.height,
          minWidth: desktop.minWidth,
          minHeight: desktop.minHeight,
          resizable: desktop.resizable,
          center: true,
          // 全螢幕：離開全螢幕時回到上面的視窗大小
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
      macOS: { minimumSystemVersion: settings.macos.minimumSystemVersion },
      windows: {
        // WebView2（Windows 10／11 大多已經內建）沒有時怎麼裝：安裝程式下載、內含下載程式、內含完整的 WebView2
        webviewInstallMode:
          settings.windows.webview === 'downloadBootstrapper'
            ? { type: 'downloadBootstrapper', silent: true }
            : { type: settings.windows.webview, silent: true },
        nsis: { installMode: settings.windows.installMode },
      },
      ...extra,
    },
  };
  writeFileSync(join(shell, 'tauri.conf.json'), `${JSON.stringify(conf, null, 2)}\n`);
  // 圖示：build.json 的 icon（預設 icon.png，建議 1024×1024 的 PNG）存在就用它，沒有就用引擎預設的
  const own = settings.icon ? join(projectDir(name), settings.icon) : '';
  const icon = own && existsSync(own) ? own : join(TAURI_TEMPLATE, 'icon.png');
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
function buildMac(name, webDir, settings, { fullscreen = false } = {}) {
  const work = prepareShell(name, webDir, settings, { fullscreen, bundleTargets: ['app'] });
  const target = join(TAURI_WORK, 'target');
  run(
    '編譯 macOS App（第一次要下載、編譯 Rust 套件，可能要幾分鐘）',
    TAURI,
    ['build', '--bundles', 'app'],
    CARGO_ENV(),
    work,
  );
  // .app 的名稱就是 App 名稱（Finder、Dock 上看到的）
  const app = join(target, 'release', 'bundle', 'macos', `${settings.app.name}.app`);
  if (!existsSync(app)) fail(`編譯完成但找不到 ${relative(ROOT, app)}`);
  const outDir = join(ROOT, 'dist', name, 'mac');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const out = join(outDir, `${settings.app.name}.app`);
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
function buildWin(name, webDir, settings, { fullscreen = false } = {}) {
  const work = prepareShell(name, webDir, settings, { fullscreen, bundleTargets: ['nsis'] });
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
  // 安裝程式：<App 名稱>_<版本>_x64-setup.exe；改過名稱、版本時舊的還在，取最新的
  const setup = existsSync(nsisDir)
    ? readdirSync(nsisDir)
        .filter((f) => f.endsWith('-setup.exe'))
        .sort((a, b) => statSync(join(nsisDir, b)).mtimeMs - statSync(join(nsisDir, a)).mtimeMs)[0]
    : undefined;
  // 主程式的檔名：Tauri 2 用 productName（App 名稱）；舊版用 Cargo 的套件名稱
  const exe = [`${settings.app.name}.exe`, `${name}.exe`, 'hero-game.exe']
    .map((f) => join(release, f))
    .find((f) => existsSync(f));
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

/**
 * Android 的 MainActivity：全螢幕時隱藏狀態列與導覽列（從邊緣滑動會暫時出現），內容延伸到瀏海；
 * 不是全螢幕時和 Tauri 預設的一樣
 * @param pkg Kotlin 的套件名稱
 * @param fullscreen 全螢幕
 */
function mainActivity(pkg, fullscreen) {
  if (!fullscreen)
    return `package ${pkg}

import android.os.Bundle
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }
}
`;
  return `package ${pkg}

import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.enableEdgeToEdge
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

// Hero Engine：全螢幕（node hero build --android -f）
class MainActivity : TauriActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P)
      window.attributes.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
    hideSystemBars()
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (hasFocus) hideSystemBars()
  }

  private fun hideSystemBars() {
    val controller = WindowCompat.getInsetsController(window, window.decorView)
    controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    controller.hide(WindowInsetsCompat.Type.systemBars())
  }
}
`;
}

/** app/build.gradle.kts 加上上架用的簽章（keystore.properties 存在時才用；加過就不再加） */
function patchAndroidSigning(gradleFile) {
  let s = readFileSync(gradleFile, 'utf8');
  if (s.includes('heroKeystore')) return;
  s = s.replace(
    /\nandroid \{/,
    `
// Hero Engine：上架用的簽章（node hero build --android 依 projects/<專案>/${ANDROID_SIGNING_FILE} 產生 keystore.properties）
val heroKeystore = rootProject.file("keystore.properties")
val heroKeystoreProps = Properties().apply {
    if (heroKeystore.exists()) heroKeystore.inputStream().use { load(it) }
}

android {
    if (heroKeystore.exists()) {
        signingConfigs {
            create("release") {
                storeFile = file(heroKeystoreProps.getProperty("storeFile"))
                storePassword = heroKeystoreProps.getProperty("storePassword")
                keyAlias = heroKeystoreProps.getProperty("keyAlias")
                keyPassword = heroKeystoreProps.getProperty("keyPassword")
            }
        }
    }`,
  );
  s = s.replace(
    /getByName\("release"\) \{/,
    `getByName("release") {
            if (heroKeystore.exists()) signingConfig = signingConfigs.getByName("release")`,
  );
  if (!s.includes('signingConfigs.getByName("release")'))
    fail(`Tauri 產生的 ${relative(ROOT, gradleFile)} 格式和預期的不同，沒辦法加上簽章設定`);
  writeFileSync(gradleFile, s);
}

/** 資料夾裡（含子資料夾）副檔名符合、最新的檔案 */
function newestFile(dir, ext) {
  let best = null;
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(ext)) {
        const t = statSync(p).mtimeMs;
        if (!best || t > best.t) best = { p, t };
      }
    }
  };
  walk(dir);
  return best?.p ?? null;
}

/** Android 的套件名稱：識別碼和桌面版一樣，但不能有連字號，Tauri 換成底線 */
/** Android 的套件名稱：build.json 的識別碼（預設 com.heroengine.<專案>），連字號換成底線 */
const androidPackage = (name) => androidPackageName(buildSettings(name).app.identifier);

/**
 * Tauri 產生的 Android／Xcode 專案（gen/android、gen/apple）是用建立當時的識別碼做的（套件名稱、資料夾）：
 * 識別碼改了就刪掉重新建立。用過的識別碼記在 gen/<平台>/.hero-identifier（沒有時是以前的預設值）
 * @param gen gen/android 或 gen/apple
 * @param identifier 現在的識別碼
 * @param name 專案名稱
 */
function resetIfIdentifierChanged(gen, identifier, name) {
  if (!existsSync(gen)) return;
  const marker = join(gen, '.hero-identifier');
  const before = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : `com.heroengine.${name}`;
  if (before === identifier) return;
  console.log(`\n▶ 識別碼改了（${before} → ${identifier}）：重新建立 ${relative(ROOT, gen)}`);
  rmSync(gen, { recursive: true, force: true });
}

/** 記下建立 gen/<平台> 時用的識別碼（見 resetIfIdentifierChanged） */
function markIdentifier(gen, identifier) {
  if (existsSync(gen)) writeFileSync(join(gen, '.hero-identifier'), `${identifier}\n`);
}

/** Android 字串資源的值（XML 與 Android 的跳脫） */
const androidString = (text) =>
  `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}"`;

/**
 * App 名稱與螢幕方向：Tauri 只在建立 Android 專案時寫進去，這裡每次打包都改成 build.json 的設定
 * @param gen gen/android
 * @param settings 建置設定
 */
function patchAndroidApp(gen, settings) {
  const strings = join(gen, 'app', 'src', 'main', 'res', 'values', 'strings.xml');
  if (existsSync(strings)) {
    const value = androidString(settings.app.name);
    writeFileSync(
      strings,
      readFileSync(strings, 'utf8').replace(
        /(<string name="(?:app_name|main_activity_title)">)[\s\S]*?(<\/string>)/g,
        (_m, open, close) => `${open}${value}${close}`,
      ),
    );
  }
  const manifest = join(gen, 'app', 'src', 'main', 'AndroidManifest.xml');
  if (!existsSync(manifest)) fail(`找不到 ${relative(ROOT, manifest)}`);
  const orientation = { landscape: 'sensorLandscape', portrait: 'sensorPortrait' }[settings.android.orientation];
  const xml = readFileSync(manifest, 'utf8').replace(/<activity\b[^>]*android:name="\.MainActivity"[^>]*>/, (tag) => {
    const clean = tag.replace(/\s+android:screenOrientation="[^"]*"/, '');
    return orientation
      ? clean.replace(/<activity\b/, `<activity\n            android:screenOrientation="${orientation}"`)
      : clean;
  });
  if (orientation && !xml.includes(`android:screenOrientation="${orientation}"`))
    fail(`Tauri 產生的 ${relative(ROOT, manifest)} 格式和預期的不同（找不到 MainActivity）`);
  writeFileSync(manifest, xml);
}

/**
 * 用 Tauri 把網頁版包成 Android App（64 位元 ARM）：
 * - 沒有上架用的簽章設定（projects/<專案>/android-signing.properties）：測試用的 APK（除錯金鑰簽章，可以直接安裝）
 * - 有簽章設定：上架用的 AAB（Google Play）與 APK
 * 第一次會建立 Android 專案（.tauri/<專案>/src-tauri/gen/android/），並下載 Gradle 與 Android 套件（比較久）。
 * versionCode 用目前的時間（分鐘），每次打包都比上一次大（Google Play 上傳的條件）。
 * fullscreen：隱藏狀態列與導覽列
 * @returns 輸出的檔案、有沒有用上架用的簽章
 */
function buildAndroid(name, webDir, settings, { fullscreen = false } = {}) {
  const identifier = settings.app.identifier;
  const pkg = androidPackageName(identifier);
  const work = prepareShell(name, webDir, settings, {
    fullscreen: false,
    bundleTargets: [],
    extra: {
      android: {
        versionCode: Math.floor(Date.now() / 60000) - 28_000_000,
        minSdkVersion: settings.android.minSdkVersion,
      },
    },
  });
  const shell = join(work, 'src-tauri');
  const env = { ...CARGO_ENV(), ...androidEnv(), CI: 'true' };
  const gen = join(shell, 'gen', 'android');
  resetIfIdentifierChanged(gen, identifier, name);
  if (!existsSync(join(gen, 'app', 'build.gradle.kts'))) {
    run('建立 Android 專案（第一次）', TAURI, ['android', 'init', '--ci'], env, work);
    markIdentifier(gen, identifier);
  }
  patchAndroidApp(gen, settings);
  // Gradle 編譯時會回頭呼叫 Tauri CLI：改成目前的 node 與 CLI 的絕對路徑
  // （Tauri 記下的是 init 當時 node 的路徑——升級 node 後就不見了——和相對的 "tauri"，從外殼資料夾找不到）
  const buildTask = newestFile(join(gen, 'buildSrc'), 'BuildTask.kt');
  if (!buildTask) fail(`找不到 BuildTask.kt（${relative(ROOT, gen)}）`);
  const kt = readFileSync(buildTask, 'utf8')
    .replace(/val executable = """[^"]*""";/, `val executable = """${process.execPath}""";`)
    .replace(
      /val args = listOf\("[^"]*", "android", "android-studio-script"\);/,
      `val args = listOf("""${TAURI}""", "android", "android-studio-script");`,
    );
  if (!kt.includes(TAURI)) fail(`Tauri 產生的 ${relative(ROOT, buildTask)} 格式和預期的不同`);
  writeFileSync(buildTask, kt);
  // 全螢幕與否：每次都重寫 MainActivity
  const activity = newestFile(join(gen, 'app', 'src', 'main', 'java'), 'MainActivity.kt');
  if (!activity) fail(`找不到 MainActivity.kt（${relative(ROOT, gen)}）`);
  writeFileSync(activity, mainActivity(pkg, fullscreen));
  // 簽章：有設定時寫 keystore.properties（金鑰檔用絕對路徑），沒有時拿掉
  const signing = readSigning(name);
  const keystoreProps = join(gen, 'keystore.properties');
  patchAndroidSigning(join(gen, 'app', 'build.gradle.kts'));
  if (signing)
    writeFileSync(
      keystoreProps,
      Object.entries(signing)
        .map(([k, v]) => `${k}=${String(v).replace(/\\/g, '\\\\')}`)
        .join('\n'),
    );
  else rmSync(keystoreProps, { force: true });
  const outputs = join(gen, 'app', 'build', 'outputs');
  rmSync(outputs, { recursive: true, force: true });
  run(
    `編譯 Android App（${signing ? '上架用 AAB 與 APK' : '測試用 APK'}；第一次要下載 Gradle 與 Android 套件，可能要十幾分鐘）`,
    TAURI,
    ['android', 'build', '--target', 'aarch64', ...(signing ? ['--apk', '--aab'] : ['--debug', '--apk'])],
    env,
    work,
  );
  const apk = newestFile(outputs, '.apk');
  const aab = signing ? newestFile(outputs, '.aab') : null;
  if (!apk || (signing && !aab)) fail(`編譯完成但找不到 Android 的輸出（${relative(ROOT, outputs)}）`);
  const outDir = join(ROOT, 'dist', name, 'android');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const files = [];
  if (aab) {
    files.push(join(outDir, `${name}.aab`));
    cpSync(aab, files.at(-1));
  }
  files.push(join(outDir, signing ? `${name}.apk` : `${name}-debug.apk`));
  cpSync(apk, files.at(-1));
  return { files, signed: !!signing };
}

/** 等一下（同步；只用在指令列等模擬器開機） */
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * 把打包好的 APK（dist/<專案>/android/）安裝到 Android 模擬器並打開：
 * 1. 有開著的模擬器就用它；沒有時啟動 Android Studio 建立的第一台虛擬裝置（Device Manager），等它開機完成
 * 2. adb install -r（簽章和模擬器裡的舊版不同時，先移除舊版再裝）
 * 3. 打開 App
 */
function installAndroid(name) {
  console.log(`▶ 安裝專案 ${name} 到 Android 模擬器`);
  const apk = newestFile(join(ROOT, 'dist', name, 'android'), '.apk');
  if (!apk) fail(`還沒有 APK（dist/${name}/android/）：先打包 node hero build --android（或入口頁的打包選單）`);
  const sdk = androidEnv().ANDROID_HOME;
  if (!sdk)
    fail('找不到 Android SDK：安裝 Android Studio（https://developer.android.com/studio），或設定 ANDROID_HOME');
  const exe = process.platform === 'win32' ? '.exe' : '';
  const adb = join(sdk, 'platform-tools', `adb${exe}`);
  const emulator = join(sdk, 'emulator', `emulator${exe}`);
  if (!existsSync(adb))
    fail('找不到 adb：Android Studio →「Settings → Android SDK → SDK Tools」勾選「Android SDK Platform-Tools」安裝');
  const runAdb = (args) => spawnSync(adb, args, { encoding: 'utf8' });
  /** 開機完成、可以安裝的模擬器（adb devices 裡 emulator-xxxx 而且狀態是 device） */
  const running = () =>
    (runAdb(['devices']).stdout ?? '')
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter(([serial, state]) => serial?.startsWith('emulator-') && state === 'device')
      .map(([serial]) => serial);
  const booted = (serial) => runAdb(['-s', serial, 'shell', 'getprop', 'sys.boot_completed']).stdout?.trim() === '1';

  let serial = running().find(booted);
  if (!serial) {
    if (!existsSync(emulator))
      fail('找不到 Android 模擬器：Android Studio →「Settings → Android SDK → SDK Tools」勾選「Android Emulator」安裝');
    const avds = (spawnSync(emulator, ['-list-avds'], { encoding: 'utf8' }).stdout ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^[\w.-]+$/.test(l));
    if (!avds.length)
      fail(
        '還沒有虛擬裝置：Android Studio →「Device Manager」按 ＋ 建立一台（Apple Silicon 的 Mac 要選 arm64-v8a 的系統映像）',
      );
    if (!running().length) {
      console.log(`\n▶ 啟動模擬器 ${avds[0]}（開機要一點時間）`);
      // 獨立執行：這個指令結束後模擬器繼續開著
      spawn(emulator, ['-avd', avds[0]], { detached: true, stdio: 'ignore' }).unref();
    } else console.log('\n▶ 等模擬器開機');
    const deadline = Date.now() + 5 * 60_000;
    while (!(serial = running().find(booted))) {
      if (Date.now() > deadline)
        fail('模擬器 5 分鐘內沒有開機完成：請在 Android Studio 的 Device Manager 手動啟動後再試一次');
      sleep(2000);
    }
  }

  const pkg = androidPackage(name);
  console.log(`\n▶ 安裝 ${relative(ROOT, apk)}（${serial}）`);
  let r = runAdb(['-s', serial, 'install', '-r', apk]);
  let out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (r.status !== 0 && /INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match/i.test(out)) {
    console.log('  簽章和模擬器裡的舊版不同（例如換了簽章金鑰）：先移除舊版再安裝');
    runAdb(['-s', serial, 'uninstall', pkg]);
    r = runAdb(['-s', serial, 'install', '-r', apk]);
    out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  }
  if (r.status !== 0) {
    const hint = /NO_MATCHING_ABIS/.test(out)
      ? '\n  APK 是 64 位元 ARM（arm64-v8a）：模擬器也要用 arm64-v8a 的系統映像（Apple Silicon 的 Mac 預設就是）'
      : '';
    fail(`安裝失敗：${out.trim()}${hint}`);
  }
  console.log('\n▶ 打開 App');
  runAdb(['-s', serial, 'shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1']);
  console.log(`\n✓ 安裝完成\n    ${relative(ROOT, apk)} → 模擬器 ${serial}`);
}

function install(args) {
  if (args.includes('--android')) installAndroid(currentProject());
  else if (args.includes('--ios')) installIos(currentProject());
  else fail('要安裝到哪裡：node hero install --android（Android 模擬器）或 --ios（iOS 模擬器）');
}

/**
 * 把打包好的模擬器用 .app（dist/<專案>/ios/<專案>-simulator.app）安裝到 iOS 模擬器並打開：
 * 1. 有開著的模擬器就用它；沒有時開機最新 iOS 版本的 iPhone（Xcode 內建的裝置），等它開機完成
 * 2. 打開 Simulator App（看得到畫面）、xcrun simctl install、xcrun simctl launch
 */
function installIos(name) {
  if (process.platform !== 'darwin') fail('iOS 模擬器只能在 macOS 上使用');
  console.log(`▶ 安裝專案 ${name} 到 iOS 模擬器`);
  const outDir = join(ROOT, 'dist', name, 'ios');
  const app = join(outDir, `${name}-simulator.app`);
  if (!existsSync(app))
    fail(
      existsSync(join(outDir, `${name}.ipa`))
        ? `dist/${name}/ios/ 是 iPhone 用的 .ipa（有簽章設定），模擬器不能安裝：暫時移開 ${IOS_SIGNING_FILE} 再打包模擬器版`
        : `還沒有模擬器用的 .app（dist/${name}/ios/）：先打包 node hero build --ios（或入口頁的打包選單）`,
    );
  const simctl = (args) => spawnSync('xcrun', ['simctl', ...args], { encoding: 'utf8' });
  const list = simctl(['list', 'devices', 'available', '--json']);
  if (list.status !== 0)
    fail(`找不到 iOS 模擬器（xcrun simctl）：需要 Xcode\n  ${`${list.stdout ?? ''}${list.stderr ?? ''}`.trim()}`);
  /** iOS 的裝置（依 iOS 版本由新到舊）：{ udid, name, state, os } */
  const devices = Object.entries(JSON.parse(list.stdout).devices)
    .map(([runtime, list]) => ({ list, version: /\.iOS-([\d-]+)$/.exec(runtime)?.[1] }))
    .filter((r) => r.version)
    .sort((a, b) => b.version.localeCompare(a.version, 'en', { numeric: true }))
    .flatMap((r) => r.list.map((d) => ({ ...d, os: r.version.replace(/-/g, '.') })));
  let device = devices.find((d) => d.state === 'Booted');
  if (!device) {
    device = devices.find((d) => d.name.startsWith('iPhone')) ?? devices[0];
    if (!device)
      fail(
        '還沒有 iOS 模擬器：Xcode →「Settings → Components」下載 iOS，或在終端機執行 xcodebuild -downloadPlatform iOS',
      );
    console.log(`\n▶ 啟動模擬器 ${device.name}（iOS ${device.os}，開機要一點時間）`);
  }
  // 打開 Simulator App（才看得到畫面），並等裝置開機完成（-b：還沒開機時開機）
  spawnSync('open', ['-a', 'Simulator', '--args', '-CurrentDeviceUDID', device.udid]);
  const boot = simctl(['bootstatus', device.udid, '-b']);
  if (boot.status !== 0) fail(`模擬器開機失敗：${`${boot.stdout ?? ''}${boot.stderr ?? ''}`.trim()}`);

  console.log(`\n▶ 安裝 ${relative(ROOT, app)}（${device.name}）`);
  const r = simctl(['install', device.udid, app]);
  if (r.status !== 0) fail(`安裝失敗：${`${r.stdout ?? ''}${r.stderr ?? ''}`.trim()}`);
  console.log('\n▶ 打開 App');
  const id = spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print CFBundleIdentifier', join(app, 'Info.plist')], {
    encoding: 'utf8',
  }).stdout?.trim();
  if (id) simctl(['launch', device.udid, id]);
  console.log(`\n✓ 安裝完成\n    ${relative(ROOT, app)} → 模擬器 ${device.name}（iOS ${device.os}）`);
}

// ───────── iOS ─────────

/** iOS 的 Rust 目標：iPhone（64 位元 ARM） */
const IOS_DEVICE_TARGET = 'aarch64-apple-ios';
/** 模擬器的目標：Apple Silicon 的 Mac 是 ARM，Intel 的 Mac 是 x86_64 */
const IOS_SIM =
  process.arch === 'arm64'
    ? { rust: 'aarch64-apple-ios-sim', tauri: 'aarch64-sim' }
    : { rust: 'x86_64-apple-ios', tauri: 'x86_64' };
/** 裝到 iPhone、上架用的簽章設定（放在專案資料夾；只有開發團隊 ID，沒有密碼） */
const IOS_SIGNING_FILE = 'ios-signing.properties';
/** Xcode 匯出 .ipa 的方式 */
const IOS_EXPORT_METHODS = {
  debugging: '開發測試用：可以裝到開發者帳號登記過的 iPhone',
  'release-testing': 'TestFlight／Ad Hoc 測試用',
  'app-store-connect': '上架用：上傳到 App Store Connect',
};

/** 讀 key=value 格式的設定檔（# 開頭是註解） */
function readProperties(file) {
  const props = {};
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([\w.]+)\s*[=:]\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith('#')) props[m[1]] = m[2];
  }
  return props;
}

/**
 * 讀 iOS 的簽章設定（projects/<專案>/ios-signing.properties）：
 *   developmentTeam=ABCDE12345      Apple 開發團隊 ID（10 個英數字，見 developer.apple.com 的「Membership」）
 *   exportMethod=debugging          debugging（預設）、release-testing（TestFlight）、app-store-connect（上架）
 * 也可以用環境變數 APPLE_DEVELOPMENT_TEAM 指定團隊（優先）。
 * @returns 設定；沒有設定檔也沒有環境變數時 null
 */
function readIosSigning(name) {
  const file = join(projectDir(name), IOS_SIGNING_FILE);
  const props = existsSync(file) ? readProperties(file) : {};
  const team = process.env.APPLE_DEVELOPMENT_TEAM || props.developmentTeam;
  if (!team) {
    if (existsSync(file)) fail(`${relative(ROOT, file)} 缺少 developmentTeam`);
    return null;
  }
  if (!/^[A-Z0-9]{10}$/.test(team)) fail(`開發團隊 ID「${team}」格式不對：應該是 10 個大寫英文或數字`);
  const exportMethod = props.exportMethod || 'debugging';
  if (!IOS_EXPORT_METHODS[exportMethod])
    fail(`${relative(ROOT, file)} 的 exportMethod 只能是 ${Object.keys(IOS_EXPORT_METHODS).join('、')}`);
  return { developmentTeam: team, exportMethod };
}

/**
 * iOS App 需要的工具：macOS、Xcode（完整版，不是 Command Line Tools）、rustup 加上 iOS 的目標、Tauri CLI、xcodegen
 * @param name 專案名稱（檢查簽章設定）
 */
function checkIosTools(name) {
  if (process.platform !== 'darwin') fail('--ios 只能在 macOS 上編譯（需要 Xcode）');
  checkRustTools('--ios');
  const signing = readIosSigning(name); // 設定有錯就先停下來
  const missing = [];
  if (!hasCommand('xcodebuild', ['-version'])) {
    const dir = spawnSync('xcode-select', ['-p'], { encoding: 'utf8' }).stdout?.trim() ?? '';
    missing.push(
      existsSync('/Applications/Xcode.app') && dir.includes('CommandLineTools')
        ? 'Xcode 已經安裝但沒有啟用：sudo xcode-select -s /Applications/Xcode.app/Contents/Developer'
        : 'Xcode：從 App Store 安裝（https://apps.apple.com/app/xcode/id497799835），裝好後打開一次同意授權，再執行 sudo xcode-select -s /Applications/Xcode.app/Contents/Developer',
    );
  }
  const sysroot = spawnSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).stdout?.trim() ?? '';
  const rustTarget = signing ? IOS_DEVICE_TARGET : IOS_SIM.rust;
  if (!sysroot || !existsSync(join(sysroot, 'lib', 'rustlib', rustTarget)))
    missing.push(
      `Rust 的 iOS 目標：rustup target add ${rustTarget}（Homebrew 的 Rust 不能加目標，要改用 rustup：brew uninstall rust && brew install rustup && rustup default stable）`,
    );
  if (!hasCommand('xcodegen', ['--version'])) missing.push('xcodegen（產生 Xcode 專案）：brew install xcodegen');
  // iOS 平台（模擬器系統）：Xcode 15 起不跟 Xcode 一起裝，要另外下載；沒有時 Tauri 只說「iOS platform not installed」
  const runtimes = spawnSync('xcrun', ['simctl', 'list', 'runtimes', '--json'], { encoding: 'utf8' });
  if (runtimes.status === 0 && !/"platform"\s*:\s*"iOS"/.test(runtimes.stdout ?? ''))
    missing.push(
      'iOS 平台（約 8 GB）：Xcode →「Settings → Components」下載 iOS，或在終端機執行 xcodebuild -downloadPlatform iOS',
    );
  else if (runtimes.status !== 0)
    missing.push('Xcode 第一次啟動要裝的元件：打開 Xcode 一次，或在終端機執行 xcodebuild -runFirstLaunch');
  // 第一次建立 iOS 專案（tauri ios init）要用；沒有時 Tauri 會試著用 sudo gem 安裝，從入口頁打包時會失敗
  if (!hasCommand('pod', ['--version'])) missing.push('CocoaPods（建立 iOS 專案）：brew install cocoapods');
  if (missing.length) fail(`編譯 iOS App 還缺：\n${missing.map((m) => `    - ${m}`).join('\n')}`);
}

/**
 * Xcode 編譯時會回頭呼叫 Tauri CLI（ios xcode-script）：改成目前的 node 與 CLI 的絕對路徑
 * （Tauri 記下的是 init 當時 node 的路徑——升級 node 後就不見了——和相對的 tauri，從 Xcode 專案的資料夾找不到）
 * @returns 有沒有找到要改的地方
 */
function patchXcodeScript(file) {
  if (!existsSync(file)) return false;
  const s = readFileSync(file, 'utf8');
  const quote = (p) => (/\s/.test(p) ? `'${p}'` : p);
  const word = `(?:"[^"\\n]*"|'[^'\\n]*'|[^\\s"'\\\\]+)`;
  const out = s.replace(
    new RegExp(`${word}[ \\t]+${word}([ \\t]+(?:--[ \\t]+)?ios[ \\t]+xcode-script)`, 'g'),
    (_m, rest) => `${quote(process.execPath)} ${quote(TAURI)}${rest}`,
  );
  if (out !== s) writeFileSync(file, out);
  return out.includes(TAURI);
}

/**
 * 用 Tauri 把網頁版包成 iOS App：
 * - 沒有簽章設定：模擬器用的 .app（不需要 Apple 開發者帳號；xcrun simctl install booted 安裝到開著的模擬器）
 * - 有簽章設定（projects/<專案>/ios-signing.properties 或 APPLE_DEVELOPMENT_TEAM）：iPhone 用的 .ipa
 *   （exportMethod：debugging 裝到登記過的 iPhone、release-testing 給 TestFlight、app-store-connect 上架）
 * 第一次會建立 Xcode 專案（.tauri/<專案>/src-tauri/gen/apple/）。
 * CFBundleVersion 用目前的時間（分鐘），每次打包都比上一次大（App Store Connect 上傳的條件）。
 * fullscreen：隱藏狀態列
 * @returns 輸出的檔案、有沒有簽章、匯出方式
 */
function buildIos(name, webDir, settings, { fullscreen = false } = {}) {
  const signing = readIosSigning(name);
  const identifier = settings.app.identifier;
  const work = prepareShell(name, webDir, settings, {
    fullscreen: false,
    bundleTargets: [],
    extra: {
      iOS: {
        minimumSystemVersion: settings.ios.minimumSystemVersion,
        bundleVersion: String(Math.floor(Date.now() / 60000) - 28_000_000),
        ...(signing ? { developmentTeam: signing.developmentTeam } : {}),
      },
    },
  });
  const shell = join(work, 'src-tauri');
  // Tauri 編譯時會把 src-tauri/Info.ios.plist 合併進 App 的 Info.plist：App 名稱、螢幕方向、全螢幕（隱藏狀態列）
  writeFileSync(join(shell, 'Info.ios.plist'), iosInfoPlist(settings, fullscreen));
  const env = { ...CARGO_ENV(), CI: 'true', ...(signing ? { APPLE_DEVELOPMENT_TEAM: signing.developmentTeam } : {}) };
  const gen = join(shell, 'gen', 'apple');
  resetIfIdentifierChanged(gen, identifier, name);
  if (!existsSync(join(gen, 'project.yml'))) {
    run('建立 Xcode 專案（第一次）', TAURI, ['ios', 'init', '--ci', '--skip-targets-install'], env, work);
    markIdentifier(gen, identifier);
  }
  const xcodeproj = existsSync(gen) ? readdirSync(gen).find((f) => f.endsWith('.xcodeproj')) : undefined;
  const scripts = [join(gen, 'project.yml'), ...(xcodeproj ? [join(gen, xcodeproj, 'project.pbxproj')] : [])];
  if (!scripts.map(patchXcodeScript).some(Boolean))
    console.warn(`⚠ 沒有在 ${relative(ROOT, gen)} 找到呼叫 Tauri 的編譯步驟，照 Tauri 產生的設定編譯`);
  const outputs = join(gen, 'build');
  rmSync(outputs, { recursive: true, force: true });
  run(
    `編譯 iOS App（${signing ? `iPhone 用 .ipa，${signing.exportMethod}` : '模擬器用 .app'}；第一次要下載、編譯 Rust 套件，可能要幾分鐘）`,
    TAURI,
    [
      'ios',
      'build',
      '--target',
      signing ? 'aarch64' : IOS_SIM.tauri,
      ...(signing ? ['--export-method', signing.exportMethod] : []),
    ],
    env,
    work,
  );
  const outDir = join(ROOT, 'dist', name, 'ios');
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  if (signing) {
    const ipa = newestFile(outputs, '.ipa');
    if (!ipa) fail(`編譯完成但找不到 .ipa（${relative(ROOT, outputs)}）`);
    const out = join(outDir, `${name}.ipa`);
    cpSync(ipa, out);
    return { file: out, signed: true, exportMethod: signing.exportMethod };
  }
  const app = newestDir(outputs, '.app');
  if (!app) fail(`編譯完成但找不到模擬器用的 .app（${relative(ROOT, outputs)}）`);
  const out = join(outDir, `${name}-simulator.app`);
  cpSync(app, out, { recursive: true, verbatimSymlinks: true });
  return { file: out, signed: false };
}

const plistString = (text) =>
  `<string>${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</string>`;

/**
 * 合併進 iOS App 的 Info.plist 的設定（src-tauri/Info.ios.plist）
 * @param settings 建置設定
 * @param fullscreen 隱藏狀態列
 */
function iosInfoPlist(settings, fullscreen) {
  const LANDSCAPE = ['UIInterfaceOrientationLandscapeLeft', 'UIInterfaceOrientationLandscapeRight'];
  const PORTRAIT = ['UIInterfaceOrientationPortrait'];
  const orientation = settings.ios.orientation;
  const phone = { landscape: LANDSCAPE, portrait: PORTRAIT, auto: [...PORTRAIT, ...LANDSCAPE] }[orientation];
  const pad = {
    landscape: LANDSCAPE,
    portrait: [...PORTRAIT, 'UIInterfaceOrientationPortraitUpsideDown'],
    auto: [...PORTRAIT, 'UIInterfaceOrientationPortraitUpsideDown', ...LANDSCAPE],
  }[orientation];
  const list = (items) => `<array>\n${items.map((i) => `    ${plistString(i)}`).join('\n')}\n  </array>`;
  const entries = [
    // 主畫面上 App 圖示下面的名稱
    ['CFBundleDisplayName', plistString(settings.app.name)],
    ['UISupportedInterfaceOrientations', list(phone)],
    ['UISupportedInterfaceOrientations~ipad', list(pad)],
    // iPad 固定方向時要宣告不支援分割畫面，方向限制才有效
    ...(orientation === 'auto' ? [] : [['UIRequiresFullScreen', '<true/>']]),
    ...(fullscreen
      ? [
          ['UIStatusBarHidden', '<true/>'],
          ['UIViewControllerBasedStatusBarAppearance', '<false/>'],
        ]
      : []),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Hero Engine：node hero build --ios 依 build.json 產生（每次打包都會重寫） -->
<plist version="1.0">
<dict>
${entries.map(([k, v]) => `  <key>${k}</key>\n  ${v}`).join('\n')}
</dict>
</plist>
`;
}

/** 資料夾裡（含子資料夾）名稱結尾符合、最新的資料夾（例如 .app）；找到的不再往裡面找 */
function newestDir(dir, ext) {
  let best = null;
  const walk = (d) => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = join(d, e.name);
      if (!e.name.endsWith(ext)) walk(p);
      else {
        const t = statSync(p).mtimeMs;
        if (!best || t > best.t) best = { p, t };
      }
    }
  };
  walk(dir);
  return best?.p ?? null;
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
  node hero build --android     發佈 Android App（Tauri；需要 rustup、Android Studio 的 SDK 與 NDK）→ dist/<專案名稱>/android/
  node hero build --android -f  同上，隱藏狀態列與導覽列
  node hero build --ios         發佈 iOS App（Tauri；需要 macOS、Xcode、rustup、xcodegen）→ dist/<專案名稱>/ios/
  node hero build --ios -f      同上，隱藏狀態列
  node hero install --android   把打包好的 APK 安裝到 Android 模擬器並打開（沒開模擬器時自動啟動）
  node hero install --ios       把打包好的 .app 安裝到 iOS 模擬器並打開（只能在 macOS 上）
  node hero api                 產生引擎的 API 列表（tips/api.txt）

App 名稱、版本號、識別碼、圖示、啟動畫面、視窗大小、各平台的全螢幕與螢幕方向：projects/<專案名稱>/build.json
（開發時用建置設定編輯器 /build-editor.html 修改；-f 不管設定，一律全螢幕）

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
  case 'install':
    install(rest);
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
