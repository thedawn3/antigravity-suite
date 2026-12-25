// 免改包 MITM 层：本地 EC P-256 CA/叶子证书、系统根证书合并包（SSL_CERT_FILE）与双门控登录 Shell 钩子。
// 目标：零修改官方 /Applications/Antigravity.app、零 sudo、零污染系统钥匙串与普通终端。
import { X509Certificate } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import tls from 'node:tls'
import { backup, expand, readText, writeText } from '../util/fs.mjs'

export const MITM_START = '# >>> antigravity-armor mitm >>>'
export const MITM_END = '# <<< antigravity-armor mitm <<<'

const DEFAULT_UPSTREAM_HOST = 'daily-cloudcode-pa.googleapis.com'

/** 解析 MITM 证书目录、文件路径与需要解密的域名列表。 */
export function resolveMitmPaths(cfg) {
  const dir = cfg.mitmDir || expand(cfg.mitm?.dir || '~/.aarmor/mitm')
  const rawHosts = Array.isArray(cfg.mitm?.hosts) && cfg.mitm.hosts.length > 0
    ? cfg.mitm.hosts
    : (() => {
        try {
          return [new URL(cfg.divert?.upstream || `https://${DEFAULT_UPSTREAM_HOST}`).hostname]
        } catch {
          return [DEFAULT_UPSTREAM_HOST]
        }
      })()
  const hosts = [...new Set(rawHosts.map((h) => String(h || '').trim()).filter(Boolean))]
  return {
    dir,
    caKey: join(dir, 'ca.key'),
    caCert: join(dir, 'ca.crt'),
    leafKey: join(dir, 'leaf.key'),
    leafCert: join(dir, 'leaf.crt'),
    caBundle: join(dir, 'ca-bundle.pem'),
    hosts,
  }
}

/** 解析受管登录 Shell 配置文件路径；Windows 返回 null（由用户级环境变量承载）。 */
export function resolveShellProfile(cfg) {
  if (cfg.mitm?.shellProfile) return expand(cfg.mitm.shellProfile)
  if (process.platform === 'darwin') return expand('~/.zprofile')
  if (process.platform === 'linux') return expand('~/.profile')
  return null
}

/** 读取系统根证书集合（PEM 文本），失败时回落至 Node 内置 rootCertificates。 */
export function readSystemRootCAs() {
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync(
        'security',
        ['find-certificate', '-a', '-p', '/System/Library/Keychains/SystemRootCertificates.keychain'],
        { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] },
      )
      if (out.includes('BEGIN CERTIFICATE')) return out.trim()
    } catch {}
  } else if (process.platform === 'linux') {
    for (const cand of [
      '/etc/ssl/certs/ca-certificates.crt',
      '/etc/pki/tls/certs/ca-bundle.crt',
      '/etc/ssl/ca-bundle.pem',
    ]) {
      try {
        if (existsSync(cand)) {
          const txt = readFileSync(cand, 'utf8')
          if (txt.includes('BEGIN CERTIFICATE')) return txt.trim()
        }
      } catch {}
    }
  }
  return tls.rootCertificates.join('\n').trim()
}

function sanCoversHosts(x509, hosts) {
  const san = String(x509.subjectAltName || '')
  const dnsSet = new Set(
    san.split(',')
      .map((s) => s.trim())
      .filter((s) => s.startsWith('DNS:'))
      .map((s) => s.slice(4).trim()),
  )
  return hosts.every((h) => dnsSet.has(h))
}

/** 只读检查本地 CA、叶子证书与 ca-bundle.pem 是否有效、覆盖目标域名且未临期。 */
export function mitmCertStatus(cfg) {
  const p = resolveMitmPaths(cfg)
  const files = [p.caKey, p.caCert, p.leafKey, p.leafCert, p.caBundle]
  const exists = files.every(existsSync)
  const base = { ready: false, exists, daysLeft: 0, needsRenew: true, hosts: p.hosts, dir: p.dir, caBundle: p.caBundle }
  if (!exists) return { ...base, reason: 'missing-files' }
  try {
    const caPem = readFileSync(p.caCert, 'utf8')
    const leafPem = readFileSync(p.leafCert, 'utf8')
    const bundlePem = readFileSync(p.caBundle, 'utf8')
    const ca = new X509Certificate(caPem)
    const leaf = new X509Certificate(leafPem)
    if (!leaf.verify(ca.publicKey)) return { ...base, reason: 'leaf-not-signed-by-ca' }
    if (!sanCoversHosts(leaf, p.hosts)) return { ...base, reason: 'san-mismatch' }
    const daysLeft = Math.floor((Date.parse(leaf.validTo) - Date.now()) / 86400000)
    if (!Number.isFinite(daysLeft) || daysLeft <= 0) return { ...base, daysLeft: Math.max(0, daysLeft || 0), reason: 'expired' }
    if (!bundlePem.includes(caPem.trim())) return { ...base, daysLeft, reason: 'bundle-missing-ca' }
    const needsRenew = daysLeft < 30
    return {
      ready: true,
      exists: true,
      daysLeft,
      needsRenew,
      hosts: p.hosts,
      dir: p.dir,
      caBundle: p.caBundle,
      reason: needsRenew ? 'expiring-soon' : null,
    }
  } catch (e) {
    return { ...base, reason: 'invalid-cert: ' + (e.message || e) }
  }
}

/**
 * 幂等生成或续签本地 EC P-256 CA、单域名叶子证书与合并根证书包。
 * 兼容 OpenSSL 1.1.1：使用临时 -config / -extfile 代替 -addext。
 */
export function ensureMitmCerts(cfg, { apply = false, force = false } = {}) {
  const st = mitmCertStatus(cfg)
  if (!force && st.ready && !st.needsRenew) {
    return { dryRun: !apply, changed: false, ...st }
  }
  if (!apply) {
    return { dryRun: true, changed: true, ...st }
  }
  const p = resolveMitmPaths(cfg)
  mkdirSync(p.dir, { recursive: true, mode: 0o700 })
  const caCnf = join(p.dir, '.ca.cnf.tmp')
  const leafExt = join(p.dir, '.leaf.ext.tmp')
  const leafCsr = join(p.dir, '.leaf.csr.tmp')
  const caSrl = join(p.dir, '.ca.srl.tmp')
  const bundleTmp = p.caBundle + '.tmp'
  try {
    // 1. CA（缺失或强制重签时生成）
    if (force || !existsSync(p.caKey) || !existsSync(p.caCert)) {
      writeFileSync(
        caCnf,
        [
          '[req]',
          'distinguished_name = req_dn',
          'x509_extensions = v3_ca',
          'prompt = no',
          '[req_dn]',
          'CN = Antigravity Armor Local CA',
          '[v3_ca]',
          'basicConstraints = critical,CA:TRUE,pathlen:0',
          'keyUsage = critical,keyCertSign,cRLSign',
          'subjectKeyIdentifier = hash',
          '',
        ].join('\n'),
      )
      execFileSync(
        'openssl',
        [
          'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
          '-nodes', '-keyout', p.caKey, '-out', p.caCert, '-days', '3650', '-config', caCnf,
        ],
        { stdio: 'pipe', timeout: 15000 },
      )
      try { chmodSync(p.caKey, 0o600) } catch {}
    }

    // 2. 叶子证书（仅覆盖目标域名）
    const sanLine = p.hosts.map((h) => `DNS:${h}`).join(',')
    writeFileSync(
      leafExt,
      [
        `subjectAltName = ${sanLine}`,
        'basicConstraints = CA:FALSE',
        'keyUsage = critical,digitalSignature,keyEncipherment',
        'extendedKeyUsage = serverAuth',
        '',
      ].join('\n'),
    )
    execFileSync(
      'openssl',
      [
        'req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
        '-nodes', '-keyout', p.leafKey, '-out', leafCsr,
        '-subj', `/CN=${p.hosts[0]}`,
      ],
      { stdio: 'pipe', timeout: 15000 },
    )
    execFileSync(
      'openssl',
      [
        'x509', '-req', '-in', leafCsr, '-CA', p.caCert, '-CAkey', p.caKey,
        '-CAcreateserial', '-CAserial', caSrl,
        '-out', p.leafCert, '-days', '365', '-extfile', leafExt,
      ],
      { stdio: 'pipe', timeout: 15000 },
    )
    try { chmodSync(p.leafKey, 0o600) } catch {}

    // 3. 系统根证书 + 本地 CA 合并包，供 Go 语言服务器 SSL_CERT_FILE 读取
    const sysRoots = readSystemRootCAs()
    const caPem = readFileSync(p.caCert, 'utf8').trim()
    writeFileSync(bundleTmp, `${sysRoots}\n\n${caPem}\n`, 'utf8')
    // 原子覆盖避免并发读取看到半截 PEM（零外部子进程，跨平台）
    renameSync(bundleTmp, p.caBundle)
  } finally {
    for (const tmp of [caCnf, leafExt, leafCsr, caSrl, bundleTmp]) {
      try { rmSync(tmp, { force: true }) } catch {}
    }
  }
  return { dryRun: false, changed: true, ...mitmCertStatus(cfg) }
}

/** 读取已生成的叶子证书与域名集合，供 divert CONNECT 处理使用；缺失时返回 null。 */
export function loadMitmTlsCredentials(cfg) {
  const p = resolveMitmPaths(cfg)
  if (!existsSync(p.leafKey) || !existsSync(p.leafCert)) return null
  try {
    return {
      key: readFileSync(p.leafKey),
      cert: readFileSync(p.leafCert),
      hosts: new Set(p.hosts),
    }
  } catch {
    return null
  }
}

/** 构造仅在 Antigravity 登录 Shell 探测且本地代理存活时生效的双门控片段。 */
export function buildShellSnippet({ port, caBundle, shell = null }) {
  const mode = shell || (process.platform === 'darwin' ? 'zsh' : 'sh')
  const safeBundle = String(caBundle).replace(/"/g, '\\"')
  const listenPort = Number(port)
  if (mode === 'zsh') {
    return [
      MITM_START,
      `if [[ "\${ANTIGRAVITY_RESOLVING_ENVIRONMENT:-}" == "1" ]] && [[ -r "${safeBundle}" ]]; then`,
      '  zmodload zsh/net/tcp 2>/dev/null',
      `  if ztcp 127.0.0.1 ${listenPort} 2>/dev/null; then`,
      '    ztcp -c $REPLY 2>/dev/null',
      `    export HTTPS_PROXY="http://127.0.0.1:${listenPort}"`,
      `    export SSL_CERT_FILE="${safeBundle}"`,
      '    export NO_PROXY="${NO_PROXY:+$NO_PROXY,}localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,.local"',
      '  fi',
      'fi',
      MITM_END,
    ].join('\n')
  }
  return [
    MITM_START,
    `if [ "\${ANTIGRAVITY_RESOLVING_ENVIRONMENT:-}" = "1" ] && [ -r "${safeBundle}" ]; then`,
    `  if (exec 3<>/dev/tcp/127.0.0.1/${listenPort}) 2>/dev/null; then`,
    `    export HTTPS_PROXY="http://127.0.0.1:${listenPort}"`,
    `    export SSL_CERT_FILE="${safeBundle}"`,
    '    export NO_PROXY="${NO_PROXY:+$NO_PROXY,}localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,.local"',
    '  fi',
    'fi',
    MITM_END,
  ].join('\n')
}

function stripManagedBlock(text) {
  const s = text.indexOf(MITM_START)
  if (s === -1) return text
  const e = text.indexOf(MITM_END, s)
  if (e === -1) return text
  const before = text.slice(0, s).replace(/\r?\n$/, '').replace(/(\r?\n)+$/, '\n')
  const after = text.slice(e + MITM_END.length).replace(/^\r?\n/, '').replace(/^(\r?\n)+/, '')
  if (!before.trim() && !after) return ''
  if (!before.trim()) return after
  if (!after) return before
  return before + '\n' + after
}

function desiredSnippetFor(cfg) {
  const p = resolveMitmPaths(cfg)
  const profile = resolveShellProfile(cfg)
  const shell = profile && profile.endsWith('.zprofile') ? 'zsh' : (process.platform === 'darwin' ? 'zsh' : 'sh')
  return buildShellSnippet({ port: Number(cfg.divert?.port || 50100), caBundle: p.caBundle, shell })
}

/** 只读检查登录 Shell 双门控钩子安装状态。 */
export function shellHookStatus(cfg) {
  const profile = resolveShellProfile(cfg)
  if (!profile) {
    return { supported: false, path: null, installed: false, current: false, reason: 'windows-use-user-env' }
  }
  if (!existsSync(profile)) {
    return { supported: true, path: profile, installed: false, current: false, reason: 'profile-missing' }
  }
  const cur = readText(profile)
  const s = cur.indexOf(MITM_START)
  const e = s === -1 ? -1 : cur.indexOf(MITM_END, s)
  if (s === -1 || e === -1) {
    return { supported: true, path: profile, installed: false, current: false, reason: 'not-installed' }
  }
  const block = cur.slice(s, e + MITM_END.length)
  const want = desiredSnippetFor(cfg)
  return {
    supported: true,
    path: profile,
    installed: true,
    current: block === want,
    reason: block === want ? null : 'outdated',
  }
}

/** 幂等安装或更新登录 Shell 双门控片段（落盘前自动备份）。 */
export function installShellHook(cfg, { apply = false } = {}) {
  const st = shellHookStatus(cfg)
  if (!st.supported) return { dryRun: !apply, changed: false, ...st }
  if (st.installed && st.current) return { dryRun: !apply, changed: false, ...st }
  if (!apply) return { dryRun: true, changed: true, ...st }
  const snippet = desiredSnippetFor(cfg)
  const orig = existsSync(st.path) ? readText(st.path) : ''
  if (existsSync(st.path) && cfg.backupDir) {
    try { backup(st.path, cfg.backupDir, 'pre-mitm-shell') } catch {}
  }
  const s = orig.indexOf(MITM_START)
  const e = s === -1 ? -1 : orig.indexOf(MITM_END, s)
  let next
  if (s !== -1 && e !== -1) {
    next = orig.slice(0, s) + snippet + orig.slice(e + MITM_END.length)
  } else if (!orig) {
    next = snippet + '\n'
  } else {
    next = orig.replace(/\s*$/, '\n\n') + snippet + '\n'
  }
  writeText(st.path, next)
  return { dryRun: false, changed: true, ...shellHookStatus(cfg) }
}

/** 精确剥离受管登录 Shell 片段，保留其余全部用户配置不变。 */
export function uninstallShellHook(cfg, { apply = false } = {}) {
  const st = shellHookStatus(cfg)
  if (!st.supported || !st.installed) return { dryRun: !apply, changed: false, ...st }
  if (!apply) return { dryRun: true, changed: true, ...st }
  const orig = readText(st.path)
  if (cfg.backupDir) {
    try { backup(st.path, cfg.backupDir, 'pre-mitm-shell') } catch {}
  }
  const cleaned = stripManagedBlock(orig)
  writeText(st.path, cleaned)
  return { dryRun: false, changed: cleaned !== orig, ...shellHookStatus(cfg) }
}
