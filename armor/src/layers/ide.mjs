// 层 4：IDE 侧等长补丁 —— 把 languageServer 的 --cloud_code_endpoint 指到本地代理
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { backup, listBackups, restore } from '../util/fs.mjs'
import { countOccurrences } from '../util/bytes.mjs'
import { saveOriginal, refreshStaleOriginal, restoreOriginal } from '../purge/hostbackups.mjs'
import { log } from '../log.mjs'

export function buildReplacement(cfg) {
  const find = cfg.ide.endpointFind
  const base = cfg.ide.endpointBase
  const pad = find.length - base.length - 1
  if (pad < 1) throw new Error('endpointBase too long for equal-length patch')
  return base + '/a' + 'p'.repeat(pad - 1)
}

/** 等长填充：JS 里 `0` / `false` 后面跟空格仍然合法，保证 asar 字节偏移不变。 */
function equalPad(find, base) {
  const pad = find.length - base.length
  if (pad < 0) throw new Error('updater replacement too long: ' + base)
  return base + ' '.repeat(pad)
}

/** 装甲版不负责安装官方更新：关掉自动下载/退出安装，保留 checkForUpdates 的版本提示。 */
const UPDATER_PATCHES = [
  { find: 'autoUpdater.autoDownload = true', base: 'autoUpdater.autoDownload = 0' },
  { find: 'autoUpdater.autoInstallOnAppQuit = electron_1.app.isPackaged', base: 'autoUpdater.autoInstallOnAppQuit = false' },
]

export function installIde(cfg, { apply = false } = {}) {
  const p = cfg.asarPath
  if (!existsSync(p)) throw new Error('app.asar not found: ' + p)
  const buf = readFileSync(p)
  const find = cfg.ide.endpointFind
  const repl = buildReplacement(cfg)
  const hits = countOccurrences(buf, find)
  const done = countOccurrences(buf, repl)
  const upd = UPDATER_PATCHES.map(({ find: f, base }) => {
    const r = equalPad(f, base)
    return { find: f, repl: r, hits: countOccurrences(buf, f), done: countOccurrences(buf, r) }
  })
  log.info('ide: ' + p)
  log.info('  find  : ' + JSON.stringify(find) + ' x' + hits)
  log.info('  repl  : ' + JSON.stringify(repl) + ' x' + done + ' (equal length ' + (find.length === repl.length) + ')')
  for (const u of upd) log.info('  updater: ' + JSON.stringify(u.find) + ' x' + u.hits + ' / already x' + u.done)
  if (!apply) return { dryRun: true, hits, already: done > 0, updater: upd.map((u) => ({ hits: u.hits, done: u.done })) }
  if (hits === 0 && done === 0) throw new Error('anchor not found in app.asar (version drift?)')
  const needEndpoint = hits > 0 && done === 0
  const needUpdater = upd.some((u) => u.hits > 0)
  if (!needEndpoint && !needUpdater) return { already: true }
  // 内容寻址备份：只在 live 还是官方原件时保存
  if (needEndpoint) saveOriginal(cfg, p, buf)
  const bak = backup(p, cfg.backupDir, 'pre-ide')
  const out = Buffer.from(buf)
  const replaceAll = (from, to) => {
    const fb = Buffer.from(from, 'utf8')
    const tb = Buffer.from(to, 'utf8')
    let i = 0
    while (true) { const k = out.indexOf(fb, i); if (k < 0) break; tb.copy(out, k); i = k + 1 }
  }
  if (needEndpoint) replaceAll(find, repl)
  let updaterPatched = 0
  for (const u of upd) {
    if (!u.hits) continue
    replaceAll(u.find, u.repl)
    updaterPatched += u.hits
  }
  writeFileSync(p, out)
  log.ok('patched ' + hits + ' occurrence(s), length unchanged: ' + (out.length === buf.length))
  if (updaterPatched) log.ok('装甲版自动更新已关闭：autoDownload=0 / autoInstallOnAppQuit=false')
  log.ok('backup: ' + bak)
  return { patched: hits, updaterPatched, backup: bak, sameLength: out.length === buf.length }
}

export function rollbackIde(cfg) {
  // 与 binary 同一套升级防护：先刷新过期备份，再还原「当前这一版」的原件
  refreshStaleOriginal(cfg, cfg.asarPath, buildReplacement(cfg))
  const hit = restoreOriginal(cfg, cfg.asarPath)
  if (hit) return hit.restored
  const b = listBackups(cfg.backupDir, 'pre-ide')[0]
  if (!b) throw new Error('no ide backup')
  restore(b.path, cfg.asarPath)
  return b.path
}

/** 逐补丁漂移实检：pending=hits 是锚点还在（可重打），两者皆 0 是锚点表不匹配（版本漂移） */
export function patchStatusIde(cfg, { path = null } = {}) {
  const p = path || cfg.asarPath
  if (!existsSync(p)) return { layer: 'ide', exists: false, patched: false, pending: 0, blocked: 'missing' }
  const buf = readFileSync(p)
  const hits = countOccurrences(buf, cfg.ide.endpointFind)
  const done = countOccurrences(buf, buildReplacement(cfg))
  return {
    layer: 'ide', exists: true, patched: done > 0, pending: hits,
    blocked: hits === 0 && done === 0 ? 'anchor-missing' : null,
  }
}
