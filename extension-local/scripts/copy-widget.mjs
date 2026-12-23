import { copyFileSync, mkdirSync } from 'node:fs';

const root = new URL('../', import.meta.url);
mkdirSync(new URL('bin/', root), { recursive: true });
const copy = (from) => copyFileSync(new URL(`../${from}`, root), new URL(`bin/${from.split('/').at(-1)}`, root));
copy('widget/src-tauri/target/release/agent-notifier-widget.exe');
for (const name of ['core.js', 'standalone.js', 'focus.ps1']) copy(`extension-host/${name}`);
