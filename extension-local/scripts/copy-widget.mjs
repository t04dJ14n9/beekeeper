import { execSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
mkdirSync(new URL('bin/', root), { recursive: true });
const copy = (from) => copyFileSync(new URL(`../${from}`, root), new URL(`bin/${from.split('/').at(-1)}`, root));
copy(`widget/src-tauri/target/release/agent-notifier-widget${process.platform === 'win32' ? '.exe' : ''}`);
// The host half, once as files for local windows and once as a package for remote hosts.
for (const name of ['core.js', 'extension.js', 'hook.js', 'install.js', 'standalone.js']) copy(`extension-host/out/${name}`);
execSync(`npx --yes @vscode/vsce package -o "${fileURLToPath(new URL('bin/beekeeper-host.vsix', root))}"`, { cwd: new URL('../extension-host/', root), stdio: 'inherit' });
// The widget runs only on the kind of computer it was built on.
execSync(`npx --yes @vscode/vsce package --target ${process.platform}-${process.arch}`, { cwd: root, stdio: 'inherit' });
