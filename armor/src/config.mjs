// 配置装载：把 armor.config.json 解析成绝对路径 + 运行时值
import { readFileSync, existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expand } from './util/fs.mjs'

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function loadConfig(overrides = {}) {
  const raw = JSON.parse(readFileSync(join(PROJECT_ROOT, 'armor.config.json'), 'utf8'))
  const cfg = { ...raw, ...overrides }
  const root = expand(cfg.paths.antigravityRoot)
  // 当从 .app 包内（Resources/armor）启动时，可变运行态（日志/备份/抓包/hooks）不得写回只读签名包内，
  // 且路径不能含空格（hooks.json 的 command 不带引号），统一落到 ~/.aarmor/state。
  const envState = process.env.AARMOR_STATE_DIR ? expand(process.env.AARMOR_STATE_DIR) : null
  const inAppBundle = PROJECT_ROOT.includes('.app/Contents/Resources/')
  const defaultState = inAppBundle ? expand('~/.aarmor/state') : join(PROJECT_ROOT, 'state')
  const stateDir = envState || (cfg.paths.stateDir ? expand(cfg.paths.stateDir) : defaultState)

  return {
    raw: cfg,
    mode: cfg.mode || 'mitm',
    projectRoot: PROJECT_ROOT,
    stateDir,
    backupDir: join(stateDir, 'backup'),
    logDir: join(stateDir, 'logs'),
    captureDir: join(stateDir, 'capture'),
    purgeDir: join(stateDir, 'purge'),
    mitmDir: expand(cfg.mitm?.dir || '~/.aarmor/mitm'),
    antigravityRoot: root,
    binaryPath: join(root, cfg.binary.relative),
    asarPath: join(root, cfg.ide.relative),
    geminiHome: expand(cfg.paths.geminiHome),
    paths: cfg.paths,
    patchesFile: join(PROJECT_ROOT, 'patches', 'binary-patches.json'),
    assetsDir: join(PROJECT_ROOT, 'assets'),
    binary: cfg.binary,
    ide: cfg.ide,
    divert: cfg.divert,
    mitm: cfg.mitm || {},
    hooks: cfg.hooks,
    rules: cfg.rules,
    purge: cfg.purge || {},
  }
}

export function patchTable(cfg) {
  return JSON.parse(readFileSync(cfg.patchesFile, 'utf8'))
}

export function exists(p) { return existsSync(p) }
