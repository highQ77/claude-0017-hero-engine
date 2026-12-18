/**
 * 素材面板：列出預製物件（public/prefabs）、模型與貼圖（public 底下）。
 * 拖到畫面上：模型、預製物件放在滑鼠下的位置；貼圖放到滑鼠下的物件材質上；音效加在滑鼠下的物件上
 * （空白處則新增一個音效物件）；節點圖（public/shaders/*.shader.json）拖到物件上當材質；
 * 粒子特效（public/particles/*.particle.json）放在滑鼠下的位置（拖到物件上時加在那個物件上）；
 * 地形（public/terrain/*.terrain.json）新增一個地形物件（雙擊用地形編輯器打開）。
 * 雙擊：打開預覽小視窗（assetPreview.ts），視窗裡的按鈕放在畫面中央（貼圖、音效、節點圖用選取的物件）。
 */
import { h } from './fields';
import { FOLDER, listAssets, listFiles } from './files';

export type AssetKind =
  | 'prefab'
  | 'model'
  | 'texture'
  | 'audio'
  | 'shader'
  | 'particle'
  | 'behavior'
  | 'anim'
  | 'animev'
  | 'terrain'
  | 'material';

/** 拖曳時放在 dataTransfer 裡的資料型別 */
export const ASSET_MIME = 'application/x-s3d-asset';

export interface AssetRef {
  kind: AssetKind;
  /** 遊戲裡的網址（相對於 public），例如 models/tree.glb、prefabs/tree.xml */
  path: string;
}

const MODEL = /\.(glb|gltf)$/i;
const TEXTURE = /\.(png|jpe?g|webp)$/i;
const AUDIO = /\.(mp3|ogg|wav|m4a)$/i;
const SHADER = /\.shader\.json$/i;
const PARTICLE = /\.particle\.json$/i;
const BEHAVIOR = /\.bt\.json$/i;
const ANIM = /\.animsm\.json$/i;
const ANIMEV = /\.animev\.json$/i;
const TERRAIN = /\.terrain\.json$/i;
const MATERIAL = /\.material\.json$/i;
/** 地形旁邊的圖（高度圖、貼圖混合、植被密度）不是貼圖 */
const TERRAIN_IMAGE = /\.(height|splat|splat2|foliage|foliage2|holes)\.png$/i;
const GROUPS: [AssetKind, string, string][] = [
  ['prefab', '預製物件', '📦'],
  ['model', '模型', '▲'],
  ['material', '材質', '●'],
  ['texture', '貼圖', '▦'],
  ['audio', '音效', '♪'],
  ['shader', '著色器', '◆'],
  ['particle', '粒子特效', '✦'],
  ['behavior', '行為樹（AI）', '🧠'],
  ['anim', '動畫狀態機', '🏃'],
  ['animev', '動畫事件', '⏱'],
  ['terrain', '地形', '⛰'],
];

/** 材質編輯器存的縮圖（沒有時顯示圖示） */
function materialThumbUrl(path: string): string {
  const name = path.replace(/^materials\//, '').replace(/\.material\.json$/, '');
  return `/__material/thumbs/${name.split('/').map(encodeURIComponent).join('/')}.png`;
}

export class AssetPanel {
  private items: AssetRef[] = [];
  private filter = '';

  constructor(
    private readonly el: HTMLElement,
    /** 雙擊：打開預覽 */
    private readonly onPreview: (asset: AssetRef) => void,
  ) {}

  /** 重新讀取清單 */
  async refresh(): Promise<void> {
    try {
      const [prefabs, assets] = await Promise.all([listFiles('prefab'), listAssets()]);
      this.items = [
        ...prefabs.map((f): AssetRef => ({ kind: 'prefab', path: `${FOLDER.prefab}/${f.name}` })),
        ...assets.filter((a) => MODEL.test(a.path)).map((a): AssetRef => ({ kind: 'model', path: a.path })),
        ...assets
          .filter((a) => TEXTURE.test(a.path) && !TERRAIN_IMAGE.test(a.path))
          .map((a): AssetRef => ({ kind: 'texture', path: a.path })),
        ...assets.filter((a) => AUDIO.test(a.path)).map((a): AssetRef => ({ kind: 'audio', path: a.path })),
        ...assets.filter((a) => SHADER.test(a.path)).map((a): AssetRef => ({ kind: 'shader', path: a.path })),
        ...assets.filter((a) => PARTICLE.test(a.path)).map((a): AssetRef => ({ kind: 'particle', path: a.path })),
        ...assets.filter((a) => BEHAVIOR.test(a.path)).map((a): AssetRef => ({ kind: 'behavior', path: a.path })),
        ...assets.filter((a) => ANIM.test(a.path)).map((a): AssetRef => ({ kind: 'anim', path: a.path })),
        ...assets.filter((a) => ANIMEV.test(a.path)).map((a): AssetRef => ({ kind: 'animev', path: a.path })),
        ...assets.filter((a) => TERRAIN.test(a.path)).map((a): AssetRef => ({ kind: 'terrain', path: a.path })),
        // 材質檔：網格材質的選單用（素材面板還沒列出）
        ...assets.filter((a) => MATERIAL.test(a.path)).map((a): AssetRef => ({ kind: 'material', path: a.path })),
      ];
    } catch (error) {
      this.el.innerHTML = '';
      this.el.append(h('div', 'empty', `讀取素材失敗：${(error as Error).message}`));
      return;
    }
    this.render();
  }

  /** 某一類的網址（給屬性面板的建議清單） */
  paths(kind: AssetKind): string[] {
    return this.items.filter((i) => i.kind === kind).map((i) => i.path);
  }

  setFilter(text: string): void {
    this.filter = text.trim().toLowerCase();
    this.render();
  }

  private render(): void {
    const parts: HTMLElement[] = [];
    for (const [kind, label, icon] of GROUPS) {
      const list = this.items.filter((i) => i.kind === kind && i.path.toLowerCase().includes(this.filter));
      if (list.length === 0) continue;
      parts.push(h('div', 'asset-group', `${label}（${list.length}）`));
      for (const item of list) {
        const row = h('div', 'asset-row');
        row.draggable = true;
        row.title =
          kind === 'texture'
            ? `${item.path}\n拖到畫面上的物件：當作材質的貼圖；雙擊預覽`
            : kind === 'audio'
              ? `${item.path}\n拖到物件上：加上音效；拖到空白處：新增一個音效物件；雙擊試聽`
              : kind === 'shader'
                ? `${item.path}\n拖到畫面上的物件：當作材質（節點圖）；雙擊預覽`
                : kind === 'particle'
                  ? `${item.path}\n拖到空白處：新增一個粒子特效物件；拖到物件上：加在那個物件上；雙擊預覽`
                  : kind === 'behavior'
                    ? `${item.path}\n拖到物件上：讓它用這棵行為樹（加上 AI 大腦、轉向移動、找路）；拖到空白處：新增一個角色；雙擊用行為樹編輯器打開`
                    : kind === 'anim'
                      ? `${item.path}\n拖到有模型的物件上：讓它用這個動畫狀態機（沒有動畫元件時一起加上）；雙擊用動畫編輯器打開`
                      : kind === 'animev'
                        ? `${item.path}\n拖到有模型的物件上：播到標記的時間點時發出動畫事件（沒有動畫元件時一起加上）；雙擊用動畫編輯器打開`
                        : kind === 'terrain'
                          ? `${item.path}\n拖到畫面上：新增一個地形物件（放在原點）；雙擊用地形編輯器打開`
                          : kind === 'material'
                            ? `${item.path}\n拖到物件上：網格換成這個材質；模型換掉點到的那個材質；雙擊用材質編輯器打開`
                            : `${item.path}\n拖到畫面上放置；雙擊預覽`;
        if (kind === 'texture' || kind === 'material') {
          const img = h('img', 'asset-thumb');
          img.src = kind === 'texture' ? item.path : materialThumbUrl(item.path);
          img.addEventListener('error', () => img.replaceWith(h('span', 'asset-icon', icon)), { once: true });
          img.alt = '';
          img.loading = 'lazy';
          row.append(img);
        } else row.append(h('span', 'asset-icon', icon));
        const name = item.path.slice(item.path.indexOf('/') + 1);
        row.append(h('span', 'asset-name', name));
        row.addEventListener('dragstart', (e) => {
          e.dataTransfer?.setData(ASSET_MIME, JSON.stringify(item));
          e.dataTransfer?.setData('text/plain', item.path);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
        });
        row.addEventListener('dblclick', () => this.onPreview(item));
        parts.push(row);
      }
    }
    if (parts.length === 0)
      parts.push(
        h(
          'div',
          'empty',
          this.filter
            ? '沒有符合的素材'
            : '沒有素材：把 .glb／.gltf 模型、貼圖、音效放進專案的 public/（例如 public/models/）',
        ),
      );
    this.el.replaceChildren(...parts);
  }
}
