#!/usr/bin/env node
/**
 * 產生賽車的音效（public/sounds/*.wav，16 位元單聲道 44.1 kHz），全部用程式合成，不需要錄音或素材：
 *
 *   node projects/hero-racing/scripts/make-sounds.mjs
 *
 * 循環播放的（遊戲依車速、打滑程度即時改音高與音量）：
 *   engine   引擎：50 Hz 點火脈衝的諧波＋低頻轟鳴（長度剛好是整數個週期，循環沒有接縫）
 *   skid     輪胎尖叫：帶通雜訊＋顫動的尖音（甩尾、急煞車）
 *   grass    開在草地上的沙沙聲與顛簸
 *   wind     高速的風切聲
 *   scrape   擦牆的金屬摩擦聲
 * 一次性的：
 *   crash    撞牆的悶響＋金屬聲
 *   beep、go 倒數的嗶聲、起跑的高音
 *   lap      跑完一圈的提示音；finish 完賽的號角
 *   click    介面按鈕；whoosh 重生；warn 逆向警告
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const RATE = 44100;
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'sounds');
mkdirSync(OUT, { recursive: true });

// ───────── 小工具 ─────────

/** 固定種子的亂數（每次產生的聲音都一樣） */
function rng(seed) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
}
const TAU = Math.PI * 2;
const buffer = (seconds) => new Float32Array(Math.round(seconds * RATE));

/** 一階低通（cutoff Hz） */
function lowpass(x, cutoff) {
  const a = 1 - Math.exp((-TAU * cutoff) / RATE);
  let y = 0;
  return x.map((v) => (y += a * (v - y)));
}
/** 循環的低通：先跑過整段一次讓濾波器進入狀態，第二次的結果頭尾接得起來（循環音用） */
function circularLowpass(x, cutoff) {
  const twice = new Float32Array(x.length * 2);
  twice.set(x, 0);
  twice.set(x, x.length);
  return lowpass(twice, cutoff).slice(x.length);
}
/** 一階高通 */
function highpass(x, cutoff) {
  const lp = lowpass(x, cutoff);
  return x.map((v, i) => v - lp[i]);
}
/** 帶通（高通再低通） */
const bandpass = (x, lo, hi) => lowpass(highpass(x, lo), hi);

function noise(seconds, seed) {
  const r = rng(seed);
  return buffer(seconds).map(() => r() * 2 - 1);
}

/** 循環接縫：最後一段和開頭交叉淡化，再把那一段剪掉（循環播放時不會有爆音） */
function loopable(x, fadeSeconds = 0.08) {
  const n = Math.round(fadeSeconds * RATE);
  const out = x.slice(0, x.length - n);
  for (let i = 0; i < n; i++) {
    const t = i / n;
    out[i] = out[i] * t + x[x.length - n + i] * (1 - t);
  }
  return out;
}

/** 音量包絡：attack 秒淡入、之後指數衰減（decay 秒降到約 1/e） */
function envelope(x, attack, decay) {
  return x.map((v, i) => {
    const t = i / RATE;
    const a = attack > 0 ? Math.min(1, t / attack) : 1;
    return v * a * Math.exp(-Math.max(0, t - attack) / decay);
  });
}

function normalize(x, peak = 0.9) {
  let max = 1e-9;
  for (const v of x) max = Math.max(max, Math.abs(v));
  return x.map((v) => (v / max) * peak);
}

const mix = (...parts) => {
  const out = buffer(Math.max(...parts.map((p) => p.length)) / RATE);
  for (const p of parts) for (let i = 0; i < p.length; i++) out[i] += p[i];
  return out;
};
const gain = (x, g) => x.map((v) => v * g);

/** 單音：波形（sine、square、saw、tri）、頻率（可以是隨時間變化的函式）、長度 */
function tone(seconds, freq, wave = 'sine') {
  const x = buffer(seconds);
  let phase = 0;
  for (let i = 0; i < x.length; i++) {
    const f = typeof freq === 'function' ? freq(i / RATE) : freq;
    phase = (phase + f / RATE) % 1;
    const p = phase;
    x[i] =
      wave === 'sine'
        ? Math.sin(p * TAU)
        : wave === 'square'
          ? p < 0.5
            ? 1
            : -1
          : wave === 'saw'
            ? p * 2 - 1
            : 1 - 4 * Math.abs(p - 0.5);
  }
  return x;
}

function writeWav(name, data) {
  const pcm = Buffer.alloc(data.length * 2);
  for (let i = 0; i < data.length; i++) pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, data[i])) * 32767), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // 單聲道
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  writeFileSync(join(OUT, `${name}.wav`), Buffer.concat([header, pcm]));
  console.log(`  ${name}.wav（${(data.length / RATE).toFixed(2)} 秒）`);
}

// ───────── 循環音 ─────────

/** 引擎：2 秒剛好是 50 Hz 與 25 Hz 的整數個週期，直接循環沒有接縫 */
function engine() {
  const seconds = 2;
  const x = buffer(seconds);
  const f0 = 50;
  for (let i = 0; i < x.length; i++) {
    const t = i / RATE;
    let v = 0;
    // 點火脈衝的諧波（越高越小）；奇數諧波稍微強一點，聲音比較粗
    for (let k = 1; k <= 14; k++) v += (Math.sin(TAU * f0 * k * t + k * 0.7) / k ** 1.15) * (k % 2 ? 1.15 : 0.85);
    // 25 Hz 的低頻起伏（引擎的「突突」感）
    v *= 0.78 + 0.22 * Math.sin(TAU * 25 * t);
    // 次諧波：低沉的轟鳴
    v += 0.45 * Math.sin(TAU * 25 * t);
    x[i] = v;
  }
  // 一點進氣的雜訊（低通，交叉淡化後循環）
  const air = loopable(lowpass(noise(seconds + 0.08, 3), 900), 0.08);
  const out = x.map((v, i) => v + air[i] * 0.35);
  return normalize(circularLowpass(out, 3500), 0.85);
}

/** 輪胎尖叫：1.6～3.2 kHz 的帶通雜訊，加上顫動的尖音 */
function skid() {
  const seconds = 1.2;
  const n = bandpass(noise(seconds + 0.1, 5), 1600, 3200);
  const squeal = tone(seconds + 0.1, (t) => 1150 + Math.sin(TAU * 9 * t) * 60 + Math.sin(TAU * 2.3 * t) * 40, 'tri');
  return normalize(loopable(mix(gain(n, 1.4), gain(squeal, 0.35)), 0.1), 0.8);
}

/** 草地：低頻的沙沙聲＋不規則的顛簸 */
function grass() {
  const seconds = 1.5;
  const r = rng(9);
  const rumble = lowpass(noise(seconds + 0.1, 7), 450);
  const bumps = buffer(seconds + 0.1);
  for (let k = 0; k < 14; k++) {
    const at = Math.floor(r() * (bumps.length - RATE * 0.1));
    for (let i = 0; i < RATE * 0.08; i++) bumps[at + i] += Math.sin(TAU * (55 + r() * 30) * (i / RATE)) * Math.exp(-i / (RATE * 0.02)) * 0.8;
  }
  const hiss = bandpass(noise(seconds + 0.1, 8), 2000, 6000);
  return normalize(loopable(mix(gain(rumble, 1.6), bumps, gain(hiss, 0.25)), 0.1), 0.8);
}

/** 風切：寬頻雜訊，慢慢起伏 */
function wind() {
  const seconds = 2.5;
  const n = bandpass(noise(seconds + 0.15, 13), 300, 2500);
  const swell = n.map((v, i) => v * (0.75 + 0.25 * Math.sin(TAU * 0.8 * (i / RATE))));
  return normalize(loopable(swell, 0.15), 0.7);
}

/** 擦牆：金屬摩擦（帶通雜訊＋粗糙的高音） */
function scrape() {
  const seconds = 1;
  const n = bandpass(noise(seconds + 0.1, 17), 700, 4500);
  const grind = tone(seconds + 0.1, (t) => 420 + Math.sin(TAU * 31 * t) * 90, 'saw');
  const rough = n.map((v, i) => v * (0.6 + 0.4 * Math.abs(Math.sin(TAU * 23 * (i / RATE)))));
  return normalize(loopable(mix(rough, gain(lowpass(grind, 2000), 0.3)), 0.1), 0.75);
}

// ───────── 一次性 ─────────

function crash() {
  const seconds = 0.9;
  const thud = envelope(tone(seconds, (t) => 120 * Math.exp(-t * 6) + 38), 0.002, 0.18);
  const hit = envelope(lowpass(noise(seconds, 21), 2500), 0.001, 0.09);
  const r = rng(22);
  let metal = buffer(seconds);
  for (const f of [523, 811, 1247, 1873]) metal = mix(metal, gain(tone(seconds, f * (0.98 + r() * 0.04)), 0.25));
  metal = envelope(metal, 0.001, 0.22);
  return normalize(mix(gain(thud, 1.2), hit, gain(metal, 0.5)), 0.95);
}

function beep(freq, seconds) {
  const x = mix(tone(seconds, freq, 'square'), gain(tone(seconds, freq * 2), 0.3));
  return normalize(
    lowpass(
      x.map((v, i) => v * Math.min(1, i / (RATE * 0.005)) * Math.min(1, (x.length - i) / (RATE * 0.04))),
      5000,
    ),
    0.6,
  );
}

/** 依序的音（和弦琶音）：notes 是頻率，每個間隔 step 秒，各自衰減 */
function arpeggio(notes, step, decay, wave = 'tri', tail = 0.6) {
  const seconds = notes.length * step + tail;
  let out = buffer(seconds);
  notes.forEach((f, k) => {
    const n = envelope(mix(tone(seconds - k * step, f, wave), gain(tone(seconds - k * step, f * 2), 0.25)), 0.004, decay);
    const shifted = buffer(seconds);
    shifted.set(n, Math.round(k * step * RATE));
    out = mix(out, shifted);
  });
  return normalize(lowpass(out, 6000), 0.7);
}

function click() {
  const x = envelope(mix(tone(0.06, 1800), gain(tone(0.06, 3600), 0.3)), 0.001, 0.012);
  return normalize(x, 0.5);
}

function whoosh() {
  const seconds = 0.5;
  const n = noise(seconds, 31);
  // 由低到高掃過的帶通（簡化：分段的低通截止頻率）
  const out = buffer(seconds);
  let y = 0;
  for (let i = 0; i < out.length; i++) {
    const t = i / out.length;
    const cutoff = 300 + t * 4000;
    const a = 1 - Math.exp((-TAU * cutoff) / RATE);
    y += a * (n[i] - y);
    out[i] = y * Math.sin(Math.PI * t);
  }
  return normalize(highpass(out, 200), 0.6);
}

function warn() {
  const a = beep(440, 0.16);
  const b = beep(330, 0.22);
  const out = buffer(0.42);
  out.set(a, 0);
  out.set(b, Math.round(0.18 * RATE));
  return out;
}

console.log(`產生音效到 ${OUT}`);
writeWav('engine', engine());
writeWav('skid', skid());
writeWav('grass', grass());
writeWav('wind', wind());
writeWav('scrape', scrape());
writeWav('crash', crash());
writeWav('beep', beep(660, 0.2));
writeWav('go', beep(1320, 0.55));
writeWav('lap', arpeggio([784, 988, 1175], 0.09, 0.25));
writeWav('finish', arpeggio([523, 659, 784, 1047, 1319], 0.13, 0.6, 'saw', 1.2));
writeWav('click', click());
writeWav('whoosh', whoosh());
writeWav('warn', warn());
