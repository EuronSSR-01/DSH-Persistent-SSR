import { LABELS, SUCCESS } from './session.js'
import { conflict, expectedScene, preview } from './scenes.js'
import { outputs, copyPath } from './candidates.js'
import { nextVersion } from './continuation.js'
import { deliveryMethod, visualPlan } from './visual.js'
import { eligible, pending, since, specific, supports } from './evidence.js'
export { mutations, receipt } from './evidence.js'

export function startTask(request, minutes, previous) {
  return {
    request, goal: '', limits: '', complex: false, allowDelegation: false,
    counts: { delegated: 0, explored: 0, reviewed: 0 },
    phase: 'plan', end: '', next: '固定目标、限制与可验证标准', reason: '',
    version: previous?.version || '', checks: [], evidence: [], serial: 0, checkedAt: 0, attempts: [],
    validationGap: null, lastWrite: 0, invalidated: {},
    best: null, stagnant: 0, escalated: false, review: null, running: 0, nudges: 0,
    revision: (previous?.revision || 0) + 1, inherited: previous?.checks || [],
    ...(previous && {
      counts: previous.counts, assignments: previous.assignments || [], fileVersions: previous.fileVersions || {},
      reference: previous.best || previous.reference || null, snapshot: previous.snapshot || null,
      earlier: previous.attempts.slice(-6), priorReview: previous.review || previous.priorReview || null,
      priorArtifacts: previous.artifacts || [], serial: previous.serial, checkedAt: previous.serial,
    }),
    deadline: minutes ? Date.now() + minutes * 60000 : 0,
  }
}

function requireText(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('需要明确填写：' + label)
  return value.trim()
}

export function plan(task, args, projectRule = '', capabilities = []) {
  if (task.checks.length) throw new Error('标准已固定。只有用户修改要求才能重新立项。')
  if (!args.checks?.length) throw new Error('至少需要一条可验证的标准。')
  const markers = new Set()
  const checks = args.checks.map((item, index) => {
    const { requirement, test, kind, proof, comparison, target } = item
    requireText(requirement, '要求')
    requireText(test, '验证方法')
    const marker = proof === 'tool' ? item.marker?.trim() : undefined
    if (marker !== undefined && !specific(marker)) {
      throw new Error('marker 仅用于 tool，请填写实际结果中可辨认本项的具体测试名或字段，不用通用通过字样。')
    }
    if (marker) {
      if (markers.has(marker.toLowerCase())) throw new Error('不同检查项请使用各自的结果标识：' + marker)
      markers.add(marker.toLowerCase())
    }
    if (!!comparison !== Number.isFinite(target)) throw new Error('量化指标必须同时提供比较符和目标值。')
    if (comparison && proof !== 'tool') throw new Error('量化指标必须有实际测量记录。')
    const delivery = !!item.delivery && kind === 'hard' && proof === 'tool'
    if (item.paths?.some(p => !p.trim() || /[*?]/u.test(p))) throw new Error('关联路径只填实际文件或目录。')
    const prior = task.inherited.find(c => c.id === item.reuse)
    if (item.reuse !== undefined) {
      if (!prior || prior.status !== 'pass' || prior.requirement !== requirement ||
          prior.test !== test || prior.kind !== kind || prior.proof !== proof ||
          prior.comparison !== comparison || prior.target !== target || prior.marker !== marker || prior.scene !== item.scene ||
          !!prior.delivery !== delivery || JSON.stringify(prior.paths || []) !== JSON.stringify(item.paths || [])) {
        throw new Error('只能复用用户修正前已通过、标准和验证方法均未改变的条目。')
      }
      return { ...prior, id: index + 1 }
    }
    return {
      id: index + 1, requirement, test, kind, proof, status: 'pending',
      ...(item.scene && proof === 'image' ? { scene: item.scene } : {}),
      ...(item.paths?.length ? { paths: item.paths } : {}),
      ...(delivery ? { delivery: true } : {}),
      ...(marker ? { marker } : {}), ...(comparison ? { comparison, target } : {}),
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
  const quality = visualPlan(task.request, args, checks)
  const delivery = deliveryMethod(task.request, goal)
  if (delivery) {
    const flagged = checks.filter(c => c.delivery)
    const entry = checks.find(c => c.kind === 'hard' && c.proof === 'tool' &&
      /交付入口|入口可用|按说明|(?:用户|实际|双击|一键)(?:启动|打开)|命令行运行|最终文件|deliveryEntry/iu.test(c.requirement + c.test + (c.marker || ''))) ||
      (flagged.length === 1 && flagged[0])
    // Bulk-tagging every functional test cannot establish an actual launch.
    for (const check of flagged) if (check !== entry) delete check.delivery
    if (entry) entry.delivery = true
    else checks.push({ kind: 'hard', proof: 'tool', delivery: true, marker: 'deliveryEntry',
      requirement: '从用户实际入口验证交付成果', test: delivery })
  }
  for (const [index, c] of checks.entries()) {
    if (c.id) continue
    if (c.marker && markers.has(c.marker.toLowerCase())) throw new Error('请将专属标识 ' + c.marker + ' 用于对应的硬性检查。')
    c.id = index + 1
    c.status = 'pending'
  }
  return {
    goal, limits, ...quality, delivery, capabilities, mandatory, complex: mandatory || !!args.complex, restriction, allowDelegation: !restriction,
    artifacts: outputs(args.artifacts || task.priorArtifacts), checks, inherited: [], phase: 'work', nudges: 0,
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

export class EvidenceGap extends Error {}

// A candidate is an observed result after an edit, not a reference image or
// a tool-call count. Do not interrupt planning, active workers or simple tasks.
export function candidate(task) {
  if (!task.complex || task.running || task.lastWrite <= task.checkedAt) return
  if (task.visual && task.artifacts?.length && task.artifacts.every(file => {
    const name = (process.platform === 'win32' ? file.toLowerCase() : file).replaceAll('\\', '/')
    return task.fileVersions?.[name] === null
  })) return
  for (const entry of task.evidence) {
    if (!entry.ok || entry.write || entry.n <= task.lastWrite) continue
    const check = task.checks.find(c => entry.n > since(task, c, false) && (task.visual
      ? c.kind === 'open' && (c.proof === 'image' ? preview(entry, c) : supports(entry, c))
      : entry.matches?.includes(c.id)))
    if (check) return { id: check.id, receipt: entry.n }
  }
}

export function suggestions(task, check, changed) {
  if (check.proof === 'reason') return []
  return eligible(task, check, changed).slice(-4)
    .map(e => '#' + e.n + ' ' + (e.file || e.tool) + (e.dimensions ? ' ' + e.dimensions : ''))
}

export function reportHint(task) {
  const files = new Set()
  for (const e of task.evidence) {
    if (e.n < task.lastWrite) continue
    for (const file of e.reports || []) files.add(file)
    if (e.tool === 'read' && e.ok) files.delete(e.file?.replaceAll('\\', '/'))
  }
  if (!files.size) return ''
  return '先核对已有报告：' + [...files].slice(-3).join('、') + '。确认对应本版后再引用，仅补缺项，不要重跑全套。'
}

function needEvidence(task, check, changed, why) {
  const options = suggestions(task, check, changed)
  const next = options.length ? '核对后填写对应 receipt：' + options.join('、')
    : check.proof === 'tool' && reportHint(task) ? '请从本版报告核对 ' + (check.marker || check.test)
    : check.delivery ? '先查本版「' + (check.marker || check.test) + '」的实际入口记录（如 HTTP 状态、打开或运行结果）。仅构建不足，确实缺失才补测入口。'
    : (check.proof === 'image' && expectedScene(check) === 'stable'
      ? '当前版本需要开场结束后的默认画面。先读取与本版对应的稳定首屏，若没有再补截，不要重跑全套测试。' : '') +
      '先核对本版已有结果，仅在缺失时补测：' + check.test + (check.marker ? '，结果需含 ' + check.marker + ' 及实测值' : '') +
      (check.kind === 'open' ? '。若无法感知，标记 unable。' : '')
  throw new EvidenceGap('标准 ' + check.id + '：' + why + '。' + next)
}

function measure(check, observed) {
  if (!check.comparison) return 0
  if (!Number.isFinite(observed)) throw new EvidenceGap('标准 ' + check.id + ' 缺少实际测量值，请补充 observed。')
  if (check.comparison === 'min') return Math.max(0, check.target - observed)
  if (check.comparison === 'max') return Math.max(0, observed - check.target)
  return Math.abs(check.target - observed)
}

function assessItem(task, check, item, version, changed) {
  const finding = requireText(item.finding, '结论和依据')
  const measured = check.comparison && (item.status === 'pass' || Number.isFinite(item.observed))
  const needsProof = measured || (item.status === 'pass' && check.proof !== 'reason') ||
    (check.proof === 'image' && item.status === 'fail' && item.receipt != null)
  let evidence = item.receipt != null ? task.evidence.find(e => e.n === item.receipt) : null
  if (item.receipt != null && !evidence) {
    const expired = item.receipt <= since(task, check, changed)
    needEvidence(task, check, changed, (expired ? '记录已过期 #' : '无此工具记录 #') + item.receipt)
  }
  if (needsProof) {
    // A successful shell call that produced no result is often the step
    // before reading the report. Only a unique, named, current test counts.
    if (item.status === 'pass' && check.proof === 'tool' && !measured && evidence?.ok &&
        (!evidence.write || evidence.scope === 'record') &&
        evidence.n > since(task, check, changed) && ['pwsh', 'bash', 'read'].includes(evidence.tool) &&
        !evidence.media.length && !evidence.matches?.length && !evidence.affected?.length) {
      const options = eligible(task, check, changed)
      if (options.length === 1 && options[0].tool === 'read' && options[0].file) evidence = options[0]
    }
    if (!evidence) {
      const options = eligible(task, check, changed)
      if (options.length > 1) needEvidence(task, check, changed, '存在多条候选记录，请指定编号')
      evidence = options[0]
    }
    if (evidence?.ok && !evidence.write && evidence.affected?.includes(check.id)) {
      needEvidence(task, check, changed, '#' + evidence.n + ' 本项验证失败，不能作为通过依据')
    }
    if (!evidence?.ok || evidence.write || evidence.n <= since(task, check, changed)) {
      const why = !evidence ? '缺少记录' : !evidence.ok ? '执行未成功' : evidence.write ? '写入不能作证' : '记录已过期'
      needEvidence(task, check, changed, (item.receipt ? '#' + item.receipt + ' ' : '') + why +
        '，' + (measured ? '量化进度' : '') + '需要当前候选版本的真实验证')
    }
    const mismatch = conflict(evidence, check)
    if (mismatch) needEvidence(task, check, changed, '#' + evidence.n + ' ' + mismatch)
    if (!supports(evidence, check)) {
      const why = check.proof === 'tool'
        ? '#' + evidence.n + ' 未识别出「' + (check.marker || check.test) + '」的实测结果，不代表作品失败'
        : '没有可实际感知的 ' + check.proof + ' 内容，文件规格、字幕和抽帧不能替代听评或完整观看'
      needEvidence(task, check, changed, why)
    }
  }
  const gap = measured ? measure(check, item.observed) : null
  if (item.status === 'pass' && gap > 0) throw new EvidenceGap('标准 ' + check.id + ' 仍差 ' + gap + '，请标为 fail 并修正，不能降低指标。')
  if (check.kind === 'open' && item.status === 'pass' && /^(?:好|正常|通过|合格|很好|无问题|符合要求|达标|满意|美观|ok|pass)[。.!！]*$/iu.test(finding)) {
    throw new EvidenceGap('标准 ' + check.id + ' 请写出成品中具体可观察的表现，而非笼统结论。')
  }
  return { ...pending(check), status: item.status, finding, version, evidence: evidence || null,
    ...(measured ? { observed: item.observed, gap } : {}) }
}

function assess(task, args, problems) {
  const changed = args.version !== task.version || task.lastWrite > task.checkedAt
  const carry = new Set(args.unchanged || [])
  const submitted = new Map(args.checks.map(c => [c.id, c]))
  if (submitted.size !== args.checks.length ||
      [...submitted.keys(), ...carry].some(id => !task.checks.some(c => c.id === id)) ||
      [...carry].some(id => submitted.has(id))) throw new Error('请使用不重复的标准编号；变更项不能同时标记为不受影响。')
  const draft = []
  const missing = []
  let report = ''
  const checks = task.checks.map(check => {
    const item = submitted.get(check.id)
    const saved = task.draft?.version === args.version && task.draft.checks.find(c => c.id === check.id)
    if (!item && saved) {
      draft.push(saved)
      return saved
    }
    if (!item) {
      const freshVisual = changed && check.kind === 'open' && ['image', 'video'].includes(check.proof) &&
        eligible(task, check, changed).some(e => e.n > task.checkedAt)
      if (carry.has(check.id) && freshVisual) {
        problems.push('标准 ' + check.id + ' 已有新版画面，不能用 unchanged 跳过标准 ' + check.id + '，请与最佳版对比。')
      }
      // Native edits already reset the impacted checks in the session projection.
      if (changed && task.lastWrite <= task.checkedAt && !carry.has(check.id)) return pending(check)
      return check
    }
    try {
      const assessed = assessItem(task, check, item, args.version, changed)
      draft.push(assessed)
      return assessed
    } catch (err) {
      if (!(err instanceof EvidenceGap)) throw err
      if (check.proof === 'tool' && !eligible(task, check, changed).length) {
        report = reportHint(task)
        const entry = task.evidence.find(e => e.n === item.receipt)
        if (item.status === 'pass' && (!entry || (entry.ok && !entry.affected?.includes(check.id)))) missing.push(check.id)
      }
      problems.push(err.message)
      return check
    }
  })
  if (problems.length) {
    const ending = SUCCESS.has(args.decision) || args.decision === 'human'
    if (ending) for (const c of checks) {
      if (c.status === 'pending' && !submitted.has(c.id) && !carry.has(c.id)) problems.push('标准 ' + c.id + ' 仍待验证：' + c.test)
    }
    if (report) problems.push(report)
    const error = new EvidenceGap(problems.join('\n') + (draft.length ? '\n同一候选已暂存 ' + draft.map(c => c.id).join('、') + '，只补缺口。' : ''))
    if (missing.length) error.missing = missing
    // DSH rejects absent optional values encoded as explicit undefined.
    error.draft = { version: args.version, checks: draft }
    for (const key of ['challenge', 'selfReview', 'contrast', 'learning', 'preserve']) {
      if (args[key] !== undefined) error.draft[key] = args[key]
    }
    throw error
  }
  return checks
}

function compare(task, checks, args) {
  const best = task.best
  if (task.regression?.uncertain) {
    const fresh = checks.some(c => c.kind === 'open' && c.evidence?.n > task.regression.at)
    const reviewed = (task.review?.decision === 'inspect' && task.review.serial >= task.regression.at &&
      task.review.review.verdict === 'sufficient') || (task.choice?.version === args.version &&
      ['better', 'equal'].includes(task.choice.verdict) && task.choice.at >= task.regression.at)
    if (!['better', 'equal'].includes(args.contrast?.verdict) || (!fresh && !reviewed)) {
      return { issue: '上次尚不能择优。先用新观察或独立复核消除疑点，再提交 contrast 和具体依据。' }
    }
  } else if (task.regression && task.lastWrite <= task.regression.at &&
      !checks.some(c => c.kind === 'open' && c.evidence?.n > task.regression.at)) {
    return { issue: '已确认退步：' + task.regression.reason + '。请恢复或改进，再用新证据对照。' }
  }
  if (args.contrast?.verdict === 'mixed') return { issue: '局部改善但存在退步：' + args.contrast.reason + '。保留最佳版，只合入有收益的部分再验证。' }
  if (args.contrast?.verdict === 'uncertain') return { issue: '尚不能可靠择优：' + args.contrast.reason + '。换一种观察方法或同条件盲审，不能覆盖最佳版。' }
  if (args.contrast?.verdict === 'worse') {
    return { issue: '候选退步：' + args.contrast.reason + '。保留' + (best?.version || '原版') + '，以它为基础修复后复验。' }
  }
  const verified = checks.some(c => c.status === 'pass' || Number.isFinite(c.gap))
  if (!best) {
    const previous = task.history?.findLast(c => c.version !== args.version)
    if (previous && task.creative !== '业务界面' && !args.contrast && checks.some(c => c.kind === 'open' && c.proof === 'image' &&
        c.status === 'pass' && previous.checks.some(p => p.id === c.id))) {
      return { issue: '前一候选 ' + previous.version + ' 未被批准，但有可比较的实作。请用 contrast 说明取舍，保留有价值的部分。' }
    }
    return { improved: verified }
  }
  const changed = best.version !== args.version || task.lastWrite > (best.serial ?? task.checkedAt)
  let improved = false
  let compareQuality = false
  const pendingChecks = []
  for (const old of best.checks) {
    const now = checks.find(c => c.id === old.id)
    const gap = now.gap ?? Infinity
    const before = old.gap ?? Infinity
    if ((old.status === 'pass' && now.status !== 'pass') || gap > before) {
      if (now.status === 'pending') {
        pendingChecks.push(now)
        continue
      }
      return { issue: '标准 ' + old.id + ' 尚未达到 ' + best.version + ' 的结果；保留原版，核实差异。' }
    }
    if ((old.status !== 'pass' && now.status === 'pass') || gap < before) improved = true
    if (changed && old.kind === 'open' && old.status === 'pass' &&
        (now.version !== old.version || now.evidence?.call !== old.evidence?.call)) compareQuality = true
  }
  if (pendingChecks.length) {
    const newVersion = args.version !== task.version || task.lastWrite > task.checkedAt
    const gaps = pendingChecks.map(check => {
      const ids = check.proof === 'tool' ? eligible(task, check, newVersion).slice(-4).map(e => '#' + e.n) : []
      return ids.length ? check.id + '（可核对 ' + ids.join('/') + '）' : check.id
    })
    return { issue: '待核对标准 ' + gaps.join('、') + '，先引用本版已有结果，只补缺项。' }
  }
  if (compareQuality && !args.contrast && task.creative === '业务界面') return { improved }
  if (compareQuality && !args.contrast?.reason.trim()) {
    return { issue: '对照 ' + best.version + ' 的实际成品，用 contrast 提交 better / equal / worse 及具体依据。' }
  }
  const preferred = compareQuality && (args.contrast.verdict === 'better' ||
    (args.contrast.verdict === 'equal' && args.contrast.simpler))
  return { improved: improved || !!preferred }
}

function readyForHuman(task, args, checks) {
  const unmet = checks.filter(c => c.status !== 'pass')
  if (!unmet.length || !unmet.every(c => c.kind === 'open' && c.status === 'unable' &&
      ['audio', 'image', 'video'].includes(c.proof))) return false
  // Missing source material and unperformed checks are not sensory limits.
  if (args.decision !== 'human' && unmet.some(c => task.capabilities?.includes(c.proof) ||
      eligible(task, c, false).length)) return false
  return checks.some(c => c.status === 'pass' && c.evidence?.ok && !c.evidence.write && supports(c.evidence, c)) ||
    task.evidence.some(e => e.n === args.artifactReceipt && e.artifact && e.ok && !e.write && e.n > task.lastWrite)
}

function assessEnd(task, args, checks, attempts) {
  const { decision } = args
  const unmet = checks.filter(c => c.status !== 'pass')
  if (SUCCESS.has(decision)) {
    if (unmet.length) return '标准 ' + unmet.map(c => c.id).join('、') + ' 还未验证通过。'
    if (decision === 'quality' && !checks.some(c => c.kind === 'open')) return '没有开放式质量目标，不能以接近硬指标为由停止。'
  } else if (decision === 'human') {
    if (!readyForHuman(task, args, checks)) return '等待人工验收需有可审阅成果，且只剩无法感知的质量项。先解决硬性缺口。'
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
  const updated = task.lastWrite > task.checkedAt && last?.version === task.version
  const version = task.draft?.version || (updated ? nextVersion(task) : task.version || 'v1')
  if (args.version && task.history?.some(c => c.version === args.version && task.lastWrite > c.serial)) {
    throw new EvidenceGap('该版本已有历史候选。请改用新版本名或省略 version，避免覆盖原记录。')
  }
  const saved = task.draft?.version === (args.version || version) ? task.draft : null
  args = {
    version, route: last?.route || task.goal, hypothesis: last?.hypothesis || '',
    action: task.next || '核对当前成果', challenge: '', ...saved, checks: [], ...args,
  }
  for (const key of ['version', 'route', 'result']) requireText(args[key], key)
  const problems = []
  if (proposed || args.decision === 'repair_test' || task.phase === 'challenge' || args.challenge) {
    if (!args.challenge?.trim() && args.selfReview?.trim() && task.allowDelegation) args.challenge = args.selfReview
    if (!args.challenge && args.version === task.version && task.lastWrite <= task.checkedAt) {
      const prior = task.attempts.findLast(a => a.version === args.version && a.challenge && a.to >= task.lastWrite)
      if (prior && !task.evidence.some(e => e.n > prior.to && e.affected?.length)) args.challenge = prior.challenge
      const review = task.review
      if (!args.challenge && review?.version === args.version && review.revision === task.revision &&
          review.serial >= task.lastWrite && review.review.verdict === 'sufficient' &&
          !task.evidence.some(e => e.n > review.serial && e.affected?.length)) args.challenge = review.review.finding
    }
    if (!args.challenge?.trim()) problems.push('请用 challenge 写出已实际核查的遗漏或反例；不需要重复执行测试。')
  }
  const checks = assess(task, args, problems)
  const requested = args.decision
  if ((SUCCESS.has(requested) || requested === 'blocked' || requested === 'human') &&
      readyForHuman(task, args, checks)) {
    args.decision = 'human'
    if (!args.next?.trim()) args.next = '请人工审阅：' + checks.filter(c => c.status === 'unable').map(c => c.requirement).join('；')
  }
  const observed = candidate(task)
  const tested = task.evidence.some(e => !e.write && e.n > task.checkedAt &&
    (e.matches?.length || e.affected?.length || (e.media.length && !e.diagnostic && e.scene !== 'reference')))
  const learning = args.learning?.trim() || ''
  if (args.contrast) requireText(args.contrast.reason, '对照依据')
  const comparison = compare(task, checks, args)
  const objection = task.review?.review
  const unresolved = objection?.verdict === 'experiment' &&
    !checks.some(c => (!objection.checkId || objection.checkId === c.id) &&
      (!task.review.rejectedImage || c.evidence?.imageRef?.attachmentId !== task.review.rejectedImage) &&
      c.evidence?.n > task.review.serial && c.evidence.ok && !c.evidence.write && supports(c.evidence, c))
  if (unresolved) comparison.improved = false
  const improved = args.decision !== 'repair_test' && comparison.improved === true
  // Recovering checks on the current build is progress, not a better candidate.
  const verifiedMore = checks.some((c, i) => c.status === 'pass' && c.evidence && task.checks[i].status !== 'pass')
  const gained = improved || verifiedMore ||
    !!(tested && learning && !task.attempts.some(a => a.learning === learning) && last?.result !== args.result)
  const changedRoute = !!last && last.route !== args.route
  const stagnant = gained ? 0 : (changedRoute && tested ? 1 : task.stagnant + 1)
  const attempt = {
    version: args.version, route: args.route, hypothesis: args.hypothesis, action: args.action,
    result: args.result, challenge: args.challenge, decision: args.decision, learning, tested,
    ...(args.preserve?.trim() && { preserve: args.preserve.trim() }),
    ...(args.contrast && { contrast: args.contrast }),
    ...(args.decision !== requested ? { requested } : {}),
    from: task.checkedAt + 1, to: task.serial,
  }
  const attempts = [...task.attempts, attempt]
  const copy = args.copy ? copyPath(args.copy) : null
  let best = task.best
  const sameProduct = best?.version === args.version && task.lastWrite <= best.serial
  if (improved && !checks.some(c => c.kind === 'open' && c.proof === 'image' && c.status === 'fail')) {
    const location = copy || (sameProduct && best.copy)
    best = { version: args.version, checks, ...(attempt.preserve && { preserve: attempt.preserve }), basis: args.contrast?.reason || args.result,
      serial: task.serial, ...(location ? { copy: location } : {}) }
  } else if (copy && !comparison.issue && sameProduct) {
    best = { ...best, copy }
  }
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
    checks, attempts, draft: null, version: args.version, checkedAt: task.serial,
    regression: ['mixed', 'worse', 'uncertain'].includes(args.contrast?.verdict) ?
      { at: task.serial, reason: args.contrast.reason, uncertain: args.contrast.verdict === 'uncertain' } :
      comparison.issue && task.regression ? task.regression : null,
    best: validationGap === null ? best : null, stagnant, validationGap,
    nudges: 0, next: args.next || '', reason: '', phase: 'work', escalated: gained ? false : task.escalated,
  }
  let missing = assessEnd(task, args, checks, attempts)
  const accepting = SUCCESS.has(args.decision) || args.decision === 'human'
  if (validationGap !== null && accepting) {
    missing = '验证方法尚未证明有效。先对已知失败样本做检查，填 counterexample，再验证当前候选。'
  }
  if (unresolved && (accepting || args.decision === 'review')) {
    missing = '独立复核还留有反例。先验证原因，不要重复送审。' +
      (objection.checkId ? '只补标准 ' + objection.checkId + ' 的新证据：' : '请执行区分实验并提供新证据：') + objection.test
  }
  if (comparison.issue && !proposed) patch.next = comparison.issue + ' ' + patch.next
  if (accepting) missing ||= comparison.issue
  if (proposed && !missing) {
    patch.reason = args.decision === 'human' ? '待人工判断：' + checks.filter(c => c.status === 'unable')
      .map(c => c.requirement + '（' + c.finding + '）').join('；') : SUCCESS.has(args.decision) ? args.result : args.challenge
    if (args.decision === 'exhausted' || (task.complex && SUCCESS.has(args.decision)) ||
        (task.mandatory && args.decision === 'human')) {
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
  if (missing && checks.some(c => c.proof === 'tool' && c.status === 'pending')) {
    const hint = reportHint(task)
    if (hint) patch.next += ' ' + hint
  }
  if (task.delivery && proposed && checks.some(c => c.delivery && c.status !== 'pass')) {
    patch.next += ' 交付前：' + task.delivery
  }
  if (comparison.issue && patch.regression) patch.phase = 'compare'
  if (missing && (comparison.issue || unresolved)) return { patch }
  if (args.decision === 'handoff' || (missing && checks.some(c => c.delivery && c.status !== 'pass') &&
      checks.every(c => c.delivery || c.status === 'pass' || (c.kind === 'open' && c.status === 'unable')))) {
    patch.phase = 'handoff'
    patch.next = [patch.next || task.delivery, '核对最终入口、交付文件和所需服务，整理已有记录。产品未变时只补缺项，确认后再提交最终决定。'].filter(Boolean).join(' ')
    return { patch }
  }
  const firstCandidate = task.complex && ['continue', 'fix'].includes(args.decision) && !task.inspected && !SUCCESS.has(task.review?.decision) &&
    (observed || checks.some(c => (!task.visual || c.kind === 'open') && c.evidence?.ok && !c.evidence.write && supports(c.evidence, c)))
  if (args.decision === 'review' || firstCandidate) {
    patch.inspected = true
    if (task.allowDelegation) return { patch: { ...patch, phase: 'review' }, review: 'inspect' }
    return { patch: { ...patch, phase: 'challenge', next: '当前禁止委派。先自行对照原始目标找反例并实测。' } }
  }
  if (args.decision === 'repair_test') {
    patch.next = '先用已知失败样本证明检查能发现问题，再用同一检查复验当前版本。' + patch.next
  }
  if (args.decision === 'continue' && !patch.regression && checks.every(c => c.status === 'pass') && validationGap === null) {
    if (unresolved) patch.next = '按原失败条件验证独立复核指出的问题：' + objection.test
    else if (!comparison.issue) patch.next = '检查已齐。无实质缺陷就提交 completed 或 quality，不为可选优化另开一轮。'
    return { patch }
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
    patch.next = '停止原样重试。回看原始要求，找出预期与实际最早分叉的位置。用一个最小对照区分原因，先别继续调参或送审。' + patch.next
  } else if (!gained && patch.escalated) {
    patch.phase = 'compare'
    patch.next = '同一输入和标准下验证另一条可信路线，记录被排除的假设。' + patch.next
  }
  return { patch }
}

export function describe(task) {
  if (task.end === 'human') return '等待人工验收。交付可审阅入口，指出未能感知的部分和人工检查方法；不宣称全部完成，不重复转换格式或改动成品。'
  if (task.end) return LABELS[task.end] + (task.selfReview ? '（仅自检，未独立复核）' : '') +
    '。按此状态收尾：仅可查询状态与文件、更新清单、展示成果及用 job_kill 关闭本任务自启且不再需要的临时作业。' +
    (SUCCESS.has(task.end) ? '' : '这不是验收成功，交代缺口及恢复条件，不得宣称全部完成。')
  if (!task.checks.length) return '调用 persistent_plan 固定目标、限制和可观察标准。'
  const gaps = task.checks.filter(c => c.status !== 'pass').map(c => c.id + '. ' + c.requirement).join('；')
  return [LABELS[task.phase], task.next?.trim().replace(/。$/u, ''), gaps && '缺口：' + gaps].filter(Boolean).join('。')
}
