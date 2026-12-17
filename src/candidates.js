import path from 'node:path'
import { supports, since } from './evidence.js'

// Only keep selected local text outputs returned by DSH's own permitted edits.
// No background filesystem access, directory traversal, or automatic rollback.
const maxBytes = 256 * 1024
const key = file => process.platform === 'win32' ? file.toLowerCase() : file

export function outputs(files = []) {
  if (files.length > 12) throw new Error('只选择关键文本成品，最多 12 个文件。')
  return files.map(file => {
    if (path.isAbsolute(file) || file.includes(':') || file.split(/[\\/]/).some(part => !part || part.startsWith('.')) ||
        /(?:credentials?|secrets?|passwords?|private[_-]?key|\.pem)\b/iu.test(file) ||
        !/\.(html?|css|scss|jsx?|mjs|tsx?|vue|svelte|svg|py|md|txt)$/iu.test(file)) {
      throw new Error('artifacts 请列出工作区内非隐藏的相对文本成品路径，例如 index.html。')
    }
    return path.normalize(file)
  })
}

export function remember(cache, task, cwd, value) {
  if (!cwd || !task.artifacts?.length || !value) return
  const changes = value.operations?.flatMap(op => op.changes || []) ?? [value]
  for (const change of changes) {
    if (!change.path) continue
    const file = task.artifacts.find(p => key(path.resolve(cwd, p)) === key(path.resolve(cwd, change.path)))
    if (!file) continue
    const text = change.after
    cache.set(file, typeof text === 'string' && Buffer.byteLength(text) <= maxBytes ? text : null)
  }
}

export function retain(cache, task, version) {
  const files = []
  const missing = []
  let remaining = maxBytes
  for (const name of task.artifacts) {
    const text = cache.get(name)
    if (typeof text !== 'string' || Buffer.byteLength(text) > remaining) {
      missing.push(name)
    } else {
      files.push({ name, text })
      remaining -= Buffer.byteLength(text)
    }
  }
  return { version, files, missing }
}

export function copyPath(name) {
  if (!name.trim() || path.isAbsolute(name) || name.includes(':') ||
      name.split(/[\\/]/u).some(p => !p || p.startsWith('.'))) {
    throw new Error('copy 仅填写授权工作区内已另存的相对路径。')
  }
  return path.normalize(name)
}

export async function checkCopy(fs, cwd, copy, signal) {
  if (!fs?.resolve || !fs.contains || !fs.stat || !cwd) return 'unverified'
  const root = await fs.resolve(cwd, { signal })
  const target = await fs.resolve(copy, { cwd, signal })
  if (!fs.contains(root, target)) return 'missing'
  const info = await fs.stat(target, signal)
  return info?.type === 'file' || info?.type === 'directory' ? 'present' : 'missing'
}

// Archive observations independently of a reviewer's acceptance. A failed
// prototype can still contain the best composition or a useful counterexample.
export function capture(task, progress, cache, copy, observed) {
  if (!task.visual || task.limited) return
  const checks = progress.checks.filter(c => c.kind === 'open' && c.proof === 'image' &&
    ['pass', 'fail'].includes(c.status) && c.evidence?.ok && !c.evidence.write &&
    c.evidence.n > Math.max(task.checkedAt, since(task, c, false)) && supports(c.evidence, c))
  // A lightweight progress report can keep an observed draft without
  // implying that its design or behavior passed any acceptance check.
  if (!checks.length && observed) {
    const check = task.checks.find(c => c.id === observed.id)
    const evidence = task.evidence.find(e => e.n === observed.receipt)
    if (check?.proof === 'image' && evidence) checks.push({ ...check, status: 'pending', evidence })
  }
  if (!checks.length) return
  const attempt = progress.attempts.at(-1) || { route: task.goal }
  return {
    version: progress.version, serial: task.serial, route: attempt.route, checks,
    strength: attempt.preserve || checks.find(c => c.status === 'pass')?.finding || '',
    issue: checks.find(c => c.status === 'fail')?.finding || '',
    ...(copy || {}), ...(task.artifacts?.length && { snapshot: retain(cache, task, progress.version) }),
  }
}

export function historyOf(task) {
  return (task.history || []).map(({ version, route, strength, issue, snapshot, copy, checks }) => ({
    version, route, strength, issue, saved: snapshot?.files.length || 0, copy,
    evidence: checks.map(c => ({ id: c.id, receipt: c.evidence.n, scene: c.evidence.scene, size: c.evidence.dimensions })),
  }))
}

export function savedOutput(task, number, version) {
  const candidate = version === undefined || version === task?.best?.version
    ? task?.best : task?.history?.find(item => item.version === version)
  if (version !== undefined && !candidate) throw new Error('未留存该候选，请先查看 status 中的版本。')
  const kept = version === undefined || candidate === task?.best ? task?.snapshot : candidate?.snapshot
  const external = candidate?.copy ? (candidate.copyVerified ? '另存时路径存在' : '模型记录的另存位置') +
    '（恢复前核对文件）：' + candidate.copy : ''
  if (!kept && external && number === undefined) return external
  if (!kept) return '没有已保存的文本副本。版本标识不等于文件备份。'
  if (number !== undefined) {
    const file = kept.files[number - 1]
    if (!file) throw new Error('请使用已留存文件的编号。')
    return file.text
  }
  const list = kept.files.map(({ name }, i) => (i + 1) + '. ' + name)
  if (external) list.push(external)
  if (kept.missing.length) list.push('未留存（非原生文本写入、已删除或超出容量）：' + kept.missing.join('、'))
  return ['候选 ' + kept.version + ' · 已留存 ' + kept.files.length + ' 个文本文件', ...list].join('\n')
}
