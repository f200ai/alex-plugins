// Serves MCP on :$PORT/mcp (default 8080), or writes the manifest with `manifest <file>`.
// ALEX_PLUGIN_FIXTURES=1 serves fixed demo flags from memory instead of calling the flag service.
import { featureFlags } from './plugin.ts';

// ALEX_PLUGIN_CALLER=insecure-dev is for a laptop only: no caller token is checked, loopback only.
const dev = process.env['ALEX_PLUGIN_CALLER'] === 'insecure-dev';

await featureFlags(dev ? { caller: 'insecure-dev' } : {}).run();
