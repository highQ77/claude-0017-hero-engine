/**
 * 根骨骼位移（root motion）：片段裡根骨骼（通常是 Hips）的水平位移與轉向，
 * 每幀算這一幀走了多少，套用到實體的 Transform（或只回報給角色控制器），根骨骼本身留在原地。
 *
 * 做法：
 * - 每個播放中的 action 依它這一幀的播放時間（前、後）取樣根骨骼的軌道，算差值；
 *   循環跨過結尾時接續（加上整圈的位移），所以循環的走路一直往前、不會跳回去。
 * - 混合、交叉淡化時依每個 action 的權重加總。
 * - 位移換到實體自己的座標（模型的骨架常常有旋轉、縮放，例如 Mixamo 的 Z 朝上、0.01 倍），
 *   只取水平（x、z）與繞 y 軸的轉向；上下（y）留在骨骼上（走路的起伏）。
 * - 所有圖層套用完之後，把根骨骼的水平位置與轉向固定回原本的姿勢（rest）。
 */
import * as THREE from 'three';

/** 片段的根骨骼軌道（取樣用） */
interface Sampler {
  pos: THREE.Interpolant | null;
  quat: THREE.Interpolant | null;
}

/** 一個實體的根骨骼 */
export interface RootBone {
  /** 根骨骼（root 底下） */
  bone: THREE.Object3D;
  /** 設定的名稱（'' 是自動） */
  key: string;
  /** 原本的姿勢（骨骼的父節點座標） */
  restPos: THREE.Vector3;
  restQuat: THREE.Quaternion;
  samplers: Map<THREE.AnimationClip, Sampler>;
}

/** 這一幀的根骨骼位移（實體自己的座標） */
export interface RootStep {
  /** 水平位移（y 一定是 0） */
  move: THREE.Vector3;
  /** 繞 y 軸的轉向（弧度） */
  yaw: number;
}

const MAX_LOOPS = 8;
const _m = new THREE.Matrix4();
const _m3 = new THREE.Matrix3();
const _m3i = new THREE.Matrix3();
const _qm = new THREE.Quaternion();
const _qmi = new THREE.Quaternion();
const _qRest = new THREE.Quaternion();
/** 原本姿勢（root 座標）的反向 */
const _qRestInv = new THREE.Quaternion();
const _pos = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _y = new THREE.Vector3(0, 1, 0);

/** 角度換到 -π～π */
const wrap = (a: number) => a - Math.round(a / (Math.PI * 2)) * Math.PI * 2;

/** 四元數繞 y 軸的部分（swing-twist 的 twist）的角度 */
function yawOf(q: THREE.Quaternion): number {
  if (Math.abs(q.y) < 1e-12 && Math.abs(q.w) < 1e-12) return 0;
  return wrap(2 * Math.atan2(q.y, q.w));
}

/**
 * 找根骨骼：有名稱就用那個節點；否則用第一根骨骼（樹的順序，通常是 Hips）
 * @param root 模型的根物件
 * @param name 根骨骼的名稱（'' 是自動）
 */
export function findRootBone(root: THREE.Object3D, name: string): RootBone | null {
  let bone: THREE.Object3D | undefined;
  if (name) bone = root.getObjectByName(name);
  else
    root.traverse((o) => {
      if (!bone && (o as THREE.Bone).isBone) bone = o;
    });
  if (!bone || bone === root) return null;
  return {
    bone,
    key: name,
    restPos: bone.position.clone(),
    restQuat: bone.quaternion.clone(),
    samplers: new Map(),
  };
}

/** 骨骼的父節點座標 → root 的座標（算進 _m3、_m3i、_qm、_qmi） */
function parentSpace(root: THREE.Object3D, r: RootBone): void {
  _m.identity();
  for (let o = r.bone.parent; o && o !== root; o = o.parent) {
    o.updateMatrix();
    _m.premultiply(o.matrix);
  }
  _m3.setFromMatrix4(_m);
  _m3i.copy(_m3).invert();
  _m.decompose(_pos, _qm, _scale);
  _qmi.copy(_qm).invert();
  _qRest.copy(_qm).multiply(r.restQuat);
  _qRestInv.copy(_qRest).invert();
}

function samplerOf(r: RootBone, clip: THREE.AnimationClip): Sampler {
  let s = r.samplers.get(clip);
  if (!s) {
    s = { pos: null, quat: null };
    for (const track of clip.tracks) {
      const p = THREE.PropertyBinding.parseTrackName(track.name);
      if (p.nodeName !== r.bone.name) continue;
      // createInterpolant 由 setInterpolation 放上去（three 的型別沒有寫）
      const make = () => (track as unknown as { createInterpolant(): THREE.Interpolant }).createInterpolant();
      if (p.propertyName === 'position') s.pos = make();
      else if (p.propertyName === 'quaternion') s.quat = make();
    }
    r.samplers.set(clip, s);
  }
  return s;
}

/** 片段在 t 秒時根骨骼的位置（root 的座標）與相對原本姿勢的轉向 */
function sampleAt(s: Sampler, r: RootBone, t: number, out: THREE.Vector3): number {
  if (s.pos) {
    const v = s.pos.evaluate(t);
    out.set(v[0], v[1], v[2]).applyMatrix3(_m3);
  } else out.copy(r.restPos).applyMatrix3(_m3);
  if (!s.quat) return 0;
  const v = s.quat.evaluate(t);
  _q.set(v[0], v[1], v[2], v[3]);
  _q.premultiply(_qm).multiply(_qRestInv);
  return yawOf(_q);
}

/** 片段從 a 秒播到 b 秒的位移（換到當下面向的座標）與轉向，加到 acc 上（乘上 w） */
function segment(s: Sampler, r: RootBone, a: number, b: number, w: number, acc: RootStep): void {
  const ya = sampleAt(s, r, a, _a);
  const yb = sampleAt(s, r, b, _b);
  _b.sub(_a);
  _b.y = 0;
  // 根骨骼的轉向固定掉了，所以片段裡的移動要轉到角色目前面向的座標
  _b.applyAxisAngle(_y, -yb);
  acc.move.addScaledVector(_b, w);
  acc.yaw += wrap(yb - ya) * w;
}

/**
 * 這一幀根骨骼走了多少（在 mixer.update 之後呼叫）
 * @param root 模型的根物件
 * @param r 根骨骼
 * @param actions 播放中的 action 與它們更新前的時間
 * @param advance 每個 action 這一幀前進的片段秒數（timeScale × delta；暫停或播完是 0）
 * @param out 結果
 */
export function rootStep(
  root: THREE.Object3D,
  r: RootBone,
  actions: readonly { action: THREE.AnimationAction; from: number; advance: number }[],
  out: RootStep,
): void {
  out.move.set(0, 0, 0);
  out.yaw = 0;
  parentSpace(root, r);
  let total = 0;
  for (const { action, from, advance } of actions) {
    const w = action.getEffectiveWeight();
    if (w <= 0) continue;
    const clip = action.getClip();
    const s = samplerOf(r, clip);
    if (!s.pos && !s.quat) continue;
    total += w;
    const d = clip.duration;
    const to = action.time;
    const loops =
      action.loop === THREE.LoopRepeat && d > 0 && advance !== 0
        ? Math.max(-MAX_LOOPS, Math.min(MAX_LOOPS, Math.floor((from + advance) / d)))
        : 0;
    if (loops === 0) segment(s, r, from, to, w, out);
    else if (loops > 0) {
      segment(s, r, from, d, w, out);
      for (let i = 1; i < loops; i++) segment(s, r, 0, d, w, out);
      segment(s, r, 0, to, w, out);
    } else {
      segment(s, r, from, 0, w, out);
      for (let i = 1; i < -loops; i++) segment(s, r, d, 0, w, out);
      segment(s, r, d, to, w, out);
    }
  }
  // 淡出到什麼都不播時位移跟著變小；交叉淡化時權重加起來是 1
  if (total > 1) {
    out.move.multiplyScalar(1 / total);
    out.yaw /= total;
  }
}

/**
 * 把根骨骼的水平位置與轉向固定回原本的姿勢（上下與其他方向的旋轉保留）
 * @param root 模型的根物件
 * @param r 根骨骼
 */
export function pinRootBone(root: THREE.Object3D, r: RootBone): void {
  parentSpace(root, r);
  const bone = r.bone;
  // 位置：和原本姿勢的差換到 root 的座標，去掉水平
  _a.copy(bone.position).sub(r.restPos).applyMatrix3(_m3);
  _a.x = 0;
  _a.z = 0;
  bone.position.copy(r.restPos).add(_a.applyMatrix3(_m3i));
  // 轉向：root 座標裡相對原本姿勢繞 y 軸的部分去掉
  _q.copy(_qm).multiply(bone.quaternion);
  _q2.copy(_q).multiply(_qRestInv);
  const yaw = yawOf(_q2);
  if (yaw !== 0) {
    _q2.setFromAxisAngle(_y, -yaw);
    _q.premultiply(_q2);
    bone.quaternion.copy(_qmi).multiply(_q);
  }
}
