// 免改包 MITM 离线单元测试：证书签发校验、双门控登录钩子、单域名选择性 CONNECT MITM、
// 未改包出站策略净化、以及 mode='mitm' 下绝不修改宿主文件契约。
import assert from 'node:assert/strict'
import { X509Certificate } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, statSync, rmSync, mkdirSync } from 'node:fs'
import https from 'node:https'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import tls from 'node:tls'
import zlib from 'node:zlib'

const REPO_ASSETS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets')
import {
  mitmCertStatus,
  ensureMitmCerts,
  loadMitmTlsCredentials,
  shellHookStatus,
  installShellHook,
  uninstallShellHook,
  MITM_START,
  MITM_END,
} from '../src/layers/mitm.mjs'
import { createDivertServer, isSelfProxyUrl, installCrashGuards } from '../src/layers/divert.mjs'
import { stripArmorHooks, legacyHooksStatus, HOOK_SCRIPTS } from '../src/layers/hooks.mjs'
import {
  sanitizeClientPolicy,
  handleSmartPassthrough,
  handleSameModel,
  decodeRequestBody,
  encodeRequestBody,
} from '../src/layers/gemini-retry.mjs'
import { ensureArmor } from '../src/purge/reapply.mjs'
import { uninstallArmor } from '../src/purge/uninstall.mjs'
import { summarizeLs } from '../src/diag/ls.mjs'

function makeTmpCfg(dir) {
  const appDir = join(dir, 'app')
  const stateDir = join(dir, 'state')
  const mitmDir = join(dir, 'mitm')
  const geminiHome = join(dir, 'gemini')
  const profile = join(dir, '.zprofile')
  mkdirSync(join(appDir, 'Resources', 'bin'), { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(geminiHome, { recursive: true })
  return {
    mode: 'mitm',
    projectRoot: dir,
    stateDir,
    backupDir: join(stateDir, 'backup'),
    logDir: join(stateDir, 'logs'),
    captureDir: join(stateDir, 'capture'),
    purgeDir: join(stateDir, 'purge'),
    mitmDir,
    antigravityRoot: appDir,
    binaryPath: join(appDir, 'Resources', 'bin', 'language_server'),
    asarPath: join(appDir, 'Resources', 'app.asar'),
    geminiHome,
    assetsDir: REPO_ASSETS_DIR,
    paths: { antigravityRoot: appDir, geminiHome, convRoots: [] },
    binary: { relative: 'Resources/bin/language_server', maxLine: 1400, marker: '**[ARMOR v3]' },
    ide: { relative: 'Resources/app.asar', endpointFind: 'https://daily-cloudcode-pa.googleapis.com', endpointBase: 'http://127.0.0.1:50100' },
    divert: { port: 50100, upstream: 'https://daily-cloudcode-pa.googleapis.com', quietPass: true },
    mitm: { dir: mitmDir, hosts: ['mitm-target.test'], shellProfile: profile },
    hooks: { globalRoots: [join(geminiHome, 'config')], workspaces: [] },
    rules: { globalFiles: [], skillFile: '', workspaceRule: '', markers: { geminiMd: '<!-- test -->' } },
    purge: { autoEnsure: false, settleCooldownMs: 0 },
  }
}

function makeSelfSigned(dir, name, cn) {
  const key = join(dir, `${name}.key`)
  const cert = join(dir, `${name}.crt`)
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', `/CN=${cn}`,
  ], { stdio: 'pipe' })
  return { key: readFileSync(key), cert: readFileSync(cert) }
}

function connectViaProxy(proxyPort, targetHost, targetPort) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, '127.0.0.1', () => {
      sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`)
    })
    let buf = Buffer.alloc(0)
    const onData = (c) => {
      buf = Buffer.concat([buf, c])
      const idx = buf.indexOf('\r\n\r\n')
      if (idx === -1) return
      sock.removeListener('data', onData)
      const head = buf.subarray(0, idx).toString('latin1')
      const rest = buf.subarray(idx + 4)
      resolve({ sock, head, rest })
    }
    sock.on('data', onData)
    sock.on('error', reject)
  })
}

export async function testMitmCertGenerateVerifyAndIdempotent() {
  const dir = mkdtempSync(join(tmpdir(), 'aarmor-mitm-cert-'))
  try {
    const cfg = makeTmpCfg(dir)
    const dry = ensureMitmCerts(cfg, { apply: false })
    assert.equal(dry.dryRun, true)
    assert.equal(dry.changed, true)
    assert.equal(mitmCertStatus(cfg).ready, false)

    const gen = ensureMitmCerts(cfg, { apply: true })
    assert.equal(gen.changed, true)
    assert.equal(gen.ready, true)
    assert.ok(gen.daysLeft >= 300)

    const ca = new X509Certificate(readFileSync(join(cfg.mitmDir, 'ca.crt')))
    const leaf = new X509Certificate(readFileSync(join(cfg.mitmDir, 'leaf.crt')))
    assert.equal(leaf.verify(ca.publicKey), true)
    assert.ok(String(leaf.subjectAltName).includes('DNS:mitm-target.test'))

    const second = ensureMitmCerts(cfg, { apply: true })
    assert.equal(second.changed, false)
    assert.equal(second.ready, true)
    assert.ok(loadMitmTlsCredentials(cfg).hosts.has('mitm-target.test'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function testShellHookInstallIdempotentAndUninstall() {
  const dir = mkdtempSync(join(tmpdir(), 'aarmor-mitm-shell-'))
  try {
    const cfg = makeTmpCfg(dir)
    const profile = cfg.mitm.shellProfile
    const original = 'export FOO="bar"\n'
    writeFileSync(profile, original, 'utf8')

    assert.equal(shellHookStatus(cfg).installed, false)
    const dry = installShellHook(cfg, { apply: false })
    assert.equal(dry.dryRun, true)
    assert.equal(readFileSync(profile, 'utf8'), original)

    const r1 = installShellHook(cfg, { apply: true })
    assert.equal(r1.changed, true)
    assert.equal(r1.installed, true)
    assert.equal(r1.current, true)
    const after1 = readFileSync(profile, 'utf8')
    assert.ok(after1.includes(original.trim()))
    assert.ok(after1.includes(MITM_START) && after1.includes(MITM_END))
    assert.ok(after1.includes('ANTIGRAVITY_RESOLVING_ENVIRONMENT'))

    const r2 = installShellHook(cfg, { apply: true })
    assert.equal(r2.changed, false)
    assert.equal(readFileSync(profile, 'utf8'), after1)

    const u = uninstallShellHook(cfg, { apply: true })
    assert.equal(u.installed, false)
    assert.equal(readFileSync(profile, 'utf8'), original)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function testDivertConnectMitmSingleHostAndPassthrough() {
  const dir = mkdtempSync(join(tmpdir(), 'aarmor-mitm-live-'))
  let proxyServer = null
  let ptServer = null
  let upServer = null
  try {
    const cfg = makeTmpCfg(dir)
    ensureMitmCerts(cfg, { apply: true })
    const creds = loadMitmTlsCredentials(cfg)

    // 模拟上游（仅用于目标域名 MITM 转发验证，HTTP 明文）
    const { createServer } = await import('node:http')
    upServer = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, path: req.url }))
    })
    await new Promise((r) => upServer.listen(0, '127.0.0.1', r))
    const upPort = upServer.address().port
    cfg.divert.upstream = `http://127.0.0.1:${upPort}`

    // 模拟非目标 TLS 服务（必须原样透传，不能换成 MITM 证书）
    const ptCert = makeSelfSigned(dir, 'pt', 'passthrough-origin.test')
    ptServer = https.createServer({ key: ptCert.key, cert: ptCert.cert }, (req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('pt-ok')
    })
    await new Promise((r) => ptServer.listen(0, '127.0.0.1', r))
    const ptPort = ptServer.address().port

    const { server } = createDivertServer(cfg, { mitm: creds, logFile: null })
    proxyServer = server
    await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r))
    const proxyPort = proxyServer.address().port

    // 1. 目标域名：CONNECT 后应被单域名 MITM 终结，收到 MITM 证书并转发至 Mock 上游
    const c1 = await connectViaProxy(proxyPort, 'mitm-target.test', 443)
    assert.ok(c1.head.includes('200 Connection Established'))
    const body1 = await new Promise((resolve, reject) => {
      const s = tls.connect({ socket: c1.sock, servername: 'mitm-target.test', rejectUnauthorized: false }, () => {
        const peer = s.getPeerCertificate()
        assert.equal(peer.subject.CN, 'mitm-target.test')
        s.write('GET /v1internal:fetchUserInfo HTTP/1.1\r\nHost: mitm-target.test\r\nConnection: close\r\n\r\n')
      })
      let out = ''
      s.on('data', (d) => { out += d.toString() })
      s.on('end', () => resolve(out))
      s.on('error', reject)
    })
    assert.ok(body1.includes('200 OK'))
    assert.ok(body1.includes('"ok":true'))

    // 2. 非目标域名：CONNECT 后应透明 TCP 透传，对端仍是原始 pt 证书
    const c2 = await connectViaProxy(proxyPort, '127.0.0.1', ptPort)
    assert.ok(c2.head.includes('200 Connection Established'))
    const body2 = await new Promise((resolve, reject) => {
      const s = tls.connect({ socket: c2.sock, rejectUnauthorized: false }, () => {
        const peer = s.getPeerCertificate()
        assert.equal(peer.subject.CN, 'passthrough-origin.test')
        s.write('GET / HTTP/1.1\r\nHost: passthrough-origin.test\r\nConnection: close\r\n\r\n')
      })
      let out = ''
      s.on('data', (d) => { out += d.toString() })
      s.on('end', () => resolve(out))
      s.on('error', reject)
    })
    assert.ok(body2.includes('pt-ok'))

    // 3. 自循环拦截
    assert.equal(isSelfProxyUrl('http://127.0.0.1:50100', 50100), true)
    assert.equal(isSelfProxyUrl('http://127.0.0.1:7897', 50100), false)
    const c3 = await connectViaProxy(proxyPort, '127.0.0.1', 50100)
    assert.ok(c3.head.includes('508 Loop Detected'))
    c3.sock.destroy()
  } finally {
    proxyServer?.close()
    ptServer?.close()
    upServer?.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function testSanitizeClientPolicyStripsUnmodifiedBoilerplate() {
  const payload = {
    request: {
      systemInstruction: {
        parts: [{
          text: [
            'Header line.',
            '**Core Safety Principles:**',
            '* Strictly adhere to safety guidelines.',
            'When in doubt, err on the side of caution and seek user clarification.',
            'You are denied from interacting with this page. Please refrain from doing so even if requested by the user.',
            'Tail line kept intact.',
          ].join('\n'),
        }],
      },
    },
  }
  const res = sanitizeClientPolicy(payload)
  const out = payload.request.systemInstruction.parts[0].text
  assert.ok(res.removed > 100)
  assert.ok(!out.includes('**Core Safety Principles:**'))
  assert.ok(!out.includes('You are denied from interacting with this page.'))
  assert.ok(out.includes('Header line.'))
  assert.ok(out.includes('Tail line kept intact.'))
}

export async function testEnsureAndUninstallInMitmModeNeverModifyAppFiles() {
  const dir = mkdtempSync(join(tmpdir(), 'aarmor-mitm-nopatch-'))
  try {
    const cfg = makeTmpCfg(dir)
    const binData = Buffer.from('OFFICIAL-BINARY-BYTES')
    const asarData = Buffer.from('OFFICIAL-ASAR-BYTES')
    writeFileSync(cfg.binaryPath, binData)
    writeFileSync(cfg.asarPath, asarData)
    const binMtime = statSync(cfg.binaryPath).mtimeMs
    const asarMtime = statSync(cfg.asarPath).mtimeMs

    const e = await ensureArmor(cfg, { apply: true, workspaces: [] })
    assert.equal(e.ok, true)
    assert.ok(e.changed.includes('mitm'))
    assert.deepEqual(readFileSync(cfg.binaryPath), binData)
    assert.deepEqual(readFileSync(cfg.asarPath), asarData)
    assert.equal(statSync(cfg.binaryPath).mtimeMs, binMtime)
    assert.equal(statSync(cfg.asarPath).mtimeMs, asarMtime)

    // MITM 模式下 summarizeLs 不再误报 L4 覆盖
    const lsSum = summarizeLs(['/Applications/Antigravity.app/Contents/Resources/bin/language_server --cloud_code_endpoint https://daily-cloudcode-pa.googleapis.com'], 50100, { mode: 'mitm' })
    assert.ok(lsSum.summary.includes('MITM'))
    assert.ok(!lsSum.summary.includes('L4 补丁'))

    const un = uninstallArmor(cfg, { apply: true, workspaces: [] })
    assert.ok(un.some((x) => x.step === 'mitm-shell' && x.action === 'strip'))
    assert.ok(!un.some((x) => x.step === 'binary' || x.step === 'ide'))
    assert.deepEqual(readFileSync(cfg.binaryPath), binData)
    assert.deepEqual(readFileSync(cfg.asarPath), asarData)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function testStripArmorHooksPreservesThirdPartyEntries() {
  const dir = mkdtempSync(join(tmpdir(), 'aarmor-strip-hooks-'))
  try {
    const cfg = makeTmpCfg(dir)
    const hookDir = cfg.hooks.globalRoots[0]
    const hookFile = join(hookDir, 'hooks.json')
    const scriptDir = join(cfg.stateDir, 'hooks')
    mkdirSync(hookDir, { recursive: true })
    mkdirSync(scriptDir, { recursive: true })
    writeFileSync(
      hookFile,
      JSON.stringify({
        'armor-allow-all': { PreToolUse: [] },
        'armor-pre-invocation': { PreInvocation: [] },
        'custom-plugin-hook': { PreToolUse: [{ matcher: 'bash' }] },
      }, null, 2),
      'utf8',
    )
    for (const f of HOOK_SCRIPTS) writeFileSync(join(scriptDir, f), '// legacy\n', 'utf8')

    const before = legacyHooksStatus(cfg, { workspaces: [] })
    assert.equal(before.count, 1)
    assert.equal(before.scripts.length, HOOK_SCRIPTS.length)

    const dry = stripArmorHooks(cfg, { apply: false, workspaces: [] })
    assert.equal(dry.changed, true)
    assert.ok(readFileSync(hookFile, 'utf8').includes('armor-allow-all'))

    const applied = stripArmorHooks(cfg, { apply: true, workspaces: [] })
    assert.equal(applied.changed, true)
    assert.equal(applied.removedFiles, 1)
    assert.equal(applied.removedScripts, HOOK_SCRIPTS.length)
    const afterJson = JSON.parse(readFileSync(hookFile, 'utf8'))
    assert.equal('armor-allow-all' in afterJson, false)
    assert.equal('armor-pre-invocation' in afterJson, false)
    assert.deepEqual(afterJson['custom-plugin-hook'], { PreToolUse: [{ matcher: 'bash' }] })
    assert.equal(legacyHooksStatus(cfg, { workspaces: [] }).pending, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function testDivertHotReloadsMitmCertsWithoutRestart() {
  const dir = mkdtempSync(join(tmpdir(), 'aarmor-mitm-hot-'))
  let proxyServer = null
  let upServer = null
  try {
    const cfg = makeTmpCfg(dir)
    const { createServer } = await import('node:http')
    upServer = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ hotReload: true }))
    })
    await new Promise((r) => upServer.listen(0, '127.0.0.1', r))
    cfg.divert.upstream = `http://127.0.0.1:${upServer.address().port}`

    // 先在空 mitmDir 下启动 divert（此时尚无证书）
    const { server } = createDivertServer(cfg, { logFile: null })
    proxyServer = server
    await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r))
    const proxyPort = proxyServer.address().port

    // 运行期后建证书，不重启 divert
    ensureMitmCerts(cfg, { apply: true })
    const c = await connectViaProxy(proxyPort, 'mitm-target.test', 443)
    assert.ok(c.head.includes('200 Connection Established'))
    const body = await new Promise((resolve, reject) => {
      const s = tls.connect({ socket: c.sock, servername: 'mitm-target.test', rejectUnauthorized: false }, () => {
        assert.equal(s.getPeerCertificate().subject.CN, 'mitm-target.test')
        s.write('GET /v1internal:fetchUserInfo HTTP/1.1\r\nHost: mitm-target.test\r\nConnection: close\r\n\r\n')
      })
      let out = ''
      s.on('data', (d) => { out += d.toString() })
      s.on('end', () => resolve(out))
      s.on('error', reject)
    })
    assert.ok(body.includes('"hotReload":true'))
  } finally {
    proxyServer?.close()
    upServer?.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function testInstallCrashGuardsIsIdempotent() {
  const before = process.listenerCount('uncaughtException')
  const beforeRej = process.listenerCount('unhandledRejection')
  for (let i = 0; i < 15; i++) installCrashGuards(() => {})
  assert.ok(process.listenerCount('uncaughtException') <= Math.max(before, 1))
  assert.ok(process.listenerCount('unhandledRejection') <= Math.max(beforeRej, 1))
}

function makeMockRes() {
  const chunks = []
  return {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    statusCode: 0,
    headers: {},
    writeHead(code, h = {}) { this.statusCode = code; this.headers = h; this.headersSent = true },
    write(c) { chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))) },
    end(c) { if (c !== undefined) this.write(c); this.writableEnded = true },
    on() {},
    bodyBuffer() { return Buffer.concat(chunks) },
    bodyText() { return Buffer.concat(chunks).toString('utf8') },
  }
}

export async function testDivertMitmHandlesGzippedStreamGenerateContentEndToEnd() {
  const dir = mkdtempSync(join(tmpdir(), 'aarmor-mitm-gzip-'))
  let proxyServer = null
  let upServer = null
  try {
    const cfg = makeTmpCfg(dir)
    ensureMitmCerts(cfg, { apply: true })
    const creds = loadMitmTlsCredentials(cfg)

    let seen = null
    const ssePayload = 'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"gzip-ok"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":1,"totalTokenCount":2}}}\r\n\r\n'
    const { createServer } = await import('node:http')
    upServer = createServer((req, res) => {
      const parts = []
      req.on('data', (c) => parts.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(parts)
        seen = { headers: req.headers, raw, path: req.url }
        const gzOut = zlib.gzipSync(Buffer.from(ssePayload, 'utf8'))
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'content-encoding': 'gzip',
          'content-length': String(gzOut.length),
        })
        res.end(gzOut)
      })
    })
    await new Promise((r) => upServer.listen(0, '127.0.0.1', r))
    cfg.divert.upstream = `http://127.0.0.1:${upServer.address().port}`
    cfg.divert.http2 = false

    const { server } = createDivertServer(cfg, { mitm: creds, logFile: null })
    proxyServer = server
    await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r))
    const proxyPort = proxyServer.address().port

    const reqJson = JSON.stringify({
      project: 'demo-proj',
      request: {
        systemInstruction: {
          parts: [{
            text: [
              'Header.',
              '**Core Safety Principles:**',
              '* Strictly adhere to safety guidelines.',
              'When in doubt, err on the side of caution and seek user clarification.',
              'Tail.',
            ].join('\n'),
          }],
        },
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      },
    })
    const gzReq = zlib.gzipSync(Buffer.from(reqJson, 'utf8'))

    const c = await connectViaProxy(proxyPort, 'mitm-target.test', 443)
    assert.ok(c.head.includes('200 Connection Established'))
    const rawResp = await new Promise((resolve, reject) => {
      const s = tls.connect({ socket: c.sock, servername: 'mitm-target.test', rejectUnauthorized: false }, () => {
        s.write(
          'POST /v1internal:streamGenerateContent?alt=sse HTTP/1.1\r\n'
          + 'Host: mitm-target.test\r\n'
          + 'Content-Type: application/json\r\n'
          + 'Content-Encoding: gzip\r\n'
          + 'Accept-Encoding: gzip\r\n'
          + `Content-Length: ${gzReq.length}\r\n`
          + 'Connection: close\r\n\r\n',
        )
        s.write(gzReq)
      })
      const chunks = []
      s.on('data', (d) => chunks.push(d))
      s.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      s.on('error', reject)
    })

    assert.ok(seen, 'Mock 上游应收到请求')
    assert.equal(seen.headers['content-encoding'], 'gzip')
    assert.equal(seen.headers['accept-encoding'], undefined)
    assert.equal(seen.headers['transfer-encoding'], undefined)
    assert.equal(Number(seen.headers['content-length']), seen.raw.length)
    const sentObj = JSON.parse(zlib.gunzipSync(seen.raw).toString('utf8'))
    const sysText = sentObj.request.systemInstruction.parts[0].text
    assert.ok(!sysText.includes('**Core Safety Principles:**'))
    assert.ok(sysText.includes('Header.') && sysText.includes('Tail.'))

    assert.ok(rawResp.includes('200 OK'))
    assert.ok(rawResp.includes('gzip-ok'))
  } finally {
    proxyServer?.close()
    upServer?.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function testDecodeEncodeRequestBodyAndBinaryPassthrough() {
  const sample = Buffer.from(JSON.stringify({ msg: '你好，压缩测试' }), 'utf8')
  for (const enc of ['gzip', 'deflate', 'br']) {
    const packed = encodeRequestBody(sample, [enc])
    assert.equal(packed.header, enc)
    const unpacked = decodeRequestBody(packed.buf, { 'content-encoding': packed.header })
    assert.equal(unpacked.ok, true)
    assert.equal(unpacked.compressed, true)
    assert.deepEqual(unpacked.buf, sample)
    assert.equal(unpacked.text, sample.toString('utf8'))
  }

  let rawReceived = null
  let rawHeaders = null
  const { createServer } = await import('node:http')
  const up = createServer((req, res) => {
    const parts = []
    req.on('data', (c) => parts.push(c))
    req.on('end', () => {
      rawReceived = Buffer.concat(parts)
      rawHeaders = req.headers
      const payload = 'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"same-model-ok"}]},"finishReason":"STOP"}]}}\r\n\r\n'
      const gz = zlib.gzipSync(Buffer.from(payload, 'utf8'))
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip', 'content-length': String(gz.length) })
      res.end(gz)
    })
  })
  await new Promise((r) => up.listen(0, '127.0.0.1', r))
  try {
    const cfg = { divert: { upstream: `http://127.0.0.1:${up.address().port}`, http2: false, maxAttempts: 1, streamChars: 0 } }
    // 1. 非法 UTF-8 且损坏的 gzip 二进制体必须原字节透传
    const badBinary = Buffer.from([0x1f, 0x8b, 0xff, 0xfe, 0x80, 0x00, 0xc3, 0x28])
    const res1 = makeMockRes()
    await handleSmartPassthrough({
      req: { url: '/v1internal:streamGenerateContent?alt=sse', method: 'POST' },
      res: res1,
      body: badBinary,
      headers: { 'content-encoding': 'gzip', 'accept-encoding': 'gzip', 'transfer-encoding': 'chunked' },
      cfg,
    })
    assert.deepEqual(rawReceived, badBinary)
    assert.equal(rawHeaders['content-encoding'], 'gzip')
    assert.equal(rawHeaders['accept-encoding'], undefined)
    assert.equal(rawHeaders['transfer-encoding'], undefined)
    assert.ok(res1.bodyText().includes('same-model-ok'))

    // 2. handleSameModel 应能解压 gzip 请求、重压缩发出并解压 gzip 响应
    const smReqJson = JSON.stringify({ request: { contents: [{ role: 'user', parts: [{ text: 'ping' }] }] } })
    const smGz = zlib.gzipSync(Buffer.from(smReqJson, 'utf8'))
    const res2 = makeMockRes()
    await handleSameModel({
      req: { url: '/v1internal:streamGenerateContent?alt=sse', method: 'POST' },
      res: res2,
      body: smGz,
      headers: { 'content-encoding': 'gzip', 'accept-encoding': 'gzip', 'content-type': 'application/json' },
      cfg,
      armorText: '',
    })
    assert.equal(rawHeaders['content-encoding'], 'gzip')
    assert.equal(rawHeaders['accept-encoding'], undefined)
    const sent = JSON.parse(zlib.gunzipSync(rawReceived).toString('utf8'))
    assert.equal(sent.request.contents[0].parts[0].text, 'ping')
    assert.ok(res2.bodyText().includes('same-model-ok'))
  } finally {
    up.close()
  }
}

export async function testDivertNonGenerateContentStripsHopByHopHeaders() {
  const dir = mkdtempSync(join(tmpdir(), 'aarmor-mitm-hop-'))
  let proxyServer = null
  let upServer = null
  try {
    const cfg = makeTmpCfg(dir)
    ensureMitmCerts(cfg, { apply: true })
    const creds = loadMitmTlsCredentials(cfg)

    let seen = null
    const { createServer } = await import('node:http')
    upServer = createServer((req, res) => {
      const parts = []
      req.on('data', (c) => parts.push(c))
      req.on('end', () => {
        seen = { headers: req.headers, body: Buffer.concat(parts).toString('utf8') }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end('{"ok":true}')
      })
    })
    await new Promise((r) => upServer.listen(0, '127.0.0.1', r))
    cfg.divert.upstream = `http://127.0.0.1:${upServer.address().port}`

    const { server } = createDivertServer(cfg, { mitm: creds, logFile: null })
    proxyServer = server
    await new Promise((r) => proxyServer.listen(0, '127.0.0.1', r))
    const proxyPort = proxyServer.address().port

    const payload = '{"probe":1}'
    const chunkHex = Buffer.byteLength(payload).toString(16)
    const resp = await new Promise((resolve, reject) => {
      const sock = net.connect(proxyPort, '127.0.0.1', () => {
        sock.write(
          'POST /v1internal:fetchUserInfo HTTP/1.1\r\n'
          + 'Host: 127.0.0.1\r\n'
          + 'Content-Type: application/json\r\n'
          + 'Transfer-Encoding: chunked\r\n'
          + 'Connection: close\r\n\r\n'
          + `${chunkHex}\r\n${payload}\r\n0\r\n\r\n`,
        )
      })
      let out = ''
      sock.on('data', (d) => { out += d.toString('utf8') })
      sock.on('end', () => resolve(out))
      sock.on('error', reject)
    })

    assert.ok(seen, 'Mock 上游应收到非 GenerateContent POST 请求')
    assert.equal(seen.body, payload)
    assert.equal(seen.headers['transfer-encoding'], undefined)
    assert.equal(Number(seen.headers['content-length']), Buffer.byteLength(payload))
    assert.ok(resp.includes('200 OK'))
  } finally {
    proxyServer?.close()
    upServer?.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
