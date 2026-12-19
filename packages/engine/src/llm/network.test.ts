/**
 * The providers with the real Anthropic SDK and the real fetch, against servers on this machine. It checks what
 * the providers depend on and the other tests mock: how the SDK and fetch report a connection that could not be
 * made, and one that broke after the request was sent.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { type AddressInfo, createServer as createTcpServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunContext } from '../core/context.ts';
import { MergeStoryError } from '../core/errors.ts';
import type { LlmProvider, LlmRequest } from '../core/providers.ts';
import { testContext } from '../testing/context.ts';
import { createAnthropicProvider } from './anthropic.ts';
import { createOpenAiFromConfig } from './openai-compatible.ts';
import { classifyFetchFailure } from './shared.ts';

const REQUEST: LlmRequest = {
  system: 'You write storyboards.',
  prompt: 'Evidence pack goes here.',
  schemaName: 'storyboard',
  jsonSchema: { type: 'object', properties: {}, additionalProperties: false },
  maxOutputTokens: 1000,
};

const servers: Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    server.close();
  }
});

/** Start a server on this machine and give its port. */
async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** An HTTP server that reads each request, then calls `then`; it counts the requests. */
async function readingServer(
  then: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ origin: string; requests: () => number }> {
  let requests = 0;
  const server = createServer((req, res) => {
    requests += 1;
    req.resume();
    req.on('end', () => then(req, res));
  });
  return { origin: `http://127.0.0.1:${await listen(server)}`, requests: () => requests };
}

/** A TCP server that answers the first bytes of each connection with `answer`. */
async function tcpServer(answer: (socket: Socket) => void): Promise<number> {
  return listen(
    createTcpServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => answer(socket));
    }),
  );
}

async function failure(provider: LlmProvider, ctx: RunContext, request = REQUEST): Promise<MergeStoryError> {
  try {
    await provider.generateJson(request, ctx);
  } catch (err) {
    if (err instanceof MergeStoryError) return err;
    throw err;
  }
  throw new Error('expected the call to fail');
}

function anthropic(origin: string): { provider: LlmProvider; ctx: RunContext } {
  const { ctx } = testContext({
    config: { llm: { provider: 'anthropic' } },
    secrets: { ANTHROPIC_API_KEY: 'test-anthropic-key-0000' },
  });
  const provider = createAnthropicProvider(ctx.config, ctx.secrets, 'claude-haiku-5-5', {
    ANTHROPIC_BASE_URL: origin,
  });
  return { provider, ctx };
}

function openAiCompatible(origin: string): { provider: LlmProvider; ctx: RunContext } {
  const { ctx } = testContext({
    config: { llm: { provider: 'openai-compatible', baseUrl: `${origin}/v1`, model: 'local-model' } },
  });
  return {
    provider: createOpenAiFromConfig('openai-compatible', ctx.config, ctx.secrets, 'local-model'),
    ctx,
  };
}

const breaks = {
  before: (req: IncomingMessage) => setTimeout(() => req.socket.destroy(), 20),
  during: (req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"id":');
    setTimeout(() => req.socket.destroy(), 20);
  },
};

/** Above 16000 output tokens Anthropic streams the answer, which takes other paths in the SDK. */
const STREAMED: LlmRequest = { ...REQUEST, maxOutputTokens: 20_000 };

describe.each(['before', 'during'] as const)('a connection that breaks %s the answer', (when) => {
  it.each([
    ['Anthropic', anthropic, REQUEST],
    ['Anthropic, streamed', anthropic, STREAMED],
    ['an OpenAI-compatible server', openAiCompatible, REQUEST],
  ])('is sent once to %s and marked as possibly billed', async (_, make, request) => {
    const { origin, requests } = await readingServer(breaks[when]);
    const { provider, ctx } = make(origin);
    const error = await failure(provider, ctx, request);
    expect(error.message).toMatch(/broke after the request was sent/);
    expect(error.details).toEqual({ mayBeBilled: true });
    expect(requests()).toBe(1);
  });
});

describe('how a failed fetch is told apart', () => {
  async function fetchError(url: string, body = '{}'): Promise<unknown> {
    // A server that accepts and never answers would otherwise hold the test until fetch gives up.
    return fetch(url, { method: 'POST', body, signal: AbortSignal.timeout(60_000) }).then(
      () => new Error('expected fetch to fail'),
      (err: unknown) => err,
    );
  }

  it('says unsent for a connection that could not be made', async () => {
    const gone = await tcpServer(() => {});
    const closing = servers.pop();
    await new Promise<void>((resolve) => closing?.close(() => resolve()));
    expect(classifyFetchFailure(await fetchError(`http://127.0.0.1:${gone}/`))).toBe('unsent');
    // The server resets the TLS handshake: the same code as a reset request, but nothing was sent.
    const tlsReset = await tcpServer((socket) => socket.resetAndDestroy());
    const tls = classifyFetchFailure(await fetchError(`https://127.0.0.1:${tlsReset}/`));
    expect(tls, 'Node no longer reports connect failures on undici:client:connectError').toBe('unsent');
  }, 90_000); // The first TLS connection of a process loads the root certificates: slow on a busy machine.

  it('says unsent for a request that could not be written in full', async () => {
    // The server closes as soon as it has the headers, so a large body fails while it is written.
    const port = await listen(createServer((req) => req.socket.destroy()));
    expect(classifyFetchFailure(await fetchError(`http://127.0.0.1:${port}/`, 'x'.repeat(8_000_000)))).toBe(
      'unsent',
    );
  });

  it('says broken for a request the server read and then reset, or answered with something that is not HTTP', async () => {
    const { origin } = await readingServer((req) => req.socket.resetAndDestroy());
    expect(classifyFetchFailure(await fetchError(origin))).toBe('broken');
    const notHttp = await tcpServer((socket) => socket.end('SSH-2.0-other\r\n\r\n'));
    expect(classifyFetchFailure(await fetchError(`http://127.0.0.1:${notHttp}/`))).toBe('broken');
  });
});

it('counts a streamed Anthropic answer that ends before its last event as possibly billed, and sends it once', async () => {
  const start = {
    type: 'message_start',
    message: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-haiku-5-5',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
    },
  };
  const { origin, requests } = await readingServer((_, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`);
  });
  const { provider, ctx } = anthropic(origin);
  const error = await failure(provider, ctx, STREAMED);
  expect(error.message).toBe('The answer could not be read.');
  expect(error.details).toEqual({ mayBeBilled: true });
  expect(requests()).toBe(1);
});

it.each([
  ['', REQUEST],
  [', streamed', STREAMED],
])(
  'counts an Anthropic call that hits its own time limit%s as possibly billed, and sends it once',
  async (_, request) => {
    const { origin, requests } = await readingServer(() => {});
    const { ctx } = testContext({
      config: { llm: { provider: 'anthropic', timeoutMs: 5000 } },
      secrets: { ANTHROPIC_API_KEY: 'test-anthropic-key-0000' },
    });
    const provider = createAnthropicProvider(ctx.config, ctx.secrets, 'claude-haiku-5-5', {
      ANTHROPIC_BASE_URL: origin,
    });
    const error = await failure(provider, ctx, request);
    expect(error.message).toBe('The model did not answer within 5 seconds.');
    expect(error.details).toEqual({ mayBeBilled: true });
    expect(requests()).toBe(1);
  },
  20_000,
);

it('counts an Anthropic answer that arrives but is not JSON as possibly billed, and sends it once', async () => {
  const { origin, requests } = await readingServer((_, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('<html>upstream error</html>');
  });
  const { provider, ctx } = anthropic(origin);
  const error = await failure(provider, ctx);
  expect(error.message).toBe('The answer could not be read.');
  expect(error.details).toEqual({ mayBeBilled: true });
  expect(requests()).toBe(1);
});
