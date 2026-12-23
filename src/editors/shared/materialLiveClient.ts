/**
 * 收材質編輯器「編輯中（還沒存檔）」的內容：暫時取代那個材質檔，畫面立刻更新；放棄修改時重新讀磁碟上的版本。
 * 有 3D 畫面的編輯器（3D 場景、程序生成）用。
 */
import { registerMaterialFile, reloadMaterialFile } from '../../render/materialFile';
import { MATERIAL_LIVE_CHANNEL, type MaterialLiveMessage } from './materialLive';

/** 開始收即時預覽（瀏覽器沒有 BroadcastChannel 時不做事） */
export function listenMaterialLive(): void {
  if (typeof BroadcastChannel === 'undefined') return;
  new BroadcastChannel(MATERIAL_LIVE_CHANNEL).addEventListener('message', (e: MessageEvent<MaterialLiveMessage>) => {
    const m = e.data;
    if (m?.type === 'preview') registerMaterialFile(m.url, m.file);
    else if (m?.type === 'revert') void reloadMaterialFile(m.url);
  });
}
