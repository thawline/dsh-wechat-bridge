// 临时自测：假 ctx 把 host.js 跑起来，验 保存/绑定/屏蔽/工具/最近聊天
import * as 宿主 from './lib/host.js'
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const { apply } = 宿主

const 家 = process.env.DSH_HOME
const 配置路径 = join(家, 'wechat-bridge-config.json')
const 聊天路径 = join(家, 'wechat-bridge-chats.json')

writeFileSync(
  配置路径,
  JSON.stringify({ 总开关: true, 试运行: false, 默认会话: 'session-aaa', 绑定: [], 屏蔽: ['微信运动'] }, null, 2),
  'utf8',
)
// 上一轮留下的「最近聊天」要清掉，不然「一开始是空的」这条永远过不去
try {
  rmSync(聊天路径, { force: true })
} catch (error) {}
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

const 造agent = (id) => ({
  session: { id },
  followup: async (m) => 收到的.push({ id, m }),
  ctx: { tools: { guard: () => {} } },
})

const ctx = {
  get: (n) =>
    n === 'sessions'
      ? { list: () => 会话, flush: async () => {} }
      : n === 'sessionTitle'
        ? { get: (s) => 标题表.get(s.id) }
        : undefined,
  agents: {
    get: (id) => agent表.get(id),
    resume: async ({ resumeSessionId }) => {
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

// 假 ctx 得跟真宿主一样守规矩：没写进 inject 的服务**不许**直接取 ——
// 真 Cordis 会抛 cannot get property "x" without inject。以前这里把 tools 直接摆在
// ctx 上，于是 inject 漏了 tools 也照样跑绿，线上却两个工具静默挂不上。
const 基础 = new Set(['get', 'set', 'effect', 'on', 'emit', 'inject', 'parallel', 'logger', 'fiber', 'scope'])
const 允许 = new Set([...基础, ...(宿主.inject || [])])
const 严ctx = new Proxy(ctx, {
  get(目标, 键) {
    if (typeof 键 === 'string' && 键 in 目标 && !允许.has(键)) {
      throw new Error(`cannot get property "${键}" without inject`)
    }
    return Reflect.get(目标, 键)
  },
})

const 屏 = apply(严ctx)

const 假req = (体) => ({
  headers: {},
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
断言('inject 里声明了 tools', (宿主.inject || []).includes('tools'), 宿主.inject)
断言('注册了 2 个工具', 工具.length === 2, 工具.map((t) => t.name))
断言('注册了路由', 路线.has('/dsh-wechat-bridge/save') && 路线.has('/dsh-wechat-bridge/state'), [...路线.keys()])

// 2 概况
const 概 = await 屏.概况()
断言(`版本 ${期望版本}`, 概.版本 === 期望版本, 概.版本)
断言('最近聊天是数组', Array.isArray(概.最近聊天) && 概.最近聊天.length === 0, 概.最近聊天)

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
const 结束 = (turn, text) => {
  const s = { id: 'session-aaa' }
  屏.收到事件(s, { type: 'assistant/message', data: { turn, message: { content: text } } })
  屏.收到事件(s, { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
}
const 取一 = async () => (await 路由('outbox')).消息[0]
const 收3 = await 路由('receive', { text: '第二位', chat: '另一位', chatId: 'wxid_b', senderId: 'wxid_b' })
断言('共用会话的下一位先等待', 收3.ok && /等/.test(收3.说), 收3)
结束(1, '好')
await new Promise(resolve => setImmediate(resolve))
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
屏.收到事件({ id: 'session-aaa' }, { type: 'user/message', data: { source: { kind: 'web' } } })
结束(4, '隐私内容')
断言('微信与本地消息混入同一轮时不发送', !(await 取一()))
await 路由('save', { 试运行: true })
await 路由('receive', { text: '试运行中', chat: '甲', chatId: 'wxid_a' })
await 路由('save', { 试运行: false })
结束(5, '跨越开关的回复')
断言('关闭试运行不会令试运行期间的旧回复发出', !(await 取一()))

console.log('\n日志尾巴：\n' + String(屏.日志 || '').split('\n').slice(-4).join('\n'))
