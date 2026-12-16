/**
 * 3D 場景編輯器的光線模式（畫面的部分）：燈的照射範圍、陰影範圍、光照探針的格子、只看一盞燈、
 * 關掉所有的燈、亮度熱圖、預覽一天裡的時間。都只在編輯器裡，不改場景檔。
 * 面板（改設定的部分）在 lightingPanel.ts。
 */
import * as THREE from 'three';
import { clamp, dot, max, mix, step, vec3, vec4 } from 'three/tsl';
import type { Engine } from '../../core';
import type { World } from '../../ecs';
import type { PostProcessingPlugin } from '../../postfx';
import { Light } from '../../render';
import type { RenderPlugin } from '../../render/RenderPlugin';
import { getEnvironment, setEnvironmentView } from '../../render/environment';
import { LightProbeGrid, type LightProbeGridData, probePosition } from '../../render/lightProbes';
import { Transform } from '../../scene';
import type { PostFxPass } from '../../shaders/ShaderLibrary';
import type { WorldSync } from './sync';

/** 光線模式需要的編輯器東西 */
export interface LightingContext {
  engine: Engine;
  world: World;
  render: RenderPlugin;
  sync: WorldSync;
  /** 需要後製外掛（亮度熱圖用；場景本身沒有後製時也裝上） */
  needPostfx(on: boolean): void;
}

/** 亮度熱圖：畫面上的亮度換成顏色（深藍太暗、綠色剛好、黃橘偏亮、紅色快過曝、洋紅已經過曝） */
function heatmapPass(): PostFxPass {
  return {
    enabled: true,
    // biome-ignore lint/suspicious/noExplicitAny: TSL 節點
    apply(input: any) {
      const l = dot(input.rgb, vec3(0.2126, 0.7152, 0.0722));
      let c = mix(vec3(0.03, 0.03, 0.25), vec3(0.1, 0.35, 1), clamp(l.div(0.1), 0, 1));
      c = mix(c, vec3(0.15, 0.85, 0.3), clamp(l.sub(0.1).div(0.25), 0, 1));
      c = mix(c, vec3(1, 0.88, 0.1), clamp(l.sub(0.35).div(0.35), 0, 1));
      c = mix(c, vec3(1, 0.3, 0.08), clamp(l.sub(0.7).div(0.25), 0, 1));
      c = mix(c, vec3(1, 0.1, 1), step(0.995, max(input.r, max(input.g, input.b))));
      return vec4(c, 1);
    },
  };
}

/** 一個燈的照射範圍線框（燈自己的座標：點光源是球、聚光燈是圓錐） */
function rangeGeometry(kind: string, distance: number, angle: number): THREE.BufferGeometry | null {
  if (kind === 'point') return new THREE.EdgesGeometry(new THREE.SphereGeometry(Math.max(distance, 0.01), 16, 8), 1);
  if (kind !== 'spot') return null;
  const len = distance > 0 ? distance : 10;
  const r = Math.tan(angle) * len;
  const pts: number[] = [];
  const n = 24;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const b = ((i + 1) / n) * Math.PI * 2;
    pts.push(Math.cos(a) * r, Math.sin(a) * r, -len, Math.cos(b) * r, Math.sin(b) * r, -len);
  }
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2;
    pts.push(0, 0, 0, Math.cos(a) * r, Math.sin(a) * r, -len);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  return g;
}

/** 光照探針格子的線框：範圍的方塊，每個探針一個小十字 */
function probeGridLines(grid: LightProbeGridData, box: THREE.Material, dots: THREE.Material): THREE.Group {
  const group = new THREE.Group();
  group.add(
    new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(grid.size.x, grid.size.y, grid.size.z)), box),
  );
  const pts: number[] = [];
  const p = new THREE.Vector3();
  const s = 0.15;
  const n = (v: number) => Math.max(1, Math.min(16, Math.round(v)));
  for (let z = 0; z < n(grid.counts.z); z++)
    for (let y = 0; y < n(grid.counts.y); y++)
      for (let x = 0; x < n(grid.counts.x); x++) {
        probePosition(grid, x, y, z, p);
        pts.push(
          p.x - s,
          p.y,
          p.z,
          p.x + s,
          p.y,
          p.z,
          p.x,
          p.y - s,
          p.z,
          p.x,
          p.y + s,
          p.z,
          p.x,
          p.y,
          p.z - s,
          p.x,
          p.y,
          p.z + s,
        );
      }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  group.add(new THREE.LineSegments(g, dots));
  for (const c of group.children) c.renderOrder = 997;
  return group;
}

export class LightingOverlay {
  /** 光線模式開著（燈的範圍、只看一盞燈、熱圖、時間預覽只在這時有效；探針的格子隨時都畫） */
  active = false;
  /** 只看這盞燈（實體 id）：其他燈暫時不發光 */
  solo: string | null = null;
  /** 關掉場景裡所有的燈（只看天空光與太陽） */
  lightsOff = false;
  /** 畫出點光源、聚光燈的照射範圍 */
  showRanges = true;
  /** 畫出會投射陰影的平行光（含真實光影的太陽）的陰影範圍 */
  showShadows = false;
  /** 亮度熱圖 */
  heatmap = false;
  /** 預覽的時間（null：用場景的設定）；只改畫面，不改場景檔 */
  previewHour: number | null = null;

  private readonly rangeMaterial = new THREE.LineBasicMaterial({ color: 0xffd166, transparent: true, opacity: 0.45 });
  private readonly probeMaterial = new THREE.LineBasicMaterial({ color: 0x9d7bff, transparent: true, opacity: 0.55 });
  private readonly probeDots = new THREE.LineBasicMaterial({ color: 0xd0bfff, transparent: true, opacity: 0.9 });
  private readonly ranges = new Map<string, { lines: THREE.LineSegments; key: string }>();
  private readonly probes = new Map<string, { lines: THREE.Group; key: string }>();
  private readonly shadowHelpers = new Map<THREE.DirectionalLight, THREE.CameraHelper>();
  private readonly pass = heatmapPass();
  private passOwner: PostProcessingPlugin | null = null;
  private viewSet = false;

  constructor(private readonly ctx: LightingContext) {}

  /** 每幀（繪製外掛同步之後、繪製之前） */
  update(playing: boolean, clean: boolean): void {
    const { world, sync, render } = this.ctx;
    const on = this.active && !playing;
    // 只看一盞燈、關掉所有的燈：直接改 three.js 的燈（繪製外掛每幀會從元件寫回，所以每幀都要做）
    if (on && (this.solo !== null || this.lightsOff))
      for (const [id, e] of sync.entries()) {
        if (!world.has(e, Light)) continue;
        const l = render.getObject(e, 'light') as THREE.Light | undefined;
        if (l && (this.lightsOff || id !== this.solo)) l.intensity = 0;
      }
    this.updateRanges(on && this.showRanges && !clean);
    this.updateShadows(on && this.showShadows && !clean);
    this.updateProbes(!playing && !clean);
    this.updateHeatmap(on && this.heatmap);
    // 時間預覽：顯示用的設定（不改場景的設定）
    const env = on && this.previewHour !== null ? getEnvironment(render) : null;
    if (env) {
      setEnvironmentView(render, { ...env, hour: this.previewHour! });
      this.viewSet = true;
    } else if (this.viewSet) {
      setEnvironmentView(render, null);
      this.viewSet = false;
    }
  }

  private updateRanges(show: boolean): void {
    const { world, sync, render } = this.ctx;
    const seen = new Set<string>();
    if (show)
      for (const [id, e] of sync.entries()) {
        const l = world.get(e, Light);
        const t = world.get(e, Transform);
        if (!l || !t || (l.kind !== 'point' && l.kind !== 'spot') || (l.kind === 'point' && l.distance <= 0)) continue;
        const key = `${l.kind},${l.distance},${l.angle}`;
        let entry = this.ranges.get(id);
        if (!entry || entry.key !== key) {
          if (entry) this.remove(this.ranges, id);
          const g = rangeGeometry(l.kind, l.distance, l.angle);
          if (!g) continue;
          const lines = new THREE.LineSegments(g, this.rangeMaterial);
          lines.matrixAutoUpdate = false;
          lines.renderOrder = 997;
          render.scene.add(lines);
          entry = { lines, key };
          this.ranges.set(id, entry);
        }
        // 範圍不跟著縮放（燈的距離是公尺）
        const pos = new THREE.Vector3();
        const rot = new THREE.Quaternion();
        t.worldMatrix.decompose(pos, rot, new THREE.Vector3());
        entry.lines.matrix.compose(pos, rot, new THREE.Vector3(1, 1, 1));
        entry.lines.matrixWorldNeedsUpdate = true;
        seen.add(id);
      }
    for (const id of [...this.ranges.keys()]) if (!seen.has(id)) this.remove(this.ranges, id);
  }

  private updateShadows(show: boolean): void {
    const scene = this.ctx.render.scene;
    const lights = new Set<THREE.DirectionalLight>();
    if (show)
      scene.traverse((o) => {
        const l = o as THREE.DirectionalLight;
        if (l.isDirectionalLight && l.castShadow && l.intensity > 0) lights.add(l);
      });
    for (const l of lights) {
      let helper = this.shadowHelpers.get(l);
      if (!helper) {
        helper = new THREE.CameraHelper(l.shadow.camera);
        helper.renderOrder = 997;
        scene.add(helper);
        this.shadowHelpers.set(l, helper);
      }
      l.shadow.camera.updateMatrixWorld();
      helper.update();
    }
    for (const [l, helper] of [...this.shadowHelpers]) {
      if (lights.has(l)) continue;
      scene.remove(helper);
      helper.dispose();
      this.shadowHelpers.delete(l);
    }
  }

  private updateProbes(show: boolean): void {
    const { world, sync, render } = this.ctx;
    const seen = new Set<string>();
    if (show)
      for (const [id, e] of sync.entries()) {
        const g = world.get(e, LightProbeGrid);
        const t = world.get(e, Transform);
        if (!g || !t) continue;
        const key = JSON.stringify([g.size, g.counts]);
        let entry = this.probes.get(id);
        if (!entry || entry.key !== key) {
          if (entry) this.remove(this.probes, id);
          const lines = probeGridLines(g, this.probeMaterial, this.probeDots);
          lines.matrixAutoUpdate = false;
          render.scene.add(lines);
          entry = { lines, key };
          this.probes.set(id, entry);
        }
        entry.lines.matrix.copy(t.worldMatrix);
        entry.lines.matrixWorldNeedsUpdate = true;
        seen.add(id);
      }
    for (const id of [...this.probes.keys()]) if (!seen.has(id)) this.remove(this.probes, id);
  }

  private updateHeatmap(on: boolean): void {
    const postfx = this.ctx.engine.getPlugin<PostProcessingPlugin>('postfx') ?? null;
    if (on) {
      this.ctx.needPostfx(true);
      if (postfx && this.passOwner !== postfx) {
        this.passOwner?.removePass(this.pass);
        postfx.addPass(this.pass, 'display');
        this.passOwner = postfx;
      }
    } else if (this.passOwner) {
      this.passOwner.removePass(this.pass);
      this.passOwner = null;
      this.ctx.needPostfx(false);
    }
  }

  private remove(map: Map<string, { lines: THREE.Object3D }>, id: string): void {
    const entry = map.get(id);
    if (!entry) return;
    this.ctx.render.scene.remove(entry.lines);
    entry.lines.traverse((o) => (o as THREE.LineSegments).geometry?.dispose());
    map.delete(id);
  }

  /** 畫的輔助線（烘焙探針時藏起來） */
  objects(): THREE.Object3D[] {
    return [
      ...[...this.ranges.values()].map((r) => r.lines),
      ...[...this.probes.values()].map((p) => p.lines),
      ...this.shadowHelpers.values(),
    ];
  }

  /** 拿掉所有輔助線、恢復畫面 */
  dispose(): void {
    for (const id of [...this.ranges.keys()]) this.remove(this.ranges, id);
    for (const id of [...this.probes.keys()]) this.remove(this.probes, id);
    this.updateShadows(false);
    this.passOwner?.removePass(this.pass);
    this.passOwner = null;
    if (this.viewSet) setEnvironmentView(this.ctx.render, null);
    this.rangeMaterial.dispose();
    this.probeMaterial.dispose();
    this.probeDots.dispose();
  }
}
