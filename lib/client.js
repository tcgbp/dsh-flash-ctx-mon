"use strict";
(() => {
  // src-client/tokens.js
  function formatTokenK(v) {
    if (v == null || !isFinite(v)) return "" + v;
    if (v < 1024) return "" + v;
    return Math.round(v / 1024) + "K";
  }
  var CWS_REQUEST_CONTEXT = "request-context";
  var CWS_USER_MAPPING = "user-mapping";
  var CWS_APPROX_DEFAULT = "approximate-default";

  // src-client/skill-detect.js
  var SKILL_CONTENT_PREFIX = '<skill_content name="';
  function parseSkillBlock(text) {
    if (typeof text !== "string") return null;
    const s = text.replace(/^\s+/, "");
    if (s.indexOf(SKILL_CONTENT_PREFIX) !== 0) return null;
    const rest = s.slice(SKILL_CONTENT_PREFIX.length);
    const end = rest.indexOf('"');
    if (end <= 0) return null;
    const name = rest.slice(0, end);
    if (!name || name.length > 200) return null;
    return name;
  }
  function findSkillBlock(value, depth) {
    if (value == null || depth > 4) return null;
    if (typeof value === "string") return parseSkillBlock(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const hit = findSkillBlock(value[i], depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    if (typeof value === "object") {
      if (typeof value.text === "string") {
        const direct = parseSkillBlock(value.text);
        if (direct) return direct;
      }
      const keys = Object.keys(value);
      for (let k = 0; k < keys.length; k++) {
        const child = value[keys[k]];
        if (child && typeof child === "object") {
          const nested = findSkillBlock(child, depth + 1);
          if (nested) return nested;
        }
      }
    }
    return null;
  }

  // src-client/ctx-window.js
  function extractWindowFromError(msg) {
    if (typeof msg !== "string") return null;
    const m = msg.match(/(?:maximum|max(?:imum)?\s+)?context\s+(?:length|window)(?:\s+is)?\s+(\d[\d,]*)/i) || msg.match(/(\d[\d,]*)\s+tokens?(?:\s+context)?/i);
    if (!m) return null;
    const num = parseInt(m[1].replace(/,/g, ""), 10);
    return Number.isFinite(num) && num > 0 ? num : null;
  }
  function isContextLimitError(code, message) {
    if (code === "CONTEXT_WINDOW_EXCEEDED") return true;
    if (typeof message !== "string") return false;
    if (/\b(?:context\s+(?:length|window)|maximum\s+context|exceeds?\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?context)\b/i.test(message)) return true;
    if (/\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\b/i.test(message)) return true;
    if (/上下文.*(?:超限|超出|溢出|超过)|exceed.*context|context.*exceed/i.test(message)) return true;
    return false;
  }

  // src-client/auto-continue.js
  var RETRYABLE_END_REASONS = ["error", "interrupted", "max-tokens"];
  function isRetryableEnd(reason) {
    return !!(reason && reason.kind && RETRYABLE_END_REASONS.indexOf(reason.kind) >= 0);
  }
  function backoffDelayMs(graceMs, level, maxBackoffMs) {
    if (!(graceMs > 0)) return 0;
    var n = typeof level === "number" && level > 0 ? level : 0;
    if (n > 20) n = 20;
    var raw = graceMs * Math.pow(2, n);
    if (!isFinite(raw)) raw = Number.MAX_SAFE_INTEGER;
    return maxBackoffMs > 0 ? Math.min(raw, maxBackoffMs) : raw;
  }
  function scheduleCooldown(nowMs, cooldownMs) {
    if (!(cooldownMs > 0) || nowMs == null) return null;
    return nowMs + cooldownMs;
  }
  function inCooldown(cooldownUntil, nowMs) {
    return cooldownUntil != null && nowMs != null && nowMs < cooldownUntil;
  }
  function makeDisarmedState() {
    return {
      armed: false,
      paused: false,
      sessionId: null,
      remaining: 0,
      maxConsecutive: 0,
      backoffLevel: 0,
      cooldownUntil: null,
      lastSendAt: null,
      lastRequestId: null
    };
  }
  function armState(state, sessionId, remaining, nowMs) {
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
      lastRequestId: null
    };
  }
  function allowsPostEndEmit(record, nowMs, windowMs) {
    if (!record || !record.armed || record.paused || !record.pending) return false;
    var stampedAt = record.postEndAtMs;
    if (typeof stampedAt !== "number") return false;
    if (typeof nowMs !== "number" || typeof windowMs !== "number") return false;
    if (!(windowMs > 0)) return false;
    var age = nowMs - stampedAt;
    return age >= 0 && age <= windowMs;
  }
  function consumeContinuation(state, nowMs, cooldownMs) {
    var prev = state || {};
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
      lastRequestId: prev.lastRequestId == null ? null : String(prev.lastRequestId)
    };
  }
  var HANDOFF_PREFIXES = ["\u8BA9\u6211", "\u8BA9\u6211\u6765", "let me"];
  function isHandoffStub(text) {
    if (typeof text !== "string") return false;
    var trimmed = text.replace(/^\s+/, "");
    if (!trimmed) return false;
    var lowered = trimmed.toLowerCase();
    for (var i = 0; i < HANDOFF_PREFIXES.length; i++) {
      if (lowered.indexOf(HANDOFF_PREFIXES[i]) === 0) return true;
    }
    return false;
  }
  function textHasQuestionMark(text) {
    if (typeof text !== "string" || !text) return false;
    return text.indexOf("?") !== -1 || text.indexOf("\uFF1F") !== -1;
  }
  function isSelfEcho(entry, selfRequestId, continueText, echoWindowMs, sentAtMs, nowMs) {
    if (!entry) return false;
    var source = entry.source;
    if (!source || source.kind !== "user") return false;
    if (source.rpcId != null) {
      if (selfRequestId == null || source.rpcId !== selfRequestId) return false;
    }
    if (entry.text !== continueText) return false;
    if (echoWindowMs > 0 && sentAtMs != null && nowMs != null) {
      if (nowMs - sentAtMs > echoWindowMs) return false;
    }
    return true;
  }
  function retryAttemptKey(sessionId, attemptSeq) {
    return String(sessionId == null ? "" : sessionId) + "#" + String(attemptSeq);
  }
  function requestIdForAttempt(cache, attemptKey, mint) {
    if (!cache) return null;
    if (!cache.has(attemptKey)) cache.set(attemptKey, mint(attemptKey));
    return cache.get(attemptKey);
  }
  var AUTOCONTINUE_SESSION_KEY = "dsh-flash-ctx-mon:autocontinue-sessions";
  function isPersistenceArmed(prefs, sessionId) {
    return !!(prefs && prefs[sessionId] === true);
  }
  function armedSessionIds(prefs, currentId) {
    var ids = [];
    if (!prefs || typeof prefs !== "object") return ids;
    for (var key in prefs) {
      if (!Object.prototype.hasOwnProperty.call(prefs, key)) continue;
      if (isPersistenceArmed(prefs, key)) ids.push(key);
    }
    ids.sort(function(a, b) {
      var aCur = a === currentId;
      var bCur = b === currentId;
      if (aCur !== bCur) return aCur ? -1 : 1;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    return ids;
  }
  function applyAutoContinuePref(prefs, sessionId, armed) {
    var next = Object.assign({}, prefs || {});
    if (armed) {
      next[sessionId] = true;
    } else {
      delete next[sessionId];
    }
    return Object.keys(next).length ? next : null;
  }

  // src-client/unfinished-turn.js
  function makeLedger() {
    return { openTurns: /* @__PURE__ */ Object.create(null) };
  }
  function noteOpenTurn(state, opts) {
    var sid = opts && opts.sessionId;
    if (!sid) return state;
    var list = (state.openTurns[sid] || []).slice();
    var rec = { openedAt: typeof opts.openedAt === "number" ? opts.openedAt : 0 };
    if (opts.tokenSourceId != null) rec.tokenSourceId = opts.tokenSourceId;
    list.push(rec);
    var next = { openTurns: Object.assign(/* @__PURE__ */ Object.create(null), state.openTurns) };
    next.openTurns[sid] = list;
    return next;
  }
  function noteClosedTurn(state, opts) {
    var sid = opts && opts.sessionId;
    if (!sid) return state;
    var list = state.openTurns[sid];
    if (!list || !list.length) return state;
    var next = { openTurns: Object.assign(/* @__PURE__ */ Object.create(null), state.openTurns) };
    var rest = list.slice(1);
    if (rest.length) {
      next.openTurns[sid] = rest;
    } else {
      delete next.openTurns[sid];
    }
    return next;
  }
  function clearOpenTurns(state, sessionId) {
    if (!sessionId || !state.openTurns[sessionId]) return state;
    var next = { openTurns: Object.assign(/* @__PURE__ */ Object.create(null), state.openTurns) };
    delete next.openTurns[sessionId];
    return next;
  }
  function unsettledTurnsAt(state, nowMs, graceMs) {
    var now = typeof nowMs === "number" ? nowMs : Date.now();
    var grace = graceMs > 0 ? graceMs : 0;
    var out = [];
    var ids = state && state.openTurns ? Object.keys(state.openTurns) : [];
    for (var i = 0; i < ids.length; i++) {
      var sid = ids[i];
      var turns = state.openTurns[sid];
      if (!turns || !turns.length) continue;
      var age = now - turns[0].openedAt;
      if (age >= grace) {
        out.push({
          sessionId: sid,
          oldestOpenedAt: turns[0].openedAt,
          openCount: turns.length,
          ageMs: age
        });
      }
    }
    return out;
  }

  // src-client/factory-body.js
  window.__ModuleLoader__.load({
    id: "dsh-flash-ctx-mon",
    factory: (require2) => {
      var React = require2("react");
      var h = React.createElement;
      var useState = React.useState;
      var useEffect = React.useEffect;
      var useRef = React.useRef;
      var Component = React.Component;
      var ReactDOMClient = null;
      try {
        ReactDOMClient = require2("react-dom/client");
      } catch (_) {
      }
      var zh = {
        alertContextInfo: "\u4F1A\u8BDD\u4E0A\u4E0B\u6587\u8F83\u957F",
        alertContextWarning: "\u4F1A\u8BDD\u4E0A\u4E0B\u6587\u5373\u5C06\u7528\u5C3D",
        alertContextError: "\u4F1A\u8BDD\u4E0A\u4E0B\u6587\u51E0\u4E4E\u7528\u5C3D",
        alertCtxCluster: "\u4E0A\u4E0B\u6587\u76D1\u63A7",
        alertOpenMonitorConfig: "\u6253\u5F00\u76D1\u63A7\u914D\u7F6E",
        alertWindowMismatch: "\u4E0A\u4E0B\u6587\u7A97\u53E3\u4E0D\u5339\u914D",
        alertWindowMismatchDetail: "\u6A21\u578B {model} \u7684\u6620\u5C04\u7A97\u53E3 {mapped} \u4E0E\u8BF7\u6C42\u4E0A\u4E0B\u6587\u7A97\u53E3 {actual} \u4E0D\u4E00\u81F4",
        alertAdoptWindow: "\u91C7\u7EB3\u6B64\u7A97\u53E3",
        alertAdoptWindowDone: "\u5DF2\u91C7\u7EB3 {model} \u7684\u4E0A\u4E0B\u6587\u7A97\u53E3 {actual}",
        alertIgnoreMismatch: "\u5FFD\u7565",
        alertIgnoreMismatchDone: "\u5DF2\u5FFD\u7565 {model} \u7684\u7A97\u53E3\u4E0D\u5339\u914D\u63D0\u9192",
        // Skills used in this session
        alertSkillUsed: "\u4F7F\u7528\u4E86\u6280\u80FD",
        ctxSkillsSection: "\u672C\u4F1A\u8BDD\u4F7F\u7528\u7684\u6280\u80FD",
        ctxSkillsEmpty: "\u672C\u4F1A\u8BDD\u5C1A\u672A\u4F7F\u7528\u6280\u80FD",
        ctxSkillsScope: "\u4EC5\u7EDF\u8BA1\u5F53\u524D\u4F1A\u8BDD\uFF0C\u4E0D\u542B\u5B50\u4EE3\u7406\u4E0E\u5176\u4ED6\u4F1A\u8BDD",
        ctxSkillsViaModel: "\u6A21\u578B\u8C03\u7528",
        ctxSkillsViaUser: "\u7528\u6237\u8C03\u7528",
        ctxSkillsViaLabel: "\u8C03\u7528\u65B9\u5F0F",
        ctxSkillsCount: "\u6B21\u6570",
        ctxSkillsFirst: "\u9996\u6B21",
        ctxSkillsLast: "\u6700\u8FD1",
        ctxSkillsOpen: "\u5728\u4FA7\u680F\u6253\u5F00",
        ctxSkillsOpenFailed: "\u5728\u4FA7\u680F\u6253\u5F00\u5931\u8D25",
        ctxSkillsDesc: "\u63CF\u8FF0\uFF1A",
        ctxSkillsPath: "SKILL.md \u8DEF\u5F84\uFF1A",
        ctxSkillsLoading: "\u6B63\u5728\u8BFB\u53D6\u6280\u80FD\u76EE\u5F55\u2026",
        ctxSkillsFailed: "\u6280\u80FD\u76EE\u5F55\u8BFB\u53D6\u5931\u8D25",
        ctxSkillsRetry: "\u91CD\u8BD5",
        ctxSkillsNoDesc: "\uFF08\u76EE\u5F55\u4E2D\u6CA1\u6709\u63CF\u8FF0\uFF09",
        monitorConfig: "\u914D\u7F6E",
        // Context thresholds
        ctxApproxWindow: "\u4E0A\u4E0B\u6587\u7A97\u53E3\u5927\u5C0F",
        ctxThresholdInfo: "\u4FE1\u606F\u9608\u503C",
        ctxThresholdInfoTip: "\u4E0A\u4E0B\u6587\u4F7F\u7528\u91CF\u5360\u7A97\u53E3\u6BD4\u4F8B\u8D85\u8FC7\u6B64\u503C\u65F6\u89E6\u53D1\u4FE1\u606F\u7EA7\u544A\u8B66\u3002\u4F8B\u5982\u8BBE\u4E3A 70%\uFF0C\u5219\u4F7F\u7528 70% \u7A97\u53E3\u65F6\u63D0\u793A\u3002\u5EFA\u8BAE 60\u201375%\u3002",
        ctxThresholdWarning: "\u8B66\u544A\u9608\u503C",
        ctxThresholdWarningTip: "\u4E0A\u4E0B\u6587\u5360\u6BD4\u8D85\u8FC7\u6B64\u503C\u65F6\u89E6\u53D1\u8B66\u544A\u7EA7\u544A\u8B66\u3002\u5BF9\u8BDD\u5373\u5C06\u63A5\u8FD1\u7A97\u53E3\u4E0A\u9650\uFF0C\u65B0\u6D88\u606F\u53EF\u80FD\u88AB\u622A\u65AD\u3002\u5EFA\u8BAE 80\u201388%\u3002",
        ctxThresholdError: "\u9519\u8BEF\u9608\u503C",
        ctxThresholdErrorTip: "\u4E0A\u4E0B\u6587\u5360\u6BD4\u8D85\u8FC7\u6B64\u503C\u65F6\u89E6\u53D1\u9519\u8BEF\u7EA7\u544A\u8B66\u3002\u5BF9\u8BDD\u51E0\u4E4E\u7528\u5C3D\u7A97\u53E3\uFF0C\u6A21\u578B\u5DF2\u65E0\u6CD5\u83B7\u5F97\u5B8C\u6574\u4E0A\u4E0B\u6587\u3002\u5EFA\u8BAE 90\u201395%\u3002\u5FC5\u987B\u5927\u4E8E\u8B66\u544A\u9608\u503C\u3002",
        ctxPollBase: "\u4E0A\u4E0B\u6587\u8F6E\u8BE2\u57FA\u7840\u95F4\u9694",
        ctxPollBaseTip: "\u4E0A\u4E0B\u6587\u5360\u6BD4\u4F4E\u65F6\u7684\u91C7\u6837\u95F4\u9694\uFF08\u5929\u82B1\u677F\uFF09\u3002\u5360\u6BD4\u8D8A\u9AD8\u91C7\u6837\u8D8A\u5BC6\u3002\u7CBE\u786E\u6A21\u5F0F\u4E0B\u4F1A\u81EA\u52A8\u52A0\u500D\u95F4\u9694\uFF0C\u56E0\u4E3A\u4E8B\u4EF6\u6E90\u4F1A\u4E3B\u52A8\u63A8\u9001\u3002",
        ctxPollMin: "\u4E0A\u4E0B\u6587\u8F6E\u8BE2\u6700\u5C0F\u95F4\u9694",
        ctxPollMinTip: "\u4E0A\u4E0B\u6587\u5360\u6BD4\u5F88\u9AD8\u65F6\u7684\u91C7\u6837\u95F4\u9694\uFF08\u5730\u677F\uFF09\u3002\u9632\u6B62\u91C7\u6837\u8FC7\u4E8E\u9891\u7E41\u3002\u9ED8\u8BA4 2 \u79D2\u3002",
        // Context data source quality
        ctxParamsSection: "\u914D\u7F6E\u53C2\u6570",
        ctxApproxWindowHint: "\u672A\u77E5\u6A21\u578B\u7684\u9ED8\u8BA4\u7A97\u53E3",
        ctxSrcRequestContext: "\u4F1A\u8BDD\u4E8B\u4EF6",
        ctxSrcCatalogAuto: "\u6A21\u578B\u76EE\u5F55",
        ctxSrcCatalogUnknown: "\u76EE\u5F55\u672A\u77E5",
        ctxSrcErrorExtracted: "\u9519\u8BEF\u89E3\u6790",
        ctxSrcBuiltinTable: "\u5185\u7F6E\u8868",
        ctxSrcFuzzyMatch: "\u6A21\u7CCA\u5339\u914D",
        ctxSrcApproxDefault: "\u4F30\u7B97\u9ED8\u8BA4",
        ctxSrcUnknown: "\u672A\u77E5",
        ctxNoWindow: "\u2014",
        // Auto-Retry / auto-continue
        ctxAutoContinueSection: "\u81EA\u52A8\u7EE7\u7EED",
        autoContinueGraceMs: "\u91CD\u8BD5\u5BBD\u9650\u671F",
        autoContinueGraceMsTip: "\u56DE\u5408\u5F02\u5E38\u7ED3\u675F\u540E\u7B49\u5F85\u591A\u4E45\u624D\u81EA\u52A8\u8865\u53D1\u201C\u7EE7\u7EED\u201D\u3002\u5EFA\u8BAE 3\u20138 \u79D2\uFF0C\u7ED9\u6A21\u578B\u957F\u8F93\u51FA\u7559\u51FA\u6536\u5C3E\u65F6\u95F4\u3002",
        autoContinueCooldownMs: "\u51B7\u5374\u95F4\u9694",
        autoContinueCooldownMsTip: "\u540C\u4E00\u4F1A\u8BDD\u4E24\u6B21\u81EA\u52A8\u8865\u53D1\u7684\u6700\u5927\u9891\u7387\uFF08\u95F4\u9694\u4E0A\u9650\uFF09\u3002\u9632\u6B62\u201C\u7EE7\u7EED\u201D\u8FDE\u53D1\u70E7\u94B1\u3002",
        autoContinueMaxConsecutive: "\u8FDE\u7EED\u6B21\u6570\u4E0A\u9650",
        autoContinueMaxConsecutiveTip: "\u8FDE\u7EED\u8865\u53D1\u8FBE\u5230\u6B64\u6B21\u6570\u4ECD\u672A\u5B8C\u6210\u5373\u6682\u505C\uFF0C\u7B49\u5F85\u4EBA\u5DE5\u4ECB\u5165\u3002",
        autoContinueMaxBackoffMs: "\u6700\u5927\u9000\u907F",
        autoContinueMaxBackoffMsTip: "\u6307\u6570\u9000\u907F\u7684\u4E0A\u9650\uFF1A\u8FDE\u7EED\u5931\u8D25\u8D8A\u4E45\uFF0C\u4E24\u6B21\u8865\u53D1\u7684\u95F4\u9694\u8D8A\u957F\uFF0C\u4F46\u4E0D\u4F1A\u8D85\u8FC7\u6B64\u503C\u3002",
        autoContinueText: "\u201C\u7EE7\u7EED\u201D\u6587\u672C",
        autoContinueTextTip: "\u81EA\u52A8\u8865\u53D1\u7684\u6D88\u606F\u5185\u5BB9\u3002\u8FDE\u540C\u8BF7\u6C42 ID \u4E00\u8D77\u7528\u4E8E\u8BC6\u522B\u81EA\u8EAB\u56DE\u663E\uFF0C\u8BF7\u4FDD\u6301\u9ED8\u8BA4\u503C\u3002",
        autoContinueEchoWindowMs: "\u56DE\u663E\u8BC6\u522B\u7A97\u53E3",
        autoContinueEchoWindowMsTip: "\u53D1\u9001\u201C\u7EE7\u7EED\u201D\u540E\uFF0C\u5728\u8BE5\u7A97\u53E3\u5185\u6536\u5230\u7684\u540C\u540D\u6D88\u606F\u89C6\u4E3A\u81EA\u8EAB\u56DE\u663E\uFF0C\u4E0D\u8BA1\u5165\u4EBA\u5DE5\u8F93\u5165\u3002",
        autoContinueIndicator: "\u81EA\u52A8\u7EE7\u7EED\u72B6\u6001\u6307\u793A\u5668",
        autoContinueIndicatorTip: "\u9009\u62E9\u5728\u54EA\u4E9B\u4F4D\u7F6E\u663E\u793A\u81EA\u52A8\u7EE7\u7EED\u72B6\u6001\u3002",
        autoContinueIndicatorRing: "Flash \u56FE\u6807\u63CF\u8FB9",
        autoContinueIndicatorRingTip: "\u5728\u5E38\u9A7B\u60AC\u6D6E\u7684 Flash \u56FE\u6807\u4E0A\u53E0\u52A0\u663E\u793A\u81EA\u52A8\u7EE7\u7EED\u72B6\u6001\uFF08\u53D1\u5149\u63CF\u8FB9\u3001\u5C1D\u8BD5\u6B21\u6570\u89D2\u6807\u4E0E\u6682\u505C\u65F6\u7684\u201C\u91CD\u65B0\u5F00\u542F\u201D\u6309\u94AE\uFF09\u3002\u5173\u95ED\u540E\u8BE5\u56FE\u6807\u4E0D\u518D\u6E32\u67D3\u4EFB\u4F55\u81EA\u52A8\u7EE7\u7EED\u6307\u793A\u3002",
        autoContinueIndicatorSend: "\u8F93\u5165\u6846\u7EC4\u4EF6",
        autoContinueIndicatorSendTip: "\u5728\u5BF9\u8BDD\u8F93\u5165\u6846\u53D1\u9001\u6309\u94AE\u65C1\u663E\u793A\u7D27\u51D1\u7684\u81EA\u52A8\u7EE7\u7EED\u72B6\u6001\u6807\u8BC6\uFF08\u81EA\u52A8\u7EE7\u7EED / \u5373\u5C06\u81EA\u52A8\u7EE7\u7EED / \u5DF2\u6682\u505C\uFF09\u3002",
        autoContinueRearmHint: "\u91CD\u65B0\u5F00\u542F\u81EA\u52A8\u7EE7\u7EED\uFF08\u9884\u7B97\u91CD\u7F6E\u4E3A\u6EE1\uFF0C\u6062\u590D\u5F85\u547D\uFF09",
        autoContinueHint: "\u81EA\u52A8\u7EE7\u7EED\u5DF2\u5F00\u542F",
        autoContinueArmedListTitle: "\u5DF2\u6B66\u88C5\u7684\u4F1A\u8BDD",
        autoContinueArmedListHint: "\u81EA\u52A8\u7EE7\u7EED\u7684\u8FD0\u884C\u5668\u4E00\u6B21\u53EA\u5B88\u62A4\u4E00\u4E2A\u4F1A\u8BDD\uFF1B\u8FD9\u91CC\u5217\u51FA\u6240\u6709\u4ECD\u88AB\u8BB0\u4F4F\u4E3A\u300C\u5DF2\u6B66\u88C5\u300D\u7684\u4F1A\u8BDD\uFF0C\u5207\u6362\u8FC7\u53BB\u5373\u4F1A\u63A5\u7740\u751F\u6548\u3002",
        autoContinueArmedListEmpty: "\u6CA1\u6709\u4F1A\u8BDD\u5904\u4E8E\u6B66\u88C5\u72B6\u6001",
        autoContinueArmedListCurrent: "\u5F53\u524D",
        autoContinueArmedListDisarm: "\u53D6\u6D88\u6B66\u88C5",
        autoContinueArmedListMissing: "\u4F1A\u8BDD\u5DF2\u4E0D\u5B58\u5728",
        autoContinueArmedListPurge: "\u6E05\u7406\u5931\u6548\u9879",
        autoContinueArmedListOpen: "\u6253\u5F00\u8BE5\u4F1A\u8BDD",
        // Composer send-button indicator (§8b) — compact per-state labels
        autoContinueSendArmed: "\u81EA\u52A8\u7EE7\u7EED",
        autoContinueSendScheduled: "\u5373\u5C06\u81EA\u52A8\u7EE7\u7EED",
        autoContinueSendPaused: "\u5DF2\u6682\u505C",
        autoContinueSendChipOpen: "\u70B9\u51FB\u67E5\u770B\u5DF2\u6B66\u88C5\u7684\u4F1A\u8BDD",
        autoContinuePopRearm: "\u91CD\u65B0\u5F00\u542F\u81EA\u52A8\u7EE7\u7EED",
        autoContinuePopClose: "\u5173\u95ED",
        // Auto-continue exited (info alert with the reason)
        alertAutoContinueExited: "\u5DF2\u9000\u51FA\u81EA\u52A8\u7EE7\u7EED",
        autoContinueExitedReasonBudget: "\u5DF2\u8FDE\u7EED\u81EA\u52A8\u7EE7\u7EED\u8FBE\u5230\u4E0A\u9650\uFF0C\u6682\u505C\u7B49\u5F85\u4EBA\u5DE5\u8F93\u5165",
        autoContinueExitedReasonPromptFailed: "\u81EA\u52A8\u8865\u53D1\u300C\u7EE7\u7EED\u300D\u5931\u8D25\uFF0C\u5DF2\u505C\u6B62\u81EA\u52A8\u7EE7\u7EED",
        autoContinueExitedReasonSettled: "\u672C\u8F6E\u5DF2\u6B63\u5E38\u6536\u5C3E\uFF0C\u5C06\u6682\u505C\u672C\u4F1A\u8BDD\u7684\u81EA\u52A8\u7EE7\u7EED\u72B6\u6001",
        // Auto-continue opened by the user's bare continue word (info alert
        // naming the detected input and the opened budget).
        alertAutoContinueArmed: "\u5DF2\u5F00\u542F\u81EA\u52A8\u7EE7\u7EED",
        autoContinueArmedInput: "\u68C0\u6D4B\u5230\u8F93\u5165\u201C{value}\u201D\uFF0C\u5DF2\u4E3A\u672C\u4F1A\u8BDD\u5F00\u542F\u81EA\u52A8\u7EE7\u7EED",
        autoContinueArmedBudget: "\uFF08\u9884\u7B97 {max} \u6B21\uFF09",
        // Location suffix appended to the exited-alert so the user can locate the
        // workspace + session that just left auto-continue.
        autoContinueExitedLocSid: "\u4F1A\u8BDD {value}",
        autoContinueExitedLocWs: "\u5DE5\u4F5C\u533A {value}",
        autoContinueExitedLocSep: "\uFF0C",
        autoContinueExitedLocOpen: "\uFF08",
        autoContinueExitedLocClose: "\uFF09",
        // Turn-ending judgement (info alert naming how the settled turn ended)
        turnVerdictTitle: "\u672C\u8F6E\u5BF9\u8BDD\u5224\u5B9A",
        turnVerdictNormal: "\u6B63\u5E38\u6536\u5C3E",
        turnVerdictError: "\u51FA\u9519\u7ED3\u675F",
        turnVerdictInterrupted: "\u88AB\u6253\u65AD",
        turnVerdictMaxTokens: "\u8FBE\u5230\u8F93\u51FA\u4E0A\u9650",
        turnVerdictQuestion: "\u6A21\u578B\u5728\u7B49\u5F85\u4F60\u7684\u56DE\u7B54",
        turnVerdictHandoff: "\u6A21\u578B\u53EA\u627F\u8BFA\u4E86\u540E\u7EED\uFF08\u5F85\u7EE7\u7EED\uFF09",
        turnVerdictDetail: "\uFF08{value}\uFF09",
        // Quick-control switch label (one-click manual off / re-arm)
        autoContinueQuickLabel: "\u81EA\u52A8\u7EE7\u7EED",
        // Alert preview
        alertPreviewToggle: "\u67E5\u770B\u544A\u8B66\u6D88\u606F\u6837\u4F8B"
      };
      var en = {
        alertContextInfo: "Session context getting long",
        alertContextWarning: "Session context nearly exhausted",
        alertContextError: "Session context almost exhausted",
        alertCtxCluster: "Context Monitor",
        alertOpenMonitorConfig: "Open monitor config",
        alertWindowMismatch: "Context window mismatch",
        alertWindowMismatchDetail: "Model {model}: mapped window {mapped} differs from the request/context window {actual}",
        alertAdoptWindow: "Adopt this window",
        alertAdoptWindowDone: "Adopted {model} context window {actual}",
        alertIgnoreMismatch: "Ignore",
        alertIgnoreMismatchDone: "Ignored window-mismatch alerts for {model}",
        // Skills used in this session
        alertSkillUsed: "Skill used",
        ctxSkillsSection: "Skills used in this session",
        ctxSkillsEmpty: "No skills used in this session yet",
        ctxSkillsScope: "Current session only \u2014 subagents and other sessions are excluded",
        ctxSkillsViaModel: "Model",
        ctxSkillsViaUser: "User",
        ctxSkillsViaLabel: "Via",
        ctxSkillsCount: "Uses",
        ctxSkillsFirst: "First",
        ctxSkillsLast: "Last",
        ctxSkillsOpen: "Open in sidebar",
        ctxSkillsOpenFailed: "Could not open in sidebar",
        ctxSkillsDesc: "Description: ",
        ctxSkillsPath: "SKILL.md path: ",
        ctxSkillsLoading: "Reading the skill catalog\u2026",
        ctxSkillsFailed: "Skill catalog unavailable",
        ctxSkillsRetry: "Retry",
        ctxSkillsNoDesc: "(no description in catalog)",
        monitorConfig: "Configure",
        // Context thresholds
        ctxApproxWindow: "Context Window Size",
        ctxThresholdInfo: "Info Threshold",
        ctxThresholdInfoTip: "Triggers an info alert when context usage exceeds this percentage of the window. E.g. 70% means alerting when 70% of the window is consumed. Recommended: 60\u201375%.",
        ctxThresholdWarning: "Warning Threshold",
        ctxThresholdWarningTip: "Triggers a warning when context usage exceeds this percentage. The conversation is nearing the window limit \u2014 new messages may be truncated. Recommended: 80\u201388%.",
        ctxThresholdError: "Error Threshold",
        ctxThresholdErrorTip: "Triggers an error when context usage exceeds this percentage. The window is almost exhausted and the model cannot see the full context. Recommended: 90\u201395%. Must be greater than the Warning threshold.",
        ctxPollBase: "Context Poll Base Interval",
        ctxPollBaseTip: "Sampling interval when context usage is low (the ceiling). The higher the usage, the denser the sampling. In precise mode the interval is doubled automatically since the event source pushes updates.",
        ctxPollMin: "Context Poll Min Interval",
        ctxPollMinTip: "Minimum sampling interval even when context usage is high (the floor). Prevents excessive polling. Default 2s.",
        // Context data source quality
        ctxParamsSection: "Configuration",
        ctxApproxWindowHint: "Default for unknown models",
        ctxSrcRequestContext: "Session Event",
        ctxSrcCatalogAuto: "Model Catalog",
        ctxSrcCatalogUnknown: "Catalog (unknown)",
        ctxSrcErrorExtracted: "Error Parsed",
        ctxSrcBuiltinTable: "Built-in",
        ctxSrcFuzzyMatch: "Fuzzy Match",
        ctxSrcApproxDefault: "Fallback",
        ctxSrcUnknown: "Unknown",
        ctxNoWindow: "\u2014",
        // Auto-Retry / auto-continue
        ctxAutoContinueSection: "Auto-Retry",
        autoContinueGraceMs: "Retry grace period",
        autoContinueGraceMsTip: "How long to wait after an abnormal turn/end before auto-sending \u201Ccontinue\u201D. Recommended 3\u20138s so a long model output can finish.",
        autoContinueCooldownMs: "Cooldown interval",
        autoContinueCooldownMsTip: "Minimum spacing between two auto-continues in the same session. Prevents \u201Ccontinue\u201D from burning tokens.",
        autoContinueMaxConsecutive: "Max consecutive",
        autoContinueMaxConsecutiveTip: "Pause and wait for the user once this many consecutive auto-continues still did not finish the turn.",
        autoContinueMaxBackoffMs: "Max backoff",
        autoContinueMaxBackoffMsTip: "Ceiling of the exponential backoff: the more times it fails, the longer the gap \u2014 but never more than this.",
        autoContinueText: "\u201CContinue\u201D text",
        autoContinueTextTip: "The message auto-continue sends. Used (with the request id) to recognize self-echo; keep the default.",
        autoContinueEchoWindowMs: "Echo window",
        autoContinueEchoWindowMsTip: "Messages with the same text received within this window after a \u201Ccontinue\u201D are treated as self-echo, not user input.",
        autoContinueIndicator: "Auto-continue status indicators",
        autoContinueIndicatorTip: "Choose where to show auto-continue status.",
        autoContinueIndicatorRing: "Flash icon outline",
        autoContinueIndicatorRingTip: "Overlay the auto-continue state on the resident floating Flash icon (glow ring, attempt badge, and a \u201Cre-arm\u201D button while paused). Turn this off to show no auto-continue indication on the icon.",
        autoContinueIndicatorSend: "Input composer chip",
        autoContinueIndicatorSendTip: "Show a compact auto-continue status chip beside the send button (auto-continuing / will auto-continue soon / paused).",
        autoContinueRearmHint: "Re-open auto-continue (resets the budget and returns to armed)",
        autoContinueHint: "auto-continue active",
        autoContinueArmedListTitle: "Armed sessions",
        autoContinueArmedListHint: "The auto-continue runner guards one session at a time; every session still remembered as armed is listed here and takes over when you switch to it.",
        autoContinueArmedListEmpty: "No session is armed",
        autoContinueArmedListCurrent: "current",
        autoContinueArmedListDisarm: "Disarm",
        autoContinueArmedListMissing: "session no longer exists",
        autoContinueArmedListPurge: "Clean up missing",
        autoContinueArmedListOpen: "Open this session",
        // Composer send-button indicator (§8b) — compact per-state labels
        autoContinueSendArmed: "auto-continue",
        autoContinueSendScheduled: "auto-send soon",
        autoContinueSendPaused: "paused",
        autoContinueSendChipOpen: "click to see armed sessions",
        autoContinuePopRearm: "Re-open auto-continue",
        autoContinuePopClose: "Close",
        // Auto-continue exited (info alert with the reason)
        alertAutoContinueExited: "Auto-continue turned off",
        autoContinueExitedReasonBudget: "Reached the auto-continue limit \u2014 paused for your input",
        autoContinueExitedReasonPromptFailed: 'Auto-continue was rejected \u2014 stopped sending "\u7EE7\u7EED"',
        autoContinueExitedReasonSettled: "This turn ended normally \u2014 auto-continue for this session is now paused",
        // Auto-continue opened by the user's bare continue word (info alert
        // naming the detected input and the opened budget).
        alertAutoContinueArmed: "Auto-continue turned on",
        autoContinueArmedInput: 'Detected input "{value}" \u2014 auto-continue is now on for this session',
        autoContinueArmedBudget: " (budget {max})",
        // Location suffix appended to the exited-alert so the user can locate the
        // workspace + session that just left auto-continue.
        autoContinueExitedLocSid: "session {value}",
        autoContinueExitedLocWs: "workspace {value}",
        autoContinueExitedLocSep: ", ",
        autoContinueExitedLocOpen: " (",
        autoContinueExitedLocClose: ")",
        // Turn-ending judgement (info alert naming how the settled turn ended)
        turnVerdictTitle: "Turn ending judgement",
        turnVerdictNormal: "Ended normally",
        turnVerdictError: "Ended with an error",
        turnVerdictInterrupted: "Was interrupted",
        turnVerdictMaxTokens: "Hit the output limit",
        turnVerdictQuestion: "Model is waiting for your answer",
        turnVerdictHandoff: "Model only promised a follow-up (to continue)",
        turnVerdictDetail: " ({value})",
        // Quick-control switch label (one-click manual off / re-arm)
        autoContinueQuickLabel: "Auto-continue",
        // Alert preview
        alertPreviewToggle: "View alert message samples"
      };
      var LOCALES = { zh, en };
      function detectLocaleTag() {
        try {
          var tag = document.documentElement.lang;
          if (tag) return tag;
        } catch (_) {
        }
        try {
          return navigator.language || "en";
        } catch (_) {
          return "en";
        }
      }
      function resolveLocaleKey(tag) {
        var lower = (tag || "").toLowerCase();
        if (lower.startsWith("zh")) return "zh";
        return "en";
      }
      var _currentLocaleKey = resolveLocaleKey(detectLocaleTag());
      if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
        try {
          var _langObserver = new MutationObserver(function() {
            var next = resolveLocaleKey(detectLocaleTag());
            if (next !== _currentLocaleKey) _currentLocaleKey = next;
          });
          _langObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["lang"] });
        } catch (_) {
        }
      }
      function t(key) {
        var locale = LOCALES[_currentLocaleKey] || LOCALES.en;
        return locale[key] !== void 0 ? locale[key] : LOCALES.en[key] !== void 0 ? LOCALES.en[key] : key;
      }
      function autoContinueExitedReasonKey(reason) {
        if (reason === "prompt-failed") return "autoContinueExitedReasonPromptFailed";
        if (reason === "settled") return "autoContinueExitedReasonSettled";
        return "autoContinueExitedReasonBudget";
      }
      function autoContinueExitedLocate(sessionId, workspace, sessionName) {
        var bits = [];
        var sidShown = typeof sessionName === "string" && sessionName ? sessionName : sessionId;
        if (sidShown != null && sidShown !== "") bits.push(t("autoContinueExitedLocSid").replace("{value}", String(sidShown)));
        if (workspace) bits.push(t("autoContinueExitedLocWs").replace("{value}", workspace));
        if (!bits.length) return "";
        return t("autoContinueExitedLocOpen") + bits.join(t("autoContinueExitedLocSep")) + t("autoContinueExitedLocClose");
      }
      function L(key) {
        return function() {
          return t(key);
        };
      }
      var _CTX_ALERT_DEFAULTS = {
        ctxApproxWindow: 128e3,
        ctxThresholdInfo: 70,
        ctxThresholdWarning: 85,
        ctxThresholdError: 95,
        ctxPollBase: 2e4,
        ctxPollMin: 2e3,
        // Auto-Retry / auto-continue tuning (mirrors src/index.ts volatile fields)
        autoContinueGraceMs: 5e3,
        autoContinueCooldownMs: 2e4,
        autoContinueMaxConsecutive: 4,
        autoContinueMaxBackoffMs: 3e5,
        autoContinueText: "\u7EE7\u7EED",
        autoContinueEchoWindowMs: 3e4,
        autoContinueIndicatorRing: true,
        autoContinueIndicatorSend: true
      };
      var _ctxPrefs = Object.assign({}, _CTX_ALERT_DEFAULTS);
      var _prefCtx = null;
      var CTX_MON_NS = "dsh-flash-ctx-mon";
      var LLM_PI_AI_NS = "llm-pi-ai";
      var _llmPiAiState = { providers: /* @__PURE__ */ Object.create(null), revision: 0, present: false };
      var _hostRevision = null;
      var _prefWriteTail = Promise.resolve();
      var _pendingRevision = null;
      function _fenceRevision() {
        if (_pendingRevision !== null) return _pendingRevision;
        return _hostRevision === null ? void 0 : _hostRevision;
      }
      function _remoteSettings(ctx) {
        try {
          if (ctx && ctx.remote && ctx.remote.settings) return ctx.remote.settings;
        } catch (e) {
          console.warn("[dsh-flash-ctx-mon] ctx.remote.settings threw:", e && e.message);
        }
        try {
          var remote = ctx && ctx.get ? ctx.get("remote") : void 0;
          if (remote && remote.settings) return remote.settings;
        } catch (e) {
          console.warn('[dsh-flash-ctx-mon] ctx.get("remote") threw:', e && e.message);
        }
        return void 0;
      }
      function _describeAsync(settings) {
        try {
          return Promise.resolve(settings.describe());
        } catch (err) {
          return Promise.reject(err);
        }
      }
      var _PREFS_MAX_RETRIES = 8;
      var _PREFS_RETRY_DELAY_MS = 750;
      function loadCtxPrefs(ctx, _retryCount) {
        if (typeof _retryCount !== "number") _retryCount = 0;
        var settings = _remoteSettings(ctx);
        if (!settings) return Promise.resolve(false);
        if (typeof settings.describe !== "function") return Promise.resolve(false);
        return _describeAsync(settings).then(function(desc) {
          if (!desc) return false;
          var view = desc.value || desc;
          var list = view && Array.isArray(view.namespaces) ? view.namespaces : Array.isArray(view) ? view : null;
          if (!list) return false;
          var ns = list.find(function(n) {
            return (n && (n.ns || n.namespace)) === CTX_MON_NS;
          });
          if (!ns) {
            if (_retryCount < _PREFS_MAX_RETRIES) {
              return new Promise(function(resolve) {
                setTimeout(function() {
                  resolve(loadCtxPrefs(ctx, _retryCount + 1));
                }, _PREFS_RETRY_DELAY_MS);
              });
            }
            return false;
          }
          var resolved = ns.value || ns.resolved;
          if (!resolved) return false;
          _ctxPrefs = {
            ctxApproxWindow: resolved.ctxApproxWindow,
            ctxThresholdInfo: resolved.ctxThresholdInfo,
            ctxThresholdWarning: resolved.ctxThresholdWarning,
            ctxThresholdError: resolved.ctxThresholdError,
            ctxPollBase: resolved.ctxPollBase,
            ctxPollMin: resolved.ctxPollMin,
            autoContinueGraceMs: resolved.autoContinueGraceMs,
            autoContinueCooldownMs: resolved.autoContinueCooldownMs,
            autoContinueMaxConsecutive: resolved.autoContinueMaxConsecutive,
            autoContinueMaxBackoffMs: resolved.autoContinueMaxBackoffMs,
            autoContinueText: resolved.autoContinueText,
            autoContinueEchoWindowMs: resolved.autoContinueEchoWindowMs
          };
          if (typeof ns.revision === "number") _hostRevision = ns.revision;
          console.log("[dsh-flash-ctx-mon] preferences loaded from " + CTX_MON_NS + " namespace");
          var _pi = list.find(function(n) {
            return (n && (n.ns || n.namespace)) === LLM_PI_AI_NS;
          });
          if (_pi) {
            var _pv = _pi.value || _pi.resolved;
            _llmPiAiState.providers = _pv && _pv.providers ? _pv.providers : /* @__PURE__ */ Object.create(null);
            _llmPiAiState.revision = typeof _pi.revision === "number" ? _pi.revision : 0;
            _llmPiAiState.present = true;
          }
          return true;
        }).catch(function() {
          return false;
        });
      }
      function _alertPref(key) {
        var v = _ctxPrefs && _ctxPrefs[key];
        if (typeof v === "number" && isFinite(v)) return v;
        if (v != null && typeof v === "object") return v;
        return _CTX_ALERT_DEFAULTS[key];
      }
      function _alertStr(key) {
        var v = _ctxPrefs && _ctxPrefs[key];
        return typeof v === "string" && v || _CTX_ALERT_DEFAULTS[key] || "";
      }
      function _alertBool(key) {
        var v = _ctxPrefs && _ctxPrefs[key];
        return typeof v === "boolean" ? v : !!_CTX_ALERT_DEFAULTS[key];
      }
      function _writeAlertPref(ctx, key, value, onError) {
        savePrefs(ctx, Object.fromEntries([[key, value]]), null, onError);
      }
      function savePrefs(ctx, patch, localWrites, onError) {
        var saved = {};
        for (var k in patch) if (Object.prototype.hasOwnProperty.call(patch, k)) saved[k] = _ctxPrefs && _ctxPrefs[k];
        if (_ctxPrefs) {
          for (var k in patch) if (Object.prototype.hasOwnProperty.call(patch, k)) _ctxPrefs[k] = patch[k];
        }
        try {
          if (localWrites) localWrites();
        } catch (_) {
        }
        return _queuePrefWrite(ctx, patch, onError, saved);
      }
      function _revertPrefs(patch, saved, reason) {
        try {
          console.warn("[dsh-flash-ctx-mon] preference write rejected: " + reason + " \u2014 reverted [" + Object.keys(patch || {}).join(", ") + "]");
        } catch (_) {
        }
        for (var k in saved) {
          if (Object.prototype.hasOwnProperty.call(saved, k)) _ctxPrefs[k] = saved[k];
        }
      }
      function _queuePrefWrite(ctx, patch, onError, saved) {
        var task = _prefWriteTail.then(function() {
          var settings = _remoteSettings(ctx || _prefCtx);
          if (!settings || typeof settings.update !== "function") {
            if (onError) onError(patch, function() {
              _revertPrefs(patch, saved, "settings service unavailable");
            });
            return false;
          }
          return settings.update(CTX_MON_NS, patch, _fenceRevision()).then(function(res) {
            try {
              if (res && res.ok === false) {
                _pendingRevision = null;
                var err = res.error || {};
                if (onError) onError(patch, function() {
                  _revertPrefs(patch, saved, (err.code || "rejected") + (err.message ? ": " + err.message : ""));
                });
                try {
                  _describeAsync(settings).then(function(desc) {
                    if (desc && desc.ok !== false) {
                      var view2 = desc.value || desc;
                      var list2 = view2 && Array.isArray(view2.namespaces) ? view2.namespaces : Array.isArray(view2) ? view2 : null;
                      var ns2 = list2 && list2.find(function(n) {
                        return (n && (n.ns || n.namespace)) === CTX_MON_NS;
                      });
                      if (ns2 && typeof ns2.revision === "number") _hostRevision = ns2.revision;
                    }
                  }).catch(function() {
                  });
                } catch (_) {
                }
                return false;
              }
              var v = res && res.value;
              if (v && typeof v.revision === "number") {
                _pendingRevision = v.revision;
                _hostRevision = v.revision;
              }
            } catch (_) {
            }
            return true;
          }).catch(function(err) {
            _pendingRevision = null;
            if (onError) onError(patch, function() {
              _revertPrefs(patch, saved, "threw: " + (err && err.message || err));
            });
            return false;
          });
        });
        _prefWriteTail = task.then(function() {
        }, function() {
        });
        return task;
      }
      function resolveRemoteNamespace(ctx, name) {
        if (!ctx || typeof ctx.get !== "function") return null;
        try {
          var direct = ctx.get("remote." + name);
          if (direct) return direct;
        } catch (_) {
        }
        try {
          var root = ctx.get("remote");
          if (root && root[name]) return root[name];
        } catch (_) {
        }
        try {
          if (ctx.remote && ctx.remote[name]) return ctx.remote[name];
        } catch (_) {
        }
        return null;
      }
      function _llmModelEntry(modelId) {
        if (!modelId) return null;
        var providers = _llmPiAiState && _llmPiAiState.providers;
        if (!providers || typeof providers !== "object") return null;
        var keys = Object.keys(providers);
        for (var i = 0; i < keys.length; i++) {
          var pid = keys[i];
          var models = providers[pid] && providers[pid].models;
          if (!Array.isArray(models)) continue;
          for (var j = 0; j < models.length; j++) {
            if (models[j] && models[j].id === modelId) return { providerId: pid, index: j };
          }
        }
        return null;
      }
      function _resolveWindow(modelName) {
        if (!modelName) return { window: null, source: CWS_APPROX_DEFAULT };
        var _llmW = _llmModelEntry(modelName);
        if (_llmW) {
          var _pw = _llmPiAiState.providers[_llmW.providerId];
          var _mw = _pw && _pw.models && _pw.models[_llmW.index];
          if (_mw && _mw.contextWindow != null) {
            return { window: _mw.contextWindow, source: CWS_USER_MAPPING };
          }
        }
        return { window: null, source: CWS_APPROX_DEFAULT };
      }
      function _persistAdopt(ctx, mm) {
        var settings = _remoteSettings(ctx);
        if (!settings || typeof settings.update !== "function" || !mm || !mm.model) {
          return Promise.resolve(false);
        }
        return _describeAsync(settings).then(function(desc) {
          var view = desc && (desc.value || desc);
          var list = view && Array.isArray(view.namespaces) ? view.namespaces : null;
          var entry = list ? list.find(function(n) {
            return (n && (n.ns || n.namespace)) === LLM_PI_AI_NS;
          }) : null;
          var current = entry && (entry.value || entry.resolved);
          var providers = current && current.providers;
          if (!providers || typeof providers !== "object") {
            return false;
          }
          var clone = {};
          var pids = Object.keys(providers);
          var matched = false;
          for (var i = 0; i < pids.length; i++) {
            var pid = pids[i];
            var prov = providers[pid];
            if (!prov || typeof prov !== "object") {
              clone[pid] = prov;
              continue;
            }
            var provClone = {};
            for (var pk in prov) if (Object.prototype.hasOwnProperty.call(prov, pk)) provClone[pk] = prov[pk];
            var models = Array.isArray(provClone.models) ? provClone.models : null;
            if (Array.isArray(models)) {
              provClone.models = models.slice(0);
              for (var j = 0; j < provClone.models.length; j++) {
                var m = provClone.models[j];
                if (m && typeof m === "object" && m.id === mm.model) {
                  var mClone = {};
                  for (var mk in m) if (Object.prototype.hasOwnProperty.call(m, mk)) mClone[mk] = m[mk];
                  mClone.contextWindow = mm.requestWindow;
                  provClone.models[j] = mClone;
                  matched = true;
                }
              }
            }
            clone[pid] = provClone;
          }
          if (!matched) {
            return false;
          }
          var rev = typeof entry.revision === "number" ? entry.revision : typeof _llmPiAiState.revision === "number" ? _llmPiAiState.revision : void 0;
          return settings.update(LLM_PI_AI_NS, { providers: clone }, rev).then(function() {
            _llmPiAiState.providers = clone;
            _llmPiAiState.revision = typeof entry.revision === "number" ? entry.revision : _llmPiAiState.revision;
            _llmPiAiState.present = true;
            return true;
          }).catch(function(err) {
            var msg = err && err.message ? err.message : String(err);
            console.warn("[dsh-flash-ctx-mon] adopt window rejected: " + msg);
            return false;
          });
        }).catch(function(err) {
          console.warn("[dsh-flash-ctx-mon] adopt window describe failed: " + (err && err.message ? err.message : String(err)));
          return false;
        });
      }
      var _activeTokenSource = null;
      var _workspaceNavigation = null;
      var _notifyAutoContinueQuick = null;
      var _injectedSessionId = null;
      var RUNNER_QUICK_KEY = "dsh-flash-ctx-mon:auto-continue";
      function _getRunnerActive() {
        var src = _activeTokenSource;
        if (!src || typeof src.getAutoContinueView !== "function") return false;
        var view = null;
        try {
          view = src.getAutoContinueView() || null;
        } catch (_) {
          return false;
        }
        if (!view) return false;
        var st = view.state;
        return st === "armed" || st === "scheduled" || st === "paused";
      }
      function _rearmActiveRunner() {
        var src = _activeTokenSource;
        if (!src || typeof src.armAutoContinue !== "function") return false;
        try {
          src.armAutoContinue();
          return true;
        } catch (_) {
          return false;
        }
      }
      function _resolveWorkspaceNavigation() {
        if (_workspaceNavigation && typeof _workspaceNavigation.openSession === "function") {
          return _workspaceNavigation;
        }
        try {
          if (_prefCtx && typeof _prefCtx.get === "function") {
            _workspaceNavigation = _prefCtx.get("uiWorkspace") || null;
          }
        } catch (_) {
        }
        return _workspaceNavigation;
      }
      var _autoContinueStore = null;
      var _autoContinueViewListeners = /* @__PURE__ */ new Set();
      var _autoContinueViewLatest = null;
      function _emitAutoContinueView(view) {
        _autoContinueViewLatest = view;
        _autoContinueViewListeners.forEach(function(fn) {
          try {
            fn(view);
          } catch (_) {
          }
        });
      }
      function _subscribeAutoContinueView(fn) {
        _autoContinueViewListeners.add(fn);
        if (_autoContinueViewLatest) {
          try {
            fn(_autoContinueViewLatest);
          } catch (_) {
          }
        }
        return function() {
          _autoContinueViewListeners.delete(fn);
        };
      }
      var _autoContinueIndicatorStyle = null;
      function _ensureAutoContinueIndicatorStyle() {
        if (_autoContinueIndicatorStyle || typeof document === "undefined" || !document.head) return;
        try {
          var style = document.createElement("style");
          style.id = "ctx-mon-autocontinue-indicator";
          style.textContent = [
            // Ring width scales with the attempt/retry ratio (inherited from <html>).
            "@keyframes ctxmon-glow-armed{0%,100%{box-shadow:0 0 0 2px rgba(47,158,68,.95),0 0 10px 2px rgba(47,158,68,.5)}50%{box-shadow:0 0 0 calc(3px + (var(--ctxmon-ratio,0)*5px)) rgba(47,158,68,.5),0 0 16px calc(2px + (var(--ctxmon-ratio,0)*6px)) rgba(47,158,68,.85)}}",
            "@keyframes ctxmon-glow-scheduled{0%,100%{box-shadow:0 0 0 2px rgba(232,89,12,.95),0 0 10px 2px rgba(232,89,12,.6)}50%{box-shadow:0 0 0 4px rgba(232,89,12,.5),0 0 18px 5px rgba(232,89,12,.9)}}",
            "@keyframes ctxmon-badge-pulse{0%,100%{opacity:1}50%{opacity:.65}}",
            // armed — steady green pulse
            "html[data-ctx-mon-autocontinue=armed] [data-dsh-flash-trigger]{animation:ctxmon-glow-armed 1.8s ease-in-out infinite !important;}",
            // scheduled — faster orange flash (backoff/grace rhythm)
            "html[data-ctx-mon-autocontinue=scheduled] [data-dsh-flash-trigger]{animation:ctxmon-glow-scheduled 0.85s ease-in-out infinite !important;}",
            // paused — solid red ring, no motion
            "html[data-ctx-mon-autocontinue=paused] [data-dsh-flash-trigger]{box-shadow:0 0 0 2px rgba(224,49,49,.9),0 0 10px 2px rgba(224,49,49,.5) !important;animation:none !important;}",
            // The flash icon KEEPS dsh-flash's own color and its translucent
            // outline — we do NOT repaint it per auto-continue state, so the ring
            // on the bolt itself never changes color. Only the surrounding glow
            // (above) and the attempt badge (below) carry per-state color; the
            // icon body and its outline stay at dsh-flash's default.
            // Numeric attempt badge (bottom-left pill) driven by a data attribute we
            // put on the button itself; it inherits the state color. Hidden by the
            // lack of the data attribute (stopped), so no matching element is shown.
            "html[data-ctx-mon-autocontinue] [data-dsh-flash-trigger][data-ctx-mon-autocontinue-attempt]::after{content:attr(data-ctx-mon-autocontinue-attempt);position:absolute;bottom:-5px;left:-5px;min-width:15px;height:15px;padding:0 4px;border-radius:8px;font-size:10px;line-height:15px;text-align:center;font-weight:700;color:#fff;z-index:1;}",
            "html[data-ctx-mon-autocontinue=armed] [data-dsh-flash-trigger][data-ctx-mon-autocontinue-attempt]::after{background:rgba(47,158,68,1);}",
            "html[data-ctx-mon-autocontinue=scheduled] [data-dsh-flash-trigger][data-ctx-mon-autocontinue-attempt]::after{background:rgba(232,89,12,1);animation:ctxmon-badge-pulse .9s ease-in-out infinite;}",
            "html[data-ctx-mon-autocontinue=paused] [data-dsh-flash-trigger][data-ctx-mon-autocontinue-attempt]::after{background:rgba(224,49,49,1);}",
            // Re-arm chip pinned to the bottom-right corner of the icon, present
            // only while paused. It is a real (role=button) element so it carries
            // a click handler (see _placeAutoContinueRearm) — pure CSS cannot host a
            // click, so the chip is injected/removed from JS on each publish.
            "html[data-ctx-mon-autocontinue=paused] [data-dsh-flash-trigger]{position:relative !important;overflow:visible !important;}",
            "html[data-ctx-mon-autocontinue=paused] [data-dsh-flash-trigger] [data-ctx-mon-rearm]{position:absolute;right:-3px;bottom:-3px;min-width:16px;height:16px;box-sizing:border-box;padding:0;border-radius:999px;background:rgba(224,49,49,1);color:#fff;outline:none;font-size:10px;line-height:16px;text-align:center;cursor:pointer;box-shadow:0 0 0 2px rgba(255,255,255,.9),0 0 6px 1px rgba(224,49,49,.55);z-index:2;display:block;user-select:none;font-weight:900;}",
            "html[data-ctx-mon-autocontinue=paused] [data-dsh-flash-trigger] [data-ctx-mon-rearm]:hover,html[data-ctx-mon-autocontinue=paused] [data-dsh-flash-trigger] [data-ctx-mon-rearm]:focus{background:rgba(47,158,68,1);box-shadow:0 0 0 2px rgba(255,255,255,.9),0 0 8px 2px rgba(47,158,68,.7);}"
          ].join("\n");
          document.head.appendChild(style);
          _autoContinueIndicatorStyle = style;
        } catch (e) {
          console.error("[dsh-flash-ctx-mon] failed to inject auto-continue indicator style:", e);
        }
      }
      function _syncAutoContinueDomIndicator(view) {
        if (typeof document === "undefined" || !document.documentElement) return;
        if (!_getMonitorOn("context")) {
          _clearAutoContinueDomIndicator();
          return;
        }
        if (!_alertBool("autoContinueIndicatorRing")) {
          _clearAutoContinueDomIndicator();
          return;
        }
        var root = document.documentElement;
        var state = view && view.state;
        if (!state || state === "stopped") {
          _placeAutoContinueRearm(false);
          root.removeAttribute("data-ctx-mon-autocontinue");
          root.removeAttribute("data-ctx-mon-autocontinue-attempt");
          try {
            root.style.removeProperty("--ctxmon-ratio");
          } catch (_) {
          }
          try {
            var dead = document.querySelectorAll("[data-ctx-mon-autocontinue-attempt]");
            for (var d = 0; d < dead.length; d++) {
              dead[d].removeAttribute("data-ctx-mon-autocontinue-attempt");
              dead[d].removeAttribute("title");
            }
          } catch (_) {
          }
          return;
        }
        if (state !== "armed" && state !== "scheduled" && state !== "paused") return;
        _ensureAutoContinueIndicatorStyle();
        root.setAttribute("data-ctx-mon-autocontinue", state);
        _placeAutoContinueRearm(state === "paused");
        var idx = view && view.attemptIndex || 0;
        var max = view && view.maxConsecutive || 0;
        var label = max > 0 ? idx + "/" + max : "attempt " + idx;
        root.setAttribute("data-ctx-mon-autocontinue-attempt", label);
        var ratio = max > 0 ? Math.min(1, idx / max) : 0;
        try {
          root.style.setProperty("--ctxmon-ratio", String(ratio));
        } catch (_) {
        }
        try {
          var btns = document.querySelectorAll("[data-dsh-flash-trigger]");
          var suffix = t("autoContinueHint") || "auto-continue active";
          var hint = suffix;
          for (var i = 0; i < btns.length; i++) {
            btns[i].setAttribute("data-ctx-mon-autocontinue-attempt", label);
            btns[i].setAttribute("title", hint);
          }
        } catch (_) {
        }
      }
      function _placeAutoContinueRearm(paused) {
        if (typeof document === "undefined" || !document.querySelectorAll) return;
        try {
          let rearm2 = function() {
            _rearmActiveRunner();
          };
          var rearm = rearm2;
          var hosts = document.querySelectorAll("[data-dsh-flash-trigger]");
          for (var i = 0; i < hosts.length; i++) {
            var host = hosts[i];
            var chip = host && host.querySelector ? host.querySelector("[data-ctx-mon-rearm]") : null;
            if (!paused) {
              if (chip && chip.remove) chip.remove();
              continue;
            }
            if (chip) continue;
            chip = document.createElement("span");
            chip.setAttribute("data-ctx-mon-rearm", "1");
            chip.setAttribute("role", "button");
            chip.setAttribute("tabindex", "0");
            chip.setAttribute("aria-label", _alertStr("autoContinueRearmHint"));
            chip.textContent = "\u21BB";
            chip.title = _alertStr("autoContinueRearmHint");
            chip.addEventListener("click", function(ev) {
              ev.preventDefault();
              ev.stopPropagation();
              rearm2();
            });
            chip.addEventListener("keydown", function(ev) {
              if (ev.key === "Enter" || ev.key === " ") {
                ev.preventDefault();
                ev.stopPropagation();
                rearm2();
              }
            });
            host.appendChild(chip);
          }
        } catch (_) {
        }
      }
      function _clearAutoContinueDomIndicator() {
        _placeAutoContinueRearm(false);
        if (_autoContinueIndicatorStyle) {
          try {
            _autoContinueIndicatorStyle.remove();
          } catch (_) {
          }
          _autoContinueIndicatorStyle = null;
        }
        if (typeof document !== "undefined" && document.documentElement) {
          var root = document.documentElement;
          root.removeAttribute("data-ctx-mon-autocontinue");
          root.removeAttribute("data-ctx-mon-autocontinue-attempt");
          try {
            root.style.removeProperty("--ctxmon-ratio");
          } catch (_) {
          }
        }
        try {
          var btns = document.querySelectorAll("[data-ctx-mon-autocontinue-attempt]");
          for (var i = 0; i < btns.length; i++) {
            btns[i].removeAttribute("data-ctx-mon-autocontinue-attempt");
            btns[i].removeAttribute("title");
          }
        } catch (_) {
        }
      }
      var _triggerRepaintObserver = null;
      var _triggerRepaintPending = false;
      function _isTriggerMutation(m) {
        function isTriggerNode(n) {
          if (!n || n.nodeType !== 1) return false;
          return !!(n.hasAttribute && n.hasAttribute("data-dsh-flash-trigger")) || !!(n.querySelector && n.querySelector("[data-dsh-flash-trigger]"));
        }
        if (m.addedNodes) for (var a = 0; a < m.addedNodes.length; a++) {
          if (isTriggerNode(m.addedNodes[a])) return true;
        }
        if (m.removedNodes) for (var r = 0; r < m.removedNodes.length; r++) {
          if (isTriggerNode(m.removedNodes[r])) return true;
        }
        return false;
      }
      function _syncTriggerRepaint() {
        _triggerRepaintPending = false;
        if (typeof document === "undefined") return;
        var src = _activeTokenSource;
        var view = src && typeof src.getAutoContinueView === "function" ? src.getAutoContinueView() : null;
        try {
          _syncAutoContinueDomIndicator(view);
        } catch (_) {
        }
      }
      function _ensureTriggerRepaintObserver() {
        if (typeof document === "undefined" || !document.body || !document.body.isConnected) return;
        if (_triggerRepaintObserver || typeof MutationObserver === "undefined") return;
        try {
          _triggerRepaintObserver = new MutationObserver(function(records) {
            if (_triggerRepaintPending) return;
            for (var i = 0; i < records.length; i++) {
              if (_isTriggerMutation(records[i])) {
                _triggerRepaintPending = true;
                if (typeof requestAnimationFrame === "function") requestAnimationFrame(_syncTriggerRepaint);
                if (typeof setTimeout === "function") setTimeout(_syncTriggerRepaint, 50);
                break;
              }
            }
          });
          _triggerRepaintObserver.observe(document.body, { childList: true, subtree: true });
        } catch (_) {
          _triggerRepaintObserver = null;
        }
      }
      function _stopTriggerRepaintObserver() {
        if (_triggerRepaintObserver) {
          try {
            _triggerRepaintObserver.disconnect();
          } catch (_) {
          }
          _triggerRepaintObserver = null;
        }
        _triggerRepaintPending = false;
      }
      var _unsettledStore = null;
      var _unsettledIndicatorStyle = null;
      function _ensureUnsettledIndicatorStyle() {
      }
      function _syncUnsettledDomIndicator(view) {
      }
      function _clearUnsettledDomIndicator() {
        if (_unsettledIndicatorStyle) {
          try {
            _unsettledIndicatorStyle.remove();
          } catch (_) {
          }
          _unsettledIndicatorStyle = null;
        }
        if (typeof document !== "undefined" && document.documentElement) {
          try {
            var root = document.documentElement;
            root.removeAttribute("data-ctx-mon-unsettled");
            var dead = document.querySelectorAll("[data-ctx-mon-unsettled-count]");
            for (var i = 0; i < dead.length; i++) {
              dead[i].removeAttribute("data-ctx-mon-unsettled-count");
              dead[i].removeAttribute("title");
            }
          } catch (_) {
          }
        }
      }
      var _autoContinueExitedPending = null;
      var _autoContinueArmedPending = null;
      var _autoContinueExitedAt = /* @__PURE__ */ Object.create(null);
      var AUTO_CONTINUE_EXIT_COOLDOWN_MS = 6e4;
      var AUTO_CONTINUE_EXIT_REASONS = ["budget", "prompt-failed", "settled"];
      var _turnVerdictPending = null;
      function _classifyTurnEnd(reason, lastText) {
        var kind = reason && reason.kind;
        if (kind === "error") {
          var failure = reason.error;
          var code = failure && failure.code ? String(failure.code) : null;
          return { verdictKey: "turnVerdictError", detail: code };
        }
        if (kind === "interrupted") return { verdictKey: "turnVerdictInterrupted", detail: null };
        if (kind === "max-tokens") return { verdictKey: "turnVerdictMaxTokens", detail: null };
        if (textHasQuestionMark(lastText)) return { verdictKey: "turnVerdictQuestion", detail: null };
        if (isHandoffStub(lastText)) return { verdictKey: "turnVerdictHandoff", detail: null };
        return { verdictKey: "turnVerdictNormal", detail: null };
      }
      function createSessionEventTokenSource() {
        var _unsubscribe = null;
        var _listUnsubscribe = null;
        var _lastUsage = null;
        var _lastAssistantText = null;
        var _lastProcessedSeq = -1;
        var _model = null;
        var _contextWindow = null;
        var _contextWindowModel = null;
        var _windowMismatch = null;
        var _mismatchIgnored = /* @__PURE__ */ Object.create(null);
        var _sessions = null;
        var _sessionId = null;
        var _boundSessionId = null;
        var _ctx = null;
        var _bindRetryTimer = null;
        var _bindRetryCount = 0;
        var _serviceRetryTimer = null;
        var _retryBySession = /* @__PURE__ */ Object.create(null);
        var _retryRequestIdCache = /* @__PURE__ */ new Map();
        var _retryTimer = null;
        var AUTOCONTINUE_LEGACY_SESSION_KEY = "dsh-flash-ctx-mon:autoretry-sessions";
        function _readAutoContinuePref() {
          try {
            var raw = localStorage.getItem(AUTOCONTINUE_SESSION_KEY);
            if (raw == null) raw = localStorage.getItem(AUTOCONTINUE_LEGACY_SESSION_KEY);
            if (raw == null) return null;
            var parsed = JSON.parse(raw);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
            if (localStorage.getItem(AUTOCONTINUE_SESSION_KEY) == null) {
              localStorage.setItem(AUTOCONTINUE_SESSION_KEY, JSON.stringify(parsed));
              localStorage.removeItem(AUTOCONTINUE_LEGACY_SESSION_KEY);
            }
            return parsed;
          } catch (_) {
            return null;
          }
        }
        function _writeAutoContinuePref(sessionId, armed) {
          try {
            const next = applyAutoContinuePref(_readAutoContinuePref(), sessionId, armed);
            if (next) {
              localStorage.setItem(AUTOCONTINUE_SESSION_KEY, JSON.stringify(next));
            } else {
              localStorage.removeItem(AUTOCONTINUE_SESSION_KEY);
            }
          } catch (_) {
          }
          if (_armedListCache) _armedListCache.at = 0;
        }
        function _wasAutoContinueArmed(sessionId) {
          return isPersistenceArmed(_readAutoContinuePref(), sessionId);
        }
        var _openTurnLedger = makeLedger();
        function _retryTimersClear() {
          if (_retryTimer) {
            clearTimeout(_retryTimer);
            _retryTimer = null;
          }
        }
        function _activeAutoContinueRecord() {
          if (!_sessionId) return null;
          return _retryBySession[_sessionId] || null;
        }
        var _workspaceBySession = /* @__PURE__ */ Object.create(null);
        function _refreshWorkspaces() {
          if (!_ctx) return;
          var remote = null;
          try {
            remote = resolveRemoteNamespace(_ctx, "session");
          } catch (_) {
          }
          if (!remote || typeof remote.list !== "function") return;
          var signal = typeof AbortController !== "undefined" ? new AbortController().signal : void 0;
          Promise.resolve(remote.list({}, signal)).then(function(result) {
            var items = result && result.value ? result.value : result;
            var rows = null;
            if (items && Array.isArray(items.items)) rows = items.items;
            else if (Array.isArray(items)) rows = items;
            if (!rows) return;
            for (var i = 0; i < rows.length; i++) {
              var row = rows[i];
              if (!row) continue;
              var id = typeof row.sessionId === "string" && row.sessionId ? row.sessionId : row.id;
              var cwd = null;
              if (row.header && typeof row.header.cwd === "string") cwd = row.header.cwd;
              else if (typeof row.cwd === "string") cwd = row.cwd;
              if (id && cwd) _workspaceBySession[id] = cwd;
            }
          }).catch(function() {
          });
        }
        function _sessionWorkspace(sessionId) {
          if (!sessionId) return null;
          var cwd = _workspaceBySession[sessionId];
          return typeof cwd === "string" && cwd ? cwd : null;
        }
        function _pathBase(p) {
          if (typeof p !== "string" || !p) return p;
          var parts = p.split(/[\\/]+/);
          for (var i = parts.length - 1; i >= 0; i--) {
            if (parts[i]) return parts[i];
          }
          return p;
        }
        function _sessionDisplayTitle(sessionId) {
          if (!sessionId) return null;
          try {
            var snap = _sessions && _sessions.list && typeof _sessions.list.getSnapshot === "function" ? _sessions.list.getSnapshot() : null;
            var row = snap && snap.byId ? snap.byId[sessionId] : null;
            if (row && typeof row.displayTitle === "string" && row.displayTitle) return row.displayTitle;
            if (row && typeof row.title === "string" && row.title) return row.title;
          } catch (_) {
          }
          return null;
        }
        function _sessionExists(sessionId) {
          if (!sessionId) return null;
          try {
            var snap = _sessions && _sessions.list && typeof _sessions.list.getSnapshot === "function" ? _sessions.list.getSnapshot() : null;
            var byId = snap && snap.byId;
            if (!byId || typeof byId !== "object") return null;
            if (Object.prototype.hasOwnProperty.call(byId, sessionId)) return true;
            for (var k in byId) {
              if (Object.prototype.hasOwnProperty.call(byId, k)) return false;
            }
            return null;
          } catch (_) {
            return null;
          }
        }
        function _noteAutoContinueExit(reason) {
          if (AUTO_CONTINUE_EXIT_REASONS.indexOf(reason) < 0) return;
          var sid = _sessionId;
          if (!sid) return;
          var now = Date.now();
          var last = _autoContinueExitedAt[sid];
          if (typeof last === "number" && now - last < AUTO_CONTINUE_EXIT_COOLDOWN_MS) return;
          _autoContinueExitedAt[sid] = now;
          _autoContinueExitedPending = {
            sessionId: sid,
            reason,
            at: now,
            workspace: _pathBase(_sessionWorkspace(sid)),
            sessionName: _sessionDisplayTitle(sid)
          };
        }
        function _disarmAutoContinue(reason, silent) {
          _retryTimersClear();
          if (_sessionId && _retryBySession[_sessionId]) {
            var rec = _retryBySession[_sessionId];
            var wasActive = !!(rec && rec.armed);
            delete _retryBySession[_sessionId];
            _writeAutoContinuePref(_sessionId, false);
            if (wasActive && !silent) _noteAutoContinueExit(reason);
          }
          _publishAutoContinueView();
        }
        function _armAutoContinue(force) {
          if (!_sessionId) {
            var recovered = _findMaterializedSession();
            if (recovered) {
              _boundSessionId = recovered;
              _sessionId = recovered;
              _bindToSession();
            } else {
              console.warn("[dsh-flash-ctx-mon] auto-continue arm skipped: no bound/open session in the UI");
              _publishAutoContinueView();
              return;
            }
          }
          var rec = _activeAutoContinueRecord();
          var now = Date.now();
          if (!rec || !rec.armed) {
            var budget = _alertPref("autoContinueMaxConsecutive");
            _retryBySession[_sessionId] = armState(
              makeDisarmedState(),
              _sessionId,
              typeof budget === "number" && budget > 0 ? budget : 0,
              now
            );
          } else if (force && rec.paused) {
            var fresh = _alertPref("autoContinueMaxConsecutive");
            _retryBySession[_sessionId] = armState(
              Object.assign({}, rec, {
                paused: false,
                pending: false,
                nextEmitAtMs: null,
                backoffLevel: 0,
                cooldownUntil: null,
                remaining: typeof fresh === "number" && fresh > 0 ? fresh : 0,
                lastRequestId: null,
                echoedAt: null
              }),
              _sessionId,
              typeof fresh === "number" && fresh > 0 ? fresh : 0,
              now
            );
          }
          _writeAutoContinuePref(_sessionId, true);
          _publishAutoContinueView();
          try {
            var armedNow = _activeAutoContinueRecord();
            if (!armedNow || !armedNow.armed || armedNow.paused || armedNow.pending) return;
            var snap = _readAutoContinueSnapshot();
            if (!snap || snap.running === true || snap.lastAgentError == null) return;
            _retryBySession[_sessionId] = Object.assign({}, armedNow, { postEndAtMs: Date.now() });
            _scheduleAutoContinueEmit();
          } catch (_) {
          }
        }
        function _firstTextOf(content) {
          if (content == null) return null;
          if (typeof content === "string") return content;
          if (Array.isArray(content)) {
            for (var i = 0; i < content.length; i++) {
              var part = content[i];
              if (part == null) continue;
              if (typeof part === "string") return part;
              if (part && typeof part.text === "string") return part.text;
              if (part && typeof part.content === "string") return part.content;
            }
            return null;
          }
          if (typeof content === "object" && typeof content.text === "string") return content.text;
          return null;
        }
        function _resolveAutoSession() {
          if (!_sessions || !_sessionId) return null;
          var candidates = [];
          try {
            if (_sessions.sessions && _sessions.sessions[_sessionId]) candidates.push(_sessions.sessions[_sessionId]);
          } catch (_) {
          }
          try {
            var binding = _sessions.binding(_sessionId);
            if (binding && binding.session) candidates.push(binding.session);
            if (binding && typeof binding.prompt === "function") candidates.push(binding);
          } catch (_) {
          }
          try {
            if (typeof _sessions.get === "function") candidates.push(_sessions.get(_sessionId));
          } catch (_) {
          }
          for (var i = 0; i < candidates.length; i++) {
            var s = candidates[i];
            if (s && typeof s.prompt === "function") return s;
          }
          return null;
        }
        function _readAutoContinueSnapshot() {
          try {
            var binding = _sessions && _sessions.binding && _sessions.binding(_sessionId);
            if (binding && binding.session && typeof binding.session.getSnapshot === "function") {
              return binding.session.getSnapshot();
            }
            if (_sessions && _sessions.sessions && _sessions.sessions[_sessionId] && typeof _sessions.sessions[_sessionId].getSnapshot === "function") {
              return _sessions.sessions[_sessionId].getSnapshot();
            }
          } catch (_) {
          }
          return null;
        }
        function _autoContinuePostEndWindowMs() {
          var grace = _alertPref("autoContinueGraceMs");
          var backoff = _alertPref("autoContinueMaxBackoffMs");
          var g = typeof grace === "number" && grace > 0 ? grace : 5e3;
          var b = typeof backoff === "number" && backoff > 0 ? backoff : 3e5;
          return g + b + 5e3;
        }
        function _autoContinueGuardAllowsEmit() {
          var snap = _readAutoContinueSnapshot();
          if (!snap) {
            if (_sessions && _sessionId) {
              console.warn("[dsh-flash-ctx-mon] auto-continue guard: cannot read run state for " + _sessionId + " \u2014 skipping emission, guard stays armed");
            }
            return false;
          }
          var running = snap.running === true;
          var pending = Array.isArray(snap.pendingSubmissions) && snap.pendingSubmissions.length > 0;
          var unfinished = pending || snap.awaitingFirstTurn === true || snap.openState === "open";
          if (running && unfinished) return true;
          var scheduled = _activeAutoContinueRecord();
          if (allowsPostEndEmit(scheduled, Date.now(), _autoContinuePostEndWindowMs())) return true;
          return false;
        }
        function _autoContinueEntry() {
          _retryTimer = null;
          var rec = _activeAutoContinueRecord();
          if (!rec || !rec.armed || rec.paused || !(rec.remaining > 0)) return;
          var session = _resolveAutoSession();
          if (!session) {
            console.warn("[dsh-flash-ctx-mon] auto-continue: no prompt-capable session for " + _sessionId + " \u2014 disarming");
            _disarmAutoContinue("internal");
            return;
          }
          if (!_autoContinueGuardAllowsEmit()) {
            var staleRec = _activeAutoContinueRecord();
            if (staleRec && staleRec.armed && !staleRec.paused) {
              staleRec.pending = false;
              staleRec.nextEmitAtMs = null;
            }
            _publishAutoContinueView();
            return;
          }
          var now = Date.now();
          var continueText = _alertStr("autoContinueText");
          if (!continueText) {
            _disarmAutoContinue("internal");
            return;
          }
          var attemptSeq = rec.maxConsecutive - rec.remaining + 1;
          var requestId = requestIdForAttempt(
            _retryRequestIdCache,
            retryAttemptKey(_sessionId, attemptSeq),
            function() {
              return "auto-continue-" + _sessionId + "-" + attemptSeq + "-" + String(now);
            }
          );
          var emitted = false;
          var hostSession = resolveRemoteNamespace(_ctx, "session");
          if (hostSession && typeof hostSession.prompt === "function") {
            try {
              var signal = typeof AbortController !== "undefined" ? new AbortController().signal : void 0;
              emitted = true;
              Promise.resolve(hostSession.prompt({
                requestId,
                sessionId: _sessionId,
                mode: "queue",
                content: [{ type: "text", text: continueText }]
              }, signal)).then(function(res) {
                if (res && res.ok === false) {
                  var re = res.error && (res.error.code || "failed") + (res.error.message ? ": " + res.error.message : "") || JSON.stringify(res.error) || "unknown";
                  console.warn("[dsh-flash-ctx-mon] auto-continue RPC rejected: " + re);
                  _failAutoContinuePrompt(requestId, re);
                }
              }).catch(function(e) {
                console.warn("[dsh-flash-ctx-mon] auto-continue RPC threw:", e);
                var ed = e && (e.message || e.code) || e;
                _failAutoContinuePrompt(requestId, ed ? String(ed) : "unknown");
              });
            } catch (err) {
              emitted = false;
              console.warn("[dsh-flash-ctx-mon] auto-continue prompt failed:", err);
            }
          } else {
            try {
              var source = { kind: "user", rpcId: requestId, autocontinue: true };
              if (session.prompt.length >= 2) {
                session.prompt([{ type: "text", text: continueText }], { source });
              } else {
                session.prompt({ content: [{ type: "text", text: continueText }], source });
              }
              emitted = true;
            } catch (err) {
              console.warn("[dsh-flash-ctx-mon] auto-continue prompt failed:", err);
            }
          }
          rec.lastRequestId = requestId;
          rec.lastSendAt = now;
          rec.echoedAt = null;
          var next = consumeContinuation(rec, now, _alertPref("autoContinueCooldownMs"));
          next.pending = false;
          next.nextEmitAtMs = null;
          next.postEndAtMs = null;
          _retryBySession[_sessionId] = next;
          _publishAutoContinueView();
          if (!emitted) _disarmAutoContinue("internal");
        }
        function _failAutoContinuePrompt(requestId, detail) {
          try {
            var rec = _activeAutoContinueRecord();
            if (!rec || !rec.armed || rec.lastRequestId !== requestId) return;
            _disarmAutoContinue("prompt-failed");
            if (detail && _autoContinueExitedPending) _autoContinueExitedPending.detail = detail;
          } catch (_) {
          }
        }
        function _scheduleAutoContinueEmit() {
          _retryTimersClear();
          var rec = _activeAutoContinueRecord();
          if (!rec || !rec.armed || rec.paused) return;
          var now = Date.now();
          if (inCooldown(rec.cooldownUntil, now)) {
            rec.pending = false;
            rec.nextEmitAtMs = null;
            _publishAutoContinueView();
            return;
          }
          var delay = backoffDelayMs(
            _alertPref("autoContinueGraceMs"),
            rec.backoffLevel,
            _alertPref("autoContinueMaxBackoffMs")
          );
          rec.pending = true;
          rec.nextEmitAtMs = now + delay;
          _retryTimer = setTimeout(function() {
            _autoContinueEntry();
          }, Math.max(0, delay));
          _publishAutoContinueView();
        }
        function _handleTurnEnd(reason) {
          try {
            var turnRetryable = isRetryableEnd(reason) || isHandoffStub(_lastAssistantText);
            var mustWaitForAnswer = textHasQuestionMark(_lastAssistantText);
            var reset = false;
            if (turnRetryable) {
              var before = _activeAutoContinueRecord();
              var beforeArmed = !!(before && before.armed);
              _armAutoContinue();
              if (!beforeArmed) reset = true;
              var justArmed = _activeAutoContinueRecord();
              if (justArmed && justArmed.armed) {
                _retryBySession[_sessionId] = Object.assign({}, justArmed, {
                  postEndAtMs: Date.now()
                });
              }
            } else if (mustWaitForAnswer) {
              var qrec = _activeAutoContinueRecord();
              if (!qrec || !qrec.armed) return false;
              return false;
            } else {
              var prearmed = _activeAutoContinueRecord();
              if (prearmed && prearmed.armed && !prearmed.paused) {
                _disarmAutoContinue("settled", true);
                return true;
              }
              _publishAutoContinueView();
              return false;
            }
            var rec = _activeAutoContinueRecord();
            if (!rec || !rec.armed || rec.paused) return reset;
            if (rec.remaining <= 0) {
              if (!rec.paused) {
                _retryBySession[_sessionId] = Object.assign({}, rec, { paused: true, pending: false, nextEmitAtMs: null });
                _retryTimersClear();
                _noteAutoContinueExit("budget");
              }
              _publishAutoContinueView();
              return false;
            }
            if (mustWaitForAnswer) {
              _publishAutoContinueView();
              return reset;
            }
            _scheduleAutoContinueEmit();
            return reset;
          } catch (e) {
            console.warn("[dsh-flash-ctx-mon] _handleTurnEnd error:", e);
            return false;
          }
        }
        function _handleUserMessage(entry, time) {
          try {
            var rec = _activeAutoContinueRecord();
            if (!rec || !rec.armed) return;
            var matched = isSelfEcho(
              entry,
              rec.lastRequestId,
              _alertStr("autoContinueText"),
              _alertPref("autoContinueEchoWindowMs"),
              rec.lastSendAt,
              time
            );
            if (matched) {
              if (rec.lastSendAt != null && time != null) {
                _retryBySession[_sessionId] = Object.assign({}, rec, { echoedAt: time });
              }
              return;
            }
          } catch (e) {
          }
        }
        var _armedListCache = { at: 0, sid: null, list: null };
        function _listArmedSessions() {
          var now = Date.now();
          var sid = _sessionId || null;
          if (_armedListCache && _armedListCache.sid === sid && _armedListCache.list && now - _armedListCache.at < 1e3) {
            return _armedListCache.list;
          }
          var list = [];
          try {
            var ids = armedSessionIds(_readAutoContinuePref(), sid);
            for (var i = 0; i < ids.length; i++) {
              list.push({
                sessionId: ids[i],
                title: _sessionDisplayTitle(ids[i]),
                current: ids[i] === sid,
                missing: _sessionExists(ids[i]) === false
              });
            }
          } catch (_) {
            list = [];
          }
          _armedListCache = { at: now, sid, list };
          return list;
        }
        function _makeAutoContinueView() {
          var rec = _activeAutoContinueRecord();
          var now = Date.now();
          var base = {
            state: rec ? rec.paused ? "paused" : rec.pending ? "scheduled" : "armed" : "stopped",
            sessionId: _sessionId || null,
            remaining: rec ? rec.remaining : 0,
            maxConsecutive: _alertPref("autoContinueMaxConsecutive") || 0,
            backoffLevel: rec ? rec.backoffLevel : 0,
            cooldownUntil: rec ? rec.cooldownUntil : null,
            nextEmitAtMs: rec ? rec.nextEmitAtMs : null,
            lastSendAt: rec ? rec.lastSendAt : null,
            lastRequestId: rec ? rec.lastRequestId : null,
            inCooldown: !!(rec && inCooldown(rec.cooldownUntil, now)),
            continueText: _alertStr("autoContinueText"),
            graceMs: _alertPref("autoContinueGraceMs"),
            cooldownMs: _alertPref("autoContinueCooldownMs"),
            maxBackoffMs: _alertPref("autoContinueMaxBackoffMs"),
            echoWindowMs: _alertPref("autoContinueEchoWindowMs")
          };
          if (rec && rec.maxConsecutive) {
            base.attemptIndex = Math.max(0, rec.maxConsecutive - rec.remaining);
          } else {
            base.attemptIndex = 0;
          }
          return base;
        }
        function _publishAutoContinueView() {
          var view = _makeAutoContinueView();
          _emitAutoContinueView(view);
          if (_autoContinueStore && typeof _autoContinueStore.notify === "function") {
            try {
              _autoContinueStore.notify(view);
            } catch (_) {
            }
          }
        }
        function _makeUnsettledView() {
          return {
            unsettled: unsettledTurnsAt(_openTurnLedger, Date.now(), 6e4)
          };
        }
        function _publishUnsettledView() {
          if (_unsettledStore && typeof _unsettledStore.notify === "function") {
            try {
              _unsettledStore.notify(_makeUnsettledView());
            } catch (_) {
            }
          }
        }
        function _normalizeContinue(text) {
          if (text == null) return "";
          return String(text).toLowerCase().replace(/\s+/g, "");
        }
        function _matchesContinueWord(text) {
          var n = _normalizeContinue(text);
          if (!n) return false;
          var configured = _alertStr("autoContinueText");
          if (_normalizeContinue(configured) === n) return true;
          return n === "\u7EE7\u7EED" || n === "continue" || n === "cont" || n === "resume" || n === "res";
        }
        function _autoArmOnContinue(entry, time) {
          try {
            var rec = _activeAutoContinueRecord();
            if (rec && rec.armed) return;
            var text = _firstTextOf(entry.text != null ? entry.text : entry);
            if (!text || !_matchesContinueWord(text)) return;
            var sid = _sessionId;
            if (!sid) return;
            _armAutoContinue(true);
            var opened = _activeAutoContinueRecord();
            if (opened && opened.armed) {
              var maxAlloc = (typeof opened.maxConsecutive === "number" ? opened.maxConsecutive : 0) || (_alertPref("autoContinueMaxConsecutive") || 0);
              _autoContinueArmedPending = {
                sessionId: sid,
                text,
                at: Date.now(),
                workspace: _pathBase(_sessionWorkspace(sid)),
                sessionName: _sessionDisplayTitle(sid),
                maxConsecutive: maxAlloc,
                remaining: typeof opened.remaining === "number" ? opened.remaining : 0,
                paused: !!(opened && opened.paused),
                scheduled: !!(opened && opened.pending)
              };
            }
          } catch (e) {
          }
        }
        function _usageOf(ev) {
          var data = ev.data;
          if (!data) return null;
          if (data.usage !== void 0 && typeof data.usage === "object") return data.usage;
          var stream = data.stream;
          if (Array.isArray(stream)) {
            for (var i = stream.length - 1; i >= 0; i--) {
              var record = stream[i];
              if (record && record.type === "chunk" && record.chunk && record.chunk.type === "usage") {
                return record.chunk.usage || null;
              }
            }
          }
          return null;
        }
        function _lastAssistantTextOf(ev) {
          var data = ev.data;
          if (!data) return null;
          if (data.content != null) {
            var direct = _firstTextOf(data.content);
            if (typeof direct === "string" && direct) return direct;
          }
          if (data.text != null && typeof data.text === "string") return data.text;
          var stream = data.stream;
          if (Array.isArray(stream)) {
            var parts = [];
            for (var j = 0; j < stream.length; j++) {
              var rec = stream[j];
              if (!rec) continue;
              if (rec.type === "chunk" && rec.chunk) {
                var c = rec.chunk;
                if (c.type === "text" && typeof c.text === "string") {
                  parts.push(c.text);
                } else if (typeof c.content === "string") {
                  parts.push(c.content);
                }
              } else if (rec.type === "text" && typeof rec.text === "string") {
                parts.push(rec.text);
              }
            }
            if (parts.length) return parts.join("");
          }
          return null;
        }
        function _processEntries(entries, opts) {
          var replay = !!(opts && opts.replay);
          for (var i = 0; i < entries.length; i++) {
            var entry = entries[i];
            if (entry.type !== "event") continue;
            var ev = entry.event;
            if (!ev) continue;
            var seq = ev.seq != null && typeof ev.seq === "number" ? ev.seq : -1;
            if (seq >= 0 && seq <= _lastProcessedSeq) continue;
            if (ev.type === "assistant/message" || ev.type === "assistant/attempt") {
              if (ev.type === "assistant/message") {
                var tailText = _lastAssistantTextOf(ev);
                if (typeof tailText === "string" && tailText) _lastAssistantText = tailText;
              }
              var usage = _usageOf(ev);
              if (usage && typeof usage === "object") {
                _lastUsage = {
                  inputTokens: typeof usage.inputTokens === "number" ? usage.inputTokens : 0,
                  outputTokens: typeof usage.outputTokens === "number" ? usage.outputTokens : 0,
                  cacheReadTokens: typeof usage.cacheReadTokens === "number" ? usage.cacheReadTokens : 0,
                  cacheWriteTokens: typeof usage.cacheWriteTokens === "number" ? usage.cacheWriteTokens : 0,
                  reasoningTokens: typeof usage.reasoningTokens === "number" ? usage.reasoningTokens : 0
                };
              } else {
                var dataKeys = ev.data ? Object.keys(ev.data).join(",") : "(no data)";
                console.warn("[dsh-flash-ctx-mon] assistant event without usage: type=" + ev.type + " seq=" + seq + " dataKeys=[" + dataKeys + "] hasUsage=" + !!(ev.data && ev.data.usage) + " hasStream=" + !!(ev.data && Array.isArray(ev.data.stream)) + (ev.data && Array.isArray(ev.data.stream) ? " streamLen=" + ev.data.stream.length : ""));
              }
              if (seq >= 0 && seq > _lastProcessedSeq) _lastProcessedSeq = seq;
            }
            if (ev.type === "request/header") {
              var data = ev.data;
              if (data && data.header && data.header.config && data.header.config.model) {
                var headerModel = data.header.config.model;
                if (headerModel !== _model) {
                  _model = headerModel;
                  _contextWindow = null;
                  _contextWindowModel = null;
                  _windowMismatch = null;
                }
                if (_contextWindow == null) {
                  var resolved = _resolveWindow(_model);
                  _contextWindow = resolved.window;
                  _contextWindowModel = resolved.window != null ? _model : null;
                }
              }
              if (seq >= 0 && seq > _lastProcessedSeq) _lastProcessedSeq = seq;
            }
            if (ev.type === "request/context") {
              var rctx = ev.data;
              if (rctx && typeof rctx.model === "string" && rctx.model !== _model) {
                _model = rctx.model;
                _contextWindow = null;
                _contextWindowModel = null;
                _windowMismatch = null;
              }
              if (rctx && typeof rctx.contextWindow === "number" && rctx.contextWindow > 0) {
                var resolvedCtx = _resolveWindow(_model);
                var requestWindow = rctx.contextWindow;
                _contextWindow = resolvedCtx.window != null ? resolvedCtx.window : requestWindow;
                _contextWindowModel = _model;
                var mmK = Math.round(resolvedCtx.window / 1024);
                var rqK = Math.round(requestWindow / 1024);
                if (resolvedCtx.window != null && mmK !== rqK) {
                  _windowMismatch = {
                    model: _model,
                    mappingWindow: resolvedCtx.window,
                    requestWindow,
                    at: typeof ev.time === "number" ? ev.time : Date.now()
                  };
                } else {
                  _windowMismatch = null;
                }
              }
              if (seq >= 0 && seq > _lastProcessedSeq) _lastProcessedSeq = seq;
            }
            if (ev.type === "turn/start") {
              try {
                _openTurnLedger = noteOpenTurn(_openTurnLedger, {
                  sessionId: _sessionId,
                  openedAt: typeof ev.time === "number" ? ev.time : Date.now(),
                  tokenSourceId: "session-event"
                });
              } catch (e) {
              }
              if (seq >= 0 && seq > _lastProcessedSeq) _lastProcessedSeq = seq;
              _publishUnsettledView();
            }
            if (ev.type === "turn/end") {
              var endData = ev.data;
              try {
                _openTurnLedger = noteClosedTurn(_openTurnLedger, {
                  sessionId: _sessionId,
                  closedAt: typeof ev.time === "number" ? ev.time : Date.now(),
                  reasonKind: endData && endData.reason && endData.reason.kind || null
                });
              } catch (e) {
              }
              _publishUnsettledView();
              if (endData && endData.reason) {
                var reason = endData.reason;
                if (reason.kind === "error") {
                  var failure = reason.error;
                  if (failure && isContextLimitError(failure.code, failure.message)) {
                    var extractedWindow = extractWindowFromError(failure.message);
                    if (extractedWindow && _model) {
                      _contextWindow = extractedWindow;
                    }
                  }
                }
                if (!replay) {
                  var verdictReset = _handleTurnEnd(reason);
                  if (verdictReset) {
                    var verdict = _classifyTurnEnd(reason, _lastAssistantText);
                    if (verdict) {
                      _turnVerdictPending = {
                        sessionId: _sessionId,
                        at: typeof ev.time === "number" ? ev.time : Date.now(),
                        verdictKey: verdict.verdictKey,
                        detail: verdict.detail,
                        workspace: _pathBase(_sessionWorkspace(_sessionId)),
                        sessionName: _sessionDisplayTitle(_sessionId)
                      };
                    }
                  }
                }
              }
              if (seq >= 0 && seq > _lastProcessedSeq) _lastProcessedSeq = seq;
            } else if (ev.type === "user/message") {
              try {
                var udata = ev.data || {};
                var usrc = udata.source || udata.sourceMeta || null;
                var ukind = usrc && usrc.kind || udata.kind || null;
                var urpc = udata.rpcId != null ? udata.rpcId : usrc && usrc.rpcId != null ? usrc.rpcId : null;
                var compactionSummary = !!(udata.surfaceOp && udata.surfaceOp.op === "replace");
                if (!replay && !compactionSummary) {
                  var logEntry = {
                    source: { kind: ukind, rpcId: urpc },
                    text: _firstTextOf(udata.content)
                  };
                  var enteredArmed = !!(_activeAutoContinueRecord() && _activeAutoContinueRecord().armed);
                  _handleUserMessage(logEntry, typeof ev.time === "number" ? ev.time : Date.now());
                  if (!enteredArmed) _autoArmOnContinue(logEntry, typeof ev.time === "number" ? ev.time : Date.now());
                }
              } catch (e) {
              }
              if (seq >= 0 && seq > _lastProcessedSeq) _lastProcessedSeq = seq;
            }
          }
        }
        function _onEventWindowChange() {
          if (!_sessions || !_sessionId) return;
          try {
            var binding = _sessions.binding(_sessionId);
            if (!binding) return;
            var win = binding.eventSource.getSnapshot();
            if (!win || !win.entries) return;
            var isReplace = !!(win.change && win.change.kind === "replace");
            if (isReplace) {
              _lastUsage = null;
              _lastProcessedSeq = -1;
              _model = null;
              _contextWindow = null;
              _contextWindowModel = null;
              _windowMismatch = null;
              _openTurnLedger = clearOpenTurns(_openTurnLedger, _sessionId);
              _publishUnsettledView();
            }
            _processEntries(win.entries, { replay: isReplace });
          } catch (e) {
          }
        }
        function _reset() {
          var hadSubscription = !!_unsubscribe;
          if (_unsubscribe) {
            try {
              _unsubscribe();
            } catch (_) {
            }
          }
          _unsubscribe = null;
          if (hadSubscription && _notifyAutoContinueQuick) {
            try {
              _notifyAutoContinueQuick();
            } catch (_) {
            }
          }
          if (_bindRetryTimer) {
            clearTimeout(_bindRetryTimer);
            _bindRetryTimer = null;
          }
          _lastUsage = null;
          _lastProcessedSeq = -1;
          _lastAssistantText = null;
          _model = null;
          _contextWindow = null;
          _contextWindowModel = null;
        }
        function _bindToSession() {
          if (!_sessions || !_sessionId) return;
          try {
            var binding = _sessions.binding(_sessionId);
            if (binding && binding.eventSource) {
              var win = binding.eventSource.getSnapshot();
              var entryCount = win && win.entries ? win.entries.length : 0;
              console.log("[dsh-flash-ctx-mon] SessionEventTokenSource: binding to session " + _sessionId + ", " + entryCount + " entries in snapshot");
              if (win && win.entries) _processEntries(win.entries, { replay: true });
              _unsubscribe = binding.eventSource.subscribe(_onEventWindowChange);
              if (_notifyAutoContinueQuick) {
                try {
                  _notifyAutoContinueQuick();
                } catch (_) {
                }
              }
            } else {
              console.warn("[dsh-flash-ctx-mon] SessionEventTokenSource: no binding/eventSource for session " + _sessionId + " (binding only exists for an OPEN session)");
            }
          } catch (e) {
            console.warn("[dsh-flash-ctx-mon] SessionEventTokenSource: bindToSession error: " + (e.message || e));
          }
          _publishAutoContinueView();
          if (_wasAutoContinueArmed(_sessionId)) _armAutoContinue();
          _publishUnsettledView();
        }
        function _findMaterializedSession() {
          var bound = _boundSessionId || _sessionId;
          if (!bound || !_sessions) return null;
          try {
            var b = _sessions.binding(bound);
            if (b && b.eventSource) return bound;
          } catch (_) {
          }
          return bound || null;
        }
        function _scheduleBindRetry(ctx) {
          if (_bindRetryTimer) return;
          _bindRetryTimer = setTimeout(function() {
            _bindRetryTimer = null;
            if (_sessionId && _unsubscribe) return;
            var id = _findMaterializedSession();
            if (id) {
              console.log("[dsh-flash-ctx-mon] SessionEventTokenSource: materialized session found on retry: " + id);
              _reset();
              _sessionId = id;
              _bindToSession();
            } else if (_sessions) {
              _bindRetryCount = (typeof _bindRetryCount === "number" ? _bindRetryCount : 0) + 1;
              if (_bindRetryCount < 30) {
                _scheduleBindRetry(ctx);
              } else {
                console.warn("[dsh-flash-ctx-mon] SessionEventTokenSource: gave up waiting for materialized session after 30 retries");
              }
            }
          }, 1e3);
        }
        function _setBoundSession(ctx, id) {
          if (!id || id === _boundSessionId) return;
          _boundSessionId = id;
          if (!_sessions) {
            try {
              _sessions = ctx && ctx.get ? ctx.get("sessions") : void 0;
            } catch (_) {
            }
          }
          if (!_sessions) {
            if (!_ctx) _ctx = ctx;
            _scheduleServiceRetry();
            return;
          }
          console.log("[dsh-flash-ctx-mon] SessionEventTokenSource: bound to injected session " + id);
          _refreshWorkspaces();
          _reset();
          _sessionId = id;
          _bindToSession();
        }
        function _tryBindSession(ctx) {
          if (!_sessionId) {
            if (_injectedSessionId) {
              _boundSessionId = _injectedSessionId;
              _sessionId = _injectedSessionId;
            } else {
              _sessionId = _findMaterializedSession();
            }
          }
          console.log("[dsh-flash-ctx-mon] SessionEventTokenSource: sessions service found, sessionId=" + (_sessionId || "(none)") + (_sessionId ? " (bound)" : " \u2014 no session open in UI"));
          if (_sessionId) {
            _bindToSession();
          } else {
            _bindRetryCount = 0;
            _scheduleBindRetry(ctx);
          }
        }
        function _scheduleServiceRetry() {
          if (_serviceRetryTimer) return;
          _serviceRetryTimer = setTimeout(function() {
            _serviceRetryTimer = null;
            if (_sessions) {
              _tryBindSession(_ctx);
              return;
            }
            try {
              _sessions = _ctx && _ctx.get ? _ctx.get("sessions") : void 0;
            } catch (_) {
            }
            if (_sessions) {
              console.log("[dsh-flash-ctx-mon] SessionEventTokenSource: sessions service available on retry");
              _tryBindSession(_ctx);
            } else {
              _scheduleServiceRetry();
            }
          }, 1e3);
        }
        return {
          start: function(ctx) {
            _ctx = ctx;
            try {
              _sessions = ctx && ctx.get ? ctx.get("sessions") : void 0;
            } catch (_) {
            }
            if (!_sessions) {
              console.warn("[dsh-flash-ctx-mon] SessionEventTokenSource: sessions service not available (will retry)");
              _scheduleServiceRetry();
              return;
            }
            _tryBindSession(ctx);
          },
          stop: function() {
            _retryTimersClear();
            _retryBySession = /* @__PURE__ */ Object.create(null);
            _retryRequestIdCache.clear();
            _reset();
            if (_serviceRetryTimer) {
              clearTimeout(_serviceRetryTimer);
              _serviceRetryTimer = null;
            }
            _bindRetryCount = 0;
            if (_listUnsubscribe) {
              try {
                _listUnsubscribe();
              } catch (_) {
              }
            }
            _listUnsubscribe = null;
            _sessions = null;
            _sessionId = null;
            _boundSessionId = null;
            _ctx = null;
          },
          /** Adopt the current window mismatch: persist the model's authoritative
           *  request/context window into the llm-pi-ai profile config, and once
           *  that lands, clear the in-memory mismatch so the alert disappears.
           *  Resolves true when persisted, false when the host refused. */
          adoptWindow: function(ctx) {
            var m = _windowMismatch;
            if (!m) return Promise.resolve(false);
            return _persistAdopt(ctx, m).then(function(ok) {
              if (ok && _windowMismatch === m) {
                _contextWindow = m.requestWindow;
                _contextWindowModel = _model;
                _windowMismatch = null;
              }
              return ok;
            });
          },
          /** Ignore this model's window-mismatch for the rest of the session. The
           *  mismatch state itself is left intact (a fresh session must surface
           *  it again), but poll now suppresses the alert via the ignored set. */
          ignoreMismatch: function() {
            var m = _windowMismatch;
            if (!m) return false;
            _mismatchIgnored[m.model] = true;
            return true;
          },
          /** Returns the current token estimate.
           *  source: 'precise' when session events with usage are available,
           *  'unavailable' when no data has been received yet.
           *  windowConfirmed: whether `contextWindow` is a real limit for THIS
           *  model — a user mapping or the window DSH's adapter resolved. False
           *  means it is the ctxApproxWindow guess, which must never be used to
           *  judge pressure (see the provider).
           */
          getTokenEstimate: function() {
            if (_lastUsage) {
              var pressureTokens = _lastUsage.inputTokens + (_lastUsage.cacheReadTokens || 0) + (_lastUsage.cacheWriteTokens || 0);
              var resolved = _resolveWindow(_model);
              var windowValue, windowSource, windowConfirmed;
              if (resolved.window != null) {
                windowValue = resolved.window;
                windowSource = resolved.source;
                windowConfirmed = true;
              } else if (_contextWindow != null && _contextWindowModel === _model) {
                windowValue = _contextWindow;
                windowSource = CWS_REQUEST_CONTEXT;
                windowConfirmed = true;
              } else {
                windowValue = _alertPref("ctxApproxWindow");
                windowSource = CWS_APPROX_DEFAULT;
                windowConfirmed = false;
              }
              return {
                pressureTokens,
                inputTokens: _lastUsage.inputTokens,
                outputTokens: _lastUsage.outputTokens,
                cacheReadTokens: _lastUsage.cacheReadTokens || 0,
                cacheWriteTokens: _lastUsage.cacheWriteTokens || 0,
                reasoningTokens: _lastUsage.reasoningTokens || 0,
                contextWindow: windowValue,
                windowSource,
                windowConfirmed,
                windowMismatch: _windowMismatch && _windowMismatch.model && _mismatchIgnored[_windowMismatch.model] ? null : _windowMismatch,
                model: _model,
                source: "precise"
              };
            }
            return { source: "unavailable" };
          },
          // ── Auto-retry public API (§6) ─────────────────────────────────────
          // The persistent overlay drives the guard through these three
          // methods; state stays isolated per session id and the view is a
          // live snapshot of the current session's record. armAutoContinue is
          // only ever reached from explicit user actions (the quick switch, the
          // resident Arm button), so it forces a re-arm: a budget-parked
          // (paused) session the user chooses to open again is re-seeded.
          armAutoContinue: function() {
            return _armAutoContinue(true);
          },
          disarmAutoContinue: function() {
            return _disarmAutoContinue("manual");
          },
          getAutoContinueView: _makeAutoContinueView,
          /** Current bound session id (the session an auto-continue offer belongs
           *  to). Null when no session is materialized. Used by the alert provider
           *  to reject a stale continue-offer after a session switch. */
          getSessionId: function() {
            return _sessionId;
          },
          /** Whether the token source has BOUND to an open session (a known
           *  session id AND a live eventSource subscription). The quick-control
           *  auto-continue switch only appears once this is true, so a user is
           *  never shown an auto-continue toggle that has nothing to act on
           *  (e.g. while the sessions service is still registering and no
           *  session is materialized). */
          isBound: function() {
            return !!(_sessionId && _unsubscribe);
          },
          /** Bind the runner to a specific session id. The rendered panel calls
           *  this with its slot-injected `props.sessionId`; the runner needs a
           *  known id because the host exposes no enumerable session list. */
          setSessionId: function(id) {
            _setBoundSession(_ctx, id);
          },
          // ── Armed-session inventory (settings panel) ───────────────────────
          // The persisted armed map spans sessions, but the state and the
          // pref writers both live in this closure. The settings panel is
          // module scope, so it reads the inventory and clears a single
          // non-bound session's key through these two methods.
          listArmedSessions: _listArmedSessions,
          setSessionArmed: function(sessionId, armed) {
            _writeAutoContinuePref(sessionId, armed);
          },
          // ── Watchdog (unfinished-turn) public API ─────────────────────────
          // Form ① detection surface (docs/detecting-unfinished-session.zh-CN.md
          // §3.2). The ledger this token source feeds on turn/start and
          // turn/end lives in this same closure, so these read/write the SAME
          // records the event sink updates — unlike auto-continue's per-session
          // arm state, the open-turn ledger spans sessions, so the query
          // returns every currently-unsettled session, not just the tracked one.
          //
          // Both are PURE surfaces: getUnsettledTurns only COMPUTES the set to
          // REMIND about; dismissOpenTurns is the acknowledged-by-human reset
          // hook the overlay calls. Neither ever auto-continues anything.
          getUnsettledTurns: function(nowMs, graceMs) {
            var now = typeof nowMs === "number" ? nowMs : Date.now();
            var grace = typeof graceMs === "number" ? graceMs : 6e4;
            return unsettledTurnsAt(_openTurnLedger, now, grace);
          },
          dismissOpenTurns: function(sessionId) {
            _openTurnLedger = clearOpenTurns(_openTurnLedger, sessionId);
            _publishUnsettledView();
            return _openTurnLedger;
          }
        };
      }
      var SKILL_NOTICE_FRESH_MS = 15e3;
      var SKILL_TRACK_LIMIT = 200;
      function findMainViewSessionId(sessions) {
        if (!sessions || !sessions.list || typeof sessions.list.getSnapshot !== "function") return null;
        var snap;
        try {
          snap = sessions.list.getSnapshot();
        } catch (_) {
          return null;
        }
        var byId = snap && snap.byId;
        if (!byId) return null;
        var ids = Object.keys(byId);
        for (var i = 0; i < ids.length; i++) {
          var row = byId[ids[i]];
          if (row && row.retainedBy && (row.retainedBy.mainView || 0) > 0) return ids[i];
        }
        return null;
      }
      var _activeSkillTracker = null;
      function createSessionSkillTracker() {
        var _ctx = null;
        var _sessions = null;
        var _sessionId = null;
        var _boundSessionId = null;
        var _bindingUnsub = null;
        var _listUnsub = null;
        var _retryTimer = null;
        var _retryCount = 0;
        var _bindRetryTimer = null;
        var _bindRetryCount = 0;
        var _skills = {};
        var _order = [];
        var _skillCalls = {};
        var _lastSeq = -1;
        var _listeners = [];
        var _notified = {};
        function _notify() {
          var ls = _listeners.slice();
          for (var i = 0; i < ls.length; i++) {
            try {
              ls[i]();
            } catch (_) {
            }
          }
        }
        function _clearSkills() {
          _skills = {};
          _order = [];
          _skillCalls = {};
          _lastSeq = -1;
          _notify();
        }
        function _record(name, via, ev) {
          if (_order.length >= SKILL_TRACK_LIMIT && !_skills[name]) return;
          var time = ev && typeof ev.time === "number" ? ev.time : Date.now();
          var seq = ev && typeof ev.seq === "number" ? ev.seq : -1;
          var rec = _skills[name];
          if (!rec) {
            rec = _skills[name] = {
              name,
              count: 0,
              viaModel: 0,
              viaUser: 0,
              firstTime: time,
              lastTime: time,
              firstSeq: seq,
              lastSeq: seq
            };
            _order.push(name);
          }
          rec.count++;
          if (via === "user") rec.viaUser++;
          else rec.viaModel++;
          if (time < rec.firstTime) rec.firstTime = time;
          if (time > rec.lastTime) rec.lastTime = time;
          if (seq >= 0) {
            if (rec.firstSeq < 0 || seq < rec.firstSeq) rec.firstSeq = seq;
            if (seq > rec.lastSeq) rec.lastSeq = seq;
          }
        }
        function _processEntries(entries) {
          if (!entries || !entries.length) return;
          var changed = false;
          for (var i = 0; i < entries.length; i++) {
            var entry = entries[i];
            if (!entry || entry.type !== "event") continue;
            var ev = entry.event;
            if (!ev) continue;
            var seq = typeof ev.seq === "number" ? ev.seq : -1;
            if (seq >= 0 && seq <= _lastSeq) continue;
            if (seq > _lastSeq) _lastSeq = seq;
            var data = ev.data || {};
            if (ev.type === "user/message") {
              var injected = findSkillBlock(data.content, 0);
              if (injected) {
                _record(injected, "user", ev);
                changed = true;
              }
            } else if (ev.type === "tool/call") {
              if (data.name === "skill" && typeof data.callId === "string") {
                _skillCalls[data.callId] = true;
              }
            } else if (ev.type === "tool/result") {
              var msg = data.message || {};
              var callId = msg.source && msg.source.callId || msg.toolCallId || data.callId;
              if (callId && _skillCalls[callId]) {
                delete _skillCalls[callId];
                var loaded = findSkillBlock(msg.content, 0);
                if (loaded) {
                  _record(loaded, "model", ev);
                  changed = true;
                }
              }
            }
          }
          if (changed) _notify();
        }
        function _onWindowChange() {
          if (!_sessions || !_sessionId) return;
          try {
            var binding = _sessions.binding(_sessionId);
            if (!binding || !binding.eventSource) return;
            var win = binding.eventSource.getSnapshot();
            if (!win || !win.entries) return;
            if (win.change && win.change.kind === "replace") {
              _clearSkills();
            }
            _processEntries(win.entries);
          } catch (_) {
          }
        }
        function _unbind() {
          if (_bindingUnsub) {
            try {
              _bindingUnsub();
            } catch (_) {
            }
          }
          _bindingUnsub = null;
          if (_bindRetryTimer) {
            clearTimeout(_bindRetryTimer);
            _bindRetryTimer = null;
          }
        }
        function _bind(id) {
          try {
            var binding = _sessions.binding(id);
            if (!binding || !binding.eventSource) return false;
            var win = binding.eventSource.getSnapshot();
            if (win && win.entries) _processEntries(win.entries);
            _bindingUnsub = binding.eventSource.subscribe(_onWindowChange);
            return true;
          } catch (_) {
            return false;
          }
        }
        function _syncSession() {
          if (!_sessions) return;
          var id = _boundSessionId || _injectedSessionId || findMainViewSessionId(_sessions);
          if (id === _sessionId) return;
          _unbind();
          _bindRetryCount = 0;
          _sessionId = id;
          _notified = {};
          _clearSkills();
          if (id && !_bind(id)) _scheduleBindRetry(id);
        }
        function _bindInjected(id) {
          if (!id || id === _boundSessionId) return;
          _boundSessionId = id;
          if (!_sessions) {
            try {
              _sessions = _ctx && _ctx.get ? _ctx.get("sessions") : void 0;
            } catch (_) {
            }
          }
          if (!_sessions) return;
          _syncSession();
        }
        function _scheduleBindRetry(id) {
          if (_bindRetryTimer) return;
          _bindRetryTimer = setTimeout(function() {
            _bindRetryTimer = null;
            if (_sessionId !== id) return;
            if (_bind(id)) return;
            if (++_bindRetryCount < 15) _scheduleBindRetry(id);
          }, 800);
        }
        function _scheduleServiceRetry() {
          if (_retryTimer) return;
          _retryTimer = setTimeout(function() {
            _retryTimer = null;
            if (_sessions && _listUnsub) return;
            try {
              _sessions = _ctx && _ctx.get ? _ctx.get("sessions") : void 0;
            } catch (_) {
            }
            if (!_sessions) {
              if (++_retryCount < 30) _scheduleServiceRetry();
              return;
            }
            _attachList();
            _syncSession();
          }, 1e3);
        }
        function _attachList() {
          if (_listUnsub || !_sessions) return;
          try {
            if (_sessions.list && typeof _sessions.list.subscribe === "function") {
              _listUnsub = _sessions.list.subscribe(_syncSession);
            }
          } catch (_) {
          }
        }
        return {
          start: function(ctx) {
            _ctx = ctx;
            try {
              _sessions = ctx && ctx.get ? ctx.get("sessions") : void 0;
            } catch (_) {
            }
            if (!_sessions) {
              _scheduleServiceRetry();
              return;
            }
            _attachList();
            _syncSession();
          },
          stop: function() {
            _unbind();
            if (_listUnsub) {
              try {
                _listUnsub();
              } catch (_) {
              }
            }
            _listUnsub = null;
            if (_retryTimer) {
              clearTimeout(_retryTimer);
              _retryTimer = null;
            }
            _sessions = null;
            _sessionId = null;
            _boundSessionId = null;
            _ctx = null;
            _clearSkills();
            _listeners = [];
          },
          subscribe: function(fn) {
            if (typeof fn !== "function") return function() {
            };
            _listeners.push(fn);
            var alive = true;
            return function() {
              if (!alive) return;
              alive = false;
              var i = _listeners.indexOf(fn);
              if (i >= 0) _listeners.splice(i, 1);
            };
          },
          getSessionId: function() {
            return _sessionId;
          },
          /** Bind the tracker to a specific session id, fed from the rendered
           *  panel's slot-injected `props.sessionId` (the authoritative current
           *  session on hosts that expose no enumerable session list). */
          setSessionId: function(id) {
            _bindInjected(id);
          },
          getSkills: function() {
            var out = [];
            for (var i = 0; i < _order.length; i++) out.push(_skills[_order[i]]);
            return out;
          },
          /** Skills for `sessionId`. Anything that is not the tracked session
           *  gets an empty list — this is the isolation boundary. */
          getSkillsFor: function(sessionId) {
            if (!sessionId || sessionId !== _sessionId) return [];
            var out = [];
            for (var i = 0; i < _order.length; i++) out.push(_skills[_order[i]]);
            return out;
          },
          /** Names whose first-use notice has not been handed out yet, and whose
           *  first use is recent enough to be a live event rather than replayed
           *  history. Claiming is one-way: each name is returned at most once per
           *  tracked session, so the caller can report it to the alert registry
           *  without ever having to withdraw and re-raise it.
           *  @param nowMs - current wall clock, injectable for tests
           *  @returns skill names to announce, in first-use order */
          claimNewSkills: function(nowMs) {
            var now = typeof nowMs === "number" ? nowMs : Date.now();
            var claimed = [];
            for (var i = 0; i < _order.length; i++) {
              var name = _order[i];
              if (_notified[name]) continue;
              var rec = _skills[name];
              if (!rec) continue;
              if (now - rec.firstTime > SKILL_NOTICE_FRESH_MS) {
                _notified[name] = true;
                continue;
              }
              _notified[name] = true;
              claimed.push(name);
            }
            return claimed;
          }
        };
      }
      function createSessionContextProvider() {
        var timer = null;
        var callback = null;
        var tokenSource = null;
        var skillUnsub = null;
        function estimateContextRatio(tokenEstimate) {
          if (tokenEstimate && tokenEstimate.source === "precise") {
            var window2 = tokenEstimate.contextWindow;
            if (!(window2 > 0)) return null;
            var pressure = tokenEstimate.pressureTokens || 0;
            return {
              ratio: pressure / window2,
              msgCount: -1,
              // not meaningful for precise mode
              estTokens: pressure,
              source: "precise",
              model: tokenEstimate.model || null,
              contextWindow: window2,
              // Breakdown for detailed display
              inputTokens: tokenEstimate.inputTokens,
              outputTokens: tokenEstimate.outputTokens,
              cacheReadTokens: tokenEstimate.cacheReadTokens,
              cacheWriteTokens: tokenEstimate.cacheWriteTokens,
              reasoningTokens: tokenEstimate.reasoningTokens
            };
          }
          return null;
        }
        function poll() {
          if (!callback) return;
          var alerts = [];
          var tokenEstimate = tokenSource ? tokenSource.getTokenEstimate() : { source: "unavailable" };
          var windowConfirmed = !!(tokenEstimate && tokenEstimate.windowConfirmed);
          var est = windowConfirmed ? estimateContextRatio(tokenEstimate) : null;
          if (est) {
            var ratio = est.ratio;
            var tInfo = _alertPref("ctxThresholdInfo") / 100;
            var tWarn = _alertPref("ctxThresholdWarning") / 100;
            var tErr = _alertPref("ctxThresholdError") / 100;
            if (!(tInfo < tWarn && tWarn < tErr)) {
              tInfo = 0.7;
              tWarn = 0.85;
              tErr = 0.95;
            }
            var sourceLabel = est.source === "precise" ? (est.model || "?") + " \xB7 " + formatTokenK(est.estTokens) + "/" + formatTokenK(est.contextWindow) : "~" + formatTokenK(est.estTokens) + "/" + formatTokenK(est.contextWindow) + " (estimated)";
            if (ratio >= tErr) {
              alerts.push({
                id: "ctx-error",
                severity: "error",
                title: function() {
                  return t("alertContextError");
                },
                message: function() {
                  return t("alertContextError") + " (" + Math.round(ratio * 100) + "% \xB7 " + sourceLabel + ")";
                },
                icon: "\u{1F534}",
                timestamp: Date.now(),
                dismissible: true,
                // Plugin-registered dispose action (dsh-flash alert-detail panel):
                // jump straight into this monitor's config so the user can act
                // before the window runs out — inspect the source, loosen a
                // threshold, or remap the model window.
                actions: [{
                  id: "ctx-open-config",
                  label: function() {
                    return t("alertOpenMonitorConfig");
                  },
                  primary: true,
                  onClick: function() {
                    openMonitorConfig("context");
                  }
                }]
              });
            } else if (ratio >= tWarn) {
              alerts.push({
                id: "ctx-warning",
                severity: "warning",
                title: function() {
                  return t("alertContextWarning");
                },
                message: function() {
                  return t("alertContextWarning") + " (" + Math.round(ratio * 100) + "% \xB7 " + sourceLabel + ")";
                },
                icon: "\u{1F7E1}",
                timestamp: Date.now(),
                dismissible: true,
                actions: [{
                  id: "ctx-open-config",
                  label: function() {
                    return t("alertOpenMonitorConfig");
                  },
                  primary: false,
                  onClick: function() {
                    openMonitorConfig("context");
                  }
                }]
              });
            } else if (ratio >= tInfo) {
              alerts.push({
                id: "ctx-info",
                severity: "info",
                title: function() {
                  return t("alertContextInfo");
                },
                message: function() {
                  return t("alertContextInfo") + " (" + Math.round(ratio * 100) + "% \xB7 " + sourceLabel + ")";
                },
                icon: "\u{1F535}",
                timestamp: Date.now(),
                dismissible: true
              });
            }
          }
          var mm = tokenEstimate && tokenEstimate.windowMismatch;
          if (mm) {
            alerts.push({
              id: "ctx-window-mismatch",
              severity: "warning",
              title: function() {
                return t("alertWindowMismatch");
              },
              message: function() {
                return t("alertWindowMismatchDetail").replace("{model}", mm.model || "?").replace("{mapped}", formatTokenK(mm.mappingWindow)).replace("{actual}", formatTokenK(mm.requestWindow));
              },
              icon: "\u26A0\uFE0F",
              timestamp: mm.at,
              dismissible: true,
              // Two user-decided affordances:
              //   ctx-adopt-window — persist THIS model's request/context window
              //     into the llm-pi-ai profile config (global, persisted change),
              //     then clear the in-memory mismatch once the host accepts.
              //   ctx-ignore-window — silence this model's mismatch for the rest
              //     of the session (set starts empty, so the first alert still
              //     appears on a fresh session).
              actions: [{
                id: "ctx-adopt-window",
                label: function() {
                  return t("alertAdoptWindow");
                },
                primary: true,
                onClick: function() {
                  tokenSource.adoptWindow(_prefCtx).then(function() {
                    if (timer) {
                      clearTimeout(timer);
                      timer = null;
                    }
                    poll();
                  });
                }
              }, {
                id: "ctx-ignore-window",
                label: function() {
                  return t("alertIgnoreMismatch");
                },
                primary: false,
                onClick: function() {
                  tokenSource.ignoreMismatch();
                  if (timer) {
                    clearTimeout(timer);
                    timer = null;
                  }
                  poll();
                }
              }]
            });
          }
          var skillTracker = _activeSkillTracker;
          if (skillTracker) {
            var freshSkills = skillTracker.claimNewSkills(Date.now());
            for (var sj = 0; sj < freshSkills.length; sj++) {
              (function(name) {
                var sessionId = skillTracker.getSessionId ? skillTracker.getSessionId() : null;
                var rec = null;
                var all = skillTracker.getSkillsFor ? skillTracker.getSkillsFor(sessionId) : [];
                for (var si = 0; si < all.length; si++) {
                  if (all[si] && all[si].name === name) {
                    rec = all[si];
                    break;
                  }
                }
                trackSkillAlertDetail(sessionId, rec);
                alerts.push({
                  id: "ctx-skill-used-" + name,
                  severity: "info",
                  title: function() {
                    return t("alertSkillUsed");
                  },
                  message: function() {
                    return skillAlertDetailText(name);
                  },
                  icon: "\u{1F9E9}",
                  timestamp: Date.now(),
                  dismissible: true,
                  // The host renders `alert.actions` as clickable buttons in the
                  // alert's detail modal and settles each onClick through its
                  // generic action channel (accepts a plain { message, level,
                  // close } result, a status string, a bare success, or a promise
                  // that resolves to any of those). This is the wiring that makes
                  // "在侧栏打开" actually WORK in the detail page — the earlier
                  // inert SKILL.md path text was rejected for being non-clickable.
                  // onClick resolves the skill's SKILL.md path lazily from the
                  // same catalog lookup the detail text uses and opens it in the
                  // sidebar via the panel's existing openResource path. Returning
                  // undefined closes the modal on success; on failure it returns a
                  // status and keeps the modal open so the user can retry.
                  actions: [
                    {
                      id: "open-skill-sidebar-" + name,
                      label: function() {
                        return t("ctxSkillsOpen");
                      },
                      primary: true,
                      // Opt this single action into the host's history restore:
                      // the host serializes the button metadata + `payload` when
                      // the alert moves to history, and calls the provider's
                      // actionsForHistory(entry) hook when the entry is reopened.
                      // Only actions carrying persistInHistory survive into a
                      // history detail — no other action is persisted.
                      persistInHistory: true,
                      payload: { sessionId },
                      onClick: function(alert, actApi) {
                        var detail = _skillAlertDetail[name];
                        var sessionId2 = detail && detail.sessionId;
                        var path = detail && detail.path;
                        if (!sessionId2) {
                          return { message: t("ctxSkillsOpenFailed"), level: "error" };
                        }
                        if (!path || detail.status !== "ready") {
                          var pending = fetchSkillCatalog(_prefCtx, sessionId2);
                          if (pending && typeof pending.then === "function") {
                            return pending.then(function() {
                              var cur = _skillAlertDetail[name];
                              if (!cur || !cur.path) {
                                return { message: t("ctxSkillsOpenFailed"), level: "error" };
                              }
                              var opened2 = openSkillFileInSidebar(_prefCtx, cur.sessionId, cur.path);
                              return opened2 ? void 0 : { message: t("ctxSkillsOpenFailed"), level: "error" };
                            }, function() {
                              return { message: t("ctxSkillsOpenFailed"), level: "error" };
                            });
                          }
                          return { message: t("ctxSkillsOpenFailed"), level: "error" };
                        }
                        var opened = openSkillFileInSidebar(_prefCtx, sessionId2, path);
                        return opened ? void 0 : { message: t("ctxSkillsOpenFailed"), level: "error" };
                      }
                    }
                  ]
                });
              })(freshSkills[sj]);
            }
          }
          var exitedPending = _autoContinueExitedPending;
          if (exitedPending && exitedPending.sessionId === (tokenSource && tokenSource.getSessionId ? tokenSource.getSessionId() : null)) {
            _autoContinueExitedPending = null;
            var exitedAt = typeof exitedPending.at === "number" ? exitedPending.at : Date.now();
            alerts.push({
              id: "ctx-auto-continue-exited-" + exitedAt,
              severity: "info",
              title: function() {
                return t("alertAutoContinueExited");
              },
              message: function() {
                var reasonText = t(autoContinueExitedReasonKey(exitedPending.reason));
                var locate = autoContinueExitedLocate(exitedPending.sessionId, exitedPending.workspace, exitedPending.sessionName);
                var detail = exitedPending.detail ? " \xB7 " + exitedPending.detail : "";
                return locate ? reasonText + locate + detail : reasonText + detail;
              },
              icon: "\u{1F501}",
              timestamp: exitedAt,
              dismissible: true
            });
          }
          var armedPending = _autoContinueArmedPending;
          if (armedPending && armedPending.sessionId === (tokenSource && tokenSource.getSessionId ? tokenSource.getSessionId() : null)) {
            _autoContinueArmedPending = null;
            var armedAt = typeof armedPending.at === "number" ? armedPending.at : Date.now();
            var armedLoc = autoContinueExitedLocate(armedPending.sessionId, armedPending.workspace, armedPending.sessionName);
            alerts.push({
              id: "ctx-auto-continue-armed-" + armedAt,
              severity: "info",
              title: function() {
                return t("alertAutoContinueArmed");
              },
              message: function() {
                var inputText = t("autoContinueArmedInput").replace("{value}", String(armedPending.text));
                var budgetText = t("autoContinueArmedBudget").replace("{max}", String(armedPending.maxConsecutive));
                var tail = "";
                if (armedLoc) tail = " " + armedLoc;
                return inputText + budgetText + tail;
              },
              icon: "\u{1F501}",
              timestamp: armedAt,
              dismissible: true
            });
          }
          var verdictPending = _turnVerdictPending;
          if (verdictPending && verdictPending.sessionId === (tokenSource && tokenSource.getSessionId ? tokenSource.getSessionId() : null)) {
            _turnVerdictPending = null;
            var verdictAt = typeof verdictPending.at === "number" ? verdictPending.at : Date.now();
            var verdictLoc = autoContinueExitedLocate(
              verdictPending.sessionId,
              verdictPending.workspace,
              verdictPending.sessionName
            );
            alerts.push({
              id: "ctx-turn-verdict-" + verdictAt,
              severity: "info",
              title: function() {
                return t("turnVerdictTitle");
              },
              message: function() {
                var verdictText = t(verdictPending.verdictKey);
                var tail = "";
                var loc = verdictLoc;
                if (loc) tail = " " + loc;
                if (verdictPending.detail) {
                  return verdictText + t("turnVerdictDetail").replace("{value}", verdictPending.detail) + tail;
                }
                return verdictText + tail;
              },
              icon: "\u{1F535}",
              timestamp: verdictAt,
              dismissible: true
            });
          }
          try {
            callback(alerts);
          } catch (_) {
          }
          var pollBase = _alertPref("ctxPollBase");
          var pollMin = _alertPref("ctxPollMin");
          var nextInterval;
          if (est) {
            var r = Math.min(est.ratio, 1);
            nextInterval = Math.max(pollMin, Math.round(pollBase * Math.pow(1 - r, 2) + pollMin));
            if (tokenEstimate && tokenEstimate.source === "precise") {
              nextInterval = Math.max(pollMin, nextInterval * 2);
            }
          } else if (tokenEstimate && tokenEstimate.source === "precise") {
            nextInterval = pollMin;
          } else {
            nextInterval = pollBase;
          }
          timer = setTimeout(poll, nextInterval);
        }
        return {
          id: "dsh-flash-ctx-mon:context-alert",
          start: function(cb, ctx) {
            callback = cb;
            tokenSource = createSessionEventTokenSource();
            tokenSource.start(ctx);
            _activeTokenSource = tokenSource;
            if (_activeSkillTracker && typeof _activeSkillTracker.subscribe === "function") {
              skillUnsub = _activeSkillTracker.subscribe(function() {
                if (!callback) return;
                if (timer) {
                  clearTimeout(timer);
                  timer = null;
                }
                poll();
              });
            }
            poll();
          },
          stop: function() {
            callback = null;
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            if (skillUnsub) {
              try {
                skillUnsub();
              } catch (_) {
              }
              skillUnsub = null;
            }
            if (tokenSource) {
              tokenSource.stop();
              tokenSource = null;
            }
            _activeTokenSource = null;
          },
          // Host ask: the user reopened one of OUR history entries, whose live
          // onClick closure could not be serialized. Rebuild ONLY the action we
          // explicitly marked persistInHistory (the skill opener), using the
          // sessionId the host stored in `entry.payload` so it still resolves
          // even if the in-memory skill-detail cache was reset/evicted. Every
          // other alert action stays out of history.
          actionsForHistory: function(entry) {
            var id = entry && entry.id;
            if (!id || id.indexOf("ctx-skill-used-") !== 0) return void 0;
            var name = id.slice("ctx-skill-used-".length);
            if (!name) return void 0;
            var sessId = null;
            if (entry && Array.isArray(entry.historyActions)) {
              for (var hi = 0; hi < entry.historyActions.length; hi++) {
                var meta = entry.historyActions[hi];
                if (meta && meta.payload && meta.payload.sessionId) {
                  sessId = meta.payload.sessionId;
                  break;
                }
              }
            }
            return [
              {
                id: "open-skill-sidebar-" + name,
                label: function() {
                  return t("ctxSkillsOpen");
                },
                primary: true,
                onClick: function(alert, actApi) {
                  var detail = _skillAlertDetail[name];
                  var sessionId = sessId || detail && detail.sessionId;
                  if (!sessionId) {
                    return { message: t("ctxSkillsOpenFailed"), level: "error" };
                  }
                  var pending = fetchSkillCatalog(_prefCtx, sessionId);
                  if (pending && typeof pending.then === "function") {
                    return pending.then(function() {
                      var cur = _skillAlertDetail[name];
                      var p = cur && cur.path;
                      if (!p) {
                        return { message: t("ctxSkillsOpenFailed"), level: "error" };
                      }
                      var opened = openSkillFileInSidebar(_prefCtx, sessionId, p);
                      return opened ? void 0 : { message: t("ctxSkillsOpenFailed"), level: "error" };
                    }, function() {
                      return { message: t("ctxSkillsOpenFailed"), level: "error" };
                    });
                  }
                  return { message: t("ctxSkillsOpenFailed"), level: "error" };
                }
              }
            ];
          }
        };
      }
      class PanelErrorBoundary extends Component {
        constructor(props) {
          super(props);
          this.state = { hasError: false, error: null };
        }
        static getDerivedStateFromError(error) {
          return { hasError: true, error };
        }
        componentDidCatch(error, info) {
          console.error("[dsh-flash-ctx-mon] Panel render error (caught by boundary):", error, info);
        }
        render() {
          if (this.state.hasError) {
            return h(
              "div",
              {
                style: {
                  padding: "12px 16px",
                  color: "var(--dsw-alias-label-secondary, #8b949e)",
                  fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                  fontSize: "12px"
                }
              },
              h(
                "div",
                { style: { marginBottom: "6px", color: "var(--dsw-alias-label-warning, #d29922)" } },
                "\u26A0 ctx-mon render error"
              ),
              h("div", null, String(this.state.error && this.state.error.message || this.state.error || "Unknown error")),
              h("button", {
                style: {
                  marginTop: "8px",
                  padding: "2px 10px",
                  fontSize: "11px",
                  cursor: "pointer",
                  borderRadius: "4px",
                  border: "1px solid var(--dsw-alias-border-l2, #21262d)",
                  background: "var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.85))",
                  color: "var(--dsw-alias-label-primary, #c9d1d9)"
                },
                onClick: function() {
                  this.setState({ hasError: false, error: null });
                }.bind(this)
              }, "Retry")
            );
          }
          return this.props.children;
        }
      }
      var R = {
        xs: "var(--dsw-radius-xs, 4px)",
        sm: "var(--dsw-radius-sm, 8px)",
        md: "var(--dsw-radius-md, 12px)",
        lg: "var(--dsw-radius-lg, 16px)",
        xl: "var(--dsw-radius-xl, 20px)",
        panel: "var(--dsw-radius-panel, 28px)"
      };
      var E = {
        prominent: "var(--dsw-elevation-prominent, 0 0 0 0.5px var(--dsw-alias-border-l4, #0003), 0 3px 8px 0 rgba(0,0,0,.04), 0 0 20px 0 rgba(0,0,0,.05))"
      };
      var S = {
        // Parameter grid (used by MonitorConfigModal): two columns of
        // label-above-slider cells.
        paramGrid: {
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          columnGap: "16px",
          rowGap: "6px",
          alignItems: "start"
        },
        paramCell: {
          minWidth: 0,
          marginBottom: "6px"
        },
        paramLabel: {
          display: "flex",
          alignItems: "center",
          gap: "6px",
          fontSize: "12px",
          lineHeight: "18px",
          color: "var(--dsw-alias-label-primary, #c9d1d9)"
        },
        paramHint: {
          fontSize: "11px",
          lineHeight: "15px",
          opacity: 0.4,
          marginBottom: "2px"
        },
        switchIcon: {
          display: "inline-flex",
          verticalAlign: "-2px",
          marginRight: "2px"
        },
        sliderRow: {
          display: "flex",
          alignItems: "center",
          gap: "8px",
          minWidth: 0,
          marginTop: "2px"
        },
        slider: {
          flex: 1,
          minWidth: 0
        },
        value: {
          fontSize: "11px",
          color: "var(--dsw-alias-label-secondary, #8b949e)",
          minWidth: "42px",
          textAlign: "right"
        },
        autoContinueTextInput: {
          width: "100%",
          boxSizing: "border-box",
          padding: "4px 8px",
          borderRadius: R.sm,
          border: "0.5px solid var(--dsw-alias-border-l2, #0003)",
          background: "var(--dsw-alias-bg-layer-1, #f5f5f5)",
          color: "var(--dsw-alias-label-primary, #c9d1d9)",
          fontSize: "12px",
          lineHeight: "20px",
          marginTop: "2px"
        },
        // Armed-session inventory (settings panel, below the auto-continue params).
        armedListTitle: {
          fontSize: "11px",
          color: "var(--dsw-alias-label-secondary, #8b949e)",
          marginTop: "4px",
          opacity: 0.8
        },
        armedListRow: {
          display: "flex",
          alignItems: "center",
          gap: "6px",
          padding: "4px 0",
          borderTop: "0.5px solid var(--dsw-alias-border-l1, #0002)",
          minWidth: 0
        },
        armedListName: {
          flex: 1,
          minWidth: 0,
          fontSize: "12px",
          color: "var(--dsw-alias-label-primary, #c9d1d9)",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap"
        },
        // Same geometry as `armedListName`, plus link affordance. The row keeps
        // the anchor as its flex child so long titles still ellipsize.
        armedListLink: {
          flex: 1,
          minWidth: 0,
          fontSize: "12px",
          color: "var(--dsw-alias-brand-primary, #58a6ff)",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          cursor: "pointer",
          textDecoration: "none"
        },
        // Monitor config modal
        monitorModalMask: {
          position: "fixed",
          inset: 0,
          zIndex: 2200,
          background: "var(--dsw-alias-bg-mask-1, #0000003d)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center"
        },
        monitorModal: {
          background: "var(--dsw-alias-bg-layer-2, #fff)",
          border: 0,
          borderRadius: R.panel,
          width: "90vw",
          maxWidth: "680px",
          maxHeight: "80vh",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: E.prominent
        },
        monitorModalHead: {
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "10px 14px",
          borderBottom: "0.5px solid var(--dsw-alias-border-l2, #0003)"
        },
        monitorModalTitle: {
          fontWeight: 500,
          fontSize: "16px",
          lineHeight: "24px",
          color: "var(--dsw-alias-label-primary, #000)"
        },
        monitorModalClose: {
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: "28px",
          height: "28px",
          border: 0,
          borderRadius: R.sm,
          background: "transparent",
          color: "var(--dsw-alias-label-secondary, #61666b)",
          cursor: "pointer",
          fontSize: "14px",
          padding: 0
        },
        monitorModalBody: {
          flex: 1,
          overflowY: "auto",
          padding: "10px 14px",
          scrollbarWidth: "thin",
          scrollbarColor: "var(--dsw-alias-scrollbar-bg-l1, #ccc) var(--dsw-alias-bg-layer-2, transparent)"
        },
        monitorModalDivider: {
          marginTop: "12px",
          paddingTop: "10px",
          borderTop: "0.5px solid var(--dsw-alias-border-l2, #0003)"
        },
        monitorModalSectionTitle: {
          display: "block",
          fontWeight: 500,
          fontSize: "14px",
          lineHeight: "22px",
          marginBottom: "8px",
          color: "var(--dsw-alias-label-secondary, #61666b)"
        },
        // Alert preview
        alertPreviewToggle: {
          background: "none",
          border: 0,
          padding: 0,
          cursor: "pointer",
          color: "var(--dsw-alias-label-secondary, #8b949e)",
          fontSize: "12px"
        },
        // Fold toggles for the config-params and auto-continue sections — same
        // style as the alert-preview toggle, one pattern for every collapsible
        // section in the panel. Each sits directly under its own divider, so it
        // deliberately carries no extra top margin.
        sectionFoldToggle: {
          background: "none",
          border: 0,
          padding: 0,
          cursor: "pointer",
          color: "var(--dsw-alias-label-secondary, #8b949e)",
          fontSize: "12px"
        },
        // The leading skills title, emphasized with the primary label color.
        skillsSectionTitle: {
          display: "block",
          fontWeight: 500,
          fontSize: "14px",
          lineHeight: "22px",
          marginBottom: "8px",
          color: "var(--dsw-alias-label-primary, #c9d1d9)"
        },
        // Card behind the skills table when the section leads the panel: the
        // standard card plus a brand-colored rail, so the reason the panel was
        // opened is unmistakable at a glance.
        skillsLeadCard: {
          padding: "8px 12px",
          background: "var(--dsw-alias-bg-layer-1, #f5f5f5)",
          borderRadius: R.md,
          borderLeft: "2px solid var(--dsw-alias-brand-primary, #58a6ff)"
        },
        alertPreviewCard: {
          padding: "8px 12px",
          background: "var(--dsw-alias-bg-layer-1, #f5f5f5)",
          borderRadius: R.md,
          fontSize: "12px",
          lineHeight: "1.5"
        },
        alertPreviewGroup: {
          marginBottom: "8px"
        },
        alertPreviewRow: {
          display: "flex",
          alignItems: "center",
          gap: "6px",
          marginBottom: "2px"
        },
        alertPreviewIcon: {
          flex: "none",
          fontSize: "11px"
        },
        alertPreviewMsg: {
          flex: 1,
          color: "var(--dsw-alias-label-secondary, #8b949e)"
        },
        alertPreviewCond: {
          color: "var(--dsw-alias-label-secondary, #8b949e)",
          fontSize: "11px",
          opacity: 0.6
        },
        // Context live data
        memColumnCard: {
          padding: "8px 12px",
          background: "var(--dsw-alias-bg-layer-1, #f5f5f5)",
          borderRadius: R.md
        },
        memSubSectionLabel: {
          display: "block",
          fontWeight: 600,
          fontSize: "11px",
          marginBottom: "6px",
          color: "var(--dsw-alias-label-secondary, #8b949e)"
        },
        tabPageChevron: {
          display: "inline-block",
          fontSize: "8px",
          transition: "transform 0.15s ease",
          transform: "rotate(0deg)"
        },
        tabPageChevronOpen: {
          display: "inline-block",
          fontSize: "8px",
          transition: "transform 0.15s ease",
          transform: "rotate(90deg)"
        },
        // Skills used in this session — header chip (session-scoped slot)
        skillChip: {
          display: "inline-flex",
          alignItems: "center",
          gap: "4px",
          maxWidth: "240px",
          height: "24px",
          padding: "0 8px",
          border: "0.5px solid var(--dsw-alias-border-l2, #0003)",
          borderRadius: "999px",
          background: "transparent",
          color: "var(--dsw-alias-label-secondary, #61666b)",
          fontSize: "12px",
          lineHeight: "22px",
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
          cursor: "pointer"
        },
        skillChipIcon: {
          flex: "none",
          fontSize: "11px"
        },
        // Composer send-button indicator (§8b) — compact pill that sits right
        // before the submit action (conversation.input.right). Colors mirror the
        // resident flash-icon glow: green armed / orange scheduled / red paused.
        sendAutoContinueInd: {
          display: "inline-flex",
          alignItems: "center",
          gap: "5px",
          height: "22px",
          padding: "0 8px",
          marginRight: "6px",
          border: "0.5px solid var(--dsw-alias-border-l2, #0003)",
          borderRadius: "999px",
          background: "var(--dsw-color-panel-bg, rgba(255,255,255,.05))",
          color: "var(--dsw-alias-label-secondary, #61666b)",
          fontSize: "11px",
          lineHeight: "20px",
          whiteSpace: "nowrap",
          cursor: "default",
          userSelect: "none"
        },
        sendAutoContinueDot: {
          flex: "none",
          width: "8px",
          height: "8px",
          borderRadius: "999px"
        },
        // Armed-session popover opened from the composer chip. Same surface
        // tokens as the monitor modal, but anchored above the chip and sized to
        // an inventory list rather than a config form. Rendered into a fixed
        // body-level host (see `openArmedSessionsPopover`), so `position: fixed`
        // never fights the composer's own clipping.
        armedPopPanel: {
          position: "fixed",
          minWidth: "248px",
          maxWidth: "380px",
          maxHeight: "340px",
          overflowY: "auto",
          padding: "8px 10px 10px",
          border: "0.5px solid var(--dsw-alias-border-l2, #0003)",
          borderRadius: R.panel,
          background: "var(--dsw-alias-bg-layer-2, #fff)",
          boxShadow: E.prominent,
          color: "var(--dsw-alias-label-primary, #000)",
          fontSize: "12px",
          textAlign: "left",
          pointerEvents: "auto",
          scrollbarWidth: "thin"
        },
        armedPopHead: {
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px"
        },
        armedPopTitle: {
          fontWeight: 500,
          fontSize: "12px",
          color: "var(--dsw-alias-label-primary, #000)"
        },
        armedPopClose: {
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: "20px",
          height: "20px",
          border: 0,
          borderRadius: R.sm,
          background: "transparent",
          color: "var(--dsw-alias-label-secondary, #61666b)",
          cursor: "pointer",
          fontSize: "11px",
          padding: 0
        },
        armedPopFooter: {
          marginTop: "6px",
          display: "flex",
          justifyContent: "flex-end"
        },
        // Skills used in this session — detail rows in the config modal
        skillRow: {
          display: "flex",
          flexDirection: "column",
          gap: "2px",
          padding: "6px 0",
          borderTop: "0.5px solid var(--dsw-alias-border-l1, #0002)"
        },
        skillRowHead: {
          display: "flex",
          alignItems: "center",
          gap: "6px",
          fontSize: "12px"
        },
        skillName: {
          fontFamily: "var(--dsw-font-markdown-code-block-small, ui-monospace, monospace)",
          color: "var(--dsw-alias-label-primary, #c9d1d9)",
          fontWeight: 500
        },
        skillBadge: {
          flex: "none",
          padding: "0 6px",
          borderRadius: "999px",
          background: "var(--dsw-alias-bg-layer-2, #00000010)",
          color: "var(--dsw-alias-label-secondary, #8b949e)",
          fontSize: "10px",
          lineHeight: "16px"
        },
        skillMeta: {
          color: "var(--dsw-alias-label-secondary, #8b949e)",
          fontSize: "11px"
        },
        skillDesc: {
          color: "var(--dsw-alias-label-secondary, #8b949e)",
          fontSize: "11px",
          lineHeight: "1.5"
        },
        skillPathRow: {
          display: "flex",
          alignItems: "center",
          gap: "6px",
          minWidth: 0
        },
        skillPath: {
          flex: 1,
          minWidth: 0,
          fontFamily: "var(--dsw-font-markdown-code-block-small, ui-monospace, monospace)",
          fontSize: "10px",
          color: "var(--dsw-alias-label-secondary, #8b949e)",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          direction: "rtl",
          textAlign: "left"
        },
        skillOpenBtn: {
          flex: "none",
          padding: "1px 8px",
          border: "0.5px solid var(--dsw-alias-border-l2, #0003)",
          borderRadius: R.xs,
          background: "transparent",
          color: "var(--dsw-alias-label-secondary, #8b949e)",
          fontSize: "10px",
          cursor: "pointer"
        }
      };
      var MONITOR_SLIDER_FIELDS = {
        context: [
          { key: "ctxApproxWindow", labelKey: "ctxApproxWindow", hintKey: "ctxApproxWindowHint", min: 32768, max: 1048576, step: 32768, format: function(v) {
            return formatTokenK(v);
          } },
          { key: "ctxThresholdInfo", labelKey: "ctxThresholdInfo", tooltipKey: "ctxThresholdInfoTip", min: 30, max: 80, step: 1, format: function(v) {
            return v + "%";
          } },
          { key: "ctxThresholdWarning", labelKey: "ctxThresholdWarning", tooltipKey: "ctxThresholdWarningTip", min: 50, max: 92, step: 1, format: function(v) {
            return v + "%";
          } },
          { key: "ctxThresholdError", labelKey: "ctxThresholdError", tooltipKey: "ctxThresholdErrorTip", min: 70, max: 98, step: 1, format: function(v) {
            return v + "%";
          } },
          { key: "ctxPollBase", labelKey: "ctxPollBase", tooltipKey: "ctxPollBaseTip", min: 5e3, max: 6e4, step: 1e3, format: _fmtSeconds },
          { key: "ctxPollMin", labelKey: "ctxPollMin", tooltipKey: "ctxPollMinTip", min: 1e3, max: 1e4, step: 500, format: _fmtSeconds }
        ]
      };
      function _fmtSeconds(v) {
        return (Number(v) || 0) / 1e3 + "s";
      }
      function _fmtCount(v) {
        return String(v);
      }
      var AUTO_CONTINUE_SLIDER_FIELDS = [
        { key: "autoContinueGraceMs", labelKey: "autoContinueGraceMs", tooltipKey: "autoContinueGraceMsTip", min: 1e3, max: 3e4, step: 500, format: _fmtSeconds },
        { key: "autoContinueCooldownMs", labelKey: "autoContinueCooldownMs", tooltipKey: "autoContinueCooldownMsTip", min: 5e3, max: 12e4, step: 5e3, format: _fmtSeconds },
        { key: "autoContinueMaxConsecutive", labelKey: "autoContinueMaxConsecutive", tooltipKey: "autoContinueMaxConsecutiveTip", min: 1, max: 12, step: 1, format: _fmtCount },
        { key: "autoContinueMaxBackoffMs", labelKey: "autoContinueMaxBackoffMs", tooltipKey: "autoContinueMaxBackoffMsTip", min: 1e4, max: 9e5, step: 1e4, format: _fmtSeconds },
        { key: "autoContinueEchoWindowMs", labelKey: "autoContinueEchoWindowMs", tooltipKey: "autoContinueEchoWindowMsTip", min: 5e3, max: 12e4, step: 1e3, format: _fmtSeconds }
      ];
      var MONITOR_TITLE_KEY = {
        context: "alertCtxCluster"
      };
      var _monitorConfigRoot = null;
      var _monitorConfigHost = null;
      function closeMonitorConfig() {
        if (_monitorConfigRoot) {
          try {
            _monitorConfigRoot.unmount();
          } catch (_) {
          }
          _monitorConfigRoot = null;
        }
        if (_monitorConfigHost) {
          try {
            _monitorConfigHost.remove();
          } catch (_) {
          }
          _monitorConfigHost = null;
        }
      }
      function openMonitorConfig(monitor) {
        if (!ReactDOMClient || !ReactDOMClient.createRoot) return;
        closeMonitorConfig();
        var host = document.createElement("div");
        host.style.cssText = "position:fixed;inset:0;z-index:2200;";
        document.body.appendChild(host);
        _monitorConfigHost = host;
        try {
          _monitorConfigRoot = ReactDOMClient.createRoot(host);
          _monitorConfigRoot.render(h(MonitorConfigModal, {
            monitor,
            onClose: closeMonitorConfig
          }));
        } catch (e) {
          console.error("[dsh-flash-ctx-mon] failed to open monitor config:", e);
          closeMonitorConfig();
        }
      }
      function MonitorConfigModal(props) {
        var monitor = props.monitor;
        var onClose = props.onClose;
        var fields = MONITOR_SLIDER_FIELDS[monitor] || [];
        var _tick = useState(0);
        var tick = _tick[0], setTick = _tick[1];
        var _paramsFolded = useState(true);
        var paramsFolded = _paramsFolded[0], setParamsFolded = _paramsFolded[1];
        var _autoFolded = useState(true);
        var autoFolded = _autoFolded[0], setAutoFolded = _autoFolded[1];
        useEffect(function() {
          function onKey(e) {
            if (e.key === "Escape") onClose();
          }
          document.addEventListener("keydown", onKey);
          return function() {
            document.removeEventListener("keydown", onKey);
          };
        }, [onClose]);
        useEffect(function() {
          var iv = setInterval(function() {
            setTick(function(v) {
              return v + 1;
            });
          }, 1e3);
          return function() {
            clearInterval(iv);
          };
        }, []);
        function renderSliderField(f) {
          var val = Number(_alertPref(f.key)) || 0;
          var hintEl = f.hintKey ? h("div", { style: S.paramHint }, t(f.hintKey)) : null;
          return h(
            "div",
            { key: f.key, style: S.paramCell },
            h(
              "div",
              { style: S.paramLabel },
              h("span", { style: S.switchIcon }, "\u2699"),
              h("span", null, t(f.labelKey))
            ),
            hintEl,
            h(
              "div",
              { style: S.sliderRow },
              h("input", {
                type: "range",
                min: f.min,
                max: f.max,
                step: f.step,
                value: val,
                style: S.slider,
                onChange: function(e) {
                  var next = Number(e.target.value);
                  _writeAlertPref(_prefCtx, f.key, next, function(patch, rollback) {
                    rollback();
                  });
                  setTick(function(v) {
                    return v + 1;
                  });
                }
              }),
              h("span", { style: S.value }, f.format(val))
            )
          );
        }
        var fieldEls = h(
          "div",
          { key: "ctx-params-section" },
          // The skills section leads the body for the context monitor, so the
          // rule belongs on top of this section; without it this is the first
          // child and the rule would double the header border.
          monitor === "context" ? h("div", { style: S.monitorModalDivider }) : null,
          h(
            "button",
            {
              type: "button",
              style: S.sectionFoldToggle,
              onClick: function() {
                setParamsFolded(function(v) {
                  return !v;
                });
              }
            },
            (paramsFolded ? "\u25B8 " : "\u25BE ") + t("ctxParamsSection")
          ),
          !paramsFolded ? h("div", { style: Object.assign({}, S.paramGrid, { marginTop: "10px" }) }, fields.map(renderSliderField)) : null
        );
        var continueText = _alertStr("autoContinueText");
        var armedSrc = _activeTokenSource;
        var armedSessions = [];
        if (armedSrc && typeof armedSrc.listArmedSessions === "function") {
          try {
            armedSessions = armedSrc.listArmedSessions() || [];
          } catch (_) {
            armedSessions = [];
          }
        }
        var armedMissing = armedSessions.filter(function(item) {
          return item.missing;
        });
        var armedListEl = h(
          "div",
          { key: "ctx-auto-armed-list" },
          h("div", { style: S.armedListTitle }, t("autoContinueArmedListTitle")),
          h("div", { style: S.paramHint }, t("autoContinueArmedListHint")),
          armedMissing.length ? h("button", {
            type: "button",
            style: S.skillOpenBtn,
            title: t("autoContinueArmedListPurge"),
            onClick: function() {
              _purgeMissingArmedSessions();
              setTick(function(v) {
                return v + 1;
              });
            }
          }, t("autoContinueArmedListPurge")) : null,
          armedSessions.length ? _renderArmedSessionRows(armedSessions, {
            onMutate: function() {
              setTick(function(v) {
                return v + 1;
              });
            }
          }) : h("div", { style: S.paramHint }, t("autoContinueArmedListEmpty"))
        );
        var autoContinueEl = h(
          "div",
          { key: "ctx-auto-continue-section" },
          h("div", { style: S.monitorModalDivider }),
          h(
            "button",
            {
              type: "button",
              style: S.sectionFoldToggle,
              onClick: function() {
                setAutoFolded(function(v) {
                  return !v;
                });
              }
            },
            (autoFolded ? "\u25B8 " : "\u25BE ") + t("ctxAutoContinueSection")
          ),
          !autoFolded ? h(
            "div",
            { key: "ctx-auto-continue-body" },
            h(
              "div",
              { style: Object.assign({}, S.paramGrid, { marginTop: "10px" }) },
              // Indicator surfaces — two independent toggles (glow ring on the
              // resident flash icon vs. the composer send chip). Turning the
              // ring off clears anything already stamped on <html> / the
              // trigger; live-read so toggling applies immediately.
              h(
                "label",
                {
                  key: "autoContinueIndicatorRing",
                  style: Object.assign({}, S.paramCell, { cursor: "pointer" })
                },
                h(
                  "div",
                  { style: S.paramLabel },
                  h("span", { style: S.switchIcon }, "\u25C9"),
                  h("span", null, t("autoContinueIndicatorRing"))
                ),
                h("div", { style: S.paramHint }, t("autoContinueIndicatorRingTip")),
                h("input", {
                  type: "checkbox",
                  checked: _alertBool("autoContinueIndicatorRing"),
                  style: { marginTop: "6px" },
                  onChange: function(e) {
                    _writeAlertPref(_prefCtx, "autoContinueIndicatorRing", e.target.checked, function(patch, rollback) {
                      rollback();
                    });
                    setTick(function(v) {
                      return v + 1;
                    });
                    try {
                      _syncTriggerRepaint();
                    } catch (_) {
                    }
                  }
                })
              ),
              h(
                "label",
                {
                  key: "autoContinueIndicatorSend",
                  style: Object.assign({}, S.paramCell, { cursor: "pointer" })
                },
                h(
                  "div",
                  { style: S.paramLabel },
                  h("span", { style: S.switchIcon }, "\u25C9"),
                  h("span", null, t("autoContinueIndicatorSend"))
                ),
                h("div", { style: S.paramHint }, t("autoContinueIndicatorSendTip")),
                h("input", {
                  type: "checkbox",
                  checked: _alertBool("autoContinueIndicatorSend"),
                  style: { marginTop: "6px" },
                  onChange: function(e) {
                    _writeAlertPref(_prefCtx, "autoContinueIndicatorSend", e.target.checked, function(patch, rollback) {
                      rollback();
                    });
                    setTick(function(v) {
                      return v + 1;
                    });
                    try {
                      _emitAutoContinueView(_autoContinueViewLatest);
                    } catch (_) {
                    }
                  }
                })
              ),
              AUTO_CONTINUE_SLIDER_FIELDS.map(renderSliderField),
              h(
                "div",
                { key: "autoContinueText", style: S.paramCell },
                h(
                  "div",
                  { style: S.paramLabel },
                  h("span", { style: S.switchIcon }, "\u270E"),
                  h("span", null, t("autoContinueText"))
                ),
                h("input", {
                  type: "text",
                  style: S.autoContinueTextInput,
                  value: continueText,
                  placeholder: _CTX_ALERT_DEFAULTS.autoContinueText,
                  onChange: function(e) {
                    _writeAlertPref(_prefCtx, "autoContinueText", e.target.value, function(patch, rollback) {
                      rollback();
                    });
                    setTick(function(v) {
                      return v + 1;
                    });
                  }
                })
              )
            ),
            armedListEl
          ) : null
        );
        var _showPreview = useState(false);
        var showPreview = _showPreview[0], setShowPreview = _showPreview[1];
        var alertPreviewEl = null;
        if (monitor === "context") {
          var alertRows = [];
          var _cI = _alertPref("ctxThresholdInfo");
          var _cW = _alertPref("ctxThresholdWarning");
          var _cE = _alertPref("ctxThresholdError");
          if (!(_cI < _cW && _cW < _cE)) {
            _cI = 70;
            _cW = 85;
            _cE = 95;
          }
          alertRows.push(
            h(
              "div",
              { key: "ctx", style: S.alertPreviewGroup },
              h(
                "div",
                { style: S.alertPreviewRow },
                h("span", { style: S.alertPreviewIcon }, "\u{1F535}"),
                h("span", { style: S.alertPreviewMsg }, t("alertContextInfo")),
                h("span", { style: S.alertPreviewCond }, "\u2265 " + _cI + "%")
              ),
              h(
                "div",
                { style: S.alertPreviewRow },
                h("span", { style: S.alertPreviewIcon }, "\u{1F7E1}"),
                h("span", { style: S.alertPreviewMsg }, t("alertContextWarning")),
                h("span", { style: S.alertPreviewCond }, "\u2265 " + _cW + "%")
              ),
              h(
                "div",
                { style: S.alertPreviewRow },
                h("span", { style: S.alertPreviewIcon }, "\u{1F534}"),
                h("span", { style: S.alertPreviewMsg }, t("alertContextError")),
                h("span", { style: S.alertPreviewCond }, "\u2265 " + _cE + "%")
              )
            )
          );
          alertPreviewEl = h(
            "div",
            { key: "alert-preview" },
            h("div", { style: S.monitorModalDivider }),
            h(
              "button",
              {
                type: "button",
                style: S.alertPreviewToggle,
                onClick: function() {
                  setShowPreview(function(v) {
                    return !v;
                  });
                }
              },
              (showPreview ? "\u25BE " : "\u25B8 ") + t("alertPreviewToggle")
            ),
            showPreview ? h(
              "div",
              { style: Object.assign({}, S.alertPreviewCard, { marginTop: "6px" }) },
              alertRows
            ) : null
          );
        }
        var skillSectionEl = null;
        if (monitor === "context") {
          skillSectionEl = h(SessionSkillsSection, { key: "ctx-skills-section", lead: true });
        }
        return h(
          "div",
          {
            style: S.monitorModalMask,
            onMouseDown: function(e) {
              if (e.target === e.currentTarget) onClose();
            }
          },
          h(
            "div",
            { style: S.monitorModal },
            // Header
            h(
              "div",
              { style: S.monitorModalHead },
              h(
                "span",
                { style: S.monitorModalTitle },
                t(MONITOR_TITLE_KEY[monitor] || "alertCtxCluster") + " \u2014 " + t("monitorConfig")
              ),
              h("button", {
                type: "button",
                "data-dock-flash-focus": "",
                style: S.monitorModalClose,
                onClick: onClose
              }, "\u2715")
            ),
            // Body: session skills first (the reason this panel is usually
            // opened), then the folded reference sections below it.
            h(
              "div",
              { style: S.monitorModalBody },
              skillSectionEl,
              fieldEls,
              autoContinueEl,
              alertPreviewEl
            )
          )
        );
      }
      var _skillCatalogCache = {};
      var _skillAlertDetail = {};
      function skillAlertDetailText(name) {
        var lines = [];
        var entry = _skillAlertDetail[name];
        lines.push(name);
        if (!entry) return lines.join("\n");
        var via = [];
        if (entry.viaModel > 0) via.push(t("ctxSkillsViaModel") + (entry.viaModel > 1 ? " \xD7" + entry.viaModel : ""));
        if (entry.viaUser > 0) via.push(t("ctxSkillsViaUser") + (entry.viaUser > 1 ? " \xD7" + entry.viaUser : ""));
        if (via.length) lines.push(t("ctxSkillsViaLabel") + " " + via.join(" / "));
        if (entry.status === "ready") {
          if (entry.description) lines.push(t("ctxSkillsDesc") + entry.description);
          else lines.push(t("ctxSkillsNoDesc"));
          if (entry.path) lines.push(t("ctxSkillsPath") + entry.path);
        } else if (entry.status === "loading") {
          lines.push(t("ctxSkillsLoading"));
        } else if (entry.status === "failed") {
          lines.push(t("ctxSkillsFailed") + (entry.error ? " \xB7 " + entry.error : ""));
        }
        return lines.join("\n");
      }
      function trackSkillAlertDetail(sessionId, rec) {
        if (!sessionId || !rec || typeof rec.name !== "string") return;
        _skillAlertDetail[rec.name] = {
          sessionId,
          count: rec.count,
          viaModel: rec.viaModel,
          viaUser: rec.viaUser,
          firstTime: rec.firstTime,
          lastTime: rec.lastTime,
          description: null,
          path: null,
          error: null,
          status: "loading"
        };
        var name = rec.name;
        fetchSkillCatalog(_prefCtx, sessionId).then(function(outcome) {
          var cur = _skillAlertDetail[name];
          if (!cur || cur.sessionId !== sessionId) return;
          var list = outcome && outcome.skills;
          if (!list) {
            cur.status = "failed";
            cur.error = outcome && outcome.error || "unknown";
            return;
          }
          var match = null;
          for (var i = 0; i < list.length; i++) {
            var it = list[i];
            if (it && it.name === name) {
              match = it;
              break;
            }
          }
          cur.status = "ready";
          cur.description = match && typeof match.description === "string" ? match.description.trim() : "";
          cur.path = match && typeof match.path === "string" ? match.path : "";
        }, function(e) {
          var cur = _skillAlertDetail[name];
          if (!cur || cur.sessionId !== sessionId) return;
          cur.status = "failed";
          cur.error = e && e.message || String(e);
        });
      }
      function encodeSkillPathSegment(segment) {
        return encodeURIComponent(segment).replace(/%3A/gi, ":");
      }
      function fileAddressForSession(sessionId, cwd, path) {
        var normalized = String(path).replace(/\\/g, "/");
        var root = typeof cwd === "string" && cwd ? cwd.replace(/\\/g, "/").replace(/\/+$/, "") : "";
        var relative = normalized;
        if (root && normalized.indexOf(root + "/") === 0) relative = normalized.slice(root.length + 1);
        var encoded = relative.split("/").map(encodeSkillPathSegment).join("/");
        return "dsh-resource://file/session/" + encodeSkillPathSegment(sessionId) + "/" + encoded;
      }
      function fetchSkillCatalog(ctx, sessionId) {
        if (!ctx || !sessionId) return Promise.resolve({ error: "no-session" });
        var cached = _skillCatalogCache[sessionId];
        if (cached) return cached.promise;
        var cachedIds = Object.keys(_skillCatalogCache);
        if (cachedIds.length >= 8) delete _skillCatalogCache[cachedIds[0]];
        var entry = { skills: null, error: null };
        _skillCatalogCache[sessionId] = entry;
        function fail(reason) {
          delete _skillCatalogCache[sessionId];
          entry.error = reason;
          try {
            console.warn("[dsh-flash-ctx-mon] skill catalog unavailable: " + reason);
          } catch (_) {
          }
          return { error: reason };
        }
        entry.promise = (function() {
          var remote = resolveRemoteNamespace(ctx, "skills");
          if (!remote || typeof remote.list !== "function") return Promise.resolve(fail("no remote.skills namespace"));
          var sessions = null;
          try {
            sessions = ctx.get("sessions");
          } catch (_) {
          }
          if (!sessions || typeof sessions.using !== "function" || typeof sessions.binding !== "function") {
            return Promise.resolve(fail("no sessions service"));
          }
          try {
            if (sessions.binding(sessionId) === void 0) return Promise.resolve(fail("session not retained"));
          } catch (_) {
            return Promise.resolve(fail("session lookup threw"));
          }
          var signal;
          try {
            signal = new AbortController().signal;
          } catch (_) {
            signal = void 0;
          }
          return Promise.resolve().then(function() {
            return sessions.using(sessionId, { source: "skillCatalog", signal }, function(reference) {
              var state = reference.binding.session.getSnapshot();
              if (state.openState !== "open") {
                return { error: "session " + state.openState + (state.openError ? ": " + state.openError : "") };
              }
              return Promise.resolve(remote.list({ sessionId }, signal)).then(function(result) {
                if (result && result.ok && result.value && Array.isArray(result.value.skills)) {
                  return { skills: result.value.skills };
                }
                var err = result && result.error || {};
                return { error: "rpc " + (err.code || "failed") + (err.message ? ": " + err.message : "") };
              });
            });
          }).then(function(outcome) {
            if (!outcome || outcome.error) return fail(outcome && outcome.error || "unknown");
            entry.skills = outcome.skills;
            return outcome;
          }, function(e) {
            return fail("threw: " + (e && e.message || String(e)));
          });
        })();
        return entry.promise;
      }
      function openSkillFileInSidebar(ctx, sessionId, path) {
        if (!ctx || !sessionId || !path) return false;
        var sidebar = null;
        try {
          sidebar = ctx.get("sidebarRight");
        } catch (_) {
        }
        if (!sidebar || typeof sidebar.openResource !== "function") return false;
        var cwd = "";
        try {
          var sessions = ctx.get("sessions");
          var row = sessions.list.getSnapshot().byId[sessionId];
          if (row && typeof row.cwd === "string") cwd = row.cwd;
        } catch (_) {
        }
        try {
          sidebar.openResource(fileAddressForSession(sessionId, cwd, path));
          return true;
        } catch (e) {
          console.warn("[dsh-flash-ctx-mon] failed to open skill file in sidebar:", e);
          return false;
        }
      }
      function skillChipSummary(skills) {
        var names = [];
        for (var i = 0; i < skills.length; i++) names.push(skills[i].name);
        return {
          names,
          label: skills.length === 1 ? names[0] : names[0] + " +" + (skills.length - 1)
        };
      }
      var TABS_STRIP_SELECTOR = "[data-conversation-tabs]";
      var CHIP_HOST_ATTR = "data-dsh-flash-ctx-mon-chip";
      var SKILLS_TAB_CHIP_STYLE = Object.assign({}, S.skillChip, {
        // Directly after the last view tab, inside the strip's own 36px gap plus a
        // little more: enough distance to read as a status pill rather than one
        // more tab, and it stays next to the tabs instead of drifting to the far
        // right edge where it goes unnoticed.
        alignSelf: "center",
        maxWidth: "208px",
        flex: "none",
        marginLeft: "12px"
      });
      function findSessionStrip(anchor) {
        var node = anchor.parentElement;
        while (node && node !== document.body) {
          var strips = node.querySelectorAll(TABS_STRIP_SELECTOR);
          if (strips.length === 1) return strips[0];
          if (strips.length > 1) return null;
          node = node.parentElement;
        }
        return null;
      }
      var _skillsChipHosts = {};
      function disposeSkillsChipHost(sessionId) {
        var record = _skillsChipHosts[sessionId];
        if (!record) return;
        delete _skillsChipHosts[sessionId];
        if (record.root) {
          try {
            record.root.unmount();
          } catch (_) {
          }
        }
        if (record.host && record.host.parentNode) record.host.parentNode.removeChild(record.host);
      }
      function placeSkillsChipAfterTabs(strip, host) {
        if (strip.lastChild === host) return;
        strip.appendChild(host);
      }
      function hostSkillsChip(sessionId, strip, anchor) {
        var record = _skillsChipHosts[sessionId];
        if (record && record.strip === strip && record.host && record.host.parentNode === strip) {
          placeSkillsChipAfterTabs(strip, record.host);
          record.anchor = anchor;
          return true;
        }
        if (!ReactDOMClient || !ReactDOMClient.createRoot) return false;
        if (record) disposeSkillsChipHost(sessionId);
        var host = document.createElement("button");
        host.type = "button";
        host.setAttribute(CHIP_HOST_ATTR, "");
        for (var key in SKILLS_TAB_CHIP_STYLE) {
          if (Object.prototype.hasOwnProperty.call(SKILLS_TAB_CHIP_STYLE, key)) {
            host.style[key] = SKILLS_TAB_CHIP_STYLE[key];
          }
        }
        host.style.display = "none";
        host.onclick = function() {
          openMonitorConfig("context");
        };
        var root = ReactDOMClient.createRoot(host);
        root.render(h(SkillsTabChip, { sessionId, host }));
        placeSkillsChipAfterTabs(strip, host);
        _skillsChipHosts[sessionId] = {
          sessionId,
          strip,
          host,
          root,
          anchor
        };
        return true;
      }
      function syncSkillsChipHosts() {
        Object.keys(_skillsChipHosts).forEach(function(sessionId) {
          var record = _skillsChipHosts[sessionId];
          if (!record.anchor || !record.anchor.isConnected) {
            disposeSkillsChipHost(sessionId);
            return;
          }
          if (record.host && record.strip && record.strip.isConnected && record.host.parentNode === record.strip && record.strip.lastChild === record.host) {
            return;
          }
          var strip = findSessionStrip(record.anchor);
          if (strip) hostSkillsChip(sessionId, strip, record.anchor);
          else disposeSkillsChipHost(sessionId);
        });
      }
      function subtreeHasStrip(node) {
        if (!node || node.nodeType !== 1) return false;
        if (node.matches && node.matches(TABS_STRIP_SELECTOR)) return true;
        return !!(node.querySelector && node.querySelector(TABS_STRIP_SELECTOR));
      }
      function skillsChipMutationMatters(records) {
        for (var i = 0; i < records.length; i++) {
          var target = records[i].target;
          if (target && target.nodeType === 1 && target.matches && target.matches(TABS_STRIP_SELECTOR)) return true;
          var nodes = records[i].addedNodes;
          for (var a = 0; a < nodes.length; a++) if (subtreeHasStrip(nodes[a])) return true;
          nodes = records[i].removedNodes;
          for (var r = 0; r < nodes.length; r++) if (subtreeHasStrip(nodes[r])) return true;
        }
        return false;
      }
      var _skillsChipObserver = null;
      var _skillsChipSweepPending = false;
      function startSkillsChipObserver() {
        if (_skillsChipObserver || typeof MutationObserver !== "function" || !document.body) return;
        _skillsChipObserver = new MutationObserver(function(records) {
          if (_skillsChipSweepPending || !skillsChipMutationMatters(records)) return;
          _skillsChipSweepPending = true;
          var run = function() {
            _skillsChipSweepPending = false;
            syncSkillsChipHosts();
          };
          if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
          else setTimeout(run, 16);
        });
        _skillsChipObserver.observe(document.body, { childList: true, subtree: true });
      }
      function stopSkillsChipObserver() {
        if (_skillsChipObserver) {
          try {
            _skillsChipObserver.disconnect();
          } catch (_) {
          }
          _skillsChipObserver = null;
        }
        Object.keys(_skillsChipHosts).forEach(function(sessionId) {
          disposeSkillsChipHost(sessionId);
        });
      }
      function SkillChip(props) {
        var sessionId = props.sessionId;
        var _tick = useState(0);
        var setTick = _tick[1];
        var anchorRef = useRef(null);
        var _hosted = useState(false);
        var hosted = _hosted[0];
        var setHosted = _hosted[1];
        useEffect(function() {
          var tracker2 = _activeSkillTracker;
          if (!tracker2 || typeof tracker2.subscribe !== "function") return void 0;
          return tracker2.subscribe(function() {
            setTick(function(v) {
              return v + 1;
            });
          });
        }, []);
        useEffect(function() {
          if (!sessionId) return;
          _injectedSessionId = sessionId;
          if (_activeTokenSource && typeof _activeTokenSource.setSessionId === "function") {
            _activeTokenSource.setSessionId(sessionId);
          }
          if (_activeSkillTracker && typeof _activeSkillTracker.setSessionId === "function") {
            _activeSkillTracker.setSessionId(sessionId);
          }
        }, [sessionId]);
        React.useLayoutEffect(function() {
          var anchor = anchorRef.current;
          var strip = anchor && sessionId ? findSessionStrip(anchor) : null;
          var ok;
          if (strip) {
            ok = hostSkillsChip(sessionId, strip, anchor);
          } else {
            var record = sessionId ? _skillsChipHosts[sessionId] : null;
            if (record && record.anchor === anchor) {
              disposeSkillsChipHost(sessionId);
              ok = false;
            } else {
              ok = !!record;
            }
          }
          setHosted(function(was) {
            return was === ok ? was : ok;
          });
        });
        var tracker = _activeSkillTracker;
        var skills = tracker && sessionId ? tracker.getSkillsFor(sessionId) : [];
        if (!skills.length) return null;
        var summary = skillChipSummary(skills);
        var hiddenAnchor = h("span", {
          key: "skills-anchor",
          ref: anchorRef,
          "data-dsh-flash-ctx-mon-anchor": "",
          style: { display: "none" }
        });
        if (hosted) return hiddenAnchor;
        return h(
          React.Fragment,
          null,
          hiddenAnchor,
          h(
            "button",
            {
              type: "button",
              style: S.skillChip,
              title: summary.names.join("\n") + "\n" + t("ctxSkillsSection"),
              onClick: function() {
                openMonitorConfig("context");
              }
            },
            h("span", { style: S.skillChipIcon }, "\u{1F9E9}"),
            h("span", null, summary.label)
          )
        );
      }
      function _renderArmedSessionRows(armedSessions, opts) {
        var options = opts || {};
        var nav = _resolveWorkspaceNavigation();
        var src = _activeTokenSource;
        function mutate(item) {
          try {
            if (item.current) {
              if (src && typeof src.disarmAutoContinue === "function") src.disarmAutoContinue();
            } else if (src && typeof src.setSessionArmed === "function") {
              src.setSessionArmed(item.sessionId, false);
            }
          } catch (_) {
          }
          if (typeof options.onMutate === "function") {
            try {
              options.onMutate();
            } catch (_) {
            }
          }
        }
        return h("div", null, armedSessions.map(function(item) {
          var canOpen = !item.current && !item.missing && nav && typeof nav.openSession === "function";
          return h(
            "div",
            { key: item.sessionId, style: S.armedListRow },
            canOpen ? h("a", {
              href: "#",
              style: S.armedListLink,
              title: t("autoContinueArmedListOpen") + " \xB7 " + item.sessionId,
              onClick: function(ev) {
                if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
                try {
                  nav.openSession(item.sessionId);
                } catch (_) {
                }
                if (typeof options.onNavigate === "function") {
                  try {
                    options.onNavigate();
                  } catch (_) {
                  }
                }
              }
            }, item.title || item.sessionId) : h("span", {
              style: item.missing ? Object.assign({}, S.armedListName, { opacity: 0.6 }) : S.armedListName,
              title: item.sessionId
            }, item.title || item.sessionId),
            item.missing ? h("span", { style: S.paramHint }, t("autoContinueArmedListMissing")) : null,
            item.current ? h("span", { style: S.skillBadge }, t("autoContinueArmedListCurrent")) : null,
            h("button", {
              type: "button",
              style: S.skillOpenBtn,
              title: t("autoContinueArmedListDisarm"),
              onClick: function() {
                mutate(item);
              }
            }, t("autoContinueArmedListDisarm"))
          );
        }));
      }
      function _purgeMissingArmedSessions() {
        var src = _activeTokenSource;
        var list = [];
        try {
          if (src && typeof src.listArmedSessions === "function") list = src.listArmedSessions() || [];
        } catch (_) {
          list = [];
        }
        for (var i = 0; i < list.length; i++) {
          if (!list[i].missing || list[i].current) continue;
          try {
            if (src && typeof src.setSessionArmed === "function") {
              src.setSessionArmed(list[i].sessionId, false);
            }
          } catch (_) {
          }
        }
      }
      var _armedPopRoot = null;
      var _armedPopHost = null;
      function closeArmedSessionsPopover() {
        if (_armedPopRoot) {
          try {
            _armedPopRoot.unmount();
          } catch (_) {
          }
          _armedPopRoot = null;
        }
        if (_armedPopHost) {
          try {
            _armedPopHost.remove();
          } catch (_) {
          }
          _armedPopHost = null;
        }
      }
      function toggleArmedSessionsPopover(anchorEl) {
        if (_armedPopRoot) {
          closeArmedSessionsPopover();
          return;
        }
        if (!ReactDOMClient || !ReactDOMClient.createRoot || typeof document === "undefined") return;
        closeArmedSessionsPopover();
        var rect = null;
        try {
          rect = anchorEl && typeof anchorEl.getBoundingClientRect === "function" ? anchorEl.getBoundingClientRect() : null;
        } catch (_) {
          rect = null;
        }
        var host = document.createElement("div");
        host.setAttribute("data-dsh-flash-ctx-mon-armed-pop", "1");
        host.style.cssText = "position:fixed;inset:0;z-index:2100;pointer-events:none;";
        document.body.appendChild(host);
        _armedPopHost = host;
        try {
          _armedPopRoot = ReactDOMClient.createRoot(host);
          _armedPopRoot.render(h(ArmedSessionsPopover, {
            rect,
            onClose: closeArmedSessionsPopover
          }));
        } catch (e) {
          console.error("[dsh-flash-ctx-mon] failed to open armed-session popover:", e);
          closeArmedSessionsPopover();
        }
      }
      function ArmedSessionsPopover(props) {
        var rect = props.rect;
        var onClose = props.onClose;
        var _tick = useState(0);
        var setTick = _tick[1];
        var panelRef = useRef(null);
        useEffect(function() {
          return _subscribeAutoContinueView(function() {
            setTick(function(v) {
              return v + 1;
            });
          });
        }, []);
        useEffect(function() {
          function onDocPointer(ev) {
            var panel = panelRef.current;
            var target = ev ? ev.target : null;
            if (panel && target && typeof panel.contains === "function" && panel.contains(target)) return;
            if (target && typeof target.closest === "function" && target.closest("[data-dsh-flash-ctx-mon-send-ind]")) return;
            onClose();
          }
          function onDocKey(ev) {
            if (ev && ev.key === "Escape") onClose();
          }
          document.addEventListener("mousedown", onDocPointer, true);
          document.addEventListener("keydown", onDocKey, true);
          window.addEventListener("resize", onClose);
          return function() {
            document.removeEventListener("mousedown", onDocPointer, true);
            document.removeEventListener("keydown", onDocKey, true);
            window.removeEventListener("resize", onClose);
          };
        }, []);
        var src = _activeTokenSource;
        var armedSessions = [];
        if (src && typeof src.listArmedSessions === "function") {
          try {
            armedSessions = src.listArmedSessions() || [];
          } catch (_) {
            armedSessions = [];
          }
        }
        var missing = armedSessions.filter(function(item) {
          return item.missing;
        });
        var view = null;
        if (src && typeof src.getAutoContinueView === "function") {
          try {
            view = src.getAutoContinueView() || null;
          } catch (_) {
            view = null;
          }
        }
        var isPaused = !!(view && view.state === "paused");
        var panelStyle = Object.assign({}, S.armedPopPanel);
        if (rect) {
          panelStyle.right = Math.max(8, Math.round(window.innerWidth - rect.right)) + "px";
          panelStyle.bottom = Math.max(8, Math.round(window.innerHeight - rect.top + 8)) + "px";
        } else {
          panelStyle.right = "16px";
          panelStyle.bottom = "80px";
        }
        return h(
          "div",
          {
            ref: panelRef,
            style: panelStyle,
            role: "dialog",
            "aria-label": t("autoContinueArmedListTitle")
          },
          h(
            "div",
            { style: S.armedPopHead },
            h("span", { style: S.armedPopTitle }, t("autoContinueArmedListTitle")),
            h("button", {
              type: "button",
              style: S.armedPopClose,
              title: t("autoContinuePopClose"),
              "aria-label": t("autoContinuePopClose"),
              onClick: onClose
            }, "\u2715")
          ),
          h("div", { style: S.paramHint }, t("autoContinueArmedListHint")),
          missing.length ? h(
            "div",
            { key: "armed-pop-purge" },
            h("button", {
              type: "button",
              style: S.skillOpenBtn,
              title: t("autoContinueArmedListPurge"),
              onClick: function() {
                _purgeMissingArmedSessions();
                setTick(function(v) {
                  return v + 1;
                });
              }
            }, t("autoContinueArmedListPurge"))
          ) : null,
          armedSessions.length ? _renderArmedSessionRows(armedSessions, {
            onMutate: function() {
              setTick(function(v) {
                return v + 1;
              });
            },
            onNavigate: onClose
          }) : h("div", { style: S.paramHint }, t("autoContinueArmedListEmpty")),
          isPaused ? h(
            "div",
            { style: S.armedPopFooter },
            h("button", {
              type: "button",
              style: S.skillOpenBtn,
              title: t("autoContinueRearmHint"),
              onClick: function() {
                try {
                  _rearmActiveRunner();
                } catch (_) {
                }
                setTick(function(v) {
                  return v + 1;
                });
              }
            }, t("autoContinuePopRearm"))
          ) : null
        );
      }
      function SendAutoContinueIndicator(props) {
        var sessionId = props.sessionId;
        var _tick = useState(0);
        var setTick = _tick[1];
        useEffect(function() {
          return _subscribeAutoContinueView(function() {
            setTick(function(v) {
              return v + 1;
            });
          });
        }, []);
        useEffect(function() {
          return function() {
            try {
              closeArmedSessionsPopover();
            } catch (_) {
            }
          };
        }, []);
        var src = _activeTokenSource;
        var view = null;
        if (src && typeof src.getAutoContinueView === "function") {
          try {
            view = src.getAutoContinueView() || null;
          } catch (_) {
            view = null;
          }
        }
        if (!_alertBool("autoContinueIndicatorSend")) return null;
        if (!_getMonitorOn("context")) return null;
        if (!view || !sessionId) return null;
        if (view.sessionId !== sessionId) return null;
        var state = view.state;
        if (state !== "armed" && state !== "scheduled" && state !== "paused") return null;
        var idx = view.attemptIndex || 0;
        var max = view.maxConsecutive || 0;
        var counter = max > 0 ? idx + "/" + max : null;
        var content = state === "armed" ? t("autoContinueSendArmed") : state === "scheduled" ? t("autoContinueSendScheduled") : t("autoContinueSendPaused");
        var color = state === "armed" ? "rgba(47,158,68,1)" : state === "scheduled" ? "rgba(232,89,12,1)" : "rgba(224,49,49,1)";
        var hint = content + " \xB7 " + t("autoContinueSendChipOpen");
        var buttonProps = {
          type: "button",
          "data-dsh-flash-ctx-mon-send-ind": "1",
          "data-state": state,
          title: hint,
          "aria-label": hint,
          "aria-haspopup": "dialog",
          style: Object.assign({}, S.sendAutoContinueInd, { cursor: "pointer" }),
          onClick: function(ev) {
            if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
            if (ev && typeof ev.stopPropagation === "function") ev.stopPropagation();
            toggleArmedSessionsPopover(ev && ev.currentTarget ? ev.currentTarget : null);
          }
        };
        return h(
          "button",
          buttonProps,
          h("span", { style: Object.assign({}, S.sendAutoContinueDot, { background: color }) }),
          h("span", null, content),
          counter ? h("span", { style: { fontWeight: "700" } }, counter) : null
        );
      }
      function SkillsTabChip(props) {
        var sessionId = props.sessionId;
        var host = props.host;
        var _tick = useState(0);
        var setTick = _tick[1];
        useEffect(function() {
          var tracker2 = _activeSkillTracker;
          if (!tracker2 || typeof tracker2.subscribe !== "function") return void 0;
          return tracker2.subscribe(function() {
            setTick(function(v) {
              return v + 1;
            });
          });
        }, []);
        var tracker = _activeSkillTracker;
        var skills = tracker && sessionId ? tracker.getSkillsFor(sessionId) : [];
        var summary = skills.length ? skillChipSummary(skills) : null;
        React.useLayoutEffect(function() {
          if (!host) return;
          host.style.display = summary ? SKILLS_TAB_CHIP_STYLE.display : "none";
          if (!summary) {
            host.removeAttribute("title");
            host.removeAttribute("aria-label");
            return;
          }
          host.setAttribute("title", summary.names.join("\n") + "\n" + t("ctxSkillsSection"));
          host.setAttribute("aria-label", t("ctxSkillsSection") + ": " + summary.names.join(", "));
        });
        if (!summary) return null;
        return h(
          React.Fragment,
          null,
          h("span", { style: S.skillChipIcon }, "\u{1F9E9}"),
          h("span", null, summary.label)
        );
      }
      function SessionSkillsSection(props) {
        var lead = !!(props && props.lead);
        var _tick = useState(0);
        var setTick = _tick[1];
        useEffect(function() {
          var tracker2 = _activeSkillTracker;
          if (!tracker2 || typeof tracker2.subscribe !== "function") return void 0;
          return tracker2.subscribe(function() {
            setTick(function(v) {
              return v + 1;
            });
          });
        }, []);
        var tracker = _activeSkillTracker;
        var sessionId = tracker ? tracker.getSessionId() : null;
        var skills = tracker ? tracker.getSkills() : [];
        var _cat = useState({ status: "idle", byName: null, error: null });
        var cat = _cat[0], setCat = _cat[1];
        var _reload = useState(0);
        var reload = _reload[0], setReload = _reload[1];
        useEffect(function() {
          if (!sessionId || !skills.length) {
            setCat({ status: "idle", byName: null, error: null });
            return void 0;
          }
          var alive = true;
          setCat({ status: "loading", byName: null, error: null });
          fetchSkillCatalog(_prefCtx, sessionId).then(function(outcome) {
            if (!alive) return;
            var list = outcome && outcome.skills;
            if (!list) {
              setCat({ status: "failed", byName: null, error: outcome && outcome.error || "unknown" });
              return;
            }
            var byName = {};
            for (var i2 = 0; i2 < list.length; i2++) {
              var sk2 = list[i2];
              if (sk2 && typeof sk2.name === "string") byName[sk2.name] = sk2;
            }
            setCat({ status: "ready", byName, error: null });
          });
          return function() {
            alive = false;
          };
        }, [sessionId, skills.length, reload]);
        function fmtTime(ms) {
          if (!ms) return "\u2014";
          try {
            return new Date(ms).toLocaleString();
          } catch (_) {
            return "\u2014";
          }
        }
        var rows = [];
        for (var i = 0; i < skills.length; i++) {
          var sk = skills[i];
          var via = [];
          if (sk.viaModel > 0) via.push(t("ctxSkillsViaModel") + (sk.viaModel > 1 ? " \xD7" + sk.viaModel : ""));
          if (sk.viaUser > 0) via.push(t("ctxSkillsViaUser") + (sk.viaUser > 1 ? " \xD7" + sk.viaUser : ""));
          var meta = h(
            "div",
            { style: S.skillMeta },
            t("ctxSkillsCount") + " " + sk.count + " \xB7 " + t("ctxSkillsFirst") + " " + fmtTime(sk.firstTime) + " \xB7 " + t("ctxSkillsLast") + " " + fmtTime(sk.lastTime)
          );
          var catEntry = cat.status === "ready" && cat.byName ? cat.byName[sk.name] : null;
          var descEl = null;
          if (cat.status === "ready") {
            var desc = catEntry && typeof catEntry.description === "string" ? catEntry.description.trim() : "";
            descEl = h("div", { style: S.skillDesc }, desc || t("ctxSkillsNoDesc"));
          } else if (cat.status === "loading") {
            descEl = h("div", { style: S.skillDesc }, t("ctxSkillsLoading"));
          } else if (cat.status === "failed") {
            descEl = h(
              "div",
              { style: S.skillDesc },
              t("ctxSkillsFailed") + (cat.error ? " \xB7 " + cat.error : ""),
              h("button", {
                type: "button",
                style: Object.assign({}, S.skillOpenBtn, { marginLeft: "6px" }),
                onClick: function() {
                  setReload(function(v) {
                    return v + 1;
                  });
                }
              }, t("ctxSkillsRetry"))
            );
          }
          var pathEl = null;
          var path = catEntry && typeof catEntry.path === "string" ? catEntry.path : "";
          if (path) {
            pathEl = h(
              "div",
              { style: S.skillPathRow },
              h("span", { style: S.skillPath, title: path }, path),
              h("button", {
                type: "button",
                style: S.skillOpenBtn,
                // `path` is a function-scoped var shared by every iteration, so
                // the handler must capture its own copy.
                onClick: /* @__PURE__ */ (function(ownPath) {
                  return function() {
                    openSkillFileInSidebar(_prefCtx, sessionId, ownPath);
                  };
                })(path)
              }, t("ctxSkillsOpen"))
            );
          }
          rows.push(h(
            "div",
            { key: sk.name, style: S.skillRow },
            h(
              "div",
              { style: S.skillRowHead },
              h("span", { style: S.skillName }, sk.name),
              via.length ? h("span", { style: S.skillBadge }, via.join(" / ")) : null
            ),
            meta,
            descEl,
            pathEl
          ));
        }
        return h(
          "div",
          { key: "ctx-skills" },
          lead ? null : h("div", { style: S.monitorModalDivider }),
          h("span", { style: lead ? S.skillsSectionTitle : S.monitorModalSectionTitle }, t("ctxSkillsSection")),
          h(
            "div",
            { style: lead ? S.skillsLeadCard : S.memColumnCard },
            skills.length ? h("div", null, rows) : h("div", { style: S.skillMeta }, t("ctxSkillsEmpty")),
            h(
              "div",
              { style: Object.assign({}, S.skillMeta, { marginTop: "6px", opacity: 0.7 }) },
              t("ctxSkillsScope")
            )
          )
        );
      }
      function _getAlertsOn() {
        try {
          return localStorage.getItem("dsh-flash:system-alerts") !== "0";
        } catch (_) {
          return true;
        }
      }
      var TOGGLE_KEY = "dsh-flash-ctx-mon:monitor-context";
      var PROVIDER_ID = "dsh-flash-ctx-mon:context-alert";
      var _MONITOR_TOGGLES = {
        context: {
          key: TOGGLE_KEY,
          providers: [PROVIDER_ID]
        }
      };
      var _MONITOR_DEFAULT = { context: true };
      function _getMonitorOn(monitor) {
        var def = _MONITOR_DEFAULT[monitor] !== false;
        try {
          return localStorage.getItem(_MONITOR_TOGGLES[monitor].key) !== "0";
        } catch (_) {
          return def;
        }
      }
      function _setMonitorOn(monitor, on, alertRegistry) {
        var providers = _MONITOR_TOGGLES[monitor].providers;
        for (var i = 0; i < providers.length; i++) {
          try {
            alertRegistry.setProviderEnabled(providers[i], on);
          } catch (_) {
          }
        }
        try {
          localStorage.setItem(_MONITOR_TOGGLES[monitor].key, on ? "1" : "0");
        } catch (_) {
        }
        if (monitor === "context") {
          var _mon = _activeTokenSource;
          if (_mon && typeof _mon.disarmAutoContinue === "function") {
            try {
              _mon.disarmAutoContinue();
            } catch (_) {
            }
          } else {
            _clearAutoContinueDomIndicator();
            try {
              _emitAutoContinueView(_autoContinueViewLatest);
            } catch (_) {
            }
          }
        }
      }
      var client = {
        inject: ["remote", "remote.settings"],
        async apply(ctx) {
          try {
            await client._applyInner(ctx);
          } catch (err) {
            console.error("[dsh-flash-ctx-mon] apply failed (non-fatal):", err);
          }
        },
        async _applyInner(ctx) {
          _prefCtx = ctx;
          try {
            _workspaceNavigation = ctx && typeof ctx.get === "function" ? ctx.get("uiWorkspace") : null;
          } catch (_) {
            _workspaceNavigation = null;
          }
          _autoContinueStore = { notify: _syncAutoContinueDomIndicator };
          if (_activeTokenSource && typeof _activeTokenSource.getAutoContinueView === "function") {
            try {
              _syncAutoContinueDomIndicator(_activeTokenSource.getAutoContinueView());
            } catch (_) {
            }
          }
          _ensureTriggerRepaintObserver();
          _unsettledStore = { notify: _syncUnsettledDomIndicator };
          if (_activeTokenSource && typeof _activeTokenSource.getUnsettledTurns === "function") {
            try {
              _syncUnsettledDomIndicator(_activeTokenSource.getUnsettledTurns());
            } catch (_) {
            }
          }
          loadCtxPrefs(ctx).then(function(ok) {
            var lsOn;
            try {
              lsOn = localStorage.getItem(TOGGLE_KEY) !== "0";
            } catch (_) {
              lsOn = true;
            }
            try {
              var reg = ctx.get && ctx.get("quickControl");
              if (reg && typeof reg.notifyChange === "function") {
                reg.notifyChange(TOGGLE_KEY);
              }
            } catch (_) {
            }
            var alertReg = ctx.get && ctx.get("dshFlashAlerts");
            if (alertReg) {
              try {
                alertReg.setProviderEnabled(PROVIDER_ID, lsOn);
              } catch (_) {
              }
            }
          });
          var _registered = false;
          function _registerServices(registry2, alertRegistry2) {
            if (_registered) return;
            if (!registry2 || !alertRegistry2) {
              console.warn("[dsh-flash-ctx-mon] _registerServices: missing service \u2014 quickControl=" + !!registry2 + ", alerts=" + !!alertRegistry2);
              return;
            }
            _registered = true;
            console.log("[dsh-flash-ctx-mon] registering provider and switch");
            var ctxProvider = createSessionContextProvider();
            alertRegistry2.registerProvider(ctxProvider);
            ctx.effect(function() {
              var dispose = registry2.registerSwitch({
                id: TOGGLE_KEY,
                label: L("alertCtxCluster"),
                icon: "message",
                type: "toggle",
                group: "system",
                cluster: "system-alerts",
                order: 59,
                visible: function() {
                  return _getAlertsOn();
                },
                config: function() {
                  openMonitorConfig("context");
                },
                getValue: function() {
                  return _getMonitorOn("context");
                },
                setValue: function(v) {
                  _setMonitorOn("context", v, alertRegistry2);
                  registry2.notifyChange(TOGGLE_KEY);
                  try {
                    alertRegistry2.notify();
                  } catch (_) {
                  }
                }
                // No `subtitle`: dock-flash renders it as a second line on the
                // switch row, and the live "model · 12%" readout it used to carry
                // is already in the panel this switch opens.
              });
              return dispose;
            }, "dsh-flash-ctx-mon: monitor-context switch");
            ctx.effect(function() {
              _notifyAutoContinueQuick = function() {
                try {
                  registry2.notifyChange(RUNNER_QUICK_KEY);
                } catch (_) {
                }
                try {
                  alertRegistry2.notify();
                } catch (_) {
                }
              };
              var dispose = registry2.registerSwitch({
                id: RUNNER_QUICK_KEY,
                label: L("autoContinueQuickLabel"),
                // 'scroll' is in dsh-flash's monochrome glyph set (_ICON_PATHS in
                // its client): it reads as "keep going / continue", matching
                // auto-continue, and is visually distinct from the context
                // monitor switch which uses 'message'. Do NOT use 'refresh' —
                // dsh-flash has no refresh glyph, so _switchIcon falls back to
                // rendering the literal text and the row shows "refresh".
                icon: "scroll",
                type: "toggle",
                group: "system",
                cluster: "system-alerts",
                // Placed directly BELOW the 弹窗通知 (Toast) switch in the
                // system-alerts cluster. Cluster rows sort by `order` ascending
                // (57 system-alerts, 59 monitor-context, 61 alert-toast, then
                // this), so 62 keeps auto-continue right under the Toast toggle
                // and above the host sliders (80/81, hidden in the compact strip).
                order: 62,
                // Visible whenever dsh-flash's 系统告警 master toggle is ON — the
                // panel re-evaluates every row's visible() on any notifyChange, so
                // this row stands down the moment 系统告警 is switched off, exactly
                // like the 上下文监控 switch. It is NOT gated on the runner's active
                // state: even while stopped the row stays visible (while master is
                // on) so the user always has a one-click re-arm entry — it reflects
                // the current session's auto-continue state via getValue instead.
                // No `config`: the ⚙ 配置 button belongs to the 上下文监控 switch
                // only — a bare one-shot auto-continue toggle has nothing to
                // configure.
                // 系统告警主开关 ON 且当前会话已成功绑定（有一个可作用的
                // eventSource）。绑定成功后 auto-continue 才能真正收/发 offer，
                // 所以在绑定完成前不显示这个开关，避免展示一个无可作用的 toggle
                //（当 sessions 服务尚未注册 / 没有打开会话时隐藏）。一旦绑定
                // 成功（或失败后恢复）panel 会重新评估 visible()。
                visible: function() {
                  if (!_getAlertsOn()) return false;
                  var src = _activeTokenSource;
                  return !!(src && typeof src.isBound === "function" && src.isBound());
                },
                getValue: function() {
                  return _getRunnerActive();
                },
                setValue: function(v) {
                  var src = _activeTokenSource;
                  if (!src) return;
                  try {
                    if (v) {
                      if (typeof src.armAutoContinue === "function") src.armAutoContinue();
                    } else if (typeof src.disarmAutoContinue === "function") {
                      src.disarmAutoContinue();
                    }
                  } catch (_) {
                  }
                  registry2.notifyChange(RUNNER_QUICK_KEY);
                  try {
                    alertRegistry2.notify();
                  } catch (_) {
                  }
                }
              });
              return function() {
                _notifyAutoContinueQuick = null;
                try {
                  dispose();
                } catch (_) {
                }
              };
            }, "dsh-flash-ctx-mon: auto-continue quick switch");
            Object.keys(_MONITOR_TOGGLES).forEach(function(m) {
              if (!_getMonitorOn(m)) _setMonitorOn(m, false, alertRegistry2);
            });
          }
          var skillTracker = createSessionSkillTracker();
          _activeSkillTracker = skillTracker;
          ctx.effect(function() {
            skillTracker.start(ctx);
            return function() {
              skillTracker.stop();
              if (_activeSkillTracker === skillTracker) _activeSkillTracker = null;
            };
          }, "dsh-flash-ctx-mon: session skill tracker");
          ctx.effect(function() {
            startSkillsChipObserver();
            return function() {
              stopSkillsChipObserver();
            };
          }, "dsh-flash-ctx-mon: session skills chip host");
          ctx.inject(["slots"], function(slotsCtx) {
            slotsCtx.effect(function() {
              return slotsCtx.slots.inject("conversation.session.header.actions", function() {
                return slotsCtx.slots.register({
                  name: "conversation.session.header.actions",
                  id: "dsh-flash-ctx-mon-skills",
                  order: 15
                }, SkillChip);
              });
            }, "dsh-flash-ctx-mon: session skills chip");
          });
          ctx.inject(["slots"], function(slotsCtx) {
            slotsCtx.effect(function() {
              return slotsCtx.slots.inject("conversation.input.right", function() {
                return slotsCtx.slots.register({
                  name: "conversation.input.right",
                  id: "dsh-flash-ctx-mon-send-ind",
                  order: 20
                }, SendAutoContinueIndicator);
              });
            }, "dsh-flash-ctx-mon: composer send auto-continue indicator");
          });
          try {
            ctx.on("dsh-flash:ready", function(payload) {
              console.log("[dsh-flash-ctx-mon] dsh-flash:ready event received \u2014 quickControl=" + !!(payload && payload.quickControl) + ", alerts=" + !!(payload && payload.alerts));
              _registerServices(payload.quickControl, payload.alerts);
            });
          } catch (e) {
            console.warn('[dsh-flash-ctx-mon] ctx.on("dsh-flash:ready") failed:', e);
          }
          var registry = ctx.get("quickControl");
          var alertRegistry = ctx.get("dshFlashAlerts");
          console.log("[dsh-flash-ctx-mon] active check \u2014 quickControl=" + !!registry + ", alerts=" + !!alertRegistry);
          if (registry && alertRegistry) _registerServices(registry, alertRegistry);
          if (!_registered) {
            let _retryGet2 = function() {
              if (_registered) return;
              var r = ctx.get("quickControl");
              var a = ctx.get("dshFlashAlerts");
              if (r && a) {
                _registerServices(r, a);
                return;
              }
              if (++_retryCount < 15) setTimeout(_retryGet2, 200);
            };
            var _retryGet = _retryGet2;
            var _retryCount = 0;
            setTimeout(_retryGet2, 0);
          }
        },
        dispose() {
          closeMonitorConfig();
          _clearAutoContinueDomIndicator();
          _autoContinueStore = null;
          _autoContinueViewListeners.clear();
          _autoContinueViewLatest = null;
          _clearUnsettledDomIndicator();
          _unsettledStore = null;
          _stopTriggerRepaintObserver();
        }
      };
      return client;
    }
  });
})();
