// DSH「通到微信」· 宿主半边
//
// 做四件事：
//   1. 微信 → DSH：Python 桥接把新消息 POST 到 /dsh-wechat-bridge/receive，
//      我们把它喂进绑定好的那间会话（agent.followup），让它照常开一轮。
//   2. DSH → 微信：伙伴说完一整轮，把最后一句压进队列，
//      Python 桥接每两秒来 /outbox 取一次，用 UI 自动化发出去。
//   3. 管 Python 那半的命：建 venv、装依赖、起停进程、收日志。
//   4. 什么也不碰微信协议 —— 收是读本地库，发是驱动窗口，都在 Python 那半。
//
// ⚠ 安全默认：总开关 = 关、试运行 = 开 —— 不手动打开，一句都不会真的发到微信。

import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync, renameSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { 描述图片们 } from './vision.js'

export const name = 'wechat-bridge'

/** 宿主得给：webServer（路由 + 自己的地址）、agents（followup）、sessions / sessionTitle（挑会话）。 */
export const inject = ['agents', 'sessions', 'sessionTitle', 'webServer', 'workspaceRegistry', 'timer', 'tools']

// ---------- 常量 ----------

const 插件根 = dirname(dirname(fileURLToPath(import.meta.url)))
const 桥脚本 = join(插件根, 'bridge', 'wechat_bridge.py')
const 目录 = process.env.DSH_HOME || join(homedir(), '.dsh')
const 配置文件 = join(目录, 'wechat-bridge-config.json')
const 虚拟环境 = join(目录, 'wechat-bridge-venv')
const 路由前缀 = '/dsh-wechat-bridge'
/** 插件版本：从 package.json 读，免得跟写死的那份对不上。 */
const 插件版本 = (() => {
  try {
    // 用记事本之类的存过会带 BOM，JSON.parse 见到 BOM 直接抛错，先剥掉
    const 原文 = String(readFileSync(join(插件根, 'package.json'), 'utf8')).replace(/^\uFEFF/, '')
    return String(JSON.parse(原文).version || '0.0.0')
  } catch (error) {
    return '0.0.0'
  }
})()
const 日志上限 = 80
const 进程日志上限 = 200
const 依赖包 = 'wechatauto-replica'
/**
 * 控件不可用时可选用 Windows OCR。运行环境自带 winsdk，手动安装允许仅用二进制轮子。
 */
const 核心依赖 = ['uiautomation', 'pywin32', 'pyperclip', 'Pillow>=11.2.1', 'psutil', 'colorama', 'cryptography', 'numpy', 'zstandard']

const 默认配置 = {
  总开关: false,
  试运行: true,
  操作模式: 'auto',
  空闲秒数: 4,
  发送键: 'enter',
  默认会话: '',
  绑定: [],
  令牌: '',
  解释器: '',
  /** 看图：微信里发来的图片 / 表情包，先让视觉模型看一遍 */
  看图: true,
  视觉密钥: '',
  视觉模型: 'deepseek-flash',
  视觉地址: 'https://api.deepseek.com',
  视觉备用密钥: '',
  视觉备用模型: 'glm-4v-flash',
  视觉备用地址: 'https://open.bigmodel.cn/api/paas/v4',
  /** 群消息进 DSH 时，往前带几条上下文（0 = 不带） */
  群上下文条数: 6,
  /** 把群聊记成日记（按天一个文件） */
  日记: true,
  日记目录: '',
  /** 可填 ID、微信昵称和备注。昵称在本机通讯录中唯一匹配后固定到个人账号。 */
  主人: [],
  主人绑定: [],
  /** 主人的微信显示名 —— 主动搭话要发私聊时用它 */
  主人显示名: '',
  /** 这些名字（会话名或发送者昵称）不回复、也不读 */
  屏蔽: ['微信运动', '微信团队', '微信支付', '服务通知', '订阅号消息', '折叠的群聊'],
  /** 同一个群两条回复之间至少隔几秒（0 = 不限） */
  群回复间隔秒: 30,
  /** 同一个群每小时最多接几次（0 = 不限） */
  群每小时上限: 6,
  /** 只有主人能让它动电脑；外人只能聊天（工具会被硬拦） */
  外人只能聊天: true,
  /** 入站白名单：空 = 谁都能发进来；填了只有名单里的人能触发一轮（主人永远放行） */
  入站白名单: [],
  /** 用量折算成钱：元 / 百万 tokens（默认按 DeepSeek 官方价，设置里能改） */
  价_缓存读: 0.025,
  价_输入: 3,
  价_输出: 6,
}

// ---------- 小工具 ----------

const 空轮 = (轮号) => ({ 轮号, 文本: '', 图: [], 来源: '', 地址: null, 冲突: false, 受限: false })

const 掐短 = (s, n = 60) => {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

const 会话键 = (id) => String(id == null ? '' : id).trim().replace(/^session-/, '')

const 环形 = (arr, 上限) => {
  if (arr.length > 上限) arr.splice(0, arr.length - 上限)
  return arr
}

const 时间戳 = () => new Date().toLocaleTimeString('zh-CN', { hour12: false })

const 串们 = (v) => {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean)
  return String(v == null ? '' : v)
    .split(/[,，\n]/)
    .map((x) => x.trim())
    .filter(Boolean)
}

export function apply(ctx) {
  const 日志 = []
  const 记账 = (t) => {
    日志.push(`[${时间戳()}] ${String(t)}`)
    环形(日志, 日志上限)
    try {
      ctx.logger?.info(`wechat-bridge: ${t}`)
    } catch (error) {}
    try {
      appendFileSync(join(目录, 'wechat-bridge-host.log'), `[${时间戳()}] ${String(t)}\n`)
    } catch (error) {}
  }

  // ---------- 配置 ----------

  /** 价格这类数字：非法 / 负数就回默认 */
  const 数 = (v, 默认) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : 默认
  }

  const 归一化 = (o) => {
    const 原 = o && typeof o === 'object' ? o : {}
    const 绑定 = Array.isArray(原.绑定)
      ? 原.绑定
          .filter((x) => x && x.聊天 && x.会话)
          .map((x) => ({ 聊天: String(x.聊天).trim(), 会话: String(x.会话).trim() }))
      : []
    const 主人 = [...new Set(串们(原.主人))]
    const 主人绑定 = Array.isArray(原.主人绑定)
      ? 原.主人绑定.filter(x => 主人.includes(x?.名称) && 可查名称(x.名称) && 个人账号(x.id))
        .map(({ 名称, id }) => ({ 名称, id }))
      : []
    const 按聊天 = new Map()
    for (const b of 绑定) 按聊天.set(b.聊天, b)
    return {
      总开关: 原.总开关 === true,
      试运行: 原.试运行 !== false,
      只收不发: 原.只收不发 === true,
      逐条确认: 原.逐条确认 === true,
      出站白名单: 串们(原.出站白名单),
      出站文字过滤: 串们(原.出站文字过滤),
      点名别名: 串们(原.点名别名),
      活跃群: 串们(原.活跃群),
      操作模式: ['auto', 'quiet', 'foreground'].includes(原.操作模式) ? 原.操作模式 : 'auto',
      空闲秒数: Math.max(2, Math.min(60, Math.round(数(原.空闲秒数 ?? 4, 4)))),
      发送键: 原.发送键 === 'ctrl-enter' ? 'ctrl-enter' : 'enter',
      默认会话: String(原.默认会话 || '').trim(),
      绑定: [...按聊天.values()],
      令牌: String(原.令牌 || '').trim(),
      解释器: String(原.解释器 || '').trim(),
      看图: 原.看图 !== false,
      视觉密钥: String(原.视觉密钥 || '').trim(),
      视觉模型: String(原.视觉模型 || 'deepseek-flash').trim() || 'deepseek-flash',
      视觉地址: String(原.视觉地址 || 'https://api.deepseek.com').trim().replace(/\/+$/, ''),
      视觉备用密钥: String(原.视觉备用密钥 || '').trim(),
      视觉备用模型: String(原.视觉备用模型 || 'glm-4v-flash').trim() || 'glm-4v-flash',
      视觉备用地址: String(原.视觉备用地址 || 'https://open.bigmodel.cn/api/paas/v4')
        .trim()
        .replace(/\/+$/, ''),
      群上下文条数:
        原.群上下文条数 == null ? 6 : Math.max(0, Math.min(50, Number(原.群上下文条数) || 0)),
      日记: 原.日记 !== false,
      日记目录: String(原.日记目录 || '').trim(),
      主人,
      主人绑定,
      屏蔽: 原.屏蔽 == null ? [...默认配置.屏蔽] : 串们(原.屏蔽),
      群回复间隔秒: 原.群回复间隔秒 == null ? 30 : Math.max(0, Number(原.群回复间隔秒) || 0),
      群每小时上限: 原.群每小时上限 == null ? 6 : Math.max(0, Number(原.群每小时上限) || 0),
      外人只能聊天: 原.外人只能聊天 !== false,
      入站白名单: 串们(原.入站白名单),
      价_缓存读: 数(原.价_缓存读, 默认配置.价_缓存读),
      价_输入: 数(原.价_输入, 默认配置.价_输入),
      价_输出: 数(原.价_输出, 默认配置.价_输出),
    }
  }

  const 读配置 = () => {
    try {
      return 归一化(JSON.parse(readFileSync(配置文件, 'utf8').replace(/^\uFEFF/, '')))
    } catch (error) {
      return 归一化(默认配置)
    }
  }

  const 写配置 = (c) => {
    const 临时 = 配置文件 + '.' + randomUUID() + '.tmp'
    try {
      mkdirSync(目录, { recursive: true })
      // 只在写入时合并未知字段，避免升级抹掉扩展配置，或把未知密钥带到设置页。
      const 原 = existsSync(配置文件) ? JSON.parse(readFileSync(配置文件, 'utf8').replace(/^\uFEFF/, '')) : {}
      if (!原 || typeof 原 !== 'object' || Array.isArray(原)) throw new Error('配置不是 JSON 对象')
      if (!c.令牌) c.令牌 = randomBytes(32).toString('hex')
      writeFileSync(临时, JSON.stringify({ ...原, ...c }, null, 2), { mode: 0o600, flag: 'wx' })
      renameSync(临时, 配置文件)
      return true
    } catch (error) {
      try { unlinkSync(临时) } catch {}
      记账('配置写入失败，请检查文件权限和 JSON 格式，已保留原文件')
      return false
    }
  }

  // 标准 wxid 直接识别，旧版 ID 与名称都交给本机通讯录核对。
  function 个人账号(id) {
    return typeof id === 'string' && id.length > 0 && !/[\s@]/.test(id) && id !== 'filehelper'
  }
  function 可查名称(名称) {
    return !/^wxid_/i.test(名称) && !名称.endsWith('@chatroom') && 名称 !== 'filehelper'
  }
  const 查名状态 = new Map()
  const 主人账号 = c => [...new Set(c.主人.map(名 =>
    可查名称(名) ? c.主人绑定.find(x => x.名称 === 名)?.id : 名).filter(个人账号))]
  const 待查名称 = c => c.主人.filter(名 => 可查名称(名) && !c.主人绑定.some(x => x.名称 === 名))

  // 旧配置在注册路由前一次性升级。迁移失败时禁止桥接访问。
  if (!读配置().令牌) 写配置(读配置())

  // ---------- 用量账本：微信里谁花掉了多少 token ----------

  const 用量文件 = join(目录, 'wechat-bridge-usage.json')

  const 读用量 = () => {
    try {
      const o = JSON.parse(readFileSync(用量文件, 'utf8').replace(/^\uFEFF/, ''))
      if (o && typeof o === 'object' && o.users && typeof o.users === 'object') return o
    } catch (error) {}
    return { users: {} }
  }

  const 写用量 = (u) => {
    try {
      mkdirSync(目录, { recursive: true })
      writeFileSync(用量文件, JSON.stringify(u, null, 2), 'utf8')
      return true
    } catch (error) {
      return false
    }
  }

  const 今天键 = () => {
    const d = new Date()
    const p = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
  }

  const 空格桶 = (u) => ({
    input: Number(u && u.input) || 0,
    output: Number(u && u.output) || 0,
    cacheRead: Number(u && u.cacheRead) || 0,
    turns: Number(u && u.turns) || 0,
  })

  const 加桶 = (a, b) => ({
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    turns: a.turns + b.turns,
  })

  /** 把一条 usage 记到某人头上 */
  const 记用量 = (谁id, 谁名, usage) => {
    if (!usage) return
    const 本 = {
      input: Number(usage.inputTokens) || 0,
      output: Number(usage.outputTokens) || 0,
      cacheRead: Number(usage.cacheReadTokens) || 0,
      turns: 1,
    }
    if (!本.input && !本.output && !本.cacheRead) return
    const 账 = 读用量()
    const 人键 = String(谁id || 谁名 || 'local')
    const 人 = Object.hasOwn(账.users, 人键) ? 账.users[人键] : { name: 谁名 || '本地', days: {} }
    人.name = 谁名 || 人.name
    const 总 = 加桶(空格桶(人), 本)
    人.input = 总.input
    人.output = 总.output
    人.cacheRead = 总.cacheRead
    人.turns = 总.turns
    人.last = Date.now()
    人.days = 人.days && typeof 人.days === 'object' ? 人.days : {}
    const 日键 = 今天键()
    人.days[日键] = 加桶(空格桶(人.days[日键]), 本)
    const 日们 = Object.keys(人.days).sort()
    while (日们.length > 60) delete 人.days[日们.shift()]
    账.users[人键] = 人
    写用量(账)
  }

  const 算钱 = (配置, u) => {
    const 百万 = 1e6
    return (
      (u.input / 百万) * 配置.价_输入 +
      (u.output / 百万) * 配置.价_输出 +
      (u.cacheRead / 百万) * 配置.价_缓存读
    )
  }

  const 多少钱 = (元) => {
    if (!元) return '¥0'
    return 元 < 0.01 ? '¥' + 元.toFixed(4) : '¥' + 元.toFixed(2)
  }

  const 多少数 = (n) => {
    if (n >= 1e8) return (n / 1e8).toFixed(2) + ' 亿'
    if (n >= 1e4) return (n / 1e4).toFixed(2) + ' 万'
    return String(n)
  }

  /** 谁在问就回谁的账；主人问的时候额外带一行总计 */
  const 用量报告 = (配置, 谁id, 谁名, 全体) => {
    const 账 = 读用量()
    const 人键 = String(谁id || 谁名 || '')
    const 人 = Object.hasOwn(账.users, 人键) ? 账.users[人键] : null
    const 行 = []
    if (人) {
      const 总 = 空格桶(人)
      const 日 = 空格桶(人.days && 人.days[今天键()])
      const 名 = 人.name || 谁名 || '你'
      行.push(`${名}：累计 ${总.turns} 轮`)
      行.push(`输入 ${多少数(总.input)} / 输出 ${多少数(总.output)} / 缓存读 ${多少数(总.cacheRead)}`)
      行.push(`约 ${多少钱(算钱(配置, 总))}`)
      if (日.turns) 行.push(`今天 ${日.turns} 轮，约 ${多少钱(算钱(配置, 日))}`)
    } else {
      行.push(`${谁名 || '你'}：还没有记录`)
    }
    if (全体) {
      let 合 = { input: 0, output: 0, cacheRead: 0, turns: 0 }
      for (const k of Object.keys(账.users)) 合 = 加桶(合, 空格桶(账.users[k]))
      行.push(`全部 ${合.turns} 轮，约 ${多少钱(算钱(配置, 合))}`)
    }
    return 行.join('\n')
  }

  // ---------- 会话 ----------

  const 会话清单 = () => {
    const 出 = []
    try {
      const 归档 = new Set()
      try {
        const 登记 = ctx.workspaceRegistry || ctx.get('workspaceRegistry')
        for (const x of (登记 && 登记.archivedSessionIds) || []) 归档.add(String(x))
      } catch (error) {}
      const 会话服务 = ctx.get('sessions')
      const 标题服务 = ctx.get('sessionTitle')
      if (会话服务 && typeof 会话服务.list === 'function') {
        for (const s of 会话服务.list()) {
          if (归档.has(String(s.id))) continue
          let 标题 = ''
          try {
            const 快照 = 标题服务 && typeof 标题服务.get === 'function' ? 标题服务.get(s) : undefined
            标题 = 快照 && 快照.title ? String(快照.title) : ''
          } catch (error) {}
          出.push({ id: String(s.id), 标题 })
        }
      }
    } catch (error) {}
    return 出
  }

  const 找agent = (id) => {
    const 原 = String(id == null ? '' : id).trim()
    if (原 === '') return undefined
    const 候选 = [原]
    if (原.startsWith('session-')) 候选.push(原.slice('session-'.length))
    else 候选.push('session-' + 原)
    for (const 一个 of 候选) {
      try {
        const a = ctx.agents.get(一个)
        if (a !== undefined) return a
      } catch (error) {}
    }
    return undefined
  }

  const 唤醒会话 = async (id) => {
    // Web 宿主在 resolveAgent 内装入会话的 preset 和模型选择。控制器报错不能绕过。
    const 控制器 = ctx.get('sessionController')
    if (typeof 控制器?.resolveAgent === 'function') {
      const 结果 = await 控制器.resolveAgent(id)
      if (结果?.error) throw 结果.error
      return 结果?.agent || 找agent(id)
    }
    记账('宿主没有 sessionController，使用旧版恢复方式，可能缺少 preset 工具')
    const 结果 = await ctx.agents.resume({ resumeSessionId: id })
    return 结果?.agent || 找agent(id)
  }

  const 新id = () => {
    try {
      return randomUUID()
    } catch (error) {
      return 'wx-' + Date.now() + '-' + Math.random().toString(36).slice(2)
    }
  }

  const 提取正文 = (message) => {
    if (!message) return ''
    const c = message.content
    if (typeof c === 'string') return c
    if (!Array.isArray(c)) return ''
    return c
      .filter((x) => x && x.type === 'text' && typeof x.text === 'string')
      .map((x) => x.text)
      .join('')
  }

  /** 从消息里抽本地图片路径（附件形式的图）。 */
  const 提取图 = (message) => {
    const out = []
    const c = message && message.content
    if (!Array.isArray(c)) return out
    for (const x of c) {
      if (!x || x.type !== 'image') continue
      const 候选 = [
        x.path,
        x.localPath,
        x.filePath,
        x.attachment && (x.attachment.hostPath || x.attachment.path || x.attachment.localPath),
      ]
      for (const p of 候选) {
        if (p && typeof p === 'string' && existsSync(p)) {
          out.push(p)
          break
        }
      }
    }
    return out
  }

  /** 正文里写的 markdown 图片也算（`![x](C:\a.png)` 或本机 DSH 服务的 `http://127.0.0.1:端口/...`），并从文字里摘掉，免得发出去一串路径。 */
  const 摘markdown图 = (text) => {
    const 图 = []
    const 剩 = String(text || '').replace(/!\[[^\]]*\]\(([^)\s]+)\)/g, (m, p) => {
      let q = String(p)
      if (q.startsWith('file:///')) {
        try { q = decodeURIComponent(q.slice(8)).replace(/\//g, '\\') } catch { return m }
      }
      // 表情包插件给的是本机 HTTP 地址（127.0.0.1:端口/x-nekowhale-stickers/...），
      // 先记下来，发给微信前由 Python 那半下载成本地文件再发 —— 不然微信只会收到一行 markdown。
      if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//i.test(q)) {
        图.push(q)
        return ''
      }
      if (existsSync(q)) {
        图.push(q)
        return ''
      }
      return m
    })
    return { 文本: 剩.trim(), 图 }
  }

  // ---------- 出站队列（DSH → 微信）----------

  const outbox = []
  // followup 只把消息排到 next-turn。直到 user/message 带着相同 ID 出现，
  // 当前轮的内容、用量和工具权限都不能归到这条微信上。
  const 本轮们 = new Map()
  const 待认领 = new Map()
  const 等待转入 = new Map()
  const 待调度 = new Set()
  let 发送代次 = 0
  let 在发 = null
  const 许可发送 = (c, 项) =>
    c.总开关 && !c.试运行 && !c.只收不发 &&
    (!项.仍有效 || 项.仍有效(c)) &&
    (!c.出站白名单.length || c.出站白名单.includes(项.chatId || 项.chat)) &&
    !c.出站文字过滤.some(词 => (项.text || '').includes(词))

  const 压队列 = (项) => {
    const c = 读配置()
    清理队列(c)
    if (!项.chat || !许可发送(c, 项)) {
      记账('未入队，请检查发送开关、出站白名单或文字过滤')
      return false
    }
    if (outbox.length + Number(!!在发) >= 50) {
      记账('微信待发已满，新消息未入队')
      return false
    }
    outbox.push({ ...项, images: [...new Set(项.images || [])], 待确认: c.逐条确认 })
    return true
  }
  function 清空待发() {
    发送代次++
    等待转入.clear()
    outbox.length = 0
    在发 = null
  }
  function 清理队列(c) {
    const now = Date.now()
    if (在发 && now - 在发.start >= 120000) {
      记账('微信操作超过两分钟，结果未知，不重发')
      在发 = null
    }
    if (在发 && !许可发送(c, 在发.item)) 在发 = null
    while (outbox.length && (now - outbox[0].at >= 180000 || !许可发送(c, outbox[0]))) {
      outbox.shift()
      记账('待发消息已过期或不符合当前发送设置，已取消')
    }
  }
  function 发送状态(c) {
    清理队列(c)
    const 项 = 在发?.item || outbox[0]
    if (!项) return null
    return {
      id: 项.id, chat: 项.chat, chatId: 项.chatId || '', at: 项.at,
      状态: 在发 ? 在发.stage : 项.待确认 ? '待确认' : 项.waiting ? '等待空闲' : '排队中',
      文本: 项.待确认 ? 项.text : undefined, 图片数: 项.images.length,
      已确认: 在发?.done || 0, 总数: 在发?.total || 0,
    }
  }
  function 调度下一条(键) {
    if (待调度.has(键) || 待认领.has(键) || 本轮们.has(键) || !等待转入.has(键)) return
    待调度.add(键)
    // DSH 在派发 turn/end 之后才会退出本轮驱动，等它完成状态切换再唤起下一轮。
    setImmediate(async () => {
      待调度.delete(键)
      const 队 = 等待转入.get(键)
      if (!队?.length || 待认领.has(键) || 本轮们.has(键)) return
      const { 来, 代次 } = 队.shift()
      if (!队.length) 等待转入.delete(键)
      try {
        if (代次 !== 发送代次) return
        const 结果 = await 转入消息(来, 键)
        if (!结果.ok) 记账('转入排队消息失败：' + 结果.说)
      } catch { 记账('转入排队消息失败') }
      finally { 调度下一条(键) }
    })
  }

  const 聊天到会话 = (聊天, 聊天id, 配置) => {
    const 名 = String(聊天 == null ? '' : 聊天).trim()
    const 码 = String(聊天id == null ? '' : 聊天id).trim()
    // 绑定的左边既可以填「微信里显示的名字」，也可以填 wxid / xxx@chatroom。
    // 名字会被改备注、群里还可能有同名，所以底层那个码永远认一份 —— 填哪个都能对上。
    const 命中 = (码 && 配置.绑定.find((b) => b.聊天 === 码)) || 配置.绑定.find((b) => b.聊天 === 名)
    return (命中 && 命中.会话) || 配置.默认会话 || ''
  }

  // ---------- 收消息：微信 → DSH ----------

  // 同一间会话被回收再唤醒时，作用域和工具闸必须一起重建。
  const 挂了工具闸 = new WeakSet()

  // 不信任消息里的显示名。群聊也必须匹配成员自己的发送者 ID。
  const 是主人 = (配置, 谁id) => Boolean(谁id && 主人账号(配置).includes(谁id))
  const 被屏蔽 = (配置, 地址) => [地址.chat, 地址.chatId, 地址.sender, 地址.name]
    .some((值) => 值 && 配置.屏蔽.includes(值))
  const 允许入站 = (配置, 地址) => !被屏蔽(配置, 地址) &&
    (!配置.入站白名单.length || 是主人(配置, 地址.sender) ||
      配置.入站白名单.includes(地址.sender) || 配置.入站白名单.includes(地址.name))

  /** 给这间会话的 agent 挂一个工具闸：外人轮里任何工具调用都被拒。 */
  const 挂工具闸 = (agent, 键) => {
    if (挂了工具闸.has(agent)) return true
    try {
      const 工具 = agent.ctx && agent.ctx.tools
      if (typeof 工具?.guard !== 'function') throw new Error('宿主没有 tools.guard')
      const off = 工具.guard(() => {
        if (本轮们.get(键)?.受限) {
          return '这一轮是从微信转进来的，说话的人不是你主人 —— 只能聊天，不能调用任何工具（不能跑命令、不能读写文件、不能改设置）。'
        }
        return undefined
      })
      const 摘闸 = ctx.effect(() => () => {
        try {
          if (typeof off === 'function') off()
        } catch (error) {}
        agent.lifetimeSignal?.removeEventListener('abort', 摘闸)
        挂了工具闸.delete(agent)
      }, `wechat-bridge: 工具闸 ${键}`)
      if (typeof 摘闸 === 'function') agent.lifetimeSignal?.addEventListener('abort', 摘闸, { once: true })
      挂了工具闸.add(agent)
      return true
    } catch (error) {
      记账('挂工具闸失败：' + String((error && error.message) || error))
      return false
    }
  }


  // ---------- 最近聊过谁（设置页的「绑定」和「屏蔽」直接从这里点，不用手打名字） ----------

  const 聊天文件 = join(目录, 'wechat-bridge-chats.json')
  let 聊天缓存 = null

  const 读聊天表 = () => {
    if (聊天缓存) return 聊天缓存
    let 行 = []
    try {
      const o = JSON.parse(readFileSync(聊天文件, 'utf8').replace(/^\uFEFF/, ''))
      if (Array.isArray(o)) 行 = o
      else if (o && Array.isArray(o.聊天)) 行 = o.聊天
    } catch (error) {
      行 = []
    }
    聊天缓存 = 行.filter((x) => x && String(x.名 || '').trim())
    return 聊天缓存
  }

  const 写聊天表 = (行) => {
    聊天缓存 = 行
    try {
      mkdirSync(目录, { recursive: true })
      writeFileSync(聊天文件, JSON.stringify(行, null, 2), 'utf8')
    } catch (error) {}
  }

  /**
   * 每来一条微信消息记一笔：名字、底层 id、群还是私聊、谁说的、什么时候。
   * 设置页据此给下拉候选；改了备注也不怕对不上。
   */
  const 记最近聊天 = (名, id, 类型, 谁) => {
    const 真名 = String(名 || '').trim()
    if (!真名 || 真名 === '微信') return
    const 状 = String(类型 || '').includes('群') ? '群' : '私聊'
    const 旧 = 读聊天表().filter((x) => id && x.id ? x.id !== id : String(x.名) !== 真名)
    旧.unshift({ 名: 真名, id: String(id || '').trim(), 类型: 状, 谁: String(谁 || ''), 最后: Date.now() })
    写聊天表(旧.slice(0, 60))
  }

  const 最近聊天列 = () =>
    读聊天表()
      .slice()
      .sort((a, b) => Number(b.最后 || 0) - Number(a.最后 || 0))
      .slice(0, 40)
      .map((x) => ({ 名: String(x.名), id: String(x.id || ''), 类型: String(x.类型 || '私聊'), 最后: Number(x.最后 || 0) }))

  // ---------- 好感度（只给「不是主人」的人用） ----------
  //
  // 外人不进记忆，只留一个数字挂在 wxid 上：每说一句 +0.2，够它下次开口时「认得这个人」。
  // 数据在 ~/.dsh/wechat-affinity.json，重启、换会话都还在。

  const 好感文件 = join(目录, 'wechat-affinity.json')

  function 记好感度(id, 名) {
    let 表 = {}
    try {
      if (existsSync(好感文件)) 表 = JSON.parse(readFileSync(好感文件, 'utf8')) || {}
    } catch (error) {
      表 = {}
    }
    const 键 = id || 名 || 'unknown'
    const 旧 = Object.hasOwn(表, 键) ? 表[键] : { name: 名 || '', score: 0, n: 0 }
    if (名) 旧.name = 名
    旧.n = (旧.n || 0) + 1
    旧.score = Math.round(((旧.score || 0) + 0.2) * 10) / 10
    旧.last = Date.now()
    表[键] = 旧
    try {
      writeFileSync(好感文件, JSON.stringify(表, null, 2), 'utf8')
    } catch (error) {}
    return 旧.score
  }

  async function 转入消息(来, 排队键) {
    const 原文字 = String((来 && (来.text ?? 来.content)) || '').trim()
    const 图片们 = (Array.isArray(来 && 来.图片) ? 来.图片 : [])
      .map((x) => String(x == null ? '' : x).trim())
      .filter(Boolean)
      .slice(0, 3)
    const 聊天 = String((来 && (来.chat || 来.chatId)) || '').trim() || '微信'
    const 聊天id = String((来 && 来.chatId) || '').trim()
    const 谁 = String((来 && (来.sender || 来.nickname)) || '').trim()
    if (!原文字 && !图片们.length) return { ok: false, 说: '没有文字也没有图片（body 里给 text / 图片）' }

    const 配置 = 读配置()
    const 代次 = 发送代次
    if (!配置.总开关) return { ok: false, 说: '总开关关着 —— 去设置里打开' }

    const 谁id = String(来.senderId || 来.sender_id || '').trim()
    const 是不是群 = String(来.chatType || 来.type || '').includes('group') ||
      聊天id.endsWith('@chatroom') || 聊天.endsWith('@chatroom')
    const 地址 = {
      chat: 聊天, chatId: 聊天id, sender: 谁id, name: 谁, 代次, id: 新id(),
      点我: !是不是群 || 来.atMe === true, 仅测试: 来.仅测试 === true,
    }
    if (被屏蔽(配置, 地址)) return { ok: false, 说: '聊天或发送者已屏蔽' }
    if (!允许入站(配置, 地址)) {
      记账('入站白名单拦下一条，未转入会话')
      return { ok: false, 说: '这个发送者不在入站白名单里 —— 没有转进 DSH' }
    }

    // 「用量」直接本地查账，权限跟普通消息一致。
    const 问账的 = 原文字 && /^(用量|花费|花了多少|花了多少钱|消耗|用了多少|token|tokens)\s*$/i.test(原文字)
    if (问账的) {
      if (地址.仅测试) return { ok: true, 说: '入站测试不向微信发送用量' }
      const 报 = 用量报告(配置, 谁id, 谁, 是主人(配置, 谁id))
      if (!压队列({ id: 新id(), text: 报, images: [], chat: 聊天, chatId: 聊天id, at: Date.now(),
        allowLocalImages: false, 仍有效: c => 允许入站(c, 地址) }))
        return { ok: false, 说: '用量未发出，请检查只收不发、试运行和队列' }
      记账('用量已排队')
      return { ok: true, 说: '用量已经排进发件队列' }
    }

    if (!排队键) 记最近聊天(聊天, 聊天id, 是不是群 ? '群' : '私聊', 谁)
    const 目标 = 聊天到会话(聊天, 聊天id, 配置)
    if (!目标) return { ok: false, 说: '还没绑定会话 —— 设置里选一间「默认会话」' }
    const 键 = 会话键(目标)
    if (!键 || (排队键 && 键 !== 排队键)) return { ok: false, 说: '会话绑定已变化，取消旧消息' }

    // 在唤醒和看图之前占位。即使是同一人连发，也要分别匹配实际消费消息的轮次。
    if (待认领.has(键) || 本轮们.has(键) || (!排队键 && 等待转入.has(键))) {
      const 队 = 等待转入.get(键) || []
      if (队.length >= 30) return { ok: false, 说: '当前会话等待消息过多' }
      队.push({ 来, 代次 })
      等待转入.set(键, 队)
      return { ok: true, 说: '等上一轮结束后转入' }
    }
    待认领.set(键, 地址)
    let 已提交 = false
    try {
      let agent = 找agent(目标)
      if (!agent) {
        try {
          agent = await 唤醒会话(目标)
        } catch (error) {
          记账(`自动唤醒会话失败（${目标}）：${String(error?.message || error)}`)
        }
      }
      if (!agent || agent.lifetimeSignal?.aborted || (agent.session?.id && 会话键(agent.session.id) !== 键))
        return { ok: false, 说: `会话 ${目标} 未唤醒，请检查会话和预设` }

      let 文字 = 原文字
      if (图片们.length) {
        const 类型 = String((来 && 来.图片类型) || '图片').includes('表情') ? '表情包' : '图片'
        let 描述 = ''
        if (配置.看图 !== false) {
          try {
            描述 = await 描述图片们(图片们, 类型, 配置, 记账)
          } catch (error) {
            记账(`看图出错：${String((error && error.message) || error)}`)
          }
        }
        const 标签 = 类型 === '表情包' ? '一个表情包' : '一张图片'
        const 前缀 = 描述
          ? `[对方发来${标签}：${描述}]`
          : `[对方发来${标签}${配置.看图 === false ? '' : '，没看清内容'}]`
        const 占位 = /（发来(?:一)?(?:张|个)?(?:图片|表情包)）/
        if (文字 && 占位.test(文字)) 文字 = 文字.replace(占位, () => 前缀)
        else if (文字) 文字 = `${前缀}\n${文字}`
        else 文字 = 前缀
      }

      const 最新 = 读配置()
      if (agent.lifetimeSignal?.aborted || !最新.总开关 || 代次 !== 发送代次 || !允许入站(最新, 地址) ||
          聊天到会话(聊天, 聊天id, 最新) !== 目标)
        return { ok: false, 说: '设置或绑定已变化，取消旧消息' }
      const 主人说的 = 是主人(最新, 谁id)
      地址.受限 = 最新.外人只能聊天 && !主人说的
      if (地址.受限 && !挂工具闸(agent, 键))
        return { ok: false, 说: '无法限制工具权限，已拒绝外人消息' }

      let 文案 = (是不是群 && 谁 ? `${谁}：` : '') + 文字
      if (!主人说的) {
        const 分 = 记好感度(谁id, 谁)
        文案 = `（这条是「${谁 || '微信里的人'}」发的，不是你主人。你对他现在的总好感度是 ${分}，不用像对主人那样亲近。）\n` + 文案
      }
      await agent.followup({
        id: 地址.id,
        role: 'user',
        content: [{ type: 'text', text: 文案 }],
        source: { kind: 'wechat', fromMaster: 主人说的, sender: 谁id || 谁 || '' },
      })
      已提交 = true
      // 用户取消、预检失败等情况可能根本不会产生 user/message。
      // 等驱动退出，确认队列也没这条再释放，不能用上一个 Web 轮的 turn/end 消费它。
      if (typeof agent.whenIdle === 'function') {
        Promise.resolve().then(() => agent.whenIdle()).then(() => {
          if (待认领.get(键) !== 地址 || agent.inbox?.nextTurn?.some((m) => m.id === 地址.id)) return
          记账('宿主未接纳这条微信，未产生回复')
          待认领.delete(键)
          调度下一条(键)
        }).catch(() => 记账('无法核对宿主队列'))
      }
      try {
        if (typeof ctx.sessions?.flush === 'function') await ctx.sessions.flush(agent.session)
      } catch (error) {}
      记账(`微信消息已交给 DSH（${文字.length} 字）`)
      return { ok: true, 说: '转进去了，它会照常开一轮' }
    } catch (error) {
      return { ok: false, 说: `followup 失败：${String(error?.message || error)}` }
    } finally {
      if (!已提交 && 待认领.get(键) === 地址) {
        待认领.delete(键)
        调度下一条(键)
      }
    }
  }

  // ---------- 每一轮的归属只由真实会话事件确定 ----------

  function 收到事件(session, event) {
    const 键 = 会话键(session?.id)
    const 型 = event?.type
    if (!键 || !['turn/start', 'user/message', 'assistant/message', 'turn/end'].includes(型)) return
    const 配置 = 读配置()
    const 绑着 = 会话键(配置.默认会话) === 键 || 配置.绑定.some((b) => 会话键(b.会话) === 键)
    if (!绑着 && !本轮们.has(键) && !待认领.has(键)) return
    const d = event.data || {}
    if (型 === 'turn/start') {
      if (本轮们.has(键) && 本轮们.get(键).轮号 === d.turn) return
      本轮们.set(键, 空轮(d.turn))
      return
    }
    // DSH 0.2 的 user/message.data 是原始消息，没有 turn，沿用 turn/start。
    const 轮 = 本轮们.get(键) || 空轮(d.turn)
    if (轮.轮号 == null) 轮.轮号 = d.turn
    if (d.turn != null && 轮.轮号 !== d.turn) {
      记账('会话轮号不一致，忽略错轮事件')
      if (型 !== 'turn/end') 轮.冲突 = true
      return
    }
    if (型 === 'turn/end') {
      本轮们.delete(键)
      try {
        if (绑着 && d.reason?.kind === 'completed' && Number.isSafeInteger(d.turn) &&
            !轮.冲突 && (轮.文本 || 轮.图.length)) 投递本轮(轮, 配置, 键)
      } finally {
        调度下一条(键)
      }
      return
    }
    本轮们.set(键, 轮)
    if (型 === 'user/message') {
      const 消息 = d.message || d
      const 来源 = 消息.source?.kind
      if (来源 === 'runtime-context') return
      if (轮.来源) {
        轮.冲突 = true
        记账('本轮混入其他输入，取消自动回微信')
      }
      轮.来源 = 来源 || 'unknown'
      if (来源 === 'wechat') {
        const 地址 = 待认领.get(键)
        if (!地址 || 消息.id !== 地址.id) {
          轮.受限 = true
          轮.冲突 = true
          记账('微信消息 ID 未匹配，取消自动回复')
          return
        }
        待认领.delete(键)
        轮.地址 = 地址
        轮.受限 ||= 地址.受限
      }
      return
    }

    const 地址 = 轮.地址
    try {
      if (d.usage) 记用量(地址?.sender || '', 地址 ? 地址.name || 地址.chat : '本地（DSH 里直接聊）', d.usage)
    } catch (error) {}
    // 在微信输入被消费之前，连临时保存其他轮次的正文和附件都不需要。
    if (d.interrupted || !Number.isSafeInteger(d.turn) || (!地址 && 轮.来源 !== 'speak-up')) 轮.冲突 = true
    if (轮.冲突) return
    const 正文 = 提取正文(d.message)
    if (地址 && !地址.点我 && /\[不回\]/.test(正文)) {
      轮.冲突 = true
      return
    }
    // 只聊天的联系人不能借助手输出的 Markdown 读取本机图片或访问本地服务。
    const 摘 = 轮.受限 ? { 文本: 正文, 图: [] } : 摘markdown图(正文)
    const 文 = 摘.文本.trim()
    if (文) 轮.文本 = 轮.文本 ? 轮.文本 + '\n' + 文 : 文
    if (!轮.受限) 轮.图.push(...提取图(d.message), ...摘.图)
  }

  function 投递本轮(轮, 配置, 键) {
    const 地址 = 轮.地址
    if (!配置.总开关 || 配置.只收不发) return
    if (轮.来源 === 'wechat' && 地址) {
      if (地址.仅测试) {
        记账('入站测试已完成，未向微信发送')
        return
      }
      if (地址.代次 !== 发送代次 || !允许入站(配置, 地址) ||
          会话键(聊天到会话(地址.chat, 地址.chatId, 配置)) !== 键) {
        记账('发送设置、权限或绑定已变化，本轮取消')
      } else if (配置.试运行) {
        记账(`（试运行）该发到微信（${地址.chat}）：${轮.文本.length} 字，${轮.图.length} 张图`)
      } else if (压队列({
        id: 新id(), text: 轮.文本, images: 轮.图, allowLocalImages: !轮.受限,
        chat: 地址.chat, chatId: 地址.chatId, at: Date.now(),
        仍有效: c => 允许入站(c, 地址) && 会话键(聊天到会话(地址.chat, 地址.chatId, c)) === 键,
      })) {
        记账(`排队发到微信（${地址.chat}）：${轮.文本.length} 字，${轮.图.length} 张图`)
      }
    } else if (轮.来源 === 'speak-up' && 配置.主人显示名 && 桥进程 && !配置.试运行) {
      if (压队列({ id: 新id(), text: 轮.文本, images: [], chat: 配置.主人显示名, at: Date.now() }))
        记账('主动搭话已排队')
    }
  }

  // ---------- Python 那半 ----------

  const 进程日志 = []
  const 记进 = (t) => {
    for (const 行 of String(t).split(/\r?\n/)) {
      if (!行.trim()) continue
      进程日志.push(`[${时间戳()}] ${行}`)
    }
    环形(进程日志, 进程日志上限)
  }

  const venvPython = join(虚拟环境, 'Scripts', 'python.exe')
  const venv就绪 = () => existsSync(venvPython)

  // 插件自带的那套 Python（不需要用户装 Python 的那种分发方式）
  const 自带环境 = join(目录, 'wechat-bridge-runtime', 'python')
  const 自带python = () => {
    const p = join(自带环境, 'python.exe')
    return existsSync(p) ? p : ''
  }

  const 桥python = () => {
    const 配置 = 读配置()
    if (配置.解释器 && existsSync(配置.解释器)) return 配置.解释器
    if (venv就绪()) return venvPython
    if (自带python()) return 自带python()
    return ''
  }

  // venv 可能是残的（装到一半断了、缺 numpy）—— 光看目录在不在不够，
  // 它会盖住设置里那个本来好好的解释器，UIA 起不来还查不出原因。所以真 import 一次。
  let 选定python = ''
  const venv能用 = async () => {
    if (!venv就绪()) return false
    try {
      return await 能跑(venvPython, 'import wechatauto, numpy; print("OK")')
    } catch (error) {
      return false
    }
  }

  // 优先检查指定环境，再尝试插件 venv 和便携版。
  const 挑python = async () => {
    const 配置 = 读配置()
    if (配置.解释器 && existsSync(配置.解释器) &&
        await 能跑(配置.解释器, 'import wechatauto, numpy; print("OK")')) {
      return { py: 配置.解释器, 说: '使用指定的解释器' }
    }
    if (await venv能用()) return { py: venvPython, 说: '用插件自己的虚拟环境' }
    if (自带python()) return { py: 自带python(), 说: `虚拟环境不完整，改用插件自带的 Python：${自带python()}` }
    return { py: '', 说: '' }
  }

  let 桥进程 = null
  let 桥进程启动于 = 0
  const 装 = { 进行中: false, 步骤: '', 日志: [], 失败: '', 完成: false, 依赖就绪: false }

  const 记装 = (t) => {
    装.步骤 = t
    装.日志.push(`[${时间戳()}] ${t}`)
    环形(装.日志, 120)
    记账(t)
  }

  /** 让一个 python 跑一行代码，看它行不行（能 import 且打印 OK）。 */
  const 能跑 = (py, 代码) =>
    new Promise((resolve) => {
      execFile(py, ['-c', 代码], { timeout: 25000, windowsHide: true }, (err, stdout) => {
        resolve(!err && String(stdout).includes('OK'))
      })
    })

  const 找解释器 = () => {
    const 配置 = 读配置()
    const 候选 = []
    if (配置.解释器 && existsSync(配置.解释器)) 候选.push(配置.解释器)
    候选.push(
      'py',
      join(process.env.LOCALAPPDATA || '', 'Python', 'pythoncore-3.14-64', 'python.exe'),
      join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python313', 'python.exe'),
      join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python312', 'python.exe'),
      join(process.env.LOCALAPPDATA || '', 'Programs', 'Python', 'Python311', 'python.exe'),
      'python3',
      'python',
    )
    return new Promise((resolve) => {
      let i = 0
      const 试 = () => {
        if (i >= 候选.length) return resolve('')
        const c = 候选[i]
        i += 1
        // ⚠ 必须同时有 venv 模块 —— 嵌入式 Python（比如某些便携版）没有，用它建环境会直接失败
        execFile(
          c,
          ['-c', 'import sys, venv;print(sys.version_info[0]*100+sys.version_info[1])'],
          { timeout: 8000, windowsHide: true },
          (err, stdout) => {
            if (err) return 试()
            const 版本 = parseInt(String(stdout).trim(), 10)
            if (!Number.isFinite(版本) || 版本 < 310) return 试()
            resolve(c)
          },
        )
      }
      试()
    })
  }

  const 跑 = (命令, 参数, 标记) =>
    new Promise((resolve, reject) => {
      let 收到 = ''
      const p = spawn(命令, 参数, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } })
      p.stdout.on('data', (d) => {
        const t = String(d)
        收到 += t
        记进(`[${标记}] ` + t.trim())
      })
      p.stderr.on('data', (d) => 记进(`[${标记}] ` + String(d).trim()))
      p.on('error', (e) => reject(e))
      p.on('exit', (code) => (code === 0 ? resolve(收到) : reject(new Error(`${标记} 退出码 ${code}`))))
    })

  const 装依赖 = async () => {
    if (装.进行中) return
    装.进行中 = true
    装.依赖就绪 = false
    装.失败 = ''
    装.完成 = false
    装.日志 = []
    try {
      const 配置 = 读配置()
      const 指定 = 配置.解释器 && existsSync(配置.解释器) ? 配置.解释器 : ''

      // 已安装 wechatauto 的环境沿用原版，不升级底层驱动。
      const 现有 = 指定 || (!venv就绪() && 自带python())
      if (现有 && await 能跑(现有, 'import wechatauto;print("OK")')) {
        const 探测 = 'import numpy, zstandard, inspect; from PIL import ImageGrab; assert "window" in inspect.signature(ImageGrab.grab).parameters; print("OK")'
        if (!await 能跑(现有, 探测)) {
          记装('正在补齐长文本和图像依赖。便携运行环境若不含 pip，请换用完整的解释器。')
          await 跑(现有, ['-m', 'pip', 'install', 'numpy', 'zstandard', 'Pillow>=11.2.1'], 'pip')
          if (!await 能跑(现有, 探测)) throw new Error('缺少 numpy、zstandard 或新版 Pillow')
        }
        装.依赖就绪 = true
        装.完成 = true
        记装('已验证读取、长文本和图像组件。可点「环境自检」核对 OCR 和窗口支持。')
        return
      }

      // ② 建 venv（会挑一个带 venv 模块的解释器）
      const 解释器 = await 找解释器()
      if (!解释器) {
        装.失败 = '没找到能用的 Python（3.10 以上、且带 venv）。装一个 Python 再回来，或者去设置里填「解释器路径」'
        记装('✗ ' + 装.失败)
        return
      }
      记装(`用这个解释器建环境：${解释器}`)
      if (!venv就绪()) {
        记装('建虚拟环境…（第一次会慢一点）')
        await 跑(解释器, ['-m', 'venv', 虚拟环境], 'venv')
      } else {
        记装('虚拟环境已经有了，跳过')
      }
      记装('装依赖…这一步要下载，几分钟，别关窗口')
      await 跑(venvPython, ['-m', 'pip', 'install', '--upgrade', 'pip'], 'pip')
      await 跑(venvPython, ['-m', 'pip', 'install', '--no-deps', 依赖包], 'pip')
      await 跑(venvPython, ['-m', 'pip', 'install', ...核心依赖], 'pip')
      try {
        await 跑(venvPython, ['-m', 'pip', 'install', '--only-binary=:all:', 'winsdk'], 'pip')
      } catch {
        await 跑(venvPython, ['-m', 'pip', 'install', '--only-binary=:all:',
          ...['Foundation', 'Foundation.Collections', 'Globalization', 'Graphics.Imaging',
            'Media.Ocr', 'Storage.Streams'].map(name => 'winrt-Windows.' + name)], 'pip')
      }
      记装('验证能不能 import…')
      await 跑(venvPython, ['-c', 'import wechatauto, numpy, zstandard;print("ok")'], 'verify')
      装.依赖就绪 = true
      装.完成 = true
      记装('✅ 依赖装好了，可以启动桥接了')
    } catch (error) {
      装.失败 = String((error && error.message) || error)
      记装('✗ 装失败：' + 装.失败)
    } finally {
      装.进行中 = false
    }
  }

  let 启动中 = false
  const 启动桥接 = async () => {
    if (启动中 || 装.进行中) return { ok: false, 说: '正在准备桥接环境，请稍候' }
    启动中 = true
    try { return await 拉起桥接() } finally { 启动中 = false }
  }
  const 拉起桥接 = async () => {
    if (桥进程) return { ok: false, 说: '桥接已经在跑了' }
    const 挑 = await 挑python()
    const py = 挑.py
    选定python = py
    if (挑.说) 记账('桥接 Python：' + 挑.说)
    if (!py) {
      return {
        ok: false,
        说: '还没有能跑的 Python 环境 —— 先点「装依赖」；或者去设置里填「解释器路径」，指向一个已经装好 wechatauto 的 python.exe',
      }
    }
    if (!existsSync(桥脚本)) return { ok: false, 说: `找不到桥接脚本：${桥脚本}` }
    let origin = ''
    try {
      origin = String(ctx.webServer.getOrigin ? ctx.webServer.getOrigin() : '').replace(/\/$/, '')
    } catch (error) {}
    if (!origin) return { ok: false, 说: '拿不到 DSH 自己的地址（webServer.getOrigin 失败）' }

    const 配置 = 读配置()
    const 参数 = [桥脚本, '--dsh', origin]
    if (!配置.令牌) return { ok: false, 说: '没有可用的桥接令牌，请检查配置文件' }

    // 嵌入式 Python 在 C 盘 TEMP 上可能被拦，给它一个自家目录当临时目录
    const 临时目录 = join(目录, 'wx-tmp')
    try {
      mkdirSync(临时目录, { recursive: true })
    } catch (error) {}

    const 子进程 = spawn(py, 参数, {
      windowsHide: true,
      env: {
        ...process.env,
        DSH_HOME: 目录,
        DSH_BRIDGE_TOKEN: 配置.令牌,
        PYTHONIOENCODING: 'utf-8',
        HTTP_PROXY: '',
        HTTPS_PROXY: '',
        ALL_PROXY: '',
        TEMP: 临时目录,
        TMP: 临时目录,
      },
    })
    桥进程 = 子进程
    桥进程启动于 = Date.now()
    桥进程.stdout.on('data', (d) => 记进(String(d).trim()))
    桥进程.stderr.on('data', (d) => 记进(String(d).trim()))
    桥进程.on('exit', (code) => {
      记进(`[进程退出] code=${code}`)
      记账(`桥接进程退出了（code=${code}）`)
      if (桥进程 === 子进程) 桥进程 = null
    })
    桥进程.on('error', (e) => {
      记进(`[进程出错] ${String((e && e.message) || e)}`)
      if (桥进程 === 子进程) 桥进程 = null
    })
    记账(`桥接已启动 → ${origin}`)
    return { ok: true, 说: '启动了，看下面日志' }
  }

  const 停止桥接 = () => {
    if (!桥进程) return { ok: false, 说: '桥接没在跑' }
    清空待发()
    try {
      if (桥进程.kill()) return { ok: true, 说: '已请求停止，等待进程退出' }
    } catch {}
    return { ok: false, 说: '未能停止进程，请查看日志' }
  }

  const 桥状态 = () => ({
    venv就绪: venv就绪(),
    依赖就绪: 装.依赖就绪,
    运行中: Boolean(桥进程),
    运行秒: 桥进程 ? Math.round((Date.now() - 桥进程启动于) / 1000) : 0,
    安装: { 进行中: 装.进行中, 步骤: 装.步骤, 完成: 装.完成, 失败: 装.失败, 日志: 装.日志.slice(-40) },
    进程日志: 进程日志.slice(-80),
    虚拟环境,
    桥脚本,
    python: 选定python || 桥python(),
  })

  // ---------- HTTP ----------

  const 回 = (res, o) => {
    try {
      res.setHeader?.('content-type', 'application/json; charset=utf-8')
      res.end?.(JSON.stringify(o))
    } catch (error) {}
  }

  const 读体 = async (req) => {
    const chunks = []
    let bytes = 0
    for await (const chunk of req) {
      const b = Buffer.from(chunk)
      bytes += b.length
      if (bytes > 2 * 1024 * 1024) throw new Error('请求超过 2 MiB')
      chunks.push(b)
    }
    try {
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
      if (data && typeof data === 'object' && !Array.isArray(data)) return data
    } catch {}
    throw new Error('需要 JSON 对象')
  }

  const 查令牌 = (req) => {
    const 当前 = 读配置().令牌
    if (!当前) return false
    const h = req?.headers || {}
    const 带的 = h['x-bridge-token'] || String(h.authorization || '').replace(/^Bearer\s+/i, '')
    if (typeof 带的 !== 'string') return false
    const a = Buffer.from(带的), b = Buffer.from(当前)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  const 桥接口 = new Set(['/receive', '/bridge/owners', '/outbox', '/outbox/allow', '/outbox/ack', '/send'])
  const 读取接口 = new Set(['/state', '/outbox', '/bridge/status', '/check-update'])
  const 路线 = (路径, handler) => {
    const 后缀 = 路径.slice(路由前缀.length)
    const 桥专用 = 桥接口.has(后缀)
    // DSH 0.3 在 handler 之前做认证。管理接口始终交给桌面登录态校验。
    ctx.effect(() =>
      ctx.webServer.register({
        kind: 'exact',
        path: 路径,
        auth: 桥专用 || 后缀 === '/state'
          ? req => 查令牌(req) ? 'anonymous' : 'required'
          : 'required',
        handler: async (req, res) => {
          try {
            res.setHeader?.('cache-control', 'no-store')
            if (req.method && req.method !== (读取接口.has(后缀) ? 'GET' : 'POST')) {
              res.statusCode = 405
              return 回(res, { ok: false, 说: '请求方法不符' })
            }
            // 0.2 不识别 auth，任何版本都要在桥专用 handler 再验一遍。
            if ((桥专用 || (后缀 === '/state' && req.headers?.['x-bridge-token'] !== undefined)) && !查令牌(req)) {
              res.statusCode = 401
              return 回(res, { ok: false, 说: '桥接令牌缺少或不匹配' })
            }
            if (req.method === 'POST' && !/^application\/json\b/i.test(req.headers?.['content-type'] || '')) {
              res.statusCode = 415
              return 回(res, { ok: false, 说: '请使用 application/json' })
            }
            await handler(req, res)
          } catch (error) {
            回(res, { ok: false, 说: String((error && error.message) || error) })
          }
        },
      }),
    )
  }

  const 概况 = async () => {
    const 配置 = 读配置()
    const 清单 = 会话清单()
    const 标题表 = new Map(清单.map((x) => [会话键(x.id), x.标题 || ('…' + String(x.id).slice(-8))]))
    let origin = ''
    try {
      origin = String(ctx.webServer.getOrigin ? ctx.webServer.getOrigin() : '')
    } catch (error) {}
    return {
      ok: true,
      版本: 插件版本,
      配置: {
        ...配置,
        令牌: 配置.令牌 ? '（已设）' : '',
        视觉密钥: 配置.视觉密钥 ? '（已设）' : '',
        视觉备用密钥: 配置.视觉备用密钥 ? '（已设）' : '',
      },
      配置文件,
      DSH地址: origin,
      活着的会话: 清单,
      绑定情况: (配置.绑定 || []).map((b) => ({
        ...b,
        会话标题: 标题表.get(会话键(b.会话)) || '',
        活着: 清单.some((x) => 会话键(x.id) === 会话键(b.会话)),
      })),
      最近聊天: 最近聊天列(),
      主人识别: 配置.主人.map(名称 => {
        const id = 配置.主人绑定.find(x => x.名称 === 名称)?.id
        if (id) return { 名称, id, 状态: '已绑定' }
        if (!可查名称(名称)) return { 名称, 状态: 个人账号(名称) ? '按账号 ID 识别' : '请填写个人账号' }
        return { 名称, 状态: 查名状态.get(名称) || '等待桥接核对通讯录' }
      }),
      当前发送: 发送状态(配置),
      发送模式: 发送模式(配置),
      待发队列: outbox.length + (在发 ? 1 : 0),
      桥接: 桥状态(),
      用量: 读用量(),
      日志,
    }
  }

  // —— 桥接用 ——
  路线(`${路由前缀}/bridge/owners`, async (req, res) => {
    const { results } = await 读体(req)
    if (!Array.isArray(results)) return 回(res, { ok: false, 说: '缺少通讯录匹配结果' })
    const c = 读配置()
    const 新增 = []
    for (const 名称 of 待查名称(c)) {
      const matches = results.filter(r => r?.name === 名称)
      if (matches.length !== 1) continue
      const { status, id } = matches[0]
      if (status === 'unique' && 个人账号(id)) {
        新增.push({ 名称, id })
      } else {
        查名状态.set(名称, status === 'ambiguous' ? '有重名，请改用唯一备注或 ID'
          : status === 'missing' ? '通讯录未找到，请检查昵称或备注' : '通讯录暂不可用')
      }
    }
    if (新增.length) {
      c.主人绑定.push(...新增)
      if (!写配置(c)) return 回(res, { ok: false, 说: '未能保存主人绑定' })
      记账(`已通过本机通讯录核对并绑定 ${新增.length} 个主人名称`)
    }
    return 回(res, { ok: true, 主人: 主人账号(c) })
  })

  路线(`${路由前缀}/receive`, async (req, res) => {
    return 回(res, await 转入消息(await 读体(req)))
  })

  路线(`${路由前缀}/outbox`, async (req, res) => {
    const c = 读配置()
    清理队列(c)
    if (在发 || !outbox.length || outbox[0].待确认) return 回(res, { ok: true, 条数: 0, 消息: [] })
    const item = outbox.shift()
    在发 = { item, start: Date.now(), stage: '定位会话' }
    return 回(res, { ok: true, 条数: 1, 消息: [{
      ...item, mode: c.操作模式, idle: c.空闲秒数, key: c.发送键,
    }] })
  })

  路线(`${路由前缀}/outbox/allow`, async (req, res) => {
    const 来 = await 读体(req)
    清理队列(读配置())
    if (!在发 || 在发.item.id !== 来.id) return 回(res, { ok: false })
    if (['定位会话', '核对草稿', '准备提交', '核对回执'].includes(来.stage)) 在发.stage = 来.stage
    if (Number.isSafeInteger(来.done) && Number.isSafeInteger(来.total) && 来.done >= 0 && 来.done <= 来.total) {
      在发.done = 来.done
      在发.total = 来.total
    }
    return 回(res, { ok: true })
  })

  路线(`${路由前缀}/outbox/ack`, async (req, res) => {
    const 来 = await 读体(req)
    清理队列(读配置())
    if (!在发 || 来.id !== 在发.item.id) return 回(res, { ok: false })
    const item = 在发.item
    在发 = null
    if (来.defer === true && !来.ok && 来.sent === 0 && !来.uncertain) {
      if (!item.waiting) 记账('微信等待键鼠空闲，稍后再试')
      outbox.unshift({ ...item, waiting: true })
    } else {
      记账(来.ok ? `微信本地已确认（${item.chat}）` :
        `微信发送${来.uncertain ? '结果不确定' : '停止'}（${item.chat}）：${掐短(来.说 || '原因不明', 120)}`)
    }
    return 回(res, { ok: true })
  })

  // —— 只有设置页可以批准、跳过或暂停，桥接令牌不能代替桌面登录。——
  路线(`${路由前缀}/outbox/review`, async (req, res) => {
    const { id, action } = await 读体(req)
    清理队列(读配置())
    const item = outbox[0]
    if (在发 || !item?.待确认 || item.id !== id || !['approve', 'skip'].includes(action)) {
      return 回(res, { ok: false, 说: '该任务已变化或过期，请刷新后重新核对' })
    }
    if (action === 'approve') item.待确认 = false
    else outbox.shift()
    const 说 = (action === 'approve' ? '已允许本条发送，等待桥接执行' : '已跳过本条消息')
    记账(说)
    return 回(res, { ok: true, 说 })
  })

  路线(`${路由前缀}/outbox/pause`, async (req, res) => {
    await 读体(req)
    清空待发()
    if (!写配置({ ...读配置(), 只收不发: true })) return 回(res, { ok: false, 说: '队列已清空，无法保存暂停设置' })
    记账('已切换到只收不发，取消未提交的消息')
    return 回(res, { ok: true, 说: '已暂停发送。已提交的消息无法撤回。' })
  })

  路线(`${路由前缀}/state`, async (req, res) => {
    // 桥接只需要入站规则，不向它返回会话、日志、批准预览或密钥。
    if (查令牌(req)) {
      const c = 读配置()
      const { 群上下文条数, 日记, 日记目录, 屏蔽, 群回复间隔秒, 群每小时上限, 点名别名, 活跃群, 绑定 } = c
      return 回(res, { ok: true, 版本: 插件版本, 绑定数: 绑定.length,
        配置: { 群上下文条数, 日记, 日记目录, 主人: 主人账号(c), 主人待查: 待查名称(c),
          屏蔽, 群回复间隔秒, 群每小时上限, 点名别名, 活跃群 } })
    }
    return 回(res, await 概况())
  })

  路线(`${路由前缀}/save`, async (req, res) => {
    const 来 = await 读体(req)
    const 旧 = 读配置()
    const 来配 = 来 && typeof 来 === 'object' ? { ...来 } : {}
    // 页面拿到的密钥是「（已设）」：没改就保留旧值，别把真钥匙覆盖成三个字
    for (const k of ['令牌', '视觉密钥', '视觉备用密钥']) {
      if (来配[k] === '（已设）') 来配[k] = 旧[k]
    }
    // 忽略设置页旧快照携带的绑定。删除名称并保存才会解除其绑定。
    const 新 = 归一化({ ...旧, ...来配, 主人绑定: 旧.主人绑定 })
    if (新.令牌 && !/^[!-~]+$/.test(新.令牌)) return 回(res, { ok: false, 说: '令牌请用不含空格的 ASCII 字符，或清空自动生成' })
    if (!写配置(新)) return 回(res, { ok: false, 说: `写不进配置文件：${配置文件}` })
    for (const 名 of 查名状态.keys()) if (!新.主人.includes(名)) 查名状态.delete(名)
    if (['总开关', '试运行', '只收不发', '逐条确认', '出站白名单', '出站文字过滤', '令牌',
      '操作模式', '发送键', '空闲秒数', '主人', '外人只能聊天']
      .some(k => JSON.stringify(旧[k]) !== JSON.stringify(新[k]))) 清空待发()
    if (旧.解释器 !== 新.解释器 && !桥进程) { 选定python = ''; 装.依赖就绪 = false }
    const 换令牌 = 旧.令牌 !== 新.令牌
    if (换令牌 && 桥进程) 停止桥接()
    // 少写半边（只填了聊天名没选会话，或者反过来）的行会被丢掉 —— 别让它在页面上无声消失。
    const 来绑 = Array.isArray(来配.绑定) ? 来配.绑定 : []
    const 丢行 = 来绑
      .map((x, i) => ({ i: i + 1, 聊天: String((x && x.聊天) || '').trim(), 会话: String((x && x.会话) || '').trim() }))
      .filter((x) => !(x.聊天 && x.会话))
    const 尾 = 丢行.length
      ? `；第 ${丢行.map((x) => x.i).join('、')} 行没填全（聊天名 / 会话），没收`
      : ''
    记账(`设置已保存：绑定 ${新.绑定.length} 条｜${发送模式(新)}${尾}`)
    return 回(res, {
      ...(await 概况()),
      丢掉绑定: 丢行,
      说: `保存好了（绑定 ${新.绑定.length} 条、不回 ${新.屏蔽.length} 个）${尾}` + (换令牌 ? '。令牌已变更，请重新启动桥接。' : ''),
    })
  })

  路线(`${路由前缀}/test-send`, async (req, res) => {
    const 来 = await 读体(req)
    const 聊天 = '文件传输助手'
    const 文字 = '（这是一条测试消息：DSH → 微信通了）'
    if (!压队列({ id: 新id(), text: 文字, chat: 聊天, chatId: 'filehelper', at: Date.now() }))
      return 回(res, { ok: false, 说: '未发出，请检查开关、出站规则和队列' })
    记账(`手动测试：已排队发给「${聊天}」`)
    return 回(res, { ok: true, 说: `已排队，等待桥接发送到「${聊天}」` })
  })

  路线(`${路由前缀}/send`, async (req, res) => {
    const 来 = await 读体(req)
    const 聊天 = String((来 && 来.聊天) || '').trim()
    const 文字 = String((来 && 来.文本) || '').trim()
    if (!聊天) return 回(res, { ok: false, 说: '缺 聊天' })
    const 图 = Array.isArray(来 && 来.图片) ? 来.图片.map(String).filter(Boolean) : []
    if (!文字 && !图.length) return 回(res, { ok: false, 说: '缺 文本' })
    if (!压队列({ id: 新id(), text: 文字, images: 图, chat: 聊天, chatId: String(来.chatId || '').trim(), at: Date.now() }))
      return 回(res, { ok: false, 说: '未发出，请检查开关、出站规则和队列' })
    记账(`手动发微信（${聊天}）：${文字.length} 字，${图.length} 张图`)
    return 回(res, { ok: true, 说: `已排队，等待桥接操作「${聊天}」` })
  })

  路线(`${路由前缀}/test-inbound`, async (req, res) => {
    const 来 = await 读体(req)
    return 回(
      res,
      await 转入消息({
        仅测试: true,
        text: String(来.text || '（测试）DSH 这边收到微信消息了吗'),
        chat: String(来.聊天 || '测试'),
        chatType: 'private',
        sender: '测试',
        图片: Array.isArray(来.图片) ? 来.图片 : [],
        图片类型: String(来.图片类型 || '图片'),
      }),
    )
  })

  路线(`${路由前缀}/vision-test`, async (req, res) => {
    const 来 = await 读体(req)
    const 图 = (Array.isArray(来 && 来.图片) ? 来.图片 : [来 && 来.图片])
      .map((x) => String(x == null ? '' : x).trim())
      .filter(Boolean)
    if (!图.length) return 回(res, { ok: false, 说: '缺 图片（本地路径）' })
    try {
      const 描述 = await 描述图片们(图, String((来 && 来.类型) || '图片'), 读配置(), 记账)
      return 回(res, { ok: !!描述, 描述, 说: 描述 ? '看完了' : '没看清（检查视觉密钥 / 图片格式）' })
    } catch (error) {
      return 回(res, { ok: false, 说: String((error && error.message) || error) })
    }
  })

  // —— 版本检查（「关于」页用）——

  const 仓库地址 = 'https://github.com/thawline/dsh-wechat-bridge'
  const 远端清单 = 'https://raw.githubusercontent.com/thawline/dsh-wechat-bridge/main/package.json'

  const 比版本 = (a, b) => {
    const 拆 = (v) => String(v || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0)
    const x = 拆(a)
    const y = 拆(b)
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0)
      if (d) return d > 0 ? 1 : -1
    }
    return 0
  }

  路线(`${路由前缀}/check-update`, async (req, res) => {
    await 读体(req)
    const 当前 = 插件版本
    try {
      const r = await fetch(远端清单, {
        headers: { 'user-agent': 'dsh-wechat-bridge' },
        signal: AbortSignal.timeout(8000),
      })
      if (!r.ok) return 回(res, { ok: false, 当前, 说: '拉不到 GitHub 上的版本文件（HTTP ' + r.status + '）' })
      const d = await r.json()
      const 最新 = String((d && d.version) || '')
      if (!最新) return 回(res, { ok: false, 当前, 说: '远端文件里没有版本号' })
      return 回(res, { ok: true, 当前, 最新, 有更新: 比版本(最新, 当前) > 0, 仓库: 仓库地址 })
    } catch (error) {
      return 回(res, { ok: false, 当前, 说: '连不上 GitHub：' + ((error && error.message) || '超时') })
    }
  })

  // —— 依赖 / 进程 ——
  路线(`${路由前缀}/bridge/doctor`, async (req, res) => {
    await 读体(req)
    const py = (桥进程 && 选定python) || 桥python()
    if (!py) return 回(res, { ok: false, 说: '请先指定解释器或安装依赖' })
    const checks = await new Promise(resolve => {
      execFile(py, [join(插件根, 'bridge', 'doctor.py')], { windowsHide: true, timeout: 12000 },
        (err, stdout) => {
          try {
            const result = !err && JSON.parse(String(stdout).trim())
            resolve(Array.isArray(result) ? result : null)
          } catch { resolve(null) }
        })
    })
    return 回(res, checks ? { ok: true, checks, python: py } : { ok: false, 说: '检查失败，请核对解释器路径和版本' })
  })

  路线(`${路由前缀}/bridge/status`, async (req, res) => {
    await 读体(req)
    return 回(res, { ok: true, ...桥状态() })
  })

  路线(`${路由前缀}/bridge/install`, async (req, res) => {
    await 读体(req)
    if (桥进程 || 启动中) return 回(res, { ok: false, 说: '请先停止桥接再安装依赖' })
    if (装.进行中) return 回(res, { ok: true, 说: '已经在装了，看进度' })
    void 装依赖()
    return 回(res, { ok: true, 说: '开始装依赖了，进度显示在下面（可以关设置页，装完还在）' })
  })

  路线(`${路由前缀}/bridge/start`, async (req, res) => {
    await 读体(req)
    return 回(res, await 启动桥接())
  })

  路线(`${路由前缀}/bridge/stop`, async (req, res) => {
    await 读体(req)
    return 回(res, 停止桥接())
  })

  // ---------- 工具：让它自己管「绑定」和「不回谁」 ----------
  //
  // 设置页是给人点的；这两条是给鲸鱼娘用的 —— 主人在聊天里说一句
  // 「把三班那群绑到工作那间」「以后别理老李」，它自己就把配置改了。

  const 存一版 = (补) => {
    const 旧 = 读配置()
    const 新 = 归一化({ ...旧, ...补 })
    return 写配置(新) ? 新 : null
  }

  const 猜会话 = (给) => {
    const 想 = String(给 == null ? '' : 给).trim()
    if (!想) return ''
    const 清单 = 会话清单()
    const 键 = 会话键(想)
    const 正 = 清单.find((x) => String(x.id) === 想 || 会话键(x.id) === 键)
    if (正) return String(正.id)
    const 像 = 清单.filter((x) => x.标题 && String(x.标题).includes(想))
    return 像.length === 1 ? String(像[0].id) : ''
  }

  const 会话标题Of = (id) => {
    const 键 = 会话键(id)
    const 中 = 会话清单().find((x) => 会话键(x.id) === 键)
    return (中 && 中.标题) || '…' + 键.slice(-8)
  }

  const 挂工具 = () => {
    const 参数表 = (o) => ({ type: 'object', properties: o, additionalProperties: false })
    const 输出 = {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, 说: { type: 'string' } },
        required: ['ok', '说'],
      },
      render: (_参数, 值) => [{ type: 'text', text: String((值 && 值.说) || '') }],
    }

    try {
      ctx.tools.register({
        name: 'wechat_block',
        description:
          '微信里的「不回谁」：把某个聊天 / 某人加进或移出屏蔽名单（这些人、这群的消息不进对话，也不写群日记）。'
          + '改完桥接最多 30 秒就认。不给 action 就是 add；想看看现在都不回谁，用 list。',
        parameters: 参数表({
          who: { type: 'string', description: '微信里显示的名字（好友昵称 / 群名），也认 wxid' },
          action: { type: 'string', enum: ['add', 'remove', 'list'], description: '默认 add' },
        }),
        output: 输出,
        execute: async (参数) => {
          const 动 = String((参数 && 参数.action) || 'add').trim().toLowerCase()
          const 谁 = String((参数 && 参数.who) || '').trim()
          const 名单 = [...(读配置().屏蔽 || [])]
          if (动 === 'list' || !谁) {
            return {
              ok: true,
              说: 名单.length ? `现在不回这 ${名单.length} 个：${名单.join('、')}` : '屏蔽名单是空的 —— 谁的都回。',
            }
          }
          if (动 === 'remove' || 动 === 'del' || 动 === 'delete') {
            const 剩 = 名单.filter((x) => x !== 谁)
            if (剩.length === 名单.length) return { ok: false, 说: `名单里没有「${谁}」` }
            const 新 = 存一版({ 屏蔽: 剩 })
            if (!新) return { ok: false, 说: `配置写不进去：${配置文件}` }
            记账(`不回谁 -1：「${谁}」（剩 ${新.屏蔽.length} 个）`)
            return { ok: true, 说: `把「${谁}」放回来了，以后他/它说话照常进对话。现在不回 ${新.屏蔽.length} 个。` }
          }
          if (名单.includes(谁)) return { ok: true, 说: `「${谁}」本来就不回（名单共 ${名单.length} 个）` }
          const 新 = 存一版({ 屏蔽: [...名单, 谁] })
          if (!新) return { ok: false, 说: `配置写不进去：${配置文件}` }
          记账(`不回谁 +1：「${谁}」（共 ${新.屏蔽.length} 个）`)
          return { ok: true, 说: `以后「${谁}」发消息不进对话了，也不写日记。现在不回 ${新.屏蔽.length} 个：${新.屏蔽.join('、')}` }
        },
      })
      记账('工具 wechat_block 挂上了')
    } catch (error) {
      记账('工具 wechat_block 挂不上：' + String((error && error.message) || error))
    }

    try {
      ctx.tools.register({
        name: 'wechat_bind',
        description:
          '微信「单独绑定」：把某个微信聊天（好友 / 群）绑到某间 DSH 会话，它来的话就进那间；没绑的走「默认会话」。'
          + 'action=list 看现在绑了哪些、最近谁来找过；session 可以填会话 id 或标题里的几个字，不填 = 默认会话。',
        parameters: 参数表({
          chat: { type: 'string', description: '微信里显示的名字（好友昵称 / 群名），也认 wxid' },
          session: { type: 'string', description: '会话 id 或标题片段；不填 = 默认会话' },
          action: { type: 'string', enum: ['add', 'remove', 'list'], description: '默认 add' },
        }),
        output: 输出,
        execute: async (参数) => {
          const 动 = String((参数 && 参数.action) || 'add').trim().toLowerCase()
          const 聊天 = String((参数 && 参数.chat) || '').trim()
          const 配置 = 读配置()
          if (动 === 'list' || (!聊天 && 动 !== 'remove')) {
            const 绑定表 = 配置.绑定 || []
            const 绑 = 绑定表.length
              ? 绑定表.map((b) => `「${b.聊天}」→ ${会话标题Of(b.会话)}`).join('\n')
              : '（还没单独绑定，全走默认会话）'
            const 最近 = 最近聊天列()
              .slice(0, 12)
              .map((x) => x.名)
              .join('、')
            return {
              ok: true,
              说:
                `${绑}\n默认会话：${配置.默认会话 ? 会话标题Of(配置.默认会话) : '（没设）'}`
                + `${最近 ? `\n最近来找过的：${最近}` : ''}`,
            }
          }
          if (动 === 'remove' || 动 === 'del' || 动 === 'delete') {
            const 旧表 = 配置.绑定 || []
            const 剩 = 旧表.filter((b) => b.聊天 !== 聊天)
            if (剩.length === 旧表.length) return { ok: false, 说: `没绑过「${聊天}」` }
            const 新 = 存一版({ 绑定: 剩 })
            if (!新) return { ok: false, 说: `配置写不进去：${配置文件}` }
            记账(`解绑：「${聊天}」（剩 ${新.绑定.length} 条）`)
            return { ok: true, 说: `「${聊天}」解绑了，以后走默认会话。还剩 ${新.绑定.length} 条绑定。` }
          }
          const 想 = String((参数 && 参数.session) || '').trim()
          const 会话 = 想 ? 猜会话(想) : 配置.默认会话
          if (想 && !会话) {
            const 有名 = 会话清单().map((x) => x.标题 || x.id).join('、')
            return { ok: false, 说: `找不到「${想}」这间会话。现在有的是：${有名 || '（一间都没有）'}` }
          }
          if (!会话) return { ok: false, 说: '还没有会话能绑：先在 DSH 里开一间，或者去设置里选「默认会话」' }
          const 新表 = (配置.绑定 || []).filter((b) => b.聊天 !== 聊天).concat([{ 聊天, 会话 }])
          const 新 = 存一版({ 绑定: 新表 })
          if (!新) return { ok: false, 说: `配置写不进去：${配置文件}` }
          记账(`绑定：「${聊天}」→ ${会话标题Of(会话)}（共 ${新.绑定.length} 条）`)
          return {
            ok: true,
            说: `绑好了：「${聊天}」以后进「${会话标题Of(会话)}」。现在一共 ${新.绑定.length} 条绑定。`,
          }
        },
      })
      记账('工具 wechat_bind 挂上了')
    } catch (error) {
      记账('工具 wechat_bind 挂不上：' + String((error && error.message) || error))
    }
  }

  挂工具()

  // ---------- 挂监听 ----------

  ctx.effect(() => {
    let 摘
    try {
      摘 = ctx.on('session/event', (session, event) => {
        try {
          收到事件(session, event)
        } catch (error) {
          记账(`盯会话出错：${String((error && error.message) || error)}`)
        }
      })
      记账('session/event 订阅成功')
    } catch (error) {
      记账('session/event 订阅失败：' + String((error && error.message) || error))
      return
    }
    return () => {
      try {
        if (typeof 摘 === 'function') 摘()
      } catch (error) {}
    }
  }, 'wechat-bridge: 盯伙伴说话')
  记账('已挂 session/event 监听')

  ctx.effect(() => () => {
    try {
      if (桥进程) 桥进程.kill()
    } catch (error) {}
  }, 'wechat-bridge: 收尾')

  function 发送模式(c) {
    return !c.总开关 ? '已关闭' : c.只收不发 ? '只收不发' : c.试运行 ? '试运行' : c.逐条确认 ? '逐条确认' : '自动发送'
  }
  const 配置 = 读配置()
  记账(
    `已装好 v${插件版本}｜${发送模式(配置)}｜`
      + `绑定 ${配置.绑定.length} 条｜不回 ${配置.屏蔽.length} 个｜venv ${venv就绪() ? '就绪' : '没建'}`,
  )

  return { 记账, 概况, 转入消息, 收到事件, 启动桥接, 停止桥接, 装依赖, 桥状态, 日志 }}
