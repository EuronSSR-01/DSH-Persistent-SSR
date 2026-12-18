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
  const replaced = new Set()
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
    const processFile = processDir.test(file) && !/(?:^|\/)(?:src|source|app|build)[/._-]/iu.test(file)
    const script = /(?:^|\/)(?:tests?|__tests__|specs?|验证)\/|(?:^|[./_-])(?:test|spec|probe|verify|check)(?:[._-]|$)/iu.test(file)
    const docs = !product && /(?:^|\/)docs\/.*\.md$/iu.test(file) &&
      /工程|项目|软件|系统|应用|网页|网站|程序|前端|后端|接口|插件/iu.test(task.goal) &&
      !/文档(?:站|网站|交付)|知识库|静态站点|(?:撰写|编写|制作).{0,8}文档/u.test(task.goal)
    if (recordFile(task, file, cwd) || docs) {
      for (const e of task.evidence) {
        if (!e.write && e.file && relative(cwd, e.file) === file) replaced.add(e.n)
      }
      for (const c of task.checks) {
        if (docs && (linked.includes(c) || /文档|说明书|交付清单|验收报告|整改报告/u.test(c.requirement))) affected.add(c.id)
        const evidence = [c.evidence, task.draft?.checks.find(d => d.id === c.id)?.evidence]
        if (evidence.some(e => e?.file && relative(cwd, e.file) === file)) affected.add(c.id)
      }
      continue
    }
    if (!product && (processFile || (script && !/(?:^|\/)(?:src|app|lib|public)\//iu.test(file))) && /\.(?:[cm]?[jt]sx?|py|sh|ps1)$/iu.test(file)) {
      if (scope === 'record') scope = 'test'
      for (const c of linked) if (c.proof === 'tool' || c.paths.some(p => relative(cwd, p) === file)) affected.add(c.id)
      // A new diagnostic cannot have produced earlier measurements. Explicit
      // dependencies above and failures when the script runs still count.
      if (change.before === null || change.operation === 'create') continue
      const source = [change.before, change.after, exec.arguments?.content].join('\n').toLowerCase()
      const tools = task.checks.filter(c => c.proof === 'tool')
      const known = tools.filter(c => linked.includes(c) ||
        [c.marker || c.test, c.marker || c.requirement].some(label => source.includes(label.toLowerCase())))
      for (const c of known.length ? known : tools) affected.add(c.id)
      continue
    }
    scope = 'product'
    if (/交付|开发|制作|实现|项目|程序|软件|应用|页面|网站|前端|大屏|游戏|html|cli/iu.test(task.goal) &&
        !/文档交付|(?:写|撰写|修改|编写).{0,8}readme/iu.test(task.goal) && /(?:^|\/)(?:readme(?:\.\w+)?|(?:启动|launch|start)[^/]*\.(?:cmd|bat|sh|ps1))$/iu.test(file) &&
        task.checks.some(c => c.delivery)) {
      for (const c of task.checks) if (c.delivery || linked.includes(c)) affected.add(c.id)
      continue
    }
    if (!linked.length || /(?:^|\/)(?:package(?:-lock)?\.json|[^/]+\.config\.\w+|[^/]+\.lock)$/iu.test(file)) return unknown
    for (const c of task.checks) if (!c.paths?.length || c.delivery || linked.includes(c)) affected.add(c.id)
  }
  return { scope, affected: [...affected], ...(replaced.size && { replaced: [...replaced] }) }
}

const processDir = /(?:^|\/)(?:过程文件|验证记录|test-results|playwright-report|screenshots|evidence|diagnostics)(?:\/|$)/iu
const recordType = /\.(?:png|webp|jpe?g|mp4|webm|gif|log|txt|json|csv|md)$/iu

function local(file) {
  return file && !path.isAbsolute(file) && !/^(?:\.\.(?:\/|$)|[A-Za-z]:)/u.test(file)
}

function recordFile(task, file, cwd, measured = false) {
  if (!local(file) || !recordType.test(file)) return false
  if (!processDir.test(file) && !(measured && /\.log$/iu.test(file))) return false
  // An explicitly excluded work log may be kept as a text snapshot. It is
  // still a dependency if any criterion names it in paths.
  const excluded = /(?:过程文件|执行记录|验证记录)[^。\n]{0,16}不属于(?:作品|交付物|成品)/u.test(task.request) &&
    task.artifacts?.some(p => !processDir.test(relative(cwd, p)))
  const assigned = [...(excluded ? [] : task.artifacts || []), ...task.checks.flatMap(c => c.paths || [])]
  return !assigned.some(name => {
    const p = relative(cwd, name)
    return p === file || file.startsWith(p + '/')
  })
}

// Hints only. The model must read the actual report through a permitted tool.
export function reportPaths(exec, cwd, output) {
  const files = new Set()
  const { command = '', workdir = '.' } = exec.arguments || {}
  function add(name) {
    if (!name || /[$*?]/u.test(name)) return
    const file = relative(cwd, path.isAbsolute(name) ? name : path.join(workdir, name))
    if (local(file) && (/\.log$/iu.test(file) || (processDir.test(file) && /\.(?:txt|json|csv)$/iu.test(file)))) files.add(file)
  }
  for (const m of command.matchAll(/(?:>|(?:Get-Content|cat)\s+(?:-LiteralPath\s+)?|Path\(r?)\s*(?:'([^']+)'|"([^"]+)"|([^\s;&|)]+))/giu)) add(m[1] || m[2] || m[3])
  for (const m of output.matchAll(/(?:报告|report|saved|written|output)["'\s:=：]+([^\r\n"',;]+?\.(?:log|txt|json|csv))\b/giu)) add(m[1])
  return [...files].slice(-3)
}

export function productFiles(task, exec, value, cwd) {
  const changes = value?.operations?.flatMap(op => op.changes || []) ?? [value]
  return changes.map(change => relative(cwd, change?.path || exec.arguments?.file_path))
    .filter(file => local(file) && (Object.hasOwn(task.fileVersions || {}, file) || !recordFile(task, file, cwd)))
}

const interpreter = /^(?:node|python(?:\d+(?:\.\d+)*)?|py|pwsh|bash|sh|ruby|perl)(?:\.exe)?\s+/iu
const pythonTests = /^(?:&\s*)?['"]?(?:[^\s"'|;&]*[\\/])?(?:python[0-9.]*|py)(?:\.exe)?['"]?\s+(?:-m\s+(?:unittest|pytest)|(?:\.[\\/])?manage\.py\s+test)(?:\s|$)/iu
const verify = /(?:^|[./_-])(?:tests?|spec|probe|verify|check|validate|smoke|capture)(?:[._/-]|$)/iu
const explicitWrite = /\b(?:copyfile|rename|rmtree|set-content|add-content|out-file|copy-item|move-item|remove-item|new-item|writefile(?:sync)?|writeall(?:text|bytes|lines)|tofile|write_text|write_bytes|unlink|mkdir|touch|rm|mv|cp|tee|sed\s+-i)\b|(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:install|ci|add|(?:run )?build)\b/iu

// Classification is only for evidence expiry, never permission to run a command.
// Resolve the interpreter input and every redirected report in the execution cwd.
function shellEdit(task, exec, cwd, measured) {
  if (!['pwsh', 'bash'].includes(exec.name)) return false
  const command = exec.arguments?.command?.trim()
  if (!command) return false
  if (explicitWrite.test(command) || /\bopen\([^\n)]*,\s*(?:mode\s*=\s*)?['"][wax+]/iu.test(command)) return true
  const base = exec.arguments.workdir || '.'
  const resolve = name => relative(cwd, path.isAbsolute(name) ? name : path.join(base, name))
  if (/(?:^|[;&|\n])\s*(?:cd|set-location|pushd|push-location)\s/iu.test(command) && /\b(?:node|python|py|bash|pwsh)\s/iu.test(command)) return true
  // A PowerShell here-string can contain output such as "20->20". Only
  // shell-level redirections count; explicit writes above still apply inside it.
  const clean = command.replace(/@(["'])\r?\n[\s\S]*?^\1@\s*\|\s*(?:python|py|node)\s+-(?=\s*;|\s*$)/gmu, '')
    .replace(/\bWrite-Output\s+\(?"[^"\r\n]*"/giu, 'Write-Output')
    .replace(/@(["'])\r?\n[\s\S]*?^\1@/gmu, '').replace(/\b2>&1\b/gu, '')
  for (const m of clean.matchAll(/>{1,2}\s*(?:"([^"]*)"|'([^']*)'|([^\s;|&]+))/gu)) {
    const name = m[1] || m[2] || m[3]
    if (name !== '$null' && name !== '/dev/null' && !recordFile(task, resolve(name), cwd, measured)) return true
  }
  let validation = false
  for (const part of clean.split(/;|&&|\|\||\r?\n/u)) {
    const text = part.trim().replace(/\s*\|\s*(?:Out-Null|Select-Object\s+-(?:Last|First)\s+\d+)\s*$/iu, '').trim()
    if (pythonTests.test(text) && !/[|\x60]|\$\(|\s&/u.test(text)) {
      validation = true
      continue
    }
    if (!interpreter.test(text)) {
      if (/^(?:&\s*)?\S+\.(?:ps1|cmd|bat|sh|exe)(?:\s|$)/iu.test(text)) return true
      // A quoted progress/exit message is output, not another command.
      if (/^(?:'[^']*'|"[^"\x60()]*")$/u.test(text)) continue
      if (validation && measured && /^(?:\$\w+\s*=\s*\(?\$\w+\.|foreach\s*\(|\(Get-Item\b|\}$)/iu.test(text)) continue
      if (validation && text && !/^(?:\$\w+\s*=\s*\$LASTEXITCODE$|(?:\$\w+\s*=\s*)?Get-Content\b|Select-String\b|Write-Output\b|cat\b|tail\b|head\b|echo\b|exit\b)/iu.test(text)) return true
      continue
    }
    const input = text.replace(interpreter, '')
    if (/^--(?:version|test|check)(?:\s|$)/u.test(input)) continue
    const match = /^(?:"([^"]+)"|'([^']+)'|([^\s|>]+))/u.exec(input)
    if (!match) return true
    const file = resolve(match[1] || match[2] || match[3])
    const validator = verify.test(path.posix.basename(file)) || (measured && processDir.test(file))
    const testDir = /(?:^|\/)(?:tests?|specs?|__tests__|验证|过程文件|验证记录|diagnostics|evidence)\//iu.test(file)
    if (!local(file) || !validator || !/\.(?:[cm]?js|ts|py|sh|ps1|pl|rb)$/iu.test(file) ||
        !(testDir || (measured && /(?:^|\/)tools\//iu.test(file)))) return true
    if (/[|]/u.test(text) || /\$\(|\x60/u.test(text)) return true
    validation = true
  }
  return false
}

// Shell syntax is a hint, not a substitute for observing the product. Treat
// report writers as bookkeeping only when their destinations are identifiable
// and at least one tracked product file was actually observed.
function auxiliaryWrite(task, exec, cwd) {
  const { workdir = '.', command = '' } = exec.arguments || {}
  const resolve = name => relative(cwd, path.resolve(cwd, workdir, name))
  const files = []
  const roots = new Map()
  for (const m of command.matchAll(/\b(\w+)\s*=\s*(?:Path\(|path\.resolve\(|\(Resolve-Path\s+(?:-LiteralPath\s+)?)['"]([^'"]+)['"]\)/giu)) roots.set(m[1], resolve(m[2]))
  for (const m of command.matchAll(/\$(\w+)\s*=\s*Join-Path\s+\$(\w+)\s+'([^']+)'/giu)) {
    if (roots.has(m[2])) roots.set(m[1], relative(cwd, path.join(roots.get(m[2]), m[3])))
  }
  const dirs = new Map([...roots].filter(([, dir]) => processDir.test(dir)))
  for (const m of command.matchAll(/\b(\w+)\s*=\s*(\w+)\s*\/\s*['"]([^'"]+)['"]/gu)) {
    if (roots.has(m[2]) && processDir.test(m[3])) dirs.set(m[1], path.join(roots.get(m[2]), m[3]))
  }
  let rest = command.replace(/\b(?:Set-Content|Out-File)\s+(?:-(?:Encoding|LiteralPath|FilePath|Path)\s+(?:utf\w+\s+)?)?['"]([^'"]+)['"]|(?:\w+\.)?writeFile(?:Sync)?\(\s*['"]([^'"]+)['"]/giu,
    (_, ps, js) => { files.push(resolve(ps || js)); return '' })
  rest = rest.replace(/\b(?:writeFile(?:Sync)?|toFile)\(\s*path\.join\((\w+),\s*['"]([^'"]+)['"]\)/gu,
    (whole, dir, name) => {
      if (!dirs.has(dir)) return whole
      files.push(relative(cwd, path.join(dirs.get(dir), name)))
      return ''
    })
  rest = rest.replace(/\bWriteAll(?:Text|Bytes|Lines)\(\(Join-Path \(Get-Location\) '([^']+)'\)/giu,
    (_, name) => { files.push(resolve(name)); return '' })
  // A guarded temporary browser profile is not a product or a test result.
  // Do not generalize an unresolved recursive delete to other directories.
  let profileCleanup = false
  rest = rest.replace(/\$(\w+)\.StartsWith\(\$(\w+)[^)]*\)\s*\)\s*\{\s*Remove-Item\s+-LiteralPath\s+\$\1\s+-Recurse\b/giu,
    (whole, _, dir) => {
      if (!dirs.has(dir) || !local(dirs.get(dir)) || !/(?:^|[\\/'"])\.?(?:chrome|chromium|browser|edge)[-_]profile['"]/imu.test(command)) return whole
      profileCleanup = true
      return ''
    })
  rest = rest.replace(/\bRemove-Item\s+(?:-LiteralPath\s+)?(?:'([^']+)'|\$(\w+)|\(Join-Path\s+\$(\w+)\s+'([^']+)'\))(?=\s|;|$)/giu,
    (whole, literal, variable, dir, name) => {
      const file = literal ? resolve(literal) : variable ? roots.get(variable) : dirs.has(dir) && path.join(dirs.get(dir), name)
      if (!file || !recordFile(task, relative(cwd, file), cwd)) return whole
      files.push(relative(cwd, file))
      return ''
    })
  rest = rest.replace(/\bCopy-Item\s+(?:-LiteralPath\s+)?['"]([^'"]+)['"]\s+(?:-Destination\s+)?['"]([^'"]+)['"]/giu,
    (whole, source, destination) => {
      if (!recordFile(task, resolve(source), cwd) || !recordFile(task, resolve(destination), cwd)) return whole
      files.push(resolve(destination))
      return ''
    })
  rest = rest.replace(/\((\w+)\s*\/\s*['"]([^'"]+)['"]\)\.write_(?:text|bytes)\b|\.save\((\w+)\s*\/\s*['"]([^'"]+)['"]/gu,
    (whole, d1, p1, d2, p2) => {
      const dir = dirs.get(d1 || d2)
      if (!dir) return whole
      files.push(relative(cwd, path.join(dir, p1 || p2)))
      return ''
    })
  // Report scripts may copy a set of captures or prune stale evidence.
  // Accept only local literal destination lists; never execute expressions.
  const collect = (dir, values) => {
    if (!dirs.has(dir) || !values.length || values.some(v => /[/\\:]/u.test(v) || !recordType.test(v))) return false
    files.push(...values.map(v => relative(cwd, path.join(dirs.get(dir), v))))
    return true
  }
  rest = rest.replace(/for (\w+) in \[([^\]]+)\]:\s+(\w+)\s*=\s*(\w+)\s*\/\s*\1\s+if \3\.exists\(\):\s*\3\.unlink\(\)/gu,
    (whole, _, list, file, dir) => collect(dir, list.split(',').map(v => /^\s*['"]([^'"]+)['"]\s*$/u.exec(v)?.[1] || '')) ? '' : whole)
  rest = rest.replace(/for (\w+),\s*(\w+) in (\w+)\.items\(\):\s*shutil\.copyfile\(\w+\/\1,\s*(\w+)\/\2\)/gu,
    (whole, _, dest, map, dir) => {
      const values = command.match(new RegExp('\\b' + map + '\\s*=\\s*\\{([^{}]+)\\}', 'u'))?.[1]
      if (!values) return whole
      const names = values.split(',').map(v => /:\s*['"]([^'"]+)['"]\s*$/u.exec(v)?.[1] || '')
      return collect(dir, names) ? '' : whole
    })
  if (!files.length && !profileCleanup) return
  // Check separate script invocations, not the inline script that wrote the record.
  for (const part of rest.split(/;|&&|\|\||\r?\n/u)) {
    const script = part.trim()
    if (!interpreter.test(script) || script.replace(interpreter, '').startsWith('-')) continue
    if (shellEdit(task, { ...exec, arguments: { workdir, command: script } }, cwd, true)) return
  }
  if (explicitWrite.test(rest) || /\b(?:open\([^\n)]*,\s*['"][wax+]|rename|replaceSync|rmtree|writeFile|save\(|copyfile\()|(?:^|\s)>{1,2}(?!&)/imu.test(rest)) return
  if (files.some(file => !local(file) || !processDir.test(file) ||
      !(recordFile(task, file, cwd) || /\.(?:[cm]?[jt]s|py|ps1|sh)$/iu.test(file)))) return
  if (!files.length) return { scope: 'record', affected: [] }
  const changes = files.map(path => ({ path, after: command }))
  return impact(task, exec, { operations: [{ changes }] }, cwd)
}

export function shellImpact(task, exec, cwd, observed) {
  if (!['pwsh', 'bash'].includes(exec.name)) return
  const change = observed && changedFiles(task, observed, cwd)
  if (change && change.scope !== 'record') return change
  const measured = observed && Object.entries(observed).some(([file, version]) =>
    version != null && version === task.fileVersions?.[file] && !processDir.test(file))
  if (!shellEdit(task, exec, cwd, measured)) return change
  if (measured) {
    // An isolated rebuild still needs a launch check. Never use its stdout
    // as proof of delivery, or infer the impact of compound build scripts.
    if (/^\s*(?:npm|pnpm|yarn)(?:\.cmd)?\s+(?:run\s+)?build(?:\s*>\s*(?:\$null|\/dev\/null))?\s*$/iu.test(exec.arguments?.command) &&
        task.checks.some(c => c.delivery)) {
      const affected = task.checks.filter(c => c.delivery || c.paths?.some(p => /(?:^|[\\/])(?:dist|out|build)(?:[\\/]|$)/iu.test(p)))
      return { scope: 'build', affected: affected.map(c => c.id) }
    }
    const auxiliary = auxiliaryWrite(task, exec, cwd)
    if (auxiliary) return auxiliary
  }
  return { scope: 'product', affected: task.checks.map(c => c.id) }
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
      return [file, info?.type === 'file' ? info.version ?? null : null]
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
