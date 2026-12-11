import { defineConfig } from 'tsup'

export default defineConfig({
  entry:      ['src/index.ts'],
  format:     ['esm'],
  outDir:     'dist',
  dts:        false,
  noExternal: [
    '@baseworks/auth',
    '@baseworks/core',
    // dependencies, bundled too, so the standalone image runs dist/ with no node_modules for them
    '@baseworks/foldbase',
    '@baseworks/org',
    '@baseworks/sdk',
    '@baseworks/organization',
    '@dotlabshq/flect-sdk',
    '@hono/node-server',
    'hono',
    '@hono/zod-validator',
    'zod',
    'drizzle-orm',
  ],
  external: ['@libsql/client', 'ioredis'],
})
