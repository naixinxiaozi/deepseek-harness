import { createServer } from 'node:http'
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { Peer } from '@deepseek-ai/dsh-client-connection'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootProductionProfile } from '../../../test-support/loader-smoke/tests/fixtures/production-profile.ts'

const roots: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  while (roots.length > 0) await rm(roots.pop()!, { recursive: true, force: true })
})

function openAiChunk(content: string, finishReason: string | null): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'northstar-chat',
    choices: [{ index: 0, delta: content === '' ? {} : { role: 'assistant', content }, finish_reason: finishReason }],
    ...(finishReason === null ? {} : { usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } }),
  })}\n\n`
}

describe('enterprise model composition', () => {
  it('loads the base account descriptors for the enterprise account service', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-enterprise-account-rpc-'))
    roots.push(home)
    const portPatch = join(home, 'random-port.patch.yml')
    await writeFile(portPatch, [
      '- id: webserver',
      '  config:',
      '    host: 127.0.0.1',
      '    port: 0',
      '',
    ].join('\n'))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DSH_TELEMETRY_DISABLED', '1')
    vi.stubEnv('ENTERPRISE_PRODUCT_NAME', 'Northstar Harness')
    vi.stubEnv('ENTERPRISE_LOGIN_URL', 'http://127.0.0.1:9/login')
    vi.stubEnv('ENTERPRISE_USAGE_URL', 'http://127.0.0.1:4000/usage')
    vi.stubEnv('ENTERPRISE_TOP_UP_URL', 'http://127.0.0.1:4000/top-up')
    vi.stubEnv('ENTERPRISE_INFERENCE_ORIGIN', 'https://services.northstar.example')
    vi.stubEnv('ENTERPRISE_ALLOW_LOOPBACK_HTTP', '1')
    vi.stubEnv('ENTERPRISE_MODEL_API', 'openai-completions')
    vi.stubEnv('ENTERPRISE_MODEL_BASE_URL', 'https://services.northstar.example/v1')
    vi.stubEnv('ENTERPRISE_DEFAULT_MODEL', 'northstar-chat')
    vi.stubEnv('ENTERPRISE_MODEL_CATALOG_JSON', JSON.stringify([{
      id: 'northstar-chat',
      contextWindow: 131_072,
      maxTokens: 32_768,
      input: ['text'],
    }]))
    let ctx
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      ctx = await bootProductionProfile({
        binName: 'enterprise-account-rpc',
        profile: 'web',
        overlayPaths: [
          fileURLToPath(new URL('../cordis.patch.yml', import.meta.url)),
          portPatch,
        ],
        prepare: (context) => {
          context.provide('cmdlineArgs', { get: () => [] })
          context.provide('appExit', () => undefined)
          context.provide('appReady', { onReady: () => () => undefined })
        },
      })
      const peer = new Peer(ctx[Context.root], { principal: { kind: 'owner' } })
      await expect(ctx.typertGateway.invoke({
        namespace: 'account',
        method: 'getState',
        args: {},
        peer,
      })).resolves.toMatchObject({
        status: 'signed-out',
        links: {
          usageUrl: 'http://127.0.0.1:4000/usage',
          topUpUrl: 'http://127.0.0.1:4000/top-up',
        },
      })
    } finally {
      stdout.mockRestore()
      await ctx?.fiber.dispose()
    }
  }, 30_000)

  it('returns a structured native login result through the account RPC', async () => {
    const server = createServer((request, response) => {
      if (request.method === 'POST' && request.url === '/login') {
        void (async () => {
          const chunks: Uint8Array[] = []
          for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array))
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { username?: unknown }
          if (body.username === 'wrong') {
            response.writeHead(401).end()
            return
          }
          response.writeHead(200, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ access_token: 'native-token' }))
        })()
        return
      }
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ data: [{ id: 'native-model' }] }))
        return
      }
      response.writeHead(404).end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('enterprise test server did not bind')
    const origin = `http://127.0.0.1:${String(address.port)}`
    const home = await mkdtemp(join(tmpdir(), 'dsh-enterprise-native-login-rpc-'))
    roots.push(home)
    const portPatch = join(home, 'random-port.patch.yml')
    await writeFile(portPatch, [
      '- id: webserver',
      '  config:',
      '    host: 127.0.0.1',
      '    port: 0',
      '',
    ].join('\n'))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DSH_TELEMETRY_DISABLED', '1')
    vi.stubEnv('ENTERPRISE_PRODUCT_NAME', 'Northstar Harness')
    vi.stubEnv('ENTERPRISE_LOGIN_URL', `${origin}/login`)
    vi.stubEnv('ENTERPRISE_USAGE_URL', `${origin}/usage`)
    vi.stubEnv('ENTERPRISE_TOP_UP_URL', `${origin}/top-up`)
    vi.stubEnv('ENTERPRISE_INFERENCE_ORIGIN', origin)
    vi.stubEnv('ENTERPRISE_ALLOW_LOOPBACK_HTTP', '1')
    vi.stubEnv('ENTERPRISE_MODEL_API', 'openai-completions')
    vi.stubEnv('ENTERPRISE_MODEL_BASE_URL', `${origin}/v1`)
    vi.stubEnv('ENTERPRISE_DEFAULT_MODEL', 'native-model')
    vi.stubEnv('ENTERPRISE_MODEL_CATALOG_JSON', JSON.stringify([{
      id: 'native-model',
      contextWindow: 131_072,
      maxTokens: 32_768,
      input: ['text'],
    }]))
    let ctx
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      ctx = await bootProductionProfile({
        binName: 'enterprise-native-login-rpc',
        profile: 'web',
        overlayPaths: [
          fileURLToPath(new URL('../cordis.patch.yml', import.meta.url)),
          portPatch,
        ],
        prepare: (context) => {
          context.provide('cmdlineArgs', { get: () => [] })
          context.provide('appExit', () => undefined)
          context.provide('appReady', { onReady: () => () => undefined })
        },
      })
      const peer = new Peer(ctx[Context.root], { principal: { kind: 'owner' } })
      const modelUpdates: string[] = []
      const modelCatalogs: Array<{ provider: string; models: readonly unknown[] }> = []
      ctx.on('llm/models-updated', (provider: string) => { modelUpdates.push(provider) })
      ctx.on('llm-pi-ai/provider-models', (provider, models) => { modelCatalogs.push({ provider, models }) })
      await expect(ctx.typertGateway.invoke({
        namespace: 'account',
        method: 'submitSignIn',
        args: {
          client: { version: '0.2.2-rc.1', locale: 'en', timezoneOffsetSeconds: 0 },
          username: 'wrong',
          password: 'wrong',
        },
        peer,
      })).resolves.toEqual({ ok: false, code: 'invalid-credentials' })
      await expect(ctx.typertGateway.invoke({
        namespace: 'account',
        method: 'submitSignIn',
        args: {
          client: { version: '0.2.2-rc.1', locale: 'en', timezoneOffsetSeconds: 0 },
          username: 'alice',
          password: 'correct horse',
        },
        peer,
      })).resolves.toEqual({ ok: true })
      await expect(ctx.typertGateway.invoke({
        namespace: 'account',
        method: 'getState',
        args: {},
        peer,
      })).resolves.toMatchObject({ status: 'credential-stored', attempt: { phase: 'succeeded' } })
      await vi.waitFor(() => {
        expect(modelCatalogs).toContainEqual({
          provider: 'enterprise',
          models: [{ id: 'native-model', name: 'native-model' }],
        })
        expect(modelUpdates).toContain('enterprise')
      })
      await expect(ctx.llm.listModels('enterprise')).resolves.toEqual([
        expect.objectContaining({ provider: 'enterprise', id: 'native-model' }),
      ])
    } finally {
      stdout.mockRestore()
      await ctx?.fiber.dispose()
      await new Promise<void>(resolve => server.close(() => { resolve() }))
      server.closeAllConnections()
    }
  }, 30_000)

  it('routes one real Loader turn through llm-pi-ai and persists the local Session', async () => {
    const requests: Array<{ authorization: string | undefined; body: unknown }> = []
    const server = createServer((request, response) => {
      void (async () => {
        const chunks: Uint8Array[] = []
        for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array))
        const text = Buffer.concat(chunks).toString('utf8')
        requests.push({
          authorization: request.headers.authorization,
          body: text === '' ? null : JSON.parse(text),
        })
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.end([
          openAiChunk('enterprise-ok', null),
          openAiChunk('', 'stop'),
          'data: [DONE]\n\n',
        ].join(''))
      })()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('model server did not bind')
    const home = await mkdtemp(join(tmpdir(), 'dsh-enterprise-composition-'))
    roots.push(home)
    await mkdir(join(home, 'sessions'), { recursive: true })
    await writeFile(join(home, '.credentials.yaml'), [
      'version: 1',
      'refs:',
      '  ENTERPRISE_LLM_TOKEN: northstar-token',
      '',
    ].join('\n'))
    vi.stubEnv('DSH_HOME', home)
    vi.stubEnv('DSH_TELEMETRY_DISABLED', '1')
    vi.stubEnv('ENTERPRISE_LLM_TOKEN', 'northstar-token')
    vi.stubEnv('ENTERPRISE_MODEL_BASE_URL', `http://127.0.0.1:${String(address.port)}/v1`)
    vi.stubEnv('ENTERPRISE_MODEL_CATALOG_JSON', JSON.stringify([{
      id: 'northstar-chat',
      contextWindow: 131_072,
      maxTokens: 32_768,
      input: ['text'],
    }]))
    let ctx
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    try {
      ctx = await bootProductionProfile({
        binName: 'enterprise-composition',
        profile: 'headless',
        overlayPaths: [fileURLToPath(new URL('./fixtures/enterprise-model.patch.yml', import.meta.url))],
        prepare: (context) => {
          context.provide('cmdlineArgs', { get: () => ['Reply with the enterprise marker.'] })
          context.provide('appExit', () => undefined)
          context.provide('appReady', { onReady: () => () => undefined })
        },
      })
      for (let attempt = 0; attempt < 100 && requests.length === 0; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      const agent = ctx.agents.list().find(candidate => candidate.session.header.origin !== 'subagent')
      if (agent === undefined) throw new Error('enterprise composition did not create a root agent')
      await agent.whenIdle()
      stdout.mockRestore()
      await ctx.sessions.flush(agent.session)
      const assistant = agent.session.snapshotEvents().findLast(event => event.type === 'assistant/message')
      expect(assistant?.data.message.content).toEqual([{ type: 'text', text: 'enterprise-ok' }])
      expect(requests[0]).toMatchObject({
        authorization: 'Bearer northstar-token',
        body: { model: 'northstar-chat' },
      })
      const stored = await ctx.sessionPersistence.stat(agent.session.id)
      expect(stored).toMatchObject({ header: { id: agent.session.id } })
      expect(JSON.stringify(agent.session.snapshotEvents())).not.toContain('northstar-token')
    } finally {
      stdout.mockRestore()
      await ctx?.fiber.dispose()
      await new Promise<void>(resolve => server.close(() => { resolve() }))
      server.closeAllConnections()
    }
  }, 30_000)
})
