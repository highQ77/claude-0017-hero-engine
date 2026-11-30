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
    // 自訂強調色：蓋過設計系統的品牌色
    const st = document.documentElement.style;
    const mix = (h, t, k) => '#' + [1, 3, 5].map((i) => {
      const v = parseInt(h.slice(i, i + 2), 16), w = parseInt(t.slice(i, i + 2), 16);
      return Math.round(v + (w - v) * k).toString(16).padStart(2, '0');
    }).join('');
    if (typeof s.accent === 'string' && /^#[0-9a-f]{6}$/i.test(s.accent)) {
      st.setProperty('--brand', s.accent);
      st.setProperty('--brand-bg', s.accent);
      st.setProperty('--brand-fg', '#ffffff');
      st.setProperty('--brand-bg-hover', mix(s.accent, '#ffffff', 0.14));
      st.setProperty('--brand-bg-pressed', mix(s.accent, '#000000', 0.18));
      st.setProperty('--focus-ring', s.accent + '66');
    } else for (const k of ['--brand', '--brand-bg', '--brand-fg', '--brand-bg-hover', '--brand-bg-pressed', '--focus-ring']) st.removeProperty(k);
  }
  apply();
  addEventListener('storage', (e) => {
    if (e.key === 'webos.settings') apply();
  });
  media.addEventListener('change', apply);
})();
