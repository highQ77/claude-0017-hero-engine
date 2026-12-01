/**
 * 從遊戲的原始碼找出自訂的行為樹節點（行為樹編輯器的節點清單「自訂」用）：
 *
 *   registerBTNode({
 *     type: 'attack',                       ← 檔案裡的節點種類
 *     category: 'action',                   ← condition 或 action
 *     title: '攻擊',
 *     description: '對目標造成傷害',
 *     params: {
 *       damage: { type: 'number', label: '傷害', default: 10, min: 0 },
 *       target: { type: 'target', label: '目標', default: '$target' },
 *     },
 *     tick(ctx) { … },
 *   });
 *
 * 只是讀文字找出來，不會執行遊戲的程式：type、category、title、description 與參數要直接寫成文字、數字、
 * true／false、null 或陣列（寫成變數、算式的看不到，編輯器裡顯示成沒有參數）。
 */

/** 找到的參數 */
export interface ScannedParam {
  type: string;
  label: string;
  default: unknown;
  hint?: string;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  optional?: boolean;
  options?: [string, string][];
  keyTypes?: string[];
}

/** 找到的自訂節點 */
export interface ScannedBTNode {
  type: string;
  category: 'condition' | 'action';
  title: string;
  description: string;
  params: Record<string, ScannedParam>;
  /** 檔案（相對於專案） */
  file: string;
  /** 所在的行（1 開始） */
  line: number;
}

/** 從 open（'{' 或 '['）開始找到對應的結尾，略過字串與註解；找不到時是 -1 */
function matching(text: string, open: number): number {
  const pairs: Record<string, string> = { '{': '}', '[': ']', '(': ')' };
  const stack: string[] = [];
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      i = text.indexOf('\n', i);
      if (i < 0) return -1;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
      if (i <= 0) return -1;
      continue;
    }
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === '}' || c === ']' || c === ')') {
      if (stack.pop() !== c) return -1;
      if (!stack.length) return i;
    }
  }
  return -1;
}

/** 物件字面值最外層的「鍵: 值」（值是原始文字） */
function topLevelEntries(obj: string): Map<string, string> {
  const out = new Map<string, string>();
  const body = obj.slice(1, -1);
  let i = 0;
  while (i < body.length) {
    const m = /^\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*\s*['"]?([A-Za-z_$][\w$]*)['"]?\s*:\s*/.exec(body.slice(i));
    if (!m) {
      // 不是「鍵: 值」（例如方法 tick(ctx) { … }）：跳到下一個最外層的逗號
      const next = nextComma(body, i);
      if (next < 0) break;
      i = next + 1;
      continue;
    }
    const start = i + m[0].length;
    const end = nextComma(body, start);
    out.set(m[1], body.slice(start, end < 0 ? body.length : end).trim());
    if (end < 0) break;
    i = end + 1;
  }
  return out;
}

/** 從 from 開始，最外層的下一個逗號（略過括號、字串）；沒有時是 -1 */
function nextComma(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '{' || c === '[' || c === '(' || c === '"' || c === "'" || c === '`') {
      if (c === '"' || c === "'" || c === '`') {
        for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++;
        continue;
      }
      const end = matching(text, i);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      if (nl < 0) return -1;
      i = nl;
      continue;
    }
    if (c === ',') return i;
  }
  return -1;
}

/** 字面值 → 值（文字、數字、布林、null、只有字面值的陣列）；不是字面值時是 undefined */
function literal(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  const t = raw.trim().replace(/\s+as\s+const$/, '');
  if (/^(['"]).*\1$/s.test(t)) return t.slice(1, -1).replace(/\\(['"\\])/g, '$1');
  if (/^`[^`$]*`$/.test(t)) return t.slice(1, -1);
  if (/^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(t)) return Number(t);
  if (t === 'true' || t === 'false') return t === 'true';
  if (t === 'null') return null;
  if (t === 'Infinity') return Infinity;
  if (t.startsWith('[') && t.endsWith(']')) {
    const items: unknown[] = [];
    const body = t.slice(1, -1);
    let i = 0;
    while (i < body.length && body.slice(i).trim()) {
      const end = nextComma(body, i);
      const v = literal(body.slice(i, end < 0 ? body.length : end));
      if (v === undefined) return undefined;
      items.push(v);
      if (end < 0) break;
      i = end + 1;
    }
    return items;
  }
  return undefined;
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const numOf = (v: unknown) => (typeof v === 'number' ? v : undefined);

/**
 * 找出一個檔案裡的 registerBTNode({ … })
 * @param text 原始碼
 * @param file 檔案路徑（相對於專案）
 */
export function scanBTNodes(text: string, file: string): ScannedBTNode[] {
  const out: ScannedBTNode[] = [];
  const re = /\bregisterBTNode\s*\(\s*\{/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const open = m.index + m[0].length - 1;
    const close = matching(text, open);
    if (close < 0) continue;
    const entries = topLevelEntries(text.slice(open, close + 1));
    const type = str(literal(entries.get('type')));
    const category = str(literal(entries.get('category')));
    if (!type || (category !== 'condition' && category !== 'action')) continue;
    const params: Record<string, ScannedParam> = {};
    const rawParams = entries.get('params');
    if (rawParams?.startsWith('{')) {
      for (const [name, raw] of topLevelEntries(rawParams)) {
        if (!raw.startsWith('{')) continue;
        const p = topLevelEntries(raw);
        const ptype = str(literal(p.get('type')));
        if (!ptype) continue;
        const options = literal(p.get('options'));
        const keyTypes = literal(p.get('keyTypes'));
        params[name] = {
          type: ptype,
          label: str(literal(p.get('label'))) ?? name,
          default: literal(p.get('default')) ?? null,
          ...(str(literal(p.get('hint'))) ? { hint: str(literal(p.get('hint'))) } : {}),
          ...(numOf(literal(p.get('min'))) !== undefined ? { min: numOf(literal(p.get('min'))) } : {}),
          ...(numOf(literal(p.get('max'))) !== undefined ? { max: numOf(literal(p.get('max'))) } : {}),
          ...(numOf(literal(p.get('step'))) !== undefined ? { step: numOf(literal(p.get('step'))) } : {}),
          ...(str(literal(p.get('unit'))) ? { unit: str(literal(p.get('unit'))) } : {}),
          ...(literal(p.get('optional')) === true ? { optional: true } : {}),
          ...(Array.isArray(options) ? { options: options as [string, string][] } : {}),
          ...(Array.isArray(keyTypes) ? { keyTypes: keyTypes as string[] } : {}),
        };
      }
    }
    out.push({
      type,
      category,
      title: str(literal(entries.get('title'))) ?? type,
      description: str(literal(entries.get('description'))) ?? '',
      params,
      file,
      line: text.slice(0, m.index).split('\n').length,
    });
  }
  return out;
}
