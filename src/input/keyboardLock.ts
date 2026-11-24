/**
 * 鍵盤鎖定（Keyboard Lock API）：全螢幕時讓遊戲收到平常會被瀏覽器或系統攔走的按鍵
 * （Esc、Alt+Tab、Ctrl+W 之類）。只有 Chrome、Edge 支援，而且一定要在全螢幕時才有效；
 * 不支援的瀏覽器回傳 false，遊戲照常執行。
 */

interface KeyboardLockApi {
  lock(keyCodes?: string[]): Promise<void>;
  unlock(): void;
}

const keyboard = (): KeyboardLockApi | undefined =>
  typeof navigator !== 'undefined' ? (navigator as { keyboard?: KeyboardLockApi }).keyboard : undefined;

/** 這個瀏覽器支援鍵盤鎖定嗎 */
export function canLockKeyboard(): boolean {
  return typeof keyboard()?.lock === 'function';
}

/**
 * 鎖定鍵盤：全螢幕時這些按鍵交給遊戲（不給瀏覽器、系統）。回傳是否成功
 * @param keys 要鎖定的按鍵（KeyboardEvent.code，例如 ['Escape', 'KeyW', 'Tab']）；省略時鎖定全部
 * @example
 * await document.documentElement.requestFullscreen();
 * await lockKeyboard(['Escape', 'Tab', 'KeyW']);
 */
export async function lockKeyboard(keys?: string[]): Promise<boolean> {
  const api = keyboard();
  if (!api?.lock) return false;
  try {
    await api.lock(keys);
    return true;
  } catch {
    return false;
  }
}

/** 解除鍵盤鎖定（離開全螢幕時瀏覽器也會自動解除） */
export function unlockKeyboard(): void {
  keyboard()?.unlock();
}
