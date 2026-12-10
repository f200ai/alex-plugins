// Serves MCP on :$PORT/mcp (default 8080), or writes the manifest with `manifest <file>`.
// ALEX_PLUGIN_FIXTURES=1 serves an in-memory page that incident_post and incident_resolve change.
import { statusPage } from './plugin.ts';

// ALEX_PLUGIN_CALLER=insecure-dev is for a laptop only: no caller token is checked, loopback only.
const dev = process.env['ALEX_PLUGIN_CALLER'] === 'insecure-dev';

await statusPage(dev ? { caller: 'insecure-dev' } : {}).run();
