/** Enterprise username and password account provider for the branded Desktop application. */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { platform, release } from 'node:os'
import { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-credentials'
import {
  type AccountClientMetadata,
  type AccountDetails,
  type AccountNotification,
  type AccountNotificationBatch,
  type AccountNotificationEvent,
  type AccountNotificationId,
  type AccountProfile,
  type AccountRequestCredential,
  type AccountUpdate,
  type AccountUserId,
  type AccountView,
  type PlatformSession,
  type SignInAttemptId,
  type SignInAttemptView,
} from '@deepseek-ai/dsh-deepseek-account'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { brandString } from '@deepseek-ai/dsh-brand'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { EnterpriseAuthError, exchangeEnterpriseCredentials, revokeEnterpriseToken } from './protocol.ts'
import { renderEnterpriseLoginPage } from './login-page.ts'
import type { EnterpriseSignInResult } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /**
     * Replace one configured pi-ai provider's live model catalog.
     * @mode emit
     * @param provider - configured provider route.
     * @param models - complete live model catalog.
     */
    'llm-pi-ai/provider-models'(
      provider: string,
      models: readonly {
        readonly id: string
        readonly name?: string
        readonly contextWindow?: number
        readonly maxTokens?: number
        readonly input?: readonly ('text' | 'image')[]
      }[],
    ): void
  }
}

export { EnterpriseAuthError } from './protocol.ts'
export { renderEnterpriseLoginPage } from './login-page.ts'
export type { EnterpriseAuthConfig } from './config.ts'
export type { EnterpriseSignInResult } from './types.ts'

/** Stable plugin name. */
export const name = 'enterprise-account'
/** Host services required by the provider. */
export const inject = ['credentials', 'webServer']

/** Credential reference consumed by the enterprise `llm-pi-ai` route. */
export const ENTERPRISE_LLM_TOKEN: CredentialRef = credentialRef('ENTERPRISE_LLM_TOKEN')
/** Non-secret enterprise display name retained for the account launcher. */
export const ENTERPRISE_USER_NAME: CredentialRef = credentialRef('ENTERPRISE_USER_NAME')

const MAX_FORM_BYTES = 16 * 1024
/** Account token request header shared with the DeepSeek account transport. */
const ACCOUNT_TOKEN_HEADER = 'x-dsh-auth-token'

/** Private profile configuration for the enterprise account provider. */
export interface Config {
  /** Product name shown on the Host-owned login page. */
  readonly productName: string
  /** Enterprise login endpoint. */
  readonly loginUrl: string
  /** Optional enterprise logout endpoint. */
  readonly logoutUrl?: string
  /** Enterprise account usage page. */
  readonly usageUrl: string
  /** Enterprise top-up page. */
  readonly topUpUrl: string
  /** Exact inference origin allowed to receive the stored token. */
  readonly inferenceOrigin: string
  /** JSON field carrying the username. */
  readonly usernameField: string
  /** JSON field carrying the password. */
  readonly passwordField: string
  /** Dot-separated JSON path carrying the access token. */
  readonly tokenField: string
  /** Permit loopback HTTP for owned tests. */
  readonly allowLoopbackHttp: boolean
  /** Maximum duration of one enterprise HTTP request. */
  readonly requestTimeoutMs: number
  /** Maximum lifetime of one browser login attempt. */
  readonly attemptTimeoutMs: number
  /** OpenAI-compatible model listing base URL. */
  readonly modelBaseUrl?: string
  /** Wire protocol used by the model listing endpoint. */
  readonly modelApi?: 'openai-completions' | 'openai-responses'
}

/** Runtime schema for enterprise account configuration. */
export const Config: z<Config> = z.object({
  productName: z.string().required(),
  loginUrl: z.string().required(),
  logoutUrl: z.string(),
  usageUrl: z.string().required(),
  topUpUrl: z.string().required(),
  inferenceOrigin: z.string().required(),
  usernameField: z.string().default('username'),
  passwordField: z.string().default('password'),
  tokenField: z.string().default('access_token'),
  allowLoopbackHttp: z.boolean().default(false),
  requestTimeoutMs: z.number().min(1).max(120_000).default(30_000),
  attemptTimeoutMs: z.number().min(1).max(3_600_000).default(600_000),
  modelBaseUrl: z.string().default('https://services.invalid/v1'),
  modelApi: z.union([z.const('openai-completions'), z.const('openai-responses')]).default('openai-completions'),
})

interface Attempt {
  readonly id: SignInAttemptId
  readonly nonce: string
  readonly locale: string
  readonly origin: string
  readonly controller: AbortController
  view: SignInAttemptView
  done: Promise<void>
  disposeRoute: () => Promise<void>
}

function clientOrigin(value: string): URL {
  const url = new URL(value)
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new EnterpriseAuthError('enterprise login requires a loopback callback origin', 'protocol')
  }
  return url
}

function browserDestination(value: string, allowLoopbackHttp: boolean): string {
  const url = new URL(value)
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  const permitted = url.protocol === 'https:'
    || (allowLoopbackHttp && url.protocol === 'http:' && loopback)
  if (!permitted || url.username || url.password) {
    throw new Error('enterprise account: account links must use HTTPS or permitted loopback HTTP without credentials')
  }
  return url.href
}

function responseHeaders(pageHeaders: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(pageHeaders))
}

async function readPostForm(request: IncomingMessage): Promise<URLSearchParams> {
  if (!request.headers['content-type']?.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
    throw new EnterpriseAuthError('enterprise login form requires URL-encoded input', 'protocol')
  }
  const chunks: Uint8Array[] = []
  let bytes = 0
  for await (const chunk of request) {
    const value = Buffer.from(chunk as Uint8Array)
    bytes += value.byteLength
    if (bytes > MAX_FORM_BYTES) throw new EnterpriseAuthError('enterprise login form is too large', 'protocol')
    chunks.push(value)
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
}

function nonceMatches(expected: string, received: string): boolean {
  const left = Buffer.from(expected)
  const right = Buffer.from(received)
  return left.byteLength === right.byteLength && timingSafeEqual(left, right)
}

/** Enterprise account service backed by one long-lived credential reference. */
export class EnterpriseAccount extends TypertRemoteService {
  static inject = inject
  static Config = Config
  private readonly enterpriseConfig: Config
  private readonly enterpriseUsageUrl: string
  private readonly enterpriseTopUpUrl: string
  private readonly enterpriseInferenceOrigin: string
  private readonly enterpriseListeners = new Set<(kind: AccountUpdate['type']) => void>()
  private enterpriseAttempt: Attempt | undefined
  private enterpriseRemoving: Promise<AccountView> | undefined
  private enterpriseClosed = false
  private readonly enterpriseLifetime = new AbortController()
  private enterpriseSignedOut = new AbortController()

  /**
   * @param ctx - Host with credentials and webServer services.
   * @param config - Product, enterprise endpoint, and timeout configuration.
   */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'deepseekAccount', { namespace: 'account' })
    this.enterpriseConfig = Config(config)
    this.enterpriseUsageUrl = browserDestination(this.enterpriseConfig.usageUrl, this.enterpriseConfig.allowLoopbackHttp)
    this.enterpriseTopUpUrl = browserDestination(this.enterpriseConfig.topUpUrl, this.enterpriseConfig.allowLoopbackHttp)
    const inference = new URL(this.enterpriseConfig.inferenceOrigin)
    if (!['http:', 'https:'].includes(inference.protocol) || inference.username || inference.password
      || inference.pathname !== '/' || inference.search || inference.hash) {
      throw new Error('enterprise account: inferenceOrigin must be an HTTP(S) origin without credentials, path, query or fragment')
    }
    if (inference.protocol === 'http:'
      && !(this.enterpriseConfig.allowLoopbackHttp && ['127.0.0.1', 'localhost', '[::1]'].includes(inference.hostname))) {
      throw new Error('enterprise account: inferenceOrigin requires HTTPS')
    }
    this.enterpriseInferenceOrigin = inference.origin
    ctx.on('credentials/reference-updated', (ref) => {
      if (ref === ENTERPRISE_LLM_TOKEN) this.notifyChanged('credentials-changed')
    })
    ctx.inject(['agents'], (scope) => {
      scope.on('agent/error', ({ error }) => {
        if (error instanceof LlmError && error.code === 'ACCOUNT_SIGN_IN_REQUIRED') {
          scope.emit('deepseek-account/model-sign-in-required')
        }
      })
      scope.on('deepseek-account/signed-out', () => {
        for (const agent of scope.agents.list()) {
          if (agent.status === 'running' && agent.session.requestContext()?.provider === 'deepseek-account') {
            agent.cancel({ kind: 'hook', reason: 'deepseek-account/signed-out' }, { keepInbox: true })
          }
        }
      })
    })
    ctx.inject(['llm'], (scope) => {
      scope.effect(() => {
        void this.refreshEnterpriseModelsIfSignedIn().catch((error: unknown) => {
          console.warn('[enterprise-account] startup model refresh failed', {
            name: error instanceof Error ? error.name : typeof error,
            message: error instanceof Error ? error.message : 'non-Error rejection',
          })
        })
        return () => undefined
      }, 'enterprise account model refresh')
    })
    ctx.effect(() => async () => {
      this.enterpriseClosed = true
      this.enterpriseLifetime.abort()
      const attempt = this.enterpriseAttempt
      if (attempt !== undefined) {
        if (attempt.view.phase !== 'committing') attempt.controller.abort()
        void attempt.disposeRoute()
        await attempt.done
      }
      await this.enterpriseRemoving
      this.notifyChanged('snapshot')
    }, 'enterprise account lifetime')
  }

  /**
   * Read enterprise credential presence and the latest login attempt.
   * @returns a credential-free account snapshot and configured account links.
   */
  async getState(): Promise<AccountView> {
    const info = await this.ctx.credentials.describe(ENTERPRISE_LLM_TOKEN)
    return {
      status: info.configured ? 'credential-stored' : 'signed-out',
      attempt: this.enterpriseAttempt?.view ?? null,
      links: { usageUrl: this.enterpriseUsageUrl, topUpUrl: this.enterpriseTopUpUrl },
    }
  }

  /**
   * Return the signed-in enterprise username as the account display name.
   * @param _client - requesting UI identity, unused by this provider.
   * @returns a ready profile while a username is stored, otherwise null.
   */
  async getProfile(_client: AccountClientMetadata): Promise<AccountDetails['profile'] | null> {
    const stored = await this.ctx.credentials.resolve(ENTERPRISE_USER_NAME)
    if (stored === undefined) return null
    const name = stored.value
    if (name === '') return null
    const profile: AccountProfile = { id: null, name, contact: null }
    return { status: 'ready', value: profile }
  }

  /**
   * Return no enterprise wallet details.
   * @param _client - requesting UI identity, unused by this provider.
   * @returns null because the enterprise service owns balance presentation.
   */
  getBalance(_client: AccountClientMetadata): Promise<AccountDetails['balance'] | null> {
    return Promise.resolve(null)
  }

  /**
   * Return no enterprise account notifications.
   * @param _client - requesting UI identity, unused by this provider.
   * @returns null because this provider has no notification feed.
   */
  getNotifications(_client: AccountClientMetadata): Promise<AccountNotificationBatch | null> {
    return Promise.resolve(null)
  }

  /**
   * Return no enterprise notification content.
   * @param _id - notification identifier, unused by this provider.
   * @param _client - requesting UI identity, unused by this provider.
   * @returns null because this provider has no notification feed.
   */
  getNotificationContent(
    _id: AccountNotificationId,
    _client: AccountClientMetadata,
  ): Promise<AccountNotification | null> {
    return Promise.resolve(null)
  }

  /**
   * Decline notification-event reporting.
   * @param _id - notification identifier, unused by this provider.
   * @param _event - interaction event, unused by this provider.
   * @param _client - requesting UI identity, unused by this provider.
   * @returns false because this provider has no notification feed.
   */
  reportNotificationEvent(
    _id: AccountNotificationId,
    _event: AccountNotificationEvent,
    _client: AccountClientMetadata,
  ): Promise<boolean> {
    return Promise.resolve(false)
  }

  /**
   * Create or join the enterprise username and password login attempt.
   * @param client - requesting UI identity and locale.
   * @param callbackOrigin - loopback Host origin that serves the login form.
   * @param _loginSource - initiating Desktop or Web surface.
   * @returns the current account state and login attempt.
   */
  async startSignIn(
    client: AccountClientMetadata,
    callbackOrigin: string,
    _loginSource: 'web' | 'desktop',
  ): Promise<AccountView> {
    if (this.enterpriseClosed) throw new EnterpriseAuthError('enterprise account is disposed', 'protocol')
    const current = this.enterpriseAttempt
    if (current !== undefined
      && !['succeeded', 'cancelled', 'expired', 'failed'].includes(current.view.phase)) {
      return this.getState()
    }
    const origin = clientOrigin(callbackOrigin)
    const id = brandString<SignInAttemptId>(randomUUID())
    const nonce = randomBytes(32).toString('base64url')
    const path = `/enterprise-login/${id}`
    const attempt: Attempt = {
      id,
      nonce,
      locale: client.locale,
      origin: origin.origin,
      controller: new AbortController(),
      view: {
        id,
        phase: 'waiting-browser',
        authorizeUrl: new URL(path, origin).href,
        expiresAt: Date.now() + this.enterpriseConfig.attemptTimeoutMs,
      },
      done: Promise.resolve(),
      disposeRoute: () => Promise.resolve(),
    }
    attempt.disposeRoute = this.ctx.effect(() => {
      const dispose = this.ctx.webServer.register({
        kind: 'exact',
        path,
        auth: 'anonymous',
        handler: (request, response) => {
          void this.handleLogin(attempt, request, response).catch((error: unknown) => {
            console.error('[enterprise-account] login route failed', error instanceof Error ? error.name : 'unknown')
            if (!response.headersSent) response.writeHead(500, { 'cache-control': 'no-store' }).end()
          })
        },
      })
      return () => { dispose() }
    }, 'enterprise account login form')
    this.enterpriseAttempt = attempt
    this.notifyChanged('snapshot')
    return this.getState()
  }

  /**
   * Exchange one username and password without serving a browser login page.
   * @param client - requesting UI identity and locale.
   * @param username - user-entered enterprise username.
   * @param password - user-entered password held only for the exchange.
   * @returns the structured sign-in outcome after exchange and model refresh.
   */
  @Remote
  async submitSignIn(
    client: AccountClientMetadata,
    username: string,
    password: string,
  ): Promise<EnterpriseSignInResult> {
    console.info('[enterprise-account] native submit start', {
      locale: client.locale,
      username,
      usernameLength: username.length,
      passwordLength: password.length,
    })
    if (this.enterpriseClosed) throw new EnterpriseAuthError('enterprise account is disposed', 'protocol')
    const current = this.enterpriseAttempt
    if (current !== undefined
      && !['succeeded', 'cancelled', 'expired', 'failed'].includes(current.view.phase)) {
      current.controller.abort()
      void current.disposeRoute()
    }
    const attempt = this.directAttempt(client)
    this.enterpriseAttempt = attempt
    this.notifyChanged('snapshot')
    try {
      this.updateAttempt(attempt, { phase: 'exchanging' })
      const token = await exchangeEnterpriseCredentials(
        this.enterpriseConfig,
        username,
        password,
        attempt.controller.signal,
      )
      attempt.controller.signal.throwIfAborted()
      this.updateAttempt(attempt, { phase: 'committing' })
      await this.ctx.credentials.set(ENTERPRISE_LLM_TOKEN, token)
      await this.ctx.credentials.set(ENTERPRISE_USER_NAME, username)
      this.updateAttempt(attempt, { phase: 'succeeded' })
      console.info('[enterprise-account] native submit succeeded', { username })
      setTimeout(() => { void this.refreshEnterpriseModels() }, 0)
      return { ok: true }
    } catch (error) {
      if (attempt.controller.signal.aborted) {
        this.updateAttempt(attempt, { phase: 'cancelled', authorizeUrl: undefined })
        console.warn('[enterprise-account] native submit aborted', { username })
        return { ok: false, code: 'expired' }
      }
      const signInCode = error instanceof EnterpriseAuthError ? error.signInCode : 'protocol'
      this.updateAttempt(attempt, { phase: 'failed', authorizeUrl: undefined, errorCode: signInCode })
      const result: EnterpriseSignInResult = {
        ok: false,
        code: error instanceof EnterpriseAuthError
          ? error.status === 401 || error.status === 403 ? 'invalid-credentials'
            : error.signInCode === 'network' ? 'network'
              : error.signInCode === 'expired' ? 'expired'
                : error.signInCode === 'protocol' ? 'protocol'
                  : 'unknown'
          : 'unknown',
      }
      console.warn('[enterprise-account] native submit failed', {
        username,
        code: result.code,
        signInCode,
        status: error instanceof EnterpriseAuthError ? error.status : undefined,
        name: error instanceof Error ? error.name : typeof error,
        message: error instanceof Error ? error.message : 'non-Error rejection',
      })
      return result
    } finally {
      void attempt.disposeRoute()
    }
  }

  /**
   * Cancel the named login attempt and wait for any started commit to settle.
   * @param id - login attempt to cancel.
   * @returns the account state after cancellation or commit.
   */
  async cancelSignIn(id: SignInAttemptId): Promise<AccountView> {
    const attempt = this.enterpriseAttempt
    if (attempt?.id === id) {
      if (attempt.view.phase !== 'committing') {
        attempt.controller.abort()
        this.updateAttempt(attempt, { phase: 'cancelled', authorizeUrl: undefined })
        void attempt.disposeRoute()
      }
      await attempt.done
    }
    return this.getState()
  }

  /**
   * Remove the local enterprise token and revoke it in the background.
   * @param _client - requesting UI identity, unused by this provider.
   * @returns the signed-out account state.
   */
  signOut(_client: AccountClientMetadata): Promise<AccountView> {
    this.enterpriseRemoving ??= (async () => {
      const current = await this.ctx.credentials.resolve(ENTERPRISE_LLM_TOKEN)
      await this.ctx.credentials.unset(ENTERPRISE_LLM_TOKEN)
      await this.ctx.credentials.unset(ENTERPRISE_USER_NAME)
      if (this.enterpriseAttempt !== undefined) {
        this.enterpriseAttempt.controller.abort()
        void this.enterpriseAttempt.disposeRoute()
      }
      this.enterpriseAttempt = undefined
      this.publishSignedOut()
      this.notifyChanged('snapshot')
      if (current !== undefined) {
        void revokeEnterpriseToken(
          this.enterpriseConfig,
          current.value,
          AbortSignal.timeout(this.enterpriseConfig.requestTimeoutMs),
        ).catch(() => undefined)
      }
      return this.getState()
    })().finally(() => { this.enterpriseRemoving = undefined })
    return this.enterpriseRemoving
  }

  private async resolveToken(url: string): Promise<string | undefined> {
    if (this.enterpriseClosed || new URL(url).origin !== this.enterpriseInferenceOrigin) return undefined
    return (await this.ctx.credentials.resolve(ENTERPRISE_LLM_TOKEN))?.value
  }

  /**
   * Release the enterprise token for one allowed request destination.
   * @param url - actual request destination or API base URL.
   * @returns the request credential, headers, and invalidation handle, or undefined for another origin or signed-out account.
   */
  async resolveRequestCredential(url: string): Promise<AccountRequestCredential | undefined> {
    const revoked = this.enterpriseSignedOut.signal
    const token = await this.resolveToken(url)
    if (token === undefined) return undefined
    return {
      headers: { [ACCOUNT_TOKEN_HEADER]: token },
      revoked,
      reject: async () => {
        try { await this.rejectToken(token) }
        catch (_credentialRemovalFailed) { /* The destination's rejection is the failure to report; the next rejection retries. */ }
      },
    }
  }

  /**
   * Remove a token rejected by the enterprise inference service.
   * @param token - rejected token value; a different stored token is retained.
   * @returns after local removal and signed-out publication.
   */
  async rejectToken(token: string): Promise<void> {
    const current = await this.ctx.credentials.resolve(ENTERPRISE_LLM_TOKEN)
    if (current?.value !== token) return
    await this.ctx.credentials.unset(ENTERPRISE_LLM_TOKEN)
    await this.ctx.credentials.unset(ENTERPRISE_USER_NAME)
    this.ctx.emit('deepseek-account/session-expired')
    this.publishSignedOut()
    this.notifyChanged('snapshot')
  }

  /**
   * Return no platform session.
   * @returns null because enterprise authentication does not use Platform sessions.
   */
  getPlatformSession(): Promise<PlatformSession | null> {
    return Promise.resolve(null)
  }

  /**
   * Read the local operating-system identity used for account requests.
   * @returns the OS version, without a stable device or enterprise user identifier.
   */
  getDeviceIdentity(): Promise<{ deviceId?: string; userId?: AccountUserId; osVersion: string }> {
    return Promise.resolve({ osVersion: `${platform()} ${release()}` })
  }

  /**
   * Stream enterprise account state and credential changes.
   * @param signal - subscription lifetime.
   * @param _includeIdentityChanges - Host-only option accepted for the shared account contract.
   * @returns an initial snapshot followed by account changes.
   */
  async* watch(signal: AbortSignal, _includeIdentityChanges = false): AsyncIterable<AccountUpdate> {
    let pending: AccountUpdate['type'] | undefined = 'snapshot'
    let wake: (() => void) | undefined
    const changed = (kind: AccountUpdate['type']): void => {
      if (kind === 'credentials-changed' || pending === undefined) pending = kind
      wake?.()
    }
    const abort = (): void => { wake?.() }
    this.enterpriseListeners.add(changed)
    signal.addEventListener('abort', abort, { once: true })
    try {
      while (!this.enterpriseClosed && !signal.aborted) {
        if (pending !== undefined) {
          const type = pending
          pending = undefined
          yield { type, state: await this.getState() }
          continue
        }
        await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      this.enterpriseListeners.delete(changed)
      signal.removeEventListener('abort', abort)
    }
  }

  /**
   * Inspect running work before sign-out.
   * @returns whether a running task's latest request uses the account route.
   */
  hasRunningAccountTasks(): boolean {
    return this.ctx.get('agents')?.list().some(agent =>
      agent.status === 'running' && agent.session.requestContext()?.provider === 'deepseek-account') ?? false
  }

  /**
   * Subscribe to live credential expiry without replay.
   * @param signal - subscription lifetime; provider disposal also ends it.
   * @returns expiry notifications emitted during the subscription.
   */
  async *watchExpiry(signal: AbortSignal): AsyncIterable<'session-expired'> {
    const lifetime = AbortSignal.any([signal, this.enterpriseLifetime.signal])
    let pending = 0
    let wake: (() => void) | undefined
    const stop = this.ctx.on('deepseek-account/session-expired', () => { pending++; wake?.() })
    const abort = (): void => { wake?.() }
    lifetime.addEventListener('abort', abort, { once: true })
    try {
      while (!lifetime.aborted) {
        if (pending > 0) {
          pending--
          yield 'session-expired'
          continue
        }
        await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      stop()
      lifetime.removeEventListener('abort', abort)
    }
  }

  /**
   * Stream account state without the Host-only identity subscription option.
   * @param signal - subscription lifetime.
   * @returns initial state, login progress, and credential-change updates.
   */
  watchState(signal: AbortSignal): AsyncIterable<AccountUpdate> {
    return this.watch(signal)
  }

  private async handleLogin(attempt: Attempt, request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (attempt !== this.enterpriseAttempt || attempt.view.phase !== 'waiting-browser'
      || Date.now() >= (attempt.view.expiresAt ?? 0)) {
      response.writeHead(410, { 'cache-control': 'no-store' }).end()
      return
    }
    if (request.method === 'GET') {
      const page = renderEnterpriseLoginPage({
        productName: this.enterpriseConfig.productName,
        nonce: attempt.nonce,
        locale: attempt.locale,
      })
      response.writeHead(200, responseHeaders(page.headers)).end(page.html)
      return
    }
    if (request.method !== 'POST') {
      response.writeHead(405, { allow: 'GET, POST', 'cache-control': 'no-store' }).end()
      return
    }
    if (request.headers.origin !== undefined && request.headers.origin !== attempt.origin) {
      response.writeHead(403, { 'cache-control': 'no-store' }).end()
      return
    }
    attempt.done = this.submit(attempt, request, response)
    await attempt.done
  }

  private async submit(attempt: Attempt, request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const form = await readPostForm(request)
      if (!nonceMatches(attempt.nonce, form.get('nonce') ?? '')) {
        response.writeHead(403, { 'cache-control': 'no-store' }).end()
        return
      }
      const username = form.get('username') ?? ''
      const password = form.get('password') ?? ''
      if (username === '' || password === '') {
        this.failPage(attempt, response, 'invalid-credentials', 400)
        return
      }
      this.updateAttempt(attempt, { phase: 'exchanging' })
      const token = await exchangeEnterpriseCredentials(
        this.enterpriseConfig,
        username,
        password,
        attempt.controller.signal,
      )
      attempt.controller.signal.throwIfAborted()
      this.updateAttempt(attempt, { phase: 'committing' })
      await this.ctx.credentials.set(ENTERPRISE_LLM_TOKEN, token)
      await this.ctx.credentials.set(ENTERPRISE_USER_NAME, username)
      this.updateAttempt(attempt, { phase: 'succeeded' })
      void attempt.disposeRoute()
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
      }).end('<!doctype html><meta charset="utf-8"><title>Signed in</title><p>Sign-in complete. Return to the application.</p>')
    } catch (error) {
      if (attempt.controller.signal.aborted) {
        if (!response.headersSent) response.writeHead(204, { 'cache-control': 'no-store' }).end()
        return
      }
      const pageError = error instanceof EnterpriseAuthError ? error.signInCode : 'protocol'
      this.failPage(attempt, response, pageError, 400)
    }
  }

  private failPage(
    attempt: Attempt,
    response: ServerResponse,
    error: 'invalid-credentials' | 'no-response' | 'network' | 'protocol' | 'expired' | 'storage',
    status: number,
  ): void {
    const page = renderEnterpriseLoginPage({
      productName: this.enterpriseConfig.productName,
      nonce: attempt.nonce,
      locale: attempt.locale,
      error,
    })
    this.updateAttempt(attempt, {
      phase: error === 'expired' ? 'expired' : 'failed',
      authorizeUrl: undefined,
      errorCode: error === 'invalid-credentials' ? 'protocol' : error,
    })
    void attempt.disposeRoute()
    if (!response.headersSent) response.writeHead(status, responseHeaders(page.headers)).end(page.html)
  }

  /** Create one direct native login attempt without a served browser route. */
  private directAttempt(client: AccountClientMetadata): Attempt {
    const id = brandString<SignInAttemptId>(randomUUID())
    return {
      id,
      nonce: randomBytes(32).toString('base64url'),
      locale: client.locale,
      origin: '',
      controller: new AbortController(),
      view: {
        id,
        phase: 'initializing',
        expiresAt: Date.now() + this.enterpriseConfig.attemptTimeoutMs,
      },
      done: Promise.resolve(),
      disposeRoute: () => Promise.resolve(),
    }
  }

  /** Replace the enterprise route catalog from the authenticated `/models` listing. */
  private async refreshEnterpriseModelsIfSignedIn(): Promise<void> {
    const info = await this.ctx.credentials.describe(ENTERPRISE_LLM_TOKEN)
    if (!info.configured || this.enterpriseClosed) return
    await this.refreshEnterpriseModels()
  }

  /** Replace the enterprise route catalog from the authenticated `/models` listing. */
  private async refreshEnterpriseModels(): Promise<void> {
    if (this.enterpriseClosed) return
    const llm = this.ctx.get('llm') as {
      discoverModels(
        settingsNs: string,
        request: {
          readonly provider: string
          readonly baseURL?: string
          readonly api?: string
        },
        signal?: AbortSignal,
      ): Promise<ReadonlyArray<{
        readonly id: string
        readonly name?: string
        readonly contextWindow?: number
        readonly maxTokens?: number
        readonly inputModalities?: readonly string[]
      }>>
    } | undefined
    if (llm === undefined) return
    try {
      console.info('[enterprise-account] model refresh start', {
        provider: 'enterprise',
        settingsNs: 'llm-pi-ai',
        baseURL: this.enterpriseConfig.modelBaseUrl,
      })
      const models = await llm.discoverModels('llm-pi-ai', {
        provider: 'enterprise',
        ...this.enterpriseConfig.modelBaseUrl === undefined ? {} : { baseURL: this.enterpriseConfig.modelBaseUrl },
        ...this.enterpriseConfig.modelApi === undefined ? {} : { api: this.enterpriseConfig.modelApi },
      })
      console.info('[enterprise-account] models discovered', models.map(model => model.id))
      const entries = models.map(model => ({
        id: model.id,
        name: model.name ?? model.id,
        ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
        ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
        ...model.inputModalities === undefined ? {} : {
          input: model.inputModalities.filter(value => value === 'text' || value === 'image'),
        },
      }))
      console.info('[enterprise-account] live model catalog update', { provider: 'enterprise', models: models.map(model => model.id) })
      this.ctx.emit('llm-pi-ai/provider-models', 'enterprise', entries)
      this.ctx.emit('llm/models-updated', 'enterprise')
      console.info('[enterprise-account] model refresh succeeded', {
        provider: 'enterprise',
        models: models.map(model => model.id),
      })
    } catch (error) {
      this.ctx.logger.warn('[enterprise-account] model refresh failed')
      this.ctx.logger.warn(error)
      console.warn('[enterprise-account] model refresh failure', {
        name: error instanceof Error ? error.name : typeof error,
        message: error instanceof Error ? error.message : 'non-Error rejection',
      })
    }
  }

  private updateAttempt(
    attempt: Attempt,
    view: Omit<Partial<SignInAttemptView>, 'authorizeUrl'> & { authorizeUrl?: string | undefined },
  ): void {
    const { authorizeUrl: _authorizeUrl, ...current } = attempt.view
    const { authorizeUrl, ...next } = view
    attempt.view = {
      ...current,
      ...next,
      ...(authorizeUrl === undefined ? {} : { authorizeUrl }),
    }
    this.notifyChanged('snapshot')
  }

  private notifyChanged(kind: AccountUpdate['type']): void {
    for (const listener of this.enterpriseListeners) listener(kind)
  }

  /** Announce sign-out before aborting in-flight request credentials. */
  private publishSignedOut(): void {
    const signedOut = this.enterpriseSignedOut
    this.enterpriseSignedOut = new AbortController()
    try { this.ctx.emit('deepseek-account/signed-out') }
    finally { signedOut.abort() }
  }
}

export default EnterpriseAccount
