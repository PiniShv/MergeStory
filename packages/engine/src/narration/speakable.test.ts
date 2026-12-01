import { describe, expect, it } from 'vitest';
import { identifierToWords, toSpokenText, toSpokenTextFor } from './speakable.ts';

function cases(table: [input: string, expected: string][]): void {
  for (const [input, expected] of table) {
    it(`${JSON.stringify(input)} -> ${JSON.stringify(expected)}`, () => {
      expect(toSpokenText(input)).toBe(expected);
    });
  }
}

describe('toSpokenText: markup', () => {
  cases([
    ['**Bold** and *italic* and `code`', 'Bold and italic and code'],
    ['Uses `fetchWithRetry` now', 'Uses fetch With Retry now'],
    ['See [the docs](https://example.com/docs) now', 'See the docs now'],
    ['![diagram](a.png) shows it', 'diagram shows it'],
    ['# Heading\nBody text', 'Heading. Body text'],
    ['- first point\n- second point', 'first point. second point'],
    ['1. Parse it\n2. Run it', 'Parse it. Run it'],
    ['> quoted words', 'quoted words'],
    ['Some <b>bold</b> HTML', 'Some bold HTML'],
    ['Fish &amp; chips', 'Fish and chips'],
    ['```ts\nconst a = 1;\n```', 'const a = 1;'],
    ['~~old~~ new', 'old new'],
  ]);
});

describe('toSpokenText: abbreviations and symbols', () => {
  cases([
    ['Use retries, e.g. on timeouts', 'Use retries, for example on timeouts'],
    ['E.g. this one', 'For example this one'],
    ['It is cached, i.e. stored locally', 'It is cached, that is stored locally'],
    ['Logs, metrics, etc. are kept', 'Logs, metrics, and so on are kept'],
    ['Logs, metrics, etc., are kept', 'Logs, metrics, and so on, are kept'],
    ['It covers logs, metrics, etc. Then it stops', 'It covers logs, metrics, and so on. Then it stops'],
    ['It covers logs, metrics, etc.', 'It covers logs, metrics, and so on.'],
    ['Local vs. remote', 'Local versus remote'],
    ['a -> b', 'a to b'],
    ['a->b', 'a to b'],
    ['x => y', 'x to y'],
    ['lint && test', 'lint and test'],
    ['read || write', 'read or write'],
    ['Q&A time', 'Q and A time'],
    ['50% faster', '50 percent faster'],
    ['It takes ~5 seconds', 'It takes about 5 seconds'],
    ['count == 3', 'count equals 3'],
    ['count != 3', 'count is not equal to 3'],
    ['C# and F# code', 'C sharp and F sharp code'],
  ]);
});

describe('toSpokenText: comparisons and powers', () => {
  cases([
    [
      'Status >= 500 or === 429 is retried; < 400 is not.',
      'Status is at least 500 or equals 429 is retried; less than 400 is not.',
    ],
    ['status>=500', 'status is at least 500'],
    ['It is >=500', 'It is at least 500'],
    ['count>3 and total<=10', 'count is greater than 3 and total is at most 10'],
    ['If 3 > 2 then 5 >= 5.', 'If 3 is greater than 2 then 5 is at least 5.'],
    ['attempt > limit', 'attempt is greater than limit'],
    ['a < b', 'a is less than b'],
    ['x==y and x!==z', 'x equals y and x is not equal to z'],
    ['a === b', 'a equals b'],
    ['x * 2 ** attempt', 'x times 2 to the power of attempt'],
    [
      'It returns x * 2 ** attempt, capped at 1e3.',
      'It returns x times 2 to the power of attempt, capped at 1e3.',
    ],
    ['2^attempt', '2 to the power of attempt'],
    ['Retries use 2^attempt times 250 ms.', 'Retries use 2 to the power of attempt times 250 milliseconds.'],
    ['The delay is 2**attempt seconds.', 'The delay is 2 to the power of attempt seconds.'],
    ['3 * 4', '3 times 4'],
  ]);

  it('keeps the words of a sentence that has no operator, and the emphasis of markdown', () => {
    expect(toSpokenText('**Bold** and *italic*')).toBe('Bold and italic');
    expect(toSpokenText('- first\n- second')).toBe('first. second');
    expect(toSpokenText('* star bullet\n* other')).toBe('star bullet. other');
  });

  it('does not read the brackets of a type or a menu path as a comparison', () => {
    expect(toSpokenText('Promise<Response> is returned')).toBe('Promise Response is returned');
    expect(toSpokenText('Returns Array<string>')).toBe('Returns Array string');
    expect(toSpokenText('Settings > Cities > Forecasts')).toBe('Settings Cities Forecasts');
  });

  it('does not turn a caret that starts a pattern into a power', () => {
    expect(toSpokenText('match ^foo in the text')).toBe('match foo in the text');
  });

  it('says the same thing as the caption, so the voice never states another rule', () => {
    const spoken = toSpokenText('Status >= 500 or === 429 is retried; < 400 is not.');
    for (const word of ['at least 500', 'equals 429', 'less than 400']) expect(spoken).toContain(word);
  });
});

describe('toSpokenText: times, dates and versions', () => {
  cases([
    ['The job runs at 17:00.', 'The job runs at 5 PM.'],
    ['It starts at 09:30.', 'It starts at 9 30 A-M.'],
    ['At 00:00 and at 12:00.', 'At midnight and at noon.'],
    ['On 2026-11-19 it changed.', 'On November 19, 2026 it changed.'],
    ['Version 1.0.0.52 ships.', 'Version 1 point 0 point 0 point 52 ships.'],
    ['Bump to v2.3.1, not 1.5.', 'Bump to 2 point 3 point 1, not 1.5.'],
    ['Ticket ABC-123 asks for it.', 'Ticket A-B-C-123 asks for it.'],
  ]);

  it('leaves line references, ratios, impossible dates and times with AM or PM alone', () => {
    expect(toSpokenText('See app.ts:42.')).toBe('See the app file, line 42.');
    expect(toSpokenText('A 16:9 frame, not 2026-13-40.')).toBe('A 16:9 frame, not 2026-13-40.');
    expect(toSpokenText('At 3:45 PM.')).toBe('At 3:45 PM.');
  });
});

describe('toSpokenText: issue numbers', () => {
  cases([
    ['Fixes #123', 'Fixes number 123'],
    ['See PR #42 and #7.', 'See PR number 42 and number 7.'],
    ['The #1234 issue', 'The number 1234 issue'],
  ]);
});

describe('toSpokenText: issue keys', () => {
  cases([
    ['ABC12-4567 adds the retry.', 'ABC12 4567 adds the retry.'],
    ['The fix for ABC12-4567 adds the retry.', 'The fix for ABC12 4567 adds the retry.'],
    ['This closes ABC12-4567', 'This closes ABC12 4567'],
    ['This closes ABC12-4567.', 'This closes ABC12 4567.'],
    ['It closes ABC12-4567, then A1B2-99.', 'It closes ABC12 4567, then A1B2 99.'],
    ['Is it ABC12-4567?', 'Is it ABC12 4567?'],
    ['It closes ABC12-4567 and ABC12-4568.', 'It closes ABC12 4567 and ABC12 4568.'],
    ['The retry (ABC12-4567) is back.', 'The retry (ABC12 4567) is back.'],
    ['Ticket `ABC12-4567` and **A1B2-99**', 'Ticket ABC12 4567 and A1B2 99'],
  ]);

  it('keeps the project part whole, with only a space before the number', () => {
    const spoken = toSpokenText('The fix for ABC12-4567 adds the retry.');
    expect(spoken).toContain('ABC12 4567');
    expect(spoken).not.toMatch(/A B C|ABC12,|\d-\d/);
  });

  // kokoro-js 1.2.1 deletes a comma between two digits, then reads a hyphen between two digits as "to".
  it('keeps the key a name, because the voice library rewrites a hyphen or comma between two digits', () => {
    const voiced = toSpokenText('The fix for ABC12-4567 adds a retry.')
      .replace(/(?<=\d),(?=\d)/g, '')
      .replace(/(?<=\d)-(?=\d)/g, ' to ');
    expect(voiced).toBe('The fix for ABC12 4567 adds a retry.');
  });

  it('leaves keys without a digit before the hyphen and plain ranges as they were', () => {
    expect(toSpokenText('Ticket ABC-123 asks for it.')).toBe('Ticket A-B-C-123 asks for it.');
    expect(toSpokenText('UTF-8 and SHA-256')).toBe('U-T-F-8 and SHA-256');
    expect(toSpokenText('lines 21-35')).toBe('lines 21-35');
  });

  it('leaves chained, lower-case and phone-style tokens alone, and reads FY25-26 and Q3-2026 as keys', () => {
    expect(toSpokenText('ABC12-4567-2 and abc12-4567')).toBe('ABC12-4567-2 and abc12-4567');
    expect(toSpokenText('Call 555-123-4567')).toBe('Call 555-123-4567');
    expect(toSpokenText('FY25-26 and Q3-2026')).toBe('FY25 26 and Q3 2026');
  });
});

describe('toSpokenText: units glued to numbers', () => {
  cases([
    ['It took 1.2s', 'It took 1.2 seconds'],
    ['A 340ms delay', 'A 340 milliseconds delay'],
    ['A 340 ms delay', 'A 340 milliseconds delay'],
    ['Up to 10MB', 'Up to 10 megabytes'],
    ['Up to 10mb', 'Up to 10 megabytes'],
    ['1ms and 1s and 1MB', '1 millisecond and 1 second and 1 megabyte'],
    ['About 250µs', 'About 250 microseconds'],
    ['A 30s timeout', 'A 30 seconds timeout'],
    ['Wait 5min', 'Wait 5 minutes'],
    ['Waits 2h', 'Waits 2 hours'],
    ['Audio at 48kHz', 'Audio at 48 kilohertz'],
    ['Renders at 60fps', 'Renders at 60 frames per second'],
    ['A 16px gap', 'A 16 pixels gap'],
    ['It is 2x faster', 'It is 2 times faster'],
    ['At 1920x1080', 'At 1920 by 1080'],
    ['Cache of 512KiB', 'Cache of 512 kibibytes'],
  ]);

  it('leaves decades and plain numbers alone', () => {
    expect(toSpokenText('Music from the 1990s')).toBe('Music from the 1990s');
    expect(toSpokenText('Error 429')).toBe('Error 429');
    expect(toSpokenText('30000 items')).toBe('30000 items');
    expect(toSpokenText('Version v2.1')).toBe('Version v2.1');
    expect(toSpokenText('2.5 second wait')).toBe('2.5 second wait');
    expect(toSpokenText('Percentile p99')).toBe('Percentile p99');
  });
});

describe('toSpokenText: file paths', () => {
  cases([
    ['src/weather/client.ts', 'the client file'],
    ['Edit src/weather/client.ts now', 'Edit the client file now'],
    ['Edit src/weather/client.ts.', 'Edit the client file.'],
    ['The client.ts file changed', 'The client file changed'],
    ['It lives in retry.ts', 'It lives in the retry file'],
    ['See client.test.ts', 'See the client test file'],
    ['Look at package.json', 'Look at the package file'],
    ['See package-lock.json', 'See the package lock file'],
    ['Open the README.md', 'Open the README file'],
    ['packages/engine/src/narration/index.ts:12-40', 'the index file, lines 12 to 40'],
    ['src/retry.ts:12', 'the retry file, line 12'],
    ['src/weather/fetchWithRetry.ts', 'the fetch With Retry file'],
    ['./scripts/build.mjs', 'the build file'],
    ['Edit src/core/', 'Edit the core folder'],
    ['Everything under packages/engine/src', 'Everything under the src folder'],
    ['Look in the src/utils folder', 'Look in the utils folder'],
  ]);

  it('leaves slash-separated everyday words alone, even when they look like folders', () => {
    expect(toSpokenText('Works in dev/test/prod')).toBe('Works in dev/test/prod');
    expect(toSpokenText('Handles public/private keys')).toBe('Handles public/private keys');
    expect(toSpokenText('Runs build/test steps')).toBe('Runs build/test steps');
  });

  it('leaves words joined by a slash alone', () => {
    expect(toSpokenText('A client/server design')).toBe('A client/server design');
    expect(toSpokenText('read/write access, and/or more')).toBe('read/write access, and/or more');
    expect(toSpokenText('Open 24/7')).toBe('Open 24/7');
    expect(toSpokenText('I/O heavy')).toBe('I-O heavy');
  });

  it('leaves product names, domains and routes alone', () => {
    expect(toSpokenText('Runs on Node.js')).toBe('Runs on Node.js');
    expect(toSpokenText('Built with Next.js and Vue.js')).toBe('Built with Next.js and Vue.js');
    expect(toSpokenText('Visit github.com/acme/repo')).toBe('Visit github.com/acme/repo');
    expect(toSpokenText('The page /settings/cities')).toBe('The page /settings/cities');
  });
});

describe('toSpokenText: identifiers', () => {
  cases([
    ['fetchWithRetry', 'fetch With Retry'],
    ['timeout_ms', 'timeout ms'],
    ['retry-policy', 'retry policy'],
    ['getHTTPResponse', 'get HTTP Response'],
    ['parseJSON', 'parse JSON'],
    ['MAX_RETRIES', 'max RETRIES'],
    ['__init__', 'init'],
    ['retry() is called', 'retry is called'],
    ['Pass --dry-run to skip it', 'Pass dry run to skip it'],
    ['Run an A-B test', 'Run an A-B test'],
    ['T-shirt sizes', 'T-shirt sizes'],
    ['The base64Encode helper', 'The base64 Encode helper'],
    ['XMLHttpRequest', 'XML Http Request'],
    ['OAuth', 'O Auth'],
    ['S3Client', 'S3 Client'],
    ['getUserById', 'get User By Id'],
    ['isOk', 'is Ok'],
    ['The `getUserById()` function', 'The get User By Id function'],
  ]);

  it('keeps names that are already read well', () => {
    for (const word of [
      'iPhone',
      'iOS',
      'IPv4',
      'IPv6',
      'eBay',
      'NaN',
      'APIs',
      'HTTP',
      'npm',
      'p99',
      'sha256',
      'PhD',
    ]) {
      expect(toSpokenText(word)).toBe(word);
    }
  });

  it('splits well-known product names into their parts (the engine reads them the same way)', () => {
    expect(toSpokenText('GitHub API')).toBe('Git Hub A-P-I');
    expect(toSpokenText('TypeScript')).toBe('Type Script');
    expect(toSpokenText('PostgreSQL')).toBe('Postgre SQL');
  });

  it('identifierToWords handles file stems', () => {
    expect(identifierToWords('client.test')).toBe('client test');
    expect(identifierToWords('my_file-name')).toBe('my file name');
  });
});

describe('toSpokenText: words in capitals and product terms', () => {
  cases([
    ['This runs in DEV mode.', 'This runs in dev mode.'],
    ['Download the ZIP file.', 'Download the zip file.'],
    ['Do NOT retry, and keep the OLD key.', 'Do not retry, and keep the old key.'],
    ['Set NODE_ENV and API_KEY', 'Set NODE env and A-P-I key'],
    ['MAX_AGE is the cache HIT limit', 'max age is the cache hit limit'],
    ['Our SaaS and PaaS tiers', 'Our sass and pass tiers'],
    ['Our IaaS bill', 'Our I as bill'],
    ['WoW growth', 'week over week growth'],
    ['Breaking changes: N/A.', 'Breaking changes: N-A.'],
    [
      'Report MoM, QoQ and YoY growth.',
      'Report month over month, quarter over quarter and year over year growth.',
    ],
    ['The PoC worked', 'The P-O-C worked'],
    ['Ship to DEV, QA and PROD.', 'Ship to dev, QA and PROD.'],
    ['Run an A/B test of the CI/CD and UI/UX flows', 'Run an A-B test of the C-I CD and U-I U-X flows'],
    ['DEV/PROD and TCP/IP', 'dev PROD and TCP I-P'],
  ]);

  it('joins the letters of an abbreviation with hyphens, unless an A follows the first letter', () => {
    expect(toSpokenText('The API, CLI and URL of the SDK')).toBe('The A-P-I, C-L-I and U-R-L of the SDK');
    expect(toSpokenText('KPI, MVP, ROI, SLA and DAU')).toBe('K-P-I, MVP, R-O-I, SLA and DAU');
    expect(toSpokenText('The AWS IAM role and the MIT license')).toBe(
      'The A-W-S IAM role and the M-I-T license',
    );
    expect(toSpokenText('It is OK at 3:45 PM')).toBe('It is O-K at 3:45 PM');
  });

  it('reads abbreviations that people say as a word as a word', () => {
    expect(toSpokenText('More RAM, a GIF and the LAN')).toBe('More ram, a gif and the lan');
    expect(toSpokenText('ARM chips')).toBe('arm chips');
  });

  it('leaves a shouted contraction and a token people spell either way alone', () => {
    expect(toSpokenText("DON'T merge yet")).toBe("DON'T merge yet");
    expect(toSpokenText('DON’T merge yet')).toBe('DON’T merge yet');
    expect(toSpokenText('Use a PAT for the push')).toBe('Use a PAT for the push');
  });
});

describe('toSpokenText: other', () => {
  cases([
    ['  lots   of \n\t space  ', 'lots of space'],
    ['The key is ••••••••.', 'The key is a hidden value.'],
    ['Ask a•••@example.com.', 'Ask an email address.'],
    ['Open https://github.com/acme/repo/pull/12.', 'Open a link.'],
    ['See www.example.com, then stop', 'See a link, then stop'],
    ['Costs $1,299.50 in 2026', 'Costs $1,299.50 in 2026'],
    ['At 3:45 PM, Dr. Smith', 'At 3:45 PM, Dr. Smith'],
    ['', ''],
  ]);

  it('is stable when applied twice', () => {
    const samples = [
      'Edit src/weather/client.ts and call fetchWithRetry() with a 340ms delay, e.g. on 429.',
      'See PR #42 -> merged && deployed',
      '**Bold** `code` and [a link](https://example.com)',
      'Uses timeout_ms and retry-policy values',
      'Status >= 500 or === 429 is retried; < 400 is not, and x * 2 ** n or 2^n grows.',
      'The DEV ZIP of our SaaS, an A/B test, MAX_RETRIES and the API.',
      'It closes ABC12-4567 and A1B2-99.',
    ];
    for (const sample of samples) {
      const once = toSpokenText(sample);
      expect(toSpokenText(once)).toBe(once);
    }
  });

  it('turns the whole tech-term table into plain words', () => {
    const line =
      'The GitHub API returns 429 after 1.2s, so fetchWithRetry in src/weather/client.ts waits 340ms, e.g. on timeout_ms and #1234.';
    expect(toSpokenText(line)).toBe(
      'The Git Hub A-P-I returns 429 after 1.2 seconds, so fetch With Retry in the client file waits 340 milliseconds, for example on timeout ms and number 1234.',
    );
  });
});

describe('toSpokenTextFor', () => {
  it('uses the English rules for English', () => {
    expect(toSpokenTextFor('e.g. 340ms', 'en')).toBe('for example 340 milliseconds');
    expect(toSpokenTextFor('e.g. 340ms', 'en-GB')).toBe('for example 340 milliseconds');
  });

  it('only removes markup for other languages', () => {
    expect(toSpokenTextFor('**Hallo** `Welt`  e.g. 340ms', 'de')).toBe('Hallo Welt e.g. 340ms');
  });

  it('reads an issue key as a name in other languages too', () => {
    expect(toSpokenTextFor('Siehe ABC12-4567.', 'de')).toBe('Siehe ABC12 4567.');
  });
});
