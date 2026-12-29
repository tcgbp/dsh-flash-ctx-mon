# 进度日志

## 会话：把「本会话使用的技能」详情内容搬进「使用了技能」告警的详情页

### 需求与用户确认
- 用户需求：「在使用了技能 告警详情页中 显示 本会话使用的技能中展示的技能相关信息」。
- 经 ask_user_question 确认两点：
  - behavior = **把技能详情内容移到告警的详情页**；
  - scope = **沿用现有详情弹窗全部字段**（via 模型/用户 ×count、总次数、首次/最近时间、目录描述、SKILL.md 路径、在侧栏打开）。
- **宿主契约（决定性约束）**：宿主 `dsh-flash/lib/client.js` 的告警详情弹窗 `_showAlertDetail`（L5133-5292）
  是**纯 DOM 构建**，只渲染 `icon` + `title` + `message`（`_resolveAlertText` → `msgDiv.textContent`，单个 div）+ 严重度 + 时间戳 + provider 源链接 + 删除按钮；
  不注入插件 React，也不读取插件的 `actions`/`action` 字段（dropdown/toast 也不读）。因此「搬进详情页」只能以
  `message`/`title` 的**纯文本**承载 —— 好在 `alertDetailMessage` 样式是 `white-space: pre-wrap`
  （L1968），`\n` 会渲染为真实换行，可组成整洁的多行文本块。

### 实现（src-client/factory-body.js）
- `frMilli(ms)`：时间格式化（与技能区 `fmtTime` 同语义，falsy → '—'）。
- `skillAlertDetailText(name)`：从 `_skillAlertDetail[name]` 快照组成多行纯文本块 —— 首行技能名，随后
  「调用方式 模型调用/用户调用 ×N」（`ctxSkillsViaLabel` 起头、`×N` 当 >1）、「次数 N」「首次 …」「最近 …」，
  再按 `status` 给目录描述（ready → `描述：`/`（目录中没有描述）` + `SKILL.md 路径：`）、loading、failed(+error)。与技能区完全同字段同文案。
- `trackSkillAlertDetail(sessionId, rec)`：claim 时同步把 tracker 记录（count/via/first/last）写入模块级
  `_skillAlertDetail[name]`，并启动已被缓存的 `fetchSkillCatalog(_prefCtx, sessionId)`；resolve/reject 在**原位**
  补 `description`/`path`/`status`（以 `sessionId` 守门，避免陈旧会话的迟到结果覆盖新会话）。message 闭包惰性读取，
  迟到的目录响应仍能补全已打开的详情页。
- `poll()` 技能告警：对每个 fresh skill 取 `getSkillsFor(sessionId)` 定位 rec → `trackSkillAlertDetail(...)`；
  alert 的 `message:() => skillAlertDetailText(name)`（title 保持「使用了技能」，名字进首行，toast 仍两行截断足够信息）。
  告警 id `ctx-skill-used-{name}` 与「一次一告警」claim 台账设计不变（L3364-3396）。
- 新增 i18n：`ctxSkillsViaLabel`（调用方式/Via）、`ctxSkillsDesc`（描述：/Description: ）、`ctxSkillsPath`
  （SKILL.md 路径：/SKILL.md path: ），zh L101/106/107、en L209/214/215。
- 配置弹窗里常驻的「本会话使用的技能」区**保持不变**（宿主详情页只能纯文本，删除该富视图是退化，故保留）。

### 验证
- `npm run build`（tsc + build-client.mjs）exit 0，lib/client.js 187.4kb 确定性重建。
- `npm test`：**98/98 通过**；`node scripts/verify-config-volatile.mjs dist/index.js`：**35/35 通过**。
- grep 生成物 lib/client.js：skillAlertDetailText / trackSkillAlertDetail / _skillAlertDetail / ctxSkillsPath /
  ctxSkillsViaLabel / 'SKILL.md 路径' / ctx-skill-used- 共 16 处命中，新符号与新文案均已进产物。
- GUI 401 鉴权，无法浏览器验证，按既定策略以 build + test + grep 收尾。

### 追加（未提交）：详情页取消「次数 / 首次 / 最近」三行
- 用户在 GUI 查看「使用了技能」告警详情后认为次数/首次/最近信息量不足以占用三行，要求**从详情页纯文本块中去掉这三行**（via/描述/SKILL.md 路径保留；「本会话使用的技能」区原样保留其 count/首次/最近）。
- [x] `src-client/factory-body.js` `skillAlertDetailText`：删除 `ctxSkillsCount` / `ctxSkillsFirst` / `ctxSkillsLast` 三行 push；同步删除已无引用的 `frMilli`（避免死代码）；更新块注释（Count / first / last not shown）。
- [x] `node scripts/build-client.mjs` 重建 `lib/client.js`（190.0kb）：bundle `skillAlertDetailText` 仅含 via/desc/path（L3607-3611），无 count/first/last 调用；`ctxSkillsCount/First/Last` 键与站点级 session-skills 区（L4129、L4135）保留不变。
- [x] `npm run typecheck` exit 0；`npx vitest run --pool=threads` **98/98**；`node --check` lib/src 均 exit 0。
- ⚠️ GUI 401 无法浏览器级验证（已实测 3080 返回 401 + 「reopen the URL printed by dsh web」），沿用 build + typecheck + test + grep 收尾。

---

## 会话：正常收尾恢复旧守卫（settled 解除已武装会话的自动继续）+ 名字化退出告警

### 需求与决策（Option 2）
- 上一轮（2026-11-14，见 CHANGELOG 0.2.3）曾把「回合正常收尾不再解除守卫」作为产品决策（settled 退出原因被移除）。
- 用户本轮（2026-11-20）**恢复旧守卫**（Option 2）：已武装且未暂停的会话，其回合正常收尾（settled，
  非 error/interrupted/max-tokens 且无「让我 / 让我来 / let me」交接桩）时，解除该会话的自动继续守卫、
  **暂停其自动继续**，并弹一次 🔁 info 退出告警（zh：『本轮已正常收尾，将暂停本会话的自动继续状态』 /
  en：'This turn ended normally — auto-continue for this session is now paused'）。
- 未武装会话的 normal 完成保持未武装（不被动武装）；疑问句结尾仍是「只跳本次补发、守卫保持 armed」的退避（§5.6），不受影响。

### 实现（src-client/factory-body.js）
- `_handleTurnEnd` settled 分支：`prearmed && prearmed.armed && !prearmed.paused` → `_disarmAutoRetry('settled')`；
  否则 `_publishAutoRetryView()` 后 return。
- `AUTO_RETRY_EXIT_REASONS` 恢复为 `['budget', 'prompt-failed', 'settled']`；`autoRetryExitedReasonKey` 恢复
  settled 分支；`autoRetryExitedReasonSettled` i18n（zh/en）恢复。
- **名字化定位**：`_noteAutoRetryExit` 用 `_pathBase(_sessionWorkspace(sid))` 折叠 cwd 为工作区基名、
  `_sessionDisplayTitle(sid)` 解析 `SessionSummary.displayTitle`（持久标题 → 项目基名 → id）做会话名；
  `autoRetryExitedLocate` 现在收 `(sessionId, workspace, sessionName)` 三参（L360 / L3279）。

### 文档同步
- CHANGELOG Unreleased 新增恢复条目；README.zh-CN / README 自动继续章节「何时自动关闭/暂停」与退出告警段
  （「两种」改「三种」、定位信息名字化）；docs/auto-retry-integration-design.zh-CN（状态机表、护栏 5、5b）。

---

## 会话：修复并发 auto-continue arm 导致的 session-binding 问题（service-retry + isBound 门控开关）

### 需求与用户确认（Option 2）
- **根因**：跨 session 切换永久绑定失败。`ctx.get('sessions')` service 为 null/undefined 时，
  `_sessionId`/`_unsubscribe` 恒为 null；陈旧 `_boundSessionId` + `id===_boundSessionId` 短路阻止恢复；
  而旧实现单次 3s retry 后永久放弃 → Quick Control 的 auto-continue 开关（order:62，`data-ctx-mon-autoretry`）永不显示。
- 用户选择 **Option 2**：直接编辑源码 `src-client/factory-body.js`，随后手动同步构建产物 `lib/client.js`
  （免重建即可生效）；已授权除破坏性外的保守编辑。
- **绑定失败呈现已敲定为完全隐藏（非 disabled）** —— 开关 **仅在 session 绑定成功后显示**（不再询问）。

### 两阶段修复
- **Part 1（service retry）**：session service 恢复路径永久就绪，`_sessionId`/`_unsubscribe` 一上线即可用。
  - scope-1 加模块级 `var _serviceRetryTimer = null`（src L1069 / lib L982）。
  - `_setBoundSession`（src L~2180 / lib 1674）：`_sessions` 缺失时改为 `if (!_ctx) _ctx = ctx; _scheduleServiceRetry(); return;`，
    不再因服务缺失直接丢 id；凭 `_injectedSessionId` 恢复绑定并 log `bound to injected session`。
  - `start`（src L2206 / lib 1732）：先 `_ctx = ctx`；`ctx.get('sessions')` 取不到则 warn + `_scheduleServiceRetry()` 后 return。
  - 新函数 `_scheduleServiceRetry()`（src L2190 / lib 1725）：`if (_serviceRetryTimer) return` 防重复；
    1s 后若 `_sessions` 已有则 `_tryBindSession(_ctx)`；否则重查服务并成功时 log `sessions service available on retry`、再 `_tryBindSession`，失败递归自续。
  - `stop`（src L2220 / lib 1750）：清理 `_serviceRetryTimer`（`clearTimeout` + 置 null）→ 不再有 stop 后定时器对 null `_ctx` 触发 `_tryBindSession` 的风险。
- **Part 2（仅绑定成功后显示开关）**：
  - 新增 `isBound()`（src L2311 / lib 1850）：`!!(_sessionId && _unsubscribe)`（id 非空且 eventSource 订阅已建立）。
  - Quick Control `visible`（src L4628 / lib 3917）：`_getAlertsOn()` false 短路；否则 `_activeTokenSource.isBound()`。
  - 发布链（跨作用域）：scope-1 加模块级 `var _notifyAutoRetryQuick = null`（src L674 / lib 745）。
    - `_bindToSession` 订阅建立后（src L2062 / lib 1641）：`_notifyAutoRetryQuick()` → panel 重估 visible → 绑定成功即显示。
    - `_reset`（src L2040 / lib 1606）：`hadSubscription = !!_unsubscribe` 守卫，解绑后若有订阅被拆除才通知 → 开关隐藏。
    - `_registerServices(registry2, alertRegistry2)` effect（src L4587 / lib 3873）：赋 `_notifyAutoRetryQuick = registry2.notifyChange(RUNNER_QUICK_KEY)+alertRegistry2.notify()` 闭包；
      dispose（src L4649 / lib 3943）返回静默清理：`_notifyAutoRetryQuick = null; try { dispose() } catch (_) {}`；effect 标签 `dsh-flash-ctx-mon: auto-continue quick switch` 保留。

### 一致性核验
- `node --check lib/client.js` 与 `node --check src-client/factory-body.js` **均通过（exit 0）**。
- grep 交叉核对 src↔lib：`_notifyAutoRetryQuick` 两侧各 7/12 处引用齐备；`_serviceRetryTimer`、`_scheduleServiceRetry`、
  `hadSubscription`、`sessions service available on retry`、`bound to injected session`、`isBound`、order:62 `visible` 门控在两侧一一对应。
- `lib/client.js` 现有 skill tracker 作用域另有一份 `_scheduleServiceRetry`（30×1s `_retryCount`，src L2072/lib 2072）——为既有独立功能，非本次改动，保留。

### 验证边界
- 行为闭环：未绑定 → 开关隐藏；服务注册→`_tryBindSession`→订阅建立→`_notifyAutoRetryQuick`→`isBound()` true→**开关显示**；
  会话切换/解绑 → `_reset`（hadSubscription）→ 通知 → 隐藏；关系统告警 → `_getAlertsOn()` false → 隐藏。
- headless 冒烟 `import('./lib/client.js')`：模块解析成功，仅因无 DOM `window is not defined` 止步 —— 符合 Web client bundle 预期（非改动引入错误），
  需在 GUI 运行时加载。
- 浏览器完整显隐验证受环境限制（主力 3080 需要随机 token 且禁重启主力；独立沙箱缺 `dsh-flash` provider 无法呈现 order:62 行），故以代码级一致性 + 语法核验为准。

### 遵循约定
- 未改主力 profile / 未动用户 dsh-flash 重构文件；未设 `sandbox_permissions`（审批已禁用）。
- 沙箱 `sb-ctx-mon` 为一次性验证 profile，已按其用途可复用或清理，与主力隔离。

## 会话：模型最后一段输出是疑问句时，自动继续跳过本次补发、等待用户回答

### 需求与用户确认
- 探索审计 `dsh-flash-ctx-mon` 客户端插件自动重试/自动继续逻辑时，用户提出行为期望：**当模型的最后一段文本包含问号（`?` 或 `？`）时，跳过本次的自动发送「继续」，等待用户回答**。
- 经 `ask_user_question` 确认绑定方案：**仅跳过本次补发，守卫保持待命（推荐）** —— 不停止整个会话的自动继续、也不改为 paused；主自动继续偏好不变；下一次回合结束仍按正常规则评估。

### 设计要点
- **判定输入**：`_lastAssistantText`（最近一条完整助手消息文本 = 模型最终输出 = 「最后一段文字」），与 §4 `isHandoffStub` 检查的是同一段文本，符合用户「最后一段文字」的规则。
- **判定函数**：新纯函数 `textHasQuestionMark(text)`，规则是「包含问号」（`indexOf('?')!==-1 || indexOf('？')!==-1`），**不是** endsWith；空/非字符串输入返回 `false`。
- **语义**：只跳过**这一个回合**的自动「继续」；守卫**保持 armed（不解除）**。用户回答后进入新一轮，回合结束再按常规规则判断是否自动继续。跳过不消耗连续预算、不触发退出告警。
- **落地位置**：`_handleTurnEnd` 公共调度点 —— 在 `_armAutoRetry()` / `_activeAutoRetryRecord()` / `remaining<=0` 之后、`_scheduleAutoRetryEmit()` 之前拦截 `if (mustWaitForAnswer) { _publishAutoRetryView(); return }`。这样可重试结束（error/interrupted/max-tokens）与已武装会话的正常完成都在同一点生效。回放路径不调用 `_handleTurnEnd`（`!replay` 守卫），不受影响。

### 已执行操作
- [x] `src-client/auto-retry.js`：新增导出 `textHasQuestionMark(text)`（位于 `isHandoffStub` 与 `isSelfEcho` 之间，`export function` 风格，含 JSDoc 说明）。
- [x] `src-client/factory-body.js`：import 块补入 `textHasQuestionMark`（L60）；`_handleTurnEnd` 计算 `mustWaitForAnswer` 并在调度前拦截跳过本次补发、守卫保持 armed、调用 `_publishAutoRetryView()` 后返回；注释引用 §5「疑问句结尾」。
- [x] `test/auto-retry.test.js`：新增 `describe('textHasQuestionMark', …)`（半角 `?` / 全角 `？` / 空与非法输入 / 无问号文本 共 4 组用例）。
- [x] `node scripts/build-client.mjs` 重建 `lib/client.js`（191.8kb）：bundle 含 `textHasQuestionMark`（L210）与 `mustWaitForAnswer`（L1551、L1569）。
- [x] 更新 CHANGELOG.md Unreleased（新增「疑问句结尾不再自动补发」段）、README.md / README.zh-CN.md（自动继续章节新增「模型提问时停下来等回答」段）、docs/auto-retry-integration-design.zh-CN.md（§5 新增护栏第 9 条）。

### 测试
- [x] `npx vitest run test/auto-retry.test.js`：**44/44**（含 4 个 `textHasQuestionMark` 用例）。
- [x] `node scripts/build-client.mjs` exit 0；bundle grep 复核 `textHasQuestionMark` / `mustWaitForAnswer` 存在。

### 约束遵守
- 仅改动本方文件；未触碰用户 dsh-flash 重构 ` M` 文件；未设置 `sandbox_permissions`。

### 待办
- [ ]（如需要）GUI 浏览器验证：武装会话跑一个以问号结尾的回合 → 本回合不再自动发「继续」、守卫仍待命绿；用户回答后再触发下一个可判定回合仍按常规自动继续。
- [x] 全量 `npx vitest run --pool=threads` 已通过：**98/98**（94 基础 + 4 新增 `textHasQuestionMark` 用例）。

#### 视觉调整（会话追加）
- **闪电图标本体保持原色**：删除自动继续状态下对 `[data-dsh-flash-trigger]` 本体的三态 `color:…!important` 覆盖，闪电图形及其半透明描边回到 dsh-flash 默认配色（不再随自动继续状态变色）；保留外围发光框（绿/橙/红）与 attempt 角标作为状态指示。（用户确认：去掉的是对闪电本体描边的变色，不是外围椭圆框。）
- **继续计数角标字号 9px→10px**：`[data-ctx-mon-autoretry-attempt]::after` 的 `font-size` 由 9px 提到 10px，与 dsh-flash 告警计数角标一致（用户拍板选 10px）。
- [x] 已重建 bundle（191.7kb）并复核：无三态 color 变色规则残留；badge 字号已为 10px、无 9px 残留。
- [x] 全量 `npx vitest run --pool=threads` 仍 **98/98**。

## 会话：已中断/已暂停(paused)会话可重新开启自动继续

### 需求与用户确认
- 用户问：**已中断状态会话为什么无法开启自动继续模式**（观察「开关打不开」）。
- 诊断：`interrupted` 本身是「可重试结束」之一（`error/interrupted/max-tokens`），**不是**被它拦下的；
  真正拦路的是**连续预算耗尽后冻结在 `paused`**（记录仍 `armed: true`，`remaining<=0`）——
  旧 `_armAutoRetry` 只在 `!rec.armed` 时才重新播种预算，导致开关/继续词对 paused 都是**静默空操作**；且 resident 面板 `armDisabled` 对 paused/stopped 一律禁用。
- 经 `ask_user_question` 确认修复方向：**允许把已暂停(paused)的会话重新武装（推荐）** —— 显式用户动作重新播种预算并解除 paused，保留「预算防烧钱」护栏。

### 已执行操作
- [x] `src-client/factory-body.js`：
  - `_armAutoRetry(force)`：新增 `force` 分支 —— `armed && paused`（预算耗尽）时清掉 `paused`/`pending`/`nextEmitAtMs`/`backoffLevel`/`cooldownUntil`/`lastRequestId`/`echoedAt`，把 `remaining` 重新播种为新的 `autoRetryMaxConsecutive`，并更新 doc 注释。
  - 显式用户路径（公共 `armAutoRetry`、`_autoArmOnContinue`）带 `force=true`；
    `_handleTurnEnd`（可重试结束自动再武装）与重绑时按持久化偏好恢复**不带 force** —— 被挂起会话不会自行复活。
  - `armDisabled` 改为：仅无 view/source、`scheduled`（已排程）、或已 armed 且仍有预算时禁用；`stopped` 与 `paused` 均可点「立即武装」重新开启。
- [x] `node scripts/build-client.mjs` 重建 `lib/client.js`（183.7kb）：bundle 含 `force && rec.paused` 再武装分支、新 `armDisabled`、`_armAutoRetry(true)`。
- [x] 更新 CHANGELOG.md Unreleased（新增「被预算挂起的会话可重新开启」段 + internal）、README.md / README.zh-CN.md（paused 段：显式重新开启并重播预算）、docs/auto-retry-integration-design.zh-CN.md（§5 新增 5c）。

### 测试
- [x] `npx tsc -p tsconfig.json --noEmit`（exit 0）。
- [x] `npx vitest run --pool=threads`：**94/94**。
- [x] `node scripts/build-client.mjs` exit 0。

### 约束遵守
- 仅改动本方文件；未触碰用户 dsh-flash 重构 ` M` 文件；未设置 `sandbox_permissions`。

### 待办
- [ ]（如需要）GUI 刷新验证：把预算烧尽挂起的会话拨「自动继续」开关（或点「立即武装」）→ 状态从红色 paused 回到绿色待命并继续自动补发；未武装/已武装会话行为不受影响。

## 会话：（未提交待续）去掉「已退出自动继续」手动停止退出告警

### 需求与用户确认
- 用户看到退出告警「已按你的操作停止自动继续（会话 …，工作区 …）」，认为**没信息量**，要求**去掉这条告警**。
- 经 `ask_user_question` 确认：**仅 manual（推荐）** —— 只去掉**手动「停止自动继续」**的退出 info 弹窗；**budget（连续补发达上限 → paused）**的退出告警保留。
- 边界：**手动停止的解除行为本体保留** —— `disarmAutoRetry('manual')` 仍照常关闭守卫，只是不再弹 info 提醒。

### 已执行操作
- [x] `src-client/factory-body.js`：
  - `AUTO_RETRY_EXIT_REASONS` → `['budget']`（删 `'manual'`），更新注释：手动停止是显式用户动作、不言自明，静默站下；仅预算耗尽在无任何用户操作时弹告警。
  - `autoRetryExitedReasonKey` 收敛为单分支（恒返回 `autoRetryExitedReasonBudget`），并更新 doc 注释。
  - 删除 `autoRetryExitedReasonManual` i18n 键（zh+en）。
  - 更新 `_noteAutoRetryExit` / `_disarmAutoRetry` / 快速开关 manual-off 处的注释（不再提示 manual 会弹退出告警）。
- [x] `node scripts/build-client.mjs` 重建 `lib/client.js`（182.8kb）：bundle 含 `AUTO_RETRY_EXIT_REASONS=["budget"]`、`autoRetryExitedReasonBudget`，且无 `autoRetryExitedReasonManual` / 中文「已按你的操作停止自动继续」 / 英文 "Stopped by your action — auto-continue off" 残留。
- [x] 更新 README.md / README.zh-CN.md（退出告警段落：仅 budget 弹告警带定位；手动停止不弹）、CHANGELOG.md Unreleased（新增「手动停止不再弹退出告警」段 + internal 修订）、docs/auto-retry-integration-design.zh-CN.md（§5 5b 修订说明）。

### 测试
- [x] `npx tsc -p tsconfig.json --noEmit`（exit 0）。
- [x] `npx vitest run --pool=threads`：**94/94**（tokens 12 + skill-detect 11 + ctx-window 15 + auto-retry 40 + unfinished-turn 16）。
- [x] `python`/全量 build：`node scripts/build-client.mjs` 与 `npm run build` 均 exit 0；bundle grep 复核无 manual 退出告警残留。

### 约束遵守
- 仅改动本方文件（src-client/factory-body.js + lib/client.js + README×2 + CHANGELOG + docs design + progress/task_plan）；未触碰用户 dsh-flash 重构 ` M` 文件；未设置 `sandbox_permissions`（本会话策略 danger-full-access、审批禁用）。

### 待办
- [ ]（如需要）GUI 浏览器刷新验证：手动「停止自动继续」不再弹 🔁 退出告警；连续补发达上限仍弹（budget，带定位后缀）。

## 会话：（未提交待续）直接武装「继续」词 + 正常结束不再解除守卫

### 当前位置
> 下方是已完成的直接武装改造与正常结束不解除守卫（settled 退出移除）摘要。

### 需求与用户确认
- 用户要求：**只要用户手动输入 继续 / continue / resume 等消息，就自动打开自动继续模式；不再弹窗让用户再次点击确认**。
- 用户要求：**去掉正常结束这个退出条件** —— 经 `ask_user_question` 确认选择 **方案 1「改为：正常结束也自动继续」+ 选项 (A)「仅已武装会话」**：已武装会话的回合正常收尾**保持武装**、继续待命补发；未武装会话的回合正常收尾**保持未武装**（不会被被动武装，输入继续词入口保留）。

### 已执行操作
- [x] `src-client/factory-body.js`：`_matchesContinueWord` 新增 `resume` / `res`（整词匹配，`继续`/`continue`/`cont` + 配置文本保持）。
- [x] `_maybePromptAutoRetry` → 改名 **`_autoArmOnContinue`**：不再设置 pending / 冷却 / bridge 转发，命中裸继续词时直接 `_armAutoRetry()`（武装幂等；调用点仍先短路已武装会话）。
- [x] **全量移除询问/确认管线（非仅禁用）**：`_continuePromptBridge` / `_continuePromptPending` / `_continuePromptAt` / `CONTINUE_PROMPT_COOLDOWN_MS` 声明；`_armAutoRetry` 内的 pending 回收块；provider `poll()` 的 offer 告警块（`ctx-auto-continue-offer-<ts>` 及其 `auto-continue-enable/decline` 两个 action）；`_flushOfferPoll` / `_promptHandler`；provider `start()` / `stop()` 的 bridge 接线；`_reset()` / `_applyInner()` / `dispose()` 的 pending 清理；两组 `continuePrompt*` i18n 键（zh+en 各 6 条，含 Close/Armed）。
- [x] **正常结束不再解除守卫（settled 退出移除，全量删除）**：
  - `_handleTurnEnd` 重写：retryable → `_armAutoRetry()`；settled → **已武装** 会话保持武装走统一尾部继续待命、**未武装** 会话直接 `return`（不 disarm、不被动武装）；统一尾部处理 `remaining<=0` 冻结 `paused`（`_noteAutoRetryExit('budget')`）或 `_scheduleAutoRetryEmit()`。
  - `AUTO_RETRY_EXIT_REASONS` → `['manual', 'budget']`（删 `'settled'`）。
  - `autoRetryExitedReasonKey` 删 settled 分支（防御性未知原因默认回退到 budget/“auto-continue stopped”文案，结构性不可达）。
  - 删除 `autoRetryExitedReasonSettled` i18n 键（zh+en）。
- [x] `node scripts/build-client.mjs` 重建 `lib/client.js`（183.1kb）：bundle 含新 `_handleTurnEnd`（retryable→arm；settled→已武装保持 / 未武装 return；统一尾部 budget-freeze + schedule），且无 `settled`（退出场景）/ `autoRetryExitedReasonSettled` / `_maybePromptAutoRetry` / `_continuePrompt*` / `continuePrompt*` / `auto-continue-offer` / `_flushOfferPoll` 残留（`unsettled` 指示器计数与此无关，属另一功能）。
- [x] 更新 README.md / README.zh-CN.md（自动继续章节：正常收尾不再解除守卫）、CHANGELOG.md Unreleased、design 文档（§4 状态机 / §5 护栏）、findings.md（`_handleTurnEnd` 描述）。

### 测试
- [x] `npx tsc --noEmit`（exit 0）。
- [x] `npx vitest run --pool=threads`：**94/94**（tokens 12 + skill-detect 11 + ctx-window 15 + auto-retry 40 + unfinished-turn 16）。
- [x] bundle grep 复核（上述残留清零）。

### 约束遵守
- 仅改动本方文件（src-client/factory-body.js + lib/client.js + README×2 + CHANGELOG + docs design + findings + progress/task_plan）；
  未触碰用户 dsh-flash 重构 ` M` 文件。
- 纯闭包/`var` 风格；新增行为有守卫护栏（连续预算默认 4 次冻结 paused + 手动「停止」彻底关闭），非无限无人空转。

### 待办
- [ ]（如需要）GUI 浏览器验证：未武装会话输入「继续」即刻开启且无确认弹窗；已武装会话跑一个正常回合后自动继续保持开启。

---

## 会话：2026-11-14（快捷面板「自动继续」开关：落到弹窗通知下方 + 修正图标 + 去掉配置按钮 + 随主开关显隐）

### 需求与用户确认
- 用户反馈①：快捷面板里「自动继续」开关 **没有显示**，只有打开的配置（可视化调整）
  页面里才看得到。澄清：**开关应显示在快捷面板中**。
- 用户初次确认方案：开关**常驻始终显示**（开=arm / 关=stop 当前会话）——后经多轮反馈收敛为：
  **落在 弹窗通知 开关下方**、**去掉多余 ⚙ 配置按钮**、**系统告警总开关关闭时整行隐藏**。
- 用户反馈②（第一轮修复后）：**icon 仍没正确显示**。
- 用户反馈③：**自动继续 放到 弹窗通知 开关下面**。
- 用户反馈④：**自动继续 咋多出了个配置按钮** → 去掉 `config`。
- 用户反馈⑤：**系统告警总开关关闭时 自动继续 没有隐藏** → `visible` 改为 `_getAlertsOn()`。

### 根因（两处，均已对照 dsh-flash 客户端源码 `_ICON_PATHS` / `_switchIcon` 实证）
1. **开关不显示**：`registerSwitch({ id: RUNNER_QUICK_KEY … })` 原 `visible: _getRunnerActive()`
   只在当前会话 auto-retry 处于 armed/scheduled/paused 时渲染开关行；stopped（默认）时不渲染。
2. **图标不显示**：开关 `icon: 'refresh'` 不在 dsh-flash 的 monochrome 字形集 `_ICON_PATHS`
   （共有 sliders/blocks/doc/pin/ruler/eye/close-on-blur/rail/theme/palette/expand/more/bell/
   toast/globe/link/log/chip/**message**/signal/queue/clock/shield/bot/play/pause/scroll/plus，
   没有 refresh）。`_switchIcon` 对未知名字走 `if (!paths) return h('span',{style},icon)`，
   把字面量 "refresh" 当纯文本渲染 —— 正是「图标没正确显示」的现象。
   （上下文监控开关用 `icon:'message'`，在集合内，所以显示正常。）

### 已执行操作
- [x] `src-client/factory-body.js`：① `icon: 'refresh'` → `icon: 'scroll'`（集合内，语义≈继续，
      且与 message 区分；注释说明为何不能用 refresh）；② `order: 60` → `62`（把开关挪到
      「弹窗通知」Toast 开关正下方：cluster 内按 order 升序，57 系统告警 / 59 上下文监控 /
      61 弹窗通知 / 62 自动继续，位于 80/81 主机滑杆之上）；③ 去掉 `config` 字段（dsh-flash
      对 ON 且带 config 的 toggle 会在行内渲染 ⚙ 配置按钮，该入口只属于上下文监控开关）；
      ④ `visible: true` → `visible: () => _getAlertsOn()`（系统告警总开关关闭时随之隐藏，
      与上下文监控开关一致）。
      `_getRunnerActive()` 仍用于 `getValue`（选中态实时反映 armed/scheduled/paused）。
- [x] `node scripts/build-client.mjs` 重建 `lib/client.js`（183.2kb）：bundle 内 `icon: "scroll"`、
      `order: 62`、无 `config`、`visible: function(){ return _getAlertsOn() }` 均已落库；
      无陈旧 `icon:"refresh"` / `order: 60` / 自动继续上的 `config`。
- [x] 更新 README.md / README.zh-CN.md 开关章节说明。

### 测试
- [x] `npx tsc --noEmit`（exit 0）、`npx vitest run --pool=threads`（94/94）、bundle grep 复核。

### 约束遵守
- 仅改动本方文件（src-client/factory-body.js + lib/client.js + README×2 + progress/task_plan）；
  未触碰用户 dsh-flash 重构 ` M` 文件。

### 待办
- [ ]（如需要）提交本轮改动；GUI 浏览器验证：快捷面板系统告警下顺序为 系统告警 → 上下文监控 →
      弹窗通知 → **自动继续**（无 ⚙ 配置按钮、图标单色 scroll；**系统告警总开关关闭时整行隐藏**，
      重新打开后自动继续随即出现）。

---

## 会话：2026-11-14（退出告警带定位 + 人工输入不再退出自动继续）

### 当前状态
- **阶段：** 已完成 —— 两处行为修改，三门口令通过，文档同步。

### 需求与用户确认
- 需求①：**「已退出自动继续」弹窗要展示工作区 + 会话信息**，方便用户定位是哪个上下文退出了。
- 需求②：**检测到人工输入不作为退出自动继续的条件**（此前人工输入到手即 `_disarmAutoRetry('human')` 清零退出，现改为保持 armed、不消耗连续预算）。

### 已执行操作（本会话累计）
- [x] **i18n**：`zh`/`en` 字典各新增定位后缀键（`autoRetryExitedLocSid/LocWs/LocSep/LocOpen/LocClose`，均含 `{value}` 占位）；删除已死的 `autoRetryExitedReasonHuman`（zh+en 两行）。
- [x] `autoRetryExitedReasonKey()` 移除 `'human'` 分支。
- [x] 新增 `autoRetryExitedLocate(sessionId, workspace)` 纯辅助：按可用信息拼装定位后缀 `（会话 <sid>，工作区 <cwd>）`，无信息返回空串。
- [x] token-source 闭包新增 `_sessionWorkspace(sessionId)`（读 `_sessions.list.getSnapshot().byId[sid].cwd`，null-safe）。
- [x] `_noteAutoRetryExit()` 记录 `workspace: _sessionWorkspace(sid)` 随 `_autoRetryExitedPending` 一并带上。
- [x] provider `poll()` 的 exited info 告警 message 末尾追加定位后缀（reason 文本 + locate）。
- [x] `AUTO_RETRY_EXIT_REASONS` 移除 `'human'`。
- [x] `_handleUserMessage()`：非自身回显的人工输入分支 `_disarmAutoRetry('human')` → **保持 armed 空操作**（守卫仅在 settle/budget 或显式「停止」时退出）。
- [x] 同步文档：`docs/auto-retry-integration-design.zh-CN.md`（§2/§4/§5 修订 + 新增 §5b 定位说明）、`README.md`、`README.zh-CN.md`。

### 测试结果（2026-11-14 实测）
- [x] `npx tsc --noEmit`：exit 0。
- [x] `npx vitest run --pool=threads`：**94 passed (94)**（tokens 12 + skill-detect 11 + ctx-window 15 + auto-retry 40 + unfinished-turn 16）。
- [x] `node scripts/build-client.mjs`：lib/client.js 重建 OK（187.0kb）；bundle 含 `autoRetryExitedLocate`/`_sessionWorkspace`，且无 `disarming auto-retry` / `autoRetryExitedReasonHuman` 残留。

### 约束遵守
- 仅改动本方文件（src-client/factory-body.js + lib/client.js + docs + README×2 + progress/task_plan）；未触碰用户 dsh-flash 重构 ` M` 文件。
- 沿用纯模块/闭包风格，环境守卫仍用 `var`、无箭头/模板串。

### 待办
- [ ]（如需要）提交本轮改动（src-client + lib + docs + README + 规划文件）；GUI 浏览器验证退出告警渲染与定位后缀。

---

## 会话：2026-11-12（复用 dsh-flash 信息告警弹窗询问「开启自动继续」）

### 当前状态
- **阶段：** 已实现 —— 自定义 `ContinuePromptModal` 完全移除，改为由 context alert provider 向 `dshFlashAlerts` 注册表发布一条 **info 级告警**（🔁「开启自动重试？」），复用 dsh-flash 自己的 toast/detail 弹窗承接「开启自动继续 / 暂不」选择。三门口令通过。

### 需求与用户确认
- 用户要求：**复用信息级别告警弹窗来询问用户是否开启自动继续，而不是自定义的弹窗。**
- 用户通过 `ask_user_question` 确认三项：
  1. 路线 = 按 provider 注入 info 告警（复用 dsh-flash 现有 toast/detail 弹窗，action 按钮「开启自动继续」「暂不」）。
  2. 自定义 `ContinuePromptModal` = 完全移除。
  3. 常驻指示器（armed/paused 状态 + flash 图标开关）= 保留（与询问弹窗是独立功能）。

### 已执行操作（本会话累计）
- [x] 在 `createSessionContextProvider.poll()` 尾部注入 continue-offer 告警：
  - id `ctx-auto-continue-offer-<at>`（时间戳后缀 → 每次手动继续独立，dismiss 只影响当次；不记录冷却）。
  - severity `info`、icon `🔁`、dismissible、title=`continuePromptTitle`、message=`continuePromptBody`。
  - actions：`auto-continue-enable`（primary，绿色语义）→ `_activeTokenSource.armAutoRetry()` + 清 pending + 立即 re-poll（`{message: continuePromptArmed, close:true}`）；`auto-continue-decline`（「暂不」）→ 记录 `_continuePromptAt[sid]=Date.now()` + 清 pending + 立即 re-poll（`{message:null, close:true}`）。
  - registry 对 genuinely-new id 才弹 toast，重复 emit 同 id 保持安静。
- [x] token source 返回对象新增 `getSessionId()`；`_reset()`（每次会话切换/重绑/stop 时执行）内 `_continuePromptPending=null`，杜绝旧会话 pending 泄漏到新会话。
- [x] provider 内新增 `_flushOfferPoll()`（清 timer + 立即 `poll()` re-emit）与 `_promptHandler`（bridge handler，按引用保存在 `stop()` 中按身份清空）。
- [x] provider `start()` 安装 `_continuePromptBridge.handler = _promptHandler`（数据层 → provider 的即时刷新通道）；`stop()` 按身份清空。
- [x] **完全移除** `ContinuePromptModal` 组件、`CONTINUE_BTN`、`openContinuePrompt`、`closeContinuePrompt`、`_continuePromptRoot`/`_continuePromptHost` 声明，及 `_applyInner` 里的 `_continuePromptBridge.handler = openContinuePrompt` 与 `dispose()` 里的 `closeContinuePrompt()`。
- [x] 语义保留：`_maybePromptAutoRetry` 的 guards（已武装短路 / `_matchesContinueWord` / 按会话冷却 `_continuePromptAt`）与设置 pending 逻辑**零改动**；「暂不」记录冷却、普通 dismiss 不记录冷却的对账保持正确。
- [x] 保留 `_continuePromptBridge`/`_continuePromptPending`（重定位为数据层 → provider 通道），常驻指示器未动。

### 测试结果（2026-11-12 实测）
- [x] `npx tsc --noEmit`：exit 0。
- [x] `npx vitest run --pool=threads`：Test Files 5 passed (5)，**Tests 80 passed (80)**（tokens 12 + skill-detect 11 + ctx-window 15 + auto-retry 26 + unfinished-turn 16）。
- [x] `node scripts/build-client.mjs`：lib/client.js 重建 exit 0；bundle 含 `ctx-auto-continue-offer` 且无任何已删符号（`openContinuePrompt/closeContinuePrompt/ContinuePromptModal/_continuePromptRoot/_continuePromptHost`）残留。

### 约束遵守（用户红线）
- 复用 dsh-flash 注册表信息级告警弹窗，不再自造 React modal。
- `_maybePromptAutoRetry` 语义与冷却对账保持不变；未改动的 ` M` 文件（package.json、README×2、docs/auto-retry-integration-design、docs/tcgbp yml）未触碰。
- 不设置 `sandbox_permissions`；无破坏性 checkout。

### 待办
- [ ]（如需要）GUI 浏览器验证 info 告警弹窗实际渲染与续提互动（受鉴权 / 无真实中断会话限制，机器可验证门为上方三项）。

---

## 会话：2026-11-12（open-turn watchdog / unsettled 指示器）

### 当前状态
- **阶段：** 交付验证中——open-turn 记账 + watchdog 过期提醒进入 flm 后已完成接线，三门口令通过，文档更新中。

### 已执行操作（本会话累计）
- [x] 新增纯模块 `src-client/unfinished-turn.js`（`makeLedger` / `noteOpenTurn` / `noteClosedTurn` / `openTurnsOf` / `hasOpenTurn` / `openTurnAfter` / `openTurnAgeMs` / `clearOpenTurns` / `unsettledTurnsAt` / `isUnsettledAndStopped`），测试 `test/unfinished-turn.test.js`（16 用例）。
- [x] **修复跨函数 ReferenceError**：`getUnsettledTurns` / `dismissOpenTurns` 原在 `createSessionSkillTracker` return 对象内引用仅 token-source 闭包声明的 `_openTurnLedger`。已把两者迁到 `createSessionEventTokenSource` return 对象（`_openTurnLedger` 唯一声明于该闭包）。
- [x] 接线 `_publishUnsettledView()`：turn/start 后、turn/end 后、history-replace 清当前 session 后（L1838 `clearOpenTurns` 之后）、`dismissOpenTurns` 内、每次 `source.start` 的 bind 后。
- [x] Bridge 指示器：module-level `_unsettledStore`（`{notify}`）在 `_applyInner` 时装填并 prime（读 `_activeTokenSource.getUnsettledTurns()`），dispose 清空 + `_clearUnsettledDomIndicator()`；`_ensureUnsettledIndicatorStyle` / `_syncUnsettledDomIndicator` / `_clearUnsettledDomIndicator` 照 auto-retry 指示器模式（`html[data-ctx-mon-unsettled] [data-dsh-flash-trigger][data-ctx-mon-unsettled-count]::after` 红色计数 pill，stylesh `ctx-mon-unsettled-indicator` 惰性注入）。
- [x] overlay 读快照路径定案：经 `_activeTokenSource.getUnsettledTurns()`（token-source return 对象），非 `_activeSkillTracker`。
- [x] 产出 `docs/detecting-unfinished-session.zh-CN.md`（open-turn accounting / watchdog timeout / owning-handle-loss；只提醒不自动续）。

### 约束遵守（用户红线）
- 只提醒、绝不 auto-continue（返回 control 给用户，防 hard interrupt 重复计费）——与 auto-retry 的 auto-continue 相反。
- 不轮询 `agent/status` / `agent`；不新增 session event `type`；只用已文档化扩展点。
- 纯模块优先（对齐 `auto-retry.test.js`），watchdog 语义来自 `unsettledTurnsAt(ledger, now, grace=60000)`。

### 测试结果（2026-11-12 实测）
- [x] `npx tsc --noEmit`：exit 0。
- [x] `npx vitest run --pool=threads`：Test Files 5 passed (5)，**Tests 78 passed (78)**（tokens 12 + skill-detect 11 + ctx-window 15 + auto-retry 24 + unfinished-turn 16）。
- [x] `node scripts/build-client.mjs`：lib/client.js 重建 exit 0。

### 待办
- [ ]（如需要）在 GUI 浏览器验证 resident badge 实际渲染（受鉴权 / 无真实中断会话限制，机器可验证门为上方三项）。
- [ ] 提交本轮改动（src-client 变更 + lib + docs + 测试 + 规划文件）。

---

## 会话：2026-11-10（通读与交付）

### 当前状态
- **阶段：** 5 - 交付（auto-retry 已提交，通读文档定稿，正在向用户交付）

### 已执行操作（本会话累计）
- [x] 通读 src-client/factory-body.js 全量（含 L4063-4097 monitor-context 补读），确立 R/E/S、Modal 结构、provider/token-source/runner 公开 API、i18n、偏好、状态机。
- [x] findings.md 完整落盘（模块结构、加载契约、样式常量、i18n、偏好、TokenSource、告警 provider、auto-retry、Modal 结构、技术决策）。
- [x] 交付物形式与优先级经用户确认：**文档**；auto-retry 先提交后转交通读文档。
- [x] 产出 `docs/overlay-type-shapes.zh-CN.md`（§1-§7 定稿，14780B），§2 含 R/E/S 三常量与 Modal 通用骨架真实值，§6 跨文件复用清单。

### 本会话关键事件（git / 构建）
- [x] auto-retry 提交 `0c9c423`（runner 基座）+ `a8cd61f`（resident auto-retry glow indicator + continue-prompt modal；将 localStorage 键改为 `dsh-flash:system-alerts`）。
- [x] **误操作记录**：中间误对 factory-body.js / lib/client.js 执行 `git checkout --`，丢弃用户在共享 checkout 并发改写的 dsh-flash 重构改名（dockFlashAlerts→dshFlashAlerts、dock-flash:ready→dsh-flash:ready）。已与用户确认方案为「恢复它们到 dsh-flash 并同步 lib」。
- [x] 恢复完成：factory-body.js 7 处服务名/事件名 + 1 处注释已改回 dshFlashAlerts / dsh-flash:ready；`pnpm build:client` 重建 lib/client.js 与其正式同步；两文件 grep 均无 `dockFlashAlerts`/`dock-flash:ready` 残留。
- [x] 工作区其余 ` M`（package.json、README×2、docs/auto-retry-integration-design、docs/tcgbp__dsh-flash-ctx-mon.yml）为**用户 dsh-flash 重构**，按用户指示不处理、不提交。

### 测试结果（2026-11-10 实测）
- [x] `npx vitest run --pool=threads`：Test Files 4 passed (4)，**Tests 62 passed (62)**（tokens 12 + skill-detect 11 + ctx-window 15 + auto-retry 24）——与文档 §7 声明一致。
- [x] `node scripts/build-client.mjs`：lib/client.js 重建 exit 0。
- [x] `npx tsc --noEmit`：exit 0。

### 待办
- [ ] 向用户交付 `docs/overlay-type-shapes.zh-CN.md`（核心交付物）。
- [ ] 告知用户：dsh-flash 重构的 factory-body/lib 已按其确认恢复并同步 lib；其余重构文件由其自行收尾。

### 错误
| 错误 | 解决方案 |
|------|---------|
| 误 checkout 丢弃用户 dsh-flash 改名 | 恢复 + build:client 同步 lib（用户确认） |
| vitest forks pool 失败（Win 沙箱） | 改用 --pool=threads，62/62 通过 |

---

## Part 3：修复「flash 图标触发位置改变 → 自动继续计数完全消失」（2026-11-19）

### 现状
- **目标达成**：位置切换后（绑定成功时）计数角标 / rearm chip 恢复显示。
- **根因**：dsh-flash `applyTrigger()` 位置切换总现 `unmountOverlayTrigger()` + `mountOverlayTrigger()`，末尾 `document.body.appendChild(el)` 重建全新 trigger button → 无 ctx-mon stamp 属性、无切换后事件 → badge(`::after`)/rearm chip 随旧按钮一起消失，且没有新 publish 来重画。

### 已执行（src 与 lib 同步，六符号双写一致）
- [x] `src-client/factory-body.js`（scope-1，`_clearAutoRetryDomIndicator` 后 L998-1052）新增：
  - `var _triggerRepaintObserver = null` + `var _triggerRepaintPending = false`
  - `_isTriggerMutation(m)`：仅当 `addedNodes`/`removedNodes` 直接含 `[data-dsh-flash-trigger]`（或其后代）时返回 true —— 位置重建必命中，忽略 trigger 内部 chip 增删避免递归。
  - `_syncTriggerRepaint()`：读 `_activeTokenSource.getAutoRetryView()` → `_syncAutoRetryDomIndicator(view)`（重 stamp attempt 属性 + paused 时 `_placeAutoRetryRearm(true)` 重插 chip）；非绑定/stopped 时由 sync 内部自然清空，符合「未绑定即隐藏」。
  - `_ensureTriggerRepaintObserver()`：幂等启动（`MutationObserver` observe `document.body` `{childList,subtree}`，防抖 rAF+50ms setTimeout 兜底，`typeof` guard + try/catch）；apply 时（L4693）调用。
  - `_stopTriggerRepaintObserver()`：disconnect + 复位 pending；`dispose()`（L4922）调用。
- [x] `node scripts/build-client.mjs` → lib/client.js（173.3kb）exit 0；src↔lib 六符号出现次数逐一相等（8/8、2/2、2/2、3/3、2/2、5/5）。

### 验证结果
- [x] `npx vitest run --pool=threads`：**98 passed (98)** —— 观察器在 node 无 `document` 下经 guard 安全跳过，未破坏模块加载。
- [x] src / lib 两侧 `node --check` 均 exit 0。
- ⚠️ **自动化边界**：沙箱 `sb-ctx-mon` 缺 LLM provider，headless 冒烟会卡在等待回答无法自动完成；本次改动零 server 影响（纯 client DOM），语法 + 全量测试为当前最强自动验证。**完整浏览器级验证（位置切换后 badge/chip 恢复）需 GUI**，用户应在主力 web 里重启后按需确认。

### 错误（Part 3）
| 错误 | 解决方案 |
|------|---------|
| `_isTriggerMutation` 初版检测 `m.target`，chip 增删（target=trigger host）误判重建 | 改为只查 added/removed 是否含 trigger 根 |
| `requestAnimationFrame` 无 guard，受限环境卡 pending | 加 `typeof requestAnimationFrame === 'function'` guard |

---

## 会话：2026-11-20（「本轮对话判定」按计数重置门控）

### 请求
> "本轮对话判定 弹窗信息 只有当自动继续计数被判定需要重置时才展示"

**释义（已选定）**：「计数被判定需要重置」＝本回合结束逻辑真正**终态改动**了自动继续连续计数：
(a) 可重试结束从 idle 全新再武装（预算重新播种），或 (b) 正常收尾把整轮运行 stand down（计数归零）。
问答式收尾与运行中途的一般继续不触碰计数 → 抑制弹窗。

### 实现（src 与 lib 双写）
- [x] `src-client/factory-body.js` `_handleTurnEnd` 改为返回 **boolean reset 标志**：
  - 可重试分支记 `before`/`beforeArmed`，仅当 `!beforeArmed`（从 idle 全新播种）置 `reset=true`，随后照旧落入公共门控 —— 保留了原始 fall-through（fresh-arm 若同时 mustWaitForAnswer 只跳过本次发射、附带 reset 标志；修复了首版错误地强制 `_scheduleAutoContinueEmit()` 的回归）。
  - 正常收尾分支：`prearmed && armed && !paused` → `_disarmAutoContinue('settled', true)`（静默）并 `return true`（归零=重置）；否则 `_publishAutoContinueView(); return false`（守卫从未武装则无计数可重置 → 静默）。
  - 问答/预算耗尽/命中预算门控/异常 → `return false`（不动计数器）。
- [x] 调用方（verdict writer L2296）现在 `var verdictReset = _handleTurnEnd(reason)`，仅当 `verdictReset` 才 `_classifyTurnEnd` 并排队 `_turnVerdictPending`。发射器 once-only / replay-silent 语义（`_turnVerdictPending` 冷却、`if(!rec||rec.replay)`）与 `_classifyTurnEnd` 返回值均未改动。

### 验证
- [x] `npm run build`（tsc + build-client）exit 0，lib/client.js 184.5kb 重建并含 `verdictReset` 门控（L1489/L1788）。
- [x] `npm test`（vitest run）：**98/98** 通过。
- [x] `node scripts/verify-config-volatile.mjs dist/index.js`：**35/35** 通过。
- ⚠️ GUI 已被 401 认证门禁永久阻断，无法浏览器级验证；本次改动纯 client，语法 + 全量测试为最强自动验证。

### 提交
- [x] `36ca282` "context-mon: gate 本轮对话判定 toast on auto-continue counter reset"（lib/client.js + src-client/factory-body.js，96 增/48 删）。

### 同步文档
- [x] CHANGELOG.md Unreleased 新增本条目。
- [x]（README / docs design 是否需要？）── 门控属行为细节，CHANGELOG 已记录；若需可补 design §5。

---

## 会话：检测到用户发裸「继续」词并开启自动继续后，弹一条 info 告警

### 需求
- 用户原话：「检测到用户发 继续 从而为会话开启自动继续之后弹出一个告警信息吧 展示检测到的用户输入和开启后的状态 如预算信息」。
- 即：当用户在会话中发送裸「继续」词（`继续` / continue / cont / resume / res，或配置的 `autoContinueText` 全消息命中）使该会话**从未武装状态**开启自动继续后，
  弹出**一条** info toast，展示：检测到的用户输入（匹配到裸词的整条消息文本）+ 开启后的状态（预算 maxConsecutive / remaining 等）。

### 实现（src-client/factory-body.js）
- 新增模块级 `_autoContinueArmedPending`（声明区，置于 `_autoContinueExitedPending` 旁），
  作为「已开启」告警的 data-layer → provider 待发通道，语义与 `_autoContinueExitedPending` 完全镜像（claim 一次置 null，只发一次）。
- **writer**：`_autoArmOnContinue`（用户消息 handler 判 `!rec.armed` 后、裸词命中、`_armAutoContinue(true)` 之后）──
  仅当 `opened.armed` 为真（确实成功开启）才写 pending：
  `{ sessionId, text(检测到的整条消息), at, workspace(_pathBase(_sessionWorkspace)), sessionName(_sessionDisplayTitle),
     maxConsecutive, remaining, paused, scheduled }`。定位字符串在数据层浅作用域（可安全引用顶层 helper）预解析后才压入。
- **reader**：`poll()` 新增「Auto-continue opened by continue word」消费块（插在 "Session exited auto-continue" 块之后、turn-verdict 块之前）：
  按 `armedPending.sessionId === tokenSource.getSessionId()` 匹配当前会话 → 命中置 null → `alerts.push` 一条 `severity:'info'` toast
  （id `ctx-auto-continue-armed-{at}` 保唯一，icon 🔁）。message 闭包只捕 poll 内预解析好的局部 plain string
  （`armedPending`、`armedLoc`）与 `t()`，**不引用顶层 helper**，规避 esbuild 跨 scope 重命名的 `_pathBase is not defined` 崩溃
  （`autoContinueExitedLocate(...)` 的调用在进入闭包前就解析为 `armedLoc` 局部变量）。
- 新增 i18n：zh `alertAutoContinueArmed`『已开启自动继续』、`autoContinueArmedInput`『检测到输入“{value}”，已为本会话开启自动继续』、
  `autoContinueArmedBudget`『（预算 {remaining}/{max}）』；en 同三键（'Auto-continue turned on' / 'Detected input "{value}" …' / ' (budget {remaining}/{max})'）。
- **不引入冷却**：开启是用户显式裸词动作、每次完整消息间隔足够长，借用 exited 的 60s 冷却反而会吞掉用户预期中的开启反馈。

### 触发语义（不触碰既有 disarm 路径）
- 仅「裸词开启」触发；已 armed 的会话 `_autoArmOnContinue` 提前 return，不会重复吐 toast。
- 退出/收尾/预算门控等所有 disarm 逻辑原样不动；exited 告警通道独立于新通道。

### 验证
- [x] `npm run typecheck` exit 0。
- [x] `node scripts/build-client.mjs` exit 0，lib/client.js 192.9kb 重建；bundle 已含 `ctx-auto-continue-armed-`、`alertAutoContinueArmed`、`autoContinueArmedInput`、`autoContinueArmedBudget`（grep 7 处命中）。
- [x] profile `web` 的 `node_modules/dsh-flash-ctx-mon` 为 Junction → 当前 checkout，GUI 刷新即加载新 bundle。
- ⚠️ GUI 3080 被 401 认证门禁阻断，无法浏览器级交互实测；沿用 typecheck + build + grep 收尾。

### 追加（未提交）：预算展示改为单值「{max} 次」
- 用户在 GUI 实测确认 toast 弹出正确（显示「(预算 4/4)」）。随后指出：刚开启的新会话 remaining 与 max 必然相等，「4/4」分数冗余。
- [x] `autoContinueArmedBudget` 文案由「（预算 {remaining}/{max}）」→「（预算 {max} 次）」、en 由 '(budget {remaining}/{max})' → '(budget {max})'；
  `poll()` 消费块 message 闭包去掉 `{remaining}` 的 `.replace`（保留 writer 数据结构字段，仅 UI 不展示）。
- [x] `pnpm run typecheck` exit 0；`node scripts/build-client.mjs` 重建 192.8kb；grep 确认 bundle 仅含 `{max}` 替换（L2767），无 `{remaining}` 残留。
- [x] `pnpm test` **98/98** 通过。

