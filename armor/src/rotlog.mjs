// 轮转日志与数据清理（v1.9.6）
//
// 目标：详细记录点可以多、可以长，但磁盘占用必须有上限，且不能在长期运行后拖慢 IO。
//  - 文本日志：按大小轮转，保留 N 份（appendFileSync + rename，跨平台无 fd 占用问题）
//  - 明细日志：NDJSON，一行一个事件，便于 jq/脚本分析；与 Suite 展示的 divert.log 分离
//  - 抓包：按文件数 / 总字节 / 天数三重上限清理
import { appendFileSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 通用轮转写入器：写满 maxBytes 后把 file 挪成 .1，旧的 .1→.2 …，最多保留 keep 份。 */
export function createRotatingLogger(file, { maxBytes = 10 * 1024 * 1024, keep = 3 } = {}) {
  mkdirSync(dirname(file), { recursive: true })
  let writes = 0
  let dropped = 0
  let lastSize = 0

  function rotateIfNeeded(force = false) {
    let size = 0
    try { size = statSync(file).size } catch { return false }
    lastSize = size
    if (!force && size < maxBytes) return false
    for (let i = keep - 1; i >= 1; i--) {
      const src = i === 1 ? file : file + '.' + (i - 1)
      const dst = file + '.' + i
      try { unlinkSync(dst) } catch { /* 不存在 */ }
      try { renameSync(src, dst) } catch { /* 源不存在 */ }
    }
    lastSize = 0
    return true
  }

  function write(line) {
    try {
      appendFileSync(file, line)
      // 每 100 行才 stat 一次：正常量级下开销可忽略，又不会等到爆盘才发现。
      if (++writes % 100 === 0) rotateIfNeeded()
    } catch {
      dropped++
    }
  }

  return { file, write, rotate: rotateIfNeeded, stats: () => ({ dropped, size: lastSize }) }
}

/** 结构化明细日志：NDJSON，与 divert.log（Suite 展示）完全分离。 */
export function createDetailLogger(dir, { maxBytes = 8 * 1024 * 1024, keep = 5, metadataOnly = false } = {}) {
  const writer = createRotatingLogger(join(dir, 'detail.log'), { maxBytes, keep })
  return {
    file: writer.file,
    event(ev, fields = {}) {
      if (metadataOnly) {
        const { rid, attempt, status, bytes, frames, rounds, decision, reason } = fields
        fields = { rid, attempt, status, bytes, frames, rounds, decision, reason }
      }
      let line
      try { line = JSON.stringify({ t: new Date().toISOString(), ev, ...fields }) + '\n' } catch { return }
      writer.write(line)
    },
    rotate: writer.rotate,
    stats: writer.stats,
  }
}

/** 抓包清理：保留最近 maxFiles 个、总量不超过 maxBytes、且不超过 maxAgeDays 天。 */
export function pruneCaptures(dir, { maxFiles = 200, maxBytes = 500 * 1024 * 1024, maxAgeDays = 14 } = {}) {
  let names = []
  try { names = readdirSync(dir) } catch { return { removed: 0, bytes: 0, kept: 0 } }
  const now = Date.now()
  const items = []
  for (const name of names) {
    try {
      const st = statSync(join(dir, name))
      if (st.isFile()) items.push({ name, mtime: st.mtimeMs, size: st.size })
    } catch { /* 并发删除 */ }
  }
  items.sort((a, b) => b.mtime - a.mtime)
  let keptBytes = 0
  let removed = 0
  let freed = 0
  let kept = 0
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    const tooMany = i >= maxFiles
    const tooOld = maxAgeDays > 0 && (now - it.mtime) > maxAgeDays * 86400000
    const tooBig = maxBytes > 0 && keptBytes + it.size > maxBytes
    if (tooMany || tooOld || tooBig) {
      try { unlinkSync(join(dir, it.name)); removed++; freed += it.size } catch { /* 忽略 */ }
      continue
    }
    keptBytes += it.size
    kept++
  }
  return { removed, bytes: freed, kept }
}
