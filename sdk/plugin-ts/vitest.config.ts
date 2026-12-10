import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

// The template kinds import the SDK by its package name, as a generated plugin does.
// Resolve those names to the sources so the templates are tested against this tree.
export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@f200\/alex-plugin\/testing$/,
        replacement: fileURLToPath(new URL('./src/testing.ts', import.meta.url)),
      },
      {
        find: /^@f200\/alex-plugin$/,
        replacement: fileURLToPath(new URL('./src/index.ts', import.meta.url)),
      },
    ],
  },
});
