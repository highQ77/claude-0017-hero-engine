/**
 * 桌面式介面用到的功能：分層繪製的重畫範圍、毛玻璃分段、邊框優先、鍵盤操作、執行中換樣式、動態建立的元件
 */
import { describe, expect, test } from 'vitest';
import { partitionBackdrop } from '../src/render/RenderPlugin';
import { UI2D, measure, type UIElement, type UIRenderer } from '../src/ui2d';

const flush = () => new Promise((r) => setTimeout(r, 0));

/**
 * 介面＋一個記錄每次重畫的顯示層
 * @param xml 介面
 * @param layered 顯示層支援分層繪製
 */
async function setup(xml: string, layered = false) {
  const ui = await UI2D.create({ container: null, width: 800, height: 600, measure: measure.fixed(0.5) });
  const renders: { damage: ReturnType<UI2D['consumeDamage']>; layers: ReturnType<UI2D['consumeLayerDamage']> }[] = [];
  const renderer: UIRenderer = {
    layered,
    attach() {},
    render: () => renders.push({ damage: ui.consumeDamage(), layers: ui.consumeLayerDamage() }),
    dispose() {},
  };
  ui.setRenderer(renderer);
  ui.loadString(xml);
  await flush();
  renders.length = 0;
  return { ui, renders };
}

const DESKTOP = `
  <UI>
    <UILabel id="bg">桌面</UILabel>
    <UILayout id="win" layer="true" position="absolute" left="100" top="100" width="300" height="200" background="#333">
      <UILabel id="title">標題</UILabel>
      <UIButton id="ok" text="確定"/>
    </UILayout>
  </UI>`;

describe('分層繪製', () => {
  test('移動圖層：只更新合成，不重畫任何內容', async () => {
    const { ui, renders } = await setup(DESKTOP, true);
    const win = ui.require('win');
    win.offsetX += 50;
    ui.moved(win);
    await flush();
    expect(renders).toHaveLength(1);
    const { damage, layers } = renders[0]!;
    expect(damage === null ? 'all' : damage.length).toBe(0);
    expect(layers === null ? 'all' : layers.size).toBe(0);
  });

  test('圖層裡的文字改變：只重畫那個圖層的局部（座標相對於圖層）', async () => {
    const { ui, renders } = await setup(DESKTOP, true);
    ui.require<UIElement & { setText(t: string): void }>('title').setText('新標題');
    await flush();
    const { damage, layers } = renders.at(-1)!;
    expect(damage === null ? 'all' : damage.length).toBe(0); // 底下的桌面不用重畫
    const win = ui.require('win');
    expect(layers?.has(win)).toBe(true);
    const rects = layers?.get(win);
    expect(rects).not.toBeNull(); // 不是整個圖層重畫
    for (const r of rects ?? []) {
      expect(r.x).toBeLessThan(300);
      expect(r.y).toBeLessThan(200);
    }
  });

  test('不支援分層的顯示層：移動時重畫新舊位置', async () => {
    const { ui, renders } = await setup(DESKTOP, false);
    const win = ui.require('win');
    const before = win.absoluteRect;
    win.offsetX += 50;
    ui.moved(win, before);
    await flush();
    const { damage } = renders.at(-1)!;
    expect(damage).not.toBeNull();
    // 重畫的範圍（可能合併成一塊）蓋住移動前與移動後的位置
    const after = win.absoluteRect;
    const covers = (r: { x: number; y: number; width: number; height: number }) =>
      damage!.some(
        (d) => d.x <= r.x && d.y <= r.y && d.x + d.width >= r.x + r.width && d.y + d.height >= r.y + r.height,
      );
    expect(covers(before)).toBe(true);
    expect(covers(after)).toBe(true);
  });
});

describe('毛玻璃分段（partitionBackdrop）', () => {
  const orders = [10, 20, 30, 40, 50, 60, 70];

  test('沒有毛玻璃：全部在第 0 段', () => {
    const { bounds, glassStage } = partitionBackdrop(orders, []);
    expect(bounds).toHaveLength(5);
    expect(bounds[0]).toEqual({ from: 0, to: 7, mix: null });
    expect(glassStage).toEqual([]);
  });

  test('兩個毛玻璃圖層：上面的用前一段累積的畫面', () => {
    // 第 1 層（順序 20）、第 3 層（順序 40）有毛玻璃
    const { bounds, glassStage } = partitionBackdrop(orders, [20, 40]);
    expect(bounds[0]).toEqual({ from: 0, to: 1, mix: null });
    expect(bounds[2]).toEqual({ from: 1, to: 3, mix: [10, 20] });
    expect(bounds[3]).toEqual({ from: 0, to: 0, mix: null });
    expect(glassStage).toEqual([1, 2]);
  });

  test('毛玻璃比分段多：最上面 4 個各自分段，下面的共用第 0 段', () => {
    const glass = [5, 15, 25, 35, 45, 55]; // 第 0～5 層都有
    const { bounds, glassStage } = partitionBackdrop(orders, glass);
    expect(bounds).toHaveLength(5);
    expect(bounds[1]).toEqual({ from: 0, to: 2, mix: [-1, 20] });
    expect(glassStage).toEqual([0, 0, 1, 2, 3, 4]);
  });

  test('圖層數改變不會改變段數（著色器不用重新編譯）', () => {
    for (let n = 0; n < 12; n++) {
      const o = Array.from({ length: n }, (_, i) => (i + 1) * 10);
      expect(partitionBackdrop(o, o).bounds).toHaveLength(5);
    }
  });
});

describe('視窗的邊框優先', () => {
  test('可以縮放的視窗：邊框外面幾個像素也算按到視窗', async () => {
    const { ui } = await setup(`
      <UI>
        <UIWindow id="w" title="視窗" position="absolute" left="100" top="100" width="300" height="200" resizable="true">
          <UILabel>內容</UILabel>
        </UIWindow>
      </UI>`);
    const r = ui.require('w').absoluteRect;
    const hit = ui.hitTest(r.x + r.width + 2, r.y + r.height / 2);
    let e: UIElement | null = hit;
    while (e && e.id !== 'w') e = e.parent;
    expect(e?.id).toBe('w');
    // 遠一點就不算
    expect(ui.hitTest(r.x + r.width + 40, r.y + r.height / 2)?.id).not.toBe('w');
  });
});

describe('鍵盤操作', () => {
  const FORM = `
    <UI gap="8" padding="10">
      <UIButton id="a" text="第一"/>
      <UILabel>不能操作的文字</UILabel>
      <UIButton id="b" text="第二"/>
      <UIToggle id="t"/>
    </UI>`;

  test('Tab 依序移動、Shift+Tab 往回；跳過不能操作的元件', async () => {
    const { ui } = await setup(FORM);
    ui.keyboardNavigation = true;
    ui.handleKey('Tab');
    expect(ui.focusedElement?.id).toBe('a');
    ui.handleKey('Tab');
    expect(ui.focusedElement?.id).toBe('b');
    ui.handleKey('Tab', true);
    expect(ui.focusedElement?.id).toBe('a');
  });

  test('Enter 按下按鈕、空白鍵切換開關', async () => {
    const { ui } = await setup(FORM);
    ui.keyboardNavigation = true;
    let clicked = 0;
    ui.require('b').on('click', () => clicked++);
    ui.setKeyFocus(ui.require('b'));
    ui.handleKey('Enter');
    expect(clicked).toBe(1);
    const t = ui.require<UIElement & { checked: boolean }>('t');
    ui.setKeyFocus(t);
    ui.handleKey(' ');
    expect(t.checked).toBe(true);
  });

  test('預設關閉（UIPlugin 只在 keyboardNavigation 開啟時把按鍵交給 handleKey）；Esc 取消焦點', async () => {
    const { ui } = await setup(FORM);
    expect(ui.keyboardNavigation).toBe(false);
    ui.handleKey('Tab');
    expect(ui.handleKey('Escape')).toBe(true);
    expect(ui.focusedElement).toBeNull();
  });
});

describe('執行中換樣式、動態建立的元件', () => {
  test('ui.setStyle：用到這個樣式的元件跟著換', async () => {
    const { ui } = await setup(`
      <UI>
        <UIStyle name="panel" background="#111111"/>
        <UIStyle name="size" width="100"/>
        <UILayout id="p" style="size panel" height="50"/>
      </UI>`);
    expect(ui.require('p').attrs.background).toBe('#111111');
    ui.setStyle('panel', { background: '#eeeeee', width: '160' });
    await flush();
    expect(ui.require('p').attrs.background).toBe('#eeeeee');
    expect(ui.require('p').absoluteRect.width).toBe(160);
  });

  test('createElement 的排版屬性加到介面後立刻生效（不用整份重新套用）', async () => {
    const { ui } = await setup('<UI><UILabel>桌面</UILabel></UI>');
    const el = ui.createElement('UILayout', {
      position: 'absolute',
      left: '40',
      top: '30',
      width: '120',
      height: '80',
    });
    ui.root?.add(el);
    ui.requestLayout();
    await flush();
    expect(el.absoluteRect).toEqual({ x: 40, y: 30, width: 120, height: 80 });
  });

  test('hoverchange：滑鼠移入、移出', async () => {
    const { ui } = await setup('<UI padding="20"><UIButton id="b" text="按鈕"/></UI>');
    const seen: unknown[] = [];
    ui.require('b').on('hoverchange', (e) => seen.push(e.value));
    const r = ui.require('b').absoluteRect;
    ui.handlePointer('move', r.x + 2, r.y + 2);
    ui.handlePointer('move', 700, 500);
    expect(seen).toEqual([true, false]);
  });
});
