/**
 * 視角導覽（像 three.js 的 ViewHelper、Blender 右上角的軸）：畫面角落畫出 X（紅）、Y（綠）、Z（藍）三個軸，跟著攝影機轉。
 * - 點一個軸的圓：攝影機轉到從那一邊看（例如點 Y 是從正上方往下看），轉的過程是平滑的
 * - 在上面拖曳：繞著看的點轉動攝影機
 *
 * 用 2D 畫布畫（不用再畫一次 3D 場景），攝影機沒動時不重畫。攝影機的計算交給使用的編輯器（NavGizmoHost）。
 */
import * as THREE from 'three';

/** 導覽要用到的攝影機操作（編輯器提供） */
export interface NavGizmoHost {
  /** 攝影機的位置、看的點（世界座標） */
  view(): { position: THREE.Vector3; target: THREE.Vector3 };
  /**
   * 繞著看的點轉動
   * @param dTheta 水平（弧度，往右拖是正的）
   * @param dPhi 上下（弧度，往下拖是正的）
   */
  orbit(dTheta: number, dPhi: number): void;
  /**
   * 轉到從 dir 那一邊看（dir 是從看的點指向攝影機的方向）
   * @param dir 方向（長度 1）
   */
  viewFrom(dir: THREE.Vector3): void;
  /**
   * 這個方向能不能轉過去（例如地形編輯器不能從地面下往上看）；省略時都可以
   * @param dir 方向
   */
  allowed?(dir: THREE.Vector3): boolean;
}

/** 一個軸的圓 */
interface Ball {
  dir: THREE.Vector3;
  label: string;
  color: string;
  positive: boolean;
  /** 畫面上的位置（CSS 像素，相對畫布） */
  x: number;
  y: number;
  /** 往攝影機的程度（大的後畫） */
  depth: number;
}

const AXES: { dir: [number, number, number]; label: string; color: string }[] = [
  { dir: [1, 0, 0], label: 'X', color: '#ff5f57' },
  { dir: [0, 1, 0], label: 'Y', color: '#7fd34a' },
  { dir: [0, 0, 1], label: 'Z', color: '#4f9dff' },
];

/**
 * 在 parent 的角落加上視角導覽；回傳的物件有 update（每幀呼叫，攝影機沒動時不重畫）、setVisible、dispose
 * @param parent 放在哪裡（要是 position: relative 之類的容器）
 * @param host 攝影機的操作
 * @param size 邊長（CSS 像素，預設 96）
 */
export function createNavGizmo(
  parent: HTMLElement,
  host: NavGizmoHost,
  size = 96,
): { element: HTMLElement; update(): void; setVisible(v: boolean): void; dispose(): void } {
  const wrap = document.createElement('div');
  wrap.className = 'nav-gizmo';
  wrap.title = '視角：點一個軸從那一邊看（Y 是正上方）；拖曳轉動視角';
  Object.assign(wrap.style, {
    position: 'absolute',
    top: '10px',
    left: '10px',
    width: `${size}px`,
    height: `${size}px`,
    borderRadius: '50%',
    cursor: 'grab',
    touchAction: 'none',
    userSelect: 'none',
    zIndex: '5',
  } satisfies Partial<CSSStyleDeclaration>);
  const canvas = document.createElement('canvas');
  Object.assign(canvas.style, { width: '100%', height: '100%', display: 'block' });
  wrap.append(canvas);
  parent.append(wrap);
  const ctx = canvas.getContext('2d')!;

  const balls: Ball[] = AXES.flatMap((a) => [
    { dir: new THREE.Vector3(...a.dir), label: a.label, color: a.color, positive: true, x: 0, y: 0, depth: 0 },
    {
      dir: new THREE.Vector3(...a.dir).negate(),
      label: `-${a.label}`,
      color: a.color,
      positive: false,
      x: 0,
      y: 0,
      depth: 0,
    },
  ]);
  const R = size / 2;
  const reach = R - 13;
  let hover: Ball | null = null;
  let over = false;
  let lastKey = '';
  const right = new THREE.Vector3();
  const up = new THREE.Vector3();
  const fwd = new THREE.Vector3();

  const draw = () => {
    const dpr = Math.min(2, devicePixelRatio || 1);
    if (canvas.width !== Math.round(size * dpr)) canvas.width = canvas.height = Math.round(size * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);
    // 底：滑鼠移上來時亮一點
    ctx.beginPath();
    ctx.arc(R, R, R - 1, 0, Math.PI * 2);
    ctx.fillStyle = over ? 'rgba(255,255,255,0.16)' : 'rgba(16,18,22,0.28)';
    ctx.fill();
    const order = [...balls].sort((a, b) => a.depth - b.depth);
    // 正的軸畫一條線到圓
    for (const b of order) {
      if (!b.positive) continue;
      ctx.beginPath();
      ctx.moveTo(R, R);
      ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = b.color;
      ctx.lineWidth = 2.2;
      ctx.globalAlpha = 0.55 + 0.45 * ((b.depth + 1) / 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    for (const b of order) {
      const allowed = host.allowed?.(b.dir) ?? true;
      const r = b.positive ? 9 : 7;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b === hover && allowed ? r + 1.5 : r, 0, Math.PI * 2);
      ctx.globalAlpha = allowed ? 0.55 + 0.45 * ((b.depth + 1) / 2) : 0.25;
      if (b.positive) {
        ctx.fillStyle = b.color;
        ctx.fill();
      } else {
        ctx.fillStyle = 'rgba(20,22,26,0.55)';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = b.color;
        ctx.stroke();
      }
      if (b === hover && allowed) {
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
      }
      if (b.positive || b === hover) {
        ctx.globalAlpha = allowed ? 1 : 0.4;
        ctx.fillStyle = b.positive ? '#101114' : '#ffffff';
        ctx.font = `600 ${b.positive ? 11 : 9}px system-ui, sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(b.positive ? b.label : b.label, b.x, b.y + 0.5);
      }
    }
    ctx.globalAlpha = 1;
  };

  const update = () => {
    if (wrap.hidden) return;
    const { position, target } = host.view();
    fwd.copy(target).sub(position);
    if (fwd.lengthSq() < 1e-12) return;
    fwd.normalize();
    right.crossVectors(fwd, new THREE.Vector3(0, 1, 0));
    if (right.lengthSq() < 1e-8) right.set(1, 0, 0);
    right.normalize();
    up.crossVectors(right, fwd).normalize();
    const key = `${fwd.x.toFixed(4)},${fwd.y.toFixed(4)},${fwd.z.toFixed(4)},${hover?.label ?? ''},${over}`;
    if (key === lastKey) return;
    lastKey = key;
    for (const b of balls) {
      b.x = R + b.dir.dot(right) * reach;
      b.y = R - b.dir.dot(up) * reach;
      b.depth = -b.dir.dot(fwd);
    }
    draw();
  };

  /** 滑鼠下的圓（前面的優先） */
  const pick = (e: PointerEvent): Ball | null => {
    const r = wrap.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * size;
    const y = ((e.clientY - r.top) / r.height) * size;
    let best: Ball | null = null;
    for (const b of balls)
      if (Math.hypot(b.x - x, b.y - y) <= (b.positive ? 10 : 8) && (!best || b.depth > best.depth)) best = b;
    return best;
  };

  let drag: { x: number; y: number; moved: boolean; id: number } | null = null;
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    wrap.setPointerCapture(e.pointerId);
    drag = { x: e.clientX, y: e.clientY, moved: false, id: e.pointerId };
    wrap.style.cursor = 'grabbing';
  };
  const onMove = (e: PointerEvent) => {
    if (drag && drag.id === e.pointerId) {
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 3) return;
      drag.moved = true;
      drag.x = e.clientX;
      drag.y = e.clientY;
      host.orbit((-dx / size) * Math.PI, (-dy / size) * Math.PI);
      update();
      return;
    }
    const h = pick(e);
    if (h !== hover) {
      hover = h;
      update();
    }
  };
  const onUp = (e: PointerEvent) => {
    if (!drag || drag.id !== e.pointerId) return;
    const clicked = !drag.moved;
    drag = null;
    wrap.style.cursor = 'grab';
    if (!clicked) return;
    const b = pick(e);
    if (b && (host.allowed?.(b.dir) ?? true)) host.viewFrom(b.dir.clone());
  };
  const onEnter = () => {
    over = true;
    update();
  };
  const onLeave = () => {
    over = false;
    hover = null;
    update();
  };
  wrap.addEventListener('pointerdown', onDown);
  wrap.addEventListener('pointermove', onMove);
  wrap.addEventListener('pointerup', onUp);
  wrap.addEventListener('pointercancel', onUp);
  wrap.addEventListener('pointerenter', onEnter);
  wrap.addEventListener('pointerleave', onLeave);
  wrap.addEventListener('contextmenu', (e) => e.preventDefault());
  // 滾輪不要捲到後面的 3D 畫面
  wrap.addEventListener('wheel', (e) => e.stopPropagation());

  return {
    element: wrap,
    update,
    setVisible(v: boolean) {
      wrap.hidden = !v;
      lastKey = '';
      if (v) update();
    },
    dispose() {
      wrap.remove();
    },
  };
}
