import * as THREE from 'three';
import type { Scheduler } from '../src/core';

/** 手動推進的排程器：frame(ms) 模擬經過一幀 */
export function fakeScheduler() {
  let now = 0;
  let pending: ((t: number) => void) | null = null;
  const scheduler: Scheduler = {
    request(cb) {
      pending = cb;
      return 1;
    },
    cancel() {
      pending = null;
    },
    now: () => now,
  };
  return {
    scheduler,
    get pending() {
      return pending;
    },
    advance(ms: number) {
      now += ms;
    },
    frame(ms: number) {
      now += ms;
      const cb = pending;
      if (!cb) throw new Error('沒有排定的下一幀');
      pending = null;
      cb(now);
    },
  };
}

/**
 * 繪製器替身：記錄 render 呼叫，其他沒實作的方法一律當成什麼都不做。
 * 後製管線（TSL 節點）可以在 Node 裡建立；實際的 GPU 繪製不檢查。
 */
export function fakeRenderer() {
  const calls: { scene: THREE.Object3D; camera: THREE.Camera; target: unknown }[] = [];
  let target: unknown = null;
  const base = {
    domElement: { parentElement: null, remove() {} },
    shadowMap: {},
    autoClear: true,
    toneMapping: THREE.NoToneMapping as THREE.ToneMapping,
    toneMappingExposure: 1,
    outputColorSpace: THREE.SRGBColorSpace,
    getPixelRatio: () => 1,
    getSize: (v: THREE.Vector2) => v.set(200, 100),
    getDrawingBufferSize: (v: THREE.Vector2) => v.set(200, 100),
    getClearColor: (c: THREE.Color) => c.set(0, 0, 0),
    getClearAlpha: () => 1,
    getRenderTarget: () => target,
    setRenderTarget: (t: unknown) => {
      target = t;
    },
    render(scene: THREE.Object3D, camera: THREE.Camera) {
      scene.updateMatrixWorld();
      calls.push({ scene, camera, target });
    },
  };
  const renderer = new Proxy(base as Record<string | symbol, unknown>, {
    get: (obj, key) => (key in obj ? obj[key] : () => undefined),
  });
  return { renderer: renderer as unknown as import('three/webgpu').WebGPURenderer, calls, base };
}
