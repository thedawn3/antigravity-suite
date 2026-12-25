// 层 5：本地拦截式代理
//  - /v1internal:streamGenerateContent  -> Google 原生透传（剥自家装甲 + 净化后发出）
//  - 其它 /v1internal:*                 -> 透传上游（模型清单/鉴权/实验照常）
//  - 可选 sameModel：同模型重采样重试（不换模型、不接第三方端点）
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import { URL } from 'node:url'
import { mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createDetailLogger, createRotatingLogger, pruneCaptures } from '../rotlog.mjs'
import { log } from '../log.mjs'
import { describeToken, tokenLine } from '../diag/token.mjs'
import { probeToken, tokenInfoLine } from '../diag/tokeninfo.mjs'
import { handleSameModel, handleSmartPassthrough, setOwnArmorSources, collectOwnArmorSources, SAFE_DELIVERABLE_DIRECTIVE } from './gemini-retry.mjs'
import { loadMitmTlsCredentials, resolveMitmPaths } from './mitm.mjs'

let crashReporter = null
let crashGuardsInstalled = false

/** 证书按 leaf.crt mtimeMs 节流热加载（5s 间隔），后建或续签证书无需重启 divert。 */
function createMitmCredLoader(cfg, explicitMitm) {
  if (explicitMitm === false) return { get: () => null, initialHosts: [] }
  if (explicitMitm && typeof explicitMitm === 'object') {
    const hosts = explicitMitm.hosts instanceof Set
      ? explicitMitm.hosts
      : new Set(Array.isArray(explicitMitm.hosts) ? explicitMitm.hosts : [])
    const normalized = { key: explicitMitm.key, cert: explicitMitm.cert, hosts }
    return { get: () => normalized, initialHosts: [...hosts] }
  }
  const enabled = cfg.mode === 'mitm' || cfg.mitm?.enabled !== false
  if (!enabled) return { get: () => null, initialHosts: [] }
  const { leafCert } = resolveMitmPaths(cfg)
  let cache = { mtimeMs: -1, checkedAt: 0, creds: loadMitmTlsCredentials(cfg) }
  if (cache.creds) {
    try { cache.mtimeMs = statSync(leafCert).mtimeMs } catch {}
  }
  const get = () => {
    const now = Date.now()
    if (cache.creds && now - cache.checkedAt < 5000) return cache.creds
    cache.checkedAt = now
    try {
      const mtimeMs = statSync(leafCert).mtimeMs
      if (!cache.creds || mtimeMs !== cache.mtimeMs) {
        const next = loadMitmTlsCredentials(cfg)
        if (next) {
          cache.creds = next
          cache.mtimeMs = mtimeMs
        }
      }
    } catch {
      cache.creds = null
      cache.mtimeMs = -1
    }
    return cache.creds
  }
  return { get, initialHosts: cache.creds ? [...cache.creds.hosts] : [] }
}

/** 判断代理 URL 是否指向 divert 自身监听端口（防止自循环死锁）。 */
export function isSelfProxyUrl(rawUrl, listenPort) {
  if (!rawUrl) return false
  try {
    const u = new URL(String(rawUrl).includes('://') ? String(rawUrl) : `http://${rawUrl}`)
    const h = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    const p = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
    return (h === '127.0.0.1' || h === 'localhost' || h === '::1') && p === Number(listenPort)
  } catch {
    return false
  }
}

/** 清理指向自身的代理环境变量，避免从 Antigravity 内部重启 divert 时自循环。 */
export function sanitizeSelfProxyEnv(listenPort, say = () => {}) {
  const removed = []
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    if (isSelfProxyUrl(process.env[k], listenPort)) {
      delete process.env[k]
      removed.push(k)
    }
  }
  if (removed.length) say('MITM-ENV 已剔除自循环代理变量: ' + removed.join(','))
  return removed
}

function parseConnectTarget(rawTarget) {
  const s = String(rawTarget || '').trim()
  if (s.startsWith('[')) {
    const end = s.indexOf(']')
    if (end !== -1) {
      const host = s.slice(1, end)
      const portStr = s.slice(end + 1).replace(/^:/, '')
      return { host, port: Number(portStr) || 443 }
    }
  }
  const idx = s.lastIndexOf(':')
  if (idx === -1) return { host: s, port: 443 }
  return { host: s.slice(0, idx), port: Number(s.slice(idx + 1)) || 443 }
}

/** 通过可选外部 HTTP 代理发起透明 CONNECT 隧道；未配置时直接 TCP 连接目标。 */
function openTunnel({ host, port, upstreamProxy, listenPort, onReady, onError }) {
  if (upstreamProxy && !isSelfProxyUrl(upstreamProxy, listenPort)) {
    let pu
    try {
      pu = new URL(upstreamProxy.includes('://') ? upstreamProxy : `http://${upstreamProxy}`)
    } catch {
      pu = null
    }
    if (pu) {
      const pPort = Number(pu.port || (pu.protocol === 'https:' ? 443 : 80))
      const up = net.connect({ host: pu.hostname, port: pPort })
      let settled = false
      const fail = (err) => {
        if (settled) return
        settled = true
        try { up.destroy() } catch {}
        onError(err)
      }
      up.setTimeout(15000, () => fail(new Error('upstream-proxy-connect-timeout')))
      up.on('error', fail)
      up.once('connect', () => {
        const auth = (pu.username || pu.password)
          ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(pu.username)}:${decodeURIComponent(pu.password)}`).toString('base64')}\r\n`
          : ''
        up.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n${auth}\r\n`)
        let buf = Buffer.alloc(0)
        const onData = (chunk) => {
          buf = Buffer.concat([buf, chunk])
          const sep = buf.indexOf('\r\n\r\n')
          if (sep === -1) {
            if (buf.length > 16384) fail(new Error('upstream-proxy-header-too-large'))
            return
          }
          up.removeListener('data', onData)
          const statusLine = buf.subarray(0, sep).toString('latin1').split('\r\n')[0] || ''
          if (!/\s200\b/.test(statusLine)) {
            fail(new Error('upstream-proxy-rejected: ' + statusLine))
            return
          }
          settled = true
          up.setTimeout(0)
          const extra = buf.subarray(sep + 4)
          onReady(up, extra)
        }
        up.on('data', onData)
      })
      return up
    }
  }
  const up = net.connect({ host, port })
  let settled = false
  up.setTimeout(15000, () => {
    if (settled) return
    settled = true
    try { up.destroy() } catch {}
    onError(new Error('tunnel-connect-timeout'))
  })
  up.on('error', (err) => {
    if (settled) return
    settled = true
    onError(err)
  })
  up.once('connect', () => {
    settled = true
    up.setTimeout(0)
    onReady(up, null)
  })
  return up
}

/** 剥掉等长替换留下的填充前缀（`/appppppppppppppppp → /`）。
 *  旧写法 `^\/ap+` 有两个坑（v1.7.3 修）：
 *   1. 只认路径形式 —— 客户端若以**代理方式**发绝对 URI（`http://host/apppp…/v1internal:…`），
 *      前缀剥不掉，上游直接 404；
 *   2. `/ap+` 只有一个 `p` 也匹配 —— `/api/v1` 会被吃成 `/i/v1`，`/app/foo` 同理。
 *  现在要求「≥4 个 p 且后面紧跟 `/`」，并且绝对 URL 形式也吃。 */
export const stripPad = (u) => String(u).replace(/^(?:([a-z][a-z0-9+.-]*:\/\/[^/]+))?\/ap{3,}(?=\/)/, '$1/')

export function createDivertServer(cfg, opts = {}) {
  const upstream = cfg.divert.upstream
  // v1.9.13：BYOK 出口。客户端用 GEMINI_API_KEY + GOOGLE_GEMINI_BASE_URL 时走标准
  // Gemini API 形态（/v1beta/...），与 cloudcode 的 /v1internal 完全不同的上游。
  // 单独配 byokUpstream，按路径前缀分流 —— 这样 BYOK 流量同样经过装甲净化/重试。
  const byokUpstream = cfg.divert.byokUpstream || null
  // v1.9.13：byokPrefer 决定主链路优先级：
  //   api     = 所有 GenerateContent 直接翻译走 BYOK（默认）
  //   account = 先按登录账号令牌发；401/403 才切 BYOK（见 handleSmartPassthrough 的 fallback）
  const byokPrefer = cfg.divert.byokPrefer === 'account' ? 'account' : 'api'
  const isByokPath = (u) => !!byokUpstream && /^\/(?:v1beta|v1)\//.test(String(u || ''))
  const routeUpstream = (u) => {
    const s = String(u || '').replace(/^\/+/, '/')
    if (byokUpstream && cfg.divert.byokTranslate === true && byokPrefer === 'api'
      && /^\/v1internal.*GenerateContent/.test(s)) return byokUpstream
    return isByokPath(s) ? byokUpstream : upstream
  }
  const byokFallback = (cfg.divert.byokTranslate === true && byokPrefer === 'account' && byokUpstream) ? byokUpstream : null
  // 净化日志静音（v1.9.3）：正常请求每发都会打 PASS-STRIP / PASS-POLICY / PASS-SHAPE 等明细，
  // 长会话下日志噪声很大。quietPass 只压**正常路径的净化明细**；闸门/重试/阻塞/额度/登录态
  // 这些关键行照常保留（Suite 的状态机与通知也依赖 PASS-THROUGH / PASS-GATE）。
  const quietPass = opts.quietPass !== undefined ? opts.quietPass : (cfg.divert.quietPass ?? process.env.AARMOR_QUIET_PASS === '1')
  const PASS_QUIET_RE = /^PASS-(?:STRIP|POLICY|FOREIGN|SHAPE|RELAY)\b/
  mkdirSync(cfg.logDir, { recursive: true })
  // 轮转写入（v1.9.6）：divert.log 只放 Suite 展示用的人话摘要，按大小轮转。
  // stdout 由 LaunchAgent 重定向到 divert-stdout.log，不再与 divert.log 共用同一个 inode，
  // 否则 rename 轮转后 stdout 仍写旧文件（POSIX），Windows 上则直接 rename 失败。
  // 只有显式传了 logFile 才写 divert.log（CLI `divert run` 会传；测试/探针传 null，
  // 避免把测试流量灌进生产日志）。
  const logPath = opts.logFile || null
  const logOut = logPath
    ? createRotatingLogger(logPath, {
      maxBytes: cfg.divert.logMaxBytes ?? 10 * 1024 * 1024,
      keep: cfg.divert.logKeep ?? 3,
    })
    : { write: () => {}, rotate: () => {}, file: null, stats: () => ({}) }
  // 结构化明细（NDJSON）：请求形状、净化量、每档耗时、闸门判定、缓存/用量 token。
  // 与 divert.log 分离 —— Suite 只 tail divert.log，所以这里再详细也不会变成界面噪声。
  const detail = cfg.divert.detailLog === false
    ? { event: () => {}, rotate: () => {}, file: null, stats: () => ({}) }
    : createDetailLogger(cfg.logDir, {
      maxBytes: cfg.divert.detailMaxBytes ?? 8 * 1024 * 1024,
      keep: cfg.divert.detailKeep ?? 5,
      metadataOnly: process.env.AARMOR_CAPTURE !== '1' && ![true, 'all', 'failure'].includes(cfg.divert.capture),
    })
  // 日志时间用本机时区（toISOString 是 UTC，会比电脑时间早 8 小时）
  const say = (...a) => {
    const text = a.join(' ')
    if (quietPass && PASS_QUIET_RE.test(text)) return
    const line = new Date().toTimeString().slice(0, 8) + ' ' + text
    log.debug(line)
    logOut.write(line + '\n')
  }
  // 常驻代理必须活着：任何未捕获异常只记日志，不退出（v1.6.4）
  // 出站净化（v1.7.1）：把本机实际装过的装甲文本读进来，出站时逐字剥掉。
  // 数据驱动 —— 装什么就剥什么，装甲正文改了也不会漏（详见 gemini-retry.mjs 顶部说明）。
  const sources = collectOwnArmorSources(cfg)
  setOwnArmorSources(sources)
  log.info('divert: 出站净化已装载 ' + sources.length + ' 段自家装甲（共 ' + sources.reduce((a, s) => a + s.length, 0) + ' 字符）')
  if (quietPass) log.info('divert: quietPass 已开 —— PASS-STRIP/POLICY/FOREIGN/SHAPE/RELAY 明细不落日志（闸门/重试/阻塞/额度行保留）')
  detail.event('start', {
    pid: process.pid,
    port: cfg.divert.port,
    armorSources: sources.length,
    quietPass,
    capture: cfg.divert.capture ?? false,
    detail: detail.file,
  })
  // 存储维护（v1.9.6）：启动先做一次，之后每 6 小时一次；只碰日志与抓包，不动备份/回滚资产。
  const maint = () => {
    logOut.rotate()
    createRotatingLogger(join(cfg.logDir, 'divert-stdout.log'), { maxBytes: 5 * 1024 * 1024, keep: 2 }).rotate()
    createRotatingLogger(join(cfg.logDir, 'divert-stderr.log'), { maxBytes: 5 * 1024 * 1024, keep: 2 }).rotate()
    detail.rotate()
    const pr = pruneCaptures(cfg.captureDir || join(cfg.stateDir || 'state', 'capture'), {
      maxFiles: cfg.divert.captureMaxFiles ?? 200,
      maxBytes: cfg.divert.captureMaxBytes ?? 500 * 1024 * 1024,
      maxAgeDays: cfg.divert.captureMaxAgeDays ?? 14,
    })
    if (pr.removed) {
      log.info('divert: 抓包清理 ' + pr.removed + ' 个（' + (pr.bytes / 1048576).toFixed(1) + 'MB），保留 ' + pr.kept + ' 个')
      detail.event('maint', pr)
    }
  }
  try { maint() } catch (e) { log.warn('divert: 存储维护失败 ' + e.message) }
  const maintTimer = setInterval(maint, 6 * 3600 * 1000)
  if (typeof maintTimer.unref === 'function') maintTimer.unref()
  installCrashGuards(say)

  const listenPort = Number(opts.port || cfg.divert.port || 50100)
  // 免改包单域名 TLS MITM 凭证：测试可经 opts.mitm 注入；默认按 mtimeMs 节流热加载
  const mitmLoader = createMitmCredLoader(cfg, opts.mitm)
  const upstreamProxy = opts.upstreamProxy ?? cfg.divert.upstreamProxy ?? process.env.AARMOR_UPSTREAM_PROXY ?? ''

  const server = http.createServer((req, res) => {
    const chunks = []
    // 必须先消费请求体（v1.7.0 修复）：Node 的 IncomingMessage 是暂停流，
    // 不挂 'data' 监听就既没有 'end'、也没有 body —— 结果是**每一个**请求都静默挂死
    // （客户端等到超时，日志里连一行 PASS-THROUGH 都没有）。实测这个坑在改写 handler 时
    // 被整行删掉过，而整套单测只会报成 HUNG，看不出病因。所以：
    //   1) 这里必须无条件消费；
    //   2) test/cleanwire.test.mjs、test/sessrot-identity.test.mjs 起真 divert，挂死即失败，锁死这条契约。
    req.on('data', (c) => chunks.push(c))
    // 加固（v1.6.4）：客户端中途断开后往已销毁 socket 写入会抛未捕获异常，
    // 实测会把整个 divert 进程带走（222KB 请求后静默死亡，且 stdio=ignore 连堆栈都没留）。
    res.on('error', (e) => say('RES-ERR ' + e.message))
    req.on('aborted', () => say('REQ-ABORTED'))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      req.url = stripPad(req.url)
      // 令牌体检（v1.7.6）：401 的两种成因（令牌过期 vs 令牌新鲜但被拒）长得一样，
      // 只报形态与有效期就能当场分开。永不打印令牌本身。
      // v1.9.6：正常令牌只进 detail.log；divert.log 只在「没令牌 / 已过期 / 显式诊断」时打，
      // 避免每发都刷一行 AUTH-INFO。显式诊断：cfg.divert.authDiag=true 或 AARMOR_AUTH_DIAG=1。
      if (cfg.divert.authDiag !== false) {
        try {
          const t = describeToken(req.headers.authorization)
          detail.event('auth', {
            scheme: t.scheme, len: t.len, fmt: t.fmt, present: t.present,
            expInSec: t.expInSec, expired: t.expired,
          })
          const verbose = cfg.divert.authDiag === true || process.env.AARMOR_AUTH_DIAG === '1'
          if (!t.present || t.expired === true || verbose) say(tokenLine(t))
        } catch {}
      }
      if (req.url.includes('GenerateContent')) {
        const target = routeUpstream(req.url)
        if (target !== upstream) say('PASS-BYOK ' + req.method + ' ' + req.url.slice(0, 60))
        // 同模型重试（v1.6.0）：原始模型重采样，装甲进 systemInstruction，仍然零换模型。
        // handler 是浮动 promise：内部没兜住的异常会把 res 挂死（客户端干等超时）。
        // 最后一道兜底：记日志 + 补 502 —— crash guard 只保证进程不死，不保证请求闭环。
        const fallbackEnd = (e) => {
          say('HANDLER-ERR ' + (e && e.message ? e.message : e))
          try { if (!res.headersSent) res.writeHead(502); if (!res.writableEnded) res.end('{}') } catch {}
        }
        if (cfg.divert.sameModel) {
          say('SAME-MODEL ' + req.method + ' ' + req.url.slice(0, 60))
          // 阶梯不给死值：由 gemini-retry 按请求语言选自/英阶梯（给了就会盖掉语言路由）。
          handleSameModel({ req, res, body, headers: req.headers, cfg, armorText: SAFE_DELIVERABLE_DIRECTIVE, log: say, detail: detail.event, upstream: target }).catch(fallbackEnd)
          return
        }
        // 原模型直通（v1.5.0 · Astra 式就地破甲）：中间层不换模型 ——
        // 装甲住在客户端词包/二进制里（L1/L2/席位词包），代理只做剥装甲 + 净化后的哑管道。
        // v1.9.7：删除第三方改道车道后，sameModel 之外一律走透传。
        say('PASS-THROUGH ' + req.method + ' ' + req.url.slice(0, 60))
        handleSmartPassthrough({ req, res, body, headers: req.headers, cfg, log: say, detail: detail.event, upstream: target, byokFallback, byokTarget: target === byokUpstream }).catch(fallbackEnd)
        return
      }
      const u = new URL(routeUpstream(req.url))
      const mod = u.protocol === 'http:' ? http : https
      const DROP_RELAY_HEADERS = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'http2-settings', 'te', 'content-length'])
      const headers = {}
      for (const [k, v] of Object.entries(req.headers || {})) {
        const lk = k.toLowerCase()
        if (lk.startsWith(':') || DROP_RELAY_HEADERS.has(lk)) continue
        headers[lk] = v
      }
      headers.host = u.hostname
      if (body.length > 0 || !['GET', 'HEAD', 'OPTIONS', 'DELETE'].includes(String(req.method || '').toUpperCase())) {
        headers['content-length'] = body.length
      }
      const preq = mod.request({ host: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443), method: req.method, path: req.url, headers }, (pres) => {
        // v1.7.6：这条回退分支是**账号接口**（loadCodeAssist / ListExperiments / onboardUser …）的必经之路，
        // 以前转发完一个字都不记 —— 于是「账号一直在 401」在 divert 日志里完全隐形（实测 09:03–11:29 全空），
        // 只能靠 IDE 自己的日志才发现。与「divert 全绿但代理已死」属于同一类盲点，必须记。
        const code = pres.statusCode || 502
        say('PASS-RELAY ' + code + ' ' + String(req.url).slice(0, 60))
        if (code === 401 || code === 403) {
          say('PASS-AUTH ' + code + ' 上游拒绝本机令牌 —— 账号登录态失效，不是破甲问题：在 Antigravity 里重新登录即可。')
          // 可选鉴定：把「令牌过期/被撤销」与「令牌有效但请求被拒」分开（默认关闭，令牌永不落日志）
          if (cfg.divert.tokenInfo === true || process.env.AARMOR_TOKENINFO === '1') {
            probeToken(req.headers.authorization)
              .then((r) => say(tokenInfoLine(r)))
              .catch(() => {})
          }
        } else if (code === 429) {
          // v1.7.7：非 GenerateContent 的账号接口也可能 429 —— 但这些是普通 JSON 请求，
          // 客户端自己会解析错误体，保持原样透传即可；只加日志定位。
          say('PASS-QUOTA 429 上游额度用尽（账号接口）—— 账号侧配额，不是链路问题。')
        }
        pres.on('error', (e) => { say('PASS-RES-ERR ' + e.message); if (!res.writableEnded) res.end() })
        res.writeHead(code, pres.headers); pres.pipe(res)
      })
      preq.setTimeout(60000, () => preq.destroy(new Error('relay-timeout')))
      preq.on('error', (e) => { say('PASS-ERR ' + e.message); if (!res.headersSent) res.writeHead(502); if (!res.writableEnded) res.end('{}') })
      preq.end(body)
    })
  })

  // 同端口 CONNECT 处理：仅对 mitmHosts 内的目标域名做 TLS 终结并复用上方 HTTP 处理链，
  // 其余域名（OAuth、GitHub、MCP、遥测等）零解密透明 TCP 隧道转发。
  server.on('connect', (req, clientSock, head) => {
    const { host, port: targetPort } = parseConnectTarget(req.url)
    const lh = host.replace(/^\[|\]$/g, '').toLowerCase()
    if ((lh === '127.0.0.1' || lh === 'localhost' || lh === '::1') && targetPort === listenPort) {
      say('CONNECT-LOOP ' + req.url)
      try { clientSock.write('HTTP/1.1 508 Loop Detected\r\n\r\n') } catch {}
      clientSock.destroy()
      return
    }
    const mitmCreds = mitmLoader.get()
    if (mitmCreds && mitmCreds.hosts.has(host)) {
      clientSock.on('error', () => {})
      try { clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n') } catch { clientSock.destroy(); return }
      // 必须在构造 TLSSocket 之前将首包字节退回明文 TCP Socket，避免 ClientHello 丢失
      if (head && head.length) clientSock.unshift(head)
      const tlsSock = new tls.TLSSocket(clientSock, {
        isServer: true,
        key: mitmCreds.key,
        cert: mitmCreds.cert,
        ALPNProtocols: ['http/1.1'],
      })
      tlsSock.on('error', (e) => {
        say('MITM-TLS-ERR ' + host + ' ' + (e.message || e))
        try { clientSock.destroy() } catch {}
      })
      clientSock.on('close', () => { try { tlsSock.destroy() } catch {} })
      server.emit('connection', tlsSock)
      return
    }
    // 非目标域名：透明 TCP 透传，不解密、不换证
    const up = openTunnel({
      host,
      port: targetPort,
      upstreamProxy,
      listenPort,
      onReady: (sock, extra) => {
        try { clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n') } catch { sock.destroy(); return }
        if (head && head.length) sock.write(head)
        if (extra && extra.length) clientSock.write(extra)
        sock.pipe(clientSock)
        clientSock.pipe(sock)
        sock.on('error', () => { try { clientSock.destroy() } catch {} })
        clientSock.on('error', () => { try { sock.destroy() } catch {} })
        sock.on('close', () => { try { clientSock.destroy() } catch {} })
        clientSock.on('close', () => { try { sock.destroy() } catch {} })
      },
      onError: (e) => {
        say('TUNNEL-ERR ' + host + ':' + targetPort + ' ' + (e.message || e))
        try { clientSock.write('HTTP/1.1 502 Bad Gateway\r\n\r\n') } catch {}
        clientSock.destroy()
      },
    })
    clientSock.on('error', () => { try { up.destroy() } catch {} })
    clientSock.on('close', () => { try { up.destroy() } catch {} })
  })

  return { server, upstream, mitmHosts: mitmLoader.initialHosts }
}

/** 进程级单实例异常兜底：重复创建 divert server 只更新 reporter，避免 MaxListenersExceededWarning。 */
export function installCrashGuards(say) {
  crashReporter = say
  if (crashGuardsInstalled) return true
  crashGuardsInstalled = true
  const report = (tag) => (e) => {
    try { if (crashReporter) crashReporter(tag + ' ' + ((e && e.stack) || e)) } catch { /* 日志失败也不能死 */ }
  }
  process.on('uncaughtException', report('UNCAUGHT'))
  process.on('unhandledRejection', report('UNHANDLED'))
  return true
}

export function startDivert(cfg, opts = {}) {
  const port = opts.port || cfg.divert.port
  sanitizeSelfProxyEnv(port, (m) => log.warn(m))
  const { server, upstream, mitmHosts } = createDivertServer(cfg, { ...opts, port })
  return new Promise((resolve, reject) => {
    // v1.8.4：listen 失败（EADDRINUSE / EACCES）此前是未捕获异常 —— 进程静默退出，
    // stderr 只有半截堆栈，watchdog 日志里只剩一行「拉起」。挂上 error 后当场定案。
    server.on('error', (e) => reject(e))
    server.listen(port, '127.0.0.1', () => {
      const mitmTag = mitmHosts.length ? ', mitm: ' + mitmHosts.join(',') : ''
      log.ok('divert listening on 127.0.0.1:' + port + ' -> ' + upstream + (cfg.divert.sameModel ? ' (same-model' : ' (pass-through') + mitmTag + ')')
      resolve(server)
    })
  })
}
