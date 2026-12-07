/// <reference types="vite/client" />
/**
 * 官方範例 official-demo-001～013 的介面共用一份主題 ui/demo-theme.xml（原稿 tools/templates/demo/demo-theme.xml）：
 * 每一份都和原稿一樣、scene.xml 都匯入它而且沒有另外定義同名的樣式與外觀、
 * 說明面板的開頭一致（面板、範例編號、大標），而且介面檔載入時沒有警告（用到的樣式名稱都存在）。
 */
import { describe, expect, test, vi } from 'vitest';
import { UI2D, measure, uiXml } from '../src/ui2d';

const template = Object.values(
  import.meta.glob('../tools/templates/demo/demo-theme.xml', { query: '?raw', import: 'default', eager: true }),
)[0] as string;
const sources = import.meta.glob('../projects/official-demo-0*/public/ui/*.xml', {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/** 'official-demo-001-animation' → { 'scene.xml': 內容, … }（不含 000-start，它有自己的主題） */
const projects = new Map<string, Record<string, string>>();
for (const [path, xml] of Object.entries(sources)) {
  const [, name, file] = path.match(/projects\/(official-demo-\d+[^/]*)\/public\/ui\/(.+)$/)!;
  if (name.startsWith('official-demo-000')) continue;
  if (!projects.has(name)) projects.set(name, {});
  projects.get(name)![file] = xml;
}

/** 主題裡定義的樣式名稱與外觀對象 */
const names = (xml: string, tag: 'UIStyle' | 'UISkin', attr: 'name' | 'for') =>
  [...xml.matchAll(new RegExp(`<${tag}\\b[^>]*\\b${attr}="([^"]+)"`, 'g'))].map((m) => m[1]);
const themeStyles = names(template, 'UIStyle', 'name');
const themeSkins = names(template, 'UISkin', 'for');

describe('官方範例共用的介面主題', () => {
  test('001～013 都在', () => {
    const numbers = [...projects.keys()].map((n) =>
      Number(n.slice('official-demo-'.length, 'official-demo-'.length + 3)),
    );
    for (let i = 1; i <= 13; i++) expect(numbers).toContain(i);
  });

  test('主題有面板、分頁、文字、程式碼、區塊的樣式', () => {
    for (const s of ['panel', 'eyebrow', 'heading', 'tab', 'title', 'section', 'text', 'hint', 'field', 'stat'])
      expect(themeStyles).toContain(s);
    for (const s of ['code', 'codeBox', 'codeLine', 'box', 'layer', 'hudCard']) expect(themeStyles).toContain(s);
  });

  for (const [name, files] of projects) {
    describe(name, () => {
      test('demo-theme.xml 和原稿一樣', () => {
        expect(files['demo-theme.xml']).toBe(template);
      });

      test('scene.xml 匯入主題、沒有另外定義同名的樣式與外觀', () => {
        const scene = files['scene.xml'];
        expect(scene).toContain('<UIImport src="demo-theme.xml"/>');
        const own = names(scene, 'UIStyle', 'name').filter((s) => themeStyles.includes(s));
        expect(own, `和主題重複的樣式：${own.join('、')}`).toEqual([]);
        const skins = names(scene, 'UISkin', 'for').filter((s) => themeSkins.includes(s));
        expect(skins, `和主題重複的外觀：${skins.join('、')}`).toEqual([]);
      });

      test('說明面板的開頭一致', () => {
        const scene = files['scene.xml'];
        expect(scene).toContain('<UILayout id="panel" style="panel">');
        const num = name.slice('official-demo-'.length, 'official-demo-'.length + 3);
        expect(scene).toContain(`<UILabel style="eyebrow">OFFICIAL DEMO ${num}</UILabel>`);
        expect(scene).toMatch(/<UILabel style="heading">[^<]+<\/UILabel>/);
      });

      test('scene.xml 載入時沒有警告（用到的樣式都存在）', async () => {
        uiXml.register(Object.fromEntries(Object.keys(files).map((f) => [`/${name}/ui/${f}`, async () => files[f]])));
        const ui = await UI2D.create({
          container: null,
          width: 1280,
          height: 720,
          measure: measure.fixed(0.5),
          autoTick: false,
          loadImage: async () => ({ width: 48, height: 48 }),
          unknownTags: 'placeholder', // 套件註冊的元件（例如 <UID3Chart>）
        });
        const base = `/${name}/ui/`;
        await ui.preloadComponents(files['scene.xml'], base, `${base}scene.xml`);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        ui.loadString(files['scene.xml'], base, `${base}scene.xml`);
        await ui.whenComponentsLoaded();
        ui.layout();
        expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([]);
        warn.mockRestore();
        ui.destroy();
      });
    });
  }
});
