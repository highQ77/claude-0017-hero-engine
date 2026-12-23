/**
 * 修改場景檔（XML 文字）的實體：只換掉變了的元件、覆蓋、名稱，註解、排版、其他內容都保留。
 * 執行期檢查器寫回場景檔用。整個重寫（stringifySceneXml）會弄丟註解。
 */
import { type PrefabOverride, type SceneFileData, parseSceneFile, stringifySceneXml } from '../../scene';

/** 原始文字裡的一個元素 */
interface Tag {
  tag: string;
  attrs: Record<string, string>;
  /** 整個元素的範圍 */
  start: number;
  end: number;
  /** 開始標籤結束的位置（> 的後面） */
  openEnd: number;
  selfClosing: boolean;
  children: Tag[];
}

const unescape = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');
const escape = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 元素與位置；標籤對不起來時是 null */
function scan(xml: string): Tag | null {
  const re =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<\/([\w.-]+)\s*>|<([\w.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
  const root: Tag = { tag: '', attrs: {}, start: 0, end: xml.length, openEnd: 0, selfClosing: false, children: [] };
  const stack = [root];
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    if (m[1]) {
      const top = stack.pop()!;
      if (top.tag !== m[1] || !stack.length) return null;
      top.end = re.lastIndex;
    } else if (m[2]) {
      const attrs: Record<string, string> = {};
      for (const a of m[3].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = unescape(a[2] ?? a[3]);
      const t: Tag = {
        tag: m[2],
        attrs,
        start: m.index,
        end: re.lastIndex,
        openEnd: re.lastIndex,
        selfClosing: m[4] === '/',
        children: [],
      };
      stack.at(-1)!.children.push(t);
      if (!t.selfClosing) stack.push(t);
    }
  }
  return stack.length === 1 ? root : null;
}

const SPECIAL = new Set(['Entity', 'Override']);
const keyOf = (t: Tag) => (t.tag === '_' ? t.attrs.key : t.tag);

function findEntity(root: Tag, id: string): Tag | undefined {
  for (const c of root.children) {
    if (c.tag !== 'Entity' && c.tag !== 'Scene') continue;
    const found = c.tag === 'Entity' && c.attrs.id === id ? c : findEntity(c, id);
    if (found) return found;
  }
  return undefined;
}

/** 這個位置那一行的縮排 */
function indentAt(xml: string, pos: number): string {
  const line = xml.lastIndexOf('\n', pos - 1) + 1;
  return /^[ \t]*/.exec(xml.slice(line, pos))![0];
}

/** 拿掉一個元素；自己佔一整行時連那一行一起拿掉 */
function cut(xml: string, t: Tag): string {
  const line = xml.lastIndexOf('\n', t.start - 1) + 1;
  const next = xml.indexOf('\n', t.end);
  const alone = !xml.slice(line, t.start).trim() && next !== -1 && !xml.slice(t.end, next).trim();
  return alone ? xml.slice(0, line) + xml.slice(next + 1) : xml.slice(0, t.start) + xml.slice(t.end);
}

/** 一個實體的內容寫成文字（每行沒有共同的縮排） */
function bodyLines(entity: {
  components?: Record<string, unknown>;
  overrides?: Record<string, PrefabOverride>;
}): string[] {
  const xml = stringifySceneXml({
    format: 'hero-scene',
    version: 1,
    entities: [{ id: 'x', ...(entity.overrides ? { prefab: 'x' } : {}), ...entity }],
  });
  const lines = xml.trimEnd().split('\n');
  return lines.slice(2, -2).map((l) => l.slice(4));
}

/** 換掉、加上、拿掉容器（實體或 Override）裡的一段；lines 是 null 時拿掉 */
function setChild(xml: string, box: Tag, old: Tag | undefined, lines: string[] | null, after: Tag | undefined): string {
  if (old) {
    if (!lines) return cut(xml, old);
    const indent = indentAt(xml, old.start);
    return xml.slice(0, old.start) + lines.join(`\n${indent}`) + xml.slice(old.end);
  }
  if (!lines) return xml;
  const outer = indentAt(xml, box.start);
  const text = lines.map((l) => `\n${outer}  ${l}`).join('');
  if (box.selfClosing) {
    const open = xml.slice(box.start, box.end).replace(/\s*\/>$/, '>');
    return `${xml.slice(0, box.start)}${open}${text}\n${outer}</${box.tag}>${xml.slice(box.end)}`;
  }
  const at = after?.end ?? box.openEnd;
  // 開始標籤後面直接就是結束標籤（同一行）：結束標籤移到下一行
  const rest = xml.slice(at);
  return xml.slice(0, at) + text + (rest.startsWith('</') ? `\n${outer}` : '') + rest;
}

function setName(xml: string, t: Tag, name: string | undefined): string {
  const open = xml.slice(t.start, t.openEnd);
  const re = /\s+name\s*=\s*(?:"[^"]*"|'[^']*')/;
  const attr = name === undefined ? '' : ` name="${escape(name)}"`;
  const next = re.test(open)
    ? open.replace(re, () => attr)
    : open.replace(/\s(?:id|target)\s*=\s*(?:"[^"]*"|'[^']*')/, (m) => m + attr);
  return xml.slice(0, t.start) + next + xml.slice(t.openEnd);
}

/** 內容一樣（不管鍵的順序） */
export function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  return (
    ka.length === kb.length &&
    ka.every((k) => sameData((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}

/** 元件（實體的，或 Override 裡的）：只換掉不一樣的 */
function patchComponents(
  xml: string,
  find: (xml: string) => Tag | undefined,
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string {
  let out = xml;
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (sameData(before[name], after[name]) && name in before === name in after) continue;
    const box = find(out);
    if (!box) throw new Error('找不到實體');
    const list = box.children.filter((c) => !SPECIAL.has(c.tag));
    const lines = name in after ? bodyLines({ components: { [name]: after[name] } }) : null;
    out = setChild(
      out,
      box,
      list.find((c) => keyOf(c) === name),
      lines,
      list.at(-1),
    );
  }
  return out;
}

/**
 * 場景檔的文字改成 next 的內容，只動變了的地方。
 * 可以處理：元件、覆蓋、名稱的修改，與刪除實體。其他的改變（加實體、改父子、設定）或改完對不上時回傳 null，
 * 呼叫的人要整個重寫。
 * @param xml 原本的文字
 * @param next 要變成的內容
 */
export function patchSceneXml(xml: string, next: SceneFileData): string | null {
  const old = parseSceneFile(xml);
  const nextById = new Map(next.entities.map((e) => [e.id, e]));
  let out = xml;
  const entity = (id: string) => (text: string) => {
    const root = scan(text);
    return root ? findEntity(root, id) : undefined;
  };
  try {
    for (const a of old.entities) {
      const b = nextById.get(a.id);
      const find = entity(a.id);
      if (!b) {
        // 父節點已經拿掉時一起不見了
        const t = find(out);
        if (t) out = cut(out, t);
        continue;
      }
      if (a.name !== b.name) out = setName(out, find(out)!, b.name);
      out = patchComponents(out, find, a.components ?? {}, b.components ?? {});
      for (const key of new Set([...Object.keys(a.overrides ?? {}), ...Object.keys(b.overrides ?? {})])) {
        const oa = a.overrides?.[key];
        const ob = b.overrides?.[key];
        if (sameData(oa, ob)) continue;
        const override = (text: string) =>
          find(text)?.children.find((c) => c.tag === 'Override' && c.attrs.target === key);
        if (oa && ob) {
          if (oa.name !== ob.name) out = setName(out, override(out)!, ob.name);
          out = patchComponents(out, override, oa.components ?? {}, ob.components ?? {});
        } else {
          const box = find(out)!;
          const siblings = box.children.filter((c) => c.tag !== 'Entity');
          out = setChild(out, box, override(out), ob ? bodyLines({ overrides: { [key]: ob } }) : null, siblings.at(-1));
        }
      }
    }
    const { prefabs: _, ...want } = next;
    const { prefabs: __, ...got } = parseSceneFile(out);
    return sameData(got, want) ? out : null;
  } catch {
    return null;
  }
}
