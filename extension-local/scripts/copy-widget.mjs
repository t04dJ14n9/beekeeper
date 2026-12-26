import { execSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
// The extension replaces a widget with a lower version than its own, so they must agree.
const versionIn = (file, pattern) => readFileSync(new URL(`../${file}`, root), 'utf8').match(pattern)[1];
const versions = ['extension-local', 'extension-host'].map((folder) => versionIn(`${folder}/package.json`, /"version": "(.*)"/));
versions.push(versionIn('widget/src-tauri/Cargo.toml', /^version = "(.*)"/m));
if (new Set(versions).size > 1) throw new Error(`the extension, its host half and the widget have different versions: ${versions}`);

rmSync(new URL('bin/', root), { recursive: true, force: true });
mkdirSync(new URL('bin/', root), { recursive: true });
const copy = (from) => copyFileSync(new URL(`../${from}`, root), new URL(`bin/${from.split('/').at(-1)}`, root));
// macOS lets only an app bundle send notifications.
if (process.platform === 'darwin') cpSync(new URL('../widget/src-tauri/target/release/bundle/macos/Beekeeper.app', root), new URL('bin/Beekeeper.app', root), { recursive: true });
else copy('widget/src-tauri/target/release/agent-notifier-widget.exe');
// The host half, once as files for local windows and once as a package for remote hosts.
for (const name of ['core.js', 'extension.js', 'hook.js', 'install.js', 'standalone.js']) copy(`extension-host/out/${name}`);
execSync(`npx --yes @vscode/vsce package -o "${fileURLToPath(new URL('bin/beekeeper-host.vsix', root))}"`, { cwd: new URL('../extension-host/', root), stdio: 'inherit' });
// The widget runs only on the kind of computer it was built on.
execSync(`npx --yes @vscode/vsce package --target ${process.platform}-${process.arch}`, { cwd: root, stdio: 'inherit' });
