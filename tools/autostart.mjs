// Start AIHubPro when you sign in to Windows, or stop doing so.
//   node tools/autostart.mjs on       add it to your own Startup folder
//   node tools/autostart.mjs off      remove it
//   node tools/autostart.mjs          show whether it is on
// It writes (or deletes) one small file, AIHubPro.cmd, in your personal Startup folder. Nothing else
// in Windows is changed, no administrator rights are needed, and other users are not affected.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appData = process.env.APPDATA;
if (process.platform !== 'win32' || !appData) { console.log('This tool is for Windows.'); process.exit(1); }
const startup = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
const file = path.join(startup, 'AIHubPro.cmd');
const want = process.argv[2];
if (want === 'on') {
  if (!fs.existsSync(startup)) { console.log(`Startup folder not found: ${startup}`); process.exit(1); }
  // Started minimised, a little after sign-in, so it does not fight other start-up programs.
  fs.writeFileSync(file, `@echo off\r\nrem Created by AIHubPro tools\\autostart.mjs. Delete this file to stop AIHubPro starting with Windows.\r\ntimeout /t 20 /nobreak >nul\r\nstart "" /min node "${path.join(here, 'start-all.mjs')}"\r\n`);
  console.log(`On. AIHubPro will start about 20 seconds after you sign in.\nFile written: ${file}\nTo turn it off: node tools\\autostart.mjs off`);
} else if (want === 'off') {
  if (fs.existsSync(file)) { fs.rmSync(file); console.log(`Off. Removed ${file}`); } else console.log('It was already off.');
} else {
  console.log(fs.existsSync(file) ? `On (${file}).` : 'Off.');
  console.log('Use: node tools\\autostart.mjs on   or   node tools\\autostart.mjs off');
}
