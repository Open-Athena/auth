// React 19's root error options (`rootErrorHandlers`): one `error` event each, with the component stack, while still
// printing or reporting as React's defaults do; and the logger's own window `error` / `console.error` capture skipping
// what they logged.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { install, Logger, type Page } from '../src/client/session-log/logger.js'
import { reported } from '../src/client/session-log/reported.js'

const T0 = Date.UTC(2026, 11, 24, 15)
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0) })
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.doUnmock('../src/client/session-log/logger.js')
})

describe('rootErrorHandlers', () => {
  it('logs each with its component stack, then prints a caught one and reports the others', async () => {
    vi.resetModules()
    const log = vi.fn()
    vi.doMock('../src/client/session-log/logger.js', () => ({ start: () => ({ log, logger: { onStop: null } }) }))
    vi.stubGlobal('addEventListener', () => {})
    vi.stubGlobal('removeEventListener', () => {})
    vi.stubGlobal('fetch', async () => Response.json({ enabled: true, until: T0 + 86_400_000 }))
    const m = await import('../src/client/session-log/index.js')
    expect(await m.bootSessionLog({ build: 'b1' })).toBe(true)
    const con = { error: vi.fn() }
    const report = vi.fn()
    const h = m.rootErrorHandlers({ console: con, report })
    const boom = new Error('boom')
    boom.stack = 'Error: boom\n    at Plot (https://site.test/assets/index.js:1:2)'
    const info = { componentStack: '\n    at Plot\n    at Section\n    at App' }
    h.onCaughtError(boom, info)
    h.onUncaughtError('a string', {})
    h.onRecoverableError(new TypeError('hydration'))
    const st = 'Error: boom\n    at Plot (https://site.test/assets/index.js:1:2)\nComponent stack:\nat Plot\n    at Section\n    at App'
    expect([log.mock.calls.map(([k, f]) => ({ k, ...f as object })), con.error.mock.calls, report.mock.calls.length]).toEqual([
      [
        { k: 'error', msg: 'caught: Error: boom', st },
        { k: 'error', msg: 'a string' },
        { k: 'error', msg: 'recoverable: TypeError: hydration', st: expect.stringMatching(/^TypeError: hydration\n/) },
      ],
      [[boom]],
      2,
    ])
  })
})

describe("the logger's own capture", () => {
  it('skips an error a root handler logged, still printing it, and keeps logging the rest', () => {
    const logger = new Logger({ sid: 'sid-aaaaaa', pid: 'pid-111111', build: 'b1', until: T0 + 86_400_000, send: async () => 204 })
    const origError = vi.fn()
    const win = Object.assign(new EventTarget(), {
      location: { href: 'https://site.test/', origin: 'https://site.test' },
      history: { pushState() {}, replaceState() {} },
      innerWidth: 1280, innerHeight: 800, devicePixelRatio: 2,
      fetch: (async () => new Response(null)) as unknown as typeof fetch,
    })
    const p: Page = { win, doc: Object.assign(new EventTarget(), { visibilityState: 'visible', referrer: '' }), con: { error: origError }, perfNow: () => 0 }
    const undo = install(p, logger)
    const fire = (error: Error) => {
      const e = new Event('error')
      Object.defineProperty(e, 'message', { value: `Uncaught ${error.message}` })
      Object.defineProperty(e, 'error', { value: error })
      win.dispatchEvent(e)
    }
    const logged = new Error('logged')
    reported.add(logged)
    const other = new Error('other')
    other.stack = 'Error: other'
    fire(logged)
    p.con.error(logged)
    fire(other)
    p.con.error('Warning: something')
    expect([
      logger.buffered.filter(e => e.k === 'error' || e.k === 'console').map(({ k, msg }) => ({ k, msg })),
      origError.mock.calls,
    ]).toEqual([
      [{ k: 'error', msg: 'Uncaught other' }, { k: 'console', msg: 'Warning: something' }],
      [[logged], ['Warning: something']],
    ])
    undo()
  })
})
