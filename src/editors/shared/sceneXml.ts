/**
 * 修改場景檔（XML 文字）的 <Settings>：只改那一段文字，註解、排版、其他內容都保留。
 * 地形編輯器（光線預覽「加到遊戲場景」）用；其他編輯器要寫場景設定時也用這裡。
 */

/** 元素的內容範圍（開始標籤之後、結束標籤之前） */
interface ElementBody {
  xml: string;
  start: number;
  end: number;
}

/**
 * 在 [lo, hi) 的範圍裡找 <name>（只找這一層的）；沒有時加在範圍的最後，自己結束的 <name .../> 改成有內容的
 * @param indent 這個元素的縮排
 */
function ensureElement(xml: string, lo: number, hi: number, name: string, indent: string): ElementBody {
  const re = new RegExp(`<${name}\\b[^>]*?(/?)>`, 'g');
  re.lastIndex = lo;
  const m = re.exec(xml);
  if (!m || m.index >= hi) {
    // 加在範圍的最後（去掉結尾的空白，下一行接回原本的縮排）
    let at = hi;
    while (at > lo && /\s/.test(xml[at - 1])) at--;
    const inserted = `\n${indent}<${name}>\n${indent}</${name}>`;
    const next = xml.slice(0, at) + inserted + xml.slice(at);
    const start = at + `\n${indent}<${name}>`.length;
    return { xml: next, start, end: start + `\n${indent}`.length };
  }
  if (m[1] === '/') {
    const open = m[0].replace(/\s*\/>$/, '>');
    const next = `${xml.slice(0, m.index)}${open}\n${indent}</${name}>${xml.slice(m.index + m[0].length)}`;
    const start = m.index + open.length;
    return { xml: next, start, end: start + `\n${indent}`.length };
  }
  const start = m.index + m[0].length;
  const end = xml.indexOf(`</${name}>`, start);
  if (end < 0) throw new Error(`場景檔的 <${name}> 沒有結束`);
  return { xml, start, end };
}

/**
 * 在場景檔（XML 文字）的 <Settings> 裡寫入一個設定（例如真實光影 environment、後製的 ao）：只改那一段文字，
 * 註解、排版、其他內容都保留。已經有同名的設定時換掉；沒有 <Settings> 時加在 <Scene> 裡。
 * key 是陣列時是巢狀的：['postfx', 'ao'] 寫成 <postfx><ao .../></postfx>，<postfx> 裡其他的效果保留
 * @param xml 場景檔的內容
 * @param key 設定的名稱（元素名稱），或巢狀的路徑
 * @param attrs 屬性（數字、布林、字串）
 */
export function setXmlSceneSetting(
  xml: string,
  key: string | readonly string[],
  attrs: Record<string, string | number | boolean>,
): string {
  const path = typeof key === 'string' ? [key] : [...key];
  const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const attrText = Object.entries(attrs)
    .map(([k, v]) => ` ${k}="${esc(String(v))}"`)
    .join('');
  const scene = /<Scene\b[^>]*>/.exec(xml);
  if (!scene) throw new Error('不是場景檔（找不到 <Scene>）');
  const sceneEnd = xml.lastIndexOf('</Scene>');
  if (sceneEnd < 0) throw new Error('場景檔的 <Scene> 沒有結束');
  // <Settings> 放在 <Scene> 的最前面（沒有時）：先找，沒有就插在開始標籤後面
  let body: ElementBody;
  if (/<Settings\b/.test(xml)) body = ensureElement(xml, 0, xml.length, 'Settings', '  ');
  else {
    const at = scene.index + scene[0].length;
    const next = `${xml.slice(0, at)}\n  <Settings>\n  </Settings>${xml.slice(at)}`;
    const start = at + '\n  <Settings>'.length;
    body = { xml: next, start, end: start + '\n  '.length };
  }
  let depth = 2;
  for (const name of path.slice(0, -1)) {
    body = ensureElement(body.xml, body.start, body.end, name, ' '.repeat(depth * 2));
    depth++;
  }
  const leaf = path[path.length - 1];
  const element = `<${leaf}${attrText}/>`;
  const inner = body.xml.slice(body.start, body.end);
  // 這一層已經有：換掉（自己結束的 <key .../> 或 <key ...>...</key>）
  const existing = new RegExp(`<${leaf}\\b[^>]*?(?:/>|>[\\s\\S]*?</${leaf}>)`).exec(inner);
  const indent = ' '.repeat(depth * 2);
  const nextInner = existing
    ? inner.slice(0, existing.index) + element + inner.slice(existing.index + existing[0].length)
    : `${inner.replace(/\s*$/, '')}\n${indent}${element}\n${' '.repeat((depth - 1) * 2)}`;
  return body.xml.slice(0, body.start) + nextInner + body.xml.slice(body.end);
}

/**
 * 在場景檔（XML 文字）的一個設定上寫一個屬性，裡面的子元素、其他屬性都保留（例如 <postfx src="…"> 換預設檔，
 * <postfx> 裡的 <bloom> 等照舊）；沒有這個設定時建立。value 為 undefined 時拿掉這個屬性
 * @param xml 場景檔的內容
 * @param key 設定的名稱（元素名稱）
 * @param name 屬性名稱
 * @param value 屬性的值
 */
export function setXmlSceneAttribute(
  xml: string,
  key: string,
  name: string,
  value: string | number | boolean | undefined,
): string {
  const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const settings = /<Settings\b[^>]*?(\/?)>/.exec(xml);
  const inSettings = settings && settings[1] !== '/';
  const lo = inSettings ? settings.index + settings[0].length : -1;
  const hi = inSettings ? xml.indexOf('</Settings>', lo) : -1;
  const m = inSettings && hi > 0 ? new RegExp(`<${key}\\b([^>]*?)(/?)>`).exec(xml.slice(lo, hi)) : null;
  if (!m) {
    if (value === undefined) return xml;
    return setXmlSceneSetting(xml, key, { [name]: value });
  }
  const start = lo + m.index;
  let attrs = m[1].replace(new RegExp(`\\s${name}="[^"]*"`), '');
  if (value !== undefined) attrs += ` ${name}="${esc(String(value))}"`;
  return `${xml.slice(0, start)}<${key}${attrs}${m[2]}>${xml.slice(start + m[0].length)}`;
}
