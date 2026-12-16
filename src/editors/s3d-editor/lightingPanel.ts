/**
 * 3D 場景編輯器的光線模式（面板）：外觀預設檔、真實光影（天空、太陽、月亮、夜晚、天空光、霧、曝光）、
 * 時段、陰影品質、場景的燈、光照探針的烘焙；以及只在編輯器裡的看法（乾淨的畫面、亮度熱圖、範圍、時間預覽）。
 *
 * 光線的來源有兩層：外觀預設檔（場景設定 postfx 的 src）的 environment 在下面，場景設定 environment 蓋在上面。
 * 這裡改的值寫進場景設定 environment（只寫和下面那層不同的欄位）；「存進預設檔」把目前的光線寫回預設檔。
 */
import { cachedPostFxPreset, loadPostFxPreset } from '../../postfx/postfxFile';
import type { PostFxPresetFile } from '../../postfx/postfxFile';
import {
  DEFAULT_ENVIRONMENT,
  type EnvironmentSettings,
  environmentDiff,
  environmentSettings,
} from '../../render/environmentSettings';
import { sunDirection } from '../../render/environment';
import type { LightProbeGridData } from '../../render/lightProbes';
import { SHADOW_QUALITIES, type ShadowQuality } from '../../render/shadowQuality';
import { type SceneDoc, entityIn, setComponent, setSetting } from './doc';
import { checkField, colorField, h, numberField, row, selectField } from './fields';
import type { LightingOverlay } from './lighting';

type Json = Record<string, unknown>;

/** 場景裡的一盞燈（燈光清單用） */
export interface LightInfo {
  id: string;
  name: string;
  kind: string;
  intensity: number;
  color: string;
  castShadow: boolean;
}

/** 光線面板需要編輯器提供的東西 */
export interface LightingHooks {
  /** 畫面的部分（熱圖、範圍、只看一盞燈…） */
  overlay: LightingOverlay;
  /** 乾淨的畫面 */
  setCleanView(on: boolean): void;
  /** 專案的外觀（後製）預設檔 */
  postfxFiles(): Promise<string[]>;
  /** 讀預設檔（存回去前） */
  readPreset(url: string): Promise<PostFxPresetFile>;
  /** 存預設檔 */
  savePreset(url: string, file: PostFxPresetFile): Promise<void>;
  /** 在後製編輯器打開預設檔（null：新增） */
  openPostfx(url: string | null): void;
  /** public 裡的全景圖 */
  panoramas(): Promise<{ path: string; size: number }[]>;
  /** 場景裡的燈 */
  lights(): LightInfo[];
  /** 場景裡的光照探針格子 */
  probeGrids(): { id: string; name: string; data: LightProbeGridData }[];
  /** 烘焙一個探針格子：存檔並回傳檔案的路徑 */
  bakeProbes(id: string, onProgress: (done: number, total: number) => void): Promise<string>;
  /** 選取實體 */
  select(id: string): void;
  /** 顯示訊息 */
  status(message: string, kind?: 'info' | 'warn' | 'error'): void;
}

/** 時段的快速按鈕：名稱、幾點、夜裡的星星 */
const TIMES: [string, number][] = [
  ['日出', 6.3],
  ['早上', 8.5],
  ['正午', 12.5],
  ['下午', 15.5],
  ['黃昏', 17.6],
  ['藍調', 18.4],
  ['夜晚', 22.5],
];

const LIGHT_KIND: Record<string, string> = {
  directional: '平行光',
  point: '點光源',
  spot: '聚光燈',
  hemisphere: '半球光',
  ambient: '環境光',
};

const fmtHour = (v: number) => {
  const hh = Math.floor(v) % 24;
  return `${hh}:${String(Math.round((v - Math.floor(v)) * 60) % 60).padStart(2, '0')}`;
};

export class LightingPanel {
  private updaters: ((s: Json) => void)[] = [];
  private signature = '';
  private postfxList: string[] | null = null;
  private panoramaList: { path: string; size: number }[] | null = null;
  private playTimer = 0;
  /** 時間預覽播放時每秒走幾小時 */
  private playSpeed = 2;
  private baking: { id: string; done: number; total: number } | null = null;

  constructor(
    private readonly el: HTMLElement,
    private readonly doc: SceneDoc,
    private readonly hooks: LightingHooks,
  ) {}

  private get settings(): Json {
    return (this.doc.toFile().settings ?? {}) as Json;
  }

  /** 外觀預設檔（場景設定 postfx.src） */
  private presetSrc(s: Json): string {
    const p = s.postfx as Json | undefined;
    return typeof p?.src === 'string' ? p.src : '';
  }

  /** 下面那層：外觀預設檔的光線（沒有時 null；還沒載入時開始載入、好了重畫） */
  private presetEnv(s: Json): Partial<EnvironmentSettings> | null {
    const src = this.presetSrc(s);
    if (!src) return null;
    const file = cachedPostFxPreset(src);
    if (!file) {
      void loadPostFxPreset(src).then(
        () => this.refresh(),
        () => {},
      );
      return null;
    }
    return file.environment ? file.environment : null;
  }

  /** 光線的基準（沒寫在場景裡的欄位用這個） */
  private base(s: Json): EnvironmentSettings {
    const p = this.presetEnv(s);
    return p ? environmentSettings(p) : { ...DEFAULT_ENVIRONMENT };
  }

  /** 真實光影開著嗎（場景寫了，或外觀預設檔有） */
  private envOn(s: Json): boolean {
    const e = s.environment;
    if (e === false || e === null) return false;
    return e !== undefined || this.presetEnv(s) !== null;
  }

  /** 目前的光線（場景的值蓋在基準上） */
  private env(s: Json): EnvironmentSettings {
    const e = s.environment;
    return { ...this.base(s), ...(e && typeof e === 'object' ? (e as Json) : {}) } as EnvironmentSettings;
  }

  /** 改一個欄位：和基準一樣時從場景拿掉 */
  private patch(key: keyof EnvironmentSettings, value: unknown, done: boolean): void {
    this.patchMany({ [key]: value }, done, `settings.environment.${key}`);
  }

  /** 一次改幾個欄位（一個復原步驟） */
  private patchMany(values: Partial<Record<keyof EnvironmentSettings, unknown>>, done: boolean, merge?: string): void {
    const s = this.settings;
    const next = { ...((s.environment && typeof s.environment === 'object' ? s.environment : {}) as Json) };
    const base = this.base(s) as unknown as Json;
    for (const [key, value] of Object.entries(values)) {
      if (value === base[key]) delete next[key];
      else next[key] = value;
    }
    this.doc.commit('修改光線', (d) => setSetting(d, 'environment', next), merge ? { merge } : undefined);
    if (done) this.doc.seal();
  }

  /** 重新顯示（結構變了才重建） */
  refresh(): void {
    this.signature = '';
    this.render();
  }

  render(): void {
    const s = this.settings;
    const env = this.env(s);
    const lights = this.hooks.lights();
    const grids = this.hooks.probeGrids();
    const sig = [
      this.envOn(s),
      env.skyMode,
      env.sunColor === '' ? 'sun-auto' : 'sun',
      env.fogColor === '' ? 'fog-auto' : 'fog',
      this.presetSrc(s),
      Boolean(this.presetEnv(s)),
      s.environment && typeof s.environment === 'object' ? Object.keys(s.environment).length > 0 : false,
      (this.postfxList ?? []).join(),
      (this.panoramaList ?? []).map((p) => p.path).join(),
      lights.map((l) => `${l.id}:${l.kind}`).join(),
      grids.map((g) => `${g.id}:${g.data.file}`).join(),
      this.baking?.id ?? '',
    ].join('|');
    if (sig === this.signature && this.el.querySelector('.lighting')) {
      for (const u of this.updaters) u(s);
      return;
    }
    this.signature = sig;
    this.build(s);
  }

  private section(title: string): [HTMLElement, HTMLElement] {
    const box = h('section', 'comp');
    const head = h('h3');
    head.append(h('span', '', title));
    const body = h('div', 'comp-body');
    box.append(head, body);
    return [box, body];
  }

  private build(s: Json): void {
    this.updaters = [];
    const root = h('div', 'lighting');
    root.append(
      h(
        'div',
        'comp-note',
        '光線模式：調整天空、太陽、霧與燈，存在場景設定（或外觀預設檔）。下面「看法」的選項只在編輯器裡，不會存檔。',
      ),
    );
    root.append(this.viewSection(), this.presetSection(s), this.environmentSection(s));
    root.append(this.shadowSection(s), this.lightsSection(), this.probesSection());
    this.el.replaceChildren(root);
    if (this.postfxList === null)
      void this.hooks.postfxFiles().then(
        (list) => {
          this.postfxList = list;
          this.refresh();
        },
        () => (this.postfxList = []),
      );
  }

  // ───────── 看法（只在編輯器） ─────────

  private viewSection(): HTMLElement {
    const [box, body] = this.section('看法（只在編輯器）');
    const o = this.hooks.overlay;
    const clean = checkField(false, (v) => this.hooks.setCleanView(v), '乾淨的畫面（不畫格線、圖示、選取框）');
    clean.el.dataset.test = 'clean';
    const heat = checkField(
      o.heatmap,
      (v) => {
        o.heatmap = v;
        legend.hidden = !v;
      },
      '亮度熱圖',
    );
    heat.el.dataset.test = 'heatmap';
    const legend = h('div', 'heat-legend');
    legend.hidden = !o.heatmap;
    for (const [color, label] of [
      ['#0a1a8c', '太暗'],
      ['#2dd94d', '剛好'],
      ['#ffe11a', '偏亮'],
      ['#ff4d14', '快過曝'],
      ['#ff1aff', '過曝'],
    ]) {
      const chip = h('span', 'heat-chip', label);
      chip.style.setProperty('--c', color);
      legend.append(chip);
    }
    const ranges = checkField(o.showRanges, (v) => (o.showRanges = v), '點光源、聚光燈的照射範圍');
    const shadows = checkField(o.showShadows, (v) => (o.showShadows = v), '陰影範圍（投射陰影的平行光、太陽）');
    body.append(clean.el, heat.el, legend, ranges.el, shadows.el);
    // 時間預覽：拖曳看一天的變化，不改場景；播放時自動走
    const hour = numberField(
      o.previewHour ?? this.env(this.settings).hour,
      (v) => {
        o.previewHour = ((v % 24) + 24) % 24;
        label.textContent = fmtHour(o.previewHour);
      },
      { step: 0.25, min: 0, max: 24 },
    );
    const label = h('span', 'f-unit', o.previewHour === null ? '（場景的時間）' : fmtHour(o.previewHour));
    const play = h('button', 'small-btn', '▶');
    play.title = '播放：時間自動往前走（每秒 2 小時）';
    play.dataset.test = 'play-time';
    play.addEventListener('click', () => {
      if (this.playTimer) {
        clearInterval(this.playTimer);
        this.playTimer = 0;
        play.textContent = '▶';
        return;
      }
      play.textContent = '❚❚';
      let last = performance.now();
      this.playTimer = window.setInterval(() => {
        const now = performance.now();
        const next = ((o.previewHour ?? this.env(this.settings).hour) + ((now - last) / 1000) * this.playSpeed) % 24;
        last = now;
        o.previewHour = next;
        hour.set(Math.round(next * 100) / 100);
        label.textContent = fmtHour(next);
      }, 50);
    });
    const apply = h('button', 'small-btn', '用這個時間');
    apply.title = '把預覽的時間寫進場景的光線';
    apply.addEventListener('click', () => {
      if (o.previewHour === null) return;
      this.patch('hour', Math.round(o.previewHour * 100) / 100, true);
      this.stopPreview();
    });
    const reset = h('button', 'small-btn', '回到場景的時間');
    reset.addEventListener('click', () => this.stopPreview());
    const wrap = h('div', 'f-inline');
    wrap.append(hour.el, label, play);
    body.append(row('預覽時間', wrap, '只改畫面（不存檔）：看這個場景一天裡的光影'));
    const btns = h('div', 'f-inline');
    btns.append(apply, reset);
    body.append(btns);
    this.updaters.push(() => {
      if (o.previewHour === null) hour.set(this.env(this.settings).hour);
    });
    return box;
  }

  /** 停止時間預覽（回到場景的時間） */
  stopPreview(): void {
    if (this.playTimer) clearInterval(this.playTimer);
    this.playTimer = 0;
    this.hooks.overlay.previewHour = null;
    this.refresh();
  }

  // ───────── 外觀預設檔 ─────────

  private presetSection(s: Json): HTMLElement {
    const [box, body] = this.section('外觀預設檔（後製＋光線）');
    const src = this.presetSrc(s);
    const options: [string, string][] = [['', '（不用預設檔）']];
    for (const url of this.postfxList ?? []) options.push([url, url.replace(/^postfx\//, '')]);
    if (src && !options.some(([v]) => v === src)) options.push([src, src]);
    const pick = selectField(src, options, (v) => {
      const next = structuredClone((this.settings.postfx ?? {}) as Json);
      if (v) next.src = v;
      else delete next.src;
      this.doc.commit('換外觀預設檔', (d) => setSetting(d, 'postfx', Object.keys(next).length || v ? next : undefined));
      this.doc.seal();
    });
    pick.el.dataset.test = 'look-preset';
    const edit = h('button', 'small-btn', src ? '編輯後製' : '新增…');
    edit.addEventListener('click', () => this.hooks.openPostfx(src || null));
    const wrap = h('div', 'f-inline');
    pick.el.style.flex = '1';
    wrap.append(pick.el, edit);
    body.append(row('預設檔', wrap, '場景設定 <postfx src>：後製與光線（environment）一起換的「外觀」'));
    const presetEnv = this.presetEnv(s);
    const noteText = (x: Json) => {
      const overrides =
        x.environment && typeof x.environment === 'object' ? Object.keys(x.environment as Json) : ([] as string[]);
      return !src
        ? '沒用預設檔：光線完全寫在這個場景裡。'
        : presetEnv
          ? `預設檔帶了光線；這個場景${overrides.length ? `覆寫了 ${overrides.length} 個欄位（${overrides.join('、')}）` : '沒有覆寫'}。`
          : '預設檔沒有光線（只有後製）：光線寫在這個場景裡；可以「存進預設檔」讓其他場景共用。';
    };
    const note = h('div', 'comp-note', noteText(s));
    // 只改了值（結構沒變）時面板不重建：覆寫的欄位要跟著更新
    this.updaters.push((x) => (note.textContent = noteText(x)));
    body.append(note);
    if (src) {
      const save = h('button', 'small-btn', presetEnv ? '把目前的光線存進預設檔' : '把光線存進預設檔');
      save.dataset.test = 'save-look';
      save.title = '寫進預設檔的 environment（其他用這個預設檔的場景也會變），並清掉這個場景的覆寫';
      save.disabled = !this.envOn(s);
      save.addEventListener('click', () => void this.saveToPreset(src));
      const clear = h('button', 'small-btn', '清掉場景的光線覆寫');
      // （有沒有覆寫在面板的結構裡：從沒有變成有時面板會重建）
      const overridden = !!s.environment && typeof s.environment === 'object' && Object.keys(s.environment).length > 0;
      clear.disabled = !overridden || !presetEnv;
      clear.addEventListener('click', () => {
        this.doc.commit('清掉光線覆寫', (d) => setSetting(d, 'environment', undefined));
        this.doc.seal();
      });
      const btns = h('div', 'f-inline');
      btns.append(save, clear);
      body.append(btns);
    }
    return box;
  }

  private async saveToPreset(src: string): Promise<void> {
    const s = this.settings;
    try {
      const file = await this.hooks.readPreset(src);
      const env = this.env(s);
      file.environment = environmentDiff(env);
      await this.hooks.savePreset(src, file);
      this.doc.commit('光線存進預設檔', (d) => setSetting(d, 'environment', undefined));
      this.doc.seal();
      this.hooks.status(`已把光線存進 ${src}（其他用這個預設檔的場景也會跟著變）`);
    } catch (error) {
      this.hooks.status(`存不了預設檔：${(error as Error).message}`, 'error');
    }
  }

  // ───────── 真實光影 ─────────

  private environmentSection(s: Json): HTMLElement {
    const [box, body] = this.section('真實光影');
    const on = this.envOn(s);
    const fromPreset = this.presetEnv(s) !== null;
    const toggle = checkField(
      on,
      (v) => {
        this.doc.commit('真實光影', (d) => setSetting(d, 'environment', v ? {} : undefined));
        this.doc.seal();
      },
      '開啟（天空、天空光、太陽陰影、色調映射）',
    );
    toggle.el.dataset.test = 'env-on';
    if (fromPreset) (toggle.el.querySelector('input') as HTMLInputElement).disabled = true;
    body.append(toggle.el);
    if (fromPreset) body.append(h('div', 'comp-note', '光線來自外觀預設檔；這裡改的值會覆寫預設檔（存在這個場景）。'));
    if (!on) return box;
    const cur = (x: Json) => this.env(x) as unknown as Json;
    const num = (key: keyof EnvironmentSettings, label: string, step: number, min: number, max: number, hint = '') => {
      const f = numberField(Number(cur(s)[key]), (v, done) => this.patch(key, v, done), { step, min, max });
      f.el.dataset.test = `env-${key}`;
      this.updaters.push((x) => f.set(Number(cur(x)[key])));
      return row(label, f.el, hint);
    };
    const bool = (key: keyof EnvironmentSettings, label: string) => {
      const f = checkField(Boolean(cur(s)[key]), (v) => this.patch(key, v, true), label);
      this.updaters.push((x) => f.set(Boolean(cur(x)[key])));
      return f.el;
    };
    const color = (key: keyof EnvironmentSettings, label: string) => {
      const f = colorField(String(cur(s)[key]), (v, done) => this.patch(key, v, done));
      this.updaters.push((x) => f.set(String(cur(x)[key])));
      return row(label, f.el);
    };
    /** 可以是「自動」的顏色（sunColor、fogColor） */
    const autoColor = (key: 'sunColor' | 'fogColor', label: string, fallback: string) => {
      const value = String(cur(s)[key]);
      const wrap = h('div', 'f-inline');
      const auto = checkField(value === '', (v) => this.patch(key, v ? '' : fallback, true), '自動');
      wrap.append(auto.el);
      if (value !== '') {
        const f = colorField(value, (v, done) => this.patch(key, v, done));
        this.updaters.push((x) => f.set(String(cur(x)[key])));
        wrap.append(f.el);
      }
      return row(label, wrap);
    };
    // 時段
    const times = h('div', 'time-chips');
    for (const [name, hour] of TIMES) {
      const b = h('button', 'small-btn', name);
      b.title = `${fmtHour(hour)}`;
      b.dataset.test = `time-${name}`;
      b.addEventListener('click', () => {
        this.hooks.overlay.previewHour = null;
        // 夜晚：還沒設定夜裡的光時順便加上星星、夜間環境光（不然畫面全黑）
        const e = this.env(this.settings);
        const night = sunDirection(hour, e.azimuth).elevation < -6;
        if (night && e.stars === 0 && e.nightAmbient === 0) this.patchMany({ hour, stars: 1, nightAmbient: 0.3 }, true);
        else this.patch('hour', hour, true);
      });
      times.append(b);
    }
    body.append(row('時段', times));
    body.append(num('hour', '時間（點）', 0.25, 0, 24, '6 點日出、12 點最高、18 點日落'));
    body.append(num('azimuth', '方位（度）', 5, -360, 360, '轉動太陽的路徑（日出的方向）'));

    body.append(h('div', 'settings-sub', '天空'));
    const mode = selectField(
      cur(s).skyMode as EnvironmentSettings['skyMode'],
      [
        ['physical', '物理天空（大氣散射、雲）'],
        ['hdr', '全景圖（HDR）'],
        ['gradient', '三色漸層'],
      ],
      (v) => this.patch('skyMode', v, true),
    );
    mode.el.dataset.test = 'env-skyMode';
    body.append(row('種類', mode.el));
    const env = this.env(s);
    if (env.skyMode === 'physical') {
      body.append(num('clouds', '雲量', 0.05, 0, 1), num('haze', '混濁', 0.5, 1, 20));
    } else if (env.skyMode === 'hdr') {
      const list = this.panoramaList;
      const options: [string, string][] = [['', list ? '（選一張全景圖）' : '（讀取中…）']];
      for (const p of list ?? []) options.push([p.path, `${p.path}（${(p.size / 1048576).toFixed(1)} MB）`]);
      if (env.hdr && !options.some(([v]) => v === env.hdr)) options.push([env.hdr, env.hdr]);
      const pick = selectField(env.hdr, options, (v) => this.patch('hdr', v, true));
      pick.el.dataset.test = 'env-hdr';
      body.append(
        row('全景圖', pick.el, 'public 裡的 .hdr（或檔名有 sky／hdri 的圖片）；建議 2K，手機上 4K 的 .hdr 很大'),
      );
      if (list === null)
        void this.hooks.panoramas().then(
          (l) => {
            this.panoramaList = l;
            this.refresh();
          },
          () => (this.panoramaList = []),
        );
      body.append(
        num('hdrRotation', '轉動（度）', 5, -360, 360, '讓全景圖裡的太陽對上方位'),
        num('hdrBlur', '背景模糊', 0.05, 0, 1),
        num('hdrIntensity', '背景亮度', 0.05, 0, 10),
      );
    } else {
      body.append(color('skyTop', '頭頂'), color('skyHorizon', '地平線'), color('skyBottom', '地面以下'));
    }
    body.append(bool('sky', '畫天空（關掉時背景照舊，只用天空的光）'));

    body.append(h('div', 'settings-sub', '太陽與月亮'));
    body.append(num('sun', '太陽亮度', 0.1, 0, 50), autoColor('sunColor', '太陽顏色', '#fff2e0'));
    body.append(num('moon', '月光亮度', 0.05, 0, 50), color('moonColor', '月光顏色'));
    body.append(num('stars', '星星', 0.1, 0, 10, '太陽下山後才看得到（物理、漸層天空）'));
    body.append(num('nightAmbient', '夜間環境光', 0.05, 0, 10, '夜裡最少的光（月光色），不會全黑'));

    body.append(h('div', 'settings-sub', '天空光、霧、曝光'));
    body.append(num('ambient', '天空光', 0.05, 0, 10), num('fog', '霧的濃度', 0.001, 0, 1));
    body.append(autoColor('fogColor', '霧的顏色', '#c8d4e0'));
    body.append(num('exposure', '曝光', 0.05, 0, 10));
    const tone = selectField(
      cur(s).toneMapping as EnvironmentSettings['toneMapping'],
      [
        ['aces', 'ACES（電影感）'],
        ['agx', 'AgX（亮部不偏色）'],
        ['neutral', 'Neutral（接近原色）'],
        ['none', '不映射'],
      ],
      (v) => this.patch('toneMapping', v, true),
    );
    this.updaters.push((x) => tone.set(cur(x).toneMapping as EnvironmentSettings['toneMapping']));
    body.append(row('色調映射', tone.el));
    body.append(bool('replaceLights', '取代場景的平行光、半球光、環境光'));

    body.append(h('div', 'settings-sub', '太陽的陰影'));
    body.append(bool('shadows', '投射陰影'));
    body.append(num('shadowArea', '範圍（公尺）', 10, 1, 10000, '跟著攝影機；越小越清楚'));
    const size = selectField(
      String(cur(s).shadowMapSize),
      ['512', '1024', '2048', '4096', '8192'].map((v) => [v, v] as [string, string]),
      (v) => this.patch('shadowMapSize', Number(v), true),
    );
    this.updaters.push((x) => size.set(String(cur(x).shadowMapSize)));
    body.append(row('解析度', size.el, '也受「陰影品質」的上限限制'));
    return box;
  }

  // ───────── 陰影品質 ─────────

  private shadowSection(s: Json): HTMLElement {
    const [box, body] = this.section('陰影品質');
    const cur = (x: Json) => String(((x.lighting as Json | undefined)?.quality ?? 'high') as ShadowQuality);
    const labels: Record<ShadowQuality, string> = {
      off: '關（沒有陰影）',
      low: '低（最大 1024，點光源不投射）',
      medium: '中（最大 2048）',
      high: '高（最大 4096，預設）',
      ultra: '極高（最大 8192）',
    };
    const f = selectField(
      cur(s) as ShadowQuality,
      SHADOW_QUALITIES.map((q) => [q, labels[q]] as [ShadowQuality, string]),
      (v) => {
        this.doc.commit('陰影品質', (d) => setSetting(d, 'lighting', v === 'high' ? undefined : { quality: v }));
        this.doc.seal();
      },
    );
    f.el.dataset.test = 'shadow-quality';
    this.updaters.push((x) => f.set(cur(x) as ShadowQuality));
    body.append(row('品質', f.el, '場景設定 <lighting quality>；遊戲也可以用 render.shadowQuality 依裝置調整'));
    return box;
  }

  // ───────── 場景的燈 ─────────

  private lightsSection(): HTMLElement {
    const [box, body] = this.section('場景的燈');
    const o = this.hooks.overlay;
    const lights = this.hooks.lights();
    const env = this.envOn(this.settings) ? this.env(this.settings) : null;
    if (!lights.length) body.append(h('div', 'comp-note', '場景裡沒有燈（從左邊的「＋」加入）。'));
    const off = checkField(
      o.lightsOff,
      (v) => {
        o.lightsOff = v;
        if (v) o.solo = null;
        this.refresh();
      },
      '關掉所有的燈（只看天空光與太陽）',
    );
    off.el.dataset.test = 'lights-off';
    if (lights.length) body.append(off.el);
    for (const l of lights) {
      const line = h('div', 'light-row');
      line.dataset.test = `light-${l.id}`;
      const name = h('button', 'light-name', l.name || l.id);
      name.title = '選取這盞燈';
      name.addEventListener('click', () => this.hooks.select(l.id));
      const kind = h('span', 'light-kind', LIGHT_KIND[l.kind] ?? l.kind);
      line.append(name, kind);
      const replaced =
        env?.replaceLights && (l.kind === 'directional' || l.kind === 'hemisphere' || l.kind === 'ambient');
      if (replaced) {
        const tag = h('span', 'light-tag', '被真實光影取代');
        tag.title = '真實光影開著、而且「取代場景的平行光、半球光、環境光」打勾時，這盞燈不發光';
        line.append(tag);
      }
      if (l.castShadow) line.append(h('span', 'light-tag shadow', '陰影'));
      const editable = !l.id.includes('/');
      const intensity = numberField(l.intensity, (v, done) => this.setLight(l.id, { intensity: v }, done), {
        step: 0.05,
        min: 0,
      });
      const color = colorField(l.color, (v, done) => this.setLight(l.id, { color: v }, done));
      if (!editable) {
        intensity.el.title = '預製物件裡的燈：到預製物件裡改';
        for (const input of intensity.el.querySelectorAll('input')) input.disabled = true;
      }
      const solo = h('button', `small-btn${o.solo === l.id ? ' on' : ''}`, '只看');
      solo.title = '只看這盞燈（其他燈暫時不發光；不會存檔）';
      solo.addEventListener('click', () => {
        o.solo = o.solo === l.id ? null : l.id;
        if (o.solo) o.lightsOff = false;
        this.refresh();
      });
      const controls = h('div', 'f-inline');
      controls.append(intensity.el, color.el, solo);
      body.append(line, controls);
    }
    return box;
  }

  /** 改燈的欄位（場景檔裡的 Light 元件） */
  private setLight(id: string, patch: Json, done: boolean): void {
    if (id.includes('/')) return;
    this.doc.commit(
      '修改燈光',
      (d) => {
        const e = entityIn(d, id);
        const cur = (e.components?.Light ?? {}) as Json;
        setComponent(d, id, 'Light', { ...cur, ...patch });
      },
      { merge: `light.${id}.${Object.keys(patch).join()}` },
    );
    if (done) this.doc.seal();
  }

  // ───────── 光照探針 ─────────

  private probesSection(): HTMLElement {
    const [box, body] = this.section('光照探針');
    const grids = this.hooks.probeGrids();
    body.append(
      h(
        'div',
        'comp-note',
        grids.length
          ? '烘焙：在每個探針的位置拍一張六面的環境圖，存成 public/probes 裡的 .probes.json。改了燈或場景後要重新烘焙。'
          : '洞穴、室內不想被天空照亮時：加一個物件、加上「光照探針格子」元件，調整範圍後回到這裡烘焙。',
      ),
    );
    for (const g of grids) {
      const line = h('div', 'light-row');
      const name = h('button', 'light-name', g.name || g.id);
      name.addEventListener('click', () => this.hooks.select(g.id));
      const n = g.data.counts.x * g.data.counts.y * g.data.counts.z;
      line.append(name, h('span', 'light-kind', `${n} 個探針`));
      line.append(h('span', 'light-tag', g.data.file || '還沒烘焙'));
      const bake = h(
        'button',
        'small-btn',
        this.baking?.id === g.id ? `烘焙中 ${this.baking.done}／${this.baking.total}` : '烘焙',
      );
      bake.dataset.test = `bake-${g.id}`;
      bake.disabled = this.baking !== null;
      bake.addEventListener('click', () => void this.bake(g.id, bake));
      body.append(line, bake);
    }
    return box;
  }

  private async bake(id: string, button: HTMLButtonElement): Promise<void> {
    this.baking = { id, done: 0, total: 0 };
    try {
      const path = await this.hooks.bakeProbes(id, (done, total) => {
        if (this.baking) Object.assign(this.baking, { done, total });
        button.textContent = `烘焙中 ${done}／${total}`;
      });
      this.hooks.status(`探針烘焙好了：${path}`);
    } catch (error) {
      this.hooks.status(`烘焙失敗：${(error as Error).message}`, 'error');
    } finally {
      this.baking = null;
      this.refresh();
    }
  }

  /** 外觀預設檔新增、刪除、修改了 */
  postfxFilesChanged(): void {
    this.postfxList = null;
    this.refresh();
  }

  /** 離開光線模式 */
  close(): void {
    if (this.playTimer) clearInterval(this.playTimer);
    this.playTimer = 0;
  }
}
