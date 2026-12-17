/**
 * 賽道：程序生成工具（/procgen-editor.html）的賽道生成器產生、烘焙好的。
 *
 * - public/procgen/<名稱>.procgen.json：生成設定（classic 是手動控制點，valley 是亂數產生的）
 * - public/prefabs/procgen/<名稱>.xml：烘焙出來的路面、路肩、草地、護欄、起跑線、門架、樹（預製物件，網格在 .mesh.bin）
 * - public/procgen/<名稱>/track.json：中心線，碰撞與 AI 都用它算（TrackPath.project：車子離中心線多遠），
 *   所以畫面和碰撞永遠對齊
 * - 丘陵賽道（hills）配合地形 public/terrain/hills.terrain.json：路面跟著地形起伏（track.json 有每個樣本的高度 py，
 *   project 回傳路面高度 y 與坡度 grade）；烘焙時另外寫一份讓路後的地形 procgen/hills/terrain.*，預製物件引用它
 * - 山谷賽道（valley）是單程的（track.json 的 closed: false、start 起跑線、finish 終點線）：比賽是起點到終點一趟，
 *   頭尾用護欄封住；路面也跟著地形起伏，四周是高山（public/terrain/valley.*）
 * - 三條賽道都配合地形（植被、外圍的山丘都是地形的一部分）
 *
 * 改賽道：在程序生成工具改控制點或換種子，按「烘焙」。
 */
import { type TrackPath, type TrackPoint, loadTrack } from '@engine/procgen';
import { load } from '@engine/scene';

export type { TrackPoint };
/** 賽道（中心線＋寬度：road 路面半寬、curb 路肩、wall 護欄距離） */
export type Track = TrackPath;

/** 可以選的賽道（public/procgen 裡的名稱 → 顯示的名稱） */
export const TRACKS: readonly (readonly [string, string])[] = [
  ['classic', '經典賽道'],
  ['valley', '山谷賽道'],
  ['hills', '丘陵賽道'],
];

/** 網址指定的賽道（?track=valley；程序生成工具的「在遊戲裡試玩」是 ?procgen=名稱），沒有時是第一條 */
export function trackFromUrl(): string {
  const q = new URLSearchParams(location.search);
  const want = q.get('track') ?? q.get('procgen');
  return TRACKS.some(([n]) => n === want) ? want! : TRACKS[0][0];
}

/**
 * 下載賽道：中心線（碰撞、AI）與烘焙好的預製物件（外觀）
 * @param name 賽道名稱（public/procgen 裡的檔名）
 */
export async function loadRaceTrack(name: string) {
  const [track, scene] = await Promise.all([
    loadTrack(`procgen/${name}/track.json`),
    load.sceneFile(`prefabs/procgen/${name}.xml`),
  ]);
  return { track, scene };
}
