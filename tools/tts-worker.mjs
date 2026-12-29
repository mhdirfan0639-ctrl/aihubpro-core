// Text-to-speech worker: reads text from standard input and writes one WAV file. Started by the
// core (src/audio.mjs) and by tools/audio-setup.mjs; not meant to be run by hand.
//   node tools/tts-worker.mjs <output.wav> <voice>
// Settings come from the environment: AIHUBPRO_TTS_LIB (folder holding node_modules\kokoro-js),
// AIHUBPRO_TTS_MODEL, AIHUBPRO_TTS_DTYPE, AIHUBPRO_TTS_CACHE (where the voice model is kept), and
// AIHUBPRO_TTS_OFFLINE=1 to forbid any download. The text never leaves this PC.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [out, voice = 'af_heart'] = process.argv.slice(2);
const lib = process.env.AIHUBPRO_TTS_LIB;
try {
  if (!out || !lib) throw new Error('missing output path or library folder');
  const text = fs.readFileSync(0, 'utf8').trim();
  if (!text) throw new Error('no text given');
  // Load the library's own files directly from the folder audio-setup installed them into.
  const kokoroFile = path.join(lib, 'node_modules', 'kokoro-js', 'dist', 'kokoro.js');
  const hfFile = path.join(lib, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs');
  if (!fs.existsSync(kokoroFile)) throw new Error(`kokoro-js is not installed in ${lib}`);
  if (fs.existsSync(hfFile)) {
    // The same copy of the model library that kokoro-js loads, so these settings apply to it.
    const hf = await import(pathToFileURL(hfFile).href);
    if (process.env.AIHUBPRO_TTS_CACHE) hf.env.cacheDir = process.env.AIHUBPRO_TTS_CACHE;
    if (process.env.AIHUBPRO_TTS_OFFLINE === '1') hf.env.allowRemoteModels = false;
  }
  const { KokoroTTS, TextSplitterStream } = await import(pathToFileURL(kokoroFile).href);
  const tts = await KokoroTTS.from_pretrained(process.env.AIHUBPRO_TTS_MODEL ?? 'onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: process.env.AIHUBPRO_TTS_DTYPE ?? 'q8', device: 'cpu' });

  // Sentence by sentence, so long answers work; the pieces are joined with a short pause.
  const parts = []; let rate = 24000, total = 0;
  // The library only finishes when its sentence splitter is closed, so the text is fed in and closed here.
  const splitter = new TextSplitterStream();
  splitter.push(text);
  splitter.close();
  for await (const piece of tts.stream(splitter, { voice })) {
    const a = piece.audio; rate = a.sampling_rate ?? rate;
    parts.push(a.audio); total += a.audio.length;
    const gap = new Float32Array(Math.round(rate * 0.18)); parts.push(gap); total += gap.length;
  }
  if (!total) throw new Error('the voice model produced no sound');
  // 16-bit mono WAV.
  const buf = Buffer.alloc(44 + total * 2);
  buf.write('RIFF', 0, 'latin1'); buf.writeUInt32LE(36 + total * 2, 4); buf.write('WAVE', 8, 'latin1'); buf.write('fmt ', 12, 'latin1');
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36, 'latin1'); buf.writeUInt32LE(total * 2, 40);
  let o = 44;
  for (const p of parts) for (let i = 0; i < p.length; i++) { const s = Math.max(-1, Math.min(1, p[i])); buf.writeInt16LE(Math.round(s * 32767), o); o += 2; }
  fs.writeFileSync(out, buf);
  console.log(`ok ${(total / rate).toFixed(1)} s`);
  process.exit(0);
} catch (err) {
  console.error(`tts-worker: ${err?.message ?? err}`);
  process.exit(1);
}
