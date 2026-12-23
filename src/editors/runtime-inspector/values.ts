/**
 * 元件的值 → 欄位。數值每秒更新好幾次，所以欄位只在「形狀」變了才重建（shapeOf），
 * 平常只更新顯示的值；正在輸入、拖曳的欄位不會被蓋掉。
 */
import type { DebugInput, DebugValue } from '../../scene/runtimeDebug';
import { numberField, vec3Field } from '../s3d-editor/fields/number';
import { h } from '../shared/dom';

export type Path = (string | number)[];

export interface ValueHost {
  /** 使用者改了值；done：這次操作結束 */
  change(path: Path, value: DebugInput, old: DebugInput): void;
  /** 還原成改之前的值（沒改過時是 undefined） */
  original(path: Path): DebugInput | undefined;
  revert(path: Path): void;
  /** 選另一個實體 */
  select(e: number): void;
  readonly readOnly: boolean;
}

export interface ValueView {
  el: HTMLElement;
  update(v: DebugValue): void;
}

/** 欄位的形狀：一樣時只要更新數值 */
export function shapeOf(v: DebugValue): string {
  switch (v.t) {
    case 'object':
      return `{${v.fields.map(([k, x]) => `${k}:${shapeOf(x)}`).join(',')}+${v.more}}`;
    case 'array':
      return `[${v.items.map(shapeOf).join(',')}+${v.more}]`;
    case 'vec':
      return `v${v.v.length}`;
    default:
      return v.t;
  }
}

/** 欄位目前的值（可以改的才有） */
export const inputOf = (v: DebugValue): DebugInput | undefined =>
  v.t === 'object' || v.t === 'array' || v.t === 'other' ? undefined : v.v;

/** 一個值的欄位（不含標籤） */
function editor(v: DebugValue, path: Path, host: ValueHost): ValueView {
  let current = v;
  const change = (value: DebugInput) => host.change(path, value, inputOf(current)!);
  const keep = (next: DebugValue) => {
    current = next;
  };
  if (v.t === 'number' && !host.readOnly) {
    const step = Math.abs(v.v) >= 100 ? 1 : 0.05;
    const f = numberField(v.v, change, { step, digits: 3 });
    const el = h('div', 'v-num');
    el.append(f.el);
    const link = h('button', 'icon-btn ghost', '→');
    link.title = '選這個實體';
    link.onclick = () => current.t === 'number' && host.select(current.v);
    link.hidden = !v.entity;
    el.append(link);
    return {
      el,
      update(next) {
        if (next.t !== 'number') return;
        keep(next);
        f.set(next.v);
        link.hidden = !next.entity;
      },
    };
  }
  if ((v.t === 'vec' || v.t === 'rotation') && !host.readOnly) {
    if (v.v.length === 3) {
      const f = vec3Field(v.v, change, { step: v.t === 'rotation' ? 1 : 0.05, digits: v.t === 'rotation' ? 1 : 3 });
      return {
        el: f.el,
        update(next) {
          if (next.t !== 'vec' && next.t !== 'rotation') return;
          keep(next);
          f.set(next.v);
        },
      };
    }
    const values = [...v.v];
    const el = h('div', 'f-vec3');
    const fields = values.map((n, i) =>
      numberField(
        n,
        (x) => {
          values[i] = x;
          change([...values]);
        },
        { step: 0.05, digits: 3, tag: 'XYZW'[i], tagClass: 'xyzw'[i] },
      ),
    );
    el.append(...fields.map((f) => f.el));
    return {
      el,
      update(next) {
        if (next.t !== 'vec') return;
        keep(next);
        next.v.forEach((n, i) => {
          values[i] = n;
          fields[i].set(n);
        });
      },
    };
  }
  if (v.t === 'bool' || v.t === 'string' || v.t === 'color') {
    const input = h('input', v.t === 'string' ? 'f-text' : '');
    input.type = v.t === 'bool' ? 'checkbox' : v.t === 'color' ? 'color' : 'text';
    input.disabled = host.readOnly;
    const show = (x: DebugValue) => {
      if (x.t === 'bool') input.checked = x.v;
      else if ((x.t === 'string' || x.t === 'color') && input.value !== x.v) input.value = x.v;
    };
    show(v);
    if (v.t === 'bool') input.onchange = () => change(input.checked);
    else if (v.t === 'color') input.oninput = () => change(input.value);
    else {
      input.onchange = () => change(input.value);
      input.onkeydown = (e) => {
        if (e.key === 'Enter') input.blur();
      };
    }
    return {
      el: input,
      update(next) {
        keep(next);
        if (document.activeElement !== input || next.t === 'bool') show(next);
      },
    };
  }
  // 只能看、指向別的實體：點了選它
  if (v.t === 'number' && v.entity) {
    const el = h('button', 'small-btn', `#${v.v}`);
    el.onclick = () => current.t === 'number' && host.select(current.v);
    return {
      el,
      update(next) {
        if (next.t !== 'number') return;
        keep(next);
        el.textContent = `#${next.v}`;
      },
    };
  }
  const el = h('span', 'v-other');
  const text = (x: DebugValue) =>
    x.t === 'number'
      ? String(Number(x.v.toFixed(3)))
      : x.t === 'vec' || x.t === 'rotation'
        ? x.v.map((n) => Number(n.toFixed(3))).join(', ')
        : x.t === 'other'
          ? x.v
          : '';
  el.textContent = text(v);
  return {
    el,
    update(next) {
      const t = text(next);
      if (el.textContent !== t) el.textContent = t;
    },
  };
}

/** 一個欄位（標籤＋值）；物件、陣列是可以收合的一段 */
export function valueRow(label: string, v: DebugValue, path: Path, host: ValueHost, depth = 0): ValueView {
  if (v.t === 'object' || v.t === 'array') {
    const items = v.t === 'object' ? v.fields : v.items.map((x, i) => [String(i), x] as [string, DebugValue]);
    const el = h('details', 'v-group');
    // 太長的陣列、太深的物件先收起來
    el.open = depth < 2 && items.length <= 12;
    const total = items.length + v.more;
    el.append(h('summary', '', `${label}${v.t === 'array' ? ` [${total}]` : total ? '' : ' {}'}`));
    const views = items.map(([k, x]) => valueRow(k, x, [...path, v.t === 'array' ? Number(k) : k], host, depth + 1));
    el.append(...views.map((x) => x.el));
    if (v.more) el.append(h('div', 'hint', `還有 ${v.more} 項沒有列出`));
    return {
      el,
      update(next) {
        if (next.t === 'object') next.fields.forEach(([, x], i) => views[i]?.update(x));
        else if (next.t === 'array') next.items.forEach((x, i) => views[i]?.update(x));
      },
    };
  }
  const el = h('div', 'v-row');
  const name = h('label', '', label);
  name.title = path.join('.');
  const view = editor(v, path, host);
  const undo = h('button', 'icon-btn ghost v-undo', '↺');
  undo.onclick = () => host.revert(path);
  el.append(name, view.el, undo);
  const mark = () => {
    const old = host.original(path);
    el.classList.toggle('changed', old !== undefined);
    undo.title =
      old === undefined ? '' : `還原成 ${Array.isArray(old) ? old.map((n) => +n.toFixed(3)).join(', ') : old}`;
  };
  mark();
  return {
    el,
    update(next) {
      view.update(next);
      mark();
    },
  };
}
