import { describe, expect, test, vi } from 'vitest';
import { UI2D, type UIButton, type UITextInput, type UIWindow, measure } from '../src/ui2d';

async function setup(xml: string) {
  const ui = await UI2D.create({
    container: null,
    width: 800,
    height: 600,
    measure: measure.fixed(0.5),
    autoTick: false,
  });
  ui.loadString(xml);
  ui.tick(0);
  return ui;
}

const TWO_WINDOWS = `<UI>
  <UIWindow id="a" title="A" position="absolute" left="20" top="20" width="300" height="200"
            resizable="true" minimizable="true" maximizable="true">
    <UIButton id="btnA" text="按鈕"/>
  </UIWindow>
  <UIWindow id="b" title="B" position="absolute" left="200" top="100" width="300" height="200"/>
</UI>`;

describe('視窗（UIWindow）：縮放、最小化、最大化、移到最上層', () => {
  test('點到視窗裡的按鈕：視窗移到最上層（同一層裡最後畫），觸發 front', async () => {
    const ui = await setup(TWO_WINDOWS);
    const a = ui.require<UIWindow>('a');
    let front = 0;
    a.on('front', () => front++);
    expect(a.parent!.children.at(-1)?.id).toBe('b');
    const btn = ui.require<UIButton>('btnA').absoluteRect;
    ui.handlePointer('down', btn.x + 5, btn.y + 5);
    ui.handlePointer('up', btn.x + 5, btn.y + 5);
    expect(a.parent!.children.at(-1)).toBe(a);
    expect(front).toBe(1);
  });

  test('拖曳右下角縮放：不小於 minWidth／minHeight；拖曳左邊同時移動位置', async () => {
    const ui = await setup(TWO_WINDOWS);
    const a = ui.require<UIWindow>('a');
    a.bringToFront(); // A 的右下角被 B 蓋住：先移到最上層
    ui.layout();
    const r = a.absoluteRect;
    let resized: unknown = null;
    a.on('resize', (e) => (resized = e.value));
    // 右下角往右下拖 50
    ui.handlePointer('down', r.x + r.width - 2, r.y + r.height - 2);
    ui.handlePointer('move', r.x + r.width + 48, r.y + r.height + 48);
    ui.handlePointer('up', r.x + r.width + 48, r.y + r.height + 48);
    ui.layout();
    expect([a.layout.width, a.layout.height]).toEqual([350, 250]);
    expect(resized).toEqual({ width: 350, height: 250 });
    // 往左上拖很多：不小於最小尺寸（minWidth 預設 220、minHeight 120）
    const r2 = a.absoluteRect;
    ui.handlePointer('down', r2.x + r2.width - 2, r2.y + r2.height - 2);
    ui.handlePointer('move', r2.x, r2.y);
    ui.handlePointer('up', r2.x, r2.y);
    ui.layout();
    expect([a.layout.width, a.layout.height]).toEqual([220, 120]);
    // 左邊往左拖 30：變寬 30、左邊跟著移動（右邊不動）
    const r3 = a.absoluteRect;
    ui.handlePointer('down', r3.x + 2, r3.y + r3.height / 2);
    ui.handlePointer('move', r3.x - 28, r3.y + r3.height / 2);
    ui.handlePointer('up', r3.x - 28, r3.y + r3.height / 2);
    ui.layout();
    const r4 = a.absoluteRect;
    expect(r4.width).toBe(250);
    expect(r4.x + r4.width).toBeCloseTo(r3.x + r3.width);
  });

  test('邊框上的游標是縮放游標', async () => {
    const ui = await setup(TWO_WINDOWS);
    const a = ui.require<UIWindow>('a');
    const r = a.absoluteRect;
    expect(a.cursorAt(r.x + r.width - 2, r.y + r.height - 2)).toBe('nwse-resize');
    expect(a.cursorAt(r.x + 2, r.y + 100)).toBe('ew-resize');
    expect(a.cursorAt(r.x + 150, r.y + 100)).toBeUndefined();
  });

  test('最大化佔滿畫面、還原回原本的位置與大小；雙擊標題列也可以', async () => {
    const ui = await setup(TWO_WINDOWS);
    const a = ui.require<UIWindow>('a');
    const before = a.absoluteRect;
    a.maximize();
    ui.layout();
    expect(a.maximized).toBe(true);
    expect(a.absoluteRect).toEqual({ x: 0, y: 0, width: 800, height: 600 });
    a.restore();
    ui.layout();
    expect(a.maximized).toBe(false);
    expect(a.absoluteRect).toEqual(before);
    // 雙擊標題列（固定時間：電腦很忙時兩次按下可能隔超過雙擊的間隔）
    const h = a.header.absoluteRect;
    let t = 10_000;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => t);
    try {
      const click = () => {
        ui.handlePointer('down', h.x + 40, h.y + 10);
        ui.handlePointer('up', h.x + 40, h.y + 10);
      };
      click();
      t += 100;
      click();
      expect(a.maximized).toBe(true);
      // 隔太久的兩次按下不是雙擊
      a.restore();
      ui.layout();
      t += 5000;
      click();
      t += 1000;
      click();
      expect(a.maximized).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  test('剛開始就按一下標題列不會被當成雙擊', async () => {
    const ui = await setup(TWO_WINDOWS);
    const a = ui.require<UIWindow>('a');
    const h = a.header.absoluteRect;
    const now = vi.spyOn(performance, 'now').mockReturnValue(50);
    try {
      ui.handlePointer('down', h.x + 40, h.y + 10);
      ui.handlePointer('up', h.x + 40, h.y + 10);
      expect(a.maximized).toBe(false);
    } finally {
      now.mockRestore();
    }
  });

  test('最小化隱藏視窗（minimize 事件），open() 還原（restore 事件）', async () => {
    const ui = await setup(TWO_WINDOWS);
    const a = ui.require<UIWindow>('a');
    const events: string[] = [];
    for (const t of ['minimize', 'restore', 'open']) a.on(t, () => events.push(t));
    a.minimize();
    expect([a.visible, a.minimized]).toEqual([false, true]);
    a.open();
    expect([a.visible, a.minimized]).toEqual([true, false]);
    expect(events).toEqual(['minimize', 'restore', 'open']);
  });

  test('沒開的功能：沒有最小化、最大化鈕；邊框不能縮放', async () => {
    const ui = await setup(TWO_WINDOWS);
    const b = ui.require<UIWindow>('b');
    expect(b.minimizeButton.visible).toBe(false);
    expect(b.maximizeButton.visible).toBe(false);
    const r = b.absoluteRect;
    expect(b.cursorAt(r.x + r.width - 2, r.y + r.height - 2)).toBeUndefined();
  });
});

describe('文字輸入框（UITextInput）', () => {
  test('點一下開始輸入；輸入觸發 input、Enter 觸發 submit、離開時內容不同觸發 change', async () => {
    const ui = await setup(
      '<UI padding="10"><UITextInput id="t" value="玩家" width="200"/><UIButton id="x" text="別處"/></UI>',
    );
    const t = ui.require<UITextInput>('t');
    const events: string[] = [];
    for (const type of ['focus', 'input', 'submit', 'change', 'blur'])
      t.on(type, (e) => events.push(`${type}:${String(e.value ?? '')}`));
    const r = t.absoluteRect;
    ui.handlePointer('down', r.x + 10, r.y + 10);
    ui.handlePointer('up', r.x + 10, r.y + 10);
    expect(t.focused).toBe(true);
    expect(t.caret).toBe(2); // 游標在最後
    t.applyInput('玩家一號', 4, 4);
    t.submit();
    t.blur();
    expect(t.value).toBe('玩家一號');
    expect(events).toEqual(['focus:', 'input:玩家一號', 'submit:玩家一號', 'blur:', 'change:玩家一號']);
  });

  test('setValue：超過 maxLength 截掉（中文、表情符號都算一個字）', async () => {
    const ui = await setup('<UI><UITextInput id="t" maxLength="3"/></UI>');
    const t = ui.require<UITextInput>('t');
    t.setValue('一二三四五');
    expect(t.value).toBe('一二三');
    t.setValue('a😀b😀');
    expect(t.value).toBe('a😀b');
    expect(t.caret).toBe(3);
  });

  test('會接收滑鼠；游標是輸入游標；停用時不接收', async () => {
    const ui = await setup('<UI padding="10"><UITextInput id="t"/><UITextInput id="d" disabled="true"/></UI>');
    const t = ui.require<UITextInput>('t');
    const r = t.absoluteRect;
    expect(ui.hitTest(r.x + 5, r.y + 5)).toBe(t);
    expect(t.attrs.cursor).toBe('text');
    const d = ui.require<UITextInput>('d');
    d.focus();
    expect(d.focused).toBe(false);
  });
});
