import SwiftUI

enum PopoverTab: String, CaseIterable {
    case inbox = "收件箱"
    case digest = "今日战报"
}

private struct PillButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.6 : 1.0)
            .scaleEffect(configuration.isPressed ? 0.96 : 1.0)
            .animation(.easeOut(duration: 0.1), value: configuration.isPressed)
    }
}

struct PopoverView: View {
    @ObservedObject var store: HubStore
    let onClose: () -> Void
    let onQuit: () -> Void

    @State private var tab: PopoverTab = .inbox
    @State private var selectedBucket: InboxBucket? = nil
    @State private var selectedHostId: String? = nil

    private var activeItems: [InboxActionItem] {
        let all = store.snapshot?.items ?? []
        guard let hostFilter = selectedHostId else { return all }
        return all.filter { ($0.hostId ?? "local") == hostFilter }
    }

    private var unackedDeliveredCount: Int {
        activeItems.filter { !$0.acked && $0.bucket == .p2Delivered }.count
    }

    private var groupedBuckets: [(InboxBucket, [InboxActionItem])] {
        InboxBucket.allCases.compactMap { bucket in
            if let filter = selectedBucket, filter != bucket { return nil }
            let list = activeItems.filter { $0.bucket == bucket }
            return list.isEmpty ? nil : (bucket, list)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider().opacity(0.25)

            if !store.serverOnline && store.snapshot == nil {
                offlineView
            } else if tab == .inbox {
                inboxContent
            } else {
                digestContent
            }

            if let toast = store.toastMessage {
                HStack(spacing: 6) {
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundColor(.cyan)
                        .font(.system(size: 11))
                    Text(toast)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundColor(.white)
                        .lineLimit(1)
                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(Color(red: 0.09, green: 0.16, blue: 0.27))
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            Divider().opacity(0.25)
            footerBar
        }
        .frame(width: 430, height: 560)
        .background(Color(red: 0.055, green: 0.075, blue: 0.125))
        .preferredColorScheme(.dark)
        .onChange(of: tab) { _, newTab in
            if newTab == .digest {
                Task { await store.refreshDigest() }
            }
        }
        .onChange(of: store.includeAcked) { _, _ in
            Task { await store.refreshInbox(silent: true) }
        }
    }

    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Circle()
                    .fill(store.serverOnline ? Color.green : Color.orange)
                    .frame(width: 7, height: 7)
                Text("AgentHub_Pro")
                    .font(.system(size: 13, weight: .bold))
                    .foregroundColor(.white)
            }

            Spacer()

            // Compact segmented tab switcher
            HStack(spacing: 2) {
                ForEach(PopoverTab.allCases, id: \.self) { t in
                    Button {
                        tab = t
                    } label: {
                        Text(t.rawValue)
                            .font(.system(size: 11, weight: tab == t ? .semibold : .regular))
                            .foregroundColor(tab == t ? .white : .gray)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(tab == t ? Color.white.opacity(0.14) : Color.clear)
                            .cornerRadius(6)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(2)
            .background(Color.white.opacity(0.06))
            .cornerRadius(7)

            Button {
                Task {
                    await store.runSweep()
                    if tab == .digest { await store.refreshDigest() }
                }
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundColor(.white.opacity(0.8))
                    .frame(width: 24, height: 24)
                    .background(Color.white.opacity(0.07))
                    .cornerRadius(6)
            }
            .buttonStyle(.plain)
            .help("立即巡检并刷新")
            .disabled(store.isRefreshing)

            Button {
                store.openLocalDashboard()
                onClose()
            } label: {
                Image(systemName: "arrow.up.right.square")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundColor(.cyan)
                    .frame(width: 24, height: 24)
                    .background(Color.cyan.opacity(0.12))
                    .cornerRadius(6)
            }
            .buttonStyle(.plain)
            .help("打开本地完整看板 (127.0.0.1:4310)")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(Color.black.opacity(0.25))
    }

    // MARK: - Inbox Tab

    private var inboxContent: some View {
        VStack(spacing: 0) {
            if let snap = store.snapshot {
                let alertCount = snap.kpis.alertsTotal ?? snap.items.filter { !$0.acked && $0.bucket == .p0Alert }.count
                // 4 clickable honest KPI pills
                HStack(spacing: 6) {
                    kpiPill(
                        title: "等拍板",
                        value: snap.kpis.waitingForYou,
                        color: snap.kpis.waitingForYou > 0 ? .orange : .gray,
                        bucket: .p1Waiting
                    )
                    kpiPill(
                        title: "在跑",
                        value: snap.kpis.runningNow,
                        color: snap.kpis.runningNow > 0 ? .cyan : .gray,
                        bucket: .p3Running
                    )
                    kpiPill(
                        title: "今日交付",
                        value: snap.kpis.deliveredToday,
                        color: .green,
                        bucket: .p2Delivered
                    )
                    kpiPill(
                        title: "异常",
                        value: alertCount,
                        color: alertCount > 0 ? .red : .green,
                        bucket: .p0Alert
                    )
                }
                .padding(.horizontal, 12)
                .padding(.top, 9)
                .padding(.bottom, 6)

                // Compact runtime dots strip + bulk controls (single-line, never wraps pills)
                HStack(spacing: 6) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 4) {
                            ForEach(snap.runtimes) { rt in
                                HStack(spacing: 2.5) {
                                    Circle()
                                        .fill(runtimeColor(rt))
                                        .frame(width: 5, height: 5)
                                    Text(rt.shortName)
                                        .font(.system(size: 9.5, weight: .medium))
                                        .foregroundColor(.white.opacity(0.78))
                                        .lineLimit(1)
                                    if rt.runningSessions > 0 {
                                        Text("\(rt.runningSessions)")
                                            .font(.system(size: 9, weight: .bold, design: .monospaced))
                                            .foregroundColor(.cyan)
                                            .lineLimit(1)
                                    }
                                }
                                .fixedSize(horizontal: true, vertical: false)
                                .padding(.horizontal, 4.5)
                                .padding(.vertical, 2.5)
                                .background(Color.white.opacity(0.055))
                                .cornerRadius(4)
                                .help(rt.summary)
                            }
                        }
                    }
                    if selectedBucket != nil {
                        Button("全部") {
                            selectedBucket = nil
                        }
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundColor(.cyan)
                        .lineLimit(1)
                        .fixedSize()
                        .buttonStyle(.plain)
                    }
                    if unackedDeliveredCount > 1 {
                        Button("全验收") {
                            Task { await store.ackAllDelivered() }
                        }
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundColor(.green)
                        .lineLimit(1)
                        .fixedSize()
                        .padding(.horizontal, 5.5)
                        .padding(.vertical, 2.5)
                        .background(Color.green.opacity(0.14))
                        .cornerRadius(4)
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.bottom, (snap.hosts?.count ?? 0) > 1 ? 4 : 7)

                // Compact multi-host filter strip (shown when remote hosts are enabled)
                if let hosts = snap.hosts, hosts.count > 1 {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 5) {
                            hostPillButton(id: nil, label: "全部", status: "online", running: 0, gpu: nil, isLocal: true)
                            ForEach(hosts) { h in
                                hostPillButton(
                                    id: h.id,
                                    label: h.isLocal ? "Mac" : h.label,
                                    status: h.status,
                                    running: h.runningSessions,
                                    gpu: h.gpuSummary,
                                    isLocal: h.isLocal
                                )
                            }
                        }
                        .padding(.horizontal, 12)
                    }
                    .padding(.bottom, 6)
                }

                Divider().opacity(0.18)

                // Scrollable card stream (VStack avoids LazyVStack recycling glitches during 8s refresh)
                ScrollView {
                    VStack(alignment: .leading, spacing: 10) {
                        if groupedBuckets.isEmpty {
                            inboxZeroBanner
                        } else {
                            let noUrgent = !store.includeAcked && selectedBucket == nil
                                && activeItems.filter { $0.bucket != .p3Running }.isEmpty
                            if noUrgent {
                                inboxZeroBanner
                            }

                            ForEach(groupedBuckets, id: \.0) { bucket, items in
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack(spacing: 5) {
                                        Circle()
                                            .fill(bucketColor(bucket))
                                            .frame(width: 6, height: 6)
                                        Text(bucket.label)
                                            .font(.system(size: 11, weight: .semibold))
                                            .foregroundColor(.white.opacity(0.85))
                                        Text("\(items.count)")
                                            .font(.system(size: 10, design: .monospaced))
                                            .foregroundColor(.gray)
                                    }
                                    .padding(.horizontal, 2)

                                    ForEach(items) { item in
                                        inboxCard(item)
                                    }
                                }
                            }
                        }

                        if snap.ackedCount > 0 {
                            Button {
                                store.includeAcked.toggle()
                            } label: {
                                HStack {
                                    Spacer()
                                    Text(store.includeAcked ? "隐藏已处理条目" : "显示已处理 (\(snap.ackedCount))")
                                        .font(.system(size: 10.5))
                                        .foregroundColor(.gray)
                                    Spacer()
                                }
                                .padding(.vertical, 6)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(12)
                }
            } else {
                Spacer()
                ProgressView("加载中...")
                    .font(.caption)
                Spacer()
            }
        }
    }

    private func hostPillButton(
        id: String?,
        label: String,
        status: String,
        running: Int,
        gpu: String?,
        isLocal: Bool
    ) -> some View {
        let active = selectedHostId == id
        let dotColor: Color = status == "offline"
            ? .red
            : status == "degraded"
                ? .orange
                : running > 0
                    ? .cyan
                    : status == "online"
                        ? .green
                        : .gray
        return Button {
            selectedHostId = (id != nil && active) ? nil : id
        } label: {
            HStack(spacing: 3.5) {
                if id != nil {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 5, height: 5)
                }
                Text(label)
                    .font(.system(size: 9.5, weight: .semibold, design: isLocal ? .default : .monospaced))
                    .foregroundColor(active ? .white : .white.opacity(0.75))
                    .lineLimit(1)
                if running > 0 {
                    Text("\(running)")
                        .font(.system(size: 9, weight: .bold, design: .monospaced))
                        .foregroundColor(.cyan)
                        .lineLimit(1)
                }
                if let g = gpu {
                    Text(g)
                        .font(.system(size: 8.5, weight: .medium, design: .monospaced))
                        .foregroundColor(.green)
                        .lineLimit(1)
                }
            }
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 6)
            .padding(.vertical, 2.5)
            .background(active ? Color.purple.opacity(0.26) : Color.white.opacity(0.05))
            .overlay(
                RoundedRectangle(cornerRadius: 4.5)
                    .stroke(active ? Color.purple.opacity(0.65) : Color.white.opacity(0.08), lineWidth: 1)
                    .allowsHitTesting(false)
            )
            .cornerRadius(4.5)
            .contentShape(RoundedRectangle(cornerRadius: 4.5))
        }
        .buttonStyle(PillButtonStyle())
    }

    private func kpiPill(title: String, value: Int, color: Color, bucket: InboxBucket) -> some View {
        let active = selectedBucket == bucket
        return Button {
            selectedBucket = active ? nil : bucket
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 10))
                    .foregroundColor(.white.opacity(0.58))
                Text("\(value)")
                    .font(.system(size: 16, weight: .bold, design: .monospaced))
                    .foregroundColor(color == .gray ? .white : color)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 9)
            .padding(.vertical, 6)
            .background(active ? color.opacity(0.18) : Color.white.opacity(0.055))
            .overlay(
                RoundedRectangle(cornerRadius: 8)
                    .stroke(active ? color.opacity(0.65) : Color.white.opacity(0.08), lineWidth: 1)
                    .allowsHitTesting(false)
            )
            .cornerRadius(8)
            .contentShape(RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
    }

    private var inboxZeroBanner: some View {
        HStack(spacing: 10) {
            Image(systemName: "sparkles")
                .font(.system(size: 16))
                .foregroundColor(.green)
            VStack(alignment: .leading, spacing: 2) {
                Text("Inbox Zero · 一切平稳")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundColor(.white)
                Text("无需拍板或验收，有新进展时飞书机器人会主动推送。")
                    .font(.system(size: 10.5))
                    .foregroundColor(.white.opacity(0.6))
            }
            Spacer()
        }
        .padding(12)
        .background(Color.green.opacity(0.09))
        .overlay(
            RoundedRectangle(cornerRadius: 9)
                .stroke(Color.green.opacity(0.28), lineWidth: 1)
                .allowsHitTesting(false)
        )
        .cornerRadius(9)
    }

    private func inboxCard(_ item: InboxActionItem) -> some View {
        let accent = bucketColor(item.bucket)
        let isBusy = store.busyItemId == item.id || store.busyItemId == item.healActionId

        return VStack(alignment: .leading, spacing: 5) {
            // Top title row
            HStack(alignment: .center, spacing: 5) {
                Text(item.runtimeLabel)
                    .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
                    .foregroundColor(.white.opacity(0.85))
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1.5)
                    .background(Color.white.opacity(0.11))
                    .cornerRadius(4)

                if item.isRemote {
                    Text(item.hostLabel ?? item.hostId ?? "remote")
                        .font(.system(size: 9, weight: .semibold, design: .monospaced))
                        .foregroundColor(Color.purple.opacity(0.95))
                        .padding(.horizontal, 4.5)
                        .padding(.vertical, 1.5)
                        .background(Color.purple.opacity(0.18))
                        .cornerRadius(4)
                        .lineLimit(1)
                }

                Text(item.title)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundColor(.white)
                    .lineLimit(1)

                Spacer(minLength: 4)

                Text(Formatters.relativeTime(item.timestamp))
                    .font(.system(size: 10))
                    .foregroundColor(.white.opacity(0.45))
            }

            // Summary line
            if !item.summary.isEmpty {
                Text(item.summary)
                    .font(.system(size: 11))
                    .foregroundColor(.white.opacity(0.72))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }

            // Meta + inline action row
            HStack(spacing: 5) {
                if let repo = item.repoName {
                    Text(repo)
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundColor(.white.opacity(0.48))
                        .lineLimit(1)
                }
                if let git = item.gitChangeSummary {
                    Text(git)
                        .font(.system(size: 9.5))
                        .foregroundColor(Color.indigo.opacity(0.95))
                        .lineLimit(1)
                } else if item.tokensUsed > 0 {
                    Text("\(Formatters.compactTokens(item.tokensUsed)) tok")
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundColor(.white.opacity(0.42))
                }

                Spacer(minLength: 4)

                if item.acked {
                    miniButton("恢复", icon: "arrow.uturn.backward", tint: .gray, disabled: isBusy) {
                        Task { await store.unackItem(item.id) }
                    }
                } else {
                    if item.kind == "daemon_down" && !item.isRemote && (item.runtime == "botmux" || item.runtime == "cc-connect") {
                        miniButton("重启", icon: "arrow.clockwise", tint: .red, filled: true, disabled: isBusy) {
                            Task { await store.restartRuntime(item.runtime) }
                        }
                    }

                    if item.kind == "l2_approval", let healId = item.healActionId {
                        miniButton("批准", icon: "checkmark", tint: .green, filled: true, disabled: isBusy) {
                            Task { await store.handleHealApproval(healId, approve: true) }
                        }
                        miniButton("拒绝", icon: "xmark", tint: .gray, disabled: isBusy) {
                            Task { await store.handleHealApproval(healId, approve: false) }
                        }
                    }

                    if item.kind == "task_human", let taskId = item.taskId {
                        miniButton("完成", icon: "checkmark", tint: .green, filled: true, disabled: isBusy) {
                            Task { await store.updateTaskStatus(taskId, status: "Done", itemId: item.id) }
                        }
                        miniButton("草稿", icon: "doc.on.doc", tint: .gray, disabled: isBusy) {
                            Task { await store.copyColleagueDraft(taskId, itemId: item.id) }
                        }
                    }

                    if !item.isRemote, let ws = item.workspacePath, !ws.isEmpty {
                        if item.bucket == .p2Delivered {
                            miniButton("目录", icon: "folder", tint: .gray) {
                                store.openDirectory(ws)
                            }
                        } else {
                            miniButton("终端", icon: "terminal", tint: .cyan) {
                                store.openInTerminal(ws)
                            }
                        }
                    } else if let app = item.openApp, app == "Feishu" || app == "Orca" {
                        miniButton(app == "Feishu" ? "飞书" : "Orca", icon: "arrow.up.forward.app", tint: .cyan) {
                            store.openApp(app)
                        }
                    }

                    if let cmd = item.resumeCommand, !cmd.isEmpty {
                        miniButton("续聊", icon: "doc.on.doc", tint: .gray) {
                            store.copyToClipboard(cmd, label: "续聊命令")
                        }
                    }

                    if item.bucket == .p2Delivered {
                        miniButton("验收", icon: "checkmark", tint: .green, filled: true, disabled: isBusy) {
                            Task { await store.ackItem(item.id, action: "ack") }
                        }
                    } else if item.bucket == .p0Alert || (item.bucket == .p1Waiting && item.kind != "l2_approval") {
                        Button {
                            Task { await store.ackItem(item.id, action: "dismiss") }
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 9.5, weight: .semibold))
                                .foregroundColor(.white.opacity(0.45))
                                .frame(width: 20, height: 20)
                                .background(Color.white.opacity(0.06))
                                .cornerRadius(5)
                                .contentShape(RoundedRectangle(cornerRadius: 5))
                        }
                        .buttonStyle(PillButtonStyle())
                        .help("暂时忽略")
                        .disabled(isBusy)
                    }
                }
            }
            .padding(.top, 1)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(
            ZStack(alignment: .leading) {
                Color.white.opacity(item.acked ? 0.025 : 0.055)
                Rectangle()
                    .fill(accent)
                    .frame(width: 2.5)
            }
            .clipShape(RoundedRectangle(cornerRadius: 8))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .stroke(Color.white.opacity(0.07), lineWidth: 0.75)
                .allowsHitTesting(false)
        )
        .opacity(item.acked ? 0.55 : 1.0)
    }

    private func miniButton(
        _ title: String,
        icon: String,
        tint: Color,
        filled: Bool = false,
        disabled: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 2.5) {
                Image(systemName: icon)
                    .font(.system(size: 9, weight: .semibold))
                Text(title)
                    .font(.system(size: 10, weight: .medium))
            }
            .foregroundColor(filled ? .white : (tint == .gray ? .white.opacity(0.8) : tint))
            .padding(.horizontal, 6.5)
            .padding(.vertical, 3)
            .background(filled ? tint.opacity(0.75) : Color.white.opacity(0.08))
            .cornerRadius(5)
            .contentShape(RoundedRectangle(cornerRadius: 5))
        }
        .buttonStyle(PillButtonStyle())
        .opacity(disabled ? 0.5 : 1.0)
        .disabled(disabled)
    }

    // MARK: - Digest Tab

    private var digestContent: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                if let d = store.digest {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text("今日战报 (\(d.date))")
                                .font(.system(size: 12.5, weight: .bold))
                                .foregroundColor(.white)
                            Spacer()
                            if d.pushedAt != nil {
                                Text("已推送")
                                    .font(.system(size: 9.5, weight: .medium))
                                    .foregroundColor(.green)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Color.green.opacity(0.15))
                                    .cornerRadius(4)
                            }
                        }
                        Text(d.headline)
                            .font(.system(size: 11))
                            .foregroundColor(.white.opacity(0.82))
                            .fixedSize(horizontal: false, vertical: true)

                        HStack(spacing: 6) {
                            miniButton("推到飞书", icon: "paperplane.fill", tint: .indigo, filled: true, disabled: store.isRefreshing) {
                                Task { await store.pushDailyDigest() }
                            }
                            miniButton("复制 Markdown", icon: "doc.on.doc", tint: .gray) {
                                store.copyToClipboard(d.markdownBody, label: "战报 Markdown")
                            }
                        }
                        .padding(.top, 2)
                    }
                    .padding(11)
                    .background(Color.indigo.opacity(0.14))
                    .overlay(
                        RoundedRectangle(cornerRadius: 9)
                            .stroke(Color.indigo.opacity(0.35), lineWidth: 1)
                            .allowsHitTesting(false)
                    )
                    .cornerRadius(9)

                    // Compact 4-stat grid
                    HStack(spacing: 6) {
                        digestStat("会话", "\(d.metrics.activeSessionsToday)/\(d.metrics.completedSessionsToday)")
                        digestStat("Git 提交", "\(d.metrics.commitsToday)")
                        digestStat("Token", Formatters.compactTokens(d.metrics.todayTokens))
                        digestStat("缓存", String(format: "%.0f%%", d.metrics.cacheHitRate30d))
                    }

                    // Git Repos
                    if !d.repoActivity.isEmpty {
                        sectionHeader("代码产出 (\(d.repoActivity.count) 仓库)")
                        ForEach(d.repoActivity.prefix(6)) { repo in
                            VStack(alignment: .leading, spacing: 4) {
                                HStack {
                                    Text(repo.repoName)
                                        .font(.system(size: 11.5, weight: .semibold))
                                        .foregroundColor(.white)
                                    Text(repo.branch)
                                        .font(.system(size: 9.5, design: .monospaced))
                                        .foregroundColor(.gray)
                                    if repo.commitsToday > 0 {
                                        Text("\(repo.commitsToday) 提交")
                                            .font(.system(size: 10))
                                            .foregroundColor(.green)
                                    }
                                    if repo.dirtyFiles > 0 {
                                        Text("\(repo.dirtyFiles) 未提交")
                                            .font(.system(size: 10))
                                            .foregroundColor(.orange)
                                    }
                                    Spacer()
                                    Button {
                                        store.openDirectory(repo.repoPath)
                                    } label: {
                                        Image(systemName: "folder")
                                            .font(.system(size: 10.5))
                                            .foregroundColor(.white.opacity(0.6))
                                    }
                                    .buttonStyle(.plain)
                                }
                                ForEach(repo.latestCommits.prefix(3)) { c in
                                    HStack(spacing: 5) {
                                        Text(c.hash)
                                            .font(.system(size: 10, design: .monospaced))
                                            .foregroundColor(.indigo)
                                        Text(c.subject)
                                            .font(.system(size: 10.5))
                                            .foregroundColor(.white.opacity(0.75))
                                            .lineLimit(1)
                                    }
                                }
                            }
                            .padding(9)
                            .background(Color.white.opacity(0.05))
                            .cornerRadius(8)
                        }
                    }

                    // Highlights
                    if !d.highlights.isEmpty {
                        sectionHeader("重点会话结论")
                        ForEach(d.highlights.prefix(5)) { h in
                            VStack(alignment: .leading, spacing: 2) {
                                HStack {
                                    Text("[\(h.runtime.uppercased())] \(h.title)")
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundColor(.white)
                                        .lineLimit(1)
                                    Spacer()
                                    Text(Formatters.relativeTime(h.lastActivityAt))
                                        .font(.system(size: 9.5))
                                        .foregroundColor(.gray)
                                }
                                Text(h.conclusion)
                                    .font(.system(size: 10.5))
                                    .foregroundColor(.white.opacity(0.68))
                                    .lineLimit(2)
                            }
                            .padding(8)
                            .background(Color.white.opacity(0.045))
                            .cornerRadius(7)
                        }
                    }
                } else {
                    HStack {
                        Spacer()
                        ProgressView("正在汇总今日产出...")
                            .font(.caption)
                        Spacer()
                    }
                    .padding(.top, 80)
                }
            }
            .padding(12)
        }
    }

    private func digestStat(_ label: String, _ value: String) -> some View {
        VStack(spacing: 2) {
            Text(value)
                .font(.system(size: 13, weight: .bold, design: .monospaced))
                .foregroundColor(.white)
            Text(label)
                .font(.system(size: 9.5))
                .foregroundColor(.gray)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 6)
        .background(Color.white.opacity(0.05))
        .cornerRadius(7)
    }

    private func sectionHeader(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 11, weight: .semibold))
            .foregroundColor(.white.opacity(0.75))
            .padding(.top, 2)
    }

    // MARK: - Offline view

    private var offlineView: some View {
        VStack(spacing: 12) {
            Spacer()
            Image(systemName: "bolt.slash.circle")
                .font(.system(size: 32))
                .foregroundColor(.orange)
            Text("本地 AgentHub_Pro 服务未连接")
                .font(.system(size: 13, weight: .semibold))
                .foregroundColor(.white)
            Text("无法访问 http://127.0.0.1:4310")
                .font(.system(size: 11, design: .monospaced))
                .foregroundColor(.gray)
            HStack(spacing: 8) {
                Button("拉起本地服务") {
                    store.restartBackendDaemon()
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                Button("重试") {
                    Task { await store.refreshInbox(silent: false) }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            Spacer()
        }
        .padding()
    }

    // MARK: - Footer

    private var footerBar: some View {
        HStack(spacing: 8) {
            let ks = store.snapshot?.killSwitch ?? false
            Button {
                Task { await store.toggleKillSwitch() }
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: ks ? "exclamationmark.shield.fill" : "checkmark.shield")
                        .font(.system(size: 10.5))
                    Text(ks ? "急停中" : "守护正常")
                        .font(.system(size: 10.5, weight: .medium))
                }
                .foregroundColor(ks ? .red : .green)
                .padding(.horizontal, 7)
                .padding(.vertical, 3.5)
                .background((ks ? Color.red : Color.green).opacity(0.12))
                .cornerRadius(5)
            }
            .buttonStyle(.plain)

            if store.cloudURL != nil {
                Button {
                    store.openCloudDashboard()
                    onClose()
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "cloud")
                            .font(.system(size: 10))
                        Text("云端控制台")
                            .font(.system(size: 10.5))
                    }
                    .foregroundColor(.white.opacity(0.65))
                }
                .buttonStyle(.plain)
            }

            Spacer()

            if let snap = store.snapshot {
                Text("7d 自愈 \(snap.kpis.realHeals7d)")
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundColor(.white.opacity(0.4))
            }

            Button("退出") {
                onQuit()
            }
            .font(.system(size: 10.5))
            .foregroundColor(.white.opacity(0.5))
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color.black.opacity(0.28))
    }

    // MARK: - Colors

    private func bucketColor(_ bucket: InboxBucket) -> Color {
        switch bucket {
        case .p0Alert: return .red
        case .p1Waiting: return .orange
        case .p2Delivered: return .green
        case .p3Running: return .cyan
        }
    }

    private func runtimeColor(_ rt: InboxRuntimePill) -> Color {
        if rt.health == "down" { return .red }
        if rt.health == "degraded" { return .orange }
        if rt.runningSessions > 0 { return .cyan }
        return .green
    }
}
