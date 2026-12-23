/** 關節在編輯時的樣子（世界座標的線段）：接點、軸、活動範圍、連到另一邊的線 */
import * as THREE from 'three';
import type { JointData } from '../../physics';

const RAD = Math.PI / 180;

/** 每種關節的顏色 */
export const JOINT_COLORS: Record<JointData['type'], number> = {
  fixed: 0xb0b4bc,
  ball: 0xc792ff,
  hinge: 0x66e08a,
  slider: 0x5bc8ff,
  rope: 0xffd166,
  spring: 0xff9f7a,
};

/**
 * 線段頂點（LineSegments 用，每兩個點一段）
 * @param d 關節
 * @param own 自己的世界矩陣
 * @param target 另一邊的世界矩陣（沒有另一邊時 null：接在世界上）
 * @param size 圖形大小（公尺）
 */
export function jointLinePoints(
  d: JointData,
  own: THREE.Matrix4,
  target: THREE.Matrix4 | null,
  size: number,
): THREE.Vector3[] {
  const out: THREE.Vector3[] = [];
  const at = new THREE.Vector3(d.anchor.x, d.anchor.y, d.anchor.z).applyMatrix4(own);
  const turn = new THREE.Quaternion();
  own.decompose(new THREE.Vector3(), turn, new THREE.Vector3());
  const axis = new THREE.Vector3(d.axis.x, d.axis.y, d.axis.z);
  if (axis.lengthSq() < 1e-10) axis.set(0, 1, 0);
  axis.normalize().applyQuaternion(turn);
  const line = (a: THREE.Vector3, b: THREE.Vector3) => out.push(a.clone(), b.clone());
  const plus = (v: THREE.Vector3, k: number) => at.clone().addScaledVector(v, k);
  /** 和軸垂直的方向 */
  const side = new THREE.Vector3(1, 0, 0).cross(axis);
  if (side.lengthSq() < 0.01) side.set(0, 0, 1).cross(axis);
  side.normalize();

  // 接點
  for (const v of [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)])
    line(plus(v, -size * 0.12), plus(v, size * 0.12));

  if (d.type === 'rope' || d.type === 'spring') {
    const other = new THREE.Vector3(d.targetAnchor.x, d.targetAnchor.y, d.targetAnchor.z);
    if (target) other.applyMatrix4(target);
    if (d.type === 'rope') line(at, other);
    else {
      // 彈簧：鋸齒
      const dir = other.clone().sub(at);
      const across = dir.clone().normalize().cross(axis);
      if (across.lengthSq() < 0.01) across.copy(side);
      across.normalize().multiplyScalar(size * 0.12);
      let last = at.clone();
      for (let i = 1; i <= 12; i++) {
        const p = at.clone().addScaledVector(dir, i / 12);
        if (i < 12) p.addScaledVector(across, i % 2 ? 1 : -1);
        line(last, p);
        last = p;
      }
    }
    return out;
  }
  if (target) line(at, new THREE.Vector3().setFromMatrixPosition(target));
  if (d.type === 'hinge') {
    line(plus(axis, -size * 0.6), plus(axis, size * 0.6));
    // 活動範圍：以「從接點看自己中心的方向」當作 0 度
    const zero = new THREE.Vector3().setFromMatrixPosition(own).sub(at);
    zero.addScaledVector(axis, -zero.dot(axis));
    if (zero.lengthSq() < 1e-6) zero.copy(side);
    zero.normalize().multiplyScalar(size);
    const [min, max] = d.limited ? [d.min, d.max] : [-180, 180];
    const ray = (deg: number) => at.clone().add(zero.clone().applyAxisAngle(axis, deg * RAD));
    if (d.limited) {
      line(at, ray(min));
      line(at, ray(max));
    }
    for (let i = 0; i < 32; i++) line(ray(min + ((max - min) * i) / 32), ray(min + ((max - min) * (i + 1)) / 32));
  } else if (d.type === 'slider') {
    const [min, max] = d.limited ? [d.min, d.max] : [-size * 1.5, size * 1.5];
    line(plus(axis, min), plus(axis, max));
    for (const v of [min, max])
      line(plus(axis, v).addScaledVector(side, -size * 0.2), plus(axis, v).addScaledVector(side, size * 0.2));
  } else if (d.type === 'ball' && d.limited) {
    const edge = axis
      .clone()
      .applyAxisAngle(side, d.swing * RAD)
      .multiplyScalar(size);
    const ray = (i: number) => at.clone().add(edge.clone().applyAxisAngle(axis, (i / 24) * Math.PI * 2));
    for (let i = 0; i < 24; i++) {
      line(ray(i), ray(i + 1));
      if (i % 6 === 0) line(at, ray(i));
    }
    line(at, plus(axis, size));
  }
  return out;
}
