/** 骨架的小工具：骨頭在模型空間（模型根物件的座標）的位置與旋轉 */
import * as THREE from 'three';

/** 骨頭在模型空間的矩陣（用目前的 position、quaternion、scale 算，不看可能過時的 matrixWorld） */
export function modelMatrix(node: THREE.Object3D, root: THREE.Object3D, out = new THREE.Matrix4()): THREE.Matrix4 {
  out.identity();
  const m = new THREE.Matrix4();
  for (let n: THREE.Object3D | null = node; n && n !== root; n = n.parent)
    out.premultiply(m.compose(n.position, n.quaternion, n.scale));
  return out;
}

/** 模型裡所有的骨頭（依父子順序） */
export function bonesOf(root: THREE.Object3D): THREE.Bone[] {
  const out: THREE.Bone[] = [];
  root.traverse((o) => {
    if ((o as THREE.Bone).isBone) out.push(o as THREE.Bone);
  });
  return out;
}
