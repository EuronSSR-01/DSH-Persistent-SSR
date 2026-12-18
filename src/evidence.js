import { timingReport } from './diagnostics.js'
import { conflict, imageDetails } from './scenes.js'
import { impact, reportPaths, shellImpact } from './changes.js'

export const mutations = new Set(['write', 'edit', 'apply_patch', 'notebook_edit'])
const internal = /^(?:persistent_|subagent(?:_|$)|.*_goal$|ralph$|run_code$|.*_plan$|send_message$|wait(?:_agent)?$|sleep$|ask_user|todo_write$|list_agents$|list_subagent_models$)/u

export function specific(text) {
  return text.length >= 2 && /\p{L}/u.test(text) &&
    !/^(?:ok|true|false|success|passed|pass|done|exit.?code|通过|正常|成功|完成|验证|测试)$/iu.test(text)
}

function labels(check) {
  return check.marker ? [check.marker] : [check.test, check.requirement].filter(specific)
}

const failed = /(?:\[(?:fail(?:ed)?|error)\]|\b(?:failed|fail|false)\b|未通过|失败)/iu
const empty = /^(?:(?:ok|true|false|success|passed?|pass|done|通过|正常|成功|完成)\s*)?[.!。！]*$/iu

function namedResults(row) {
  if (!row || typeof row !== 'object') return [{ line: String(row) }]
  const field = ['marker', 'test', 'name', 'id'].find(k => typeof row[k] === 'string')
  if (field) {
    const { [field]: name, ...details } = row
    return [{ name, line: name + ': ' + JSON.stringify(details) }]
  }
  const failed = row.pass === false || row.passed === false || row.ok === false || row.success === false ||
    ['failed', 'fail', 'error'].includes(row.status)
  return Object.entries(row).map(([name, value]) => ({
    name, failed, line: name + ': ' + (typeof value === 'string' ? value : JSON.stringify(value)),
  }))
}

// Keep the result of each named check together, even in a single-line batch.
// A neighbouring check's HTTP status or failure must not change this one.
function reportLines(text) {
  const json = text.trim().replace(/^(?:[\w.-]*results?|[\w.-]+=true)\s+(?=[\[{])/u, '')
  if (/^[\[{]/u.test(json)) {
    try {
      const report = JSON.parse(json)
      const rows = report.checks ?? report.results ?? report
      if (Array.isArray(rows)) return rows.flatMap(namedResults)
      if (rows && typeof rows === 'object') return namedResults(rows)
    } catch { /* Truncated tool output may still contain complete individual lines. */ }
  }
  return text.replace(/\r?\n[ \t]*(?=(?:http(?:status)?\s*[:=]?\s*\d{3}\b|file:\/\/))/gu, ' ')
    .split(/\r?\n/u).map(line => {
      // Verbose unittest/Django and pytest output binds a verdict to a named
      // case. A final "Ran N tests ... OK" never identifies any one case.
      const unit = /^\s*(\w+)\s+\([^)]+\)\s*\.\.\.\s*(.*)$/u.exec(line)
      const row = unit || /^\s*\S+::(\w+)(?:\[[^\]]+\])?\s+(passed|failed|error|skipped|xfailed|xpassed)\b/u.exec(line)
      if (!row) return { line }
      const verdict = row[2].trim()
      return { line, name: row[1], testPassed: unit ? verdict === 'ok' : verdict === 'passed',
        failed: /^(?:fail(?:ed)?|error|unexpected success)\b/u.test(verdict) }
    })
}

const httpStatus = /\bhttp(?:[_-]?status(?:code)?)?["']?\s*[:=]?\s*["']?(\d{3})\b/u
const launch = /(?:已|实际|成功)(?:打开|启动|运行|渲染|播放|解码)|(?:打开|启动|运行|加载|渲染|播放|解码)(?:成功|完成)|\b(?:opened|loaded|rendered|launched)\b|file:\/\//u

function testResult(line, key, delivery) {
  const pos = line.indexOf(key)
  if (pos < 0) return
  const bracketed = line[pos - 1] === '[' && line[pos + key.length] === ']'
  const before = line.slice(0, bracketed ? pos - 1 : pos)
  const tail = line.slice(pos + key.length + Number(bracketed))
  if (/[\w/\\.-]$/u.test(before) || /^(?:[\w/\\-]|\.[a-z0-9])/u.test(tail)) return
  const after = tail.replace(/^["']?\s*[:=：,\s-]*/u, '').trim()
  if (/\[(?:fail(?:ed)?|error)\]/iu.test(line) || failed.test(before.trimEnd().split(/\s+/u).at(-1) || '') ||
      /^(?:fail(?:ed)?\b|false\b|未通过|失败)/iu.test(after) ||
      /\b(?:pass|passed|success|ok)"?\s*[:=]\s*false\b|"status"\s*:\s*"(?:fail(?:ed)?|error)"/iu.test(line)) return 'fail'
  if (/^(?:"?(?:status|result)"?\s*:\s*")?(?:error|failed|fail|失败|未通过)\b/iu.test(after) ||
      /\b(?:exitcode|exit|fail|failed|failures)\s*[:=]\s*[1-9]\d*/iu.test(after)) return 'fail'
  if (empty.test(after) || /^(?:null|\{\}|\[\]|[)}\]"',\s]*)$/u.test(after) || /^(?:pass|passed|success|ok)\s*[:=]\s*true$/u.test(after) ||
      /^(?:\[(?:pass|ok)\]|(?:pass(?:ed)?|ok|成功|通过))\s*$/iu.test(after)) return
  if (/^\{?"(?:(?:pass|passed|success|ok)"\s*:\s*true|status"\s*:\s*"(?:passed?|pass|ok|success)")\s*\}$/iu.test(after)) return
  if (/(?:^|\s)(?:echo|write-output|printf|console\.log)\s*[( '"]*$/iu.test(before)) return
  if (delivery) {
    const status = Number(httpStatus.exec(after)?.[1])
    if (status >= 400 || /(?:loaded|opened|launched|rendered)"?\s*[:=]\s*false|(?:启动|打开|加载|运行)失败/u.test(after)) return 'fail'
    if (/\bnot (?:loaded|opened|launched|rendered)\b|未(?:实际|成功)?(?:打开|启动|运行|加载|渲染)/u.test(after)) return
    if (/build|构建|编译/u.test(line) && !(status >= 200 && status < 300) && !launch.test(after)) return
  }
  return 'match'
}

const needsHardware = /真实硬件|硬件加速|硬件.*帧率|真机性能/iu

function matchReport(task, result, exec, ok, file) {
  const { name } = exec
  const matches = [], failures = []
  if (['pwsh', 'bash'].includes(name) &&
      /^\s*(?:echo|printf|write-output)\s+(?:'[^']*'|"[^"$\x60]*")\s*;?\s*$/iu.test(exec.arguments?.command || '')) {
    return { matches, failures }
  }
  if (/^(?:read_image|read_audio|read_video|job_kill|job_list|ls|list|glob|grep|search|present)$/u.test(name)) {
    return { matches, failures }
  }
  if (name === 'read' && /(?:验收索引|证据索引)\.md$/iu.test(file || '')) return { matches, failures }
  if (name === 'read' && /\.(?:[cm]?[jt]sx?|py|sh|ps1|html?|vue|css|go|rs|java)$/iu.test(file || '')) return { matches, failures }
  const output = name === 'read' && Array.isArray(result.value?.lines)
    ? result.value.lines.map(line => line.text).join('\n')
    : (result.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
  const lines = reportLines(output.toLowerCase())
  const timing = task.animated || task.checks.some(c => needsHardware.test(c.requirement + c.test))
    ? timingReport(output) : null
  for (const c of task.checks) {
    if (c.proof !== 'tool') continue
    const names = labels(c).map(label => label.toLowerCase())
    // An unmarked "launch + screenshot" may be reported as two separate
    // measurements. Require both within this call, not just the first name.
    const parts = c.delivery && !c.marker ? c.test.toLowerCase().split(/\s+\+\s+/u) : []
    const combined = parts.length > 1 && parts.every(specific)
    const keys = combined ? [...names, ...parts] : names
    const measured = new Set()
    let found = false, bad = false
    for (const { name, line, failed, testPassed } of lines) {
      const heading = combined && line.includes(names[0])
      for (const key of heading ? names : keys) {
        if (name !== undefined && name !== key) continue
        if (!failed && testPassed !== undefined && (!testPassed || c.delivery || c.comparison)) continue
        const verdict = failed ? 'fail' : testPassed ? 'match' : testResult(line, key, c.delivery)
        if (verdict === 'fail') bad = true
        if (verdict === 'match') {
          if (names.includes(key)) found = true
          else measured.add(key)
        }
      }
    }
    if (combined && parts.every(part => measured.has(part))) found = true
    if (found && timing?.renderer !== 'hardware' && needsHardware.test(c.requirement + c.test)) bad = true
    if (bad || (!ok && found)) failures.push(c.id)
    else if (found) matches.push(c.id)
  }
  return { matches, failures, timing }
}

function hasArtifact(result, name) {
  if (result.content?.some(b => ['image', 'audio', 'video'].includes(b.type))) return true
  if (!['pwsh', 'bash'].includes(name)) return false
  const output = (result.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
  return /\.(?:mp4|mov|webm|gif|wav|mp3|ogg|flac|png|jpe?g|webp)\b/iu.test(output) &&
    /(?:duration|时长|width|宽度|frames|帧数)["\s:=：]+[1-9]\d*|\b[1-9]\d{1,4}\s*[×x]\s*[1-9]\d{1,4}\b/iu.test(output)
}

// Keep only references and matched IDs, never shell input or full report output.
export function receipt(task, exec, result, modalities, cwd, observed) {
  if (!exec.callId || internal.test(exec.name)) return
  const value = result.value
  const exit = value?.exitCode ?? value?.exit_code ?? value?.code
  const ok = !result.isError && !(typeof exit === 'number' && exit !== 0) &&
    value?.exitCode !== null && !['background', 'promoted'].includes(value?.kind) && value?.status !== 'running' &&
    value?.success !== false && value?.ok !== false && !value?.timedOut && !value?.aborted
  const media = [...new Set((result.content || []).map(b => b.type)
    .filter(type => ['image', 'audio', 'video'].includes(type) && modalities.includes(type)))]
  const file = exec.arguments?.file_path
  const native = mutations.has(exec.name)
  const shell = shellImpact(task, exec, cwd, observed)
  const write = native || !!shell
  const entry = { n: task.serial + 1, call: exec.callId, tool: exec.name, ok, media, write }
  if (typeof file === 'string') entry.file = file
  if (ok && ['pwsh', 'bash'].includes(exec.name)) {
    const output = (result.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
    const reports = reportPaths(exec, cwd, output)
    if (reports.length) entry.reports = reports
  }
  if (media.includes('image')) {
    const ref = result.content.find(b => b.type === 'image')?.attachment
    Object.assign(entry, imageDetails(file, value?.image, ref, task))
    if (ref?.attachmentId && task.visual) entry.imageRef = ref
  }
  if (write) {
    if (ok || value?.operations?.some(op => op.changes?.length) || (shell && (observed || typeof exit === 'number'))) {
      const changes = native ? impact(task, exec, value, cwd) : shell
      Object.assign(entry, changes)
    }
  } else {
    const { matches, failures, timing } = matchReport(task, result, exec, ok, file)
    if (timing && ok) entry.timing = timing
    if (ok && hasArtifact(result, exec.name)) entry.artifact = true
    if (ok) entry.matches = matches
    if (failures.length) entry.affected = failures
  }
  return entry
}

export function pending(check) {
  const { evidence, finding, observed, gap, version, ...criterion } = check
  return { ...criterion, status: 'pending' }
}

// Keep the recent window plus the actual proof and latest useful observation
// per criterion. A long run of unrelated commands must not evict a result.
function trimEvidence(task) {
  const rows = task.evidence
  if (rows.length <= 48) return rows
  const keep = new Set(task.draft?.checks.map(c => c.evidence?.n))
  for (const check of task.checks) {
    keep.add(check.evidence?.n)
    const cutoff = since(task, check, false)
    keep.add(cutoff)
    if (check.proof !== 'reason') {
      const latest = rows.findLast(e => e.n > cutoff && e.ok && !e.write && supports(e, check))
      if (latest) keep.add(latest.n)
    }
  }
  const latestReport = rows.findLast(e => e.reports?.length && e.n >= task.lastWrite)
  if (latestReport) keep.add(latestReport.n)
  const failure = rows.findLast(e => !e.ok && !e.write && e.n > (task.validationGap ?? task.lastWrite))
  if (failure) keep.add(failure.n)
  return rows.filter((e, index) => index >= rows.length - 48 || keep.has(e.n))
}

export function recordReceipt(task, entry) {
  const evidence = entry.replaced ? task.evidence.filter(e => !entry.replaced.includes(e.n)) : [...task.evidence]
  evidence.push(entry)
  const product = entry.write && (entry.scope === 'product' || (!entry.scope && entry.ok))
  const affected = entry.affected ?? (product ? task.checks.map(c => c.id) : [])
  const next = { ...task, evidence, serial: entry.n }
  if (product) {
    next.lastWrite = entry.n
    if (task.draft) next.draft = { version: task.draft.version, checks: task.draft.checks }
    if (task.phase === 'handoff') next.phase = 'work'
  }
  if (affected.length) {
    next.invalidated = task.invalidated ? { ...task.invalidated }
      : Object.fromEntries(task.checks.map(c => [c.id, task.lastWrite]))
    for (const id of affected) next.invalidated[id] = entry.n
    next.checks = task.checks.map(c => affected.includes(c.id) ? pending(c) : c)
    if (next.draft) {
      const checks = next.draft.checks.filter(c => !affected.includes(c.id))
      next.draft = checks.length ? { version: next.draft.version, checks } : null
    }
  }
  next.evidence = trimEvidence(next)
  return next
}

export function supports(entry, check) {
  return check.proof === 'tool' ? entry.matches?.includes(check.id) === true : entry.media.includes(check.proof) && !conflict(entry, check)
}

export function since(task, check, changed) {
  const cutoff = task.invalidated ? (task.invalidated[check.id] || 0) : task.lastWrite
  // An explicit new version without observed product changes may be external.
  return changed && task.lastWrite <= task.checkedAt ? Math.max(cutoff, task.checkedAt) : cutoff
}

export function eligible(task, check, changed) {
  if (check.proof === 'reason') return []
  const after = since(task, check, changed)
  return task.evidence.filter(e => e.ok && !e.write && e.n > after && supports(e, check))
}
