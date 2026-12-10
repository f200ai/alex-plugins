// `node src/main.ts` serves MCP at :$PORT/mcp; `node src/main.ts manifest plugin.yaml` writes the manifest.
// ALEX_PLUGIN_FIXTURES=1 judges against the built-in demo register; caller tokens are still checked.
import { driftExceptions } from './plugin.ts';

// ALEX_PLUGIN_CALLER=insecure-dev is for a laptop only: no caller token is checked, loopback only.
const dev = process.env['ALEX_PLUGIN_CALLER'] === 'insecure-dev';

await driftExceptions(dev ? { caller: 'insecure-dev' } : {}).run();
