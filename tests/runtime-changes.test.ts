/** 執行期檢查器第二階段：修改寫回場景檔、只改 XML 裡變了的地方、加／移除元件、找場景檔的位置 */
import { describe, expect, test } from 'vitest';
import { Box3, BoxGeometry, Group, Mesh } from 'three';
import { Engine } from '../src/core';
import { EcsPlugin, define } from '../src/ecs';
import { type SceneFileData, ScenePlugin, Transform, load, parseSceneFile, sceneFile } from '../src/scene';
import { type DebugFilePatch, createRuntimeDebug, patchOf } from '../src/scene/runtimeDebug';
import { localBounds } from '../src/scene/runtimeOverlay';
import {
  type Change,
  applyChanges,
  mergePatch,
  sceneText,
  syncPatches,
} from '../src/editors/runtime-inspector/changes';
import { patchSceneXml, sameData } from '../src/editors/shared/sceneXmlPatch';
import { fakeScheduler } from './helpers';

const XML = `<Scene format="hero-scene" version="1">
  <Settings background="#223344"/>
  <!-- 燈 & "引號" <Entity id="假的"> -->
  <Entity id="lamp" name="燈">
    <Transform position="1 2 3"/>   <!-- 位置 -->
    <Light kind="point"
           intensity="5"/>
    <Entity id="bulb"/>
  </Entity>
  <Entity id="tree" prefab="prefabs/tree.xml">
    <!-- 樹 -->
    <Transform position="4 0 0"/>
    <Override target="leaf"><MeshRenderer material="#ff0000"/></Override>
  </Entity>
</Scene>
`;
const TREE: SceneFileData = parseSceneFile({
  format: 'hero-scene',
  version: 1,
  entities: [
    { id: 'root', components: { Transform: {}, Collider: { shape: 'box' } } },
    { id: 'leaf', parent: 'root', components: { Transform: { position: [0, 1, 0] }, MeshRenderer: {} } },
  ],
});
const scene = (): SceneFileData => ({ ...parseSceneFile(XML), prefabs: { 'prefabs/tree.xml': TREE } });
const change = (
  id: string | null,
  kind: Change['kind'],
  component: string,
  file: DebugFilePatch | null = null,
): Change => ({
  kind,
  e: 1,
  label: id ?? '',
  source: id === null ? null : { file: 'scenes/a.xml', id },
  component,
  path: [],
  file,
});
/** 套用、寫成文字，回傳變了的行（- 拿掉、+ 加上） */
function diff(...changes: Change[]): string[] {
  const r = applyChanges(scene(), changes);
  expect(r.failed).toEqual([]);
  const out = sceneText(XML, r.data);
  expect(out.rewritten).toBe(false);
  const { prefabs: _, ...want } = r.data;
  expect(sameData(parseSceneFile(out.text), want)).toBe(true);
  const a = XML.split('\n');
  const b = out.text.split('\n');
  return [
    ...a.filter((l) => !b.includes(l)).map((l) => `-${l}`),
    ...b.filter((l) => !a.includes(l)).map((l) => `+${l}`),
  ];
}

describe('寫回場景檔：只動變了的地方', () => {
  test('改一個欄位：其他欄位、同一行的註解都留著', () => {
    expect(diff(change('lamp', 'set', 'Transform', { keys: { scale: [2, 2, 2] } }))).toEqual([
      '-    <Transform position="1 2 3"/>   <!-- 位置 -->',
      '+    <Transform position="1 2 3" scale="2 2 2"/>   <!-- 位置 -->',
    ]);
    // 改回預設值：欄位拿掉
    expect(diff(change('lamp', 'set', 'Transform', { keys: { position: undefined } }))[1]).toBe(
      '+    <Transform/>   <!-- 位置 -->',
    );
  });

  test('加、移除元件；空的實體；改名', () => {
    expect(diff(change('bulb', 'add', 'Light', { all: { kind: 'point' } }))).toEqual([
      '-    <Entity id="bulb"/>',
      '+    <Entity id="bulb">',
      '+      <Light kind="point"/>',
      // 其他行原本就有一樣的 </Entity>（縮排不同的才算新的）
      '+    </Entity>',
    ]);
    expect(diff(change('lamp', 'remove', 'Light'))).toEqual([
      '-    <Light kind="point"',
      '-           intensity="5"/>',
    ]);
    expect(diff(change('lamp', 'set', 'Name', { name: 'a<"b' }))[1]).toBe('+  <Entity id="lamp" name="a&lt;&quot;b">');
  });

  test('刪除實體：連同子孫', () => {
    const r = applyChanges(scene(), [change('lamp', 'destroy', '')]);
    const { text, rewritten } = sceneText(XML, r.data);
    expect(rewritten).toBe(false);
    expect(parseSceneFile(text).entities.map((e) => e.id)).toEqual(['tree']);
    expect(text).toContain('<!-- 樹 -->');
  });

  test('預製物件裡面的記成覆蓋；沒有改到預製物件檔', () => {
    expect(diff(change('tree/leaf', 'set', 'Transform', { keys: { position: [0, 5, 0] } }))).toEqual([
      '-    <Override target="leaf"><MeshRenderer material="#ff0000"/></Override>',
      '+    <Override target="leaf"><MeshRenderer material="#ff0000"/>',
      '+      <Transform position="0 5 0"/>',
      '+    </Override>',
    ]);
    const r = applyChanges(scene(), [change('tree/leaf', 'remove', 'MeshRenderer')]);
    expect(r.data.entities.find((e) => e.id === 'tree')!.overrides).toEqual({
      leaf: { components: { MeshRenderer: null } },
    });
  });

  test('實例的最外層：帶著預製物件原本的欄位', () => {
    const r = applyChanges(scene(), [change('tree', 'set', 'Collider', { keys: { friction: 1 } })]);
    expect(r.data.entities.find((e) => e.id === 'tree')!.components!.Collider).toEqual({ shape: 'box', friction: 1 });
  });

  test('不能寫回的說明原因，其他的照樣寫', () => {
    const r = applyChanges(scene(), [
      change(null, 'set', 'Transform', { keys: {} }),
      change('tree/leaf', 'destroy', ''),
      change('lamp', 'set', 'Spin', null),
      change('lamp', 'set', 'Collider', { keys: { friction: 1 } }),
      change('tree', 'remove', 'Collider'),
      change('gone', 'set', 'Transform', { keys: {} }),
      change('lamp', 'set', 'Transform', { keys: { position: [0, 0, 1] } }),
    ]);
    expect(r.failed.map(([, why]) => why)).toEqual([
      '程式產生的物件，不在場景檔裡',
      '預製物件裡面的物件不能在場景裡刪除',
      'Spin 沒有場景檔的寫法',
      '這個元件是程式加上的，不在場景檔裡',
      '這個元件在預製物件裡，要改預製物件檔',
      '場景檔裡已經沒有這個物件',
    ]);
    expect(r.done).toHaveLength(1);
  });

  test('處理不了的改變（加實體）回傳 null，改成整個重寫；JSON 場景檔照 JSON 存', () => {
    const data = parseSceneFile(XML);
    data.entities.push({ id: 'new' });
    expect(patchSceneXml(XML, data)).toBeNull();
    expect(sceneText(XML, data).rewritten).toBe(true);
    expect(JSON.parse(sceneText('{"format":"hero-scene"}', data).text).entities).toHaveLength(4);
  });

  test('專案裡的場景檔：每個元件都換一次、拿掉一次，註解都還在', () => {
    const files = import.meta.glob(['../projects/*/public/scenes/*.xml', '../projects/*/public/prefabs/**/*.xml'], {
      query: '?raw',
      import: 'default',
      eager: true,
    }) as Record<string, string>;
    expect(Object.keys(files).length).toBeGreaterThan(5);
    const comments = (t: string) => t.match(/<!--[\s\S]*?-->/g) ?? [];
    for (const [path, text] of Object.entries(files)) {
      const data = parseSceneFile(text);
      expect(patchSceneXml(text, data), path).toBe(text);
      if (data.entities.length > 60) data.entities.length = 60;
      const all = parseSceneFile(text);
      for (const { id } of data.entities.slice(0, 12)) {
        const next = structuredClone(all);
        const e = next.entities.find((x) => x.id === id)!;
        e.components = { ...e.components, Transform: { position: [9, 8, 7] } };
        const out = patchSceneXml(text, next);
        expect(out, `${path} ${id}`).not.toBeNull();
        expect(comments(out!), path).toEqual(comments(text));
      }
    }
  });
});

describe('遊戲端', () => {
  const Health = define.component('Health', () => ({ hp: 100 }));

  function setup() {
    const engine = new Engine({ scheduler: fakeScheduler().scheduler, pauseOnHidden: false });
    const ecs = new EcsPlugin();
    const plugin = new ScenePlugin();
    engine.use(ecs).use(plugin);
    return { world: ecs.world, debug: createRuntimeDebug(engine, ecs, plugin.hierarchy, plugin.scenes) };
  }

  test('改值時回傳場景檔的寫法：只有變了的欄位；沒有存讀規則的是 null', () => {
    const { world, debug } = setup();
    const e = world.spawn(Transform, Health);
    expect(debug.set({ e, component: 'Transform', path: ['position'], value: [1, 0, 0] }).file).toEqual({
      keys: { position: [1, 0, 0] },
    });
    // 位置在別的地方變了，不會混進來
    expect(debug.set({ e, component: 'Transform', path: ['rotation'], value: [0, 90, 0] }).file).toEqual({
      keys: { rotation: [0, 90, 0] },
    });
    expect(debug.set({ e, component: 'Transform', path: ['position'], value: [0, 0, 0] }).file).toEqual({
      keys: { position: undefined },
    });
    expect(debug.set({ e, component: 'Health', path: ['hp'], value: 1 }).file).toBeNull();
  });

  test('連續改同一個元件的寫法合在一起', () => {
    expect(mergePatch({ keys: { a: 1, b: 2 } }, { keys: { b: 3 } })).toEqual({ keys: { a: 1, b: 3 } });
    expect(mergePatch({ keys: { a: 1 } }, { all: 5 })).toEqual({ all: 5 });
    expect(patchOf('a', 'b')).toEqual({ all: 'b' });
    expect(patchOf({}, undefined)).toBeNull();
  });

  test('同一個鍵改了好幾個地方：寫回最後的樣子，不會被先前的蓋掉', () => {
    const color = change('lamp', 'set', 'MeshRenderer', { keys: { material: { color: 'a' } } });
    const rough = change('lamp', 'set', 'MeshRenderer', { keys: { material: { color: 'a', roughness: 1 }, layer: 2 } });
    const other = change('lamp', 'set', 'Light', { keys: { material: 1 } });
    // 又改一次顏色
    syncPatches([color, rough, other], 1, 'MeshRenderer', { keys: { material: { color: 'b', roughness: 1 } } });
    expect(color.file).toEqual({ keys: { material: { color: 'b', roughness: 1 } } });
    expect(rough.file).toEqual({ keys: { material: { color: 'b', roughness: 1 }, layer: 2 } });
    expect(other.file).toEqual({ keys: { material: 1 } });
  });

  test('移除、重新加上、再拿掉：還原的是原本的資料', () => {
    const { world, debug } = setup();
    const e = world.spawn(Health.with({ hp: 7 }));
    debug.remove({ e, component: 'Health' });
    debug.add({ e, component: 'Health' });
    debug.remove({ e, component: 'Health' });
    debug.restore({ e, component: 'Health' });
    expect(world.get(e, Health)!.hp).toBe(7);
  });

  test('加、移除、還原元件，銷毀', () => {
    const { world, debug } = setup();
    const e = world.spawn(Health.with({ hp: 7 }));
    expect(debug.types({ e }).map((t) => t.name)).toContain('Transform');
    expect(debug.types({ e }).map((t) => t.name)).not.toContain('Health');
    expect(debug.add({ e, component: 'Transform' })).toEqual({ file: { all: {} } });
    expect(world.has(e, Transform)).toBe(true);
    expect(() => debug.add({ e, component: 'Transform' })).toThrow('已經有');
    debug.remove({ e, component: 'Health' });
    expect(world.has(e, Health)).toBe(false);
    debug.restore({ e, component: 'Health' });
    expect(world.get(e, Health)!.hp).toBe(7);
    debug.destroy({ e });
    expect(world.isAlive(e)).toBe(false);
    expect(() => debug.destroy({ e })).toThrow('已經銷毀');
  });

  test('從檔案載入的實體知道自己在哪個檔案、哪個 id；用它找得回來', async () => {
    const { world, debug } = setup();
    const old = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ format: 'hero-scene', version: 1, entities: [{ id: 'a', components: { Transform: {} } }] }),
      )) as typeof fetch;
    try {
      const data = await load.sceneFile('./scenes/x.json');
      const e = sceneFile.spawn(world, data).entities.get('a')!;
      expect(debug.entity({ e })!.source).toEqual({ file: 'scenes/x.json', id: 'a' });
      expect(debug.find({ file: 'scenes/x.json', id: 'a' })).toBe(e);
      world.destroy(e);
      expect(debug.find({ file: 'scenes/x.json', id: 'a' })).toBeNull();
      const other = world.spawn(Transform);
      expect(debug.entity({ e: other })!.source).toBeNull();
    } finally {
      globalThis.fetch = old;
    }
  });

  test('外框的範圍：物件自己的座標，包含底下的網格', () => {
    const root = new Group();
    const mesh = new Mesh(new BoxGeometry(2, 2, 2));
    mesh.position.x = 3;
    root.add(mesh);
    root.position.set(10, 0, 0);
    root.updateMatrixWorld(true);
    const box = localBounds(root);
    expect(box.min.toArray()).toEqual([2, -1, -1]);
    expect(box.max.toArray()).toEqual([4, 1, 1]);
    expect(localBounds(new Group())).toEqual(new Box3());
  });
});
