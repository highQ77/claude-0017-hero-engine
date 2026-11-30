/*
 * 內建應用程式共用的檔案空間：瀏覽器的私人檔案系統（OPFS，存在這台電腦的瀏覽器裡，同網域共用）。
 * 路徑用「/」分隔，例如「文件/記事.txt」「圖片/畫.png」。預設的資料夾：文件、圖片。
 *
 *   await webosFS.list('文件')                 → [{ name, path, kind: 'file'|'directory', size, modified }]
 *   await webosFS.readText('文件/記事.txt')     → 字串
 *   await webosFS.write('圖片/a.png', blob)    （字串或 Blob；資料夾不存在時自動建立）
 *   await webosFS.remove('文件/舊.txt')         （資料夾連內容一起刪）
 *   await webosFS.rename('文件/a.txt', '文件/b.txt')
 *   webosFS.open('notes', '文件/記事.txt')     請 WebOS 用某個應用程式打開檔案
 *   webosFS.onOpen('notes', (path) => …)      這個應用程式被要求打開檔案時呼叫（包含啟動前就要求的）
 *   webosFS.onChange(() => …)                  任何應用程式改了檔案時呼叫（重新整理列表）
 */
(function () {
  const channel = 'BroadcastChannel' in window ? new BroadcastChannel('webos.fs') : null;
  const split = (path) => String(path).split('/').filter((p) => p && p !== '.' && p !== '..');

  async function root() {
    const r = await navigator.storage.getDirectory();
    // 第一次使用：建立預設的資料夾
    if (!root.ready) {
      root.ready = true;
      await r.getDirectoryHandle('文件', { create: true });
      await r.getDirectoryHandle('圖片', { create: true });
    }
    return r;
  }

  async function dirOf(parts, create) {
    let d = await root();
    for (const p of parts) d = await d.getDirectoryHandle(p, { create });
    return d;
  }

  async function fileHandle(path, create) {
    const parts = split(path);
    const name = parts.pop();
    if (!name) throw new Error('沒有檔名');
    return (await dirOf(parts, create)).getFileHandle(name, { create });
  }

  const listeners = { change: [], open: {} };
  // 通知別的應用程式（BroadcastChannel 不會送給自己）與自己的監聽者（合併成一次）
  let pending = 0;
  const changed = () => {
    if (channel) channel.postMessage({ type: 'change' });
    clearTimeout(pending);
    pending = setTimeout(() => {
      for (const f of listeners.change) f();
    }, 30);
  };
  if (channel)
    channel.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === 'change') for (const f of listeners.change) f();
      if (m.type === 'open' && listeners.open[m.app]) {
        localStorage.removeItem('webos.open.' + m.app);
        listeners.open[m.app](m.path);
      }
    };

  window.webosFS = {
    async list(path = '') {
      const out = [];
      // 系統用的檔案（桌布）不列出
      for await (const [name, h] of (await dirOf(split(path), false)).entries()) {
        if (name.startsWith('webos-')) continue;
        const item = { name, path: [...split(path), name].join('/'), kind: h.kind, size: 0, modified: 0 };
        if (h.kind === 'file') {
          const f = await h.getFile();
          item.size = f.size;
          item.modified = f.lastModified;
        }
        out.push(item);
      }
      return out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, 'zh-Hant') : a.kind === 'directory' ? -1 : 1));
    },
    async exists(path) {
      try {
        await fileHandle(path, false);
        return true;
      } catch (e) {
        return false;
      }
    },
    async read(path) {
      return (await fileHandle(path, false)).getFile();
    },
    async readText(path) {
      return (await this.read(path)).text();
    },
    async write(path, data) {
      const w = await (await fileHandle(path, true)).createWritable();
      await w.write(data);
      await w.close();
      changed();
    },
    async mkdir(path) {
      await dirOf(split(path), true);
      changed();
    },
    async remove(path) {
      const parts = split(path);
      const name = parts.pop();
      await (await dirOf(parts, false)).removeEntry(name, { recursive: true });
      changed();
    },
    async rename(from, to) {
      if (from === to) return;
      const file = await this.read(from);
      await this.write(to, file);
      await this.remove(from);
    },
    /** 同一個資料夾裡不重複的檔名：「名稱.txt」「名稱 2.txt」… */
    async uniqueName(dir, base, ext) {
      const names = new Set((await this.list(dir).catch(() => [])).map((i) => i.name));
      for (let i = 1; ; i++) {
        const name = i === 1 ? base + ext : `${base} ${i}${ext}`;
        if (!names.has(name)) return [...split(dir), name].join('/');
      }
    },
    open(app, path) {
      // 先記下來（應用程式還沒開時，啟動後再讀），再請 WebOS 打開應用程式、通知已經開著的
      localStorage.setItem('webos.open.' + app, path);
      try {
        parent.webos && parent.webos.wm.open(app);
      } catch (e) {
        // 不在 WebOS 裡
      }
      if (channel) channel.postMessage({ type: 'open', app, path });
    },
    onOpen(app, fn) {
      listeners.open[app] = fn;
      const pending = localStorage.getItem('webos.open.' + app);
      if (pending) {
        localStorage.removeItem('webos.open.' + app);
        fn(pending);
        return true;
      }
      return false;
    },
    onChange(fn) {
      listeners.change.push(fn);
    },
    /** 檔案大小的文字（1.2 KB） */
    formatSize(n) {
      return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
    },
  };
})();
