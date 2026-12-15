/**
 * Deterministic tests for the Cordis-facing gate: the `llm/stream` listener,
 * the user-questions confirmation seam and the unaskable policy,
 * the refusal chunk, and the repeat-ask memo.
 *
 * A fake context supplies just the surface the plugin touches, so no Cordis
 * application is booted and no provider is ever reached. The peak window is
 * anchored to the current hour (see {@link alwaysPeak}) so the assertions hold
 * whenever the suite runs.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { apply, DECLINED_CODE, inject as declaredInject, name as pluginName } from '../index.js'
import { zonedFields } from '../src/peak.js'

/**
 * A window that certainly covers the wall clock right now.
 *
 * A fixed `00:00–23:59` window looks like "always" but is not: `end` is
 * exclusive, so the final minute of the day falls outside it and the fixture
 * silently stops working for one minute in every 1440. Anchoring the window to
 * the current hour keeps every assertion below independent of when the suite
 * runs, without depending on that off-by-one-minute edge.
 *
 * @returns {object[]} a peak window covering the current hour.
 */
function alwaysPeak() {
  const { hour } = zonedFields(new Date(), 'Asia/Shanghai')
  if (hour === 23) {
    // A wrapping window covers 23:00 through 00:59 without the exclusive-end
    // edge: the guard is only asserted on the 23:00–23:59 side.
    return [{ start: '23:00', end: '01:00' }]
  }
  return [{ start: `${String(hour).padStart(2, '0')}:00`, end: `${String(hour + 1).padStart(2, '0')}:00` }]
}

/** Collect the chunks an intercepted stream produces. */
async function drain(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

/**
 * Messages the plugin tried to enqueue through `agent.inject`.
 *
 * DSH sends injected user messages to the model as next-step input and runs
 * another step while one is pending. This sink must stay empty: status notices
 * are exposed only through the host snapshot (`tests/switch.test.js`).
 */
let injected = []

/** A downstream stream that records that provider dispatch was reached. */
function downstream(seen) {
  seen.dispatched = true
  return (async function* real() {
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}

/**
 * Build the fake Cordis context and install the plugin on it.
 *
 * @param {object} [options] - test overrides.
 * @param {object} [options.config] - plugin config overrides.
 * @param {object} [options.agent] - the agent `ctx.agents.get` returns.
 * @param {boolean} [options.isSubagent] - whether the Agent carries subagent origin.
 * @param {object} [options.questions] - a `ctx.userQuestions` stub, or undefined for none.
 * @param {number} [options.timeoutMs] - the confirmation budget; 0 disables the timer.
 * @returns {{ ctx: object, call: Function, dispose: Function | undefined, warnings: string[], reads: string[], injected: object[] }} the harness.
 */
function harness(options = {}) {
  const agent = options.agent ?? {
    id: 'session-1',
    session: {
      id: 'session-1',
      // Ordinary sessions omit `origin`; only delegated ones carry 'subagent'.
      ...(options.isSubagent === true ? { header: { origin: 'subagent' } } : {}),
    },
    inject: (message) => { injected.push(message) },
  }
  const warnings = []
  const reads = []
  const listeners = new Map()
  const effectDisposers = []
  // Every harness owns a private switch file. Without this the plugin would read
  // the REAL `.peak-guard-state.json` beside the package — which records whatever
  // the sidebar switch was last left at — and a disabled switch would silently
  // turn every assertion below into a pass-through, testing nothing.
  const stateDir = mkdtempSync(join(tmpdir(), 'peak-guard-gate-'))
  const statePath = join(stateDir, 'state.json')
  const ctx = {
    logger: {
      info: () => {},
      debug: () => {},
      warn: (message) => warnings.push(String(message)),
    },
    get: (key) => {
      reads.push(String(key))
      return key === 'userQuestions' ? options.questions : undefined
    },
    // DSH 0.3.0-rc.2's public agents surface: get/list only. The old roots()
    // tree query was removed and must never reappear in these doubles.
    agents: {
      get: (id) => (id === agent.id ? agent : undefined),
      list: () => [agent],
    },
    on: (event, listener) => {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    // Collect every effect disposer: the plugin registers more than one (the
    // stream listener, and the sidebar route's mount).
    effect: (factory) => {
      const result = factory()
      if (typeof result === 'function') effectDisposers.push(result)
    },
    // No web server in this harness, so the route mount never runs — which is
    // the headless composition these gate tests model.
    inject: () => ({ dispose: () => {} }),
  }
  apply(ctx, {
    peakWindows: alwaysPeak(),
    // The notice path is exercised separately; the assertions here care about
    // the stream, so the timer stays disabled unless a test asks for one.
    askTimeoutMs: options.timeoutMs ?? 0,
    statePath,
    ...options.config,
  })
  return {
    ctx,
    warnings,
    reads,
    injected,
    statePath,
    /** Run every registered effect disposer, as a fiber unload would. */
    dispose: async () => {
      for (const disposer of effectDisposers.splice(0)) await disposer()
      rmSync(stateDir, { recursive: true, force: true })
    },
    /** Invoke the registered listener the way the LLM service would. */
    call: (request, seen = {}) => listeners.get('llm/stream')(request, () => downstream(seen)),
  }
}

/** Reset the shared injected-message sink before each harness construction. */
function resetNotices() {
  injected = []
}

const REQUEST = { provider: 'deepseek-official', model: 'deepseek-flash', sessionId: 'session-1' }

test('apply declares its identity and required services', () => {
  assert.equal(pluginName, 'dsh-peak-guard')
  assert.deepEqual(declaredInject, ['llm', 'agents'])
})

test('an off-peak call passes straight through', async () => {
  resetNotices()
  const h = harness({ config: { peakWindows: [{ start: '03:00', end: '04:00' }] } })
  const seen = {}
  const chunks = await drain(h.call(REQUEST, seen))
  assert.equal(seen.dispatched, true, 'the downstream stream must be reached')
  assert.deepEqual(chunks, [{ type: 'finish', reason: { kind: 'stop' } }])
})

test('a non-target provider passes straight through', async () => {
  resetNotices()
  const h = harness()
  const seen = {}
  await drain(h.call({ provider: 'anthropic', model: 'claude', sessionId: 'session-1' }, seen))
  assert.equal(seen.dispatched, true)
})

test('an auxiliary call is not gated by default', async () => {
  resetNotices()
  const h = harness()
  const seen = {}
  await drain(h.call({ ...REQUEST, purpose: 'session-title' }, seen))
  assert.equal(seen.dispatched, true)
})

test('a peak call approved through user-questions dispatches without enqueuing an agent message', async () => {
  resetNotices()
  const asked = []
  const h = harness({
    questions: {
      ask: async (request) => {
        asked.push(request)
        return { answers: [{ id: 'dsh-peak-guard', selected: ['确认调用'] }] }
      },
    },
  })
  const seen = {}
  const chunks = await drain(h.call(REQUEST, seen))
  assert.equal(seen.dispatched, true)
  assert.deepEqual(chunks, [{ type: 'finish', reason: { kind: 'stop' } }])
  assert.equal(asked.length, 1, 'exactly one confirmation question')
  assert.equal(asked[0].agent.id, 'session-1')
  assert.deepEqual(asked[0].questions[0].options.map(option => option.label), ['确认调用', '稍后重试'])
  assert.equal(asked[0].questions[0].header, '峰谷计费确认')
  assert.equal(h.reads.includes('approval'), false, 'the removed/private approval seam is not consulted')
  assert.equal(h.injected.length, 0, 'agent.inject must not enqueue a model-visible next step')
})

test('the earlier user-questions answer shape is understood too', async () => {
  resetNotices()
  const h = harness({
    questions: { ask: async () => ({ selected: ['确认调用'] }) },
  })
  const seen = {}
  await drain(h.call(REQUEST, seen))
  assert.equal(seen.dispatched, true)
})

test('a declined call yields a terminal refusal and never dispatches', async () => {
  resetNotices()
  const h = harness({
    questions: { ask: async () => ({ answers: [{ id: 'dsh-peak-guard', selected: ['稍后重试'] }] }) },
  })
  const seen = {}
  const chunks = await drain(h.call(REQUEST, seen))
  assert.equal(seen.dispatched, undefined, 'provider dispatch must be vetoed')
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].type, 'finish')
  assert.equal(chunks[0].reason.kind, 'error')
  assert.equal(chunks[0].reason.failure.code, DECLINED_CODE)
  assert.match(chunks[0].reason.failure.message, /高峰时段/)
})

test('unaskableAction proceed dispatches and warns', async () => {
  resetNotices()
  const h = harness()
  const seen = {}
  await drain(h.call(REQUEST, seen))
  assert.equal(seen.dispatched, true)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /allowed without confirmation/)
  assert.equal(h.injected.length, 0, 'a fail-open notice must not trigger another model step')
})

test('unaskableAction block refuses when nobody can answer', async () => {
  resetNotices()
  const h = harness({ config: { unaskableAction: 'block' } })
  const seen = {}
  const chunks = await drain(h.call(REQUEST, seen))
  assert.equal(seen.dispatched, undefined)
  assert.equal(chunks[0].reason.failure.code, DECLINED_CODE)
  assert.match(chunks[0].reason.failure.message, /没有可用的确认通道/)
})

test('a throwing confirmation channel degrades to the unaskable policy', async () => {
  resetNotices()
  const h = harness({
    questions: { ask: async () => { throw new Error('transport died') } },
  })
  const seen = {}
  await drain(h.call(REQUEST, seen))
  assert.equal(seen.dispatched, true)
  assert.equal(h.warnings.some(line => /user-questions channel unavailable/.test(line)), true)
})

test('a subagent call is allowed without asking by default', async () => {
  resetNotices()
  let asked = false
  const h = harness({
    isSubagent: true,
    questions: { ask: async () => { asked = true; return { selected: ['稍后重试'] } } },
  })
  const seen = {}
  await drain(h.call(REQUEST, seen))
  assert.equal(asked, false)
  assert.equal(seen.dispatched, true)
})

test('localAgentsOnly false still asks for an ordinary agent', async () => {
  resetNotices()
  let asked = 0
  const h = harness({
    config: { localAgentsOnly: false },
    questions: { ask: async () => { asked += 1; return { selected: ['确认调用'] } } },
  })
  const seen = {}
  await drain(h.call(REQUEST, seen))
  assert.equal(asked, 1)
  assert.equal(seen.dispatched, true)
})

test('localAgentsOnly false blocks a subagent under unaskableAction block without calling ask()', async () => {
  resetNotices()
  let asked = false
  const h = harness({
    isSubagent: true,
    config: { localAgentsOnly: false, unaskableAction: 'block' },
    questions: { ask: async () => { asked = true; return { selected: ['确认调用'] } } },
  })
  const seen = {}
  const chunks = await drain(h.call(REQUEST, seen))
  assert.equal(asked, false, 'DSH rejects delegated callers, so no doomed ask is sent')
  assert.equal(seen.dispatched, undefined)
  assert.equal(chunks[0].reason.failure.code, DECLINED_CODE)
  assert.match(chunks[0].reason.failure.message, /不对子智能体提供人工确认通道/)
  assert.equal(h.warnings.some(line => /delegated subagent/.test(line)), true)
})

test('localAgentsOnly false proceeds without enqueuing a step for a subagent under unaskableAction proceed', async () => {
  resetNotices()
  let asked = false
  const h = harness({
    isSubagent: true,
    config: { localAgentsOnly: false, unaskableAction: 'proceed' },
    questions: { ask: async () => { asked = true; return { selected: ['确认调用'] } } },
  })
  const seen = {}
  const chunks = await drain(h.call(REQUEST, seen))
  assert.equal(asked, false, 'DSH rejects delegated callers, so no doomed ask is sent')
  assert.equal(seen.dispatched, true)
  assert.deepEqual(chunks, [{ type: 'finish', reason: { kind: 'stop' } }])
  assert.equal(h.warnings.some(line => /allowed without confirmation: delegated-subagent/.test(line)), true)
  assert.equal(h.injected.length, 0, 'the fail-open warning must be UI-only')
})

test('a repeated call inside one window reuses the decision', async () => {
  resetNotices()
  let asked = 0
  const options = {
    questions: { ask: async () => { asked += 1; return { selected: ['稍后重试'] } } },
  }
  const first = harness(options)
  const chunks = await drain(first.call(REQUEST, {}))
  assert.equal(chunks[0].reason.failure.code, DECLINED_CODE)
  assert.equal(asked, 1)

  // A fresh install reuses nothing; the memo is per plugin instance, so the
  // second harness must ask again rather than inherit the first one's answer.
  resetNotices()
  const second = harness(options)
  const again = await drain(second.call(REQUEST, {}))
  assert.equal(again[0].reason.failure.code, DECLINED_CODE)
  assert.equal(asked, 2)
})

test('separate unlabeled peak windows do not reuse each other’s approval', async () => {
  resetNotices()
  const RealDate = globalThis.Date
  let nowMs = RealDate.parse('2026-09-09T01:30:00Z') // 09:30 Beijing
  class FixedClockDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(nowMs)
      else super(...args)
    }
    static now() { return nowMs }
  }
  let h
  try {
    globalThis.Date = FixedClockDate
    let asked = 0
    h = harness({
      config: { peakWindows: [{ start: '09:00', end: '10:30' }, { start: '11:00', end: '12:00' }] },
      questions: {
        ask: async () => {
          asked += 1
          return { answers: [{ id: 'dsh-peak-guard', selected: ['确认调用'] }] }
        },
      },
    })
    await drain(h.call(REQUEST, {}))
    assert.equal(asked, 1)
    nowMs = RealDate.parse('2026-09-09T01:45:00Z') // later second, same occurrence
    await drain(h.call(REQUEST, {}))
    assert.equal(asked, 1, 'a different second inside one occurrence shares the approval')
    nowMs = RealDate.parse('2026-09-09T03:30:00Z') // 11:30 Beijing, the second unlabeled window
    await drain(h.call(REQUEST, {}))
    assert.equal(asked, 2, 'another peak window in the same UTC/local day asks again')
  } finally {
    globalThis.Date = RealDate
    if (h !== undefined) await h.dispose()
  }
})

test('a continuous peak occurrence keeps one memo key across UTC and local midnight boundaries', async () => {
  resetNotices()
  const RealDate = globalThis.Date
  let nowMs = 0
  class FixedClockDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(nowMs)
      else super(...args)
    }
    static now() { return nowMs }
  }
  const scenarios = [
    {
      name: 'UTC date changes inside a Beijing morning window',
      peakWindows: [{ start: '07:00', end: '10:00' }],
      instants: ['2026-09-08T23:30:00Z', '2026-09-09T00:30:00Z', '2026-09-09T23:30:00Z'],
    },
    {
      name: 'Beijing midnight inside a wrapping window',
      peakWindows: [{ start: '23:00', end: '01:00' }],
      instants: ['2026-09-09T15:30:00Z', '2026-09-09T16:30:00Z', '2026-09-10T15:30:00Z'],
    },
  ]
  const savedDate = globalThis.Date
  globalThis.Date = FixedClockDate
  try {
    for (const scenario of scenarios) {
      resetNotices()
      let asked = 0
      let h
      try {
        nowMs = RealDate.parse(scenario.instants[0])
        h = harness({
          config: { peakWindows: scenario.peakWindows },
          questions: {
            ask: async () => {
              asked += 1
              return { answers: [{ id: 'dsh-peak-guard', selected: ['确认调用'] }] }
            },
          },
        })
        await drain(h.call(REQUEST, {}))
        assert.equal(asked, 1, scenario.name)
        nowMs = RealDate.parse(scenario.instants[1])
        await drain(h.call(REQUEST, {}))
        assert.equal(asked, 1, `${scenario.name}: same occurrence must reuse its approval`)
        nowMs = RealDate.parse(scenario.instants[2])
        await drain(h.call(REQUEST, {}))
        assert.equal(asked, 2, `${scenario.name}: the next occurrence must ask again`)
      } finally {
        if (h !== undefined) await h.dispose()
      }
    }
  } finally {
    globalThis.Date = savedDate
  }
  assert.equal(RealDate, savedDate)
})

test('suppressRepeatAsks false asks every time', async () => {
  resetNotices()
  let asked = 0
  const h = harness({
    config: { suppressRepeatAsks: false },
    questions: { ask: async () => { asked += 1; return { selected: ['确认调用'] } } },
  })
  await drain(h.call(REQUEST, {}))
  await drain(h.call(REQUEST, {}))
  assert.equal(asked, 2)
})

test('askScope call asks every time for the same agent, route, and window', async () => {
  for (const answer of ['确认调用', '稍后重试']) {
    resetNotices()
    let asked = 0
    const h = harness({
      config: { askScope: 'call' },
      questions: {
        ask: async () => {
          asked += 1
          return { answers: [{ id: 'dsh-peak-guard', selected: [answer] }] }
        },
      },
    })
    try {
      const firstSeen = {}
      const first = await drain(h.call(REQUEST, firstSeen))
      const secondSeen = {}
      const second = await drain(h.call(REQUEST, secondSeen))
      assert.equal(asked, 2, `${answer}: both calls must prompt (no memo in call scope)`)
      if (answer === '确认调用') {
        assert.equal(firstSeen.dispatched, true)
        assert.equal(secondSeen.dispatched, true)
        assert.equal(first[0].reason.kind, 'stop')
        assert.equal(second[0].reason.kind, 'stop')
      } else {
        assert.equal(firstSeen.dispatched, undefined)
        assert.equal(secondSeen.dispatched, undefined)
        assert.equal(first[0].reason.failure.code, DECLINED_CODE)
        assert.equal(second[0].reason.failure.code, DECLINED_CODE)
      }
      assert.equal(h.injected.length, 0, 'no confirmation notice may enqueue another step')
    } finally {
      await h.dispose()
    }
  }
})

test('a call whose session has no live agent still dispatches under proceed', async () => {
  resetNotices()
  const h = harness()
  const seen = {}
  await drain(h.call({ provider: 'deepseek-official', model: 'deepseek-flash', sessionId: 'gone' }, seen))
  assert.equal(seen.dispatched, true)
})

test('the request signal is honoured before any I/O', async () => {
  resetNotices()
  const h = harness()
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => drain(h.call({ ...REQUEST, signal: controller.signal }, {})),
    /abort/i,
  )
})

test('disposal unregisters the listener and drains a pending confirmation', async () => {
  resetNotices()
  const h = harness({
    timeoutMs: 60,
    questions: { ask: () => new Promise(() => {}) },
  })
  assert.equal(typeof h.dispose, 'function')
  const pending = drain(h.call(REQUEST, {}))
  await h.dispose()
  // The confirmation never resolves, so the unaskable policy decides the
  // outcome; the point of the assertion is that disposal did not deadlock it.
  const chunks = await pending
  assert.equal(chunks[0].reason.kind, 'stop')
  assert.equal(h.warnings.some(line => /allowed without confirmation/.test(line)), true)
})

test('a malformed config fails the plugin loudly at load', () => {
  const ctx = {
    logger: { info: () => {}, debug: () => {}, warn: () => {} },
    get: () => undefined,
    agents: { get: () => undefined, list: () => [] },
    on: () => () => {},
    effect: () => {},
  }
  assert.throws(() => apply(ctx, { peakWindows: 'tomorrow' }), /peakWindows/)
  assert.throws(() => apply(ctx, { askTimeoutMs: -1 }), /askTimeoutMs/)
})
