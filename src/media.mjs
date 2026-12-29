// Local image and video generation on this PC, through the stable-diffusion.cpp engine installed by
// tools/media-setup.mjs. Nothing is sent anywhere: the engine, the models and the results are all local.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export class MediaError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}

export const IMAGE_SIZES = { square: [1024, 1024], wide: [1280, 720], tall: [720, 1280] };
export const VIDEO_SIZES = { small: { w: 480, h: 272, frames: 17 }, standard: { w: 832, h: 480, frames: 33 },
  hq: { w: 1280, h: 704, frames: 49, fps: 24, model: 'videohq' },     // the larger Wan 2.2 model, if installed
  max: { w: 832, h: 480, frames: 33, model: 'videomax' } };           // the largest Wan 2.2 model (two files), if installed: very slow
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
/** Accept only a real PNG or JPEG. Returns its extension, or null. */
export function photoType(buf) {
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  return null;
}
/** Width and height of a PNG or JPEG, or null. */
export function photoSize(buf) {
  if (photoType(buf) === 'png' && buf.length >= 24) return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  if (photoType(buf) === 'jpg') {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i += 1; continue; }
      const marker = buf[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01 || marker === 0xff) { i += 2; continue; }
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}
/** Output size for an edited photo: same shape as the original, about one megapixel, sides in steps of 16. */
export function editSize(size) {
  if (!size || !(size.w > 0) || !(size.h > 0)) return [1024, 1024];
  const ratio = Math.min(3, Math.max(1 / 3, size.w / size.h));
  const h = Math.sqrt(1024 * 1024 / ratio), w = h * ratio;
  const snap = v => Math.max(256, Math.min(1792, Math.round(v / 16) * 16));
  return [snap(w), snap(h)];
}
// The negative prompt the Wan models were trained with (from the engine's own guide).
const WAN_NEGATIVE = '色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部， 畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，杂乱的背景，三条腿，背景人很多，倒着走';
const FILE_RE = /^[a-f0-9]{24}\.(png|webm)$/;
const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** Build the engine's argument list. Exported so tests can check exactly what would be run. */
export function engineArgs(kind, m, { prompt, out, seed, width, height, frames, lowMemory, init, strength, fps, videoKey = 'video', edit = false }) {
  if (kind === 'image' && edit) {
    // True photo editing: the photo is given as a reference and the text says what to change.
    const e = ['--diffusion-model', m.edit.diffusion, '--vae', m.edit.vae, '--llm', m.edit.llm, '-r', init, '-p', prompt,
      '--cfg-scale', '1.0', '--steps', '4', '-W', String(width), '-H', String(height), '--seed', String(seed), '-o', out];
    if (lowMemory) e.push('--offload-to-cpu', '--vae-tiling');
    return e;
  }
  if (kind === 'video' && videoKey === 'videomax') {
    const v = m.videomax;
    const x = ['-M', 'vid_gen', '--diffusion-model', v.diffusion, '--high-noise-diffusion-model', v.highNoise, '--vae', v.vae, '--t5xxl', v.t5xxl, '-p', prompt, '-n', WAN_NEGATIVE,
      '--cfg-scale', '3.5', '--sampling-method', 'euler', '--steps', '10', '--high-noise-cfg-scale', '3.5', '--high-noise-sampling-method', 'euler', '--high-noise-steps', '8',
      '--flow-shift', '3.0', '-W', String(width), '-H', String(height), '--video-frames', String(frames), '--fps', String(fps ?? 16), '--seed', String(seed), '-o', out];
    if (lowMemory) x.push('--offload-to-cpu', '--vae-tiling');
    return x;
  }
  const a = kind === 'image'
    ? ['--diffusion-model', m.image.diffusion, '--vae', m.image.vae, '--llm', m.image.llm, '-p', prompt,
       '--cfg-scale', '1.0', '--steps', '8', '-W', String(width), '-H', String(height)]
    : ['-M', 'vid_gen', '--diffusion-model', m[videoKey].diffusion, '--vae', m[videoKey].vae, '--t5xxl', m[videoKey].t5xxl, '-p', prompt, '-n', WAN_NEGATIVE,
       '--cfg-scale', '6.0', '--sampling-method', 'euler', '--flow-shift', '3.0', '-W', String(width), '-H', String(height),
       '--video-frames', String(frames), '--fps', String(fps ?? 16)];
  if (kind === 'image' && init) a.push('-i', init, '--strength', String(strength));   // change an existing photo instead of starting from nothing
  a.push('--seed', String(seed), '-o', out);
  if (lowMemory) a.push('--offload-to-cpu', '--vae-tiling');
  return a;
}

export class Media {
  /** @param {{mediaDir: string, outDir: string, ollamaUrl?: string, fetchImpl?: typeof fetch}} o */
  constructor({ mediaDir, outDir, ollamaUrl, fetchImpl = fetch }) {
    this.mediaDir = mediaDir; this.outDir = outDir; this.ollamaUrl = ollamaUrl; this.fetchImpl = fetchImpl; this.busy = null;
  }
  manifest() {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(this.mediaDir, 'manifest.json'), 'utf8'));
      const ok = p => typeof p === 'string' && fs.existsSync(p);
      if (!ok(m?.engine?.exe)) return null;
      return { engine: m.engine, image: m.image && ['diffusion', 'vae', 'llm'].every(k => ok(m.image[k])) ? m.image : null,
        video: m.video && ['diffusion', 'vae', 't5xxl'].every(k => ok(m.video[k])) ? m.video : null,
        videohq: m.videohq && ['diffusion', 'vae', 't5xxl'].every(k => ok(m.videohq[k])) ? m.videohq : null,
        videomax: m.videomax && ['diffusion', 'highNoise', 'vae', 't5xxl'].every(k => ok(m.videomax[k])) ? m.videomax : null,
        edit: m.edit && ['diffusion', 'vae', 'llm'].every(k => ok(m.edit[k])) ? m.edit : null };
    } catch { return null; }
  }
  status() {
    const m = this.manifest();
    return { image: Boolean(m?.image), video: Boolean(m?.video), videoHq: Boolean(m?.videohq), videoMax: Boolean(m?.videomax), imageEdit: Boolean(m?.edit), busy: this.busy, imageModel: m?.image?.name ?? null, videoModel: m?.video?.name ?? null };
  }
  /** Path of a finished result, or null. Only names this module created are accepted. */
  resultPath(file) {
    if (!FILE_RE.test(file)) return null;
    const p = path.join(this.outDir, file);
    return fs.existsSync(p) ? p : null;
  }
  // Free the graphics card: ask Ollama to unload whatever chat model it is holding. Best effort.
  async unloadChatModels() {
    if (!this.ollamaUrl) return;
    try {
      const ps = await (await this.fetchImpl(`${this.ollamaUrl}/api/ps`, { signal: AbortSignal.timeout(3000) })).json();
      for (const m of ps?.models ?? []) {
        await this.fetchImpl(`${this.ollamaUrl}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: m.name ?? m.model, keep_alive: 0 }), signal: AbortSignal.timeout(8000) }).catch(() => {});
      }
    } catch { /* Ollama not running: nothing to unload */ }
  }
  run(exe, args, timeoutMs) {
    return new Promise(resolve => {
      let tail = '';
      const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });   // no shell: the prompt is one plain argument
      const keep = d => { tail = (tail + d.toString('utf8')).slice(-4000); };
      child.stdout.on('data', keep); child.stderr.on('data', keep);
      const timer = setTimeout(() => { child.kill(); }, timeoutMs);
      child.on('error', err => { clearTimeout(timer); resolve({ code: -1, tail: String(err.message) }); });
      child.on('close', code => { clearTimeout(timer); resolve({ code: code ?? -1, tail }); });
    });
  }
  async generate(kind, input) {
    const m = this.manifest();
    if (!m || !m[kind]) throw new MediaError('media_not_installed', `${kind === 'image' ? 'Image' : 'Video'} generation is not installed. Run: node tools\\media-setup.mjs`, 503);
    const prompt = clip(input?.prompt, 1500);
    if (!prompt) throw new MediaError('bad_prompt', 'Describe what you want to see.', 400);
    if (this.busy) throw new MediaError('media_busy', `The graphics card is already making ${this.busy === 'image' ? 'an image' : 'a video'}. Wait for it to finish.`, 409);
    let width, height, frames, fps, videoKey = 'video', init = null, strength = null, edit = false;
    if (kind === 'image') { [width, height] = IMAGE_SIZES[input?.size] ?? IMAGE_SIZES.square; }
    else {
      const v = VIDEO_SIZES[input?.size] ?? VIDEO_SIZES.small; width = v.w; height = v.h; frames = v.frames; fps = v.fps; videoKey = v.model ?? 'video';
      if (!m[videoKey]) throw new MediaError('media_not_installed', `That video model is not installed. Run: node tools\\media-setup.mjs ${videoKey === 'videomax' ? '--video-max' : '--video-hq'}`, 503);
    }
    fs.mkdirSync(this.outDir, { recursive: true });
    if (kind === 'image' && typeof input?.photo === 'string' && input.photo) {
      const buf = Buffer.from(input.photo.replace(/^data:[^,]*,/, ''), 'base64');
      const type = photoType(buf);
      if (!type) throw new MediaError('bad_photo', 'The attached file is not a PNG or JPEG picture.', 400);
      if (buf.length > MAX_PHOTO_BYTES) throw new MediaError('bad_photo', 'The attached picture is larger than 8 MB.', 400);
      init = path.join(this.outDir, `in-${crypto.randomBytes(8).toString('hex')}.${type}`);
      fs.writeFileSync(init, buf);
      const st = Number(input?.strength);
      strength = st >= 0.2 && st <= 0.95 ? Math.round(st * 100) / 100 : 0.6;
      // With the editing model installed, an attached photo is edited (subject kept) instead of restyled.
      if (m.edit && input?.restyle !== true) { edit = true; strength = null; [width, height] = editSize(photoSize(buf)); }
    }
    const seed = Number.isInteger(input?.seed) && input.seed >= 0 ? input.seed : crypto.randomInt(0, 2 ** 31 - 1);
    const file = `${crypto.randomBytes(12).toString('hex')}.${kind === 'image' ? 'png' : 'webm'}`;
    const out = path.join(this.outDir, file);
    const pre = Array.isArray(m.engine.prefixArgs) ? m.engine.prefixArgs : [];
    const timeoutMs = kind === 'image' ? 15 * 60000 : videoKey === 'videomax' ? 240 * 60000 : 90 * 60000;
    this.busy = kind;
    const started = Date.now();
    try {
      await this.unloadChatModels();
      let lowMemory = false;
      let r = await this.run(m.engine.exe, [...pre, ...engineArgs(kind, m, { prompt, out, seed, width, height, frames, lowMemory, init, strength, fps, videoKey, edit })], timeoutMs);
      if (r.code !== 0 || !fs.existsSync(out) || fs.statSync(out).size < 100) {
        // One retry in low-memory mode: slower, but survives a card that ran out of memory.
        lowMemory = true;
        try { fs.rmSync(out, { force: true }); } catch { /* ignore */ }
        r = await this.run(m.engine.exe, [...pre, ...engineArgs(kind, m, { prompt, out, seed, width, height, frames, lowMemory, init, strength, fps, videoKey, edit })], timeoutMs);
      }
      if (r.code !== 0 || !fs.existsSync(out) || fs.statSync(out).size < 100) {
        try { fs.rmSync(out, { force: true }); } catch { /* ignore */ }
        const last = r.tail.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(-3).join(' | ').slice(-400);
        throw new MediaError('media_failed', `The engine could not make the ${kind} (exit ${r.code}). Last lines: ${last || 'none'}`, 502);
      }
      return { file, kind, prompt, seed, width, height, frames: frames ?? null, lowMemory, fromPhoto: Boolean(init), edited: edit, strength, seconds: Math.round((Date.now() - started) / 100) / 10, model: (kind === 'video' ? m[videoKey] : edit ? m.edit : m.image).name ?? kind };
    } finally { this.busy = null; if (init) { try { fs.rmSync(init, { force: true }); } catch { /* ignore */ } } }
  }
}
