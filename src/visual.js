// Methods are selected for this work, not appended to every session's system prompt.
const methods = [
  ['3D', /3d|三维|建模|投影|布料材质|three\.?js|webgl|机位|渲染场景/iu,
    '先用灰模看近中远景和主体轮廓；固定场景试机位、焦距或主光，确认空间与材质层次后再精修。'],
  ['2D', /2d|二维|插画|绘画|像素|手绘|图标|剪影|海报|平面设计/iu,
    '先做小稿看轮廓、负空间和明暗分组，再定色彩与细节；缩小后主体也要可辨。'],
  ['界面', /界面|网站|网页|页面|前端|落地页|大屏|仪表盘|应用程序|\bui\b|dashboard|website|web ?app/iu,
    '用真实内容试首屏，按阅读顺序调整主次、字重与留白；在目标尺寸看窄屏、弹层和操作状态。'],
  ['动效', /动画|动效|动态效果|动态的?网页|飘动|运动轨迹|布料模拟|拖动|回落|流动效果|animation|motion design/iu,
    '先试关键姿态、预备与收尾；检查缓急、重量、惯性、跟随、镜头连续性和注意力。实测轨迹、帧时间、快速切换及中断恢复。'],
  ['风格', /风格|画风|质感|像素|复古|写实|风格化|style transfer/iu,
    '拆解目标的形状、笔触、材质、用色与禁忌，先试关键局部，删掉冲突的装饰。'],
  ['参考还原', /参考图|参照图|为参考|还原|重绘|照着|附图|原图|reference image/iu,
    '先分清素材用途。指定重建就检查主体是否实际重绘，贴原图加特效不算重建；指定直接编辑则保留原素材。参考图不能充当成品证据。'],
  ['数据', /图表|大屏|数据可视化|仪表盘|dashboard|chart/iu,
    '确定最重要的读数和视觉编码，核对比例、刻度、单位与取值；检查标注遮挡和小屏阅读。'],
  ['游戏与模拟', /游戏|模拟器|布料|物理模拟|物理引擎|gameplay|\bgame\b/iu,
    '用可玩片段验证空间可读性、物理可信度、输入反馈和状态变化；普通、极端操作都要看。'],
  ['影视', /短片|视频|影视|运镜|分镜|电影感|\bvideo\b/iu,
    '先用分镜试景别、视线衔接和情绪递进；完整观看时评节奏与声画关系，抽帧只检查局部。'],
  ['版式', /ppt|幻灯片|演示文稿|海报|封面|版式|平面设计|slides|poster/iu,
    '用关键页试标题、图文比例与叙事节奏，对照品牌规范并在最终输出尺寸检查版面。'],
]

const creating = /画一|绘制|设计|还原|生成|制作|实现|开发|新建|创建|交付|做一|做个|写一个|搭建|美化|重做|重绘|优化.{0,8}(?:视觉|构图|设计|风格|动效|画面)|\b(?:design|build|create|render|redesign)\b/iu
const narrow = /(?:只|仅)(?:需|要|允许)?(?:修复|修改|调整|修|改|处理)|(?:不要|不得|不许|禁止|不)(?:重新设计|改动?(?:设计|样式|画面|布局|视觉|外观|界面))|do not redesign/iu
const motion = /动画|动效|动态的?网页|飘动|运动轨迹|布料模拟|物理引擎|运镜|短片|(?:制作|生成|交付|创作).{0,12}视频|\banimation\b|motion design/iu

export function visualPlan(request, args, checks) {
  const intent = args.goal + '\n' + request.split('\n最新修正：').at(-1)
  const text = (args.goal + '\n' + request).replace(/(?:不使用|禁止使用|禁止加载|不要使用)[^。；;\n]*/gu, '')
  const art = checks.filter(c => c.kind === 'open' && ['image', 'video'].includes(c.proof))
  const staticOnly = /仅静态|纯静态(?:画面|图|海报)|只(?:要|做)静态|(?:不需要|不做|不要|禁止|不得)(?:任何|添加|使用)?(?:动效|动画)/u.test(intent)
  const profiles = methods.filter(([name, pattern]) => pattern.test(text) && !(staticOnly && name === '动效')).map(([name]) => name)
  const limited = narrow.test(intent) || /只讨论|只读|仅分析|仅提供方案|不要开始|检查现有代码/u.test(intent)
  const nonVisual = /命令行|\bcli\b|后端接口|批量(?:压缩|转换|重命名)|图片格式转换/iu.test(intent) && !/可视化|交互界面|图形界面|海报|绘制/u.test(intent)
  const visual = !!art.length || args.visual === true || (!limited && !nonVisual && creating.test(intent) &&
    (profiles.length > 0 || /画面|视觉稿|图像|图片|海报|绘制|画一/u.test(intent)))
  if (!limited && /(?:制作|创作|交付|生成|合成).{0,12}(?:音频|音乐|配乐|歌曲|交响乐)/u.test(intent) &&
      !checks.some(c => c.kind === 'open' && c.proof === 'audio')) {
    checks.push({ kind: 'open', proof: 'audio', requirement: '听感及节奏符合用户要求',
      test: '实际听评关键段落，不能只看音轨或波形。缺少能力时标 unable，提供可播放入口。' })
  }
  if (!visual) return { visual: false }
  const animated = !limited && !staticOnly && (motion.test(text) || art.some(c => c.proof === 'video'))
  const freedom = /自由(?:创作|发挥|设计)|自行(?:选择|决定).{0,14}(?:构图|风格|视角)|有权决定|令人记住|视觉冲击|惊艳|电影感|art direction|creative freedom/iu.test(text)
  const business = !animated && !freedom && /管理系统|管理平台|管理端|后台|业务|表单|报表|审批|录入|工作台|界面整改|文案整改/u.test(text) &&
    !profiles.some(name => ['3D', '2D', '游戏与模拟', '影视', '版式'].includes(name))
  if (!art.length || (animated && creating.test(intent) && !art.some(c => c.proof === 'image'))) {
    checks.push({
      ...(/默认首屏|稳定首屏|首屏构图/u.test(text) ? { scene: 'stable' } : {}),
      kind: 'open', proof: 'image', requirement: business ? '信息准确易读、操作清晰，符合指定设计' : '实际成品符合原题的视觉重点和指定风格',
      test: business ? '在目标视口检查真实内容、状态提示和遮挡。' : '查看实际尺寸与缩略图，评价主体、光影、层次和遮挡；改版与最佳画面对照。',
    })
  }
  if (animated) {
    if (!checks.some(c => c.kind === 'hard' && c.proof === 'tool' &&
        /动态|动画|动效|运动|时序|转场|帧|镜头|播放|轨迹|motion|animation/iu.test(c.requirement + c.test))) {
      checks.push({ kind: 'hard', proof: 'tool', marker: 'motionSequence',
        requirement: '实测原题要求的运动或播放过程', test: '记录关键时刻、状态或轨迹；交互动效检查触发与中断。' })
    }
    if (!art.some(c => c.proof === 'video')) {
      checks.push({ kind: 'open', proof: 'video', requirement: '动态节奏、连续性和表现力符合创作意图',
        test: '完整观看运动过程，缺少观看能力时标 unable，留下可审阅入口。' })
    }
  }
  const direction = args.direction?.trim() || art[0]?.requirement || args.goal
  // Read the brief before the model's paraphrase: fidelity does not choose the production method.
  const reference = profiles.includes('参考还原')
  const brief = request.split('\n最新修正：').at(-1)
  const edit = /(?:原图|参考图|附图|这张图)(?:直接)?(?:为|作|当作|用作|作为)(?:背景|底[板图])|(?:直接|只)在(?:原图|这张图|附图)上|保留原图|不要重绘/u.test(brief)
  const recreate = /(?<!不要)重绘|重画|重新绘制|重建|从零绘制|不能照搬|不(?:要|得|能).{0,8}(?:原图|参考图).{0,6}(?:底板|底图|背景)|不(?:要|得)直接(?:使用|用|贴)(?:原图|参考图)/u.test(brief)
  const creative = limited ? '限定修改' : reference && edit && !recreate ? '原图编辑'
    : reference && (recreate || /还原|复刻|严格遵循|忠实再现/u.test(brief)) ? '忠实还原'
    : /布料|物理引擎|物理模拟|仿真/u.test(text) && !freedom ? '可信模拟'
      : freedom ? '开放创作' : business ? '业务界面' : '定向设计'
  return { visual, profiles: limited ? [] : profiles, limited, animated, direction, creative,
    proactive: creative === '开放创作' && !!args.complex }
}

function experiment(task) {
  if (task.creative === '忠实还原') return '先确认参考可读。严格对齐布局和配色不等于要求把原图当底板。以图为参考制作新作品时，优先用关键局部试出可独立绘制或驱动的主体，再按同尺寸对照整体；核查实现，不能只凭相似度通过。'
  if (task.creative === '原图编辑') return '按授权直接编辑原素材，先看改动区域与原图的衔接，再确认未指定部分保持原样。'
  if (task.creative === '可信模拟') return '同一输入下对照静止、受力和释放。先检查约束、形变、接触和投影是否同步；失真时隔离一个环节，核对输入、公式方向、边界值与实际画面，再决定是否调参。'
  if (task.proactive) return '先实际做两张低成本、方向不同的小样（可用同一场景切换机位与主光，或换主次和叙事视角），不做两套完整工程。保持同一目标和取景尺寸，缩小看焦点、原尺寸看关键细节，选出更符合原题的一条再精修。'
  return '方向不明时用局部样稿、灰模或关键帧检验取舍，方向成立就深入做一版。'
}

export function visualAdvice(task, blind = false) {
  if (!task.visual) return ''
  if (task.limited) return '只核查受改动影响的画面，保持原设计。'
  if (task.creative === '业务界面') return '按实际业务流程看界面。核对数据口径、空值与零值、提示是否误导，以及目标视口下的阅读顺序、操作可达性和样式一致性。不为个人偏好重新设计。'
  const selected = methods.filter(([name]) => task.profiles?.includes(name))
  const priority = task.profiles?.includes('参考还原') ? ['参考还原', '2D'] :
    task.creative === '可信模拟' ? ['游戏与模拟', '动效'] : []
  selected.sort(([a], [b]) => Number(priority.includes(b)) - Number(priority.includes(a)))
  const focus = selected.map(([name, , method]) => name + '：' + method)
  const judgment = '直接对照原话，检查是否用更容易做到的替代品冒充目标，再看专业质量，最后看有无鲜明表达。指出应保留的优势、最妨碍目标的一处及修正后如何验证，不用总分抵消硬伤。'
  if (blind) return [
    judgment,
    '独立盲审：先看实际画面再看报告。第一眼记住什么？遮住文案主体是否成立？按构图、光色、造型材质、信息交互、情绪完成度，找出最影响用途的一处。',
    '区分实际看到的缺陷和猜测的原因，给出能区分不同原因的最小验证。若方向本身不成立，给出不同构思；无实质缺口不按个人偏好返工。',
    ...focus.slice(0, 2),
  ].join('\n')
  return [
    '创作意图：' + task.direction + '。确定主角、情绪、阅读顺序、记忆点和一项明确不做的干扰，尊重用户给定风格。',
    judgment, experiment(task),
    '在可用材料中找可借鉴的表现手法。做一次减法对照，看去掉次要高光、装饰或运动后主体是否更鲜明。大改前保留可恢复副本，完整工程或二进制另存到授权路径。',
    ...focus,
    task.animated && '从冷启动记录渲染器 renderer 及连续帧相对启动时刻 frameTimesMs=[…]，检查初始化是否吞掉开场；另测稳定段 steadyFrameTimesMs、转场和中断，记录 canvas=[宽,高]、css=[显示宽,高] 和 dpr。软件渲染不代替硬件性能结论。',
  ].filter(Boolean).join('\n')
}

export function qualityAdvice(task) {
  const goal = task.goal
  const advice = []
  if (/研究|调研|调查|论证|文献/u.test(goal)) advice.push('核对原始来源、时间和适用条件，找能推翻结论的证据，分开事实与推断。')
  if (/数据分析|统计|预测|报表/u.test(goal)) advice.push('回溯原始口径、单位、异常值和分母；换一个合理假设，看结论是否改变。')
  if (/写作|(?:写|撰|交付|编制|起草|制作|改进|润色|优化|编辑|改写).{0,16}(?:文章|文案|演讲稿|报告|说明书|文档)/u.test(goal)) advice.push('从读者要做的决定出发，首段给判断，用具体细节换掉套话，删去重复论证。')
  if (/音频|音乐|交响乐|配乐|歌曲/u.test(goal)) advice.push('按乐段比较主题发展、节奏与动态；实测削波和静音段，主观听感另验。')
  if (!task.visual && /开发|实现|编程|修复|重构|脚本|软件|接口|插件/u.test(goal)) advice.push('先用最小输入复现，再从真实调用入口验证主路径和关键失败分支；检查旧调用兼容性、性能瓶颈和能删掉的复杂度。')
  return advice.slice(0, 2).join('\n')
}

export function iterationAdvice(task, args) {
  if (!task.visual || task.limited || task.creative === '业务界面') return ''
  const rethink = args.decision === 'reroute' || task.stagnant >= 2
  if ((rethink || args.decision === 'fix') && ['忠实还原', '原图编辑', '可信模拟'].includes(task.creative)) return experiment(task)
  if (rethink) return '如果多轮微调无收益，换构图、光线组织或叙事视角做小样，而非继续堆特效。'
  if (args.decision === 'fix' || args.contrast?.verdict === 'mixed') {
    return '先修影响最大的层次。试着降低次要亮点、标签密度或持续运动，用同尺寸前后稿确认主体更清楚且没有丢失必要信息。'
  }
  return ''
}

// Require an actual handoff only for deliverables, not for a discussion or a local investigation.
export function deliveryMethod(request, goal) {
  const intent = goal + '\n' + request.split('\n最新修正：').at(-1)
  if (!creating.test(intent) || narrow.test(intent) ||
      /只讨论|只读|仅分析|仅提供方案|不要(?:运行|执行|测试)|禁止(?:运行|执行|测试)|不允许运行|不要开始|do not (?:run|test)/iu.test(intent)) return ''
  if (/游戏|可玩|\bgame\b/iu.test(intent)) return '从交付入口启动，实际操作核心玩法并核对反馈。'
  if (/(?:直接打开|单文件|双击).{0,12}html|html.{0,12}(?:直接打开|单文件|双击)/iu.test(intent)) {
    return '按用户方式直接打开最终 HTML，离线实测关键交互；不能只用开发服务器验证。'
  }
  if (/网站|网页|页面|大屏|前端|仪表盘|交互界面|web ?app|dashboard|\bhtml\b/iu.test(intent)) {
    return '从交付目录按说明重新打开最终网页，验证加载及关键操作。临时地址不能作为唯一入口；需要服务时给出可复用启动方式。'
  }
  if (/命令行|\bcli\b|可执行脚本/iu.test(intent)) return '按交付说明执行实际命令，核对退出状态和输出。'
  if (/桌面应用|桌面程序|客户端软件|可执行程序/iu.test(intent)) return '从用户入口启动最终程序，验证主要操作。'
  if (/ppt|幻灯片|演示文稿|excel|word文档|pdf|docx|xlsx/iu.test(intent)) return '实际打开最终文件，核对完整性、关键内容和排版。'
  if (/短片|(?:制作|生成|交付|创作).{0,12}(?:音频|视频|音乐|配乐)|\.(mp4|wav|mp3)\b/iu.test(intent)) return '实际解码或播放最终文件，核对时长、轨道及用户指定规格。'
  if (/研究报告|调研报告/u.test(intent)) return '沿报告中的关键结论回查原始依据，确认读者能据此作出所需判断。'
  return ''
}

export function candidateAdvice(task, entry) {
  if (!task.visual || task.limited) return ''
  const size = entry?.dimensions ? '当前观察尺寸 ' + entry.dimensions + '，注意与交付尺寸的差异。' : ''
  if (task.creative === '业务界面') return size + visualAdvice(task)
  const methods = task.profiles || []
  const test = ['忠实还原', '原图编辑', '可信模拟'].includes(task.creative) ? experiment(task) : methods.includes('参考还原') ? '只对照用户要求借鉴的特征，不照搬无关细节。'
    : methods.includes('3D') ? '若主体不清，固定模型只试机位或曝光，比较轮廓和遮挡。'
      : methods.includes('动效') ? '检查起止与转折时刻、速度和帧间跳变，不凭静帧判断节奏。'
        : '看缩小后第一眼的焦点及原尺寸细节，优先删减干扰。'
  const state = entry?.scene ? '核对画面状态 ' + entry.scene + ' 和目标视口。' : '确认这是成品的目标状态与视口，记录实际所见；文件名不能证明画面内容。'
  return size + state + '先看第一眼与整体构图，再看光色、造型材质、信息交互和情绪。' + test +
    '缩略图或模糊灰度图定位视觉竞争，局部放大复查。尝试删减干扰，同条件择优；没有实质收益就收尾。'
}
