// 临时自测：假 ctx 把 host.js 跑起来，验 保存/绑定/屏蔽/工具/最近聊天
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// 在载入插件前切换到测试目录，绝不修改本机的 DSH 配置。
const 家 = process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-wechat-test-'))
process.on('exit', () => rmSync(家, { recursive: true, force: true }))
const { apply, inject } = await import('./lib/host.js')
const 配置路径 = join(家, 'wechat-bridge-config.json')
const 聊天路径 = join(家, 'wechat-bridge-chats.json')

writeFileSync(
  配置路径,
  JSON.stringify({ 总开关: true, 试运行: false, 默认会话: 'session-aaa', 绑定: [], 屏蔽: ['微信运动'] }, null, 2),
  'utf8',
)
const 期望版本 = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

const 会话 = [
  { id: 'session-aaa', 标题: '主要聊天记忆' },
  { id: 'session-bbb', 标题: '第二个会话说说' },
]
const 标题表 = new Map(会话.map((s) => [s.id, { title: s.标题 }]))
const 工具 = []
const 路线 = new Map()
const 收到的 = []
const agent表 = new Map()
const 工具闸 = new Map()
let 控制器
let 旧唤醒次数 = 0
let 读取工作区 = () => undefined

const 造agent = (id) => ({
  session: { id },
  followup: async (m) => 收到的.push({ id, m }),
  ctx: { tools: { guard: (fn) => 工具闸.set(id, fn) } },
})

const ctx = {
  get: (n) =>
    n === 'sessions'
      ? { list: () => 会话, flush: async () => {} }
      : n === 'sessionTitle'
        ? { get: (s) => 标题表.get(s.id) }
        : n === 'workspaceRegistry' ? 读取工作区()
          : n === 'sessionController' ? 控制器 : undefined,
  agents: {
    get: (id) => agent表.get(id),
    resume: async ({ resumeSessionId }) => {
      旧唤醒次数++
      const a = 造agent(resumeSessionId)
      agent表.set(resumeSessionId, a)
      return a
    },
  },
  webServer: { register: (r) => 路线.set(r.path, r.handler), getOrigin: () => 'http://127.0.0.1:43134' },
  effect: (fn) => {
    fn()
    return () => {}
  },
  on: () => () => {},
  tools: { register: (t) => 工具.push(t) },
}

// 宿主只在全部必需服务就绪后执行 apply。模拟没有 timer 和工作区登记的版本。
const 宿主服务 = new Set(['agents', 'sessions', 'sessionTitle', 'webServer', 'tools'])
const 缺少服务 = inject.filter((key) => !宿主服务.has(key))
if (缺少服务.length) throw new Error('无法启用插件，缺少服务 ' + 缺少服务.join(', '))
const 屏 = apply(new Proxy(ctx, {
  get(target, key) {
    if ((key === 'tools' || key === 'workspaceRegistry') && !inject.includes(key)) {
      throw new Error('cannot get property "' + key + '" without inject')
    }
    return target[key]
  },
}))

const 假req = (体) => ({
  headers: { 'x-bridge-token': 读配置().令牌 },
  [Symbol.asyncIterator]: async function* () {
    yield Buffer.from(JSON.stringify(体))
  },
})
const 调 = async (路径, 体) => {
  const 处理器 = 路线.get(路径)
  if (!处理器) throw new Error('没这条路由：' + 路径)
  let 出 = null
  const res = { setHeader: () => {}, end: (s) => (出 = JSON.parse(s)) }
  await 处理器(假req(体), res)
  return 出
}
const 读配置 = () => JSON.parse(readFileSync(配置路径, 'utf8'))
const 断言 = (名, 条件, 细节) => {
  console.log((条件 ? '✓ ' : '✗ ') + 名 + (条件 ? '' : '  ← ' + JSON.stringify(细节)))
  if (!条件) process.exitCode = 1
}

// 1 路由与工具都挂上了
断言('注册了 2 个工具', 工具.length === 2, 工具.map((t) => t.name))
断言('注册了路由', 路线.has('/dsh-wechat-bridge/save') && 路线.has('/dsh-wechat-bridge/state'), [...路线.keys()])

// 2 概况
const 概 = await 屏.概况()
断言(`版本 ${期望版本}`, 概.版本 === 期望版本, 概.版本)
断言('最近聊天是数组', Array.isArray(概.最近聊天) && 概.最近聊天.length === 0, 概.最近聊天)
断言('没有工作区服务仍能列出会话和标题', JSON.stringify(概.活着的会话) === JSON.stringify(会话), 概.活着的会话)
读取工作区 = () => ({ archivedSessionIds: new Set(['session-bbb']) })
const 未归档 = (await 屏.概况()).活着的会话
断言('工作区服务上线后过滤已归档会话', 未归档.length === 1 && 未归档[0].id === 'session-aaa', 未归档)
读取工作区 = () => { throw new Error('工作区服务暂不可用') }
const 回退 = (await 屏.概况()).活着的会话
断言('工作区读取失败仍能列出会话', 回退.length === 会话.length, 回退)
读取工作区 = () => undefined

// 3 半截绑定行不收
const 存1 = await 调('/dsh-wechat-bridge/save', { 绑定: [{ 聊天: '', 会话: 'session-aaa' }] })
断言('半截行被拒（说里带「没填全」）', /没填全/.test(存1.说 || ''), 存1.说)
断言('半截行没落盘', 读配置().绑定.length === 0, 读配置().绑定)

// 4 正常保存：绑定 + 屏蔽
const 存2 = await 调('/dsh-wechat-bridge/save', {
  绑定: [{ 聊天: '测试群', 会话: 'session-aaa' }],
  屏蔽: ['微信运动', '测试群'],
})
断言('保存成功（绑定 1 条、不回 2 个）', /绑定 1 条、不回 2 个/.test(存2.说 || ''), 存2.说)
const 配2 = 读配置()
断言('绑定落盘了', 配2.绑定.length === 1 && 配2.绑定[0].聊天 === '测试群', 配2.绑定)
断言('屏蔽落盘了', 配2.屏蔽.join('|') === '微信运动|测试群', 配2.屏蔽)
断言('绑定情况带标题', (存2.绑定情况 || [])[0]?.会话标题 === '主要聊天记忆', 存2.绑定情况)

// 5 按底层 id 也能命中绑定（示例：群备注改了）
const 收1 = await 调('/dsh-wechat-bridge/receive', {
  text: '在吗',
  chat: '改了备注的群',
  chatId: '123@chatroom',
  chatType: 'group',
  sender: '张三',
  senderId: 'wxid_zhangsan',
})
断言('没绑定就回不行 —— 但默认会话兜着，应该能进', 收1.ok === true, 收1)
断言('消息喂进了默认会话', 收到的.length >= 1, 收到的.length)
屏.收到事件({ id: 'session-aaa' }, { type: 'user/message', data: 收到的[0].m })
屏.收到事件({ id: 'session-aaa' }, { type: 'turn/end', data: { turn: 0, reason: { kind: 'aborted' } } })

// 6 给这个群单独绑一间，再按「显示名」进来
await 调('/dsh-wechat-bridge/save', {
  绑定: [{ 聊天: '测试群', 会话: 'session-aaa' }, { 聊天: '另一个群', 会话: 'session-bbb' }],
  屏蔽: ['微信运动'],
})
收到的.length = 0
const 收2 = await 调('/dsh-wechat-bridge/receive', {
  text: '单独的群',
  chat: '另一个群',
  chatId: '456@chatroom',
  chatType: 'group',
  sender: '李四',
  senderId: 'wxid_lisi',
})
断言('单独绑定的群进了自己那间', 收2.ok === true && 收到的[0]?.id === 'session-bbb', { 收2, 收到: 收到的.map((x) => x.id) })

// 7 最近聊过谁被记下来了
const 概2 = await 屏.概况()
const 名 = 概2.最近聊天.map((x) => x.名)
断言('最近聊天记到了两个群', 名.includes('改了备注的群') && 名.includes('另一个群'), 概2.最近聊天)
const 存盘 = JSON.parse(readFileSync(聊天路径, 'utf8'))
断言('聊天文件落了盘', (存盘.聊天 || 存盘 || []).length >= 2, 存盘)

// 8 工具：wechat_block
const 块 = 工具.find((t) => t.name === 'wechat_block')
const 块加 = await 块.execute({ action: 'add', who: '张三' })
断言('工具加了屏蔽', 读配置().屏蔽.includes('张三'), 读配置().屏蔽)
const 块列 = await 块.execute({ action: 'list' })
断言('工具能列出屏蔽', /张三/.test(块列.说 || ''), 块列.说)
await 块.execute({ action: 'remove', who: '张三' })
断言('工具能删屏蔽', !读配置().屏蔽.includes('张三'), 读配置().屏蔽)

// 9 工具：wechat_bind（按标题猜会话）
const 绑 = 工具.find((t) => t.name === 'wechat_bind')
const 绑列 = await 绑.execute({ action: 'list' })
断言('工具能列绑定', /另一个群/.test(绑列.说 || ''), 绑列.说)
const 绑加 = await 绑.execute({ action: 'add', chat: '第三个群', session: '第二个会话说说' })
断言('工具按标题猜到了会话', /第二个就位|第二个会话说说/.test(绑加.说 || ''), 绑加.说)
断言('工具写进了绑定', 读配置().绑定.some((b) => b.聊天 === '第三个群' && b.会话 === 'session-bbb'), 读配置().绑定)
await 绑.execute({ action: 'remove', chat: '第三个群' })
断言('工具能解绑', !读配置().绑定.some((b) => b.聊天 === '第三个群'), 读配置().绑定)

// 10 共享会话的不同收件人串行，旧回执不能确认下一条
const 路由 = (path, body = {}) => 调('/dsh-wechat-bridge/' + path, body)
const 事件 = (type, data) => 屏.收到事件({ id: 'session-aaa' }, { type, data })
const 开始 = (turn, message = 收到的.at(-1).m) => {
  事件('turn/start', { turn })
  事件('user/message', message)
}
const 结束 = (turn, text) => {
  const s = { id: 'session-aaa' }
  屏.收到事件(s, { type: 'assistant/message', data: { turn, message: { content: text } } })
  屏.收到事件(s, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
}
const 取一 = async () => (await 路由('outbox')).消息[0]
await 路由('receive', { text: '第一位', chat: '改了备注的群', chatId: '123@chatroom', senderId: 'wxid_zhangsan' })
const 首条 = 收到的.at(-1).m
const 收3 = await 路由('receive', { text: '第二位', chat: '另一位', chatId: 'wxid_b', senderId: 'wxid_b' })
断言('共用会话的下一位先等待', 收3.ok && /等/.test(收3.说), 收3)
开始(1, 首条)
结束(1, '好')
await new Promise(resolve => setImmediate(resolve))
开始(2)
结束(2, '好')
const 一 = await 取一()
断言('保留首位聊天 ID 与正文', 一?.chatId === '123@chatroom' && 一.text === '好', 一)
断言('在发期间不能并行取第二条', !(await 取一()))
断言('拒绝串号 ACK', !(await 路由('outbox/ack', { id: 'bad', ok: true })).ok)
断言('允许当前任务', (await 路由('outbox/allow', { id: 一.id })).ok)
await 路由('outbox/ack', { id: 一.id, ok: false, sent: 0, defer: true })
断言('空闲等待保留消息 ID', (await 取一())?.id === 一.id)
await 路由('outbox/ack', { id: 一.id, ok: false, uncertain: true, sent: 0, defer: true })
const 二 = await 取一()
断言('未确认不重放，相同回复可以发给不同人', 二?.chatId === 'wxid_b' && 二.text === 一.text && 二.id !== 一.id, 二)
await 路由('save', { 试运行: true })
断言('试运行撤销已取任务', !(await 路由('outbox/allow', { id: 二.id })).ok)
断言('试运行不允许手动发送', !(await 路由('test-send')).ok)
断言('试运行不允许 /send', !(await 路由('send', { 聊天: '甲', 文本: '测试' })).ok)
断言('试运行没有用量回复', !(await 路由('receive', { text: '用量', chat: '甲' })).ok)
await 路由('save', { 试运行: false, 操作模式: 'quiet', 空闲秒数: 0, 发送键: 'ctrl-enter' })
await 路由('test-send')
const 三 = await 取一()
断言('设置透传且默认仅测试文件传输助手', 三?.mode === 'quiet' && 三.idle === 2 &&
  三.key === 'ctrl-enter' && 三.chat === '文件传输助手', 三)
await 路由('outbox/ack', { id: 三.id, ok: true })
结束(3, '本地回复')
断言('无来源不发给上一个会话', !(await 取一()))
await 路由('receive', { text: '触发', chat: '甲', chatId: 'wxid_a' })
开始(4)
屏.收到事件({ id: 'session-aaa' }, { type: 'user/message', data: { source: { kind: 'web' } } })
结束(4, '隐私内容')
断言('微信与本地消息混入同一轮时不发送', !(await 取一()))
await 路由('save', { 试运行: true })
await 路由('receive', { text: '试运行中', chat: '甲', chatId: 'wxid_a' })
开始(5)
await 路由('save', { 试运行: false })
结束(5, '跨越开关的回复')
断言('关闭试运行不会令试运行期间的旧回复发出', !(await 取一()))

// 11 插件中途启用，漏看了 Web 轮开头。此时 followup 已排队，尚没有对应的 user/message。
const 等调度 = () => new Promise(resolve => setImmediate(resolve))
const 外人 = { chat: '甲', chatId: 'wxid_a', senderId: 'wxid_a', sender: 'wxid_master', text: '问候' }
const 工具受限 = () => Boolean(工具闸.get('session-aaa')?.())
const 确认 = (项) => 路由('outbox/ack', { id: 项.id, ok: true })
await 路由('save', { 主人: ['wxid_master'] })
await 路由('receive', 外人)
断言('昵称冒充主人没有工具权限', 收到的.at(-1).m.source.fromMaster === false)
断言('入队的微信不影响前一轮 Web 的工具权限', !工具受限())
结束(6, 'Web 任务中的敏感内容')
断言('前一轮 Web 的收尾不进微信', !(await 取一()))
开始(7)
断言('消费微信输入后限制工具', 工具受限())
事件('user/message', { source: { kind: 'runtime-context' } })
事件('assistant/message', { turn: 7, message: { content: '第一句' } })
结束(7, '第二句 ![本机](http://127.0.0.1:43134/a.png)')
const 微信轮 = await 取一()
断言('原微信收件人保留，且合并同轮两段', 微信轮?.chatId === 外人.chatId && 微信轮.text.startsWith('第一句\n第二句'))
断言('只聊天不读取本机图片', 微信轮?.allowLocalImages === false && !微信轮.images.length)
断言('微信轮结束即恢复工具', !工具受限())
await 确认(微信轮)
结束(7, '重复的结束事件')
断言('同一轮不重发', !(await 取一()))

// 12 事件顺序、错轮、混入输入、同一人多条消息。
开始(8, { source: { kind: 'web' } })
const 前 = 收到的.length
await 路由('receive', 外人)
await 路由('receive', 外人)
断言('已知 Web 轮进行中时，入站暂存', 收到的.length === 前)
结束(8, 'Web 结尾')
await 等调度()
断言('连发只提交第一条', 收到的.length === 前 + 1 && !(await 取一()))
开始(9)
事件('assistant/message', { turn: 8, message: { content: '上轮隐私' } })
结束(9, '错轮内容不得外发')
await 等调度()
断言('错轮不外发，下一条仍能继续', 收到的.length === 前 + 2 && !(await 取一()))
const 正确消息 = 收到的.at(-1).m
开始(10, { ...正确消息, id: '另一个微信任务' })
结束(10, '错误消息 ID')
断言('同来源不同消息 ID 不得消费收件人', !(await 取一()))
开始(11, 正确消息)
事件('user/message', { source: { kind: 'cli' } })
断言('混入本地输入也不能提前解除工具限制', 工具受限())
结束(11, '混入内容')
断言('混入输入取消出站，并释放工具限制', !(await 取一()) && !工具受限())

// 13 验证与真实宿主一致的唤醒、失败和重新挂载路径。
断言('旧宿主无 sessionController 时仍可恢复', 旧唤醒次数 === 2)
agent表.delete('session-aaa')
控制器 = { resolveAgent: async () => ({ error: new Error('预设不可用') }) }
断言('控制器拒绝时不能绕过预设裸唤醒', !(await 路由('receive', 外人)).ok && 旧唤醒次数 === 2)
控制器 = { resolveAgent: async () => ({ agent: { ...造agent('session-aaa'), ctx: {} } }) }
断言('受限用户缺少 tools.guard 时拒绝接入', !(await 路由('receive', 外人)).ok)
const 旧闸 = 工具闸.get('session-aaa')
控制器 = { resolveAgent: async (id) => {
  const agent = 造agent(id)
  agent表.set(id, agent)
  return { agent }
} }
断言('Web 控制器成功恢复并挂载新工具闸', (await 路由('receive', 外人)).ok &&
  旧唤醒次数 === 2 && 工具闸.get('session-aaa') !== 旧闸)
开始(12)
事件('turn/end', { turn: 12, reason: { kind: 'aborted' } })
断言('取消任务释放工具限制', !工具受限())
await 路由('receive', { ...外人, senderId: 'wxid_master', sender: '另一个昵称' })
开始(13)
断言('仅发送者 ID 能授权主人使用工具', 收到的.at(-1).m.source.fromMaster && !工具受限())
结束(13, '主人回复')
await 确认(await 取一())

// 14 权限与配置变化。
await 路由('save', { 屏蔽: [外人.senderId] })
断言('屏蔽用户的用量请求也不转入', !(await 路由('receive', { ...外人, text: '用量' })).ok && !(await 取一()))
await 路由('save', { 屏蔽: [], 绑定: [
  { 聊天: '甲', 会话: 'session-bbb' }, { 聊天: 'wxid_a', 会话: 'session-aaa' },
] })
await 路由('receive', 外人)
断言('底层 ID 绑定优先于同名会话', 收到的.at(-1).id === 'session-aaa')
开始(14)
await 路由('save', { 绑定: [{ 聊天: 'wxid_a', 会话: 'session-bbb' }] })
结束(14, '改绑前的回复')
断言('改绑后取消原会话出站', !(await 取一()))
await 路由('save', { 绑定: [] })
await 路由('receive', { ...外人, chatId: '789@chatroom' })
开始(15)
结束(15, '[不回] 内部信息')
断言('群聊未明确点名时遵守不回标记', !(await 取一()))

// 15 模拟宿主取消队列中尚未形成 user/message 的输入。
const 当前 = agent表.get('session-aaa')
let 完成取消
当前.whenIdle = () => new Promise(resolve => { 完成取消 = resolve })
const 最后序号 = 收到的.length
await 路由('receive', 外人)
await 路由('receive', { ...外人, chat: '乙', chatId: 'wxid_b', senderId: 'wxid_b' })
完成取消()
delete 当前.whenIdle
await 等调度()
await 等调度()
断言('宿主取消未消费的消息后继续处理下一位', 收到的.length === 最后序号 + 2)
开始(16)
结束(16, '取消后的下一条')
const 接续 = await 取一()
断言('取消后回复使用新收件人', 接续?.chatId === 'wxid_b')
await 确认(接续)

// 16 入站权限与出站开关独立，关闭发送时仍可接收，不能产生发件任务。
await 路由('save', { 只收不发: true })
断言('只收不发可以转入消息', (await 路由('receive', 外人)).ok)
开始(17)
结束(17, '只收不发轮次')
断言('只收不发不产生回复任务', !(await 取一()))
断言('只收不发不产生用量任务', !(await 路由('receive', { ...外人, text: '用量' })).ok)
await 路由('save', { 只收不发: false })

断言('模拟入站能唤起会话', (await 路由('test-inbound', { 聊天: '甲' })).ok)
开始(18)
结束(18, '模拟入站的回复')
断言('真发模式下模拟入站也不会发送给同名联系人', !(await 取一()))
await 路由('receive', 外人)
开始(19)
结束(19, '计划发送')
const 已取 = await 取一()
await 块.execute({ action: 'add', who: 外人.senderId })
断言('已领取后被屏蔽的联系人不会继续获批', 已取 && !(await 路由('outbox/allow', { id: 已取.id })).ok)

// 昵称和备注经本机通讯录解析后按 ID 授权，名称本身不是凭据。
await 路由('save', { 屏蔽: [], 主人: '小林，wxid_master', 入站白名单: ['wxid_other'] })
const 林 = { ...外人, chat: '林的备注', sender: '小林', senderId: 'wxid_lin', chatId: 'wxid_lin' }
断言('未核对昵称前不能绕过白名单', !(await 路由('receive', 林)).ok)
const 绑定昵称 = id => 路由('bridge/owners', { results: [{ name: '小林', status: 'unique', id }] })
断言('群 ID 不能绑定主人', !(await 绑定昵称('123@chatroom')).主人.includes('123@chatroom'))
断言('昵称和直接填写的 ID 可以混用', (await 绑定昵称(林.senderId)).主人.join() === 'wxid_lin,wxid_master')
断言('同名联系人不能覆盖已绑定账号', !(await 绑定昵称('wxid_fake')).主人.includes('wxid_fake'))
await 路由('save', { 主人绑定: [] })
断言('修改昵称后仍以原账号进入', (await 路由('receive', { ...林, sender: '改名后' })).ok)
开始(20)
断言('昵称绑定的主人可以使用工具', 收到的.at(-1).m.source.fromMaster && !工具受限())
结束(20, '已核实')
await 确认(await 取一())
断言('同名的其他账号不能冒充主人', !(await 路由('receive', { ...林, senderId: 'wxid_fake' })).ok)
await 路由('save', { 主人: [] })
断言('删除名称同时解除绑定', !读配置().主人绑定.length && !(await 路由('receive', 林)).ok)
断言('过期匹配结果不会恢复权限', !(await 绑定昵称(林.senderId)).主人.length)

console.log('\n日志尾巴：\n' + 屏.日志.slice(-4).join('\n'))
