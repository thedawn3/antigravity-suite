// 回归：maxAttempts=1 时，第一发**不得**做上下文收窄
//
// 现场（2026-11-19）：为了关掉重试梯子把 maxAttempts 从 3 改成 1，
// 而收窄条件是 `attempt >= maxAttempts - 1` —— attempt 恒为 0 时恒真，
// 于是每个正常请求的工具回包都被截到 600 字、40 条以外的历史被砍。
// 表现为模型失忆、反复重读文件（用户报"降智"）。
// 单小时实测：10 万+ 次工具回包截断、9 万+ 条历史被丢。
//
// 本用例真起 divert + 假上游，检查**上游实际收到**的请求体里
// 3000 字的工具回包是否完整。
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDivertServer } from '../src/layers/divert.mjs'

const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)))

const OK_SSE =
  'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}],' +
  '"usageMetadata":{"promptTokenCount":10,"totalTokenCount":10},"modelVersion":"gemini-pro-orchestrator-neon",' +
  '"responseId":"r1"},"traceId":"t1","metadata":{}}\n\n'

async function mockUpstream() {
  const seen = []
  const srv = http.createServer((rq, rs) => {
    let b = ''
    rq.on('data', (d) => { b += d })
    rq.on('end', () => {
      seen.push(b)
      rs.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      rs.end(OK_SSE)
    })
  })
  const port = await listen(srv)
  return { srv, port, seen }
}

const BIG = 'Z'.repeat(3000)

function requestBody() {
  return JSON.stringify({
    request: {
      contents: [
        { role: 'user', parts: [{ text: '看一下这个文件' }] },
        { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: 'a.txt' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { content: BIG } } }] },
      ],
    },
  })
}

async function run(maxAttempts, maxRequestBytes) {
  const logDir = join(tmpdir(), 'aarmor-narrowfix-' + process.pid + '-' + Date.now())
  mkdirSync(logDir, { recursive: true })
  const up = await mockUpstream()
  const cfg = {
    logDir,
    geminiHome: logDir,
    divert: {
      port: 0,
      upstream: 'http://127.0.0.1:' + up.port,
      passThrough: true,
      sameModel: false,
      blockFallback: 'neutral',
      maxAttempts,
      narrowToolChars: 600,
      narrowMaxContents: 40,
      maxRequestBytes,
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
      body: requestBody(),
    })
    await res.text()
    return up.seen[0] || ''
  } finally {
    server.close()
    up.srv.close()
    rmSync(logDir, { recursive: true, force: true })
  }
}

export async function testNoNarrowingWhenRetriesDisabled() {
  const sent = await run(1)
  assert.ok(sent.includes(BIG), 'maxAttempts=1：工具回包必须原样出站（3000 字不得被截成 600）')
  assert.ok(!sent.includes('"truncated":true'), '不得出现收窄标记')
}

export async function testOversizeRequestIsNarrowedToAvoidContextLimit() {
  // 上游 1,048,576 token 上限：3.94MB/811 条实测直接 400。
  // 不重试的配置下，必须靠体积触发收窄，否则整个会话每次都被 400 顶回来。
  const sent = await run(1, 500)
  assert.ok(sent.includes('"truncated":true'), '超上限时必须截断工具回包')
  assert.ok(!sent.includes(BIG), '3000 字回包应被截到 600 字以内')
}

export async function testNarrowingStillAvailableOnLastRetryRung() {
  // 假上游永远返回正常 200，所以不会触发重试；这里只锁定"不重试=不收窄"的主路径。
  // 最后一档收窄的行为由 narrow.test.mjs 的 shouldNarrow 单测覆盖。
  const sent = await run(3)
  assert.ok(sent.includes(BIG), '第一发（attempt=0）同样不得收窄')
}
