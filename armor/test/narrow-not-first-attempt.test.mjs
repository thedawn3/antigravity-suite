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

async function mockUpstream(ssePayload = OK_SSE) {
  const seen = []
  const srv = http.createServer((rq, rs) => {
    let b = ''
    rq.on('data', (d) => { b += d })
    rq.on('end', () => {
      seen.push(b)
      rs.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      if (Array.isArray(ssePayload)) {
        for (const chunk of ssePayload) rs.write(chunk)
        rs.end()
      } else {
        rs.end(ssePayload)
      }
    })
  })
  const port = await listen(srv)
  return { srv, port, seen }
}

const BIG = 'Z'.repeat(3000)

function requestBody(extraParts = []) {
  return JSON.stringify({
    request: {
      contents: [
        { role: 'user', parts: [{ text: '看一下这个文件' }, ...extraParts] },
        { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: 'a.txt' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { content: BIG } } }] },
      ],
    },
  })
}

async function runFull({ maxAttempts = 1, maxRequestBytes, oversizePromptTokenFloor, body = requestBody(), ssePayload = OK_SSE, streamChars = 800 } = {}) {
  const logDir = join(tmpdir(), 'aarmor-narrowfix-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6))
  mkdirSync(logDir, { recursive: true })
  const up = await mockUpstream(ssePayload)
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
      streamChars,
      narrowToolChars: 600,
      narrowMaxContents: 40,
      maxRequestBytes,
      ...(oversizePromptTokenFloor !== undefined ? { oversizePromptTokenFloor } : {}),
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
      body,
    })
    const clientOut = await res.text()
    return { sent: up.seen[0] || '', clientOut }
  } finally {
    server.close()
    up.srv.close()
    rmSync(logDir, { recursive: true, force: true })
  }
}

async function run(maxAttempts, maxRequestBytes) {
  return (await runFull({ maxAttempts, maxRequestBytes })).sent
}

export async function testNoNarrowingWhenRetriesDisabled() {
  const sent = await run(1)
  assert.ok(sent.includes(BIG), 'maxAttempts=1：工具回包必须原样出站（3000 字不得被截成 600）')
  assert.ok(!sent.includes('"truncated":true'), '不得出现收窄标记')
}

export async function testOversizeRequestIsNarrowedToAvoidContextLimit() {
  // 上游 1,048,576 token 上限：3.94MB/811 条实测直接 400。
  // 不重试的配置下，必须靠体积触发收窄，否则整个会话每次都被 400 顶回来。
  const { sent, clientOut } = await runFull({ maxAttempts: 1, maxRequestBytes: 500 })
  assert.ok(sent.includes('"truncated":true'), '超上限时必须截断工具回包')
  assert.ok(!sent.includes(BIG), '3000 字回包应被截到 600 字以内')
  assert.ok(clientOut.includes('"promptTokenCount":550000'), 'oversize 收窄后必须保底上报 promptTokenCount，防饿死客户端 512k auto-compact')
  assert.ok(clientOut.includes('"totalTokenCount":550000'), 'totalTokenCount 必须同步按差额抬升')
}

export async function testInlineDataImagesAndThoughtSignatureDoNotTriggerOversizeNarrow() {
  // 2026-12-05 现场：2~3 张截图（inlineData）把整包推过 3.5MB，但真实 prompt 仅 53k tokens。
  // 改按有效文本字节判定后，非文本大块不得触发 oversize 收窄。
  const body = requestBody([
    { inlineData: { mimeType: 'image/png', data: 'I'.repeat(60_000) } },
    { inline_data: { mime_type: 'image/png', data: 'J'.repeat(60_000) } },
    { text: '看图', thoughtSignature: 'S'.repeat(40_000) },
  ])
  assert.ok(Buffer.byteLength(body) > 160_000, '整包远超 maxRequestBytes=20000')
  const { sent, clientOut } = await runFull({ maxAttempts: 1, maxRequestBytes: 20_000, body })
  assert.ok(sent.includes(BIG), '图片与签名不得误触 oversize 收窄，工具回包必须完整出站')
  assert.ok(!sent.includes('"truncated":true'), '不得出现收窄标记')
  assert.ok(clientOut.includes('"promptTokenCount":10'), '未收窄时不得改写上游原始 promptTokenCount')
}

export async function testOversizeNarrowFloorsPromptTokenCountInStreamingReleaseMode() {
  // 覆盖 PASS-STREAM 阈值放行通道：首帧含 functionCall 立即流式放行，尾帧才携带 usageMetadata
  const streamChunks = [
    'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"read_file","args":{"path":"x"}}}]}}]}}\n\n',
    'data: {"response":{"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":47000,"candidatesTokenCount":200,"totalTokenCount":47200}}}\n\n',
  ]
  const { sent, clientOut } = await runFull({
    maxAttempts: 1,
    maxRequestBytes: 500,
    ssePayload: streamChunks,
    streamChars: 800,
  })
  assert.ok(sent.includes('"truncated":true'), '有效文本超上限仍触发收窄')
  assert.ok(clientOut.includes('"promptTokenCount":550000'), '流式放行通道同样必须抬升 promptTokenCount 至保底值')
  assert.ok(clientOut.includes('"totalTokenCount":550200'), '流式放行通道 totalTokenCount 必须同步增加差额')
}

export async function testOversizePromptFloorCanBeDisabled() {
  const { sent, clientOut } = await runFull({ maxAttempts: 1, maxRequestBytes: 500, oversizePromptTokenFloor: 0 })
  assert.ok(sent.includes('"truncated":true'), '超上限仍触发收窄')
  assert.ok(clientOut.includes('"promptTokenCount":10'), '显式配置 oversizePromptTokenFloor=0 时保持上游原值')
}

export async function testNarrowingStillAvailableOnLastRetryRung() {
  // 假上游永远返回正常 200，所以不会触发重试；这里只锁定"不重试=不收窄"的主路径。
  // 最后一档收窄的行为由 narrow.test.mjs 的 shouldNarrow 单测覆盖。
  const sent = await run(3)
  assert.ok(sent.includes(BIG), '第一发（attempt=0）同样不得收窄')
}
