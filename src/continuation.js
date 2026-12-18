import { pending } from './evidence.js'
import { active, resumable } from './session.js'

// Use the same decision at inbox insertion (before cancellation) and pre-step.
// Only a standalone question or provenance note is a side message. A question
// mark alone says nothing about whether the user is changing the brief.
export function sideMessage(task, input) {
  if (!active(task)) return false
  const text = input.replace(/\[image\]/gu, '').trim().replace(/[？?！!。.\s]+$/u, '')
  if (!text || /[\n。；;?!？！]|(?:先别|不要|禁止|暂停|停止|取消|改成|换成|顺便|另外|修复|重做|新任务)/u.test(text)) return false
  if (/^(?:补充(?:说明|信息)?[：:，,]?\s*)?(?:这|那)(?:个|张|份)?(?:文件|截图|图|报告|日志)是(?:之前|上次|旧版|原来)的(?:版本|记录|截图)?$/u.test(text)) return 'context'
  const query = text.replace(/^(?:(?:请问|问一下|我想问一下|你看一下|你看看|你|现在|目前|当前)[，,\s]*)+/u, '').replace(/[呀啊呢]$/u, '')
  if (/^(?:任务|进度|进展|执行|测试|验证|做[得的]?|跑[得的]?)?(?:进度|进展如何|怎么样了?|如何了?|到哪(?:里|一步)?了?|完成了吗|还要多久|还在(?:跑|执行|运行|做)吗)$/u.test(query) ||
      /^(?:status|progress|how(?:'s| is) it going)$/iu.test(query)) return 'question'
  const issue = /红[叉×✗❌]+|报错|错误|失败|异常|卡住|后台任务/u
  if (issue.test(query) && /(?:怎么回事|什么(?:意思|情况|原因)|有影响吗|正常吗|(?:失败|卡住)了吗|^为什么.+(?:了|失败|报错))$/u.test(query) &&
      !/改|删|加|换|重跑|再跑|处理|解决|调整|关闭|继续|启动|禁止|别|不许|只做|只读|不用|不准|不得/u.test(query)) return 'question'
  return false
}

// Only direct user messages may request a continuation. A new brief that
// happens to contain “继续” must not revive a different task.
export function continuation(task, input) {
  if (!task) return ''
  const text = input.trim().replace(/[。.!！\s]+$/u, '')
  if (/^(?:请|现在)?(?:换个任务|换一个任务|新任务|另一个任务|开始新任务|new task)/iu.test(text)) return 'new'
  const variant = /^(?:请|再)?(?:重做一版|重新做一版|另做一版|再做一版|再来一版)(?:吧)?(?:[，,：:\s]+(.+))?$/su.exec(text)
  if (variant) return variant[1] ? 'revise' : 'variant'
  if (/^(?:请|现在)?(?:继续|接着)(?:优化|修改|调整|修复|完善|改进|补充)/u.test(text)) return 'revise'
  const match = /^(?:请|现在|好[，, ]*)*(?:继续(?:上次的?任务|刚才的?任务|执行|完成|工作|做|上一轮)?|接着做|恢复(?:上次的?)?任务|resume|continue)吧?(?:[，,、；;：:\s]+(.*))?$/isu.exec(text)
  if (!match || (task.end && !resumable(task))) return ''
  return match[1]?.trim() ? 'revise' : 'resume'
}

export function reopened(task, minutes, projectRule) {
  const assignments = task.assignments?.map(job => job.state === 'running' ? { ...job, state: 'cancelled' } : job)
  return {
    end: '', closed: false, running: 0, reason: '', nudges: 0,
    phase: !task.checks.length ? 'plan' : task.review?.review.verdict === 'experiment' ? 'compare' :
      ['challenge', 'compare', 'explore', 'handoff'].includes(task.phase) ? task.phase : 'work',
    deadline: minutes ? Date.now() + minutes * 60000 : 0,
    ...(assignments ? { assignments } : {}),
    ...(projectRule ? { restriction: projectRule, allowDelegation: false } : {}),
  }
}

export function nextVersion(task) {
  if (!task.version) return 'v1'
  const n = /^v(\d+)$/u.exec(task.version)
  return n ? 'v' + (Number(n[1]) + 1) : task.version.replace(/\.r\d+$/u, '') + '.r' + (task.attempts.length + 1)
}

export function newCandidate(task, input) {
  return {
    revision: task.revision + 1, request: task.request + '\n最新修正：' + input,
    phase: 'work', version: nextVersion(task), checks: task.checks.map(pending),
    invalidated: Object.fromEntries(task.checks.map(c => [c.id, task.serial])),
    draft: null, inspected: false, checkedAt: task.serial, regression: null, review: null, selfReview: '',
    next: '另做一版，沿用原要求和授权，保留原作，换一种有实质区别的方向；同条件实测对比后择优。',
  }
}

export function resumeMessage(task) {
  const saved = task.draft?.checks.filter(c => c.status === 'pass').map(c => c.id) || []
  const gaps = task.checks.filter(c => c.status !== 'pass' && !saved.includes(c.id)).map(c => c.id + '. ' + c.requirement)
  const last = task.attempts.at(-1)
  return [
    '恢复原任务，先核对现场和已执行的操作。不得重做已完成的委派、重复产生外部副作用或重跑无关验证。',
    task.goal || task.request, task.limits,
    '优先读取当前版本已有的测试报告和成品截图。旧编号失效只补对应结果，不重做作品。',
    saved.length && '已暂存，无需重交：' + saved.join('、'),
    task.checks.length && '标准已保留，不要重新立项。待核对：' + (gaps.join('；') || '最终交付条件'),
    task.best && '最佳候选：' + task.best.version, last?.learning, task.review?.review.finding,
    task.next, '如在宿主外改动了未跟踪文件，先确认影响；必要时用 persistent_status 查看原标准、证据和已回收意见。',
  ].filter(Boolean).join('\n')
}
