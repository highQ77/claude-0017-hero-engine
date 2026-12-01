/**
 * OpenBone 檔案：.obonb（二進位）與 .obon／.json（JSON 文字）。
 *
 * .obonb 是「精簡的二進位 JSON」，內容和 JSON 版一樣：
 *
 *   'OBNB'                魔術字
 *   u8                    版本（1）
 *   varint n, n × 字串     字串表（varint 長度 + UTF-8）：所有物件的鍵、字串值都存成表裡的編號
 *   值                    根物件
 *
 * 值的開頭是一個標記位元組：
 *   00 null   01 false   02 true
 *   03 非負整數（varint）  04 負整數（varint，值是負的）
 *   05 float32（小端）    06 float64（小端）
 *   07 字串（varint 編號） 08 陣列（varint 個數 + 值…）  09 物件（varint 個數 + (鍵編號, 值)…）
 *   0a 二進位資料（varint MIME 字串編號 + varint 長度 + 位元組）：內嵌的圖片、音效
 *
 * 內嵌的二進位資料解碼成 { mime, bytes }（OBoneBlob）。
 */
import type { OBoneBlob, OBoneDocument } from './types';

const MAGIC = 'OBNB';

/** 檔案格式錯誤 */
export class OBoneFormatError extends Error {
  /** 錯誤的類別名稱 */
  override name = 'OBoneFormatError';
}

/** 是不是 .obonb（二進位）的內容 */
function isBinary(bytes: Uint8Array): boolean {
  return bytes.length >= 5 && String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === MAGIC;
}

/** 解碼 .obonb 的位元組 */
function decodeBinary(bytes: Uint8Array): unknown {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const text = new TextDecoder();
  let p = 5;
  const version = bytes[4];
  if (version !== 1) throw new OBoneFormatError(`不支援的 .obonb 版本 ${version}（只支援 1）`);
  const need = (n: number): void => {
    if (p + n > bytes.length) throw new OBoneFormatError(`檔案在位置 ${p} 提早結束`);
  };
  const varint = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      need(1);
      const b = bytes[p++];
      result += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return result;
      shift += 7;
      if (shift > 49) throw new OBoneFormatError(`位置 ${p} 的整數太長`);
    }
  };
  const strings: string[] = [];
  const count = varint();
  for (let i = 0; i < count; i++) {
    const len = varint();
    need(len);
    strings.push(text.decode(bytes.subarray(p, p + len)));
    p += len;
  }
  const str = (): string => {
    const i = varint();
    if (i >= strings.length) throw new OBoneFormatError(`位置 ${p} 的字串編號 ${i} 超出字串表`);
    return strings[i];
  };
  let depth = 0;
  const value = (): unknown => {
    need(1);
    const at = p;
    const tag = bytes[p++];
    switch (tag) {
      case 0x00:
        return null;
      case 0x01:
        return false;
      case 0x02:
        return true;
      case 0x03:
        return varint();
      case 0x04:
        return -varint();
      case 0x05: {
        need(4);
        const v = view.getFloat32(p, true);
        p += 4;
        return v;
      }
      case 0x06: {
        need(8);
        const v = view.getFloat64(p, true);
        p += 8;
        return v;
      }
      case 0x07:
        return str();
      case 0x08:
      case 0x09: {
        if (++depth > 256) throw new OBoneFormatError('巢狀太深');
        const n = varint();
        let out: unknown;
        if (tag === 0x08) {
          const arr: unknown[] = [];
          for (let i = 0; i < n; i++) arr.push(value());
          out = arr;
        } else {
          const obj: Record<string, unknown> = {};
          for (let i = 0; i < n; i++) {
            const key = str();
            obj[key] = value();
          }
          out = obj;
        }
        depth--;
        return out;
      }
      case 0x0a: {
        const mime = str();
        const len = varint();
        need(len);
        const blob: OBoneBlob = { mime, bytes: bytes.slice(p, p + len) };
        p += len;
        return blob;
      }
      default:
        throw new OBoneFormatError(`位置 ${at} 有不認識的標記 0x${tag.toString(16).padStart(2, '0')}`);
    }
  };
  const root = value();
  if (p !== bytes.length) throw new OBoneFormatError(`根物件之後還有 ${bytes.length - p} 位元組沒有讀到`);
  return root;
}

/**
 * 解析 OpenBone 檔案：.obonb 的位元組、JSON 文字，或已經解析好的物件。
 * 檢查格式名稱與必要的欄位，缺少的清單補成空陣列。
 * @param input 檔案內容
 * @returns 動畫文件
 */
export function decodeOBone(input: ArrayBuffer | Uint8Array | string | object): OBoneDocument {
  let raw: unknown;
  if (typeof input === 'string') raw = JSON.parse(input);
  else if (input instanceof ArrayBuffer || input instanceof Uint8Array) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    raw = isBinary(bytes) ? decodeBinary(bytes) : JSON.parse(new TextDecoder().decode(bytes));
  } else raw = input;
  if (!raw || typeof raw !== 'object') throw new OBoneFormatError('不是 OpenBone 檔案（根不是物件）');
  const doc = raw as Partial<OBoneDocument> & Record<string, unknown>;
  if (doc.format !== 'openbone') throw new OBoneFormatError(`不是 OpenBone 檔案（format 是 ${String(doc.format)}）`);
  if (!doc.skeleton || !Array.isArray(doc.skeleton.bones)) throw new OBoneFormatError('檔案沒有骨架（skeleton.bones）');
  const sk = doc.skeleton;
  sk.slots ??= [];
  sk.skins ??= [];
  sk.ik ??= [];
  doc.events ??= [];
  doc.animations ??= [];
  doc.stateMachines ??= [];
  doc.scripts ??= [];
  doc.images ??= [];
  doc.width ??= 512;
  doc.height ??= 512;
  doc.originX ??= doc.width / 2;
  doc.originY ??= doc.height;
  doc.fps ??= 30;
  return doc as OBoneDocument;
}

/**
 * 下載並解析 OpenBone 檔案（.obonb 或 .obon／.json）
 * @param url 檔案網址
 * @returns 動畫文件
 */
export async function loadOBone(url: string): Promise<OBoneDocument> {
  const res = await fetch(url);
  if (!res.ok) throw new OBoneFormatError(`讀取 ${url} 失敗（${res.status}）`);
  return decodeOBone(await res.arrayBuffer());
}
