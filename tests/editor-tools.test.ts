/// <reference types="vite/client" />
/**
 * 編輯器頁首的「工具」視窗（src/editors/shared/tools.ts、toolLauncher.ts）：
 * 開發伺服器提供的每個編輯器都在工具清單裡、每個分類都有工具、說明與圖示都有寫，
 * 每個頁面都留了 <nav class="editor-nav"> 給按鈕（不再自己列連結），開發伺服器會載入 toolLauncher.ts。
 */
import { describe, expect, test } from 'vitest';
import { TOOLS, TOOL_CATEGORIES, toolForPath } from '../src/editors/shared/tools';

const pages = import.meta.glob('../src/editors/*/index.html', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;
const projectTs = Object.values(
  import.meta.glob('../tools/project.ts', { query: '?raw', import: 'default', eager: true }),
)[0] as string;
/** tools/project.ts 的 EDITORS */
const editors = [...projectTs.match(/const EDITORS = \[([^\]]+)\]/)![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);

describe('編輯器的「工具」視窗', () => {
  test('開發伺服器的每個編輯器都在工具清單裡，網址是 /<名稱>.html', () => {
    expect(editors.length).toBeGreaterThan(5);
    for (const name of editors) {
      const tool = TOOLS.find((t) => t.id === name);
      expect(tool, name).toBeDefined();
      expect(tool!.href).toBe(`/${name}.html`);
      expect(tool!.target).toBe(`hero-${name}`);
    }
    expect(TOOLS.map((t) => t.id)).toContain('doc');
  });

  test('id 不重複、每個分類都有工具、說明與圖示都有寫', () => {
    expect(new Set(TOOLS.map((t) => t.id)).size).toBe(TOOLS.length);
    for (const c of TOOL_CATEGORIES)
      expect(
        TOOLS.some((t) => t.category === c.id),
        c.name,
      ).toBe(true);
    for (const t of TOOLS) {
      expect(t.desc.length, t.id).toBeGreaterThan(10);
      expect(t.title, t.id).toBeTruthy();
      expect(t.icon, t.id).toMatch(/^<(path|rect|circle)\b/);
      expect(t.icon, t.id).not.toMatch(/<script|on\w+=/i);
      for (const c of t.colors) expect(c, t.id).toMatch(/^#[0-9a-f]{6}$/);
    }
  });

  test('依網址找到目前的工具', () => {
    expect(toolForPath('/s3d-editor.html')?.id).toBe('s3d-editor');
    expect(toolForPath('/s3d-editor')?.id).toBe('s3d-editor');
    expect(toolForPath('/portal.html')?.id).toBe('portal');
    expect(toolForPath('/doc/')?.id).toBe('doc');
    expect(toolForPath('/')).toBeUndefined();
    expect(toolForPath('/ui-editor.htmlx')).toBeUndefined();
  });

  test('每個頁面都留了 <nav class="editor-nav"> 給「工具」按鈕，不再自己列連結', () => {
    for (const name of editors) {
      const html = pages[`../src/editors/${name}/index.html`];
      expect(html, name).toBeDefined();
      expect(html, name).toContain('<nav class="editor-nav" aria-label="工具"></nav>');
      expect(html, name).not.toMatch(/target="hero-/);
    }
  });

  test('開發伺服器在每個編輯器的入口前面載入 toolLauncher.ts', () => {
    expect(projectTs).toMatch(
      /import '@engine\/editors\/shared\/toolLauncher\.ts';\\nimport '@engine\/editors\/\$\{name\}\/editor\.ts';/,
    );
  });
});
