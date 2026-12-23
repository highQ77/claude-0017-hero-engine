/**
 * 執行期檢查器在遊戲畫面上的東西（開發時才有）：選到的實體的外框、在畫面上點選。
 * 外框是蓋在畫布上的 SVG，不放進 3D 場景：遊戲暫停時也看得到，也不影響遊戲的物件。
 */
import { Box3, type BufferGeometry, Matrix4, type Mesh, type Object3D, Vector3 } from 'three';
import type { Engine } from '../core/Engine';
import type { Entity, World } from '../ecs';
import type { RenderPlugin } from '../render/RenderPlugin';
import { Transform } from './Transform';

export interface RuntimeOverlay {
  /** 顯示這個實體的外框一小段時間（檢查器會一直問；檢查器關掉後自己消失） */
  highlight(e: Entity): void;
  /** 開始（結束）在畫面上點選；點了、按 Esc 時呼叫 done（沒點到是 null） */
  pick(done: ((e: Entity | null) => void) | null): void;
  dispose(): void;
}

/** 多久沒有再問就收起來（毫秒） */
const KEEP_MS = 1000;
/** 重新量物件大小的間隔（毫秒）：每幀量太慢 */
const MEASURE_MS = 500;
const TOP = '2147483000';
const EDGES = [0, 1, 1, 3, 3, 2, 2, 0, 4, 5, 5, 7, 7, 6, 6, 4, 0, 4, 1, 5, 2, 6, 3, 7];

/** 物件自己的座標裡的範圍（包含底下的網格）；沒有網格時是空的 */
export function localBounds(root: Object3D): Box3 {
  const box = new Box3();
  const inverse = root.matrixWorld.clone().invert();
  const relative = new Matrix4();
  root.traverse((o) => {
    const geometry = (o as Mesh).geometry as BufferGeometry | undefined;
    if (!geometry?.attributes?.position) return;
    if (!geometry.boundingBox) geometry.computeBoundingBox();
    box.union(geometry.boundingBox!.clone().applyMatrix4(relative.multiplyMatrices(inverse, o.matrixWorld)));
  });
  return box;
}

export function createRuntimeOverlay(engine: Engine, world: World): RuntimeOverlay {
  const render = () => {
    const plugin = engine.getPlugin('render') as unknown as RenderPlugin | undefined;
    if (!plugin) return null;
    try {
      return { plugin, canvas: plugin.renderer.domElement };
    } catch {
      return null; // 還沒準備好
    }
  };

  // ───── 外框 ─────
  let svg: SVGSVGElement | null = null;
  let path: SVGPathElement | null = null;
  let target: Entity | null = null;
  let until = 0;
  let frame = 0;
  let measured = 0;
  let bounds = new Box3();
  const corner = new Vector3();

  const hide = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    target = null;
    svg?.remove();
  };

  const draw = () => {
    frame = 0;
    const now = performance.now();
    const r = render();
    const camera = r?.plugin.activeCameraObject;
    if (target === null || now > until || !r || !camera || !world.isAlive(target)) return hide();
    const object =
      r.plugin.getObject(target, 'mesh') ?? r.plugin.getObject(target, 'object') ?? r.plugin.getObject(target, 'light');
    const matrix = object?.matrixWorld ?? world.get(target, Transform)?.worldMatrix;
    if (!matrix) return hide();
    if (now - measured > MEASURE_MS) {
      measured = now;
      bounds = object ? localBounds(object) : new Box3();
      // 沒有網格（燈光、空的節點）：畫一個小方塊
      if (bounds.isEmpty()) bounds.set(new Vector3(-0.15, -0.15, -0.15), new Vector3(0.15, 0.15, 0.15));
    }
    const rect = r.canvas.getBoundingClientRect();
    const view = new Matrix4().multiplyMatrices(camera.matrixWorldInverse, matrix);
    const points: ([number, number] | null)[] = [];
    for (let i = 0; i < 8; i++) {
      corner.set(
        i & 1 ? bounds.max.x : bounds.min.x,
        i & 2 ? bounds.max.y : bounds.min.y,
        i & 4 ? bounds.max.z : bounds.min.z,
      );
      corner.applyMatrix4(view);
      // 在攝影機後面：這條線不畫
      if (corner.z > -0.01) points.push(null);
      else {
        corner.applyMatrix4(camera.projectionMatrix);
        points.push([((corner.x + 1) / 2) * rect.width, ((1 - corner.y) / 2) * rect.height]);
      }
    }
    let d = '';
    for (let i = 0; i < EDGES.length; i += 2) {
      const a = points[EDGES[i]];
      const b = points[EDGES[i + 1]];
      if (a && b) d += `M${a[0].toFixed(1)} ${a[1].toFixed(1)}L${b[0].toFixed(1)} ${b[1].toFixed(1)}`;
    }
    if (!svg) {
      svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.id = 'hero-runtime-outline';
      path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', '#ff9f0a');
      path.setAttribute('stroke-width', '2');
      svg.append(path);
    }
    svg.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;pointer-events:none;z-index:${TOP};overflow:hidden`;
    path!.setAttribute('d', d);
    if (!svg.isConnected) document.body.append(svg);
    frame = requestAnimationFrame(draw);
  };

  // ───── 點選 ─────
  let cover: HTMLElement | null = null;
  let finish: ((e: Entity | null) => void) | null = null;
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.stopImmediatePropagation();
    end(null);
  };
  const stop = () => {
    cover?.remove();
    cover = null;
    removeEventListener('keydown', onKey, true);
  };
  const end = (e: Entity | null) => {
    const done = finish;
    finish = null;
    stop();
    done?.(e);
  };

  return {
    highlight(e) {
      until = performance.now() + KEEP_MS;
      if (e !== target) {
        target = e;
        measured = 0;
      }
      if (!frame) frame = requestAnimationFrame(draw);
    },
    pick(done) {
      stop();
      finish = done;
      if (!done) return;
      // 整頁蓋一層：點擊不會傳給遊戲
      cover = document.createElement('div');
      cover.id = 'hero-runtime-pick';
      cover.style.cssText = `position:fixed;inset:0;cursor:crosshair;z-index:${TOP};touch-action:none`;
      for (const type of ['pointerdown', 'pointerup', 'pointermove', 'mousedown', 'mouseup', 'touchstart', 'touchend'])
        cover.addEventListener(type, (event) => event.stopPropagation());
      cover.addEventListener('click', (event) => {
        event.stopPropagation();
        const r = render();
        if (!r) return end(null);
        const rect = r.canvas.getBoundingClientRect();
        const x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
        const y = 1 - ((event.clientY - rect.top) / rect.height) * 2;
        end(r.plugin.pick(x, y)?.entity ?? null);
      });
      document.body.append(cover);
      addEventListener('keydown', onKey, true);
    },
    dispose() {
      finish = null;
      stop();
      hide();
    },
  };
}
