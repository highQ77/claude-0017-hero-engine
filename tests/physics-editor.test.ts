/** 物理編輯器：設定的修改（不碰畫面）、改名套用到場景檔、3D 場景編輯器的關節線、層接到 AI 與程序生成 */
import { describe, expect, test } from 'vitest';
import * as THREE from 'three';
import {
  LAYER_TEMPLATES,
  MATERIAL_PRESETS,
  type SettingsDoc,
  addLayer,
  changedMaterials,
  copyToMirror,
  freeName,
  mergeMaterials,
  mirrorBone,
  moveLayer,
  nameError,
  nextRelation,
  removeLayer,
  removeMaterial,
  renameLayer,
  renameMaterial,
  setAllRelations,
  setRelation,
  settingsWarnings,
} from '../src/editors/physics-editor/model';
import { jointLinePoints } from '../src/editors/s3d-editor/jointLines';
import { layerColor } from '../src/editors/shared/physicsLayers';
import { Joint, type JointData } from '../src/physics';
import {
  createPhysicsSettings,
  parsePhysicsSettings,
  relationOf,
  stringifyPhysicsSettings,
} from '../src/physics/physicsSettings';
import { bakeProcgen, parseProcgenFile, stringifyProcgenFile } from '../src/procgen';
import type { RagdollFile } from '../src/ragdoll';
import { physicsNamesIn, physicsNamesInCode, replacePhysicsName } from '../tools/physics-names';

const doc = (): SettingsDoc => ({
  file: { ...createPhysicsSettings(), layers: ['default', 'a', 'b', 'c'], pairs: {} },
  renames: [],
});

describe('碰撞層的修改', () => {
  test('關係和順序無關；改回碰撞時不留在檔案裡', () => {
    const { file } = doc();
    setRelation(file, 'b', 'a', 'ignore');
    expect(relationOf(file, 'a', 'b')).toBe('ignore');
    expect(Object.keys(file.pairs!)).toHaveLength(1);
    setRelation(file, 'a', 'b', 'overlap');
    expect(Object.keys(file.pairs!)).toHaveLength(1);
    setRelation(file, 'b', 'a', 'collide');
    expect(file.pairs).toEqual({});
    expect(nextRelation(nextRelation(nextRelation('collide')))).toBe('collide');
    setAllRelations(file, 'c', 'ignore');
    expect(file.layers.every((l) => relationOf(file, l, 'c') === 'ignore')).toBe(true);
  });

  test('改名、刪除、調整順序：關係跟著走，記下改名；default 不能動', () => {
    const d = doc();
    setRelation(d.file, 'a', 'b', 'ignore');
    setRelation(d.file, 'b', 'c', 'overlap');
    d.file.defaults = { layer: 'b', material: null };
    renameLayer(d, 'b', 'enemy');
    expect(relationOf(d.file, 'enemy', 'a')).toBe('ignore');
    expect(d.file.defaults.layer).toBe('enemy');
    moveLayer(d.file, 'enemy', -1);
    expect(d.file.layers).toEqual(['default', 'enemy', 'a', 'c']);
    expect(relationOf(d.file, 'c', 'enemy')).toBe('overlap');
    moveLayer(d.file, 'enemy', -1);
    expect(d.file.layers[0]).toBe('default');
    removeLayer(d, 'enemy');
    expect(d.file.pairs).toEqual({});
    expect(d.file.defaults.layer).toBe('default');
    removeLayer(d, 'default');
    renameLayer(d, 'default', 'x');
    expect(d.file.layers).toEqual(['default', 'a', 'c']);
    expect(d.renames).toEqual([
      { kind: 'layer', from: 'b', to: 'enemy' },
      { kind: 'layer', from: 'enemy', to: '' },
    ]);
  });

  test('名稱檢查、不重複的名稱、最多 16 層', () => {
    expect(nameError('player', ['a'])).toBeNull();
    expect(nameError('玩家', [])).not.toBeNull();
    expect(nameError('a', ['a'])).not.toBeNull();
    expect(nameError('a', ['a'], 'a')).toBeNull();
    expect(freeName('layer', ['layer', 'layer-2'])).toBe('layer-3');
    const { file } = doc();
    while (file.layers.length < 16) addLayer(file, `l${file.layers.length}`);
    expect(() => addLayer(file, 'more')).toThrow('16');
    expect(new Set(file.layers.map((_, i) => layerColor(i))).size).toBe(16);
  });

  test('範本與內建材質都是正確的設定檔', () => {
    for (const t of LAYER_TEMPLATES) {
      const file = t.file();
      file.materials = Object.fromEntries(MATERIAL_PRESETS.map((p) => [p.id, p.value]));
      expect(parsePhysicsSettings(stringifyPhysicsSettings(file)).layers, t.label).toEqual(file.layers);
      expect(settingsWarnings(file, { layers: {}, materials: {} }), t.label).toEqual([]);
    }
  });

  test('物理材質改名、刪除；提醒用到沒有的名稱（會考慮還沒存檔的改名）', () => {
    const d = doc();
    d.file.materials = { ice: { friction: 0 } };
    d.file.defaults = { layer: 'default', material: 'ice' };
    renameMaterial(d, 'ice', 'snow');
    expect(d.file.defaults.material).toBe('snow');
    const usage = { layers: { ghost: ['scenes/a.xml'] }, materials: { ice: ['scenes/a.xml'] } };
    const warnings = settingsWarnings(d.file, usage, d.renames);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ghost');
    removeMaterial(d, 'snow');
    expect(d.file.materials).toEqual({});
    expect(d.file.defaults.material).toBeNull();
  });
});

describe('改名套用到檔案', () => {
  const xml = `<Entity id="a"><MeshRenderer material="ice"/><Collider shape="box" layer="enemy" material="ice"/></Entity>`;
  test('XML：只改 Collider，網格的 material 不動；拿掉時移除屬性', () => {
    expect(physicsNamesIn('scenes/a.xml', xml, 'layer')).toEqual(['enemy']);
    expect(replacePhysicsName('scenes/a.xml', xml, { kind: 'material', from: 'ice', to: 'snow' })).toBe(
      xml.replace('layer="enemy" material="ice"', 'layer="enemy" material="snow"'),
    );
    expect(replacePhysicsName('scenes/a.xml', xml, { kind: 'layer', from: 'enemy', to: '' })).toBe(
      xml.replace(' layer="enemy"', ''),
    );
    expect(replacePhysicsName('scenes/a.xml', xml, { kind: 'layer', from: 'ene', to: 'x' })).toBe(xml);
  });

  test('JSON 場景、布娃娃、程序生成', () => {
    const json = JSON.stringify({ x: { layer: 'enemy' }, Collider: { a: '}', layer: 'enemy' } });
    expect(JSON.parse(replacePhysicsName('scenes/a.json', json, { kind: 'layer', from: 'enemy', to: 'foe' }))).toEqual({
      x: { layer: 'enemy' },
      Collider: { a: '}', layer: 'foe' },
    });
    expect(physicsNamesIn('physics/ragdolls/a.ragdoll.json', '{ "layer": "corpse" }', 'layer')).toEqual(['corpse']);
    const procgen = stringifyProcgenFile(
      parseProcgenFile({ format: 'hero-procgen', version: 1, generator: 'track', seed: 1, layer: 'terrain' }),
    );
    expect(physicsNamesIn('procgen/a.procgen.json', procgen, 'layer')).toEqual(['terrain']);
    expect(replacePhysicsName('procgen/a.procgen.json', procgen, { kind: 'layer', from: 'terrain', to: 'road' })).toBe(
      procgen.replace('"terrain"', '"road"'),
    );
  });

  test('程式裡寫到的名稱（顏色不算）', () => {
    const code = `{ layer: 'player', material: '#fff' } raycast(a, b, 5, { layers: ['enemy', "terrain"] }); layerMask(['pickup'])`;
    expect(physicsNamesInCode(code)).toEqual(['player', 'enemy', 'terrain', 'pickup']);
  });
});

test('程序生成：每個碰撞體都在指定的層；沒有指定時不寫', () => {
  const make = (layer?: string) =>
    bakeProcgen(
      parseProcgenFile({ format: 'hero-procgen', version: 1, generator: 'track', seed: 7, layer }),
      't',
    ).files.find((f) => f.path === 'prefabs/procgen/t.xml')!.data as string;
  const colliders = make('terrain').match(/<Collider\b[^>]*>/g)!;
  expect(colliders.length).toBeGreaterThan(0);
  for (const c of colliders) expect(c).toContain('layer="terrain"');
  expect(make()).not.toContain('layer=');
});

test('左右對稱：抄大小與關節範圍，扭轉方向相反', () => {
  const bone = (name: string, twist: [number, number], mass: number) => ({
    bone: name,
    rest: [0, 0, 0, 1] as [number, number, number, number],
    shape: 'capsule' as const,
    radius: mass / 10,
    length: 0.3,
    mass,
    joint: { type: 'ball' as const, axis: [1, 0, 0] as [number, number, number], swing: 60, twist },
  });
  const file = { bones: [bone('LeftArm', [-10, 30], 2), bone('RightArm', [0, 0], 1), bone('Head', [0, 0], 1)] };
  const right = mirrorBone(file as unknown as RagdollFile, 'LeftArm')!;
  expect(right.bone).toBe('RightArm');
  expect(mirrorBone(file as unknown as RagdollFile, 'Head')).toBeUndefined();
  copyToMirror(file.bones[0], right);
  expect(right).toMatchObject({ mass: 2, radius: 0.2, joint: { twist: [-30, 10] } });
});

test('關節線：點都是有限的、成對的；鉸鏈的軸跟著實體旋轉', () => {
  const own = new THREE.Matrix4().makeRotationZ(Math.PI / 2).setPosition(1, 2, 3);
  const target = new THREE.Matrix4().setPosition(5, 2, 3);
  for (const type of ['fixed', 'ball', 'hinge', 'slider', 'rope', 'spring'] as JointData['type'][])
    for (const limited of [false, true])
      for (const t of [null, target]) {
        const points = jointLinePoints({ ...Joint.create(), type, limited }, own, t, 1);
        expect(points.length % 2, type).toBe(0);
        expect(points.length).toBeGreaterThan(0);
        for (const p of points) expect(Number.isFinite(p.x + p.y + p.z), type).toBe(true);
      }
  // 軸 (0,1,0) 轉 90 度之後是 -x：軸的兩端 y 一樣
  const hinge = jointLinePoints({ ...Joint.create(), type: 'hinge' }, own, null, 1);
  const ends = hinge.slice(6, 8);
  expect(ends[0].y).toBeCloseTo(ends[1].y);
  expect(Math.abs(ends[0].x - ends[1].x)).toBeCloseTo(1.2);
});

describe('物理材質面板', () => {
  test('改過的材質；磁碟上被別的地方改了：只套上自己的材質修改', () => {
    const saved = {
      ...createPhysicsSettings(),
      materials: { ice: { friction: 0.02 }, wood: { friction: 0.5 }, mud: { friction: 1 } },
    };
    const mine = structuredClone(saved) as ReturnType<typeof createPhysicsSettings>;
    mine.materials = { ice: { friction: 0.1 }, wood: { friction: 0.5 }, gum: { friction: 2 } };
    expect(changedMaterials(saved, saved)).toEqual([]);
    expect(changedMaterials(saved, mine)).toEqual(['ice', 'mud', 'gum']);

    const disk = { ...structuredClone(saved), layers: ['default', 'car'], pairs: {} };
    disk.materials.wood.friction = 0.9;
    const merged = mergeMaterials(saved, mine, disk);
    expect(merged.layers).toEqual(['default', 'car']);
    expect(merged.materials).toEqual({ ice: { friction: 0.1 }, wood: { friction: 0.9 }, gum: { friction: 2 } });
    // 原本的不動
    expect(disk.materials.ice.friction).toBe(0.02);
    // 磁碟上沒有任何材質
    expect(mergeMaterials(saved, mine, createPhysicsSettings()).materials?.gum).toEqual({ friction: 2 });
  });
});
