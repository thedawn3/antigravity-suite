# Antigravity Suite（antigravity-suite）

[![CI](https://github.com/thedawn3/antigravity-suite/actions/workflows/ci.yml/badge.svg)](https://github.com/thedawn3/antigravity-suite/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/thedawn3/antigravity-suite?label=Release&color=2563eb)](https://github.com/thedawn3/antigravity-suite/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-16a34a.svg)](./LICENSE)
![Node.js 20+](https://img.shields.io/badge/Node.js-20%2B-339933.svg)
![Python 3.9+](https://img.shields.io/badge/Python-3.9%2B-3776ab.svg)

> [!IMPORTANT]
> **安全与授权边界：** 本套件可改变宿主应用文件、签名及本地网络流向；仅在自己管理且明确获准修改的环境使用，先备份并确认可回滚，不要用它规避平台安全控制或服务条款。默认不保存请求和响应原文；仅在明确授权的诊断环境主动开启抓包，切勿公开抓包文件，并在诊断结束后及时清理。
>
> **项目定位与合规声明**：本项目（含 `armor/`）的设计目的是**防止模型因过度敏感或高防御性话术（over-refusal / 误拒答）而错误阻止正常的工程开发、系统排障与授权技术研究任务**，同时提升本地代理链路的可观测性、日志归因与可回滚运维能力；**绝非用于绕过模型安全防御从事任何不合规、未授权或违法活动**。
>
> `armor/` 已移除第三方模型改道与外部 API 密钥依赖，坚持官方原生透传；当服务端基于安全策略触发硬性合规拦截时，系统默认按 `blockFallback: "raw"` 原样保留并直出官方提示。完整边界与免责声明见 [SECURITY.md](SECURITY.md)、[LICENSE](LICENSE) 与 [NOTICE](NOTICE)。

Google Antigravity 生态增强与运维聚合仓库，包含三套可独立运行、可回滚的子系统：

| 子目录 | 定位 | 详细文档 |
|---|---|---|
| `armor/` | **五层可复现本地透明代理与运维状态机（v1.9.0+）**：L1 `language_server` 等长补丁、L2 规则/技能、L3 生命周期钩子、L4 `app.asar` 本地回环端点指向、L5 本地 `divert` 透明代理（`127.0.0.1:50100`）与 `purge` 戳自愈 | [armor/README.md](armor/README.md)、[armor/docs/MANUAL.md](armor/docs/MANUAL.md) |
| `i18n/` | **Antigravity 中文本地化一键管理工具**：纯 Python 3 原生 `app.asar` 解包/在位补丁/SHA-256 校验重算与 macOS 保留 Entitlements 自动重签名 | [i18n/README.md](i18n/README.md) |
| `suite/` | **桌面伴侣托盘应用（macOS AppKit / Windows Tray）**：集成状态展示、一键开关与登录自启（`build-macos.sh`、`build-windows.sh`、`install-login.sh`） | 源码见 `suite/macos/`、`suite/windows/` |

---

## 上游参考与致谢

本项目严格遵循开源协议与归属要求（完整列表见 [NOTICE](NOTICE)）：

- **[`JeffYu55/antigravity-armor`](https://github.com/JeffYu55/antigravity-armor)**（MIT License，`Copyright (c) 2026 JeffYu55`）：`armor/` 五层架构与 `v1.9.0` 核心基线的直接上游来源。本仓库自 `v1.9.0` 基线独立重构为 `armor/` + `i18n/` + `suite/` 聚合仓，移除第三方模型改道与密钥依赖并专注官方原生透传、隐形出站清洗与跨平台运维状态机（与上游后续独立演进的 `pure-neon` / `D-ladder` 路线相互区分）。
- **`dsh-purge`（v1.1.81，DeepSeek Harness 运维状态机插件）**：`armor/src/purge/` 状态机设计（应用戳 `applied.json`、内容寻址 `host-backups/`、`ensure` 幂等自愈、`uninstall` 全量卸载与提示词覆盖位）的设计参考来源，映射详情见 [armor/docs/PURGE-REFIT.md](armor/docs/PURGE-REFIT.md)。
- **[`3641397194-wq/gpt6-Astra`](https://github.com/3641397194-wq/gpt6-Astra)**：`armor/src/seats/` 席位词包机制的思路参考来源，详见 [armor/docs/ASTRA-REFIT.md](armor/docs/ASTRA-REFIT.md)。

---

## 实测运行统计：目前通过与已知受限

> 数据来源：基于本机 `armor/state/logs/` 脱敏聚合统计（**2026-11-25 13:36 UTC ~ 2026-12-02 13:53 UTC**，`detail.log*` 共 162,314 条结构化记录、覆盖 **21,530 次**完整请求；`divert.log*` 全周期累计 **58,266 次** `PASS-THROUGH`）。仅统计状态码与结构化事件标签，不含任何对话正文或凭据。

### ✅ 目前稳定通过的能力

1. **主干官方透传与流式放行（交付率 99.98%）**：
   - 2026-11-25 ~ 12-02 全部 21,530 次完结请求：`delivered|stream` **19,954 次（92.68%）** + `delivered|pass` **1,570 次（7.29%）** + `delivered|raw-fallback` **1 次** = **21,525 / 21,530（99.98%）**，`finish=STOP` 达 21,538 次。
   - 11-28 流式阈值放行与 HTTP/2 超时修复（`a8b9970` + `8844973`）上线后（11-28 ~ 12-02，共 8,863 次完结请求）：`delivered|stream` **8,155 次** + `delivered|pass` **706 次** = **8,861 / 8,863（99.98%）**，期间 **0 次带内拦截（`inband`）**、**0 次拒答命中**，仅 2 次上游 `HTTP 404`。
2. **出站隐形清洗与规则字段净化**：稳定装载 8 段本地规则做静默剥离，周期内累计执行 `clean` **21,550 次**、`policy` 字段净化 **6,900 次**，避免本地规则说明文本自身触发上游误判。
3. **带内拦截（`inband`）单次/阶梯重试可挽回过半误拦**：周期内共命中 8 个请求（17 次尝试）的带内拦截，其中 **4/8（50%）** 第 2 次尝试即恢复流式交付，**1/8** 通过 `raw-fallback` 交付，**2/8** 耗尽重试后原样透出官方提示，**1/8** 客户端中途断连。
4. **上游瞬时 502 / 503 自动重发自愈**：`detail.log*` 中 4 次上游 502/503（各 2 次）全部触发 `transport:retry` 自动恢复；全周期累计 `PASS-TRANSPORT-RETRY` **56 次**。

### ⚠️ 目前已知受限与非装甲边界

1. **服务端硬性合规拦截与模型拒答存在明确上限（非 100% 放行）**：全周期 `divert.log*` 累计记录 `REFUSAL-DETECTED` 1,774 次、`PASS-INBAND-BLOCK` 116 次、`REFUSAL-FINISH` 84 次、`EMPTY-COMPLETION` 136 次；部分请求在 4 次尝试后仍触发 `noGain=True` 并按 `blockFallback: "raw"` 原样直出官方提示——这符合本项目「仅缓解误拒答、不规避服务端合规硬策略」的边界。
2. **预填与深度改写存在失效场景**：全周期出现 `PREFILL-IGNORED` 80 次、`PREFILL-REJECTED` 36 次、`TAIL-SUPPRESSED` 80 次；周期内 `reframeable=False` 508 次、`noGain=True` 3 次。
3. **外部网络、账号与配额故障（非代理链路问题）**：全周期 `PASS-ERR` 106 次（主因为出口代理 TLS 断连 81 次、TLS 握手错 12 次、`relay-timeout` 7 次、`socket hang up` 4 次）；`PASS-AUTH`（403 登录态失效）51 次；`PASS-QUOTA`（429 额度用尽/熔断）37 次；客户端中途取消 `client-gone` 54 次、上游 `MALFORMED_FUNCTION_CALL` 1 次。
4. **`ensure` 周期自愈历史活锁待下次升级闭环验证**：2026-11-24 日志曾出现 `ensure: ok=false ... 复核未通过：pending=0` 活锁；已在 11-28（`8844973`）完成根因修复并通过单测，待下一次客户端自动更新时完成实机自愈日志闭环。

---

## 常用入口

```bash
# 0. 复制公开配置模板并按本机路径调整
cp armor/armor.config.example.json armor/armor.config.json

# 1. 运行 armor 离线单元测试（零外部依赖，Node >= 20，347 项单测）
cd armor && node test/run.mjs

# 2. 只读体检与审计（不写盘）
node src/cli.mjs status
node src/cli.mjs verify --json

# 3. 预览安装 / 幂等自愈（默认 dry-run，加 --apply 才落盘）
node src/cli.mjs install
node src/cli.mjs ensure

# 4. 查看中文本地化状态（只读）
cd ../i18n && ./run.sh status
```

## 良性防御测试夹具说明

- `armor/test/fixtures/evasion-eval/` 包含少量含 Unicode 双向控制字符（RLO，`\u202e`）与零宽字符（`\u200b`）的静态样本，仅用于离线防御性扫描器单元测试（`armor/test/evasion-eval.test.mjs`），不含任何可执行载荷。

## 许可与规范

- 开源协议：[MIT License](LICENSE)（完整保留上游 `Copyright (c) 2026 JeffYu55` 版权声明，上游参考见 [NOTICE](NOTICE)）
- 安全与合规边界：[SECURITY.md](SECURITY.md)
- AI 协作与安全红线：[AGENTS.md](AGENTS.md)
