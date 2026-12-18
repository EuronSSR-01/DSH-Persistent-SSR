import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { createController } from '../src/controller.js'
import { EVENT, projection, status } from '../src/session.js'
import { startTask, projectRestriction, forbidsDelegation, receipt } from '../src/task.js'
import { savedOutput } from '../src/candidates.js'

const check = { requirement: '入口可用', test: '打开入口', kind: 'hard', proof: 'tool' }
const plan = { goal: '检查成品', limits: '仅本地', checks: [check] }
const pass = (id, receipt, finding = '入口可正常打开') => ({ id, ...(receipt === undefined ? {} : { receipt }), status: 'pass', finding })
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
    id: 'main', session: {}, inbox: { nextStep: [], nextTurn: [] }, model: { current: () => ({ provider: 'offline', model: 'fixture' }) },
    ctx: {
      systemPrompt: { section: () => noop },
      tools: {
        register(spec) { tools.set(spec.name, spec); return noop },
        guard(fn) { guard = fn; return noop }, get: noop,
      },
    },
  }
  const ctx = {
    agents: { get: id => id === agent.id ? agent : undefined },
    on: (name, fn) => events.set(name, fn), get: noop, systemPrompt: { getSectionOrder: () => 0 },
    workingDirectory: { get: () => process.cwd() },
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
    if (write.rejectNext) {
      write.rejectNext = false
      throw new Error('host declined the record')
    }
    assert.deepEqual(JSON.parse(JSON.stringify(change)), change, '状态记录必须能无损保存到 DSH')
    state = projection.apply(state, { type: EVENT, ignorable: true, data: { id: agent.id, change: structuredClone(change) } })
  }
  const controller = createController({ ctx, read: () => state, write, blocked: () => '' })
  write(agent, { enabled: true, task: startTask(request, 0) })
  controller.bind(agent)
  t.after(() => controller.dispose())
  return {
    calls, ctx, events, agent, signal, guard, state: () => state,
    rejectNextRecord: () => { write.rejectNext = true },
    run: (name, args = {}) => tools.get('persistent_' + name).execute(args, { agent, signal }),
    finish(kind = 'error') {
      state = projection.apply(state, { type: 'turn/end', data: { reason: { kind } } })
    },
    resume: () => controller.resume(agent, signal),
    step: (text = '') => events.get('agent/pre-step')({
      agent, messages: text ? [{ source: { kind: 'user' }, content: [{ type: 'text', text }] }] : [],
      modelSelection: agent.model.current(), signal,
    }, async () => ({ kind: 'enter', messages: [] })),
    result(name, text, value = {}, args = {}) {
      events.get('tools/result')({ agent, signal, name, arguments: args, callId: 'call' + (state.task.serial + 1) }, {
        isError: false, value, content: [{ type: 'text', text }],
      })
    },
    evidence(n, options = {}) {
      const entry = receipt({ ...state.task, serial: n - 1 }, {
        name: 'browser_check', callId: 'call' + n, arguments: { file_path: 'preview.png' },
      }, { content: [{ type: 'text', text: '打开入口：HTTP 200' }, { type: 'image' }] }, ['image'])
      write(agent, { receipt: { ...entry, ...options } })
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
  const w = workflow(t, '开发界面', [{ verdict: 'experiment', checkId: 2, finding: '窄屏有遮挡', action: '缩小间距', test: '按 320px 复验' }, enough])
  await w.run('plan', { ...plan, complex: true, visual: true })
  w.evidence(1, { imageRef: { attachmentId: 'original' } })
  await w.run('checkpoint', { decision: 'continue', result: '首版', checks: [pass(1, 1), pass(2, 1, '按钮上下排布')] })
  assert.equal(w.state().task.phase, 'compare')
  assert.match(await w.run('checkpoint', done), /独立复核还留有反例/)
  w.evidence(2)
  assert.match(await w.run('checkpoint', { ...done, decision: 'review', checks: [pass(1, 2)] }), /只补标准 2/)
  assert.equal(w.calls.length, 1)
  w.evidence(3, { imageRef: { attachmentId: 'original' }, file: 'copy.png' })
  assert.match(await w.run('checkpoint', { ...done, checks: [pass(2, 3, '窄屏无截断')] }), /只补标准 2/)
  w.evidence(4, { imageRef: { attachmentId: 'narrow' } })
  await w.run('checkpoint', { ...done, checks: [pass(2, 4, '窄屏无截断')] })
  assert.equal(w.state().task.end, 'completed')
  assert.equal(w.calls.length, 2)
  const limited = workflow(t, '检查')
  limited.ctx.llm.resolveModelInfo = async () => ({ reasoning: { efforts: [] } })
  assert.match(await limited.run('plan', { ...plan, complex: true }), /未声明支持 Max/)
  assert.equal(limited.calls.length, 0)
})

test('连续收到反例时提示主会话查因，不向盲审泄露旧结论，也不追加委派', async t => {
  const w = workflow(t, '检查主画面')
  await w.run('plan', plan)
  const reports = ['待解决：侧光下出现第二层轮廓', '待解决：同一机位仍有双边', '明暗过渡自然，符合要求']
  w.ctx.subagents.startActivation = spec => {
    assert.doesNotMatch(spec.prompt[0].text, /第二层轮廓|仍有双边/)
    return { result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: reports.shift() }] }) }
  }
  async function inspect() {
    await w.run('delegate', { jobs: [{ role: 'visual', context: 'fresh', label: '光影', prompt: '检查画面' }] })
    return JSON.parse(await w.run('collect'))[0]
  }
  assert.equal((await inspect()).hint, undefined)
  assert.match((await inspect()).hint, /最小对照.*原失败条件/)
  assert.equal((await inspect()).hint, undefined)
  assert.equal(w.state().task.counts.delegated, 3)
})

test('独立探索单独计数；普通补验不会伪造通过或因无限原样重试而耗尽额度', async t => {
  const w = workflow(t, '核对成品', [enough])
  await w.run('plan', plan)
  await w.run('checkpoint', { result: '无法复现', decision: 'reroute', challenge: '输入可能选错' })
  assert.deepEqual(w.state().task.counts, { delegated: 1, explored: 1, reviewed: 0 })
  const bad = { ...done, checks: [pass(1, 46)] }
  for (let i = 0; i < 3; i++) assert.match(await w.run('checkpoint', bad), /待补验/)
  assert.match(await w.run('checkpoint', bad), /等待确认恢复/)
  assert.equal(w.state().task.end, 'interrupted')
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

test('目录清单和图片不能证明交互；逐项验收同一份报告，不在状态里复制输出', async t => {
  const w = workflow(t, '核对两项交互')
  await assert.rejects(w.run('plan', { ...plan, checks: [{ ...check, marker: 'PASS' }] }), /具体测试名/)
  await assert.rejects(w.run('plan', { ...plan, checks: [
    { ...check, marker: 'chartHover' }, { ...check, marker: 'charthover' },
  ] }), /各自的结果标识/)
  await w.run('plan', { ...plan, checks: [
    { ...check, test: '悬停取值', marker: 'chartHover' },
    { ...check, test: '关闭动画', marker: 'reduced-motion' },
  ] })
  w.result('pwsh', 'Name Mode Length\ndist d-----\nsrc d-----\nREADME.md 100\nchartHover.log 99\nTrue')
  w.result('read_image', '<path>chartHover.png</path>\n<type>image</type>')
  w.result('pwsh', 'chartHover: 19/19')
  const finish = (a, b) => w.run('checkpoint', { ...done, checks: [pass(1, a), pass(2, b)] })
  assert.match(await finish(1, 1), /待补验.*#1.*chartHover.*#3/)
  assert.match(await finish(2, 2), /待补验.*#2.*chartHover/)
  assert.match(await finish(3, 3), /待补验.*标准 2.*reduced-motion/)
  assert.equal(w.state().view.passed, 0)
  w.result('pwsh', 'chartHover: FAIL\nreduced-motion')
  assert.deepEqual(w.state().task.evidence.at(-1).matches, [])
  w.result('read', 'chartHover: 19/19\nreduced-motion: 连续帧未变化\nprivate-debug-data')
  const info = JSON.parse(await w.run('status'))
  assert.deepEqual(info.evidence.map(e => e.matches), [[], [], [1], [], [1, 2]])
  assert.doesNotMatch(JSON.stringify(info), /private-debug-data/)
  assert.match(await finish(5, 5), /完成/)
})

test('电厂只报硬性要求也补视觉标准；首个可用版本提醒一次，不拦截编辑，保留早期复核，换版不能跳过比较', async t => {
  const w = workflow(t, '请一次性实现一个完整、可运行的「福州智慧电厂」前端运行大屏。', [enough, enough])
  await w.run('plan', { ...plan, complex: true })
  assert.equal(w.state().task.checks[1].kind, 'open')
  w.evidence(1)
  assert.deepEqual((await w.step()).messages, [])
  w.edit('首版')
  w.evidence(3)
  assert.match((await w.step()).messages[0].content[0].text, /首版.*#3/)
  assert.deepEqual((await w.step()).messages, [])
  assert.equal(w.guard({ name: 'apply_patch' }), undefined)
  await w.run('checkpoint', { decision: 'fix', version: 'first', result: '细节有提升空间',
    checks: [pass(1, 3), pass(2, 3, '机组可辨，但灯光较亮')] })
  assert.equal(w.calls.length, 1)
  assert.equal(w.guard({ name: 'edit' }), undefined)
  w.edit('第二版')
  w.evidence(5)
  assert.match((await w.step()).messages[0].content[0].text, /最佳版 first/)
  assert.match(await w.run('checkpoint', { ...done, version: 'new', unchanged: [2], checks: [pass(1, 5)] }), /不能用 unchanged/)
  await w.run('checkpoint', { ...done, version: 'new', checks: [pass(1, 5), pass(2, 5, '厂房亮部细节可见')],
    contrast: { verdict: 'better', reason: '保留轮廓，降低过曝' } })
  assert.equal(w.state().task.counts.reviewed, 2)
  assert.equal(w.state().task.end, 'completed')
})

test('受阻后只允许关闭本轮已启动且未结束的后台作业；PTC 不可夹带命令', async t => {
  const w = workflow(t, '检查本地演示')
  await w.run('plan', plan)
  function register(jobId, kind, owner = 'main') {
    w.events.get('session/event')({ header: { id: 'main' } }, {
      type: 'job/registered', data: { owner, jobId, kind, toolCall: { callId: 'call-' + jobId } },
    })
  }
  register('dev', 'pwsh')
  register('preview', 'bash')
  register('other', 'pwsh', 'another-session')
  register('worker', 'subagent')
  w.result('read', 'started background job other', { kind: 'background', jobId: 'other' })
  await w.run('checkpoint', { decision: 'blocked', result: '缺浏览器', challenge: '无可运行的浏览器', next: '提供浏览器' })
  assert.equal(w.state().task.end, 'blocked')
  const kill = job_id => w.guard({ name: 'job_kill', arguments: { job_id } })
  assert.equal(kill('dev'), undefined)
  assert.ok(kill('other'))
  assert.ok(kill('worker'))
  assert.ok(kill('unknown'))
  const ptc = code => w.guard({ name: 'run_code', arguments: { code } })
  assert.equal(ptc('await tools.job_kill({"job_id":"preview"})'), undefined)
  assert.ok(ptc('await tools.job_kill({"job_id":"other"})'))
  assert.ok(ptc('await tools.job_kill({"job_id":"dev"}); await tools.write({})'))
  w.events.get('session/event')({ header: { id: 'main' } }, { type: 'job/settled', data: { jobId: 'dev' } })
  assert.ok(kill('dev'))
  assert.ok(w.guard({ name: 'pwsh' }))
})

test('一份报告自动关联多项，歧义和缺口一起反馈，补交时复用同版本暂存项', async t => {
  const w = workflow(t, '检查两处交互和新版截图')
  await w.run('plan', { ...plan, checks: [
    { ...check, marker: 'chartHover' }, { ...check, marker: 'alarmFocus' },
    { ...check, proof: 'image' }, { ...check, marker: 'restoreView' },
  ] })
  w.result('pwsh', '[PASS] chartHover :: 19/19\nalarmFocus: 3/3')
  w.evidence(2)
  w.evidence(3)
  const submit = checks => w.run('checkpoint', { ...done, checks })
  const missing = await submit([pass(1), pass(2), pass(3), pass(4)])
  assert.match(missing, /标准 3.*多条.*#2.*#3.*\n标准 4.*restoreView/)
  assert.deepEqual(JSON.parse(await w.run('status')).draft, [1, 2])
  assert.equal(w.state().view.passed, 0)
  w.result('pwsh', 'restoreView: 默认镜头已复位')
  assert.match(await submit([pass(3, 2), pass(4)]), /完成/)
  assert.deepEqual(w.state().task.checks.map(c => c.evidence.n), [1, 1, 2, 4])
})

test('补测脚本引用已验项目不撤销证据；修改原检查或得到真实失败只撤销对应项', async t => {
  const w = workflow(t, '检查两项交互和入口')
  await w.run('plan', { ...plan, checks: [
    { ...check, marker: 'chartHover' }, { ...check, marker: 'alarmFocus' }, { ...check, delivery: true, marker: 'buildAndLaunch' },
  ] })
  w.result('pwsh', 'chartHover: 19/19\nalarmFocus: 3/3')
  const missing = await w.run('checkpoint', { ...done, checks: [pass(1), pass(2), pass(3)] })
  assert.match(missing, /实际入口记录/)
  const path = '过程文件/extra.cjs'
  w.result('write', '', { path, operation: 'create', after: 'chartHover(); alarmFocus();' })
  assert.deepEqual(w.state().task.draft.checks.map(c => c.id), [1, 2])
  w.result('edit', '', { path, before: 'chartHover()', after: 'chartHover(19)' })
  assert.deepEqual(w.state().task.draft.checks.map(c => c.id), [2])
  w.result('pwsh', 'alarmFocus: 2/3 [FAIL]')
  assert.equal(w.state().task.draft, null)
  assert.match(await w.run('checkpoint', { ...done, checks: [pass(2, 4)] }), /本项验证失败/)
})

test('同一项补验不因编号或脚本增加而重计，真实改动或取得有效结果仍可继续', async t => {
  const w = workflow(t, '验证实际入口')
  await w.run('plan', { ...plan, checks: [check, { ...check, marker: 'buildAndLaunch', delivery: true }] })
  const submit = () => w.run('checkpoint', { ...done, checks: [pass(2, w.state().task.serial)] })
  for (let i = 0; i < 3; i++) {
    w.result('pwsh', 'buildAndLaunch: build ok')
    await submit()
  }
  w.edit('修复入口')
  w.result('pwsh', '打开入口：HTTP 200')
  await w.run('checkpoint', { ...done, checks: [pass(1), pass(2)] })
  for (let i = 0; i < 3; i++) {
    w.result('write', '', { path: '过程文件/check' + i + '.cjs', operation: 'create', after: 'buildAndLaunch()' })
    w.result('pwsh', 'buildAndLaunch: build ok')
    const message = await submit()
    assert.match(message, i < 2 ? /不要为匹配格式/ : /交付现有成果/)
  }
  assert.equal(w.state().task.end, 'interrupted')
  assert.deepEqual(w.state().task.draft.checks.map(c => c.id), [1])
  await w.step('继续')
  w.result('pwsh', 'buildAndLaunch: HTTP 200')
  assert.match(await submit(), /完成/)
  assert.equal(w.state().task.end, 'completed')
})

test('误引整理步骤只纠正到本版唯一的实测报告；覆盖报告后撤销对应证据', async t => {
  const w = workflow(t, '执行记录不属于作品')
  const file_path = '过程文件/result.md'
  await w.run('plan', { ...plan, artifacts: ['index.html', file_path],
    checks: [check, { ...check, proof: 'image' }] })
  w.result('pwsh', 'report ready')
  w.result('read', '打开入口：HTTP 200', {}, { file_path })
  w.evidence(3, { matches: [] })
  await w.run('checkpoint', { ...done, decision: 'continue', checks: [pass(1, 1), pass(2, 3)] })
  assert.equal(w.state().task.checks[0].evidence.n, 2)
  w.result('edit', '', { path: file_path, after: '新报告' })
  assert.equal(w.state().task.lastWrite, 0)
  assert.deepEqual(w.state().task.checks.map(c => c.status), ['pending', 'pass'])
  assert.match(await w.run('checkpoint', { ...done, checks: [pass(1, 2)] }), /过期/)
  w.result('pwsh', 'report ready')
  for (const file of ['a.txt', 'b.txt']) w.result('read', '打开入口：HTTP 200', {}, { file_path: '过程文件/' + file })
  assert.match(await w.run('checkpoint', { ...done, checks: [pass(1, 5)] }), /#6.*#7/)
})

test('标识、伪成功、同名文件和混合失败均不能证明成功，后来的失败撤销旧证据', async t => {
  const w = workflow(t, '验证图表')
  await w.run('plan', { ...plan, checks: [{ ...check, marker: 'chartHover' }] })
  w.result('pwsh', 'chartHover: 19/19', {}, { command: "Write-Output 'chartHover: 19/19'" })
  assert.deepEqual(w.state().task.evidence.at(-1).matches, [])
  for (const output of ['PASS', 'chartHover: PASS', 'chartHover', 'chartHover.log 232',
    'chartHoverExtra: 19/19', 'chartHover: 通过', 'chartHover: 0/19 [FAIL]',
    '{"checks":[{"marker":"chartHover","status":"pass"}]}', '[PASS] chartHover: 19/19\n[FAIL] chartHover: 点位偏移',
    '{"checks":[{"marker":"chartHover","pass":false,"detail":"0/19"}]}']) {
    w.result('pwsh', output)
    assert.deepEqual(w.state().task.evidence.at(-1).matches, [], output)
  }
  w.result('read', '{"checks":[{"marker":"chartHover","pass":true,"detail":"19/19"}]}')
  await w.run('checkpoint', { ...done, decision: 'continue', checks: [pass(1)] })
  const good = w.state().task.checks[0].evidence.n
  w.result('pwsh', 'chartHover: 失败')
  assert.equal(w.state().view.passed, 0)
  assert.match(await w.run('checkpoint', { ...done, checks: [pass(1, good)] }), /过期/)
})

test('缺视频感知时自动转人工；硬性缺口、受支持却未查的画面和未解决反例不能降级', async t => {
  const media = { kind: 'open', proof: 'video', requirement: '动态节奏', test: '观看完整运动' }
  const motion = { ...check, marker: 'motionSequence', requirement: '实测动效与镜头' }
  const unavailable = { id: 2, status: 'unable', finding: '仅有文字和截图，需人工观看' }
  for (const decision of ['quality', 'completed', 'blocked']) {
    const w = workflow(t, '核实动态节奏')
    await w.step()
    assert.match(await w.run('plan', { ...plan, checks: [motion, media] }), /不能感知 video/)
    w.result('pwsh', 'motionSequence: 开场 2.4 秒，镜头已复位')
    const answer = await w.run('checkpoint', { ...done, decision, checks: [pass(1), unavailable] })
    assert.match(answer, /等待人工验收/)
    assert.equal(w.state().task.end, 'human')
    assert.equal(w.state().task.attempts[0].requested, decision)
    assert.equal(w.state().view.passed, 1)
  }
  const hard = workflow(t, '视频质量检查')
  await hard.run('plan', { ...plan, checks: [motion, media] })
  await hard.run('checkpoint', { ...done, decision: 'blocked', next: '先恢复浏览器', checks: [unavailable] })
  assert.equal(hard.state().task.end, 'blocked')
  const supported = workflow(t, '需要看视频')
  supported.ctx.llm.resolveModelInfo = async () => ({ inputModalities: ['text', 'video'], reasoning: { efforts: [{ id: 'max' }] } })
  await supported.step()
  await supported.run('plan', { ...plan, checks: [motion, media] })
  supported.result('pwsh', 'motionSequence: 3 秒')
  await supported.run('checkpoint', { ...done, checks: [pass(1), unavailable] })
  assert.equal(supported.state().task.end, '')
  const risk = workflow(t, '必须独立复核，禁止委派')
  await risk.run('plan', { ...plan, checks: [motion, media] })
  risk.result('pwsh', 'motionSequence: 3 秒')
  await risk.run('checkpoint', { ...done, checks: [pass(1), unavailable] })
  assert.equal(risk.state().task.end, 'blocked')
})

test('仅有感知项时，目录清单不能代替可供人审阅的实际成品', async t => {
  const w = workflow(t, '听评这段音乐')
  await w.step()
  await w.run('plan', { ...plan, checks: [{ kind: 'open', proof: 'audio', requirement: '配乐情绪', test: '完整听评' }] })
  const args = { ...done, decision: 'human', checks: [{ id: 1, status: 'unable', finding: '当前无法听评' }] }
  w.result('pwsh', '目录：assets/ theme.wav 1024')
  await w.run('checkpoint', { ...args, artifactReceipt: 1 })
  assert.equal(w.state().task.end, '')
  w.result('pwsh', 'filename=theme.wav\nduration=40.53')
  await w.run('checkpoint', { ...args, artifactReceipt: 2 })
  assert.equal(w.state().task.end, 'human')
})

test('按专业选方法，视觉盲审只给入口与原题；非创作任务不注入美术方向', async t => {
  const w = workflow(t, '按参考图制作 3D 风格化的像素游戏界面，带动效和数据图表', [enough])
  const response = await w.run('plan', { ...plan, complex: true })
  for (const item of ['3D：', '2D：', '参考还原：', '界面：', '动效：', '风格：', '数据：', '游戏与模拟：', 'motionSequence']) {
    assert.ok(response.includes(item), item)
  }
  w.edit('第一版')
  w.evidence(2)
  await w.run('checkpoint', { result: '主创预设的风格评价', decision: 'continue', checks: [pass(2, undefined, '色彩聚焦主体')] })
  const prompt = w.calls[0].prompt[0].text
  assert.match(prompt, /盲审.*实际画面/)
  assert.match(prompt, /preview\.png/)
  assert.doesNotMatch(prompt, /主创预设|色彩聚焦主体/)
  const small = workflow(t, '只修复网页中按钮事件，不改视觉')
  assert.doesNotMatch(await small.run('plan', plan), /美术|低成本试验|视觉重点/)
  assert.equal(small.state().task.visual, false)
  const cli = workflow(t, '开发批量压缩图片的命令行工具')
  await cli.run('plan', plan)
  assert.equal(cli.state().task.visual, false)
  assert.match(cli.state().task.delivery, /实际命令/)
  const poster = workflow(t, '做个复古风格的静态海报，不要动画')
  await poster.run('plan', plan)
  assert.equal(poster.state().task.visual, true)
  assert.deepEqual(poster.state().task.checks.map(c => c.proof), ['tool', 'image'])
})

test('复核职责与自动裁决分开计数，主动视觉复核使用全新上下文，保护交付服务', async t => {
  const w = workflow(t, '制作插画')
  await w.run('plan', plan)
  await w.run('delegate', { jobs: [{ role: 'visual', context: 'fork', label: '构图', prompt: '看实际效果' },
    { role: 'read', context: 'fresh', label: '独立只读复核', prompt: '复查实际文件' }] })
  assert.equal(w.calls[0].provider, 'spawn')
  await w.run('collect')
  assert.equal(w.state().task.counts.reviewed, 0)
  assert.match(status(w.state()), /视觉复核 1\/1.*功能复核 1\/1.*主动委派 2/)
  const service = workflow(t, '验证网页')
  await service.run('plan', plan)
  service.events.get('session/event')({ header: { id: 'main' } }, {
    type: 'job/registered', data: { jobId: 'user-server', owner: 'main', kind: 'pwsh', toolCall: { callId: 'host' } },
  })
  service.evidence(1)
  await service.run('checkpoint', { ...done, checks: [pass(1)], keepJobs: ['user-server'] })
  assert.equal(service.state().task.end, 'completed')
  assert.ok(service.guard({ name: 'job_kill', arguments: { job_id: 'user-server' } }))
})

test('中断后继续、菜单恢复沿用同一目标；修改要求和换任务分开处理', async t => {
  const w = workflow(t, '核对开机入口，禁止委派')
  await w.run('plan', plan)
  w.evidence(1)
  await w.run('checkpoint', { decision: 'continue', result: '入口正常', learnings: '排除路径错误', checks: [pass(1)] })
  for (const text of ['继续', '接着做吧。', '恢复任务']) {
    w.finish()
    assert.equal(w.state().view.resume, true)
    const step = await w.step(text)
    assert.match(step.messages.at(-1).content[0].text, /排除路径错误/)
    assert.equal(w.state().task.revision, 1)
    assert.equal(w.state().task.allowDelegation, false)
    assert.equal(w.state().task.checks[0].evidence.n, 1)
    assert.equal(w.state().task.end, '')
  }
  w.finish()
  w.agent.status = 'idle'
  let reminder
  w.agent.steer = message => { reminder = message }
  await w.resume()
  assert.match(reminder.content[0].text, /不要重新立项/)
  w.finish()
  await w.step('继续，另外确认退出按钮')
  assert.equal(w.state().task.reference.version, 'v1')
  assert.equal(w.state().task.earlier.length, 1)
  await w.run('plan', { ...plan, checks: [{ ...check, reuse: 1 }, { ...check, test: '退出程序' }] })
  assert.deepEqual(w.state().task.checks.map(c => c.status), ['pass', 'pending'])
  w.finish()
  await w.step('继续优化退出提示')
  assert.match(w.state().task.request, /核对开机入口.*\n.*另外确认退出按钮.*\n.*继续优化退出提示/)
  await w.step('新任务：写封信')
  assert.equal(w.state().task.goal, '')
  assert.equal(w.state().task.inherited.length, 0)
  assert.equal(w.state().task.request, '新任务：写封信')
})

test('执行中问进度、红叉或说明材料来源保留现场；混合修改仍更新要求', async t => {
  const w = workflow(t, '验证入口和详情')
  await w.run('plan', { ...plan, checks: [check, { ...check, test: '打开详情' }] })
  w.evidence(1)
  await w.run('checkpoint', { decision: 'continue', result: '已核对入口', checks: [pass(1)] })
  await w.run('delegate', { jobs: [{ role: 'read', context: 'fresh', label: '说明', prompt: '核对详情说明' }] })
  const before = w.state().task
  for (const text of ['现在做得怎么样了？', '右边那些红叉叉是怎么回事？', '这个文件是之前的版本。']) {
    const message = { id: text, source: { kind: 'user' }, content: [{ type: 'text', text }] }
    w.events.get('agent/inbox/inserted')({ agent: w.agent, message })
    assert.match((await w.step(text)).messages.at(-1).content[0].text, /接着原任务/)
    assert.equal(w.state().task, before)
    assert.equal(w.calls[0].signal.aborted, false)
  }
  await w.run('collect')
  await w.step('红叉是怎么回事？顺便修复详情页')
  assert.equal(w.state().task.revision, 2)
  assert.equal(w.state().task.inherited[0].evidence.n, 1)
  await w.run('plan', { ...plan, checks: [{ ...check, reuse: 1 }, { ...check, test: '详情无报错' }] })
  assert.deepEqual(w.state().task.checks.map(c => c.status), ['pass', 'pending'])
})

test('重做一版保留最佳副本，当前验收清零；附加限制重新核对权限', async t => {
  const w = workflow(t, '核查入口')
  await w.run('plan', { ...plan, artifacts: ['index.html'] })
  w.edit('首版')
  w.evidence(2)
  w.ctx.get = key => key === 'fs' ? {
    resolve: async file => file, contains: () => true,
    stat: async file => file === path.normalize('versions/one') ? { type: 'directory' } : undefined,
  } : undefined
  assert.match(await w.run('checkpoint', { ...done, checks: [pass(1)], copy: 'missing' }), /未找到/)
  await w.run('checkpoint', { ...done, checks: [pass(1)], copy: 'versions/one' })
  w.finish('completed')
  await w.step('重新做一版')
  assert.match(await w.run('best'), /路径存在/)
  assert.equal(w.state().task.version, 'v2')
  assert.equal(w.state().task.best.version, 'v1')
  assert.equal(w.state().task.checks[0].status, 'pending')
  assert.equal(await w.run('best', { number: 1 }), '首版')
  assert.match(await w.run('best'), /versions[\\/]one/)
  assert.match(await w.run('checkpoint', { ...done, checks: [pass(1, 2)] }), /过期/)
  await w.step('再做一版，禁止委派')
  await w.run('plan', plan)
  assert.equal(w.state().task.allowDelegation, false)
})

test('过程目录验证与索引不重置检测；脚本或外部改动已追踪源码时局部失效', async t => {
  const w = workflow(t, '测试图表与警告')
  const versions = { 'src/chart.js': '1', 'src/alarm.js': '1' }
  w.ctx.get = name => name === 'fs' ? {
    resolve: async file => file, contains: () => true,
    stat: async file => ({ type: 'file', version: versions[file] }),
  } : undefined
  await w.run('plan', { ...plan, checks: [
    { ...check, marker: 'chartHover', paths: ['src/chart.js'] },
    { ...check, marker: 'alarmFocus', paths: ['src/alarm.js'] },
  ] })
  const run = name => w.result('pwsh', 'chartHover: 19/19\nalarmFocus: 3/3', { exitCode: 0 },
    { workdir: '过程文件', command: 'node verify-main.cjs > ' + name + '.log 2>&1; $code=$LASTEXITCODE; Write-Output $code' })
  run('first')
  await w.run('checkpoint', { decision: 'continue', result: '首验通过', checks: [pass(1), pass(2)] })
  run('second')
  assert.match((await w.step()).messages.at(-1).content[0].text, /复用/)
  w.result('apply_patch', '', { operations: [{ changes: [{ path: '过程文件/验收索引.md' }] }] })
  assert.deepEqual(w.state().task.checks.map(c => c.status), ['pass', 'pass'])
  assert.equal(w.state().task.lastWrite, 0)
  versions['src/chart.js'] = '2'
  assert.match(await w.run('checkpoint', { ...done, checks: [pass(1, 1)] }), /过期/)
  assert.deepEqual(w.state().task.checks.map(c => c.status), ['pending', 'pass'])
  w.finish()
  versions['src/alarm.js'] = '2'
  await w.step('继续')
  assert.deepEqual(w.state().task.checks.map(c => c.status), ['pending', 'pending'])
})

test('首稿整理记录无需打卡，实际改动仍按影响失效；交付阶段仍可验入口，终态禁止继续执行命令', async t => {
  const w = workflow(t, '交付 3D 网页，禁止委派')
  await w.run('plan', { ...plan, complex: true, checks: [
    { ...check, requirement: '图表取值', test: '悬停', marker: 'chartHover', delivery: true },
    { ...check, requirement: '实际打开', marker: 'openBrowser', delivery: true },
    { ...check, kind: 'open', proof: 'image', marker: 'bad', delivery: true },
  ] })
  assert.deepEqual(w.state().task.checks.filter(c => c.delivery).map(c => c.id), [2])
  assert.equal(w.state().task.checks[2].marker, undefined)
  w.edit('产品')
  w.evidence(2)
  await w.step()
  const patch = input => w.guard({ name: 'apply_patch', arguments: { input } })
  const index = '*** Update File: 过程文件/验收索引.md'
  assert.equal(patch(index), undefined)
  assert.equal(patch(index + '\n*** Update File: src/main.js'), undefined)
  w.result('pwsh', 'chartHover: 19/19')
  assert.match(await w.run('checkpoint', { ...done, checks: [pass(1), pass(3, 2, '前景轮廓清晰')] }), /交付检查/)
  assert.equal(w.guard({ name: 'pwsh' }), undefined)
  w.result('pwsh', 'openBrowser: HTTP 200')
  await w.run('checkpoint', { ...done, selfReview: '小屏点击核对', checks: [pass(2)] })
  assert.equal(w.state().task.end, 'completed')
  assert.ok(w.guard({ name: 'pwsh' }))
  assert.equal(w.guard({ name: 'job_list' }), undefined)
  assert.equal(w.guard({ name: 'run_code', arguments: { code: 'await tools.read({"file_path":"README.md"})' } }), undefined)
})

test('同尺寸的两张不同候选照片盲评，不能用含糊结论覆盖最佳版', async t => {
  const w = workflow(t, '比较两版画面', [
    { preference: 'equal', finding: '两版亮部细节完整，暗部均可辨认', action: '', test: '' },
  ])
  w.ctx.llm.resolveModelInfo = async () => ({ inputModalities: ['text', 'image'], reasoning: { efforts: [{ id: 'max' }] } })
  await w.run('plan', { ...plan, visual: true, checks: [{ ...check, proof: 'image', kind: 'open' }] })
  const observe = (n, name) => w.evidence(n, { dimensions: '1920×1080', imageRef: { attachmentId: 'photo-' + n, name } })
  w.edit('one')
  observe(2, 'best.png')
  await w.run('checkpoint', { decision: 'continue', result: '主创最喜欢的版本', checks: [pass(1, 2, '层次清楚')] })
  w.edit('two')
  observe(4, 'candidate.png')
  await w.run('checkpoint', { ...done, checks: [pass(1, 4, '灯光更亮')],
    contrast: { verdict: 'uncertain', reason: '不确定是否过曝' } })
  const prompt = w.calls[0].prompt
  assert.deepEqual(prompt.filter(b => b.type === 'image').map(b => b.attachment.attachmentId).sort(), ['photo-2', 'photo-4'])
  assert.doesNotMatch(JSON.stringify(prompt), /主创最喜欢|过曝|best.png|candidate.png/)
  assert.match(w.state().task.choice.reason, /为当前版/)
  assert.equal(w.state().task.choice.verdict, 'equal')
  await w.run('checkpoint', done)
  assert.equal(w.state().task.end, '')
  assert.equal(w.state().task.best.version, 'v1')
  await w.run('checkpoint', { ...done, contrast: { verdict: 'better', reason: '暗部可见，亮部仍有层次' } })
  assert.equal(w.calls.length, 1)
  assert.equal(w.state().task.best.version, 'v1')
  assert.equal(w.state().task.end, 'completed')
})

test('已暂存的验证和质疑随本版补交；不能用错状态、窄屏或参考素材证明默认首屏', async t => {
  const w = workflow(t, '只核对画面，禁止委派')
  await w.run('plan', { ...plan, checks: [check, { requirement: '首屏完整，包含告警',
    test: '在 1920×1080 检查默认界面', proof: 'image', kind: 'open' }] })
  w.evidence(1, { scene: 'stable', viewport: '1920×1080' })
  w.evidence(2, { scene: 'intro' })
  w.evidence(3, { scene: 'reduced' })
  w.evidence(4, { scene: 'stable', viewport: '1366×768' })
  w.evidence(5, { scene: 'reference' })
  for (const n of [2, 3, 4, 5]) {
    const response = await w.run('checkpoint', { ...done, artifacts: ['stale.png'], checks: [pass(1, 1), pass(2, n)] })
    assert.match(response, /画面状态不符|视口不符|参考图不能代替/)
    assert.match(response, /#1 preview.png/)
    assert.match(response, /已忽略本次 artifacts/)
    assert.deepEqual(w.state().task.artifacts, [])
  }
  await w.run('checkpoint', { decision: 'completed', result: '补齐首屏', unchanged: [1], checks: [pass(2, 1)] })
  assert.equal(w.state().task.end, 'completed')
  assert.equal(w.state().task.attempts[0].challenge, done.challenge)
})

test('允许时在开放创作前独立构思；还原、模拟和禁止委派不自动派出构思', async t => {
  const brief = '自由创作一张有电影感的 3D 展厅海报'
  const w = workflow(t, brief, [{ verdict: 'experiment', finding: '逆光突出主角', action: '灰模改变视角', test: '缩小看剪影' }])
  const answer = await w.run('plan', { ...plan, visual: true, complex: true })
  assert.match(answer, /两张低成本.*\n[\s\S]*逆光突出主角/)
  assert.equal(w.state().task.review, null)
  assert.equal(w.state().task.counts.explored, 1)
  assert.equal(w.calls.length, 1)
  assert.equal(w.calls[0].provider, 'spawn')
  assert.match(w.calls[0].prompt[0].text, /尚无成品/)
  for (const [request, creative] of [
    ['按参考图还原电影感海报', '忠实还原'], ['制作一个布料物理模拟页面', '可信模拟'],
    [brief + '，禁止委派', '开放创作'], ['只修复已有电影感海报，不改画面', '限定修改'],
  ]) {
    const solo = workflow(t, request)
    await solo.run('plan', { ...plan, visual: true, complex: true })
    assert.equal(solo.state().task.creative, creative)
    assert.equal(solo.calls.length, 0)
  }
})

function visualHost(t, responses) {
  const w = workflow(t, '比较展品画面', responses)
  w.ctx.llm.resolveModelInfo = async () => ({ inputModalities: ['text', 'image'], reasoning: { efforts: [{ id: 'max' }] } })
  w.photo = (n, name) => w.evidence(n, { scene: 'stable', dimensions: '1920×1080', imageRef: { attachmentId: name, name } })
  return w
}
const visualPlan = { ...plan, visual: true, artifacts: ['index.html'], checks: [{ ...check, proof: 'image', kind: 'open' }] }

test('首稿有反例仍可找回；与未批准实作比较，盲评不替代停止复核', async t => {
  const w = visualHost(t, [
    { verdict: 'experiment', finding: '反光太强', action: '移动主光', test: '查看边缘' },
    { preference: 'equal', finding: '两张主体大小相当', action: '', test: '' }, enough,
  ])
  await w.run('plan', { ...visualPlan, complex: true })
  w.edit('首稿实际文本')
  w.photo(2, 'raw')
  await w.run('checkpoint', { decision: 'fix', result: '有缺陷', preserve: '低机位轮廓',
    checks: [{ ...pass(1, 2, '反光太强'), status: 'fail' }] })
  assert.equal(w.state().task.best, null)
  assert.equal(await w.run('best', { version: 'v1', number: 1 }), '首稿实际文本')
  assert.match(await w.run('status'), /低机位轮廓/)
  assert.doesNotMatch(await w.run('status'), /首稿实际文本/)
  w.edit('第二稿实际文本')
  w.photo(4, 'improved')
  await w.run('checkpoint', { ...done, checks: [pass(1, 4, '高光清晰，主体边缘完整')] })
  assert.equal(w.state().task.choice.against, 'v1')
  assert.equal(w.state().task.end, 'completed')
  assert.equal(w.calls.length, 3)
  assert.match(w.calls[2].prompt[0].text, /独立判断是否可以停止/)
  assert.equal(savedOutput(w.state().task, 1), '第二稿实际文本')
  assert.equal(savedOutput(w.state().task, 1, 'v1'), '首稿实际文本')
})

test('盲评发现各有得失，不让主创的 better 覆盖原稿或重复投票；可取回两稿合并', async t => {
  const w = visualHost(t, [{ preference: 'mixed', finding: '主体清楚但读数被遮挡', action: '保留机位调整文字', test: '查看读数' }])
  await w.run('plan', visualPlan)
  w.edit('保留的原版')
  w.photo(2, 'first')
  await w.run('checkpoint', { result: '原稿', decision: 'continue', checks: [pass(1, 2, '数字可读')] })
  w.edit('候选版本')
  w.photo(4, 'second')
  const answer = await w.run('checkpoint', { ...done, contrast: { verdict: 'better', reason: '近景更清晰' },
    checks: [pass(1, 4, '主体更大')] })
  assert.match(answer, /各有得失|读数被遮挡/)
  assert.equal(w.state().task.end, '')
  assert.equal(w.state().task.best.version, 'v1')
  assert.equal(w.state().task.choice.verdict, 'mixed')
  await w.run('checkpoint', { ...done, contrast: { verdict: 'better', reason: '主创仍选第二稿' } })
  assert.equal(w.calls.length, 1)
  assert.equal(w.state().task.end, '')
  assert.equal(await w.run('best', { number: 1 }), '保留的原版')
  assert.equal(await w.run('best', { version: 'v2', number: 1 }), '候选版本')
})

test('验证工具经实际文件版本比对，不因输出处理重置画面；验证脚本改了成品则立即失效', async t => {
  const w = workflow(t, '核对交互与画面')
  let version = 'a'
  w.ctx.get = name => name === 'fs' ? {
    resolve: async file => file, contains: () => true,
    stat: async () => ({ type: 'file', version }),
  } : undefined
  await w.run('plan', visualPlan)
  w.photo = n => w.evidence(n, { scene: 'stable' })
  w.photo(1)
  await w.run('checkpoint', { result: '通过', decision: 'continue', checks: [pass(1, 1)] })
  async function run(command, id) {
    const exec = { agent: w.agent, signal: w.signal, name: 'pwsh', arguments: { command }, callId: id }
    const out = await w.events.get('tools/execute')(exec, async () => ({ content: [], value: { exitCode: 0 } }))
    w.events.get('tools/result')(exec, out)
  }
  await run("python '过程文件/visual_sequence.py' | Out-Null; python '过程文件/check.py' | Select-Object -Last 4", 'run')
  assert.equal(w.state().task.checks[0].status, 'pass')
  version = 'b'
  await run('node 过程文件/check.js', 'edit')
  assert.equal(w.state().task.checks[0].status, 'pending')
  assert.equal(w.state().task.evidence.at(-1).scope, 'product')
})

test('轻量进度能触发真实的首稿检查流程，未提交的判断不能算通过；直接改稿前保留可恢复文本', async t => {
  const w = workflow(t, '制作展品画面', [enough])
  await w.run('plan', { ...visualPlan, complex: true })
  w.edit('首稿')
  w.evidence(2)
  await w.step()
  assert.equal(w.guard({ name: 'edit' }), undefined)
  w.edit('修正稿')
  assert.equal(await w.run('best', { version: 'preview-2', number: 1 }), '首稿')
  w.evidence(4)
  await w.run('checkpoint', { decision: 'fix', result: '背景过亮，调整主光' })
  assert.equal(w.calls.length, 1)
  assert.equal(w.state().task.best, null)
  assert.equal(w.state().view.passed, 0)
  assert.equal(await w.run('best', { version: 'v1', number: 1 }), '修正稿')
})

test('缺证时只保存有值的字段；重复插件参数错误不冒充用户停止，补完可交付', async t => {
  const w = workflow(t, '核对交互')
  await w.run('plan', plan)
  const pending = { result: '等待报告', decision: 'completed', checks: [pass(1)] }
  assert.match(await w.run('checkpoint', pending), /challenge/)
  assert.deepEqual(Object.keys(w.state().task.draft).sort(), ['challenge', 'checks', 'version'])
  for (let i = 0; i < 4; i++) {
    w.events.get('tools/result')({ agent: w.agent, name: 'persistent_checkpoint', signal: w.signal }, { isError: true })
  }
  assert.equal(w.state().task.end, '')
  w.evidence(1)
  await w.run('checkpoint', { ...done, checks: [pass(1)] })
  assert.equal(w.state().task.end, 'completed')
})

test('宿主拒写时保留上一份证据，允许普通工作，停止时单独报告插件故障', async t => {
  const w = workflow(t, '核对入口')
  await w.run('plan', plan)
  w.evidence(1)
  w.rejectNextRecord()
  await assert.rejects(w.run('checkpoint', { ...done, checks: [pass(1)] }), /插件未能保存/)
  assert.equal(w.guard({ name: 'edit' }), undefined)
  assert.match(await w.run('checkpoint', done), /勿重复提交/)
  assert.equal(w.state().task.evidence[0].n, 1)
  await w.events.get('agent/turn-stopping')({ agent: w.agent, signal: w.signal })
  assert.equal(w.state().task.end, 'interrupted')
  assert.match(w.state().task.reason, /插件记录异常/)
  assert.equal(w.state().view.passed, 0)
})

test('长任务保留本版相关实测，旧的无关记录可淘汰；真正的后续失败仍撤销通过', async t => {
  const w = workflow(t, '核查入口')
  await w.run('plan', plan)
  w.result('pwsh', '打开入口：HTTP 200')
  for (let n = 0; n < 60; n++) w.result('list', 'file')
  assert.ok(w.state().task.evidence.length < 55)
  await w.run('checkpoint', { ...done, decision: 'continue', checks: [pass(1)] })
  for (let n = 0; n < 60; n++) w.result('list', 'file')
  assert.ok(w.state().task.evidence.some(e => e.n === 1))
  assert.equal(w.state().view.passed, 1)
  w.result('pwsh', '打开入口：失败')
  assert.equal(w.state().view.passed, 0)
  assert.match(await w.run('checkpoint', { ...done, checks: [pass(1, 1)] }), /过期/)
})

test('全套结果逐项复用，分批补回通过项不触发探索，也不提前覆盖最佳版本', async t => {
  const w = workflow(t, '核对计算结果')
  const checks = Array.from({ length: 5 }, (_, i) => ({ ...check, marker: 'test_case_' + i }))
  await w.run('plan', { ...plan, checks })
  const run = () => w.result('pwsh', checks.map(c => c.marker + ' (app.Case.' + c.marker + ') ... ok').join('\n') +
    '\nRan 5 tests in 1.0s\nOK', { exitCode: 0 },
    { command: "$env:PYTHONUTF8='1'; & '.\\.venv\\Scripts\\python.exe' manage.py test -v 2 2>&1" })
  run()
  const progress = { decision: 'continue', result: '核对批次' }
  await w.run('checkpoint', { ...progress, checks: checks.map((_, i) => pass(i + 1)) })
  assert.equal(w.state().view.passed, 5)
  w.edit('更新公共逻辑')
  w.result('pwsh', 'Ran 5 tests in 0.8s\nOK')
  assert.deepEqual(w.state().task.evidence.at(-1).matches, [])
  run()
  for (const id of [1, 2, 3, 4, 5]) {
    const out = await w.run('checkpoint', { ...progress, checks: [pass(id)] })
    if (id < 5) assert.match(out, /可核对 #4/)
    assert.doesNotMatch(out, /退步|换构图|比较不同路线|复查假设/)
    assert.equal(w.state().view.passed, id)
    assert.equal(w.state().task.stagnant, 0)
    assert.equal(w.state().task.best.version, 'v1')
  }
  assert.equal(w.calls.length, 0)
  assert.deepEqual(w.state().task.checks.map(c => c.evidence.n), [4, 4, 4, 4, 4])
  assert.match(await w.run('checkpoint', done), /完成/)
})

test('业务界面：全通过仍拦截真实反例；修正后只复核受影响项，偏好不妨碍交付', async t => {
  const w = workflow(t, '整改管理系统的业务页面', [
    { verdict: 'experiment', checkId: 2, finding: '用户会把空值当成零', action: '区分状态', test: '检查未计算和零命中的页面' },
    { ...enough, finding: '未计算与零值已区分，换色仅属偏好', action: '可选：换色' },
  ])
  const message = await w.run('plan', { ...plan, goal: '核对业务页面', complex: true, checks: [
    { ...check, requirement: '保留原有导入能力', paths: ['src/import.js'] },
    { ...check, kind: 'open', proof: 'image', requirement: '状态信息明确', paths: ['src/view.js'] },
  ] })
  assert.match(message, /业务流程/)
  assert.doesNotMatch(message, /主光|构图|小样/)
  w.evidence(1, { imageRef: { attachmentId: 'old' } })
  const final = { ...done, decision: 'quality' }
  await w.run('checkpoint', { ...final, checks: [pass(1), pass(2, 1, '数字清晰可见')] })
  assert.equal(w.state().task.end, '')
  assert.match(w.calls[0].prompt[0].text, /只有偏好.*sufficient/)
  assert.match(await w.run('checkpoint', final), /只补标准 2/)
  assert.equal(w.calls.length, 1)
  w.result('edit', '', { path: 'src/view.js', after: '未计算' })
  w.evidence(3, { imageRef: { attachmentId: 'new' } })
  await w.run('checkpoint', { decision: 'continue', result: '修复未计算状态', checks: [pass(2, 3, '零与未计算分别显示')] })
  assert.equal(w.calls.length, 1)
  await w.run('checkpoint', final)
  assert.equal(w.calls.length, 2)
  const followup = w.calls[1].prompt[0].text
  assert.match(followup, /按原失败条件.*检查未计算和零命中的页面/s)
  assert.doesNotMatch(followup, /保留原有导入能力|用户会把空值当成零|光线组织/)
  assert.equal(w.state().task.end, 'quality')
})

test('按已出现的本地报告路径补验，同一候选复用实际反例检查而不重复要字段', async t => {
  const w = workflow(t, '核对交互')
  await w.run('plan', { ...plan, checks: [{ ...check, marker: 'chartHover' }] })
  w.result('pwsh', 'verify exit 0', { exitCode: 0 }, { command: "node '过程文件/verify.cjs' > '过程文件/results.txt'" })
  const missing = await w.run('checkpoint', { ...done, checks: [pass(1)] })
  assert.match(missing, /已有报告.*results.txt/)
  assert.equal(w.state().view.passed, 0)
  w.result('read', 'PASS [chartHover] all 19 points visible', {}, { file_path: '过程文件/results.txt' })
  await w.run('checkpoint', { decision: 'continue', result: '已复查小屏', checks: [pass(1)] })
  assert.equal(w.state().view.passed, 1)
  await w.run('checkpoint', { result: '已核对', decision: 'completed' })
  assert.equal(w.state().task.end, 'completed')
  assert.equal(w.state().task.attempts.at(-1).challenge, done.challenge)
})
