// `node src/main.ts` serves MCP at :$PORT/mcp; `node src/main.ts manifest plugin.yaml` writes the manifest.
// ALEX_PLUGIN_FIXTURES=1 serves deterministic demo plans instead of calling the cost service.
import { prCostCheck } from './plugin.ts';

// ALEX_PLUGIN_CALLER=insecure-dev is for a laptop only: no caller token is checked, loopback only.
const dev = process.env['ALEX_PLUGIN_CALLER'] === 'insecure-dev';

await prCostCheck(dev ? { caller: 'insecure-dev' } : {}).run();
