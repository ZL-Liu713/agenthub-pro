import Foundation

enum InboxBucket: String, Codable, CaseIterable {
    case p0Alert = "p0_alert"
    case p1Waiting = "p1_waiting"
    case p2Delivered = "p2_delivered"
    case p3Running = "p3_running"

    var label: String {
        switch self {
        case .p0Alert: return "异常与停滞"
        case .p1Waiting: return "等你拍板"
        case .p2Delivered: return "刚完工待验收"
        case .p3Running: return "正在后台执行"
        }
    }

    var shortLabel: String {
        switch self {
        case .p0Alert: return "异常"
        case .p1Waiting: return "等拍板"
        case .p2Delivered: return "刚完工"
        case .p3Running: return "在跑"
        }
    }
}

struct InboxKpis: Codable {
    let waitingForYou: Int
    let runningNow: Int
    let deliveredToday: Int
    let commitsToday: Int
    let servicesDown: Int
    let alertsTotal: Int?
    let realHeals7d: Int
    let todayTokens: Int
    let cacheHitRate30d: Double
}

struct InboxRuntimePill: Codable, Identifiable {
    let id: String
    let name: String
    let health: String
    let runningSessions: Int
    let recentErrors1h: Int
    let summary: String

    var shortName: String {
        switch id {
        case "agy": return "AGY"
        case "codex": return "Codex"
        case "claude": return "Claude"
        case "orca": return "Orca"
        case "botmux": return "Botmux"
        case "cc-connect": return "cc"
        default: return id
        }
    }
}

struct InboxActionItem: Codable, Identifiable {
    let id: String
    let bucket: InboxBucket
    let kind: String
    let priority: String
    let runtime: String
    let hostId: String?
    let hostLabel: String?
    let title: String
    let summary: String
    let workspacePath: String?
    let repoName: String?
    let gitBranch: String?
    let gitChangeSummary: String?
    let model: String?
    let tokensUsed: Int
    let timestamp: String
    let durationSec: Int?
    let sessionId: String?
    let taskId: String?
    let healActionId: String?
    let runId: String?
    let resumeCommand: String?
    let openApp: String?
    let acked: Bool

    var isRemote: Bool {
        guard let h = hostId else { return false }
        return !h.isEmpty && h != "local"
    }

    var runtimeLabel: String {
        switch runtime {
        case "agy": return "AGY"
        case "codex": return "Codex"
        case "claude": return "Claude"
        case "orca": return "Orca"
        case "botmux": return "Botmux"
        case "cc-connect": return "cc"
        case "system": return "系统"
        default: return runtime.uppercased()
        }
    }
}

struct InboxHostPill: Codable, Identifiable {
    let id: String
    let label: String
    let isLocal: Bool
    let status: String
    let channelUsed: String?
    let runningSessions: Int
    let waitingSessions: Int
    let gpuSummary: String?
    let maxGpuUtil: Int?
    let memUsagePercent: Double?
    let load1m: Double?
    let lastCheckedAt: String?
}

struct ActionInboxSnapshot: Codable {
    let generatedAt: String
    let kpis: InboxKpis
    let runtimes: [InboxRuntimePill]
    let hosts: [InboxHostPill]?
    let items: [InboxActionItem]
    let ackedCount: Int
    let lastWatchdogRunAt: String?
    let lastDigestPushedDate: String?
    let lastDigestPushedAt: String?
    let killSwitch: Bool
}

struct DigestCommit: Codable, Identifiable {
    let hash: String
    let subject: String
    let time: String
    var id: String { hash }
}

struct DigestRepo: Codable, Identifiable {
    let repoName: String
    let repoPath: String
    let branch: String
    let commitsToday: Int
    let latestCommits: [DigestCommit]
    let dirtyFiles: Int
    var id: String { repoPath }
}

struct DigestHighlight: Codable, Identifiable {
    let id: String
    let runtime: String
    let title: String
    let status: String
    let conclusion: String
    let tokensUsed: Int
    let lastActivityAt: String
}

struct DigestUnresolved: Codable, Identifiable {
    let kind: String
    let title: String
    let reason: String
    let runtime: String
    var id: String { "\(kind)-\(title)" }
}

struct DigestTopSession: Codable, Identifiable {
    let id: String
    let runtime: String
    let title: String
    let tokens: Int
    let model: String
}

struct DigestMetrics: Codable {
    let activeSessionsToday: Int
    let completedSessionsToday: Int
    let commitsToday: Int
    let reposTouched: Int
    let tasksDoneToday: Int
    let pendingHumanCount: Int
    let servicesDownCount: Int
    let realHealsToday: Int
    let todayTokens: Int
    let todayEstimatedCostUsd: Double
    let cacheHitRate30d: Double
}

struct DailyDigestReport: Codable {
    let date: String
    let generatedAt: String
    let pushedAt: String?
    let headline: String
    let metrics: DigestMetrics
    let repoActivity: [DigestRepo]
    let highlights: [DigestHighlight]
    let unresolved: [DigestUnresolved]
    let topTokenSessions: [DigestTopSession]
    let markdownBody: String
}

struct PushDigestResponse: Codable {
    let ok: Bool
    let skipped: Bool?
    let reason: String?
    let report: DailyDigestReport?
}

struct AckDeliveredResponse: Codable {
    let acked: Int
}

struct ColleagueDraftTask: Codable {
    let colleagueDraft: String?
}

enum Formatters {
    private static let isoWithFrac: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoPlain: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    static func parseISO(_ raw: String) -> Date? {
        isoWithFrac.date(from: raw) ?? isoPlain.date(from: raw)
    }

    static func relativeTime(_ raw: String?) -> String {
        guard let raw, let dt = parseISO(raw) else { return "" }
        let sec = max(0, Int(Date().timeIntervalSince(dt)))
        if sec < 60 { return "刚刚" }
        if sec < 3600 { return "\(sec / 60)m 前" }
        if sec < 86400 { return "\(sec / 3600)h 前" }
        return "\(sec / 86400)d 前"
    }

    static func compactTokens(_ n: Int) -> String {
        if n <= 0 { return "0" }
        if n >= 1_000_000_000 { return String(format: "%.2fB", Double(n) / 1_000_000_000) }
        if n >= 1_000_000 { return String(format: "%.1fM", Double(n) / 1_000_000) }
        if n >= 1_000 { return String(format: "%.0fK", Double(n) / 1_000) }
        return "\(n)"
    }
}
