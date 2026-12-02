/** 動畫模組的檔案（狀態機、事件）存檔時的 JSON 寫法：短的物件、陣列寫成一行，手改、看 git diff 比較清楚 */

/** 一行放得下時寫成一行的最大長度（含縮排） */
const LINE_WIDTH = 110;

/** JSON 文字：放得下一行的物件與陣列寫成一行（{ "clip": "Idle" }、[0, 0]），其餘兩格縮排 */
export function compactJson(value: unknown, indent: string): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const isArray = Array.isArray(value);
  const items = isArray
    ? (value as unknown[]).map((v) => compactJson(v ?? null, `${indent}  `))
    : Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined && typeof v !== 'function')
        .map(([k, v]) => `${JSON.stringify(k)}: ${compactJson(v, `${indent}  `)}`);
  const [open, close] = isArray ? ['[', ']'] : ['{', '}'];
  if (!items.length) return `${open}${close}`;
  const inline = isArray ? `[${items.join(', ')}]` : `{ ${items.join(', ')} }`;
  if (!inline.includes('\n') && indent.length + inline.length <= LINE_WIDTH && indent.length > 0) return inline;
  return `${open}\n${items.map((i) => `${indent}  ${i}`).join(',\n')}\n${indent}${close}`;
}
