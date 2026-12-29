// src-client/auto-continue.js — pure auto-continue / auto-continue decision primitives.
//
// This module is deliberately STATELESS and PURE (data + guards only), the same
// shape as src-client/tokens.js. No timers, no session access, no DOM: the
// AutoContinueRunner lives inline in factory-body.js (§6 of the auto-continue design)
// and composes these helpers against the current session binding. Keeping the
// decision logic here makes it directly unit-testable with Vitest.

/** turn/end reason kinds that warrant an automatic continue. */
export var RETRYABLE_END_REASONS = ['error', 'interrupted', 'max-tokens']

/**
 * isRetryableEnd — true when a turn/end `reason` matches the retryable kinds
 * (error / interrupted / max-tokens, §4 of the design).
 */
export function isRetryableEnd(reason) {
  return !!(reason && reason.kind && RETRYABLE_END_REASONS.indexOf(reason.kind) >= 0)
}

/**
 * backoffDelayMs — exponential backoff with a hard cap.
 *
 * delay = min(graceMs * 2^level, maxBackoffMs). A non-positive graceMs yields
 * 0; a non-positive/absent maxBackoffMs disables the cap. The exponent is
 * clamped so absurdly high retry levels can never overflow to NaN.
 */
export function backoffDelayMs(graceMs, level, maxBackoffMs) {
  if (!(graceMs > 0)) return 0
  var n = typeof level === 'number' && level > 0 ? level : 0
  if (n > 20) n = 20 // 2^20 * grace is already past every real cap
  var raw = graceMs * Math.pow(2, n)
  if (!isFinite(raw)) raw = Number.MAX_SAFE_INTEGER
  return maxBackoffMs > 0 ? Math.min(raw, maxBackoffMs) : raw
}

/**
 * scheduleCooldown — deadline after which a same-session action is allowed
 * again. Returns null when cooldownMs is absent or non-positive (no cooldown).
 */
export function scheduleCooldown(nowMs, cooldownMs) {
  if (!(cooldownMs > 0) || nowMs == null) return null
  return nowMs + cooldownMs
}

/**
 * inCooldown — true when `nowMs` is still before `cooldownUntil`.
 * A null deadline (no cooldown) is never "in cooldown".
 */
export function inCooldown(cooldownUntil, nowMs) {
  return cooldownUntil != null && nowMs != null && nowMs < cooldownUntil
}

/**
 * makeDisarmedState — the base state before arming (just the button exists).
 * All fields are session-agnostic until `armState` keys them to a session.
 */
export function makeDisarmedState() {
  return {
    armed: false,
    paused: false,
    sessionId: null,
    remaining: 0,
    maxConsecutive: 0,
    backoffLevel: 0,
    cooldownUntil: null,
    lastSendAt: null,
    lastRequestId: null,
  }
}

/**
 * armState — transition a state into "armed · waiting" for `sessionId` with a
 * fresh consecutive budget. Whether the budget is the configured
 * `maxConsecutive` or the remaining slot is up to the caller (the runner always
 * re-arms the current session from its starting budget).
 */
export function armState(state, sessionId, remaining, nowMs) {
  return {
    armed: true,
    paused: false,
    sessionId: sessionId == null ? null : String(sessionId),
    // The record remembers the budget it was armed with so the attempt
    // counter (`maxConsecutive - remaining + 1`) keeps counting against the
    // original limit even if the config slider moves mid-session. When a
    // record is freshly armed, `remaining` IS the starting budget.
    remaining: remaining > 0 ? remaining : 0,
    maxConsecutive: remaining > 0 ? remaining : 0,
    backoffLevel: 0,
    cooldownUntil: null,
    lastSendAt: nowMs == null ? null : nowMs,
    lastRequestId: null,
  }
}

/**
 * shouldAutoContinue — the armed-but-idle gate (§4 "已武装·等待"). True only
 * when armed, not paused, still has budget, and is not inside cooldown.
 */
export function shouldAutoContinue(state, nowMs) {
  if (!state || !state.armed) return false
  if (state.paused) return false
  if (!(state.remaining > 0)) return false
  if (inCooldown(state.cooldownUntil, nowMs)) return false
  return true
}

/**
 * allowsPostEndEmit — the post-turn/end evidence gate (§9.4 fallback shape).
 *
 * The runner schedules an emission only from a LIVE retryable `turn/end`, and
 * that same event is what flips the host `running` bit to false. A guard that
 * demands `running === true` at emission time can therefore never pass, which
 * silently swallowed every scheduled continue (no disarm, no budget spend). This
 * helper accepts the scheduler's own record as evidence instead: the record
 * must still be a live scheduled one (`armed && !paused && pending`) and the
 * turn/end it was scheduled from must be no older than `windowMs`.
 */
export function allowsPostEndEmit(record, nowMs, windowMs) {
  if (!record || !record.armed || record.paused || !record.pending) return false
  var stampedAt = record.postEndAtMs
  if (typeof stampedAt !== 'number') return false
  if (typeof nowMs !== 'number' || typeof windowMs !== 'number') return false
  if (!(windowMs > 0)) return false
  var age = nowMs - stampedAt
  return age >= 0 && age <= windowMs
}

/**
 * consumeContinuation — immutable transition for the moment a continue is
 * actually dispatched: spends one slot, raises the backoff level (each
 * successive failure waits longer), and opens the cooldown window.
 */
export function consumeContinuation(state, nowMs, cooldownMs) {
  var prev = state || {}
  return {
    armed: !!prev.armed,
    paused: !!prev.paused,
    sessionId: prev.sessionId == null ? null : String(prev.sessionId),
    remaining: Math.max(0, (prev.remaining || 0) - 1),
    // Preserve the armed budget so the attempt counter stays stable across
    // consecutive continues within the same session.
    maxConsecutive: prev.maxConsecutive || 0,
    backoffLevel: (prev.backoffLevel || 0) + 1,
    cooldownUntil: scheduleCooldown(nowMs, cooldownMs),
    lastSendAt: nowMs == null ? null : nowMs,
    lastRequestId: prev.lastRequestId == null ? null : String(prev.lastRequestId),
  }
}

/**
 * HANDOFF_PREFIXES — leading phrases that read as an unfinished handoff rather
 * than a completed turn: the model promises to "let me / 让我 / 让我来 …" do
 * something and then stops without doing it. All are matched as a PREFIX on the
 * (trimmed, case-normalised) final assistant text, so nothing after the phrase
 * matters.
 */
export var HANDOFF_PREFIXES = ['让我', '让我来', 'let me']

/**
 * isHandoffStub — true when the final assistant text of a turn opens with a
 * hand-off phrase ("让我 / 让我来 / let me"), ignoring leading whitespace and
 * case. A retryable-end fallback: even a "normal" turn/end is treated as
 * unfinished when the model only promised work and produced nothing after it.
 * Any other opening (or an absent/empty text) is false.
 */
export function isHandoffStub(text) {
  if (typeof text !== 'string') return false
  var trimmed = text.replace(/^\s+/, '')
  if (!trimmed) return false
  var lowered = trimmed.toLowerCase()
  for (var i = 0; i < HANDOFF_PREFIXES.length; i++) {
    if (lowered.indexOf(HANDOFF_PREFIXES[i]) === 0) return true
  }
  return false
}

/**
 * textHasQuestionMark — true when the given text contains a question mark,
 * either half-width ("?") or full-width ("？"). An absent / empty / non-string
 * input is false.
 *
 * The auto-continue runner consults this on the final assistant text of a turn
 * (the same text `isHandoffStub` inspects): when the model's last output asks a
 * question, we do NOT auto-send "继续" for that turn — the user is expected to
 * answer, so we back off and wait for their input. The guard stays ARMED so a
 * later turn/end still auto-continues normally (only the current emission is
 * skipped).
 */
export function textHasQuestionMark(text) {
  if (typeof text !== 'string' || !text) return false
  return text.indexOf('?') !== -1 || text.indexOf('？') !== -1
}

/**
 * isSelfEcho — §5.4 echo recognition.
 *
 * An entry `{ source, text, ts }` is our own "继续" echo when ALL hold:
 *  - source.kind === 'user'  (self-sent prompts land as a user-rpc source),
 *  - if the source carries an `rpcId` it must EXACTLY equal the requestId of
 *    the pending auto-continue (so the UI's own rpc-carrying messages never
 *    read as our echo, and an echoed prompt is provably ours), and
 *  - text equals `continueText` AND (when echoWindowMs / timestamps are
 *    supplied) it arrived within `echoWindowMs` of `sentAtMs`.
 *
 * A matching entry is OURS: it must not clear the loop nor count against the
 * consecutive budget; a user message that does NOT match is human input and
 * disarms (§5.5).
 */
export function isSelfEcho(entry, selfRequestId, continueText, echoWindowMs, sentAtMs, nowMs) {
  if (!entry) return false
  var source = entry.source
  if (!source || source.kind !== 'user') return false
  if (source.rpcId != null) {
    if (selfRequestId == null || source.rpcId !== selfRequestId) return false
  }
  if (entry.text !== continueText) return false
  if (echoWindowMs > 0 && sentAtMs != null && nowMs != null) {
    if (nowMs - sentAtMs > echoWindowMs) return false
  }
  return true
}

/**
 * retryAttemptKey — stable identity for a continuation attempt so the
 * self-signed requestId stays idempotent across network re-sends (§5.8).
 */
export function retryAttemptKey(sessionId, attemptSeq) {
  return String(sessionId == null ? '' : sessionId) + '#' + String(attemptSeq)
}

/**
 * requestIdForAttempt — memoize the minted requestId for an attempt key.
 * `mint` is called at most once per key (per session + attempt token), so an
 * idempotent, stable requestId survives retries of the same logical send.
 */
export function requestIdForAttempt(cache, attemptKey, mint) {
  if (!cache) return null
  if (!cache.has(attemptKey)) cache.set(attemptKey, mint(attemptKey))
  return cache.get(attemptKey)
}

/**
 * Persistence of the per-session auto-continue choice.
 *
 * The armed/stopped state of each session is kept in localStorage as a map of
 * `sessionId -> boolean` so that switching away from a session (or reloading
 * the page) does not silently reset the user's choice. The map records whether
 * auto-continue was last left ARMED (true), DISARMED (false), or unknown
 * (missing entry). A session with no stored entry falls back to the default
 * (not armed), preserving the pre-existing behaviour.
 */
export var AUTOCONTINUE_SESSION_KEY = 'dsh-flash-ctx-mon:autocontinue-sessions'

/**
 * isPersistenceArmed — should a session be re-armed on bind? True only when
 * the persisted map records an explicit `true` for that session. A missing
 * entry and a stored `false` both mean "do not auto-arm".
 */
export function isPersistenceArmed(prefs, sessionId) {
  return !!(prefs && prefs[sessionId] === true)
}

/**
 * armedSessionIds — every session id the persisted map still records as armed,
 * with `currentId` pinned first (when armed) and the rest in ascending id
 * order, so a settings-panel list renders stably across re-renders.
 *
 * The runner is single-slot (one bound session, one record, one timer), but the
 * persisted map keeps one key per session the user ever armed. This is the
 * inventory; it deliberately belongs to a cross-session surface, not to the
 * composer chip, which reports one session's state.
 */
export function armedSessionIds(prefs, currentId) {
  var ids = []
  if (!prefs || typeof prefs !== 'object') return ids
  for (var key in prefs) {
    if (!Object.prototype.hasOwnProperty.call(prefs, key)) continue
    if (isPersistenceArmed(prefs, key)) ids.push(key)
  }
  ids.sort(function (a, b) {
    var aCur = a === currentId
    var bCur = b === currentId
    if (aCur !== bCur) return aCur ? -1 : 1
    return a < b ? -1 : a > b ? 1 : 0
  })
  return ids
}

/**
 * applyAutoContinuePref — immutable update of the persisted per-session map.
 * Arming writes/stores `true`; disarming DROPS the key (a stored `false` is
 * semantically identical to a missing entry — both mean "don't auto-arm" — so
 * keeping it would only let archived sessions accumulate forever). The caller
 * persists `prefs` when non-null and clears the localStorage key when null so
 * no orphan entry is ever left behind. Returns the input prefs mutated only
 * via a shallow copy, or null when the map has no remaining entries.
 */
export function applyAutoContinuePref(prefs, sessionId, armed) {
  var next = Object.assign({}, prefs || {})
  if (armed) {
    next[sessionId] = true
  } else {
    delete next[sessionId]
  }
  return Object.keys(next).length ? next : null
}
