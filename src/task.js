import { LABELS, SUCCESS } from './session.js'
import { outputs } from './candidates.js'

export function startTask(request, minutes, previous) {
  return {
    request, goal: '', limits: '', complex: false, allowDelegation: false,
    counts: { delegated: 0, explored: 0, reviewed: 0 },
    phase: 'plan', end: '', next: '固定目标、限制与可验证标准', reason: '',
    version: previous?.version || '', checks: [], evidence: [], serial: 0, checkedAt: 0, attempts: [],
    validationGap: null, lastWrite: 0,
    best: null, stagnant: 0, escalated: false, review: null, running: 0, nudges: 0,
    revision: (previous?.revision || 0) + 1, inherited: previous?.checks || [],
    deadline: minutes ? Date.now() + minutes * 60000 : 0,
  }
}

function requireText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('需要明确填写：' + label)
  return value.trim()
}

export function plan(task, args, projectRule = '') {
  if (task.checks.length) throw new Error('标准已固定。只有用户修改要求才能重新立项。')
  if (!args.checks?.length) throw new Error('至少需要一条可验证的标准。')
  const checks = args.checks.map((item, index) => {
    const { requirement, test, kind, proof, comparison, target } = item
    requireText(requirement, '要求')
    requireText(test, '验证方法')
    if (!!comparison !== Number.isFinite(target)) throw new Error('量化指标必须同时提供比较符和目标值。')
    if (comparison && proof !== 'tool') throw new Error('量化指标必须有实际测量记录。')
    const prior = task.inherited.find(c => c.id === item.reuse)
    if (item.reuse !== undefined) {
      if (!prior || prior.status !== 'pass' || prior.requirement !== requirement ||
          prior.test !== test || prior.kind !== kind || prior.proof !== proof ||
          prior.comparison !== comparison || prior.target !== target) {
        throw new Error('只能复用用户修正前已通过、标准和验证方法均未改变的条目。')
      }
      return { ...prior, id: index + 1 }
    }
    return {
      id: index + 1, requirement, test, kind, proof, status: 'pending',
      ...(comparison ? { comparison, target } : {}),
    }
  })
  const goal = requireText(args.goal, '目标')
  const limits = requireText(args.limits, '限制和用户授权')
  const quotedRule = args.projectRule?.trim()
  if (quotedRule && !projectRule && !forbidsDelegation(quotedRule)) {
    throw new Error('projectRule 只填项目明确禁止委派的原文，暂不需要子任务时请省略。')
  }
  const restriction = forbidsDelegation(task.request) ? '用户明确禁止委派'
    : projectRule || (quotedRule ? '项目规则：' + quotedRule : '')
  const mandatory = args.mandatoryReview === true ||
    /(?:必须|要求|务必)(?:进行|经过|由他人)?独立(?:复核|审核|检查)|高风险|线上扣款|真实(?:支付|扣费|付款)|(?:删除|清空|覆盖)(?:生产|线上)(?:数据|库)/u.test(task.request)
  const visual = args.visual === true ||
    /^(?:绘制|画一|重绘)|(?:设计|生成|制作|做一|开发|美化).{0,28}(?:插画|海报|网站|网页|界面|动画|画面|落地页|视觉稿)/u.test(goal)
  if (visual && !checks.some(c => c.kind === 'open' && ['image', 'video'].includes(c.proof))) {
    checks.push({
      id: checks.length + 1, kind: 'open', proof: 'image', status: 'pending',
      requirement: '实际画面符合用户的主体与风格要求',
      test: '查看成品，指出主体形态、构图、层次或可读性的具体优缺点，不能以功能通过代替。',
    })
  }
  return {
    goal, limits, mandatory, complex: mandatory || !!args.complex, restriction, allowDelegation: !restriction,
    artifacts: outputs(args.artifacts), checks, inherited: [], phase: 'work', nudges: 0,
    next: args.experiment?.trim() || checks[0].test,
  }
}

// A preference to start alone is not a permanent ban. Native Team is a separate switch.
const prohibit = /(?:不能|禁止|不要|不许|不允许|不得|别|不用|不准|无需|勿|不可|严禁|不再|不开|不调用|不使用|不开启|不启用)\s*(?:你|你们)?\s*(?:(?:再|去|主动|自动|私自|擅自|自行|另外|并行|任何|额外|多个|新|手动|调用|使用|启用|创建|派出|打开|启动|开启|开|让|的)\s*){0,6}(?:委派|派工|子(?:智能体|代理|助手)|多智能体|sub[-_ ]?agents?)/iu
const solo = /(?:只|仅)(?:能|许|由)?(?:你|主智能体)?(?:自己|独自|单独)(?:做|完成|处理)|(?:子智能体|委派|sub[-_ ]?agents?)\s*(?:已)?(?:禁止|禁用|不允许|are prohibited|disabled)/iu
const noAgents = /(?:do not|don't|never|no|without|must not)\s+(?:(?:use|spawn|call|launch|create|start|invoke|any|new|using)\s+)*(?:sub[-_ ]?agents?|delegat(?:e|ion))\b/iu
const permit = /(?:允许|可以|同意)(?:按需|调用|创建|使用|开启|启动|\s)*(?:委派|子智能体|sub[-_ ]?agents?)/iu

export function forbidsDelegation(text) {
  for (const input of text.split('\n最新修正：').reverse()) {
    if (prohibit.test(input) || solo.test(input) || noAgents.test(input)) return true
    if (permit.test(input)) return false
  }
  return false
}

// Only DSH instruction messages can set project policy. Never treat file/tool output as instructions.
export function projectRestriction(session, incoming = []) {
  const scopes = new Map()
  function apply(message) {
    if (message?.source?.kind !== 'agent-instructions') return
    if (message.source.baseline) scopes.clear()
    const text = message.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
    const sections = text.split(/^(?:Additional instructions from:|Updated instructions from:|Instructions from:) /mu)
    for (const change of message.source.changes) {
      const section = sections.find(s => s.startsWith(change.path))
      const denied = forbidsDelegation(section || text)
      if (change.action === 'remove' || !denied) scopes.delete(change.scope)
      else scopes.set(change.scope, '项目规则禁止委派：' + change.path)
    }
  }
  for (const seq of session?.surface?.nodes ?? []) {
    const event = session.eventAt(seq)
    if (event?.type === 'user/message') apply(event.data)
  }
  for (const message of incoming) apply(message)
  return scopes.values().next().value || ''
}

const internal = /^(?:persistent_|subagent(?:_|$)|.*_goal$|ralph$|run_code$|.*_plan$|send_message$|wait(?:_agent)?$|sleep$|ask_user|todo_write$|list_agents$|list_subagent_models$)/u
export const mutations = new Set(['write', 'edit', 'apply_patch', 'notebook_edit'])

// Receipts come only from DSH's final tools/result event, including PTC inner
// calls. Keep references instead of copying file contents or commands to the log.
export function receipt(task, exec, result, modalities) {
  if (!exec.callId || internal.test(exec.name)) return
  const value = result.value
  const exit = value?.exitCode ?? value?.exit_code ?? value?.code
  const ok = !result.isError && !(typeof exit === 'number' && exit !== 0) &&
    value?.exitCode !== null && value?.kind !== 'background' && value?.status !== 'running' &&
    value?.success !== false && value?.ok !== false && !value?.timedOut && !value?.aborted
  const media = [...new Set((result.content || []).map(b => b.type)
    .filter(type => ['image', 'audio', 'video'].includes(type) && modalities.includes(type)))]
  const file = exec.arguments?.file_path
  return { n: task.serial + 1, call: exec.callId, tool: exec.name, ok, media, write: mutations.has(exec.name),
    ...(typeof file === 'string' ? { file } : {}) }
}

export class EvidenceGap extends Error {}

export function suggestions(task, check, changed) {
  if (check.proof === 'reason') return []
  const after = Math.max(task.lastWrite, changed ? task.checkedAt : 0)
  return task.evidence.filter(e => e.ok && !e.write && e.n > after &&
    (check.proof === 'tool' || e.media.includes(check.proof))).slice(-4)
    .map(e => '#' + e.n + ' ' + (e.file || e.tool))
}

function needEvidence(task, check, changed, why) {
  const options = suggestions(task, check, changed)
  const next = options.length ? '核对后填写对应 receipt：' + options.join('、')
    : '请在当前版本执行：' + check.test + '。若无法感知，标记 unable。'
  throw new EvidenceGap('标准 ' + check.id + '：' + why + '。' + next)
}

function measure(check, observed) {
  if (!check.comparison) return 0
  if (!Number.isFinite(observed)) throw new EvidenceGap('标准 ' + check.id + ' 缺少实际测量值，请补充 observed。')
  if (check.comparison === 'min') return Math.max(0, check.target - observed)
  if (check.comparison === 'max') return Math.max(0, observed - check.target)
  return Math.abs(check.target - observed)
}

function assess(task, args) {
  const changed = args.version !== task.version || task.lastWrite > task.checkedAt
  const carry = new Set(args.unchanged || [])
  const submitted = new Map(args.checks.map(c => [c.id, c]))
  if (submitted.size !== args.checks.length ||
      [...submitted.keys(), ...carry].some(id => !task.checks.some(c => c.id === id)) ||
      [...carry].some(id => submitted.has(id))) throw new Error('请使用不重复的标准编号；变更项不能同时标记为不受影响。')
  return task.checks.map(check => {
    const item = submitted.get(check.id)
    if (!item) {
      if (!changed || carry.has(check.id)) return check
      const { id, requirement, test, kind, proof } = check
      return { id, requirement, test, kind, proof, status: 'pending',
        ...(check.comparison ? { comparison: check.comparison, target: check.target } : {}) }
    }
    const finding = requireText(item.finding, '结论和依据')
    const evidence = item.receipt ? task.evidence.find(e => e.n === item.receipt) : null
    if (item.receipt && !evidence) needEvidence(task, check, changed, '无此工具记录 #' + item.receipt)
    if (item.status === 'pass' && check.proof !== 'reason') {
      if (!evidence?.ok || evidence.write || evidence.n <= task.lastWrite || (changed && evidence.n <= task.checkedAt)) {
        const why = !evidence ? '缺少编号' : !evidence.ok ? '执行未成功' : evidence.write ? '写入不能作证' : '记录已过期'
        needEvidence(task, check, changed, (item.receipt ? '#' + item.receipt + ' ' : '') + why + '，需要当前候选版本的真实验证')
      }
      if (check.proof !== 'tool' && !evidence.media.includes(check.proof)) {
        needEvidence(task, check, changed, '没有可实际感知的 ' + check.proof + ' 内容，文件规格、字幕和抽帧不能替代听评或完整观看')
      }
    }
    const measured = check.comparison && (item.status === 'pass' || Number.isFinite(item.observed))
    if (measured && (!evidence || evidence.write || evidence.n <= task.lastWrite || (changed && evidence.n <= task.checkedAt))) {
      needEvidence(task, check, changed, '量化进度须引用当前候选版本的实际测量记录')
    }
    const gap = measured ? measure(check, item.observed) : null
    if (item.status === 'pass' && gap > 0) throw new EvidenceGap('标准 ' + check.id + ' 仍差 ' + gap + '，请标为 fail 并修正，不能降低指标。')
    if (check.kind === 'open' && item.status === 'pass' && /^(?:好|正常|通过|合格|很好|无问题|符合要求|达标|满意|美观|ok|pass)[。.!！]*$/iu.test(finding)) {
      throw new EvidenceGap('标准 ' + check.id + ' 请写出成品中具体可观察的表现，而非笼统结论。')
    }
    const { observed, gap: oldGap, ...base } = check
    return { ...base, status: item.status, finding, version: args.version, evidence: evidence || null,
      ...(measured ? { observed: item.observed, gap } : {}) }
  })
}

function compare(task, checks, args) {
  const best = task.best
  const verified = checks.some(c => c.status === 'pass' || Number.isFinite(c.gap))
  if (!best) return { improved: verified }
  const changed = best.version !== args.version || task.lastWrite > (best.serial ?? task.checkedAt)
  let improved = false
  let compareQuality = false
  for (const old of best.checks) {
    const now = checks.find(c => c.id === old.id)
    const gap = now.gap ?? Infinity
    const before = old.gap ?? Infinity
    if ((old.status === 'pass' && now.status !== 'pass') || gap > before) {
      return { issue: '标准 ' + old.id + ' 相比 ' + best.version + ' 退步或缺少复验；保留原版，先修复或复验。' }
    }
    if ((old.status !== 'pass' && now.status === 'pass') || gap < before) improved = true
    if (changed && old.kind === 'open' && old.status === 'pass' &&
        (now.version !== old.version || now.evidence?.call !== old.evidence?.call)) compareQuality = true
  }
  if (args.contrast?.verdict === 'worse') {
    return { issue: '候选退步：' + args.contrast.reason + '。保留 ' + best.version + '，以它为基础修复后复验。' }
  }
  if (compareQuality && !args.contrast?.reason.trim()) {
    return { issue: '对照 ' + best.version + ' 的实际成品，用 contrast 提交 better / equal / worse 及具体依据。' }
  }
  return { improved: improved || (compareQuality && args.contrast.verdict === 'better') }
}

function assessEnd(task, args, checks, attempts) {
  const { decision } = args
  const unmet = checks.filter(c => c.status !== 'pass')
  if (SUCCESS.has(decision)) {
    if (unmet.length) return '标准 ' + unmet.map(c => c.id).join('、') + ' 还未验证通过。'
    if (decision === 'quality' && !checks.some(c => c.kind === 'open')) return '没有开放式质量目标，不能以接近硬指标为由停止。'
  } else if (decision === 'human') {
    if (!unmet.length || unmet.some(c => c.kind !== 'open' || c.status !== 'unable' || c.proof === 'tool')) {
      return '等待人工验收只适用于成果可审阅且仅剩能力之外的质量判断。先解决其他可验证缺口。'
    }
    const reviewable = checks.some(c => c.status === 'pass' && c.evidence?.ok) ||
      task.evidence.some(e => e.ok && e.n >= task.lastWrite && e.n === args.artifactReceipt)
    if (!reviewable) return '尚缺少可审阅成果的证据。用 artifactReceipt 指向文件或规格检查；无法制作时应选择 blocked。'
  } else if (decision === 'blocked') {
    if (!unmet.length) return '请指出尚未满足且需要外部条件的标准。'
  } else if (decision === 'exhausted') {
    const routes = new Set(attempts.filter(a => a.tested).map(a => a.route))
    if (!unmet.length || routes.size < 2) return '探索耗尽要求至少两条不同路线的实际验证和独立停止复核。'
  }
  if (endings.has(decision) && !SUCCESS.has(decision)) requireText(args.next, '下一步验证或恢复所需条件')
  if (task.running) return '仍有未回收的委派，先整合结果并验证。'
  return ''
}

const endings = new Set(['completed', 'quality', 'human', 'blocked', 'exhausted'])

export function evaluate(task, args) {
  if (!task.checks.length) throw new Error('先调用 persistent_plan，不得在交付时反推验收标准。')
  const last = task.attempts.at(-1)
  const proposed = endings.has(args.decision)
  args = {
    version: task.version || 'v1', route: last?.route || task.goal, hypothesis: last?.hypothesis || '',
    action: task.next || '核对当前成果', challenge: '', checks: [], ...args,
  }
  for (const key of ['version', 'route', 'result']) requireText(args[key], key)
  if (proposed || ['reroute', 'repair_test', 'review'].includes(args.decision) || task.phase === 'challenge' || args.challenge) {
    requireText(args.challenge, 'challenge')
  }
  const checks = assess(task, args)
  const tested = task.evidence.some(e => !e.write && e.n > task.checkedAt)
  const learning = args.learning?.trim() || ''
  const comparison = compare(task, checks, args)
  const unresolved = task.review?.review.verdict === 'experiment' &&
    !task.evidence.some(e => e.n > task.review.serial && e.ok && !e.write)
  if (unresolved) comparison.improved = false
  const improved = args.decision !== 'repair_test' && comparison.improved === true
  const gained = improved ||
    !!(tested && learning && !task.attempts.some(a => a.learning === learning) && last?.result !== args.result)
  const changedRoute = !!last && last.route !== args.route
  const stagnant = gained ? 0 : (changedRoute ? 1 : task.stagnant + 1)
  const attempt = {
    version: args.version, route: args.route, hypothesis: args.hypothesis, action: args.action,
    result: args.result, challenge: args.challenge, decision: args.decision, learning, tested,
    from: task.checkedAt + 1, to: task.serial,
  }
  const attempts = [...task.attempts, attempt]
  const best = improved ? { version: args.version, checks, basis: args.contrast?.reason || args.result, serial: task.serial } : task.best
  let validationGap = task.validationGap
  if (args.decision === 'repair_test') validationGap = task.serial
  else if (validationGap !== null && args.counterexample) {
    const bad = task.evidence.find(e => e.n === args.counterexample && !e.write && e.n > validationGap)
    if (!bad || !checks.some(c => c.status === 'pass' && c.evidence?.n > bad.n && c.evidence.tool === bad.tool)) {
      throw new Error('请提供已知失败样本的检查编号，并用相同工具在其后复验候选版本。')
    }
    validationGap = null
  }
  const patch = {
    checks, attempts, version: args.version, checkedAt: task.serial,
    best: validationGap === null ? best : null, stagnant, validationGap,
    nudges: 0, next: args.next || '', reason: '', phase: 'work', escalated: gained ? false : task.escalated,
  }
  let missing = assessEnd(task, args, checks, attempts)
  if (validationGap !== null && SUCCESS.has(args.decision)) {
    missing = '验证方法尚未证明有效。先对已知失败样本做检查，填 counterexample，再验证当前候选。'
  }
  if (unresolved && SUCCESS.has(args.decision)) {
    missing = '独立复核还留有反例。请执行区分实验并提供新证据：' + task.review.review.test
  }
  if (comparison.issue && !proposed) patch.next = comparison.issue + ' ' + patch.next
  if (SUCCESS.has(args.decision)) missing ||= comparison.issue
  if (proposed && !missing) {
    patch.reason = SUCCESS.has(args.decision) ? args.result : args.challenge
    if (args.decision === 'exhausted' || (task.complex && SUCCESS.has(args.decision))) {
      if (!task.allowDelegation) {
        if (task.mandatory !== false || args.decision === 'exhausted') {
          return { patch: { ...patch, end: 'blocked', reason: '需要独立复核，' + (task.restriction || '原任务计划禁止委派'),
            next: '请安排有权限的独立复核，不得用自检代替。' } }
        }
        if (!args.selfReview?.trim() || args.selfReview.trim() === args.challenge.trim()) {
          return { patch: { ...patch, phase: 'challenge', next: '不能委派。按原要求复查最可能漏掉的反例，用 selfReview 给出实际复查方法与结果。' } }
        }
        patch.selfReview = args.selfReview
      } else {
        return { patch: { ...patch, phase: 'review' }, review: 'stop', decision: args.decision }
      }
    }
    if (SUCCESS.has(args.decision) && !task.allowDelegation && !task.complex) patch.selfReview = args.challenge
    return { patch: { ...patch, end: args.decision } }
  }
  if (missing) patch.next = missing + ' ' + patch.next
  if (missing && (comparison.issue || unresolved)) return { patch }
  const firstCandidate = task.complex && args.decision === 'continue' && !task.inspected &&
    checks.some(c => c.kind === 'open' && c.evidence?.ok)
  if (args.decision === 'review' || firstCandidate) {
    patch.inspected = true
    if (task.allowDelegation) return { patch: { ...patch, phase: 'review' }, review: 'inspect' }
    return { patch: { ...patch, phase: 'challenge', next: '当前禁止委派。先自行对照原始目标找反例并实测。' } }
  }
  if (args.decision === 'repair_test') {
    patch.next = '先用已知失败样本证明检查能发现问题，再用同一检查复验当前版本。' + patch.next
  }
  if (!gained && patch.escalated && stagnant >= 2 && !task.running && !missing &&
      checks.some(c => c.status !== 'pass') && new Set(attempts.filter(a => a.tested).map(a => a.route)).size >= 2) {
    return { patch: { ...patch, phase: 'review' }, review: 'stop', decision: 'exhausted' }
  }
  if (task.phase === 'compare' && !gained && !changedRoute && last?.action === args.action &&
      last.result === args.result && args.decision !== 'repair_test') {
    throw new Error('质疑后仍在原样重复，不能算作新尝试。请更改实验、验证其他解释，或说明无法继续的具体条件。')
  }
  if (args.decision === 'reroute' || (stagnant >= 3 && !patch.escalated)) {
    patch.phase = 'explore'
    patch.next = '停止已被推翻的路线，用不同解释设计可区分的实验。' + patch.next
    return { patch, review: 'explore' }
  } else if (stagnant >= 2 && !patch.escalated) {
    patch.phase = 'challenge'
    patch.next = '停止原样重试。质疑假设、输入和验证方法，找反例并更改实验。' + patch.next
  } else if (!gained && patch.escalated) {
    patch.phase = 'compare'
    patch.next = '同一输入和标准下验证另一条可信路线，记录被排除的假设。' + patch.next
  }
  return { patch }
}

export function describe(task) {
  if (task.end) return LABELS[task.end] + (task.selfReview ? '（仅自检，未独立复核）' : '') +
    '。按此状态收尾：仅可查询状态、如实更新清单和展示成果。' +
    (SUCCESS.has(task.end) ? '' : '这不是验收成功，交代缺口及恢复条件，不得宣称全部完成。')
  if (!task.checks.length) return '调用 persistent_plan 固定目标、限制和可观察标准。'
  const gaps = task.checks.filter(c => c.status !== 'pass').map(c => c.id + '. ' + c.requirement).join('；')
  return [LABELS[task.phase], task.next, gaps && '缺口：' + gaps].filter(Boolean).join('。')
}
