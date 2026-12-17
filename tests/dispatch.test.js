import test from 'node:test'
import assert from 'node:assert/strict'
import { interlock, sameSelection, maxSelection } from '../src/session.js'
import { claimFiles, Delegations, scopeChild, reviewRequest } from '../src/delegation.js'
import { forbidsDelegation, startTask } from '../src/task.js'

const route = { provider: 'local', model: 'selected', reasoningEffort: 'high' }
const parent = {
  id: 'owner', model: { current: () => route }, session: { header: { cwd: 'previous' } },
  ctx: { get workingDirectory() { throw new Error('workingDirectory without inject') } },
}
const workingDirectory = { get: () => process.cwd() }
const task = { ...startTask('在两个独立模块修复收获提示', 0), allowDelegation: true }
const fresh = { label: '复现', role: 'read', context: 'fresh', prompt: '核查原始证据' }
const develop = { label: '界面', role: 'develop', context: 'fork', prompt: '修复界面', files: ['ui'] }
const signal = new AbortController().signal
const llm = {
  async resolveModelInfo(provider, model) {
    return { provider, id: model, reasoning: { efforts: model === 'basic' ? [] : [{ id: 'max' }] } }
  },
}

// Pure contract recorder: records arguments and supplies deferred data only.
// It has no access to a DSH runtime, network, model, worker or subprocess.
function boundary(defaultRoute, legacy = false) {
  const calls = []
  const changes = []
  const children = new Map()
  const ctx = {
    llm, workingDirectory,
    get: () => legacy ? {} : { defaultRoute: () => defaultRoute },
    subagents: {
      capacityOf: () => ({ limit: 2, running: 0 }),
      resolveMaxDepth: () => 1,
      getProvider: () => ({
        ...(legacy ? { prepareContinuable() {} } : { continuable: true }),
        capabilities: { agentOptions: true, depthLimit: true, outputSchema: true },
      }),
      startActivation(request) {
        const deferred = Promise.withResolvers()
        const record = { request, deferred, disposals: 0 }
        calls.push(record)
        return { result: deferred.promise, async dispose() {
          record.disposals++
          deferred.resolve({ stopReason: 'aborted', output: [] })
        } }
      },
    },
  }
  const pool = new Delegations(ctx, parent, children, n => changes.push(n))
  return { pool, calls, changes, children }
}

test('主模型保留提供方和模型，自动与手调均不伪装成 Max；不支持时明示', async () => {
  assert.deepEqual(await maxSelection(llm, route, '主会话'), { ...route, reasoningEffort: 'max' })
  assert.equal(sameSelection(route, { ...route, reasoningEffort: 'max' }), false)
  await assert.rejects(maxSelection(llm, { ...route, model: 'basic' }, '主会话'), /未声明支持 Max/)
})

test('双向互斥只约束对应会话，卸载后还原原生方法和原有行为', () => {
  const state = new Map([[parent, { enabled: true }]])
  const read = agent => state.get(agent) || { enabled: false }
  class Native {
    setEnabled(agent, enabled) { return [agent.id, enabled] }
    create(agent) { return agent.id }
    resume(agent) { return agent.id }
  }
  const api = new Native()
  const original = api.setEnabled
  const release = ['setEnabled', 'create', 'resume'].map(method => interlock(api, method, read))
  assert.throws(() => api.setEnabled(parent, true), /先关闭/)
  assert.throws(() => api.create(parent), /先关闭/)
  assert.throws(() => api.resume(parent), /先关闭/)
  assert.deepEqual(api.setEnabled(parent, false), ['owner', false])
  assert.deepEqual(api.setEnabled({ id: 'other' }, true), ['other', true])
  release.forEach(fn => fn())
  assert.equal(api.setEnabled, original)
  assert.deepEqual(api.setEnabled(parent, true), ['owner', true])
})

test('全新和分支的委派请求都带 Max；独立路由同样生效；不依赖 Team', async () => {
  for (const selected of [undefined, { provider: 'local', model: 'independent' }]) {
    const { pool, calls, changes } = boundary(selected)
    const jobs = await pool.start(task, [fresh, develop], signal)
    assert.deepEqual(calls.map(c => c.request.provider), ['spawn', 'fork'])
    assert.match(pool.writeConflict('ui/button.js'), /已分配/)
    assert.match(pool.writeConflict(undefined), /多文件补丁/)
    assert.equal(pool.writeConflict('other/button.js'), undefined)
    for (const { request } of calls) {
      assert.deepEqual(request.agentOptions, { ...(selected || route), reasoningEffort: 'max' })
      assert.equal(request.maxDepth, 1)
      assert.equal(request.delivery, 'caller')
      assert.match(request.prompt[0].text, /收获提示/)
    }
    calls[1].deferred.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '需合并复验' }] })
    const partial = await pool.collect([jobs[1].id], signal)
    assert.equal(partial[0].output, '需合并复验')
    assert.equal(pool.writeConflict('ui/button.js'), undefined)
    assert.equal(pool.jobs.size, 1)
    calls[0].deferred.resolve({ stopReason: 'error', output: [] })
    assert.match((await pool.collect([], signal))[0].error, /error/)
    assert.deepEqual(changes, [2, 1, 0])
  }
})

test('旧版 DSH 通过 prepareContinuable 表示本地委派；没有默认路由接口时沿用主模型和 Max', async () => {
  const { pool, calls } = boundary(undefined, true)
  await pool.start(task, [fresh, develop], signal)
  assert.deepEqual(calls.map(c => c.request.provider), ['spawn', 'fork'])
  for (const { request } of calls) {
    assert.deepEqual(request.agentOptions, { ...route, reasoningEffort: 'max' })
  }
  await pool.cancel()
})

test('不支持 Max 的子任务不会启动；禁止委派、并发上限和路径冲突在派工前拒绝', async () => {
  const { pool, calls } = boundary({ provider: 'local', model: 'basic' })
  await pool.start(task, [fresh], signal)
  assert.match((await pool.collect([], signal))[0].error, /复现.*支持 Max/)
  await assert.rejects(pool.start({ ...task, allowDelegation: false }, [fresh], signal), /不允许/)
  await assert.rejects(pool.start(task, [fresh, fresh, fresh], signal), /并发/)
  await assert.rejects(pool.start(task, [develop, { ...develop, files: ['other/../ui/button.js'] }], signal), /一位负责人/)
  assert.equal(calls.length, 0)
  for (const text of ['不要去调用sub-agent', '禁止创建子智能体', 'Do not use subagents', '禁止委派', 'no delegation']) {
    assert.equal(forbidsDelegation(text), true)
  }
  assert.equal(forbidsDelegation('可以按需委派'), false)
  assert.equal(forbidsDelegation('不要开团队协作，但可以调用子智能体'), false)
})

test('独立复核使用全新上下文、原标准和原始证据，不预填结论', async () => {
  const { pool, calls } = boundary()
  const spec = reviewRequest({ ...task, attempts: [{ route: 'A', decision: 'exhausted' }] }, 'stop')
  assert.doesNotMatch(spec.prompt, /exhausted/)
  await pool.start(task, [spec], signal, true)
  const { request } = calls[0]
  assert.equal(request.provider, 'spawn')
  assert.ok(request.outputSchema.required.includes('finding'))
  assert.equal(request.agentOptions.reasoningEffort, 'max')
  await pool.cancel()
})

test('只读任务不可编辑；开发任务只能在认领路径内使用文件工具', () => {
  let guard
  const agent = { ...parent, ctx: { tools: { guard(fn) { guard = fn } } } }
  const write = file_path => guard({ name: 'edit', arguments: { file_path } })
  for (const spec of claimFiles(process.cwd(), [fresh, develop])) {
    scopeChild(agent, spec, workingDirectory)
    assert.equal(guard({ name: 'read' }), undefined)
    assert.ok(guard({ name: 'pwsh' }))
    assert.ok(write('ui/../backend/data.js'))
    assert.equal(!write('ui/button.js'), spec.role === 'develop')
  }
})

test('中止只回收本次委派；迟到的结果不会再变成可用报告或唤醒主会话', async () => {
  const { pool, calls, children } = boundary()
  await pool.start(task, [fresh, develop], signal)
  const abort = new AbortController()
  const waiting = pool.collect([], abort.signal)
  abort.abort()
  await pool.cancel()
  await assert.rejects(waiting, { name: 'AbortError' })
  assert.deepEqual(calls.map(call => call.disposals), [1, 1])
  calls[0].deferred.resolve({ stopReason: 'completed', output: [] })
  assert.equal(children.size, 0)
  assert.equal(pool.jobs.size, 0)
})
