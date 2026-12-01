import { authorizationClock, checkCancellation, type AuthorizationClock } from './polling';
import { isRecord } from '@shared/records';
import {
  GitAuthenticationError,
  type GitAccount,
  type GitCredentialVault,
  type GitDeviceAuthorization,
  type GitProviderAuthStrategy,
} from './strategy';

interface GitHubResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type GitHubRequest = (url: string, init: RequestInit) => Promise<GitHubResponse>;

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new GitAuthenticationError('invalid_response', 'GitHub returned an invalid response.');
  }
  return value;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new GitAuthenticationError('invalid_response', 'GitHub returned an invalid response.');
  }
  return value;
}

function positiveInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new GitAuthenticationError('invalid_response', 'GitHub returned an invalid response.');
  }
  return value;
}

function signInError(code: unknown): never {
  if (code === 'access_denied') {
    throw new GitAuthenticationError('denied', 'GitHub authorization was denied.');
  }
  if (code === 'expired_token' || code === 'token_expired') {
    throw new GitAuthenticationError('expired', 'The GitHub sign-in code expired. Start again.');
  }
  throw new GitAuthenticationError(
    'invalid_response',
    'GitHub could not complete authorization. Check the OAuth app configuration and retry.',
  );
}

const MAX_USER_TRANSIENT_RETRIES = 3;
const INITIAL_RETRY_DELAY_MS = 1000;

class PauseInterrupt extends Error {
  constructor() {
    super('GitHub sign-in paused.');
    this.name = 'PauseInterrupt';
  }
}

function isTransientAuthError(error: unknown): boolean {
  return (
    error instanceof GitAuthenticationError &&
    (error.code === 'network' || error.code === 'timeout')
  );
}

function parseTokenResponse(
  response: Record<string, unknown>,
  interval: number,
): { token: string } | { nextInterval: number } {
  if (response['error'] === 'authorization_pending') {
    return { nextInterval: interval };
  }
  if (response['error'] === 'slow_down') {
    const serverInterval =
      response['interval'] === undefined ? 0 : positiveInteger(response['interval']) * 1000;
    return { nextInterval: Math.max(interval + 5000, serverInterval) };
  }
  if (response['error'] !== undefined) {
    signInError(response['error']);
  }
  if (
    !text(response['scope'])
      .split(/[,\s]+/u)
      .includes('repo')
  ) {
    throw new GitAuthenticationError(
      'missing_scope',
      'GitHub did not grant private repository access. Sign in again and authorize repository access.',
    );
  }
  const token = text(response['access_token']);
  if (token.length > 16_384 || !/^[A-Za-z0-9._~+\/-]+=*$/u.test(token)) {
    throw new GitAuthenticationError('invalid_response', 'GitHub returned an invalid credential.');
  }
  return { token };
}

function classifyRequestError(
  error: unknown,
  state: {
    signal: AbortSignal | null | undefined;
    controllerAborted: boolean;
    pausable: boolean;
    paused: boolean;
    timedOut: boolean;
  },
): Error {
  checkCancellation(state.signal);
  if (error instanceof GitAuthenticationError && error.code !== 'timeout') {
    return error;
  }
  if (error instanceof SyntaxError) {
    return new GitAuthenticationError('invalid_response', 'GitHub did not return valid JSON.');
  }
  if (state.pausable && (state.paused || (state.controllerAborted && !state.timedOut))) {
    return new PauseInterrupt();
  }
  if (error instanceof GitAuthenticationError) {
    return error;
  }
  if (state.timedOut) {
    return new GitAuthenticationError(
      'timeout',
      'GitHub did not respond. Check your connection and retry.',
    );
  }
  return new GitAuthenticationError(
    'network',
    'Could not reach GitHub. Check your connection and retry.',
  );
}

export class GitHubAuthStrategy implements GitProviderAuthStrategy {
  readonly providerId = 'github';
  private pending: AbortController | null = null;
  private paused = false;
  private activeAttempt: AbortController | null = null;
  private readonly resumeWaiters = new Set<() => void>();
  private readonly request: GitHubRequest;
  private readonly clock: AuthorizationClock;

  constructor(
    private readonly options: {
      clientId: string;
      credentials: GitCredentialVault;
      request?: GitHubRequest;
      clock?: AuthorizationClock;
    },
  ) {
    this.request = options.request ?? fetch;
    this.clock = options.clock ?? authorizationClock;
  }

  async signIn(presentCode: (code: GitDeviceAuthorization) => Promise<void>): Promise<GitAccount> {
    if (!this.options.clientId.trim()) {
      throw new GitAuthenticationError('not_configured', 'GitHub sign-in is not configured.');
    }
    if (this.pending) {
      throw new GitAuthenticationError('busy', 'GitHub sign-in is already in progress.');
    }
    const controller = new AbortController();
    this.pending = controller;
    try {
      return await this.authorize(presentCode, controller.signal);
    } finally {
      this.pending = null;
    }
  }

  cancelSignIn(): void {
    this.pending?.abort();
  }

  pauseSignIn(): void {
    if (this.paused) {
      return;
    }
    this.paused = true;
    this.activeAttempt?.abort();
  }

  resumeSignIn(): void {
    if (!this.paused) {
      return;
    }
    this.paused = false;
    const waiters = [...this.resumeWaiters];
    this.resumeWaiters.clear();
    for (const wake of waiters) {
      wake();
    }
  }

  resolveCredential(account: GitAccount, remoteUrl: string): string {
    let url: URL;
    try {
      url = new URL(remoteUrl);
    } catch {
      throw new GitAuthenticationError('invalid_remote', 'Enter a valid HTTPS repository URL.');
    }
    if (
      account.providerId !== this.providerId ||
      account.host !== 'github.com' ||
      url.protocol !== 'https:' ||
      url.hostname !== account.host ||
      (url.port !== '' && url.port !== '443') ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new GitAuthenticationError(
        'invalid_remote',
        'This GitHub account can only authenticate HTTPS repositories on github.com.',
      );
    }
    return account.credentialRef;
  }

  async signOut(account: GitAccount): Promise<void> {
    if (account.providerId !== this.providerId || account.host !== 'github.com') {
      throw new GitAuthenticationError('invalid_remote', 'This account is not a GitHub account.');
    }
    this.cancelSignIn();
    await this.options.credentials.remove(account.credentialRef);
  }

  private async authorize(
    presentCode: (code: GitDeviceAuthorization) => Promise<void>,
    signal: AbortSignal,
  ): Promise<GitAccount> {
    const response = await this.post(
      '/login/device/code',
      { client_id: this.options.clientId, scope: 'repo' },
      signal,
    );
    const deviceCode = text(response['device_code']);
    const userCode = text(response['user_code']);
    const verificationUrl = text(response['verification_uri']);
    if (verificationUrl !== 'https://github.com/login/device') {
      throw new GitAuthenticationError(
        'invalid_response',
        'GitHub returned an invalid sign-in URL.',
      );
    }
    const expiresAt = this.clock.now() + positiveInteger(response['expires_in']) * 1000;
    const interval = positiveInteger(response['interval']) * 1000;
    await presentCode({ userCode, verificationUrl, expiresAt });
    checkCancellation(signal);
    const token = await this.poll(deviceCode, expiresAt, interval, signal);
    return this.saveAccount(token, signal);
  }

  private async poll(
    deviceCode: string,
    expiresAt: number,
    initialInterval: number,
    signal: AbortSignal,
  ): Promise<string> {
    let interval = initialInterval;
    let nextPollAt = this.clock.now() + interval;
    let transientFailures = 0;
    while (this.clock.now() < expiresAt) {
      if (this.paused) {
        await this.waitUntilResumed(signal);
        transientFailures = 0;
        continue;
      }
      const delay = Math.min(nextPollAt, expiresAt) - this.clock.now();
      if (delay > 0 && !(await this.waitInterruptible(delay, signal))) {
        continue;
      }
      checkCancellation(signal);
      if (this.clock.now() >= expiresAt) {
        break;
      }
      const requestStartedAt = this.clock.now();
      let response: Record<string, unknown>;
      try {
        response = await this.post(
          '/login/oauth/access_token',
          {
            client_id: this.options.clientId,
            device_code: deviceCode,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          },
          signal,
          true,
        );
      } catch (error) {
        checkCancellation(signal);
        if (error instanceof PauseInterrupt) {
          // Honor the server interval from when the interrupted request started; returning after
          // >= interval polls right away without violating GitHub's rate limit.
          nextPollAt = Math.max(nextPollAt, requestStartedAt + interval);
          continue;
        }
        if (isTransientAuthError(error)) {
          transientFailures += 1;
          const retryDelay = Math.min(
            INITIAL_RETRY_DELAY_MS * 2 ** Math.min(transientFailures - 1, 4),
            interval,
          );
          nextPollAt = this.clock.now() + retryDelay;
          continue;
        }
        throw error;
      }
      transientFailures = 0;
      const parsed = parseTokenResponse(response, interval);
      if ('token' in parsed) {
        return parsed.token;
      }
      interval = parsed.nextInterval;
      nextPollAt = this.clock.now() + interval;
    }
    throw new GitAuthenticationError('expired', 'The GitHub sign-in code expired. Start again.');
  }

  private async saveAccount(token: string, signal: AbortSignal): Promise<GitAccount> {
    const response = record(await this.fetchUser(token, signal));
    checkCancellation(signal);
    const id = String(positiveInteger(response['id']));
    const login = text(response['login']);
    // Keychain items use WhenUnlockedThisDeviceOnly; wait for foreground before writing.
    await this.waitUntilResumed(signal);
    const credentialRef = await this.options.credentials.store({
      host: 'github.com',
      accountId: id,
      username: login,
      token,
    });
    if (signal.aborted) {
      await this.options.credentials.remove(credentialRef);
      checkCancellation(signal);
    }
    return { providerId: this.providerId, host: 'github.com', id, login, credentialRef };
  }

  private async fetchUser(token: string, signal: AbortSignal): Promise<unknown> {
    let transientFailures = 0;
    while (true) {
      if (this.paused) {
        await this.waitUntilResumed(signal);
        transientFailures = 0;
        continue;
      }
      try {
        return await this.json(
          'https://api.github.com/user',
          {
            headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
            signal,
          },
          true,
        );
      } catch (error) {
        checkCancellation(signal);
        if (error instanceof PauseInterrupt) {
          continue;
        }
        if (isTransientAuthError(error) && transientFailures < MAX_USER_TRANSIENT_RETRIES) {
          transientFailures += 1;
          await this.waitInterruptible(
            INITIAL_RETRY_DELAY_MS * 2 ** (transientFailures - 1),
            signal,
          );
          continue;
        }
        throw error;
      }
    }
  }

  private waitUntilResumed(signal: AbortSignal): Promise<void> {
    checkCancellation(signal);
    if (!this.paused) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => {
        this.resumeWaiters.delete(wake);
        reject(new GitAuthenticationError('cancelled', 'GitHub sign-in was cancelled.'));
      };
      this.resumeWaiters.add(wake);
      signal.addEventListener('abort', cancel, { once: true });
    });
  }

  private async waitInterruptible(milliseconds: number, signal: AbortSignal): Promise<boolean> {
    checkCancellation(signal);
    if (this.paused) {
      return false;
    }
    const attempt = new AbortController();
    const cancel = () => attempt.abort();
    signal.addEventListener('abort', cancel, { once: true });
    this.activeAttempt = attempt;
    try {
      await this.clock.wait(milliseconds, attempt.signal);
      checkCancellation(signal);
      return !this.paused;
    } catch (error) {
      checkCancellation(signal);
      if (attempt.signal.aborted || this.paused) {
        return false;
      }
      throw error;
    } finally {
      if (this.activeAttempt === attempt) {
        this.activeAttempt = null;
      }
      signal.removeEventListener('abort', cancel);
    }
  }

  private async post(
    pathname: string,
    body: Record<string, string>,
    signal: AbortSignal,
    pausable = false,
  ): Promise<Record<string, unknown>> {
    return record(
      await this.json(
        `https://github.com${pathname}`,
        {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams(body).toString(),
          signal,
        },
        pausable,
      ),
    );
  }

  private async json(url: string, init: RequestInit, pausable = false): Promise<unknown> {
    const signal = init.signal;
    checkCancellation(signal);
    if (pausable && this.paused) {
      throw new PauseInterrupt();
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (pausable) {
      this.activeAttempt = controller;
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 30_000);
    try {
      const response = await this.request(url, { ...init, signal: controller.signal });
      checkCancellation(signal);
      if (timedOut) {
        throw new GitAuthenticationError(
          'timeout',
          'GitHub did not respond. Check your connection and retry.',
        );
      }
      if (!response.ok) {
        throw new GitAuthenticationError(
          'http',
          `GitHub request failed (HTTP ${response.status}).`,
        );
      }
      const value: unknown = await response.json();
      checkCancellation(signal);
      return value;
    } catch (error) {
      throw classifyRequestError(error, {
        signal,
        controllerAborted: controller.signal.aborted,
        pausable,
        paused: this.paused,
        timedOut,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      if (pausable && this.activeAttempt === controller) {
        this.activeAttempt = null;
      }
    }
  }
}
