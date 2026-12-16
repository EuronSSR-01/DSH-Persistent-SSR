export const PRESETS = new Set(['standard', 'ptc', 'cordis'])
export const EVENT = 'plugin:dsh-persistent-ssr/state'
export const LABELS = {
  idle: '等待任务', plan: '确认目标', work: '执行与取证', challenge: '复查假设',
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
    enabled, label: LABELS[phase], detail: task?.reason || task?.next || '',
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
        if (!active(state.task)) return state
        const evidence = [...state.task.evidence.slice(-47), change.receipt]
        const lastWrite = change.receipt.write && change.receipt.ok ? change.receipt.n : state.task.lastWrite
        return update(state, { task: { ...state.task, evidence, serial: change.receipt.n, lastWrite } })
      }
      if (change.patch) return update(state, { task: { ...state.task, ...change.patch } })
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

export function status(state) {
  const { view, task } = state
  const limit = state.enabled && state.minutes ? ' · 每个任务上限 ' + state.minutes + ' 分钟' : ''
  const lines = ['DSH Persistent SSR：' + (state.enabled ? '已开启' : '已关闭') + limit]
  if (!task) return lines[0]
  lines.push(view.label + ' · ' + view.passed + '/' + view.total + ' 已通过', task.goal || task.request)
  if (task.limits) lines.push('限制：' + task.limits)
  for (const check of task.checks) {
    const label = { pass: '通过', fail: '未通过', pending: '待验证', unable: '无法验证' }[check.status]
    const proof = check.evidence ? '（' + check.evidence.tool + ' · ' + check.evidence.call + '）' : ''
    lines.push('• ' + check.id + ' ' + label + '：' + check.requirement +
      (check.version ? ' [' + check.version + '] ' + check.finding + proof : ''))
  }
  if (task.best) lines.push('最佳版本：' + task.best.version + ' · ' + task.best.basis)
  if (task.attempts.length) lines.push('尝试记录：' + task.attempts.map(a =>
    a.route + '：' + a.result + (a.learning ? '，' + a.learning : '')).join('；'))
  if (task.reason) lines.push('原因：' + task.reason)
  if (task.next) lines.push('下一步：' + task.next)
  return lines.join('\n')
}
