/**
 * OpenBone 預覽器：同一個 .obonb 動畫同時放在五個畫面裡播放，看它在遊戲裡各種位置的樣子：
 *
 * - UI2D 上層：<UIOpenBone layer="aboveUI">，蓋在 2D 介面上面
 * - UI2D：<UIOpenBone>（layer="ui"，預設），畫在 2D 介面裡，和其他元件依 XML 的順序前後排列
 * - UI2D 下層：<UIOpenBone layer="belowUI">，在 2D 介面下面、3D 場景上面
 * - 3D 場景裡的 UI3D：3D 介面面板（UIPanel3D）裡的 <UIOpenBone>，可以繞著看、點面板上的角色
 * - 3D 場景下層：<UIOpenBone layer="belowScene">，當成 3D 場景的背景
 *
 * 每個畫面的 3D 場景都有一個轉動的圓環；2D 介面的畫面另外有一塊和角色重疊的介面面板，看得出角色在哪一層。
 * 畫面圖層由 OpenBonePlugin 用引擎的繪製器畫；3D 面板裡的元件用 OpenBone 共用的繪製器畫進面板的介面。
 * 繪製都是 three.js 的 WebGPURenderer：支援 WebGPU 時用 WebGPU，不支援時 WebGL2。
 *
 * 播放控制（狀態機／動畫、速度、暫停、骨頭、點擊範圍）同時套用到所有畫面；
 * 點角色觸發的動作（跳躍、切換走路）也會轉給其他畫面，保持同步。
 * 音效、事件記錄、狀態機輸入面板跟著「UI2D」畫面（全部一起出聲會重疊）。
 *
 * 預設播放同資料夾的 walker.obonb；可以開啟或拖進其他 .obonb／.obon 檔案（只在瀏覽器裡讀取，不會上傳）。
 */
import * as THREE from 'three';
import { Engine } from '../../core';
import { EcsPlugin, type Entity, type World } from '../../ecs';
import { Camera, OrbitControl, RenderPlugin } from '../../render';
import { ScenePlugin, Transform, math } from '../../scene';
import { UIPlugin } from '../../ui2d';
import { UI3DPlugin, UIPanel3D } from '../../ui3d';
import {
  OBoneRenderer,
  OpenBonePlugin,
  registerUIOpenBone,
  type OBoneLayer,
  type OBonePlayer,
  type UIOpenBone,
} from '../../openbone';
import type { OBoneFiredEvent } from '../../openbone';
import { h } from '../shared/dom';
import { storage } from '../shared/storage';
import walkerUrl from './walker.obonb?url';
import { VIEWPORT_BG, viewportGrid } from '../shared/viewport';

registerUIOpenBone();
// 強制 WebGL2（測試 Safari 等不支援 WebGPU 的瀏覽器會看到的樣子）
OBoneRenderer.forceWebGL = storage.get('obone-viewer:webgl') === '1';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** 3D 面板的介面大小（像素）與世界寬度（公尺） */
const PANEL_PX = 480;
const PANEL_WORLD = 2.4;

const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** 所有畫面共用的設定（套用到 <UIOpenBone> 的屬性） */
interface ViewState {
  src: string;
  /** 'sm:名稱' 或 'anim:名稱' */
  play: string;
  speed: number;
  paused: boolean;
  showBones: boolean;
  showHitAreas: boolean;
}

const state: ViewState = {
  src: walkerUrl,
  play: '',
  speed: 1,
  paused: false,
  showBones: storage.get('obone-viewer:bones') === '1',
  showHitAreas: storage.get('obone-viewer:hit') === '1',
};
let soundOn = storage.get('obone-viewer:sound') !== '0';
let fileName = 'walker.obonb';
/** 開啟的本機檔案（blob 網址，換檔案時釋放） */
let blobUrl: string | null = null;

/** 把共用設定寫到一個 <UIOpenBone> */
function applyState(el: UIOpenBone, muted: boolean): void {
  if (el.get('src') !== state.src) el.set('src', state.src);
  const [kind, ...rest] = state.play.split(':');
  const name = rest.join(':');
  el.set('animation', kind === 'anim' ? name : null);
  el.set('stateMachine', kind === 'sm' ? name : null);
  el.set('speed', state.speed);
  el.set('paused', String(state.paused));
  el.set('showBones', String(state.showBones));
  el.set('showHitAreas', String(state.showHitAreas));
  el.set('muted', String(muted));
}

/** 五個畫面（id 對應 index.html 的 view-、overlay-、message-） */
type ViewKey = 'above' | 'inui' | 'below' | 'ui3d' | 'back';
const VIEW_KEYS: readonly ViewKey[] = ['above', 'inui', 'below', 'ui3d', 'back'];
/** 主要的畫面：音效、事件記錄、狀態機輸入面板跟著它 */
const MAIN: ViewKey = 'inui';

// ───────── 畫面 ─────────

/** 每個畫面的 3D 場景都放的圓環（法線材質：不需要燈光） */
function createTorus(): THREE.Mesh {
  return new THREE.Mesh(new THREE.TorusGeometry(0.85, 0.3, 32, 96), new THREE.MeshNormalMaterial());
}

/** 圓環轉動 */
function spinTorus(torus: THREE.Mesh, dt: number): void {
  torus.rotation.x += dt * 0.5;
  torus.rotation.y += dt * 0.7;
}

class View2D {
  readonly engine = new Engine({ pauseOnHidden: false });
  el: UIOpenBone | null = null;
  /** 3D 場景裡轉動的圓環（看角色在 3D 場景前面還是後面） */
  private torus: THREE.Mesh | null = null;

  /**
   * @param container 放畫面的元素
   * @param layer <UIOpenBone> 畫在哪一層
   */
  static async create(container: HTMLElement, layer: OBoneLayer): Promise<View2D> {
    const v = new View2D();
    const ecs = new EcsPlugin();
    const render = new RenderPlugin({ container, background: VIEWPORT_BG });
    const ui = await UIPlugin.create();
    // OpenBonePlugin：<UIOpenBone layer="…"> 畫在介面上層、介面下層或 3D 場景下層
    v.engine.use(ecs).use(new ScenePlugin()).use(render).use(ui).use(new OpenBonePlugin());
    const cam = ecs.world.spawn(Camera.with({ fov: 45 }), Transform);
    ecs.world.get(cam, Transform)!.position.set(0, 0, 6);
    // 3D 場景：和角色重疊、轉動的圓環
    v.torus = createTorus();
    v.torus.position.set(0.35, -0.1, 0);
    render.scene.add(v.torus);
    ecs.addSystem({
      name: 'obone-viewer-2d',
      priority: 150,
      run: (_w, time) => {
        if (v.torus) spinTorus(v.torus, time.delta);
      },
    });
    // 角色填滿畫面；右下角一塊介面面板和角色重疊（看「介面上層」「介面下層」的差別）
    ui.ui.loadString(
      `<UI>
        <UILayout width="100%" height="100%" padding="12">
          <UIOpenBone id="ob" src="${escapeAttr(state.src)}" layer="${layer}" width="100%" height="100%" muted="true"/>
        </UILayout>
        <UILayout id="card" position="absolute" right="24" bottom="24" width="46%" padding="12" gap="4" radius="12"
          background="#2a3424e6" border="1 #9acd32">
          <UILabel color="#c8f07a" fontWeight="bold">UI2D 面板</UILabel>
          <UILabel color="#c4cbba" fontSize="12">角色在這塊面板上面還是下面、在轉動的圓環前面還是後面</UILabel>
        </UILayout>
      </UI>`,
    );
    v.el = ui.ui.get('ob') as UIOpenBone;
    v.engine.start();
    return v;
  }
}

// ───────── UI3D 畫面 ─────────

class View3D {
  readonly engine = new Engine({ pauseOnHidden: false });
  private readonly world: World;
  private readonly render: RenderPlugin;
  private readonly panel: Entity;
  private readonly grid = viewportGrid(12, 12);
  private readonly torus = createTorus();
  el: UIOpenBone | null = null;
  spin = storage.get('obone-viewer:spin') !== '0';
  private angle = 0;
  /** 面板的介面載入好時呼叫 */
  onReady: ((el: UIOpenBone) => void) | null = null;

  constructor(container: HTMLElement) {
    const ecs = new EcsPlugin();
    this.render = new RenderPlugin({ container, background: VIEWPORT_BG });
    this.engine.use(ecs).use(new ScenePlugin()).use(this.render).use(new UI3DPlugin());
    this.world = ecs.world;
    const target = new THREE.Vector3(0, 1.2, 0);
    const cam = this.world.spawn(Camera.with({ fov: 45, near: 0.05, far: 200 }), Transform);
    this.world.add(cam, OrbitControl, { target, damping: 0.08 });
    const t = this.world.get(cam, Transform)!;
    t.position.set(1.6, 2.0, 4.2);
    math.lookAt(t, target);
    this.render.scene.add(this.grid);
    // 3D 場景：面板旁邊、稍微後面轉動的圓環（面板轉動時會和它前後交錯）。
    // 等面板載入完成（裡面的角色也畫好）才和面板一起出現
    this.torus.position.set(0.9, 1.3, -0.6);
    this.torus.visible = false;
    this.render.scene.add(this.torus);
    this.grid.visible = storage.get('obone-viewer:grid') !== '0';
    // 面板：半透明的深色卡片，角色站在上面
    this.panel = this.world.spawn(
      Transform.with({ position: new THREE.Vector3(0, 1.25, 0) }),
      UIPanel3D.with({
        xml: `<UI width="${PANEL_PX}" height="${PANEL_PX}">
          <UIOpenBone id="ob" src="${escapeAttr(state.src)}" width="100%" height="100%" radius="18"
            background="#1e221cd9" border="2 #9acd32" muted="true"/>
        </UI>`,
        worldWidth: PANEL_WORLD,
        resolution: 2,
        doubleSided: true,
      }),
    );
    ecs.addSystem({ name: 'obone-viewer-3d', priority: 150, run: (_w, time) => this.tick(time.delta) });
    this.engine.start();
  }

  private tick(dt: number): void {
    spinTorus(this.torus, dt);
    // 圓環等面板：面板載入好、裡面的角色也載入好了才顯示（之後換檔案重新載入時不再藏起來）
    if (!this.torus.visible && this.world.get(this.panel, UIPanel3D)?.status === 'ready' && this.el?.player)
      this.torus.visible = true;
    const data = this.world.get(this.panel, UIPanel3D);
    if (!this.el && data?.ui) {
      this.el = data.ui.get('ob') as UIOpenBone;
      if (this.el) this.onReady?.(this.el);
    }
    if (this.spin) {
      this.angle += dt * 0.35;
      const t = this.world.get(this.panel, Transform)!;
      // 左右來回轉（不轉到背面：背面是鏡像）
      t.rotation.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.sin(this.angle) * 0.6);
    }
  }

  set gridVisible(on: boolean) {
    this.grid.visible = on;
  }
}

// ───────── 介面 ─────────

const playSelect = $<HTMLSelectElement>('playSelect');
const pauseBtn = $<HTMLButtonElement>('pauseBtn');
const speedSelect = $<HTMLSelectElement>('speedSelect');
const bonesBtn = $<HTMLButtonElement>('bonesBtn');
const hitBtn = $<HTMLButtonElement>('hitBtn');
const soundBtn = $<HTMLButtonElement>('soundBtn');
const spinBtn = $<HTMLButtonElement>('spinBtn');
const gridBtn = $<HTMLButtonElement>('gridBtn');
const inputsEl = $('inputs');
const eventsEl = $('events');
const infoEl = $('info');
const usageEl = $('usage');
const docName = $('docName');

/** 每個畫面的 <UIOpenBone>（載入好之前沒有） */
const viewEls = new Map<ViewKey, UIOpenBone>();
let view3d: View3D | null = null;
const startTime = performance.now();

/** 主要畫面的 <UIOpenBone> */
const mainEl = (): UIOpenBone | undefined => viewEls.get(MAIN);

/** 目前的 <UIOpenBone>（存在的）；只有主要畫面出聲 */
function elements(): { key: ViewKey; el: UIOpenBone; muted: boolean }[] {
  return VIEW_KEYS.filter((k) => viewEls.has(k)).map((key) => ({
    key,
    el: viewEls.get(key)!,
    muted: key !== MAIN || !soundOn,
  }));
}

function applyAll(): void {
  for (const { el, muted } of elements()) applyState(el, muted);
  pauseBtn.textContent = state.paused ? '▶ 繼續' : '❚❚ 暫停';
  bonesBtn.classList.toggle('on', state.showBones);
  hitBtn.classList.toggle('on', state.showHitAreas);
  soundBtn.classList.toggle('on', soundOn);
  speedSelect.value = String(state.speed);
  updateUsage();
}

function logLine(kind: 'ev' | 'err' | 'log', text: string): void {
  const row = h('div');
  row.append(h('span', 't', ((performance.now() - startTime) / 1000).toFixed(2)), h('span', kind, text));
  eventsEl.append(row);
  while (eventsEl.childElementCount > 300) eventsEl.firstElementChild!.remove();
  eventsEl.scrollTop = eventsEl.scrollHeight;
}

function describeEvent(e: OBoneFiredEvent): string {
  const extra = [e.string && `"${e.string}"`, e.int && `int=${e.int}`, e.float && `float=${e.float}`].filter(Boolean);
  return `${e.name}${extra.length ? ` ${extra.join(' ')}` : ''}  ← ${e.animation} @${e.time.toFixed(2)}s`;
}

/** 檔案載入後：播放選單、輸入、資訊 */
function onPlayerReady(player: OBonePlayer): void {
  const doc = player.doc;
  // 播放選單：狀態機在前
  playSelect.replaceChildren();
  const addGroup = (label: string, kind: string, names: string[]) => {
    if (!names.length) return;
    const g = document.createElement('optgroup');
    g.label = label;
    for (const n of names) g.append(new Option(n, `${kind}:${n}`));
    playSelect.append(g);
  };
  addGroup('狀態機', 'sm', player.stateMachineNames);
  addGroup('動畫', 'anim', player.animationNames);
  const current = player.track
    ? `anim:${player.track.anim.name}`
    : player.stateMachine
      ? `sm:${player.stateMachine.name}`
      : '';
  if (![...playSelect.options].some((o) => o.value === state.play)) state.play = current;
  playSelect.value = state.play;
  docName.textContent = `${doc.name || fileName}（${fileName}）`;
  const dl: [string, string][] = [
    ['舞台', `${doc.width} × ${doc.height}，原點 (${doc.originX}, ${doc.originY})`],
    ['骨頭', String(doc.skeleton.bones.length)],
    ['插槽', String(doc.skeleton.slots.length)],
    ['IK', String(doc.skeleton.ik.length)],
    ['動畫', doc.animations.map((a) => `${a.name} ${a.duration.toFixed(2)}s`).join('、') || '—'],
    ['狀態機', player.stateMachineNames.join('、') || '—'],
    ['腳本', doc.scripts.map((s) => s.name).join('、') || '—'],
    ['音效', String(doc.audio?.sounds.length ?? 0)],
  ];
  infoEl.replaceChildren(...dl.flatMap(([k, v]) => [h('dt', '', k), h('dd', '', v)]));
  applyAll();
  renderInputs();
}

/** 狀態機的輸入：bool 勾選、number 滑桿、trigger 按鈕（同時設定所有畫面） */
function renderInputs(): void {
  updateUsage(); // 範例程式用目前狀態機的輸入
  const sm = mainEl()?.player?.stateMachine;
  inputsEl.replaceChildren();
  if (!sm) {
    inputsEl.append(h('div', 'empty', state.play.startsWith('anim:') ? '播放單一動畫中（沒有狀態機）' : '沒有狀態機'));
    return;
  }
  if (!sm.inputs.length) inputsEl.append(h('div', 'empty', '這個狀態機沒有輸入'));
  const players = () =>
    elements()
      .map((e) => e.el.player)
      .filter((p): p is OBonePlayer => !!p);
  for (const input of sm.inputs) {
    const row = h('div', `input-row ${input.type}`);
    const label = h('label', '', input.name);
    label.append(h('small', '', input.type));
    row.append(label);
    if (input.type === 'bool') {
      const box = h('input');
      box.type = 'checkbox';
      box.dataset.input = input.name;
      box.checked = !!input.value;
      box.addEventListener('change', () => {
        for (const p of players()) p.setInput(input.name, box.checked);
      });
      row.append(box);
    } else if (input.type === 'number') {
      const range = h('input');
      range.type = 'range';
      range.min = '0';
      range.max = '1';
      range.step = '0.01';
      range.dataset.input = input.name;
      range.value = String(input.value);
      const out = h('output', '', Number(input.value).toFixed(2));
      range.addEventListener('input', () => {
        for (const p of players()) p.setInput(input.name, Number(range.value));
      });
      row.append(range, out);
    } else {
      const btn = h('button', '', '觸發');
      btn.addEventListener('click', () => {
        for (const p of players()) p.fireTrigger(input.name);
      });
      row.append(btn);
    }
    inputsEl.append(row);
  }
}

/** 輸入面板跟著目前的值（腳本、點擊也會改輸入） */
function refreshInputs(): void {
  const sm = mainEl()?.player?.stateMachine;
  if (!sm) return;
  for (const input of sm.inputs) {
    const el = inputsEl.querySelector<HTMLInputElement>(`[data-input="${CSS.escape(input.name)}"]`);
    if (!el || document.activeElement === el) continue;
    if (el.type === 'checkbox') el.checked = !!input.value;
    else {
      el.value = String(input.value);
      const out = el.nextElementSibling;
      if (out) out.textContent = Number(input.value).toFixed(2);
    }
  }
}

function overlayText(el: UIOpenBone | null | undefined): string {
  const p = el?.player;
  if (!el) return '';
  if (el.error) return '';
  if (!p) return '載入中…';
  const api = p.backend === 'webgpu' ? 'WebGPU' : 'WebGL2';
  if (p.track)
    return `${api} ｜ 動畫 ${p.track.anim.name}  ${p.track.sampleTime.toFixed(2)} / ${p.track.anim.duration.toFixed(2)}s`;
  if (p.stateMachine) return `${api} ｜ 狀態 ${p.stateMachine.stateNames.join(' · ')}`;
  return api;
}

function showMessage(which: ViewKey, text: string | null, error = false): void {
  const m = $(`message-${which}`);
  m.hidden = !text;
  m.textContent = text ?? '';
  m.classList.toggle('error', error);
}

/** 「切換動作」的範例程式：依目前檔案的狀態機輸入、動畫名稱產生 */
function switchingCode(): string {
  const player = mainEl()?.player;
  const lines: string[] = [];
  lines.push('// 切換動作（hero 是 2D 介面的 <UIOpenBone id="hero">；3D 面板裡的換成 hero3d）');
  lines.push(`const hero = ui.require<UIOpenBone>('hero');`);
  lines.push('const player = await hero.whenReady(); // 檔案載入完成後才有播放器');
  // 輸入取自檔案裡的狀態機（播單一動畫時也列出來）
  const smName = player?.stateMachine?.name ?? player?.stateMachineNames[0] ?? null;
  const inputs = player?.doc.stateMachines.find((m) => m.name === smName)?.inputs ?? [];
  if (smName) {
    lines.push('', `// 狀態機「${smName}」：設定輸入，由狀態機決定播哪個動作`);
    for (const i of inputs) {
      if (i.type === 'bool') lines.push(`player.setInput('${i.name}', true); // bool`);
      else if (i.type === 'number') lines.push(`player.setInput('${i.name}', 0.5); // number`);
      else lines.push(`player.fireTrigger('${i.name}'); // trigger：觸發一次`);
    }
    if (inputs.length)
      lines.push(`console.log(player.stateMachine?.input('${inputs[0].name}'), player.stateMachine?.stateNames);`);
  }
  const anims = player?.animationNames ?? [];
  if (anims.length) {
    const a = anims[anims.length > 2 ? 2 : anims.length - 1];
    lines.push('', `// 直接播一段動畫（不用狀態機）：${anims.join('、')}`);
    lines.push(`player.play('${a}', false); // 第二個參數：是否循環`);
    if (smName) lines.push(`player.useStateMachine('${smName}'); // 回到狀態機`);
    lines.push('player.restart(); // 從頭播放');
    lines.push('', '// 也可以用屬性切換（XML 也一樣）');
    lines.push(`hero.set('animation', '${anims[Math.min(1, anims.length - 1)]}');`);
    if (smName) lines.push(`hero.set('animation', null); // 拿掉 animation：回到狀態機`);
  }
  const ev = player?.doc.events[0];
  if (ev) {
    lines.push('', '// 動畫事件（腳步聲、落地…）');
    lines.push(`hero.on('animationEvent', (e) => {`);
    lines.push('  const ev = e.value as OBoneFiredEvent;');
    lines.push(`  if (ev.name === '${ev.name}') console.log(ev.name, ev.string);`);
    lines.push('});');
  }
  return lines.join('\n');
}

function updateUsage(): void {
  const [kind, ...rest] = state.play.split(':');
  const name = rest.join(':');
  const attr = kind === 'anim' ? ` animation="${name}"` : name ? ` stateMachine="${name}"` : '';
  const src = `anim/${fileName}`;
  usageEl.textContent =
    `// main.ts（一次）\n` +
    `import { OpenBonePlugin, registerUIOpenBone } from '@engine/openbone';\n` +
    `import type { OBoneFiredEvent, UIOpenBone } from '@engine/openbone';\n` +
    `registerUIOpenBone();\n` +
    `engine.use(new OpenBonePlugin()); // layer 不是 ui 時要裝\n\n` +
    `<!-- 2D 介面 XML -->\n` +
    `<UIOpenBone id="hero" src="${src}"${attr}\n` +
    `  layer="belowUI" width="240" height="240"/>\n` +
    `<!-- layer：ui（預設）、aboveUI、belowUI、belowScene -->\n\n` +
    `// 3D 場景裡的 UI3D（3D 介面面板；要裝 UI3DPlugin）\n` +
    `import { Transform } from '@engine/scene';\n` +
    `import { UIPanel3D } from '@engine/ui3d';\n` +
    `const panel = world.spawn(\n` +
    `  Transform.at(0, 1.2, 0),\n` +
    `  UIPanel3D.with({\n` +
    `    xml: \`<UI width="480" height="480">\n` +
    `      <UIOpenBone id="hero" src="${src}"${attr}\n` +
    `        width="100%" height="100%"/>\n` +
    `    </UI>\`,\n` +
    `    worldWidth: 2.4, // 面板在世界裡的寬（公尺）\n` +
    `  }),\n` +
    `);\n` +
    `// 面板載入完成後（status === 'ready'）取得面板裡的元件\n` +
    `const hero3d = world.get(panel, UIPanel3D)?.ui?.get<UIOpenBone>('hero');\n\n` +
    switchingCode();
  syncUsageFull();
}

/** 每幀：狀態文字、輸入面板 */
function frame(): void {
  for (const k of VIEW_KEYS) $(`overlay-${k}`).textContent = overlayText(viewEls.get(k));
  refreshInputs();
  requestAnimationFrame(frame);
}

/** 一個 <UIOpenBone> 建立後：接上事件、點擊動作轉給其他畫面 */
function wire(el: UIOpenBone, which: ViewKey): void {
  viewEls.set(which, el);
  el.on('ready', (e) => {
    const player = e.value as OBonePlayer;
    showMessage(which, null);
    // 點角色觸發的動作轉給其他畫面
    const hook = () => {
      if (!player.stateMachine) return;
      player.stateMachine.onAction = (a) => {
        for (const { key, el: other } of elements()) if (key !== which) other.player?.stateMachine?.runAction(a);
      };
    };
    hook();
    // 換狀態機時（useStateMachine 會建立新的狀態機）重新接上
    const use = player.useStateMachine.bind(player);
    player.useStateMachine = (name) => {
      const ok = use(name);
      hook();
      if (which === MAIN) queueMicrotask(renderInputs);
      return ok;
    };
    if (which === MAIN) {
      player.onEvent.add((ev) => logLine('ev', describeEvent(ev)));
      player.onLog.add((level, message) => logLine(level === 'error' ? 'err' : 'log', message));
      onPlayerReady(player);
    } else applyState(el, true);
  });
  applyState(el, which !== MAIN || !soundOn);
  el.on('error', (e) => {
    showMessage(which, `無法播放：${String(e.value)}`, true);
    if (which === MAIN) logLine('err', `載入失敗：${String(e.value)}`);
  });
}

async function start(): Promise<void> {
  view3d = new View3D($('view-ui3d'));
  view3d.onReady = (el) => wire(el, 'ui3d');
  const layers: [ViewKey, OBoneLayer][] = [
    ['above', 'aboveUI'],
    ['inui', 'ui'],
    ['below', 'belowUI'],
    ['back', 'belowScene'],
  ];
  for (const [key, layer] of layers) {
    const v = await View2D.create($(`view-${key}`), layer);
    if (v.el) wire(v.el, key);
  }
  applyAll();
  requestAnimationFrame(frame);
}

// ───────── 檔案 ─────────

function openFile(file: File): void {
  if (!/\.(obonb|obon|json)$/i.test(file.name)) {
    logLine('err', `不是 OpenBone 檔案：${file.name}（要 .obonb 或 .obon）`);
    return;
  }
  if (blobUrl) URL.revokeObjectURL(blobUrl);
  blobUrl = URL.createObjectURL(file);
  fileName = file.name;
  state.src = blobUrl;
  state.play = '';
  logLine('log', `開啟 ${file.name}（${(file.size / 1024).toFixed(1)} KB）`);
  applyAll();
}

$('openBtn').addEventListener('click', () => $<HTMLInputElement>('fileInput').click());
$<HTMLInputElement>('fileInput').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  const f = input.files?.[0];
  if (f) openFile(f);
  input.value = '';
});
$('defaultBtn').addEventListener('click', () => {
  if (blobUrl) URL.revokeObjectURL(blobUrl);
  blobUrl = null;
  fileName = 'walker.obonb';
  state.src = walkerUrl;
  state.play = '';
  applyAll();
});
addEventListener('dragover', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  document.body.classList.add('dragging');
});
addEventListener('dragleave', (e) => {
  if (e.relatedTarget === null) document.body.classList.remove('dragging');
});
addEventListener('drop', (e) => {
  document.body.classList.remove('dragging');
  const f = e.dataTransfer?.files[0];
  if (!f) return;
  e.preventDefault();
  openFile(f);
});

// ───────── 播放控制 ─────────

playSelect.addEventListener('change', () => {
  state.play = playSelect.value;
  applyAll();
  queueMicrotask(renderInputs);
});
$('restartBtn').addEventListener('click', restart);
function restart(): void {
  for (const { el } of elements()) el.player?.restart();
  queueMicrotask(renderInputs);
}
pauseBtn.addEventListener('click', togglePause);
function togglePause(): void {
  state.paused = !state.paused;
  applyAll();
}
speedSelect.addEventListener('change', () => {
  state.speed = Number(speedSelect.value);
  applyAll();
});
bonesBtn.addEventListener('click', toggleBones);
function toggleBones(): void {
  state.showBones = !state.showBones;
  storage.set('obone-viewer:bones', state.showBones ? '1' : '0');
  applyAll();
}
hitBtn.addEventListener('click', () => {
  state.showHitAreas = !state.showHitAreas;
  storage.set('obone-viewer:hit', state.showHitAreas ? '1' : '0');
  applyAll();
});
soundBtn.addEventListener('click', () => {
  soundOn = !soundOn;
  storage.set('obone-viewer:sound', soundOn ? '1' : '0');
  applyAll();
});
spinBtn.classList.toggle('on', storage.get('obone-viewer:spin') !== '0');
spinBtn.addEventListener('click', () => {
  if (!view3d) return;
  view3d.spin = !view3d.spin;
  spinBtn.classList.toggle('on', view3d.spin);
  storage.set('obone-viewer:spin', view3d.spin ? '1' : '0');
});
gridBtn.classList.toggle('on', storage.get('obone-viewer:grid') !== '0');
gridBtn.addEventListener('click', () => {
  if (!view3d) return;
  const on = !gridBtn.classList.contains('on');
  view3d.gridVisible = on;
  gridBtn.classList.toggle('on', on);
  storage.set('obone-viewer:grid', on ? '1' : '0');
});
const webglBtn = $<HTMLButtonElement>('webglBtn');
webglBtn.classList.toggle('on', OBoneRenderer.forceWebGL);
webglBtn.addEventListener('click', () => {
  OBoneRenderer.forceWebGL = !OBoneRenderer.forceWebGL;
  storage.set('obone-viewer:webgl', OBoneRenderer.forceWebGL ? '1' : '0');
  webglBtn.classList.toggle('on', OBoneRenderer.forceWebGL);
  // 新的共用繪製器：兩個畫面重新載入
  OBoneRenderer.resetShared();
  for (const { el } of elements()) el.reload();
  logLine('log', OBoneRenderer.forceWebGL ? '改用 WebGL2 繪製' : '改回自動（支援 WebGPU 時用 WebGPU）');
});
$('clearBtn').addEventListener('click', () => eventsEl.replaceChildren());
async function copyUsage(): Promise<void> {
  try {
    await navigator.clipboard.writeText(usageEl.textContent ?? '');
    logLine('log', '已複製使用方式');
  } catch {
    logLine('err', '無法寫入剪貼簿');
  }
}
$('copyBtn').addEventListener('click', () => void copyUsage());

// 「在遊戲裡使用」的滿版檢視
const usageFull = $('usageFull');
const usageFullCode = $('usageFullCode');
/** 開著滿版檢視時，範例程式更新（換檔案、換動作）也跟著更新 */
function syncUsageFull(): void {
  if (!usageFull.hidden) usageFullCode.textContent = usageEl.textContent;
}
function openUsageFull(): void {
  usageFull.hidden = false;
  syncUsageFull();
  usageFullCode.scrollTop = 0;
  $('usageFullClose').focus();
}
function closeUsageFull(): void {
  usageFull.hidden = true;
  $('usageFullBtn').focus();
}
$('usageFullBtn').addEventListener('click', openUsageFull);
$('usageFullClose').addEventListener('click', closeUsageFull);
$('usageFullCopy').addEventListener('click', () => void copyUsage());
// 點外面的暗色區域關閉
usageFull.addEventListener('click', (e) => {
  if (e.target === usageFull) closeUsageFull();
});

addEventListener('keydown', (e) => {
  // 滿版檢視開著時：Esc 關閉，其他快速鍵（空白鍵暫停…）不作用
  if (!usageFull.hidden) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeUsageFull();
    }
    return;
  }
  const t = e.target as HTMLElement;
  if (/INPUT|TEXTAREA|SELECT/.test(t.tagName) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === ' ') {
    e.preventDefault();
    togglePause();
  } else if (e.key === 'r' || e.key === 'R') restart();
  else if (e.key === 'b' || e.key === 'B') toggleBones();
});

start().catch((error: Error) => {
  showMessage(MAIN, `啟動失敗：${error.message}`, true);
  console.error(error);
});
