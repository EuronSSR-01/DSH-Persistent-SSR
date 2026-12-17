// State hints can disprove a match. They never prove what a picture contains.
const states = [
  ['reference', /参考(?:原)?图|原始素材|(?:^|[_\W])reference(?:[_\W]|$)/iu],
  ['crop', /局部特写|局部放大|裁剪|(?:^|[-_])crop(?:[-_.]|$)/iu],
  ['reduced', /减少动态|减弱动效|(?:关闭|禁用)动效|动效关闭|reduced.?motion|motion.?off/iu],
  ['restored', /复位后|恢复全厂|关闭详情后|关闭恢复|restor(?:e|ed)|reset/iu],
  ['intro', /开场|片头|intro|opening/iu],
  ['release', /释放|松手|release/iu],
  ['drag', /拖动(?!前)|拖拽(?!前)|抓取|drag(?![-_]?(?:\d+[-_])?before)|hold/iu],
  ['detail', /告警定位|告警特写|打开详情|详情面板|detail|alarm.?focus/iu],
  ['process', /工艺路径|介质筛选|工艺视图|process.?view/iu],
  ['index', /设施索引|设备索引|facility.?index/iu],
  ['hover', /悬停|hover|tooltip/iu],
  ['stable', /首屏|默认视角|默认全景|稳定(?:画面|状态|帧)|全厂视图|初始|拖动前|hero|overview|default|initial|steady/iu],
]
export const scenes = states.map(([name]) => name).filter(name => name !== 'reference')

function sceneOf(text) {
  const state = states.find(([, pattern]) => pattern.test(text))?.[0]
  if (state) return state
  if (/(?:^|[-_])(?:告警|alarm|详情)(?:[._-]|$)/iu.test(text)) return 'detail'
  if (/(?:^|[-_])(?:工艺|介质|process)(?:[._-]|$)/iu.test(text)) return 'process'
}

function viewport(text) {
  const sizes = new Set([...text.matchAll(/(\d{3,5})\s*[x×]\s*(\d{3,5})/giu)].map(m => m[1] + '×' + m[2]))
  if (sizes.size === 1) return [...sizes][0]
}

export function imageDetails(file, image, ref) {
  const name = (file || ref?.name || '').split(/[\\/]/u).at(-1)
  const scene = sceneOf(name)
  const size = viewport(name)
  const source = image?.width && image.height ? image : ref
  return {
    ...(scene && { scene }), ...(size && { viewport: size }),
    ...(source?.width && source.height && { dimensions: source.width + '×' + source.height }),
  }
}

export function expectedScene(check) {
  if (check.scene) return check.scene
  const text = check.requirement || ''
  if (/^(?:默认)?首屏|默认首屏/u.test(text) && !/开场|减少动态/u.test(text)) return 'stable'
  const matches = states.filter(([name, pattern]) => name !== 'reference' && pattern.test(text))
  return matches.length === 1 ? matches[0][0] : undefined
}

export function conflict(entry, check) {
  if (check.proof !== 'image') return ''
  if (entry.scene === 'reference') return '参考图不能代替实际成品'
  const wanted = expectedScene(check)
  if (wanted && entry.scene && wanted !== entry.scene) return '画面状态不符，要求 ' + wanted + '，记录为 ' + entry.scene
  const size = viewport(check.requirement + ' ' + check.test)
  if (size && entry.viewport && size !== entry.viewport) return '视口不符，要求 ' + size + '，记录为 ' + entry.viewport
  return ''
}

export function comparable(a, b) {
  return a.dimensions && a.dimensions === b.dimensions && a.scene === b.scene &&
    a.scene !== 'reference' && (!a.viewport || !b.viewport || a.viewport === b.viewport)
}
