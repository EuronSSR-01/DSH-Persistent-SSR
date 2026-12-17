import { createRequire } from 'node:module'

// Use the host's own image decoder when available. Only an image already
// returned to this model by DSH can be inspected; no filesystem fallback.
let decoder
function hostDecoder() {
  if (decoder !== undefined) return decoder
  try {
    const require = createRequire(import.meta.url)
    const host = createRequire(require.resolve('@deepseek-ai/dsh-session'))
    decoder = createRequire(host.resolve('@deepseek-ai/dsh-attachment-local'))('sharp')
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND' && error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error
    decoder = null
  }
  return decoder
}

export async function inspectImage(store, ref, signal) {
  if (!store?.readImage || !ref) return ''
  try {
    const sharp = hostDecoder()
    if (!sharp) return '当前宿主未提供可用的像素分析，按原图判断。'
    const { data } = await store.readImage(ref, signal)
    signal.throwIfAborted()
    const { data: rgb, info } = await sharp(data).rotate().resize(96, 96, { fit: 'inside' })
      .toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    return lightMap(rgb, info.width, info.height)
  } catch (error) {
    signal.throwIfAborted()
    return '未能分析缩略图（' + (error.code || error.name) + '），请直接核对原图。'
  }
}

// Thumbnail luminance and coarse edge energy locate competing regions. They
// describe a rendering, not whether it is attractive or meets the brief.
export function lightMap(rgba, width, height) {
  const cells = Array.from({ length: 9 }, () => ({ n: 0, value: 0, edges: 0 }))
  let n = 0, dark = 0, white = 0, warm = 0, cool = 0
  const y = new Float32Array(width * height)
  for (let i = 0; i < y.length; i++) {
    const col = i % width, row = Math.floor(i / width)
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2]
    if (rgba[i * 4 + 3] < 128) continue
    const lum = y[i] = 0.2126 * r + 0.7152 * g + 0.0722 * b
    const cell = cells[Math.floor(row * 3 / height) * 3 + Math.floor(col * 3 / width)]
    cell.value += lum
    cell.n++
    if (col) cell.edges += Math.abs(lum - y[i - 1])
    if (row) cell.edges += Math.abs(lum - y[i - width])
    n++
    if (lum < 24) dark++
    if (lum > 235) white++
    if (r - b > 32) warm++
    if (b - r > 32) cool++
  }
  if (!n) return '缩略图没有可分析的不透明像素。'
  const region = key => {
    const values = cells.map(c => c.n ? c[key] / c.n : 0)
    const max = Math.max(...values)
    if (max - Math.min(...values) < 2) return '分布接近均匀'
    return ['左上', '上中', '右上', '左中', '中央', '右中', '左下', '下中', '右下'][values.indexOf(max)]
  }
  const pct = x => Math.round(100 * x / n) + '%'
  return '缩略图九区：平均最亮 ' + region('value') + '，轮廓最密 ' + region('edges') +
    '；近黑/近白 ' + pct(dark) + '/' + pct(white) + '，偏红/偏蓝 ' + pct(warm) + '/' + pct(cool) +
    '。与预期焦点对照，放大疑点；明暗比例不是审美评分。'
}

function frameSeries(match) {
  if (!match) return
  const times = match[1].split(',').map(Number)
  const gaps = times.slice(1).map((v, i) => v - times[i])
  if (gaps.length && gaps.every(ms => Number.isFinite(ms) && ms >= 0)) {
    return { first: times[0], frames: times.length, gaps }
  }
}

export function timingReport(text) {
  const software = /swiftshader|llvmpipe|软件渲染|软件\s*webgl/iu.test(text)
  const hardware = /(?:renderer|渲染器|webgl).{0,100}(?:nvidia|radeon|intel(?:\(R\))? (?:arc|uhd|iris)|apple m\d)/iu.test(text)
  const cold = frameSeries(/\bframeTimesMs["']?\s*[:=]\s*\[([\d.,\s]+)\]/iu.exec(text))
  const steady = frameSeries(/\bsteadyFrameTimesMs["']?\s*[:=]\s*\[([\d.,\s]+)\]/iu.exec(text))
  const data = {}
  if (software || hardware) data.renderer = software ? 'software' : 'hardware'
  if (cold) {
    data.firstFrameMs = Math.round(cold.first)
    data.maxGapMs = Math.round(cold.gaps.reduce((a, b) => Math.max(a, b)))
    data.frames = cold.frames
  }
  if (steady) {
    const gaps = steady.gaps.sort((a, b) => a - b)
    data.steadyP95 = Math.round(gaps[Math.ceil(gaps.length * 0.95) - 1])
    data.steadyFrames = steady.frames
  }
  const canvas = /\bcanvas["']?\s*[:=]\s*\[\s*(\d+)\s*,\s*(\d+)\s*\]/iu.exec(text)
  const css = /\bcss["']?\s*[:=]\s*\[\s*([\d.]+)\s*,\s*([\d.]+)\s*\]/iu.exec(text)
  const dpr = /\bdpr["']?\s*[:=]\s*([\d.]+)/iu.exec(text)
  if (canvas && css && [canvas[1], canvas[2], css[1], css[2]].every(n => Number(n) > 0)) {
    data.pixelScale = [1, 2].map(i => +(canvas[i] / css[i]).toFixed(2))
    if (Number(dpr?.[1]) > 0) data.dpr = Number(dpr[1])
  }
  return Object.keys(data).length ? data : null
}

export function timingAdvice(data) {
  if (!data) return ''
  return [
    data.renderer === 'software' && '本次使用软件渲染，帧率不代表真实硬件。授权环境可用时优先复测硬件，勿据此削减画质。',
    data.steadyFrames && ('稳定段 ' + data.steadyFrames + ' 帧，帧间隔 P95 ' + data.steadyP95 + 'ms。'),
    data.pixelScale && ('画布/显示尺寸 ' + data.pixelScale.join('×') + (data.dpr ? '，设备像素比 ' + data.dpr : '') + '。'),
    data.pixelScale?.some(scale => scale < (data.dpr || 1)) && '可能降采样，原尺寸对照边缘和文字清晰度，再取舍性能。',
    data.frames && ('采样 ' + data.frames + ' 帧，首帧 ' + data.firstFrameMs + 'ms，最大帧间隔 ' + data.maxGapMs + 'ms。'),
    data.maxGapMs > 120 && '检查停顿前后进度、镜头与交互；若加载吞掉开场，先预热再起表，冷启动复验。',
  ].filter(Boolean).join('')
}
