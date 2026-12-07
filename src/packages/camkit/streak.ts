/**
 * 連續成立了多久（純函式，不用 opencv）：學背景、校正、判定離開、確認姿勢都用秒數計算，
 * 每秒處理幾次（rate）不同、電腦忙時少處理幾格，時間都一樣。
 * 每一格加上這一格代表的時間（和上一格的間隔）；另外要有最少的格數，處理次數很低時不會一兩格就決定。
 */
export class Streak {
  private time = 0;
  private count = 0;

  /** 連續成立的時間（秒） */
  get seconds(): number {
    return this.time;
  }

  /** 連續成立的格數 */
  get frames(): number {
    return this.count;
  }

  /**
   * @param on 這一格成立嗎（不成立時從頭算）
   * @param dt 這一格代表的時間（秒）
   */
  push(on: boolean, dt: number): void {
    if (on) {
      this.time += dt;
      this.count++;
    } else this.reset();
  }

  /**
   * 夠久了嗎
   * @param seconds 要連續幾秒
   * @param minFrames 最少幾格
   */
  reached(seconds: number, minFrames: number): boolean {
    return this.count >= minFrames && this.time >= seconds - 1e-6;
  }

  reset(): void {
    this.time = 0;
    this.count = 0;
  }
}
