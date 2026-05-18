// Browser audio analysis utilities — BPM, key, transient slicing, WAV export
import { analyze } from "web-audio-beat-detector";

export async function decodeFile(file: File): Promise<AudioBuffer> {
  const ctx = new OfflineAudioContext(2, 44100, 44100);
  const buf = await file.arrayBuffer();
  return await ctx.decodeAudioData(buf.slice(0));
}

export async function detectBPM(buffer: AudioBuffer): Promise<number> {
  try {
    const bpm = await analyze(buffer);
    return Math.round(bpm);
  } catch {
    return 0;
  }
}

// Krumhansl-Schmuckler key detection via chromagram
const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

export function detectKey(buffer: AudioBuffer): { key: string; scale: "major" | "minor"; confidence: number } {
  const data = buffer.getChannelData(0);
  const sampleRate = buffer.sampleRate;
  const fftSize = 4096;
  const chroma = new Array(12).fill(0);

  // Simplified: sample every 0.5s, compute energy at note frequencies
  const hop = sampleRate / 2;
  for (let start = 0; start + fftSize < data.length; start += hop) {
    const spectrum = magnitudeSpectrum(data.subarray(start, start + fftSize));
    for (let bin = 1; bin < spectrum.length; bin++) {
      const freq = (bin * sampleRate) / fftSize;
      if (freq < 65 || freq > 2000) continue;
      const midi = 69 + 12 * Math.log2(freq / 440);
      const note = ((Math.round(midi) % 12) + 12) % 12;
      chroma[note] += spectrum[bin];
    }
  }

  const sum = chroma.reduce((a, b) => a + b, 0) || 1;
  const norm = chroma.map((v) => v / sum);

  let bestScore = -Infinity;
  let bestKey = 0;
  let bestScale: "major" | "minor" = "major";
  for (let i = 0; i < 12; i++) {
    const maj = correlate(norm, rotate(MAJOR_PROFILE, i));
    const min = correlate(norm, rotate(MINOR_PROFILE, i));
    if (maj > bestScore) { bestScore = maj; bestKey = i; bestScale = "major"; }
    if (min > bestScore) { bestScore = min; bestKey = i; bestScale = "minor"; }
  }
  return { key: NOTES[bestKey], scale: bestScale, confidence: Math.min(1, Math.max(0, bestScore)) };
}

function rotate(arr: number[], n: number): number[] {
  return arr.slice(-n).concat(arr.slice(0, -n));
}
function correlate(a: number[], b: number[]): number {
  const meanA = a.reduce((x, y) => x + y, 0) / a.length;
  const meanB = b.reduce((x, y) => x + y, 0) / b.length;
  let num = 0, dA = 0, dB = 0;
  for (let i = 0; i < a.length; i++) {
    const da = a[i] - meanA, db = b[i] - meanB;
    num += da * db;
    dA += da * da;
    dB += db * db;
  }
  return num / Math.sqrt(dA * dB || 1);
}

// Lightweight magnitude spectrum via DFT on a Hann-windowed frame (downsampled bins)
function magnitudeSpectrum(frame: Float32Array): Float32Array {
  const N = frame.length;
  const out = new Float32Array(N / 2);
  const windowed = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    windowed[i] = frame[i] * 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));
  }
  // Use Goertzel-like sparse DFT only for bins we care about (every 4th to speed up)
  for (let k = 0; k < out.length; k += 1) {
    if (k % 2 !== 0) continue;
    let re = 0, im = 0;
    for (let n = 0; n < N; n++) {
      const ang = (2 * Math.PI * k * n) / N;
      re += windowed[n] * Math.cos(ang);
      im -= windowed[n] * Math.sin(ang);
    }
    out[k] = Math.sqrt(re * re + im * im);
  }
  return out;
}

// Transient detection via spectral flux / energy onsets
export function detectTransients(buffer: AudioBuffer, sensitivity = 1.5): number[] {
  const data = buffer.getChannelData(0);
  const sr = buffer.sampleRate;
  const hop = 512;
  const win = 1024;
  const energies: number[] = [];
  for (let i = 0; i + win < data.length; i += hop) {
    let e = 0;
    for (let j = 0; j < win; j++) e += data[i + j] * data[i + j];
    energies.push(Math.sqrt(e / win));
  }
  // Adaptive threshold via local mean
  const onsets: number[] = [];
  const windowFrames = Math.round((sr * 0.2) / hop);
  let lastOnset = -Infinity;
  for (let i = 1; i < energies.length; i++) {
    const start = Math.max(0, i - windowFrames);
    let mean = 0;
    for (let j = start; j < i; j++) mean += energies[j];
    mean /= Math.max(1, i - start);
    const flux = energies[i] - energies[i - 1];
    if (flux > 0 && energies[i] > mean * sensitivity && energies[i] > 0.02) {
      const t = (i * hop) / sr;
      if (t - lastOnset > 0.06) {
        onsets.push(t);
        lastOnset = t;
      }
    }
  }
  return onsets;
}

export type Slice = {
  id: string;
  start: number;
  end: number;
  peak: number;
  category: "kick" | "snare" | "hat" | "perc" | "tonal" | "fx";
};

export function sliceBuffer(buffer: AudioBuffer, onsets: number[], maxLen = 1.5): Slice[] {
  const slices: Slice[] = [];
  for (let i = 0; i < onsets.length; i++) {
    const start = onsets[i];
    const next = onsets[i + 1] ?? buffer.duration;
    const end = Math.min(next, start + maxLen);
    const { peak, category } = classifySlice(buffer, start, end);
    if (peak < 0.05) continue; // reject low-energy
    slices.push({ id: `s_${i}`, start, end, peak, category });
  }
  return slices;
}

function classifySlice(buffer: AudioBuffer, start: number, end: number): { peak: number; category: Slice["category"] } {
  const sr = buffer.sampleRate;
  const data = buffer.getChannelData(0);
  const s = Math.floor(start * sr);
  const e = Math.min(data.length, Math.floor(end * sr));
  let peak = 0;
  let lowE = 0, midE = 0, highE = 0;
  // Quick band-energy via simple zero-cross + magnitude proxy
  for (let i = s; i < e; i++) {
    const v = Math.abs(data[i]);
    if (v > peak) peak = v;
  }
  // Spectrum on first 2048 samples for classification
  const N = Math.min(2048, e - s);
  if (N > 256) {
    for (let k = 1; k < N / 2; k += 2) {
      const freq = (k * sr) / N;
      let re = 0, im = 0;
      for (let n = 0; n < N; n++) {
        const w = 0.5 * (1 - Math.cos((2 * Math.PI * n) / (N - 1)));
        const ang = (2 * Math.PI * k * n) / N;
        re += data[s + n] * w * Math.cos(ang);
        im -= data[s + n] * w * Math.sin(ang);
      }
      const mag = Math.sqrt(re * re + im * im);
      if (freq < 150) lowE += mag;
      else if (freq < 2000) midE += mag;
      else highE += mag;
    }
  }
  const dur = end - start;
  let category: Slice["category"] = "perc";
  if (highE > lowE * 1.8 && highE > midE * 1.2 && dur < 0.25) category = "hat";
  else if (lowE > midE * 1.5 && lowE > highE * 1.5) category = "kick";
  else if (midE > lowE && midE > highE && dur < 0.4) category = "snare";
  else if (dur > 0.4) category = "tonal";
  else category = "perc";
  return { peak, category };
}

// Export a slice of an AudioBuffer as a 16-bit WAV Blob with micro-fades
export function sliceToWav(buffer: AudioBuffer, start: number, end: number): Blob {
  const sr = buffer.sampleRate;
  const channels = Math.min(2, buffer.numberOfChannels);
  const s = Math.floor(start * sr);
  const e = Math.min(buffer.length, Math.floor(end * sr));
  const len = e - s;
  const fadeSamples = Math.min(64, Math.floor(len / 8));

  // Find peak across channels for normalization (-1dB ceiling)
  let peak = 0;
  for (let c = 0; c < channels; c++) {
    const ch = buffer.getChannelData(c);
    for (let i = s; i < e; i++) {
      const v = Math.abs(ch[i]);
      if (v > peak) peak = v;
    }
  }
  const gain = peak > 0 ? Math.min(1, 0.89 / peak) : 1;

  const interleaved = new Float32Array(len * channels);
  for (let c = 0; c < channels; c++) {
    const ch = buffer.getChannelData(c);
    for (let i = 0; i < len; i++) {
      let v = ch[s + i] * gain;
      if (i < fadeSamples) v *= i / fadeSamples;
      else if (i > len - fadeSamples) v *= (len - i) / fadeSamples;
      interleaved[i * channels + c] = v;
    }
  }

  return encodeWAV(interleaved, sr, channels);
}

function encodeWAV(samples: Float32Array, sampleRate: number, channels: number): Blob {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buf);
  const writeString = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeString(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  writeString(36, "data");
  view.setUint32(40, samples.length * 2, true);
  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    off += 2;
  }
  return new Blob([buf], { type: "audio/wav" });
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function drawWaveform(canvas: HTMLCanvasElement, buffer: AudioBuffer, markers: number[] = []) {
  const ctx = canvas.getContext("2d")!;
  const { width, height } = canvas;
  ctx.clearRect(0, 0, width, height);
  const data = buffer.getChannelData(0);
  const step = Math.ceil(data.length / width);
  const mid = height / 2;
  ctx.fillStyle = "rgba(140, 240, 180, 0.85)";
  for (let x = 0; x < width; x++) {
    let min = 1, max = -1;
    for (let i = 0; i < step; i++) {
      const v = data[x * step + i] ?? 0;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const y1 = (1 - max) * mid;
    const y2 = (1 - min) * mid;
    ctx.fillRect(x, y1, 1, Math.max(1, y2 - y1));
  }
  // markers
  ctx.fillStyle = "rgba(255, 90, 160, 0.7)";
  for (const t of markers) {
    const x = Math.floor((t / buffer.duration) * width);
    ctx.fillRect(x, 0, 1, height);
  }
}