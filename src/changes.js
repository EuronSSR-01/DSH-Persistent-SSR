import path from 'node:path'

function relative(cwd, file) {
  if (!file) return ''
  const value = cwd ? path.relative(cwd, path.resolve(cwd, file)) : path.normalize(file)
  return (process.platform === 'win32' ? value.toLowerCase() : value).replaceAll('\\', '/')
}

// Multiple changes in one patch contribute the union of their affected checks.
// Unmapped product edits remain conservative; paths are positive dependencies.
export function impact(task, exec, value, cwd) {
  const changes = value?.operations?.flatMap(op => op.changes || []) ?? [value]
  const affected = new Set()
  let scope = 'record'
  const all = task.checks.map(c => c.id)
  const unknown = { scope: 'product', affected: all }
  if (!changes.length) return unknown
  for (const change of changes) {
    const file = relative(cwd, change?.path || exec.arguments?.file_path)
    if (!local(file)) return unknown
    const linked = task.checks.filter(c => c.paths?.some(p => {
      const base = relative(cwd, p)
      return base && (file === base || file.startsWith(base + '/'))
    }))
    const product = task.artifacts?.some(p => relative(cwd, p) === file)
    const processFile = processDir.test(file)
    const script = /(?:^|\/)(?:tests?|__tests__|specs?|验证)\/|(?:^|[./_-])(?:test|spec|probe|verify|check)(?:[._-]|$)/iu.test(file)
    if (recordFile(task, file, cwd)) {
      for (const c of task.checks) {
        const evidence = [c.evidence, task.draft?.checks.find(d => d.id === c.id)?.evidence]
        if (evidence.some(e => e?.file && relative(cwd, e.file) === file)) affected.add(c.id)
      }
      continue
    }
    if (!product && (processFile || (script && !/(?:^|\/)(?:src|app|lib|public)\//iu.test(file))) && /\.(?:[cm]?[jt]sx?|py|sh|ps1)$/iu.test(file)) {
      if (scope === 'record') scope = 'test'
      const source = [change?.before, change?.after, exec.arguments?.content].join('\n').toLowerCase()
      const known = task.checks.filter(c => c.proof === 'tool' &&
        (linked.includes(c) || [c.marker || c.test, c.marker || c.requirement].some(label => source.includes(label.toLowerCase()))))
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

const processDir = /(?:^|\/)(?:过程文件|验证记录|test-results|playwright-report|screenshots|evidence|diagnostics)(?:\/|$)/iu
const recordType = /\.(?:png|webp|jpe?g|mp4|webm|gif|log|txt|json|csv|md)$/iu

function local(file) {
  return file && !path.isAbsolute(file) && !/^(?:\.\.(?:\/|$)|[A-Za-z]:)/u.test(file)
}

function recordFile(task, file, cwd) {
  if (!local(file) || !processDir.test(file) || !recordType.test(file)) return false
  const assigned = [...(task.artifacts || []), ...task.checks.flatMap(c => c.paths || [])]
  return !assigned.some(name => {
    const p = relative(cwd, name)
    return p === file || file.startsWith(p + '/')
  })
}

// Check every target before allowing bookkeeping through the candidate gate.
// The authoritative write set always comes from the native tool result.
export function recordsOnly(task, exec, cwd) {
  const args = exec.arguments
  if (exec.name === 'apply_patch') {
    const paths = [...(args?.input || '').matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gmu)]
    return paths.length > 0 && paths.every(m => recordFile(task, relative(cwd, m[1].trim()), cwd))
  }
  return recordFile(task, relative(cwd, args?.file_path), cwd)
}

export function productFiles(task, exec, value, cwd) {
  const changes = value?.operations?.flatMap(op => op.changes || []) ?? [value]
  return changes.map(change => relative(cwd, change?.path || exec.arguments?.file_path))
    .filter(file => local(file) && !recordFile(task, file, cwd))
}

const interpreter = /^(?:node|python(?:\d+(?:\.\d+)*)?|py|pwsh|bash|sh|ruby|perl)(?:\.exe)?\s+/iu
const verify = /(?:^|[./_-])(?:tests?|spec|probe|verify|check|validate|smoke|capture)(?:[._/-]|$)/iu
const explicitWrite = /\b(?:set-content|add-content|out-file|copy-item|move-item|remove-item|new-item|writefile(?:sync)?|write_text|write_bytes|unlink|mkdir|touch|rm|mv|cp|tee|sed\s+-i)\b|(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:install|ci|add|(?:run )?build)\b/iu

// Classification is only for evidence expiry, never permission to run a command.
// Resolve the interpreter input and every redirected report in the execution cwd.
export function shellEdit(task, exec, cwd) {
  if (!['pwsh', 'bash'].includes(exec.name)) return false
  const command = exec.arguments?.command?.trim()
  if (!command) return false
  if (explicitWrite.test(command) || /\bopen\([^\n)]*,\s*(?:mode\s*=\s*)?['"][wax+]/iu.test(command)) return true
  const base = exec.arguments.workdir || '.'
  const resolve = name => relative(cwd, path.isAbsolute(name) ? name : path.join(base, name))
  if (/(?:^|[;&|\n])\s*(?:cd|set-location|pushd|push-location)\s/iu.test(command) && /\b(?:node|python|py|bash|pwsh)\s/iu.test(command)) return true
  // A PowerShell here-string can contain output such as "20->20". Only
  // shell-level redirections count; explicit writes above still apply inside it.
  const clean = command.replace(/@(["'])\r?\n[\s\S]*?^\1@/gmu, '').replace(/\b2>&1\b/gu, '')
  for (const m of clean.matchAll(/>{1,2}\s*(?:"([^"]*)"|'([^']*)'|([^\s;|&]+))/gu)) {
    const name = m[1] || m[2] || m[3]
    if (name !== '$null' && name !== '/dev/null' && !recordFile(task, resolve(name), cwd)) return true
  }
  let validation = false
  for (const part of clean.split(/;|&&|\|\||\r?\n/u)) {
    const text = part.trim()
    if (!interpreter.test(text)) {
      if (/^(?:&\s*)?\S+\.(?:ps1|cmd|bat|sh|exe)(?:\s|$)/iu.test(text)) return true
      if (validation && text && !/^(?:\$\w+\s*=\s*\$LASTEXITCODE$|Get-Content\b|Select-String\b|Write-Output\b|cat\b|tail\b|head\b|echo\b|exit\b)/iu.test(text)) return true
      continue
    }
    const input = text.replace(interpreter, '')
    if (/^--(?:version|test|check)(?:\s|$)/u.test(input)) continue
    const match = /^(?:"([^"]+)"|'([^']+)'|([^\s|>]+))/u.exec(input)
    if (!match) return true
    const file = resolve(match[1] || match[2] || match[3])
    if (!local(file) || !verify.test(path.posix.basename(file)) || !/\.(?:[cm]?js|ts|py|sh|ps1|pl|rb)$/iu.test(file) ||
        !/(?:^|\/)(?:tests?|specs?|__tests__|验证|过程文件|验证记录|diagnostics|evidence)\//iu.test(file)) return true
    if (/[|]/u.test(text) || /\$\(|\x60/u.test(text)) return true
    validation = true
  }
  return false
}

// Only stat paths already selected or edited by this task. DSH's version is
// opaque; the plugin never opens arbitrary workspace files or traverses a tree.
export async function versions(fs, cwd, names, signal) {
  if (!fs?.stat || !fs.contains || !fs.resolve || !cwd || !names.length) return {}
  const paths = [...new Set(names.map(p => relative(cwd, p)).filter(local))]
  const root = await fs.resolve(cwd, { signal })
  const pairs = await Promise.all(paths.map(async file => {
    try {
      const target = await fs.resolve(file, { cwd, signal })
      if (!fs.contains(root, target)) return [file, null]
      const info = await fs.stat(target, signal)
      return [file, info?.type === 'file' ? info.version : null]
    } catch (error) {
      signal.throwIfAborted()
      if (!error.code?.startsWith('FS_')) throw error
      return [file, null]
    }
  }))
  return Object.fromEntries(pairs)
}

export function changedFiles(task, current, cwd) {
  const changed = Object.keys(current).filter(p => Object.hasOwn(task.fileVersions || {}, p) &&
    task.fileVersions[p] !== current[p])
  if (!changed.length) return
  return impact(task, {}, { operations: [{ changes: changed.map(path => ({ path })) }] }, cwd)
}
