// Night Shift: runs the queued jobs one after another, later, without the chat page open.
//  - A job marked "this PC" (and every job that reads the user's documents) is answered by the local model only.
//  - A job marked "team" is answered by several free cloud models from different providers and merged, with disagreements listed.
// Daily limits are respected: a model close to its recorded limit is skipped, and a model that reports its limit is left alone for the rest of the run.
// One account per provider, ordinary requests, one job at a time. Results are saved as Word and text files in the reports folder.
import fs from 'node:fs';
import path from 'node:path';
import { decide } from './policy.mjs';
import { pickCouncil, quotaCheck, runCouncil } from './council.mjs';
import { HONESTY, docsPrompt, researchPrompt } from './prompts.mjs';
import { makeDocx } from './docx.mjs';
import { jobSummary } from './jobs.mjs';

export const WINDOW_HOURS = 8;

/** True when `now` (local time) is inside the nightly window that starts at `hour` and lasts WINDOW_HOURS. */
export function inWindow(now, hour) {
  const h = now.getHours();
  const end = (hour + WINDOW_HOURS) % 24;
  return hour < end ? (h >= hour && h < end) : (h >= hour || h < end);
}

/** The calendar day a night belongs to: 1 a.m. still counts as the night that began the evening before. */
export function nightOf(now, hour) { return new Date(now.getTime() - hour * 3600 * 1000); }

/** The night a job queued now will run in: tonight's if the window is open, otherwise the next one to start. */
export function upcomingNight(now, hour) {
  if (inWindow(now, hour)) return nightOf(now, hour);
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour);
  if (now > start) start.setDate(start.getDate() + 1);
  return nightOf(start, hour);
}

const safeName = s => String(s).replace(/[^\p{L}\p{N} _-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 50) || 'job';
const stamp = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export class NightShift {
  /**
   * @param {object} d  jobs (JobStore), ask (model, messages) -> result, registry () -> registry, ledger, plan () -> council plan,
   *                    roles () -> role list, searchDocs (q) -> {results, calc} | {failed}, searchWeb (q) -> {results} | {failed},
   *                    reportsDir, now () -> Date, exhausted (Set shared with ask's onLimit), log (text)
   */
  constructor(d) { Object.assign(this, d); this.running = null; this.lastRun = null; }

  status() { return { running: this.running, lastRun: this.lastRun }; }

  localModel() {
    const reg = this.registry(), blocked = this.ledger.blocked(), now = this.now();
    const ok = reg.models.filter(m => m.upstream === 'ollama' && !m.vision && decide({ model: m.id, registry: reg, blocked, now }).allow);
    return (ok.find(m => m.default) ?? ok[0])?.id ?? null;
  }

  /** Called every minute by the core. Starts a run when the window is open and something is waiting. */
  tick() {
    const s = this.jobs.settings();
    if (!s.enabled || !inWindow(this.now(), s.hour)) return false;
    // Repeating jobs join the queue once per night, when the window opens.
    try { const n = this.jobs.queueDue(nightOf(this.now(), s.hour), this.now()); if (n) this.log?.(`Night Shift: ${n} repeating job(s) queued for tonight.`); } catch { /* tried again next minute */ }
    if (this.running) return false;
    if (!this.jobs.all().some(j => j.status === 'waiting')) return false;
    this.runAll('schedule').catch(err => this.log?.(`Night Shift stopped: ${err?.message ?? err}`));
    return true;
  }

  async runAll(reason = 'manual') {
    if (this.running) return { started: false, reason: 'already running' };
    this.exhausted.clear();
    this.running = { since: this.now().toISOString(), reason, job: null, done: 0 };
    const finished = [];
    try {
      for (;;) {
        // Re-read the list each time, so a job queued while the run is going is picked up too.
        const job = this.jobs.all().find(j => j.status === 'waiting' && !finished.includes(j.id));
        if (!job) break;
        this.running.job = job.id;
        const out = await this.runJob(job);
        finished.push(job.id);
        this.running.done = finished.length;
        this.log?.(`Night Shift: "${job.title.slice(0, 60)}" ${out.status}`);
      }
      this.writeSummary(finished);
    } finally {
      this.lastRun = { finishedAt: this.now().toISOString(), jobs: finished.length, reason };
      this.running = null;
    }
    return { started: true, jobs: finished.length };
  }

  async runJob(job) {
    const startedAt = this.now().toISOString();
    this.jobs.save({ ...job, status: 'running', startedAt, note: undefined });
    let result;
    try {
      result = job.where === 'pc' ? await this.runLocal(job) : await this.runTeam(job);
    } catch (err) {
      result = { failed: `Unexpected problem: ${err?.message ?? err}` };
    }
    const finishedAt = this.now().toISOString();
    if (result.failed) return this.jobs.save({ ...job, status: 'failed', startedAt, finishedAt, note: result.failed });
    const done = { ...job, status: 'done', startedAt, finishedAt, answer: result.answer, models: result.models, note: result.note ?? undefined,
      parts: result.parts, sources: result.sources, docs: result.docs, disagreed: result.disagreed === true };
    try {
      const dir = path.join(this.reportsDir, 'nightshift');
      fs.mkdirSync(dir, { recursive: true });
      const base = `${stamp(this.now())} ${safeName(job.title)} ${job.id.slice(0, 6)}`;
      const header = `# ${job.title}\n\n**Asked:** ${job.prompt.replace(/\s+/g, ' ').slice(0, 600)}\n\n**Answered by:** ${result.models.join(', ')}${job.where === 'pc' ? ' (on this PC only)' : ''}\n\n`
        + (result.note ? `**Note:** ${result.note}\n\n` : '');
      const footer = (result.sources?.length ? '\n\n## Sources (web search)\n\n' + result.sources.map(s => `${s.n}. ${s.title} (${s.url})`).join('\n') : '')
        + (result.docs?.length ? '\n\n## From your documents\n\n' + result.docs.map(s => `${s.n}. ${s.file} (${s.where})`).join('\n') : '');
      fs.writeFileSync(path.join(dir, `${base}.docx`), makeDocx(header + result.answer + footer));
      done.wordFile = `${base}.docx`;
    } catch (err) {
      done.note = [done.note, `The Word file could not be written (${err?.code ?? err?.message}); the answer is still shown on the Night Shift page.`].filter(Boolean).join(' ');
    }
    return this.jobs.save(done);
  }

  rolePrompt(job) { return job.role ? (this.roles().find(r => r.id === job.role)?.prompt ?? '') : ''; }

  // This PC only. The question, and any text from the user's documents, goes to the local model and nowhere else.
  async runLocal(job) {
    const model = this.localModel();
    if (!model) return { failed: 'There is no approved model on this PC to run this job.' };
    let system = null, docs = null;
    if (job.files) {
      const found = await this.searchDocs(job.prompt.slice(0, 1000));
      if (found.failed) return { failed: found.failed };
      if (!found.results.length) return { failed: 'Nothing in your indexed documents matched this job. Use the exact names, numbers or words that appear in the files.' };
      system = docsPrompt(found.results, found.calc);
      docs = found.results.map(r => ({ n: r.n, file: r.file, where: r.where }));
    }
    const messages = [{ role: 'system', content: [HONESTY, this.rolePrompt(job), system].filter(Boolean).join('\n\n') }, { role: 'user', content: job.prompt }];
    const out = await this.ask(model, messages);
    if (!out.ok) return { failed: `${model} did not answer: ${out.message}` };
    return { answer: out.text, models: [model], docs };
  }

  // Several free cloud models, merged. Falls back to one cloud model, then to this PC, as limits run out.
  async runTeam(job) {
    let system = null, sources = null, note = null;
    if (job.research) {
      const found = await this.searchWeb(job.prompt.slice(0, 400));
      if (found.failed) note = `Web search did not run (${found.failed}), so this was answered without it.`;
      else if (found.results.length) { sources = found.results.map(r => ({ n: r.n, title: r.title, url: r.url })); system = researchPrompt(found.results); }
    }
    const messages = [{ role: 'system', content: [HONESTY, this.rolePrompt(job), system].filter(Boolean).join('\n\n') }, { role: 'user', content: job.prompt }];
    const reg = this.registry(), now = this.now();
    const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const pick = () => pickCouncil({ plan: this.plan(), registry: reg, blocked: this.ledger.blocked(), now,
      skip: quotaCheck({ registry: reg, today: this.ledger.since(midnight), exhausted: this.exhausted }) });
    const panel = pick();
    if (panel.members.length >= 2) {
      const c = await runCouncil({ ask: this.ask, registry: reg, members: panel.members, judge: panel.judge, messages });
      if (c.ok) {
        return { answer: c.answer, models: c.parts.filter(p => p.ok).map(p => p.model).concat(c.merged ? [`merged by ${c.judge}`] : []),
          note: [note, c.note].filter(Boolean).join(' ') || null, sources, disagreed: c.disagreed,
          parts: c.parts.map(p => ({ label: p.label, model: p.model, ok: p.ok, text: p.ok ? p.text.slice(0, 20000) : undefined, message: p.message })) };
      }
      note = [note, 'The cloud panel did not answer.'].filter(Boolean).join(' ');
    }
    const single = pick().single;
    if (single) {
      const out = await this.ask(single, messages);
      if (out.ok) return { answer: out.text, models: [single], sources, note: [note, 'Fewer than two cloud models were available, so one model answered and nothing was compared.'].filter(Boolean).join(' ') };
    }
    const local = this.localModel();
    if (!local) return { failed: 'No cloud model was available within its daily limit, and there is no approved model on this PC.' };
    const out = await this.ask(local, messages);
    if (!out.ok) return { failed: `No cloud model was available, and ${local} did not answer: ${out.message}` };
    return { answer: out.text, models: [local], sources, note: [note, 'The free cloud limits were used up, so the model on this PC answered instead.'].filter(Boolean).join(' ') };
  }

  writeSummary(ids) {
    if (!ids.length) return;
    try {
      const dir = path.join(this.reportsDir, 'nightshift');
      fs.mkdirSync(dir, { recursive: true });
      const rows = ids.map(id => this.jobs.get(id)).filter(Boolean);
      const lines = [`# Night Shift summary, ${stamp(this.now())}`, '', `${rows.filter(j => j.status === 'done').length} of ${rows.length} jobs finished.`, '',
        '| Job | Result | Answered by | File |', '|---|---|---|---|',
        ...rows.map(j => `| ${j.title.replace(/\|/g, '/')} | ${j.status === 'done' ? (j.disagreed ? 'Done, models disagreed on some points' : 'Done') : 'Failed: ' + String(j.note ?? '').replace(/\|/g, '/').slice(0, 160)} | ${(j.models ?? []).join(', ') || '-'} | ${j.wordFile ?? '-'} |`)];
      fs.writeFileSync(path.join(dir, `${stamp(this.now())} summary.md`), lines.join('\n') + '\n');
    } catch { /* the jobs themselves are already saved */ }
  }

  list() { return this.jobs.all().map(jobSummary).reverse(); }
}
