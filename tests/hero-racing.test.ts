/**
 * 範例專案 hero-racing：賽道（程序生成工具烘焙的 public/procgen/<名稱>/track.json）的形狀合理
 * （轉彎半徑夠大、護欄不交叉）、投影正確，AI 在不用畫面的模擬裡能跑完 3 圈，而且不會跑出護欄、不會卡住。
 * 丘陵賽道（hills）跟著地形起伏：車子貼著路面、上坡比下坡慢，讓路後的地形檔案都在。
 * 山谷賽道（valley）是單程的：AI 開得到終點，頭尾的護欄擋得住車子。
 * 氮氣加速（超過平常的極速、用掉氮氣）與甩尾（轉得更急、速度只掉一點、累積氮氣）。
 */
import { describe, expect, test } from 'vitest';
import { World } from '../src/ecs';
import { TrackPath } from '../src/procgen';
import { Hierarchy } from '../src/scene';
import { AI_PROFILES, AIDriver } from '../projects/hero-racing/src/ai';
import { CAR_RADIUS, Car, type CarControls, DEFAULT_SPEC, NITRO_SPEED } from '../projects/hero-racing/src/car';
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
    '%s：一圈 500 ~ 1200 公尺（單程的 1000 ~ 2500 公尺）；最小轉彎半徑大於護欄的距離（內側的護欄不會交叉）',
    (name) => {
      const t = loadTrack(name);
      const race = t.finish - t.start;
      expect(race).toBeGreaterThan(t.closed ? 500 : 1000);
      expect(race).toBeLessThan(t.closed ? 1200 : 2500);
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

  test('山谷：單程；AI 開得到終點、不會跑出護欄；過了終點一直踩油門會被尾端的護欄擋住', () => {
    const valley = loadTrack('valley');
    expect(valley.closed).toBe(false);
    expect(valley.start).toBeGreaterThan(25);
    expect(valley.finish).toBeLessThan(valley.length - 20);
    const world = new World();
    new Hierarchy(world);
    const p = AI_PROFILES[0];
    const car = new Car(world, valley, p.color, DEFAULT_SPEC);
    car.place(valley.start - 7, 3);
    const ai = new AIDriver(car, valley, p.skill, p.lane);
    let maxLateral = 0;
    let finished = -1;
    for (let t = 0; t < 120 && finished < 0; t += 1 / 120) {
      car.update(ai.drive(1 / 120), 1 / 120);
      maxLateral = Math.max(maxLateral, Math.abs(car.at.lateral));
      if (car.at.s >= valley.finish) finished = t;
    }
    expect(finished, '開到終點的秒數').toBeGreaterThan(20);
    expect(maxLateral).toBeLessThanOrEqual(valley.wall - CAR_RADIUS + 0.01);
    // 過了終點繼續踩油門：停在尾端的護欄前面
    for (let t = 0; t < 8; t += 1 / 120) car.update({ ...ai.drive(1 / 120), throttle: 1 }, 1 / 120);
    const along = (car.x - car.at.x) * car.at.tx + (car.z - car.at.z) * car.at.tz;
    expect(car.at.s + along).toBeLessThanOrEqual(valley.length - CAR_RADIUS + 0.01);
    // 起點：倒車也出不去
    car.place(5, 0);
    for (let t = 0; t < 3; t += 1 / 120) car.update({ throttle: -1, steer: 0, handbrake: false }, 1 / 120);
    const back = (car.x - car.at.x) * car.at.tx + (car.z - car.at.z) * car.at.tz;
    expect(car.at.s + back).toBeGreaterThanOrEqual(CAR_RADIUS - 0.01);
  });

  test.each(['hills'])('%s：AI 也跑得完 3 圈，不會跑出護欄', (name) => {
    const valley = loadTrack(name);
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

  // 經典賽道 2026-12-17 改過路線後，三台 AI 的最佳圈速約 18.3～19.7 秒
  test('難度：AI 的最佳圈速在 17.5 ~ 20.5 秒（這台車的極限約 17.5 秒；太慢玩家會贏得太輕鬆）', () => {
    for (const c of race(80)) {
      const best = Math.min(...c.laps.slice(1));
      expect(best, c.name).toBeGreaterThan(17.5);
      expect(best, c.name).toBeLessThan(20.5);
    }
  });

  test('丘陵賽道：車子的高度是路面的高度；上坡加速比下坡慢；讓路後的地形檔案都在', () => {
    const hills = loadTrack('hills');
    expect(hills.hasHeights).toBe(true);
    const world = new World();
    new Hierarchy(world);
    const car = new Car(world, hills, '#ffffff');
    // 最陡的上坡、下坡（沿著行進方向）
    let up = 0;
    let down = 0;
    for (let i = 0; i < hills.count; i++) {
      const g = (hills.py[(i + 1) % hills.count] - hills.py[i]) / (hills.length / hills.count);
      if (g > (hills.py[(up + 1) % hills.count] - hills.py[up]) / (hills.length / hills.count)) up = i;
      if (g < (hills.py[(down + 1) % hills.count] - hills.py[down]) / (hills.length / hills.count)) down = i;
    }
    const speedAfter = (i: number) => {
      car.place(hills.dist[i] - 10, 0);
      for (let t = 0; t < 1; t += 1 / 120) car.update({ throttle: 1, steer: 0, handbrake: false }, 1 / 120);
      expect(Math.abs(car.y - hills.heightAt(car.at.s))).toBeLessThan(0.05);
      return car.speed;
    };
    expect(speedAfter(up)).toBeLessThan(speedAfter(down) - 0.3);
    const prefab = readFileSync(new URL('prefabs/procgen/hills.xml', PUBLIC), 'utf8');
    expect(prefab).toContain('<Terrain src="procgen/hills/terrain.terrain.json"/>');
    for (const f of ['terrain.terrain.json', 'terrain.height.png', 'terrain.splat.png', 'terrain.foliage.png'])
      expect(() => readFileSync(new URL(`procgen/hills/${f}`, PUBLIC)), f).not.toThrow();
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

  describe('氮氣與甩尾', () => {
    // 很寬的大圓：怎麼開都撞不到護欄
    const ring = TrackPath.fromPoints(
      Array.from({ length: 16 }, (_, i) => {
        const a = (i / 16) * Math.PI * 2;
        return [Math.cos(a) * 1500, Math.sin(a) * 1500] as [number, number];
      }),
      3,
      { road: 200, curb: 0, wall: 400 },
    );
    const drive = (car: Car, c: CarControls, seconds: number) => {
      for (let t = 0; t < seconds; t += 1 / 120) car.update(c, 1 / 120);
    };
    const newCar = () => {
      const world = new World();
      new Hierarchy(world);
      const car = new Car(world, ring, '#ffffff', { ...DEFAULT_SPEC });
      car.place(0, 0);
      return car;
    };

    test('氮氣：比平常快、超過平常的極速；用掉氮氣，用完就沒有', () => {
      const plain = newCar();
      const boost = newCar();
      boost.nitro = 1;
      drive(plain, { throttle: 1, steer: 0, handbrake: false }, 2.5);
      drive(boost, { throttle: 1, steer: 0, handbrake: false, nitro: true }, 2.5);
      expect(boost.speed).toBeGreaterThan(plain.speed + 5);
      expect(boost.nitro).toBeLessThan(0.3);
      // 開到極速再按氮氣：超過平常的極速
      const top = newCar();
      drive(top, { throttle: 1, steer: 0, handbrake: false }, 12);
      expect(top.speed).toBeLessThanOrEqual(DEFAULT_SPEC.maxSpeed + 0.01);
      top.nitro = 1;
      drive(top, { throttle: 1, steer: 0, handbrake: false, nitro: true }, 2.5);
      expect(top.speed).toBeGreaterThan(DEFAULT_SPEC.maxSpeed * 1.1);
      expect(top.speed).toBeLessThanOrEqual(DEFAULT_SPEC.maxSpeed * NITRO_SPEED + 0.01);
      // 氮氣用完：不再加速，慢慢降回平常的極速
      top.nitro = 0;
      drive(top, { throttle: 1, steer: 0, handbrake: false, nitro: true }, 4);
      expect(top.boosting).toBe(false);
      expect(top.speed).toBeLessThanOrEqual(DEFAULT_SPEC.maxSpeed + 0.5);
    });

    test('甩尾：高速拉手煞車＋轉向，轉得比一般轉向急、速度只掉一點、累積氮氣', () => {
      const setup = () => {
        const car = newCar();
        drive(car, { throttle: 1, steer: 0, handbrake: false }, 4);
        car.nitro = 0;
        return car;
      };
      const normal = setup();
      const drift = setup();
      const brake = setup();
      const v0 = drift.speed;
      const h0 = drift.heading;
      drive(normal, { throttle: 1, steer: 1, handbrake: false }, 1);
      drive(drift, { throttle: 1, steer: 1, handbrake: true }, 1);
      drive(brake, { throttle: 0, steer: 0, handbrake: true }, 1);
      expect(drift.drifting).toBe(true);
      expect(Math.abs(drift.heading - h0)).toBeGreaterThan(Math.abs(normal.heading - h0) * 1.3);
      expect(drift.slide).toBeGreaterThan(normal.slide);
      expect(drift.speed).toBeGreaterThan(v0 * 0.75);
      // 單純拉手煞車（不轉向）掉得比甩尾多
      expect(brake.speed).toBeLessThan(drift.speed);
      expect(drift.nitro).toBeGreaterThan(0.1);
      expect(normal.nitro).toBeLessThan(0.05);
    });
  });
});
