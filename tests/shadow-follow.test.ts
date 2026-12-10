/**
 * Light.shadowFollow：平行光的陰影範圍跟著攝影機（燈光搬到攝影機附近，方向不變；位置對齊陰影貼圖的像素）
 */
import { describe, expect, test } from 'vitest';
import * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, Transform } from '../src/scene';
import { Light, RenderPlugin, spawn } from '../src/render';
import { fakeScheduler } from './helpers';

function setup() {
  const clock = fakeScheduler();
  const ecs = new EcsPlugin();
  const fakeRenderer = {
    domElement: { parentElement: null, remove() {} },
    shadowMap: {},
    setPixelRatio() {},
    setSize() {},
    render() {},
    clear() {},
    dispose() {},
  } as unknown as import('three/webgpu').WebGPURenderer;
  const render = new RenderPlugin({ renderer: fakeRenderer, size: { width: 100, height: 100 }, shadows: true });
  const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false });
  engine.use(ecs).use(new ScenePlugin()).use(render);
  engine.start();
  return { world: ecs.world, render, clock };
}

const lightOf = (render: RenderPlugin) => {
  let found: THREE.DirectionalLight | null = null;
  render.scene.traverse((o) => {
    if (o instanceof THREE.DirectionalLight) found = o;
  });
  return found as unknown as THREE.DirectionalLight;
};
const direction = (l: THREE.DirectionalLight) => {
  l.updateMatrixWorld(true);
  return l.target.getWorldPosition(new THREE.Vector3()).sub(l.getWorldPosition(new THREE.Vector3())).normalize();
};

describe('陰影跟著攝影機', () => {
  test('燈光搬到攝影機附近；照明方向不變', () => {
    const { world, render, clock } = setup();
    const cam = spawn.camera(world, { position: [200, 5, 300], target: [200, 0, 290] });
    const sun = spawn.light(world, { kind: 'directional', position: [10, 20, 10], castShadow: true });
    clock.frame(16);
    const light = lightOf(render);
    const before = direction(light);
    // 沒開 shadowFollow：燈光在原本的位置
    expect(light.getWorldPosition(new THREE.Vector3()).distanceTo(new THREE.Vector3(10, 20, 10))).toBeLessThan(1e-3);
    Object.assign(world.get(sun, Light)!, { shadowFollow: true, shadowArea: 40 });
    clock.frame(16);
    const pos = light.getWorldPosition(new THREE.Vector3());
    // 燈光在攝影機前方的範圍中心「往光源方向」40 公尺：離攝影機不遠
    expect(pos.distanceTo(new THREE.Vector3(200, 5, 300))).toBeLessThan(80);
    expect(direction(light).dot(before)).toBeGreaterThan(0.9999);
    // 攝影機移動：燈光跟著
    world.require(cam, Transform).position.set(-300, 5, 0);
    clock.frame(16);
    expect(light.getWorldPosition(new THREE.Vector3()).distanceTo(new THREE.Vector3(-300, 5, 0))).toBeLessThan(80);
  });
});
