// 传输层重试：502/503/504 原样重发同一请求体，与拒答重试无关。
//
// 现场（2026-11-19）：h1+h2 都失败时 relay 合成 502
//   "upstream unreachable (h1+h2 both failed): read ECONNRESET / ETIMEDOUT"
// maxAttempts=1（关掉拒答梯子）后没有兜底，客户端直接看到失败。
// 这里只做网络韧性：不改 prompt、不换会话、不升档。
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDivertServer } from '../src/layers/divert.mjs'
import { isTransportError } from '../src/layers/gemini-retry.mjs'

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)))

const OK_SSE =
  'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}],' +
  '"usageMetadata":{"promptTokenCount":10,"totalTokenCount":10},"modelVersion":"gemini-pro-orchestrator-neon",' +
  '"responseId":"r1"},"traceId":"t1","metadata":{}}\n\n'

const FAIL_BODY = JSON.stringify({ error: { code: 502, message: '[armor] upstream unreachable (h1+h2 both failed): read ECONNRESET' } })

/** failTimes：前 N 次回 502，之后回 200 */
async function mockUpstream(failTimes) {
  const seen = []
  const srv = http.createServer((rq, rs) => {
    let b = ''
    rq.on('data', (d) => { b += d })
    rq.on('end', () => {
      seen.push(b)
      if (seen.length <= failTimes) {
        rs.writeHead(502, { 'Content-Type': 'application/json' })
        return rs.end(FAIL_BODY)
      }
      rs.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      rs.end(OK_SSE)
    })
  })
  const port = await listen(srv)
  return { srv, port, seen }
}

const BODY = JSON.stringify({ request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] } })

async function run({ failTimes, transportRetries }) {
  const logDir = join(tmpdir(), 'aarmor-transport-' + process.pid + '-' + Date.now())
  mkdirSync(logDir, { recursive: true })
  const up = await mockUpstream(failTimes)
  const cfg = {
    logDir,
    geminiHome: logDir,
    divert: {
      port: 0,
      upstream: 'http://127.0.0.1:' + up.port,
      passThrough: true,
      sameModel: false,
      blockFallback: 'neutral',
      maxAttempts: 1,
      transportRetries,
      capture: false,
      http2: false,
      authDiag: false,
    },
  }
  const { server } = createDivertServer(cfg)
  const port = await listen(server)
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/appppppppppppppppp/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: BODY,
    })
    const text = await res.text()
    return { status: res.status, text, hits: up.seen.length, upstreamBodies: up.seen }
  } finally {
    server.close()
    up.srv.close()
    rmSync(logDir, { recursive: true, force: true })
  }
}

export function testTransportErrorClassifier() {
  assert.equal(isTransportError({ status: 502 }), true)
  assert.equal(isTransportError({ status: 503 }), true)
  assert.equal(isTransportError({ status: 504 }), true)
  assert.equal(isTransportError({ status: 401 }), false, '登录态错误不得重发')
  assert.equal(isTransportError({ status: 429 }), false, '额度错误不得重发')
  assert.equal(isTransportError({ status: 400 }), false, '字段错误不得重发')
  assert.equal(isTransportError({ status: 200 }), false)
}

export async function testRetriesOnceOn502() {
  const r = await run({ failTimes: 1, transportRetries: 1 })
  assert.equal(r.hits, 2, '应当重发一次')
  assert.equal(r.status, 200, '重发成功后客户端拿到 200')
  assert.ok(r.text.includes('"text":"ok"'))
  assert.equal(r.upstreamBodies[0], r.upstreamBodies[1], '重发必须原样（不改 prompt、不换会话）')
}

export async function testNoRetryWhenDisabled() {
  const r = await run({ failTimes: 1, transportRetries: 0 })
  assert.equal(r.hits, 1, 'transportRetries=0 不重发')
  assert.equal(r.status, 502, '客户端直接看到 502')
}
