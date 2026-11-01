# OpenClaw CMS

A fast, browser-based editor for the context your OpenClaw agents work with. Find a prompt, change a skill, and preview your edits without digging through workspace folders.

- **Agent prompts in one place.** Browse `AGENTS.md`, `SOUL.md`, `USER.md`, memory and other workspace Markdown, grouped by personal agents and sub-agents.
- **Skills you can find and edit.** Search filenames across workspace skills and configured extra directories, with a folder tree that preserves their layout.
- **Discord and Telegram context.** Edit channel and topic Markdown used by the optional [Topic Context plugin](https://github.com/coccoinomane/openclaw-plugin-topic-context). Channel bindings and automatic injection require that plugin.
- **Context shared across agents.** Edit shared Markdown; automatic injection requires the optional `shared-context-prompt` plugin, which is not bundled or currently available as a public standalone release. See [integrations](docs/configuration.md#optional-integrations).

Monaco editing, autosave, Markdown preview, diffs and estimated token counts are built in. Files stay on your machine. The CMS has its own web page, independent of the OpenClaw Control UI. The current editor interface is in Italian.

## Install and enable

Requires **OpenClaw 2026.10.9+** and **Node.js 24.22.1+**. Tested with OpenClaw 2026.10.9. Run these steps on the Gateway machine.

### 1. Install without starting the CMS

```sh
openclaw plugins install git:github.com/coccoinomane/openclaw-cms@v0.3.0 --no-enable
```

Review and confirm OpenClaw’s third-party source prompt. For an archive install or noninteractive setup, see the [installation guide](docs/installation.md). This release is distributed through GitHub, not npm.

### 2. Configure authentication

Add a strong password to your existing `~/.openclaw/.env` (or your Gateway’s environment). Keep that file private:

```dotenv
OPENCLAW_CMS_EDITOR_PASSWORD=replace-with-a-long-random-password
```

Merge this entry into `~/.openclaw/openclaw.json`, preserving your other settings:

```json
{
  "plugins": {
    "entries": {
      "openclaw-cms": {
        "enabled": false,
        "config": {
          "auth": {
            "mode": "basic",
            "users": [
              { "username": "editor", "password": "${OPENCLAW_CMS_EDITOR_PASSWORD}" }
            ]
          }
        }
      }
    }
  }
}
```

### 3. Validate and enable

```sh
openclaw config validate --json
openclaw plugins enable openclaw-cms
```

Open **http://127.0.0.1:8787** and sign in as `editor`. A running Gateway activates the plugin; otherwise it starts with the next Gateway launch. If the password is missing from the running process or activation is pending, follow the [activation checks](docs/installation.md#activation-and-verification).

For access from another machine, use an **authenticated HTTPS reverse proxy or tunnel**, set `publicOrigin`, and keep the listener on loopback. See [remote access](docs/configuration.md#remote-access).

## What to know

The CMS edits existing Markdown files. It does not enable skills, change channel bindings or guarantee that a saved edit is immediately loaded into an existing agent session. All CMS accounts can access the same configured roots; there is no built-in backup or version history.

[Configuration and security](docs/configuration.md) · [Upgrading from `context-cms`](docs/installation.md#migrating-from-context-cms-01x02x) · [Releases](https://github.com/coccoinomane/openclaw-cms/releases)

[MIT licensed](LICENSE). Third-party dependency notices are summarized in [NOTICE](NOTICE).
