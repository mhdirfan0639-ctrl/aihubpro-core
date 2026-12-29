// Speech on this PC: speech to text (whisper.cpp) and text to speech (Kokoro), both installed by
// tools/audio-setup.mjs. Nothing is sent anywhere: recordings, transcripts and spoken answers stay local.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export class AudioError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}

export const MAX_AUDIO_BYTES = 240 * 1024 * 1024;        // about two hours of 16 kHz mono sound
export const MAX_SPEAK_CHARS = 6000;
export const VOICES = { 'af_heart': 'Heart (US, female)', 'af_bella': 'Bella (US, female)', 'am_michael': 'Michael (US, male)', 'am_fenrir': 'Fenrir (US, male)',
  'bf_emma': 'Emma (UK, female)', 'bm_george': 'George (UK, male)' };
const SPEECH_RE = /^[a-f0-9]{24}\.wav$/;
const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'tts-worker.mjs');

/** A real WAV file starts with RIFF....WAVE. */
export function isWav(buf) { return buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE'; }
/** Text that is safe and sensible to read aloud: no code blocks, links or markdown marks. */
export function speakable(text) {
  return String(text ?? '').replace(/```[\s\S]*?```/g, ' (code omitted) ').replace(/`([^`]*)`/g, '$1').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' link ').replace(/^\s{0,3}#{1,6}\s*/gm, '').replace(/[*_~>|]+/g, ' ').replace(/\[\d+\]/g, '')
    .replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim().slice(0, MAX_SPEAK_CHARS);
}
/** Arguments for whisper-cli. Exported so tests can check exactly what would be run. */
export function sttArgs(m, { wav, outBase, language, translate, threads }) {
  const a = ['-m', m.stt.model, '-f', wav, '-l', language, '-otxt', '-of', outBase, '-np', '-nt', '-t', String(threads)];
  if (translate) a.push('-tr');
  return a;
}

/** Which Indian-language voice a text needs: 'hi' (Devanagari), 'te' (Telugu script), or null for English. */
export function scriptOf(text) {
  const t = String(text ?? '');
  const hi = (t.match(/[\u0900-\u097F]/g) ?? []).length, te = (t.match(/[\u0C00-\u0C7F]/g) ?? []).length, latin = (t.match(/[A-Za-z]/g) ?? []).length;
  if (Math.max(hi, te) < 3 || Math.max(hi, te) < latin * 0.3) return null;
  return hi >= te ? 'hi' : 'te';
}
/** Text for the Indian-language voices: markdown removed, their own scripts kept, on one line. */
export function speakableLine(text) { return speakable(text).replace(/\s*\n+\s*/g, ' । ').replace(/\s+/g, ' ').trim(); }

export class Audio {
  /** @param {{audioDir: string, outDir: string, nodeExe?: string}} o */
  constructor({ audioDir, outDir, nodeExe = process.execPath }) { this.audioDir = audioDir; this.outDir = outDir; this.nodeExe = nodeExe; this.busy = null; }
  manifest() {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(this.audioDir, 'manifest.json'), 'utf8'));
      const ok = p => typeof p === 'string' && fs.existsSync(p);
      const piper = m.piper && ok(m.piper.exe) ? { ...m.piper, voices: Object.fromEntries(Object.entries(m.piper.voices ?? {}).filter(([, f]) => ok(f))) } : null;
      return { stt: m.stt && ok(m.stt.exe) && ok(m.stt.model) ? m.stt : null, tts: m.tts && ok(m.tts.libDir) && typeof m.tts.modelId === 'string' ? m.tts : null,
        piper: piper && Object.keys(piper.voices).length ? piper : null };
    } catch { return null; }
  }
  status() {
    const m = this.manifest();
    return { listen: Boolean(m?.stt), speak: Boolean(m?.tts || m?.piper), languages: ['en'].filter(() => m?.tts).concat(Object.keys(m?.piper?.voices ?? {})), busy: this.busy, listenModel: m?.stt?.name ?? null, speakModel: m?.tts?.name ?? null,
      voices: m?.tts ? Object.entries(VOICES).map(([id, name]) => ({ id, name })) : [] };
  }
  speechPath(file) {
    if (!SPEECH_RE.test(file)) return null;
    const p = path.join(this.outDir, file);
    return fs.existsSync(p) ? p : null;
  }
  run(exe, args, { timeoutMs, input, env }) {
    return new Promise(resolve => {
      let tail = '';
      const child = spawn(exe, args, { windowsHide: true, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'], env: env ?? process.env });   // no shell
      const keep = d => { tail = (tail + d.toString('utf8')).slice(-3000); };
      child.stdout.on('data', keep); child.stderr.on('data', keep);
      const timer = setTimeout(() => child.kill(), timeoutMs);
      child.on('error', err => { clearTimeout(timer); resolve({ code: -1, tail: String(err.message) }); });
      child.on('close', code => { clearTimeout(timer); resolve({ code: code ?? -1, tail }); });
      if (input != null) { child.stdin.on('error', () => {}); child.stdin.end(input); }
    });
  }
  /** Turn a WAV recording (already saved at `wav`) into text. The recording is deleted afterwards. */
  async transcribe(wav, { language, translate } = {}) {
    try {
      const m = this.manifest();
      if (!m?.stt) throw new AudioError('audio_not_installed', 'Speech to text is not installed. Run: node tools\\audio-setup.mjs', 503);
      const head = Buffer.alloc(12);
      const fd = fs.openSync(wav, 'r'); try { fs.readSync(fd, head, 0, 12, 0); } finally { fs.closeSync(fd); }
      if (!isWav(head) || fs.statSync(wav).size < 2000) throw new AudioError('bad_audio', 'That is not a sound recording this PC can read.', 400);
      if (this.busy) throw new AudioError('audio_busy', 'Another recording is being written out. Wait for it to finish.', 409);
      const lang = /^[a-z]{2,3}$/.test(language ?? '') ? language : 'auto';
      const outBase = wav.replace(/\.wav$/, '');
      this.busy = 'listen';
      const started = Date.now();
      try {
        const threads = Math.max(2, Math.min(8, (await import('node:os')).cpus().length - 2));
        const r = await this.run(m.stt.exe, [...(Array.isArray(m.stt.prefixArgs) ? m.stt.prefixArgs : []), ...sttArgs(m, { wav, outBase, language: lang, translate: Boolean(translate), threads })], { timeoutMs: 90 * 60000 });
        const txt = outBase + '.txt';
        if (r.code !== 0 || !fs.existsSync(txt)) {
          const last = r.tail.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(-3).join(' | ').slice(-300);
          throw new AudioError('audio_failed', `The recording could not be written out (exit ${r.code}). Last lines: ${last || 'none'}`, 502);
        }
        const text = fs.readFileSync(txt, 'utf8').replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean).join('\n');
        try { fs.rmSync(txt, { force: true }); } catch { /* ignore */ }
        return { text, language: lang, translated: Boolean(translate), seconds: Math.round((Date.now() - started) / 100) / 10, model: m.stt.name ?? 'whisper' };
      } finally { this.busy = null; }
    } finally { try { fs.rmSync(wav, { force: true }); } catch { /* ignore */ } }
  }
  /** Hindi or Telugu, through the Piper engine: the text goes in on standard input, a WAV file comes out. */
  async speakIndian(m, lang, input) {
    const text = speakableLine(input?.text);
    if (!text) throw new AudioError('bad_text', 'There is nothing to read aloud.', 400);
    if (this.busy) throw new AudioError('audio_busy', 'Something is already being read or written out. Wait for it to finish.', 409);
    fs.mkdirSync(this.outDir, { recursive: true });
    const file = `${crypto.randomBytes(12).toString('hex')}.wav`, out = path.join(this.outDir, file);
    this.busy = 'speak';
    const started = Date.now();
    try {
      const r = await this.run(m.piper.exe, [...(Array.isArray(m.piper.prefixArgs) ? m.piper.prefixArgs : []), '--model', m.piper.voices[lang], '--output_file', out], { timeoutMs: 10 * 60000, input: text + '\n' });
      if (r.code !== 0 || !fs.existsSync(out) || fs.statSync(out).size < 1000) {
        try { fs.rmSync(out, { force: true }); } catch { /* ignore */ }
        throw new AudioError('audio_failed', `The text could not be read aloud (exit ${r.code}). Last lines: ${r.tail.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(-2).join(' | ').slice(-300) || 'none'}`, 502);
      }
      return { file, voice: lang === 'hi' ? 'Hindi' : 'Telugu', language: lang, chars: text.length, seconds: Math.round((Date.now() - started) / 100) / 10, model: 'piper-' + lang };
    } finally { this.busy = null; }
  }
  /** Read text aloud. Returns the name of a WAV file in the output folder. */
  async speak(input) {
    const m = this.manifest();
    const lang = scriptOf(input?.text);
    if (lang && m?.piper?.voices?.[lang]) return this.speakIndian(m, lang, input);
    if (!m?.tts) throw new AudioError('audio_not_installed', 'Reading aloud is not installed. Run: node tools\\audio-setup.mjs', 503);
    const text = speakable(input?.text);
    if (!text) throw new AudioError('bad_text', 'There is nothing to read aloud.', 400);
    if (this.busy) throw new AudioError('audio_busy', 'Something is already being read or written out. Wait for it to finish.', 409);
    const voice = Object.hasOwn(VOICES, input?.voice) ? input.voice : 'af_heart';
    fs.mkdirSync(this.outDir, { recursive: true });
    const file = `${crypto.randomBytes(12).toString('hex')}.wav`;
    const out = path.join(this.outDir, file);
    this.busy = 'speak';
    const started = Date.now();
    try {
      const env = { ...process.env, AIHUBPRO_TTS_LIB: m.tts.libDir, AIHUBPRO_TTS_MODEL: m.tts.modelId, AIHUBPRO_TTS_DTYPE: m.tts.dtype ?? 'q8', AIHUBPRO_TTS_CACHE: m.tts.cacheDir, AIHUBPRO_TTS_OFFLINE: '1' };
      const r = await this.run(this.nodeExe, [m.tts.worker ?? WORKER, out, voice], { timeoutMs: 15 * 60000, input: text, env });
      if (r.code !== 0 || !fs.existsSync(out) || fs.statSync(out).size < 1000) {
        try { fs.rmSync(out, { force: true }); } catch { /* ignore */ }
        const last = r.tail.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(-2).join(' | ').slice(-300);
        throw new AudioError('audio_failed', `The text could not be read aloud (exit ${r.code}). Last lines: ${last || 'none'}`, 502);
      }
      return { file, voice, chars: text.length, seconds: Math.round((Date.now() - started) / 100) / 10, model: m.tts.name ?? 'kokoro' };
    } finally { this.busy = null; }
  }
}
