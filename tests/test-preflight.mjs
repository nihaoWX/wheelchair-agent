#!/usr/bin/env node
/**
 * tests/test-preflight.mjs — the cheap provider preflight. Every request is a stub; nothing here can
 * open a socket or read the operator's real credentials.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  blocksDispatch,
  classifyPreflight,
  parseCredentials,
  PREFLIGHT_EXIT,
  PREFLIGHT_MODEL,
  preflight,
  probeSlot,
  resolveSlots,
} from '../src/spv/liveness/preflight.js'
import { formatPreflight, PREFLIGHT_USAGE } from '../src/cli/preflight.js'

let passed = 0
const ok = name => {
  passed += 1
  process.stdout.write(`PASS ${name}\n`)
}

function response(status, body = '') {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return { ok: status >= 200 && status < 300, status, text: async () => text, url: 'stub' }
}

async function main() {
  // One temporary home keeps `~/.commandcode/auth.json` out of the test.
  const home = await mkdtemp(join(tmpdir(), 'wca-preflight-'))
  try {
    assert.equal(classifyPreflight({ status: 200 }), 'ok')
    assert.equal(classifyPreflight({ status: 402, body: 'payment required' }), 'credit')
    assert.equal(classifyPreflight({ status: 429, body: 'insufficient credits' }), 'credit')
    assert.equal(classifyPreflight({ status: 429, body: 'rate limit exceeded' }), 'rate')
    assert.equal(classifyPreflight({ status: 401, body: 'invalid api key' }), 'credit')
    assert.equal(classifyPreflight({ status: 503, body: 'upstream unavailable' }), 'network')
    assert.equal(classifyPreflight({ status: 400, body: 'bad request shape' }), 'ok')
    assert.equal(classifyPreflight({ error: new Error('ECONNRESET') }), 'network')
    ok('classifyPreflight: credit, rate, auth-as-credit, 5xx/network, odd 4xx is still sendable')

    const refused = await probeSlot(
      { id: 'COMMANDCODE_API_KEY', key: 'sk-dead' },
      {
        apiBase: 'http://preflight.invalid',
        model: 'test-model',
        fetchImpl: async () => response(401, 'invalid api key'),
      },
    )
    assert.equal(refused.result, 'credit')
    assert.equal(refused.auth, true)
    assert.match(refused.reason, /密钥无效/)

    const scoped = await probeSlot(
      { id: 'COMMANDCODE_API_KEY', key: 'sk-scoped' },
      {
        apiBase: 'http://preflight.invalid',
        model: 'test-model',
        fetchImpl: async () => response(403, 'forbidden'),
      },
    )
    assert.equal(scoped.auth, true)
    ok('probeSlot: a 401/403 is flagged as an auth failure with the key-switch reason')

    let request = null
    const slot = { id: 'COMMANDCODE_API_KEY', key: 'sk-test' }
    const one = await probeSlot(slot, {
      apiBase: 'http://preflight.invalid',
      model: 'test-model',
      fetchImpl: async (url, init) => {
        request = { url, init }
        return response(200, '{}')
      },
    })
    assert.equal(one.result, 'ok')
    assert.equal(request.url, 'http://preflight.invalid/provider/v1/chat/completions')
    assert.equal(request.init.method, 'POST')
    assert.equal(request.init.headers.authorization, 'Bearer sk-test')
    const body = JSON.parse(request.init.body)
    assert.equal(body.model, 'test-model')
    assert.equal(body.max_tokens, 1)
    assert.equal(body.stream, false)
    assert.equal(body.messages.length, 1)
    ok('probeSlot: one POST to the provider chat route with max_tokens 1 and a bearer key')

    // Model resolution: the cheap flash default, WCA_PREFLIGHT_MODEL as the override, an explicit
    // model above both, and blank values treated as unset. Reverting the resolver to a constant
    // turns the env cases below red.
    const modelBodies = []
    const captureModel = async (url, init) => {
      modelBodies.push(JSON.parse(init.body).model)
      return response(200, '{}')
    }
    assert.equal(PREFLIGHT_MODEL, 'deepseek/deepseek-v4.1-flash')
    await probeSlot(slot, { env: {}, apiBase: 'http://preflight.invalid', fetchImpl: captureModel })
    assert.equal(modelBodies.at(-1), 'deepseek/deepseek-v4.1-flash')

    await probeSlot(slot, {
      env: { WCA_PREFLIGHT_MODEL: 'deepseek/deepseek-v4-pro' },
      apiBase: 'http://preflight.invalid',
      fetchImpl: captureModel,
    })
    assert.equal(modelBodies.at(-1), 'deepseek/deepseek-v4-pro')

    await probeSlot(slot, {
      model: 'explicit/model',
      env: { WCA_PREFLIGHT_MODEL: 'deepseek/deepseek-v4-pro' },
      apiBase: 'http://preflight.invalid',
      fetchImpl: captureModel,
    })
    assert.equal(modelBodies.at(-1), 'explicit/model')

    await probeSlot(slot, {
      env: { WCA_PREFLIGHT_MODEL: '   ' },
      apiBase: 'http://preflight.invalid',
      fetchImpl: captureModel,
    })
    assert.equal(modelBodies.at(-1), 'deepseek/deepseek-v4.1-flash')
    ok('probeSlot model: flash default, env override, explicit model wins, blank env ignored')

    const calls = []
    const stubbed = result => async (url, init) => {
      calls.push(JSON.parse(init.body))
      return result.shift()
    }

    const fast = await preflight({
      env: {},
      home,
      slots: [{ id: 'a', key: 'k1' }, { id: 'b', key: 'k2' }, { id: 'c', key: 'k3' }],
      fetchImpl: stubbed([response(200, '{}'), response(429, 'rate limit'), response(402, 'credits')]),
    })
    assert.equal(fast.result, 'ok')
    assert.equal(calls.length, 1)
    assert.equal(fast.checked.length, 1)

    const credit = await preflight({
      env: {},
      home,
      slots: [{ id: 'a', key: 'k1' }, { id: 'b', key: 'k2' }],
      fetchImpl: stubbed([response(402, 'no balance'), response(429, 'rate limit')]),
    })
    assert.equal(credit.result, 'credit')
    assert.equal(credit.checked.length, 2)

    const rate = await preflight({
      env: {},
      home,
      slots: [{ id: 'a', key: 'k1' }, { id: 'b', key: 'k2' }],
      fetchImpl: stubbed([response(429, 'rate limit'), response(429, 'slow down')]),
    })
    assert.equal(rate.result, 'rate')

    const network = await preflight({
      env: {},
      home,
      slots: [{ id: 'a', key: 'k1' }],
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED')
      },
    })
    assert.equal(network.result, 'network')
    assert.match(network.reason, /a: network/)

    const none = await preflight({ env: {}, home, slots: [] })
    // No credential is "cannot judge", not "out of credit": it must not hold every dispatch.
    assert.equal(none.result, 'network')
    assert.equal(blocksDispatch(none), false)
    assert.match(none.reason, /COMMANDCODE_API_KEY/)
    ok('preflight: any ok short-circuits, else credit > rate > network, no slot means network')

    // `preflight` resolves the same model as `probeSlot`, so dispatch and the CLI cannot drift.
    const envModel = await preflight({
      env: { WCA_PREFLIGHT_MODEL: 'deepseek/deepseek-v4-pro' },
      home,
      slots: [{ id: 'a', key: 'k1' }],
      fetchImpl: stubbed([response(200, '{}')]),
    })
    assert.equal(envModel.model, 'deepseek/deepseek-v4-pro')
    assert.equal(calls.at(-1).model, 'deepseek/deepseek-v4-pro')

    const defaultModel = await preflight({
      env: {},
      home,
      slots: [{ id: 'a', key: 'k1' }],
      fetchImpl: stubbed([response(200, '{}')]),
    })
    assert.equal(defaultModel.model, 'deepseek/deepseek-v4.1-flash')
    assert.equal(calls.at(-1).model, 'deepseek/deepseek-v4.1-flash')

    const explicitModel = await preflight({
      model: 'explicit/model',
      env: { WCA_PREFLIGHT_MODEL: 'deepseek/deepseek-v4-pro' },
      home,
      slots: [{ id: 'a', key: 'k1' }],
      fetchImpl: stubbed([response(200, '{}')]),
    })
    assert.equal(explicitModel.model, 'explicit/model')
    assert.equal(calls.at(-1).model, 'explicit/model')
    ok('preflight model: same resolver as probeSlot (env override, explicit wins)')

    const allRefused = await preflight({
      env: {},
      home,
      slots: [{ id: 'a', key: 'k1' }, { id: 'b', key: 'k2' }],
      fetchImpl: stubbed([response(401, 'invalid api key'), response(403, 'forbidden')]),
    })
    assert.equal(allRefused.result, 'credit')
    assert.equal(allRefused.auth, true)
    assert.match(allRefused.reason, /密钥无效/)
    assert.equal(blocksDispatch(allRefused), true)

    const mixed = await preflight({
      env: {},
      home,
      slots: [{ id: 'a', key: 'k1' }, { id: 'b', key: 'k2' }],
      fetchImpl: stubbed([response(401, 'invalid api key'), response(402, 'no balance')]),
    })
    assert.equal(mixed.result, 'credit')
    assert.equal(mixed.auth, false)
    ok('preflight: every slot refusing the key is an auth stop, one spent balance is a credit wait')

    assert.equal(blocksDispatch('credit'), true)
    assert.equal(blocksDispatch({ result: 'rate' }), true)
    assert.equal(blocksDispatch({ result: 'ok' }), false)
    assert.equal(blocksDispatch('rate'), true)
    assert.equal(blocksDispatch('ok'), false)
    assert.equal(blocksDispatch('network'), false)
    assert.deepEqual(PREFLIGHT_EXIT, { ok: 0, credit: 1, rate: 2, network: 3 })

    assert.match(PREFLIGHT_USAGE, /--model <id>[^\n]*deepseek\/deepseek-v4\.1-flash/)
    assert.match(PREFLIGHT_USAGE, /WCA_PREFLIGHT_MODEL/)
    assert.doesNotMatch(PREFLIGHT_USAGE, /deepseek-v4-pro/)
    const rendered = formatPreflight({
      model: 'deepseek/deepseek-v4-pro',
      result: 'ok',
      reason: 'a：HTTP 200，可以发送',
      checked: [{ id: 'a', result: 'ok', reason: 'HTTP 200，可以发送' }],
    })
    assert.match(rendered, /^model: deepseek\/deepseek-v4-pro$/m)
    assert.match(rendered, /^preflight: ok/m)
    ok('CLI: usage documents the flash default and the override; output names the model used')

    const refs = parseCredentials('refs:\n  COMMANDCODE_API_KEY: "sk-a"\n  COMMANDCODE_API_KEY_2: sk-b\n  other: nope\n')
    assert.deepEqual(refs, { COMMANDCODE_API_KEY: 'sk-a', COMMANDCODE_API_KEY_2: 'sk-b', other: 'nope' })

    await mkdir(join(home, '.commandcode'), { recursive: true })
    await writeFile(join(home, '.commandcode', 'auth.json'), JSON.stringify({ apiKey: 'sk-auth' }))
    const resolved = resolveSlots({
      env: { COMMANDCODE_API_KEY: 'sk-env' },
      home,
      refs: { COMMANDCODE_API_KEY: 'sk-file', COMMANDCODE_API_KEY_2: 'sk-two', COMMANDCODE_OTHER: 'sk-other' },
    })
    assert.deepEqual(resolved.map(slot => slot.id), ['COMMANDCODE_API_KEY', 'COMMANDCODE_API_KEY_2', 'COMMANDCODE_OTHER', 'default'])
    assert.equal(resolved[0].key, 'sk-env')
    assert.equal(resolved[1].key, 'sk-two')
    assert.equal(resolved[3].key, 'sk-auth')

    const deduped = resolveSlots({ env: { COMMANDCODE_API_KEY: 'sk-same', COMMANDCODE_API_KEY_2: 'sk-same' }, home: join(home, 'empty'), refs: {} })
    assert.equal(deduped.length, 1)
    ok('slots: credentials refs + env override + extra refs + auth.json fallback, duplicate keys collapse')
  } finally {
    await rm(home, { recursive: true, force: true })
  }
  process.stdout.write(`\n${passed} checks passed\n`)
}

await main()
