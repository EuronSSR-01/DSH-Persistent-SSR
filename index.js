import * as sessionApi from '@deepseek-ai/dsh-session'
import { EVENT, PRESETS, active, interlock, maxSelection, projection, sameSelection, status } from './src/session.js'
import { createController } from './src/controller.js'
import { savedOutput } from './src/candidates.js'

export const name = 'dsh-persistent-ssr'
export const inject = [
  'agents', 'agentPresets', 'agentTeams', 'commands', 'goals', 'llm',
  'sessionProjections', 'sessions', 'subagents', 'systemPrompt', 'tools', 'workingDirectory',
]

export async function apply(ctx) {
  // DSH moved the same plugin record API into session-store in 0.2.3-alpha.4.
  const appendPluginRecord = sessionApi.appendPluginRecord ?? (await import('@deepseek-ai/dsh-session-store')).appendPluginRecord
  const handle = await ctx.sessionProjections.register(projection)
  const read = agent => handle.stateOf(agent.session)
  const write = (agent, change) => appendPluginRecord(agent.session, EVENT, { id: agent.id, change })
  const flush = agent => ctx.sessions.flush(agent.session)
  const preset = agent => ctx.agentPresets.presetForSession(agent.session) ?? ctx.agentPresets.composedPreset(agent.ctx)
  const blocked = agent => {
    if (agent.session.header.origin === 'subagent' || !PRESETS.has(preset(agent))) {
      return '仅标准、PTC、创造模式的主会话可以开启 DSH Persistent SSR。'
    }
    if (ctx.agentTeams.isEnabled(agent)) return '请先关闭智能体团队协作'
    const goal = ctx.goals.get(agent)
    if (goal?.phase === 'active' && goal.activation === 'armed') return '请先暂停当前 Goal，不能叠加续跑。'
    return ''
  }

  ctx.effect(() => interlock(ctx.agentTeams, 'setEnabled', read), 'persistent: Team mode interlock')
  for (const method of ['create', 'resume']) {
    ctx.effect(() => interlock(ctx.goals, method, read), 'persistent: Goal interlock')
  }
  const controller = createController({ ctx, read, write, blocked })
  const pending = new Set()
  async function enable(agent, signal, minutes) {
    const conflict = blocked(agent)
    if (conflict) throw new Error(conflict)
    if (agent.status !== 'idle') throw new Error('当前轮次已开始。请在空闲时开启，确保首步使用 Max。')
    if (read(agent).enabled) {
      if (minutes && minutes !== read(agent).minutes) {
        write(agent, { minutes })
        await flush(agent)
      }
      return
    }
    const previous = agent.model.current()
    const selected = await maxSelection(ctx.llm, previous, '主会话', signal)
    // No await between the final eligibility check and either mode's durable claim.
    const changed = blocked(agent)
    if (changed) throw new Error(changed)
    if (agent.status !== 'idle' || !sameSelection(previous, agent.model.current())) {
      throw new Error('会话状态或模型已改变，请按当前选择重新开启。')
    }
    controller.bind(agent)
    agent.model.select(selected)
    write(agent, { enabled: true, closing: false, prior: previous, minutes })
    await flush(agent)
  }

  async function disable(agent, reason) {
    const state = read(agent)
    if (!state.enabled) return
    write(agent, { closing: true })
    await controller.stop(agent, reason)
    await controller.unbind(agent)
    const { prior } = read(agent)
    if (prior && sameSelection(agent.model.current(), { ...prior, reasoningEffort: 'max' })) {
      agent.model.select(prior)
    }
    write(agent, { enabled: false, prior: null, closing: false })
    await flush(agent)
  }

  ctx.commands.register({
    definitionId: 'dsh-persistent-ssr', name: 'persistent',
    description: '持续执行与验证 · 开启、关闭、查看进展、停止或恢复当前任务',
    input: { hint: 'on [分钟] | off | status | best [编号] | candidate 版本 [编号] | stop | resume' },
    async handler({ agent, rawInput, signal }) {
      const fields = rawInput.trim().split(/\s+/).filter(Boolean)
      const menu = fields[0] === 'menu'
      if (menu) fields.shift()
      const [action = 'status', limit, ...extra] = fields
      const error = text => ({ kind: 'error', text })
      if (action === 'status') return { kind: 'success', text: status(read(agent)) }
      const historical = action === 'candidate' && limit && extra.length <= 1
      if ((action === 'best' && !extra.length) || historical) {
        const number = historical ? extra[0] : limit
        try {
          return { kind: 'success', text: savedOutput(read(agent).task, number === undefined ? undefined : Number(number), historical ? limit : undefined) }
        } catch (err) {
          return error(err.message)
        }
      }
      if (extra.length || !['on', 'off', 'stop', 'resume'].includes(action) ||
          (limit && (action !== 'on' || !/^\d+$/.test(limit) || +limit < 1 || +limit > 35791))) {
        return error('用法：/persistent on [每个任务的分钟上限] | off | status | best [编号] | candidate 版本 [编号] | stop | resume')
      }
      if (pending.has(agent)) return error('当前会话正在切换，请稍后再试。')
      pending.add(agent)
      try {
        if (action === 'on') await enable(agent, signal, Number(limit || 0))
        else if (action === 'off') await disable(agent, '用户关闭 DSH Persistent SSR')
        else if (!read(agent).enabled) return error('请先开启 DSH Persistent SSR。')
        else if (action === 'stop') {
          await controller.stop(agent, '用户停止任务')
          await flush(agent)
        } else {
          if (blocked(agent)) return error(blocked(agent))
          await controller.resume(agent, signal)
        }
        return menu ? { kind: 'success' } : { kind: 'success', text: status(read(agent)) }
      } catch (err) {
        return error(err.message)
      } finally {
        pending.delete(agent)
      }
    },
  })

  async function attach({ agent, source, signal }) {
    if (agent.session.header.origin === 'subagent') {
      const parent = ctx.agents.get(agent.session.header.parentSession)
      if (parent && read(parent).enabled && source === 'startup') {
        const route = await maxSelection(ctx.llm, agent.model.current(), '新建子任务', signal)
        agent.model.select(route)
        controller.onChild(agent, parent)
      }
      return
    }
    const state = read(agent)
    if (!state.enabled) return
    if (blocked(agent)) {
      await disable(agent, blocked(agent))
      return
    }
    controller.bind(agent)
    if (state.closing) await disable(agent, '完成中断前的关闭请求')
    else if (active(state.task) && source !== 'compact') controller.interrupt(agent)
  }
  ctx.on('agent/created', attach)
  ctx.on('agent/disposed', ({ agent }) => controller.unbind(agent))
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'agent-preset/selected' || PRESETS.has(event.data.agentPreset)) return
    const agent = ctx.agents.get(session.header.id)
    if (agent && read(agent).enabled) {
      // Dispatch only after session/event finishes publishing the preset change.
      queueMicrotask(() => {
        if (ctx.agents.get(agent.id) === agent && !PRESETS.has(preset(agent))) {
          void disable(agent, '切换到不支持的会话模式').catch(err => ctx.logger.error(err))
        }
      })
    }
  }, { global: true })
  for (const agent of ctx.agents.list()) await attach({ agent, source: 'resume' })
  ctx.effect(() => () => controller.dispose(), 'persistent: release session tools and delegations')
}
