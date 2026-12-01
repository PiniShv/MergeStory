/**
 * Render plan builder: turns a validated storyboard, the timeline and the repository into a
 * self-contained RenderPlan. Code is read from the repository here, never taken from the storyboard,
 * and every string that reaches the screen is masked first.
 */
import { cleanLabel, findEvidence } from '../analyzer/evidence.ts';
import { buildMap, isDrawable } from '../analyzer/map.ts';
import { type Config, QUALITY_PRESETS } from '../core/config.ts';
import type { RunContext } from '../core/context.ts';
import { MAP_AREA } from '../core/diagram-metrics.ts';
import { assertNotAborted, MergeStoryError } from '../core/errors.ts';
import { changeLabelOf, commitTextOf, repoLabelOf } from '../core/labels.ts';
import { shownName } from '../core/media-probe.ts';
import {
  frameDirFor,
  frameDirForStep,
  PANEL_CLIP_DELAY_SEC,
  RECORDING_FPS,
  SCENE_CLIP_START_SEC,
  scenePanelStarts,
} from '../core/recording-frames.ts';
import type {
  ArchitectureResolved,
  BadgeKind,
  BeforeAfterResolved,
  ChecklistResolved,
  CodeResolved,
  FilesResolved,
  FrameSet,
  PlannedScene,
  RenderPlan,
  ReproResolved,
  ResolvedCode,
  ResolvedImage,
  ResolvedPanel,
  ResolvedVisual,
  ScreenshotResolved,
} from '../core/render-plan.ts';
import { maskPrivateReport } from '../core/secrets.ts';
import { isJoined } from '../core/source-views.ts';
import { BACKING_EVIDENCE_KINDS } from '../core/storyboard-facts.ts';
import {
  type CodeRefInput,
  type Highlight,
  type Panel,
  type PictureBox,
  type Scene,
  STORYBOARD_LIMITS,
  type Storyboard,
  type Visual,
} from '../core/storyboard-schema.ts';
import { collapseLineRange, compareOrdinal, dedupeRefs } from '../core/text.ts';
import type { ResolvedTheme } from '../core/theme.ts';
import type {
  Analysis,
  CaptionCue,
  ChangeSet,
  ContextInputs,
  EvidenceItem,
  RepoReader,
  ScreenshotInput,
  Timeline,
  TimelineScene,
} from '../core/types.ts';
import { ENGINE_VERSION } from '../version.ts';
import { CodeResolver, type FocusRange, type MaskedLines, maskLines } from './code.ts';
import { loadScreenshot, type ScreenshotHiding } from './image.ts';
import { layoutArchitecture } from './layout.ts';
import type { ExtractedFrames } from './recording-frames.ts';

export interface BuildPlanInput {
  storyboard: Storyboard;
  timeline: Timeline;
  cues: CaptionCue[];
  changeSet: ChangeSet;
  analysis: Analysis;
  inputs: ContextInputs;
  reader: RepoReader;
  config: Config;
  /** The video theme (core/theme.ts loadTheme). */
  theme: ResolvedTheme;
  /** The extracted frames of the recordings that the storyboard shows, by folder (see extractStoryboardFrames). */
  frames?: ReadonlyMap<string, ExtractedFrames>;
  /** The screenshots that the storyboard shows, already loaded (see loadStoryboardScreenshots). Any other one is loaded when it is needed. */
  images?: ReadonlyMap<string, ResolvedImage>;
}

/** Rows shown in the changed-files visual; the rest is summarised as a count. */
export const MAX_FILE_ROWS = 16;
const MAX_REFS = 3;

export const OUTRO_TAGLINE = 'Every change has a story.';
export const OUTRO_DISCLAIMER = 'This video explains the change. It does not replace code review.';

// ---------------------------------------------------------------------------
// Masking of on-screen text
// ---------------------------------------------------------------------------

interface Scrubber {
  text(value: string): string;
  maybe(value: string | null): string | null;
  /** How many things were masked so far. */
  count(): number;
}

/** Secrets are always masked; e-mail addresses too unless privacy.maskEmails is off. */
function createScrubber(maskEmail: boolean): Scrubber {
  let masked = 0;
  const text = (value: string): string => {
    const report = maskPrivateReport(value, { maskEmails: maskEmail });
    masked += report.secrets + (report.emailsChanged ? 1 : 0);
    return report.text;
  };
  return { text, maybe: (value) => (value === null ? null : text(value)), count: () => masked };
}

const beatIndex = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0);

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

/** "src/a.ts:8-12" for a code reference. A path is on-screen text too, so it is masked. */
const codeLabel = (ref: CodeRefInput, scrub: Scrubber): string =>
  scrub.text(collapseLineRange(`${ref.path}:${ref.startLine}-${ref.endLine}`));

// ---------------------------------------------------------------------------
// Visual resolution
// ---------------------------------------------------------------------------

interface Environment {
  config: Config;
  changeSet: ChangeSet;
  analysis: Analysis;
  inputs: ContextInputs;
  resolver: CodeResolver;
  images: Map<string, Promise<ResolvedImage>>;
  frames: ReadonlyMap<string, ExtractedFrames>;
  signal: AbortSignal;
  /** Each log with its secrets masked, once. */
  logs: Map<string, MaskedLines>;
}

/** The scene being resolved: its frame folders are named by its place in the storyboard (from 1), and a panel appears at a time that follows its beats. */
interface SceneRef {
  number: number;
  startSec: number;
  beats: PlannedScene['beats'];
}

interface ResolvedScene {
  visual: ResolvedVisual;
  /** Code in this scene had secrets masked, or a capture that it shows has hidden regions. */
  codeMasked: boolean;
  /** Labels of the scene's own code references, shown before cited evidence. */
  codeLabels: string[];
  simulated: string | null;
  actual: boolean;
  /** The scene shows a recording. */
  recorded: boolean;
  /** The scene shows steps that their author reported (a reproduction). */
  reported?: boolean;
  /** The scene shows real lines of a supplied log. */
  realOutput: boolean;
}

/** The frame set of one use of a recording, with the scene second at which the clip starts. */
function frameSetAt(env: Environment, dir: string, startSec: number, speed: number): FrameSet {
  const made = env.frames.get(dir);
  if (!made) {
    throw new MergeStoryError('INTERNAL', `The frames of a recording were not extracted (${dir}).`, {
      hint: 'Extract the frames of the storyboard before the render plan is built.',
    });
  }
  return { ...made, fps: RECORDING_FPS, startSec, speed };
}

const frameSetFor = (
  env: Environment,
  sceneNumber: number,
  side: 'before' | 'after' | null,
  startSec: number,
  speed: number,
): FrameSet => frameSetAt(env, frameDirFor(sceneNumber, side), startSec, speed);

/** The marks that a picture gets: left out of the plan when there are none, so older plans do not change. */
function marksOf(
  visual: { highlights: readonly Highlight[]; focus?: PictureBox | null },
  scrub: Scrubber,
): Pick<ScreenshotResolved, 'highlights' | 'focus'> {
  const { highlights, focus } = visual;
  return {
    ...(highlights.length > 0
      ? {
          highlights: highlights.map((hl) => ({
            x: hl.x,
            y: hl.y,
            w: hl.w,
            h: hl.h,
            label: scrub.maybe(hl.label),
            beat: beatIndex(hl.beat),
          })),
        }
      : {}),
    ...(focus ? { focus: { x: focus.x, y: focus.y, w: focus.w, h: focus.h } } : {}),
  };
}

function screenshotFor(env: Environment, id: string): Promise<ResolvedImage> {
  let pending = env.images.get(id);
  if (!pending) {
    const input = env.inputs.screenshots.find((s) => s.id === id);
    if (!input) {
      throw new MergeStoryError('STORYBOARD_INVALID', `The storyboard uses an unknown screenshot id: ${id}`, {
        hint: 'Screenshots must be passed with the run context; ids look like SS1.',
      });
    }
    pending = loadScreenshot(
      input.path,
      env.config,
      screenshotName(id, input.path),
      hidingOf(input, env.signal),
    );
    env.images.set(id, pending);
  }
  return pending;
}

/** The regions to hide in a screenshot, or nothing when it has none. */
function hidingOf(input: ScreenshotInput, signal?: AbortSignal): ScreenshotHiding | undefined {
  return input.hidden && input.hidden.length > 0
    ? { id: input.id, regions: input.hidden, signal }
    : undefined;
}

/** Whether the capture (a screenshot or a recording id) has regions that are hidden. */
const hasHidden = (env: Environment, id: string): boolean =>
  ([...env.inputs.screenshots, ...env.inputs.recordings].find((item) => item.id === id)?.hidden?.length ??
    0) > 0;

/** The name that a message calls a screenshot by. */
function screenshotName(id: string, path: string): string {
  return `Screenshot ${id} (${shownName(path)})`;
}

/**
 * Load every screenshot that the storyboard shows, one time, so that a picture that cannot be used
 * stops the run before any speech is paid for. An id that is not in the run is left for the plan to refuse.
 */
export async function loadStoryboardScreenshots(
  storyboard: Storyboard,
  inputs: ContextInputs,
  config: Config,
  signal?: AbortSignal,
): Promise<Map<string, ResolvedImage>> {
  const ids = new Set<string>();
  for (const { visual } of storyboard.scenes) {
    if (visual.type === 'screenshot') ids.add(visual.screenshotId);
    else if (visual.type === 'repro') {
      // The picture of a shown step comes from the supplied reproduction, never from the storyboard.
      for (const { step } of visual.steps) {
        const id = inputs.repro?.steps[step - 1]?.screenshotId;
        if (id) ids.add(id);
      }
    } else if (visual.type === 'before-after') {
      // Only a screenshot panel draws its picture; another kind of panel may still carry an old id.
      for (const panel of [visual.before, visual.after]) {
        if (panel.kind === 'screenshot' && panel.screenshotId) ids.add(panel.screenshotId);
      }
    }
  }
  const out = new Map<string, ResolvedImage>();
  for (const id of ids) {
    const input = inputs.screenshots.find((s) => s.id === id);
    if (input) {
      out.set(
        id,
        await loadScreenshot(input.path, config, screenshotName(id, input.path), hidingOf(input, signal)),
      );
    }
  }
  return out;
}

/** A log line is cut to this many characters (with "…"), so that it never wraps in the code window. */
const LOG_LINE_COLS = 110;

/** The lines of a `log` visual as a code view holds them: masked, tabs as spaces, long lines cut. */
function shownLog(
  visual: Extract<Visual, { type: 'log' }>,
  env: Environment,
  scrub: Scrubber,
): { code: ResolvedCode; masked: boolean } {
  const log = env.inputs.logs.find((l) => l.id === visual.logId);
  const last = Math.min(visual.endLine, log?.lines.length ?? 0);
  if (!log || visual.startLine < 1 || visual.startLine > last) {
    throw new MergeStoryError(
      'STORYBOARD_INVALID',
      `The storyboard shows lines that are not in the log ${visual.logId}.`,
      {
        hint: 'Show a range of a log that was passed with the run context; ids look like L1.',
      },
    );
  }
  let masks = env.logs.get(log.id);
  if (!masks) {
    masks = maskLines(log.lines);
    env.logs.set(log.id, masks);
  }
  const lines: ResolvedCode['lines'] = [];
  for (let n = visual.startLine; n <= last; n++) {
    const text = scrub.text((masks.lines[n - 1] ?? '').replace(/\t/g, '    '));
    const chars = [...text];
    const cut = chars.length > LOG_LINE_COLS ? `${chars.slice(0, LOG_LINE_COLS - 1).join('')}…` : text;
    lines.push({ kind: 'ctx', oldNumber: null, newNumber: n, tokens: [{ t: cut, c: null, s: 0 }] });
  }
  const masked = masks.flags.slice(visual.startLine - 1, last).some(Boolean);
  return {
    code: { path: scrub.text(log.caption), language: 'log', side: 'head', lines, masked, truncated: false },
    masked,
  };
}

type FilesVisual = Extract<Visual, { type: 'files' }>;
type MapVisual = Extract<Visual, { type: 'map' }>;

/**
 * A map is a diagram drawn from the analysis: every box and arrow comes from it, and the storyboard
 * only says when each changed box is marked. A map too small to say anything shows the changed files.
 */
function resolveMap(
  visual: MapVisual,
  env: Environment,
  scrub: Scrubber,
): ArchitectureResolved | FilesResolved {
  const map = buildMap(env.analysis);
  if (!isDrawable(map)) return resolveFiles({ type: 'files', highlightPaths: [], caption: null }, env, scrub);
  const layout = layoutArchitecture(
    {
      type: 'architecture',
      direction: 'LR',
      nodes: map.boxes.map((box) => ({
        id: box.id,
        label: scrub.text(box.name),
        detail: box.path === box.name || box.path === '.' ? null : scrub.text(box.path),
        kind: box.kind,
        status: box.status,
        beat: 0,
        evidence: [],
      })),
      edges: map.arrows.map((arrow) => ({
        from: arrow.from,
        to: arrow.to,
        label: null,
        status: 'unchanged',
        beat: 0,
      })),
    },
    MAP_AREA,
  );
  const changed = new Set(map.boxes.filter((box) => box.status !== 'unchanged').map((box) => box.id));
  const marks = visual.marks
    .filter((mark) => changed.has(mark.id))
    .map((mark) => ({ id: mark.id, beat: beatIndex(mark.beat) }));
  return { type: 'architecture', ...layout, marks };
}

function resolveFiles(visual: FilesVisual, env: Environment, scrub: Scrubber): FilesResolved {
  const { changeSet, analysis } = env;
  const insights = new Map(analysis.files.map((f) => [f.fileId, f]));
  const components = new Map<string, string>();
  for (const component of analysis.components) {
    for (const fileId of component.fileIds) components.set(fileId, component.name);
  }
  const highlight = new Set(visual.highlightPaths);
  const entries = changeSet.files.map((file) => {
    const insight = insights.get(file.id);
    return {
      file,
      component: components.get(file.id) ?? 'Other',
      highlighted: highlight.has(file.path) || (file.oldPath !== null && highlight.has(file.oldPath)),
      trivial: insight?.trivial ?? false,
      importance: insight?.importance ?? 0,
    };
  });
  entries.sort(
    (a, b) =>
      Number(b.highlighted) - Number(a.highlighted) ||
      Number(a.trivial) - Number(b.trivial) ||
      b.importance - a.importance ||
      b.file.additions + b.file.deletions - (a.file.additions + a.file.deletions) ||
      compareOrdinal(a.file.path, b.file.path),
  );
  const shown = entries.slice(0, MAX_FILE_ROWS);

  // Groups appear in the order of their best-ranked file; "Other" is always last.
  const groups = new Map<string, FilesResolved['groups'][number]['files']>();
  for (const entry of shown) {
    const rows = groups.get(entry.component) ?? [];
    rows.push({
      path: scrub.text(entry.file.path),
      status: entry.file.status,
      additions: entry.file.additions,
      deletions: entry.file.deletions,
      highlighted: entry.highlighted,
      trivial: entry.trivial,
    });
    groups.set(entry.component, rows);
  }
  const ordered = [...groups.entries()].sort(([a], [b]) => Number(a === 'Other') - Number(b === 'Other'));
  const totals = { ...changeSet.stats };
  return {
    type: 'files',
    caption: scrub.maybe(visual.caption),
    totals,
    groups: ordered.map(([component, files]) => ({ component: scrub.text(component), files })),
    hiddenCount: Math.max(0, totals.files - shown.length),
  };
}

function checklistRef(ref: CodeRefInput | null, scrub: Scrubber): string | null {
  return ref ? codeLabel(ref, scrub) : null;
}

/** Read the lines a code reference points at. The path in the header of the code view is masked too. */
async function resolveCodeRef(
  ref: CodeRefInput,
  mode: 'snippet' | 'diff',
  focus: readonly FocusRange[],
  env: Environment,
  scrub: Scrubber,
): Promise<ResolvedCode> {
  const code = await env.resolver.resolve(ref, mode, focus);
  return { ...code, path: scrub.text(code.path) };
}

/** Keep focus ranges that fall on lines that are actually shown, clamped to those lines. */
function clampFocus(focus: CodeResolved['focus'], code: CodeResolved['code']): CodeResolved['focus'] {
  const numbers = code.lines
    .map((line) => (code.side === 'head' ? line.newNumber : line.oldNumber))
    .filter((n): n is number => n !== null);
  if (numbers.length === 0) return [];
  const low = Math.min(...numbers);
  const high = Math.max(...numbers);
  const out: CodeResolved['focus'] = [];
  for (const range of focus) {
    const startLine = Math.max(range.startLine, low);
    const endLine = Math.min(range.endLine, high);
    if (startLine > endLine) continue;
    out.push({ ...range, startLine, endLine });
  }
  return out;
}

type ReproVisual = Extract<Visual, { type: 'repro' }>;

/** The shown steps of the supplied reproduction. Their words, results and captures come from it, never from the storyboard. */
async function resolveRepro(
  visual: ReproVisual,
  env: Environment,
  scrub: Scrubber,
  scene: SceneRef,
): Promise<ReproResolved> {
  const { repro } = env.inputs;
  if (!repro) {
    throw new MergeStoryError(
      'STORYBOARD_INVALID',
      'The storyboard shows a reproduction, but none was supplied.',
      {
        hint: 'Pass the reproduction with --repro-file (or repro.json for the agent commands).',
      },
    );
  }
  const steps: ReproResolved['steps'] = [];
  for (const { step, beat } of visual.steps) {
    const source = repro.steps[step - 1];
    if (!source) {
      throw new MergeStoryError(
        'STORYBOARD_INVALID',
        `The storyboard shows reproduction step ${step}, which does not exist.`,
        {
          hint: `The supplied reproduction has ${repro.steps.length} steps.`,
        },
      );
    }
    const thumb: ReproResolved['steps'][number]['thumb'] = source.screenshotId
      ? { kind: 'screenshot', image: await screenshotFor(env, source.screenshotId) }
      : source.recordingId
        ? { kind: 'recording', frames: frameSetAt(env, frameDirForStep(scene.number, step), 0, 1) }
        : null;
    steps.push({
      number: step,
      text: scrub.text(source.text),
      result: source.result,
      beat: beatIndex(beat),
      thumb,
    });
  }
  return {
    type: 'repro',
    title: scrub.text(repro.title),
    environment: scrub.maybe(repro.environment),
    steps,
  };
}

async function resolvePanel(
  panel: Panel,
  side: 'before' | 'after',
  env: Environment,
  scrub: Scrubber,
  scene: SceneRef,
): Promise<{ panel: ResolvedPanel; masked: boolean }> {
  const label = scrub.text(panel.label);
  switch (panel.kind) {
    case 'code': {
      if (!panel.codeRef) {
        throw new MergeStoryError(
          'STORYBOARD_INVALID',
          `The "${panel.label}" panel is a code panel without a code reference.`,
          {
            hint: 'Give the panel a codeRef, or change its kind.',
          },
        );
      }
      const code = await resolveCodeRef(panel.codeRef, 'snippet', [], env, scrub);
      return { panel: { label, kind: 'code', code }, masked: code.masked };
    }
    case 'bullets':
      return {
        panel: { label, kind: 'bullets', bullets: panel.bullets.map((b) => scrub.text(b)) },
        masked: false,
      };
    case 'terminal':
      return {
        panel: {
          label,
          kind: 'terminal',
          terminal: panel.terminal.map((l) => ({
            kind: l.kind,
            text: scrub.text(l.text),
            beat: beatIndex(l.beat),
          })),
        },
        masked: false,
      };
    case 'screenshot': {
      if (!panel.screenshotId) {
        throw new MergeStoryError(
          'STORYBOARD_INVALID',
          `The "${panel.label}" panel is a screenshot panel without a screenshot id.`,
          {
            hint: 'Give the panel a screenshotId (for example SS1), or change its kind.',
          },
        );
      }
      const image = await screenshotFor(env, panel.screenshotId);
      return {
        panel: { label, kind: 'screenshot', image, ...marksOf(panel, scrub) },
        masked: hasHidden(env, panel.screenshotId),
      };
    }
    case 'recording': {
      if (!panel.recordingId) {
        throw new MergeStoryError(
          'STORYBOARD_INVALID',
          `The "${panel.label}" panel is a recording panel without a recording id.`,
          { hint: 'Give the panel a recordingId (for example RC1), or change its kind.' },
        );
      }
      const startSec = Math.round((scenePanelStarts(scene)[side] + PANEL_CLIP_DELAY_SEC) * 1000) / 1000;
      return {
        panel: { label, kind: 'recording', frames: frameSetFor(env, scene.number, side, startSec, 1) },
        masked: hasHidden(env, panel.recordingId),
      };
    }
    default:
      panel.kind satisfies never;
      throw new MergeStoryError('INTERNAL', 'A panel has an unknown kind.');
  }
}

async function resolveVisual(
  visual: Visual,
  env: Environment,
  scrub: Scrubber,
  scene: SceneRef,
): Promise<ResolvedScene> {
  const base = {
    codeMasked: false,
    codeLabels: [] as string[],
    simulated: null as string | null,
    actual: false,
    recorded: false,
    realOutput: false,
  };
  switch (visual.type) {
    case 'title':
      return {
        ...base,
        visual: {
          type: 'title',
          kicker: scrub.maybe(visual.kicker),
          heading: scrub.text(visual.heading),
          subheading: scrub.maybe(visual.subheading),
          chips: visual.chips.slice(0, STORYBOARD_LIMITS.maxChips).map((c) => scrub.text(c)),
        },
      };
    case 'mission':
      return {
        ...base,
        visual: {
          type: 'mission',
          problem: scrub.text(visual.problem),
          goal: scrub.text(visual.goal),
          points: visual.points.map((p) => ({ text: scrub.text(p.text), beat: beatIndex(p.beat) })),
        },
      };
    case 'files':
      return { ...base, visual: resolveFiles(visual, env, scrub) };
    case 'architecture': {
      const clean = {
        ...visual,
        nodes: visual.nodes.map((n) => ({
          ...n,
          label: scrub.text(n.label),
          detail: scrub.maybe(n.detail),
          beat: beatIndex(n.beat),
        })),
        edges: visual.edges.map((e) => ({ ...e, label: scrub.maybe(e.label), beat: beatIndex(e.beat) })),
      };
      return {
        ...base,
        visual: { type: 'architecture', ...layoutArchitecture(clean) },
      };
    }
    case 'map':
      return { ...base, visual: resolveMap(visual, env, scrub) };
    case 'flow':
      return {
        ...base,
        visual: {
          type: 'flow',
          actors: visual.actors.map((a) => ({ id: a.id, label: scrub.text(a.label), kind: a.kind })),
          steps: visual.steps.map((s) => ({
            from: s.from,
            to: s.to,
            label: scrub.text(s.label),
            detail: scrub.maybe(s.detail),
            kind: s.kind,
            beat: beatIndex(s.beat),
          })),
        },
      };
    case 'code': {
      const focusIn = visual.focus.map((f) => ({ startLine: f.startLine, endLine: f.endLine }));
      const code = await resolveCodeRef(visual.ref, visual.mode, focusIn, env, scrub);
      const resolvedFocus = clampFocus(
        visual.focus.map((f) => ({
          startLine: f.startLine,
          endLine: f.endLine,
          note: scrub.maybe(f.note),
          beat: beatIndex(f.beat),
        })),
        code,
      );
      const hasChanges = code.lines.some((l) => l.kind !== 'ctx');
      return {
        ...base,
        codeMasked: code.masked,
        codeLabels: [codeLabel(visual.ref, scrub)],
        visual: {
          type: 'code',
          mode: visual.mode === 'diff' && hasChanges ? 'diff' : 'snippet',
          code,
          focus: resolvedFocus,
          caption: scrub.maybe(visual.caption),
        },
      };
    }
    case 'before-after': {
      const before = await resolvePanel(visual.before, 'before', env, scrub, scene);
      const after = await resolvePanel(visual.after, 'after', env, scrub, scene);
      const panels = [after, before];
      const resolved: BeforeAfterResolved = {
        type: 'before-after',
        before: before.panel,
        after: after.panel,
        caption: scrub.maybe(visual.caption),
      };
      return {
        ...base,
        visual: resolved,
        codeMasked: panels.some((p) => p.masked),
        codeLabels: [visual.after, visual.before].flatMap((p) =>
          p.kind === 'code' && p.codeRef ? [codeLabel(p.codeRef, scrub)] : [],
        ),
        simulated: panels.some((p) => p.panel.kind === 'terminal') ? 'Simulated output' : null,
        actual: panels.some((p) => p.panel.kind === 'screenshot'),
        recorded: panels.some((p) => p.panel.kind === 'recording'),
      };
    }
    case 'terminal':
      return {
        ...base,
        simulated: 'Simulated output',
        visual: {
          type: 'terminal',
          title: scrub.text(visual.title),
          lines: visual.lines.map((l) => ({
            kind: l.kind,
            text: scrub.text(l.text),
            beat: beatIndex(l.beat),
          })),
        },
      };
    case 'browser':
      return {
        ...base,
        simulated: 'Simulated screen',
        visual: {
          type: 'browser',
          url: scrub.text(visual.url),
          pageTitle: scrub.text(visual.pageTitle),
          blocks: visual.blocks.map((b) => ({
            kind: b.kind,
            text: scrub.text(b.text),
            items: b.items.map((i) => scrub.text(i)),
            emphasis: b.emphasis,
            beat: beatIndex(b.beat),
          })),
        },
      };
    case 'checklist': {
      const resolved: ChecklistResolved = {
        type: 'checklist',
        items: visual.items.map((item) => ({
          title: scrub.text(item.title),
          detail: scrub.text(item.detail),
          severity: item.severity,
          refLabel: checklistRef(item.ref, scrub),
          beat: beatIndex(item.beat),
        })),
      };
      return { ...base, visual: resolved };
    }
    case 'bullets':
      return {
        ...base,
        visual: {
          type: 'bullets',
          heading: scrub.maybe(visual.heading),
          items: visual.items.map((i) => ({ text: scrub.text(i.text), beat: beatIndex(i.beat) })),
        },
      };
    case 'screenshot':
      return {
        ...base,
        actual: true,
        codeMasked: hasHidden(env, visual.screenshotId),
        visual: {
          type: 'screenshot',
          image: await screenshotFor(env, visual.screenshotId),
          caption: scrub.maybe(visual.caption),
          ...marksOf(visual, scrub),
        },
      };
    case 'summary':
      return {
        ...base,
        visual: {
          type: 'summary',
          points: visual.points.map((p) => ({ text: scrub.text(p.text), beat: beatIndex(p.beat) })),
          closing: scrub.maybe(visual.closing),
        },
      };
    case 'recording':
      return {
        ...base,
        recorded: true,
        codeMasked: hasHidden(env, visual.recordingId),
        visual: {
          type: 'recording',
          frames: frameSetFor(env, scene.number, null, SCENE_CLIP_START_SEC, visual.speed ?? 1),
          caption: scrub.maybe(visual.caption),
          ...marksOf(visual, scrub),
        },
      };
    case 'repro': {
      const resolved = await resolveRepro(visual, env, scrub, scene);
      const thumbs = resolved.steps.flatMap((s) => (s.thumb ? [s.thumb.kind] : []));
      const shown = visual.steps.map(({ step }) => env.inputs.repro?.steps[step - 1]);
      return {
        ...base,
        codeMasked: shown.some((s) =>
          [s?.screenshotId, s?.recordingId].some((id) => id && hasHidden(env, id)),
        ),
        visual: resolved,
        reported: true,
        actual: thumbs.includes('screenshot'),
        recorded: thumbs.includes('recording'),
      };
    }
    case 'log': {
      const shown = shownLog(visual, env, scrub);
      return {
        ...base,
        codeMasked: shown.masked,
        realOutput: true,
        visual: {
          type: 'log',
          code: shown.code,
          focus: clampFocus(
            visual.focus.map((f) => ({
              startLine: f.startLine,
              endLine: f.endLine,
              note: scrub.maybe(f.note),
              beat: beatIndex(f.beat),
            })),
            shown.code,
          ),
          caption: scrub.maybe(visual.caption),
        },
      };
    }
    default:
      visual satisfies never;
      throw new MergeStoryError('INTERNAL', 'A scene has an unknown visual type.');
  }
}

// ---------------------------------------------------------------------------
// Scenes
// ---------------------------------------------------------------------------

/** Evidence ids cited by a scene: narration first, then the ids attached to visual elements. */
function citedEvidence(scene: Scene): string[] {
  const ids = scene.narration.flatMap((line) => line.evidence);
  const visual = scene.visual;
  if (visual.type === 'architecture') ids.push(...visual.nodes.flatMap((n) => n.evidence));
  else if (visual.type === 'map') ids.push(...visual.marks.map((mark) => mark.id));
  else if (visual.type === 'flow') ids.push(...visual.steps.flatMap((s) => s.evidence));
  else if (visual.type === 'checklist') ids.push(...visual.items.flatMap((i) => i.evidence));
  return ids;
}

/**
 * The chip text of an evidence item, built from its structured path, lines and symbol name, because
 * `label` may already be cut. The runtime shortens the chip once, at render time.
 */
export function chipOf(item: EvidenceItem): string {
  const clean = (text: string): string => cleanLabel(text, Number.MAX_SAFE_INTEGER);
  if (item.kind === 'file' && item.path) return clean(item.path);
  if ((item.kind === 'hunk' || item.kind === 'symbol') && item.ref) {
    const { path, startLine, endLine } = item.ref;
    const where = collapseLineRange(`${clean(path)}:${startLine}-${endLine}`);
    if (item.kind === 'hunk') return where;
    const at = item.label.indexOf(' (');
    return at > 0 ? `${item.label.slice(0, at)} (${where})` : where;
  }
  return collapseLineRange(item.label);
}

function sceneRefs(scene: Scene, codeLabels: string[], evidence: Map<string, EvidenceItem>): string[] {
  const cited: string[] = [];
  for (const id of citedEvidence(scene)) {
    const item = findEvidence(evidence, id);
    if (item && (BACKING_EVIDENCE_KINDS.includes(item.kind) || item.kind === 'log')) cited.push(chipOf(item));
  }
  return dedupeRefs(codeLabels, cited, MAX_REFS);
}

function sceneBadges(scene: Scene, resolved: ResolvedScene, masked: boolean): PlannedScene['badges'] {
  const badges: { kind: BadgeKind; text: string }[] = [];
  if (resolved.simulated) badges.push({ kind: 'simulated', text: resolved.simulated });
  if (resolved.actual) badges.push({ kind: 'actual', text: 'Actual screenshot' });
  if (resolved.recorded) badges.push({ kind: 'actual', text: 'Recorded' });
  if (resolved.reported) badges.push({ kind: 'reported', text: 'Reported steps' });
  if (resolved.realOutput) badges.push({ kind: 'actual', text: 'Real output' });
  if (masked) badges.push({ kind: 'masked', text: 'Sensitive data masked' });
  if (scene.narration.some((line) => line.evidence.some((id) => /^T\d+$/.test(id)))) {
    badges.push({ kind: 'reported', text: 'Reported results' });
  }
  return badges;
}

async function planScene(
  scene: Scene,
  sceneNumber: number,
  timing: TimelineScene,
  env: Environment,
  evidence: Map<string, EvidenceItem>,
): Promise<PlannedScene> {
  const scrub = createScrubber(env.config.privacy.maskEmails);
  const beats = timing.beats.map((beat) => ({
    index: beat.index,
    startSec: beat.startSec,
    durationSec: beat.durationSec,
    text: scrub.text(scene.narration[beat.index]?.text ?? ''),
  }));
  const resolved = await resolveVisual(scene.visual, env, scrub, {
    number: sceneNumber,
    startSec: timing.startSec,
    beats,
  });
  const masked = resolved.codeMasked || scrub.count() > 0;
  return {
    id: scene.id,
    role: scene.role,
    title: scrub.text(scene.title),
    startSec: timing.startSec,
    durationSec: timing.durationSec,
    transitionIn: {
      type: timing.transitionSec > 0 ? scene.transition : 'none',
      durationSec: timing.transitionSec,
    },
    beats,
    visual: resolved.visual,
    refs: sceneRefs(scene, resolved.codeLabels, evidence),
    badges: sceneBadges(scene, resolved, masked),
  };
}

/**
 * Build the render plan: quality preset, theme, labels, captions, chapters, one planned scene per
 * storyboard scene (code, diagrams and screenshots resolved) and the end card.
 */
export async function buildRenderPlan(input: BuildPlanInput, ctx: RunContext): Promise<RenderPlan> {
  const { storyboard, timeline, changeSet, analysis, inputs, reader, config, theme } = input;
  const preset = QUALITY_PRESETS[config.quality];
  const env: Environment = {
    config,
    changeSet,
    analysis,
    inputs,
    resolver: new CodeResolver({ reader, changeSet, shiki: theme.shiki, logger: ctx.logger }),
    images: new Map([...(input.images ?? [])].map(([id, image]) => [id, Promise.resolve(image)])),
    frames: input.frames ?? new Map(),
    signal: ctx.signal,
    logs: new Map(),
  };
  const evidence = new Map(analysis.evidence.map((item) => [item.id, item]));
  const metaScrub = createScrubber(config.privacy.maskEmails);

  const scenes: PlannedScene[] = [];
  for (const [index, scene] of storyboard.scenes.entries()) {
    assertNotAborted(ctx.signal);
    const timing = timeline.scenes.find((t) => t.sceneId === scene.id) ?? timeline.scenes[index];
    if (!timing) {
      throw new MergeStoryError('INTERNAL', `The timeline has no entry for scene "${scene.id}".`, {
        hint: 'Build the timeline from the same storyboard that is used for the plan.',
      });
    }
    scenes.push(await planScene(scene, index + 1, timing, env, evidence));
  }

  const repoLabel = metaScrub.text(repoLabelOf(changeSet));
  const changeLabel = metaScrub.text(changeLabelOf(changeSet));
  const headShort = commitTextOf(changeSet);
  const plan: RenderPlan = {
    version: 1,
    width: preset.width,
    height: preset.height,
    fps: preset.fps,
    durationSec: timeline.durationSec,
    theme: theme.base,
    colors: theme.colors,
    ...(theme.logo && { logo: theme.logo }),
    meta: {
      title: metaScrub.text(storyboard.title),
      repoLabel,
      changeLabel,
      headShort,
      stats: { ...changeSet.stats },
      engineVersion: ENGINE_VERSION,
    },
    captions: {
      enabled: config.captions,
      cues: input.cues
        .filter((cue) => cue.endSec > cue.startSec && cue.text.trim() !== '')
        .map((cue) => ({ startSec: cue.startSec, endSec: cue.endSec, text: metaScrub.text(cue.text) })),
    },
    chapters: scenes.map((scene) => ({ title: scene.title, startSec: scene.startSec })),
    scenes,
    outro: {
      startSec: timeline.outro.startSec,
      durationSec: timeline.outro.durationSec,
      tagline: OUTRO_TAGLINE,
      lines: [
        `${repoLabel} · ${changeLabel}`,
        `${isJoined(changeSet) ? 'Commits' : 'Commit'} ${headShort}`,
        OUTRO_DISCLAIMER,
      ],
    },
  };
  ctx.logger.debug('Render plan built', {
    scenes: scenes.length,
    durationSec: plan.durationSec,
    width: plan.width,
    height: plan.height,
    fps: plan.fps,
  });
  return plan;
}
