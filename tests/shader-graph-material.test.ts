import { afterEach, describe, expect, test, vi } from 'vitest';
import type * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { parseSceneFile, stringifySceneXml } from '../src/scene';
import { meshRendererCodec } from '../src/render';
import { createMaterial, RenderResources } from '../src/render/descriptors';
import { registerMaterialFile } from '../src/render/materialFile';
import { ShaderPlugin } from '../src/shaders';
import { stringifyShaderGraphFile } from '../src/shaders/graph';
import { buildExample } from '../src/editors/shader-editor/examples';
import { fakeScheduler } from './helpers';

afterEach(() => vi.unstubAllGlobals());

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('材質描述 { shaderGraph }', () => {
  test('沒有安裝 ShaderPlugin：清楚的錯誤', () => {
    expect(() => createMaterial({ shaderGraph: 'shaders/a.shader.json' })).toThrow(/ShaderPlugin/);
  });

  test('安裝後：先建立不顯示的材質，節點圖載入後填入著色器；取消安裝後不能再用', async () => {
    const text = stringifyShaderGraphFile({ format: 'hero-shader-graph', version: 1, graph: buildExample('lava') });
    const fetched: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      fetched.push(url);
      return new Response(text);
    });
    const ecs = new EcsPlugin();
    const plugin = new ShaderPlugin();
    const engine = new Engine({ scheduler: fakeScheduler().scheduler, pauseOnHidden: false });
    engine.use(ecs).use(plugin);
    const m = createMaterial({ shaderGraph: 'shaders/lava.shader.json' }) as THREE.Material & {
      isNodeMaterial?: boolean;
      colorNode: unknown;
      positionNode: unknown;
      uniforms?: Record<string, { value: unknown }>;
    };
    expect(m.isNodeMaterial).toBe(true); // 節點材質（TSL）
    expect(m.visible).toBe(false);
    await flush();
    await flush();
    expect(fetched).toEqual(['shaders/lava.shader.json']);
    expect(m.visible).toBe(true);
    expect(m.colorNode).toBeTruthy(); // 顏色由節點圖決定
    expect(m.positionNode).toBeTruthy(); // 熔岩有頂點位移（Vertex Output）
    expect(Object.keys(m.uniforms ?? {})).toEqual(expect.arrayContaining(['uMouse', 'uLightDir', 'uAspect']));
    expect((m as unknown as { lights: boolean }).lights).toBe(false); // 不受光：顏色就是最後的顏色
    engine.removePlugin('shaders');
    expect(() => createMaterial({ shaderGraph: 'shaders/lava.shader.json' })).toThrow(/ShaderPlugin/);
  });

  test('光照選標準的節點圖：材質受燈光影響，有發光、裁切、參數', async () => {
    const text = stringifyShaderGraphFile({
      format: 'hero-shader-graph',
      version: 1,
      graph: buildExample('presetDissolve'),
    });
    vi.stubGlobal('fetch', async () => new Response(text));
    const engine = new Engine({ scheduler: fakeScheduler().scheduler, pauseOnHidden: false });
    engine.use(new EcsPlugin()).use(new ShaderPlugin());
    const m = createMaterial({ shaderGraph: 'shaders/dissolve.shader.json' }) as THREE.Material & {
      lights: boolean;
      emissiveNode: unknown;
      roughness: number;
      uniforms?: Record<string, { value: unknown }>;
    };
    await flush();
    await flush();
    expect(m.visible).toBe(true);
    expect(m.lights).toBe(true);
    expect(m.emissiveNode).toBeTruthy();
    expect(m.alphaTest).toBe(0.5);
    expect(m.roughness).toBe(0.35);
    expect(m.uniforms?.progress.value).toBe(0.35);
    engine.removePlugin('shaders');
  });

  test('材質檔的實例與 params：改開放的參數，沒寫的用節點圖裡的值；換參數不重新編譯，換節點圖才換材質', async () => {
    const text = stringifyShaderGraphFile({
      format: 'hero-shader-graph',
      version: 1,
      graph: buildExample('presetDissolve'),
    });
    vi.stubGlobal('fetch', async () => new Response(text));
    const engine = new Engine({ scheduler: fakeScheduler().scheduler, pauseOnHidden: false });
    engine.use(new EcsPlugin()).use(new ShaderPlugin());
    const instance = (params: Record<string, unknown>, shader = 'shaders/dissolve.shader.json') =>
      ({ format: 'hero-material', version: 1, type: 'shaderGraph', shader, params }) as const;
    registerMaterialFile('test:melt', instance({ progress: 0.8 }));
    const res = new RenderResources();
    const progress = (m: unknown) => (m as { uniforms: Record<string, { value: unknown }> }).uniforms.progress.value;
    const base = res.acquireMaterial({ material: 'test:melt' });
    const own = res.acquireMaterial({ material: 'test:melt', params: { progress: 0.1 } });
    const direct = res.acquireMaterial({ shaderGraph: 'shaders/dissolve.shader.json', params: { progress: 0.6 } });
    await flush();
    await flush();
    expect([base, own, direct].map((r) => progress(r.value))).toEqual([0.8, 0.1, 0.6]);
    expect(base.value.visible).toBe(true);

    const version = base.value.version;
    registerMaterialFile('test:melt', instance({ nope: 3 })); // 節點圖沒有的參數忽略
    expect(progress(base.value)).toBe(0.35); // 節點圖裡的值
    expect(progress(own.value)).toBe(0.1);
    expect(base.value.version).toBe(version);
    expect(res.material(base.key)).toBe(base.value);

    registerMaterialFile('test:melt', instance({}, 'shaders/other.shader.json'));
    expect(res.material(base.key)).not.toBe(base.value);
    engine.removePlugin('shaders');
  });

  test('場景檔：XML 寫成 <material shaderGraph="…"/>，存讀一樣', () => {
    const data = meshRendererCodec.write({
      ...meshRendererCodec.read(
        { geometry: { sphere: 0.5 }, material: { shaderGraph: 'shaders/lava.shader.json' } },
        {
          entity: 'a',
          component: 'MeshRenderer',
          warn() {},
        },
      ),
    } as never);
    const xml = stringifySceneXml({
      format: 'hero-scene',
      version: 1,
      entities: [{ id: 'm', components: { MeshRenderer: data } }],
    });
    expect(xml).toContain('shaderGraph="shaders/lava.shader.json"');
    const back = parseSceneFile(xml).entities[0].components!.MeshRenderer as { material: unknown };
    expect(back.material).toEqual({ shaderGraph: 'shaders/lava.shader.json' });
  });
});
