import AppKit
import Combine
import Foundation

@MainActor
final class HubStore: ObservableObject {
    let baseURL: String
    let cloudURL: String?
    let serverLaunchdLabel: String

    @Published var snapshot: ActionInboxSnapshot?
    @Published var digest: DailyDigestReport?
    @Published var serverOnline = false
    @Published var isRefreshing = false
    @Published var busyItemId: String?
    @Published var toastMessage: String?
    @Published var lastError: String?
    @Published var includeAcked = false

    var onStatusChange: ((ActionInboxSnapshot?, Bool) -> Void)?

    private var pollTimer: Timer?
    private var sseTask: Task<Void, Never>?
    private var toastDismissTask: Task<Void, Never>?
    private let session: URLSession

    init(port: Int = 4310) {
        self.baseURL = "http://127.0.0.1:\(port)"
        let envLabel = ProcessInfo.processInfo.environment["AGENTHUB_SERVER_LABEL"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        self.serverLaunchdLabel = (envLabel?.isEmpty == false ? envLabel! : "com.agenthub-pro.server")
        self.cloudURL = Self.loadConfiguredCloudURL()
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 4.5
        cfg.timeoutIntervalForResource = 8.0
        cfg.waitsForConnectivity = false
        self.session = URLSession(configuration: cfg)
    }

    private static func loadConfiguredCloudURL() -> String? {
        if let envUrl = ProcessInfo.processInfo.environment["AGENTHUB_CLOUD_URL"]?
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !envUrl.isEmpty {
            return envUrl
        }
        let cfgURL = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".agenthub-pro/cloud-sync.json")
        guard let data = try? Data(contentsOf: cfgURL),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              (obj["enabled"] as? Bool) == true,
              let base = (obj["baseUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !base.isEmpty else {
            return nil
        }
        return base
    }

    func start() {
        Task { await refreshInbox(silent: false) }
        pollTimer?.invalidate()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 8.0, repeats: true) { [weak self] _ in
            guard let self else { return }
            Task { @MainActor in
                await self.refreshInbox(silent: true)
            }
        }
        startSSELoop()
    }

    func stop() {
        pollTimer?.invalidate()
        pollTimer = nil
        sseTask?.cancel()
        sseTask = nil
    }

    private func startSSELoop() {
        sseTask?.cancel()
        sseTask = Task { [weak self] in
            let sseCfg = URLSessionConfiguration.ephemeral
            sseCfg.timeoutIntervalForRequest = 65
            sseCfg.timeoutIntervalForResource = 3600
            let sseSession = URLSession(configuration: sseCfg)

            while !Task.isCancelled {
                guard let self, let url = URL(string: "\(self.baseURL)/api/events") else { break }
                var req = URLRequest(url: url)
                req.setValue("text/event-stream", forHTTPHeaderField: "Accept")

                do {
                    let (bytes, resp) = try await sseSession.bytes(for: req)
                    guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
                        try? await Task.sleep(nanoseconds: 5_000_000_000)
                        continue
                    }
                    var lastEventName = ""
                    for try await line in bytes.lines {
                        if Task.isCancelled { break }
                        if line.hasPrefix("event:") {
                            lastEventName = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                        } else if line.hasPrefix("data:") {
                            let relevant = [
                                "watchdog_sweep",
                                "inbox_updated",
                                "heal_action",
                                "task_updated",
                                "task_run_update",
                                "notification",
                                "settings_updated",
                                "runtimes_updated",
                            ]
                            if relevant.contains(lastEventName) {
                                await self.refreshInbox(silent: true)
                            }
                            lastEventName = ""
                        }
                    }
                } catch {
                    // Reconnect quietly after brief delay
                }
                try? await Task.sleep(nanoseconds: 4_000_000_000)
            }
        }
    }

    func showToast(_ message: String) {
        toastMessage = message
        toastDismissTask?.cancel()
        toastDismissTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_600_000_000)
            guard !Task.isCancelled else { return }
            self?.toastMessage = nil
        }
    }

    func refreshInbox(silent: Bool = true, fresh: Bool = false) async {
        if !silent { isRefreshing = true }
        defer { if !silent { isRefreshing = false } }

        var queryItems: [String] = []
        if includeAcked { queryItems.append("includeAcked=true") }
        if fresh { queryItems.append("fresh=1") }
        let suffix = queryItems.isEmpty ? "" : "?\(queryItems.joined(separator: "&"))"
        guard let url = URL(string: "\(baseURL)/api/inbox\(suffix)") else { return }
        do {
            let (data, resp) = try await session.data(from: url)
            guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else {
                markOffline("服务返回异常状态")
                return
            }
            let decoded = try JSONDecoder().decode(ActionInboxSnapshot.self, from: data)
            self.snapshot = decoded
            self.serverOnline = true
            self.lastError = nil
            self.onStatusChange?(decoded, true)
        } catch {
            markOffline("本地服务 :4310 暂未响应")
        }
    }

    func refreshDigest() async {
        guard let url = URL(string: "\(baseURL)/api/digest") else { return }
        do {
            let (data, resp) = try await session.data(from: url)
            guard let http = resp as? HTTPURLResponse, http.statusCode == 200 else { return }
            self.digest = try JSONDecoder().decode(DailyDigestReport.self, from: data)
        } catch {
            // keep existing digest if any
        }
    }

    private func markOffline(_ reason: String) {
        self.serverOnline = false
        self.lastError = reason
        self.onStatusChange?(nil, false)
    }

    @discardableResult
    private func postJSON(_ path: String, body: [String: Any]? = nil, method: String = "POST") async throws -> Data {
        guard let url = URL(string: "\(baseURL)\(path)") else {
            throw URLError(.badURL)
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, resp) = try await session.data(for: req)
        if let http = resp as? HTTPURLResponse, http.statusCode >= 400 {
            let txt = String(data: data, encoding: .utf8) ?? "HTTP \(http.statusCode)"
            throw NSError(domain: "AgentHub", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: txt])
        }
        return data
    }

    // MARK: - Actions

    func runSweep() async {
        isRefreshing = true
        defer { isRefreshing = false }
        do {
            try await postJSON("/api/watchdog/run")
            await refreshInbox(silent: true)
            showToast("巡检完成")
        } catch {
            showToast("巡检失败")
        }
    }

    func ackItem(_ id: String, action: String = "ack") async {
        busyItemId = id
        defer { busyItemId = nil }
        do {
            try await postJSON("/api/inbox/ack", body: ["id": id, "action": action])
            await refreshInbox(silent: true)
            showToast(action == "ack" ? "已标记验收" : "已忽略")
        } catch {
            showToast("操作失败")
        }
    }

    func unackItem(_ id: String) async {
        busyItemId = id
        defer { busyItemId = nil }
        do {
            try await postJSON("/api/inbox/unack", body: ["id": id])
            await refreshInbox(silent: true)
            showToast("已恢复到收件箱")
        } catch {
            showToast("恢复失败")
        }
    }

    func ackAllDelivered() async {
        isRefreshing = true
        defer { isRefreshing = false }
        do {
            let data = try await postJSON("/api/inbox/ack-delivered")
            let res = try? JSONDecoder().decode(AckDeliveredResponse.self, from: data)
            await refreshInbox(silent: true)
            showToast("已批量验收 \(res?.acked ?? 0) 条完工会话")
        } catch {
            showToast("批量验收失败")
        }
    }

    func restartRuntime(_ runtimeId: String) async {
        busyItemId = "rt:\(runtimeId)"
        defer { busyItemId = nil }
        do {
            try await postJSON("/api/runtimes/\(runtimeId)/restart")
            await refreshInbox(silent: true)
            showToast("已触发重启 \(runtimeId)")
        } catch {
            showToast("重启 \(runtimeId) 失败")
        }
    }

    func handleHealApproval(_ healId: String, approve: Bool) async {
        busyItemId = healId
        defer { busyItemId = nil }
        do {
            if approve {
                try await postJSON("/api/audit/\(healId)/approve")
                showToast("已批准执行 L2 修复")
            } else {
                try await postJSON("/api/audit/\(healId)/reject", body: ["reason": "在菜单栏拒绝执行"])
                showToast("已拒绝 L2 修复")
            }
            await refreshInbox(silent: true)
        } catch {
            showToast("审批操作失败")
        }
    }

    func updateTaskStatus(_ taskId: String, status: String, itemId: String) async {
        busyItemId = itemId
        defer { busyItemId = nil }
        do {
            try await postJSON(
                "/api/tasks/\(taskId)",
                body: ["status": status, "forceTransition": true],
                method: "PATCH"
            )
            await refreshInbox(silent: true)
            showToast(status == "Done" ? "任务已完成" : "任务已转为进行中")
        } catch {
            fputs("[AgentHubMenuBar] updateTaskStatus(\(taskId)) error: \(error.localizedDescription)\n", stderr)
            showToast("更新任务失败：\(error.localizedDescription)")
        }
    }

    func copyColleagueDraft(_ taskId: String, itemId: String) async {
        busyItemId = itemId
        defer { busyItemId = nil }
        do {
            let data = try await postJSON("/api/tasks/\(taskId)/colleague-draft", body: ["colleagueName": "相关同学"])
            let task = try JSONDecoder().decode(ColleagueDraftTask.self, from: data)
            if let draft = task.colleagueDraft, !draft.isEmpty {
                copyToClipboard(draft, label: "催办草稿（未自动发送）")
            }
        } catch {
            showToast("生成草稿失败")
        }
    }

    func pushDailyDigest() async {
        isRefreshing = true
        defer { isRefreshing = false }
        do {
            let data = try await postJSON("/api/digest/push", body: ["force": true])
            let res = try? JSONDecoder().decode(PushDigestResponse.self, from: data)
            if let report = res?.report {
                self.digest = report
            }
            await refreshInbox(silent: true)
            if res?.ok == true {
                showToast("今日战报已推至飞书 Bot")
            } else {
                showToast(res?.reason ?? "推送未完成")
            }
        } catch {
            showToast("推送战报失败")
        }
    }

    func toggleKillSwitch() async {
        let next = !(snapshot?.killSwitch ?? false)
        do {
            try await postJSON("/api/settings", body: ["killSwitch": next], method: "PATCH")
            await refreshInbox(silent: true)
            showToast(next ? "已开启全局急停" : "已恢复守护与推送")
        } catch {
            showToast("切换急停失败")
        }
    }

    func restartBackendDaemon() {
        let uid = getuid()
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        proc.arguments = ["kickstart", "-k", "gui/\(uid)/\(serverLaunchdLabel)"]
        try? proc.run()
        showToast("正在拉起本地 AgentHub 服务...")
        Task {
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            await refreshInbox(silent: false)
        }
    }

    // MARK: - Native macOS GUI Jumps (runs directly inside Aqua session)

    func copyToClipboard(_ text: String, label: String) {
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(text, forType: .string)
        showToast("已复制\(label)")
    }

    func openDirectory(_ path: String) {
        let resolved = (path as NSString).standardizingPath
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: resolved, isDirectory: &isDir), isDir.boolValue else {
            showToast("目录不存在")
            return
        }
        NSWorkspace.shared.open(URL(fileURLWithPath: resolved))
        showToast("已在 Finder 打开 \(URL(fileURLWithPath: resolved).lastPathComponent)")
    }

    func openInTerminal(_ path: String) {
        let resolved = (path as NSString).standardizingPath
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: resolved, isDirectory: &isDir), isDir.boolValue else {
            showToast("目录不存在")
            return
        }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        proc.arguments = ["-a", "Terminal", resolved]
        do {
            try proc.run()
            showToast("已在 Terminal 打开")
        } catch {
            showToast("无法打开 Terminal")
        }
    }

    func openApp(_ name: String) {
        let allowed = Set(["Orca", "Feishu", "Lark", "Terminal", "Finder"])
        guard allowed.contains(name) else { return }
        let candidates = name == "Feishu" ? ["Feishu", "Lark"] : [name]
        for candidate in candidates {
            let bid = bundleId(for: candidate)
            if !bid.isEmpty,
               let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: bid) {
                NSWorkspace.shared.openApplication(at: appURL, configuration: NSWorkspace.OpenConfiguration())
                showToast("已切换至 \(candidate)")
                return
            }
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
            proc.arguments = ["-a", candidate]
            try? proc.run()
            proc.waitUntilExit()
            if proc.terminationStatus == 0 {
                showToast("已切换至 \(candidate)")
                return
            }
        }
        showToast("未找到应用 \(name)")
    }

    private func bundleId(for app: String) -> String {
        switch app {
        case "Lark": return "com.electron.lark"
        case "Terminal": return "com.apple.Terminal"
        case "Finder": return "com.apple.finder"
        default: return ""
        }
    }

    func openLocalDashboard() {
        if let url = URL(string: baseURL) {
            NSWorkspace.shared.open(url)
        }
    }

    func openCloudDashboard() {
        guard let raw = cloudURL, let url = URL(string: raw) else {
            showToast("未配置云端控制台")
            return
        }
        NSWorkspace.shared.open(url)
    }
}
