/**
 * The map of a change: the parts that changed and the unchanged code that they import, as boxes and
 * arrows. Everything on it comes from the analysis, so the map shows only what the analyzer can prove.
 */
import { STORYBOARD_LIMITS as LIMITS, type NodeKind } from '../core/storyboard-schema.ts';
import type { Analysis, ComponentKind } from '../core/types.ts';

/** At most this many changed boxes, in component order (most changed lines first); the rest of the room is for unchanged code. */
const MAX_CHANGED_BOXES = 5;

/** Kinds that do not run with the code, so they never make a box. */
const SKIPPED_KINDS: ReadonlySet<ComponentKind> = new Set(['tests', 'docs']);

export const NODE_KIND: Record<ComponentKind, NodeKind> = {
  module: 'module',
  package: 'module',
  service: 'service',
  ui: 'ui',
  api: 'api',
  cli: 'cli',
  data: 'database',
  tests: 'test',
  docs: 'file',
  config: 'config',
  infra: 'config',
};

export interface MapBox {
  /** Evidence id: M<n> for a changed part, N<n> for unchanged code. */
  id: string;
  name: string;
  /** The folder of the box. */
  path: string;
  kind: NodeKind;
  status: 'added' | 'modified' | 'removed' | 'unchanged';
}

export interface MapArrow {
  /** The box whose code imports. */
  from: string;
  /** The box whose code it imports. */
  to: string;
  /** File id whose import statement shows the arrow. */
  evidence: string;
}

export interface ChangeMap {
  boxes: MapBox[];
  arrows: MapArrow[];
}

/**
 * The boxes and arrows of the map. Changed parts come first: those with a file that is neither trivial
 * nor hidden, and not tests or docs. Then the unchanged code that they import, most imported first,
 * up to the most boxes a diagram holds. An arrow means "imports" and nothing more.
 */
export function buildMap(
  analysis: Pick<Analysis, 'files' | 'components' | 'relationships' | 'neighbours'>,
): ChangeMap {
  const plain = new Set(analysis.files.filter((f) => !f.trivial && !f.hidden).map((f) => f.fileId));
  const changed = analysis.components
    .filter((m) => !SKIPPED_KINDS.has(m.kind) && m.fileIds.some((id) => plain.has(id)))
    .slice(0, MAX_CHANGED_BOXES);
  const shown = new Set(changed.map((m) => m.id));
  const arrows: MapArrow[] = analysis.relationships
    .filter((r) => r.kind === 'imports' && shown.has(r.from) && shown.has(r.to))
    .map((r) => ({ from: r.from, to: r.to, evidence: r.evidence }));
  const unchanged = analysis.neighbours
    .filter((n) => n.usedBy.some((u) => shown.has(u.componentId)))
    .slice(0, LIMITS.maxArchitectureNodes - changed.length);
  for (const n of unchanged) {
    for (const u of n.usedBy) {
      if (shown.has(u.componentId)) arrows.push({ from: u.componentId, to: n.id, evidence: u.fileId });
    }
  }
  return {
    boxes: [
      ...changed.map((m) => ({
        id: m.id,
        name: m.name,
        path: m.path,
        kind: NODE_KIND[m.kind],
        status: m.status,
      })),
      ...unchanged.map((n) => ({
        id: n.id,
        name: n.name,
        path: n.path,
        kind: NODE_KIND[n.kind],
        status: 'unchanged' as const,
      })),
    ],
    arrows,
  };
}

/** A map says something only with two boxes and an arrow between them. */
export function isDrawable(map: ChangeMap): boolean {
  return map.boxes.length >= 2 && map.arrows.length > 0;
}

/**
 * Whether a video of this size opens with the map, right after why. The smallest changes never do, so
 * they keep their length. A small one needs two changed parts on the map; a larger one needs a map with
 * three boxes and two arrows, which one changed part that imports two others has too.
 */
export function mapOffered(analysis: Pick<Analysis, 'size'>, map: ChangeMap): boolean {
  if (analysis.size === 'xs' || !isDrawable(map)) return false;
  if (analysis.size === 's') return map.boxes.filter((box) => box.status !== 'unchanged').length >= 2;
  return map.boxes.length >= 3 && map.arrows.length >= 2;
}
