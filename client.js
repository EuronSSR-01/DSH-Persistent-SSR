// DSH browser module. The host owns the setting; no browser-local toggle state.
window.__ModuleLoader__.load({
  id: 'dsh-persistent-ssr',
  factory: require => {
    const { createElement: h, useState, useId } = require('react')
    const { Switch, IconChevronRightOutlineRegular: Arrow } = require('@deepseek-ai/dsh-client-ui-primitives/client')
    const options = 'conversation.input.model.options'
    const pane = 'conversation.input.model.pane'
    const key = 'persistent-ssr'
    const title = 'DSH Persistent SSR'
    const teamLock = '请先关闭智能体团队协作'
    const allowed = new Set(['standard', 'ptc', 'cordis'])

    function useMode(props) {
      const child = props.useSession(snapshot => snapshot.subagent !== null)
      const listedChild = props.useSessions(state => state.byId[props.sessionId]?.origin === 'subagent')
      const preset = props.useProjection('agentPreset')
      const team = props.useProjection('agentTeam')
      const state = props.useProjection('persistentSsr')
      return { root: !child && !listedChild, available: allowed.has(preset), team, state }
    }

    function row(props, id, label, active, reason) {
      return h('button', {
        type: 'button', role: 'menuitem', 'data-model-menu-pane': id, className: 'dsp-row',
        title: reason || undefined, disabled: props.locked || !!reason,
        onClick: () => props.openPane({ key: id, title: label }),
      }, h('span', { className: 'dsp-fill' }, label),
      h('span', { className: 'dsp-value' }, active ? '开启' : '关闭'),
      h(Arrow, { 'aria-hidden': true, className: 'dsp-arrow' }))
    }

    function Summary(props) {
      const { root, available, state, team } = useMode(props)
      if (!root || !available || !state || !team) return null
      return row(props, key, title, state.enabled, team.enabled ? teamLock : '')
    }

    function TeamControl({ nativeControl, ...props }) {
      const state = props.useProjection('persistentSsr')
      const locked = !!state?.enabled
      const control = h(nativeControl, { ...props, locked: props.locked || locked })
      if (!locked) return control
      return h('div', { title: '请先关闭 DSH Persistent SSR' }, control)
    }

    function useCommand(props) {
      const [pending, setPending] = useState(false)
      const [error, setError] = useState('')
      async function run(action) {
        setPending(true)
        setError('')
        try {
          const reply = await props.command(action)
          if (!reply.ok) throw new Error(reply.error.message)
          if (!reply.value) throw new Error('宿主未加载 DSH Persistent SSR 插件。')
          const result = reply.value.result
          if (result?.kind === 'error') throw new Error(result.text)
        } catch (err) {
          setError(err.message)
          props.reportFailure?.(err.message)
        } finally {
          setPending(false)
        }
      }
      return { pending, error, run }
    }

    function Settings(props) {
      const { root, state, available, team } = useMode(props)
      const id = useId()
      const { pending, run } = useCommand(props)
      if (!root || !state || !team) return null
      const reason = !available ? '仅标准、PTC 和创造模式可用。' : team.enabled ? teamLock : ''
      return h('div', null,
        h('div', { className: 'dsp-setting' },
          h('span', { className: 'dsp-fill' }, title),
          h(Switch, {
            checked: state.enabled, label: title, autoFocus: true, describedBy: id,
            disabled: props.locked || pending || !!reason,
            onChange: value => run(value ? 'on' : 'off'),
          })),
        h('p', { id, className: 'dsp-help' }, reason ||
          '持续对照你的要求检查成果，必要时调整方案或调用多个智能体。主智能体和新建子智能体默认使用 Max，可能显著增加用量。'))
    }

    function Dock(props) {
      const { root, state } = useMode(props)
      const { pending, error, run } = useCommand(props)
      if (!root || !state?.enabled) return null
      return h('div', { className: 'dsp-dock' },
        h('span', { className: 'dsp-mark' }, 'DSH Persistent SSR'),
        h('span', { className: 'dsp-fill', role: 'status', title: error || state.detail },
          error || [state.label,
            state.running && state.running + ' 项委派中',
            state.passed && '已验证 ' + state.passed + '/' + state.total,
            state.saved && '暂存 ' + state.saved + ' 项',
            state.best && '最佳 ' + state.best,
            state.detail,
          ].filter(Boolean).join(' · ')),
        state.resume && h('button', {
          className: 'dsp-action', disabled: pending, type: 'button', onClick: () => run('resume'),
        }, '继续任务'))
    }

    return {
      inject: ['slots', 'remote', 'remote.commands'],
      apply(ctx) {
        const inject = sessionId => ({
          command: action => ctx.remote.commands.execute(sessionId, '/persistent menu ' + action, []),
        })
        const register = (name, config, component) => ctx.slots.inject(name,
          () => ctx.slots.register({ name, ...config }, component))
        register(options, { id: key, order: -10 }, Summary)
        // Reuse native Team components and callbacks. This also locks a pane
        // already open in another window without replacing its confirmation.
        for (const [slot, field] of [[options, 'id'], [pane, 'key']]) {
          register(slot, {
            [field]: 'agent-team', priority: -50, locale: 'agent-team',
            inject: sessionId => {
              const original = ctx.slots.entries(slot).find(entry =>
                entry.options[field] === 'agent-team' && (entry.options.priority ?? 0) === 0)
              return { nativeControl: original.component, ...original.inject?.(sessionId) }
            },
          }, TeamControl)
        }
        register(pane, { key, inject }, Settings)
        register('conversation.input.dock', { id: key, order: 11, inject }, Dock)
        register('conversation.chat.commandview', { key: 'persistent' }, ({ node }) => {
          // The switch and dock already give feedback for menu actions.
          if (node.args?.trim().startsWith('menu ') || !node.outcome?.text) return null
          return h('div', { className: 'dsp-status', role: 'status' }, node.outcome.text)
        })
      },
    }
  },
  meta: () => ({ stylesheets: { 'persistent.css': { text: () => [
    '.dsp-row,.dsp-setting,.dsp-dock{display:flex;align-items:center;gap:6px;box-sizing:border-box;width:100%;padding:0 8px;border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;text-align:start;min-height:34px;border-radius:var(--dsw-radius-md)}',
    '.dsp-row{cursor:pointer}.dsp-row:disabled{opacity:.5;cursor:default}.dsp-row:not(:disabled):is(:hover,:focus-visible){background:var(--dsw-alias-interactive-bg-hover);outline:none}',
    '.dsp-fill{flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;min-width:0}.dsp-value,.dsp-arrow{color:var(--dsw-alias-label-tertiary);flex:none}.dsp-arrow{width:12px;height:12px}',
    '.dsp-help,.dsp-dock{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}.dsp-help{margin:0;padding:4px 8px;overflow-wrap:anywhere}',
    '.dsp-dock{gap:10px;min-height:28px;margin:0 auto;padding:2px 12px;width:calc(100% - 2 * var(--dsh-composer-side-clearance,12px));max-width:var(--dsh-composer-card-max-width,736px)}.dsp-mark{font-weight:600;color:var(--dsw-alias-label-primary)}.dsp-action{border:none;font:inherit;color:inherit;cursor:pointer;background:none;text-decoration:underline;text-underline-offset:3px}',
    '.dsp-status{font:inherit;font-size:13px;line-height:1.65;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere}',
  ].join('') } } }),
})
