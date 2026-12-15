/**
 * 自動備份：沒存的修改每隔一段時間存在這台電腦（IndexedDB），當掉、關掉分頁時下次打開可以恢復。
 * 存檔成功或放棄修改時刪掉。
 */
import { ChannelMap } from '../../terrain/brushes';
import { Heightmap } from '../../terrain/heightmap';
import type { TerrainFile } from '../../terrain/terrainFile';
import type { TerrainData } from '../../terrain/terrainData';

/** 一張通道圖 */
interface MapRecord {
  width: number;
  height: number;
  data: Uint8Array;
}

/** 一份備份（IndexedDB 直接存 typed array） */
export interface BackupRecord {
  /** 地形檔案的名稱（island.terrain.json） */
  name: string;
  /** 備份的時間（毫秒） */
  time: number;
  /** 地形檔案（JSON） */
  file: string;
  cols: number;
  rows: number;
  heights: Float32Array;
  splat: MapRecord;
  splat2: MapRecord | null;
  foliage: MapRecord | null;
  foliage2: MapRecord | null;
  holes: MapRecord | null;
  /** 編輯圖層（HeightLayers.toBytes） */
  layers: Uint8Array | null;
}

/**
 * 地形資料做成備份（複製一份，之後改資料不影響備份）
 * @param name 檔案名稱
 * @param file 地形檔案
 * @param data 地形資料
 * @param layers 編輯圖層
 */
export function makeBackup(
  name: string,
  file: TerrainFile,
  data: TerrainData,
  layers: Uint8Array | null,
): BackupRecord {
  const map = (m: ChannelMap | null | undefined): MapRecord | null =>
    m ? { width: m.width, height: m.height, data: m.data.slice() } : null;
  return {
    name,
    time: Date.now(),
    file: JSON.stringify(file),
    cols: data.heights.cols,
    rows: data.heights.rows,
    heights: data.heights.data.slice(),
    splat: map(data.splat)!,
    splat2: map(data.splat2),
    foliage: map(data.foliage),
    foliage2: map(data.foliage2),
    holes: map(data.holes),
    layers: layers ? layers.slice() : null,
  };
}

/**
 * 備份還原成地形資料；內容不對時 null
 * @param r 備份
 */
export function readBackup(
  r: BackupRecord,
): { file: TerrainFile; data: TerrainData; layers: Uint8Array | null } | null {
  try {
    const file = JSON.parse(r.file) as TerrainFile;
    const [sx, sz] = file.size;
    const map = (m: MapRecord | null) => (m ? new ChannelMap(m.width, m.height, sx, sz, new Uint8Array(m.data)) : null);
    const data: TerrainData = {
      file,
      heights: new Heightmap(r.cols, r.rows, sx, sz, new Float32Array(r.heights)),
      splat: map(r.splat)!,
      splat2: map(r.splat2),
      foliage: map(r.foliage),
      foliage2: map(r.foliage2),
      holes: map(r.holes),
    };
    return { file, data, layers: r.layers ? new Uint8Array(r.layers) : null };
  } catch {
    return null;
  }
}

const DB = 'hero-terrain-editor';
const STORE = 'backups';

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'name' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = d.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req.result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  } finally {
    d.close();
  }
}

/** 存一份備份（同一個檔案名稱只留最新的） */
export function writeBackup(r: BackupRecord): Promise<unknown> {
  return tx('readwrite', (s) => s.put(r));
}

/** 讀這個檔案的備份；沒有時 null */
export async function loadBackup(name: string): Promise<BackupRecord | null> {
  try {
    return ((await tx('readonly', (s) => s.get(name))) as BackupRecord | undefined) ?? null;
  } catch {
    return null;
  }
}

/** 刪掉這個檔案的備份 */
export async function deleteBackup(name: string): Promise<void> {
  try {
    await tx('readwrite', (s) => s.delete(name));
  } catch {
    // 沒有 IndexedDB（例如隱私模式）：沒關係
  }
}
