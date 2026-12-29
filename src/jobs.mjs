// Night Shift job list: work the user queues during the day for the core to do later. One JSON file per job in data\core\jobs.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const MAX_PROMPT = 12000;
export const MAX_WAITING = 40;
export const MAX_ROUTINES = 20;
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const ID = /^[a-z0-9]{16}$/;
const STATES = new Set(['waiting', 'running', 'done', 'failed']);

export class JobError extends Error {
  constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; }
}

export class JobStore {
  constructor(dir) { this.dir = dir; this.settingsFile = path.join(dir, 'settings.json'); this.routinesFile = path.join(dir, 'routines.json'); }
  static validId(id) { return ID.test(String(id)); }
  file(id) { return path.join(this.dir, `${id}.json`); }

  settings() {
    let s = {};
    try { s = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8')); } catch { /* defaults */ }
    const hour = Number.isInteger(s.hour) && s.hour >= 0 && s.hour <= 23 ? s.hour : 23;
    return { enabled: s.enabled !== false, hour };
  }
  saveSettings(input) {
    const cur = this.settings();
    const hour = Number(input?.hour);
    const next = { enabled: typeof input?.enabled === 'boolean' ? input.enabled : cur.enabled, hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : cur.hour };
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.settingsFile, JSON.stringify(next, null, 2));
    return next;
  }

  all() {
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return []; }
    const out = [];
    for (const n of names) {
      if (!n.endsWith('.json') || !ID.test(n.slice(0, -5))) continue;   // settings.json and routines.json are not jobs
      try { const j = JSON.parse(fs.readFileSync(path.join(this.dir, n), 'utf8')); if (j && j.id === n.slice(0, -5) && STATES.has(j.status)) out.push(j); } catch { /* skip a damaged file */ }
    }
    return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || (a.n ?? 0) - (b.n ?? 0));
  }
  get(id) {
    if (!JobStore.validId(id)) return null;
    try { const j = JSON.parse(fs.readFileSync(this.file(id), 'utf8')); return j && j.id === id ? j : null; } catch { return null; }
  }
  save(job) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file(job.id)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(job, null, 2));
    fs.renameSync(tmp, this.file(job.id));
    return job;
  }

  /** Queue a job. `where` is 'pc' (this PC only) or 'team' (several free cloud models, merged). */
  add(input, now = new Date()) {
    const prompt = String(input?.prompt ?? '').trim();
    if (!prompt) throw new JobError('bad_job', 'The job is empty. Type what you want done.');
    if (prompt.length > MAX_PROMPT) throw new JobError('bad_job', `That is too long for one job (${prompt.length.toLocaleString()} characters; the limit is ${MAX_PROMPT.toLocaleString()}). Split it into smaller jobs.`);
    const existing = this.all();
    if (existing.filter(j => j.status === 'waiting').length >= MAX_WAITING) throw new JobError('queue_full', `There are already ${MAX_WAITING} jobs waiting. Let them run, or remove some first.`, 409);
    const files = input?.files === true;
    // Anything that reads the user's own documents stays on this PC, whatever was asked for.
    const where = files || input?.where === 'pc' ? 'pc' : 'team';
    const job = {
      id: crypto.randomBytes(8).toString('hex'), createdAt: now.toISOString(), n: existing.reduce((m, j) => Math.max(m, j.n ?? 0), 0) + 1, status: 'waiting',
      title: prompt.replace(/\s+/g, ' ').slice(0, 90), prompt, where, files,
      research: !files && input?.research === true,
      role: /^[a-z0-9-]{1,40}$/.test(String(input?.role ?? '')) ? String(input.role) : null,
    };
    return this.save(job);
  }
  remove(id) {
    const j = this.get(id);
    if (!j) throw new JobError('no_such_job', 'That job no longer exists.', 404);
    if (j.status === 'running') throw new JobError('job_running', 'That job is running right now. Wait for it to finish.', 409);
    fs.rmSync(this.file(id), { force: true });
    return j;
  }
  // ---- Repeating jobs: queued again by themselves every night, or one night a week ----
  routines() {
    try {
      const list = JSON.parse(fs.readFileSync(this.routinesFile, 'utf8'));
      return Array.isArray(list) ? list.filter(r => r && ID.test(r.id ?? '') && typeof r.prompt === 'string' && (r.every === 'night' || r.every === 'week')) : [];
    } catch { return []; }
  }
  saveRoutines(list) { fs.mkdirSync(this.dir, { recursive: true }); fs.writeFileSync(this.routinesFile, JSON.stringify(list, null, 2)); }
  /** Make an existing job repeat. `every` is 'night' or 'week'; a weekly job repeats on the weekday of `nightOf`. */
  addRoutine(job, every, nightOf) {
    if (every !== 'night' && every !== 'week') throw new JobError('bad_repeat', 'A job can repeat every night or once a week.');
    const list = this.routines();
    if (list.length >= MAX_ROUTINES) throw new JobError('too_many_repeats', `There are already ${MAX_ROUTINES} repeating jobs. Remove one first.`, 409);
    if (list.some(r => r.prompt === job.prompt && r.every === every && r.where === job.where)) throw new JobError('already_repeats', 'That job already repeats.', 409);
    const r = { id: crypto.randomBytes(8).toString('hex'), every, weekday: every === 'week' ? nightOf.getDay() : null, title: job.title, prompt: job.prompt,
      where: job.where, files: job.files === true, research: job.research === true, role: job.role ?? null, lastQueued: null };
    this.saveRoutines([...list, r]);
    return r;
  }
  removeRoutine(id) {
    const list = this.routines();
    if (!list.some(r => r.id === id)) throw new JobError('no_such_repeat', 'That repeating job no longer exists.', 404);
    this.saveRoutines(list.filter(r => r.id !== id));
  }
  /** Queue every repeating job that is due for the night `nightOf` and has not been queued for it yet. Returns how many. */
  queueDue(nightOf, now = new Date()) {
    const key = `${nightOf.getFullYear()}-${String(nightOf.getMonth() + 1).padStart(2, '0')}-${String(nightOf.getDate()).padStart(2, '0')}`;
    const list = this.routines();
    let queued = 0;
    for (const r of list) {
      if (r.lastQueued === key || (r.every === 'week' && r.weekday !== nightOf.getDay())) continue;
      try { this.add({ prompt: r.prompt, where: r.where, files: r.files, research: r.research, role: r.role }, now); queued += 1; } catch { continue; }   // queue full: try again tomorrow
      r.lastQueued = key;
    }
    if (queued) this.saveRoutines(list);
    return queued;
  }

  /** A job left "running" by a crash or a closed window goes back to waiting. */
  recover() {
    for (const j of this.all()) if (j.status === 'running') this.save({ ...j, status: 'waiting', startedAt: undefined, note: 'Interrupted last time (the core was closed while it ran); queued again.' });
  }
}

/** The short view sent to the chat page's list. */
export const jobSummary = j => ({ id: j.id, title: j.title, status: j.status, where: j.where, files: j.files, research: j.research, createdAt: j.createdAt,
  startedAt: j.startedAt ?? null, finishedAt: j.finishedAt ?? null, note: j.note ?? null, models: j.models ?? null, hasWord: Boolean(j.wordFile), disagreed: j.disagreed === true });

export const routineSummary = r => ({ id: r.id, title: r.title, when: r.every === 'night' ? 'Every night' : `Every ${DAYS[r.weekday] ?? 'week'} night`, where: r.where, files: r.files, research: r.research, lastQueued: r.lastQueued });
