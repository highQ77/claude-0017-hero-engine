/**
 * 自動產生布娃娃設定：依常見的骨頭名稱（Mixamo、VRM、Unreal、Blender Rigify）找出主要的骨頭，
 * 用骨頭之間的距離估計每一段的大小，配上人體大概的質量比例與關節範圍。
 */
import * as THREE from 'three';
import { RAGDOLL_FORMAT, RAGDOLL_VERSION, type RagdollBone, type RagdollFile, type RagdollJoint } from './ragdollFile';
import { bonesOf, modelMatrix } from './pose';

type Side = 'L' | 'R' | '';
type Part = 'hips' | 'spine' | 'neck' | 'head' | 'upperArm' | 'foreArm' | 'hand' | 'thigh' | 'shin' | 'foot' | 'toe';

const PARTS: readonly (readonly [Part, RegExp])[] = [
  ['hips', /^(hips?|pelvis)$/],
  ['spine', /^(spine|chest|upperchest|torso)\d*$/],
  ['neck', /^neck\d*$/],
  ['head', /^head$/],
  ['upperArm', /^(arm|upperarm|uparm)$/],
  ['foreArm', /^(forearm|lowerarm|loarm)$/],
  ['hand', /^(hand|wrist)$/],
  ['thigh', /^(upleg|upperleg|thigh)$/],
  ['shin', /^(leg|lowerleg|shin|calf)$/],
  ['foot', /^(foot|ankle)$/],
  ['toe', /^(toe|toebase|toes|ball)$/],
];

/** 骨頭名稱 → 身體的哪一部分、左右（看不懂時 null） */
export function boneRole(name: string): { part: Part; side: Side } | null {
  let s = name.replace(/^mixamorig\d*[:_]?/i, '').replace(/^(DEF|ORG)[-_]/, '');
  let side: Side = '';
  const vrm = /^J_Bip_([CLR])_/.exec(s);
  if (vrm) {
    side = vrm[1] === 'C' ? '' : (vrm[1] as Side);
    s = s.slice(vrm[0].length);
  } else if (/left/i.test(s)) {
    side = 'L';
    s = s.replace(/left/i, '');
  } else if (/right/i.test(s)) {
    side = 'R';
    s = s.replace(/right/i, '');
  } else {
    // upperarm_l、upper_arm.L（three.js 會拿掉「.」→ upper_armL）、L_Thigh
    const m = /[._-]([lr])$/i.exec(s) ?? /[a-z0-9]([LR])$/.exec(s) ?? /^([lr])[._-]/i.exec(s);
    if (m) {
      side = m[1].toUpperCase() as Side;
      s = m.index === 0 && /^[lr][._-]/i.test(s) ? s.slice(2) : s.slice(0, s.length - 1);
    }
  }
  const base = s.toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const [part, re] of PARTS) if (re.test(base)) return { part, side };
  return null;
}

/** autoRagdoll 的結果 */
export interface AutoRagdollResult {
  /** 產生的設定；連骨盆、腿都找不到時是 null */
  file: RagdollFile | null;
  /** 找不到的部分（給人看的名稱） */
  missing: string[];
}

const LABELS: Record<Part, string> = {
  hips: '骨盆',
  spine: '脊椎',
  neck: '脖子',
  head: '頭',
  upperArm: '上臂',
  foreArm: '前臂',
  hand: '手',
  thigh: '大腿',
  shin: '小腿',
  foot: '腳',
  toe: '腳趾',
};

const Y = new THREE.Vector3(0, 1, 0);
const arr = (v: THREE.Vector3) => v.toArray() as [number, number, number];

/**
 * 依骨頭名稱自動產生布娃娃設定。模型要在原本的姿勢（還沒播動畫；通常是 T 字或 A 字姿勢）
 * @param root 模型的根物件（有骨架的 glTF）
 * @param options 總質量、模型的網址
 */
export function autoRagdoll(
  root: THREE.Object3D,
  options: {
    /** 總質量（公斤），預設 70 */
    totalMass?: number;
    /** 模型的網址（記在設定檔裡，物理編輯器打開時用） */
    model?: string;
  } = {},
): AutoRagdollResult {
  const found = new Map<string, { bone: THREE.Bone; p: THREE.Vector3; q: THREE.Quaternion }>();
  const spines: string[] = [];
  const scale = new THREE.Vector3();
  for (const bone of bonesOf(root)) {
    const role = boneRole(bone.name);
    if (!role) continue;
    let key = `${role.part}${role.side}`;
    if (role.part === 'spine') {
      key = `spine:${bone.name}`;
      spines.push(key);
    }
    if (found.has(key)) continue;
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    modelMatrix(bone, root).decompose(p, q, scale);
    found.set(key, { bone, p, q });
  }
  const missing: string[] = [];
  const need = (part: Part, side: Side = '') => {
    if (!found.has(part + side)) missing.push(`${side === 'L' ? '左' : side === 'R' ? '右' : ''}${LABELS[part]}`);
  };
  need('hips');
  if (!spines.length) missing.push(LABELS.spine);
  need('head');
  for (const part of ['upperArm', 'foreArm', 'thigh', 'shin', 'foot'] as const)
    for (const s of ['L', 'R'] as const) need(part, s);
  const at = (key: string) => found.get(key)?.p;
  const hips = found.get('hips');
  const thighL = at('thighL');
  const thighR = at('thighR');
  if (!hips || !thighL || !thighR) return { file: null, missing };

  // 身體的方向：上、左、前（面向哪裡由左右腿決定）
  const headP = at('head') ?? hips.p.clone().addScaledVector(Y, 0.6);
  const up = headP.clone().sub(hips.p).normalize();
  const left = thighL.clone().sub(thighR);
  const hipWidth = left.length();
  left.addScaledVector(up, -left.dot(up)).normalize();
  const forward = left.clone().cross(up).normalize();
  const down = up.clone().negate();
  const back = forward.clone().negate();
  // 頭頂到腳底大約的高度
  const footP = at('footL') ?? at('footR') ?? thighL.clone().addScaledVector(down, headP.distanceTo(hips.p) * 1.2);
  const height = headP.clone().sub(footP).dot(up) * 1.2;
  /** 方塊的寬（左右）與深（前後）：模型左右沿 X 或 Z 軸 */
  const alongX = Math.abs(left.x) >= Math.abs(left.z);
  const size = (width: number, tall: number, depth: number): [number, number, number] =>
    alongX ? [width, tall, depth] : [depth, tall, width];

  const bones: RagdollBone[] = [];
  const has = new Set<string>();
  const add = (key: string, parentKeys: string[], b: Omit<RagdollBone, 'bone' | 'rest' | 'parent'>) => {
    const f = found.get(key);
    if (!f) return;
    const parent = parentKeys.find((k) => has.has(k));
    const { joint, ...shape } = b;
    has.add(key);
    bones.push({
      bone: f.bone.name,
      ...(parent ? { parent: found.get(parent)!.bone.name } : {}),
      rest: f.q.toArray() as [number, number, number, number],
      ...shape,
      ...(parent ? { joint } : {}),
    });
  };
  const ball = (axis: THREE.Vector3, swing: number, twist: number): RagdollJoint => ({
    type: 'ball',
    axis: arr(axis),
    swing,
    twist: [-twist, twist],
  });
  const hinge = (axis: THREE.Vector3, min: number, max: number): RagdollJoint => ({
    type: 'hinge',
    axis: arr(axis.normalize()),
    limits: [min, max],
  });
  /** 從 from 到 to 的膠囊 */
  const limb = (from: THREE.Vector3, to: THREE.Vector3, thick: number) => {
    const d = to.clone().sub(from);
    const len = Math.max(d.length(), 0.01);
    const radius = len * thick;
    return {
      shape: 'capsule' as const,
      direction: arr(d.clone().normalize()),
      offset: arr(d.multiplyScalar(0.5)),
      radius,
      length: Math.max(0, len - radius * 2),
    };
  };

  // 軀幹：骨盆、脊椎的第一節與最後一節（胸口）
  const first = spines[0];
  const chest = spines.length > 1 ? spines[spines.length - 1] : undefined;
  add('hips', [], {
    shape: 'box',
    offset: arr(up.clone().multiplyScalar(0.01 * height)),
    size: size(hipWidth * 1.5, height * 0.1, height * 0.11),
    mass: 0.15,
  });
  const neckP = at('neck') ?? headP.clone().addScaledVector(down, height * 0.05);
  const torso = (from: THREE.Vector3, to: THREE.Vector3, width: number) => {
    const d = to.clone().sub(from);
    return {
      shape: 'box' as const,
      direction: arr(up),
      offset: arr(d.clone().multiplyScalar(0.5)),
      size: size(width, Math.max(0.02, d.length() * 0.95), height * 0.115),
    };
  };
  if (first)
    add(first, ['hips'], {
      ...torso(at(first)!, chest ? at(chest)! : neckP, hipWidth * 1.45),
      mass: chest ? 0.13 : 0.35,
      joint: ball(up, 25, 15),
    });
  const armL = at('upperArmL');
  const armR = at('upperArmR');
  const shoulders = armL && armR ? armL.distanceTo(armR) : hipWidth * 1.8;
  if (chest)
    add(chest, [first, 'hips'], { ...torso(at(chest)!, neckP, shoulders * 0.85), mass: 0.25, joint: ball(up, 25, 20) });
  const top = [chest, first, 'hips'].filter((k): k is string => k !== undefined);
  const headR = height * 0.065;
  add('head', top, {
    shape: 'sphere',
    offset: arr(up.clone().multiplyScalar(headR * 0.95)),
    radius: headR,
    mass: 0.08,
    joint: ball(up, 40, 50),
  });

  for (const s of ['L', 'R'] as const) {
    const arm = at(`upperArm${s}`);
    const fore = at(`foreArm${s}`);
    const out = s === 'L' ? left : left.clone().negate();
    if (arm && fore) {
      const dir = fore.clone().sub(arm).normalize();
      add(`upperArm${s}`, top, { ...limb(arm, fore, 0.19), mass: 0.03, joint: ball(dir, 95, 60) });
      // 沒有手的骨頭：前臂和上臂一樣長
      const hand = at(`hand${s}`) ?? fore.clone().add(fore.clone().sub(arm));
      const bend = hand.clone().sub(fore).normalize().cross(forward);
      add(`foreArm${s}`, [`upperArm${s}`], {
        ...limb(fore, hand.clone().addScaledVector(hand.clone().sub(fore), 0.3), 0.13),
        mass: 0.025,
        joint: hinge(bend.lengthSq() > 1e-6 ? bend : out.clone().cross(forward), -5, 140),
      });
    }
    const thigh = at(`thigh${s}`)!;
    const shin = at(`shin${s}`);
    const foot = at(`foot${s}`);
    if (!shin) continue;
    add(`thigh${s}`, ['hips'], {
      ...limb(thigh, shin, 0.17),
      mass: 0.1,
      joint: ball(shin.clone().sub(thigh).normalize(), 70, 30),
    });
    const ankle = foot ?? shin.clone().add(shin.clone().sub(thigh));
    add(`shin${s}`, [`thigh${s}`], {
      ...limb(shin, ankle, 0.13),
      mass: 0.05,
      joint: hinge(ankle.clone().sub(shin).normalize().cross(back), -5, 135),
    });
    if (foot) {
      const toe = at(`toe${s}`) ?? foot.clone().addScaledVector(forward, height * 0.08);
      const flat = toe.clone().sub(foot);
      const drop = Math.max(0.01, -flat.dot(up));
      flat.addScaledVector(up, -flat.dot(up));
      const len = Math.max(flat.length(), height * 0.06);
      const dir = flat.lengthSq() > 1e-8 ? flat.normalize() : forward.clone();
      add(`foot${s}`, [`shin${s}`], {
        shape: 'box',
        direction: arr(dir),
        offset: arr(
          dir
            .clone()
            .multiplyScalar(len * 0.5)
            .addScaledVector(down, drop * 0.6),
        ),
        size: size(height * 0.05, len * 1.7, Math.max(0.03, drop * 0.8)),
        mass: 0.015,
        joint: ball(down, 30, 15),
      });
    }
  }
  return {
    file: {
      format: RAGDOLL_FORMAT,
      version: RAGDOLL_VERSION,
      ...(options.model ? { model: options.model } : {}),
      totalMass: options.totalMass ?? 70,
      bones,
    },
    missing,
  };
}
