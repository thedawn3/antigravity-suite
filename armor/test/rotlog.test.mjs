import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDetailLogger, createRotatingLogger, pruneCaptures } from '../src/rotlog.mjs'

export function testRotatingLoggerRotatesAndKeepsHistory() {
  const dir = mkdtempSync(join(tmpdir(), 'aarmor-rot-'))
  const file = join(dir, 'divert.log')
  const w = createRotatingLogger(file, { maxBytes: 1024, keep: 2 })
  w.write('first\n')
  w.rotate(true)
  w.write('second\n')
  assert.equal(readFileSync(file, 'utf8'), 'second\n')
  assert.ok(existsSync(file + '.1'), '轮转后必须留下 .1')
  assert.ok(readFileSync(file + '.1', 'utf8').includes('first'))
}

export function testDetailLoggerWritesNdjson() {
  const dir = mkdtempSync(join(tmpdir(), 'aarmor-detail-'))
  const d = createDetailLogger(dir, { maxBytes: 1024 * 1024, keep: 2 })
  d.event('req', { rid: 'abc', bytes: 10 })
  d.event('recv', { rid: 'abc', status: 200 })
  const lines = readFileSync(join(dir, 'detail.log'), 'utf8').trim().split('\n')
  assert.equal(lines.length, 2)
  const first = JSON.parse(lines[0])
  assert.equal(first.ev, 'req')
  assert.equal(first.rid, 'abc')
  assert.ok(first.t, '每条必须有时间戳')
  const privateDir = mkdtempSync(join(tmpdir(), 'aarmor-private-detail-'))
  const privateLog = createDetailLogger(privateDir, { metadataOnly: true })
  privateLog.event('recv', { rid: 'abc', bytes: 10, status: 502, textHead: 'private fixture text' })
  const sanitized = JSON.parse(readFileSync(privateLog.file, 'utf8'))
  assert.equal(sanitized.rid, 'abc')
  assert.equal(sanitized.bytes, 10)
  assert.equal(sanitized.status, 502)
  assert.equal(sanitized.textHead, undefined)
}

export function testPruneCapturesKeepsNewestWithinLimits() {
  const dir = mkdtempSync(join(tmpdir(), 'aarmor-cap-'))
  mkdirSync(dir, { recursive: true })
  const now = Date.now() / 1000
  for (let i = 0; i < 5; i++) {
    const f = join(dir, 'f' + i + '.json')
    writeFileSync(f, 'x'.repeat(10))
    utimesSync(f, now - (5 - i) * 60, now - (5 - i) * 60)
  }
  const r = pruneCaptures(dir, { maxFiles: 2, maxBytes: 1024 * 1024, maxAgeDays: 0 })
  assert.equal(r.removed, 3)
  assert.equal(r.kept, 2)
  const left = readdirSync(dir).sort()
  assert.deepEqual(left, ['f3.json', 'f4.json'], '必须保留最新的两个')
}

export function testPruneCapturesHonorsMaxBytes() {
  const dir = mkdtempSync(join(tmpdir(), 'aarmor-cap2-'))
  const now = Date.now() / 1000
  for (let i = 0; i < 3; i++) {
    const f = join(dir, 'g' + i + '.json')
    writeFileSync(f, 'x'.repeat(100))
    utimesSync(f, now - (3 - i) * 60, now - (3 - i) * 60)
  }
  const r = pruneCaptures(dir, { maxFiles: 10, maxBytes: 150, maxAgeDays: 0 })
  assert.equal(r.kept, 1, '总字节上限只允许保留一份')
  assert.ok(statSync(join(dir, 'g2.json')).isFile(), '保留的必须是最新一份')
}
