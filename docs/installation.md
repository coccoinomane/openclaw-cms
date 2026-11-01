# Installation and migration

[Back to README](../README.md)

## Requirements

Use OpenClaw 2026.10.9 or newer and Node.js 24.22.1 or newer, on the Gateway machine. The service adapter is tested against OpenClaw 2026.10.9; later versions need compatibility testing. The Gateway must have read/write access to the Markdown roots you expose.

Both the package name and plugin ID are `openclaw-cms`. OpenClaw owns its service lifecycle: there is no separate daemon to start. This release is on GitHub, not the npm registry.

## Choose an installation source

### Pinned GitHub release

```sh
openclaw plugins install git:github.com/coccoinomane/openclaw-cms@v0.3.0 --no-enable
```

Review the third-party source warning and confirm interactively. In a noninteractive terminal, add `--force` only after reviewing and trusting this source. That flag also permits overwriting an existing install; it does not bypass install policy or capability consent.

`--no-enable` lets you configure authentication before first activation. It preserves existing activation policy; it does not disable a plugin that was already enabled.

### Release archive

Download `openclaw-cms-0.3.0.tgz` and `SHA256SUMS` from the [v0.3.0 release](https://github.com/coccoinomane/openclaw-cms/releases/tag/v0.3.0). Verify the checksum in the download directory:

```sh
shasum -a 256 -c SHA256SUMS
openclaw plugins install npm-pack:./openclaw-cms-0.3.0.tgz --no-enable
```

On Linux, `sha256sum -c SHA256SUMS` is an equivalent checksum check. Use the attached npm tarball, not GitHub’s automatically generated source archive, for this `npm-pack:` command. The prefix selects OpenClaw’s managed npm dependency installation.

### Build from source

```sh
git clone https://github.com/coccoinomane/openclaw-cms.git
cd openclaw-cms
git checkout v0.3.0
npm ci
npm run check
npm test
npm pack
openclaw plugins install npm-pack:./openclaw-cms-0.3.0.tgz --no-enable
```

## Authentication configuration

Follow the password and JSON example in the [README](../README.md#2-configure-authentication). On a default installation, merge the password into `~/.openclaw/.env` and the plugin entry into `~/.openclaw/openclaw.json`. Use your actual state/config paths if customized. Never replace an existing configuration file with the example.

OpenClaw resolves `${OPENCLAW_CMS_EDITOR_PASSWORD}` in the `password` field. Alternatively, use `"passwordEnv": "OPENCLAW_CMS_EDITOR_PASSWORD"`; the plugin then reads the Gateway process environment directly. Use exactly one of these fields per account. The plugin does not load its own dotenv file.

Basic Auth is the default and the service refuses to start without a valid account. It protects the editor, API, assets, raw Markdown and health endpoint. Usernames are case-sensitive.

## Activation and verification

```sh
openclaw config validate --json
openclaw plugins enable openclaw-cms
openclaw plugins inspect openclaw-cms --runtime --json
```

The enable command updates activation policy, including the allowlist when applicable. Preserve unrelated allow/deny entries; a manually configured `enabled: true` alone may not satisfy your installation’s policy. With no local Gateway running, activation is saved for the next launch.

If the saved configuration or package has not been activated, run:

```sh
openclaw plugins reload openclaw-cms --wait
```

Reload waits for admitted plugin work. When an agent turn holds the plugin, allow that turn to finish rather than keeping it open while polling the reload. If an install reports that it saved the package but could not drain the old generation, inspect the result and reload; do not blindly reinstall.

A plugin reload cannot refresh environment variables inherited from a service manager. If a newly added password is unavailable to the running Gateway, use the installation’s normal environment refresh/restart procedure, coordinating with its operator and waiting for active work to finish.

Verify authentication from the Gateway machine:

```sh
# Expected: 401
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8787/healthz
# Prompts for the password; expected: {"ok":true,"service":"openclaw-cms"}
curl --user editor http://127.0.0.1:8787/healthz
```

Open `http://127.0.0.1:8787`, sign in and check that your expected roots appear. CLI discovery alone does not prove that the HTTP listener is running. A blank file list may mean there are no eligible Markdown files in the discovered roots.

For remote access, the URL above refers to the Gateway machine, not your laptop. Configure a dedicated HTTPS hostname and `publicOrigin` using the [remote access guide](configuration.md#remote-access).

## Migrating from context-cms 0.1.x/0.2.x

Version 0.3.0 renames the internal plugin ID from `context-cms` to `openclaw-cms` and the package from `openclaw-plugin-context-cms` to `openclaw-cms`. OpenClaw treats these as different plugins. Migration is explicit, not automatic.

1. Back up your OpenClaw configuration and keep the old package installed for rollback.
2. Install `openclaw-cms` with `--no-enable`.
3. Copy the old entry’s **config object** into `plugins.entries.openclaw-cms.config`, preserving roots, authentication, port and `publicOrigin`. Set the new entry’s `enabled` to `false` until cutover.
4. Validate configuration. Disable the old plugin and wait for it to release the listener, then enable the new one:

```sh
openclaw config validate --json
openclaw plugins disable context-cms
openclaw plugins enable openclaw-cms
```

5. Verify the editor and authenticated health endpoint. Do not run both plugins on the same port. Keep the old entry disabled until satisfied; uninstalling it later is optional.

Rollback: disable `openclaw-cms`, then re-enable `context-cms` with its preserved configuration. No context files move during migration. Existing virtual file paths and the API write header `X-Context-CMS: 1` are unchanged.
