import path from 'node:path'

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

// JSON reports often place the test name, outcome and details on different lines.
function reportLines(text) {
  if (/^\s*[\[{]/u.test(text)) {
    try {
      const report = JSON.parse(text)
      const rows = Array.isArray(report) ? report : report.checks ?? report.results
      if (Array.isArray(rows)) return rows.map(row => JSON.stringify(row))
    } catch { /* Truncated tool output may still contain complete individual lines. */ }
  }
  return text.split(/\r?\n/u)
}

function testResult(line, key) {
  const pos = line.indexOf(key)
  if (pos < 0) return
  const before = line.slice(0, pos)
  const tail = line.slice(pos + key.length)
  if (/[\w/\\.-]$/u.test(before) || /^(?:[\w/\\-]|\.[a-z0-9])/u.test(tail)) return
  const after = tail.replace(/^["']?\s*[:=：,\s-]*/u, '').trim()
  if (/\[(?:fail(?:ed)?|error)\]/iu.test(line) || failed.test(before.trimEnd().split(/\s+/u).at(-1) || '') ||
      /^(?:fail(?:ed)?\b|false\b|未通过|失败)/iu.test(after) ||
      /"(?:pass|passed|success|ok)"\s*:\s*false|"status"\s*:\s*"(?:fail(?:ed)?|error)"/iu.test(line)) return 'fail'
  if (/^(?:"?(?:status|result)"?\s*:\s*")?(?:error|failed|fail|失败|未通过)\b/iu.test(after) ||
      /\b(?:exitcode|exit)\s*[:=]\s*[1-9]\d*/iu.test(after)) return 'fail'
  if (empty.test(after) || /^[)}\]"',\s]*$/u.test(after) ||
      /^(?:\[(?:pass|ok)\]|(?:pass(?:ed)?|ok|成功|通过))\s*$/iu.test(after)) return
  if (/^"(?:(?:pass|passed|success|ok)"\s*:\s*true|status"\s*:\s*"(?:passed?|pass|ok|success)")\s*\}$/iu.test(after)) return
  if (/(?:^|\s)(?:echo|write-output|printf|console\.log)\s*[( '"]*$/iu.test(before)) return
  return 'match'
}

function matchReport(task, result, name, ok, file) {
  const matches = [], failures = []
  if (/^(?:read_image|read_audio|read_video|job_kill|job_list|ls|list|glob|grep|search|present)$/u.test(name)) {
    return { matches, failures }
  }
  if (name === 'read' && /\.(?:[cm]?[jt]sx?|py|sh|ps1|html?|vue|css|go|rs|java)$/iu.test(file || '')) return { matches, failures }
  const output = name === 'read' && Array.isArray(result.value?.lines)
    ? result.value.lines.map(line => line.text).join('\n')
    : (result.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
  const lines = reportLines(output.toLowerCase())
  for (const c of task.checks) {
    if (c.proof !== 'tool') continue
    const names = labels(c).map(label => label.toLowerCase())
    let found = false, bad = false
    for (const line of lines) {
      for (const key of names) {
        const verdict = testResult(line, key)
        if (verdict === 'fail') bad = true
        if (verdict === 'match' && !(c.delivery && /(?:build|构建|编译)/iu.test(line) &&
            !/(?:打开|启动|运行|响应|渲染|loaded|http\s*200|file:\/\/|播放|解码)/iu.test(line))) found = true
      }
    }
    if (bad || (!ok && found)) failures.push(c.id)
    else if (found) matches.push(c.id)
  }
  return { matches, failures }
}

function relative(cwd, file) {
  if (!file) return ''
  const value = cwd ? path.relative(cwd, path.resolve(cwd, file)) : path.normalize(file)
  return (process.platform === 'win32' ? value.toLowerCase() : value).replaceAll('\\', '/')
}

// Multiple changes in one patch contribute the union of their affected checks.
// Unmapped product edits remain conservative; paths are positive dependencies.
function impact(task, exec, value, cwd) {
  const changes = value?.operations?.flatMap(op => op.changes || []) ?? [value]
  const affected = new Set()
  let scope = 'record'
  const all = task.checks.map(c => c.id)
  const unknown = { scope: 'product', affected: all }
  if (!changes.length) return unknown
  for (const change of changes) {
    const file = relative(cwd, change?.path || exec.arguments?.file_path)
    if (!file || file.startsWith('../')) return unknown
    const linked = task.checks.filter(c => c.paths?.some(p => {
      const base = relative(cwd, p)
      return base && (file === base || file.startsWith(base + '/'))
    }))
    const product = task.artifacts?.some(p => relative(cwd, p) === file)
    const processFile = /(?:^|\/)(?:过程文件|验证记录|test-results|playwright-report|screenshots|evidence|diagnostics)(?:\/|$)/iu.test(file)
    const script = /(?:^|\/)(?:tests?|__tests__|specs?|验证)\/|(?:^|[./_-])(?:test|spec|probe|verify|check)(?:[._-]|$)/iu.test(file)
    if (!product && processFile && /\.(?:png|webp|jpe?g|mp4|webm|gif|log|txt|json|csv)$/iu.test(file) && !linked.length) {
      for (const c of task.checks) {
        if (c.evidence?.file && relative(cwd, c.evidence.file) === file) affected.add(c.id)
      }
      continue
    }
    if (!product && (processFile || (script && !/(?:^|\/)(?:src|app|lib|public)\//iu.test(file))) && /\.(?:[cm]?[jt]sx?|py|sh|ps1)$/iu.test(file)) {
      if (scope === 'record') scope = 'test'
      const source = [change?.before, change?.after, exec.arguments?.content].join('\n').toLowerCase()
      const known = task.checks.filter(c => c.proof === 'tool' &&
        (linked.includes(c) || labels(c).some(label => source.includes(label.toLowerCase()))))
      const isNew = change?.before === null || change?.operation === 'create'
      const impacted = known.length || isNew ? known : task.checks.filter(c => c.proof === 'tool')
      for (const c of impacted) affected.add(c.id)
      for (const c of linked) affected.add(c.id)
      continue
    }
    scope = 'product'
    if (!product && /(?:^|\/)(?:readme(?:\.\w+)?|(?:启动|launch|start)[^/]*\.(?:cmd|bat|sh|ps1))$/iu.test(file) &&
        task.checks.some(c => c.delivery)) {
      for (const c of task.checks) if (c.delivery || linked.includes(c)) affected.add(c.id)
      continue
    }
    if (!linked.length || /(?:^|\/)(?:package(?:-lock)?\.json|[^/]+\.config\.\w+|[^/]+\.lock)$/iu.test(file)) return unknown
    for (const c of task.checks) if (!c.paths?.length || c.delivery || linked.includes(c)) affected.add(c.id)
  }
  return { scope, affected: [...affected] }
}

// DSH does not expose a shell write set. Treat a modifying command or an
// unclassified script as a product edit rather than reusing unrelated old proof.
function shellEdit(exec) {
  if (!['pwsh', 'bash'].includes(exec.name)) return false
  const command = exec.arguments?.command?.trim()
  if (!command) return false
  if (/\b(?:set-content|add-content|out-file|copy-item|move-item|remove-item|new-item|writefile(?:sync)?|write_text|write_bytes|unlink|mkdir|touch|rm|mv|cp|tee|sed\s+-i)\b|(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:install|ci|add|(?:run )?build)\b/iu.test(command)) return true
  if (/^(?:node|python[\d.]*|pwsh|bash|sh|ruby|perl)(?:\.exe)?\s/iu.test(command)) {
    return !/(?:^|[./\\_-])(?:test|spec|probe|verify|check|validate|smoke)(?:[._/\\-]|\s|$)|--(?:test|version|check)\b/iu.test(command)
  }
  return /(?:^|\s)>{1,2}\s*["']?[^|;&\r\n]+\.(?:[cm]?[jt]sx?|css|html?|py|json|vue|rs|go|java)\b/iu.test(command)
}

function hasArtifact(result, name) {
  if (result.content?.some(b => ['image', 'audio', 'video'].includes(b.type))) return true
  if (!['pwsh', 'bash'].includes(name)) return false
  const output = (result.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n')
  return /\.(?:mp4|mov|webm|gif|wav|mp3|ogg|flac|png|jpe?g|webp)\b/iu.test(output) &&
    /(?:duration|时长|width|宽度|frames|帧数)["\s:=：]+[1-9]\d*|\b[1-9]\d{1,4}\s*[×x]\s*[1-9]\d{1,4}\b/iu.test(output)
}

// Keep only references and matched IDs, never shell input or full report output.
export function receipt(task, exec, result, modalities, cwd) {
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
  const write = native || shellEdit(exec)
  const entry = { n: task.serial + 1, call: exec.callId, tool: exec.name, ok, media, write }
  if (typeof file === 'string') entry.file = file
  if (media.includes('image') && value?.image?.width && value.image.height) {
    entry.dimensions = value.image.width + '×' + value.image.height
  }
  if (write) {
    if (ok || value?.operations?.some(op => op.changes?.length)) {
      const changes = native ? impact(task, exec, value, cwd) : { scope: 'product', affected: task.checks.map(c => c.id) }
      Object.assign(entry, changes)
    }
  } else {
    const { matches, failures } = matchReport(task, result, exec.name, ok, file)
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

export function recordReceipt(task, entry) {
  const evidence = [...task.evidence.slice(-47), entry]
  const product = entry.write && (entry.scope === 'product' || (!entry.scope && entry.ok))
  const affected = entry.affected ?? (product ? task.checks.map(c => c.id) : [])
  const next = { ...task, evidence, serial: entry.n }
  if (product) next.lastWrite = entry.n
  if (affected.length) {
    next.invalidated = task.invalidated ? { ...task.invalidated }
      : Object.fromEntries(task.checks.map(c => [c.id, task.lastWrite]))
    for (const id of affected) next.invalidated[id] = entry.n
    next.checks = task.checks.map(c => affected.includes(c.id) ? pending(c) : c)
    if (task.draft) {
      next.draft = { ...task.draft, checks: task.draft.checks.filter(c => !affected.includes(c.id)) }
    }
  }
  return next
}

export function supports(entry, check) {
  return check.proof === 'tool' ? entry.matches?.includes(check.id) === true : entry.media.includes(check.proof)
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
