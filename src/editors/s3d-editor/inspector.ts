/**
 * 屬性面板：顯示選取實體的名稱與元件，修改透過 SceneDoc.commit（可以復原）。
 *
 * 資料變動時：元件組成沒變就只更新欄位的值（不重建，輸入中的欄位不會被打斷）；
 * 組成變了（加減元件、切換 JSON 編輯、網格換形狀）才重建。
 */
import type { PhysicsMaterial } from '../../physics/physicsSettings';
import type { SceneCodecs, SceneFileEntity } from '../../scene';
import type { BTFile } from '../../ai';
import type { SceneDoc } from './doc';
import type { ScriptInfo } from './files';
import { overriddenOf, revertOverride, splitInnerId, writeComponent, writeName } from './prefabs';
import {
  check3Field,
  checkField,
  durationField,
  rangeField,
  colorField,
  h,
  jsonField,
  numberField,
  row,
  selectField,
  textField,
  vec3Field,
  type Field,
} from './fields';
import type { MaterialTarget } from './materialPanel';
import { materialFileOf, meshFields, ownParamsOf } from './mesh';
import {
  NEW_COMPONENT,
  componentLabel,
  defaultOf,
  schemaOf,
  toFileValue,
  withDefaults,
  type ComponentSchema,
  type FieldDef,
  type SuggestKind,
} from './schemas';

type Json = Record<string, unknown>;

/** 屬性面板顯示的動畫狀態機執行狀態 */
export interface AnimStateView {
  state: string | null;
  /** 檔案載入好了 */
  loaded: boolean;
  inputs: { name: string; type: string; value: unknown }[];
  /** 圖層的狀態與權重 */
  layers: { name: string; state: string | null; weight: number }[];
}

/** 屬性面板需要編輯器提供的東西 */
export interface InspectorHooks {
  /** 實體目前的內容（預製物件內部的實體是展開後、套用覆蓋後的內容） */
  entity(id: string): SceneFileEntity | undefined;
  /** 沒有選取時顯示的內容（場景設定） */
  renderEmpty(el: HTMLElement): void;
  /** 元件存讀規則（「加入元件」列出所有已登記的元件） */
  codecs(): SceneCodecs;
  /** 文字欄位的建議清單：models（模型網址）、sounds（音效網址）、clips（這個實體模型裡的動畫片段） */
  suggest(kind: SuggestKind, id: string): readonly string[];
  /** 預製物件實例的按鈕 */
  openPrefab(path: string): void;
  unpackPrefab(id: string): void;
  /** 存成預製物件 */
  makePrefab(id: string): void;
  /** 碰撞體「符合網格大小」 */
  fitCollider(id: string): void;
  /** 專案裡的腳本（「加入腳本」的選單；還沒讀到時是空陣列） */
  scripts(): readonly ScriptInfo[];
  /** 專案裡的節點圖檔網址（網格材質選「節點圖」用） */
  shaderGraphs(): readonly string[];
  /** 在著色器編輯器打開節點圖檔（空字串：打開編輯器、新增一個） */
  openShader(url: string): void;
  /** 專案裡的材質檔網址（網格材質選「材質檔」用） */
  materialFiles(): readonly string[];
  /** 在材質編輯器打開材質檔（空字串：打開編輯器、新增一個） */
  openMaterial(url: string): void;
  /** 一般材質存成材質檔（問檔名），回傳網址；取消時 null */
  saveMaterialAs(material: unknown): Promise<string | null>;
  /** 模型裡的材質名稱（畫面上的物件；模型還沒載入時是空陣列） */
  modelMaterials(id: string): readonly string[];
  /** 在浮動的材質面板編輯材質檔（target：從哪個物件的哪個材質打開） */
  editMaterialFile(url: string, target: MaterialTarget): void;
  /** 在浮動的材質面板編輯物件自己的材質 */
  editInlineMaterial(target: MaterialTarget): void;
  /** 這個材質描述能不能在材質面板編輯（standard、physical、顏色） */
  canEditInline(material: unknown): boolean;
  /** 讀行為樹檔案（AI 大腦的黑板欄位用；讀不到時是 null） */
  behaviorFile(src: string): Promise<BTFile | null>;
  /** 用行為樹編輯器打開行為樹檔案 */
  openBehavior(src: string): void;
  /** 用動畫編輯器打開動畫狀態機檔案（空字串：新增），把這個實體的模型帶過去預覽 */
  openAnim(src: string, id: string): void;
  /** 動畫狀態機目前的狀態與輸入的值（畫面上的物件；沒有時是 null） */
  animState(id: string): AnimStateView | null;
  /** 用地形編輯器打開地形檔案（空字串：新增） */
  openTerrain(src: string): void;
  /** 地形的載入狀態（畫面上的物件；沒有時是 null） */
  terrainState(id: string): { status: string; error: string | null } | null;
  /** 用物理編輯器打開（層、布娃娃） */
  openPhysics(target: { layer?: string; ragdoll?: string; model?: string }): void;
  /** 在浮動面板編輯物件的碰撞體用的物理材質（沒有指定時：挑一份或新增） */
  editPhysicsMaterial(id: string): void;
  /** 物理材質的內容（碰撞體選了材質時顯示數值；沒有時 null） */
  physicsMaterial(name: string): PhysicsMaterial | null;
  /** 物理設定有沒有這個碰撞層（沒有設定檔時 null） */
  hasPhysicsLayer(name: string): boolean | null;
  /** 開始（傳函式）或結束（null）在畫面上點選一個物件 */
  pickEntity(onPick: ((id: string) => void) | null): void;
  /** 開始（傳函式）或結束（null）在畫面上點選位置 */
  pickPoints(onPoint: ((point: number[]) => void) | null): void;
  /** 畫面上的位置標記（AI 大腦的巡邏點等） */
  setMarkers(groups: readonly { color: string; points: readonly number[][]; loop?: boolean }[]): void;
}

/** 黑板位置標記的顏色（和行為樹編輯器一樣，依欄位順序） */
const MARKER_COLORS = ['#ffd166', '#8ecae6', '#f4a261', '#c39bd3', '#90be6d', '#ff6b9a'];
const isVec3 = (v: unknown): v is number[] =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number');

interface Section {
  name: string;
  /** 用新資料更新欄位；回傳 false 代表要重建 */
  update(data: unknown): boolean;
}

export class Inspector {
  private id: string | null = null;
  private signature = '';
  private sections: Section[] = [];
  private nameField: Field<string> | null = null;
  /** 切換成 JSON 編輯的元件（實體 id:元件名稱） */
  private readonly rawMode = new Set<string>();

  constructor(
    private readonly el: HTMLElement,
    private readonly doc: SceneDoc,
    private readonly hooks: InspectorHooks,
  ) {}

  /** 選了多個時的 id（顯示摘要） */
  private many: string[] = [];

  /** 顯示選取的實體：沒有選取時顯示場景設定，多個時顯示摘要，一個時顯示它的屬性 */
  show(ids: readonly string[]): void {
    const id = ids.length === 1 ? ids[0] : null;
    if (id !== this.id || ids.length !== this.many.length) this.signature = '';
    this.id = id;
    this.many = ids.length > 1 ? [...ids] : [];
    this.refresh();
  }

  /** 資料變動後更新 */
  refresh(): void {
    if (this.many.length) return this.showMany();
    const entity = this.id !== null ? this.hooks.entity(this.id) : undefined;
    if (!entity) {
      this.id = null;
      this.signature = '';
      this.sections = [];
      this.clearBrainTools();
      this.hooks.renderEmpty(this.el);
      return;
    }
    const sig = this.signatureOf(entity);
    if (sig === this.signature && this.updateValues(entity)) return;
    this.build(entity);
  }

  /** 整個重建（例如 AI 大腦用的行為樹檔案存檔了：黑板欄位可能變了） */
  rebuild(): void {
    this.signature = '';
    this.refresh();
  }

  /** 拖曳控制器時即時顯示 Transform（還沒 commit） */
  live(component: string, data: unknown): void {
    this.sections.find((s) => s.name === component)?.update(data);
  }

  /** 選了多個：列出名稱與共同的操作說明 */
  private showMany(): void {
    this.clearBrainTools();
    this.sections = [];
    this.signature = '';
    const list = h('div', 'insp-many');
    list.append(h('div', 'insp-many-title', `已選取 ${this.many.length} 個物件`));
    for (const id of this.many) {
      const e = this.hooks.entity(id);
      list.append(h('div', 'insp-many-row', `${e?.name || '（沒有名稱）'}　${id}`));
    }
    list.append(
      h(
        'div',
        'comp-note',
        '可以一起移動／旋轉／縮放（控制器在最後選的物件上）、複製（Cmd/Ctrl+D）、刪除（Delete）。要改屬性請只選一個。',
      ),
    );
    this.el.replaceChildren(list);
  }

  private signatureOf(e: SceneFileEntity): string {
    const ov = overriddenOf(this.doc.toFile(), e.id);
    return [
      e.id,
      [...ov.components].join(','),
      ...Object.keys(e.components ?? {}).map((n) => `${n}${this.rawMode.has(`${e.id}:${n}`) ? '*' : ''}`),
    ].join('|');
  }

  private updateValues(e: SceneFileEntity): boolean {
    this.nameField?.set(e.name ?? '');
    for (const s of this.sections) if (!s.update(e.components?.[s.name])) return false;
    return true;
  }

  /** 停止點選位置、清掉位置標記（換選取的物件時） */
  private clearBrainTools(): void {
    this.hooks.pickPoints(null);
    this.hooks.pickEntity(null);
    this.hooks.setMarkers([]);
  }

  private build(e: SceneFileEntity): void {
    this.clearBrainTools();
    const id = e.id;
    this.signature = this.signatureOf(e);
    this.sections = [];
    const parts: HTMLElement[] = [];

    // 名稱與 id
    const head = h('div', 'insp-head');
    this.nameField = textField(
      e.name ?? '',
      (v) => this.doc.commit('改名', (d) => writeName(d, id, v)),
      '（沒有名稱）',
    );
    const [instanceId, inner] = splitInnerId(id);
    head.append(
      row('名稱', this.nameField.el),
      row('id', h('code', 'insp-id', id), '場景檔裡的編號（程式用 spawned.entities.get(id) 取得）'),
    );
    const action = (label: string, title: string, fn: () => void) => {
      const b = h('button', 'small-btn', label);
      b.title = title;
      b.addEventListener('click', fn);
      return b;
    };
    if (inner !== null) {
      // 預製物件內部的實體：改的東西記在實例上
      const instance = this.doc.get(instanceId);
      const box = h('div', 'insp-prefab');
      box.append(
        h('span', 'insp-prefab-icon', '📦'),
        h('code', 'insp-prefab-path', `${instance?.name || instanceId} 裡的 ${inner}`),
      );
      const ov = overriddenOf(this.doc.toFile(), id);
      if (ov.name || ov.components.size)
        box.append(
          action('全部還原', '清掉這個物件所有的覆蓋，回到預製物件裡的樣子', () =>
            this.doc.commit('還原覆蓋', (d) => revertOverride(d, id)),
          ),
        );
      head.append(
        box,
        h('div', 'comp-note', '這是預製物件裡的物件：改的屬性只影響這個實例（標 ● 的是改過的，↺ 還原）。'),
      );
    } else if (e.prefab) {
      const path = e.prefab;
      const box = h('div', 'insp-prefab');
      box.append(
        h('span', 'insp-prefab-icon', '📦'),
        h('code', 'insp-prefab-path', path),
        action('開啟', '編輯這個預製物件（改了之後，所有用到它的地方都會跟著變）', () => this.hooks.openPrefab(path)),
        ...procgenLink(path, action),
        action('解除連結', '換成預製物件的內容，變成一般的物件（之後改預製物件不會影響這裡）', () =>
          this.hooks.unpackPrefab(id),
        ),
      );
      head.append(box, h('div', 'comp-note', '下面的元件會覆蓋預製物件根節點的同名元件（通常只有位置）'));
    } else {
      const actions = h('div', 'insp-actions');
      actions.append(
        action('存成預製物件', '把這個物件（連同子物件）存成預製物件，可以重複放置', () => this.hooks.makePrefab(id)),
      );
      head.append(actions);
    }
    parts.push(head);

    for (const [name, data] of Object.entries(e.components ?? {})) parts.push(this.section(id, name, data));

    // 加入元件
    const present = new Set(Object.keys(e.components ?? {}));
    const available = this.hooks
      .codecs()
      .all()
      .map((c) => c.type.name)
      .filter((n) => !present.has(n));
    if (available.length) {
      const add = h('select', 'insp-add');
      add.add(new Option('＋ 加入元件…', ''));
      for (const n of available) add.add(new Option(`${componentLabel(n)}（${n}）`, n));
      add.addEventListener('change', () => {
        const n = add.value;
        if (n) this.doc.commit(`加入${componentLabel(n)}`, (d) => writeComponent(d, id, n, NEW_COMPONENT[n] ?? {}));
      });
      parts.push(add);
    }
    this.el.replaceChildren(...parts);
  }

  /** 一個元件的區塊 */
  private section(id: string, name: string, data: unknown): HTMLElement {
    const box = h('section', 'comp');
    const title = h('h3');
    title.append(h('span', '', componentLabel(name)), h('span', 'comp-name', name));
    const rawKey = `${id}:${name}`;
    const raw = h('button', 'icon-btn', '{ }');
    raw.title = this.rawMode.has(rawKey) ? '改回欄位編輯' : '用 JSON 編輯';
    raw.classList.toggle('on', this.rawMode.has(rawKey));
    raw.addEventListener('click', () => {
      if (this.rawMode.has(rawKey)) this.rawMode.delete(rawKey);
      else this.rawMode.add(rawKey);
      this.refresh();
    });
    const remove = h('button', 'icon-btn', '✕');
    remove.title = '移除這個元件';
    remove.addEventListener('click', () =>
      this.doc.commit(`移除${componentLabel(name)}`, (d) => writeComponent(d, id, name, undefined)),
    );
    // 預製物件內部的實體：改過的元件可以還原
    if (id.includes('/') && overriddenOf(this.doc.toFile(), id).components.has(name)) {
      title.classList.add('overridden');
      const revert = h('button', 'icon-btn', '↺');
      revert.title = '還原成預製物件裡的樣子';
      revert.addEventListener('click', () =>
        this.doc.commit(`還原${componentLabel(name)}`, (d) => revertOverride(d, id, name)),
      );
      title.append(revert);
    }
    if (name === 'Collider') {
      const fit = h('button', 'icon-btn', '⤢');
      fit.title = '符合網格大小：依這個物件的網格或模型設定碰撞體的大小與位移';
      fit.addEventListener('click', () => this.hooks.fitCollider(id));
      title.append(fit);
    }
    title.append(raw, remove);
    box.append(title);
    const body = h('div', 'comp-body');
    box.append(body);

    /** 修改元件資料；同一個欄位的連續修改合併成一步 */
    const change = (next: unknown, done: boolean, key: string) => {
      this.doc.commit(`修改${componentLabel(name)}`, (d) => writeComponent(d, id, name, next), {
        merge: `${id}.${name}.${key}`,
      });
      if (done) this.doc.seal();
    };

    const json = (): Section => {
      const f = jsonField(data ?? {}, (v) => change(v, true, 'json'));
      body.append(f.el);
      return {
        name,
        update: (d) => {
          f.set(d ?? {});
          return true;
        },
      };
    };

    const schema = schemaOf(name);
    let section: Section;
    if (this.rawMode.has(rawKey)) section = json();
    else if (name === 'ScriptList') section = this.scriptSection(body, (data ?? {}) as Record<string, Json>, change);
    else if (name === 'MeshRenderer') {
      const mesh = meshFields((data ?? {}) as Json, change, {
        shaderGraphs: () => this.hooks.shaderGraphs(),
        openShader: (url) => this.hooks.openShader(url),
        materialFiles: () => this.hooks.materialFiles(),
        openMaterial: (url) => this.hooks.openMaterial(url),
        saveMaterialAs: (m) => this.hooks.saveMaterialAs(m),
        editMaterialFile: (url) => this.hooks.editMaterialFile(url, { id, component: 'MeshRenderer' }),
        editInlineMaterial: () => this.hooks.editInlineMaterial({ id, component: 'MeshRenderer' }),
        canEditInline: (m) => this.hooks.canEditInline(m),
      });
      if (mesh) {
        body.append(mesh.el);
        section = { name, update: (d) => mesh.update((d ?? {}) as Json) };
      } else {
        body.append(h('div', 'comp-note', '這個網格的寫法不是一般的形狀／材質，用 JSON 編輯'));
        section = json();
      }
    } else if (schema) {
      section = this.schemaSection(id, body, schema, data, change);
      if (name === 'Brain') section = this.brainSection(id, body, data, change, section);
      if (name === 'AnimationStateMachine') section = this.animSection(id, body, data, section);
      if (name === 'Terrain') section = this.terrainSection(id, body, data, section);
      if (name === 'Collider') section = this.colliderSection(id, body, data, section);
      if (name === 'Joint') section = this.jointSection(id, body, data, change, section);
      if (name === 'Ragdoll') section = this.ragdollSection(id, body, data, section);
      if (name === 'Model') section = this.modelSection(id, body, data, change, section);
    } else section = json();
    this.sections.push(section);
    return box;
  }

  /**
   * 腳本（ScriptList）：每個腳本一塊，參數依專案原始碼找到的預設值決定欄位（數字、文字、勾選）；
   * 只存和預設值不同的參數。下面的選單加入其他腳本。
   */
  private scriptSection(
    body: HTMLElement,
    data: Record<string, Json>,
    change: (next: unknown, done: boolean, key: string) => void,
  ): Section {
    const infos = this.hooks.scripts();
    const known = new Map(infos.map((s) => [s.name, s]));
    const names = Object.keys(data);
    let current = data;
    const write = (next: Record<string, Json>, done: boolean, key: string) => change(next, done, key);
    /** 每個參數欄位：資料改了（例如復原、拖曳中）時更新顯示的值 */
    const setters: ((d: Record<string, Json>) => void)[] = [];

    if (!names.length)
      body.append(
        h(
          'div',
          'comp-note',
          '還沒有腳本：用下面的選單加入。遊戲裡要先 scripts.register({ 腳本 })，載入場景時才會掛上。',
        ),
      );
    for (const name of names) {
      const props = data[name] ?? {};
      const info = known.get(name);
      const card = h('div', 'script-card');
      const head = h('div', 'script-head');
      head.append(h('b', '', name));
      if (info) head.title = `${info.file}:${info.line}${info.doc ? `\n${info.doc}` : ''}`;
      const del = h('button', 'icon-btn', '✕');
      del.title = `移除腳本 ${name}`;
      del.addEventListener('click', () => {
        const next = { ...current };
        delete next[name];
        write(next, true, `remove-${name}`);
      });
      head.append(del);
      card.append(head);
      if (!info) {
        card.append(
          h(
            'div',
            'comp-note',
            `專案的 src/ 裡找不到 class ${name} extends Script（改名或刪掉了？）；參數用 JSON 編輯`,
          ),
        );
        const f = jsonField(props, (v) => write({ ...current, [name]: (v ?? {}) as Json }, true, `json-${name}`));
        setters.push((d) => f.set(d[name] ?? {}));
        card.append(f.el);
      } else {
        if (info.doc) card.append(h('div', 'comp-note', info.doc));
        if (!info.props.length) card.append(h('div', 'comp-note', '這個腳本沒有可以設定的參數'));
        for (const p of info.props) {
          const valueIn = (d: Record<string, Json>) => d[name]?.[p.name] ?? p.default;
          const value = valueIn(data);
          const set = (v: unknown, done: boolean) => {
            const next = { ...(current[name] ?? {}) };
            if (v === p.default) delete next[p.name];
            else next[p.name] = v;
            write({ ...current, [name]: next }, done, `${name}.${p.name}`);
          };
          if (p.type === 'number') {
            const f = numberField(Number(value), set, { step: Number.isInteger(p.default) ? 1 : 0.1 });
            setters.push((d) => f.set(Number(valueIn(d))));
            card.append(row(p.name, f.el, p.doc ?? ''));
          } else if (p.type === 'boolean') {
            const f = checkField(value === true, (v) => set(v, true));
            setters.push((d) => f.set(valueIn(d) === true));
            card.append(row(p.name, f.el, p.doc ?? ''));
          } else {
            const f = textField(String(value), set);
            setters.push((d) => f.set(String(valueIn(d))));
            card.append(row(p.name, f.el, p.doc ?? ''));
          }
        }
        // 檔案裡有、原始碼裡已經沒有的參數
        const stale = Object.keys(props).filter((k) => !info.props.some((p) => p.name === k));
        if (stale.length)
          card.append(h('div', 'comp-note', `原始碼裡已經沒有的參數（載入時照樣會設定）：${stale.join('、')}`));
      }
      body.append(card);
    }
    const left = infos.filter((s) => !(s.name in data));
    const add = h('select', 'insp-add');
    add.add(new Option(infos.length ? '＋ 加入腳本…' : '（專案的 src/ 裡沒有找到腳本）', ''));
    for (const s of left) add.add(new Option(`${s.name}（${s.file}）`, s.name));
    add.disabled = !left.length;
    add.addEventListener('change', () => {
      if (add.value) write({ ...current, [add.value]: {} }, true, `add-${add.value}`);
    });
    body.append(add);
    const key = names.join(',');
    return {
      name: 'ScriptList',
      update: (d) => {
        const next = (d ?? {}) as Record<string, Json>;
        if (Object.keys(next).join(',') !== key) return false; // 加入、移除腳本：重建
        current = next;
        for (const s of setters) s(next);
        return true;
      },
    };
  }

  /** 依欄位說明建立欄位 */
  private schemaSection(
    id: string,
    body: HTMLElement,
    schema: ComponentSchema,
    data: unknown,
    change: (next: unknown, done: boolean, key: string) => void,
  ): Section {
    let given = (data ?? {}) as Json;
    let full = withDefaults(schema, given);
    const rows: { def: FieldDef; row: HTMLElement; field: Field<never> }[] = [];

    const setValue = (def: FieldDef, value: unknown, done: boolean) => {
      const next: Json = { ...given };
      const fileValue = toFileValue(schema, def, value);
      if (JSON.stringify(fileValue) === JSON.stringify(toFileValue(schema, def, defaultOf(schema, def))))
        delete next[def.key];
      else next[def.key] = fileValue;
      change(next, done, def.key);
    };

    for (const def of schema.fields) {
      const v = full[def.key];
      const on = (value: unknown, done: boolean) => setValue(def, value, done);
      let field: Field<never>;
      switch (def.kind) {
        case 'vec3':
          field = vec3Field(v as number[], on, { step: def.step }) as Field<never>;
          break;
        case 'number':
        case 'angle':
          field = numberField(v as number, on, { step: def.step, min: def.min, max: def.max }) as Field<never>;
          break;
        case 'color':
          field = colorField(v as string, on) as Field<never>;
          break;
        case 'bool':
          field = checkField(v as boolean, on) as Field<never>;
          break;
        case 'select':
          field = selectField(v as string, def.options ?? [], on) as Field<never>;
          break;
        case 'text': {
          const kind = def.suggest;
          field = textField(
            v as string,
            (t) => on(t, true),
            def.placeholder,
            kind ? () => this.hooks.suggest(kind, id) : undefined,
          ) as Field<never>;
          break;
        }
        case 'bool3':
          field = check3Field(v as boolean[], on) as Field<never>;
          break;
        case 'range':
          field = rangeField(v as number | number[], on, {
            step: def.step,
            min: def.min,
            max: def.max,
          }) as Field<never>;
          break;
        case 'duration':
          field = durationField(v as number | null, on) as Field<never>;
          break;
      }
      const r = row(def.label, field.el, def.hint);
      body.append(r);
      rows.push({ def, row: r, field });
    }
    const applyWhen = () => {
      for (const r of rows) r.row.hidden = r.def.when ? !r.def.when(full) : false;
    };
    applyWhen();

    return {
      name: schema.name,
      update(d) {
        given = (d ?? {}) as Json;
        full = withDefaults(schema, given);
        for (const r of rows) r.field.set(full[r.def.key] as never);
        applyWhen();
        return true;
      },
    };
  }

  /** 碰撞體：在物理編輯器打開層、在浮動面板編輯物理材質；選了材質時顯示它的數值；程式設定的 groups */
  private colliderSection(id: string, body: HTMLElement, data: unknown, fields: Section): Section {
    const tools = h('div', 'insp-actions');
    const note = h('div', 'comp-note');
    body.append(tools, note);
    let given: Json = {};
    const layerBtn = h('button', 'small-btn', '碰撞層 ↗');
    layerBtn.title = '在物理編輯器看哪些層會互相碰撞';
    layerBtn.addEventListener('click', () => this.hooks.openPhysics({ layer: String(given.layer ?? '') }));
    const materialBtn = h('button', 'small-btn');
    materialBtn.title = '在畫面上的浮動面板編輯，試玩中的物件馬上跟著變';
    materialBtn.addEventListener('click', () => this.hooks.editPhysicsMaterial(id));
    tools.append(layerBtn, materialBtn);
    const update = (d: unknown) => {
      given = (d ?? {}) as Json;
      const lines: string[] = [];
      const layer = String(given.layer ?? '');
      const material = String(given.material ?? '');
      materialBtn.textContent = material ? '編輯物理材質…' : '選物理材質…';
      const known = this.hooks.hasPhysicsLayer(layer);
      if (layer && known === null) lines.push('⚠ 專案還沒有物理設定檔，碰撞層沒有作用');
      else if (layer && !known) lines.push(`⚠ 物理設定裡沒有碰撞層「${layer}」，會用預設的`);
      if (material) {
        const m = this.hooks.physicsMaterial(material);
        lines.push(
          m
            ? `摩擦力 ${m.friction ?? 0.5}、彈性 ${m.restitution ?? 0}${m.density !== undefined ? `、密度 ${m.density}` : ''}（來自「${material}」）`
            : `⚠ 物理設定裡沒有物理材質「${material}」`,
        );
      }
      if (typeof given.groups === 'number' && given.groups >>> 0 !== 0xffffffff)
        lines.push(`碰撞群組由 groups 指定（0x${(given.groups >>> 0).toString(16)}），碰撞層沒有作用`);
      note.textContent = lines.join('\n');
      note.style.whiteSpace = 'pre-line';
      note.hidden = !lines.length;
    };
    update(data);
    return {
      name: fields.name,
      update: (d) => {
        update(d);
        return fields.update(d);
      },
    };
  }

  /** 關節：在畫面上點選另一邊、缺少剛體時提示 */
  private jointSection(
    id: string,
    body: HTMLElement,
    data: unknown,
    change: (next: unknown, done: boolean, key: string) => void,
    fields: Section,
  ): Section {
    let given = (data ?? {}) as Json;
    const tools = h('div', 'insp-actions');
    const pick = h('button', 'small-btn', '點選另一邊…');
    pick.title = '在畫面上點要接在哪個物件上';
    let picking = false;
    const stop = () => {
      picking = false;
      pick.classList.remove('on');
      pick.textContent = '點選另一邊…';
      this.hooks.pickEntity(null);
    };
    pick.addEventListener('click', () => {
      if (picking) return stop();
      picking = true;
      pick.classList.add('on');
      pick.textContent = '在畫面上點物件（再按一次取消）';
      this.hooks.pickEntity((target) => {
        stop();
        if (target !== id) change({ ...given, target }, true, 'target');
      });
    });
    tools.append(pick);
    body.append(tools);
    const comps = this.hooks.entity(id)?.components ?? {};
    if (!comps.RigidBody) {
      const add = h('button', 'small-btn', '＋ 剛體（RigidBody）');
      add.addEventListener('click', () =>
        this.doc.commit('加上剛體', (d) => writeComponent(d, id, 'RigidBody', NEW_COMPONENT.RigidBody)),
      );
      tools.append(add);
      body.append(h('div', 'comp-note', '關節接的是剛體：這個物件（或它的上層）要有剛體。'));
    }
    // 另一邊只有碰撞體：會和這個物件卡在一起
    const stuck = h('div', 'comp-note', '另一邊只有碰撞體、沒有剛體：兩邊會互相碰撞，門會被門柱卡住。');
    const fix = h('button', 'small-btn', '另一邊加上固定的剛體');
    fix.addEventListener('click', () => {
      const target = String(given.target ?? '');
      this.doc.commit('加上固定的剛體', (d) => writeComponent(d, target, 'RigidBody', { type: 'fixed' }));
    });
    stuck.append(document.createElement('br'), fix);
    body.append(stuck);
    const checkTarget = () => {
      const other = given.target && !given.collide ? this.hooks.entity(String(given.target)) : undefined;
      const spaced = given.type === 'rope' || given.type === 'spring';
      stuck.hidden = spaced || !other?.components?.Collider || !!other.components.RigidBody || !!other.parent;
    };
    checkTarget();
    return {
      name: fields.name,
      update: (d) => {
        given = (d ?? {}) as Json;
        checkTarget();
        return fields.update(d);
      },
    };
  }

  /** 布娃娃：在物理編輯器打開（帶這個物件的模型過去） */
  private ragdollSection(id: string, body: HTMLElement, data: unknown, fields: Section): Section {
    let given = (data ?? {}) as Json;
    const tools = h('div', 'insp-actions');
    const open = h('button', 'small-btn');
    const label = () => {
      open.textContent = given.src ? '在物理編輯器打開' : '在物理編輯器製作…';
    };
    label();
    open.addEventListener('click', () => {
      const model = this.hooks.entity(id)?.components?.Model as Json | undefined;
      this.hooks.openPhysics({ ragdoll: String(given.src ?? ''), model: String(model?.url ?? '') });
    });
    tools.append(open);
    body.append(tools);
    if (!this.hooks.entity(id)?.components?.Model)
      body.append(h('div', 'comp-note', '這個物件沒有模型（Model）：布娃娃要有骨架的模型。'));
    return {
      name: fields.name,
      update: (d) => {
        given = (d ?? {}) as Json;
        label();
        return fields.update(d);
      },
    };
  }

  /** 地形：在地形編輯器打開、載入狀態（錯誤時顯示原因） */
  private terrainSection(id: string, body: HTMLElement, data: unknown, fields: Section): Section {
    let given = (data ?? {}) as Json;
    const tools = h('div', 'insp-actions');
    const openBtn = h('button', 'small-btn');
    openBtn.addEventListener('click', () => this.hooks.openTerrain(String(given.src ?? '')));
    tools.append(openBtn);
    const note = h('div', 'comp-note');
    body.append(tools, note);
    let last = '';
    const update = () => {
      const src = String(given.src ?? '');
      openBtn.textContent = src ? '在地形編輯器打開' : '在地形編輯器新增…';
      openBtn.title = src ? `打開 ${src}` : '打開地形編輯器新增一個地形，存檔後回來選檔案';
      const s = src ? this.hooks.terrainState(id) : null;
      const text = !src
        ? '選一個地形檔案（素材面板的「地形」也可以直接拖到畫面上）。'
        : s?.status === 'loading'
          ? '載入中…'
          : s?.status === 'error'
            ? `載入失敗：${s.error ?? ''}`
            : '';
      const key = `${src}|${text}`;
      if (key === last) return;
      last = key;
      note.textContent = text;
      note.hidden = !text;
    };
    update();
    const timer = setInterval(() => {
      if (!body.isConnected) clearInterval(timer);
      else update();
    }, 300);
    return {
      name: fields.name,
      update: (d) => {
        given = (d ?? {}) as Json;
        update();
        return fields.update(d);
      },
    };
  }

  /**
   * 模型換材質（Model.materials）：模型裡每個材質一列，選「模型原本的」或材質檔；'*' 是其他全部。
   * 材質檔以外的寫法（顏色、standard…）顯示成「其他寫法」，用 JSON 編輯。模型載入完成前列出已經設定的名稱。
   */
  private modelSection(
    id: string,
    body: HTMLElement,
    data: unknown,
    change: (next: unknown, done: boolean, key: string) => void,
    fields: Section,
  ): Section {
    let given = (data ?? {}) as Json;
    const box = h('div', 'model-mats');
    body.append(box);
    const ORIGINAL = '';
    const OTHER = '\u0000other';
    let last = '';
    const fileOf = materialFileOf;
    const build = () => {
      const table = (given.materials ?? {}) as Record<string, unknown>;
      const loaded = this.hooks.modelMaterials(id);
      const names = [...new Set(['*', ...loaded, ...Object.keys(table)])];
      const files = this.hooks.materialFiles();
      const key = JSON.stringify([names, table, files]);
      if (key === last) return;
      last = key;
      const rows: HTMLElement[] = [h('div', 'insp-sub', '換材質')];
      for (const name of names) {
        const desc = table[name];
        const file = fileOf(desc);
        const value = desc === undefined ? ORIGINAL : (file ?? OTHER);
        const sel = h('select', 'f-select') as HTMLSelectElement;
        const opt = (v: string, label: string) => {
          const o = h('option', '', label) as HTMLOptionElement;
          o.value = v;
          sel.append(o);
        };
        opt(ORIGINAL, name === '*' ? '（不換）' : '（原本的）');
        for (const u of new Set([...(file ? [file] : []), ...files]))
          opt(u, u.replace(/^\.?\/?materials\//, '').replace(/\.material\.json$/, ''));
        const own = value === OTHER && this.hooks.canEditInline(desc);
        if (value === OTHER) opt(OTHER, own ? '這個物件自己的材質' : '其他寫法（用 JSON 編輯）');
        sel.value = value;
        sel.addEventListener('change', () => {
          if (sel.value === OTHER) return;
          const next = { ...((given.materials ?? {}) as Record<string, unknown>) };
          if (sel.value === ORIGINAL) delete next[name];
          else next[name] = { material: sel.value };
          const out: Json = { ...given, materials: next };
          if (!Object.keys(next).length) delete out.materials;
          change(out, true, `materials.${name}`);
        });
        const edit = h('button', 'btn', '編輯') as HTMLButtonElement;
        const target = { id, component: 'Model' as const, name };
        edit.title = file
          ? '在畫面上的浮動面板編輯這個材質檔（拖滑桿時畫面立刻跟著變）'
          : own
            ? '在畫面上的浮動面板編輯這個物件自己的材質'
            : '先選一個材質檔';
        edit.disabled = !file && !own;
        edit.addEventListener('click', () => {
          if (file) this.hooks.editMaterialFile(file, target);
          else if (own) this.hooks.editInlineMaterial(target);
        });
        // 只改這個物件的幾個參數（其他跟著材質檔）
        const changed = ownParamsOf(desc);
        const only = h(
          'button',
          'btn',
          changed.length ? `只改這個（${changed.length}）` : '只改這個',
        ) as HTMLButtonElement;
        only.title = changed.length
          ? `這個物件改過：${changed.join('、')}；其他的跟著材質檔`
          : '改幾個參數，只影響這個物件；沒改的繼續跟著材質檔';
        only.hidden = !file;
        only.addEventListener('click', () => this.hooks.editInlineMaterial(target));
        const label = h('span', 'model-mat-name', name === '*' ? '其他全部（*）' : name || '（沒有名稱）');
        label.title =
          name === '*'
            ? '模型裡沒有個別設定的材質都換成這個'
            : loaded.includes(name)
              ? `模型裡的材質「${name}」（也可以把材質檔拖到畫面上模型的這個部分）`
              : `「${name}」：模型裡找不到這個材質名稱（模型還沒載入，或名稱打錯了）`;
        if (name !== '*' && loaded.length && !loaded.includes(name)) label.classList.add('warn');
        const r = h('div', 'model-mat-row');
        r.style.cssText = 'display:flex;gap:6px;align-items:center;margin:2px 0';
        label.style.cssText = 'flex:0 0 40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
        sel.style.flex = '1';
        sel.style.minWidth = '0';
        r.append(label, sel, edit, only);
        rows.push(r);
      }
      if (!loaded.length) rows.push(h('div', 'comp-note', '模型載入後列出裡面的材質名稱。'));
      box.replaceChildren(...rows);
    };
    build();
    const timer = setInterval(() => {
      if (!body.isConnected) clearInterval(timer);
      else build();
    }, 500);
    return {
      name: fields.name,
      update: (d) => {
        given = (d ?? {}) as Json;
        build();
        return fields.update(d);
      },
    };
  }

  /**
   * 動畫狀態機：在動畫編輯器打開、缺少模型或動畫元件時提示、目前的狀態與輸入的值（唯讀，每 0.2 秒更新）
   */
  private animSection(id: string, body: HTMLElement, data: unknown, fields: Section): Section {
    let given = (data ?? {}) as Json;
    const tools = h('div', 'insp-actions');
    const openBtn = h('button', 'small-btn');
    openBtn.addEventListener('click', () => this.hooks.openAnim(String(given.src ?? ''), id));
    tools.append(openBtn);
    const comps = this.hooks.entity(id)?.components ?? {};
    if (!comps.Animator) {
      const addAnimator = h('button', 'small-btn', '＋ 動畫元件（Animator）');
      addAnimator.title = '動畫狀態機透過動畫元件播放模型裡的片段';
      addAnimator.addEventListener('click', () =>
        this.doc.commit('加上動畫元件', (d) => writeComponent(d, id, 'Animator', NEW_COMPONENT.Animator)),
      );
      tools.append(addAnimator);
    }
    body.append(tools);
    if (!comps.Model) body.append(h('div', 'comp-note', '這個物件沒有模型（Model）：動畫狀態機要播模型裡的動畫片段。'));
    else if (!comps.Animator)
      body.append(h('div', 'comp-note', '還需要動畫元件（Animator）才會播放：按上面的按鈕加上。'));
    const live = h('div', 'anim-live');
    body.append(live);

    let last = '';
    const update = () => {
      const src = String(given.src ?? '');
      openBtn.textContent = src ? '在動畫編輯器打開' : '在動畫編輯器新增…';
      openBtn.title = src
        ? `打開 ${src}（用這個物件的模型預覽）`
        : '打開動畫編輯器新增一個動畫狀態機（用這個物件的模型預覽），存檔後回來選檔案';
      const v = src ? this.hooks.animState(id) : null;
      const key = JSON.stringify([src, v]);
      if (key === last) return;
      last = key;
      live.replaceChildren();
      if (!src) {
        live.append(h('div', 'comp-note', '選一個動畫狀態機檔案（素材面板的「動畫狀態機」也可以直接拖到物件上）。'));
        return;
      }
      if (!v?.loaded) {
        live.append(h('div', 'comp-note', `讀取 ${src}…（讀不到時請看主控台的警告）`));
        return;
      }
      live.append(row('目前狀態', h('code', 'insp-id', v.state ?? '（還沒開始）'), '執行中的狀態（唯讀）'));
      for (const l of v.layers) {
        const w = l.weight < 1 ? `（${Math.round(l.weight * 100)}%）` : '';
        live.append(
          row(`圖層 ${l.name}`, h('code', 'insp-id', `${l.state ?? '—'}${w}`), '這個圖層目前的狀態與權重（唯讀）'),
        );
      }
      for (const input of v.inputs) {
        const text =
          input.type === 'trigger'
            ? '觸發'
            : typeof input.value === 'number'
              ? String(Math.round(input.value * 1000) / 1000)
              : String(input.value);
        live.append(
          row(input.name, h('code', 'insp-id', text), `輸入（${input.type}）：遊戲程式用 play.setInput 設定`),
        );
      }
    };
    update();
    const timer = window.setInterval(() => {
      if (!body.isConnected) return window.clearInterval(timer);
      update();
    }, 200);
    return {
      name: fields.name,
      update: (d) => {
        given = (d ?? {}) as Json;
        if (!fields.update(d)) return false;
        update();
        return true;
      },
    };
  }

  /**
   * AI 大腦：欄位之外，再列出行為樹檔案的黑板欄位，每個角色可以覆蓋初始值（vars）；
   * 位置（vec3、vec3[]，例如巡邏點）可以在畫面上點選，並在畫面上顯示成標記。
   */
  private brainSection(
    id: string,
    body: HTMLElement,
    data: unknown,
    change: (next: unknown, done: boolean, key: string) => void,
    fields: Section,
  ): Section {
    let given = (data ?? {}) as Json;
    const tools = h('div', 'insp-actions');
    const openBtn = h('button', 'small-btn', '在行為樹編輯器打開');
    openBtn.addEventListener('click', () => this.hooks.openBehavior(String(given.src ?? '')));
    tools.append(openBtn);
    const comps = this.hooks.entity(id)?.components ?? {};
    if (!comps.SteeringAgent || !comps.PathFollower) {
      const addMove = h('button', 'small-btn', '＋ 轉向移動與找路');
      addMove.title =
        '行為樹裡的移動（前往、追擊、巡邏…）需要轉向移動（SteeringAgent）；有導航網格時加上找路（PathFollower）會繞過牆';
      addMove.addEventListener('click', () =>
        this.doc.commit('加上轉向移動與找路', (d) => {
          const c = this.hooks.entity(id)?.components ?? {};
          if (!c.SteeringAgent) writeComponent(d, id, 'SteeringAgent', NEW_COMPONENT.SteeringAgent);
          if (!c.PathFollower) writeComponent(d, id, 'PathFollower', {});
        }),
      );
      tools.append(addMove);
    }
    body.append(tools);
    const varsBox = h('div', 'brain-vars');
    body.append(varsBox);

    let file: BTFile | null = null;
    let loadedSrc: string | null = null;
    /** 正在點選位置的欄位 */
    let picking: string | null = null;
    const vars = () => (given.vars ?? {}) as Json as Record<string, unknown>;
    const writeVars = (next: Record<string, unknown>, key: string) => {
      const out: Json = { ...given };
      if (Object.keys(next).length) out.vars = next;
      else delete out.vars;
      change(out, true, `vars.${key}`);
    };
    const setVar = (key: string, value: unknown) => writeVars({ ...vars(), [key]: value }, key);
    const resetVar = (key: string) => {
      const next = { ...vars() };
      delete next[key];
      writeVars(next, key);
    };
    const stopPicking = () => {
      picking = null;
      this.hooks.pickPoints(null);
    };

    const markers = () => {
      if (!file) return this.hooks.setMarkers([]);
      let ci = 0;
      const groups: { color: string; points: number[][]; loop?: boolean }[] = [];
      for (const [key, f] of Object.entries(file.blackboard)) {
        if (f.type !== 'vec3' && f.type !== 'vec3[]') continue;
        const color = MARKER_COLORS[ci++ % MARKER_COLORS.length];
        const v = key in vars() ? vars()[key] : f.default;
        const points = f.type === 'vec3' ? (isVec3(v) ? [v] : []) : Array.isArray(v) ? v.filter(isVec3) : [];
        groups.push({ color, points, loop: f.type === 'vec3[]' });
      }
      this.hooks.setMarkers(groups);
    };

    const render = () => {
      varsBox.replaceChildren();
      const src = String(given.src ?? '');
      if (!src) {
        varsBox.append(h('div', 'comp-note', '選一個行為樹檔案（素材面板的「行為樹」也可以直接拖到物件上）。'));
        return markers();
      }
      if (!file) {
        varsBox.append(h('div', 'comp-note', loadedSrc === src ? `讀不到 ${src}` : '讀取行為樹…'));
        return markers();
      }
      const entries = Object.entries(file.blackboard).filter(([, f]) => f.type !== 'entity');
      varsBox.append(
        h(
          'div',
          'comp-note',
          entries.length
            ? '黑板的初始值：改了只影響這個角色（● 是改過的，↺ 用回檔案的值）。位置可以在畫面上點選。'
            : '這棵行為樹沒有可以設定的黑板欄位。',
        ),
      );
      let ci = 0;
      for (const [key, f] of entries) {
        const overridden = key in vars();
        const value = overridden ? vars()[key] : f.default;
        const color = f.type === 'vec3' || f.type === 'vec3[]' ? MARKER_COLORS[ci++ % MARKER_COLORS.length] : '';
        const label = `${overridden ? '● ' : ''}${key}`;
        const reset = h('button', 'icon-btn', '↺');
        reset.title = '用回行為樹檔案裡的初始值';
        reset.hidden = !overridden;
        reset.addEventListener('click', () => resetVar(key));
        const wrapField = (el: HTMLElement) => {
          const box = h('div', 'brain-var');
          if (color) {
            const sw = h('span', 'brain-swatch');
            sw.style.background = color;
            box.append(sw);
          }
          box.append(el, reset);
          return box;
        };
        const hint = `${f.type}；檔案裡的初始值：${JSON.stringify(f.default)}`;
        if (f.type === 'number')
          varsBox.append(
            row(label, wrapField(numberField(Number(value) || 0, (v, done) => done && setVar(key, v)).el), hint),
          );
        else if (f.type === 'boolean')
          varsBox.append(row(label, wrapField(checkField(value === true, (v) => setVar(key, v)).el), hint));
        else if (f.type === 'string')
          varsBox.append(row(label, wrapField(textField(String(value ?? ''), (v) => setVar(key, v)).el), hint));
        else if (f.type === 'vec3') {
          const box = h('div', 'brain-points');
          if (isVec3(value)) box.append(vec3Field(value, (v, done) => done && setVar(key, v), { step: 0.5 }).el);
          else box.append(h('span', 'comp-note', '空（還沒有值）'));
          const pick = h('button', 'small-btn', picking === key ? '■ 結束點選' : '📍 在畫面上點選');
          pick.classList.toggle('on', picking === key);
          pick.addEventListener('click', () => {
            if (picking === key) {
              stopPicking();
              return render();
            }
            picking = key;
            this.hooks.pickPoints((p) => {
              stopPicking();
              setVar(key, p);
            });
            render();
          });
          box.append(pick);
          varsBox.append(row(label, wrapField(box), hint));
        } else if (f.type === 'vec3[]') {
          const pts = (Array.isArray(value) ? value : []).filter(isVec3);
          const box = h('div', 'brain-points');
          pts.forEach((p, i) => {
            const line = h('div', 'brain-pt');
            line.append(h('span', 'brain-idx', i));
            line.append(
              vec3Field(
                p,
                (v, done) => {
                  if (!done) return;
                  const next = pts.map((q) => [...q]);
                  next[i] = v as number[];
                  setVar(key, next);
                },
                { step: 0.5 },
              ).el,
            );
            const x = h('button', 'icon-btn', '✕');
            x.title = '刪除這一點';
            x.addEventListener('click', () =>
              setVar(
                key,
                pts.filter((_q, j) => j !== i),
              ),
            );
            line.append(x);
            box.append(line);
          });
          const acts = h('div', 'insp-actions');
          const pick = h('button', 'small-btn', picking === key ? '■ 結束點選（Esc）' : '📍 在畫面上點選加入');
          pick.classList.toggle('on', picking === key);
          pick.title = '每點一下畫面加一點（點在地面或物件表面）；再按一次或按 Esc 結束';
          pick.addEventListener('click', () => {
            if (picking === key) {
              stopPicking();
              return render();
            }
            picking = key;
            this.hooks.pickPoints((p) => {
              const cur = key in vars() ? vars()[key] : file?.blackboard[key]?.default;
              setVar(key, [...(Array.isArray(cur) ? cur.filter(isVec3) : []), p]);
            });
            render();
          });
          const clear = h('button', 'small-btn', '清除');
          clear.title = '這個角色沒有任何點（不是用回檔案的值：那是 ↺）';
          clear.disabled = !pts.length;
          clear.addEventListener('click', () => setVar(key, []));
          acts.append(pick, clear);
          box.append(acts);
          varsBox.append(row(label, wrapField(box), hint));
        }
      }
      const unknown = Object.keys(vars()).filter((k) => !file?.blackboard[k]);
      if (unknown.length)
        varsBox.append(h('div', 'comp-note', `行為樹裡沒有的欄位（照樣會寫進黑板）：${unknown.join('、')}`));
      markers();
    };

    const load = () => {
      const src = String(given.src ?? '');
      if (src === loadedSrc) return render();
      loadedSrc = null;
      file = null;
      render();
      if (!src) return;
      void this.hooks.behaviorFile(src).then((f) => {
        if (String(given.src ?? '') !== src) return;
        loadedSrc = src;
        file = f;
        render();
      });
    };
    load();
    // Esc 結束點選
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && picking) {
        stopPicking();
        render();
      }
    };
    window.addEventListener('keydown', onKey);
    const observer = new MutationObserver(() => {
      if (!body.isConnected) {
        window.removeEventListener('keydown', onKey);
        observer.disconnect();
      }
    });
    observer.observe(this.el, { childList: true });

    return {
      name: 'Brain',
      update: (d) => {
        given = (d ?? {}) as Json;
        fields.update(d);
        load();
        return true;
      },
    };
  }
}

/**
 * 程序生成工具烘焙的預製物件（prefabs/procgen/<名稱>.xml）：「在程序生成工具打開」，改參數後重新烘焙
 * @param path 預製物件的路徑
 * @param action 建立按鈕
 */
function procgenLink(
  path: string,
  action: (label: string, title: string, fn: () => void) => HTMLElement,
): HTMLElement[] {
  const m = /^prefabs\/procgen\/([^/]+)\.xml$/.exec(path);
  if (!m) return [];
  return [
    action('程序生成', '在程序生成工具打開它的生成設定（改種子、參數後重新烘焙，這裡會自動更新）', () =>
      window.open(`/procgen-editor.html?file=${encodeURIComponent(m[1])}`, 'procgen-editor'),
    ),
  ];
}
