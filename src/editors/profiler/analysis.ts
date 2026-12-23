/** 效能分析器的計算：統計、系統排行、最佳化建議（不碰畫面，可以測試） */
import type { Phase } from '../../core/Loop';
import type { ProfileFrame } from '../../scene/profiler';
import type { ProfileScene } from '../../scene/profilerScene';

export interface SystemInfo {
  name: string;
  phase: Phase;
}

export interface Summary {
  frames: number;
  fps: number;
  /** 幀間隔（毫秒）：平均、第 95 百分位 */
  interval: number;
  interval95: number;
  /** 中位數：載入時的一次大停頓不影響（建議用它判斷） */
  intervalMid: number;
  cpuMid: number;
  cpu: number;
  cpu95: number;
  gpu: number | null;
  gpuMid: number | null;
  /** 比目標慢一半以上的幀佔多少（0～1） */
  dropped: number;
  calls: number;
  triangles: number;
  fixedSteps: number;
}

const mean = (list: number[]) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);

/** 第 p 百分位（0～1） */
export function percentile(list: number[], p: number): number {
  if (!list.length) return 0;
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

/** 這一幀算不算掉幀：比目標慢一半以上 */
export const isDropped = (interval: number, budget: number): boolean => interval > budget * 1.5;

export function summarize(frames: ProfileFrame[], gpu: ReadonlyMap<number, number>, budget: number): Summary {
  // 遊戲開始、恢復後的第一幀沒有間隔
  const intervals = frames.map((f) => f.interval).filter((ms) => ms > 0);
  const cpu = frames.map((f) => f.cpu);
  const gpuMs = frames.flatMap((f) => gpu.get(f.n) ?? []);
  const interval = mean(intervals);
  return {
    frames: frames.length,
    fps: interval > 0 ? 1000 / interval : 0,
    interval,
    interval95: percentile(intervals, 0.95),
    intervalMid: percentile(intervals, 0.5),
    cpuMid: percentile(cpu, 0.5),
    cpu: mean(cpu),
    cpu95: percentile(cpu, 0.95),
    gpu: gpuMs.length ? mean(gpuMs) : null,
    gpuMid: gpuMs.length ? percentile(gpuMs, 0.5) : null,
    dropped: intervals.length ? intervals.filter((ms) => isDropped(ms, budget)).length / intervals.length : 0,
    calls: mean(frames.map((f) => f.calls)),
    triangles: mean(frames.map((f) => f.triangles)),
    fixedSteps: mean(frames.map((f) => f.fixedSteps)),
  };
}

export interface SystemStat extends SystemInfo {
  avg: number;
  /** 中位數（建議用它判斷） */
  mid: number;
  max: number;
  /** 佔全部系統時間的比例（0～1） */
  share: number;
}

/** 各系統的平均與最長時間，慢的在前面 */
export function systemStats(systems: readonly SystemInfo[], frames: ProfileFrame[]): SystemStat[] {
  const stats = systems.map((s) => ({ ...s, avg: 0, mid: 0, max: 0, share: 0 }));
  for (const f of frames)
    f.systems.forEach((ms, i) => {
      if (!stats[i]) return;
      stats[i].avg += ms / frames.length;
      stats[i].max = Math.max(stats[i].max, ms);
    });
  const total = stats.reduce((sum, s) => sum + s.avg, 0);
  stats.forEach((s, i) => {
    s.share = total ? s.avg / total : 0;
    s.mid = percentile(
      frames.map((f) => f.systems[i] ?? 0),
      0.5,
    );
  });
  return stats.sort((a, b) => b.avg - a.avg);
}

/**
 * 一直增加嗎：比較前三分之一與後三分之一的最低點（記憶體回收會讓數字上上下下，看最低點才準）。
 * 回傳增加了多少；沒有持續增加時是 0
 */
export function growth(values: number[]): number {
  const third = Math.floor(values.length / 3);
  if (third < 20) return 0;
  const low = [0, 1, 2].map((i) => Math.min(...values.slice(i * third, (i + 1) * third)));
  return low[0] < low[1] && low[1] < low[2] ? low[2] - low[0] : 0;
}

export type Level = 'serious' | 'warning' | 'info';

export interface Advice {
  /** 同一個建議的代號（數字變了也不變） */
  id: string;
  level: Level;
  title: string;
  detail: string;
  /** 相關的實體（按了在遊戲裡框出來） */
  entities?: number[];
}

const MB = 1048576;
/** 沒有名稱的用形狀與編號 */
export const labelOf = (x: { name: string; shape?: string; e: number | null }): string =>
  x.name || [x.shape, x.e === null ? '' : `#${x.e}`].filter(Boolean).join(' ');
export const fmtMs = (ms: number): string => (ms >= 10 ? ms.toFixed(1) : ms.toFixed(2));
export const fmtCount = (n: number): string =>
  n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${(n / 1e3).toFixed(0)}K` : Math.round(n).toLocaleString('en-US');
export const fmtBytes = (b: number): string =>
  b >= 1024 * MB
    ? `${(b / 1024 / MB).toFixed(2)} GB`
    : b >= MB
      ? `${(b / MB).toFixed(b >= 100 * MB ? 0 : 1)} MB`
      : `${Math.ceil(b / 1024)} KB`;

export type MemorySample = Pick<ProfileFrame, 'heap' | 'geometries' | 'textures'>;

export interface AdviceInput {
  summary: Summary;
  systems: SystemStat[];
  /** 每秒一筆，最近幾分鐘（看記憶體有沒有一直增加；至少一分鐘才判斷） */
  history: MemorySample[];
  scene: ProfileScene | null;
  /** 一幀的時間預算（毫秒） */
  budget: number;
}

const ORDER: Record<Level, number> = { serious: 0, warning: 1, info: 2 };

/**
 * 依量到的結果給建議。門檻是一般的經驗值；跑得順時，場景的問題只列成參考（info）。
 */
export function advise({ summary: s, systems, history, scene, budget }: AdviceInput): Advice[] {
  if (s.frames < 30) return [];
  const out: Advice[] = [];
  const slow = s.intervalMid > budget * 1.1;
  // GPU 時間是每一趟相加，各趟可能重疊、數字偏大：真的跟不上時才當作 GPU 的問題
  const gpuBusy = slow && s.gpuMid !== null && s.gpuMid > budget * 0.7;
  const cpuBusy = s.cpuMid > budget * 0.7;
  /** 場景的問題：真的慢才是警告 */
  const level: Level = slow || gpuBusy || cpuBusy ? 'warning' : 'info';
  const fps = Math.round(1000 / budget);

  if (slow) {
    const cpu = s.cpuMid >= (s.gpuMid ?? 0) || s.cpuMid > s.intervalMid * 0.8;
    const busy = Math.max(s.cpuMid, s.gpuMid ?? 0);
    const top = systems.reduce<SystemStat | null>((a, b) => (a && a.mid >= b.mid ? a : b), null);
    if (busy > budget * 0.7)
      out.push({
        id: 'bottleneck',
        level: 'serious',
        title: `${cpu ? 'CPU' : 'GPU'} 跟不上 ${fps} FPS`,
        detail: cpu
          ? `每幀 CPU ${fmtMs(s.cpuMid)} ms${top ? `，最久的是「${top.name}」（${fmtMs(top.mid)} ms）` : ''}。先看系統排行，降低解析度幫助不大。`
          : `每幀 GPU ${fmtMs(s.gpuMid!)} ms、CPU ${fmtMs(s.cpuMid)} ms。先降低解析度、陰影、後製與透明的面積，改程式幫助不大。`,
      });
    else
      out.push({
        id: 'elsewhere',
        level: 'warning',
        title: '慢的地方不在引擎量得到的範圍',
        detail: `大約 ${(1000 / s.intervalMid).toFixed(0)} FPS，但每幀 CPU 只有 ${fmtMs(s.cpuMid)} ms${s.gpuMid === null ? '（這裡量不到 GPU 時間，可能是 GPU）' : `、GPU ${fmtMs(s.gpuMid)} ms`}。也可能是螢幕更新率、省電模式、遊戲自己的 requestAnimationFrame 或網頁元素。`,
      });
  } else if (s.dropped > 0.02)
    out.push({
      id: 'spikes',
      level: 'warning',
      title: `偶爾卡頓：${(s.dropped * 100).toFixed(0)}% 的幀太慢`,
      detail:
        '大部分跟得上，但有突然變慢的幀。點圖上標記掉幀的位置，看那一幀哪個系統特別久；常見的是載入、第一次出現的材質編譯、大量產生物件。',
    });

  for (const x of systems) {
    if (x.name.endsWith('render-draw') || x.mid < budget * 0.25) continue;
    out.push({
      id: `system:${x.phase}:${x.name}`,
      level: x.mid > budget * 0.5 ? 'serious' : 'warning',
      title: `「${x.name}」每幀 ${fmtMs(x.mid)} ms`,
      detail: `佔一幀預算的 ${((x.mid / budget) * 100).toFixed(0)}%。可以不用每幀做的改成隔幾幀做一次，或減少要處理的實體。`,
    });
  }
  if (s.fixedSteps > 1.5 && slow)
    out.push({
      id: 'fixed',
      level: 'warning',
      title: `固定步長每幀跑 ${s.fixedSteps.toFixed(1)} 次`,
      detail: '畫面變慢時物理要多跑幾次才追得上，會更慢。簡化碰撞形狀，或把 fixedDelta 調大。',
    });

  const heap = growth(history.flatMap((f) => f.heap ?? []));
  if (heap > 20 * MB)
    out.push({
      id: 'heap',
      level: 'warning',
      title: `JS 記憶體一直增加（最近 ${history.length} 秒 +${fmtBytes(heap)}）`,
      detail: '可能每幀都在建立物件，或有清單只加不減。這個數字包含分析器自己的頁面，遊戲開久一點再確認。',
    });
  const gpuObjects = Math.max(growth(history.map((f) => f.geometries)), growth(history.map((f) => f.textures)));
  if (gpuObjects >= 10)
    out.push({
      id: 'leak',
      level: 'warning',
      title: `幾何或貼圖一直增加（+${gpuObjects}）`,
      detail: '用程式建立的幾何、貼圖不用時要 dispose()，或用描述（{ box: 1 }）讓引擎共用與釋放。',
    });

  if (scene) out.push(...sceneAdvice(scene, s, level, gpuBusy));
  return out.sort((a, b) => ORDER[a.level] - ORDER[b.level]);
}

function sceneAdvice(scene: ProfileScene, s: Summary, level: Level, gpuBusy: boolean): Advice[] {
  const out: Advice[] = [];
  const ids = (list: { e: number | null }[]) => list.flatMap((x) => x.e ?? []).slice(0, 5);
  const names = (list: { name: string; shape?: string; e: number | null }[]) =>
    list
      .slice(0, 3)
      .map((x) => `「${labelOf(x)}」`)
      .join('、');

  const repeats = scene.repeats.filter((r) => r.count >= 20);
  if (repeats.length) {
    const count = repeats.reduce((sum, r) => sum + r.count, 0);
    out.push({
      id: 'instances',
      level: count >= 200 ? level : 'info',
      title: `${count} 個網格可以合併成 ${repeats.length} 次繪製`,
      detail: `同樣的幾何與材質各自畫一次，最多的是${repeats[0].name ? `「${repeats[0].name}」` : ''} ${repeats[0].count} 個。不會各自動的合併成一個網格；會動的用 THREE.InstancedMesh（放進 SceneObject）。`,
      entities: repeats[0].entities,
    });
  }
  if (s.calls > 1000)
    out.push({
      id: 'calls',
      level,
      title: `每幀 ${fmtCount(s.calls)} 次繪製呼叫`,
      detail:
        '每一次都要花 CPU 時間準備。共用材質、合併不會動的網格，看不到的物件不要畫。陰影會讓投射陰影的物件再畫一次。',
    });

  const heavy = scene.objects.filter((o) => o.triangles > 100_000).sort((a, b) => b.triangles - a.triangles);
  if (heavy.length)
    out.push({
      id: 'triangles',
      level: s.triangles > 2e6 ? level : 'info',
      title: `${heavy.length} 個物件超過 10 萬個三角形`,
      detail: `最多的是${names(heavy)}（${fmtCount(heavy[0].triangles)}）。減面，或用 create.lod 讓遠處換簡單的模型。`,
      entities: ids(heavy),
    });

  const big = scene.textures.filter((t) => Math.max(t.width, t.height) > 2048).sort((a, b) => b.bytes - a.bytes);
  if (big.length)
    out.push({
      id: 'big-textures',
      level,
      title: `${big.length} 張貼圖超過 2048`,
      detail: `最大的是「${big[0].name}」（${big[0].width}×${big[0].height}，${fmtBytes(big[0].bytes)}）。邊長減半，記憶體剩四分之一。`,
    });
  const loose = scene.textures.filter((t) => !t.compressed && t.width * t.height >= 1024 * 1024);
  const looseBytes = loose.reduce((sum, t) => sum + t.bytes, 0);
  if (looseBytes > 128 * MB)
    out.push({
      id: 'compress',
      level: 'info',
      title: `沒有壓縮的大貼圖佔 ${fmtBytes(looseBytes)}`,
      detail: `${loose.length} 張。改用 KTX2，在 GPU 上大約是四分之一到八分之一的大小。`,
    });

  const passes = scene.lights.reduce((sum, l) => sum + l.shadowPasses, 0);
  if (passes >= 4) {
    const casting = scene.lights.filter((l) => l.castShadow).sort((a, b) => b.shadowPasses - a.shadowPasses);
    out.push({
      id: 'shadows',
      level,
      title: `陰影每幀要把場景多畫 ${passes} 趟`,
      detail: `${casting.length} 盞燈有陰影：${names(casting)}。點光源一盞就要 6 趟；只留主要的燈，小東西關掉 castShadow。`,
      entities: ids(casting),
    });
  }
  const maps = scene.lights.filter((l) => l.shadowMapSize > 2048);
  if (maps.length)
    out.push({
      id: 'shadow-size',
      level: gpuBusy ? 'warning' : 'info',
      title: `${maps.length} 盞燈的陰影貼圖超過 2048`,
      detail: `${names(maps)}。把 shadowMapSize 降到 2048 以下，或縮小陰影的範圍。`,
      entities: ids(maps),
    });

  const glass = scene.objects.filter((o) => o.transmission && o.inView);
  if (glass.length)
    out.push({
      id: 'transmission',
      level: gpuBusy ? 'warning' : 'info',
      title: `${glass.length} 個物件用透光材質（transmission）`,
      detail: `${names(glass)}。要先把後面的場景另外畫一次；不需要折射時改用 opacity。`,
      entities: ids(glass),
    });

  if (scene.width * scene.height > 4e6 && (gpuBusy || (s.gpuMid === null && level === 'warning')))
    out.push({
      id: 'resolution',
      level: 'warning',
      title: `繪製 ${scene.width}×${scene.height}（像素比 ${+scene.pixelRatio.toFixed(2)}）`,
      detail: scene.adaptive
        ? '已經開了自動調整解析度；還是太慢時調低 minPixelRatio，或減少後製。'
        : 'RenderPlugin 的 pixelRatio 設 1.5 以下，或開 adaptiveResolution，跟不上時自動降低。',
    });
  return out;
}
