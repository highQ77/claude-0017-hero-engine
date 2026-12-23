/** 在場景檔、預製物件、程序生成、布娃娃設定檔、程式裡找出與替換碰撞層、物理材質的名稱（純文字處理，可以單獨測試） */

export type PhysicsNameKind = 'layer' | 'material';
/** 改名（to 空字串：拿掉，改回預設） */
export interface PhysicsRename {
  kind: PhysicsNameKind;
  from: string;
  to: string;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** JSON 文字裡，每個 "Collider": { … } 的範圍（不含裡面的字串造成的誤判） */
function colliderBlocks(text: string): [number, number][] {
  const out: [number, number][] = [];
  for (const m of text.matchAll(/"Collider"\s*:\s*\{/g)) {
    const start = m.index! + m[0].length;
    let depth = 1;
    let i = start;
    for (; i < text.length && depth > 0; i++) {
      const c = text[i];
      if (c === '"') for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      if (c === '{') depth++;
      else if (c === '}') depth--;
    }
    out.push([start, i]);
  }
  return out;
}

/** 對檔案裡每個 Collider（XML 的元素、JSON 的物件）與布娃娃設定的文字做替換 */
function mapColliders(path: string, text: string, fn: (part: string, xml: boolean) => string): string {
  if (path.endsWith('.ragdoll.json')) return fn(text, false);
  // 程序生成設定檔：只有最外層的 layer（縮排兩格）
  if (path.endsWith('.procgen.json')) return text.replace(/^ {2}"layer"\s*:\s*"[^"]*"/m, (s) => fn(s, false));
  if (/\.xml$/i.test(path)) return text.replace(/<Collider\b[^>]*>/g, (tag) => fn(tag, true));
  let out = '';
  let at = 0;
  for (const [a, b] of colliderBlocks(text)) {
    out += text.slice(at, a) + fn(text.slice(a, b), false);
    at = b;
  }
  return out + text.slice(at);
}

/** 檔案裡的碰撞體用到的碰撞層或物理材質 */
export function physicsNamesIn(path: string, text: string, kind: PhysicsNameKind): string[] {
  const out = new Set<string>();
  mapColliders(path, text, (part, xml) => {
    const re = xml ? new RegExp(`\\s${kind}=(["'])(.*?)\\1`, 'g') : new RegExp(`"${kind}"\\s*:\\s*(")(.*?)"`, 'g');
    for (const m of part.matchAll(re)) if (m[2]) out.add(m[2]);
    return part;
  });
  return [...out];
}

/** 把檔案裡碰撞體的 from 換成 to（只改 Collider 與布娃娃；網格的 material 不會動到） */
export function replacePhysicsName(path: string, text: string, r: PhysicsRename): string {
  return mapColliders(path, text, (part, xml) => {
    if (!xml) return part.replace(new RegExp(`("${r.kind}"\\s*:\\s*)"${escape(r.from)}"`, 'g'), `$1"${r.to}"`);
    return part.replace(new RegExp(`(\\s)${r.kind}=(["'])${escape(r.from)}\\2`, 'g'), (_m, space: string) =>
      r.to ? `${space}${r.kind}="${r.to}"` : '',
    );
  });
}

/** 程式裡寫到的碰撞層、物理材質：layer: 'x'、layers: ['x']、material: 'x'、layerMask(['x']) */
export function physicsNamesInCode(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(
    /\b(?:layers?|material)\s*:\s*(\[[^\]]*\]|'[^']*'|"[^"]*")|layerMask\(\s*(\[[^\]]*\])/g,
  ))
    for (const s of (m[1] ?? m[2]).matchAll(/['"]([A-Za-z_][\w-]*)['"]/g)) out.add(s[1]);
  return [...out];
}
