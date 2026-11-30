// Hero Engine 遊戲的外殼：開一個視窗，載入打包好的遊戲（dist/<專案>/web）。
// 桌面版從 main.rs 呼叫；手機版（Android、iOS）由 App 直接呼叫（mobile_entry_point）。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("遊戲視窗啟動失敗");
}
