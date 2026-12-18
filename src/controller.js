import { randomUUID } from 'node:crypto'
import { active, resumable, delegationStatus, release } from './session.js'
import { startTask, plan, evaluate, receipt, describe, mutations, suggestions, projectRestriction, EvidenceGap, candidate, reportHint } from './task.js'
import { remember, retain, savedOutput, checkCopy, capture, historyOf, copyPath } from './candidates.js'
import { Delegations, blindPair, preference, reviewHint, reviewRequest, reviewResult, scopeChild } from './delegation.js'
import { POLICY, registerTools } from './tools.js'
import { candidateAdvice, visualAdvice, qualityAdvice, iterationAdvice } from './visual.js'
import { inspectImage, timingAdvice } from './diagnostics.js'
import { continuation, reopened, newCandidate, resumeMessage, sideMessage } from './continuation.js'
import { productFiles, versions, changedFiles } from './changes.js'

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
const closingTools = new Set(['persistent_status', 'todo_write', 'present', 'job_list', 'read', 'list', 'ls'])

function closingCall(exec, jobs) {
  if (closingTools.has(exec.name)) return true
  if (exec.name === 'job_kill') return jobs.has(exec.arguments?.job_id)
  if (exec.name !== 'run_code' || exec.arguments.sandbox_permissions) return false
  // PTC wraps native tools. Only a single literal closing call, never a general program.
  const call = /^\s*(?:inspect\(\s*|return\s+)?await\s+tools\.(persistent_status|todo_write|job_kill|job_list|list|ls|read)\(\s*(\{[\s\S]*\})\s*\)\s*\)?\s*;?\s*$/u.exec(exec.arguments.code)
  if (!call) return false
  try { return closingCall({ name: call[1], arguments: JSON.parse(call[2]) }, jobs) } catch { return false }
}

// A blind vote cannot erase known regressions or settle other image checks.
function resolveContrast(choice, owner, checks, regression) {
  const { verdict, reason, action, test } = choice
  if (verdict === 'unavailable' || ['worse', 'mixed'].includes(owner?.verdict)) return
  if (['better', 'equal'].includes(verdict)) {
    if (checks.filter(c => c.kind === 'open' && c.proof === 'image').length !== 1) return
    if (owner ? !(verdict === 'equal' && owner.verdict === 'better') : regression) return
  }
  return { verdict, reason: [reason, action, test].filter(Boolean).join('；') }
}

function repeatHint(record, entry, exec) {
  if (entry.write) {
    record.previousTest = null
    record.timingHint = ''
    record.repeat = ''
    return
  }
  const command = exec.arguments?.command
  const script = command?.match(/^\s*(?:node|python|py|pwsh|bash)\s+[^;|>\r\n]+/iu)?.[0].trim()
  const input = script || command || (entry.media.length ? entry.file : '')
  if (!input || (!script && entry.ok && !entry.media.length && !entry.matches?.length && !entry.affected?.length)) return
  const previous = record.previousTest
  if (previous && previous.tool === exec.name && previous.input === input &&
      previous.cwd === exec.arguments?.workdir && previous.ok === entry.ok) {
    record.repeat = entry.ok ? '重复使用同一输入。若结果无变化，复用有效记录，只补未验证项，不必再跑全套。'
      : '相同调用重复失败。先定位是验证脚本、输入、环境还是产品问题，用最小失败样本检查再复验。'
  }
  // Local comparison only. Never put command text in plugin session events.
  record.previousTest = { tool: exec.name, input, cwd: exec.arguments?.workdir, ok: entry.ok }
}

export function createController({ ctx, read, write: publish, blocked }) {
  const sessions = new Map()
  const children = new Map()
  // A failed host commit isn't a failed product check. Keep the last durable
  // state, allow ordinary work, and never approve a task with missing records.
  function write(agent, change) {
    try {
      return publish(agent, change)
    } catch (error) {
      const record = sessions.get(agent)
      if (!record || !read(agent).task) throw error
      record.fault = '插件未能保存本次记录。保留已有成果，继续可独立完成的工作；勿重复提交或宣称验收通过。'
      record.repeat = record.fault
      if (!change.receipt) throw new Error(record.fault, { cause: error })
      ctx.logger.error(error)
    }
  }
  const patch = (agent, fields) => write(agent, { patch: fields })
  const current = agent => {
    if (!sessions.has(agent)) return
    const state = read(agent)
    if (state.enabled && !state.closing && active(state.task)) return state.task
  }
  const reportError = err => ctx.logger.error(err)

  function bind(agent) {
    if (sessions.has(agent)) return
    const record = {
      modalities: [], timer: null, busy: false, generation: 0, compacted: false,
      outputs: new Map(), observations: new Map(), projectRule: '', gap: null, jobs: new Set(), promptedAt: null,
    }
    record.pool = new Delegations(ctx, agent, children, running => {
      if (current(agent)) patch(agent, { running })
    }, (mode, id, duty) => {
      const task = current(agent)
      if (!task) return
      const counts = { delegated: 0, explored: 0, reviewed: 0, ...task.counts }
      counts.delegated++
      if (mode === 'explore') counts.explored++
      else if (mode) counts.reviewed++
      const assignment = { id, duty, automatic: !!mode, state: 'running', revision: task.revision }
      patch(agent, { counts, assignments: [...(task.assignments || []), assignment] })
    })
    record.pool.settled = (id, state) => {
      if (!sessions.has(agent)) return
      const task = read(agent).task
      if (task?.assignments?.some(job => job.id === id)) {
        patch(agent, { assignments: task.assignments.map(job => job.id === id ? { ...job, state } : job) })
      }
    }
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
        if (task?.end && !task.closed && !closingCall(exec, record.jobs)) return describe(task)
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

  async function reconcile(agent, task, signal) {
    if (!task?.fileVersions || !Object.keys(task.fileVersions).length) return task
    const cwd = ctx.workingDirectory.get(agent.session)
    const now = await versions(ctx.get('fs'), cwd, Object.keys(task.fileVersions), signal)
    signal.throwIfAborted()
    if (read(agent).task !== task) throw new Error('现场已变化，请查看最新状态。')
    const change = changedFiles(task, now, cwd)
    if (change) {
      sessions.get(agent).outputs.clear()
      write(agent, { receipt: { n: task.serial + 1, call: randomUUID(), tool: 'workspace_change',
        ok: true, write: true, media: [], ...change }, versions: now })
    }
    return read(agent).task
  }

  async function reopen(agent, signal, input = '') {
    const record = sessions.get(agent)
    const state = read(agent)
    const task = await reconcile(agent, state.task, signal)
    const fields = reopened(task, state.minutes, record.projectRule || projectRestriction(agent.session))
    if (!task.end) fields.deadline = task.deadline
    if (input) Object.assign(fields, newCandidate(task, input))
    record.previousTest = null
    record.repeat = ''
    record.promptedAt = null
    patch(agent, fields)
    record.fault = ''
    arm(agent, fields.deadline)
    return resumeMessage(read(agent).task)
  }

  async function resume(agent, signal) {
    const state = read(agent)
    if (!resumable(state.task) || state.closing) throw new Error('没有待恢复的任务。')
    if (agent.status !== 'idle') throw new Error('当前仍在工作，请等停止完成。')
    const record = sessions.get(agent)
    await record.pool.cancel()
    signal.throwIfAborted()
    if (agent.status !== 'idle' || state.task !== read(agent).task) throw new Error('会话进展已变化，请先查看状态。')
    record.generation++
    record.gap = null
    agent.steer(notice(await reopen(agent, signal)))
  }

  async function independent(agent, task, mode, decision, signal) {
    const record = sessions.get(agent)
    const purpose = mode === 'stop' ? decision : mode
    const cached = task.review
    if (cached && cached.version === task.version && cached.serial === task.serial &&
        cached.revision === task.revision && cached.decision === purpose && cached.review.verdict !== 'insufficient') {
      return reviewResult(task, purpose, cached.review)
    }
    if (!task.allowDelegation) {
      if (mode === 'stop') return { end: 'blocked', reason: '需独立复核：' + (task.restriction || '原计划禁止委派') }
      return { escalated: true, phase: 'compare', next: '本任务禁止委派。自行从原始要求复查，比较独立解释并做区分实验。' }
    }
    try {
      const jobs = await record.pool.start(task, [reviewRequest(task, mode, decision)], signal, mode)
      const [report] = await record.pool.collect([jobs[0].id], signal)
      if (report.error) throw new Error(report.error)
      const verdict = reviewResult(task, purpose, report.structured)
      if (mode !== 'stop' && verdict.end === 'blocked') {
        return { phase: 'challenge', next: verdict.next, reason: verdict.reason, review: verdict.review }
      }
      return { ...verdict, reviewIssue: '' }
    } catch (err) {
      signal.throwIfAborted()
      if (mode !== 'stop') return { phase: 'challenge', reviewIssue: err.message, escalated: true,
        next: '此次独立检查不可用：' + err.message + '。先自行找反例，继续可独立完成的工作。' }
      return { end: 'blocked', reason: '缺少必要的独立核查：' + err.message, reviewIssue: err.message,
        next: '请先解决独立核查的授权、可用模型或环境条件，再恢复任务。' }
    }
  }

  async function compareImages(record, task, pair, signal) {
    if (task.choice?.key === pair.key) return { ...task.choice, version: task.version }
    const spec = { label: '同条件盲评', role: 'visual', context: 'fresh', prompt: '仅按附图比较', pair }
    try {
      const [job] = await record.pool.start(task, [spec], signal, 'pair')
      const [report] = await record.pool.collect([job.id], signal)
      if (report.error) throw new Error(report.error)
      return { ...preference(pair, report.structured, task.version), at: task.serial }
    } catch (err) {
      signal.throwIfAborted()
      return { key: pair.key, version: task.version, against: pair.against, reason: err.message, verdict: 'unavailable' }
    }
  }

  function rememberReports(agent, reports) {
    const task = current(agent)
    if (!task?.assignments || !reports.length) return reports
    patch(agent, { assignments: task.assignments.map(job => {
      const result = reports.find(r => r.id === job.id)
      return result ? { ...job, summary: (result.error || result.output || '').slice(0, 800) } : job
    }) })
    return reports.map(report => {
      const hint = !report.error && reviewHint(task, report.id, report.output)
      return hint ? { hint, ...report } : report
    })
  }

  async function run(agent, name, args, signal) {
    let task = name === 'persistent_status' ? read(agent).task : current(agent)
    if (!task) throw new Error('当前没有可继续的 DSH Persistent SSR 任务。请先确认用户要求。')
    const record = sessions.get(agent)
    if (name === 'persistent_status') {
      const changed = (args.version && args.version !== task.version) || task.lastWrite > task.checkedAt
      return JSON.stringify({
        release, pluginIssue: record.fault, version: task.version, phase: task.phase, next: task.next,
        draft: task.draft?.checks.map(c => c.id), reportHint: reportHint(task), activeJobs: [...record.jobs],
        goal: task.goal, limits: task.limits, checks: task.checks.map(check => ({
          ...check, suggestions: suggestions(task, check, changed),
        })), previous: task.inherited,
        end: task.end, reason: task.reason, delegation: delegationStatus(task), counts: task.counts,
        evidence: task.evidence.map(({ imageRef, call, ...entry }) => entry),
        creative: task.creative, planIdea: task.planIdea, history: historyOf(task), choice: task.choice,
        assignments: task.assignments, profiles: task.profiles, delivery: task.delivery, direction: task.direction,
        review: task.review, reference: task.reference, earlier: task.earlier, priorReview: task.priorReview,
        saved: task.snapshot || task.best?.copy ? savedOutput(task) : undefined,
        attempts: task.attempts.slice(-6), best: task.best,
        running: [...record.pool.jobs.keys()], capabilities: record.modalities,
      })
    }
    if (name === 'persistent_best') return savedOutput(task, args.number, args.version)
    if (record.fault && name !== 'persistent_collect') return record.fault
    if (record.busy) throw new Error('已有状态操作在执行。请先等待结果。')
    record.busy = true
    const generation = record.generation
    const ensureCurrent = () => {
      signal.throwIfAborted()
      if (record.fault) throw new Error(record.fault)
      if (record.generation !== generation || current(agent)?.revision !== task.revision) {
        throw new Error('任务已停止或要求已改变，旧结果不再适用。')
      }
    }
    try {
      if (name === 'persistent_plan') {
        const fixed = plan(task, args, record.projectRule || projectRestriction(agent.session), record.modalities)
        if (fixed.complex && fixed.allowDelegation) {
          try {
            if (!ctx.subagents.capacityOf(agent).limit) throw new Error('DSH 未开放并发名额')
            await record.pool.selection('spawn', true, '独立复核', signal)
          } catch (err) {
            signal.throwIfAborted()
            fixed.reviewIssue = err.message
          }
          ensureCurrent()
        }
        const targets = [...fixed.artifacts, ...fixed.checks.flatMap(c => c.paths || [])]
        if (targets.length) {
          fixed.fileVersions = { ...task.fileVersions, ...await versions(ctx.get('fs'), ctx.workingDirectory.get(agent.session), targets, signal) }
          ensureCurrent()
        }
        patch(agent, fixed)
        if (fixed.proactive && fixed.allowDelegation && !fixed.reviewIssue) {
          const idea = await independent(agent, current(agent), 'explore', null, signal)
          ensureCurrent()
          const proposal = idea.review?.review
          if (proposal && proposal.verdict !== 'insufficient') {
            patch(agent, { planIdea: [proposal.finding, proposal.action, proposal.test].filter(Boolean).join('；') })
          } else patch(agent, { ideaIssue: idea.reviewIssue || idea.reason })
        }
        const planned = current(agent)
        const review = !planned.complex ? '' : planned.allowDelegation ? '结束前需要独立复核。'
          : planned.mandatory ? '必要复核受限，不能自行批准通过。' : '交付前需强化自检，标明未独立复核。'
        const unavailable = planned.checks.filter(c => c.kind === 'open' && ['image', 'video', 'audio'].includes(c.proof) &&
          !record.modalities.includes(c.proof))
        return [describe(planned), delegationStatus(planned), review, visualAdvice(planned), qualityAdvice(planned), planned.delivery,
          planned.planIdea && '独立构思（候选，尚未验证）：' + planned.planIdea,
          planned.ideaIssue && '独立构思不可用，按原题自行比较方案：' + planned.ideaIssue,
          unavailable.length && '当前不能感知 ' + [...new Set(unavailable.map(c => c.proof))].join('、') +
            '。分开验证可测行为；无感知能力的质量项标 unable，留下可审阅入口，用 human 交付，不反复转码。',
          ...planned.checks.map(check => check.id + '. ' + check.requirement + ' · ' + check.kind + '/' + check.proof +
            (check.proof === 'tool' ? ' · 实测结果标识：' + (check.marker || check.test) : ''))].filter(Boolean).join('\n')
      }
      if (name === 'persistent_delegate') {
        if (!task.checks.length) throw new Error('先固定目标和验收范围。')
        if (task.phase === 'handoff') return '当前只收尾，不扩展委派。发现实际问题请先用 fix 或 reroute 返回执行。'
        const jobs = await record.pool.start(task, args.jobs, signal)
        ensureCurrent()
        return JSON.stringify(jobs)
      }
      if (name === 'persistent_collect') {
        const reports = await record.pool.collect(args.ids, signal)
        ensureCurrent()
        return JSON.stringify(rememberReports(agent, reports))
      }
      if (task.running) throw new Error('先调用 persistent_collect 回收委派，整合并独立验证后再作阶段决定。')
      if (args.keepJobs?.some(id => !record.jobs.has(id))) throw new Error('keepJobs 只能指定本任务仍在运行的作业。')
      task = await reconcile(agent, task, signal)
      ensureCurrent()
      let evaluation, copy, choice
      const context = { ...task, capabilities: record.modalities }
      try {
        evaluation = evaluate(context, args)
        if (args.copy) {
          const name = copyPath(args.copy)
          const checked = await checkCopy(ctx.get('fs'), ctx.workingDirectory.get(agent.session), name, signal)
          ensureCurrent()
          if (checked === 'missing') throw new EvidenceGap('未找到工作区内的另存副本。核对 copy 路径，或省略此项；不要重复测试。')
          copy = { copy: name, copyVerified: checked === 'present' }
        }
        const { checks, version, attempts } = evaluation.patch
        const contrast = attempts.at(-1).contrast
        const decision = args.decision
        const judge = task.visual && task.allowDelegation && !task.limited && !task.reviewIssue &&
          checks.some(c => c.kind === 'open' && c.proof === 'image' && c.version === version && c.evidence) &&
          !['repair_test', 'blocked', 'exhausted'].includes(decision) &&
          (contrast || task.proactive || (task.creative !== '业务界面' && ['review', 'handoff', 'completed', 'quality', 'human'].includes(decision)))
        if (judge) {
          const observed = { ...context, checks, version }
          const pair = blindPair(observed)
          if (pair) {
            choice = await compareImages(record, observed, pair, signal)
            ensureCurrent()
            const resolved = resolveContrast(choice, contrast, checks, task.regression)
            if (resolved) evaluation = evaluate(context, { ...args, contrast: resolved })
          }
        }
        const best = evaluation.patch.best
        if (best && best !== task.best && copy) Object.assign(best, copy)
      } catch (err) {
        if (!(err instanceof EvidenceGap)) throw err
        // New receipt numbers and rewritten reports are not progress on a
        // missing measurement. A product edit or a resolved check is.
        const key = err.missing
          ? [task.lastWrite, err.missing, err.draft.checks.filter(c => c.status === 'pass').map(c => c.id)]
          : [task.serial, err.message]
        const signature = JSON.stringify(key)
        const count = record.gap?.signature === signature ? record.gap.count + 1 : 1
        record.gap = { signature, count }
        const next = '待补验：' + err.message + (err.missing && count > 1
          ? '\n同一缺口尚无新证据。不要为匹配格式另写脚本或重跑全套；核对已有报告，只补真实缺项。' : '')
        if (count >= 4) {
          clearTimeout(record.timer)
          const reason = err.missing ? '标准 ' + err.missing.join('、') + ' 仍缺可确认的实测结果，已暂停重复补验。'
            : '反复提交相同缺口，已暂停补验。现有成果保留，尚未验收。'
          patch(agent, { end: 'interrupted', reason, next, draft: err.draft || task.draft || null })
          return describe(read(agent).task) + '\n' + reason + '请交付现有成果，说明未验项与恢复条件。'
        }
        patch(agent, { next, draft: err.draft || null })
        return next
      }
      const { best, ...progress } = evaluation.patch
      if (choice) progress.choice = choice
      const item = capture(task, progress, record.outputs, copy, progress.inspected ? candidate(task) : null)
      const promotion = {}
      let useSnapshot
      if (best !== task.best) {
        promotion.best = best
        if (!best) promotion.snapshot = null
        else if (task.artifacts?.length && !(task.snapshot?.version === best.version &&
            task.best && task.lastWrite <= task.best.serial)) {
          const saved = item || task.history?.find(c => c.version === best.version && c.serial >= task.lastWrite)
          if (saved?.snapshot) useSnapshot = best.version
          else promotion.snapshot = retain(record.outputs, task, best.version)
        }
      }
      record.gap = null
      const archive = item ? { candidate: item } : {}
      const promote = useSnapshot ? { useSnapshot } : {}
      if (evaluation.review) {
        write(agent, { patch: progress, ...archive })
        const conclusion = await independent(agent, current(agent), evaluation.review, evaluation.decision, signal)
        ensureCurrent()
        const accepted = conclusion.review?.review.verdict === 'sufficient'
        if (accepted || !best) write(agent, { patch: { ...promotion, ...conclusion }, ...promote })
        else patch(agent, conclusion)
      } else write(agent, { patch: { ...progress, ...promotion }, ...archive, ...promote })
      const result = read(agent).task
      if (result.end) {
        clearTimeout(record.timer)
        for (const id of args.keepJobs || []) record.jobs.delete(id)
      }
      if (!result.end && !evaluation.review && result.phase === 'work' &&
          ['continue', 'fix'].includes(args.decision) && !result.next && !choice) {
        return '已记录 ' + result.version + '。继续解决当前差距，普通修改不用逐步提交。' + iterationAdvice(result, args)
      }
      return describe(result) + (result.reason ? '\n依据：' + result.reason : '') +
        (choice ? '\n同条件盲评（对照 ' + choice.against + '）：' + choice.verdict + ' · ' + choice.reason : '') +
        (item ? '\n已留候选 ' + item.version + (item.strength ? ' · 保留：' + item.strength : '') : '') +
        (result.best ? '\n已记录最佳版本：' + result.best.version + ' · ' + result.best.basis : '') +
        (result.snapshot || result.best?.copy ? '\n' + savedOutput(result) : '') +
        (!result.end ? iterationAdvice(result, args) : '')
    } finally {
      record.busy = false
    }
  }

  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    const record = sessions.get(agent)
    if (!record || message.source.kind !== 'user' || !current(agent)) return
    // Invalidate work immediately, including a parent waiting for an activation.
    const input = userText([message])
    if (stopRequest.test(input)) {
      void stop(agent, '用户要求暂停').catch(reportError)
    } else if (!sideMessage(current(agent), input) && !agent.inbox.nextTurn.some(m => m.id === message.id)) {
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
    const aside = input && sideMessage(state.task, input)
    if (input || decision.messages.some(m => m.source.kind === 'agent-instructions')) {
      record.projectRule = projectRestriction(agent.session, decision.messages)
      if ((!input || aside) && record.projectRule && state.task?.allowDelegation && active(state.task)) {
        record.generation++
        patch(agent, { restriction: record.projectRule, allowDelegation: false })
        await record.pool.cancel()
        signal.throwIfAborted()
      }
    }
    let resuming = ''
    if (aside) {
      resuming = (aside === 'question' ? '先据实简答用户的追问' : '按补充信息核对材料来源，只复查受影响的结论') +
        '，随后接着原任务，不重新立项或重复派工。' + describe(state.task)
    } else if (input) {
      const intent = continuation(state.task, input)
      record.generation++
      record.gap = null
      await record.pool.cancel()
      signal.throwIfAborted()
      if ((intent === 'resume' || intent === 'variant') && state.task.checks.length) {
        resuming = await reopen(agent, signal, intent === 'variant' ? input : '')
      } else {
        const editing = !!state.task && intent !== 'new' && (intent === 'revise' || intent === 'resume' ||
          active(state.task) || (!state.task.closed && state.task.end !== 'stopped'))
        const prior = editing ? await reconcile(agent, read(agent).task, signal) : null
        const request = editing ? prior.request + '\n最新修正：' + input : input
        const task = startTask(request, state.minutes, prior)
        const images = messages.filter(m => m.source.kind === 'user').flatMap(m => m.content)
          .filter(b => b.type === 'image' && b.attachment?.attachmentId).map(b => b.attachment.attachmentId)
        if (images.length || prior?.inputImages) task.inputImages = [...new Set([...(prior?.inputImages || []), ...images])]
        record.previousTest = null
        record.timingHint = ''
        record.repeat = ''
        record.promptedAt = null
        if (prior) {
          if (!prior.end) task.deadline = prior.deadline
          task.next = '根据最新修正更新要求，不变项用 reuse 引用原编号；旧候选只作对照。'
        } else {
          record.jobs.clear()
          record.outputs.clear()
        }
        write(agent, { task })
        record.fault = ''
        arm(agent, task.deadline)
      }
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
      const reminder = notice((resuming || task.next) + '。当前模型声明的输入能力：' + record.modalities.join('、') +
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
    const hint = record.repeat || ''
    record.repeat = ''
    const observed = candidate(task)
    if (observed && record.promptedAt !== task.checkedAt) {
      record.promptedAt = task.checkedAt
      const prior = task.best || task.history?.at(-1)
      const strength = prior?.preserve || prior?.strength
      const business = task.creative === '业务界面'
      const direction = business ? '' : prior ? '对照' + (task.best ? '最佳版 ' : '历史候选 ') + prior.version +
        (strength ? '，注意保留：' + strength : '') + '，给出 contrast 及退步或改善的具体依据。' :
        '先评估首版，不要等到交付才首次验收。'
      const entry = task.evidence.find(e => e.n === observed.receipt)
      const light = entry?.imageRef && !task.limited && !business
        ? await inspectImage(ctx.get('attachments'), entry.imageRef, signal) : ''
      if (current(agent) !== task) return decision
      const reminder = notice(hint + direction + light + candidateAdvice(task, entry) + '已取得候选证据 #' + observed.receipt + '（核对标准 ' + observed.id +
        '）。小修可直接继续；方向判断或大改前可用 persistent_checkpoint 简述优缺点，保留值得对比的版本。')
      return { ...decision, messages: [...decision.messages, reminder] }
    }
    if (hint) return { ...decision, messages: [...decision.messages, notice(hint)] }
    return decision
  })

  // Observe metadata after native edits. At a checkpoint/resume, recheck the
  // same paths to catch shell scripts or outside edits that changed the product.
  ctx.on('tools/execute', async (exec, next) => {
    const result = await next()
    const shell = exec.name === 'pwsh' || exec.name === 'bash'
    if ((!shell && !mutations.has(exec.name)) || exec.signal.aborted || exec.host) return result
    const agent = children.get(exec.agent?.id)?.parent ?? exec.agent
    const task = current(agent)
    if (!task || (!shell && !result.value)) return result
    const cwd = ctx.workingDirectory.get(agent.session)
    const files = shell ? Object.keys(task.fileVersions || {}) : productFiles(task, exec, result.value, cwd)
    if (files.length) {
      const seen = await versions(ctx.get('fs'), cwd, files, exec.signal)
      if (Object.keys(seen).length) sessions.get(agent)?.observations.set(exec.callId, seen)
    }
    return result
  })

  ctx.on('tools/result', (exec, result) => {
    const child = children.get(exec.agent?.id)
    const agent = child?.parent ?? exec.agent
    const task = current(agent)
    if (!task || exec.signal.aborted) return
    const record = sessions.get(agent)
    const cwd = mutations.has(exec.name) || ['pwsh', 'bash'].includes(exec.name) ? ctx.workingDirectory.get(agent.session) : undefined
    const observed = record.observations.get(exec.callId)
    record.observations.delete(exec.callId)
    const entry = receipt(task, exec, result, record.modalities, cwd, observed)
    if (child && !entry?.write) return
    if (entry?.scope === 'product' && record.promptedAt === task.checkedAt && !task.inspected && !task.draft) {
      const observed = candidate(task)
      if (observed && task.artifacts?.length) {
        const item = capture(task, { ...task, version: 'preview-' + observed.receipt }, record.outputs, null, observed)
        if (item) write(agent, { patch: {}, candidate: item })
      }
    }
    if (entry?.write && (entry.ok || entry.scope) && task.artifacts?.length) {
      if (cwd && mutations.has(exec.name)) remember(record.outputs, task, cwd, result.value)
      else if (entry.scope === 'product') {
        for (const name of record.outputs.keys()) {
          const file = (process.platform === 'win32' ? name.toLowerCase() : name).replaceAll('\\', '/')
          if (!observed?.[file] || observed[file] !== task.fileVersions?.[file]) record.outputs.delete(name)
        }
      }
    }
    if (entry) {
      repeatHint(record, entry, exec)
      if (exec.name === 'read' && !entry.ok && /\.(?:log|txt|json)$/iu.test(entry.file) &&
          result.content?.some(b => b.type === 'text' && /binary file/iu.test(b.text))) {
        record.repeat = '读取报告被判为二进制。先核对文件编码；Windows 日志可能为 UTF-16，请按实际编码只读提取所需结果。'
      }
      const timing = timingAdvice(entry.timing)
      if (timing && timing !== record.timingHint) {
        record.timingHint = timing
        record.repeat += timing
      }
      const updates = observed && Object.fromEntries(Object.entries(observed).filter(([file, v]) =>
        task.fileVersions?.[file] !== v))
      write(agent, updates && Object.keys(updates).length ? { receipt: entry, versions: updates } : { receipt: entry })
    }
    if (exec.name.startsWith('persistent_') && result.isError) {
      record.repeat = record.fault || '上次请求未登记。按具体提示修正参数或补缺项，不要重复相同提交。已有作品和有效证据仍可使用。'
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
        const findings = rememberReports(agent, reports)
        agent.steer(notice('委派已回收。核查实际产物，按原始标准验证后再交付：' + JSON.stringify(findings)))
      }
      return
    }
    if (record.fault) {
      patch(agent, { end: 'interrupted', reason: '插件记录异常，任务未验收。', next: '恢复后核对最后一次未登记的操作，再补验缺项。' })
      return
    }
    if (task.nudges >= 2) {
      patch(agent, { end: 'interrupted', reason: '尚未取得足够的交付依据，保留当前进度。', next: describe(task) })
      clearTimeout(record.timer)
      return
    }
    patch(agent, { nudges: task.nudges + 1 })
    agent.steer(notice('尚不能结束。' + describe(task)))
  })

  ctx.on('session/event', (session, event) => {
    if (!['turn/end', 'compaction/end', 'job/registered', 'job/settled'].includes(event.type)) return
    const agent = ctx.agents.get(session.header.id)
    const record = sessions.get(agent)
    if (!record) return
    // Registration and settlement are ordered even if the job finishes before tools/result.
    if (event.type === 'job/registered') {
      const { owner, kind, jobId, toolCall } = event.data
      if (owner === agent.id && toolCall?.callId && ['pwsh', 'bash'].includes(kind) && current(agent)) {
        record.jobs.add(jobId)
      }
      return
    }
    if (event.type === 'job/settled') {
      record.jobs.delete(event.data.jobId)
      return
    }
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
      if (child) scopeChild(agent, child.spec, ctx.workingDirectory)
    },
    async dispose() {
      await Promise.all([...sessions.keys()].map(unbind))
    },
  }
}
