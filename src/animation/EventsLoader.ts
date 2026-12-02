/**
 * Animator 的 events：載入動畫事件檔案（動畫編輯器存的 public/anims/*.animev.json）到 clipEvents。
 *
 * 場景檔：<Animator events="anims/soldier.animev.json"/>
 * 程式：  world.add(e, Animator, { events: 'anims/soldier.animev.json' })
 *
 * - 同一個檔案只抓一次；載入失敗記錄警告，不重試（events 改了才再試）
 * - events 清掉時拿掉載入系統放的 clipEvents（程式自己給的不動）
 * - 開發時檔案存檔後自動重新載入
 */
import { createLogger } from '../core/Logger';
import type { Entity, World } from '../ecs';
import { Animator } from './Animator';
import { type AnimationClipEvents, loadAnimationEvents } from './eventsFile';

const log = createLogger('animation');

interface LoadState {
  src: string;
  /** 載入系統放進去的事件（被別的程式換掉時不要動它） */
  clips: AnimationClipEvents | null;
  loading: boolean;
  failed: boolean;
  serial: number;
}

const loaders = new Set<AnimationEventsLoader>();
const cache = new Map<string, Promise<AnimationClipEvents>>();
const normalize = (u: string) => u.trim().replace(/^\.?\//, '');

function load(url: string): Promise<AnimationClipEvents> {
  const key = normalize(url);
  let p = cache.get(key);
  if (!p) {
    p = loadAnimationEvents(url).then((f) => f.clips);
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return p;
}

/** Animator.events 的載入系統（AnimationPlugin 安裝） */
export class AnimationEventsLoader {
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
    this.off = world.onRemove(Animator, (e) => this.states.delete(e));
    loaders.add(this);
  }

  /** 每幀：events 改了就載入；clipEvents 被清掉（例如場景編輯器重新套用元件資料）也重新放回去 */
  update(): void {
    this.world.query([Animator]).each((e, a) => {
      let st = this.states.get(e);
      if (!st) {
        if (!a.events) return;
        this.states.set(e, (st = { src: '', clips: null, loading: false, failed: false, serial: 0 }));
      }
      const changed = st.src !== a.events;
      if (!changed && (a.clipEvents || st.loading || st.failed || !a.events)) return;
      st.src = a.events;
      st.failed = false;
      if (!a.events) {
        st.serial = ++this.serial;
        st.loading = false;
        if (st.clips && a.clipEvents === st.clips) a.clipEvents = null;
        st.clips = null;
        return;
      }
      this.load(e, st);
    });
  }

  /**
   * 重新載入用到這個網址的 Animator（開發時存檔後自動呼叫）
   * @param url 動畫事件檔案的網址
   */
  reload(url: string): void {
    const u = normalize(url);
    for (const [e, st] of this.states)
      if (st.src && normalize(st.src) === u && this.world.isAlive(e)) {
        st.failed = false;
        this.load(e, st);
      }
  }

  dispose(): void {
    this.off();
    this.states.clear();
    loaders.delete(this);
  }

  private load(e: Entity, st: LoadState): void {
    const serial = (st.serial = ++this.serial);
    st.loading = true;
    load(st.src).then(
      (clips) => {
        const a = this.world.isAlive(e) ? this.world.get(e, Animator) : undefined;
        if (st.serial !== serial || !a) return;
        st.loading = false;
        st.clips = clips;
        a.clipEvents = clips;
      },
      (error: Error) => {
        if (st.serial !== serial) return;
        st.loading = false;
        st.failed = true;
        this.onError(`Animator：${error.message}`);
      },
    );
  }
}

/**
 * 動畫事件檔案改了：重新抓這個檔案，用到它的 Animator 換上新的內容（開發伺服器通知時呼叫）
 * @param path 檔案的網址（例如 'anims/soldier.animev.json'）
 */
export function animEventsFileChanged(path: string): void {
  cache.delete(normalize(path));
  for (const l of loaders) l.reload(path);
}

// Vite 開發伺服器：tools/animsm-files-plugin.ts 在動畫事件檔案存檔時送出（打包後整段會被去掉）
if (import.meta.hot) {
  import.meta.hot.on('hero:file-changed', (data: { path: string }) => {
    if (data.path.endsWith('.animev.json')) animEventsFileChanged(data.path);
  });
}
