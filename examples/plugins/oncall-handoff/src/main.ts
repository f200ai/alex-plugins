// Serves MCP on :$PORT/mcp (default 8080), or writes the manifest with `manifest <file>`.
// ALEX_PLUGIN_FIXTURES=1 serves a deterministic rotation and keeps handoffs in memory.
import { oncallHandoff } from './plugin.ts';

// ALEX_PLUGIN_CALLER=insecure-dev is for a laptop only: no caller token is checked, loopback only.
const dev = process.env['ALEX_PLUGIN_CALLER'] === 'insecure-dev';

await oncallHandoff(dev ? { caller: 'insecure-dev' } : {}).run();
