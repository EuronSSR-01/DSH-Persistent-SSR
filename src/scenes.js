// State hints can disprove a match. They never prove what a picture contains.
const states = [
  ['reference', /参考(?:原)?图|原始素材|(?:^|[_\W])ref(?:erence)?(?:[_\W]|$)/iu],
  ['crop', /局部特写|放大|裁剪|细节|(?:^|[-_])(?:crop|zoom)(?:[-_.]|$)/iu],
  ['reduced', /减少动态|减弱动效|(?:关闭|禁用)动效|动效关闭|(?:^|[-_])reduced(?:[-_.]|$)|reduced.?motion|motion.?off/iu],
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
const diagnostic = /差分图|差异图|蒙版|遮罩图|接触表|(?:^|[-_])(?:mask|diff|grid|contact[-_]?sheet)(?:[-_.]|$)/iu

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

export function imageDetails(file, image, ref, task) {
  const name = (file || ref?.name || '').split(/[\\/]/u).at(-1)
  // A copy can acquire a different name, but not a different observed state.
  const id = ref?.attachmentId
  const prior = id && task?.evidence.find(e => e.imageRef?.attachmentId === id)
  const scene = task?.inputImages?.includes(id) && task.visual && !task.limited ? 'reference' : prior?.scene || sceneOf(name)
  const size = prior?.viewport || viewport(name)
  const source = image?.width && image.height ? image : ref
  return {
    ...((prior?.diagnostic || diagnostic.test(name)) && { diagnostic: true }),
    ...(scene && { scene }), ...(size && { viewport: size }),
    ...(source?.width && source.height && { dimensions: source.width + '×' + source.height }),
  }
}

export function expectedScene(check) {
  if (check.scene) return check.scene
  const text = check.requirement || ''
  if (/^(?:默认)?首屏|默认首屏/u.test(text) && !/开场|减少动态/u.test(text)) return 'stable'
  const matches = states.filter(([name, pattern]) => name !== 'reference' && name !== 'crop' && pattern.test(text))
  return matches.length === 1 ? matches[0][0] : undefined
}

// An early design preview need not be at the final viewport. An unlabeled
// fragment, however, is a poor substitute for the whole composition.
export function preview(entry, check) {
  if (!entry.media.includes('image') || entry.diagnostic || entry.scene === 'reference') return false
  const wanted = expectedScene(check)
  if (entry.scene === 'crop' || wanted === 'crop') return entry.scene === wanted
  if (wanted && entry.scene && entry.scene !== wanted) return false
  const size = viewport(check.requirement + ' ' + check.test)
  return !size || !!entry.viewport || !entry.dimensions || entry.dimensions === size
}

export function conflict(entry, check) {
  if (check.proof !== 'image') return ''
  if (entry.scene === 'reference') return '参考图不能代替实际成品'
  const wanted = expectedScene(check)
  if (entry.diagnostic && !diagnostic.test(check.requirement)) return '诊断图只能辅助定位问题，请查看实际成品'
  if (entry.scene === 'crop' && !wanted && !/局部|特写|细节图|放大/u.test(check.requirement)) return '局部图不能证明整体画面'
  if (wanted && entry.scene && wanted !== entry.scene) return '画面状态不符，要求 ' + wanted + '，记录为 ' + entry.scene
  const size = viewport(check.requirement + ' ' + check.test)
  if (size && entry.viewport && size !== entry.viewport) return '视口不符，要求 ' + size + '，记录为 ' + entry.viewport
  return ''
}

export function comparable(a, b) {
  return !a.diagnostic && !b.diagnostic && a.dimensions && a.dimensions === b.dimensions && a.scene === b.scene &&
    a.scene !== 'reference' && (!a.viewport || !b.viewport || a.viewport === b.viewport)
}
