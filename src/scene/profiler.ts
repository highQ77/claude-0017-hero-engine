/**
 * 效能分析器（/profiler.html）在遊戲那端的量測：每幀各系統的時間、繪製統計、GPU 時間、記憶體。
 * 經由執行期除錯的連線（runtimeDebug.ts）讓分析器來拿；只在開發伺服器時建立。
 * 分析器沒有來拿資料時不量測（主迴圈的 probe 是 null，和平常一樣）；超過 2 秒沒來就自動停。
 */
import type { Engine } from '../core/Engine';
import { type LoopProbe, PHASES, type Phase } from '../core/Loop';
import type { RenderPlugin } from '../render/RenderPlugin';

/** 一幀的量測（時間都是毫秒） */
export interface ProfileFrame {
  /** 第幾筆（從 1 開始，一直增加） */
  n: number;
  /** 和上一幀隔多久 */
  interval: number;
  /** 引擎這一幀用了多少 CPU 時間 */
  cpu: number;
  /** 各系統的時間（索引對應 ProfileChunk.systems；後面加入的系統，前面的幀沒有那一格） */
  systems: Float32Array;
  /** 固定步長執行了幾次 */
  fixedSteps: number;
  /** 繪製呼叫、三角形數（整幀，含陰影、後製、介面）；沒有繪製外掛時是 0 */
  calls: number;
  triangles: number;
  /** GPU 上的幾何、貼圖數量與記憶體（位元組） */
  geometries: number;
  textures: number;
  gpuBytes: number;
  /** JS 記憶體（位元組）；瀏覽器不提供時 null */
  heap: number | null;
}

/** 分析器一次拿到的資料 */
export interface ProfileChunk {
  /** 系統（只會往後加，索引不變） */
  systems: { name: string; phase: Phase }[];
  /** since 之後的幀 */
  frames: ProfileFrame[];
  /** [第幾筆, GPU 毫秒]：各趟的時間相加，GPU 會重疊著做，可能比實際長；晚幾幀才量得到，會重複送最近的 */
  gpu: [number, number][];
  /** 這台電腦、瀏覽器能不能量 GPU 時間 */
  gpuTiming: boolean;
}

const KEEP = 600;
/** 多久沒有來拿就停（毫秒） */
const IDLE_MS = 2000;

/** three.js 繪製器用到的部分（WebGPURenderer；兩個後端都有） */
interface RendererLike {
  info: {
    render: { drawCalls?: number; triangles: number };
    memory: { geometries: number; textures: number; total?: number };
    reset(): void;
  };
  hasFeature?(name: string): boolean;
  backend?: {
    trackTimestamp?: boolean;
    timestampQueryPool?: Record<string, unknown>;
    resolveTimestampsAsync?(type: string): Promise<number | undefined>;
  };
}

export class Profiler {
  private readonly names: ProfileChunk['systems'] = [];
  private readonly index = new Map<string, number>();
  private frames: ProfileFrame[] = [];
  private gpu: [number, number][] = [];
  private n = 0;
  private stopTimer: ReturnType<typeof setTimeout> | undefined;
  private detach: (() => void) | null = null;
  private gpuTiming = false;

  constructor(
    private readonly engine: Engine,
    private readonly now: () => number = () => performance.now(),
  ) {}

  get recording(): boolean {
    return this.detach !== null;
  }

  /** 拿 since 之後的幀（第一次會開始量測） */
  read(since: number): ProfileChunk {
    if (!this.detach) this.start();
    clearTimeout(this.stopTimer);
    this.stopTimer = setTimeout(() => this.stop(), IDLE_MS);
    return {
      systems: this.names,
      frames: this.frames.filter((f) => f.n > since),
      gpu: this.gpu.filter(([n]) => n > since - 60),
      gpuTiming: this.gpuTiming,
    };
  }

  stop(): void {
    clearTimeout(this.stopTimer);
    this.detach?.();
    this.detach = null;
    this.gpuTiming = false;
    this.frames = [];
    this.gpu = [];
  }

  private renderer(): RendererLike | null {
    try {
      const plugin = this.engine.getPlugin('render') as unknown as RenderPlugin | undefined;
      return (plugin?.renderer as unknown as RendererLike | undefined) ?? null;
    } catch {
      return null; // 還沒準備好
    }
  }

  private slot(phase: Phase, name: string): number {
    const key = `${phase}|${name}`;
    let i = this.index.get(key);
    if (i === undefined) {
      i = this.names.push({ name, phase }) - 1;
      this.index.set(key, i);
    }
    return i;
  }

  private start(): void {
    let renderer: RendererLike | null = null;
    let counts: ReturnType<typeof countDraws> | null = null;
    let offGpu: (() => void) | null = null;
    let started = 0;
    let fixedSteps = 0;
    let sums: number[] = [];
    const probe: LoopProbe = {
      begin: () => {
        // 分析器可能比繪製器早準備好（WebGPURenderer 非同步初始化）：每幀再試，直到都接上
        if (!renderer) {
          renderer = this.renderer();
          if (renderer) counts = countDraws(renderer.info);
        }
        if (renderer && !offGpu) offGpu = this.startGpu(renderer);
        started = this.now();
        fixedSteps = 0;
        sums = new Array(this.names.length).fill(0);
      },
      fixedStep: () => {
        fixedSteps++;
      },
      handler: (phase, name, ms) => {
        const i = this.slot(phase, name || '（沒有名稱）');
        sums[i] = (sums[i] ?? 0) + ms;
      },
      end: (time) => {
        const n = ++this.n;
        const draws = counts?.take();
        const memory = renderer?.info.memory;
        const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
        this.frames.push({
          n,
          interval: time.realDelta * 1000,
          cpu: this.now() - started,
          systems: Float32Array.from(sums, (v) => v ?? 0),
          fixedSteps,
          calls: draws?.calls ?? 0,
          triangles: draws?.triangles ?? 0,
          geometries: memory?.geometries ?? 0,
          textures: memory?.textures ?? 0,
          gpuBytes: memory?.total ?? 0,
          heap: heap?.usedJSHeapSize ?? null,
        });
        if (this.frames.length > KEEP) this.frames.shift();
        this.resolveGpu(renderer, n);
      },
    };
    this.engine.loop.probe = probe;
    this.detach = () => {
      if (this.engine.loop.probe === probe) this.engine.loop.probe = null;
      counts?.restore();
      offGpu?.();
    };
  }

  /** GPU 計時平常是關的（要多寫時間戳記）；支援時在量測期間打開。還沒初始化完時回傳 null（下一幀再試） */
  private startGpu(renderer: RendererLike): (() => void) | null {
    const backend = renderer.backend;
    try {
      if (!backend?.timestampQueryPool || !renderer.hasFeature?.('timestamp-query')) return () => {};
    } catch {
      return null;
    }
    const before = backend.trackTimestamp;
    backend.trackTimestamp = true;
    this.gpuTiming = true;
    return () => {
      backend.trackTimestamp = before;
    };
  }

  private resolving = false;
  private resolveGpu(renderer: RendererLike | null, n: number): void {
    const backend = renderer?.backend;
    // 上一次還沒回來：這一幀不量（時間戳記要從 GPU 讀回來，晚一兩幀）
    if (!this.gpuTiming || this.resolving || !backend?.resolveTimestampsAsync) return;
    this.resolving = true;
    backend
      .resolveTimestampsAsync('render')
      .then((ms) => {
        if (!this.detach || typeof ms !== 'number' || !(ms > 0)) return;
        this.gpu.push([n, ms]);
        if (this.gpu.length > KEEP) this.gpu.shift();
      })
      .catch(() => {
        this.gpuTiming = false;
      })
      .finally(() => {
        this.resolving = false;
      });
  }
}

/**
 * 一幀畫了多少。three.js 的統計會在幀和幀之間歸零（時間點不固定，效能監視器套件也會歸零），
 * 所以在歸零前先記下來；不改它原本的數字。
 */
export function countDraws(info: RendererLike['info']): {
  take(): { calls: number; triangles: number };
  restore(): void;
} {
  const original = info.reset;
  const read = () => ({ calls: info.render.drawCalls ?? 0, triangles: info.render.triangles });
  let seen = read();
  const sum = { calls: 0, triangles: 0 };
  const collect = () => {
    const now = read();
    sum.calls += now.calls - seen.calls;
    sum.triangles += now.triangles - seen.triangles;
    seen = now;
  };
  const reset = function (this: unknown) {
    collect();
    original.call(info);
    seen = read();
  };
  info.reset = reset;
  return {
    take() {
      collect();
      const out = { ...sum };
      sum.calls = sum.triangles = 0;
      return out;
    },
    restore() {
      if (info.reset === reset) info.reset = original;
    },
  };
}

/** 各階段的時間（毫秒），依 PHASES 的順序 */
export function phaseTimes(systems: ProfileChunk['systems'], frame: Pick<ProfileFrame, 'systems'>): number[] {
  const out = PHASES.map(() => 0);
  frame.systems.forEach((ms, i) => {
    const s = systems[i];
    if (s) out[PHASES.indexOf(s.phase)] += ms;
  });
  return out;
}
