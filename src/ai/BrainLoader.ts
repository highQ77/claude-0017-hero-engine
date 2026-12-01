/**
 * Brain 的 src：載入行為樹檔案（行為樹編輯器存的 public/ai/*.bt.json），替每個實體建立自己的樹與黑板。
 *
 * 場景檔：<Entity><Brain src="ai/guard.bt.json" tickRate="10"><vars alert="false"/></Brain></Entity>
 * 程式：  world.add(e, Brain, { src: 'ai/guard.bt.json', vars: { points: [[0, 0, 0], [4, 0, 0]] } })
 *
 * - 改 src：換成另一棵樹（黑板重新建立）
 * - 黑板裡程式自己加的欄位（檔案沒有的）會保留
 * - 開發時檔案存檔後自動重新載入：樹重新建立，黑板保留目前的值（新欄位用初始值）
 */
import type { Entity, World } from '../ecs';
import { type ComponentCodec, plainCodec } from '../scene/SceneFile';
import { type BehaviorTreeAsset, loadBehaviorTree, normalizeTreeUrl } from './btFile';
import { Brain, type BrainData } from './components';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const brainFields = plainCodec(Brain, { skip: ['tree', 'blackboard', 'status', 'accumulator', 'vars'] });

/** Brain 的場景檔存讀規則：src、tickRate、enabled、vars（覆蓋黑板的初始值）；tree、blackboard 是執行時的資料，不存 */
export const brainCodec: ComponentCodec<BrainData> = {
  type: Brain,
  read(data, ctx) {
    if (data === null || data === undefined) return {};
    if (!isObject(data)) throw new Error('要是物件');
    const { vars, ...rest } = data;
    const out = brainFields.read(rest, ctx);
    if (vars !== undefined) {
      if (!isObject(vars)) throw new Error('vars 要是物件（黑板欄位 → 值）');
      out.vars = { ...vars };
    }
    return out;
  },
  write(value) {
    const out = brainFields.write(value) as Record<string, unknown>;
    if (value.vars && Object.keys(value.vars).length) out.vars = { ...value.vars };
    return out;
  },
};

interface LoadState {
  src: string;
  /** 用到的子樹檔案（子樹存檔時也要重新載入） */
  deps: readonly string[];
  /** 上次載入時的 vars（改了要重新建立黑板） */
  vars: string;
  /** 載入中 */
  loading: boolean;
  /** 載入失敗（不要每幀重試；src 或 vars 改了才再試） */
  failed: boolean;
  /** 第幾次載入（換網址後舊的結果作廢） */
  serial: number;
}

/** 每個世界的載入器（開發時存檔後通知它們重新載入） */
const loaders = new Set<BrainLoader>();
/** 載入過的檔案（同一個檔案只抓一次；存檔後清掉） */
const cache = new Map<string, Promise<BehaviorTreeAsset>>();
const norm = normalizeTreeUrl;

function load(url: string): Promise<BehaviorTreeAsset> {
  const key = norm(url);
  let p = cache.get(key);
  if (!p) {
    p = loadBehaviorTree(url);
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return p;
}

/** Brain.src 的載入系統（AIPlugin 安裝） */
export class BrainLoader {
  private readonly states = new Map<Entity, LoadState>();
  private readonly off: () => void;
  private serial = 0;

  /**
   * @param world ECS 世界
   * @param onError 載入失敗時（預設 console.warn）
   */
  constructor(
    private readonly world: World,
    private readonly onError: (message: string) => void = (m) => console.warn(m),
  ) {
    this.off = world.onRemove(Brain, (e) => this.states.delete(e));
    loaders.add(this);
  }

  /**
   * 每幀：src 或 vars 改了就載入；元件被換掉（例如場景編輯器重新套用元件資料，樹不見了）也重新建立
   */
  update(): void {
    this.world.query([Brain]).each((e, brain) => {
      let st = this.states.get(e);
      if (!st) {
        if (!brain.src) return;
        this.states.set(e, (st = { src: '', deps: [], vars: '', loading: false, failed: false, serial: 0 }));
      }
      const vars = JSON.stringify(brain.vars ?? {});
      const changed = st.src !== brain.src || st.vars !== vars;
      if (!changed && (brain.tree || st.loading || st.failed || !brain.src)) return;
      st.src = brain.src;
      st.vars = vars;
      st.failed = false;
      if (!brain.src) {
        st.serial = ++this.serial;
        st.loading = false;
        brain.tree = null;
        return;
      }
      this.load(e, st, false);
    });
  }

  /**
   * 重新載入用到這個網址的大腦（開發時存檔後自動呼叫）
   * @param url 行為樹檔案的網址
   */
  reload(url: string): void {
    const u = norm(url);
    for (const [e, st] of this.states)
      if (st.src && (norm(st.src) === u || st.deps.includes(u)) && this.world.isAlive(e)) this.load(e, st, true);
  }

  /** 全部重新載入（例如剛註冊了自訂節點：之前因為不認識節點而失敗的大腦可以載入了） */
  reloadAll(): void {
    cache.clear();
    for (const [e, st] of this.states) {
      st.failed = false;
      if (st.src && this.world.isAlive(e)) this.load(e, st, false);
    }
  }

  dispose(): void {
    this.off();
    this.states.clear();
    loaders.delete(this);
  }

  private load(e: Entity, st: LoadState, keepValues: boolean): void {
    const serial = (st.serial = ++this.serial);
    st.loading = true;
    load(st.src).then(
      (asset) => {
        const brain = this.world.isAlive(e) ? this.world.get(e, Brain) : undefined;
        if (st.serial !== serial || !brain) return;
        st.loading = false;
        const fresh = asset.blackboard(brain.vars);
        const old = brain.blackboard;
        // 程式加的欄位（檔案沒有的）保留；重新載入時檔案裡的欄位也保留目前的值
        for (const [k, v] of Object.entries(old)) if (!(k in fresh) || keepValues) fresh[k] = v;
        brain.blackboard = fresh;
        brain.tree = asset.create();
        st.deps = asset.dependencies;
        brain.status = null;
        brain.accumulator = 0;
      },
      (error: Error) => {
        if (st.serial !== serial) return;
        st.loading = false;
        st.failed = true;
        this.onError(`Brain：${error.message}`);
      },
    );
  }
}

// Vite 開發伺服器：tools/bt-files-plugin.ts 在行為樹檔案存檔時送出（打包後整段會被去掉）
if (import.meta.hot) {
  import.meta.hot.on('hero:file-changed', (data: { path: string }) => {
    if (!data.path.endsWith('.bt.json')) return;
    // 子樹改了：用到它的主樹也要重新抓，所以全部清掉
    cache.clear();
    for (const l of loaders) l.reload(data.path);
  });
}
