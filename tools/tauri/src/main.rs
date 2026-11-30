// Hero Engine 遊戲的桌面版（macOS、Windows）：程式都在 lib.rs（手機版共用）。
// 正式版不顯示命令列視窗（Windows）
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    hero_game_lib::run()
}
