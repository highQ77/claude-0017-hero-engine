/**
 * 偵錯畫面：剪影、頭的範圍、基準線、頭兩側最高點、手、按鈕。
 * 只用數字與剪影遮罩畫（不用 opencv）；座標是畫面座標 × width、height。
 */
import { POSE_LINES } from './pose';
import { HAND_LINES } from './sample';
import type { CamKitImpl } from './camkit';
import type { CamDebugLayer, DebugCanvas } from './types';

const ALL: readonly CamDebugLayer[] = [
  'silhouette',
  'head',
  'baseline',
  'sides',
  'hand',
  'buttons',
  'skeleton',
  'fingers',
];

/** 剪影的圖片（每一格重新填）：key 是 CamKit，避免多個 CamKit 互相覆蓋 */
const silCanvas = new WeakMap<object, { canvas: HTMLCanvasElement | OffscreenCanvas; image: ImageData }>();

function silhouetteImage(cam: CamKitImpl): CanvasImageSource | null {
  const mask = cam.silhouette;
  const { width: W, height: H } = cam.processSize;
  if (!mask || !W || !H || typeof ImageData === 'undefined') return null;
  let c = silCanvas.get(cam);
  if (!c || c.image.width !== W || c.image.height !== H) {
    const canvas =
      typeof document !== 'undefined'
        ? Object.assign(document.createElement('canvas'), { width: W, height: H })
        : typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(W, H)
          : null;
    if (!canvas) return null;
    c = { canvas, image: new ImageData(W, H) };
    silCanvas.set(cam, c);
  }
  const px = c.image.data;
  for (let i = 0, j = 0; i < mask.length; i++, j += 4) {
    px[j] = 63;
    px[j + 1] = 210;
    px[j + 2] = 255;
    px[j + 3] = mask[i] ? 110 : 0;
  }
  const g = c.canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  g?.putImageData(c.image, 0, 0);
  return c.canvas as CanvasImageSource;
}

/**
 * 畫偵錯圖層
 * @param cam CamKit
 * @param ctx 2D 繪圖環境
 * @param width 畫的寬
 * @param height 畫的高
 * @param layers 要畫哪些（預設全部）
 */
export function drawDebug(
  cam: CamKitImpl,
  ctx: DebugCanvas,
  width: number,
  height: number,
  layers: readonly CamDebugLayer[] = ALL,
): void {
  const on = new Set(layers);
  const { width: W, height: H } = cam.processSize;
  const sx = W ? width / W : 0;
  const sy = H ? height / H : 0;
  ctx.save();
  ctx.setLineDash([]);
  if (on.has('silhouette')) {
    const img = silhouetteImage(cam);
    if (img) ctx.drawImage(img, 0, 0, width, height);
  }
  const b = cam.pxBody;
  if (b && W) {
    if (on.has('head')) {
      ctx.strokeStyle = '#ffd23f';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.rect((b.hx - b.half) * sx, b.top * sy, 2 * b.half * sx, b.half * sy);
      ctx.stroke();
      ctx.fillStyle = '#ff3d7f';
      ctx.beginPath();
      ctx.arc(b.hx * sx, b.top * sy, 5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#00c878';
      ctx.beginPath();
      ctx.rect(b.box.x * sx, b.box.y * sy, b.box.width * sx, b.box.height * sy);
      ctx.stroke();
    }
    if (on.has('sides')) {
      ctx.strokeStyle = '#00ff8c';
      ctx.lineWidth = 2;
      ctx.beginPath();
      if (b.leftTop < H) {
        ctx.moveTo(0, b.leftTop * sy);
        ctx.lineTo((b.hx - b.half) * sx, b.leftTop * sy);
      }
      if (b.rightTop < H) {
        ctx.moveTo((b.hx + b.half) * sx, b.rightTop * sy);
        ctx.lineTo(width, b.rightTop * sy);
      }
      ctx.stroke();
    }
  }
  const base = cam.baseline;
  if (base && on.has('baseline')) {
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 1;
    ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(0, base.top * height);
    ctx.lineTo(width, base.top * height);
    ctx.moveTo(base.headX * width, 0);
    ctx.lineTo(base.headX * width, height);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  if (on.has('hand')) {
    const h = cam.pxHand;
    if (h?.shoulder && W) {
      ctx.fillStyle = '#5ac8ff';
      ctx.beginPath();
      ctx.arc(h.shoulder.x * sx, h.shoulder.y * sy, 5, 0, Math.PI * 2);
      ctx.fill();
    }
    // 畫面左邊的手綠色圈「左」、右邊的手紅色圈「右」（以畫面為準：鏡像時就是玩家的左右手；
    // 沒有鏡像的影片裡人面對鏡頭，玩家的右手在畫面左邊）；手放下（低於肩膀）時淡一點
    const [screenL, screenR] = cam.mirror ? [cam.hands.left, cam.hands.right] : [cam.hands.right, cam.hands.left];
    for (const [hand, color, text] of [
      [screenL, '#22dd66', '左'],
      [screenR, '#ff4545', '右'],
    ] as const) {
      if (!hand.found) continue;
      const x = hand.x * width;
      const y = hand.y * height;
      ctx.globalAlpha = hand.active ? 1 : 0.45;
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(x, y, 16, 0, Math.PI * 2);
      ctx.stroke();
      ctx.font = 'bold 13px system-ui, sans-serif';
      ctx.fillText(text, x + 19, y - 12);
      ctx.globalAlpha = 1;
    }
    // 停留按鈕用的游標：白點
    if (cam.hand.found && cam.hand.active) {
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(cam.hand.x * width, cam.hand.y * height, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  // 身體關鍵點（detector: 'model'）：頭、肩膀、手臂
  const lm = cam.pxPose;
  if (on.has('skeleton') && lm && W) {
    const ok = (i: number) => (lm[i]?.v ?? 0) >= 0.5;
    ctx.strokeStyle = '#b48cff';
    ctx.lineWidth = 3;
    ctx.beginPath();
    for (const [a, b] of POSE_LINES) {
      if (!ok(a) || !ok(b)) continue;
      ctx.moveTo(lm[a].x * sx, lm[a].y * sy);
      ctx.lineTo(lm[b].x * sx, lm[b].y * sy);
    }
    ctx.stroke();
    ctx.fillStyle = '#b48cff';
    for (const [a, b] of POSE_LINES)
      for (const i of [a, b]) {
        if (!ok(i)) continue;
        ctx.beginPath();
        ctx.arc(lm[i].x * sx, lm[i].y * sy, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
  }
  // 手指（fingers: true）：和手的圈一樣以畫面為準，畫面左邊的手綠色、右邊紅色；捏著時捏的位置畫實心圓
  if (on.has('fingers') && W) {
    const fingers = cam.fingers;
    for (const side of ['left', 'right'] as const) {
      const pts = cam.pxFingers[side];
      if (!pts) continue;
      const onScreenLeft = cam.mirror ? side === 'left' : side === 'right';
      const color = onScreenLeft ? '#4ade80' : '#f87171';
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (const [a, b] of HAND_LINES) {
        ctx.moveTo(pts[a].x * sx, pts[a].y * sy);
        ctx.lineTo(pts[b].x * sx, pts[b].y * sy);
      }
      ctx.stroke();
      const f = fingers[side];
      ctx.fillStyle = color;
      ctx.font = '14px sans-serif';
      ctx.fillText(f.shape, pts[0].x * sx + 6, pts[0].y * sy + 16);
      if (f.pinch) {
        ctx.beginPath();
        ctx.arc(f.pinchX * width, f.pinchY * height, 6, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  if (on.has('buttons')) {
    for (const btn of cam.buttons) {
      if (!btn.active) continue;
      const shape = btn.def.radius !== undefined ? 'circle' : 'rect';
      const cx = btn.x * width;
      const cy = btn.y * height;
      ctx.strokeStyle = btn.pressed ? '#ff3d7f' : btn.hover ? '#ffd23f' : '#ffffff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      if (shape === 'circle') ctx.arc(cx, cy, (btn.def.radius ?? 0) * width, 0, Math.PI * 2);
      else {
        const w = (btn.def.width ?? 0.2) * width;
        const h = (btn.def.height ?? 0.2) * height;
        ctx.rect(cx - w / 2, cy - h / 2, w, h);
      }
      ctx.stroke();
      if (btn.progress > 0) {
        ctx.fillStyle = '#ffd23f';
        const w = (btn.def.radius !== undefined ? btn.def.radius * 2 : (btn.def.width ?? 0.2)) * width;
        ctx.fillRect(
          cx - w / 2,
          cy + (btn.def.radius !== undefined ? btn.def.radius * width : ((btn.def.height ?? 0.2) * height) / 2) + 4,
          w * btn.progress,
          5,
        );
      }
      ctx.fillStyle = '#ffffff';
      ctx.font = '12px system-ui, sans-serif';
      const text = btn.def.label ?? btn.id;
      ctx.fillText(text, cx - w2(text), cy + 4);
    }
  }
  ctx.restore();
}

/** 文字大約一半的寬（不量字，偵錯用） */
const w2 = (s: string) => s.length * 3.3;
