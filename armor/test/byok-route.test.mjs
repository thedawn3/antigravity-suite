// v1.9.13：BYOK 出口路由。
// 客户端用 GEMINI_API_KEY + GOOGLE_GEMINI_BASE_URL 时走标准 Gemini API 形态（/v1beta/...），
// 与 cloudcode 的 /v1internal 是两个上游。这里锁死：路径分流、header/query 原样转发、
// 以及 BYOK 的生成请求同样经过 handleSmartPassthrough 的净化链路。
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createDivertServer } from '../src/layers/divert.mjs'
import { toGeminiApiBody, pickByokModel, wrapGeminiSse } from '../src/layers/gemini-retry.mjs'

const SSE = 'data: ' + JSON.stringify({
  candidates: [{ content: { role: 'model', parts: [{ text: 'BYOK-OK' }] }, finishReason: 'STOP' }],
}) + '\r\n\r\n'

function startUpstream(tag, opts = {}) {
  const hits = []
  const server = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => { b += c })
    req.on('end', () => {
      hits.push({ url: req.url, key: req.headers['x-goog-api-key'] || null, auth: req.headers.authorization || null, body: b })
      if (opts.status && opts.status !== 200) {
        res.writeHead(opts.status, { 'Content-Type': 'application/json' })
        return res.end(JSON.stringify({ error: { code: opts.status, message: 'denied' } }))
      }
      if (req.url.includes('GenerateContent')) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        return res.end(SSE.replace('BYOK-OK', tag))
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ tag, models: [] }))
    })
  })
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port, hits })))
}

async function runProxy(extra = {}, cloudOpts = {}) {
  const cloud = await startUpstream('CLOUD', cloudOpts)
  const byok = await startUpstream('BYOK')
  const dir = join(tmpdir(), 'aarmor-byok-' + process.pid + '-' + Date.now())
  mkdirSync(dir, { recursive: true })
  const cfg = {
    logDir: dir, stateDir: dir, geminiHome: dir,
    divert: {
      port: 0, upstream: 'http://127.0.0.1:' + cloud.port,
      byokUpstream: 'http://127.0.0.1:' + byok.port,
      passThrough: true, maxAttempts: 1, http2: false, capture: false,
      blockFallback: 'neutral', quietPass: false,
      ...extra,
    },
  }
  const { server } = createDivertServer(cfg, { logFile: join(dir, 'divert.log') })
  const port = await new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)))
  return {
    cloud, byok, dir,
    url: 'http://127.0.0.1:' + port,
    close() { server.close(); cloud.server.close(); byok.server.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

export async function testByokGenerateContentGoesToByokUpstream() {
  const p = await runProxy()
  try {
    const body = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] })
    const res = await fetch(p.url + '/v1beta/models/gemini-3-flash:streamGenerateContent?alt=sse&key=TEMP-KEY', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': 'TEMP-KEY' },
      body,
    })
    await res.text()
    assert.equal(p.byok.hits.length, 1, 'BYOK 生成请求必须打到 byokUpstream')
    assert.equal(p.cloud.hits.length, 0, '不许打到 cloudcode')
    assert.ok(p.byok.hits[0].url.includes('/v1beta/models/gemini-3-flash:streamGenerateContent'), '路径必须保留')
    assert.ok(p.byok.hits[0].url.includes('key=TEMP-KEY'), 'query 里的 key 必须原样转发')
    assert.equal(p.byok.hits[0].key, null, '不许再带头鉴权（头+query 会 400）')
    assert.ok(p.byok.hits[0].body.includes('hello'), '请求体必须转发')
  } finally { p.close() }
}

export async function testCloudcodeGenerateContentStaysOnCloudUpstream() {
  const p = await runProxy()
  try {
    const body = JSON.stringify({ project: 'p', request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } })
    const res = await fetch(p.url + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
    })
    await res.text()
    assert.equal(p.cloud.hits.length, 1, 'cloudcode 路径必须仍走原上游')
    assert.equal(p.byok.hits.length, 0)
  } finally { p.close() }
}

export async function testByokModelListRelaysToByokUpstream() {
  const p = await runProxy()
  try {
    const res = await fetch(p.url + '/v1beta/models?key=TEMP-KEY')
    const text = await res.text()
    assert.equal(p.byok.hits.length, 1, '非 GenerateContent 的 BYOK 路径也要分流')
    assert.equal(p.cloud.hits.length, 0)
    assert.ok(p.byok.hits[0].url.includes('/v1beta/models'), '路径必须保留')
    assert.ok(text.includes('BYOK'), '响应必须原样回传')
  } finally { p.close() }
}

// ── v1.9.13：主链路协议翻译（cloudcode -> Gemini API）──

export function testToGeminiApiBodyDropsCloudcodeOnlyFields() {
  const cloud = {
    project: 'p', requestId: 'r', model: 'gemini-3.5-flash-lite', userAgent: 'antigravity', requestType: 'agent',
    request: {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      systemInstruction: { parts: [{ text: 'sys' }] },
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: 'LOW' } },
      sessionId: '-123', labels: { trajectory_id: 't' },
    },
  }
  const out = toGeminiApiBody(cloud)
  assert.deepEqual(Object.keys(out).sort(), ['contents', 'generationConfig', 'systemInstruction'].sort())
  assert.equal(out.sessionId, undefined, 'sessionId 不是 Gemini API 字段')
  assert.equal(out.project, undefined)
  assert.equal(out.request, undefined, '不许把 request 壳原样带过去')
  assert.equal(out.contents[0].parts[0].text, 'hi')
}

export function testPickByokModelMapsOrchestratorOnly() {
  assert.equal(pickByokModel({ model: 'gemini-3.5-flash-lite' }, {}), 'gemini-3.5-flash-lite', '正常模型名原样透传')
  assert.equal(pickByokModel({ model: 'gemini-pro-orchestrator' }, { byokDefaultModel: 'gemini-2.5-pro' }), 'gemini-2.5-pro')
  assert.equal(pickByokModel({ model: 'internal-flash' }, { byokDefaultModel: 'gemini-2.5-flash' }), 'gemini-2.5-flash')
  assert.equal(pickByokModel({ model: 'gemini-3-flash-tiered' }, { byokModelMap: { 'tiered': 'gemini-3.8-flash-tiered' } }), 'gemini-3.8-flash-tiered')
  // 客户端模型名 -> BYOK 实际可用的模型
  assert.equal(pickByokModel({ model: 'gemini-4-hydrogen-high' }, { byokModelMap: { 'gemini-4-hydrogen': 'gemini-4-hydrogen' } }), 'gemini-4-hydrogen')
  assert.equal(pickByokModel({ model: 'gemini-pro-orchestrator-argon' }, { byokModelMap: { 'gemini-pro-orchestrator-argon': 'gemini-4-argon-medium', 'gemini-pro-orchestrator': 'gemini-4-carbon-medium' } }), 'gemini-4-argon-medium')
}

export function testWrapGeminiSseAddsResponseEnvelope() {
  const raw = 'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n'
  const out = wrapGeminiSse(raw)
  const line = out.split('\n').find((l) => l.startsWith('data:'))
  const j = JSON.parse(line.slice(5).trim())
  assert.ok(j.response, '必须包上 response 信封')
  assert.equal(j.response.candidates[0].content.parts[0].text, 'ok')
  assert.equal(j.traceId, '')
  // 已经是 cloudcode 形状的不重复包
  const already = 'data: ' + JSON.stringify({ response: { candidates: [] }, traceId: 't', metadata: {} }) + '\n\n'
  assert.equal(wrapGeminiSse(already), already)
}

export async function testCloudcodeRequestIsTranslatedToGeminiApi() {
  const p = await runProxy({ byokTranslate: true, byokApiKey: 'TEMP-KEY', byokHttp2: false })
  try {
    const body = JSON.stringify({
      project: 'p', requestId: 'r', model: 'gemini-3.5-flash-lite', userAgent: 'antigravity', requestType: 'agent',
      request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }], sessionId: '-123' },
    })
    const res = await fetch(p.url + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer OLD' }, body,
    })
    const text = await res.text()
    assert.equal(p.byok.hits.length, 1, '翻译后必须打到 byokUpstream')
    assert.equal(p.cloud.hits.length, 0, '不许再打被封的 cloudcode')
    const hit = p.byok.hits[0]
    assert.ok(hit.url.includes('/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent'), '模型与路径必须翻译正确（实际 ' + hit.url + '）')
    assert.ok(hit.url.includes('key=TEMP-KEY'), 'key 必须放在 query（中转只认 query key）')
    assert.equal(hit.key, null, '不许再带头鉴权（头+query 会 400）')
    const sent = JSON.parse(hit.body)
    assert.equal(sent.project, undefined, 'cloudcode 顶层字段不许出站')
    assert.equal(sent.request, undefined)
    assert.equal(sent.contents[0].parts[0].text, 'hello')
    const frame = text.split('\n').find((l) => l.startsWith('data:'))
    assert.ok(JSON.parse(frame.slice(5).trim()).response, '回给客户端的帧必须包回 response（实际 ' + text.slice(0, 240) + '）')
  } finally { p.close() }
}

export async function testAccountPreferFallsBackToByokOn403() {
  const p = await runProxy(
    { byokTranslate: true, byokPrefer: 'account', byokApiKey: 'TEMP-KEY', byokHttp2: false },
    { status: 403 },
  )
  try {
    const body = JSON.stringify({
      project: 'p', requestId: 'r', model: 'gemini-3.5-flash-lite', userAgent: 'antigravity', requestType: 'agent',
      request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
    })
    const res = await fetch(p.url + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer OLD' }, body,
    })
    const text = await res.text()
    assert.equal(p.cloud.hits.length, 1, 'account 优先：先按账号令牌发一次')
    assert.equal(p.byok.hits.length, 1, '401/403 后必须切 BYOK 重发')
    assert.equal(p.cloud.hits[0].auth, 'Bearer OLD', '第一次必须带原账号令牌')
    assert.ok(p.byok.hits[0].url.includes('/v1beta/models/gemini-3.5-flash-lite:streamGenerateContent'))
    assert.ok(p.byok.hits[0].url.includes('key=TEMP-KEY'), 'fallback 也必须用 query key')
    const frame = text.split('\n').find((l) => l.startsWith('data:'))
    assert.ok(JSON.parse(frame.slice(5).trim()).response, 'fallback 的 Gemini 帧也必须包回 response')
    assert.ok(text.includes('BYOK'), '客户端最终拿到的是 BYOK 的响应')
  } finally { p.close() }
}

export async function testAccountPreferKeepsAccountWhenItWorks() {
  const p = await runProxy({ byokTranslate: true, byokPrefer: 'account', byokApiKey: 'TEMP-KEY' })
  try {
    const body = JSON.stringify({
      project: 'p', requestId: 'r', model: 'gemini-3.5-flash-lite', userAgent: 'antigravity', requestType: 'agent',
      request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
    })
    const res = await fetch(p.url + '/v1internal:streamGenerateContent?alt=sse', {
      method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer GOOD' }, body,
    })
    const text = await res.text()
    assert.equal(p.cloud.hits.length, 1, '账号可用时走账号')
    assert.equal(p.byok.hits.length, 0, '账号可用时不许碰 BYOK')
    assert.ok(text.includes('CLOUD'), '响应来自账号上游')
  } finally { p.close() }
}
