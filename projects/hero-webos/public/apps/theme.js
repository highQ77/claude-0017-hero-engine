/*
 * 內建應用程式的主題：讀 WebOS 的設定（同網域的 localStorage），在 <html> 上標記
 * data-design（apple／fluent）與 data-mode（light／dark），app.css 依這兩個屬性換外觀。
 * 設定改了（storage 事件）、系統換淺色／深色時跟著換。放在 <head> 裡，畫面出來前就套好。
 */
(function () {
  const media = matchMedia('(prefers-color-scheme: light)');
  function apply() {
    let s = {};
    try {
      s = JSON.parse(localStorage.getItem('webos.settings') || '{}') || {};
    } catch (e) {
      s = {};
    }
    const design = ['fluent', 'material', 'carbon'].includes(s.design) ? s.design : 'apple';
    const mode = s.mode === 'light' || s.mode === 'dark' ? s.mode : media.matches ? 'light' : 'dark';
    document.documentElement.dataset.design = design;
    document.documentElement.dataset.mode = mode;
  }
  apply();
  addEventListener('storage', (e) => {
    if (e.key === 'webos.settings') apply();
  });
  media.addEventListener('change', apply);
})();
