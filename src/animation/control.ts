/** AnimationControl 的實作（AnimationPlugin 放進資源 AnimationControlKey） */
import type { World } from '../ecs';
import { Animator, playAnimation } from './Animator';
import type { AnimationControl } from './keys';
import { AnimationStateMachine, getAnimationInput, setAnimationInput, triggerAnimation } from './StateMachine';

/**
 * 建立動畫控制
 * @param world ECS 世界
 */
export function createAnimationControl(world: World): AnimationControl {
  return {
    setInput(e, name, value) {
      const sm = world.isAlive(e) ? world.get(e, AnimationStateMachine) : undefined;
      if (!sm) return false;
      setAnimationInput(sm, name, value);
      return true;
    },
    fireTrigger(e, name) {
      const sm = world.isAlive(e) ? world.get(e, AnimationStateMachine) : undefined;
      if (!sm) return false;
      triggerAnimation(sm, name);
      return true;
    },
    getInput(e, name) {
      const sm = world.isAlive(e) ? world.get(e, AnimationStateMachine) : undefined;
      return sm ? getAnimationInput(sm, name) : undefined;
    },
    status(e, layer = '') {
      if (!world.isAlive(e)) return null;
      const sm = world.get(e, AnimationStateMachine);
      const a = world.get(e, Animator);
      if (!sm && !a) return null;
      if (layer) {
        const i = sm?.layers.findIndex((l) => l.name === layer) ?? -1;
        if (i < 0) return null;
        const al = a?.layers[i];
        return {
          state: sm!.layers[i].state,
          stateTime: sm!.layers[i].time,
          clip: al?.current ?? null,
          time: al?.time ?? 0,
          duration: al?.duration ?? 0,
          finished: al?.finished ?? false,
        };
      }
      return {
        state: sm?.state ?? null,
        stateTime: sm ? sm.time : (a?.time ?? 0),
        clip: a?.current ?? null,
        time: a?.time ?? 0,
        duration: a?.duration ?? 0,
        finished: a?.finished ?? false,
      };
    },
    play(e, clip, options = {}) {
      const a = world.isAlive(e) ? world.get(e, Animator) : undefined;
      if (!a) return false;
      playAnimation(a, clip, options);
      return true;
    },
  };
}
