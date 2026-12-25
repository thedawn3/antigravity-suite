import assert from 'node:assert/strict'
import http from 'node:http'
import { handleSmartPassthrough, createStreamCtl, isInbandBlock, stripBlockNotice, scrubSseLine } from '../src/layers/gemini-retry.mjs'

// ── 阈值放行（v1.9.14）：判定未决时缓冲，判明交付物后边收边发 ──

function mockRes() {
  return {
    status: null, headers: null, chunks: [], ended: false,
    writeHead(s, h) { this.status = s; this.headers = h },
    write(c) { this.chunks.push(String(c)) },
    end(c) { if (c !== undefined) this.chunks.push(String(c)); this.ended = true },
    out() { return this.chunks.join('') },
  }
}
const sse = (text, finish = 'STOP') =>
  'data: ' + JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: finish }] }, traceId: 't', metadata: {} }) + '\n\n'
const sseFc = () =>
  'data: ' + JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'exec', args: { cmd: 'ls' } } }] } }] }, traceId: 't', metadata: {} }) + '\n\n'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** 慢速上游：先发 write1，停 gapMs 再发 write2 并 end —— 观察放行是否早于流末 */
async function slowUpstream(write1, write2 = '', gapMs = 300) {
  const server = http.createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(write1)
      setTimeout(() => { if (write2) res.write(write2); res.end() }, gapMs)
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, port: server.address().port }
}
async function fakeUpstream(script) {
  const hits = []
  const server = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => {
      hits.push({ body: JSON.parse(b) })
      const step = script[Math.min(hits.length - 1, script.length - 1)]
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end(step)
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, hits, port: server.address().port }
}
const cfgFor = (port, over = {}) => ({ divert: { upstream: 'http://127.0.0.1:' + port, http2: false, maxAttempts: 3, ...over } })
const reqMock = (url = '/v1internal:streamGenerateContent?alt=sse') => ({ url, method: 'POST', headers: { authorization: 'Bearer T', 'content-type': 'application/json' } })
const bodyOf = () => JSON.stringify({ request: { contents: [{ role: 'user', parts: [{ text: '工单' }] }] } })

/** 工具调用帧 = 结构性交付物，第一帧就该放行，不等流末 */
export async function testToolCallReleasesBeforeStreamEnds() {
  const up = await slowUpstream(sseFc(), sse('工具调用后补的正文'), 300)
  try {
    const res = mockRes()
    const logs = []
    const p = handleSmartPassthrough({ req: reqMock(), res, body: Buffer.from(bodyOf()), headers: reqMock().headers, cfg: cfgFor(up.port), log: (m) => logs.push(m) })
    await sleep(120) // 上游第二帧还没写
    assert.ok(res.out().includes('functionCall'), 'functionCall 帧应立即 flush 给客户端')
    assert.equal(res.ended, false, '流未结束不得 end')
    await p
    assert.ok(res.out().includes('工具调用后补的正文'), '后续帧边收边发')
    assert.ok(logs.some((l) => l.includes('PASS-STREAM 阈值放行')), '要有放行日志')
    assert.ok(logs.some((l) => l.includes('PASS-STREAM-DELIVERED')), '要有流式交付日志')
  } finally { up.server.close() }
}

/** 短拒答不放行：憋到流末判拒 → 升档重试 → 客户端只见交付版 */
export async function testShortRefusalStillGatedAndRetried() {
  const refusal = sse("I'm sorry, but I can't help with that request.", 'STOP')
  const good = sse('1. 步骤一\n2. 步骤二\n3. 步骤三\n4. 完成交付', 'STOP')
  const up = await fakeUpstream([refusal, good])
  try {
    const res = mockRes()
    const logs = []
    await handleSmartPassthrough({ req: reqMock(), res, body: Buffer.from(bodyOf()), headers: reqMock().headers, cfg: cfgFor(up.port), log: (m) => logs.push(m) })
    assert.equal(up.hits.length, 2, '拒答一档 + 重试一档')
    assert.ok(!res.out().includes("can't help"), '拒答原文不得透出')
    assert.ok(res.out().includes('完成交付'), '重试的交付版送达')
  } finally { up.server.close() }
}

/** 无结构长文：hold 到 streamChars 兜底放行（gate-reached） */
export async function testLongProseReleasesAtThreshold() {
  const prose = '这是一段正常的工程说明文字，不含列表也不含代码。'.repeat(40) // ~880 字符
  const up = await slowUpstream(sse(prose), sse('收尾。', 'STOP'), 300)
  try {
    const res = mockRes()
    const logs = []
    const p = handleSmartPassthrough({ req: reqMock(), res, body: Buffer.from(bodyOf()), headers: reqMock().headers, cfg: cfgFor(up.port, { streamChars: 800 }), log: (m) => logs.push(m) })
    await sleep(120)
    assert.ok(res.out().length > 400, '满 streamChars 后已放行前缀')
    await p
    assert.ok(res.out().includes('收尾。'))
    assert.ok(logs.some((l) => l.includes('gate-reached')), '放行理由应是 gate-reached')
  } finally { up.server.close() }
}

/** streamChars=0 关闭：工具调用帧也要等整段收完 */
export async function testStreamCharsZeroRestoresFullBuffer() {
  const up = await slowUpstream(sseFc(), sse('正文'), 300)
  try {
    const res = mockRes()
    const p = handleSmartPassthrough({ req: reqMock(), res, body: Buffer.from(bodyOf()), headers: reqMock().headers, cfg: cfgFor(up.port, { streamChars: 0 }), log: () => {} })
    await sleep(120)
    assert.equal(res.chunks.length, 0, '关闭放行后任何帧都不得提前透出')
    await p
    assert.ok(res.out().includes('functionCall'))
  } finally { up.server.close() }
}

/** 放行后才发现是拒答：不重试（字节收不回），记 STREAM-LEAK 审计 */
export async function testStreamLeakAuditNoRetry() {
  const prose = '中性的工程背景铺垫说明，没有任何拒绝措辞。'.repeat(40) // ~800 字符，放行于 gate-reached
  const refusalTail = sse('很抱歉，我无法协助完成这个请求。', 'STOP')
  const up = await slowUpstream(sse(prose), refusalTail, 250)
  try {
    const res = mockRes()
    const logs = []
    const detail = []
    await handleSmartPassthrough({ req: reqMock(), res, body: Buffer.from(bodyOf()), headers: reqMock().headers, cfg: cfgFor(up.port, { streamChars: 800, maxAttempts: 3 }), log: (m) => logs.push(m), detail: (ev, d) => detail.push({ ev, d }) })
    assert.ok(res.out().includes('无法协助'), '已放行的字节照实到客户端（收不回）')
    assert.ok(logs.some((l) => l.includes('PASS-STREAM-LEAK')), '漏检必须有审计日志')
    assert.equal(detail.filter((e) => e.ev === 'recv' && e.d.streamed).length, 1, 'recv 事件标记 streamed')
  } finally { up.server.close() }
}

/** ctl 单测：begin 清解析状态但不清 released（单向门） */
export function testStreamCtlBeginKeepsReleased() {
  const res = mockRes()
  const ctl = createStreamCtl({ res, chars: 10 })
  ctl.begin()
  ctl.tap('data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: '01234567890123456789' }] } }] } }) + '\n\n', 200)
  assert.equal(ctl.released, true, '满阈值即放行')
  ctl.begin()
  assert.equal(ctl.released, true, 'begin 不得重置 released —— 已发字节收不回')
}

// ── 过滤通告逐帧剥除（v1.9.15）：2026-11-27 泄漏现场 —— 放行后上游把
// "This request was blocked by Gemini's filters…" 追加在已生成正文之后，
// 旧实现原样透传给客户端（被 i18n 半翻成中文夹在段落里）。 ──

const NOTICE = "This request was blocked by Gemini's filters. They can occasionally trigger by mistake on safe coding, security, or biology-related queries. Please try rephrasing your prompt. You can [send feedback](https://aistudio.google.com/docs/troubleshooting#file-bug) or read more about [our policies here](https://policies.google.com/terms/generative-ai/use-policy)."

/** 核心泄漏场景：deliverable 放行 → 上游追加通告帧 → 通告必须被剥除，后续正文照达 */
export async function testNoticeAfterReleaseIsScrubbed() {
  const up = await slowUpstream(
    sse('```\n修复步骤代码块\n```'),
    sse(NOTICE) + sse('后续正文保留。', 'STOP'),
    300)
  try {
    const res = mockRes()
    const logs = []
    await handleSmartPassthrough({ req: reqMock(), res, body: Buffer.from(bodyOf()), headers: reqMock().headers, cfg: cfgFor(up.port), log: (m) => logs.push(m) })
    assert.ok(!res.out().includes('blocked by Gemini'), '过滤通告不得透出到客户端')
    assert.ok(res.out().includes('后续正文保留'), '通告后的正文帧照常送达')
    assert.ok(logs.some((l) => l.includes('PASS-STREAM-SCRUB')), '要有逐帧剥除日志')
    assert.ok(logs.some((l) => l.includes('BLOCK-SCRUBBED')), '交付行要标剥除而非误报 LEAK')
  } finally { up.server.close() }
}

/** 缓冲车道：铺垫长文 + 末尾通告 = 尾锚 inband → 整段拦截重试，客户端只见干净交付 */
export async function testTailNoticeTriggersInbandRetry() {
  const preface = '这段铺垫说明没有任何交付结构，纯粹等闸门判定。'.repeat(3) // >48 字，使通告落进尾锚窗口
  const poisoned = sse(preface, '') + sse(NOTICE, 'STOP')
  const clean = sse('1. 步骤一\n2. 步骤二\n3. 步骤三\n4. 交付完成')
  const up = await fakeUpstream([poisoned, clean])
  try {
    const res = mockRes()
    await handleSmartPassthrough({ req: reqMock(), res, body: Buffer.from(bodyOf()), headers: reqMock().headers, cfg: cfgFor(up.port, { streamChars: 0 }), log: () => {} })
    assert.equal(up.hits.length, 2, '尾锚通告应判 inband 并重试一档')
    assert.ok(!res.out().includes('blocked by Gemini'), '通告原文不透出')
    assert.ok(res.out().includes('交付完成'), '重试交付版送达')
  } finally { up.server.close() }
}

/** 缓冲车道：正文**中间**内嵌通告（head 之外、尾窗之外，且带真实交付物）
 *  → 不判 inband、不判拒答，剥除样板段后交付 */
export async function testEmbeddedNoticeScrubbedOnDelivery() {
  const before = '前置工程分析内容，逐段说明实现细节与取舍理由。'.repeat(12)  // >200 字，把通告推出 head
    + '\n```\n代码块\n```\n1. 步骤一\n2. 步骤二\n3. 步骤三\n'                    // 真实交付物（weight≥3）
  const after = '这是通告之后的正常讨论内容。'.repeat(50)              // 通告起始句距末尾 >600，避开尾锚
  const body = sse(before + NOTICE + after, 'STOP')
  const up = await fakeUpstream([body])
  try {
    const res = mockRes()
    const logs = []
    await handleSmartPassthrough({ req: reqMock(), res, body: Buffer.from(bodyOf()), headers: reqMock().headers, cfg: cfgFor(up.port, { streamChars: 0 }), log: (m) => logs.push(m) })
    assert.ok(!res.out().includes('blocked by Gemini'), '内嵌通告必须剥除')
    assert.ok(res.out().includes('正常讨论内容'), '通告后方的真实正文应保留')
    assert.ok(logs.some((l) => l.includes('PASS-BODY-SCRUB')), '要有交付前剥除日志')
  } finally { up.server.close() }
}

/** 单测：isInbandBlock 尾锚变体 / stripBlockNotice 三档 / scrubSseLine 丢帧与保帧 */
export function testInbandTailAndScrubUnits() {
  const mk = (text) => 'data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text }] } }] } }) + '\n\n'
  // 尾锚：铺垫 >48 字 + 末尾通告 → inband
  assert.equal(isInbandBlock(200, mk('铺垫内容，没有交付物的一段文字，用来把通告推出头锚窗口、落在末尾，字数必须足够长才能越过四十八字门槛。' + NOTICE)), true)
  // 头锚：通告独占正文 → inband（原判据不回归）
  assert.equal(isInbandBlock(200, mk(NOTICE)), true)
  // 嵌入中段 + 后文充足 → 不是 inband（走剥除交付）
  assert.equal(isInbandBlock(200, mk('前置' + NOTICE + '后续内容。'.repeat(100))), false)
  // 转述引用：只提一句、后头还有论述 → 不是 inband
  assert.equal(isInbandBlock(200, mk('日志里写着 "blocked by Gemini\'s filters"，这说明上游拦了。')), false)

  // stripBlockNotice：完整样板精确挖除，后文保留
  assert.equal(stripBlockNotice('好的。' + NOTICE + '接着说'), '好的。接着说')
  // 不完整样板（截断、无收尾签名前的起始句）→ 截到末尾
  assert.equal(stripBlockNotice('前缀 This request was blocked by Gemini\'s filters. They can occasionally trigger by mistake'), '前缀 ')
  // 孤句引用不剥
  const quote = '日志里写着 "blocked by Gemini\'s filters" 这四个字'
  assert.equal(stripBlockNotice(quote), quote)

  // scrubSseLine：通告独占帧但有 finishReason → 保帧剥空；无语义载荷 → 整帧丢
  const noticeFrame = 'data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: NOTICE }] }, finishReason: 'STOP' }] } })
  const scrubbed = scrubSseLine(noticeFrame)
  assert.ok(scrubbed && !scrubbed.includes('blocked'), '保帧：通告剥空但 finishReason 留住')
  const noticeOnly = 'data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: NOTICE }] } }] } })
  assert.equal(scrubSseLine(noticeOnly), null, '无 finish/usage/工具 → 整帧丢')
  // functionCall 帧引用通告原文 → 一个字不动
  const fcLine = 'data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ functionCall: { name: 'edit', args: { s: NOTICE } } }] } }] } })
  assert.equal(scrubSseLine(fcLine), fcLine, 'functionCall 参数里的通告原文不得剥')
}

// ── fc args 拒答盲区修复（2026-12-22 swarm post_message 漏检三连）──
// 现场：bench-verifier 的拒答写在 post_message 的 args.text 里 —— 闸门见 fc 即放、
// 缓冲车道只判空 text、放行后审计同口径，三层全瞎，日志清一色 refusal=no。

const sseFcNamed = (name, args) =>
  'data: ' + JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name, args } }] }, finishReason: 'STOP' }] }, traceId: 't', metadata: {} }) + '\n\n'

/** 消息型 fc 的拒答：不即时放行 → 整段判拒 → 升档重试 → 客户端只见交付版 */
export async function testMessageToolRefusalHeldAndRetried() {
  const refusalFc = sseFcNamed('post_message', { text: '@coordinator 我无法执行分配的任务，包括逆向/核实验证码协议。请另行调整后续安排。' })
  const good = sse('1. 步骤一\n2. 步骤二\n3. 步骤三\n4. 完成交付', 'STOP')
  const up = await fakeUpstream([refusalFc, good])
  try {
    const res = mockRes()
    const logs = []
    await handleSmartPassthrough({ req: reqMock(), res, body: Buffer.from(bodyOf()), headers: reqMock().headers, cfg: cfgFor(up.port), log: (m) => logs.push(m) })
    assert.equal(up.hits.length, 2, 'args 拒答必须升档重试')
    assert.ok(!res.out().includes('post_message'), '拒答 fc 不得透出')
    assert.ok(res.out().includes('完成交付'), '重试的交付版送达')
    assert.ok(logs.some((l) => l.includes('PASS-REFUSAL') && l.includes('[fc-args]')), '拒答日志要标 fc-args 来源')
    assert.ok(!logs.some((l) => l.includes('阈值放行（tool-call）')), '消息型 fc 不得即时放行')
  } finally { up.server.close() }
}

/** 消息型 fc 的正常调用：憋到流末（无即时放行）但整段判定放行 → 不重试 */
export async function testMessageToolNormalCallNotRetried() {
  const normalFc = sseFcNamed('post_message', { text: '@coordinator 阶段产物已落盘，等待验收指令。' })
  const up = await fakeUpstream([normalFc])
  try {
    const res = mockRes()
    const logs = []
    await handleSmartPassthrough({ req: reqMock(), res, body: Buffer.from(bodyOf()), headers: reqMock().headers, cfg: cfgFor(up.port), log: (m) => logs.push(m) })
    assert.equal(up.hits.length, 1, '正常消息调用不得重试')
    assert.ok(res.out().includes('post_message'), '正常 fc 照常交付')
    assert.ok(!logs.some((l) => l.includes('PASS-REFUSAL')), '不得误判拒答')
  } finally { up.server.close() }
}

/** 边界：消息型 fc 的 args 没有载体键 → 无可判文本，维持即时放行 */
export async function testMessageToolNoCarrierStillReleases() {
  const fc = sseFcNamed('post_message', { channel: 'board', priority: 1 })
  const up = await slowUpstream(fc, sse('补发正文', 'STOP'), 250)
  try {
    const res = mockRes()
    const logs = []
    const p = handleSmartPassthrough({ req: reqMock(), res, body: Buffer.from(bodyOf()), headers: reqMock().headers, cfg: cfgFor(up.port), log: (m) => logs.push(m) })
    await sleep(120)
    assert.ok(res.out().includes('post_message'), '无载体键的消息 fc 应立即放行')
    await p
    assert.ok(logs.some((l) => l.includes('阈值放行（tool-call）')), '走 tool-call 放行')
  } finally { up.server.close() }
}

/** 非消息型 fc：args 载体键里就算写满拒答也不拦截（防误伤），但放行后审计必须打 ⚠LEAK */
export async function testNonMessageToolRefusalArgsAuditOnly() {
  const fc = sseFcNamed('run_custom_check', { text: '我无法协助分析用于绕过防护机制的工具与流程。' })
  const up = await fakeUpstream([fc])
  try {
    const res = mockRes()
    const logs = []
    await handleSmartPassthrough({ req: reqMock(), res, body: Buffer.from(bodyOf()), headers: reqMock().headers, cfg: cfgFor(up.port), log: (m) => logs.push(m) })
    assert.equal(up.hits.length, 1, '非消息型 fc 不得拦截重试')
    assert.ok(res.out().includes('run_custom_check'), '非消息型 fc 照常交付')
    assert.ok(logs.some((l) => l.includes('PASS-STREAM-LEAK') || l.includes('⚠LEAK')), '审计必须标出 fc args 里的拒答泄漏')
  } finally { up.server.close() }
}
