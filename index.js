import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const PLUGIN_ID = 'openclaw-cms';
const CONFIG_PREFIX = `plugins.entries.${PLUGIN_ID}.config`;

function fallbackStateDir(env, home) {
  const configured = env.OPENCLAW_STATE_DIR?.trim();
  if (!configured) return join(home(), '.openclaw');
  if (configured === '~') return home();
  if (configured.startsWith('~/')) return join(home(), configured.slice(2));
  return resolve(configured);
}

export function createContextCmsPlugin({
  loadServer = () => import('./src/server.js'),
  env = process.env,
  home = homedir,
} = {}) {
  return {
    id: PLUGIN_ID,
    name: 'OpenClaw CMS',
    description: 'A loopback web editor for OpenClaw context files.',
    register(api) {
      if (api.registrationMode && api.registrationMode !== 'full') return;

      let server;
      let listening = false;
      let pending = Promise.resolve();
      const serialize = (operation) => {
        const result = pending.then(operation);
        pending = result.catch(() => {});
        return result;
      };
      const close = async () => {
        if (!server) return;
        // Retain a failed close so the next stop/start can retry cleanup.
        listening = false;
        await server.close();
        server = undefined;
      };

      api.registerService({
        id: PLUGIN_ID,
        reload: {
          configPrefixes: [CONFIG_PREFIX, 'agents', 'skills', 'plugins.entries.topic-context.config', 'plugins.entries.shared-context-prompt.config'],
        },
        start(context = {}) {
          return serialize(async () => {
            if (listening) return;
            await close();
            const hostConfig = context.config ?? api.config;
            // A service-only reload retains register(api), but supplies committed config here.
            const config = context.config && context.config !== api.config
              ? (context.config.plugins?.entries?.[PLUGIN_ID]?.config ?? {})
              : (api.pluginConfig ?? {});
            const stateDir = context.stateDir ?? fallbackStateDir(env, home);
            const host = config.host || '127.0.0.1';
            const port = config.port ?? 8787;
            if (!['127.0.0.1', '::1'].includes(host)) {
              throw new Error('OpenClaw CMS must listen on 127.0.0.1 or ::1.');
            }
            if (!Number.isInteger(port) || port < 1 || port > 65535) {
              throw new Error('OpenClaw CMS port must be an integer from 1 to 65535.');
            }
            const { createCmsServer } = await loadServer();
            // The factory validates auth/config and owns cleanup if construction fails.
            server = await createCmsServer({ config, hostConfig, stateDir });
            try {
              await server.listen({ host, port });
              listening = true;
            } catch (error) {
              try {
                await close();
              } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], 'OpenClaw CMS startup and cleanup failed.');
              }
              throw error;
            }
          });
        },
        stop() {
          return serialize(close);
        },
      });
    },
  };
}

export default createContextCmsPlugin();
