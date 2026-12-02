// Antigravity Suite — 把「装甲 / 中文本地化 / 状态与通知」并进同一个原生 app
//
// 设计取舍：
//   · 原生 AppKit（不引入 Electron），托盘常驻 + 一个主窗口
//   · 装甲与 i18n 仍是各自原本的实现（Node / Python），App 只做编排与可视化，
//     避免重写已经验证过的补丁逻辑
//   · 资源解析顺序：环境变量 → 本机既有目录 → App 内 Resources（便于随包分发）
import Cocoa
import UserNotifications

// MARK: - 路径解析

enum Roots {
    static let fm = FileManager.default

    /// 从当前 .app 位置向上逐级查找同仓库子目录（最多 5 层），兼容开发态 suite/build/ 与任意克隆路径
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

    /// 装甲根目录：ARMOR_ROOT → 同仓库源码目录 → 包内 Resources/armor → ~/.aarmor/armor 兜底
    /// 同仓库目录优先：随包内置的副本只用于独立分发场景；
    /// 否则按钮与日志会落到 ~/.aarmor，和本地开发目录运行的 divert 不是同一份。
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

    /// i18n 根目录：I18N_ROOT → 同仓库源码目录 → 包内 Resources/i18n → ~/.aarmor/i18n 兜底
    static var i18n: String {
        if let env = ProcessInfo.processInfo.environment["I18N_ROOT"], fm.fileExists(atPath: env + "/patch_app.py") {
            return env
        }
        if let repo = findRepoSubdir("i18n", marker: "patch_app.py") {
            return repo
        }
        let bundled = (Bundle.main.resourcePath ?? "") + "/i18n"
        if fm.fileExists(atPath: bundled + "/patch_app.py") { return bundled }
        return NSHomeDirectory() + "/.aarmor/i18n"
    }

    /// 可变运行态目录：从 .app 内启动时落到 ~/.aarmor/state，避免写进签名包内；否则用 armor/state
    static var state: String {
        if let env = ProcessInfo.processInfo.environment["AARMOR_STATE_DIR"], !env.isEmpty {
            return env
        }
        if armor.contains(".app/Contents/Resources/") {
            return NSHomeDirectory() + "/.aarmor/state"
        }
        return armor + "/state"
    }

    /// Python：优先包内捆绑，其次系统 python3
    static var python: String {
        let bundled = (Bundle.main.resourcePath ?? "") + "/python/bin/python3"
        if fm.isExecutableFile(atPath: bundled) { return bundled }
        for p in ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"] {
            if fm.isExecutableFile(atPath: p) { return p }
        }
        return "python3"
    }

    static var divertLog: String { state + "/logs/divert.log" }

    /// 方案 B：官方版只用于更新，装甲副本用于日常运行
    static let official = "/Applications/Antigravity.app"
    static let armored = "/Applications/Antigravity Armored.app"
}

// MARK: - 进程执行（流式输出）

final class Runner {
    private(set) var running: Process?
    var onOutput: ((String) -> Void)?
    var onFinish: ((Int32) -> Void)?

    /// 执行一条命令；stdout/stderr 都按行回调（主线程）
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

    // 单次请求内的聚合状态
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
        // 启动时先回放最近一段日志：只设 offset=EOF 会让窗口在无新流量时完全空白，
        // 看起来像“代理没日志”。回放最多 120 行，随后从 EOF 继续跟随。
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
        if size < offset { offset = size }            // 日志被截断/轮转
        guard size > offset else { return }
        try? fh.seek(toOffset: offset)
        let data = fh.readDataToEndOfFile()
        offset = size
        // 丢掉被截断的尾部行（中文日志按字节切会切坏 UTF-8）
        guard let nl = data.lastIndex(of: 0x0A) else { return }
        let body = data.subdata(in: 0..<(nl + 1))
        guard let text = String(data: body, encoding: .utf8) else { return }
        for line in text.split(separator: "\n") { handle(String(line)) }
    }

    /// 把技术日志翻译成一句人话；返回 nil 表示这行不展示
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
        // ── 通知 ──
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
        let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 880, height: 560),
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
            ("刷新状态", #selector(actStatus), "重新读取五层状态与实际链路"),
            ("装甲安装", #selector(actArmorInstall), "打补丁并启动本地代理（需先退出 Antigravity）"),
            ("装甲还原", #selector(actArmorRestore), "全部写回官方原件（需先退出 Antigravity）"),
            ("自检修复", #selector(actEnsure), "IDE 更新后核对并补齐补丁漂移（需先退出 Antigravity）"),
            ("代理重启", #selector(actDivertRestart), "重启本地改道代理（listen 50100）"),
            ("版本状态", #selector(actUpdateStatus), "查看官方版 / 装甲版版本与自动更新状态"),
            ("同步装甲版", #selector(actSyncArmored), "用官方版重建装甲副本并重跑汉化/装甲（需先退出 Antigravity）"),
            ("打开官方版", #selector(actOpenOfficial), "打开未修改的官方版（用于检查/安装官方更新）"),
            ("打开装甲版", #selector(actOpenArmored), "打开日常使用的装甲副本"),
            ("汉化", #selector(actI18nPatch), "应用中文界面补丁（需先退出 Antigravity）"),
            ("还原汉化", #selector(actI18nRestore), "恢复官方英文界面（需先退出 Antigravity）"),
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
        append("装甲根目录: \(Roots.armor)\n本地化根目录: \(Roots.i18n)\nPython: \(Roots.python)\n\n")
    }

    func append(_ s: String) {
        logView.textStorage?.append(NSAttributedString(string: s, attributes: [
            .font: NSFont.monospacedSystemFont(ofSize: 11.5, weight: .regular),
            .foregroundColor: NSColor.labelColor,
        ]))
        logView.scrollToEndOfDocument(nil)
    }

    // MARK: 状态

    func refreshStatus() {
        DispatchQueue.global().async {
            let divertUp = (try? self.runQuiet("/usr/sbin/lsof", ["-nP", "-iTCP:50100", "-sTCP:LISTEN"]))?.contains("LISTEN") ?? false
            let armorInstalled = FileManager.default.fileExists(atPath: Roots.armor + "/armor-mac.sh")
            let i18nInstalled = FileManager.default.fileExists(atPath: Roots.i18n + "/patch_app.py")
            let officialVer = ((try? self.runQuiet("/usr/bin/defaults", ["read", Roots.official + "/Contents/Info.plist", "CFBundleShortVersionString"])) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let armoredVer = ((try? self.runQuiet("/usr/bin/defaults", ["read", Roots.armored + "/Contents/Info.plist", "CFBundleShortVersionString"])) ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let text = "官方 \(officialVer.isEmpty ? "?" : officialVer) / 装甲 \(armoredVer.isEmpty ? "?" : armoredVer)   ·   代理 :50100 \(divertUp ? "运行中" : "未运行")   ·   装甲 \(armorInstalled ? "可用" : "缺失")   ·   本地化 \(i18nInstalled ? "可用" : "缺失")"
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

    // MARK: 动作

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
        confirm("执行装甲安装？", "会修改 language_server / app.asar / 全局规则 / hooks，并启动本地代理。",
                "Antigravity 必须先完全退出（Cmd+Q）。") {
            self.exec("/bin/bash", [Roots.armor + "/armor-mac.sh", "armor", "--yes"])
        }
    }

    @objc func actArmorRestore() {
        confirm("还原为官方状态？", "binary / asar / 规则 / hooks 都会写回官方原件。",
                "Antigravity 必须先完全退出（Cmd+Q）。") {
            self.exec("/bin/bash", [Roots.armor + "/armor-mac.sh", "restore", "--yes"])
        }
    }

    @objc func actEnsure() {
        append("\n【自检修复】用途：IDE 升级或重启后，核对补丁是否还在；缺失或漂移的会自动补齐。\n")
        append("做法：先还原官方原件 → 按当前补丁表重打 → 校验签名与界面完整性；不动你的规则与配置。\n")
        append("注意：执行前请先完全退出 Antigravity（Cmd+Q）。\n\n")
        exec("/bin/bash", [Roots.armor + "/armor-mac.sh", "修复", "--apply"])
    }

    @objc func actDivertRestart() {
        exec("/bin/bash", [Roots.armor + "/armor-mac.sh", "divert-start"])
    }

    @objc func actUpdateStatus() {
        exec("/bin/bash", [Roots.armor + "/armor-mac.sh", "update-status"])
    }

    @objc func actSyncArmored() {
        confirm("用官方版重建装甲副本？", "会用 /Applications/Antigravity.app 替换 /Applications/Antigravity Armored.app，并重新汉化、重新装甲。",
                "Antigravity 必须先完全退出（Cmd+Q）；当前装甲版会先备份。") {
            self.exec("/bin/bash", [Roots.armor + "/armor-mac.sh", "sync-armored", "--yes"])
        }
    }

    @objc func actOpenOfficial() {
        append("\n【官方版】仅用于检查/安装官方更新；与装甲版共用 bundle id，不能同时运行。\n")
        NSWorkspace.shared.open(URL(fileURLWithPath: Roots.official))
    }

    @objc func actOpenArmored() {
        append("\n【装甲版】日常运行入口：\(Roots.armored)\n")
        NSWorkspace.shared.open(URL(fileURLWithPath: Roots.armored))
    }

    @objc func actI18nPatch() {
        confirm("应用中文汉化？", "会改写 app.asar、重签 bundle，并同步装甲的完整性校验。",
                "Antigravity 必须先完全退出（Cmd+Q）。") {
            // 汉化会改写 app.asar，必须紧接着重算 ElectronAsarIntegrity 并重签，否则 IDE 可能起不来
            let py = "\"\(Roots.python)\""
            let script = "\"\(Roots.i18n)/patch_app.py\""
            let sync = "\"\(Roots.armor)/armor-mac.sh\""
            self.exec("/bin/bash", ["-c", "\(py) \(script) patch -f --app-path \"\(Roots.armored)\" && \(sync) sync"])
        }
    }

    @objc func actI18nRestore() {
        confirm("还原官方英文？", "会从备份还原 app.asar 与 Info.plist。", "Antigravity 必须先完全退出（Cmd+Q）。") {
            self.exec(Roots.python, [Roots.i18n + "/patch_app.py", "restore", "--app-path", Roots.armored], cwd: Roots.i18n)
        }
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

    func applicationDidFinishLaunching(_ note: Notification) {
        item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.title = "A"
        rebuildMenu()
        // 先挂回调再 bootstrap：bootstrap 会回放最近日志，回调必须已就绪。
        tailer.onLine = { [weak self] line in
            self?.windowController?.append(line)
        }
        timer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            self?.tailer.poll()
        }
        // 先建窗口再回放：bootstrap 的日志要落进已存在的 logView。
        showWindow(nil)
        tailer.bootstrap()
    }

    func rebuildMenu() {
        let m = NSMenu()
        m.addItem(NSMenuItem(title: "打开主窗口", action: #selector(showWindow), keyEquivalent: "o"))
        m.addItem(.separator())
        m.addItem(NSMenuItem(title: "刷新状态", action: #selector(actStatus), keyEquivalent: ""))
        m.addItem(NSMenuItem(title: "代理重启", action: #selector(actDivert), keyEquivalent: ""))
        m.addItem(.separator())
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

    @objc func toggleNotify() {
        tailer.notificationsEnabled = !tailer.notificationsEnabled
        rebuildMenu()
    }
}

let app = NSApplication.shared

/// 单实例锁：LaunchAgent 直接跑二进制、手动 open 也跑二进制，两条路径都会绕过 LaunchServices
/// 的去重，实测会出现两个托盘图标。用 flock 保证只有一个实例（进程退出自动释放）。
func acquireSingleInstanceLock() -> Bool {
    let dir = NSHomeDirectory() + "/Library/Application Support/AntigravitySuite"
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let fd = open(dir + "/app.lock", O_CREAT | O_RDWR, 0o644)
    if fd < 0 { return true }
    return flock(fd, LOCK_EX | LOCK_NB) == 0
}

if CommandLine.arguments.contains("--self-test") {
    // 无 GUI 自检：路径解析 + 日志翻译
    print("armorRoot:", Roots.armor)
    print("stateDir :", Roots.state)
    print("i18nRoot :", Roots.i18n)
    print("python   :", Roots.python)
    print("log      :", Roots.divertLog, FileManager.default.fileExists(atPath: Roots.divertLog) ? "(存在)" : "(缺失)")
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

// 自检之后才抢锁：否则 App 已在运行时 `--self-test` 会被判成重复实例直接退出
if !acquireSingleInstanceLock() {
    FileHandle.standardError.write("已有一个 Antigravity Suite 在运行，退出本实例\n".data(using: .utf8)!)
    exit(0)
}

let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()