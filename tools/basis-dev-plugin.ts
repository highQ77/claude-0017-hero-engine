/**
 * 開發時送出 KTX2 的轉碼器（basis_transcoder.js、.wasm）。
 * three.js 的 KTX2Loader 用「自己的位置/../libs/basis/…」找它，但是開發伺服器把 three.js 預先打包到
 * node_modules/.vite/…/deps/，旁邊沒有這兩個檔案，會拿到首頁的 HTML，貼圖永遠載入不完。
 * 打包（vite build）時 Vite 會自己處理，不受影響。
 */
import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { sendError } from './dev-http';

const DIR = new URL('../node_modules/three/examples/jsm/libs/basis/', import.meta.url);

export function basisDevPlugin(): Plugin {
  return {
    name: 'hero-basis-dev',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const m = /\/\.vite\/.*\/libs\/basis\/(basis_transcoder\.(js|wasm))(\?.*)?$/.exec(req.url ?? '');
        if (!m) return next();
        try {
          const bytes = await fs.readFile(fileURLToPath(new URL(m[1], DIR)));
          res.setHeader('Content-Type', m[2] === 'js' ? 'text/javascript' : 'application/wasm');
          res.setHeader('Cache-Control', 'no-cache');
          res.end(bytes);
        } catch (error) {
          sendError(res, error);
        }
      });
    },
  };
}
