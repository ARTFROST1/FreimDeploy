import { describe, it, expect } from 'vitest';
import { classifyDetectError, InvalidRepoUrlError } from '../detector-service.js';
import { GithubApiError } from '../git-service.js';

describe('classifyDetectError (Task 4: honest detection failures)', () => {
  it('classifies a 401 GithubApiError as auth', () => {
    const failure = classifyDetectError(
      new GithubApiError('GitHub API error: 401 Unauthorized', 401),
    );
    expect(failure.reason).toBe('auth');
    expect(failure.code).toBe('DETECT_AUTH');
  });

  it('classifies a plain 403 (no rate-limit header) as auth', () => {
    const failure = classifyDetectError(
      new GithubApiError('GitHub API error: 403 Forbidden', 403, false),
    );
    expect(failure.reason).toBe('auth');
    expect(failure.code).toBe('DETECT_AUTH');
  });

  it('classifies a rate-limited 403 (x-ratelimit-remaining: 0) as rate_limit, not auth', () => {
    const failure = classifyDetectError(
      new GithubApiError('GitHub API error: 403 Forbidden', 403, true),
    );
    expect(failure.reason).toBe('rate_limit');
    expect(failure.code).toBe('DETECT_RATE_LIMIT');
  });

  it('classifies a 404 GithubApiError as not_found', () => {
    const failure = classifyDetectError(new GithubApiError('GitHub API error: 404 Not Found', 404));
    expect(failure.reason).toBe('not_found');
    expect(failure.code).toBe('DETECT_NOT_FOUND');
  });

  it('classifies a non-401/403/404 GithubApiError (e.g. 500) as unknown', () => {
    const failure = classifyDetectError(
      new GithubApiError('GitHub API error: 500 Internal Server Error', 500),
    );
    expect(failure.reason).toBe('unknown');
    expect(failure.code).toBe('DETECT_FAILED');
  });

  it('classifies InvalidRepoUrlError as invalid_url', () => {
    const failure = classifyDetectError(new InvalidRepoUrlError('Invalid repository URL: nope'));
    expect(failure.reason).toBe('invalid_url');
    expect(failure.code).toBe('DETECT_INVALID_URL');
  });

  // The plan's checklist item: "a timeout does not produce an auth-flavoured
  // message" — this is the load-bearing assertion. AbortSignal.timeout(...)
  // rejects fetch with a DOMException named 'TimeoutError' (verified against
  // Node's undici-backed global fetch).
  it('classifies an AbortSignal.timeout DOMException as timeout, never auth', () => {
    const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    const failure = classifyDetectError(timeoutErr);
    expect(failure.reason).toBe('timeout');
    expect(failure.code).toBe('DETECT_TIMEOUT');
    expect(failure.reason).not.toBe('auth');
    expect(failure.message).not.toMatch(/токен/i);
  });

  it('classifies a manually-aborted AbortError the same as a timeout', () => {
    const abortErr = new DOMException('The operation was aborted', 'AbortError');
    const failure = classifyDetectError(abortErr);
    expect(failure.reason).toBe('timeout');
    expect(failure.code).toBe('DETECT_TIMEOUT');
  });

  it('classifies an arbitrary Error as unknown, never auth-flavoured', () => {
    const failure = classifyDetectError(new SyntaxError('Unexpected token in JSON'));
    expect(failure.reason).toBe('unknown');
    expect(failure.code).toBe('DETECT_FAILED');
    expect(failure.message).not.toMatch(/токен/i);
  });

  it('classifies a non-Error throw as unknown without crashing', () => {
    const failure = classifyDetectError('not an Error object');
    expect(failure.reason).toBe('unknown');
    expect(failure.code).toBe('DETECT_FAILED');
  });

  it('never echoes the raw upstream message (which could carry a redacted-but-still-sensitive URL) into the classified message', () => {
    const failure = classifyDetectError(
      new GithubApiError(
        'GitHub API error: 401 Unauthorized for https://x-access-token:SECRET@github.com/...',
        401,
      ),
    );
    expect(failure.message).not.toContain('SECRET');
  });
});
