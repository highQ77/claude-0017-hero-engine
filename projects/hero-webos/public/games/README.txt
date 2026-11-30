遊戲中心的遊戲清單（index.json）。每一項：

  {
    "name": "遊戲名稱",
    "url": "my-game/index.html",          相對於 games/ 的網址，或完整的 https:// 網址
    "icon": "my-game/icon.png",           可省略（顯示名稱的第一個字）
    "description": "一句話介紹",          可省略
    "width": 960, "height": 600           可省略：遊戲視窗的大小
  }

例：用 Hero Engine 做的遊戲，node hero build 之後把 dist/<名稱>/web/ 複製到這裡的 <名稱>/，再加一項到 index.json。
