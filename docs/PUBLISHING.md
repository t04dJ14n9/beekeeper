# Publish to the VS Code Marketplace

Checked against the [publishing guide](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) on 2026-12-23.

Only `beekeeper` is published. Its package contains the host extension, so give both the same version, and the widget too: packaging stops if `extension-local/package.json`, `extension-host/package.json` and `widget/src-tauri/Cargo.toml` differ. Attach `agent-notifier-widget.exe`, renamed to `Beekeeper.exe`, to a GitHub release.

The compiler records the path of your home folder, and so your user name, in the widget. Remove it when packaging a release, in `extension-local/` (PowerShell):

```powershell
$env:RUSTFLAGS = "--remap-path-prefix=$HOME=~"; npm run package
```

On a Mac:

```sh
RUSTFLAGS="--remap-path-prefix=$HOME=~" npm run package
```

## Upload by hand

1. Run `npm test`, then `npm run package` in `extension-local/` as above. It builds the widget and packages the host extension too. The **Build** workflow on GitHub does the same for both systems and keeps the packages as artifacts.
2. Open the [publisher page](https://marketplace.visualstudio.com/manage) and upload the `.vsix` file.

This needs no token. The package holds the widget for the computer it was built on, `win32-x64` or `darwin-arm64`. Build it on both, and upload both files with the same version.

## Upload from the command line

`npx @vscode/vsce publish --packagePath <file>` works after `vsce login <publisher>`. It needs an Azure DevOps token with the scope **Marketplace (Manage)**. Global tokens are retired on 2027-01-27, so prefer the next option.

## Upload from GitHub Actions

Trusted publishing needs no stored token. Add a policy on the publisher's **Trusted Publishing** tab, give the job `id-token: write`, and run `npx @vscode/vsce publish --oidc`. It needs vsce 4 and Node.js 22 or later. The widget must be built on a Windows runner and on a Mac runner.

## Versions

Use plain `major.minor.patch`. The guide suggests even minor numbers for releases and odd ones for pre-releases. A version number can never be reused.
