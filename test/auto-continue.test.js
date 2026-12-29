// test/auto-continue.test.js — unit tests for the pure auto-continue primitives.
import { describe, it, expect } from 'vitest'
import {
  RETRYABLE_END_REASONS,
  isRetryableEnd,
  backoffDelayMs,
  scheduleCooldown,
  inCooldown,
  makeDisarmedState,
  armState,
  shouldAutoContinue,
  allowsPostEndEmit,
  consumeContinuation,
  isSelfEcho,
  isHandoffStub,
  textHasQuestionMark,
  retryAttemptKey,
  requestIdForAttempt,
  isPersistenceArmed,
  armedSessionIds,
  applyAutoContinuePref,
  AUTOCONTINUE_SESSION_KEY,
} from '../src-client/auto-continue.js'

describe('isRetryableEnd', () => {
  it('accepts error, interrupted and max-tokens reasons', () => {
    expect(RETRYABLE_END_REASONS).toContain('error')
    expect(RETRYABLE_END_REASONS).toContain('interrupted')
    expect(RETRYABLE_END_REASONS).toContain('max-tokens')
    expect(isRetryableEnd({ kind: 'error' })).toBe(true)
    expect(isRetryableEnd({ kind: 'interrupted' })).toBe(true)
    expect(isRetryableEnd({ kind: 'max-tokens' })).toBe(true)
    expect(isRetryableEnd({ kind: 'error', error: { message: 'CONTEXT_WINDOW_EXCEEDED' } })).toBe(true)
  })

  it('rejects completion, unknown kinds and garbage', () => {
    expect(isRetryableEnd({ kind: 'completion' })).toBe(false)
    expect(isRetryableEnd({ kind: 'watched-arithmetic' })).toBe(false)
    expect(isRetryableEnd({ kind: 'canceled' })).toBe(false)
    expect(isRetryableEnd(null)).toBe(false)
    expect(isRetryableEnd(undefined)).toBe(false)
    expect(isRetryableEnd({})).toBe(false)
    expect(isRetryableEnd({ kind: '' })).toBe(false)
  })

  // The split the user asked for: process/environment hard interruption
  // (→ session-level `interrupted` turn/end) MUST auto-continue, while a
  // user clicking Stop / new input taking over the turn (→ session-level
  // `aborted` turn/end carrying an `AgentCancelCause`) must NOT. DSH's
  // TurnEndReasonMap already spells these as distinct `reason.kind` values,
  // so the retryable whitelist alone implements the whole distinction —
  // `aborted` is never in RETRYABLE_END_REASONS.
  it('auto-continues on environment/process interruption (kind "interrupted")', () => {
    // Crash-orphaned turn closed after the fact / live-recovery closer.
    expect(isRetryableEnd({ kind: 'interrupted' })).toBe(true)
  })

  it('never auto-continues on a user stop / new-input takeover (kind "aborted")', () => {
    // `aborted` groups all AgentCancelCause origins (user, parent, hook,
    // disposed) and is explicitly excluded from the retryable whitelist.
    expect(isRetryableEnd({ kind: 'aborted' })).toBe(false)
    expect(isRetryableEnd({ kind: 'aborted', reason: { kind: 'user' } })).toBe(false)
    expect(isRetryableEnd({ kind: 'aborted', reason: { kind: 'parent' } })).toBe(false)
    expect(isRetryableEnd({ kind: 'aborted', reason: { kind: 'hook', reason: 'test' } })).toBe(false)
    expect(isRetryableEnd({ kind: 'aborted', reason: { kind: 'disposed' } })).toBe(false)
  })
})

describe('backoffDelayMs', () => {
  it('starts at the grace period and doubles each level', () => {
    expect(backoffDelayMs(5000, 0, null)).toBe(5000)
    expect(backoffDelayMs(5000, 1, null)).toBe(10000)
    expect(backoffDelayMs(5000, 2, null)).toBe(20000)
    expect(backoffDelayMs(5000, 3, null)).toBe(40000)
  })

  it('caps at maxBackoffMs and never overflows', () => {
    expect(backoffDelayMs(5000, 10, 300000)).toBe(300000)
    expect(backoffDelayMs(5000, 2, 15000)).toBe(15000)
    expect(backoffDelayMs(5000, 999, 300000)).toBe(300000)
    expect(Number.isFinite(backoffDelayMs(999999, 999, null))).toBe(true)
  })

  it('treats a non-positive grace as zero delay and negative level as level 0', () => {
    expect(backoffDelayMs(0, 3, null)).toBe(0)
    expect(backoffDelayMs(-100, 3, null)).toBe(0)
    expect(backoffDelayMs(5000, -3, null)).toBe(5000)
    expect(backoffDelayMs(5000, undefined, null)).toBe(5000)
  })
})

describe('cooldown scheduling', () => {
  it('scheduleCooldown returns now + cooldownMs for positive intervals', () => {
    expect(scheduleCooldown(1000, 20000)).toBe(21000)
    expect(scheduleCooldown(123456, 5000)).toBe(128456)
  })

  it('scheduleCooldown returns null for absent or non-positive intervals', () => {
    expect(scheduleCooldown(1000, 0)).toBe(null)
    expect(scheduleCooldown(1000, -5)).toBe(null)
    expect(scheduleCooldown(1000, null)).toBe(null)
    expect(scheduleCooldown(1000, undefined)).toBe(null)
  })

  it('inCooldown respects the deadline boundaries', () => {
    var until = scheduleCooldown(1000, 20000) // 21000 → next action allowed at/after 21000
    expect(inCooldown(until, 500)).toBe(true)    // any time before the deadline is still cooldown
    expect(inCooldown(until, 20000)).toBe(true)  // just before the deadline
    expect(inCooldown(until, 21000)).toBe(false) // exactly at the deadline → allowed
    expect(inCooldown(until, 999999)).toBe(false) // after → allowed
    expect(inCooldown(null, 20000)).toBe(false)  // no cooldown configured
    expect(inCooldown(21000, null)).toBe(false)
  })
})

describe('armed-state machine helpers', () => {
  it('makeDisarmedState starts disarmed with no budget', () => {
    var s = makeDisarmedState()
    expect(s.armed).toBe(false)
    expect(s.paused).toBe(false)
    expect(s.remaining).toBe(0)
    expect(s.sessionId).toBe(null)
    expect(s.cooldownUntil).toBe(null)
  })

  it('armState keys the budget to a session and resets backoff', () => {
    var s = armState(makeDisarmedState(), 'sess-1', 4, 5000)
    expect(s.armed).toBe(true)
    expect(s.paused).toBe(false)
    expect(s.sessionId).toBe('sess-1')
    expect(s.remaining).toBe(4)
    expect(s.backoffLevel).toBe(0)
    expect(s.lastSendAt).toBe(5000)
    expect(s.cooldownUntil).toBe(null)
  })

  it('armState clamps a non-positive budget to 0', () => {
    var s = armState(makeDisarmedState(), 'sess-1', 0, 1)
    expect(s.remaining).toBe(0)
    expect(s.sessionId).toBe('sess-1')
  })

  it('shouldAutoContinue requires armed + budget + no cooldown + not paused', () => {
    var armed = armState(makeDisarmedState(), 'sess-1', 4, 0)
    expect(shouldAutoContinue(armed, 1)).toBe(true)

    expect(shouldAutoContinue(makeDisarmedState(), 1)).toBe(false)

    var exhausted = consumeContinuation(armed, 1, 100) // last slot spent
    expect(exhausted.remaining).toBe(3)
    expect(shouldAutoContinue(exhausted, 1)).toBe(false) // now inside cooldown

    var afterCooldown = { ...exhausted, cooldownUntil: scheduleCooldown(1, 100) }
    expect(shouldAutoContinue(afterCooldown, 1)).toBe(false)
    expect(shouldAutoContinue(afterCooldown, 200)).toBe(true)

    expect(shouldAutoContinue({ ...armed, paused: true }, 1)).toBe(false)
    expect(shouldAutoContinue({ ...armed, remaining: 0 }, 1)).toBe(false)
  })

  it('consumeContinuation spends budget, raises level and opens cooldown', () => {
    var s = armState(makeDisarmedState(), 'sess-1', 4, 1000)
    var c1 = consumeContinuation(s, 1000, 20000)
    expect(c1.remaining).toBe(3)
    expect(c1.backoffLevel).toBe(1)
    expect(c1.cooldownUntil).toBe(21000)

    var c2 = consumeContinuation(c1, 21000, 20000)
    expect(c2.remaining).toBe(2)
    expect(c2.backoffLevel).toBe(2)
    expect(c2.cooldownUntil).toBe(41000)

    var c3 = consumeContinuation({ ...c2, remaining: 1 }, 41000, 20000)
    expect(c3.remaining).toBe(0) // floored at 0, never negative
    expect(c3.backoffLevel).toBe(3)
  })
})

describe('isSelfEcho (§5.4 echo recognition)', () => {
  var entry = { source: { kind: 'user', rpcId: 'req-1' }, text: '继续', ts: 1000 }
  var CONT = '继续'
  var WINDOW = 30000

  it('matches our own echoed continue when rpcId exactly matches and it lands in-window', () => {
    expect(isSelfEcho(entry, 'req-1', CONT, WINDOW, 500, 1000)).toBe(true)
  })

  it('matches an rpcId-less user message with the same text inside the window', () => {
    var noRpc = { source: { kind: 'user' }, text: CONT, ts: 1000 }
    expect(isSelfEcho(noRpc, 'req-1', CONT, WINDOW, 500, 1000)).toBe(true)
  })

  it('rejects a user message whose rpcId differs from our pending requestId', () => {
    // A UI/other-rpc user message with the same text must NOT read as our echo.
    var otherRpc = { source: { kind: 'user', rpcId: 'req-OTHER' }, text: CONT, ts: 1000 }
    expect(isSelfEcho(otherRpc, 'req-1', CONT, WINDOW, 500, 1000)).toBe(false)
  })

  it('rejects an rpc-carrying entry when there is no pending requestId', () => {
    expect(isSelfEcho(entry, null, CONT, WINDOW, 500, 1000)).toBe(false)
  })

  it('rejects non-user sources', () => {
    var bot = { source: { kind: 'other' }, text: CONT, ts: 1000 }
    expect(isSelfEcho(bot, 'req-1', CONT, WINDOW, 500, 1000)).toBe(false)
    var noSource = { text: CONT, ts: 1000 }
    expect(isSelfEcho(noSource, 'req-1', CONT, WINDOW, 500, 1000)).toBe(false)
    expect(isSelfEcho(null, 'req-1', CONT, WINDOW, 500, 1000)).toBe(false)
  })

  it('rejects different text', () => {
    var cont = { source: { kind: 'user', rpcId: 'req-1' }, text: '说下去', ts: 1000 }
    expect(isSelfEcho(cont, 'req-1', CONT, WINDOW, 500, 1000)).toBe(false)
  })

  it('rejects an entry outside the echo window', () => {
    expect(isSelfEcho(entry, 'req-1', CONT, WINDOW, 500, 500 + WINDOW + 1)).toBe(false)
  })

  it('treats a missing window as no window constraint', () => {
    expect(isSelfEcho(entry, 'req-1', CONT, 0, 500, 999999)).toBe(true)
    expect(isSelfEcho(entry, 'req-1', CONT, null, 500, 999999)).toBe(true)
  })
})

describe('idempotent requestId (§5.8)', () => {
  it('retryAttemptKey is distinct per session and attempt', () => {
    expect(retryAttemptKey('a', 1)).toBe('a#1')
    expect(retryAttemptKey('b', 1)).not.toBe(retryAttemptKey('a', 1))
    expect(retryAttemptKey('a', 2)).not.toBe(retryAttemptKey('a', 1))
    expect(retryAttemptKey(null, 1)).toBe('#1')
  })

  it('requestIdForAttempt mints at most once per key', () => {
    var cache = new Map()
    var calls = 0
    function mint(key) { calls += 1; return 'req-' + calls }
    var first = requestIdForAttempt(cache, retryAttemptKey('a', 1), mint)
    var again = requestIdForAttempt(cache, retryAttemptKey('a', 1), mint)
    expect(first).toBe(again)
    expect(calls).toBe(1)

    var other = requestIdForAttempt(cache, retryAttemptKey('a', 2), mint)
    expect(other).not.toBe(first)
    expect(calls).toBe(2)
    // A different session shares no cache slot.
    var sessB = requestIdForAttempt(cache, retryAttemptKey('b', 1), mint)
    expect(sessB).not.toBe(first)
    expect(calls).toBe(3)
  })

  it('requestIdForAttempt tolerates a missing cache without minting', () => {
    expect(requestIdForAttempt(null, 'x#1', function () { throw new Error('should not mint') })).toBe(null)
  })
})

describe('isHandoffStub', () => {
  it('accepts leading 让我 (Chinese hand-off)', () => {
    expect(isHandoffStub('让我来检查这个')).toBe(true)
    expect(isHandoffStub('让我'), 'exact 让我').toBe(true)
    expect(isHandoffStub('让我分析一下失败原因')).toBe(true)
  })

  it('accepts leading 让我来', () => {
    expect(isHandoffStub('让我来帮你修复')).toBe(true)
    expect(isHandoffStub('让我来完成这个任务')).toBe(true)
  })

  it('accepts let me ignoring case and leading whitespace', () => {
    expect(isHandoffStub('let me check that')).toBe(true)
    expect(isHandoffStub('Let me try again')).toBe(true)
    expect(isHandoffStub('LET ME look at the logs')).toBe(true)
    expect(isHandoffStub('  \n\tlet me debug this'), 'leading whitespace').toBe(true)
  })

  it('rejects a phrase that is only a substring, not a prefix', () => {
    expect(isHandoffStub('please let me handle it'), 'starts with please').toBe(false)
    expect(isHandoffStub('先让我来'), '"先" before 让我来').toBe(false)
  })

  it('rejects completion-like or empty text', () => {
    expect(isHandoffStub('已完成任务')).toBe(false)
    expect(isHandoffStub('done')).toBe(false)
    expect(isHandoffStub(''), 'empty string').toBe(false)
    expect(isHandoffStub('   '), 'whitespace only').toBe(false)
    expect(isHandoffStub(null)).toBe(false)
    expect(isHandoffStub(undefined)).toBe(false)
    expect(isHandoffStub(42)).toBe(false)
    expect(isHandoffStub({ text: '让我来' }), 'object, not a string').toBe(false)
  })

  it('accepts handoff text produced mid-sentence with a leading bullet is not matched, bare 让我 is', () => {
    // A handoff stub is only counted when the phrase is at the very start.
    expect(isHandoffStub('好的，让我来')).toBe(false)
    expect(isHandoffStub('让我来，我来处理')).toBe(true)
  })
})

describe('textHasQuestionMark', () => {
  it('detects a half-width "?" anywhere in the text', () => {
    expect(textHasQuestionMark('你希望我怎么做?')).toBe(true)
    expect(textHasQuestionMark('要继续吗?')).toBe(true)
    expect(textHasQuestionMark('第一步完成。是否继续?')).toBe(true)
  })

  it('detects a full-width "？" anywhere in the text', () => {
    expect(textHasQuestionMark('接下来你想让我做什么？')).toBe(true)
    expect(textHasQuestionMark('这样可以吗？')).toBe(true)
    expect(textHasQuestionMark('分析完成，是否保存？')).toBe(true)
  })

  it('is false on an empty/absent/non-string input', () => {
    expect(textHasQuestionMark('')).toBe(false)
    expect(textHasQuestionMark('   ')).toBe(false)
    expect(textHasQuestionMark(null)).toBe(false)
    expect(textHasQuestionMark(undefined)).toBe(false)
    expect(textHasQuestionMark(42)).toBe(false)
    expect(textHasQuestionMark({ text: '?' }), 'object, not a string').toBe(false)
  })

  it('is false when no question mark is present', () => {
    expect(textHasQuestionMark('已完成所有任务。')).toBe(false)
    expect(textHasQuestionMark('done')).toBe(false)
    expect(textHasQuestionMark('让我来处理这个错误。')).toBe(false)
  })
})

describe('per-session persistence (isPersistenceArmed / AUTOCONTINUE_SESSION_KEY)', () => {
  it('exposes a namespaced localStorage key consistent with other ctx-mon toggles', () => {
    // Same storage namespace as the main context monitor, distinct key.
    expect(AUTOCONTINUE_SESSION_KEY.startsWith('dsh-flash-ctx-mon:')).toBe(true)
    expect(AUTOCONTINUE_SESSION_KEY).toBe('dsh-flash-ctx-mon:autocontinue-sessions')
  })

  it('re-arms ONLY a session the user last left armed (explicit true)', () => {
    const prefs = { 'sess-a': true, 'sess-b': false }
    expect(isPersistenceArmed(prefs, 'sess-a')).toBe(true)
    expect(isPersistenceArmed(prefs, 'sess-b')).toBe(false)
  })

  it('never auto-re-arms a session with no stored entry (default = not armed)', () => {
    expect(isPersistenceArmed(null, 'new-session')).toBe(false)
    expect(isPersistenceArmed(undefined, 'new-session')).toBe(false)
    expect(isPersistenceArmed({}, 'new-session')).toBe(false)
  })

  it('ignores malformed or non-boolean stored values', () => {
    // A string "true" must not be treated as armed — only strict booleans.
    expect(isPersistenceArmed({ s: 'true' }, 's')).toBe(false)
    expect(isPersistenceArmed({ s: 1 }, 's')).toBe(false)
    expect(isPersistenceArmed({ s: null }, 's')).toBe(false)
    expect(isPersistenceArmed('garbage', 's')).toBe(false)
  })

  // The inventory surface (settings panel): the runner is single-slot, but the
  // persisted map keeps one key per armed session, and those extra keys must be
  // listable — otherwise "one chip" reads as "only one session armed".
  it('lists every armed session, current first then by id', () => {
    const prefs = { 'sess-c': true, 'sess-a': true, 'sess-b': false }
    expect(armedSessionIds(prefs, 'sess-c')).toEqual(['sess-c', 'sess-a'])
    expect(armedSessionIds(prefs, 'sess-z')).toEqual(['sess-a', 'sess-c'])
  })

  it('returns an empty inventory for missing or malformed prefs', () => {
    expect(armedSessionIds(null, 's')).toEqual([])
    expect(armedSessionIds(undefined, 's')).toEqual([])
    expect(armedSessionIds({}, 's')).toEqual([])
    expect(armedSessionIds('garbage', 's')).toEqual([])
    // Strict-boolean entries only, same rule as isPersistenceArmed.
    expect(armedSessionIds({ s: 'true' }, 's')).toEqual([])
  })

  // Storage hygiene: disarming an archived/closed session must not leave a
  // stale entry behind — a stored `false` is identical to a missing entry, so
  // keeping it would let old sessions accumulate in localStorage forever.
  it('arming stores true for the session (survives switching/reload)', () => {
    expect(applyAutoContinuePref({}, 'sess-a', true)).toEqual({ 'sess-a': true })
    const merged = applyAutoContinuePref({ 'sess-old': true }, 'sess-b', true)
    expect(merged).toEqual({ 'sess-old': true, 'sess-b': true })
  })

  it('disarming DROPS the key rather than storing false', () => {
    expect(applyAutoContinuePref({ 'sess-a': true }, 'sess-a', false)).toBe(null)
    const kept = applyAutoContinuePref({ 'sess-a': true, 'sess-b': true }, 'sess-b', false)
    expect(kept).toEqual({ 'sess-a': true })
  })

  it('disarming a session with no stored entry is a no-op', () => {
    expect(applyAutoContinuePref(null, 'unknown', false)).toBe(null)
    expect(applyAutoContinuePref({}, 'unknown', false)).toBe(null)
  })

  it('a returned null means the caller must clear the localStorage key', () => {
    // null (no remaining entries) is the signal to removeItem; a non-null map
    // is the signal to setItem — never an empty object lingering in storage.
    expect(applyAutoContinuePref({ 'only': true }, 'only', false)).toBe(null)
    expect(applyAutoContinuePref(null, 'x', true)).toEqual({ 'x': true })
  })
})

describe('allowsPostEndEmit (post-turn/end guard evidence)', () => {
  const scheduled = (extra) => Object.assign({
    armed: true,
    paused: false,
    pending: true,
    postEndAtMs: 1000,
  }, extra)

  it('allows a scheduled emission inside the window after a live turn/end', () => {
    // The whole point: the host has already cleared `running`, the emission is
    // legitimate, and the record itself is the proof.
    expect(allowsPostEndEmit(scheduled(), 6000, 10000)).toBe(true)
    expect(allowsPostEndEmit(scheduled(), 1000, 10000)).toBe(true)
  })

  it('rejects a schedule with no turn/end stamp', () => {
    expect(allowsPostEndEmit(scheduled({ postEndAtMs: undefined }), 6000, 10000)).toBe(false)
    expect(allowsPostEndEmit(scheduled({ postEndAtMs: null }), 6000, 10000)).toBe(false)
  })

  it('rejects once the window has elapsed', () => {
    expect(allowsPostEndEmit(scheduled(), 11001, 10000)).toBe(false)
  })

  it('rejects a stale stamp from the future (clock skew) instead of trusting it', () => {
    expect(allowsPostEndEmit(scheduled(), 999, 10000)).toBe(false)
  })

  it('rejects records that are not live-scheduled', () => {
    expect(allowsPostEndEmit(null, 6000, 10000)).toBe(false)
    expect(allowsPostEndEmit(scheduled({ armed: false }), 6000, 10000)).toBe(false)
    expect(allowsPostEndEmit(scheduled({ paused: true }), 6000, 10000)).toBe(false)
    expect(allowsPostEndEmit(scheduled({ pending: false }), 6000, 10000)).toBe(false)
  })

  it('rejects nonsense windows and timestamps', () => {
    expect(allowsPostEndEmit(scheduled(), 6000, 0)).toBe(false)
    expect(allowsPostEndEmit(scheduled(), 6000, -1)).toBe(false)
    expect(allowsPostEndEmit(scheduled(), 6000, NaN)).toBe(false)
    expect(allowsPostEndEmit(scheduled(), NaN, 10000)).toBe(false)
  })
})
