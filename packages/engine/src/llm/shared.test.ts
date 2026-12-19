import { channel } from 'node:diagnostics_channel';
import { describe, expect, it } from 'vitest';
import { MergeStoryError, TimedOutError } from '../core/errors.ts';
import { classifyFetchFailure } from './shared.ts';

/** A network error with a code, as Node reports it under a failed fetch. */
const networkError = (code: string) => Object.assign(new Error(code), { code });
/** A failed fetch as Node reports it: a TypeError whose cause is the network error. */
const fetchFailed = (cause: Error) => new TypeError('fetch failed', { cause });
/** A network error that fetch's HTTP client reports while it makes the connection. */
function connectError(error: Error): Error {
  channel('undici:client:connectError').publish({ error });
  return error;
}

describe('classifyFetchFailure', () => {
  it.each([
    'ECONNREFUSED',
    'ENOTFOUND',
    'UND_ERR_CONNECT_TIMEOUT',
    'ECONNRESET',
    'ERR_SSL_WRONG_VERSION_NUMBER',
  ])('says unsent when the connection could not be made (%s), whatever the code', (code) => {
    expect(classifyFetchFailure(fetchFailed(connectError(networkError(code))))).toBe('unsent');
  });

  it('says unsent when a proxy refuses the tunnel, although undici names that error AbortError', () => {
    const refused = Object.assign(new Error('Proxy response (502) !== 200'), {
      name: 'AbortError',
      code: 'UND_ERR_ABORTED',
    });
    expect(classifyFetchFailure(fetchFailed(connectError(refused)))).toBe('unsent');
  });

  it('says unsent when the request could not be written in full, and broken when the reply could not be read', () => {
    const onWrite = (code: string) => Object.assign(networkError(code), { syscall: 'write' });
    expect(classifyFetchFailure(fetchFailed(onWrite('EPIPE')))).toBe('unsent');
    expect(classifyFetchFailure(fetchFailed(onWrite('ECONNRESET')))).toBe('unsent');
    const onRead = Object.assign(networkError('ECONNRESET'), { syscall: 'read' });
    expect(classifyFetchFailure(fetchFailed(onRead))).toBe('broken');
  });

  it.each([
    'UND_ERR_SOCKET',
    'ECONNRESET',
    'ETIMEDOUT',
    'EHOSTUNREACH',
    'ECONNABORTED',
    'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC',
    'UND_ERR_HEADERS_TIMEOUT',
  ])(
    'says broken for a network failure on a connection that was made (%s), also when it is wrapped',
    (code) => {
      expect(classifyFetchFailure(fetchFailed(networkError(code)))).toBe('broken');
      const wrapped = new MergeStoryError('INTERNAL', 'Network request failed', {
        cause: fetchFailed(networkError(code)),
      });
      expect(classifyFetchFailure(wrapped)).toBe('broken');
    },
  );

  it('says broken for a reply that is not HTTP, and stopped for our own time limit or cancel', () => {
    const parser = Object.assign(new Error('Expected HTTP/'), { name: 'HTTPParserError' });
    expect(classifyFetchFailure(fetchFailed(parser))).toBe('broken');
    expect(classifyFetchFailure(new DOMException('aborted', 'AbortError'))).toBe('stopped');
    const late = new TimedOutError('late', { cause: new DOMException('late', 'TimeoutError') });
    expect(classifyFetchFailure(late)).toBe('stopped');
  });

  it('says unsent for an argument that fetch cannot use, and for an error that is not a network failure', () => {
    const badUrl = new TypeError('Failed to parse URL', { cause: networkError('ERR_INVALID_URL') });
    expect(classifyFetchFailure(badUrl)).toBe('unsent');
    expect(classifyFetchFailure(fetchFailed(networkError('UND_ERR_INVALID_ARG')))).toBe('unsent');
    expect(classifyFetchFailure(new TypeError('fetch failed'))).toBe('unsent');
    expect(classifyFetchFailure(new MergeStoryError('INTERNAL', 'Not a network error'))).toBe('unsent');
    expect(classifyFetchFailure('fetch failed')).toBe('unsent');
  });
});
