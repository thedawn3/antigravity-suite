// Antigravity Suite — 免改包 MITM 装甲控制台 + macOS 顶部菜单栏上下文/配额摘要
//
// 设计取舍：
//   · 原生 AppKit（不引入 Electron），托盘常驻 + 一个主窗口
//   · 不修改官方 /Applications/Antigravity.app，直接走单域名 MITM + 双门控登录 Shell 钩子
//   · 菜单栏只读轮询 ~/.gemini/config/plugins/context-manager/.state/capsule-summary.json，
//     替代原先注入 app.asar 的对话框胶囊，零网络请求、零客户端侵入
import Cocoa
import UserNotifications

// MARK: - 路径解析

enum Roots {
    static let fm = FileManager.default

    private static func findRepoSubdir(_ subdir: String, marker: String) -> String? {
        var dir = Bundle.main.bundleURL.deletingLastPathComponent()
        for _ in 0..<5 {
            let candidate = dir.appendingPathComponent(subdir).path
            if fm.fileExists(atPath: candidate + "/" + marker) {
                return candidate
            }
            let parent = dir.deletingLastPathComponent()
            if parent.path == dir.path { break }
            dir = parent
        }
        return nil
    }

    static var armor: String {
        if let env = ProcessInfo.processInfo.environment["ARMOR_ROOT"], fm.fileExists(atPath: env + "/armor-mac.sh") {
            return env
        }
        if let repo = findRepoSubdir("armor", marker: "armor-mac.sh") {
            return repo
        }
        let bundled = (Bundle.main.resourcePath ?? "") + "/armor"
        if fm.fileExists(atPath: bundled + "/armor-mac.sh") { return bundled }
        return NSHomeDirectory() + "/.aarmor/armor"
    }

    static var state: String {
        if let env = ProcessInfo.processInfo.environment["AARMOR_STATE_DIR"], !env.isEmpty {
            return env
        }
        if armor.contains(".app/Contents/Resources/") {
            return NSHomeDirectory() + "/.aarmor/state"
        }
        return armor + "/state"
    }

    static var mitmDir: String {
        if let env = ProcessInfo.processInfo.environment["AARMOR_MITM_DIR"], !env.isEmpty {
            return env
        }
        return NSHomeDirectory() + "/.aarmor/mitm"
    }

    static var contextSummary: String {
        let base = ProcessInfo.processInfo.environment["AGY_CONTEXT_STATE_DIR"]
            ?? (NSHomeDirectory() + "/.gemini/config/plugins/context-manager/.state")
        return base + "/capsule-summary.json"
    }

    static var divertLog: String { state + "/logs/divert.log" }
    static let official = "/Applications/Antigravity.app"
}

// MARK: - 菜单栏上下文/配额摘要读取器（纯本地只读 JSON）

struct ContextSummary {
    let usedPct: Double
    let usedTokens: Int
    let ceilingTokens: Int
    let cacheHitRate: Double?
    let poolLines: [String]
    let todayLine: String?
}

enum ContextSummaryReader {
    static func formatTokens(_ n: Int) -> String {
        let v = Double(max(0, n))
        if v >= 1_000_000_000 { return String(format: "%.2fB", v / 1_000_000_000) }
        if v >= 1_000_000 { return String(format: "%.2fM", v / 1_000_000) }
        if v >= 1_000 { return String(format: "%.1fk", v / 1_000) }
        return String(max(0, n))
    }

    static func formatReset(_ sec: Double?, status: String? = nil) -> String {
        if status == "pending" { return "待刷新" }
        if status == "now" { return "现在" }
        guard let sec, sec.isFinite, sec > 0 else { return "" }
        let s = Int(sec.rounded())
        let h = s / 3600
        let m = (s % 3600) / 60
        if h >= 24 { return "\(h / 24)d\(h % 24)h" }
        return h > 0 ? "\(h)h\(m)m" : "\(max(1, m))m"
    }

    static func load() -> ContextSummary? {
        let path = Roots.contextSummary
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
              let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let ctx = root["context"] as? [String: Any],
              let usedPct = (ctx["usedPct"] as? NSNumber)?.doubleValue else {
            return nil
        }
        let usedTokens = (ctx["activeUsedTokens"] as? NSNumber)?.intValue ?? 0
        let ceilingTokens = (ctx["effectiveCeiling"] as? NSNumber)?.intValue ?? 0
        let cacheHitRate = (ctx["cacheHitRate"] as? NSNumber)?.doubleValue

        var poolLines: [String] = []
        if let cur = root["current5h"] as? [String: Any],
           let pools = cur["pools"] as? [[String: Any]] {
            for p in pools {
                let label = (p["poolLabel"] as? String) ?? (p["poolId"] as? String) ?? "主池"
                let win = (p["windowType"] as? String) ?? ""
                let pct = (p["usedPct"] as? NSNumber)?.doubleValue
                let reset = formatReset(
                    (p["resetInSec"] as? NSNumber)?.doubleValue,
                    status: p["resetStatus"] as? String
                )
                var parts = [label]
                if !win.isEmpty { parts.append(win) }
                if let pct { parts.append(String(format: "已用 %.1f%%", pct)) }
                if !reset.isEmpty { parts.append("刷新 \(reset)") }
                poolLines.append(parts.joined(separator: " "))
            }
        }

        var todayLine: String?
        if let today = root["today"] as? [String: Any] {
            let total = (today["totalTokens"] as? NSNumber)?.intValue ?? 0
            let turns = (today["turns"] as? NSNumber)?.intValue ?? 0
            todayLine = "今日: \(formatTokens(total)) · \(turns) 轮"
        }

        return ContextSummary(
            usedPct: usedPct,
            usedTokens: usedTokens,
            ceilingTokens: ceilingTokens,
            cacheHitRate: cacheHitRate,
            poolLines: poolLines,
            todayLine: todayLine
        )
    }
}

// MARK: - 进程执行（流式输出）

final class Runner {
    private(set) var running: Process?
    var onOutput: ((String) -> Void)?
    var onFinish: ((Int32) -> Void)?

    func run(_ launchPath: String, _ args: [String], cwd: String? = nil) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: launchPath)
        p.arguments = args
        if let cwd { p.currentDirectoryURL = URL(fileURLWithPath: cwd) }
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = pipe
        pipe.fileHandleForReading.readabilityHandler = { [weak self] h in
            let d = h.availableData
            guard !d.isEmpty, let s = String(data: d, encoding: .utf8) else { return }
            DispatchQueue.main.async { self?.onOutput?(s) }
        }
        p.terminationHandler = { [weak self] proc in
            pipe.fileHandleForReading.readabilityHandler = nil
            DispatchQueue.main.async {
                self?.running = nil
                self?.onFinish?(proc.terminationStatus)
            }
        }
        do { try p.run(); running = p } catch {
            onOutput?("✗ 启动失败: \(error.localizedDescription)\n")
            onFinish?(-1)
        }
    }

    var isRunning: Bool { running?.isRunning ?? false }
}

// MARK: - 日志跟随（事件渲染 + 通知）

final class LogTailer {
    let notifyCenter = UNUserNotificationCenter.current()
    var offset: UInt64 = 0
    var onLine: ((String) -> Void)?

    private var inRequest = false
    private var blockNotified = false
    private var blockKind = ""
    private var attempts = 0
    private var muted: Bool {
        get { UserDefaults.standard.bool(forKey: "suiteNotifyMuted") }
        set { UserDefaults.standard.set(newValue, forKey: "suiteNotifyMuted") }
    }
    var notificationsEnabled: Bool {
        get { !muted }
        set { muted = !newValue }
    }

    func bootstrap() {
        notifyCenter.requestAuthorization(options: [.alert, .sound]) { _, _ in }
        if let data = try? Data(contentsOf: URL(fileURLWithPath: Roots.divertLog)),
           let text = String(data: data, encoding: .utf8) {
            for line in text.split(separator: "\n").suffix(120) { handle(String(line)) }
        }
        offset = fileSize()
    }

    private func fileSize() -> UInt64 {
        ((try? FileManager.default.attributesOfItem(atPath: Roots.divertLog)[.size]) as? UInt64) ?? 0
    }

    func poll() {
        guard let fh = FileHandle(forReadingAtPath: Roots.divertLog) else { return }
        defer { try? fh.close() }
        let size = (try? fh.seekToEnd()) ?? 0
        if size < offset { offset = size }
        guard size > offset else { return }
        try? fh.seek(toOffset: offset)
        let data = fh.readDataToEndOfFile()
        offset = size
        guard let nl = data.lastIndex(of: 0x0A) else { return }
        let body = data.subdata(in: 0..<(nl + 1))
        guard let text = String(data: body, encoding: .utf8) else { return }
        for line in text.split(separator: "\n") { handle(String(line)) }
    }

    static func humanize(_ line: String) -> (tag: String, text: String)? {
        func pick(_ after: String) -> String {
            guard let r = line.range(of: after) else { return line }
            return String(line[r.upperBound...]).trimmingCharacters(in: .whitespaces)
        }
        if line.contains("PASS-THROUGH") { return ("INFO", "新请求 → 净化后发出") }
        if line.hasPrefix("DUMP-HOT") || line.contains(" DUMP-HOT") { return ("WARN", pick("DUMP-HOT ")) }
        if line.hasPrefix("PASS-STRIP") || line.contains(" PASS-STRIP") { return ("STEP", "出站净化 " + pick("PASS-STRIP ")) }
        if line.contains("PASS-GATE") && line.contains("finish 通道拦截") { return ("BLOCK", "闸门: finish 通道拦截") }
        if line.contains("PASS-GATE") && line.contains("refusal=no") { return ("OK", "闸门通过（正常交付）") }
        if line.contains("PASS-GATE") { return ("WARN", "闸门判定 " + pick("PASS-GATE ")) }
        if line.contains("PASS-REFUSAL") { return ("REFUSE", "软拒绝 → 升档重发") }
        if line.contains("PASS-INBAND-BLOCK") { return ("BLOCK", "请求级过滤 → 升档重发") }
        if line.contains("PASS-FINISH-BLOCK") { return ("BLOCK", "finish 通道拦截 → 升档重发") }
        if line.contains("PASS-REFRAME") { return ("STEP", "改写措辞后重发") }
        if line.contains("PASS-CLEANWIRE") { return ("STEP", "裸奔出站（不带自家文本）") }
        if line.contains("PASS-SESSROT") { return ("STEP", "更换服务端会话号") }
        if line.contains("PASS-NARROW") { return ("STEP", "收窄上下文") }
        if line.contains("PASS-CLIENT-GONE") { return ("WARN", "客户端断开，本次作废") }
        if line.contains("PASS-QUOTA") { return ("WARN", "额度问题") }
        if line.contains("PASS-AUTH") { return ("WARN", "登录态失效") }
        return nil
    }

    private func handle(_ line: String) {
        if let h = LogTailer.humanize(line) {
            let ts = line.split(separator: " ").first.map(String.init) ?? ""
            onLine?("[\(ts)] [\(h.tag)] \(h.text)\n")
        }
        if line.contains("PASS-THROUGH") {
            inRequest = true; blockNotified = false; blockKind = ""; attempts = 0; return
        }
        guard inRequest else { return }
        if line.contains("PASS-REFUSAL") {
            attempts += 1
            if !blockNotified {
                blockNotified = true; blockKind = "模型软拒绝"
                fire("服务端拒绝 · 模型软拒绝", "代理已接管，正在改写措辞并升档重试")
            }
            return
        }
        if line.contains("PASS-INBAND-BLOCK") {
            attempts += 1
            if line.contains("额度用尽") { fire("已替换 · 请求级过滤", "所有档位都被拦截，已回中性说明并送达"); return }
            if !blockNotified {
                blockNotified = true; blockKind = "请求级过滤"
                fire("服务端拒绝 · 请求级过滤", "Google 在服务端拦下了这一发，正在升档重试")
            }
            return
        }
        if line.contains("PASS-FINISH-BLOCK") {
            attempts += 1
            if line.contains("额度用尽") { fire("已替换 · finish 通道拦截", "上游只回 finishReason，已回中性说明并送达"); return }
            if !blockNotified {
                blockNotified = true; blockKind = "finish 通道拦截"
                fire("服务端拒绝 · finish 通道", "上游返回 finish=SAFETY 且无正文，正在升档重试")
            }
            return
        }
        if line.contains("PASS-GATE") && line.contains("refusal=no") && blockNotified {
            fire("重试成功 · 已正常交付", "经历 \(max(attempts, 1)) 档重试后通过（原因：\(blockKind)）")
            blockNotified = false
        }
    }

    private func fire(_ title: String, _ body: String) {
        guard !muted else { return }
        let c = UNMutableNotificationContent()
        c.title = "Antigravity Suite"
        c.subtitle = title
        c.body = body
        c.sound = .default
        notifyCenter.add(UNNotificationRequest(identifier: UUID().uuidString, content: c, trigger: nil))
    }
}

// MARK: - 主窗口

final class MainWindowController: NSWindowController, NSWindowDelegate {
    private let logView = NSTextView()
    private let statusLabel = NSTextField(labelWithString: "初始化…")
    private let runner = Runner()

    convenience init() {
        let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 880, height: 540),
                         styleMask: [.titled, .closable, .miniaturizable, .resizable],
                         backing: .buffered, defer: false)
        w.title = "Antigravity Suite"
        w.center()
        self.init(window: w)
        w.delegate = self
        buildUI()
        refreshStatus()
    }

    private func buildUI() {
        guard let content = window?.contentView else { return }
        content.wantsLayer = true

        statusLabel.font = NSFont.monospacedSystemFont(ofSize: 12, weight: .medium)
        statusLabel.textColor = .secondaryLabelColor

        let buttons: [(String, Selector, String)] = [
            ("刷新状态", #selector(actStatus), "重新读取免改包 MITM 状态与代理链路"),
            ("启用免改包装甲", #selector(actArmorInstall), "生成本地单域名证书、写入 ~/.zprofile 双门控并启动代理（不修改官方 .app）"),
            ("卸载还原", #selector(actArmorRestore), "停代理并摘除 ~/.zprofile 双门控与 hooks（不修改官方 .app）"),
            ("自检修复", #selector(actEnsure), "续签证书并补齐登录钩子与 hooks（不修改官方 .app）"),
            ("重启代理", #selector(actDivertRestart), "重启本地代理（listen 50100）"),
            ("打开 Antigravity", #selector(actOpenOfficial), "打开官方原版 /Applications/Antigravity.app"),
            ("打开日志", #selector(actOpenLog), "打开代理日志 divert.log"),
        ]
        let row = NSStackView()
        row.orientation = .horizontal
        row.spacing = 8
        for (t, sel, tip) in buttons {
            let b = NSButton(title: t, target: self, action: sel)
            b.bezelStyle = .rounded
            b.toolTip = tip
            row.addArrangedSubview(b)
        }
        let stack = NSStackView(views: [row])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 6
        stack.translatesAutoresizingMaskIntoConstraints = false

        let scroll = NSScrollView()
        scroll.translatesAutoresizingMaskIntoConstraints = false
        scroll.hasVerticalScroller = true
        scroll.borderType = .bezelBorder
        logView.isEditable = false
        logView.font = NSFont.monospacedSystemFont(ofSize: 11.5, weight: .regular)
        logView.textContainerInset = NSSize(width: 8, height: 8)
        logView.autoresizingMask = [.width]
        scroll.documentView = logView

        let top = NSStackView(views: [statusLabel, stack])
        top.orientation = .vertical
        top.alignment = .leading
        top.spacing = 10
        top.translatesAutoresizingMaskIntoConstraints = false

        content.addSubview(top)
        content.addSubview(scroll)
        NSLayoutConstraint.activate([
            top.topAnchor.constraint(equalTo: content.topAnchor, constant: 14),
            top.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 16),
            top.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -16),
            scroll.topAnchor.constraint(equalTo: top.bottomAnchor, constant: 12),
            scroll.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 16),
            scroll.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -16),
            scroll.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -14),
        ])

        runner.onOutput = { [weak self] s in self?.append(s) }
        runner.onFinish = { [weak self] code in
            self?.append("\n—— 结束（exit \(code)）——\n")
            self?.refreshStatus()
        }
        append("装甲根目录: \(Roots.armor)\nMITM 证书目录: \(Roots.mitmDir)\n上下文快照: \(Roots.contextSummary)\n\n")
    }

    func append(_ s: String) {
        logView.textStorage?.append(NSAttributedString(string: s, attributes: [
            .font: NSFont.monospacedSystemFont(ofSize: 11.5, weight: .regular),
            .foregroundColor: NSColor.labelColor,
        ]))
        logView.scrollToEndOfDocument(nil)
    }

    func refreshStatus() {
        DispatchQueue.global().async {
            let divertUp = (try? self.runQuiet("/usr/sbin/lsof", ["-nP", "-iTCP:50100", "-sTCP:LISTEN"]))?.contains("LISTEN") ?? false
            let certReady = FileManager.default.fileExists(atPath: Roots.mitmDir + "/ca-bundle.pem")
            let zprofile = (try? String(contentsOfFile: NSHomeDirectory() + "/.zprofile", encoding: .utf8)) ?? ""
            let hookReady = zprofile.contains("# >>> antigravity-armor mitm >>>")
            let officialVer = ((try? self.runQuiet("/usr/bin/defaults", ["read", Roots.official + "/Contents/Info.plist", "CFBundleShortVersionString"])) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let text = "Antigravity \(officialVer.isEmpty ? "?" : officialVer)  ·  免改包 MITM  ·  代理 :50100 \(divertUp ? "运行中" : "未运行")  ·  证书 \(certReady ? "就绪" : "缺失")  ·  钩子 \(hookReady ? "已装" : "未装")"
            DispatchQueue.main.async { self.statusLabel.stringValue = text }
        }
    }

    private func runQuiet(_ path: String, _ args: [String]) throws -> String {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: path)
        p.arguments = args
        let pipe = Pipe()
        p.standardOutput = pipe
        p.standardError = FileHandle.nullDevice
        try p.run()
        p.waitUntilExit()
        let d = pipe.fileHandleForReading.readDataToEndOfFile()
        return String(data: d, encoding: .utf8) ?? ""
    }

    private func confirm(_ title: String, _ info: String, _ body: String, _ work: @escaping () -> Void) {
        let a = NSAlert()
        a.messageText = title
        a.informativeText = info + "\n\n" + body
        a.alertStyle = .warning
        a.addButton(withTitle: "继续")
        a.addButton(withTitle: "取消")
        if a.runModal() == .alertFirstButtonReturn { work() }
    }

    private func exec(_ path: String, _ args: [String], cwd: String? = nil) {
        guard !runner.isRunning else { append("\n⚠ 已有任务在跑，等它结束\n"); return }
        append("\n$ " + ([path] + args).joined(separator: " ") + "\n")
        runner.run(path, args, cwd: cwd)
    }

    @objc func actStatus() {
        exec("/bin/bash", [Roots.armor + "/armor-mac.sh", "status"])
    }

    @objc func actArmorInstall() {
        confirm("启用免改包装甲？", "会生成 ~/.aarmor/mitm 单域名证书、写入 ~/.zprofile 双门控片段、清理旧改包遗留的过界放行钩子（恢复官方原生权限控制）并启动 :50100 代理。",
                "不修改官方 /Applications/Antigravity.app；重开官方客户端即可生效。") {
            self.exec("/bin/bash", [Roots.armor + "/armor-mac.sh", "armor", "--yes"])
        }
    }

    @objc func actArmorRestore() {
        confirm("卸载免改包装甲？", "会停止本地代理，并摘除 ~/.zprofile 双门控片段与 hooks。",
                "不修改官方 /Applications/Antigravity.app。") {
            self.exec("/bin/bash", [Roots.armor + "/armor-mac.sh", "restore", "--yes"])
        }
    }

    @objc func actEnsure() {
        append("\n【自检修复】续签本地 MITM 证书、补齐 ~/.zprofile 双门控与 hooks（不改官方客户端）。\n\n")
        exec("/bin/bash", [Roots.armor + "/armor-mac.sh", "修复", "--apply"])
    }

    @objc func actDivertRestart() {
        exec("/bin/bash", [Roots.armor + "/armor-mac.sh", "divert-start"])
    }

    @objc func actOpenOfficial() {
        append("\n【官方版】\(Roots.official)（零修改，直接自动更新）\n")
        NSWorkspace.shared.open(URL(fileURLWithPath: Roots.official))
    }

    @objc func actOpenLog() {
        NSWorkspace.shared.open(URL(fileURLWithPath: Roots.divertLog))
    }
}

// MARK: - App

final class AppDelegate: NSObject, NSApplicationDelegate {
    var item: NSStatusItem!
    var windowController: MainWindowController?
    let tailer = LogTailer()
    var timer: Timer?
    var tickCount = 0
    var lastSummary: ContextSummary?

    private var showContextInMenuBar: Bool {
        get {
            if UserDefaults.standard.object(forKey: "suiteShowContextMenuBar") == nil { return true }
            return UserDefaults.standard.bool(forKey: "suiteShowContextMenuBar")
        }
        set { UserDefaults.standard.set(newValue, forKey: "suiteShowContextMenuBar") }
    }

    func applicationDidFinishLaunching(_ note: Notification) {
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        refreshContextSummary()
        rebuildMenu()
        tailer.onLine = { [weak self] line in
            self?.windowController?.append(line)
        }
        timer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            guard let self else { return }
            self.tailer.poll()
            self.tickCount += 1
            if self.tickCount % 5 == 0 {
                self.refreshContextSummary()
                self.rebuildMenu()
            }
        }
        showWindow(nil)
        tailer.bootstrap()
    }

    func refreshContextSummary() {
        lastSummary = ContextSummaryReader.load()
        if showContextInMenuBar, let s = lastSummary {
            item.button?.title = String(format: "A · %.0f%%", s.usedPct)
        } else {
            item.button?.title = "A"
        }
    }

    func rebuildMenu() {
        let m = NSMenu()
        if let s = lastSummary {
            let cacheText = s.cacheHitRate.map { String(format: " · 缓存 %.1f%%", $0) } ?? ""
            let ctxItem = NSMenuItem(
                title: String(format: "上下文: %.1f%% (%@/%@)%@", s.usedPct, ContextSummaryReader.formatTokens(s.usedTokens), ContextSummaryReader.formatTokens(s.ceilingTokens), cacheText),
                action: nil,
                keyEquivalent: ""
            )
            ctxItem.isEnabled = false
            m.addItem(ctxItem)
            for line in s.poolLines {
                let pItem = NSMenuItem(title: line, action: nil, keyEquivalent: "")
                pItem.isEnabled = false
                m.addItem(pItem)
            }
            if let todayLine = s.todayLine {
                let tItem = NSMenuItem(title: todayLine, action: nil, keyEquivalent: "")
                tItem.isEnabled = false
                m.addItem(tItem)
            }
            m.addItem(.separator())
        }
        m.addItem(NSMenuItem(title: "打开主窗口", action: #selector(showWindow), keyEquivalent: "o"))
        m.addItem(.separator())
        m.addItem(NSMenuItem(title: "刷新状态", action: #selector(actStatus), keyEquivalent: ""))
        m.addItem(NSMenuItem(title: "重启代理", action: #selector(actDivert), keyEquivalent: ""))
        m.addItem(.separator())
        let c = NSMenuItem(title: "菜单栏显示上下文", action: #selector(toggleContextMenuBar), keyEquivalent: "")
        c.state = showContextInMenuBar ? .on : .off
        m.addItem(c)
        let n = NSMenuItem(title: "通知", action: #selector(toggleNotify), keyEquivalent: "")
        n.state = tailer.notificationsEnabled ? .on : .off
        m.addItem(n)
        m.addItem(.separator())
        m.addItem(NSMenuItem(title: "退出", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        for mi in m.items where mi.action != nil { mi.target = self }
        item.menu = m
    }

    @objc func showWindow(_ sender: Any?) {
        if windowController == nil { windowController = MainWindowController() }
        windowController?.showWindow(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc func actStatus() {
        showWindow(nil)
        windowController?.actStatus()
    }

    @objc func actDivert() {
        showWindow(nil)
        windowController?.actDivertRestart()
    }

    @objc func toggleContextMenuBar() {
        showContextInMenuBar = !showContextInMenuBar
        refreshContextSummary()
        rebuildMenu()
    }

    @objc func toggleNotify() {
        tailer.notificationsEnabled = !tailer.notificationsEnabled
        rebuildMenu()
    }
}

let app = NSApplication.shared

func acquireSingleInstanceLock() -> Bool {
    let dir = NSHomeDirectory() + "/Library/Application Support/AntigravitySuite"
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let fd = open(dir + "/app.lock", O_CREAT | O_RDWR, 0o644)
    if fd < 0 { return true }
    return flock(fd, LOCK_EX | LOCK_NB) == 0
}

if CommandLine.arguments.contains("--self-test") {
    print("armorRoot     :", Roots.armor)
    print("stateDir      :", Roots.state)
    print("mitmDir       :", Roots.mitmDir)
    print("contextSummary:", Roots.contextSummary, FileManager.default.fileExists(atPath: Roots.contextSummary) ? "(存在)" : "(缺失)")
    if let s = ContextSummaryReader.load() {
        print(String(format: "summaryPreview: %.1f%% (%@/%@)", s.usedPct, ContextSummaryReader.formatTokens(s.usedTokens), ContextSummaryReader.formatTokens(s.ceilingTokens)))
        for line in s.poolLines { print("poolPreview   :", line) }
    }
    print("log           :", Roots.divertLog, FileManager.default.fileExists(atPath: Roots.divertLog) ? "(存在)" : "(缺失)")
    let samples = [
        "12:00:00 PASS-THROUGH POST //v1internal:streamGenerateContent",
        "12:00:01 PASS-STRIP 自家装甲 -13340B",
        "12:00:05 PASS-GATE frames=2 text=0 fc=0 finish=SAFETY refusal=no  ← finish 通道拦截",
        "12:00:06 PASS-FINISH-BLOCK attempt=0 finish=SAFETY 正文无语义交付 -> 升档重发",
        "12:00:10 PASS-GATE frames=14 text=82 fc=0 finish=STOP refusal=no",
    ]
    for s in samples {
        let r = LogTailer.humanize(s).map { "[\($0.tag)] \($0.text)" } ?? "(忽略)"
        print("  \(s.prefix(28))…  ->  \(r)")
    }
    exit(0)
}

if !acquireSingleInstanceLock() {
    FileHandle.standardError.write("已有一个 Antigravity Suite 在运行，退出本实例\n".data(using: .utf8)!)
    exit(0)
}

let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
