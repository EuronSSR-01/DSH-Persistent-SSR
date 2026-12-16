import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createController } from '../src/controller.js'
import { EVENT, projection, status } from '../src/session.js'
import { startTask, projectRestriction, forbidsDelegation } from '../src/task.js'
import { savedOutput } from '../src/candidates.js'

const check = { requirement: '入口可用', test: '打开入口', kind: 'hard', proof: 'tool' }
const plan = { goal: '检查成品', limits: '仅本地', checks: [check] }
const pass = (id, receipt, finding = '入口可正常打开') => ({ id, receipt, status: 'pass', finding })
const done = { decision: 'completed', result: '实际入口已测', challenge: '检查小屏下是否遮挡' }
const enough = { verdict: 'sufficient', finding: '入口可用，窄屏按钮可见', action: '', test: '' }

// In-memory host boundary. Only the plugin's own registered tools run.
function workflow(t, request, reviews = []) {
  const tools = new Map()
  const events = new Map()
  const calls = []
  const noop = () => {}
  const signal = new AbortController().signal
  let guard
  const agent = {
    id: 'main', session: {}, model: { current: () => ({ provider: 'offline', model: 'fixture' }) },
    ctx: {
      systemPrompt: { section: () => noop }, workingDirectory: { get: () => process.cwd() },
      tools: {
        register(spec) { tools.set(spec.name, spec); return noop },
        guard(fn) { guard = fn; return noop }, get: noop,
      },
    },
  }
  const ctx = {
    on: (name, fn) => events.set(name, fn), get: noop, systemPrompt: { getSectionOrder: () => 0 },
    workingDirectory: agent.ctx.workingDirectory,
    llm: { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'max' }] } }) },
    subagents: {
      capacityOf: () => ({ limit: 2, running: 0 }), resolveMaxDepth: () => 1,
      getProvider: () => ({ continuable: true, capabilities: { agentOptions: true, depthLimit: true, outputSchema: true } }),
      startActivation(spec) {
        calls.push(spec)
        return { result: Promise.resolve({ stopReason: 'completed', output: [], structured: reviews.shift() }) }
      },
    },
  }
  let state = projection.init({ id: agent.id })
  function write(_, change) {
    state = projection.apply(state, { type: EVENT, ignorable: true, data: { id: agent.id, change: structuredClone(change) } })
  }
  const controller = createController({ ctx, read: () => state, write, blocked: () => '' })
  write(agent, { enabled: true, task: startTask(request, 0) })
  controller.bind(agent)
  t.after(() => controller.dispose())
  return {
    calls, ctx, events, agent, signal, guard, state: () => state,
    run: (name, args = {}) => tools.get('persistent_' + name).execute(args, { agent, signal }),
    evidence(n, options = {}) {
      write(agent, { receipt: { n, call: 'call' + n, tool: 'read_image', file: 'preview.png', media: ['image'],
        ok: true, write: false, ...options } })
    },
    edit(text) {
      events.get('tools/result')({ agent, signal, name: 'edit', callId: 'edit' + state.task.serial }, {
        isError: false, value: { path: path.resolve('index.html'), after: text },
      })
    },
  }
}

test('旧计划的 false 不得自行封死委派；过期证据补验、提交独立复核请求、允许收尾', async t => {
  const w = workflow(t, '按需委派，别开团队协作。', [enough])
  await w.run('plan', { ...plan, complex: true, allowDelegation: false,
    checks: Array.from({ length: 6 }, () => ({ ...check, proof: 'image' })) })
  assert.equal(w.calls.length, 0)
  w.evidence(46)
  w.evidence(49, { write: true })
  for (const n of [53, 54, 55]) w.evidence(n)
  const submit = n => w.run('checkpoint', { ...done, version: 'v3-final',
    checks: [1, 2, 3, 4, 5, 6].map(i => pass(i, i === 3 ? n : 54, '仅主模型知道的结论')) })
  assert.match(await submit(46), /待补验.*标准 3.*#46.*过期.*#53.*#55/)
  assert.equal(w.state().task.end, '')
  assert.equal(w.state().task.attempts.length, 0)
  assert.match(await submit(53), /完成/)
  assert.equal(w.calls.length, 1)
  assert.equal(w.calls[0].agentOptions.reasoningEffort, 'max')
  assert.match(w.calls[0].prompt[0].text, /preview.png/)
  assert.doesNotMatch(w.calls[0].prompt[0].text, /仅主模型知道|实际入口已测/)
  assert.match(status(w.state()), /累计委派 1.*独立复核 1/)
  assert.equal(JSON.parse(await w.run('status')).end, 'completed')
  for (const name of ['persistent_status', 'todo_write', 'present']) assert.equal(w.guard({ name }), undefined)
  for (const name of ['edit', 'pwsh', 'persistent_delegate', 'persistent_checkpoint']) assert.ok(w.guard({ name }))
  const ptc = code => w.guard({ name: 'run_code', arguments: { code } })
  assert.equal(ptc('inspect(await tools.todo_write({"todos":[]}));'), undefined)
  assert.ok(ptc('await tools.todo_write({}); await tools.edit({})'))
})

test('用户或项目禁止时不创建子任务；普通复杂任务强化自检，高风险不可放行', async t => {
  for (const mandatoryReview of [true, false]) {
    const w = workflow(t, '不要使用子智能体')
    assert.match(await w.run('plan', { ...plan, complex: true, mandatoryReview }), /用户明确禁止/)
    w.evidence(1)
    await w.run('checkpoint', { ...done, checks: [pass(1, 1)] })
    if (mandatoryReview) {
      assert.equal(w.state().task.end, 'blocked')
      assert.equal(JSON.parse(await w.run('status')).end, 'blocked')
    } else {
      assert.equal(w.state().task.end, '')
      await w.run('checkpoint', { ...done, selfReview: '缩到 320 像素，按钮仍能操作' })
      assert.match(status(w.state()), /仅自检，未经独立复核/)
    }
    assert.equal(w.calls.length, 0)
  }
  const rule = { source: { kind: 'agent-instructions', changes: [{ scope: 'root', path: 'AGENTS.md', action: 'set' }] },
    content: [{ type: 'text', text: '禁止使用子智能体' }] }
  assert.match(projectRestriction({}, [rule]), /AGENTS.md/)
  assert.equal(projectRestriction({}, [{ ...rule, source: { kind: 'tool' } }]), '')
  const restricted = workflow(t, '请按需委派')
  restricted.agent.session = { surface: { nodes: [1] }, eventAt: () => ({ type: 'user/message', data: rule }) }
  assert.match(await restricted.run('plan', plan), /项目规则禁止委派：AGENTS.md/)
  await assert.rejects(restricted.run('delegate', { jobs: [] }), /项目规则禁止委派/)
  assert.equal(forbidsDelegation('不要手动开启团队协作，可以使用子智能体'), false)
  assert.equal(forbidsDelegation('不要去调用sub-agent\n最新修正：允许按需调用子智能体'), false)
})

test('分开检查硬要求和视觉质量，拒绝退步，恢复的是先前成品文本而非标签', async t => {
  const w = workflow(t, '做好页面，禁止委派')
  await w.run('plan', { ...plan, visual: true, artifacts: ['index.html'] })
  assert.equal(w.state().task.checks[1].proof, 'image')
  w.edit('<main>第一稿</main>')
  w.evidence(2)
  await w.run('checkpoint', { ...done, checks: [pass(1, 2)] })
  assert.equal(w.state().task.end, '')
  await w.run('checkpoint', { decision: 'continue', result: '细节清晰', checks: [pass(2, 2, '小屏按钮无截断')] })
  w.edit('<main>有遮挡</main>')
  w.evidence(4)
  const v2 = { ...done, version: 'v2', checks: [pass(1, 4), pass(2, 4, '按钮都可见')] }
  assert.match(await w.run('checkpoint', v2), /contrast/)
  assert.match(await w.run('checkpoint', { ...done, contrast: { verdict: 'worse', reason: '树冠挡住标题' } }), /退步/)
  assert.equal(w.state().task.end, '')
  assert.equal(await w.run('best', { number: 1 }), '<main>第一稿</main>')
  assert.doesNotMatch(await w.run('status'), /<main>/)
  w.edit('<main>改良版</main>')
  w.evidence(6)
  await w.run('checkpoint', { ...done, version: 'v3', checks: [pass(1, 6), pass(2, 6, '标题边缘无遮挡')],
    contrast: { verdict: 'better', reason: '保留主体结构并腾出标题空间' } })
  assert.equal(w.state().task.end, 'completed')
  assert.equal(savedOutput(w.state().task, 1), '<main>改良版</main>')
})

test('关键方向提前复核，独立反例未经复验不得交付；无 Max 的复核端提前提示', async t => {
  const w = workflow(t, '开发界面', [{ verdict: 'experiment', finding: '窄屏有遮挡', action: '缩小间距', test: '按 320px 复验' }, enough])
  await w.run('plan', { ...plan, complex: true, visual: true })
  w.evidence(1)
  await w.run('checkpoint', { decision: 'continue', result: '首版', checks: [pass(1, 1), pass(2, 1, '按钮上下排布')] })
  assert.equal(w.state().task.phase, 'compare')
  assert.match(await w.run('checkpoint', done), /独立复核还留有反例/)
  assert.equal(w.calls.length, 1)
  w.evidence(2)
  await w.run('checkpoint', { ...done, checks: [pass(2, 2, '窄屏无截断')] })
  assert.equal(w.state().task.end, 'completed')
  assert.equal(w.calls.length, 2)
  const limited = workflow(t, '检查')
  limited.ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [] } })
  assert.match(await limited.run('plan', { ...plan, complex: true }), /未声明支持 Max/)
  assert.equal(limited.calls.length, 0)
})

test('独立探索单独计数；普通补验不会伪造通过或因无限原样重试而耗尽额度', async t => {
  const w = workflow(t, '核对成品', [enough])
  await w.run('plan', plan)
  await w.run('checkpoint', { result: '无法复现', decision: 'reroute', challenge: '输入可能选错' })
  assert.deepEqual(w.state().task.counts, { delegated: 1, explored: 1, reviewed: 0 })
  const bad = { ...done, checks: [pass(1, 46)] }
  for (let i = 0; i < 3; i++) assert.match(await w.run('checkpoint', bad), /待补验/)
  assert.match(await w.run('checkpoint', bad), /受阻/)
  assert.equal(w.state().view.passed, 0)
  assert.ok(w.guard({ name: 'write' }))
  assert.equal(w.guard({ name: 'todo_write' }), undefined)
})

test('只保留选定原生输出，越界、遗漏和超限不能伪装成完整副本', async t => {
  const w = workflow(t, '新建一个演示')
  await assert.rejects(w.run('plan', { ...plan, artifacts: ['../other.html'] }), /相对文本/)
  await w.run('plan', { ...plan, artifacts: ['index.html', 'style.css'] })
  w.edit('x'.repeat(256 * 1024 + 1))
  w.evidence(2)
  await w.run('checkpoint', { ...done, checks: [pass(1, 2)] })
  assert.match(savedOutput(w.state().task), /未留存.*index.html、style.css/)
  assert.throws(() => savedOutput(w.state().task, 1), /编号/)
})
