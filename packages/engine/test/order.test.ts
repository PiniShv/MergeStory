/**
 * The same input gives the same ids on every machine. `localeCompare` sorts by the language setting of the
 * system, so a sort that uses it can number the same items differently on another machine. The engine sorts
 * strings with `compareOrdinal` instead; this test keeps it that way.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const src = fileURLToPath(new URL('../src/', import.meta.url));

it('never sorts by the language setting of the system', () => {
  const sources = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(
    (path) => path.endsWith('.ts') && !path.endsWith('.test.ts'),
  );
  expect(sources.length).toBeGreaterThan(100);
  const offenders = sources.filter((path) => /\.localeCompare\(/.test(readFileSync(join(src, path), 'utf8')));
  expect(offenders).toEqual([]);
});
