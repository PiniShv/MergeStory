/** Import statement parsing and resolution, used to draw component-to-component relationships. */
import { mapLimit } from '../core/concurrency.ts';
import { basename, normalizePosix } from '../core/posix.ts';
import { compareOrdinal } from '../core/text.ts';
import { importSupport, languageSupport } from './languages/index.ts';
import type { ImportIndex, ImportLang, ImportRef } from './languages/types.ts';
import { isWorkspaceDir } from './roles.ts';

const MAX_PARSE_CHARS = 400_000;
const MAX_WORKSPACE_READS = 12;

/** The language of the imports in a file, or null when the analyzer does not read them. */
export function importLang(path: string): ImportLang | null {
  return languageSupport(path)?.imports?.lang ?? null;
}

/** Raw import references found in a file. Only statements that sit outside full-line comments count. */
export function extractImports(path: string, content: string): ImportRef[] {
  const imports = languageSupport(path)?.imports;
  if (!imports) return [];
  return imports.extract(content.length > MAX_PARSE_CHARS ? content.slice(0, MAX_PARSE_CHARS) : content);
}

export interface ResolverOptions {
  /** Every file path at head that the source listed, plus the changed files. Files only, never folders. */
  knownPaths: Iterable<string>;
  /** Go modules: module path and the directory holding go.mod ("" for the repository root). */
  goModules?: { module: string; dir: string }[];
  /** Workspace package name (package.json "name") to its directory. */
  packageDirs?: Map<string, string>;
}

/** Resolves import references to repository paths, through the language that made them. */
export class ImportResolver implements ImportIndex {
  readonly known: ReadonlySet<string>;
  readonly byBase = new Map<string, string[]>();
  readonly goModules: readonly { module: string; dir: string }[];
  readonly packageDirs: ReadonlyMap<string, string>;

  constructor(options: ResolverOptions) {
    this.known = new Set(options.knownPaths);
    // Longest module path first, so the most specific module wins whatever order they were found in.
    this.goModules = [...(options.goModules ?? [])].sort(
      (a, b) => b.module.length - a.module.length || compareOrdinal(a.module, b.module),
    );
    this.packageDirs = new Map(
      [...(options.packageDirs ?? new Map<string, string>())].sort(([a], [b]) => compareOrdinal(a, b)),
    );
    // Pushed in place: the full listing of a large repository can hold thousands of "index.ts".
    for (const p of this.known) {
      const b = basename(p);
      const list = this.byBase.get(b);
      if (list) list.push(p);
      else this.byBase.set(b, [p]);
    }
  }

  firstKnown(candidates: readonly string[]): string | null {
    for (const c of candidates) {
      const n = normalizePosix(c);
      if (n !== null && this.known.has(n)) return n;
    }
    return null;
  }

  resolve(importer: string, ref: ImportRef): string[] {
    return importSupport(ref.lang)?.resolve(importer, ref, this) ?? [];
  }
}

export interface ResolverOptionsInput {
  /** Directories of the components of the change; the workspace ones among them are read first. */
  componentPaths: readonly string[];
  /** Every file path at head that the source listed: the other workspaces with a manifest are read after them. */
  paths: readonly string[];
  /** Which manifests are worth reading: package.json for "js", go.mod for "go". */
  languages: ReadonlySet<ImportLang>;
  /** A workspace manifest need not be part of the change, so no changed file carries a verdict for it: this decides whether it is asked for at all. */
  isExcluded: (path: string) => boolean;
  /** Reads a file at head; null when it does not exist. */
  readHead: (path: string) => Promise<string | null>;
  concurrency: number;
}

/** The workspace folders that the listing shows with a manifest of these languages, in code-point order. */
function listedWorkspaces(paths: readonly string[], languages: ReadonlySet<ImportLang>): string[] {
  const manifests = new Set([
    ...(languages.has('js') ? ['package.json'] : []),
    ...(languages.has('go') ? ['go.mod'] : []),
  ]);
  const dirs = new Set<string>();
  for (const path of paths) {
    const slash = path.lastIndexOf('/');
    const dir = path.slice(0, slash);
    if (slash > 0 && manifests.has(path.slice(slash + 1)) && isWorkspaceDir(dir)) dirs.add(dir);
  }
  return [...dirs].sort(compareOrdinal);
}

/**
 * Workspace package names and Go modules, read from the manifests of the workspace directories: those of
 * the change first, then the other listed ones, so a change can import an unchanged package by its name.
 * The results follow the order of the directories, so the same change always resolves the same way;
 * when two workspaces share a package name, the first one keeps it. `skipped` counts the workspaces
 * that the cap on reads left out.
 */
export async function loadResolverOptions(
  input: ResolverOptionsInput,
): Promise<Required<Pick<ResolverOptions, 'goModules' | 'packageDirs'>> & { skipped: number }> {
  const { readHead, concurrency } = input;
  const candidates = [
    ...new Set([
      ...input.componentPaths.filter(isWorkspaceDir),
      ...listedWorkspaces(input.paths, input.languages),
    ]),
  ].filter((p) => !input.isExcluded(`${p}/package.json`) && !input.isExcluded(`${p}/go.mod`));
  const dirs = candidates.slice(0, MAX_WORKSPACE_READS);
  const [names, modules] = await Promise.all([
    input.languages.has('js')
      ? mapLimit(dirs, concurrency, async (dir) => {
          const text = await readHead(`${dir}/package.json`);
          try {
            const name = (JSON.parse(text ?? 'null') as { name?: unknown } | null)?.name;
            return typeof name === 'string' && name ? name : null;
          } catch {
            return null; // not JSON: ignore
          }
        })
      : [],
    input.languages.has('go')
      ? mapLimit(['', ...dirs], concurrency, async (dir) => {
          const text = await readHead(dir ? `${dir}/go.mod` : 'go.mod');
          return text ? (/^module\s+(\S+)/m.exec(text)?.[1] ?? null) : null;
        })
      : [],
  ]);
  const packageDirs = new Map<string, string>();
  names.forEach((name, i) => {
    if (name && !packageDirs.has(name)) packageDirs.set(name, dirs[i] as string);
  });
  const goDirs = ['', ...dirs];
  const goModules = modules.flatMap((module, i) => (module ? [{ module, dir: goDirs[i] as string }] : []));
  return { goModules, packageDirs, skipped: candidates.length - dirs.length };
}
