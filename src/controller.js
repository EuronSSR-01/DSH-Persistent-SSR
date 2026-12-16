import { randomUUID } from 'node:crypto'
import { active, resumable, status } from './session.js'
import { startTask, plan, evaluate, receipt, describe, mutations } from './task.js'
import { Delegations, reviewRequest, reviewResult, scopeChild } from './delegation.js'
import { POLICY, registerTools } from './tools.js'

function notice(text) {
  return Object.freeze({
    id: randomUUID(), role: 'user', source: { kind: 'persistent-ssr' },
    content: [{ type: 'text', text: '[DSH Persistent SSR] ' + text }],
  })
}

function userText(messages) {
  return messages.filter(m => m.source.kind === 'user')
    .flatMap(m => m.content.map(b => b.type === 'text' ? b.text : '[' + b.type + ']')).join('\n').trim()
}

const stopRequest = /^(?:请|先|现在|就)*(?:停止|停下|暂停|别做了|不用继续了|不要继续|等我确认|stop|pause)(?:任务|执行|工作|来|一下|吧|了|等我(?:确认|批准|同意|通知)|再继续|[，,。.!！\s])*$/iu
const restricted = ['subagent', 'subagent_fork', 'workflow', 'ralph', 'create_goal', 'update_goal']

export function createController({ ctx, read, write, blocked }) {
  const sessions = new Map()
  const children = new Map()
  const patch = (agent, fields) => write(agent, { patch: fields })
  const current = agent => {
    if (!sessions.has(agent)) return
    const state = read(agent)
    if (state.enabled && !state.closing && active(state.task)) return state.task
  }
  const reportError = err => ctx.logger.error(err)

  function bind(agent) {
    if (sessions.has(agent)) return
    const record = { modalities: [], timer: null, busy: false, generation: 0, errors: 0, compacted: false }
    record.pool = new Delegations(ctx, agent, children, running => {
      if (current(agent)) patch(agent, { running })
    })
    const tools = agent.ctx.tools
    const cleanups = []
    try {
      // Older hosts reject unknown tool names. The execution guard below still covers late registrations.
      const deny = restricted.filter(name => tools.get(name, agent))
      if (deny.length) cleanups.push(tools.restrict({ deny }))
      cleanups.push(tools.guard(exec => {
        if (restricted.includes(exec.name)) return 'DSH Persistent SSR 负责续跑和派工，不能叠加调度器。'
        if (read(agent).closing) return 'DSH Persistent SSR 正在关闭。'
        const task = read(agent).task
        if (exec.name === 'send_message') {
          const id = exec.arguments?.agent
          if (!record.pool.jobs.has(id) || ctx.agents.get(id)?.status !== 'running') {
            return '只能用本次委派返回的 id 联系仍在工作的子智能体，不能唤醒旧任务。'
          }
        }
        if (record.pool.jobs.size && mutations.has(exec.name)) {
          const conflict = record.pool.writeConflict(exec.arguments?.file_path)
          if (conflict) return conflict
        }
        if (active(task) && !task.checks.length && mutations.has(exec.name)) return '写入前请先用 persistent_plan 固定验收标准。'
        if (task?.end && !task.closed && exec.name !== 'present') return '停止决定已生效，请直接交付当前成果。'
      }))
      cleanups.push(registerTools(agent, (name, args, signal) => run(agent, name, args, signal)))
      cleanups.push(agent.ctx.systemPrompt.section({
        name: 'persistent-ssr:policy', order: ctx.systemPrompt.getSectionOrder('TEAM_POLICY') + 1,
        interpolate: false, text: POLICY, retirement: 'DSH Persistent SSR 已关闭，停止持续执行和自动委派。',
      }))
      record.dispose = () => { for (const remove of cleanups.reverse()) remove() }
      sessions.set(agent, record)
    } catch (err) {
      for (const remove of cleanups.reverse()) remove()
      throw err
    }
  }

  function unbind(agent) {
    const record = sessions.get(agent)
    if (!record) return
    sessions.delete(agent)
    clearTimeout(record.timer)
    record.generation++
    record.dispose()
    return record.pool.cancel().catch(reportError)
  }

  function arm(agent, deadline) {
    const record = sessions.get(agent)
    clearTimeout(record.timer)
    if (deadline) {
      record.timer = setTimeout(() => {
        if (current(agent)) void stop(agent, '已到用户设置的时间上限').catch(reportError)
      }, Math.max(0, deadline - Date.now()))
      record.timer.unref()
    }
  }

  async function stop(agent, reason) {
    const record = sessions.get(agent)
    if (!record) return
    clearTimeout(record.timer)
    record.generation++
    const { task } = read(agent)
    if (active(task) || (task && !task.closed && agent.status === 'running')) {
      patch(agent, { end: 'stopped', reason, running: 0 })
      if (agent.status === 'running') agent.cancel({ kind: 'user' }, { keepInbox: true })
    }
    await record.pool.cancel()
  }

  function interrupt(agent) {
    patch(agent, { end: 'interrupted', reason: '上次执行未正常结束。请先查看现场，确认后继续。', running: 0 })
  }

  async function resume(agent, signal) {
    const state = read(agent)
    if (!resumable(state.task) || state.closing) throw new Error('没有待恢复的任务。')
    if (agent.status !== 'idle') throw new Error('当前仍在工作，请等停止完成。')
    const record = sessions.get(agent)
    await record.pool.cancel()
    signal.throwIfAborted()
    if (agent.status !== 'idle' || state.task !== read(agent).task) throw new Error('会话进展已变化，请先查看状态。')
    const deadline = state.minutes ? Date.now() + state.minutes * 60000 : 0
    record.generation++
    record.errors = 0
    patch(agent, {
      end: '', closed: false, phase: state.task.checks.length ? 'work' : 'plan', running: 0,
      reason: '', nudges: 0, deadline, review: null,
    })
    arm(agent, deadline)
    agent.steer(notice('用户明确确认恢复。先核对现场和已执行的操作，禁止重复产生外部副作用。\n' + status(state)))
  }

  async function independent(agent, task, mode, decision, signal) {
    const record = sessions.get(agent)
    const purpose = mode === 'explore' ? mode : decision
    const cached = task.review
    if (cached && cached.version === task.version && cached.serial === task.serial &&
        cached.revision === task.revision && cached.decision === purpose) {
      return reviewResult(task, purpose, cached.review)
    }
    if (!task.allowDelegation && mode === 'explore') {
      return { escalated: true, phase: 'compare', next: '本任务禁止委派。自行从原始要求复查，比较独立解释并做区分实验。' }
    }
    try {
      const jobs = await record.pool.start(task, [reviewRequest(task, mode)], signal, true)
      const [report] = await record.pool.collect([jobs[0].id], signal)
      if (report.error) throw new Error(report.error)
      return reviewResult(task, purpose, report.structured)
    } catch (err) {
      signal.throwIfAborted()
      return { end: 'blocked', reason: '缺少必要的独立核查：' + err.message,
        next: '请先解决独立核查的授权、可用模型或环境条件，再恢复任务。' }
    }
  }

  async function run(agent, name, args, signal) {
    const task = current(agent)
    if (!task) throw new Error('当前没有可继续的 DSH Persistent SSR 任务。请先确认用户要求。')
    const record = sessions.get(agent)
    if (name === 'persistent_status') {
      return JSON.stringify({
        goal: task.goal, limits: task.limits, checks: task.checks, previous: task.inherited, evidence: task.evidence,
        attempts: task.attempts.slice(-6), best: task.best, next: task.next, phase: task.phase,
        running: [...record.pool.jobs.keys()], capabilities: record.modalities,
      })
    }
    if (record.busy) throw new Error('已有状态操作在执行。请先等待结果。')
    record.busy = true
    const generation = record.generation
    const ensureCurrent = () => {
      signal.throwIfAborted()
      if (record.generation !== generation || current(agent)?.revision !== task.revision) {
        throw new Error('任务已停止或要求已改变，旧结果不再适用。')
      }
    }
    try {
      if (name === 'persistent_plan') {
        patch(agent, plan(task, args))
        return describe(current(agent)) + ' 标准编号按顺序从 1 开始。'
      }
      if (name === 'persistent_delegate') {
        if (!task.checks.length) throw new Error('先固定目标和验收范围。')
        const jobs = await record.pool.start(task, args.jobs, signal)
        ensureCurrent()
        return JSON.stringify(jobs)
      }
      if (name === 'persistent_collect') {
        const reports = await record.pool.collect(args.ids, signal)
        ensureCurrent()
        return JSON.stringify(reports)
      }
      if (task.running) throw new Error('先调用 persistent_collect 回收委派，整合并独立验证后再作阶段决定。')
      const evaluation = evaluate(task, args)
      patch(agent, evaluation.patch)
      if (evaluation.review) {
        const conclusion = await independent(agent, current(agent), evaluation.review, evaluation.decision, signal)
        ensureCurrent()
        patch(agent, conclusion)
      }
      const result = read(agent).task
      if (result.end) clearTimeout(record.timer)
      return describe(result) + (result.reason ? '\n依据：' + result.reason : '') +
        (result.best ? '\n已记录最佳版本：' + result.best.version + ' · ' + result.best.basis : '')
    } finally {
      record.busy = false
    }
  }

  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    const record = sessions.get(agent)
    if (!record || message.source.kind !== 'user' || !current(agent)) return
    // Invalidate work immediately, including a parent waiting for an activation.
    if (stopRequest.test(userText([message]))) {
      void stop(agent, '用户要求暂停').catch(reportError)
    } else if (!agent.inbox.nextTurn.some(m => m.id === message.id)) {
      record.generation++
      void record.pool.cancel().catch(reportError)
    }
  })

  ctx.on('agent/pre-step', async ({ agent, messages, modelSelection, signal }, next) => {
    const record = sessions.get(agent)
    if (!record) return next()
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted || !read(agent).enabled) return decision
    const input = userText(messages)
    const state = read(agent)
    if (state.closing || (input && stopRequest.test(input))) {
      if (active(state.task)) await stop(agent, '用户要求暂停')
      return { kind: 'reject' }
    }
    const conflict = blocked(agent)
    if (conflict) {
      if (active(state.task)) patch(agent, { end: 'blocked', reason: conflict })
      return decision
    }
    if (input) {
      const editing = active(state.task) || (state.task && !state.task.closed && state.task.end !== 'stopped')
      record.generation++
      record.errors = 0
      await record.pool.cancel()
      signal.throwIfAborted()
      const task = startTask(editing ? state.task.request + '\n最新修正：' + input : input, state.minutes, editing ? state.task : null)
      if (editing) {
        task.deadline = state.task.deadline
        task.next = '根据用户最新修正更新验收要求，仅复用不受影响的事实。'
      }
      write(agent, { task })
      arm(agent, task.deadline)
    }
    const task = current(agent)
    if (!task) {
      if (messages.some(message => message.source.kind === 'persistent-ssr')) return { kind: 'reject' }
      return decision
    }
    if (task.deadline && Date.now() >= task.deadline) {
      await stop(agent, '已到用户设置的时间上限')
      return { kind: 'reject' }
    }
    if (record.route !== modelSelection.provider + '/' + modelSelection.model) {
      const info = await ctx.llm.resolveModelInfo(modelSelection.provider, modelSelection.model, signal)
      if ((!modelSelection.reasoningEffort || modelSelection.reasoningEffort === 'max') &&
          !info.reasoning?.efforts.some(e => e.id === 'max')) {
        patch(agent, { end: 'blocked', reason: '当前主模型不支持 Max，请选择支持的模型或明确指定其他强度再恢复。' })
        return { kind: 'reject' }
      }
      record.modalities = info.inputModalities || ['text']
      record.route = modelSelection.provider + '/' + modelSelection.model
    }
    if (record.signal !== signal) {
      record.signal = signal
      signal.addEventListener('abort', () => {
        record.generation++
        clearTimeout(record.timer)
        void record.pool.cancel().catch(reportError)
      }, { once: true })
    }
    if (input) {
      const reminder = notice(task.next + '。当前模型声明的输入能力：' + record.modalities.join('、') +
        '。有疑点先取证。必要委派需符合用户授权。' +
        (task.inherited.length ? '用 persistent_status 的 previous 查看可复用的原标准。' : ''))
      return { ...decision, messages: [...decision.messages, reminder] }
    }
    if (record.compacted) {
      record.compacted = false
      const reminder = notice('压缩后继续同一目标。先用 persistent_status 查看已验证条目、排除的假设及最佳版本。' +
        task.goal + '。限制：' + task.limits + '。' + describe(task))
      return { ...decision, messages: [...decision.messages, reminder] }
    }
    return decision
  })

  ctx.on('tools/result', (exec, result) => {
    const child = children.get(exec.agent?.id)
    const agent = child?.parent ?? exec.agent
    const task = current(agent)
    if (!task || exec.signal.aborted) return
    const record = sessions.get(agent)
    const entry = receipt(task, exec, result, record.modalities)
    if (child && !entry?.write) return
    if (entry) write(agent, { receipt: entry })
    if (exec.name.startsWith('persistent_') && exec.name !== 'persistent_status') {
      record.errors = result.isError ? record.errors + 1 : 0
      if (record.errors >= 4) {
        patch(agent, { end: 'blocked', reason: '连续无法完成验证协议。请查阅工具返回的具体错误。' })
        clearTimeout(record.timer)
        void record.pool.cancel().catch(reportError)
        agent.cancel({ kind: 'user' }, { keepInbox: true })
      }
    }
  })

  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    const task = current(agent)
    if (!task || signal.aborted || blocked(agent) || agent.inbox.nextTurn.length || agent.inbox.nextStep.length) return
    const record = sessions.get(agent)
    if (record.pool.jobs.size) {
      const generation = record.generation
      const reports = await record.pool.collect([], signal)
      if (!signal.aborted && current(agent) && generation === record.generation) {
        agent.steer(notice('委派已回收。核查实际产物，按原始标准验证后再交付：' + JSON.stringify(reports)))
      }
      return
    }
    if (task.nudges >= 2) {
      patch(agent, { end: 'blocked', reason: '模型未按要求提供可验证的停止依据，不能判为完成。', next: describe(task) })
      clearTimeout(record.timer)
      return
    }
    patch(agent, { nudges: task.nudges + 1 })
    agent.steer(notice('尚不能结束。' + describe(task)))
  })

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end' && event.type !== 'compaction/end') return
    const agent = ctx.agents.get(session.header.id)
    const record = sessions.get(agent)
    if (!record) return
    if (event.type === 'compaction/end') {
      record.compacted = true
      return
    }
    clearTimeout(record.timer)
    if (record.pool.jobs.size) void record.pool.cancel().catch(reportError)
  }, { global: true })

  return {
    bind, unbind, stop, interrupt, resume,
    onChild(agent) {
      const child = children.get(agent.id)
      if (child) scopeChild(agent, child.spec)
    },
    async dispose() {
      await Promise.all([...sessions.keys()].map(unbind))
    },
  }
}
