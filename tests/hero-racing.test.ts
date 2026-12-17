/**
 * 範例專案 hero-racing：賽道（程序生成工具烘焙的 public/procgen/<名稱>/track.json）的形狀合理
 * （轉彎半徑夠大、護欄不交叉）、投影正確，AI 在不用畫面的模擬裡能跑完 3 圈，而且不會跑出護欄、不會卡住。
 */
import { describe, expect, test } from 'vitest';
import { World } from '../src/ecs';
import { TrackPath } from '../src/procgen';
import { Hierarchy } from '../src/scene';
import { AI_PROFILES, AIDriver } from '../projects/hero-racing/src/ai';
import { CAR_RADIUS, Car, DEFAULT_SPEC } from '../projects/hero-racing/src/car';
import { TRACKS } from '../projects/hero-racing/src/track';

const { readFileSync } = (await import('node:fs' as string)) as { readFileSync(path: URL, enc?: 'utf8'): string };
const PUBLIC = new URL('../projects/hero-racing/public/', import.meta.url);
/** 烘焙好的中心線 */
const loadTrack = (name: string) =>
  TrackPath.fromJSON(JSON.parse(readFileSync(new URL(`procgen/${name}/track.json`, PUBLIC), 'utf8')));
const track = loadTrack('classic');
const WALL = track.wall;

describe('hero-racing 的賽道', () => {
  test.each(TRACKS.map(([name]) => name))(
    '%s：一圈 500 ~ 1200 公尺；最小轉彎半徑大於護欄的距離（內側的護欄不會交叉）',
    (name) => {
      const t = loadTrack(name);
      expect(t.length).toBeGreaterThan(500);
      expect(t.length).toBeLessThan(1200);
      expect(t.minRadius()).toBeGreaterThan(t.wall + 1);
    },
  );

  test.each(TRACKS.map(([name]) => name))('%s：生成設定檔、烘焙的預製物件都在，預製物件引用的網格檔都在', (name) => {
    const prefab = readFileSync(new URL(`prefabs/procgen/${name}.xml`, PUBLIC), 'utf8');
    readFileSync(new URL(`procgen/${name}.procgen.json`, PUBLIC), 'utf8');
    const meshes = [...prefab.matchAll(/mesh="([^"]+)"/g)].map((m) => m[1]);
    expect(meshes.length).toBeGreaterThan(4);
    for (const m of meshes) expect(() => readFileSync(new URL(m, PUBLIC)), m).not.toThrow();
  });

  test('投影：中心線上的點離中心線 0；往右手邊移 3 公尺是 +3；沿線距離連續', () => {
    for (const s of [0, 100, 333, track.length - 5]) {
      const p = track.pointAt(s);
      const right = track.pointAt(s, 3);
      expect(Math.abs(track.project(p.x, p.z).lateral)).toBeLessThan(0.05);
      expect(track.project(right.x, right.z).lateral).toBeCloseTo(3, 1);
      // 沿線距離在一圈的頭尾接在一起（0 和 length 是同一點）
      const ds = Math.abs(track.project(p.x, p.z).s - s);
      expect(Math.min(ds, track.length - ds)).toBeLessThan(1.6);
    }
  });
});

describe('hero-racing 的車子與 AI', () => {
  /** 三輛 AI（遊戲裡的設定 AI_PROFILES）一起跑：記錄進度、最佳圈速、離中心線最遠多少 */
  function race(seconds: number) {
    const world = new World();
    new Hierarchy(world);
    const cars = AI_PROFILES.map((p, i) => {
      const car = new Car(world, track, p.color, { ...DEFAULT_SPEC, maxSpeed: DEFAULT_SPEC.maxSpeed * p.speed });
      car.place(track.length - 7 - i * 7, i % 2 ? 3 : -3);
      const ai = new AIDriver(car, track, p.skill, p.lane);
      return { name: p.name, car, ai, progress: 0, lastS: car.at.s, maxLateral: 0, laps: [] as number[], lapStart: 0 };
    });
    const dt = 1 / 120;
    for (let t = 0; t < seconds; t += dt)
      for (const c of cars) {
        c.car.update(c.ai.drive(dt), dt);
        let d = c.car.at.s - c.lastS;
        if (d > track.length / 2) d -= track.length;
        if (d < -track.length / 2) d += track.length;
        const before = Math.floor(c.progress / track.length);
        c.progress += d;
        c.lastS = c.car.at.s;
        if (Math.floor(c.progress / track.length) > before && c.progress > 0) {
          c.laps.push(t - c.lapStart);
          c.lapStart = t;
        }
        c.maxLateral = Math.max(c.maxLateral, Math.abs(c.car.at.lateral));
      }
    return cars;
  }

  test('山谷賽道：AI 也跑得完 3 圈，不會跑出護欄', () => {
    const valley = loadTrack('valley');
    const world = new World();
    new Hierarchy(world);
    const p = AI_PROFILES[0];
    const car = new Car(world, valley, p.color, DEFAULT_SPEC);
    car.place(valley.length - 7, 3);
    const ai = new AIDriver(car, valley, p.skill, p.lane);
    let progress = 0;
    let last = car.at.s;
    let maxLateral = 0;
    for (let t = 0; t < 120; t += 1 / 120) {
      car.update(ai.drive(1 / 120), 1 / 120);
      let d = car.at.s - last;
      if (d > valley.length / 2) d -= valley.length;
      if (d < -valley.length / 2) d += valley.length;
      progress += d;
      last = car.at.s;
      maxLateral = Math.max(maxLateral, Math.abs(car.at.lateral));
    }
    expect(progress / valley.length).toBeGreaterThan(3);
    expect(maxLateral).toBeLessThanOrEqual(valley.wall - CAR_RADIUS + 0.01);
  });

  test('AI 在 80 秒內跑完 3 圈，從頭到尾都在護欄內', () => {
    for (const c of race(80)) {
      expect(c.progress / track.length, c.name).toBeGreaterThan(3);
      expect(c.maxLateral, c.name).toBeLessThanOrEqual(WALL - CAR_RADIUS + 0.01);
    }
  });

  test('難度：AI 的最佳圈速在 17.5 ~ 19.5 秒（這台車的極限約 17.5 秒；太慢玩家會贏得太輕鬆）', () => {
    for (const c of race(80)) {
      const best = Math.min(...c.laps.slice(1));
      expect(best, c.name).toBeGreaterThan(17.5);
      expect(best, c.name).toBeLessThan(19.5);
    }
  });

  test('一直踩油門不轉彎：撞到護欄會被擋住，不會穿出去', () => {
    const world = new World();
    new Hierarchy(world);
    const car = new Car(world, track, '#ffffff');
    car.place(0, 0);
    let maxLateral = 0;
    for (let t = 0; t < 20; t += 1 / 120) {
      car.update({ throttle: 1, steer: 0, handbrake: false }, 1 / 120);
      maxLateral = Math.max(maxLateral, Math.abs(car.at.lateral));
    }
    expect(maxLateral).toBeLessThanOrEqual(WALL - CAR_RADIUS + 0.01);
  });
});
