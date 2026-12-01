/** Component-to-component relationships derived from import statements. */
import { compareOrdinal } from '../core/text.ts';
import type { ChangedFile, FileRole, Relationship } from '../core/types.ts';
import type { ComponentGrouping } from './components.ts';
import { extractImports, type ImportResolver } from './imports.ts';
import type { ImportLang } from './languages/types.ts';
import { detectRole } from './roles.ts';

export interface RelationshipFile {
  file: ChangedFile;
  role: FileRole;
  /** Head content, or null when unavailable (deleted, binary, hidden). */
  head: string | null;
}

const IMPORT_ROLES = new Set<FileRole>(['source', 'test', 'migration', 'build']);

/** Numeric part of an evidence id such as "M12". */
export function idNumber(id: string): number {
  const m = /(\d+)/.exec(id);
  return m ? Number(m[1]) : 0;
}

/** One import of a changed file, resolved to a path. */
export interface ResolvedImport {
  file: ChangedFile;
  role: FileRole;
  /** Component of the importing file. */
  from: string;
  lang: ImportLang;
  target: string;
  /** The changed component that owns the target, or null when none does. */
  owner: string | null;
}

/** The imports of the changed files, parsed and resolved once for the relationships and the neighbours. */
export function resolvedImports(
  files: readonly RelationshipFile[],
  grouping: ComponentGrouping,
  resolver: ImportResolver,
): ResolvedImport[] {
  const out: ResolvedImport[] = [];
  for (const { file, role, head } of files) {
    if (head === null || file.status === 'deleted' || !IMPORT_ROLES.has(role)) continue;
    const from = grouping.byFile.get(file.id);
    if (!from) continue;
    for (const ref of extractImports(file.path, head)) {
      for (const target of resolver.resolve(file.path, ref)) {
        if (target === file.path) continue;
        out.push({ file, role, from, lang: ref.lang, target, owner: grouping.componentForPath(target) });
      }
    }
  }
  return out;
}

export function buildRelationships(imports: readonly ResolvedImport[]): Relationship[] {
  const edges = new Map<string, Relationship>();
  for (const { file, role, from, target, owner } of imports) {
    if (!owner || owner === from || detectRole(target) === 'test') continue;
    const kind = role === 'test' ? 'tests' : 'imports';
    const key = `${from}|${owner}|${kind}`;
    if (!edges.has(key)) edges.set(key, { from, to: owner, kind, evidence: file.id });
  }
  return [...edges.values()].sort(compareRelationships);
}

/** By the number of the component it starts from, then the one it points to, then its kind. */
export function compareRelationships(
  a: Pick<Relationship, 'from' | 'to' | 'kind'>,
  b: Pick<Relationship, 'from' | 'to' | 'kind'>,
): number {
  return (
    idNumber(a.from) - idNumber(b.from) || idNumber(a.to) - idNumber(b.to) || compareOrdinal(a.kind, b.kind)
  );
}
