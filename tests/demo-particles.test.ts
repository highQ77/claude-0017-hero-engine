/// <reference types="vite/client" />
/**
 * 範例專案 official-demo-010-particles：場景檔建立實體沒有警告、遊戲程式（src/main.ts）用到的 id 都在，
 * 每個粒子特效檔格式正確，場景檔裡 ParticleFx 指向的特效檔都存在。
 */
import { describe, expect, test } from 'vitest';
import { World } from '../src/ecs';
import { Hierarchy, HierarchyKey, SceneCodecs, parseSceneFile, spawnSceneFile, transformCodec } from '../src/scene';
import { cameraCodec, lightCodec, meshRendererCodec } from '../src/render';
import { ParticleFx, particleEmitterCodec, parseParticleEffect } from '../src/particles';
import { particleFxCodec } from '../src/particles/ParticleFx';

const ROOT = '../projects/official-demo-010-particles/public/';
const scene = (
  import.meta.glob('../projects/official-demo-010-particles/public/scenes/main.xml', {
    query: '?raw',
    import: 'default',
    eager: true,
  }) as Record<string, string>
)[`${ROOT}scenes/main.xml`];
const particleFiles = Object.fromEntries(
  Object.entries(
    import.meta.glob('../projects/official-demo-010-particles/public/particles/*.particle.json', {
      query: '?raw',
      import: 'default',
      eager: true,
    }) as Record<string, string>,
  ).map(([path, text]) => [path.replace(ROOT, ''), text]),
);

function spawn() {
  const world = new World();
  world.setResource(HierarchyKey, new Hierarchy(world));
  const codecs = new SceneCodecs();
  for (const c of [transformCodec, meshRendererCodec, cameraCodec, lightCodec, particleEmitterCodec, particleFxCodec])
    codecs.register(c as never);
  return { world, spawned: spawnSceneFile(world, parseSceneFile(scene), codecs) };
}

describe('official-demo-010-particles', () => {
  test('每個粒子特效檔格式正確、沒有警告', () => {
    expect(Object.keys(particleFiles).length).toBeGreaterThanOrEqual(8);
    for (const [path, text] of Object.entries(particleFiles)) {
      const warnings: string[] = [];
      expect(() => parseParticleEffect(text, (m) => warnings.push(m)), path).not.toThrow();
      expect(warnings, path).toEqual([]);
    }
  });

  test('場景檔建立實體沒有警告，遊戲程式用到的 id 都在', () => {
    const { spawned } = spawn();
    expect(spawned.warnings).toEqual([]);
    for (const id of ['camera', 'ground', 'campfire-fx', 'bomb-fx', 'comet'])
      expect(spawned.entities.has(id), id).toBe(true);
  });

  test('場景裡 ParticleFx 指向的特效檔都存在；介面能切換的營火特效也都在', () => {
    const { world, spawned } = spawn();
    const srcs = [...spawned.entities.values()]
      .map((e) => world.get(e, ParticleFx)?.src)
      .filter((s): s is string => !!s);
    expect(srcs.length).toBeGreaterThanOrEqual(8);
    for (const src of srcs) expect(particleFiles[src], src).toBeDefined();
    for (const name of ['campfire', 'magic', 'heal', 'explosion'])
      expect(particleFiles[`particles/${name}.particle.json`], name).toBeDefined();
  });
});
