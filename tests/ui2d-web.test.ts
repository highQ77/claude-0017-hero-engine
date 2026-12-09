import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { RenderPlugin, ScreenHole } from '../src/render/RenderPlugin';
import { UI2D, UIWeb, type UIWindow, measure, type UIElement } from '../src/ui2d';
import { UIWebLayer } from '../src/ui2d/web2d';
import { collectBackdropBlur } from '../src/ui2d/glass';
import { refractionBand, refractionOffset } from '../src/render/refraction';

// Node 沒有網頁：最小的假元素、假畫布
class FakeElement {
  style: Record<string, string> = {};
  children: FakeElement[] = [];
  innerHTML = '';
  className = '';
  src = '';
  allow = '';
  removed = false;
  parentElement: FakeElement | null = null;
  constructor(readonly tag: string) {}
  addEventListener(): void {}
  removeEventListener(): void {}
  appendChild(c: FakeElement): FakeElement {
    this.children.push(c);
    c.parentElement = this;
    return c;
  }
  insertBefore(c: FakeElement): FakeElement {
    return this.appendChild(c);
  }
  replaceChildren(): void {
    this.children = [];
    this.innerHTML = '';
  }
  remove(): void {
    this.removed = true;
  }
  scrollTo(): void {}
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 };
  }
}
beforeAll(() => {
  vi.stubGlobal('document', { createElement: (tag: string) => new FakeElement(tag) });
  vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
  vi.stubGlobal('getComputedStyle', () => ({ position: 'static' }));
});
afterAll(() => vi.unstubAllGlobals());

async function setup(xml: string, maxScreenHoles = 8) {
  const ui = await UI2D.create({
    container: null,
    width: 800,
    height: 600,
    measure: measure.fixed(0.5),
    autoTick: false,
  });
  ui.loadString(xml);
  ui.tick(0);
  const canvas = new FakeElement('canvas');
  new FakeElement('body').appendChild(canvas);
  const holes: ScreenHole[][] = [];
  const render = {
    renderer: { domElement: canvas },
    size: { width: 800, height: 600 },
    maxScreenHoles,
    setScreenHoles: (h: ScreenHole[]) => holes.push(h.map((x) => ({ ...x }))),
  } as unknown as RenderPlugin;
  const layer = new UIWebLayer(ui, render);
  return { ui, canvas, layer, holes };
}

describe('2D 介面的網頁元件（UIWeb）', () => {
  test('XML 可以用 <UIWeb>；會接收滑鼠（hitTest 找得到）', async () => {
    const { ui } = await setup('<UI padding="10"><UIWeb id="w" src="pages/a.html" width="200" height="100"/></UI>');
    const w = ui.require<UIWeb>('w');
    expect(w).toBeInstanceOf(UIWeb);
    expect(w.src).toBe('pages/a.html');
    expect(ui.hitTest(50, 50)).toBe(w);
  });

  test('畫的時候用 destination-out 清掉自己範圍裡、先畫的東西', async () => {
    const { ui } = await setup('<UI><UIWeb id="w" html="x" width="200" height="100" radius="6"/></UI>');
    const ops: string[] = [];
    const ctx = new Proxy({ globalCompositeOperation: 'source-over' } as Record<string, unknown>, {
      get: (t, k) =>
        k in t ? t[k as string] : k === 'fill' ? () => ops.push(String(t.globalCompositeOperation)) : () => {},
      set: (t, k, v) => {
        t[k as string] = v;
        return true;
      },
    });
    ui.require<UIWeb>('w').paintContent(ctx as unknown as CanvasRenderingContext2D, 0, 0, 200, 100);
    expect(ops).toEqual(['destination-out']);
  });

  test('網頁層：元素跟著排版位置；畫面上的洞；隱藏時移除洞、保留元素', async () => {
    const { ui, canvas, layer, holes } = await setup(
      '<UI padding="20"><UIWeb id="w" src="pages/a.html" width="300" height="200" radius="8" background="#123456"/></UI>',
    );
    const w = ui.require<UIWeb>('w');
    layer.update();
    const box = w.element as unknown as FakeElement;
    expect(box).not.toBeNull();
    // 用 transform 移動（拖曳時不會讓瀏覽器重新排版）
    expect(box.style.transform).toBe('translate(20px, 20px)');
    expect(box.style.width).toBe('300px');
    expect(box.style.background).toBe('#123456');
    expect((w.iframe as unknown as FakeElement).src).toMatch(/pages\/a\.html$/); // 網址以介面檔的資料夾為準
    expect(holes.at(-1)).toMatchObject([{ x: 20, y: 20, width: 300, height: 200, radius: 8, strength: 1 }]);
    // 畫布放到網頁層上面
    expect(canvas.style.zIndex).toBe('1');
    // 隱藏：元素保留（iframe 的內容不會不見）、洞移除
    w.visible = false;
    layer.update();
    expect(box.style.display).toBe('none');
    expect(box.removed).toBe(false);
    expect(holes.at(-1)).toEqual([]);
    layer.dispose();
    expect(box.removed).toBe(true);
    expect(w.element).toBeNull();
  });

  test('在列表裡：超出列表範圍的部分裁掉（元素與洞）', async () => {
    const { ui, layer, holes } = await setup(
      '<UI padding="0"><UIScrollView height="100" width="300"><UIWeb id="w" html="x" width="300" height="250"/></UIScrollView></UI>',
    );
    layer.update();
    const box = ui.require<UIWeb>('w').element as unknown as FakeElement;
    expect(box.style.clipPath).toBe('inset(0px 0px 150px 0px)');
    expect(holes.at(-1)).toMatchObject([{ x: 0, y: 0, width: 300, height: 100, radius: 0, strength: 1 }]);
  });

  test('換內容：src 改成 html 時 iframe 拿掉', async () => {
    const { ui, layer } = await setup('<UI><UIWeb id="w" src="pages/a.html"/></UI>');
    const w = ui.require<UIWeb>('w');
    layer.update();
    w.set('src', '');
    w.set('html', '<b>hi</b>');
    layer.update();
    expect(w.iframe).toBeNull();
    expect((w.element as unknown as FakeElement).innerHTML).toBe('<b>hi</b>');
  });

  test('上下順序跟著繪製順序（z-index）：視窗移到最上層時，它的網頁也在最上面', async () => {
    const { ui, layer } = await setup(`<UI>
      <UIWindow id="a" position="absolute" left="0" top="0" width="300" height="200"><UIWeb id="wa" html="a" width="200" height="100"/></UIWindow>
      <UIWindow id="b" position="absolute" left="50" top="50" width="300" height="200"><UIWeb id="wb" html="b" width="200" height="100"/></UIWindow>
    </UI>`);
    layer.update();
    const z = (id: string) => Number((ui.require<UIWeb>(id).element as unknown as FakeElement).style.zIndex);
    expect(z('wb')).toBeGreaterThan(z('wa'));
    ui.require<UIWindow>('a').bringToFront();
    ui.layout();
    layer.update();
    expect(z('wa')).toBeGreaterThan(z('wb'));
  });

  test('超過洞的上限：只顯示最上面的幾個，其他的隱藏', async () => {
    const webs = [0, 1, 2].map((i) => `<UIWeb id="w${i}" html="${i}" width="100" height="50"/>`).join('');
    const { ui, layer, holes } = await setup(`<UI>${webs}</UI>`, 2);
    layer.update();
    const display = (id: string) => (ui.require<UIWeb>(id).element as unknown as FakeElement | null)?.style.display;
    expect(holes.at(-1)?.length).toBe(2);
    expect(display('w0')).toBeUndefined(); // 最下面的沒有建立
    expect(display('w1')).toBe('');
    expect(display('w2')).toBe('');
  });

  test('點到網頁元件所在的視窗：pressedInside 往上通知（視窗移到最上層）', async () => {
    const { ui } = await setup(`<UI>
      <UIWindow id="a" position="absolute" width="300" height="200"><UIWeb id="wa" html="a"/></UIWindow>
      <UIWindow id="b" position="absolute" width="300" height="200"/>
    </UI>`);
    const a = ui.require<UIWindow>('a');
    for (let p: UIElement | null = ui.require<UIWeb>('wa'); p; p = p.parent) p.pressedInside?.();
    expect(a.parent!.children.at(-1)).toBe(a);
  });
});

describe('毛玻璃（backdropBlur）', () => {
  test('找出有 backdropBlur 的元件範圍、圓角、模糊半徑（最大的）；隱藏的不算；在列表裡被裁切', async () => {
    const { ui } = await setup(`<UI padding="10" gap="10">
      <UILayout id="a" width="200" height="100" radius="12" backdropBlur="20" background="rgba(255,255,255,0.2)"/>
      <UILayout id="b" width="100" height="50" backdropBlur="30" opacity="0.5"/>
      <UILayout id="c" width="100" height="50" backdropBlur="40" hidden="true"/>
      <UIScrollView width="300" height="40"><UILayout width="300" height="200" backdropBlur="10"/></UIScrollView>
    </UI>`);
    const { regions, blur } = collectBackdropBlur(ui);
    expect(blur).toBe(30);
    expect(regions).toMatchObject([
      { x: 10, y: 10, width: 200, height: 100, radius: 12, strength: 1 },
      { x: 10, y: 120, width: 100, height: 50, radius: 0, strength: 0.5 },
      { x: 10, y: 180, width: 300, height: 40, radius: 0, strength: 1 },
    ]);
  });

  test('毛玻璃和網頁元件帶上繪製順序（後畫的比較大），合成時用來判斷誰蓋在上面', async () => {
    const { ui, layer, holes } = await setup(`<UI>
      <UIWeb id="w" html="x" width="200" height="100"/>
      <UILayout width="100" height="50" backdropBlur="20"/>
    </UI>`);
    layer.update();
    const glass = collectBackdropBlur(ui).regions[0];
    expect(glass.order!).toBeGreaterThan(holes.at(-1)![0].order!);
  });
});

describe('Liquid Glass（refraction）', () => {
  test('只有 refraction 也算毛玻璃（自己的模糊是 0）；每個範圍帶自己的模糊與折射；被列表裁切的不折射', async () => {
    const { ui } = await setup(`<UI padding="10" gap="10">
      <UILayout width="200" height="100" radius="30" refraction="16"/>
      <UILayout width="100" height="50" refraction="12" backdropBlur="8"/>
      <UIScrollView width="300" height="40"><UILayout width="300" height="200" refraction="10"/></UIScrollView>
      <UILayout width="100" height="50" refraction="0"/>
    </UI>`);
    const { regions, blur } = collectBackdropBlur(ui);
    expect(regions).toHaveLength(3);
    expect(blur).toBe(8);
    expect(regions[0]).toMatchObject({ radius: 30, refraction: 16, blur: 0 });
    expect(regions[1]).toMatchObject({ refraction: 12, blur: 8 });
    expect(regions[2].refraction).toBeUndefined();
  });

  test('折射帶是偏移的 2.5 倍（不超過半寬、半高）；算法線的圓角至少和折射帶一樣大', () => {
    expect(refractionBand(16, 100, 50, 30)).toEqual({ band: 40, normalRadius: 40 });
    expect(refractionBand(16, 100, 20, 8)).toEqual({ band: 20, normalRadius: 20 });
    expect(refractionBand(4, 100, 50, 30)).toEqual({ band: 10, normalRadius: 30 });
    expect(refractionBand(0, 100, 50, 30).band).toBe(0);
  });

  test('偏移：折射帶內緣是 0、往邊緣越來越大（越靠近越快）、邊緣是 refraction', () => {
    const at = (inside: number) => refractionOffset(inside, 16, 40);
    expect(at(40)).toBe(0);
    expect(at(60)).toBe(0);
    expect(at(0)).toBeCloseTo(16);
    expect(at(10)).toBeGreaterThan(at(20));
    // 越靠近邊緣彎得越厲害：外面一半的變化比裡面一半大
    expect(at(0) - at(20)).toBeGreaterThan(at(20) - at(40));
    expect(refractionOffset(5, 0, 40)).toBe(0);
  });
});
