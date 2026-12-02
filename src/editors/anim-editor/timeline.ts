/**
 * 事件模式的時間軸：一個片段的長度攤開成一條尺規，上面是事件標記，紅線是播放位置。
 *
 * - 點尺規或空白處：播放位置移到那裡（拖曳可以一直移動，預覽停在那一格）
 * - 拖曳標記：改事件的時間（對齊 1/30 秒；按住 Alt 不對齊）；點一下選取
 * - 雙擊空白處：在那裡加一個事件
 * - 不編輯關鍵影格：動作本身在 Blender 做
 */
import type { AnimationEventDef } from '../../animation/eventsFile';
import { h } from '../shared/dom';
import { FPS, eventLabel, fmtTime, snapTime } from './events';
import type { Issue } from './model';

export interface TimelineEvents {
  /** 選取第幾個事件（null：取消選取） */
  select(index: number | null): void;
  /** 播放位置移到這裡（dragging：還在拖曳） */
  seek(time: number, dragging: boolean): void;
  /** 事件拖到新的時間（放開時） */
  moveEvent(index: number, time: number): void;
  /** 在這個時間加一個事件 */
  addEvent(time: number): void;
}

/** 左右的留白（px），讓 0 秒和結尾的標記不會被切掉 */
const PAD = 24;
/** 一個標記的文字大約佔多寬（排列高度用） */
const LABEL_W = 118;
const ROW_H = 26;

export class TimelineView {
  private readonly ruler: HTMLDivElement;
  private readonly track: HTMLDivElement;
  private readonly playhead: HTMLDivElement;
  private readonly info: HTMLDivElement;
  private clip: string | null = null;
  private duration = 0;
  private list: readonly AnimationEventDef[] = [];
  private selected: number | null = null;
  private issues: readonly Issue[] = [];
  private markers: HTMLDivElement[] = [];
  private time = 0;

  constructor(
    private readonly root: HTMLElement,
    private readonly events: TimelineEvents,
  ) {
    root.classList.add('timeline');
    this.info = h('div', 'tl-info');
    const body = h('div', 'tl-body');
    this.ruler = h('div', 'tl-ruler');
    this.track = h('div', 'tl-track');
    this.playhead = h('div', 'tl-playhead');
    body.append(this.ruler, this.track, this.playhead);
    root.append(this.info, body);
    // 尺規或空白處：移動播放位置（拖曳）
    const scrub = (e: PointerEvent) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest('.tl-marker')) return;
      if (!this.duration) return;
      e.preventDefault();
      const el = e.currentTarget as HTMLElement;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        /* 指標已經不在了 */
      }
      const at = (ev: PointerEvent) => this.timeAt(ev.clientX, !ev.altKey);
      this.events.seek(at(e), true);
      if (e.target === this.track) this.events.select(null);
      const move = (ev: PointerEvent) => this.events.seek(at(ev), true);
      const up = (ev: PointerEvent) => {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        this.events.seek(at(ev), false);
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
    };
    this.ruler.addEventListener('pointerdown', scrub);
    this.track.addEventListener('pointerdown', scrub);
    this.track.addEventListener('dblclick', (e) => {
      if ((e.target as HTMLElement).closest('.tl-marker') || !this.duration) return;
      this.events.addEvent(this.timeAt(e.clientX, !e.altKey));
    });
    new ResizeObserver(() => this.draw()).observe(root);
  }

  /**
   * 顯示一個片段
   * @param clip 片段名稱（null：還沒選）
   * @param duration 片段長度（秒；模型裡沒有這個片段時用事件的最後時間）
   * @param list 這個片段的事件（依時間排序）
   * @param selected 選取的事件
   * @param issues 這個片段的問題
   */
  render(
    clip: string | null,
    duration: number,
    list: readonly AnimationEventDef[],
    selected: number | null,
    issues: readonly Issue[],
  ): void {
    this.clip = clip;
    this.duration = duration;
    this.list = list;
    this.selected = selected;
    this.issues = issues;
    this.draw();
  }

  /**
   * 播放位置（每幀呼叫）
   * @param time 片段的時間（秒）
   */
  setTime(time: number): void {
    this.time = time;
    this.placePlayhead();
  }

  /**
   * 事件觸發了：標記閃一下
   * @param index 第幾個事件
   */
  flash(index: number): void {
    const m = this.markers[index];
    if (!m) return;
    m.classList.remove('fired');
    void m.offsetWidth;
    m.classList.add('fired');
  }

  private get width(): number {
    return Math.max(1, this.root.clientWidth - PAD * 2);
  }

  private xOf(t: number): number {
    return PAD + (this.duration > 0 ? (t / this.duration) * this.width : 0);
  }

  private timeAt(clientX: number, snap: boolean): number {
    const r = this.ruler.getBoundingClientRect();
    const t = ((clientX - r.left - PAD) / this.width) * this.duration;
    const clamped = Math.min(this.duration, Math.max(0, t));
    return snap ? Math.min(snapTime(clamped), this.duration) : clamped;
  }

  private placePlayhead(): void {
    this.playhead.hidden = !this.duration;
    this.playhead.style.left = `${this.xOf(Math.min(this.time, this.duration))}px`;
    const frame = Math.round(this.time * FPS);
    this.playhead.dataset.label = `${fmtTime(this.time)}s · ${frame}`;
  }

  private draw(): void {
    this.ruler.replaceChildren();
    this.track.replaceChildren();
    this.markers = [];
    if (!this.clip) {
      this.info.textContent = '在左邊選一個片段';
      this.playhead.hidden = true;
      return;
    }
    const frames = Math.round(this.duration * FPS);
    this.info.textContent = `${this.clip}　${fmtTime(this.duration)} 秒 · ${frames} 格（每秒 ${FPS} 格）　${this.list.length} 個事件`;
    if (!this.duration) {
      this.playhead.hidden = true;
      return;
    }
    // 尺規：主要刻度至少相隔 56px，格刻度至少 5px 才畫
    const pxPerSec = this.width / this.duration;
    const major = [0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5, 10].find((s) => s * pxPerSec >= 56) ?? 10;
    const minor = pxPerSec / FPS >= 5 ? 1 / FPS : major / 5;
    for (let t = 0; t <= this.duration + 1e-6; t += minor) {
      const isMajor = Math.abs(t / major - Math.round(t / major)) < 1e-6;
      const tick = h('div', `tl-tick${isMajor ? ' major' : ''}`);
      tick.style.left = `${this.xOf(t)}px`;
      if (isMajor) tick.dataset.label = fmtTime(t);
      this.ruler.append(tick);
    }
    const end = h('div', 'tl-end');
    end.style.left = `${this.xOf(this.duration)}px`;
    end.title = '片段結尾';
    this.ruler.append(end);

    // 標記：文字會重疊時往下一排
    const rowsEnd: number[] = [];
    this.list.forEach((ev, i) => {
      const x = this.xOf(ev.time);
      let row = rowsEnd.findIndex((r) => r <= x);
      if (row < 0) row = rowsEnd.length;
      rowsEnd[row] = x + LABEL_W;
      const level = this.issues.some((p) => p.event === i && p.level === 'error')
        ? 'error'
        : this.issues.some((p) => p.event === i)
          ? 'warn'
          : '';
      const m = h('div', `tl-marker${i === this.selected ? ' selected' : ''}${level ? ` issue-${level}` : ''}`);
      m.style.left = `${Math.min(x, this.xOf(this.duration) + 12)}px`;
      m.style.top = `${6 + row * ROW_H}px`;
      m.append(h('span', 'dot'), h('span', 'lbl', eventLabel(ev)));
      m.title = [
        `${ev.name}　${fmtTime(ev.time)} 秒（第 ${Math.round(ev.time * FPS)} 格）`,
        ev.int !== undefined ? `整數 ${ev.int}` : '',
        ev.float !== undefined ? `小數 ${ev.float}` : '',
        ev.string ? `文字 ${ev.string}` : '',
        ev.sound ? `音效 ${ev.sound}` : '',
        ...this.issues.filter((p) => p.event === i).map((p) => p.message),
        '拖曳改時間（Alt：不對齊格）',
      ]
        .filter(Boolean)
        .join('\n');
      m.addEventListener('pointerdown', (e) => this.dragMarker(e, i, m));
      this.track.append(m);
      this.markers.push(m);
    });
    this.track.style.minHeight = `${Math.max(3, rowsEnd.length + 1) * ROW_H + 12}px`;
    this.placePlayhead();
  }

  private dragMarker(e: PointerEvent, index: number, m: HTMLDivElement): void {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    try {
      m.setPointerCapture(e.pointerId);
    } catch {
      /* 指標已經不在了 */
    }
    const sx = e.clientX;
    let moved = false;
    let time = this.list[index].time;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - sx) < 3) return;
      moved = true;
      time = this.timeAt(ev.clientX, !ev.altKey);
      m.style.left = `${this.xOf(time)}px`;
      m.querySelector('.lbl')!.textContent = `${fmtTime(time)}s`;
      this.events.seek(time, true);
    };
    const up = () => {
      m.removeEventListener('pointermove', move);
      m.removeEventListener('pointerup', up);
      m.removeEventListener('pointercancel', up);
      if (moved) this.events.moveEvent(index, time);
      else {
        this.events.select(index);
        this.events.seek(this.list[index]?.time ?? time, false);
      }
    };
    m.addEventListener('pointermove', move);
    m.addEventListener('pointerup', up);
    m.addEventListener('pointercancel', up);
  }
}
