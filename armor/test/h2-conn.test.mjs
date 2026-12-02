// v1.9.9：上游 h2 连接的生命周期契约。
//
// 现场：v1.9.5 的会话池把所有对话压在同一条长连接上，切网络后旧连接被静默黑洞，
// 所有对话一起卡「处理中」。现在每请求独立连接、用完即关：
//   ① 连续两发必须用两条连接；
//   ② 单发长时间零数据必须超时（交给 h1 兜底）；
//   ③ 一发挂死不影响下一发。
import assert from 'node:assert/strict'
import http2 from 'node:http2'
import { relayHttp2, h2IsDead, resetH2Circuit } from '../src/layers/gemini-retry.mjs'

function startServer(onStream) {
  const state = { connections: 0, sessions: [] }
  const server = http2.createServer()
  server.on('error', () => {})
  server.on('session', (s) => { state.connections++; state.sessions.push(s) })
  server.on('stream', onStream)
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, state })))
}

async function closeServer({ server, state }) {
  for (const s of state.sessions) { try { s.destroy() } catch { /* 已关 */ } }
  await new Promise((r) => server.close(r))
}

const originOf = (port) => 'http://127.0.0.1:' + port

export async function testEachRequestUsesAFreshConnection() {
  const srv = await startServer((stream) => {
    stream.respond({ ':status': 200 })
    stream.end('ok')
  })
  try {
    const origin = originOf(srv.port)
    const a = await relayHttp2({ origin, path: '/x', headers: {}, buf: Buffer.from('{}') })
    const b = await relayHttp2({ origin, path: '/x', headers: {}, buf: Buffer.from('{}') })
    assert.equal(a.status, 200)
    assert.equal(b.body, 'ok')
    assert.equal(srv.state.connections, 2, '每发都要新建连接，不能复用上一条')
  } finally {
    await closeServer(srv)
  }
}

export async function testIdleTimeoutRejects() {
  const srv = await startServer(() => { /* 永不响应：模拟黑洞 */ })
  try {
    const t0 = Date.now()
    await assert.rejects(
      () => relayHttp2({ origin: originOf(srv.port), path: '/x', headers: {}, buf: Buffer.from('{}'), idleTimeoutMs: 150 }),
      /h2-idle-timeout/,
    )
    assert.ok(Date.now() - t0 < 5000, '超时应该在看门狗周期内触发，而不是无限等待')
  } finally {
    await closeServer(srv)
  }
}

export async function testHungRequestDoesNotBlockTheNextOne() {
  let streams = 0
  const srv = await startServer((stream) => {
    streams++
    if (streams === 1) return            // 第一发永不响应
    stream.respond({ ':status': 200 })
    stream.end('ok')
  })
  try {
    const origin = originOf(srv.port)
    await assert.rejects(
      () => relayHttp2({ origin, path: '/x', headers: {}, buf: Buffer.from('{}'), idleTimeoutMs: 150 }),
      /h2-idle-timeout/,
    )
    const r = await relayHttp2({ origin, path: '/x', headers: {}, buf: Buffer.from('{}') })
    assert.equal(r.body, 'ok', '上一发挂死不能拖住下一发')
    assert.equal(srv.state.connections, 2)
  } finally {
    await closeServer(srv)
  }
}

export async function testConnectTimerDoesNotKillInFlightStream() {
  // 回归：connectTimer 只管会话建立，连上后必须拆掉。
  // 旧实现不拆 → 响应时间超过 connectTimeoutMs 的请求在流式途中被误杀
  // （上游现场：h2 流 >8s 即被 connect-timeout 截断，已放行的字节收不回）。
  const srv = await startServer((stream) => {
    setTimeout(() => {
      stream.respond({ ':status': 200 })
      stream.end('late-ok')
    }, 220)
  })
  try {
    const r = await relayHttp2({ origin: originOf(srv.port), path: '/x', headers: {}, buf: Buffer.from('{}'), connectTimeoutMs: 120 })
    assert.equal(r.status, 200)
    assert.equal(r.body, 'late-ok', '响应晚于 connectTimeout 也必须完整送达')
  } finally {
    await closeServer(srv)
  }
}

export async function testH2CircuitBreakerRecoversAfterCooldown() {
  resetH2Circuit()
  let failMode = true
  const srv = await startServer((stream) => {
    if (failMode) { stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR); return }
    stream.respond({ ':status': 200 })
    stream.end('recovered')
  })
  try {
    const origin = originOf(srv.port)
    for (let i = 0; i < 3; i++) {
      await assert.rejects(() => relayHttp2({ origin, path: '/x', headers: {}, buf: Buffer.from('{}'), h2CooldownMs: 60 }))
    }
    assert.equal(h2IsDead(), true, '连败 3 次应进入熔断窗口')
    await assert.rejects(() => relayHttp2({ origin, path: '/x', headers: {}, buf: Buffer.from('{}') }), /h2-circuit-open/)
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(h2IsDead(), false, '冷却期满后必须允许半开探测，不能永久死锁')
    failMode = false
    const res = await relayHttp2({ origin, path: '/x', headers: {}, buf: Buffer.from('{}') })
    assert.equal(res.status, 200)
    assert.equal(res.body, 'recovered')
    assert.equal(h2IsDead(), false, '探测成功后熔断应彻底复位')
  } finally {
    resetH2Circuit()
    await closeServer(srv)
  }
}
