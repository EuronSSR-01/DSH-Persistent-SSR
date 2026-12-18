import test from 'node:test'
import assert from 'node:assert/strict'
import { candidate, receipt, startTask, plan } from '../src/task.js'
import { blindPair, claimFiles, preference } from '../src/delegation.js'
import { lightMap, timingAdvice, timingReport } from '../src/diagnostics.js'
import { imageDetails, comparable, conflict } from '../src/scenes.js'
import { qualityAdvice, iterationAdvice, visualAdvice } from '../src/visual.js'

const check = { kind: 'hard', proof: 'tool', test: '取值', marker: 'chartHover', requirement: '趋势图悬停读数' }
const task = { ...startTask('校验交互', 0), checks: [{ ...check, id: 1 }] }
const result = (command, workdir = '过程文件', exitCode = 0) => receipt(task, {
  name: 'pwsh', callId: 'cmd', arguments: { command, workdir },
}, { content: [{ type: 'text', text: 'chartHover: 19/19' }], value: { exitCode } }, [], process.cwd())

test('入口按本项的实测结果认定，合并报告里的业务状态和其他检查不能替代启动', () => {
  const entry = { ...check, id: 1, test: 'buildAndLaunch + responsiveScreenshot', marker: undefined, delivery: true }
  const current = { ...task, checks: [entry, { ...check, id: 2 }] }
  const read = text => receipt(current, { name: 'read', callId: 'report' }, { content: [{ type: 'text', text }] }, [])
  for (const report of [
    'buildAndLaunch + responsiveScreenshot | PASS=true | {"httpStatus":200,"shots":[1920,1366]}',
    'buildAndLaunch + responsiveScreenshot: PASS=true\nbuildAndLaunch 实测：HTTP 200\nresponsiveScreenshot：1366×768',
    'RESULT {"buildAndLaunch":{"httpStatus":200},"responsiveScreenshot":{"width":1366,"overflow":false}}',
    JSON.stringify({ [entry.test]: { httpStatus: 200, shots: [1920, 1366] } }, null, 2),
  ]) assert.deepEqual(read(report).matches, [1], report)
  for (const report of [
    'buildAndLaunch + responsiveScreenshot: build exit=0',
    'buildAndLaunch + responsiveScreenshot: build done, not loaded',
    'buildAndLaunch + responsiveScreenshot: PASS=true\nother: HTTP 200',
    'buildAndLaunch + responsiveScreenshot: PASS=false | HTTP 200',
    '{"buildAndLaunch + responsiveScreenshot":{"httpStatus":200},"pass":false}',
    '{"buildAndLaunch + responsiveScreenshot":{"built":true,"unit":"运行正常"},"other":{"httpStatus":200}}',
    '{"buildAndLaunch":{"httpStatus":200}}',
  ]) assert.deepEqual(read(report).matches, [], report)
  const batch = read('COMBINED_PASS=true {"buildAndLaunch + responsiveScreenshot":{"httpStatus":200,"loop":false},"chartHover":{"pass":false,"points":18}}')
  assert.deepEqual(batch.matches, [1])
  assert.deepEqual(batch.affected, [2])
  const failed = read('{"buildAndLaunch + responsiveScreenshot":{"httpStatus":503},"chartHover":{"points":19}}')
  assert.deepEqual(failed.affected, [1])
  assert.deepEqual(failed.matches, [2])
})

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

test('具名测试必须有本项成功结果；跳过、失败、截断、混合写入不能通过', () => {
  const suite = { ...task, checks: ['test_one', 'test_two', 'test_three'].map((marker, i) => ({ ...check, id: i + 1, marker })) }
  function run(text, command = 'python -m unittest -v') {
    return receipt(suite, { name: 'pwsh', callId: 'suite', arguments: { command } },
      { content: [{ type: 'text', text }], value: { exitCode: 0 } }, [], process.cwd())
  }
  const output = "test_one (pkg.A.test_one) ... ok\ntest_two (pkg.B.test_two) ... FAIL\ntest_three (pkg.C.test_three) ... skipped 'offline'"
  assert.deepEqual(run(output).matches, [1])
  assert.deepEqual(run(output).affected, [2])
  assert.deepEqual(run('test_one (pkg.A.test_one) ...').matches, [])
  assert.deepEqual(run('test_one (pkg.A.test_one) ... ok\ntest_one (pkg.B.test_one) ... ERROR').matches, [])
  assert.deepEqual(run('tests/test.py::Class::test_two PASSED [50%]\ntests/test.py::test_three FAILED [100%]', 'python -m pytest -v').matches, [2])
  assert.equal(run(output, 'python manage.py test; node change.js').scope, 'product')
  assert.equal(run(output, 'python manage.py test > src/product.js').scope, 'product')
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

test('原始附件在没有额外图片元数据时仍可比较；不混用开场、拖动、静止和不同视口', () => {
  const ref = { attachmentId: 'image-01', width: 1920, height: 1080 }
  const entry = receipt({ ...task, visual: true }, { name: 'read_image', callId: 'a',
    arguments: { file_path: '过程文件/最终_1920_开场_02.png' } }, { content: [{ type: 'image', attachment: ref }] }, ['image'])
  assert.equal(entry.imageRef, ref)
  assert.equal(entry.scene, 'intro')
  const c = { proof: 'image', requirement: '首屏清楚展示读数和告警', test: '核对层次' }
  assert.match(conflict(entry, c), /画面状态/)
  const steady = imageDetails('初始-1920x1080.png', ref)
  assert.ok(!comparable(entry, steady))
  assert.ok(!comparable(steady, imageDetails('初始-1366x768.png', ref)))
  assert.equal(imageDetails('复验-拖动保持-1440x900.png').scene, 'drag')
  assert.equal(conflict(imageDetails('未命名.png'), c), '')
  assert.equal(conflict(entry, { ...c, scene: 'intro' }), '')
})

test('参考、原图编辑与重建按原题区分；素材、局部和诊断不抢占整幅首稿', () => {
  const design = request => plan(startTask(request, 0), { goal: '按参考图还原插画', visual: true,
    complex: true, limits: '本地', checks: [check] })
  assert.equal(design('直接在原图上增加雨点，不要重绘').creative, '原图编辑')
  assert.equal(design('参考图只借鉴色彩，自由创作插画').proactive, true)
  const fixed = design('按参考图配色重绘插画')
  assert.match(visualAdvice(fixed), /底板.*核查实现/)
  const current = { ...task, ...fixed, lastWrite: 1, serial: 1, inputImages: ['source'], evidence: [],
    artifacts: ['index.html'], fileVersions: { 'index.html': null } }
  function see(file, attachmentId = file) {
    const row = receipt(current, { name: 'read_image', callId: file, arguments: { file_path: file } },
      { content: [{ type: 'image', attachment: { attachmentId } }] }, ['image'])
    current.serial = row.n
    current.evidence.push(row)
    return row
  }
  see('screen.png')
  assert.equal(candidate(current), undefined)
  current.fileVersions['index.html'] = 'ready'
  current.lastWrite = current.serial
  for (const file of ['ref_1.png', 'mask.png', '局部放大.png', 'scene_diff.png']) see(file)
  see('first.png', 'source')
  assert.equal(candidate(current), undefined)
  const frame = see('default-1440x900.png')
  assert.equal(candidate(current).receipt, frame.n)
  const alias = see('reduced-1440x900.png', frame.imageRef.attachmentId)
  assert.match(conflict(alias, { proof: 'image', scene: 'reduced', requirement: '关闭动效' }), /画面状态不符/)
})

test('盲评按随机归属还原结论，普通 sufficient 不能代替 A/B 择优', () => {
  const pair = { currentLabel: 'B', against: 'v1', id: 1 }
  const decide = vote => preference(pair, { preference: vote, finding: '主角轮廓更清楚' }, 'v2')
  assert.equal(decide('A').verdict, 'worse')
  assert.equal(decide('B').verdict, 'better')
  for (const vote of ['mixed', 'equal', 'uncertain']) assert.equal(decide(vote).verdict, vote)
  assert.throws(() => decide('sufficient'), /有效/)
})

test('冷启动、稳定段 P95、实际渲染与显示分辨率分开解释，未知渲染器不能认证硬件性能', () => {
  const text = 'steadyFrameTimesMs=[20,37,53,93,109] canvas=[960,540] css=[1920,1080] dpr=1'
  const timing = timingReport(text)
  assert.deepEqual(timing.pixelScale, [0.5, 0.5])
  assert.equal(timing.steadyP95, 40)
  assert.equal(timing.firstFrameMs, undefined)
  assert.match(timingAdvice(timing), /降采样/)
  const entry = receipt({ ...task, checks: [{ ...check, id: 1, requirement: '真机性能' }] },
    { name: 'pwsh', callId: 'timing' }, { content: [{ type: 'text', text: 'chartHover: 16ms' }] }, [])
  assert.deepEqual(entry.matches, [])
})

test('有实测版本时分开报告写入、构建与产品变更；混合命令及改动文件优先保守失效', () => {
  const current = { ...task, artifacts: ['index.html'], fileVersions: { 'index.html': 'v1' },
    checks: [...task.checks, { ...check, id: 2, delivery: true, marker: 'deliveryEntry' }] }
  const run = (command, version = 'v1') => receipt(current, { name: 'pwsh', callId: 'a', arguments: { command } },
    { content: [{ type: 'text', text: 'deliveryEntry: opened' }], value: { exitCode: 0 } }, [], process.cwd(), { 'index.html': version })
  const report = "Set-Content -Encoding utf8 '过程文件/report.json' '{}'"
  assert.equal(run(report).scope, 'record')
  assert.equal(run(report + "; Set-Content 'index.html' 'new'").scope, 'product')
  assert.equal(run(report, 'v2').scope, 'product')
  const verify = `node '过程文件/verify.cjs' *> '过程文件/run.txt'; $code=$LASTEXITCODE; "EXIT=$code"; Get-Content '过程文件/run.txt' | Select-String 'PASS'`
  assert.deepEqual(run(verify).matches, [2])
  assert.deepEqual(run(verify).reports, ['过程文件/run.txt'])
  assert.equal(run(verify, 'v2').scope, 'product')
  const browser = 'node tools/browser_verify.mjs *> logs/browser.log; $code=$LASTEXITCODE; Get-Content logs/browser.log'
  assert.deepEqual(run(browser).matches, [2])
  assert.deepEqual(run(browser).reports, ['logs/browser.log'])
  assert.equal(run(browser, 'v2').scope, 'product')
  const record = `Copy-Item '过程文件/run.txt' '过程文件/final.txt' -Force; & $py -c @'
root=Path('过程文件')
sheet.save(root/'motion.png')
'@`
  assert.equal(run(record).scope, 'record')
  assert.equal(run(record + "; Set-Content 'index.html' 'new'").scope, 'product')
  assert.equal(run(record + '; node src/change.js').scope, 'product')
  assert.equal(run(record, 'v2').scope, 'product')
  const cleanup = "$p=(Resolve-Path '过程文件').Path; $f=Join-Path $p 'check.txt'; Remove-Item -LiteralPath $f"
  const profile = "$p=(Resolve-Path '过程文件').Path; $d=Join-Path $p '.browser-profile'; if($d.StartsWith($p)){ Remove-Item -LiteralPath $d -Recurse }"
  const sheet = "const d=path.resolve('过程文件'); image.toFile(path.join(d,'sheet.png')); fs.writeFileSync(path.join(d,'summary.txt'), data)"
  for (const command of [cleanup, profile, sheet]) {
    assert.equal(run(command).scope, 'record')
    assert.equal(run(command, 'v2').scope, 'product')
    assert.equal(run(command + '; node src/change.js').scope, 'product')
  }
  assert.equal(run("Remove-Item -LiteralPath $unknown -Recurse").scope, 'product')
  assert.equal(run("node 'src/change.js'").scope, 'product')
  const build = run('npm run build')
  assert.deepEqual(build.affected, [2])
  assert.equal(build.matches, undefined)
  assert.deepEqual(run('npm run build; node src/change.js').affected, [1, 2])
})
