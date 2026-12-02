/**
 * AnimationStateMachine 的 src：載入動畫狀態機檔案（動畫編輯器存的 public/anims/*.animsm.json）。
 *
 * 場景檔：<Entity><Model src="models/Soldier.glb"/><Animator/><AnimationStateMachine src="anims/soldier.animsm.json"/></Entity>
 * 程式：  world.add(e, AnimationStateMachine, { src: 'anims/soldier.animsm.json' })
 *
 * - 改 src：換成另一個狀態機（從它的一開始的狀態開始；輸入的值保留，新的輸入用預設值）
 * - 開發時檔案存檔後自動重新載入：目前的狀態在新的檔案裡還有就保留，沒有就回到一開始的狀態
 */
import type { Entity, World } from '../ecs';
import { createLogger } from '../core/Logger';
import { type ComponentCodec, plainCodec } from '../scene/SceneFile';
import { type AnimSMFile, loadAnimationStateMachine, normalizeAnimSMUrl } from './smFile';
import { AnimationStateMachine, type AnimationStateMachineData, type AnimationStateMachineDef } from './StateMachine';

const log = createLogger('animation');

/** AnimationStateMachine 的場景檔存讀規則：只存 src（定義、輸入的值、目前狀態是執行時的資料） */
export const animationStateMachineCodec: ComponentCodec<AnimationStateMachineData> = plainCodec(AnimationStateMachine, {
  skip: ['definition', 'params', 'triggers', 'state', 'previous', 'time', 'layers'],
});

interface LoadState {
  /** 上次載入的網址 */
  src: string;
  /** 載入系統放進去的定義（被別的程式換掉時不要動它） */
  def: AnimationStateMachineDef | null;
  /** 載入中 */
  loading: boolean;
  /** 載入失敗（不要每幀重試；src 改了才再試） */
  failed: boolean;
  /** 第幾次載入（換網址後舊的結果作廢） */
  serial: number;
}

/** 每個世界的載入器（開發時存檔後通知它們重新載入） */
const loaders = new Set<StateMachineLoader>();
/** 載入過的檔案（同一個檔案只抓一次；存檔後清掉） */
const cache = new Map<string, Promise<AnimSMFile>>();

function load(url: string): Promise<AnimSMFile> {
  const key = normalizeAnimSMUrl(url);
  let p = cache.get(key);
  if (!p) {
    p = loadAnimationStateMachine(url);
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return p;
}

/** AnimationStateMachine.src 的載入系統（AnimationPlugin 安裝） */
export class StateMachineLoader {
  private readonly states = new Map<Entity, LoadState>();
  private readonly off: () => void;
  private serial = 0;

  /**
   * @param world ECS 世界
   * @param onError 載入失敗時（預設記錄警告）
   */
  constructor(
    private readonly world: World,
    private readonly onError: (message: string) => void = (m) => log.warn(m),
  ) {
    this.off = world.onRemove(AnimationStateMachine, (e) => this.states.delete(e));
    loaders.add(this);
  }

  /** 每幀：src 改了就載入；定義不見了（例如場景編輯器重新套用元件資料）也重新放回去 */
  update(): void {
    this.world.query([AnimationStateMachine]).each((e, sm) => {
      let st = this.states.get(e);
      if (!st) {
        if (!sm.src) return;
        this.states.set(e, (st = { src: '', def: null, loading: false, failed: false, serial: 0 }));
      }
      const changed = st.src !== sm.src;
      if (!changed && (sm.definition || st.loading || st.failed || !sm.src)) return;
      st.src = sm.src;
      st.failed = false;
      if (!sm.src) {
        // 不用檔案了：拿掉載入系統放的定義（程式自己給的不動）
        st.serial = ++this.serial;
        st.loading = false;
        if (st.def && sm.definition === st.def) {
          sm.definition = null;
          sm.state = null;
        }
        st.def = null;
        return;
      }
      this.load(e, st, !changed);
    });
  }

  /**
   * 重新載入用到這個網址的狀態機（開發時存檔後自動呼叫）
   * @param url 動畫狀態機檔案的網址
   */
  reload(url: string): void {
    const u = normalizeAnimSMUrl(url);
    for (const [e, st] of this.states)
      if (st.src && normalizeAnimSMUrl(st.src) === u && this.world.isAlive(e)) {
        st.failed = false;
        this.load(e, st, true);
      }
  }

  dispose(): void {
    this.off();
    this.states.clear();
    loaders.delete(this);
  }

  private load(e: Entity, st: LoadState, keepState: boolean): void {
    const serial = (st.serial = ++this.serial);
    st.loading = true;
    load(st.src).then(
      (def) => {
        const sm = this.world.isAlive(e) ? this.world.get(e, AnimationStateMachine) : undefined;
        if (st.serial !== serial || !sm) return;
        st.loading = false;
        st.def = def;
        applyDefinition(sm, def, keepState);
      },
      (error: Error) => {
        if (st.serial !== serial) return;
        st.loading = false;
        st.failed = true;
        this.onError(`AnimationStateMachine：${error.message}`);
      },
    );
  }
}

/**
 * 換上新的定義
 * @param sm 狀態機元件的資料
 * @param def 新的定義
 * @param keepState 目前的狀態在新的定義裡還有就保留（重新載入時）；否則從一開始的狀態開始
 */
function applyDefinition(sm: AnimationStateMachineData, def: AnimationStateMachineDef, keepState: boolean): void {
  sm.definition = def;
  // 新的輸入用預設值（已經設定過的保留）
  for (const [name, input] of Object.entries(def.inputs ?? {})) {
    if (input.type === 'trigger' || sm.params[name] !== undefined) continue;
    sm.params[name] = input.type === 'bool' ? Boolean(input.default ?? false) : Number(input.default ?? 0);
  }
  if (!keepState || !sm.state || !def.states[sm.state]) sm.state = null; // 下一幀進入一開始的狀態
}

/**
 * 動畫狀態機檔案改了：重新抓這個檔案，用到它的狀態機換上新的內容（開發伺服器通知時呼叫）
 * @param path 檔案的網址（例如 'anims/soldier.animsm.json'）
 */
export function animSMFileChanged(path: string): void {
  cache.delete(normalizeAnimSMUrl(path));
  for (const l of loaders) l.reload(path);
}

// Vite 開發伺服器：tools/animsm-files-plugin.ts 在動畫狀態機檔案存檔時送出（打包後整段會被去掉）
if (import.meta.hot) {
  import.meta.hot.on('hero:file-changed', (data: { path: string }) => {
    if (data.path.endsWith('.animsm.json')) animSMFileChanged(data.path);
  });
}
