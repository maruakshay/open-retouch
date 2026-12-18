import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const packagesDir = fileURLToPath(new URL('./packages/', import.meta.url));

/**
 * Point every workspace package export that has a "source" condition at its TypeScript source,
 * so tests never need a build. Exact-match regexes keep `@openretouch/schema` from also
 * capturing `@openretouch/schema/node`.
 */
const alias = readdirSync(packagesDir)
  .filter((dir) => existsSync(`${packagesDir}${dir}/package.json`))
  .flatMap((dir) => {
    const pkg = JSON.parse(readFileSync(`${packagesDir}${dir}/package.json`, 'utf8')) as {
      name: string;
      exports?: Record<string, string | { source?: string }>;
    };
    return Object.entries(pkg.exports ?? {}).flatMap(([sub, target]) => {
      const source = typeof target === 'object' ? target.source : undefined;
      if (!source) return [];
      const id = sub === '.' ? pkg.name : `${pkg.name}/${sub.slice(2)}`;
      return [
        {
          find: new RegExp(`^${id.replace(/[/.]/g, '\\$&')}$`),
          replacement: `${packagesDir}${dir}/${source.slice(2)}`,
        },
      ];
    });
  });

export default defineConfig({
  resolve: { alias },
  test: {
    include: ['packages/*/test/**/*.test.ts'],
    environment: 'node',
  },
});
