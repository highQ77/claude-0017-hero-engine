/**
 * 內建的測試場景（後製編輯器的預覽）：每一樣東西都是用來看某一種效果的。
 * - 色卡（24 格，ColorChecker 的顏色）與 11 階灰階：看調色、白平衡、LUT 有沒有偏色、亮部暗部有沒有被吃掉
 * - 兩種膚色：調色最容易出問題的地方
 * - 很亮的自發光小球：看光暈
 * - 一排由近到遠的柱子：看景深
 * - 牆角、疊在一起的箱子：看環境光遮蔽
 * - 斜放的細棒：看反鋸齒
 * 都是 three.js 物件，直接放進繪製器的場景（不是 ECS 實體）。
 */
import * as THREE from 'three';

/** ColorChecker 24 色（sRGB，由左上到右下） */
export const COLOR_CHECKER = [
  '#735244',
  '#c29682',
  '#627a9d',
  '#576c43',
  '#8580b1',
  '#67bdaa',
  '#d67e2c',
  '#505ba6',
  '#c15a63',
  '#5e3c6c',
  '#9dbc40',
  '#e0a32e',
  '#383d96',
  '#469449',
  '#af363c',
  '#e7c71f',
  '#bb5695',
  '#0885a1',
  '#f3f3f2',
  '#c8c8c8',
  '#a0a0a0',
  '#7a7a79',
  '#555555',
  '#343434',
];

/** 預設的攝影機位置與看的點 */
export const TEST_CAMERA = { position: new THREE.Vector3(0.4, 1.7, 6.2), target: new THREE.Vector3(0.2, 1.1, -1) };

const std = (color: THREE.ColorRepresentation, roughness = 0.75, metalness = 0) =>
  new THREE.MeshStandardMaterial({ color, roughness, metalness });

function box(w: number, h: number, d: number, mat: THREE.Material, x: number, y: number, z: number): THREE.Mesh {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y, z);
  m.castShadow = m.receiveShadow = true;
  return m;
}

/** 建立測試場景（回傳一個群組，加到場景裡；dispose 釋放幾何與材質） */
export function buildTestScene(): { group: THREE.Group; dispose(): void } {
  const g = new THREE.Group();
  g.name = 'postfx-test-scene';

  // 地面
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(80, 80), std('#8b8b88', 0.9));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  g.add(floor);

  // 色卡：6 × 4 格，每格 0.46 公尺，裝在深色的板子上
  const board = box(3.3, 2.3, 0.08, std('#1b1b1c', 0.9), 0, 1.75, -1.04);
  g.add(board);
  COLOR_CHECKER.forEach((hex, i) => {
    const col = i % 6;
    const row = Math.floor(i / 6);
    const patch = new THREE.Mesh(new THREE.PlaneGeometry(0.44, 0.44), std(hex, 0.85));
    patch.position.set(-1.35 + col * 0.54, 2.56 - row * 0.54, -0.995);
    patch.receiveShadow = true;
    g.add(patch);
  });

  // 灰階：11 階，從黑到白（不受光，看色調映射與調色本身的曲線）
  for (let i = 0; i <= 10; i++) {
    const v = i / 10;
    const c = new THREE.Color().setRGB(v, v, v, THREE.SRGBColorSpace);
    const step = new THREE.Mesh(new THREE.PlaneGeometry(0.3, 0.3), new THREE.MeshBasicMaterial({ color: c }));
    step.position.set(-1.5 + i * 0.3, 0.42, -0.99);
    g.add(step);
  }
  g.add(box(3.4, 0.42, 0.06, std('#1b1b1c', 0.9), 0, 0.42, -1.05));

  // 膚色：亮、暗兩種
  const skin1 = new THREE.Mesh(new THREE.SphereGeometry(0.42, 48, 32), std('#d9a07f', 0.55));
  skin1.position.set(-2.75, 0.42, 0.7);
  const skin2 = new THREE.Mesh(new THREE.SphereGeometry(0.32, 48, 32), std('#8d5a3b', 0.55));
  skin2.position.set(-1.95, 0.32, 1.25);
  for (const s of [skin1, skin2]) {
    s.castShadow = s.receiveShadow = true;
    g.add(s);
  }

  // 自發光小球（光暈）
  const glows: [string, number, number, number][] = [
    ['#ffb060', 2.3, 0.55, 0.9],
    ['#60e0ff', 2.75, 0.95, 0.55],
    ['#ff60c8', 3.1, 0.3, 1.15],
  ];
  for (const [color, x, y, z] of glows) {
    const m = new THREE.MeshStandardMaterial({ color: '#000000', emissive: color, emissiveIntensity: 7 });
    const s = new THREE.Mesh(new THREE.SphereGeometry(0.13, 24, 16), m);
    s.position.set(x, y, z);
    g.add(s);
  }

  // 由近到遠的柱子（景深）
  for (let i = 0; i < 9; i++) {
    const z = 1.5 - i * 5;
    const pillar = box(0.35, 2.4, 0.35, std(i % 2 ? '#c9c2b4' : '#6f8fb0', 0.6), -4.6, 1.2, z);
    g.add(pillar);
  }

  // 牆角與箱子（環境光遮蔽）
  const wall = std('#d8d4cc', 0.9);
  g.add(box(2.6, 2.2, 0.12, wall, 4.6, 1.1, -1.4));
  g.add(box(0.12, 2.2, 2.4, wall, 5.86, 1.1, -0.26));
  const crate = std('#a07a52', 0.8);
  g.add(box(0.8, 0.8, 0.8, crate, 5.3, 0.4, -0.9));
  g.add(box(0.55, 0.55, 0.55, crate, 5.35, 1.075, -0.95));
  g.add(box(0.6, 0.6, 0.6, crate, 4.55, 0.3, -1.0));

  // 斜放的細棒（反鋸齒）
  const rod = std('#e8e8e8', 0.4, 0.2);
  for (let i = 0; i < 6; i++) {
    const r = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 1.6, 8), rod);
    r.position.set(1.0 + i * 0.16, 0.8, 1.6);
    r.rotation.z = 0.35 + i * 0.12;
    r.castShadow = true;
    g.add(r);
  }

  // 燈光（開著真實光影時會被天空與太陽取代）
  const hemi = new THREE.HemisphereLight(0xdfe8ff, 0x6b5a48, 1.1);
  const sun = new THREE.DirectionalLight(0xfff2e0, 2.6);
  sun.position.set(6, 9, 5);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  const cam = sun.shadow.camera as THREE.OrthographicCamera;
  cam.left = cam.bottom = -9;
  cam.right = cam.top = 9;
  sun.shadow.bias = -0.0004;
  g.add(hemi, sun);

  return {
    group: g,
    dispose() {
      g.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
        const mat = m.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(mat)) for (const x of mat) x.dispose();
        else mat?.dispose();
      });
    },
  };
}
