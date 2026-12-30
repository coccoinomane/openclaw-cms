# Configuration and operations

[Back to README](../README.md) · [Installation and migration](installation.md)

## Optional integrations

- **Discord and Telegram context:** install and configure [Topic Context](https://github.com/coccoinomane/openclaw-plugin-topic-context) to bind Markdown files to channels/topics and inject them into agent sessions. The CMS edits those Markdown files; it does not edit the binding map.
- **Shared context injection:** requires a separately installed `shared-context-prompt` plugin. No public standalone repository or release is currently available. The CMS recognizes its configured `dir` and can edit that folder, but does not perform injection itself. Without the plugin, the shared folder remains an ordinary Markdown source.

Neither integration is required to edit agent workspace prompts or skills. The CMS does not install either plugin automatically.

## Multiple accounts

Add more entries to `auth.users`, each with a distinct username and its own password environment variable:

```json
{
  "auth": {
    "mode": "basic",
    "users": [
      { "username": "editor", "passwordEnv": "OPENCLAW_CMS_EDITOR_PASSWORD" },
      { "username": "reviewer", "passwordEnv": "OPENCLAW_CMS_REVIEWER_PASSWORD" }
    ]
  }
}
```

All accounts have the same access. `readOnly` applies to a source, not to an account. This release accepts environment-backed passwords, not password hashes. Changing or removing accounts takes effect when the service restarts with the new configuration. Browsers may cache Basic Auth credentials; there is no application logout session.

## Remote access

Use a dedicated hostname, served at `/`. Subpath mounting such as `/cms/` is not supported in this release.

Set the public origin in the plugin config:

```json
{
  "publicOrigin": "https://cms.example.org"
}
```

The origin is used for Host and cross-origin write checks. It contains no path, query string, credentials, or trailing application route. Preserve the public Host header through the proxy.

### Basic Auth with Cloudflare Tunnel

Keep `auth.mode` set to `basic`. Add an ingress rule to your existing tunnel configuration, before its fallback rule:

```yaml
- hostname: cms.example.org
  service: http://127.0.0.1:8787
```

Configure DNS for that hostname using your tunnel's normal procedure. HTTPS terminates at Cloudflare; the connector talks to Fastify over loopback. Cloudflare Access is not required in this mode. Do not cache authenticated `/api/*` responses at the edge.

You can use another HTTPS reverse proxy instead. For a Caddy deployment, proxy the dedicated hostname to `127.0.0.1:8787`; keep authentication in the plugin or deliberately select external authentication, rather than accidentally requiring two Basic Auth logins.

### Cloudflare Access or another authenticated proxy

Disable application authentication explicitly:

```json
{
  "auth": { "mode": "external" },
  "publicOrigin": "https://cms.example.org"
}
```

In this mode the CMS does **not** verify identity. Configure Access or equivalent authentication to protect the entire hostname, including API and asset routes. Keep the listener on loopback and prevent alternative network routes from bypassing the proxy. Forwarded email headers are not treated as proof of identity.

The tunnel provides connectivity; it does not by itself decide who may edit files.

## File discovery

With `autoDiscover: true` (the default), the plugin reads the host configuration supplied by OpenClaw and adds:

- Configured agent workspaces from `agents.entries`; older `agents.list` configurations are also recognized.
- Standard workspace files: `AGENTS.md`, `MEMORY.md`, `TOOLS.md`, `USER.md`, `SOUL.md`, `IDENTITY.md`, `HEARTBEAT.md`, and `BOOTSTRAP.md`.
- Markdown under each workspace's `skills/` folder.
- `<stateDir>/skills/` and paths in `skills.load.extraDirs`.
- `<stateDir>/topics/`.
- The `shared-context-prompt` plugin's configured `dir`, or `<stateDir>/shared/context/` when none is set.

Without an agent roster, the default workspace is used. Missing directories are skipped. Discovery runs against the configuration captured at service start; reload the plugin after changing workspace or source configuration. File changes within those roots are discovered on subsequent requests.

Only existing `.md` files are exposed. Daily memory directories, dotfiles, `node_modules`, credentials, sessions and output folders are excluded. Symlink files, symlink directories, roots reached through symlink components, and multiply linked files are excluded. A canonical path can be configured explicitly if a useful folder is normally reached through a symlink. Package-managed skill files are not automatically imported from the OpenClaw installation or plugin packages.

The CMS edits Markdown only. It does not edit `openclaw.json`, topic-map JSON, YAML configuration, or skill scripts. Topic Markdown editing does not create or change channel bindings. Saving a file does not force its immediate reinjection into existing agent sessions.

### Agent groups and extra skills

Workspace roots appear under **Personal agents** when a regular, non-symlink `SOUL.md` is present, and under **Sub-agents** otherwise. Classification is refreshed when the file list is read. It changes only the CMS presentation, not OpenClaw agent permissions or behavior. A workspace root can override the convention with `agentType: "personal"` or `agentType: "sub-agent"`; `"auto"` is the default.

Configured `skills.load.extraDirs` share one **Extra skills** filter. The filter is absent when no extra directories are discovered. Each configured directory is a separate top-level folder, labeled with its actual path (using `~/` for paths under the home directory), in configuration order. Empty configured roots remain visible in this filter. Nested folders are sorted alphabetically. Virtual file IDs such as `extra-skills-1/example/SKILL.md` remain unchanged, preserving existing links.

The CMS recursively lists Markdown within these roots. This is a filesystem view, not the OpenClaw eligible-skill catalog: nested documentation, sync caches and skills not loaded by OpenClaw can appear here.

### Additional roots and exclusions

```json
{
  "roots": [
    {
      "id": "handbook",
      "path": "~/team/context",
      "label": "Team handbook",
      "kind": "context"
    },
    {
      "id": "reference-skills",
      "path": "/srv/reference-skills",
      "label": "Reference skills",
      "kind": "skill",
      "readOnly": true
    }
  ],
  "exclude": ["agent-private/**", "handbook/internal/**"]
}
```

Paths may be absolute or start with `~/`; relative paths resolve against the OpenClaw state directory, not the package installation directory. Root IDs must contain only letters, digits, underscores or hyphens. Reusing an automatically discovered root ID overrides it; repeating an ID within `roots` is an error.

Kinds are `workspace`, `skill`, `context`, and `topic`. A workspace root exposes only the bootstrap files and its `skills/` subtree. Other kinds recursively expose Markdown. `kind` is categorization, not validation of Markdown contents.

API file paths use `root-id/relative/path.md`, rather than absolute disk paths. Automatic IDs are `agent-<id>` (or `workspace` when no roster exists), `skills`, `extra-skills-1`, `extra-skills-2`, `shared-context`, and `topics`.

Exclusions match these virtual paths. Supported patterns are `*`, `**`, and `?`; gitignore negations are not supported. Set `autoDiscover: false` and list roots explicitly for a strict allowlist. This also avoids exposing an automatically discovered workspace that you did not intend to share.

Other limits:

- `maxFileBytes`: default 524288; range 1024–2097152.
- `maxWalkDepth`: default 8; range 1–20.
- `host`: `127.0.0.1` or `::1` only.
- `port`: default 8787; range 1–65535.

## File panel

On desktop, the first file opens with **Details** visible. Use **Copy link** to copy the CMS address or choose **Preview** to render Markdown. Close the panel for more writing space. It stays closed as you switch files. The panel icon in the toolbar reopens **Details**. On screens up to 820 px wide the document fills the editor. Tap the panel icon to open a drawer from the right. Tap outside it, use the close button or press Escape to return to the document.

Use the left and right arrow keys to move between tabs, then Enter or Space to select one. Drag the divider to resize the panel or focus it and use the arrow keys. Escape closes the panel when focus is inside it.

Details uses local Git metadata to link tracked files to GitHub. It checks the nearest repository, including submodules, and prefers the `origin` remote. No request goes to GitHub until you follow the link. A local branch or commit may not have been pushed yet.

## Save behavior and security

Autosave waits for a 1.2-second pause in typing. A brief **Saved** confirmation appears after the server saves the latest edit. Errors stay visible. The browser sends a content hash, and conflicting changes return HTTP 409 instead of overwriting the new version. Direct API clients may omit the hash. Writes are serialized within this process, performed through temporary files and renamed over the existing file. The plugin checks again for concurrent changes before renaming; this is not a cross-process filesystem lock.

Preview disables raw HTML. A small heuristic secret scanner blocks some suspicious saves; it is not a guarantee that files contain no secrets, and it does not redact existing content. Expose only directories suitable for all CMS users. Never use the CMS as an isolation barrier against a hostile local process that can rename its source directories.

Basic Auth requires HTTPS for remote use. It does not encrypt credentials itself. Invalid credentials receive HTTP 401; repeated failed logins from one connector address are throttled for up to one minute. Behind a tunnel this address may be shared by several users; valid credentials are still accepted while failed attempts are throttled. The service does not trust forwarded IP headers by default.

API writes require JSON plus `X-Context-CMS: 1`. Browser requests also undergo Origin and Fetch Metadata checks. No cross-origin API access is enabled. The browser editor sets the required header automatically.

Token counts use the GPT-4o tokenizer (with a fallback encoding); they are estimates, not exact counts for every model. Source labels are configurable.

## Development and troubleshooting

```sh
npm ci
npm run check
npm test
npm pack --dry-run
```

Tests use temporary files and mocked service contexts. They do not change your OpenClaw configuration or install the plugin into your live Gateway. To exercise an installed package over HTTP, run `node test/package-smoke.mjs /path/to/installed/openclaw-cms`; it uses a temporary root and an available loopback port, then stops the service.

The generic `openclaw plugins validate` command targets generated tool/feature metadata and does not validate this service-only plugin shape. Validate the host configuration with `openclaw config validate --json`; inspect discovery with `openclaw plugins inspect openclaw-cms --runtime --json`. CLI discovery does not start this plugin's listener, so its services list can be empty even when the module is loaded. Use the included lifecycle tests and the installed-package HTTP smoke test to verify startup separately.

- **Startup says an account is missing:** check the variable in the Gateway's environment and reload/restart after configuring it.
- **Address already in use:** stop the old CMS or choose another port. The plugin never terminates an unrelated listener.
- **HTTP 403 after adding a hostname:** set `publicOrigin` to the browser's HTTPS origin and preserve Host at the proxy.
- **A file is absent:** inspect its root, exclusions, extension, size, depth and symlink status. Daily `memory/` content is intentionally omitted.
- **HTTP 409 on save:** autosave pauses. Copy any edits you want to keep, reopen the file, and confirm discarding the draft to load the disk version. Canceling or a failed reload preserves the draft. Typing while another file loads cancels that navigation rather than discarding new edits.
- **HTTP 429 after password failures:** wait one minute and retry with the correct credentials.

