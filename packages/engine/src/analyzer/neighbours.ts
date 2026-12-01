/**
 * Neighbours: unchanged code one step away from the change. When a changed file imports a file in a folder
 * that no changed component owns, its component uses that folder. The folder is grouped the way a
 * component is, so a neighbour is a folder such as "src/db", never a single file.
 *
 * Only what anyone can check counts. The target must exist at head: a file in the listing, or, for Go,
 * whose imports name a package, a folder that holds a file. A guessed path that a resolver returns for an
 * import it could not find never counts. Tests, docs, the repository root and a folder that holds a
 * changed part never count either.
 */
import { dirname } from '../core/posix.ts';
import { compareOrdinal } from '../core/text.ts';
import type { ComponentKind, FileRole, Neighbour } from '../core/types.ts';
import { type ComponentGrouping, kindOfPath, type Located, locate, ROOT } from './components.ts';
import { idNumber, type ResolvedImport } from './relationships.ts';
import { detectRole } from './roles.ts';

/** A diagram holds nine boxes, and at least one of them is a part that changed. */
export const MAX_NEIGHBOURS = 8;

/** The roles of code: what tests and build scripts import does not say what the change uses. */
const CODE_ROLES = new Set<FileRole>(['source', 'migration']);
const SKIPPED_TARGET_ROLES = new Set<FileRole>([
  'test',
  'docs',
  'generated',
  'asset',
  'lockfile',
  'ci',
  'dependency-manifest',
]);

interface Found {
  located: Located;
  kind: ComponentKind;
  /** Component id -> the changed file with the lowest number that imports the folder. */
  users: Map<string, string>;
  files: Set<string>;
}

export function buildNeighbours(args: {
  imports: readonly ResolvedImport[];
  grouping: ComponentGrouping;
  /** Every file path at head: the listing of the source and the changed files. */
  known: ReadonlySet<string>;
}): Neighbour[] {
  const { grouping, known } = args;
  const knownDirs = new Set([...known].map(dirname));
  const changedPaths = grouping.components.map((m) => m.path);
  const found = new Map<string, Found>();
  for (const { file, role, from, lang, target, owner } of args.imports) {
    if (owner !== null || !CODE_ROLES.has(role)) continue;
    // Go imports name a package, a folder; every other language names a file.
    if (lang === 'go' ? !knownDirs.has(dirname(target)) : !known.has(target)) continue;
    if (SKIPPED_TARGET_ROLES.has(detectRole(target))) continue;
    const located = locate(target);
    const kind = kindOfPath(located.path);
    if (located.key === ROOT.key || kind === 'tests' || kind === 'docs') continue;
    if (changedPaths.some((path) => path.startsWith(`${located.path}/`))) continue;
    let entry = found.get(located.key);
    if (!entry) {
      entry = { located, kind, users: new Map(), files: new Set() };
      found.set(located.key, entry);
    }
    const first = entry.users.get(from);
    if (first === undefined || idNumber(file.id) < idNumber(first)) entry.users.set(from, file.id);
    entry.files.add(file.id);
  }

  const kept = [...found.values()]
    .sort(
      (a, b) =>
        b.users.size - a.users.size ||
        b.files.size - a.files.size ||
        compareOrdinal(a.located.path, b.located.path),
    )
    .slice(0, MAX_NEIGHBOURS);
  // A short name that a changed component or another neighbour also has would be ambiguous: use the path.
  const taken = new Set(grouping.components.map((m) => m.name));
  const shortNames = new Map<string, number>();
  for (const n of kept) shortNames.set(n.located.name, (shortNames.get(n.located.name) ?? 0) + 1);
  return kept.map((n, index) => ({
    id: `N${index + 1}`,
    name:
      taken.has(n.located.name) || (shortNames.get(n.located.name) ?? 0) > 1
        ? n.located.path
        : n.located.name,
    path: n.located.path,
    kind: n.kind,
    usedBy: [...n.users]
      .sort(([a], [b]) => idNumber(a) - idNumber(b))
      .map(([componentId, fileId]) => ({ componentId, fileId })),
  }));
}
