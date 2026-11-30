import { ExceptionFilter, Catch, ArgumentsHost, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Request, Response } from 'express';

const MAX_CHAIN_DEPTH = 10;
const MAX_MESSAGE_LENGTH = 2000;

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger(AllExceptionsFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : HttpStatus.INTERNAL_SERVER_ERROR;

    const responseContent =
      exception instanceof HttpException
        ? exception.getResponse()
        : 'Internal server error';

    const responseBody =
      typeof responseContent === 'object' && responseContent !== null
        ? {
            statusCode: status,
            timestamp: new Date().toISOString(),
            path: request.url,
            message: (responseContent as any).message,
            ...responseContent,
          }
        : {
            statusCode: status,
            timestamp: new Date().toISOString(),
            path: request.url,
            message: responseContent,
          };

    if (status >= 500) {
      const line =
        `${request.method} ${pathWithoutQuery(request)} -> ${status} | ` +
        describeErrorChain(exception);
      const frames = stackFrameLines(exception);
      if (frames) {
        this.logger.error(line, frames);
      } else {
        this.logger.error(line);
      }
    }

    response.status(status).json(responseBody);
  }
}

/** Request path without the query string (queries may carry tokens). */
export function pathWithoutQuery(request: Request): string {
  if (typeof request.path === 'string' && request.path.length > 0) {
    return request.path;
  }
  return String(request.url ?? '').split('?')[0];
}

/**
 * One-line summary of the error and its causes: `Name(code): message` joined
 * with ` <- caused by: `. Never includes request bodies, headers, query
 * strings, SQL, query params, or detail fields — only names, codes, messages
 * and (separately) stack frames.
 */
export function describeErrorChain(exception: unknown): string {
  const parts: string[] = [];
  let current: unknown = exception;
  const seen = new Set<unknown>();
  let depth = 0;
  while (current && depth < MAX_CHAIN_DEPTH) {
    if (typeof current !== 'object' || seen.has(current)) break;
    seen.add(current);
    parts.push(describeOneError(current));
    current = (current as { cause?: unknown }).cause;
    depth += 1;
  }
  if (typeof exception === 'string' && exception.length > 0) {
    parts.push(`Error: ${truncate(redactSecrets(exception))}`);
  }
  return parts.length > 0 ? parts.join(' <- caused by: ') : 'Unknown error';
}

function describeOneError(error: object): string {
  const name = errorName(error);
  const code = errorCode(error);
  const head = code ? `${name}(${code})` : name;
  if (shouldOmitMessage(error, code)) return head;
  const message = (error as { message?: unknown }).message;
  if (typeof message !== 'string' || message.length === 0) return head;
  return `${head}: ${truncate(redactSecrets(message))}`;
}

function errorName(error: object): string {
  const name = (error as { name?: unknown }).name;
  const ctor = (error as object).constructor;
  const ctorName =
    ctor && typeof ctor.name === 'string' && ctor.name !== 'Object'
      ? ctor.name
      : '';
  // An explicit name wins, except the default 'Error': subclasses like
  // DrizzleQueryError inherit it, hiding the informative constructor name.
  if (typeof name === 'string' && name.length > 0 && name !== 'Error') {
    return name;
  }
  if (ctorName) return ctorName;
  if (typeof name === 'string' && name.length > 0) return name;
  return 'Error';
}

function errorCode(error: object): string | undefined {
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && code.length > 0 && code.length <= 64) {
    return code;
  }
  if (typeof code === 'number') return String(code);
  return undefined;
}

/**
 * Database error messages and stacks can contain row values. The Drizzle
 * wrapper message holds the SQL text, so it is never logged; messages for
 * SQLSTATE classes 22 (data exception) and 23 (integrity constraint) are
 * omitted too. Anything else — e.g. 'schema "public" does not exist' — stays.
 */
function shouldOmitMessage(error: object, code: string | undefined): boolean {
  if (isDrizzleQueryError(error)) return true;
  return (
    !!code && /^[0-9A-Z]{5}$/.test(code) && /^(22|23)/.test(code)
  );
}

function isDrizzleQueryError(error: object): boolean {
  const record = error as {
    name?: unknown;
    query?: unknown;
    params?: unknown;
  };
  if (record.name === 'DrizzleQueryError') return true;
  const ctor = (error as object).constructor;
  if (ctor && ctor.name === 'DrizzleQueryError') return true;
  return typeof record.query === 'string' && Array.isArray(record.params);
}

/**
 * Only stack frame lines (`at ...`), never the stack's message header (which
 * can repeat DB values or secrets). The whole header is removed first,
 * including multiline messages, so a message line starting with "at " is
 * never mistaken for a frame. The header end is located via the message
 * text itself — never the current error name, which can change after the
 * stack is created, and regardless of any Node error code prefix. Returns
 * undefined when the header end cannot be located reliably or when no
 * frames remain.
 */
export function stackFrameLines(exception: unknown): string | undefined {
  if (!exception || typeof exception !== 'object') return undefined;
  const stack = (exception as { stack?: unknown }).stack;
  if (typeof stack !== 'string') return undefined;
  const message = (exception as { message?: unknown }).message;

  let rest: string;
  if (typeof message === 'string' && message.length > 0) {
    const index = stack.indexOf(message);
    if (index === -1) return undefined;
    rest = stack.slice(index + message.length);
  } else {
    // Empty message: the header is the first line (whatever the name or
    // code prefix is). A frame-only stack has no header to remove.
    const firstLine = stack.split('\n', 1)[0] ?? '';
    if (/^\s*at\s/.test(firstLine)) {
      rest = stack;
    } else {
      const newline = stack.indexOf('\n');
      if (newline === -1) return undefined;
      rest = stack.slice(newline + 1);
    }
  }
  const frames = rest.split('\n').filter((line) => /^\s*at\s/.test(line));
  return frames.length > 0 ? frames.join('\n') : undefined;
}

/**
 * Replace every URL or connection string with [redacted-url] — host, path,
 * and query included — and redact secrets that appear outside URLs:
 * key=value pairs (passwords, tokens, compound names such as access_token,
 * refreshToken and client_secret, including JSON-style quoted keys), Bearer
 * and Basic credentials, and complete quoted values (including values with
 * spaces or escaped quotes). A quoted secret without a closing quote is
 * redacted to the end of the text.
 */
export function redactSecrets(text: string): string {
  return text
    .replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s'"`]+/g, '[redacted-url]')
    .replace(/\b(Bearer|Basic)\s+[^\s;,}\]"']+/gi, '$1 [redacted]')
    .replace(
      /(["']?[A-Za-z0-9_.-]*?(?:password|passwd|pwd|token|secret|api[_-]?key)[A-Za-z0-9_.-]*?["']?\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*$|'(?:[^'\\]|\\.)*$|[^\s;,}\]"']+)/gi,
      '$1[redacted]',
    );
}

function truncate(text: string): string {
  return text.length > MAX_MESSAGE_LENGTH
    ? `${text.slice(0, MAX_MESSAGE_LENGTH)}… (truncated)`
    : text;
}
