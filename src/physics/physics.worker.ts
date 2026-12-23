/**
 * 物理的 Web Worker（PhysicsPlugin.create({ worker: true })）：Rapier 的模擬（world.step）在這裡做。
 *
 * 主執行緒有一份結構一樣的 Rapier 世界（射線、範圍查詢、讀速度用），建立、移除、設定、施力都記成操作送過來；
 * 這裡照順序套用、推進，再把動態剛體的姿態、速度與碰撞事件送回去。
 *
 * 訊息：
 *   init  { gravity }                 → ready 或 error { message }
 *   steps { id, steps: [{ ops, dt }] } → result { id, bodies, events, sleeping }
 *   close                             → 釋放，結束 Worker
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import { BODY_STRIDE, type PhysicsOp, applyProps, applySettings, descFromSpec, describeProps } from './physicsShapes';
import { type BuiltJoint, type JointSpec, applyMotor, buildJoint, destroyJoint } from './joints';

/** 主執行緒送來的訊息 */
export type PhysicsRequest =
  | { type: 'init'; gravity: { x: number; y: number; z: number }; solverIterations?: number }
  | { type: 'steps'; id: number; steps: { ops: PhysicsOp[]; dt: number }[] }
  | { type: 'close' };

/** 回給主執行緒的訊息 */
export type PhysicsResponse =
  | { type: 'ready' }
  | { type: 'error'; message: string }
  | {
      type: 'result';
      id: number;
      /** 動態剛體（BODY_STRIDE 個數字一個，見 physicsShapes.ts；實體編號要精確，用 Float64） */
      bodies: Float64Array;
      /** 碰撞事件：[實體 a, 實體 b, 開始？1：0, 感應器？1：0, …] */
      events: Float64Array;
      /** 睡著的動態剛體（實體） */
      sleeping: Float64Array;
    };

interface WorkerScope {
  postMessage(message: PhysicsResponse, transfer?: Transferable[]): void;
  addEventListener(type: 'message', fn: (e: MessageEvent<PhysicsRequest>) => void): void;
  close(): void;
}
const scope = self as unknown as WorkerScope;

let rapier: typeof RAPIER | null = null;
let world: RAPIER.World | null = null;
let queue: RAPIER.EventQueue | null = null;
const bodies = new Map<number, { body: RAPIER.RigidBody; dynamic: boolean }>();
/** Joint 元件的實體 → 關節 */
const joints = new Map<number, { built: BuiltJoint; kind: JointSpec['kind'] }>();
const colliders = new Map<number, RAPIER.Collider>();
/** 碰撞體 handle → 實體 */
const owners = new Map<number, number>();

function apply(op: PhysicsOp): void {
  const r = rapier!;
  const w = world!;
  switch (op.op) {
    case 'gravity':
      w.gravity = { x: op.v[0], y: op.v[1], z: op.v[2] };
      return;
    case 'body': {
      const desc =
        op.type === 'fixed'
          ? r.RigidBodyDesc.fixed()
          : op.type === 'kinematic'
            ? r.RigidBodyDesc.kinematicPositionBased()
            : r.RigidBodyDesc.dynamic();
      desc.setTranslation(op.t[0], op.t[1], op.t[2]).setRotation({ x: op.r[0], y: op.r[1], z: op.r[2], w: op.r[3] });
      const body = w.createRigidBody(desc);
      applySettings(body, op.settings);
      bodies.set(op.e, { body, dynamic: op.type === 'dynamic' });
      return;
    }
    case 'settings': {
      const b = bodies.get(op.e);
      if (b) applySettings(b.body, op.settings);
      return;
    }
    case 'collider': {
      const desc = descFromSpec(r, op.shape);
      if (!desc) return;
      desc
        .setTranslation(op.t[0], op.t[1], op.t[2])
        .setRotation({ x: op.r[0], y: op.r[1], z: op.r[2], w: op.r[3] })
        .setActiveEvents(op.events ? r.ActiveEvents.COLLISION_EVENTS : r.ActiveEvents.NONE);
      describeProps(desc, op.props);
      if (op.props.sensor) desc.setActiveCollisionTypes(r.ActiveCollisionTypes.ALL);
      const parent = op.owner !== null ? bodies.get(op.owner)?.body : undefined;
      const c = w.createCollider(desc, parent);
      colliders.set(op.e, c);
      owners.set(c.handle, op.e);
      return;
    }
    case 'props': {
      const c = colliders.get(op.e);
      if (c) applyProps(w, c, op.props);
      return;
    }
    case 'colliderPose': {
      const c = colliders.get(op.e);
      c?.setTranslation({ x: op.t[0], y: op.t[1], z: op.t[2] });
      c?.setRotation({ x: op.r[0], y: op.r[1], z: op.r[2], w: op.r[3] });
      return;
    }
    case 'removeBody': {
      const b = bodies.get(op.e);
      if (!b) return;
      // 附著的碰撞體一起移除（和主執行緒一樣）
      for (const [ce, c] of [...colliders]) {
        if (c.parent()?.handle === b.body.handle) {
          owners.delete(c.handle);
          colliders.delete(ce);
        }
      }
      w.removeRigidBody(b.body);
      bodies.delete(op.e);
      return;
    }
    case 'removeCollider': {
      const c = colliders.get(op.e);
      if (!c) return;
      owners.delete(c.handle);
      w.removeCollider(c, true);
      colliders.delete(op.e);
      return;
    }
    case 'joint': {
      const built = buildJoint(r, w, op.spec, (e) => bodies.get(e)?.body);
      if (built) joints.set(op.e, { built, kind: op.spec.kind });
      return;
    }
    case 'motor': {
      const j = joints.get(op.e);
      if (!j) return;
      applyMotor(j.built, j.kind, op.motor);
      j.built.joints[0]?.body2().wakeUp();
      return;
    }
    case 'removeJoint': {
      const j = joints.get(op.e);
      if (j) destroyJoint(w, j.built);
      joints.delete(op.e);
      return;
    }
    case 'pose': {
      const b = bodies.get(op.e)?.body;
      b?.setTranslation({ x: op.t[0], y: op.t[1], z: op.t[2] }, true);
      b?.setRotation({ x: op.r[0], y: op.r[1], z: op.r[2], w: op.r[3] }, true);
      return;
    }
    case 'rotation': {
      bodies.get(op.e)?.body.setRotation({ x: op.r[0], y: op.r[1], z: op.r[2], w: op.r[3] }, true);
      return;
    }
    case 'kinematic': {
      const b = bodies.get(op.e)?.body;
      b?.setNextKinematicTranslation({ x: op.t[0], y: op.t[1], z: op.t[2] });
      b?.setNextKinematicRotation({ x: op.r[0], y: op.r[1], z: op.r[2], w: op.r[3] });
      return;
    }
    default: {
      const b = bodies.get(op.e)?.body;
      if (!b) return;
      const v = { x: op.v[0], y: op.v[1], z: op.v[2] };
      if (op.op === 'impulse') b.applyImpulse(v, true);
      else if (op.op === 'torqueImpulse') b.applyTorqueImpulse(v, true);
      else if (op.op === 'linvel') b.setLinvel(v, true);
      else b.setAngvel(v, true);
    }
  }
}

scope.addEventListener('message', async (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'init') {
      const m = await import('@dimforge/rapier3d-compat');
      rapier = m.default;
      await rapier.init();
      world = new rapier.World(msg.gravity);
      if (msg.solverIterations) world.numSolverIterations = msg.solverIterations;
      queue = new rapier.EventQueue(true);
      scope.postMessage({ type: 'ready' });
    } else if (msg.type === 'steps') {
      const w = world!;
      const events: number[] = [];
      /** 最後一步之前的姿態（畫面插值用） */
      const prev = new Map<number, number[]>();
      msg.steps.forEach((s, k) => {
        for (const op of s.ops) apply(op);
        if (k === msg.steps.length - 1)
          for (const [ent, { body, dynamic }] of bodies) {
            if (!dynamic) continue;
            const p = body.translation();
            const q = body.rotation();
            prev.set(ent, [p.x, p.y, p.z, q.x, q.y, q.z, q.w]);
          }
        w.timestep = s.dt;
        w.step(queue!);
        queue!.drainCollisionEvents((h1, h2, started) => {
          const a = owners.get(h1);
          const b = owners.get(h2);
          if (a === undefined || b === undefined) return;
          const sensor = (w.getCollider(h1)?.isSensor() ?? false) || (w.getCollider(h2)?.isSensor() ?? false);
          events.push(a, b, started ? 1 : 0, sensor ? 1 : 0);
        });
      });
      const dynamic = [...bodies].filter(([, b]) => b.dynamic);
      const out = new Float64Array(dynamic.length * BODY_STRIDE);
      const sleeping: number[] = [];
      dynamic.forEach(([ent, { body }], i) => {
        const p = body.translation();
        const q = body.rotation();
        const v = body.linvel();
        const a = body.angvel();
        const o = i * BODY_STRIDE;
        const now = [p.x, p.y, p.z, q.x, q.y, q.z, q.w];
        out.set([ent, ...now, v.x, v.y, v.z, a.x, a.y, a.z], o);
        out.set(prev.get(ent) ?? now, o + 14);
        if (body.isSleeping()) sleeping.push(ent);
      });
      const ev = Float64Array.from(events);
      const sl = Float64Array.from(sleeping);
      scope.postMessage({ type: 'result', id: msg.id, bodies: out, events: ev, sleeping: sl }, [
        out.buffer,
        ev.buffer,
        sl.buffer,
      ]);
    } else if (msg.type === 'close') {
      queue?.free();
      world?.free();
      world = null;
      scope.close();
    }
  } catch (err) {
    scope.postMessage({ type: 'error', message: (err as Error)?.message ?? String(err) });
  }
});
