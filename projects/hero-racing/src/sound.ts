/**
 * 音效（檔案在 public/sounds，scripts/make-sounds.mjs 用程式合成）：
 *
 * 玩家的車（循環播放，每幀依狀態調整音高與音量）：
 *   引擎：模擬 6 檔變速，車速在每一檔裡越快轉速越高；升檔時轉速掉下來（聽得到換檔）；踩油門比較大聲
 *   輪胎尖叫：側滑（甩尾）或急煞車時；草地：開在草地上；風切：越快越大聲；擦牆：貼著護欄時
 * AI 的車：3D 空間的引擎聲（離攝影機越遠越小聲，左右聲道依位置）
 * 一次性：撞牆、倒數嗶聲、GO、跑完一圈、完賽、按鈕、重生、逆向警告
 * 背景音樂：public/sounds/hitslab-upbeat-upbeat-music-300654.mp3（循環播放，音量壓低，引擎聲才聽得到）
 *
 * 瀏覽器規定要先有使用者操作才能出聲：按 GO 之後才開始播放循環音。M 鍵靜音。
 */
import type { Sound } from '@engine/audio';
import type { Car } from './car';
import { audio } from './engine';

const SOUNDS = [
  'engine',
  'skid',
  'grass',
  'wind',
  'scrape',
  'crash',
  'beep',
  'go',
  'lap',
  'finish',
  'click',
  'whoosh',
  'warn',
] as const;
type SoundName = (typeof SOUNDS)[number];
const url = (name: SoundName) => `sounds/${name}.wav`;

/** 每一檔的最高速度（公尺／秒）：6 檔 */
const GEARS = [9, 15, 21, 27, 33, 42];

/** 背景音樂 */
const MUSIC = 'sounds/hitslab-upbeat-upbeat-music-300654.mp3';

/** 音效的整體音量（音效群組 sfx；背景音樂另外在 music 群組）：所有音效一起調大調小改這裡 */
const SFX_VOLUME = 0.5;
audio.setVolume('sfx', SFX_VOLUME);

/** 先下載所有音效與背景音樂（按 GO 後馬上能播） */
export const preloadSounds = () => audio.preload([...SOUNDS.map(url), MUSIC]);

/** 開始播放背景音樂（已經在播就不重來）；淡入 1.5 秒 */
export function playMusic(): void {
  audio.playMusic(MUSIC, { volume: 0.32, fade: 1.5, loop: true });
}

/** 播一次 */
export function sfx(name: SoundName, volume = 1, pitch = 1, randomPitch = 0): void {
  audio.play(url(name), { volume, pitch, randomPitch });
}

/** 平滑地往目標值靠近（每秒 rate 倍） */
const approach = (v: number, target: number, rate: number, dt: number) => v + (target - v) * Math.min(1, rate * dt);

/** 玩家的車的聲音 */
export class PlayerAudio {
  private readonly engine: Sound;
  private readonly skid: Sound;
  private readonly grass: Sound;
  private readonly wind: Sound;
  private readonly scrape: Sound;
  private rpm = 0;
  private gear = 0;
  private skidVol = 0;
  private scrapeVol = 0;
  private crashCooldown = 0;

  constructor() {
    const loop = (name: SoundName) => audio.play(url(name), { loop: true, volume: 0 });
    this.engine = loop('engine');
    this.skid = loop('skid');
    this.grass = loop('grass');
    this.wind = loop('wind');
    this.scrape = loop('scrape');
  }

  /**
   * 依車子的狀態調整聲音
   * @param running false：倒數、完賽後（引擎怠速，其他安靜）
   */
  update(car: Car, dt: number, running: boolean): void {
    const speed = Math.abs(car.speed);
    // 檔位：依車速；換檔時轉速跟著變
    let gear = 0;
    while (gear < GEARS.length - 1 && speed > GEARS[gear]) gear++;
    if (gear > this.gear) this.rpm = Math.max(0.35, this.rpm - 0.32); // 升檔：轉速掉下來
    this.gear = gear;
    const lo = gear === 0 ? 0 : GEARS[gear - 1];
    const inGear = Math.min(1, (speed - lo) / (GEARS[gear] - lo));
    const load = Math.max(0, car.throttle);
    // 目標轉速：怠速 0.2，檔位裡越快越高；踩油門時再高一點（輪胎打滑、草地上也會拉高）
    const target = 0.2 + inGear * 0.7 + load * 0.1 + (car.onGrass ? 0.05 : 0);
    this.rpm = approach(this.rpm, Math.min(1.05, target), 6, dt);
    this.engine.setPitch(0.75 + this.rpm * 1.55);
    this.engine.setVolume(0.32 + load * 0.25 + this.rpm * 0.15);

    // 輪胎尖叫：側滑或急煞車（路面上才有）
    const slideAmount = Math.min(1, Math.max(0, (car.slide - 2.5) / 6));
    const brakeAmount = car.braking && speed > 6 ? Math.min(1, speed / 25) : 0;
    const skidTarget = running && !car.onGrass ? Math.max(slideAmount, brakeAmount * 0.8) : 0;
    this.skidVol = approach(this.skidVol, skidTarget, 10, dt);
    this.skid.setVolume(this.skidVol * 0.5);
    this.skid.setPitch(0.9 + Math.min(0.3, speed / 120));
    // 草地
    this.grass.setVolume(running && car.onGrass ? Math.min(0.6, speed / 25) : 0);
    this.grass.setPitch(0.8 + Math.min(0.5, speed / 60));
    // 風切：速度的平方
    this.wind.setVolume(Math.min(0.35, (speed / 42) ** 2 * 0.35));
    this.wind.setPitch(0.8 + speed / 100);
    // 擦牆
    this.scrapeVol = approach(this.scrapeVol, car.touchingWall && speed > 3 ? Math.min(0.55, speed / 30) : 0, 14, dt);
    this.scrape.setVolume(this.scrapeVol);
    // 撞牆（同一次撞擊不重複播）
    this.crashCooldown -= dt;
    if (car.impact > 2.5 && this.crashCooldown <= 0) {
      sfx('crash', Math.min(1, 0.3 + car.impact * 0.06), 1, 0.1);
      this.crashCooldown = 0.35;
    }
  }

  stop(): void {
    for (const s of [this.engine, this.skid, this.grass, this.wind, this.scrape]) s.stop(0.2);
  }
}

/** AI 的車的引擎聲（3D：離攝影機越遠越小聲） */
export class AIEngineAudio {
  private readonly sound: Sound;

  constructor(private readonly car: Car) {
    this.sound = audio.play(url('engine'), {
      loop: true,
      volume: 0.55,
      spatial: { refDistance: 6, maxDistance: 120, rolloff: 1.2 },
      position: { x: car.x, y: 0.6, z: car.z },
      randomPitch: 0.06,
    });
  }

  update(): void {
    const speed = Math.abs(this.car.speed);
    let gear = 0;
    while (gear < GEARS.length - 1 && speed > GEARS[gear]) gear++;
    const lo = gear === 0 ? 0 : GEARS[gear - 1];
    const inGear = Math.min(1, (speed - lo) / (GEARS[gear] - lo));
    this.sound.setPitch(0.75 + (0.2 + inGear * 0.75) * 1.5);
    this.sound.setPosition(this.car.x, 0.6, this.car.z);
  }

  stop(): void {
    this.sound.stop(0.2);
  }
}

/** M 鍵：全部靜音或取消（音效與背景音樂） */
export function toggleMute(): boolean {
  const muted = !audio.isMuted('sfx');
  audio.setMuted('sfx', muted);
  audio.setMuted('music', muted);
  return muted;
}
