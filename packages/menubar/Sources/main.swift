import AppKit
import SwiftUI

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var popover: NSPopover!
    private var contextMenu: NSMenu!
    private var eventMonitor: Any?
    private let store = HubStore(
        port: Int(ProcessInfo.processInfo.environment["AGENTHUB_PORT"] ?? "4310") ?? 4310
    )

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Single-instance guard so duplicate menu bar icons never appear
        if let bundleId = Bundle.main.bundleIdentifier {
            let others = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
                .filter { $0 != NSRunningApplication.current }
            if !others.isEmpty {
                NSApp.terminate(nil)
                return
            }
        }

        NSApp.setActivationPolicy(.accessory)

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem.button {
            button.target = self
            button.action = #selector(handleStatusClick(_:))
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
            button.imagePosition = .imageLeading
            renderStatusButton(snapshot: nil, online: false)
        }

        popover = NSPopover()
        popover.contentSize = NSSize(width: 430, height: 560)
        popover.behavior = .transient
        popover.animates = true
        popover.contentViewController = NSHostingController(
            rootView: PopoverView(
                store: store,
                onClose: { [weak self] in self?.closePopover() },
                onQuit: { NSApp.terminate(nil) }
            )
        )

        contextMenu = buildContextMenu()

        store.onStatusChange = { [weak self] snap, online in
            self?.renderStatusButton(snapshot: snap, online: online)
        }
        store.start()
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopOutsideClickMonitor()
        store.stop()
    }

    private func buildContextMenu() -> NSMenu {
        let menu = NSMenu()
        menu.addItem(withTitle: "立即巡检并刷新", action: #selector(menuRefresh), keyEquivalent: "r")
        menu.addItem(withTitle: "推送今日战报到飞书 Bot", action: #selector(menuPushDigest), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "打开本地看板 (127.0.0.1:4310)", action: #selector(menuOpenLocal), keyEquivalent: "")
        if store.cloudURL != nil {
            menu.addItem(withTitle: "打开云端控制台", action: #selector(menuOpenCloud), keyEquivalent: "")
        }
        menu.addItem(.separator())
        menu.addItem(withTitle: "切换全局急停开关", action: #selector(menuToggleKillSwitch), keyEquivalent: "")
        menu.addItem(withTitle: "重启本地 AgentHub 服务", action: #selector(menuRestartDaemon), keyEquivalent: "")
        menu.addItem(.separator())
        menu.addItem(withTitle: "退出菜单栏图标", action: #selector(menuQuit), keyEquivalent: "q")
        for item in menu.items {
            item.target = self
        }
        return menu
    }

    private func renderStatusButton(snapshot: ActionInboxSnapshot?, online: Bool) {
        guard let button = statusItem.button else { return }

        let symbolConfig = NSImage.SymbolConfiguration(pointSize: 13, weight: .medium)
        let titleAttr = NSMutableAttributedString()
        let monoFont = NSFont.monospacedDigitSystemFont(ofSize: 11.5, weight: .semibold)

        guard online, let snap = snapshot else {
            if let img = NSImage(systemSymbolName: "bolt.slash.circle", accessibilityDescription: "AgentHub 离线")?
                .withSymbolConfiguration(symbolConfig) {
                img.isTemplate = true
                button.image = img
            }
            titleAttr.append(NSAttributedString(string: " 离线", attributes: [.font: monoFont]))
            button.attributedTitle = titleAttr
            button.toolTip = "AgentHub_Pro 离线（点击重连或拉起服务）"
            return
        }

        let alerts = snap.items.filter { !$0.acked && $0.bucket == .p0Alert }.count
        let waiting = snap.items.filter { !$0.acked && $0.bucket == .p1Waiting }.count
        let delivered = snap.items.filter { !$0.acked && $0.bucket == .p2Delivered }.count
        let running = snap.kpis.runningNow

        let symbolName: String
        if snap.killSwitch {
            symbolName = "exclamationmark.shield"
        } else if alerts > 0 {
            symbolName = "exclamationmark.triangle.fill"
        } else if running > 0 {
            symbolName = "bolt.circle.fill"
        } else if waiting > 0 {
            symbolName = "hand.raised.circle.fill"
        } else {
            symbolName = "checkmark.circle"
        }

        if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: "AgentHub_Pro")?
            .withSymbolConfiguration(symbolConfig) {
            img.isTemplate = true
            button.image = img
        }

        var parts: [String] = []
        if snap.killSwitch {
            parts.append("急停")
        } else {
            if alerts > 0 { parts.append("!\(alerts)") }
            if running > 0 { parts.append("⚡\(running)") }
            if waiting > 0 { parts.append("✋\(waiting)") }
            if parts.isEmpty && delivered > 0 { parts.append("✓\(delivered)") }
        }

        let text = parts.isEmpty ? "" : " " + parts.joined(separator: " ")
        titleAttr.append(NSAttributedString(string: text, attributes: [.font: monoFont]))
        button.attributedTitle = titleAttr
        button.toolTip = "AgentHub_Pro | 在跑 \(running) | 等拍板 \(waiting) | 待验收 \(delivered) | 异常 \(alerts)（左键展开，右键菜单）"
    }

    @objc private func handleStatusClick(_ sender: NSStatusBarButton) {
        guard let event = NSApp.currentEvent else {
            togglePopover()
            return
        }
        if event.type == .rightMouseUp || event.modifierFlags.contains(.control) {
            closePopover()
            statusItem.menu = contextMenu
            statusItem.button?.performClick(nil)
            statusItem.menu = nil
        } else {
            togglePopover()
        }
    }

    private func togglePopover() {
        if popover.isShown {
            closePopover()
        } else if let button = statusItem.button {
            Task { await store.refreshInbox(silent: true, fresh: true) }
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
            popover.contentViewController?.view.window?.makeKey()
            NSApp.activate(ignoringOtherApps: true)
            startOutsideClickMonitor()
        }
    }

    private func closePopover() {
        popover.performClose(nil)
        stopOutsideClickMonitor()
    }

    private func startOutsideClickMonitor() {
        stopOutsideClickMonitor()
        eventMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            Task { @MainActor in
                self?.closePopover()
            }
        }
    }

    private func stopOutsideClickMonitor() {
        if let monitor = eventMonitor {
            NSEvent.removeMonitor(monitor)
            eventMonitor = nil
        }
    }

    @objc private func menuRefresh() { Task { await store.runSweep() } }
    @objc private func menuPushDigest() { Task { await store.pushDailyDigest() } }
    @objc private func menuOpenLocal() { store.openLocalDashboard() }
    @objc private func menuOpenCloud() { store.openCloudDashboard() }
    @objc private func menuToggleKillSwitch() { Task { await store.toggleKillSwitch() } }
    @objc private func menuRestartDaemon() { store.restartBackendDaemon() }
    @objc private func menuQuit() { NSApp.terminate(nil) }
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.run()
}
