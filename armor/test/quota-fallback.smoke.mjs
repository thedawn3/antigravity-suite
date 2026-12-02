// 冒烟：上游 429 时，passThrough 车道应直接停止并按官方 429 原样透传（不伪造 200 SSE 污染上下文、不做全局熔断）。
import http from 'node:http'
import assert from 'node:assert'
import { handleSmartPassthrough, inQuotaCooldown, QUOTA_FALLBACK_TEXT } from '../src/layers/gemini-retry.mjs'

const OFFICIAL_429 = JSON.stringify({
  error: {
    code: 429,
    message: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 43s.',
    status: 'RESOURCE_EXHAUSTED',
  },
})

let upstreamHits = 0
const upstream = http.createServer((req, res) => {
  upstreamHits++
  res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '43' })
  res.end(OFFICIAL_429)
})
await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
const port = upstream.address().port

const cfg = { divert: { upstream: `http://127.0.0.1:${port}`, maxAttempts: 3, http2: false } }
const body = Buffer.from(JSON.stringify({ request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } }))

function clientRequest() {
  return new Promise((resolve, reject) => {
    const req = { url: '/v1internal:streamGenerateContent?alt=sse' }
    const chunks = []
    const res = {
      headersSent: false, destroyed: false, writableEnded: false,
      writeHead(code, headers) { this.code = code; this.headers = headers; this.headersSent = true },
      write(c) { chunks.push(c) },
      end(c) { if (c) chunks.push(c); this.writableEnded = true; resolve({ code: this.code, headers: this.headers, out: chunks.join('') }) },
    }
    handleSmartPassthrough({ req, res, body, headers: {}, cfg, armorText: '', log: () => {} }).catch(reject)
  })
}

const r1 = await clientRequest()
assert.strictEqual(r1.code, 429, '应原样透传 429 状态码（而非伪造 200）')
assert.strictEqual(r1.headers['Retry-After'], '43', '应保留 Retry-After 头')
assert.strictEqual(r1.out, OFFICIAL_429, '应原样返回官方 429 JSON 响应体')
assert.ok(!r1.out.includes(QUOTA_FALLBACK_TEXT), '不得回传会污染上下文的本地额度说明')
assert.strictEqual(upstreamHits, 1, '命中 429 应直接停止，不重试')
assert.strictEqual(inQuotaCooldown(), false, '不应进入全局熔断窗口')

const r2 = await clientRequest()
assert.strictEqual(r2.code, 429, '后续请求仍应打到上游并按官方返回 429')
assert.strictEqual(upstreamHits, 2, '后续请求（如切换模型）不被全局熔断拦截')

console.log('PASS: 429 直接停止并按官方响应返回（无上下文污染、无全局熔断）')
upstream.close()
process.exit(0)
