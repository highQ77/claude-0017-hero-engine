/** 檢查器裡的修改 → 寫進場景檔（不碰畫面，方便測試） */
import { type SceneFileData, expandPrefabs, stringifySceneFile, stringifySceneXml } from '../../scene';
import type { DebugFilePatch, DebugInput, DebugSource } from '../../scene/runtimeDebug';
import { removeEntities } from '../s3d-editor/doc';
import { writeComponent, writeName } from '../s3d-editor/prefabs';
import { patchSceneXml } from '../shared/sceneXmlPatch';

/** 一項修改 */
export interface Change {
  kind: 'set' | 'add' | 'remove' | 'destroy';
  e: number;
  /** 顯示用的實體名稱 */
  label: string;
  /** 在場景檔的哪裡（不是從場景檔載入的是 null） */
  source: DebugSource | null;
  /** destroy 時是空字串 */
  component: string;
  /** set：改的欄位 */
  path: (string | number)[];
  original?: DebugInput;
  value?: DebugInput;
  /** set、add：場景檔裡的寫法（null：這個元件不能存） */
  file: DebugFilePatch | null;
  /** remove：移除時一起收起來的欄位修改（還原元件時放回清單） */
  dropped?: Change[];
}

export const changeKey = (c: Pick<Change, 'kind' | 'e' | 'component' | 'path'>): string =>
  JSON.stringify([c.kind, c.e, c.component, c.path]);

/** 不能寫回的原因；可以時是 null */
export function whyNot(c: Change): string | null {
  if (!c.source) return '程式產生的物件，不在場景檔裡';
  if (c.kind === 'destroy' && c.source.id.includes('/')) return '預製物件裡面的物件不能在場景裡刪除';
  if ((c.kind === 'set' || c.kind === 'add') && !c.file) return `${c.component} 沒有場景檔的寫法`;
  return null;
}

/** 同一個欄位連續改：以前變過、這次沒變的也要留著 */
export function mergePatch(old: DebugFilePatch | null, next: DebugFilePatch | null): DebugFilePatch | null {
  if (old && next && 'keys' in old && 'keys' in next) return { keys: { ...old.keys, ...next.keys } };
  return next;
}

/**
 * 欄位的寫法以最上層的鍵為單位（改 material.color 會帶著整個 material），
 * 所以同一個元件的其他修改裡，同一個鍵也要換成最新的，否則寫回時舊的會蓋掉新的
 */
export function syncPatches(
  changes: Iterable<Change>,
  e: number,
  component: string,
  latest: DebugFilePatch | null,
): void {
  if (!latest || 'name' in latest) return;
  for (const c of changes) {
    if (c.kind !== 'set' || c.e !== e || c.component !== component || !c.file) continue;
    if ('all' in latest) c.file = latest;
    else if ('keys' in c.file)
      for (const k of Object.keys(latest.keys)) if (k in c.file.keys) c.file.keys[k] = latest.keys[k];
  }
}

/**
 * 把修改套用到場景檔的資料；有問題的略過並說明原因
 * @param data 場景檔（用到的預製物件要先放進 prefabs）
 * @param changes 這個檔案的修改，依發生的順序
 */
export function applyChanges(
  data: SceneFileData,
  changes: readonly Change[],
): { data: SceneFileData; done: Change[]; failed: [Change, string][] } {
  let current = data;
  const done: Change[] = [];
  const failed: [Change, string][] = [];
  const view = (d: SceneFileData, id: string) => expandPrefabs(d).data.entities.find((e) => e.id === id);
  for (const c of changes) {
    const reason = whyNot(c);
    try {
      if (reason) throw new Error(reason);
      const { id } = c.source!;
      const old = view(current, id);
      if (!old) throw new Error('場景檔裡已經沒有這個物件');
      const next = structuredClone(current);
      const has = Object.hasOwn(old.components ?? {}, c.component);
      if (c.kind === 'destroy') removeEntities(next, [id]);
      else if (c.kind === 'remove') {
        if (!has) throw new Error('這個元件是程式加上的，不在場景檔裡');
        writeComponent(next, id, c.component, undefined);
        // 預製物件最外層的元件在場景裡只能覆蓋，拿不掉
        if (Object.hasOwn(view(next, id)!.components ?? {}, c.component))
          throw new Error('這個元件在預製物件裡，要改預製物件檔');
      } else if ('name' in c.file!) writeName(next, id, c.file.name);
      else if ('all' in c.file!) {
        if (c.kind === 'set' && !has) throw new Error('這個元件是程式加上的，不在場景檔裡');
        writeComponent(next, id, c.component, c.file.all);
      } else {
        if (!has) throw new Error('這個元件是程式加上的，不在場景檔裡');
        const merged: Record<string, unknown> = { ...(old.components![c.component] as object | null) };
        for (const [k, v] of Object.entries(c.file!.keys)) {
          if (v === undefined) delete merged[k];
          else merged[k] = v;
        }
        writeComponent(next, id, c.component, merged);
      }
      current = next;
      done.push(c);
    } catch (error) {
      failed.push([c, (error as Error).message]);
    }
  }
  return { data: current, done, failed };
}

/** 新的檔案內容；rewritten：整個重寫了（XML 的註解會不見） */
export function sceneText(text: string, data: SceneFileData): { text: string; rewritten: boolean } {
  if (!text.trimStart().startsWith('<')) return { text: stringifySceneFile(data), rewritten: false };
  const patched = patchSceneXml(text, data);
  return patched === null ? { text: stringifySceneXml(data), rewritten: true } : { text: patched, rewritten: false };
}
