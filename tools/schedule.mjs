// Have Windows write the figures report every day at a set time, or stop doing so.
//   node tools/schedule.mjs on 19:00     run tools\report.mjs daily at 19:00
//   node tools/schedule.mjs off          remove the daily run
//   node tools/schedule.mjs              show whether it is on
// It adds (or removes) one task in Windows Task Scheduler, under your own user, named
// "AIHubPro daily report". No administrator rights are needed. The PC must be on at that time.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TASK = 'AIHubPro daily report';
const here = path.dirname(fileURLToPath(import.meta.url));
if (process.platform !== 'win32') { console.log('This tool is for Windows.'); process.exit(1); }
const run = a => spawnSync('schtasks', a, { encoding: 'utf8' });
const [want, time] = process.argv.slice(2);
if (want === 'on') {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time ?? '')) { console.log('Give the time as HH:MM in 24-hour form, for example:  node tools\\schedule.mjs on 19:00'); process.exit(1); }
  // A small launcher without spaces in its path, so Task Scheduler needs no quoting.
  const cmd = path.join(here, 'run-report.cmd');
  fs.writeFileSync(cmd, `@echo off\r\nrem Created by AIHubPro tools\\schedule.mjs.\r\n"${process.execPath}" "${path.join(here, 'report.mjs')}" >> "${path.join(here, '..', '..', 'reports', 'schedule.log')}" 2>&1\r\n`);
  fs.mkdirSync(path.join(here, '..', '..', 'reports'), { recursive: true });
  const r = run(['/Create', '/TN', TASK, '/TR', cmd, '/SC', 'DAILY', '/ST', time, '/F']);
  if (r.status !== 0) { console.log(`Windows refused to create the task: ${(r.stderr || r.stdout || '').trim().slice(0, 300)}`); process.exit(1); }
  console.log(`On. Windows will write the figures report every day at ${time} into D:\\setup\\aihubpro\\reports.\nTo stop it: node tools\\schedule.mjs off`);
} else if (want === 'off') {
  const r = run(['/Delete', '/TN', TASK, '/F']);
  console.log(r.status === 0 ? 'Off. The daily run was removed.' : 'It was already off.');
} else {
  const r = run(['/Query', '/TN', TASK, '/FO', 'LIST']);
  console.log(r.status === 0 ? `On.\n${r.stdout.split(/\r?\n/).filter(l => /Next Run Time|Status|Task To Run/i.test(l)).join('\n')}` : 'Off.');
  console.log('Use: node tools\\schedule.mjs on 19:00   or   node tools\\schedule.mjs off');
}
