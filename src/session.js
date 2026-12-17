import { createRequire } from 'node:module'
import { recordReceipt } from './evidence.js'
import { savedOutput } from './candidates.js'

export const release = createRequire(import.meta.url)('../package.json').version
export const PRESETS = new Set(['standard', 'ptc', 'cordis'])
export const EVENT = 'plugin:dsh-persistent-ssr/state'
export const LABELS = {
  handoff: '交付检查', idle: '等待任务', plan: '确认目标', work: '执行与取证', challenge: '复查假设',
  explore: '重新探索', compare: '比较不同路线', review: '复核停止依据', closing: '正在收回委派',
  completed: '完成', quality: '达到合理质量', human: '等待人工验收', blocked: '能力或条件受阻',
  exhausted: '探索耗尽', stopped: '用户或资源限制停止', interrupted: '任务中断，等待确认恢复',
}
export const SUCCESS = new Set(['completed', 'quality'])
export const active = task => !!task && !task.end
export const resumable = task => !!task?.end && !SUCCESS.has(task.end)

function view(state) {
  const { enabled, task, closing } = state
  const phase = closing ? 'closing' : task?.end || task?.phase || 'idle'
  const checks = task?.checks || []
  return {
    enabled, label: LABELS[phase] + (task?.selfReview && SUCCESS.has(phase) ? '（仅自检）' : ''),
    detail: task?.end ? task.reason || task.next || '' : task?.next || task?.attempts.at(-1)?.result || '',
    best: task?.best?.version || '', saved: task?.draft?.checks.length || 0,
    passed: checks.filter(item => item.status === 'pass').length, total: checks.length,
    running: task?.running || 0, resume: !closing && resumable(task),
  }
}

function parseView(value) {
  if (typeof value?.enabled !== 'boolean' || typeof value.label !== 'string' ||
      !['total', 'passed', 'running'].every(key => Number.isSafeInteger(value[key]) && value[key] >= 0) ||
      typeof value.resume !== 'boolean' || typeof value.detail !== 'string') {
    throw new TypeError('DSH Persistent SSR 会话视图无效')
  }
  return value
}

function parseState(state) {
  if (typeof state?.id !== 'string' || typeof state.enabled !== 'boolean' ||
      (state.task && (!Array.isArray(state.task.checks) || !Array.isArray(state.task.evidence)))) {
    throw new TypeError('DSH Persistent SSR 会话记录无效')
  }
  parseView(state.view)
  return state
}

function update(state, delta) {
  const next = { ...state, ...delta }
  return { ...next, view: view(next) }
}

// Forked conversations can contain a copy of the parent's entire log.
// Only accept events written by the exact session, never inherited settings.
export const projection = {
  key: 'persistentSsr', stateVersion: 1,
  stateSchema: { parse: parseState },
  init: header => update({ id: header.id, enabled: false, prior: null, closing: false, task: null }),
  apply(state, event) {
    if (event.type === EVENT && event.ignorable === true && event.data?.id === state.id && event.data.change) {
      const { change } = event.data
      if (change.receipt) {
        if (!active(state.task) && !(state.task && change.receipt.tool === 'workspace_change')) return state
        const task = recordReceipt(state.task, change.receipt)
        if (change.versions) task.fileVersions = { ...task.fileVersions, ...change.versions }
        return update(state, { task })
      }
      if (change.patch) {
        const task = { ...state.task, ...change.patch }
        if (change.candidate) {
          const item = change.candidate
          const other = (task.history || []).filter(c => c.version !== item.version)
          task.history = [...other.slice(-5), item]
        }
        if (change.useSnapshot) {
          task.snapshot = task.history.find(c => c.version === change.useSnapshot).snapshot
        }
        return update(state, { task })
      }
      return update(state, change)
    }
    if (!state.enabled) return state
    if (event.type === 'model/selection' && state.prior) return update(state, { prior: null })
    // turn-stopping runs before turn/end; detect an exhausted request here
    // so the stopping hook cannot enqueue a new model request.
    if (event.type === 'assistant/message' && state.task &&
        event.data.stream.some(item => item.chunk?.type === 'finish' && item.chunk.reason.kind === 'max-tokens')) {
      return update(state, { task: { ...state.task, end: 'stopped', running: 0, reason: '模型输出达到硬上限' } })
    }
    if (event.type === 'turn/end' && state.task && !state.task.closed) {
      const { reason } = event.data
      if (reason.kind === 'completed' || state.task.end === 'stopped') {
        return update(state, { task: { ...state.task, closed: true } })
      }
      if (state.task.end === 'blocked' && ['blocked', 'aborted'].includes(reason.kind)) {
        return update(state, { task: { ...state.task, closed: true } })
      }
      const stopped = reason.kind === 'max-tokens' || reason.error?.status === 402 ||
        (reason.kind === 'aborted' && reason.reason.kind !== 'disposed')
      const end = stopped ? 'stopped' : 'interrupted'
      return update(state, { task: { ...state.task, end, closed: true, running: 0, reason: LABELS[end] + '：' + reason.kind } })
    }
    return state
  },
  wire: { viewSchema: { parse: parseView }, view: state => state.view },
}

export function sameSelection(a, b) {
  return a?.provider === b?.provider && a?.model === b?.model && a?.reasoningEffort === b?.reasoningEffort
}

export async function maxSelection(llm, route, label, signal) {
  if (!route?.provider || !route.model) throw new Error(label + '：请先选择模型。')
  const info = await llm.resolveModelInfo(route.provider, route.model, signal)
  signal?.throwIfAborted()
  if (!info.reasoning?.efforts?.some(effort => effort.id === 'max')) {
    throw new Error(label + '：' + route.provider + '/' + route.model +
      ' 未声明支持 Max。请先选择可用的模型；不会自动降档或更换模型。')
  }
  return { provider: route.provider, model: route.model, reasoningEffort: 'max' }
}

// This DSH release has no pre-selection hook. Interpose on the live service
// only, including remote calls; never edit the class or DSH files.
export function interlock(service, method, read) {
  const before = Object.getOwnPropertyDescriptor(service, method)
  const original = service[method]
  if (typeof original !== 'function') throw new Error('此 DSH 版本缺少调度接口：' + method)
  function guarded(agent, ...args) {
    if ((method !== 'setEnabled' || args[0]) && read(agent).enabled) {
      throw new Error('请先关闭 DSH Persistent SSR')
    }
    // Native Team appends synchronously before it first awaits persistence.
    return original.call(this, agent, ...args)
  }
  Object.defineProperty(service, method, { configurable: true, writable: true, value: guarded })
  return () => {
    if (Object.getOwnPropertyDescriptor(service, method)?.value !== guarded) return
    if (before) Object.defineProperty(service, method, before)
    else delete service[method]
  }
}

const duties = { experience: '体验复核', challenge: '独立质疑', read: '调查', explore: '探索', develop: '开发', visual: '视觉复核', verify: '功能复核', stop: '停止复核' }

export function delegationStatus(task) {
  if (!task.checks.length) return '多智能体：待确认任务范围'
  const counts = task.counts
  const access = task.allowDelegation ? '允许，按需调用' : (task.restriction || '原任务计划禁止委派')
  const totals = counts ? ' · 累计委派 ' + counts.delegated + ' · 独立探索 ' + counts.explored +
    ' · 独立复核 ' + counts.reviewed : ''
  const assigned = task.assignments || []
  const breakdown = Object.entries(duties).flatMap(([key, name]) => {
    const jobs = assigned.filter(job => job.duty === key)
    if (!jobs.length) return []
    return [name + ' ' + jobs.filter(job => job.state === 'completed').length + '/' + jobs.length]
  })
  const progress = assigned.length ? '\n已完成/已启动：' + breakdown.join(' · ') +
    '（自动 ' + assigned.filter(job => job.automatic).length + '，主动委派 ' + assigned.filter(job => !job.automatic).length + '）' : ''
  return '多智能体：' + access + ' · 当前运行 ' + task.running + totals + progress +
    (task.reviewIssue ? '\n独立复核条件：' + task.reviewIssue : '')
}

export function status(state) {
  const { view, task } = state
  const limit = state.enabled && state.minutes ? ' · 每个任务上限 ' + state.minutes + ' 分钟' : ''
  const lines = ['DSH Persistent SSR：' + (state.enabled ? '已开启' : '已关闭') + limit + ' · v' + release]
  if (!task) return lines[0]
  lines.push(view.label + ' · 检查项 ' + view.passed + '/' + view.total + ' 已通过', task.goal || task.request,
    delegationStatus(task))
  if (!task.end && task.next) lines.push('当前重点：' + task.next)
  for (const [kind, label] of [['hard', '硬性要求'], ['open', '成果质量']]) {
    const checks = task.checks.filter(c => c.kind === kind)
    if (checks.length) lines.push(label + '：' + checks.filter(c => c.status === 'pass').length + '/' + checks.length)
  }
  if (task.direction) lines.push('创作意图：' + task.direction)
  if (task.creative) lines.push('创作策略：' + task.creative)
  if (task.planIdea) lines.push('独立构思：' + task.planIdea)
  if (task.history?.length) {
    lines.push('近期候选：' + task.history.map(c => c.version).join('、') + ' · /persistent candidate 版本 [编号]')
    const latest = task.history.at(-1)
    if (latest.strength) lines.push('建议保留：' + latest.strength)
    if (latest.issue) lines.push('候选缺口：' + latest.issue)
  }
  if (task.choice) {
    const verdicts = { better: '当前更好', equal: '持平', worse: '原版更好', mixed: '各有得失', uncertain: '无法判断', unavailable: '不可用' }
    lines.push('盲评 ' + task.choice.version + ' 对 ' + task.choice.against + '：' +
      verdicts[task.choice.verdict] + ' · ' + task.choice.reason)
  }
  const decision = task.attempts.findLast(a => a.contrast)
  if (decision) lines.push('最近取舍 ' + decision.version + '：' + decision.contrast.reason)
  if (task.end === 'human' || SUCCESS.has(task.end)) lines.push((task.end === 'human' ? '送审版本：' : '交付版本：') + task.version)
  if (task.profiles?.length) lines.push('视觉方法：' + task.profiles.join('、'))
  if (task.draft?.checks.length) lines.push('已暂存（无需重复提交）：' + task.draft.checks.map(c => c.id).join('、'))
  if (task.selfReview) lines.push('仅自检，未经独立复核：' + task.selfReview)
  if (task.review) lines.push('独立意见：' + task.review.review.finding)
  if (task.limits) lines.push('限制：' + task.limits)
  for (const check of task.checks) {
    const label = { pass: '通过', fail: '未通过', pending: '待验证', unable: '无法验证' }[check.status]
    const proof = check.evidence ? '（#' + check.evidence.n + ' ' + check.evidence.tool +
      (check.marker ? ' · ' + check.marker : '') + ' · ' + check.evidence.call + '）' : ''
    lines.push('• ' + check.id + ' ' + label + '：' + check.requirement +
      (check.version ? ' [' + check.version + '] ' + check.finding + proof : ''))
  }
  if (task.best) lines.push('最佳版本：' + task.best.version + ' · ' + task.best.basis)
  if (task.best?.copy || task.snapshot) lines.push(savedOutput(task))
  if (task.snapshot?.files.length) lines.push('查看文本副本：/persistent best 编号')
  if (task.attempts.length) lines.push('尝试记录：' + task.attempts.map(a =>
    a.route + '：' + a.result + (a.learning ? '，' + a.learning : '')).join('；'))
  if (task.reason && task.reason !== task.review?.review.finding && task.reason !== task.best?.basis) lines.push('依据：' + task.reason)
  if (task.next && task.end && !SUCCESS.has(task.end)) lines.push('下一步：' + task.next)
  return lines.join('\n')
}
