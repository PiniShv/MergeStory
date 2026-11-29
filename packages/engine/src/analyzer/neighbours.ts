/**
 * Neighbours: unchanged code one step away from the change. When a changed file imports a file in a folder
 * that no changed component owns, its component uses that folder. The folder is grouped the way a
 * component is, so a neighbour is a folder such as "src/db", never a single file.
 *
 * Only what anyone can check counts. The target must exist at head: a file in the listing, or, for Go,
 * whose imports name a package, a folder that holds a file. A guessed path that a resolver returns for an
 * import it could not find never counts. Tests, docs and the repository root never count either.
 */
import { dirname } from '../core/posix.ts';
import { compareOrdinal } from '../core/text.ts';
import type { ComponentKind, FileRole, Neighbour } from '../core/types.ts';
import { type ComponentGrouping, kindOfPath, type Located, locate, ROOT } from './components.ts';
import { extractImports, type ImportResolver } from './imports.ts';
import { idNumber, type RelationshipFile } from './relationships.ts';
import { detectRole } from './roles.ts';

/** A diagram holds nine boxes, and at least one of them is a part that changed. */
export const MAX_NEIGHBOURS = 8;

/** Imports of code, not of tests or build scripts, say what the change uses. */
const IMPORTING_ROLES = new Set<FileRole>(['source', 'migration']);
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
  files: readonly RelationshipFile[];
  grouping: ComponentGrouping;
  resolver: ImportResolver;
  /** Every file path at head: the listing of the source and the changed files. */
  headFiles: ReadonlySet<string>;
}): Neighbour[] {
  const { grouping, resolver, headFiles } = args;
  const headDirs = new Set([...headFiles].map(dirname));
  const found = new Map<string, Found>();
  for (const { file, role, head } of args.files) {
    if (head === null || file.status === 'deleted' || !IMPORTING_ROLES.has(role)) continue;
    const from = grouping.byFile.get(file.id);
    if (!from) continue;
    for (const ref of extractImports(file.path, head)) {
      for (const target of resolver.resolve(file.path, ref)) {
        if (target === file.path || grouping.componentForPath(target) !== null) continue;
        if (ref.lang === 'go' ? !headDirs.has(dirname(target)) : !headFiles.has(target)) continue;
        if (SKIPPED_TARGET_ROLES.has(detectRole(target))) continue;
        const located = locate(target);
        const kind = kindOfPath(located.path);
        if (located.key === ROOT.key || kind === 'tests' || kind === 'docs') continue;
        let entry = found.get(located.key);
        if (!entry) {
          entry = { located, kind, users: new Map(), files: new Set() };
          found.set(located.key, entry);
        }
        const first = entry.users.get(from);
        if (first === undefined || idNumber(file.id) < idNumber(first)) entry.users.set(from, file.id);
        entry.files.add(file.id);
      }
    }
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
