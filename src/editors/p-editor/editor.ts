/**
 * 粒子編輯器：做粒子特效（火焰、爆炸、魔法…），存成 public/particles/<名稱>.particle.json，
 * 遊戲用 loadParticleEffect + spawnParticleEffect 產生（src/particles/effectFile.ts）。
 *
 * - 左：範本、發射器清單（一個特效 1～8 個發射器，例如爆炸 = 閃光 + 火球 + 火花 + 煙）
 * - 中：用引擎本身播放的預覽（拖曳轉動、滾輪縮放、右鍵平移）
 * - 右：選取發射器的參數；修改時預覽即時更新，不中斷播放
 */
import { showConfirm, showPrompt } from '../shared/dialog';
import { h } from '../shared/dom';
import { storage } from '../shared/storage';
import {
  deleteParticleFile,
  effectNameOf,
  fileNameOf,
  type ImageInfo,
  importImage,
  listImages,
  listParticleFiles,
  readParticleFile,
  writeParticleFile,
  type ParticleFileInfo,
} from './files';
import { BUILTIN_PARTICLE_TEXTURES, BUILTIN_PREFIX, builtinParticleTexture } from '../../particles/textures';
import {
  BLENDINGS,
  FRAME_MODES,
  type EffectModel,
  type EmitterModel,
  MAX_EMITTERS,
  NUMBER_FIELDS,
  type NumberField,
  RANGE_FIELDS,
  SHAPES,
  SPACES,
  TEMPLATES,
  VEC_FIELDS,
  type Vec2,
  type Vec3,
  clampField,
  effectFromFile,
  effectToFile,
  newEmitter,
} from './model';
import { type BackgroundName, ParticlePreview } from './preview';
import { stringifyParticleEffect } from '../../particles';
import { atlasAnimationNames, onAtlasChange } from '../../core/atlas';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const LAST_FILE_KEY = 'hero-p-editor/last-file';
const VIEW_KEY = 'hero-p-editor/view';

// ───────── 狀態 ─────────

let model: EffectModel = TEMPLATES[0].make();
let selected = 0;
let fileName: string | null = null;
let savedText = '';
let files: ParticleFileInfo[] = [];

const preview = new ParticlePreview($('view'));
preview.onTextureError = (message) => toast(message, true);
// 圖集的設定改了（或剛讀到）：動畫清單、影格重新算
onAtlasChange(() => {
  if (!emitterOf()) return;
  renderParams();
  preview.setModel(model, true);
});
/** public 裡的圖片（貼圖面板用） */
let images: ImageInfo[] = [];

const undoStack: string[] = [];
const redoStack: string[] = [];
/** 拖曳滑桿時：開始那一刻的內容（放開時才算一個復原步驟） */
let pending: string | null = null;
const snapshot = () => JSON.stringify(model);
const fileText = () => stringifyParticleEffect(effectToFile(model));
const isDirty = () => fileText() !== savedText;
const emitterOf = (): EmitterModel | undefined => model.emitters[selected];

/**
 * 修改特效。done 為 false 代表還在拖曳（只更新預覽，放開時才記錄復原）。
 * restart：要從頭播放（例如改了開始噴發、持續時間）。
 */
function change(fn: () => void, done = true, restart = false): void {
  if (pending === null) pending = snapshot();
  fn();
  preview.setModel(model, restart);
  if (done) {
    if (pending !== snapshot()) {
      undoStack.push(pending);
      if (undoStack.length > 200) undoStack.shift();
      redoStack.length = 0;
    }
    pending = null;
  }
  refreshUI();
}

/** 整份換掉（範本、開檔、復原） */
function replace(next: EffectModel): void {
  model = next;
  selected = Math.min(selected, Math.max(0, model.emitters.length - 1));
  preview.setModel(model, true);
  renderParams();
  refreshUI();
}

function undo(): void {
  const prev = undoStack.pop();
  if (prev === undefined) return toast('沒有可復原的動作');
  redoStack.push(snapshot());
  replace(JSON.parse(prev) as EffectModel);
}
function redo(): void {
  const next = redoStack.pop();
  if (next === undefined) return;
  undoStack.push(snapshot());
  replace(JSON.parse(next) as EffectModel);
}

// ───────── 參數面板 ─────────

/** 每個欄位：資料改了（復原、拖曳）時更新顯示 */
let setters: (() => void)[] = [];

/** 滑桿位置（0～1000）與數值互換；log 欄位用對數刻度 */
function sliderScale(f: NumberField) {
  const lo = f.log ? Math.max(f.min, f.step) : f.min;
  return {
    to: (v: number) =>
      (f.log ? Math.log(Math.max(lo, v) / lo) / Math.log(f.max / lo) : (v - f.min) / (f.max - f.min)) * 1000,
    from: (s: number) => (f.log ? lo * (f.max / lo) ** (s / 1000) : f.min + (s / 1000) * (f.max - f.min)),
  };
}

function numberInput(f: NumberField): HTMLInputElement {
  const num = h('input');
  num.type = 'number';
  num.min = String(f.min);
  num.max = String(f.max);
  num.step = String(f.step);
  if (f.unit) num.title = `單位：${f.unit}`;
  return num;
}

function rowLabel(text: string, hint?: string): HTMLLabelElement {
  const l = h('label', '', text);
  l.title = hint ? `${text}：${hint}` : text;
  return l;
}

/** 數字：滑桿 ＋ 數字 */
function numberRow(f: NumberField, get: () => number, set: (v: number) => void, restart = false): HTMLElement {
  const row = h('div', 'p-row');
  const scale = sliderScale(f);
  const range = h('input');
  range.type = 'range';
  range.min = '0';
  range.max = '1000';
  const num = numberInput(f);
  const show = () => {
    const v = get();
    const s = Math.max(0, Math.min(1000, scale.to(v)));
    range.value = String(s);
    range.style.setProperty('--fill', `${s / 10}%`);
    if (document.activeElement !== num) num.value = String(v);
  };
  const apply = (v: number, done: boolean) => {
    change(() => set(clampField(f, v)), done, restart && done);
    show();
  };
  range.addEventListener('input', () => apply(scale.from(Number(range.value)), false));
  range.addEventListener('change', () => apply(scale.from(Number(range.value)), true));
  num.addEventListener('change', () => (Number.isFinite(Number(num.value)) ? apply(Number(num.value), true) : show()));
  show();
  setters.push(show);
  const wrap = h('div');
  wrap.style.cssText = 'display:flex;align-items:center';
  wrap.append(num, h('span', 'p-unit', f.unit ?? ''));
  row.append(rowLabel(f.label, f.hint), range, wrap);
  return row;
}

/** 範圍 [最小, 最大]：滑桿同時移動兩個值（保持差距），數字可以分別改 */
function rangeRow(f: NumberField, get: () => Vec2, set: (v: Vec2) => void): HTMLElement {
  const row = h('div', 'p-row range');
  const scale = sliderScale(f);
  const range = h('input');
  range.type = 'range';
  range.min = '0';
  range.max = '1000';
  range.title = '拖曳時最小、最大一起移動';
  const lo = numberInput(f);
  const hi = numberInput(f);
  lo.title = '最小（隨機範圍）';
  hi.title = '最大（隨機範圍；和最小一樣時是固定值）';
  const show = () => {
    const [a, b] = get();
    const s = Math.max(0, Math.min(1000, scale.to((a + b) / 2)));
    range.value = String(s);
    range.style.setProperty('--fill', `${s / 10}%`);
    if (document.activeElement !== lo) lo.value = String(a);
    if (document.activeElement !== hi) hi.value = String(b);
  };
  let dragFrom: Vec2 | null = null;
  const slide = (done: boolean) => {
    dragFrom ??= [...get()] as Vec2;
    const mid = scale.from(Number(range.value));
    const half = (dragFrom[1] - dragFrom[0]) / 2;
    const next: Vec2 = [clampField(f, mid - half), clampField(f, mid + half)];
    change(() => set(next), done);
    if (done) dragFrom = null;
    show();
  };
  range.addEventListener('input', () => slide(false));
  range.addEventListener('change', () => slide(true));
  const edit = (which: 0 | 1, input: HTMLInputElement) =>
    input.addEventListener('change', () => {
      const v = Number(input.value);
      if (!Number.isFinite(v)) return show();
      const next = [...get()] as Vec2;
      next[which] = clampField(f, v);
      // 最小不能大於最大：另一個跟著調整
      if (next[0] > next[1]) next[which === 0 ? 1 : 0] = next[which];
      change(() => set(next));
      show();
    });
  edit(0, lo);
  edit(1, hi);
  show();
  setters.push(show);
  const pair = h('div', 'p-pair');
  pair.append(lo, '~', hi);
  row.append(rowLabel(`${f.label}${f.unit ? `（${f.unit}）` : ''}`, f.hint), range, pair);
  return row;
}

/** 向量 [x, y, z] */
function vecRow(f: NumberField, get: () => Vec3, set: (v: Vec3) => void): HTMLElement {
  const row = h('div', 'p-row wide');
  const box = h('div', 'p-vec');
  const inputs = (['x', 'y', 'z'] as const).map((axis, i) => {
    const input = numberInput(f);
    input.addEventListener('change', () => {
      const v = Number(input.value);
      if (!Number.isFinite(v)) return show();
      const next = [...get()] as Vec3;
      next[i] = clampField(f, v);
      change(() => set(next));
    });
    const l = h('label', '', axis);
    l.append(input);
    box.append(l);
    return input;
  });
  const show = () =>
    get().forEach((v, i) => {
      if (document.activeElement !== inputs[i]) inputs[i].value = String(v);
    });
  show();
  setters.push(show);
  row.append(rowLabel(f.label, f.hint), box);
  return row;
}

function selectRow<T extends string>(
  label: string,
  options: readonly (readonly [T, string])[],
  get: () => T,
  set: (v: T) => void,
): HTMLElement {
  const row = h('div', 'p-row wide');
  const sel = h('select');
  for (const [v, l] of options) sel.add(new Option(l, v));
  sel.value = get();
  sel.addEventListener('change', () => {
    change(() => set(sel.value as T));
    renderParams(); // 欄位可能要換（例如方塊才有半邊長）
  });
  setters.push(() => (sel.value = get()));
  row.append(rowLabel(label), sel);
  return row;
}

function checkRow(label: string, text: string, get: () => boolean, set: (v: boolean) => void, hint?: string) {
  const row = h('div', 'p-row wide');
  const wrap = h('label', 'p-check');
  const check = h('input');
  check.type = 'checkbox';
  check.checked = get();
  check.addEventListener('change', () => {
    change(() => set(check.checked), true, true);
    renderParams();
  });
  setters.push(() => (check.checked = get()));
  wrap.append(check, text);
  row.append(rowLabel(label, hint), wrap);
  return row;
}

function colorRow(label: string, get: () => string, set: (v: string) => void): HTMLElement {
  const row = h('div', 'p-row wide');
  const wrap = h('div', 'p-color');
  const input = h('input');
  input.type = 'color';
  const code = h('span', 'mono');
  const show = () => {
    input.value = get();
    code.textContent = get();
  };
  input.addEventListener('input', () => {
    change(() => set(input.value), false);
    code.textContent = input.value;
  });
  input.addEventListener('change', () => change(() => set(input.value)));
  show();
  setters.push(show);
  wrap.append(input, code);
  row.append(rowLabel(label), wrap);
  return row;
}

function textRow(label: string, get: () => string, set: (v: string) => void): HTMLElement {
  const row = h('div', 'p-row wide');
  const input = h('input');
  input.type = 'text';
  input.value = get();
  input.addEventListener('change', () => change(() => set(input.value.trim() || '發射器')));
  setters.push(() => {
    if (document.activeElement !== input) input.value = get();
  });
  row.append(rowLabel(label), input);
  return row;
}

// ───────── 貼圖面板 ─────────

const thumbCache = new Map<string, string>();
/** 內建貼圖的縮圖（DataTexture 的像素畫到畫布，第一列在下面所以上下翻轉） */
function builtinThumb(name: string): string {
  const cached = thumbCache.get(name);
  if (cached) return cached;
  const tex = builtinParticleTexture(name)!;
  const { data, width, height } = tex.image as { data: Uint8Array; width: number; height: number };
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  const g = c.getContext('2d')!;
  const img = g.createImageData(width, height);
  for (let y = 0; y < height; y++)
    img.data.set(data.subarray((height - 1 - y) * width * 4, (height - y) * width * 4), y * width * 4);
  g.putImageData(img, 0, 0);
  const url = c.toDataURL();
  thumbCache.set(name, url);
  return url;
}

/** 貼圖的顯示名稱 */
function textureLabel(ref: string): string {
  if (!ref) return '柔和圓點（預設）';
  if (ref.startsWith(BUILTIN_PREFIX)) {
    const name = ref.slice(BUILTIN_PREFIX.length);
    return BUILTIN_PARTICLE_TEXTURES.find((t) => t.name === name)?.label ?? ref;
  }
  return ref.split('/').pop() ?? ref;
}

async function refreshImages(): Promise<void> {
  try {
    images = await listImages();
  } catch (error) {
    toast(`讀取圖片清單失敗：${(error as Error).message}`, true);
    images = [];
  }
}

/** 匯入圖片：選檔 → 上傳到 public/textures/particles/ → 選用 */
function pickImageFile(): void {
  const input = h('input');
  input.type = 'file';
  input.accept = 'image/png,image/jpeg,image/webp';
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    if (!file) return;
    const ext = (/\.(png|jpe?g|webp)$/i.exec(file.name)?.[1] ?? 'png').toLowerCase();
    let base = file.name
      .replace(/\.[^.]+$/, '')
      .replace(/[^A-Za-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    for (;;) {
      if (!base || images.some((i) => i.path === `textures/particles/${base}.${ext}`)) {
        const input2 = await showPrompt(
          `英數字、-、_；會存到 public/textures/particles/名稱.${ext}`,
          base || 'particle',
          {
            title: base ? '已經有同名的圖片，換一個名稱' : '圖片的名稱',
            validate: (v) => (/^[A-Za-z0-9_-]+$/.test(v.trim()) ? null : '名稱只能用英數字、-、_'),
          },
        );
        if (input2 === null) return;
        base = input2.trim();
        continue;
      }
      break;
    }
    try {
      const path = await importImage(`${base}.${ext}`, file);
      await refreshImages();
      const m = emitterOf();
      if (m) change(() => (m.texture = path));
      renderParams();
      toast(`已匯入 ${path}`);
    } catch (error) {
      toast(`匯入失敗：${(error as Error).message}`, true);
    }
  });
  input.click();
}

function textureSection(): HTMLElement {
  const cur = () => emitterOf()!;
  const box = h('div');
  const current = h('div', 'tex-current');
  const tiles: { el: HTMLElement; ref: string }[] = [];
  const show = () => {
    const ref = cur().texture;
    const missing = !!ref && !ref.startsWith(BUILTIN_PREFIX) && !images.some((i) => i.path === ref);
    current.className = `tex-current${missing ? ' missing' : ''}`;
    current.replaceChildren(
      h('span', '', textureLabel(ref)),
      h('span', 'mono', missing ? `找不到 ${ref}` : ref.startsWith(BUILTIN_PREFIX) || !ref ? '' : ref),
    );
    for (const t of tiles) t.el.classList.toggle('selected', t.ref === ref);
  };
  const tile = (ref: string, title: string, src: string) => {
    const el = h('div', 'tex');
    el.title = title;
    const img = h('img');
    img.src = src;
    img.alt = title;
    img.loading = 'lazy';
    el.append(img);
    el.addEventListener('click', () => {
      change(() => (cur().texture = ref));
      show();
    });
    tiles.push({ el, ref });
    return el;
  };

  const builtin = h('div', 'tex-grid');
  for (const t of BUILTIN_PARTICLE_TEXTURES)
    builtin.append(
      tile(t.name === 'dot' ? '' : `${BUILTIN_PREFIX}${t.name}`, `${t.label}（內建）`, builtinThumb(t.name)),
    );

  const subHead = h('div', 'tex-sub');
  const importBtn = h('button', '', '匯入圖片…');
  importBtn.title = '選一張 PNG／JPG／WebP，存到 public/textures/particles/ 並套用（白色加透明背景的圖最好上色）';
  importBtn.addEventListener('click', pickImageFile);
  const reloadBtn = h('button', 'ghost', '重新整理');
  reloadBtn.title = '重新列出 public 裡的圖片';
  reloadBtn.addEventListener('click', async () => {
    await refreshImages();
    renderParams();
  });
  subHead.append(h('span', '', `專案圖片（${images.length}）`), h('span', 'spacer'), reloadBtn, importBtn);

  const project = h('div', 'tex-grid');
  if (!images.length) project.append(h('div', 'tex-empty', 'public 裡還沒有圖片：按「匯入圖片…」加一張'));
  for (const img of images) project.append(tile(img.path, img.path, `/${img.path}`));

  box.append(current, builtin, subHead, project);
  show();
  setters.push(show);
  return box;
}

/** 影格（序列圖）：格子圖或圖集的動畫，以及怎麼換格 */
function framesRows(m: EmitterModel): HTMLElement[] {
  const cur = () => emitterOf()!;
  type Kind = 'none' | 'grid' | 'anim';
  const kind = (): Kind => (cur().frames?.anim ? 'anim' : cur().frames ? 'grid' : 'none');
  const rows: HTMLElement[] = [
    selectRow<Kind>(
      '影格',
      [
        ['none', '單張圖'],
        ['grid', '格子圖（把貼圖切成格子）'],
        ['anim', '圖集的動畫'],
      ],
      kind,
      (v) => {
        const e = cur();
        if (v === 'none') e.frames = null;
        else if (v === 'grid') e.frames = { cols: 4, rows: 4 };
        else e.frames = { anim: atlasAnimationNames()[0] ?? '' };
      },
    ),
  ];
  const f = m.frames;
  if (f && !f.anim) {
    const grid = (key: 'cols' | 'rows' | 'count', label: string, hint?: string) =>
      numberRow(
        { label, min: 1, max: key === 'count' ? 64 : 16, step: 1, ...(hint ? { hint } : {}) },
        () => cur().frames?.[key] ?? (key === 'count' ? (cur().frames?.cols ?? 1) * (cur().frames?.rows ?? 1) : 1),
        (v) => {
          const next = { ...cur().frames, [key]: Math.max(1, Math.round(v)) };
          if (key !== 'count' && next.count !== undefined && next.count >= (next.cols ?? 1) * (next.rows ?? 1))
            delete next.count;
          cur().frames = next;
        },
        true,
      );
    rows.push(grid('cols', '欄'), grid('rows', '列'), grid('count', '格數', '最後一列沒排滿時（最多 64 格）'));
    if (!m.texture || m.texture.startsWith(BUILTIN_PREFIX))
      rows.push(h('div', 'p-hint', '格子圖要先在上面選一張排好格子的專案圖片'));
  }
  if (f?.anim !== undefined) {
    const names = atlasAnimationNames();
    if (!names.length) rows.push(h('div', 'p-hint', '圖集裡還沒有動畫：到圖集編輯器（/atlas-editor.html）建立'));
    else
      rows.push(
        selectRow(
          '動畫',
          names.map((n) => [n, n] as const),
          () => cur().frames?.anim ?? '',
          (v) => (cur().frames = { anim: v }),
        ),
      );
  }
  if (f) {
    rows.push(
      selectRow(
        '怎麼換格',
        FRAME_MODES,
        () => cur().frameMode,
        (v) => (cur().frameMode = v),
      ),
    );
    if (m.frameMode === 'fps') {
      rows.push(
        numberRow(
          NUMBER_FIELDS.frameFps,
          () => cur().frameFps,
          (v) => (cur().frameFps = v),
        ),
      );
      rows.push(
        checkRow(
          '起始格',
          '每顆從隨機的一格開始',
          () => cur().frameRandomStart,
          (v) => (cur().frameRandomStart = v),
        ),
      );
    }
  }
  return rows;
}

function section(title: string, ...rows: HTMLElement[]): HTMLElement {
  const s = h('div', 'p-section');
  s.append(h('div', 'p-title', title), ...rows);
  return s;
}

/** 顏色漸變的示意（起始色 → 結束色，透明度用棋盤格看不出來，只示意顏色） */
function gradientBar(): HTMLElement {
  const bar = h('div', 'gradient');
  const show = () => {
    const m = emitterOf();
    if (m) bar.style.background = `linear-gradient(90deg, ${m.color}, ${m.colorEnd})`;
  };
  show();
  setters.push(show);
  return bar;
}

function renderParams(): void {
  setters = [];
  const box = $('params');
  box.replaceChildren();
  const m = emitterOf();
  $('paramsTitle').textContent = m ? `參數：${m.name}` : '參數';
  if (!m) {
    box.append(h('div', 'p-empty', '沒有發射器：按左下的「＋ 加入」'));
    return;
  }
  const cur = () => emitterOf()!;
  type NK = keyof typeof NUMBER_FIELDS;
  type RK = keyof typeof RANGE_FIELDS;
  type VK = keyof typeof VEC_FIELDS;
  const num = (key: NK, restart = false) =>
    numberRow(
      NUMBER_FIELDS[key],
      () => cur()[key],
      (v) => (cur()[key] = v),
      restart,
    );
  const rng = (key: RK) =>
    rangeRow(
      RANGE_FIELDS[key],
      () => cur()[key],
      (v) => (cur()[key] = v),
    );
  const vec = (key: VK) =>
    vecRow(
      VEC_FIELDS[key],
      () => cur()[key],
      (v) => (cur()[key] = v),
    );

  const emit = section(
    '發射',
    num('rate'),
    num('burst', true),
    num('maxParticles'),
    checkRow(
      '循環',
      '持續時間結束後從頭開始',
      () => cur().loop,
      (v) => (cur().loop = v),
      '不循環：發完就停（爆炸、揚塵；遊戲裡播完自動清掉）',
    ),
    checkRow(
      '不停止',
      '一直發射（忽略持續時間）',
      () => cur().infinite,
      (v) => (cur().infinite = v),
    ),
  );
  if (!m.infinite) emit.append(num('duration', true));

  const shape = section(
    '發射形狀',
    selectRow(
      '形狀',
      SHAPES,
      () => cur().shape,
      (v) => (cur().shape = v),
    ),
  );
  if (m.shape === 'sphere' || m.shape === 'circle') shape.append(num('radius'));
  if (m.shape === 'box') shape.append(vec('halfExtents'));

  box.append(
    section(
      '發射器',
      textRow(
        '名稱',
        () => cur().name,
        (v) => (cur().name = v),
      ),
      vec('offset'),
    ),
    emit,
    shape,
    section('方向與速度', vec('direction'), num('spread'), rng('speed'), rng('lifetime')),
    section('運動', vec('acceleration'), num('drag')),
    section('大小與旋轉', rng('size'), num('sizeEnd'), rng('rotation'), rng('angularVelocity'), num('stretch')),
    section('貼圖', textureSection()),
    section('影格', ...framesRows(m)),
    section(
      '顏色',
      colorRow(
        '起始顏色',
        () => cur().color,
        (v) => (cur().color = v),
      ),
      colorRow(
        '結束顏色',
        () => cur().colorEnd,
        (v) => (cur().colorEnd = v),
      ),
      gradientBar(),
      num('intensity'),
      selectRow(
        '混合',
        BLENDINGS,
        () => cur().blending,
        (v) => (cur().blending = v),
      ),
    ),
    section('不透明度', num('opacity'), num('opacityEnd'), num('fadeIn')),
    section(
      '進階',
      selectRow(
        '空間',
        SPACES,
        () => cur().space,
        (v) => (cur().space = v),
      ),
    ),
  );
}

// ───────── 發射器清單 ─────────

const describe = (m: EmitterModel) =>
  `${m.burst > 0 ? `噴 ${m.burst}` : ''}${m.burst > 0 && m.rate > 0 ? '＋' : ''}${m.rate > 0 ? `${m.rate}/秒` : ''}${
    m.loop ? '' : '・一次'
  }`;

function renderEmitters(): void {
  const box = $('emitters');
  box.replaceChildren();
  model.emitters.forEach((m, i) => {
    const row = h('div', `em-row${i === selected ? ' selected' : ''}${m.enabled ? '' : ' off'}`);
    const check = h('input');
    check.type = 'checkbox';
    check.checked = m.enabled;
    check.title = '開關這個發射器（關掉的不會在遊戲裡產生）';
    check.addEventListener('click', (e) => e.stopPropagation());
    check.addEventListener('change', () => change(() => (m.enabled = check.checked)));
    const swatch = h('span', 'swatch');
    swatch.style.background = `linear-gradient(135deg, ${m.color}, ${m.colorEnd})`;
    const name = h('div', 'em-name', m.name);
    name.append(h('small', '', describe(m) || '不發射'));
    row.append(check, swatch, name);
    row.addEventListener('click', () => {
      selected = i;
      renderParams();
      refreshUI();
    });
    box.append(row);
  });
  $<HTMLButtonElement>('addBtn').disabled = model.emitters.length >= MAX_EMITTERS;
  $<HTMLButtonElement>('dupBtn').disabled = !emitterOf() || model.emitters.length >= MAX_EMITTERS;
  $<HTMLButtonElement>('delBtn').disabled = !emitterOf();
}

$('addBtn').addEventListener('click', () => {
  change(() => {
    model.emitters.push(newEmitter(model.emitters.length + 1));
    selected = model.emitters.length - 1;
  });
  renderParams();
});
$('dupBtn').addEventListener('click', () => {
  const m = emitterOf();
  if (!m) return;
  change(() => {
    model.emitters.splice(selected + 1, 0, { ...structuredClone(m), name: `${m.name} 複本` });
    selected++;
  });
  renderParams();
});
$('delBtn').addEventListener('click', () => {
  change(() => {
    model.emitters.splice(selected, 1);
    selected = Math.max(0, selected - 1);
  });
  renderParams();
});

// ───────── 範本 ─────────

for (const t of TEMPLATES) {
  const b = h('button', '', t.label);
  b.title = `換成「${t.label}」範本（可以復原）`;
  b.addEventListener('click', () => {
    pending = snapshot();
    selected = 0;
    change(() => (model = t.make()), true, true);
    renderParams();
  });
  $('templates').append(b);
}

// ───────── 介面更新 ─────────

function refreshUI(): void {
  renderEmitters();
  for (const s of setters) s();
  const m = emitterOf();
  $('paramsTitle').textContent = m ? `參數：${m.name}` : '參數';
  $<HTMLButtonElement>('undoBtn').disabled = !undoStack.length;
  $<HTMLButtonElement>('redoBtn').disabled = !redoStack.length;
  const dirty = isDirty();
  const doc = $('docName');
  doc.textContent = fileName ?? '未存檔';
  doc.classList.toggle('dirty', dirty);
  $<HTMLButtonElement>('deleteBtn').disabled = !fileName;
  document.title = `${dirty ? '● ' : ''}${fileName ? effectNameOf(fileName) : '未存檔'} — 粒子編輯器`;
  renderUsage();
}

/** 預覽右下角：遊戲裡怎麼用 */
function usageCode(): string {
  const path = `particles/${fileName ? effectNameOf(fileName) : '名稱'}.particle.json`;
  return `import { loadParticleEffect, spawnParticleEffect } from '@engine/particles';\n\nconst effect = await loadParticleEffect('${path}');\nspawnParticleEffect(world, effect, { position: { x: 0, y: 0, z: 0 } });`;
}
function renderUsage(): void {
  const el = $('usage');
  el.hidden = !fileName;
  if (!fileName) return;
  el.replaceChildren('在遊戲裡使用：', h('code', '', usageCode()));
}

// 狀態列：粒子數、幀數
setInterval(() => {
  $('stats').textContent = `${preview.alive} 顆粒子・${Math.round(preview.fps)} FPS`;
  $('overlay').textContent = preview.speed === 0 ? '已暫停' : preview.speed !== 1 ? `${preview.speed}× 速度` : '';
}, 250);

// ───────── 預覽控制 ─────────

let speed = 1;
let paused = false;
function applySpeed(): void {
  preview.speed = paused ? 0 : speed;
  $('pauseBtn').textContent = paused ? '▶ 繼續' : '❚❚ 暫停';
  $('pauseBtn').classList.toggle('on', paused);
}
const togglePause = () => {
  paused = !paused;
  applySpeed();
};
$('restartBtn').addEventListener('click', () => preview.restart());
$('burstBtn').addEventListener('click', () => preview.burst());
$('pauseBtn').addEventListener('click', togglePause);
$<HTMLSelectElement>('speedSelect').addEventListener('change', () => {
  speed = Number($<HTMLSelectElement>('speedSelect').value);
  applySpeed();
});

/** 預覽的開關（存在瀏覽器，下次打開一樣） */
const view = {
  replay: true,
  move: false,
  bloom: true,
  grid: true,
  ref: false,
  bg: 'dark' as BackgroundName,
  ...(JSON.parse(storage.get(VIEW_KEY) ?? '{}') as object),
};
function applyView(): void {
  preview.autoReplay = view.replay;
  preview.moving = view.move;
  preview.bloom = view.bloom;
  preview.showGrid = view.grid;
  preview.showReference = view.ref;
  preview.background = view.bg;
  for (const [id, key] of [
    ['replayBtn', 'replay'],
    ['moveBtn', 'move'],
    ['bloomBtn', 'bloom'],
    ['gridBtn', 'grid'],
    ['refBtn', 'ref'],
  ] as const)
    $(id).classList.toggle('on', view[key]);
  $<HTMLSelectElement>('bgSelect').value = view.bg;
  storage.set(VIEW_KEY, JSON.stringify(view));
}
for (const [id, key] of [
  ['replayBtn', 'replay'],
  ['moveBtn', 'move'],
  ['bloomBtn', 'bloom'],
  ['gridBtn', 'grid'],
  ['refBtn', 'ref'],
] as const)
  $(id).addEventListener('click', () => {
    view[key] = !view[key];
    applyView();
  });
$<HTMLSelectElement>('bgSelect').addEventListener('change', () => {
  view.bg = $<HTMLSelectElement>('bgSelect').value as BackgroundName;
  applyView();
});
applyView();

$('undoBtn').addEventListener('click', undo);
$('redoBtn').addEventListener('click', redo);
$('copyBtn').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(usageCode());
    toast(fileName ? '已複製程式碼' : '已複製程式碼（存檔後換成實際的檔名）');
  } catch {
    toast('不能使用剪貼簿：請從預覽右下角選取複製', true);
  }
});

// ───────── 檔案 ─────────

let toastTimer = 0;
function toast(msg: string, error = false): void {
  const t = $('toast');
  t.textContent = msg;
  t.classList.toggle('error', error);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove('show'), 1800 + msg.length * 40);
}

function renderFileSelect(): void {
  const sel = $<HTMLSelectElement>('fileSelect');
  sel.replaceChildren();
  if (!fileName) sel.add(new Option('（未存檔）', ''));
  for (const f of files) sel.add(new Option(effectNameOf(f.name), f.name));
  sel.value = fileName ?? '';
}

async function refreshFiles(): Promise<void> {
  try {
    files = await listParticleFiles();
  } catch (error) {
    toast(`讀取檔案清單失敗：${(error as Error).message}`, true);
    files = [];
  }
  renderFileSelect();
}

const confirmDiscard = async () =>
  !isDirty() ||
  (await showConfirm('目前的修改還沒儲存，要放棄嗎？', { title: '放棄修改', ok: '放棄修改', danger: true }));

/** 換成另一份特效；saved：這份內容已經在磁碟上（不算修改過） */
function setDocument(next: EffectModel, name: string | null, saved: boolean): void {
  model = next;
  selected = 0;
  fileName = name;
  undoStack.length = 0;
  redoStack.length = 0;
  savedText = saved || !name ? fileText() : '';
  if (name) storage.set(LAST_FILE_KEY, name);
  renderFileSelect();
  preview.setModel(model, true);
  renderParams();
  refreshUI();
}

async function openFile(name: string): Promise<void> {
  try {
    setDocument(effectFromFile(await readParticleFile(name)), name, true);
  } catch (error) {
    toast(`開啟 ${name} 失敗：${(error as Error).message}`, true);
    renderFileSelect();
  }
}

/** 問名稱（第一次存檔）；取消時回傳 null */
async function askName(suggest: string): Promise<string | null> {
  for (;;) {
    const input = await showPrompt('英數字、-、_；會存成 public/particles/名稱.particle.json', suggest, {
      title: '特效的名稱',
      validate: (v) => (fileNameOf(v) ? null : '名稱只能用英數字、-、_'),
    });
    if (input === null) return null;
    const name = fileNameOf(input)!;
    if (
      files.some((f) => f.name === name) &&
      !(await showConfirm(`已經有特效「${effectNameOf(name)}」，要覆蓋嗎？`, { ok: '覆蓋', danger: true }))
    ) {
      suggest = input;
      continue;
    }
    return name;
  }
}

/** 新特效的建議名稱：effect1、effect2… */
function suggestName(): string {
  for (let i = 1; ; i++) if (!files.some((f) => f.name === `effect${i}.particle.json`)) return `effect${i}`;
}

async function save(): Promise<void> {
  if (!model.emitters.length) return toast('沒有發射器，不能存檔', true);
  if (!fileName) {
    const name = await askName(suggestName());
    if (!name) return;
    fileName = name;
  }
  try {
    await writeParticleFile(fileName, effectToFile(model));
    savedText = fileText();
    storage.set(LAST_FILE_KEY, fileName);
    await refreshFiles();
    refreshUI();
    toast(`已儲存 particles/${fileName}`);
  } catch (error) {
    toast(`儲存失敗：${(error as Error).message}`, true);
  }
}

$<HTMLSelectElement>('fileSelect').addEventListener('change', async () => {
  const name = $<HTMLSelectElement>('fileSelect').value;
  if (!name || name === fileName) return;
  if (!(await confirmDiscard())) return renderFileSelect();
  void openFile(name);
});
$('newBtn').addEventListener('click', async () => {
  if (!(await confirmDiscard())) return;
  setDocument(TEMPLATES[0].make(), null, false);
});
$('deleteBtn').addEventListener('click', async () => {
  if (!fileName) return;
  const base = effectNameOf(fileName);
  const ok = await showConfirm(`會刪除 public/particles/${fileName}，無法復原。用到這個特效的地方會載入失敗。`, {
    title: `刪除特效「${base}」`,
    ok: '刪除',
    danger: true,
  });
  if (!ok) return;
  try {
    await deleteParticleFile(fileName);
    toast(`已刪除 ${base}`);
    await refreshFiles();
    if (files.length) await openFile(files[0].name);
    else setDocument(TEMPLATES[0].make(), null, false);
  } catch (error) {
    toast(`刪除失敗：${(error as Error).message}`, true);
  }
});
$('saveBtn').addEventListener('click', () => void save());
addEventListener('beforeunload', (e) => {
  if (isDirty()) e.preventDefault();
});

// ───────── 鍵盤 ─────────

const typing = (t: EventTarget | null) =>
  t instanceof HTMLElement &&
  (t.tagName === 'TEXTAREA' ||
    t.tagName === 'SELECT' ||
    (t.tagName === 'INPUT' && !['range', 'checkbox', 'color'].includes((t as HTMLInputElement).type)));

addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  const k = e.key.toLowerCase();
  if (mod && k === 's') {
    e.preventDefault();
    void save();
  } else if (typing(e.target)) return;
  else if (mod && k === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
  } else if (mod && k === 'y') {
    e.preventDefault();
    redo();
  } else if (mod) return;
  else if (e.key === ' ') {
    e.preventDefault();
    togglePause();
  } else if (k === 'r') preview.restart();
  else if (k === 'b') preview.burst();
});

// ───────── 啟動 ─────────

await Promise.all([refreshFiles(), refreshImages()]);
const wanted = new URLSearchParams(location.search).get('file');
const last = storage.get(LAST_FILE_KEY);
const start = [wanted && fileNameOf(wanted), last].find((n) => n && files.some((f) => f.name === n)) ?? files[0]?.name;
if (start) await openFile(start);
else setDocument(TEMPLATES[0].make(), null, false);

// 除錯用：在瀏覽器主控台可以用 pEditor.model 查看狀態（自動測試也用它）
(window as unknown as { pEditor: unknown }).pEditor = {
  get model() {
    return model;
  },
  get file() {
    return fileName;
  },
  get dirty() {
    return isDirty();
  },
  get alive() {
    return preview.alive;
  },
  preview,
  save,
};
