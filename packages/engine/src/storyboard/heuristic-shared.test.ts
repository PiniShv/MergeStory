import { describe, expect, it } from 'vitest';
import { buildFixture } from '../testing/storyboard-fixtures.ts';
import { createCtx } from './heuristic-context.ts';
import { meaningfulComponents, topFiles } from './heuristic-shared.ts';

const ONE_LINE = ['export const value = 1;'];

describe('files and components of equal weight', () => {
  const fx = buildFixture({
    files: [
      { path: 'a/x.ts', component: 'a', head: ONE_LINE },
      { path: 'B/x.ts', component: 'b', head: ONE_LINE },
    ],
    components: [
      { key: 'a', name: 'a', path: 'a', kind: 'module' },
      { key: 'b', name: 'B', path: 'B', kind: 'module' },
    ],
  });
  const ctx = createCtx(fx.changeSet, fx.analysis, fx.inputs, fx.config);

  it('come in character-code order, not in the order of the system language', () => {
    expect(topFiles(ctx, 2).map((file) => file.path)).toEqual(['B/x.ts', 'a/x.ts']);
    expect(meaningfulComponents(ctx).map((component) => component.name)).toEqual(['B', 'a']);
  });
});
