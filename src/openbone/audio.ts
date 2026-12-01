/**
 * OpenBone 的音效：事件帶的音效（audio.sounds → assets 內嵌的 wav）用 Web Audio 播放。
 * 所有播放器共用一個 AudioContext；瀏覽器要求使用者先互動過才能出聲，在那之前播放會被略過。
 */
import type { OBoneAudioData, OBoneBlob } from './types';

let sharedContext: AudioContext | null = null;

function audioContext(): AudioContext | null {
  if (sharedContext) return sharedContext;
  if (typeof AudioContext === 'undefined') return null;
  sharedContext = new AudioContext();
  // 使用者第一次互動時恢復（自動播放限制）
  const resume = (): void => {
    void sharedContext?.resume();
    if (sharedContext?.state === 'running') for (const t of ['pointerdown', 'keydown']) removeEventListener(t, resume);
  };
  for (const t of ['pointerdown', 'keydown']) addEventListener(t, resume);
  return sharedContext;
}

export class OBoneAudio {
  private readonly data: OBoneAudioData | undefined;
  private readonly buffers = new Map<string, Promise<AudioBuffer | null>>();
  private readonly baseUrl: string;
  /** 靜音（只影響這個播放器） */
  muted = false;
  /** 音量倍率 */
  volume = 1;

  constructor(data: OBoneAudioData | undefined, baseUrl = '') {
    this.data = data;
    this.baseUrl = baseUrl;
  }

  private buffer(assetId: string): Promise<AudioBuffer | null> {
    let p = this.buffers.get(assetId);
    if (p) return p;
    const ctx = audioContext();
    const asset = this.data?.assets.find((a) => a.id === assetId);
    p = (async () => {
      if (!ctx || !asset?.src) return null;
      let bytes: ArrayBuffer;
      if (typeof asset.src === 'string') {
        const res = await fetch(new URL(asset.src, new URL(this.baseUrl || '.', location.href)).href);
        bytes = await res.arrayBuffer();
      } else {
        const b = (asset.src as OBoneBlob).bytes;
        bytes = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
      }
      return ctx.decodeAudioData(bytes);
    })().catch(() => null);
    this.buffers.set(assetId, p);
    return p;
  }

  /** 先解碼所有音效（第一次播放就不會延遲） */
  preload(): void {
    for (const a of this.data?.assets ?? []) void this.buffer(a.id);
  }

  /**
   * 播放音效
   * @param soundId 音效 id 或名稱
   */
  play(soundId: string): void {
    const data = this.data;
    if (!data || this.muted || data.muted) return;
    const sound = data.sounds.find((s) => s.id === soundId || s.name === soundId);
    if (!sound) return;
    const bus = data.buses.find((b) => b.id === sound.bus);
    if (bus?.muted) return;
    const ctx = audioContext();
    if (ctx?.state !== 'running') return;
    const gainValue = (data.master ?? 1) * (bus?.volume ?? 1) * (sound.volume ?? 1) * this.volume;
    void this.buffer(sound.asset).then((buffer) => {
      if (!buffer || this.muted) return;
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = sound.rate || 1;
      src.loop = !!sound.loop;
      const gain = ctx.createGain();
      const now = ctx.currentTime;
      if (sound.fadeIn > 0) {
        gain.gain.setValueAtTime(0, now);
        gain.gain.linearRampToValueAtTime(gainValue, now + sound.fadeIn);
      } else gain.gain.value = gainValue;
      if (sound.fadeOut > 0 && !sound.loop) {
        const end = now + buffer.duration / (sound.rate || 1);
        gain.gain.setValueAtTime(gainValue, Math.max(now, end - sound.fadeOut));
        gain.gain.linearRampToValueAtTime(0, end);
      }
      src.connect(gain).connect(ctx.destination);
      src.start();
    });
  }
}
