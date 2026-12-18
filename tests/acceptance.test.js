import test from 'node:test'
import assert from 'node:assert/strict'
import { evaluate, plan, receipt, startTask } from '../src/task.js'
import { EVENT, projection, SUCCESS, status } from '../src/session.js'
import { reviewRequest, reviewResult } from '../src/delegation.js'

const fps = { requirement: '至少 60 fps', kind: 'hard', test: '以同一场景测帧率', proof: 'tool', comparison: 'min', target: 60 }
const look = { requirement: '画面可读', kind: 'open', test: '在实际尺寸检查画面', proof: 'image' }
const goal = { goal: '改进游戏', limits: '仅本地', experiment: '先验证瓶颈', complex: false, allowDelegation: true }
const outcome = {
  version: 'v1', route: '场景 A', hypothesis: '渲染受限', action: '复现并测量', result: '已测量',
  challenge: '检查是否漏掉低帧率场景', next: '同输入复验', decision: 'continue', checks: [],
}
function create(checks = [fps], options = {}) {
  const task = startTask('让游戏流畅且可读', 0)
  const fixed = plan(task, { ...goal, ...options, checks })
  const state = projection.init({ id: 'root' })
  return change(state, { enabled: true, task: { ...task, ...fixed } })
}
function change(state, change) {
  return projection.apply(state, { type: EVENT, ignorable: true, data: { id: 'root', change } })
}
function run(state, name = 'measure', value = {}, type = 'text', modalities = ['text']) {
  const event = receipt(state.task, { name, callId: 'c' + state.task.serial }, {
    isError: false, value, content: [{ type, text: type === 'text' ? '以同一场景测帧率：已采样' : undefined }],
  }, modalities)
  return change(state, { receipt: event })
}
function attempt(state, args = {}) {
  const decision = evaluate(state.task, { ...outcome, ...args })
  return [change(state, { patch: decision.patch }), decision.review]
}
const result = (observed, n = 1, pass = observed >= 60) =>
  ({ id: 1, receipt: n, status: pass ? 'pass' : 'fail', observed, finding: observed + ' fps' })

test('硬指标和反证不可跳过；不能用成功的工具调用覆盖未达标的数据', () => {
  const state = run(create())
  assert.throws(() => plan(state.task, { ...goal, checks: [look] }), /已固定/)
  assert.throws(() => attempt(state, { challenge: ' ' }), /challenge/)
  assert.throws(() => attempt(state, { decision: 'quality', checks: [result(59, 1, true)] }), /仍差/)
  const [failed] = attempt(state, { decision: 'completed', checks: [result(30)] })
  assert.equal(failed.task.end, '')
  assert.match(failed.task.next, /还未验证通过/)
  assert.throws(() => attempt(failed, { version: 'v2', checks: [result(61)] }), /当前候选/)
  const [complete] = attempt(run(failed), { version: 'v2', decision: 'completed', checks: [result(60, 2)] })
  assert.equal(complete.task.end, 'completed')
  assert.match(status(complete), /measure · c1/)
})

test('无工具、非零退出、写文件、过期或伪造的记录均不能放行', () => {
  const state = create()
  assert.throws(() => attempt(state, { checks: [result(61)] }), /无此工具记录/)
  assert.throws(() => attempt(run(state, 'pwsh', { exitCode: 1 }), { checks: [result(61)] }), /真实验证/)
  const written = run(run(state), 'write')
  for (const n of [1, 2]) assert.throws(() => attempt(written, { checks: [result(62, n)] }), /真实验证/)
  assert.throws(() => attempt(written, { checks: [result(30, 1)] }), /量化进度/)
  assert.equal(receipt(state.task, { callId: 'x', name: 'persistent_status' }, {}, []), undefined)
  const [after] = attempt(run(written), { checks: [result(62, 3)] })
  const [pending] = attempt(run(after, 'edit'), { decision: 'completed' })
  assert.equal(pending.task.checks[0].status, 'pending')
  assert.equal(pending.task.end, '')
})

test('硬指标通过且实际看到图片后才允许按开放质量收尾，用户改口只复用未变更的标准', () => {
  const state = run(create([fps, look]))
  const visual = { id: 2, status: 'pass', receipt: 2, finding: '画面边缘不再截字' }
  const args = { checks: [result(60), visual], decision: 'quality' }
  assert.throws(() => attempt(run(state, 'read_image', {}, 'image'), args), /可实际感知/)
  const [done] = attempt(run(state, 'read_image', {}, 'image', ['text', 'image']), args)
  assert.equal(done.task.end, 'quality')
  const corrected = startTask('改用大字体，帧率不变', 0, done.task)
  const reusable = { ...fps, reuse: 1 }
  const next = plan(corrected, { ...goal, checks: [reusable, { ...look, requirement: '使用大字体' }] })
  assert.deepEqual(next.checks.map(c => c.status), ['pass', 'pending'])
  assert.throws(() => plan(corrected, { ...goal, checks: [{ ...reusable, target: 30 }] }), /未改变/)
})

test('有音轨不等于听评；待人工验收、受阻都不算完成', () => {
  const sound = { requirement: '配乐合适', kind: 'open', test: '听评', proof: 'audio' }
  const state = run(create([fps, sound]), 'ffprobe', { audio: true })
  const question = { id: 2, receipt: 1, finding: '无法听评 00:30 处的音画过渡', status: 'unable' }
  assert.throws(() => attempt(state, { checks: [{ ...question, status: 'pass' }] }), /听评/)
  const [pending] = attempt(state, { checks: [question], decision: 'human' })
  assert.equal(pending.task.end, '')
  const [human] = attempt(state, { checks: [result(60), question], decision: 'human', next: '请听评 00:30' })
  assert.equal(human.task.end, 'human')
  const [blocked] = attempt(create(), { decision: 'blocked', challenge: '缺少原始素材', next: '请提供视频' })
  assert.equal(blocked.task.end, 'blocked')
  assert.deepEqual([...SUCCESS], ['completed', 'quality'])
})

test('识别验证方法错误，检查必须能分辨坏样本和新版本', () => {
  const [doubt] = attempt(run(create()), { decision: 'repair_test', result: '数据取自固定值' })
  const [early] = attempt(run(doubt), { decision: 'completed', checks: [result(61, 2)] })
  assert.equal(early.task.end, '')
  assert.match(early.task.next, /已知失败样本/)
  const [done] = attempt(run(run(doubt, 'measure', { exitCode: 1 })), {
    decision: 'completed', counterexample: 2, checks: [result(60, 3)],
  })
  assert.equal(done.task.end, 'completed')
})

test('错误数持续下降时继续；最后一次反弹不会覆盖已验证最佳版本', () => {
  let state = create([{ ...fps, requirement: '零错误', comparison: 'max', target: 0 }])
  for (const n of [100, 60, 32, 15, 3, 12]) {
    const prev = state.task.serial
    ;[state] = attempt(run(state), { version: 'build-' + n, result: '错误数 ' + n, checks: [result(n, prev + 1, false)] })
    assert.equal(state.task.stagnant, n === 12 ? 1 : 0)
    assert.equal(state.task.phase, 'work')
  }
  assert.equal(state.task.best.version, 'build-3')
  const [learning] = attempt(run(state), { result: '定位到过期索引', learning: '排除缓存', checks: [result(12, 7, false)] })
  assert.equal(learning.task.stagnant, 0)
})

test('重复失败先质疑再独立探索，多个可复现实验后仍要独立排查有没有新路', () => {
  let state = create()
  for (let n = 1; n <= 3; n++) [state] = attempt(run(state), { checks: [result(30, n)] })
  assert.equal(state.task.phase, 'challenge')
  const [stuck, review] = attempt(run(state), { checks: [result(30, 4)] })
  assert.equal(review, 'explore')
  const experiment = { verdict: 'experiment', finding: '另一个瓶颈', action: '分离物理模拟', test: '关渲染复测' }
  const next = change(stuck, { patch: reviewResult(stuck.task, 'explore', experiment) })
  assert.match(next.task.next, /关渲染复测/)
  assert.throws(() => attempt(run(next), { checks: [result(30, 5)] }), /原样重复/)
  const [better] = attempt(run(next), { checks: [result(45, 5)] })
  assert.equal(better.task.phase, 'work')
  const [different] = attempt(run(next), { route: '物理模拟', checks: [result(30, 5)] })
  const [final, stop] = attempt(run(different), { route: '物理模拟', checks: [result(30, 6)] })
  assert.equal(stop, 'stop')
  assert.equal(final.task.end, '')
  const verdict = reviewResult(final.task, 'exhausted', { verdict: 'sufficient', finding: '需要新设备数据' })
  assert.equal(verdict.end, 'exhausted')
  const renewed = reviewResult(final.task, 'exhausted', experiment)
  assert.equal(renewed.end, undefined)
  assert.throws(() => reviewResult(final.task, 'exhausted', { ...experiment, test: '' }), /验证方法/)
  const [progress] = attempt(run(next), { route: '物理模拟', checks: [result(55, 5)] })
  assert.equal(progress.task.escalated, false)
})

test('复杂任务不得自己批准停止；模型输出硬上限、用户中断和异常恢复互相区分', () => {
  const [candidate, review] = attempt(run(create([fps], { complex: true })), {
    decision: 'completed', checks: [result(60)],
  })
  assert.equal(review, 'stop')
  assert.equal(candidate.task.end, '')
  const interrupted = projection.apply(candidate, { type: 'turn/end', data: { reason: { kind: 'error' } } })
  const stopped = projection.apply(candidate, { type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'user' } } } })
  const capped = projection.apply(candidate, { type: 'assistant/message', data: {
    stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }],
  } })
  assert.equal(interrupted.task.end, 'interrupted')
  assert.equal(stopped.task.end, 'stopped')
  assert.equal(capped.task.end, 'stopped')
  assert.equal(capped.task.best.version, 'v1')
  const fork = projection.init({ id: 'other' })
  assert.equal(change(fork, { enabled: true }).enabled, false)
})

test('按真实文件变化局部失效，过程文件不影响结果，配置修改和范围未知时扩大验证', () => {
  const actions = [
    { kind: 'hard', proof: 'tool', test: '图表', requirement: '图表可交互', marker: 'chartHover', paths: ['src/chart.js'] },
    { kind: 'hard', proof: 'tool', test: '定位', requirement: '告警可点', marker: 'alarmFocus', paths: ['src/alarm.js'] },
    { ...look, paths: ['src/chart.js'] },
  ]
  let state = create(actions)
  const emit = (name, args, value, text = '') => {
    const r = receipt(state.task, { name, arguments: args, callId: 'c' + state.task.serial },
      { value, content: [{ type: 'text', text }] }, ['text', 'image'], process.cwd())
    state = change(state, { receipt: r })
  }
  emit('pwsh', {}, {}, 'chartHover: 19/19\nalarmFocus: 3/3')
  state = run(state, 'read_image', {}, 'image', ['image'])
  const pass = id => ({ id, status: 'pass', finding: '图表刻度可辨，读数正常' })
  ;[state] = attempt(state, { checks: [pass(1), pass(2), pass(3)] })
  const first = state
  emit('write', { file_path: '过程文件/检查结果.log' }, { after: '调试数据' })
  emit('write', { file_path: '过程文件/motion-sequence-check.cjs' }, { before: null, after: 'check("motionSequence")' })
  assert.equal(state.view.passed, 3)
  assert.equal(state.task.lastWrite, 0)
  emit('edit', { file_path: 'tests/check.cjs' }, { before: 'chartHover', after: 'chartHover:new' })
  assert.deepEqual(state.task.checks.map(c => c.status), ['pending', 'pass', 'pass'])
  assert.throws(() => attempt(state, { checks: [{ ...pass(1), receipt: 1 }] }), /过期/)
  state = first
  emit('apply_patch', {}, { operations: [{ changes: [{ path: 'src/alarm.js', after: 'fix' }] }] })
  assert.deepEqual(state.task.checks.map(c => c.status), ['pass', 'pending', 'pass'])
  emit('pwsh', {}, {}, 'alarmFocus: 3/3')
  ;[state] = attempt(state, { version: 'v2', checks: [pass(2)], decision: 'completed' })
  assert.equal(state.task.end, 'completed')
  for (const file_path of ['vite.config.js', 'unknown.js', 'src/check.js']) {
    state = first
    emit('edit', { file_path }, { after: 'changed' })
    assert.equal(state.view.passed, 0)
  }
  state = first
  emit('bash', { command: 'node changeApp.js' }, {})
  assert.equal(state.view.passed, 0)
})

test('工程说明只影响关联验收；大范围变更及必要独立复核不缩小范围', () => {
  const current = { ...startTask('维护业务系统', 0), goal: '维护业务系统', checks: [
    { ...fps, id: 1 }, { ...look, id: 2, paths: ['docs/guide.md'] },
  ] }
  const edit = file => receipt(current, { name: 'edit', callId: 'doc', arguments: { file_path: file } },
    { value: { path: file }, content: [] }, [], process.cwd())
  assert.deepEqual(edit('docs/guide.md').affected, [2])
  assert.deepEqual(edit('docs/guide.js').affected, [1, 2])
  const review = { decision: 'completed', serial: 4, review: { verdict: 'experiment', checkId: 2, test: '窄屏下打开' } }
  const task = { ...current, review, invalidated: { 1: 5, 2: 5 } }
  assert.match(reviewRequest(task, 'stop', 'completed').prompt, /至少 60 fps/)
  assert.match(reviewRequest({ ...task, mandatory: true, invalidated: {} }, 'stop', 'completed').prompt, /至少 60 fps/)
})

test('成品入口是独立硬要求；手动版本声明不能继承过期结果', () => {
  const task = startTask('制作可直接打开的单文件 HTML 网页', 0)
  const fixed = plan(task, { ...goal, goal: '制作单文件 HTML 页面', checks: [look] })
  assert.equal(fixed.checks[1].delivery, true)
  assert.match(fixed.delivery, /直接打开最终 HTML/)
  let state = change(projection.init({ id: 'root' }), { enabled: true, task: { ...task, ...fixed } })
  state = run(state, 'read_image', {}, 'image', ['image'])
  const visual = { id: 1, status: 'pass', finding: '大字和标题均完整' }
  ;[state] = attempt(state, { checks: [visual], decision: 'completed' })
  assert.equal(state.task.end, '')
  assert.match(state.task.next, /交付前/)
  const entry = receipt(state.task, { name: 'pwsh', callId: 'cmd' }, {
    content: [{ type: 'text', text: 'deliveryEntry: file:///index.html 已打开，交互响应 3/3' }],
  }, [])
  state = change(state, { receipt: entry })
  const [done] = attempt(state, { decision: 'completed', checks: [{ id: 2, status: 'pass', finding: '直接启动可用' }] })
  assert.equal(done.task.end, 'completed')
})
