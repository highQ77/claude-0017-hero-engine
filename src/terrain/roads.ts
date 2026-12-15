/**
 * 路的網格（地形檔案 paths 裡的路）：
 * - 路面（mesh）：沿著曲線貼著套用後的地面，兩側有路緣
 * - 橋（bridge）：橋面從起點的地面直直拉到終點的地面，兩側有矮牆當欄杆，底下離地面高的地方有橋墩
 * - 隧道口（tunnel）：起點、終點放一座拱門（隧道本身用「洞」挖地面、接上模型）
 * 產生的網格 userData.collide 為 true：Terrain 有物理時幫它們加上三角網格的碰撞體（橋走得上去）
 */
import * as THREE from 'three';
import type { Heightmap } from './heightmap';
import { type PathSample, samplePath } from './paths';
import type { TerrainPathDef } from './terrainFile';

/** 路面比地面高一點（不會和地面打架） */
const ROAD_LIFT = 0.04;

/** 曲線上每一點往左的方向 */
function normals(line: PathSample[]): [number, number][] {
  return line.map((_, i) => {
    const a = line[Math.max(0, i - 1)];
    const b = line[Math.min(line.length - 1, i + 1)];
    const tx = b.x - a.x;
    const tz = b.z - a.z;
    const len = Math.hypot(tx, tz) || 1;
    return [-tz / len, tx / len];
  });
}

/**
 * 沿著曲線掃過一個橫切面（profile：[往左的距離, 高度]），每一段的高度是 base(i, 橫向距離) ＋ profile 的高度
 * @param closed 橫切面是封閉的（橋面）：最後一點接回第一點
 */
function sweep(
  line: PathSample[],
  profile: [number, number][],
  base: (i: number, x: number, z: number) => number,
  closed: boolean,
  clip?: readonly [number, number, number, number] | null,
): THREE.BufferGeometry {
  const nrm = normals(line);
  const pos: number[] = [];
  const index: number[] = [];
  const m = profile.length;
  for (let i = 0; i < line.length; i++) {
    const [nx, nz] = nrm[i];
    for (const [v, h] of profile) {
      const x = line[i].x + nx * v;
      const z = line[i].z + nz * v;
      pos.push(x, base(i, x, z) + h, z);
    }
    if (i === 0) continue;
    // 切成區塊時只畫這一塊裡的那一段（這一段的中點在範圍裡）
    if (clip) {
      const cx = (line[i - 1].x + line[i].x) / 2;
      const cz = (line[i - 1].z + line[i].z) / 2;
      if (cx < clip[0] || cx >= clip[2] || cz < clip[1] || cz >= clip[3]) continue;
    }
    const segs = closed ? m : m - 1;
    for (let k = 0; k < segs; k++) {
      const k1 = (k + 1) % m;
      const a = (i - 1) * m + k;
      const b = (i - 1) * m + k1;
      const c = i * m + k;
      const d = i * m + k1;
      index.push(a, c, b, b, c, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(index);
  // 每個三角形各自的法線（路緣、橋的邊是硬邊）
  const flat = g.toNonIndexed();
  g.dispose();
  flat.computeVertexNormals();
  return flat;
}

function material(color: string, roughness = 0.9): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({
    color,
    roughness,
    metalness: 0,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  return m;
}

/**
 * 橋面的高度：起點的地面直直拉到終點的地面
 * @param hm 高度圖
 * @param line 曲線
 */
export function bridgeDeck(hm: Pick<Heightmap, 'sample'>, line: PathSample[]): number[] {
  if (line.length < 2) return line.map((p) => hm.sample(p.x, p.z));
  const a = line[0];
  const b = line[line.length - 1];
  const ya = hm.sample(a.x, a.z);
  const yb = hm.sample(b.x, b.z);
  const total = b.s || 1;
  return line.map((p) => ya + ((yb - ya) * p.s) / total);
}

/**
 * 隧道口的拱門（開口朝 +z；放好位置、轉向後用）
 * @param width 開口的寬
 */
function portalGeometry(width: number): THREE.BufferGeometry {
  const w = width / 2;
  const wall = Math.max(1, width * 0.25);
  const rise = w;
  const straight = Math.max(2.5, width * 0.35);
  const outer = new THREE.Shape();
  outer.moveTo(-w - wall, 0);
  outer.lineTo(w + wall, 0);
  outer.lineTo(w + wall, straight + rise + wall);
  outer.lineTo(-w - wall, straight + rise + wall);
  outer.closePath();
  const hole = new THREE.Path();
  hole.moveTo(-w, 0);
  hole.lineTo(w, 0);
  hole.lineTo(w, straight);
  hole.absarc(0, straight, w, 0, Math.PI, false);
  hole.lineTo(-w, 0);
  outer.holes.push(hole);
  const g = new THREE.ExtrudeGeometry(outer, { depth: 1.5, bevelEnabled: false, curveSegments: 16 });
  g.translate(0, 0, -0.75);
  return g;
}

/**
 * 路的網格沿著曲線每隔幾公尺取一點（橋面的高度 surface 也是每一點一個）
 * @param path 路
 */
export function roadLine(path: TerrainPathDef): PathSample[] {
  return samplePath(path.points, Math.max(0.5, Math.min(2, path.width / 4)));
}

/** 路有網格（路面、橋、隧道口） */
export function hasRoadObject(path: TerrainPathDef): boolean {
  return path.kind === 'road' && path.points.length >= 2 && !!(path.mesh || path.bridge || path.tunnel);
}

/**
 * 一條路的網格：路面、橋、隧道口（都沒有時 null）。path.clip：只畫這個範圍裡的（切成區塊時）
 * @param path 路
 * @param hm 高度圖（路已經套用到地形；路面貼著它）
 */
export function createRoadObject(path: TerrainPathDef, hm: Heightmap): THREE.Group | null {
  if (!hasRoadObject(path)) return null;
  const line = roadLine(path);
  if (line.length < 2) return null;
  const clip = path.clip ?? null;
  const inside = (x: number, z: number) => !clip || (x >= clip[0] && x < clip[2] && z >= clip[1] && z < clip[3]);
  const group = new THREE.Group();
  group.name = `road:${path.name}`;
  const hw = path.width / 2;
  if (path.bridge) {
    // 切成區塊時用整張地圖算好的橋面高度（surface）
    const deck = path.surface?.length === line.length ? path.surface : bridgeDeck(hm, line);
    // 橋面＋兩側 1 公尺的矮牆（封閉的橫切面：從左下開始逆時針）
    const t = 0.3;
    const profile: [number, number][] = [
      [hw + t, -0.6],
      [hw + t, 1],
      [hw, 1],
      [hw, 0],
      [-hw, 0],
      [-hw, 1],
      [-hw - t, 1],
      [-hw - t, -0.6],
    ];
    const g = sweep(line, profile, (i) => deck[i], true, clip);
    const mesh = new THREE.Mesh(g, material(path.roadColor ?? '#8d8a82'));
    mesh.name = 'bridge';
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.userData.collide = true;
    group.add(mesh);
    // 橋墩：每隔大約 10 公尺，橋面離地面超過 1.5 公尺的地方
    const pillars: THREE.BufferGeometry[] = [];
    let next = 6;
    for (let i = 1; i < line.length - 1; i++) {
      if (line[i].s < next) continue;
      next = line[i].s + 10;
      if (!inside(line[i].x, line[i].z)) continue;
      const ground = hm.sample(line[i].x, line[i].z);
      const top = deck[i] - 0.6;
      if (top - ground < 1.5) continue;
      const h = top - ground + 0.5;
      const p = new THREE.BoxGeometry(Math.max(0.8, path.width * 0.6), h, 1);
      const [nx, nz] = normals(line)[i];
      p.rotateY(Math.atan2(-nz, nx));
      p.translate(line[i].x, ground - 0.5 + h / 2, line[i].z);
      pillars.push(p);
    }
    for (const p of pillars) {
      const m = new THREE.Mesh(p, material(path.roadColor ?? '#8d8a82'));
      m.name = 'pillar';
      m.castShadow = m.receiveShadow = true;
      m.userData.collide = true;
      group.add(m);
    }
  } else if (path.mesh) {
    // 路面與路緣：貼著地面（每一點的高度都從高度圖讀）
    const curb = path.curb ?? 0.15;
    const cw = 0.3;
    const road = sweep(
      line,
      [
        [hw, 0],
        [-hw, 0],
      ],
      (_, x, z) => hm.sample(x, z) + ROAD_LIFT,
      false,
      clip,
    );
    const mesh = new THREE.Mesh(road, material(path.roadColor ?? '#55524d'));
    mesh.name = 'road';
    mesh.receiveShadow = true;
    group.add(mesh);
    if (curb > 0)
      for (const side of [1, -1]) {
        // 路緣：外側往下、上面、內側往下（左邊從外往內，右邊反過來，法線都朝外）
        const a = side * (hw + cw);
        const b = side * hw;
        const g = sweep(
          line,
          side > 0
            ? [
                [a, -0.1],
                [a, curb],
                [b, curb],
                [b, 0],
              ]
            : [
                [b, 0],
                [b, curb],
                [a, curb],
                [a, -0.1],
              ],
          (_, x, z) => hm.sample(x, z) + ROAD_LIFT,
          false,
          clip,
        );
        const c = new THREE.Mesh(g, material('#9a968e'));
        c.name = 'curb';
        c.castShadow = c.receiveShadow = true;
        group.add(c);
      }
  }
  if (path.tunnel) {
    const ends: [PathSample, PathSample][] = [];
    if (path.tunnel !== 'end') ends.push([line[0], line[1]]);
    if (path.tunnel !== 'start') ends.push([line[line.length - 1], line[line.length - 2]]);
    for (const [p, q] of ends) {
      if (!inside(p.x, p.z)) continue;
      const g = portalGeometry(path.width);
      // 開口朝向路往外的方向（從 q 往 p）
      g.rotateY(Math.atan2(p.x - q.x, p.z - q.z));
      g.translate(p.x, hm.sample(p.x, p.z) - 0.2, p.z);
      const m = new THREE.Mesh(g, material(path.roadColor ?? '#7d776c'));
      m.name = 'tunnel';
      m.castShadow = m.receiveShadow = true;
      m.userData.collide = true;
      group.add(m);
    }
  }
  return group.children.length ? group : null;
}
