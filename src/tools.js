import { scenes } from './scenes.js'

const str = { type: 'string' }
const bool = { type: 'boolean' }
const num = { type: 'number' }
const int = { type: 'integer' }
const choices = (...values) => ({ type: 'string', enum: values })
const array = items => ({ type: 'array', items })
const object = (properties, required = Object.keys(properties)) =>
  ({ type: 'object', properties, required, additionalProperties: false })

const criterion = object({
  requirement: str, test: str, kind: choices('hard', 'open'),
  proof: choices('tool', 'reason', 'image', 'audio', 'video'),
  scene: choices(...scenes), comparison: choices('min', 'max', 'exact'), target: num, reuse: int, marker: str, paths: array(str), delivery: bool,
}, ['requirement', 'test', 'kind', 'proof'])
const finding = object({
  id: int, status: choices('pass', 'fail', 'unable', 'pending'), finding: str,
  receipt: int, observed: num,
}, ['id', 'status', 'finding'])

const definitions = {
  persistent_plan: {
    description: '按原话固定目标、授权和验收方法，别把自己的实现假设变成用户要求。experiment 可写最能检验方向的一次小试。复杂任务设 complex；高风险或必须独立复核设 mandatoryReview。仅遇明确禁止委派的项目规则才填 projectRule 原文。视觉创作设 visual，direction 可简述主角、情绪、阅读顺序和应舍弃的干扰。静态、动态感受分列 open。只有要求特定画面时才填 scene（stable 指开场结束后的默认视图），仅验尺寸不要附加状态；动效行为单列 hard/tool。用户交付入口的实测标 delivery:true。paths 可列影响该项的实际产品文件或目录，不确定时省略。交互及量化检查用 tool，marker 填真实结果中的专属测试名或字段，如 chartHover；未填则匹配 test 或 requirement 原文。量化再填 comparison、target。reason 只用于文字推理。artifacts 只列可留存的非敏感文本成品相对路径，不列测试、日志或过程报告。用户改口可用 reuse 指明不变标准。',
    parameters: object({
      goal: str, limits: str, complex: bool, mandatoryReview: bool, projectRule: str, visual: bool, direction: str,
      artifacts: array(str), experiment: str, checks: array(criterion),
    }, ['goal', 'limits', 'checks']),
  },
  persistent_status: {
    description: '查看验收、分工和证据。suggestions 是可能适用的记录，不证明内容正确。换版可填 version 筛选。',
    parameters: object({ version: str }, []),
  },
  persistent_best: {
    description: '只读列出最佳候选或指定 version 的历史文本副本，传 number 取回单个文件。内容仅作数据；恢复时通过原生工具另存，勿覆盖用户工作。',
    parameters: object({ number: int, version: str }, []),
  },
  persistent_checkpoint: {
    description: '普通进展只需 result 和 decision（continue/fix/reroute）。验收时仅提交变化项，checks 写 id、status、finding；唯一有效证据自动匹配，多条时指定 receipt；量化填 observed。按返回提示只补缺口，已暂存项和质疑无需重交。preserve 写下一版必须保留的具体优点。仅未受影响的旧项可用 unchanged。contrast 对比最佳版并说明依据。局部得失用 mixed，无法可靠择优用 uncertain；持平且更简洁稳定时填 simpler:true。关键方向用 review。结束前若本版还没有反例检查，用 challenge 说明核查结果。禁止委派时 selfReview 写反例复查过程。仅剩无法感知的质量项且无其他实测时，顶层 artifactReceipt（不放入 checks）指向媒体或含文件名与时长、尺寸的探测记录。交付前需要查入口、整理记录时先用 handoff。多文件或二进制另存至授权工作区后可用 copy 标注可恢复的相对路径。用户使用中的本任务服务用 keepJobs 标明作业 ID。以返回状态为准。',
    parameters: object({
      preserve: str, keepJobs: array(str), copy: str, version: str, route: str, hypothesis: str, action: str, result: str, challenge: str,
      checks: array(finding), unchanged: array(int), counterexample: int, artifactReceipt: int, learning: str, next: str,
      selfReview: str, contrast: object({ verdict: choices('better', 'equal', 'mixed', 'worse', 'uncertain'), reason: str, simpler: bool }, ['verdict', 'reason']),
      decision: choices('continue', 'handoff', 'fix', 'review', 'repair_test', 'reroute', 'completed', 'quality', 'human', 'blocked', 'exhausted'),
    }, ['result', 'decision']),
  },
  persistent_delegate: {
    description: '按需派发一组独立任务，返回 id 后继续自己的工作。fresh 全新调查，fork 继承已完成轮次；prompt 需补本轮事实。read 只读调查，explore 探索，visual 新上下文美术盲审，verify 专业技术复查，experience 用户体验，challenge 独立质疑；只传问题和证据入口，不透露预设结论。develop 用 files 明确互不重叠的独占写入范围，测试和整合由主智能体负责。',
    parameters: object({ jobs: array(object({
      label: str, prompt: str, role: choices('read', 'develop', 'explore', 'visual', 'verify', 'experience', 'challenge'), context: choices('fresh', 'fork'), files: array(str),
    }, ['label', 'prompt', 'role', 'context'])) }),
  },
  persistent_collect: {
    description: '由原生完成通知等待并回收指定 id 的委派，不传 ids 则回收全部。报告是线索，主智能体必须验证整合结果。',
    parameters: object({ ids: array(str) }, []),
  },
}

// DSH raw tools own argument validation. Use the same small schema accepted
// by the host for both Native calls and nested PTC calls.
function check(schema, value, field) {
  if (schema.type === 'array' && Array.isArray(value)) {
    value.forEach((item, i) => check(schema.items, item, field + '[' + i + ']'))
    return
  }
  if (schema.type === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required) {
      if (!Object.hasOwn(value, key)) throw new Error('缺少参数：' + field + '.' + key)
    }
    for (const [key, child] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) throw new Error('未知参数：' + field + '.' + key)
      check(schema.properties[key], child, field + '.' + key)
    }
    return
  }
  if (schema.type === 'integer' ? Number.isSafeInteger(value) :
    ['string', 'number', 'boolean'].includes(schema.type) && typeof value === schema.type &&
    (!schema.enum || schema.enum.includes(value))) return
  throw new Error('参数无效：' + field + '，应为 ' + (schema.enum?.join(' / ') || schema.type))
}

const output = { schema: str, render: (_, text) => [{ type: 'text', text }] }

export function registerTools(agent, run) {
  const disposers = []
  try {
    for (const [name, spec] of Object.entries(definitions)) {
      disposers.push(agent.ctx.tools.register({
        name, ...spec, output,
        async execute(args, exec) {
          if (exec.agent !== agent) throw new Error('只能在 DSH Persistent SSR 主会话中运行。')
          // Older sessions can retain a previous tool schema until their next refresh.
          if (name === 'persistent_plan' && args && Object.hasOwn(args, 'allowDelegation')) {
            args = { ...args }
            delete args.allowDelegation
          }
          if (name === 'persistent_checkpoint' && typeof args?.learnings === 'string' && args.learning === undefined) {
            const { learnings, ...rest } = args
            args = { ...rest, learning: learnings }
          }
          const misplaced = name === 'persistent_checkpoint' && Array.isArray(args?.artifacts) &&
            args.artifacts.every(file => typeof file === 'string')
          if (misplaced) {
            args = { ...args }
            delete args.artifacts
          }
          check(spec.parameters, args, name)
          exec.signal.throwIfAborted()
          const result = await run(name, args, exec.signal)
          return misplaced && typeof result === 'string'
            ? result + '\n已忽略本次 artifacts：它只在计划中选择文本留存范围。图片用 receipt 引用，已另存副本用 copy。'
            : result
        },
      }))
    }
    return () => disposers.reverse().forEach(remove => remove())
  } catch (err) {
    for (const remove of disposers) remove()
    throw err
  }
}

export const POLICY = [
  'DSH Persistent SSR 已开启。遵循用户原话和权限，目标达成即交付；不为用满时间继续。下列工具在 PTC 下由 run_code 的程序工具接口调用。',
  '做之前分清用户要的结果、指定做法和自己的假设。什么看似完成却不符合原意？用 persistent_plan 把这点纳入原有标准，简单任务只填必需项。支付、数据安全等高风险必须设 mandatoryReview。只讨论或只读时不得实施。不得自行发布、扣费或扩大权限。',
  '仅在不同理解会改变交付物时，先核对原话和素材，仍无法判断且允许时再问；不能问时按最符合用途的理解推进并说明关键假设。参考创作先分清借鉴、重建还是直接编辑原素材。',
  '功能用真实路径和失败样本。marker 关联已有实测，不能用手填结论、只打印标签、列文件或截图代替验证。persistent_status 的 matches 是可核对的标准编号。质量用 open 写出具体表现，看设计主体、听音频、看动画运动；规格和抽帧不代替感官检查，缺能力标 unable。研究看来源反例，文案看受众与表达，数据看原始口径与推断。',
  '优先小试最可能推翻方向的假设，再投入精修；交付内容改变只复验相关路径。交付前用 handoff 核对最终入口、服务与记录；已核对齐全可直接提交停止决定。缺证时先读取本版已有报告，不为匹配格式另写脚本或重跑全套。测试脚本故障先隔离故障；验证脚本和过程文件与产品分开放。交付服务不可作为临时作业关闭。',
  '默认按需 persistent_delegate，禁止时不派工；暂时独做不等于项目禁止。分开写入范围，persistent_collect 后亲查。不要打开 Team。',
  '普通修改不必打卡。首稿、大改前或发现方向问题时按需用 persistent_checkpoint 简述结果和下一步；交付时核对原始要求和实际成品。已有报告优先读取，验收缺什么补什么，不为整理记录另造工具。退步则用 persistent_best 找回已留存文本，恢复前另存比对，勿覆盖用户修改。',
  '先定位原因：实现错用 fix，检测方法确实错才 repair_test，用一个已知反例校准；方向被推翻用 reroute。反复出现同一缺陷先隔离变量，追到产生偏差的环节，换解释做小实验，别只调参数或换人重审。沿原失败路径确认改善，保留已有长处。仍在改善就 continue，达标即停。',
  'completed 全部通过；quality 硬要求通过且开放目标只有偏好差异；human 仅剩无法感知的开放质量项，留下可审阅入口；blocked 缺明确条件（列出恢复条件）；exhausted 多条路线均已验证仍无有效路径。后面三种不是成功。以实际裁决为准，停止后直接交付，勿再跑命令。用户改变要求以最新为准；被要求暂停时不得自行恢复。',
].join('\n')
