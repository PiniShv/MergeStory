import { describe, expect, it } from 'vitest';
import type { Analysis, Component, Neighbour } from '../core/types.ts';
import { sampleAnalysis } from '../testing/sample-change.ts';
import { buildMap, isDrawable, mapOffered } from './map.ts';

function component(id: string, name: string, extra: Partial<Component> = {}): Component {
  return {
    id,
    name,
    path: `src/${name}`,
    kind: 'module',
    fileIds: [`F${id.slice(1)}`],
    additions: 10,
    deletions: 0,
    status: 'modified',
    ...extra,
  };
}

function neighbour(id: string, name: string, users: string[]): Neighbour {
  return {
    id,
    name,
    path: `src/${name}`,
    kind: 'module',
    usedBy: users.map((componentId) => ({ componentId, fileId: `F${componentId.slice(1)}` })),
  };
}

/** An analysis with the given parts; every part has one plain source file named after its id. */
function analysisWith(components: Component[], extra: Partial<Analysis> = {}): Analysis {
  return {
    ...sampleAnalysis(),
    files: components.flatMap((m) =>
      m.fileIds.map((fileId) => ({
        fileId,
        path: `${m.path}/index.ts`,
        role: 'source' as const,
        componentId: m.id,
        hidden: false,
        trivial: false,
        trivialReason: null,
        importance: 0.5,
        symbolIds: [],
      })),
    ),
    components,
    relationships: [],
    neighbours: [],
    ...extra,
  };
}

describe('buildMap', () => {
  it('draws the changed parts and the unchanged code they import, with one arrow per import', () => {
    const map = buildMap(
      analysisWith([component('M1', 'api'), component('M2', 'exports', { status: 'added' })], {
        relationships: [{ from: 'M1', to: 'M2', kind: 'imports', evidence: 'F1' }],
        neighbours: [neighbour('N1', 'db', ['M2']), neighbour('N2', 'auth', ['M1', 'M2'])],
      }),
    );
    expect(map.boxes).toEqual([
      { id: 'M1', name: 'api', path: 'src/api', kind: 'module', status: 'modified' },
      { id: 'M2', name: 'exports', path: 'src/exports', kind: 'module', status: 'added' },
      { id: 'N1', name: 'db', path: 'src/db', kind: 'module', status: 'unchanged' },
      { id: 'N2', name: 'auth', path: 'src/auth', kind: 'module', status: 'unchanged' },
    ]);
    expect(map.arrows).toEqual([
      { from: 'M1', to: 'M2', evidence: 'F1' },
      { from: 'M2', to: 'N1', evidence: 'F2' },
      { from: 'M1', to: 'N2', evidence: 'F1' },
      { from: 'M2', to: 'N2', evidence: 'F2' },
    ]);
    expect(isDrawable(map)).toBe(true);
  });

  it('leaves out tests, docs and parts with only trivial or hidden files', () => {
    const map = buildMap({
      ...sampleAnalysis(),
      components: [
        ...sampleAnalysis().components,
        component('M4', 'docs', { kind: 'docs', fileIds: ['F1'] }),
        component('M5', 'tests', { kind: 'tests', fileIds: ['F2'] }),
      ],
    });
    // M3 holds only a lockfile.
    expect(map.boxes.map((box) => box.id)).toEqual(['M1', 'M2']);
    const hidden = sampleAnalysis();
    hidden.files = hidden.files.map((f) => (f.fileId === 'F1' ? { ...f, hidden: true } : f));
    expect(buildMap(hidden).boxes.map((box) => box.id)).toEqual(['M2']);
  });

  it('draws imports only, not links of tests or configuration', () => {
    const map = buildMap(
      analysisWith([component('M1', 'api'), component('M2', 'db')], {
        relationships: [
          { from: 'M1', to: 'M2', kind: 'tests', evidence: 'F1' },
          { from: 'M2', to: 'M1', kind: 'configures', evidence: 'F2' },
        ],
      }),
    );
    expect(map.arrows).toEqual([]);
    expect(isDrawable(map)).toBe(false);
  });

  it('holds at most five changed parts and nine boxes, and skips unchanged code that no shown part imports', () => {
    const changed = ['a', 'b', 'c', 'd', 'e', 'f'].map((name, i) => component(`M${i + 1}`, name));
    const unchanged = ['n1', 'n2', 'n3', 'n4', 'n5'].map((name, i) => neighbour(`N${i + 1}`, name, ['M1']));
    const map = buildMap(
      analysisWith(changed, { neighbours: [neighbour('N0', 'only-f', ['M6']), ...unchanged] }),
    );
    expect(map.boxes.map((box) => box.id)).toEqual(['M1', 'M2', 'M3', 'M4', 'M5', 'N1', 'N2', 'N3', 'N4']);
    expect(map.arrows.map((arrow) => arrow.to)).toEqual(['N1', 'N2', 'N3', 'N4']);
  });

  it('is the same for the same analysis', () => {
    const analysis = analysisWith([component('M1', 'api'), component('M2', 'db')], {
      relationships: [{ from: 'M1', to: 'M2', kind: 'imports', evidence: 'F1' }],
      neighbours: [neighbour('N1', 'auth', ['M1'])],
    });
    expect(JSON.stringify(buildMap(analysis))).toBe(JSON.stringify(buildMap(structuredClone(analysis))));
  });

  it('needs two boxes and an arrow to say something', () => {
    expect(isDrawable(buildMap(analysisWith([component('M1', 'api')])))).toBe(false);
    expect(
      isDrawable(
        buildMap(analysisWith([component('M1', 'api')], { neighbours: [neighbour('N1', 'db', ['M1'])] })),
      ),
    ).toBe(true);
  });
});

describe('mapOffered', () => {
  const twoParts = analysisWith([component('M1', 'api'), component('M2', 'db')], {
    relationships: [{ from: 'M1', to: 'M2', kind: 'imports', evidence: 'F1' }],
  });
  const onePartTwoUses = analysisWith([component('M1', 'api')], {
    neighbours: [neighbour('N1', 'db', ['M1']), neighbour('N2', 'auth', ['M1'])],
  });

  it('never opens the smallest videos with a map', () => {
    expect(mapOffered({ size: 'xs' }, buildMap(twoParts))).toBe(false);
  });

  it('opens a small video with a map only when two parts changed', () => {
    expect(mapOffered({ size: 's' }, buildMap(twoParts))).toBe(true);
    expect(mapOffered({ size: 's' }, buildMap(onePartTwoUses))).toBe(false);
  });

  it('opens a larger video with a map of three boxes and two arrows, also for one changed part', () => {
    for (const size of ['m', 'l', 'xl'] as const) {
      expect(mapOffered({ size }, buildMap(onePartTwoUses))).toBe(true);
      expect(mapOffered({ size }, buildMap(twoParts))).toBe(false);
    }
  });

  it('never offers a map that cannot be drawn', () => {
    expect(
      mapOffered({ size: 'm' }, buildMap(analysisWith([component('M1', 'api'), component('M2', 'db')]))),
    ).toBe(false);
  });
});
