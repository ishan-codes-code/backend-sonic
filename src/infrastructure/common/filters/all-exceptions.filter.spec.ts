import { HttpException, HttpStatus, Logger } from '@nestjs/common';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import {
  AllExceptionsFilter,
  describeErrorChain,
  pathWithoutQuery,
  redactSecrets,
  stackFrameLines,
} from './all-exceptions.filter';

function mockHost(url: string, path: string, method = 'GET') {
  const json = jest.fn();
  const status = jest.fn().mockReturnValue({ json });
  const request = { url, path, method } as any;
  const response = { status } as any;
  const host = {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => request,
    }),
  } as any;
  return { host, json, status, request };
}

function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

describe('AllExceptionsFilter', () => {
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function loggedText(): string {
    return errorSpy.mock.calls
      .map((call) => call.map((part) => String(part)).join('\n'))
      .join('\n');
  }

  it('logs method, path without query, and status for 500s', () => {
    const filter = new AllExceptionsFilter();
    const { host, json, status } = mockHost(
      '/song/job/abc?token=secret-token&x=1',
      '/song/job/abc',
      'GET',
    );

    filter.catch(new Error('boom'), host);

    expect(status).toHaveBeenCalledWith(500);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const line = String(errorSpy.mock.calls[0][0]);
    expect(line).toContain('GET');
    expect(line).toContain('/song/job/abc');
    expect(line).toContain('500');
    // Query string and token stay out of the log ...
    expect(loggedText()).not.toContain('token=secret-token');
    expect(loggedText()).not.toContain('secret-token');
    // ... but the response body is unchanged (full url, status preserved).
    expect(json).toHaveBeenCalledTimes(1);
    expect(json.mock.calls[0][0]).toMatchObject({
      statusCode: 500,
      path: '/song/job/abc?token=secret-token&x=1',
    });
  });

  it('logs HttpExceptions with status 500+ and keeps their bodies', () => {
    const filter = new AllExceptionsFilter();
    const { host, json, status } = mockHost('/x', '/x', 'POST');

    filter.catch(
      new HttpException('Storage is temporarily unavailable.', 503),
      host,
    );

    expect(status).toHaveBeenCalledWith(503);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(String(errorSpy.mock.calls[0][0])).toContain('503');
    expect(json.mock.calls[0][0]).toMatchObject({ statusCode: 503 });
  });

  it('does not log 4xx responses', () => {
    const filter = new AllExceptionsFilter();
    const { host } = mockHost('/song/job/abc', '/song/job/abc');

    filter.catch(
      new HttpException('Song not found', HttpStatus.NOT_FOUND),
      host,
    );

    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('omits the Drizzle wrapper message and class 23 values, keeps name and code', () => {
    const filter = new AllExceptionsFilter();
    const { host } = mockHost('/songs', '/songs', 'POST');
    const wrapped = new DrizzleQueryError(
      'insert into "songs" ("track_name") values ($1)',
      ['user-supplied-title'],
      pgError(
        '23505',
        'duplicate key value violates unique constraint "songs_youtube_id_unique"',
      ),
    );

    filter.catch(wrapped, host);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const text = loggedText();
    expect(text).toContain('DrizzleQueryError');
    expect(text).toContain('23505');
    expect(text).not.toContain('insert into "songs"');
    expect(text).not.toContain('user-supplied-title');
    expect(text).not.toContain('duplicate key value');
  });

  it('omits class 22 messages but keeps safe ones', () => {
    const filter = new AllExceptionsFilter();
    const { host } = mockHost('/songs', '/songs');

    filter.catch(pgError('22P02', "invalid input syntax for type uuid: 'abc'"), host);
    expect(loggedText()).not.toContain('invalid input syntax');
    expect(loggedText()).toContain('22P02');

    errorSpy.mockClear();
    filter.catch(
      pgError('3F000', 'schema "public" does not exist'),
      host,
    );
    expect(loggedText()).toContain('schema "public" does not exist');
  });

  it('replaces a database connection string with [redacted-url]', () => {
    const filter = new AllExceptionsFilter();
    const { host } = mockHost('/setup/config', '/setup/config', 'POST');

    filter.catch(
      new Error(
        'connect postgresql://user:s3cret@db.example.com:5432/sonic?sslmode=require failed, password=hunter2',
      ),
      host,
    );

    const text = loggedText();
    expect(text).toContain('[redacted-url]');
    expect(text).not.toContain('s3cret');
    expect(text).not.toContain('db.example.com');
    expect(text).not.toContain('sslmode=require');
    expect(text).not.toContain('postgresql://');
    expect(text).not.toContain('hunter2');
    expect(text).toContain('password=[redacted]');
  });

  it('replaces a signed URL with [redacted-url]', () => {
    const filter = new AllExceptionsFilter();
    const { host } = mockHost('/stream/abc', '/stream/abc');

    filter.catch(
      new Error(
        'fetch failed for https://bucket.r2.cloudflarestorage.com/songs/a.m4a?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef',
      ),
      host,
    );

    const text = loggedText();
    expect(text).toContain('fetch failed for [redacted-url]');
    expect(text).not.toContain('cloudflarestorage');
    expect(text).not.toContain('a.m4a');
    expect(text).not.toContain('Signature');
    expect(text).not.toContain('https://');
  });

  it('logs the cause chain and only stack frame lines', () => {
    const filter = new AllExceptionsFilter();
    const { host } = mockHost('/x', '/x');
    const root = new Error('value-row-secret');
    const outer = new Error('outer failure', { cause: root });
    outer.stack = [
      'Error: outer failure',
      '    at doWork (/app/work.js:10:5)',
      '    at run (/app/main.js:3:1)',
    ].join('\n');

    filter.catch(outer, host);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const line = String(errorSpy.mock.calls[0][0]);
    expect(line).toContain('outer failure');
    expect(line).toContain('value-row-secret');
    const trace = String(errorSpy.mock.calls[0][1]);
    expect(trace).toContain('at doWork (/app/work.js:10:5)');
    expect(trace).toContain('at run (/app/main.js:3:1)');
    expect(trace).not.toContain('Error: outer failure');
  });
});

describe('filter helpers', () => {
  it('pathWithoutQuery falls back to stripping the url', () => {
    expect(pathWithoutQuery({ path: '/a', url: '/a?x=1' } as any)).toBe('/a');
    expect(pathWithoutQuery({ url: '/b?token=t' } as any)).toBe('/b');
  });

  it('stackFrameLines keeps only at-lines', () => {
    const err = new Error('msg');
    err.stack = 'Error: msg\n    at f (/a.js:1:1)\nCaused by: x\n    at g (/b.js:2:2)';
    expect(stackFrameLines(err)).toBe(
      '    at f (/a.js:1:1)\n    at g (/b.js:2:2)',
    );
    const noStack = new Error('x');
    delete (noStack as any).stack;
    expect(stackFrameLines(noStack)).toBeUndefined();
    expect(stackFrameLines(null)).toBeUndefined();
  });

  it('stackFrameLines drops a multiline header including an "at " message line', () => {
    const err = new Error('first line\nat fake frame\nlast line');
    err.stack = [
      'Error: first line',
      'at fake frame',
      'last line',
      '    at real (/a.js:1:1)',
    ].join('\n');
    expect(stackFrameLines(err)).toBe('    at real (/a.js:1:1)');
  });

  it('stackFrameLines works when the error name changed after the stack', () => {
    const err = new Error('boom');
    err.stack = 'Error: boom\n    at f (/a.js:1:1)';
    err.name = 'ChangedName';
    expect(stackFrameLines(err)).toBe('    at f (/a.js:1:1)');
  });

  it('stackFrameLines works with a Node error code prefix', () => {
    const err = Object.assign(new Error('boom'), { code: 'ERR_TEST' });
    err.stack = 'Error [ERR_TEST]: boom\n    at f (/a.js:1:1)';
    expect(stackFrameLines(err)).toBe('    at f (/a.js:1:1)');
  });

  it('stackFrameLines returns undefined when the header end is unknown', () => {
    const err = new Error('original');
    err.stack = 'Error: original\n    at f (/a.js:1:1)';
    (err as any).message = 'changed afterwards';
    expect(stackFrameLines(err)).toBeUndefined();
  });

  it('stackFrameLines returns undefined when no frames remain', () => {
    const err = new Error('boom');
    err.stack = 'Error: boom';
    expect(stackFrameLines(err)).toBeUndefined();
    const emptyMessage = new Error('');
    emptyMessage.stack = 'Error';
    expect(stackFrameLines(emptyMessage)).toBeUndefined();
  });

  it('describeErrorChain never logs params or detail fields', () => {
    const err = Object.assign(new Error('wrapper'), {
      params: ['p@ss'],
      detail: 'Key (email)=(a@b.c)',
      query: 'select $1',
      cause: pgError('25000', 'safe sqlstate message'),
    });
    const text = describeErrorChain(err);
    expect(text).not.toContain('p@ss');
    expect(text).not.toContain('a@b.c');
    expect(text).not.toContain('select $1');
    expect(text).toContain('safe sqlstate message');
  });

  it('redactSecrets replaces urls and key=value secrets', () => {
    expect(redactSecrets('get https://u:p@host/path?q=1 done')).toBe(
      'get [redacted-url] done',
    );
    expect(redactSecrets('api_key=abc123 ok')).toBe('api_key=[redacted] ok');
    expect(redactSecrets('plain message')).toBe('plain message');
  });

  it('redactSecrets redacts complete quoted values with spaces', () => {
    expect(redactSecrets('login failed password="my secret value" ok')).toBe(
      'login failed password=[redacted] ok',
    );
    expect(redactSecrets("token='abc 123 xyz' done")).toBe(
      'token=[redacted] done',
    );
  });

  it('redactSecrets redacts quoted values with escaped quotes', () => {
    const text = 'password="a\\"b c" ok';
    const redacted = redactSecrets(text);
    expect(redacted).toContain('[redacted]');
    expect(redacted).not.toContain('a\\"b c');
    expect(redacted).not.toContain('b c');
    expect(redacted.endsWith(' ok')).toBe(true);
  });

  it('redactSecrets handles JSON-style quoted compound keys', () => {
    const text =
      '{"access_token": "abc123", "refreshToken": "xyz789", "client_secret": "s3cr3t!"}';
    const redacted = redactSecrets(text);
    expect(redacted).not.toContain('abc123');
    expect(redacted).not.toContain('xyz789');
    expect(redacted).not.toContain('s3cr3t!');
    expect(redacted.match(/\[redacted\]/g)).toHaveLength(3);
    // Keys stay so the shape is debuggable.
    expect(redacted).toContain('access_token');
    expect(redacted).toContain('refreshToken');
    expect(redacted).toContain('client_secret');
  });

  it('redactSecrets redacts Bearer and Basic credentials', () => {
    expect(
      redactSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload'),
    ).toBe('Authorization: Bearer [redacted]');
    expect(redactSecrets('authorization: basic dXNlcjpwYXNz')).toBe(
      'authorization: basic [redacted]',
    );
    expect(redactSecrets('token Bearer abc123 failed')).toBe(
      'token Bearer [redacted] failed',
    );
  });

  it('redactSecrets redacts an unterminated quoted secret to the end', () => {
    expect(redactSecrets('password="abc123')).toBe('password=[redacted]');
    expect(redactSecrets("client_secret='s3cr3t trailing")).toBe(
      'client_secret=[redacted]',
    );
  });

  it('redacts before truncating so split secrets never leak', () => {
    const secret = 's3cr3t-with-spaces inside quotes';
    const message =
      `${'x'.repeat(1970)} password="${secret}" ${'y'.repeat(100)}`;
    const text = describeErrorChain(new Error(message));
    expect(text).toContain('[redacted]');
    expect(text).not.toContain('s3cr3t-with-spaces');
    expect(text).not.toContain(secret);
    expect(text).toContain('(truncated)');
  });

  it('redactSecrets keeps URLs redacted and ordinary messages unchanged', () => {
    expect(redactSecrets('fetch failed for https://host/x?a=1')).toBe(
      'fetch failed for [redacted-url]',
    );
    expect(redactSecrets('Download timed out. Please try again.')).toBe(
      'Download timed out. Please try again.',
    );
    expect(redactSecrets('schema "public" does not exist')).toBe(
      'schema "public" does not exist',
    );
  });
});
