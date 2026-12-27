// Run host and Python against an isolated loopback HTTP server, never WeChat.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const home = process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-bridge-protocol-'))
const config = join(home, 'wechat-bridge-config.json')
const read = () => JSON.parse(readFileSync(config, 'utf8'))
writeFileSync(config, JSON.stringify({ 扩展: '保留', 视觉密钥: 'private', 令牌: '', 总开关: true, 试运行: false }))
const routes = new Map()
const base = '/dsh-wechat-bridge/'
const { apply } = await import('../lib/host.js')
apply({
  webServer: { register: r => routes.set(r.path, r) },
  effect: fn => fn(), on() {}, get() {}, tools: { register() {} },
})
const server = createServer((req, res) => {
  const route = routes.get(req.url)
  if (!route) return res.writeHead(404).end()
  const auth = typeof route.auth === 'function' ? route.auth(req) : route.auth
  if (auth !== 'anonymous' && req.headers.cookie !== 'desktop=simulated') return res.writeHead(401).end()
  return route.handler(req, res)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = 'http://127.0.0.1:' + server.address().port
after(() => {
  server.close()
  rmSync(home, { recursive: true, force: true })
})
const desktop = { cookie: 'desktop=simulated' }
const token = () => ({ 'x-bridge-token': read().令牌 })
const call = (path, body, headers = desktop) => fetch(origin + base + path, {
  headers: { ...headers, 'content-type': 'application/json' },
  method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body),
})
const json = async (...args) => (await call(...args)).json()
const write = body => json('save', body)
const state = () => json('state')
const take = async () => (await json('outbox', undefined, token())).消息[0]
const send = (文本, 聊天 = 'filehelper') => json('send', { 聊天, 文本 }, token())
const review = (id, action) => json('outbox/review', { id, action })
const allow = (id, extra) => json('outbox/allow', { id, ...extra }, token())

test('0.3 仅收发接口可凭令牌访问，管理与人工确认仍需桌面登录', async () => {
  assert.match(read().令牌, /^[a-f0-9]{64}$/)
  assert.equal(read().扩展, '保留')
  for (const h of [{}, { 'x-bridge-token': 'bad' }]) {
    assert.equal((await call('state', undefined, h)).status, 401)
    assert.equal((await call('receive', {}, h)).status, 401)
  }
  for (const path of ['save', 'bridge/start', 'bridge/install', 'bridge/doctor', 'outbox/review', 'outbox/pause', 'test-send']) {
    assert.equal((await call(path, {}, token())).status, 401)
  }
  assert.equal((await call('send', { 聊天: '甲', 文本: 'hi' })).status, 401)
  assert.equal((await call('bridge/owners', { results: [] })).status, 401)
  assert.equal((await call('save')).status, 405)
  const small = await json('state', undefined, token())
  assert.ok(small.ok)
  assert.equal(small.配置.令牌, undefined)
  assert.equal(small.配置.视觉密钥, undefined)
  assert.equal(small.日志, undefined)
  const full = await state()
  assert.equal(full.配置.令牌, '（已设）')
  assert.equal(full.配置.视觉密钥, '（已设）')
  assert.equal(full.配置.扩展, undefined)
  const prev = token()
  await write(full.配置)
  assert.deepEqual(prev, token())
  assert.equal(read().视觉密钥, 'private')
  await write({ 令牌: '' })
  assert.notDeepEqual(prev, token())
  assert.equal((await call('outbox', undefined, prev)).status, 401)
})

test('逐条批准和拒绝只影响指定消息，暂停后所有入口都停发', async () => {
  await write({ 逐条确认: true, 出站白名单: 'filehelper, wxid_b', 出站文字过滤: ['机密'] })
  assert.equal((await send('机密内容')).ok, false)
  assert.equal((await send('你好', 'wxid_c')).ok, false)
  assert.ok((await send('第一条')).ok)
  assert.ok((await send('第二条')).ok)
  assert.equal(await take(), undefined)
  const first = (await state()).当前发送
  assert.equal(first.文本, '第一条')
  assert.equal((await review('stale', 'approve')).ok, false)
  assert.ok((await review(first.id, 'skip')).ok)
  assert.equal((await review(first.id, 'approve')).ok, false)
  const second = (await state()).当前发送
  assert.equal(second.文本, '第二条')
  assert.ok((await review(second.id, 'approve')).ok)
  assert.equal((await review(second.id, 'approve')).ok, false)
  assert.equal((await take()).id, second.id)
  assert.equal(await take(), undefined)
  assert.ok((await allow(second.id, { stage: '准备提交', done: 1, total: 2 })).ok)
  assert.equal((await state()).当前发送.已确认, 1)
  assert.ok((await json('outbox/pause', {})).ok)
  assert.equal((await allow(second.id)).ok, false)
  assert.equal((await state()).待发队列, 0)
  assert.equal((await send('禁止')).ok, false)
  assert.equal((await json('test-send', {})).ok, false)
  assert.equal((await json('receive', { text: '用量', chat: 'filehelper' }, token())).ok, false)
  assert.equal(read().只收不发, true)
  assert.ok(!JSON.stringify((await state()).日志).includes('第二条'))
})

test('过期的批准和认领不能用，恢复后没有积压重放', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  await write({ 只收不发: false })
  assert.ok((await json('test-send', {})).ok)
  const { id } = (await state()).当前发送
  t.mock.timers.tick(180001)
  assert.equal((await review(id, 'approve')).ok, false)
  await write({ 逐条确认: false })
  assert.equal(await take(), undefined)
  await send('测试')
  const item = await take()
  assert.ok((await allow(item.id)).ok)
  t.mock.timers.tick(120001)
  assert.equal((await allow(item.id)).ok, false)
  assert.equal(await take(), undefined)
})

test('真实 Python 请求可读配置并领取和确认模拟任务', { skip: !process.env.BRIDGE_TEST_PYTHON }, async () => {
  const py = process.env.BRIDGE_TEST_PYTHON
  await write({ 点名别名: '小钟，闹钟', 活跃群: 'a@chatroom', 主人: '月月,林老师,wxid_admin', 解释器: py })
  const probe = await json('bridge/doctor', {})
  assert.ok(probe.ok && probe.checks.some(([name]) => name.includes('zstandard')))
  await send('中文\n🌹')
  const script = `
import wechat_bridge as w
import sqlite3
from types import SimpleNamespace
w.log = lambda *a: None
w.parse_args()
conn = sqlite3.connect(':memory:')
conn.row_factory = sqlite3.Row
conn.execute("CREATE TABLE contact(username TEXT, nick_name TEXT, remark TEXT)")
conn.executemany("INSERT INTO contact VALUES (?, ?, ?)", [
    ('wxid_moon', '月月', '月的备注'), ('wxid_b', '林老师', ''), ('wxid_c', '别名', '林老师')])
assert w.refresh_config(SimpleNamespace(_contact_conn=lambda: conn))
assert w.CFG['主人'] == ['wxid_moon', 'wxid_admin']
assert w.CFG['点名别名'] == ['小钟','闹钟']
assert w.CFG['活跃群'] == ['a@chatroom']
get = lambda path, body=None: w.http_json('/dsh-wechat-bridge/' + path, body)
item = get('outbox')['消息'][0]
assert item['text'] == '中文\\n🌹'
assert get('outbox/allow', {'id': item['id']})['ok']
assert get('outbox/ack', {'id': item['id'], 'ok': True, 'sent': 1})['ok']
w.TOKEN = 'bad'
assert '401' in get('state')['说']
`
  await promisify(execFile)(py, ['-c', script, '--dsh', origin], {
    cwd: fileURLToPath(new URL('../bridge/', import.meta.url)),
    env: { ...process.env, DSH_BRIDGE_TOKEN: '' }, timeout: 15000, windowsHide: true,
  })
  const ownerState = (await state()).主人识别
  assert.equal(ownerState[0].id, 'wxid_moon')
  assert.match(ownerState[1].状态, /重名/)
  assert.deepEqual((await json('state', undefined, token())).配置.主人待查, ['林老师'])
  assert.equal((await state()).待发队列, 0)
})
