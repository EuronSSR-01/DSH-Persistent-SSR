import { LABELS, SUCCESS } from './session.js'

export function startTask(request, minutes, previous) {
  return {
    request, goal: '', limits: '', complex: false, allowDelegation: false,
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

export function plan(task, args) {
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
  return {
    goal: requireText(args.goal, '目标'), limits: requireText(args.limits, '限制和用户授权'),
    complex: args.complex, allowDelegation: args.allowDelegation !== false && !forbidsDelegation(task.request),
    checks, inherited: [], phase: 'work', nudges: 0, next: requireText(args.experiment, '首个区分性验证'),
  }
}

// A user's prohibition wins over an erroneous model-supplied permission flag.
export function forbidsDelegation(text) {
  return /(?:不能|禁止|不要|不许|不允许|不得|别|不用|不准|不开|无需|勿|不调用)[^，,。；;！!？?\n]{0,14}(?:委派|派工|子(?:智能体|代理|助手)|多智能体|sub[-_ ]?agents?)|(?:do not|don't|never|no|without)\s+(?:(?:use|spawn|call|launch)\s+)?(?:sub[-_ ]?agents?|delegat(?:e|ion))\b|(?:只|仅)(?:能|许|由)?(?:你|主智能体)?(?:自己|独自|单独)(?:做|完成|处理)/iu.test(text)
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
  return { n: task.serial + 1, call: exec.callId, tool: exec.name, ok, media, write: mutations.has(exec.name) }
}

function measure(check, observed) {
  if (!check.comparison) return 0
  if (!Number.isFinite(observed)) throw new Error('标准 ' + check.id + ' 缺少实际测量值。')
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
    if (item.receipt && !evidence) throw new Error('无此工具记录，请用 persistent_status 查看。')
    if (item.status === 'pass' && check.proof !== 'reason') {
      if (!evidence?.ok || evidence.write || evidence.n <= task.lastWrite || (changed && evidence.n <= task.checkedAt)) {
        throw new Error('标准 ' + check.id + ' 需要当前候选版本上成功执行的真实验证。')
      }
      if (check.proof !== 'tool' && !evidence.media.includes(check.proof)) {
        throw new Error('没有可实际感知的 ' + check.proof + ' 内容。文件规格、字幕和抽帧不能替代听评或完整观看；缺能力应标为 unable。')
      }
    }
    const measured = check.comparison && (item.status === 'pass' || Number.isFinite(item.observed))
    if (measured && (!evidence || evidence.write || evidence.n <= task.lastWrite || (changed && evidence.n <= task.checkedAt))) {
      throw new Error('量化进度须引用当前候选版本的实际测量记录。')
    }
    const gap = measured ? measure(check, item.observed) : null
    if (item.status === 'pass' && gap > 0) throw new Error('标准 ' + check.id + ' 仍差 ' + gap + '，不能降低指标。')
    const { observed, gap: oldGap, ...base } = check
    return { ...base, status: item.status, finding, version: args.version, evidence: evidence || null,
      ...(measured ? { observed: item.observed, gap } : {}) }
  })
}

function better(checks, previous) {
  if (!previous) return true
  const count = (list, kind) => list.filter(c => c.kind === kind && c.status === 'pass').length
  for (const kind of ['hard', 'open']) {
    const delta = count(checks, kind) - count(previous, kind)
    if (delta) return delta > 0
  }
  // A decrease in one metric must not conceal regression in another.
  const gaps = checks.filter(c => c.comparison)
  const oldGap = c => previous.find(old => old.id === c.id)?.gap ?? Infinity
  return gaps.some(c => c.gap < oldGap(c)) && gaps.every(c => (c.gap ?? Infinity) <= oldGap(c))
}

function assessEnd(task, args, checks, attempts) {
  const { decision } = args
  const unmet = checks.filter(c => c.status !== 'pass')
  if (SUCCESS.has(decision)) {
    if (unmet.length) return '标准 ' + unmet.map(c => c.id).join('、') + ' 还未验证通过。'
    if (decision === 'quality' && !checks.some(c => c.kind === 'open')) return '没有开放式质量目标，不能以接近硬指标为由停止。'
  } else if (decision === 'human') {
    if (!unmet.length || unmet.some(c => c.status !== 'unable' || c.proof === 'tool')) {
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
  if (!SUCCESS.has(decision)) requireText(args.next, '下一步验证或恢复所需条件')
  if (task.running) return '仍有未回收的委派，先整合结果并验证。'
  return ''
}

const endings = new Set(['completed', 'quality', 'human', 'blocked', 'exhausted'])

export function evaluate(task, args) {
  if (!task.checks.length) throw new Error('先调用 persistent_plan，不得在交付时反推验收标准。')
  for (const key of ['version', 'route', 'hypothesis', 'action', 'result', 'challenge']) requireText(args[key], key)
  const checks = assess(task, args)
  const tested = task.evidence.some(e => !e.write && e.n > task.checkedAt)
  const last = task.attempts.at(-1)
  const learning = args.learning?.trim() || ''
  const improved = args.decision !== 'repair_test' && better(checks, task.best?.checks)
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
  const best = improved ? { version: args.version, checks, basis: args.result } : task.best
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
  if (task.review?.review.verdict === 'experiment' && task.review.version === task.version &&
      task.review.serial === task.serial && SUCCESS.has(args.decision)) {
    missing = '独立复核还留有反例。请执行区分实验并提供新证据：' + task.review.review.test
  }
  const proposed = endings.has(args.decision)
  if (proposed && !missing) {
    patch.reason = args.challenge
    if (task.complex || args.decision === 'exhausted') {
      return { patch: { ...patch, phase: 'review' }, review: 'stop', decision: args.decision }
    }
    return { patch: { ...patch, end: args.decision } }
  }
  if (missing) patch.next = missing + ' ' + patch.next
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
  if (task.end) return LABELS[task.end] + '。如实交付当前与最佳成果、证据、未解决项和恢复条件；不得把未验证说成通过。'
  if (!task.checks.length) return '调用 persistent_plan 固定用户目标、限制、可观察标准和首个反证实验。'
  const gaps = task.checks.filter(c => c.status !== 'pass').map(c => c.id + '. ' + c.requirement).join('；')
  return [LABELS[task.phase], task.next, gaps && '缺口：' + gaps,
    '用 persistent_checkpoint 记录实际验证与反例；满足停止条件就交付。'].filter(Boolean).join('。')
}
