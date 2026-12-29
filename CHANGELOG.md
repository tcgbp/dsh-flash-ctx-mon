# Changelog — dsh-flash-ctx-mon

Release-by-release history: what changed and, where it matters, why.
`git log` remains the authoritative record of individual commits — the entries
below summarise releases.

The **context monitor** companion for the core `dsh-flash` package: it reads the
precise token usage DSH already reports on its session event stream, turns
pressure on the model's context window into `dsh-flash` alerts at three rising
thresholds, and offers a **session skills chip** that lists the skills the current
session has actually loaded. It is client-side only; the host half exists just to
hold the settings namespace and schema.

## 0.2.5

**兼容声明放宽，无功能改动。** `engines.dsh` 由 `>=0.2.1-rc.1 <0.3.0` 改为 `>=0.2.1-rc.1 <1.0.0-0`：DSH 0.4.0 不再因上限拒载，0.2.x 下限保持不变，1.0 作为下一道兼容闸门。已用 DSH 自身的 `evaluatePluginCompatibility()` 在 0.4.0-rc.1 上实测通过。下方 Unreleased 段落为尚未归入某次发布的累积改动。


## Unreleased

**Fixed the settings panel crashing with `_listArmedSessions is not defined`.**
Opening 设置 → 上下文监控 after 0.2.4 threw a `ReferenceError` and rendered an
empty panel: the cross-session armed list called the token source's *private*
helpers (`_listArmedSessions`, `_disarmAutoContinue`, `_writeAutoContinuePref`,
`_armedListCache`) directly from module scope, where they are not in scope —
they live inside `createSessionEventTokenSource()`'s closure. The same mistake
silently disabled the two re-arm affordances (the resident ↻ chip and the
paused send chip): their calls were wrapped in `try {} catch {}`, so clicking
did nothing. All four surfaces now go through the active token source's public
API, which gained `listArmedSessions` / `setSessionArmed` for the inventory and
is reached via a new module-level `_rearmActiveRunner()` for re-arming.

Internal:
- `_rearmActiveRunner()` delegates to `_activeTokenSource.armAutoContinue()`,
  used by `_placeAutoContinueRearm` and the composer send chip.
- Dropped a dead duplicate `SKILL_CONTENT_PREFIX` declaration in
  `factory-body.js` (it shadowed the `skill-detect.js` import and used to make
  esbuild emit `SKILL_CONTENT_PREFIX2`).
- New `test/client-scope.test.js` runs the TypeScript checker over
  `factory-body.js` and fails on TS2304/TS2552/TS2448, so any out-of-scope
  reference in that file (invisible to esbuild, fatal at runtime) is caught by
  `npm test`.

**Opening auto-continue with a bare continue word now shows a confirmation toast.**
When you type a bare continue word (`继续` / continue / cont / resume / res / the
configured `continue text`) and the session actually arms auto-continue from a
not-running state, the client surfaces **one** 🔁 info toast naming the detected
input and the opened budget state — e.g.
*检测到输入“继续”，已为本会话开启自动继续（预算 5/5） · 会话 {id}* /
`Detected input "继续" — auto-continue is now on for this session (budget 5/5) · session {id}`.
It fires only on the real non-running → armed transition (an already-armed session
returns early), claims the pending exactly once, and is independent of the existing
"exited" alert channel; disarming/parking/budget-gating logic is untouched.

Internal:
- New module-level `_autoContinueArmedPending` (data-layer → provider channel,
  mirroring `_autoContinueExitedPending`): `_autoArmOnContinue` writes
  `{ sessionId, text, at, workspace, sessionName, maxConsecutive, remaining, paused, scheduled }`
  only when arming actually succeeded (`opened.armed`), resolving the friendly
  location strings in the shallow data-layer scope first.
- `poll()`'s new "auto-continue opened" block (after the exited block, before the
  turn-verdict block) matches the pending against `tokenSource.getSessionId()`,
  nulls it to fire once, and pushes an `info` alert (`ctx-auto-continue-armed-{at}`);
  the deep `message` closure captures only plain locals (`t()` plus the pre-resolved
  `armedLoc`), avoiding the documented esbuild cross-scope rename crash.
- New i18n keys `alertAutoContinueArmed`, `autoContinueArmedInput`,
  `autoContinueArmedBudget` in zh and en.

**The "Skill used" alert's detail page now shows the session-skills detail.**
Opening a 🧩 "使用了技能" alert now shows the same per-skill info the "本会话使用的技能"
section lists — invocation method (模型调用/用户调用 with its `×count` when used more
than once), total use count, first/last use timestamps, the catalog description, and
the SKILL.md path. Because the host's alert-detail modal renders only plain `message`
text (`white-space: pre-wrap` turns `\n` into real line breaks), the block is composed
as a multi-line text block: the skill name leads it, then the four usage lines, then
description + SKILL.md path once the async catalog resolves (with the same
loading / failed / no-description states the skills section uses). The always-on
session-skills view in the config modal is unchanged.

Internal:
- `poll()`'s skill alert now captures the fresh skill's tracker record at claim time
  (`getSkillsFor(sessionId)`) and hands it to `trackSkillAlertDetail`, which stores a
  module-level `_skillAlertDetail[skillName]` snapshot and starts the cached
  `fetchSkillCatalog(_prefCtx, sessionId)` fetch; the resolve/reject patches
  `description`/`path`/`status` in place (guarded by `sessionId` so a stale session's
  late response can't clobber a newer one). The alert `message` closure reads it lazily,
  so a late catalog response still enriches an already-open detail page.
- New formatter `skillAlertDetailText(name)` composes the text block from the snapshot;
  `frMilli` formats timestamps (same `toLocaleString` semantics as the section).
- New i18n keys `ctxSkillsViaLabel`, `ctxSkillsDesc`, `ctxSkillsPath` in zh and en; the
  per-skill alert id `ctx-skill-used-{name}` and one-alert-per-skill claim ledger are unchanged.

**Renamed the "auto-retry" vocabulary to "auto-continue" across the codebase.**
Identifying with what the feature actually does (it keeps prompting the model to
continue a stuck turn, not retry on error), every internal symbol, i18n key,
DOM data-attribute, config key and README reference now speaks in `auto-continue`
terms: `armAutoRetry`/`disarmAutoRetry` → `armAutoContinue`/`disarmAutoContinue`,
`getAutoRetryView` → `getAutoContinueView`,
`autoRetryGraceMs`/`autoRetryCooldownMs`/`autoRetryMaxConsecutive`/`autoRetryMaxBackoffMs`/`autoRetryContinueText`/`autoRetryEchoWindowMs` →
`autoContinueGraceMs`/`autoContinueCooldownMs`/`autoContinueMaxConsecutive`/`autoContinueMaxBackoffMs`/`autoContinueText`/`autoContinueEchoWindowMs`.
The reserved prime `AUTO_RETRY_EXIT_REASONS` (`['budget','prompt-failed','settled']`)
becomes `AUTO_CONTINUE_EXIT_REASONS` with its exact value and `'settled'`-disarm
behaviour unchanged. The deliberately generic `RETRYABLE_END_REASONS` /
`isRetryableEnd` and the raw continue-word detection are intentionally left as-is.
`src-client/auto-retry.js` and `test/auto-retry.test.js` were `git mv`'d to
`src-client/auto-continue.js` and `test/auto-continue.test.js`.
**Storage-compat:** the persisted per-session map moves from the legacy localStorage
key `dsh-flash-ctx-mon:autoretry-sessions` to `dsh-flash-ctx-mon:autocontinue-sessions`;
`_readAutoContinuePref` still reads the old key and migrates it forward on first
read, so sessions a user last left **armed** before this change re-arm (no state loss).
Upstream package ref `@frog755/dsh-client-auto-retry` is retained verbatim in
`docs/auto-retry-integration-design.zh-CN.md`.

**A normally-settled turn is again a stand-down exit condition (restores the
pre-0.2.3 guard).** When `turn/end` fires for a turn that is not retryable (not
`error` / `interrupted` / `max-tokens`, and no "让我 / 让我来 / let me" handoff
stub) and the session's guard is already armed but not paused, the runner now
disarms auto-continue for that session — pausing it until the user re-opens it —
and raises **one** 🔁 info exit-alert naming that the current session paused its
auto-continue. This reverses the 0.2.3 change: a normally-finished turn is again
read as the task completing, so the session should stop feeding "继续" on its own.
An **unarmed** session's normal completion still leaves it unarmed — a plain
finished turn is never armed passively; the user still opts in with a continue
word or a retryable failure. A question-ending stays a skip-this-emission backoff
(guard stays armed, §5.6 — see the question-ending entry below).

Internal:
- `_handleTurnEnd`'s settled branch: `prearmed && prearmed.armed && !prearmed.paused`
  → `_disarmAutoRetry('settled')`; otherwise `_publishAutoRetryView()` and return.
  Retryable → `_armAutoRetry()`, question-ending keeps the armed guard, unchanged.
- `AUTO_RETRY_EXIT_REASONS` is `['budget', 'prompt-failed', 'settled']` again;
  `autoRetryExitedReasonKey`'s `settled` branch and the
  `autoRetryExitedReasonSettled` i18n keys are restored in zh and en.
- The exit alert is now **name-friendly**: instead of the raw session id it also
  reports the workspace basename (`_pathBase` collapses `cwd` to its last segment,
  handling `/` and `\`) and the session display title (`_sessionDisplayTitle`
  resolves `SessionSummary.displayTitle`: durable title → project basename → id).
  `autoRetryExitedLocate` now takes `(sessionId, workspace, sessionName)`.

**The context window is resolved read-time and the Model Window Map editor is
removed.** The panel no longer keeps a user-editable model→window map, and the
two durable mapping fields (`modelContextWindows` /
`modelContextWindowSources`) are gone from the host schema. A model's window is
now resolved per-read in this order: the registered `dsh-llm-pi-ai` model
config's `contextWindow` (authoritative, `CWS_USER_MAPPING`) → the
request/context window DSH's adapter reports (cached, `CWS_REQUEST_CONTEXT`) →
`ctxApproxWindow` as a never-pressure-judging fallback
(`CWS_APPROX_DEFAULT`). Because bad assumptions no longer get silently papered
over, the panel surfaces an explicit **window-mismatch alert** whenever the
adapter's request/context window disagrees with the same model's user-configured
window in llm-pi-ai. The data-source readout, the memory bar, the **Refresh
Catalog** action, and the now-unused `sourceLabelKey` import are dropped; window
resolution code keeps only the sources it actually uses, and the `tokens.js`
source-tag machinery remains exported only because the retired-map regression
test still documents it.

**The "本轮对话判定" toast only appears when the auto-continue counter is judged
to need reset.** The turn-ending judgement info alert is gated on the value
`_handleTurnEnd` returns — whether that live turn-ending actually **reset** the
consecutive counter. It shows only at the two meaningful boundaries: a normal
settled completion that stood an **active** auto-continue run down (budget
zeroed, so this is a stand-down reset), or a retryable end that found the guard
idle and freshly re-seeded the budget (a fresh run start). Everything else stays
quiet: a mid-run retry that keeps the **same** budget counting down, a
question-ending that leaves the counter untouched, a budget-paused turn, and all
replays. Before this change the toast fired on every live turn/end regardless of
whether the counter changed. `_handleTurnEnd` now returns a boolean reset flag —
fresh-arm ⇒ `true` (re-seed), active-stand-down ⇒ `true` (zeroed), and `false`
for already-armed continues, question-endings, budget pauses and no-ops — and
the verdict writer only classifies/queues the toast when that flag is true.
Exit-alert behaviour is unchanged ("不发退出告警": a settled stand-down stays
silent, escalation continues via `_noteAutoContinueExit`).

**A question-ending model output no longer triggers an automatic "继续".** When a
turn's final assistant text contains a question mark (`?` or `？`), the model is
clearly asking for the user's answer, so the auto-continue runner backs off for
that turn and waits for the user to reply instead of queuing "继续" in front of
their answer. The guard **stays armed** — only that one emission is skipped, and
after the user answers a later `turn/end` resumes auto-continue under the normal
rules. Reading lives in the pure helper `textHasQuestionMark(text)` and is
applied at the common dispatch point in `_handleTurnEnd`, so both retryable ends
and already-armed normal completions respect it without spending budget or
raising an exit alert. Unit-tested in `test/auto-retry.test.js`.

**The resident flash icon keeps dsh-flash's own color and outline while
auto-continue is active.** We no longer repaint the bolt's body per state
(`color: … !important`), so the translucent outline around the bolt itself
stops changing color during auto-continue. The surrounding animated glow ring
(green/armed, orange/scheduled, red/paused) and the numeric attempt badge are
kept, so the state still reads at a glance. The attempt badge's font was also
bumped from `9px` to `10px` so the `x/y` readout is the same size as
dsh-flash's alert count pill.

## 0.2.3

**A host-rejected auto-continue now stands the guard down with a visible toast.**
When the queued resume prompt for an armed session comes back rejected from the
host (`res.ok === false`, or the RPC throws — e.g. `session/not-found`,
`session/agent-busy`, `session/writer-held`, `gateway/*`), the guard previously
fell back to `armed` (green) and spent a budget slot in silence — the exact
`scheduled → green with no "继续"` symptom. Now a **failed emission** disarms the
guard (→ `stopped`) and surfaces **one** 🔁 info alert naming the cause (with the
host's rejection detail appended when available). A landing rejection can no
longer silently interleave with and cancel a newer, still-pending attempt: the
stand-down only applies while the record's `lastRequestId` still matches the
attempt that failed.

Internal:
- The primary host dispatch in `_autoContinueEntry` keeps its optimistic
  synchronous budget-spend (the success rhythm is unchanged); on an async
  rejection its `.then`/`.catch` now call `_failAutoContinuePrompt(requestId, detail)`.
- `_failAutoContinuePrompt` guards by `lastRequestId` (a late failure of a
  superseded attempt is ignored), then disarms via `_disarmAutoRetry('prompt-failed')`
  and attaches the rejection detail onto the pending exit-alert.
- `AUTO_RETRY_EXIT_REASONS` is now `['budget', 'prompt-failed']`;
  `autoRetryExitedReasonKey` regains its `prompt-failed` branch, and the
  `autoRetryExitedReasonPromptFailed` i18n keys are added to both zh and en.

**Typing a bare continue word now arms auto-continue directly — no confirmation
dialog at all.** In an unarmed session, when you manually send a message that is
exactly a continue word (`继续` / `continue` / `cont` / `resume` / `res`, case- and
whitespace-insensitive, configured via `autoRetryContinueText` if you extend the
set), the guard is armed immediately: your typing the word *is* the opt-in, and
the resident indicator reflects the now-armed state on the next poll. There is no
「开启自动继续 / 暂不」prompt, no toast, and no per-session cooldown anymore.

Internal: the entire offer/confirmation path is **fully removed**, not just
disabled, so no stale code can ever re-surface a dialog:
- `_continuePromptBridge`, `_continuePromptPending`, `_continuePromptAt` and
  `CONTINUE_PROMPT_COOLDOWN_MS` are gone.
- `_maybePromptAutoRetry` is replaced by `_autoArmOnContinue`, which calls
  `_armAutoRetry()` directly (arming is idempotent; the caller still short-circuits
  already-armed sessions).
- The offer-alert block in `createSessionContextProvider.poll()`, its
  `_flushOfferPoll` / `_promptHandler` bridge wiring in `start()`/`stop()`, and all
  cleanup of the pending state in `_reset()`, `_applyInner()` and `dispose()` are
  removed, along with the now-unused `continuePrompt*` i18n keys.

The prior change (the question moving from a bespoke React modal to a dsh-flash
info alert) is itself superseded by the above — there is no question to ask
anymore.

**A normally-settled turn no longer stands the guard down.** A settled `turn/end`
(neither `error` / `interrupted` / `max-tokens`, and no "让我 / 让我来 / let me"
handoff stub) now leaves an **already-armed** session armed and waiting, and
leaves an **unarmed** session unarmed (it is never armed passively). Previously
such a turn disarmed the guard and fired a 🔁 info exit-alert. This is bounded,
not an unattended loop: the consecutive budget (`autoRetryMaxConsecutive`, default
4) still freezes an armed session to `paused`, and **manual stop** still fully
disarms.

Internal: the `settled` exit reason is fully removed, like the offer path was:
- `_handleTurnEnd` now: retryable → `_armAutoRetry()`; settled → keep an already-
  armed guard going or leave an unarmed one untouched (plain `return`, no disarm);
  then a unified tail handles the budget-freeze and `_scheduleAutoRetryEmit()`.
- `autoRetryExitedReasonKey` lost its `settled` branch, and the
  `autoRetryExitedReasonSettled` i18n keys are deleted from zh and en.

**A manual "stop" no longer fires an exit-info alert.** Stopping auto-continue via
the panel switch (or the continue-word entry's internal disarms) is an explicit
user action that is already self-evident, so the 🔁 "已按你的操作停止自动继续 /
Stopped by your action" toast is removed. The stop **still fully disarms** the
guard — only the informational popup is gone. Budget exhaustion (→ `paused`) is
the *only* surviving exit-alert reason, since it happens without any user action
and genuinely benefits from a toast naming the cause.

Internal:
- `AUTO_RETRY_EXIT_REASONS` is `['budget', 'prompt-failed']` — the `'manual'`
  reason is gated out in `_noteAutoRetryExit`, so `disarmAutoRetry('manual')`
  disarms silently (the `'prompt-failed'` reason was added later, see the top
  Unreleased entry).
- `autoRetryExitedReasonKey` keeps a `prompt-failed` branch (only `budget`
  survived the earlier gate), and the `autoRetryExitedReasonManual` i18n keys are
  deleted from zh and en.

**A budget-parked (paused) session can be re-opened again.** A session that froze
at `paused` because it burned through the consecutive budget
(`autoRetryMaxConsecutive`, default 4) previously had **no** path back to 'armed' —
flipping the switch or typing a bare continue word were both silent no-ops, because
`_armAutoRetry` only re-seeded when the record was missing or disarmed while a
paused record stays `armed: true`. Now an **explicit user action** (the quick-panel
switch ON or a bare continue word) re-seeds the budget and clears `paused`, so the
user can choose to let the guard run up to the limit again. The safety gate is
unchanged in spirit: internal re-arms (`_handleTurnEnd` on a retryable end, and the
persisted-choice restore on re-bind) call **without** force, so a parked session is
never resurrected on its own — only a human choosing to open it again does.

Internal:
- `_armAutoRetry(force)` re-seeds a `paused`/`remaining<=0` armed record when
  `force` is true (reset `paused`, `pending`, `backoffLevel`, `cooldownUntil`, and
  re-prime `remaining` to a fresh budget).
- The public `armAutoRetry` and the `_autoArmOnContinue` continue-word entry now
  pass `force=true`; `_handleTurnEnd` and the re-bind restore keep the default.
- The resident Arm button (`armDisabled`) is now enabled for `stopped` and
  `paused` (only disabled for no view/source, `scheduled`, or an actively-armed
  runner with budget left), so a parked session has a one-click re-open control.
- The resident flash icon itself now carries a small **↻ re-arm chip on its
  bottom-right corner while `paused`**: clicking it (or Enter/Space on it) is an
  explicit re-arm that re-seeds the budget and flips the red ring back to green
  (`armed`). The chip is a real `role=button` element (`[data-ctx-mon-rearm]`)
  injected/removed by `_placeAutoRetryRearm` on each indicator publish — pure CSS
  cannot host a click, so JS creates the control only in the `paused` state and
  removes it on any other state and on dispose.

## 0.2.2

**Release engineering only — no runtime behaviour change.** The publish workflow is
corrected: `pnpm run --if-present build` (the flag belongs to pnpm, not the run script)
instead of the mis-ordered `pnpm run build --if-present`, pnpm pinned to `11.5.3`, and
the npm upgrade step pinned to `npm@11` for trusted publishing — no `registry-url`, so
OIDC/provenance applies on publish.

## 0.2.1

**Model-window edits persist into the `dsh-llm-pi-ai` namespace, and the client
half drops its last duplicated helpers.** Editing a model's `contextWindow` or
`maxTokens` in the panel now writes straight into the registered model's config
in the `@deepseek-ai/dsh-llm-pi-ai` namespace
(`providers.<pid>.models[].<field>`) when the model is registered there, keeping
that store authoritative — the legacy ctx-mon map serves only as a fallback for
unregistered models (contextWindow only). `_resolveWindow` reads the llm-pi-ai
registration first, so an edit there overrides every auto-detected source while
the provenance labels stay intact.

Internal only: the three byte-identical source-tag helpers that used to live in
the `factory-body` closure (`_effectiveSource`, `_sourceLabelKey`, `_sourceIcon`)
are gone, replaced by the already-unit-tested pure functions in `tokens.js`, and
the two window-persistence routines (`_persistExtractedWindow`,
`_persistRequestContextWindow`) merge into one parameterized `_persistWindow`
helper — each call site passes the same clobber/caching/log semantics it had
before, so behavior is unchanged.

## 0.2.0

**The browser half gains a build step, and context windows are sized in binary K.**
The half was one 3600-line editable `lib/client.js`; its source now lives in
`src-client/` and is split into stateless, unit-tested modules (`tokens`,
`skill-detect`, `ctx-window`) bundled with esbuild into the tracked
`lib/client.js`. Stateful logic (prefs, token source, skill tracker, provider,
i18n) intentionally stays inline in `factory-body.js`, coupled to the
session-event closure. Bundling is the first behavior-visible change a version
bump — from 0.1 to 0.2 — signals, because the built artifact is now a checked-in
build product and every subsequent change to the source must regenerate it.

Token/window formatting is now uniformly **1024-based**: `formatTokenK` /
`formatTokenK1` always divide by 1024, so 131072 = 128K, 200000 = 195K — no more
mixed binary/decimal K. The window-size slider's `min`/`max`/`step` were wrong
(64,000 was 62.5×1024, step 8000 was 7.8125×1024) and are realigned to 1024
multiples: range 32768..1M, step 32K, so an exact 128K (131072) is reachable.

Pure window/error logic (`extractWindowFromError`, `isContextLimitError`,
`resolveWindowFromMaps`) moved out of the closure into `src-client/ctx-window.js`
with unit tests; `_resolveWindow` is now a thin wrapper. A 35-case Vitest suite
covers the pure modules.

## 0.1.8

**The session skills chip moves onto the tab strip.** The chip that listed a
session's loaded skills was folded into the panel; now it sits beside the
conversation tabs, so it stays visible without opening the panel.

## 0.1.7

**Follows the panel core to `dsh-flash`.** First release after the core/adapter
split: the `dsh-flash` peer range is the one the combined package now demands
(`>=1.0.0-0 <2.0.0-0`), pairing with the standalone core like the other
companions. Behavior unchanged.

## 0.1.6

**Panel presentation pass.** The config and data-source sections fold, and the
panel leads with the session skills — the context figure and the model window
stay reachable but no longer monopolize the first screen.

## 0.1.5

**Market + repository identity.** A `dsh-market` entry, the `repository` field,
and a real install command, so the market resolves this plugin's npm name and
the card can be installed from the storefront.

## 0.1.4

**Peer range fixed.** Accept the `dock-flash` 2.x line that the combined package
published at the time, so installs against the single-package era resolve.

## 0.1.3

**Hardening pass.** A failed `apply()` is non-fatal instead of a vanished plugin;
the preference read no longer assumes `settings.describe()` returns a promise
(see Critical Rule 13 in the core's AGENTS.md); and the Gitee→GitHub mirror runs
from a workflow.

## 0.1.2

**Alert hygiene.** A threshold alert is never raised against a **guessed** model
window — the estimate is only trusted when a real window is known; and a loaded
skill is announced once instead of on every poll.

## 0.1.1

**First tagged release.** The extracted companion's initial capability set: the
context window pressure monitor with rising thresholds, and the session skills
chip. Carries the model-window correctness fixes that made it trustworthy — read
the model catalog through the remote namespace service key, make the model-window
map writable so mappings take effect immediately (not on the next turn), and wait
for the session to open before reading the skill catalog.
