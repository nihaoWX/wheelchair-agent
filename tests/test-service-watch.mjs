#!/usr/bin/env node
/**
 * tests/test-service-watch.mjs — the SPV-parent watchdog: no page for a service that was already down
 * at the first observation, one page after a running -> down transition, no duplicate while it stays
 * down, one recovery page, and a ledger that survives a restart. The probe, clock and inbox are stubs;
 * no port is opened.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { readServiceWatch, startServiceWatch, tickServiceWatch } from '../src/spv/liveness/service-watch.js'

const T0 = Date.parse('2026-01-01T00:00:00Z')
const MIN = 60 * 1000
const iso = ms => new Date(ms).toISOString()
const ENTRY = { project: 'tools/demo', entry: { port: 3082 } }
const ROOTS = [{ project: 'tools/demo', entry: ENTRY.entry }]

let passed = 0
const ok = name => {
  passed += 1
  process.stdout.write(`PASS ${name}\n`)
}

const up = () => ({ alive: true, statusCode: 200 })
const down = reason => ({ alive: false, reason })

async function main() {
  const base = await mkdtemp(join(tmpdir(), 'wca-service-watch-'))
  const dirs = []
  const tempDir = async name => {
    const dir = join(base, name)
    await mkdir(dir, { recursive: true })
    dirs.push(dir)
    return dir
  }
  const collect = () => {
    const sent = []
    return { sent, send: async message => sent.push(message) }
  }
  const watchOf = (dataRoot, { probe, clock, send, downAfterMs = 60_000 }) =>
    startServiceWatch({
      roots: ROOTS,
      dataRoot,
      intervalMs: 3_600_000,
      downAfterMs,
      probe,
      send,
      now: () => clock.at,
      log: () => {},
    })
  try {
    // A: first observation is already down — record it, do not page.
    const a = await tempDir('a')
    const aSend = collect()
    const aWatch = await watchOf(a, { probe: async () => down('no listener'), clock: { at: iso(T0) }, send: aSend.send })
    const first = await aWatch.tick()
    aWatch.stop()
    aWatch.stop()
    assert.equal(first.alarms, 0)
    assert.equal(aSend.sent.length, 0)
    let ledger = await readServiceWatch(a)
    assert.equal(ledger.projects['tools/demo'].state, 'down')
    assert.equal(ledger.projects['tools/demo'].notified, true)
    const recoveredFromCold = await tickServiceWatch({
      roots: ROOTS,
      dataRoot: a,
      ledger,
      probe: async () => up(),
      send: aSend.send,
      now: () => iso(T0 + 5 * MIN),
    })
    assert.equal(recoveredFromCold.recoveries, 0)
    assert.equal(aSend.sent.length, 0)
    ok('initial down: recorded but not alarmed, and no recovery page for an outage never announced')

    // B: running -> down pages once after the threshold, not before, and never twice.
    const b = await tempDir('b')
    const bSend = collect()
    const clock = { at: iso(T0) }
    let state = up()
    const bWatch = await watchOf(b, { probe: async () => state, clock, send: bSend.send })
    assert.equal((await bWatch.tick()).alarms, 0)
    assert.equal(bSend.sent.length, 0)
    state = down('ECONNREFUSED 127.0.0.1:3082')
    clock.at = iso(T0 + 30 * 1000)
    assert.equal((await bWatch.tick()).alarms, 0)
    assert.equal(bSend.sent.length, 0)
    // The grace starts at the first down observation (T0+30s), not at the last healthy probe: one
    // full minute of confirmed downtime is required, so T0+70s is still silent and T0+90s pages.
    clock.at = iso(T0 + 70 * 1000)
    assert.equal((await bWatch.tick()).alarms, 0)
    assert.equal(bSend.sent.length, 0)
    clock.at = iso(T0 + 95 * 1000)
    const alarmed = await bWatch.tick()
    assert.equal(alarmed.alarms, 1)
    assert.equal(bSend.sent.length, 1)
    assert.equal(bSend.sent[0].title, '服务掉了：tools/demo')
    assert.match(bSend.sent[0].body, /端口：3082/)
    assert.match(bSend.sent[0].body, new RegExp(`最后在线：${iso(T0)}`))
    assert.match(bSend.sent[0].body, /executor\.resume\(\)/)
    assert.match(bSend.sent[0].body, /ECONNREFUSED/)
    clock.at = iso(T0 + 2 * MIN)
    assert.equal((await bWatch.tick()).alarms, 0)
    assert.equal(bSend.sent.length, 1)
    ok('running -> down: one alarm after the threshold, no duplicate while down')

    // C: the ledger survives a re-create, so a restarted SPV does not repeat the notice.
    bWatch.stop()
    const cWatch = await watchOf(b, { probe: async () => state, clock, send: bSend.send })
    assert.equal((await cWatch.tick()).alarms, 0)
    assert.equal(bSend.sent.length, 1)
    // Recovery pages once and clears.
    state = up()
    clock.at = iso(T0 + 3 * MIN)
    const recovered = await cWatch.tick()
    assert.equal(recovered.recoveries, 1)
    assert.equal(bSend.sent.length, 2)
    assert.equal(bSend.sent[1].title, '服务恢复：tools/demo')
    assert.match(bSend.sent[1].body, /executor\.resume\(\)/)
    clock.at = iso(T0 + 4 * MIN)
    assert.equal((await cWatch.tick()).recoveries, 0)
    assert.equal(bSend.sent.length, 2)
    cWatch.stop()
    ledger = await readServiceWatch(b)
    assert.equal(ledger.projects['tools/demo'].state, 'up')
    assert.equal(ledger.projects['tools/demo'].notified, false)
    ok('ledger survives a re-create; recovery pages exactly once and clears the outage')

    // D: a probe that throws is "down", not a crash.
    const d = await tempDir('d')
    const dSend = collect()
    const dClock = { at: iso(T0) }
    let explode = false
    const dWatch = await watchOf(d, {
      probe: async () => {
        if (explode) throw new Error('boom')
        return up()
      },
      clock: dClock,
      send: dSend.send,
    })
    await dWatch.tick()
    explode = true
    dClock.at = iso(T0 + 2 * MIN)
    const failedProbe = await dWatch.tick()
    assert.equal(failedProbe.down, 1)
    assert.equal(dSend.sent.length, 0)
    dClock.at = iso(T0 + 3 * MIN)
    const alarmedProbe = await dWatch.tick()
    assert.equal(alarmedProbe.alarms, 1)
    assert.equal(dSend.sent.length, 1)
    assert.match(dSend.sent[0].body, /probe failed: boom/)
    dWatch.stop()
    ok('a throwing probe counts as down and never crashes the watcher')

    // E: a corrupt ledger reads as "no observation", not a crash.
    const e = await tempDir('e')
    await mkdir(join(e, 'records'), { recursive: true })
    await writeFile(join(e, 'records', 'service-watch.json'), '{not json')
    assert.deepEqual(await readServiceWatch(e), { version: 1, projects: {} })
    ok('corrupt ledger: an empty observation, never a throw')

    // F: the ledger is written atomically through a temp file (no debris left behind).
    const files = await readdir(join(b, 'records'))
    assert.ok(files.includes('service-watch.json'))
    assert.ok(!files.some(name => name.endsWith('.tmp')), `stray temp file: ${files.join(', ')}`)
    ok('ledger file is present with no temp debris')
    assert.match(await readFile(join(b, 'records', 'service-watch.json'), 'utf8'), /"projects"/)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
  process.stdout.write(`\n${passed} checks passed\n`)
}

await main()
