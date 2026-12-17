import test from 'node:test'
import assert from 'node:assert/strict'
import { receipt, startTask, plan } from '../src/task.js'
import { blindPair, claimFiles } from '../src/delegation.js'
import { lightMap, timingAdvice, timingReport } from '../src/diagnostics.js'
import { qualityAdvice, iterationAdvice } from '../src/visual.js'

const check = { kind: 'hard', proof: 'tool', test: '取值', marker: 'chartHover', requirement: '趋势图悬停读数' }
const task = { ...startTask('校验交互', 0), checks: [{ ...check, id: 1 }] }
const result = (command, workdir = '过程文件', exitCode = 0) => receipt(task, {
  name: 'pwsh', callId: 'cmd', arguments: { command, workdir },
}, { content: [{ type: 'text', text: 'chartHover: 19/19' }], value: { exitCode } }, [], process.cwd())

test('按实际目录区分验证命令与可更改成品的命令；不能靠脚本名或非零退出码隐瞒写入', () => {
  const command = 'node verify-main.cjs > main.log 2>&1; $code=$LASTEXITCODE; Write-Output $code; Select-String -Path main.log -Pattern "FAIL|SUMMARY"'
  assert.deepEqual(result(command).matches, [1])
  const report = '& $py -c @"\nprint("frames 20->20")\n"@'
  assert.deepEqual(result(report).matches, [1])
  assert.equal(result(report + ' > ../index.html').scope, 'product')
  assert.equal(result('& $py -c @"\nopen("page.html","w")\n"@').scope, 'product')
  assert.deepEqual(result(command, '过程文件', 1).affected, [1])
  assert.deepEqual(result('node "tests/verify-alarm.js"', '.').matches, [1])
  assert.equal(result(command, 'src').write, true)
  for (const cmd of ['node verify.cjs > ../src/home.js', 'node verify.cjs; node alter.js',
    'node verify.cjs; Set-Content ../index.html altered', 'node change.cjs', 'npm run build']) {
    const entry = result(cmd, '过程文件', 1)
    assert.equal(entry.scope, 'product', cmd)
    assert.deepEqual(entry.affected, [1])
    assert.ok(!entry.matches)
  }
})

test('九区亮度只定位视觉疑点，透明像素不参与；非视觉任务不加美术要求', () => {
  const image = new Uint8Array(4 * 9)
  for (let i = 3; i < image.length; i += 4) image[i] = 255
  image.fill(255, 4 * 4, 5 * 4)
  assert.match(lightMap(image, 3, 3), /平均最亮 中央.*89%\/11%/)
  assert.match(lightMap(new Uint8Array(36), 3, 3), /没有可分析/)
  const words = plan(startTask('仅讨论', 0), { goal: '调研并写作报告', limits: '仅讨论', checks: [check] })
  assert.match(qualityAdvice(words), /原始来源.*\n.*读者/)
  assert.equal(qualityAdvice({ goal: '核查报告中的预览加载结果' }), '')
  assert.equal(iterationAdvice(words, { decision: 'fix' }), '')
  assert.match(iterationAdvice({ visual: true }, { decision: 'reroute' }), /换构图/)
})

test('按相对启动时刻识别卡顿；软件渲染可测交互，不能通过硬件帧率验收', () => {
  const text = 'renderer: ANGLE SwiftShader\nframeTimesMs=[900, 915, 1315, 1330]\nchartHover: 19/19\nfpsTest: 60fps'
  const timing = timingReport(text)
  assert.deepEqual(timing, { renderer: 'software', firstFrameMs: 900, maxGapMs: 400, frames: 4 })
  assert.match(timingAdvice(timing), /软件渲染.*首帧 900ms.*停顿/)
  assert.equal(timingReport('frameTimesMs=[20, 10]'), null)
  assert.equal(timingReport('renderer: NVIDIA GeForce').renderer, 'hardware')
  const checks = [...task.checks, { ...check, id: 2, marker: 'fpsTest', requirement: '真实硬件帧率' }]
  const entry = receipt({ ...task, animated: true, checks }, { name: 'read', callId: 'timing' },
    { content: [{ type: 'text', text }] }, [])
  assert.deepEqual(entry.matches, [1])
  assert.deepEqual(entry.affected, [2])
})

test('不同尺寸或重复素材不盲配；体验和反方复核使用独立的只读上下文', () => {
  const photo = (id, dimensions) => ({ id: 1, kind: 'open', proof: 'image',
    evidence: { ok: true, imageRef: { attachmentId: id }, dimensions } })
  const original = photo('one', '1024×768')
  for (const item of [original, photo('two', '1920×1080')]) {
    assert.equal(blindPair({ visual: true, checks: [item], best: { checks: [original] } }), undefined)
  }
  for (const role of ['experience', 'challenge']) {
    const job = { role, context: 'fork', label: role, prompt: '核查' }
    assert.equal(claimFiles('.', [job])[0].context, 'fresh')
    assert.throws(() => claimFiles('.', [{ ...job, files: ['scene.js'] }]), /不能写入/)
  }
})
