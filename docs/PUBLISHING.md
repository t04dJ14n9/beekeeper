# Publish to the VS Code Marketplace

Checked against the [publishing guide](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) on 2026-12-23.

## Before the first release

- **Choose a licence.** Add `LICENSE` at the root and in both extension folders, set `license` in both `package.json` files, and drop `--skip-license` from their `package` scripts.
- **Choose a display name.** It must be unique, and "Agent Notifier" is taken by another extension.
- **Give each extension a README.** The Marketplace shows it as the extension's page. Image links must be `https`, and SVG images are refused.
- **Decide how users get both extensions.** An `extensionPack` that lists both should install each on its own side of a Remote-SSH connection. Test this with a pre-release: it cannot be tried with unpublished packages.

## Upload by hand

1. Run `npm run package` in `extension-local/` and in `extension-host/`.
2. Open the [publisher page](https://marketplace.visualstudio.com/manage) and upload both `.vsix` files.

This needs no token. The local package is built for `win32-x64` only.

## Upload from the command line

`npx @vscode/vsce publish --packagePath <file>` works after `vsce login <publisher>`. It needs an Azure DevOps token with the scope **Marketplace (Manage)**. Global tokens are retired on 2027-01-27, so prefer the next option.

## Upload from GitHub Actions

Trusted publishing needs no stored token. Add a policy on the publisher's **Trusted Publishing** tab, give the job `id-token: write`, and run `npx @vscode/vsce publish --oidc`. It needs vsce 4 and Node.js 22 or later. The widget must be built on a Windows runner.

## Versions

Use plain `major.minor.patch`. The guide suggests even minor numbers for releases and odd ones for pre-releases. A version number can never be reused.
