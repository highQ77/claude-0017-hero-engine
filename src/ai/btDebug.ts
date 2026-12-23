/**
 * 行為樹的即時除錯（只在開發時）：開著遊戲的分頁和行為樹編輯器（/bt-editor.html）在同一個瀏覽器時，
 * 編輯器可以列出遊戲裡所有的大腦（Brain），選一個看它每個節點這一次的結果與黑板的值。
 *
 * 透過 BroadcastChannel('hero-bt-debug') 傳訊息（同一個網站的分頁之間），不經過伺服器：
 *   編輯器 → 遊戲：{ type: 'hello' }                         請所有遊戲回報大腦清單
 *                  { type: 'watch', game, entity }           開始看某個大腦（同時只看一個）
 *                  { type: 'unwatch' }
 *   遊戲 → 編輯器：{ type: 'brains', game, title, list }      大腦清單（有變動時也會主動送）
 *                  { type: 'state', game, entity, src, status, path, states, blackboard }  被看的大腦（每秒最多 10 次）
 *                  { type: 'bye', game }                     遊戲關掉或外掛移除
 * 打包後的遊戲不會有這段（AIPlugin 只在 import.meta.hot 存在時建立）。
 */
import * as THREE from 'three';
import type { Entity, World } from '../ecs';
import { Name } from '../scene';
import { DebugBridge, type DebugListItem, type DebugWatchCommand } from '../scene/debugBridge';
import { Brain } from './components';

/** 頻道名稱 */
export const BT_DEBUG_CHANNEL = 'hero-bt-debug';

/** 大腦清單裡的一項（src 是 Brain.src；用程式設定的樹是空字串） */
export type BTDebugBrain = DebugListItem;

/** 編輯器 ↔ 遊戲的訊息 */
export type BTDebugMessage =
  | DebugWatchCommand
  | { type: 'brains'; game: string; title: string; list: BTDebugBrain[] }
  | {
      type: 'state';
      game: string;
      entity: number;
      src: string;
      status: string | null;
      path: string[];
      /** [節點 id, 結果, 這一次有沒有執行到] */
      states: [string, string, boolean][];
      /** 黑板（Vector3 → [x, y, z]，其他物件 → 文字） */
      blackboard: Record<string, unknown>;
    }
  | { type: 'bye'; game: string };

/** 黑板的值 → 可以傳送的值 */
function plain(v: unknown): unknown {
  if (v instanceof THREE.Vector3) return [round(v.x), round(v.y), round(v.z)];
  if (Array.isArray(v)) return v.slice(0, 50).map(plain);
  if (v === null || ['number', 'string', 'boolean'].includes(typeof v)) return typeof v === 'number' ? round(v) : v;
  if (v === undefined) return null;
  return String(v);
}
const round = (n: number) => Math.round(n * 100) / 100;

/** 遊戲這一端（AIPlugin 在開發時建立） */
export class BTDebugBridge extends DebugBridge<BTDebugMessage> {
  constructor(world: World) {
    super(world, BT_DEBUG_CHANNEL);
    this.sendList(true);
  }

  protected list(): BTDebugBrain[] {
    const list: BTDebugBrain[] = [];
    this.world.query([Brain]).each((e, b) => {
      list.push({ entity: e as number, name: this.world.get(e, Name)?.value ?? '', src: b.src });
    });
    return list;
  }

  protected listMessage(list: BTDebugBrain[]): BTDebugMessage {
    return {
      type: 'brains',
      game: this.game,
      title: typeof document !== 'undefined' ? document.title : '',
      list,
    };
  }

  protected byeMessage(): BTDebugMessage {
    return { type: 'bye', game: this.game };
  }

  protected stateMessage(e: Entity): BTDebugMessage | null {
    const brain = this.world.get(e, Brain);
    if (!brain?.tree) return null;
    const tree = brain.tree;
    const states: [string, string, boolean][] = [];
    for (const [id, [s, fresh]] of tree.nodeStates()) states.push([id, s, fresh]);
    const blackboard: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(brain.blackboard)) blackboard[k] = plain(v);
    return {
      type: 'state',
      game: this.game,
      entity: e as number,
      src: brain.src,
      status: brain.status,
      path: tree.activePath,
      states,
      blackboard,
    };
  }
}
