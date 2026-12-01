/**
 * Golden stills: the dark and light looks, drawn through the theme loader (as midnight and paper) and
 * compared with stills made before themes existed. Real browser and FFmpeg; the test skips itself
 * when either is missing.
 *
 * Only flat areas are compared (backgrounds, cards, glows, the stage gradient): pixels whose whole
 * neighbourhood is even in the golden. Text edges differ between browser builds and systems by up
 * to 80 levels, so they are left out; a colour change in a flat area is what this test catches.
 *
 * After an intended change of the look, write new goldens with MERGESTORY_UPDATE_STILLS=1.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveFfmpeg } from '../core/binaries.ts';
import { runCommand } from '../core/process.ts';
import type { RenderPlan } from '../core/render-plan.ts';
import { loadTheme } from '../core/theme.ts';
import { testConfig, testContext } from '../testing/context.ts';
import { makePng } from '../testing/png.ts';
import { locateBrowser } from './browser.ts';
import { BROWSER_ARGS, renderStillFrames } from './chromium-renderer.ts';
import { fontFacesCss } from './fonts.ts';
import { buildPageHtml, PlanPage } from './page.ts';
import { loadRuntimeBundle } from './runtime-bundle.ts';

const tools = await resolveFfmpeg(testConfig()).catch(() => null);
const browser = await locateBrowser(testConfig()).catch(() => null);
const available = tools !== null && browser !== null;

const PLANS = fileURLToPath(new URL('../../assets/preview/', import.meta.url));
const GOLDENS = fileURLToPath(new URL('../../test/fixtures/stills/', import.meta.url));
const UPDATE = process.env.MERGESTORY_UPDATE_STILLS === '1';

/**
 * Frames that show the glows, the gradients, the cards, the badges and the end card. In the templates
 * plan, 31.5 s is the before-after scene with a screenshot panel and 36 s the screenshot scene, both
 * with no highlights and no focus: they are drawn as they were before those existed.
 */
const FRAMES = {
  core: [4, 25.5, 39.5],
  templates: [4.5, 27, 31.5, 36, 41.5],
  /** The diagram of the templates plan drawn as a map: every box alike, then each changed box marked. */
  map: [7.9, 10.8],
} as const;
/** Stills are drawn at 640x360 and compared at 160x90, where a pixel is the mean of 4x4. */
const DRAWN = { width: 640, height: 360 };
const COMPARED = { width: 160, height: 90 };
/** A pixel is flat when every channel of its 3x3 neighbourhood stays within this range. */
const FLAT_RANGE = 6;

/** A sample plan in a theme. */
async function samplePlan(name: keyof typeof FRAMES, themeName: string): Promise<RenderPlan> {
  const file = name === 'map' ? 'templates' : name;
  const plan = JSON.parse(await readFile(join(PLANS, `${file}-sample.json`), 'utf8')) as RenderPlan;
  const theme = await loadTheme(themeName);
  Object.assign(plan, {
    theme: theme.base,
    colors: theme.colors,
    logo: theme.logo,
    ...DRAWN,
  });
  if (name === 'templates') {
    // A screenshot panel in the before-after scene, with the picture of the screenshot scene.
    const [compare, shot] = [plan.scenes[5]!.visual, plan.scenes[6]!.visual];
    if (compare.type !== 'before-after' || shot.type !== 'screenshot')
      throw new Error('The sample plan changed.');
    compare.before = { label: 'Before', kind: 'screenshot', image: shot.image };
    // All four badges on the first scene, so their colours are drawn too.
    plan.scenes[0]!.badges = (['simulated', 'actual', 'masked', 'reported'] as const).map((kind) => ({
      kind,
      text: '',
    }));
  }
  if (name === 'map') {
    // As the engine plans a map: all boxes on the first beat, plain arrows, and a mark for each changed box.
    const map = plan.scenes[1]!.visual;
    if (map.type !== 'architecture') throw new Error('The sample plan changed.');
    map.nodes = map.nodes.map((node) => ({ ...node, beat: 0 }));
    map.edges = map.edges.map((edge) => ({ ...edge, label: null, status: 'unchanged', beat: 0 }));
    map.marks = map.nodes
      .filter((node) => node.status !== 'unchanged')
      .map((node, index) => ({ id: node.id, beat: index + 1 }));
  }
  return plan;
}

/** RGB bytes of an image, shrunk to the compared size by averaging. */
async function pixels(file: string): Promise<Buffer> {
  const { width, height } = COMPARED;
  const result = await runCommand(tools!.ffmpeg, [
    ...['-hide_banner', '-loglevel', 'error', '-i', file],
    ...['-vf', `scale=${width}:${height}:flags=area`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
  ]);
  return result.stdoutBuffer;
}

/** Where the pure magenta of the test logo shows in a still, in compared pixels. */
async function magenta(file: string): Promise<{ count: number; left: number; right: number; top: number }> {
  const rgb = await pixels(file);
  const found = {
    count: 0,
    left: COMPARED.width,
    right: -1,
    top: COMPARED.height,
  };
  for (let i = 0; i < rgb.length / 3; i++) {
    if (rgb[i * 3]! < 200 || rgb[i * 3 + 1]! > 80 || rgb[i * 3 + 2]! < 200) continue;
    const [x, y] = [i % COMPARED.width, Math.floor(i / COMPARED.width)];
    found.count++;
    found.left = Math.min(found.left, x);
    found.right = Math.max(found.right, x);
    found.top = Math.min(found.top, y);
  }
  return found;
}

/** The box around the pure magenta pixels of a still of `size`, between the columns `from` (inclusive) and `to`. */
async function magentaBox(
  file: string,
  size: { width: number; height: number },
  [from, to]: [number, number],
): Promise<{ left: number; top: number; right: number; bottom: number }> {
  const raw = (
    await runCommand(tools!.ffmpeg, [
      ...['-hide_banner', '-loglevel', 'error', '-i', file],
      ...['-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
    ])
  ).stdoutBuffer;
  const box = { left: size.width, top: size.height, right: -1, bottom: -1 };
  for (let y = 0; y < size.height; y++) {
    for (let x = from; x < to; x++) {
      const i = (y * size.width + x) * 3;
      if (raw[i]! < 200 || raw[i + 1]! > 80 || raw[i + 2]! < 200) continue;
      box.left = Math.min(box.left, x);
      box.top = Math.min(box.top, y);
      box.right = Math.max(box.right, x);
      box.bottom = Math.max(box.bottom, y);
    }
  }
  return box;
}

/** Channel differences on the pixels that are flat in the golden and have only flat neighbours. */
function flatDifferences(golden: Buffer, candidate: Buffer): number[] {
  const { width: w, height: h } = COMPARED;
  const flat = new Uint8Array(w * h);
  const at = (x: number, y: number, c: number) => golden[(y * w + x) * 3 + c]!;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      let even = true;
      for (let c = 0; c < 3 && even; c++) {
        let lo = 255;
        let hi = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            lo = Math.min(lo, at(x + dx, y + dy, c));
            hi = Math.max(hi, at(x + dx, y + dy, c));
          }
        }
        even = hi - lo <= FLAT_RANGE;
      }
      flat[y * w + x] = even ? 1 : 0;
    }
  }
  const out: number[] = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      let inside = true;
      for (let dy = -1; dy <= 1 && inside; dy++) {
        for (let dx = -1; dx <= 1; dx++) if (!flat[(y + dy) * w + x + dx]) inside = false;
      }
      if (!inside) continue;
      const i = (y * w + x) * 3;
      for (let c = 0; c < 3; c++) out.push(Math.abs(golden[i + c]! - candidate[i + c]!));
    }
  }
  return out;
}

describe.skipIf(!available)('golden stills', () => {
  let dir: string;
  /** terminal, with a magenta logo twice as wide as it is tall. */
  let logoTheme: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mergestory-stills-'));
    logoTheme = join(dir, 'logo-theme');
    await mkdir(logoTheme);
    const theme = {
      schema: 1,
      name: 'logo',
      extends: 'terminal',
      logo: 'logo.png',
    };
    await writeFile(join(logoTheme, 'theme.json'), JSON.stringify(theme));
    await writeFile(join(logoTheme, 'logo.png'), makePng(200, 100, [255, 0, 255]));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  for (const theme of ['dark', 'light'] as const) {
    it(`draws the ${theme} look as before, through the theme loader`, async () => {
      for (const name of ['core', 'templates', 'map'] as const) {
        const times = [...FRAMES[name]];
        const out = join(dir, `${theme}-${name}`);
        const { ctx } = testContext({ home: out, runDir: out });
        const files = await renderStillFrames(await samplePlan(name, theme), times, out, ctx);
        for (const [i, file] of files.entries()) {
          const golden = join(GOLDENS, `${theme}-${name}-${times[i]!.toFixed(1)}.png`);
          if (UPDATE) {
            const { width, height } = COMPARED;
            await runCommand(tools!.ffmpeg, [
              '-loglevel',
              'error',
              '-y',
              '-i',
              file,
              '-vf',
              `scale=${width}:${height}:flags=area`,
              golden,
            ]);
            continue;
          }
          const diffs = flatDifferences(await pixels(golden), await pixels(file));
          const label = `${theme} ${name} at ${times[i]} s`;
          // Enough of the frame is compared, so a broken mask cannot pass by comparing nothing.
          expect(diffs.length / (COMPARED.width * COMPARED.height * 3), label).toBeGreaterThan(0.25);
          expect(Math.max(...diffs), label).toBeLessThanOrEqual(6);
          expect(diffs.filter((d) => d > 2).length / diffs.length, label).toBeLessThan(0.01);
        }
      }
    }, 120_000);
  }

  it("draws a theme's logo in the top bar and, larger, in the middle of the end card", async () => {
    const out = join(dir, 'logo');
    const { ctx } = testContext({ home: out, runDir: out });
    const [scene, end] = await renderStillFrames(await samplePlan('core', logoTheme), [4, 43.5], out, ctx);
    const top = await magenta(scene!);
    expect(top.count, JSON.stringify(top)).toBeGreaterThan(5);
    expect(top.right, JSON.stringify(top)).toBeLessThan(COMPARED.width / 4);
    expect(top.top, JSON.stringify(top)).toBeLessThan(COMPARED.height / 8);
    const card = await magenta(end!);
    expect(card.count, JSON.stringify(card)).toBeGreaterThan(top.count * 4);
    expect(Math.abs((card.left + card.right) / 2 - COMPARED.width / 2), JSON.stringify(card)).toBeLessThan(2);
    expect(card.top, JSON.stringify(card)).toBeGreaterThan(COMPARED.height / 8);
  }, 60_000);

  it('puts a picture that has no highlights and no focus where it always was', async () => {
    const out = join(dir, 'geometry');
    const size = { width: 1920, height: 1080 };
    // Pure magenta pictures, so that the place of each one in the frame can be measured to the pixel.
    const picture = (width: number, height: number) => ({
      src: `data:image/png;base64,${makePng(width, height, [255, 0, 255]).toString('base64')}`,
      width,
      height,
    });
    // The boxes as drawn before highlights existed: left and right panel at 31.5 s, the scene at 36 s.
    // [left, top, right, bottom] of each.
    const cases = [
      {
        image: picture(960, 600),
        want: [
          [123, 260, 896, 743],
          [1023, 260, 1796, 743],
          [541, 208, 1378, 731],
        ],
      },
      {
        image: picture(400, 800),
        want: [
          [389, 260, 630, 743],
          [1289, 260, 1530, 743],
          [822, 166, 1097, 717],
        ],
      },
    ];
    for (const [n, { image, want }] of cases.entries()) {
      const plan = Object.assign(await samplePlan('templates', 'dark'), size);
      const [compare, shot] = [plan.scenes[5]!.visual, plan.scenes[6]!.visual];
      if (compare.type !== 'before-after' || shot.type !== 'screenshot')
        throw new Error('Not the sample plan.');
      compare.before = { label: 'Before', kind: 'screenshot', image };
      compare.after = { label: 'After', kind: 'screenshot', image };
      shot.image = image;
      const { ctx } = testContext({
        home: join(out, String(n)),
        runDir: join(out, String(n)),
      });
      const [panels, scene] = await renderStillFrames(plan, [31.5, 36], join(out, String(n)), ctx);
      const found = [
        await magentaBox(panels!, size, [0, size.width / 2]),
        await magentaBox(panels!, size, [size.width / 2, size.width]),
        await magentaBox(scene!, size, [0, size.width]),
      ].map((b) => [b.left, b.top, b.right, b.bottom]);
      // Layout is in whole pixels: a picture that moved, or got a wrapper that changes its size, is off by more than the blur of an edge.
      found.flat().forEach((value, i) => {
        expect(
          Math.abs(value - want.flat()[i]!),
          `picture ${n}: ${JSON.stringify(found)}`,
        ).toBeLessThanOrEqual(1);
      });
    }
  }, 60_000);

  it('draws a theme and its logo without a single request: the page stays offline', async () => {
    const instance = await chromium.launch({
      executablePath: browser!.path,
      headless: true,
      args: BROWSER_ARGS,
    });
    try {
      const html = buildPageHtml({
        runtimeJs: await loadRuntimeBundle(),
        fontsCss: await fontFacesCss(),
      });
      const page = await PlanPage.open(instance, await samplePlan('templates', logoTheme), html);
      for (const time of FRAMES.templates) await page.seek(time);
      expect(page.blockedRequests).toBe(0);
      expect(page.pageErrors).toEqual([]);
      await page.close();
    } finally {
      await instance.close();
    }
  }, 60_000);
});
