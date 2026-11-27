import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO
import LocalAuthentication
import Vision

func emitJSON(_ value: Any) {
    if let data = try? JSONSerialization.data(withJSONObject: value, options: []),
       let text = String(data: data, encoding: .utf8) {
        print(text)
    } else {
        print("{}")
    }
}

func activeDisplayRects() -> [(id: CGDirectDisplayID, isMain: Bool, bounds: CGRect)] {
    var count: UInt32 = 0
    CGGetActiveDisplayList(0, nil, &count)
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    CGGetActiveDisplayList(count, &ids, &count)
    return ids.map { ($0, CGDisplayIsMain($0) != 0, CGDisplayBounds($0)) }
}

func softwareCursorOnScreenCount() -> Int {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else {
        return 0
    }
    var count = 0
    for w in list {
        let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
        guard owner.contains("ChatGPT Computer Use")
            || owner.contains("Codex Computer Use")
            || owner.contains("SkyComputerUse") else { continue }
        let name = (w[kCGWindowName as String] as? String) ?? ""
        if name == "Software Cursor" {
            count += 1
            continue
        }
        // Fallback when caller lacks Screen Recording (kCGWindowName may be empty):
        // Sky's Software Cursor overlay is a layer-0 126x126 on-screen window.
        let layer = (w[kCGWindowLayer as String] as? Int) ?? -1
        let bounds = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
        let width = (bounds["Width"] as? Double) ?? Double((bounds["Width"] as? Int) ?? 0)
        let height = (bounds["Height"] as? Double) ?? Double((bounds["Height"] as? Int) ?? 0)
        if name.isEmpty && layer == 0 && abs(width - 126.0) <= 4.0 && abs(height - 126.0) <= 4.0 {
            count += 1
        }
    }
    return count
}

func parseStopUsingLabel(_ title: String) -> String? {
    let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return nil }
    if let range = trimmed.range(of: #"^Stop\s+Using\s+"#, options: [.regularExpression, .caseInsensitive]) {
        let label = String(trimmed[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        return label.isEmpty ? nil : label
    }
    if let range = trimmed.range(of: #"^停止使用\s*"#, options: [.regularExpression]) {
        let label = String(trimmed[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
        return label.isEmpty ? nil : label
    }
    return nil
}

struct StopMenuEntry {
    let title: String
    let appLabel: String
    let element: AXUIElement
}

struct MenuSnapshot {
    let axTrusted: Bool
    let chatGptRunning: Bool
    let menuAccessible: Bool
    let entries: [StopMenuEntry]
}

func isComputerUseMenuTitle(_ title: String) -> Bool {
    if title.range(of: #"Computer\s*Use"#, options: [.regularExpression, .caseInsensitive]) != nil {
        return true
    }
    return title.contains("使用电脑") || title.contains("电脑控制")
}

func inspectSkyMenu() -> MenuSnapshot {
    let axTrusted = AXIsProcessTrusted()
    let openAiApps = NSWorkspace.shared.runningApplications.filter {
        let bid = $0.bundleIdentifier ?? ""
        return bid == "com.openai.codex" || bid == "com.openai.chat"
    }
    let chatGptRunning = !openAiApps.isEmpty
    if !axTrusted || !chatGptRunning {
        return MenuSnapshot(axTrusted: axTrusted, chatGptRunning: chatGptRunning, menuAccessible: false, entries: [])
    }

    var menuAccessible = false
    var entries: [StopMenuEntry] = []

    for running in openAiApps {
        let appEl = AXUIElementCreateApplication(running.processIdentifier)
        var extrasRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appEl, "AXExtrasMenuBar" as CFString, &extrasRef) == .success,
              let extrasVal = extrasRef else {
            continue
        }
        let extrasBar = extrasVal as! AXUIElement
        var barChildrenRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(extrasBar, kAXChildrenAttribute as CFString, &barChildrenRef) == .success,
              let barItems = barChildrenRef as? [AXUIElement] else {
            continue
        }

        for barItem in barItems {
            var menusRef: CFTypeRef?
            guard AXUIElementCopyAttributeValue(barItem, kAXChildrenAttribute as CFString, &menusRef) == .success,
                  let menus = menusRef as? [AXUIElement] else {
                continue
            }
            menuAccessible = true
            for menu in menus {
                var itemsRef: CFTypeRef?
                guard AXUIElementCopyAttributeValue(menu, kAXChildrenAttribute as CFString, &itemsRef) == .success,
                      let menuItems = itemsRef as? [AXUIElement] else {
                    continue
                }
                for mi in menuItems {
                    var titleRef: CFTypeRef?
                    AXUIElementCopyAttributeValue(mi, kAXTitleAttribute as CFString, &titleRef)
                    let title = (titleRef as? String) ?? ""
                    guard isComputerUseMenuTitle(title) else { continue }
                    var subMenusRef: CFTypeRef?
                    guard AXUIElementCopyAttributeValue(mi, kAXChildrenAttribute as CFString, &subMenusRef) == .success,
                          let subMenus = subMenusRef as? [AXUIElement] else {
                        continue
                    }
                    for subMenu in subMenus {
                        var subItemsRef: CFTypeRef?
                        guard AXUIElementCopyAttributeValue(subMenu, kAXChildrenAttribute as CFString, &subItemsRef) == .success,
                              let subItems = subItemsRef as? [AXUIElement] else {
                            continue
                        }
                        for si in subItems {
                            var enabledRef: CFTypeRef?
                            AXUIElementCopyAttributeValue(si, kAXEnabledAttribute as CFString, &enabledRef)
                            if let enabled = enabledRef as? Bool, !enabled { continue }
                            var subTitleRef: CFTypeRef?
                            AXUIElementCopyAttributeValue(si, kAXTitleAttribute as CFString, &subTitleRef)
                            guard let subTitle = subTitleRef as? String,
                                  let appLabel = parseStopUsingLabel(subTitle) else {
                                continue
                            }
                            entries.append(StopMenuEntry(title: subTitle, appLabel: appLabel, element: si))
                        }
                    }
                }
            }
        }
    }

    return MenuSnapshot(axTrusted: axTrusted, chatGptRunning: chatGptRunning, menuAccessible: menuAccessible, entries: entries)
}

let staticReleaseAliases: [String: [String]] = [
    "com.apple.finder": ["finder", "访达"],
    "com.apple.safari": ["safari", "safari浏览器"],
    "com.apple.calculator": ["calculator", "计算器"],
    "com.apple.textedit": ["textedit", "文本编辑"],
    "com.apple.preview": ["preview", "预览"],
    "com.apple.notes": ["notes", "备忘录"],
    "com.apple.terminal": ["terminal", "终端"],
    "com.apple.systempreferences": ["system settings", "系统设置"],
    "com.google.chrome": ["chrome", "google chrome"],
    "com.microsoft.rdc.macos": ["windows app", "microsoft remote desktop"],
    "com.t3tools.t3code": ["t3 code", "t3 code (nightly)"],
    "com.t3tools.*": ["t3 code", "t3 code (nightly)"],
]

let genericBundleSegments: Set<String> = [
    "macos", "app", "desktop", "client", "helper", "mac", "osx", "darwin",
    "gui", "pro", "lite", "beta", "nightly", "dev", "com", "org", "net", "io",
]

func wildcardMatches(pattern: String, value: String) -> Bool {
    let p = pattern.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let v = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if p.isEmpty || v.isEmpty { return false }
    if p == v { return true }
    if !p.contains("*") { return false }
    let escaped = NSRegularExpression.escapedPattern(for: p).replacingOccurrences(of: "\\*", with: ".*")
    return v.range(of: "^\(escaped)$", options: .regularExpression) != nil
}

func addAppNameVariants(url: URL?, into tokens: inout Set<String>) {
    guard let url = url else { return }
    let display = FileManager.default.displayName(atPath: url.path)
        .replacingOccurrences(of: #"\.app$"#, with: "", options: [.regularExpression, .caseInsensitive])
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
    if !display.isEmpty { tokens.insert(display) }

    let stem = url.deletingPathExtension().lastPathComponent
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
    if !stem.isEmpty { tokens.insert(stem) }

    if let bundle = Bundle(url: url) {
        for key in ["CFBundleDisplayName", "CFBundleName"] {
            if let name = bundle.localizedInfoDictionary?[key] as? String ?? bundle.infoDictionary?[key] as? String {
                let norm = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if !norm.isEmpty { tokens.insert(norm) }
            }
        }
    }
}

func expandTargetTokens(_ target: String) -> Set<String> {
    let lower = target.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if lower.isEmpty { return [] }
    var tokens: Set<String> = [lower]

    if let direct = staticReleaseAliases[lower] {
        for a in direct { tokens.insert(a.lowercased()) }
    }
    for (pattern, aliases) in staticReleaseAliases {
        if wildcardMatches(pattern: pattern, value: lower) || aliases.contains(where: { $0.lowercased() == lower }) {
            for a in aliases { tokens.insert(a.lowercased()) }
        }
    }

    // Dynamic macOS localized display name resolution for all running apps
    for app in NSWorkspace.shared.runningApplications {
        let bid = (app.bundleIdentifier ?? "").lowercased()
        let loc = (app.localizedName ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let matched = (!bid.isEmpty && (bid == lower || wildcardMatches(pattern: lower, value: bid)))
            || (!loc.isEmpty && loc == lower)
        if matched {
            if !bid.isEmpty { tokens.insert(bid) }
            if !loc.isEmpty { tokens.insert(loc) }
            addAppNameVariants(url: app.bundleURL, into: &tokens)
        }
    }

    // Also resolve installed app bundle by bundleIdentifier even if the app already exited
    if lower.contains(".") && !lower.contains("*") {
        let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: target.trimmingCharacters(in: .whitespacesAndNewlines))
        addAppNameVariants(url: url, into: &tokens)
    }

    if lower.contains(".") {
        let parts = lower.split(separator: ".").map(String.init).filter { !$0.isEmpty && $0 != "*" }
        if let last = parts.last, last.count >= 3, !genericBundleSegments.contains(last) {
            tokens.insert(last)
        }
    }

    return tokens
}

func matchesReleaseTargets(appLabel: String, targets: [String], expandedSets: [Set<String>]) -> Bool {
    if targets.isEmpty { return true }
    let label = appLabel.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if label.isEmpty { return false }
    for tokenSet in expandedSets {
        for token in tokenSet {
            if label == token { return true }
            if token.count >= 2 && label.count >= 2 && (label.contains(token) || token.contains(label)) {
                return true
            }
        }
    }
    return false
}

func cmdState() {
    let snap = inspectSkyMenu()
    let swCount = softwareCursorOnScreenCount()
    let activeApps = snap.entries.map { $0.appLabel }
    let activeItems = snap.entries.map { $0.title }
    emitJSON([
        "axTrusted": snap.axTrusted,
        "chatGptRunning": snap.chatGptRunning,
        "menuAccessible": snap.menuAccessible,
        "activeApps": activeApps,
        "activeItems": activeItems,
        "softwareCursorOnScreen": swCount,
        "isActive": !activeApps.isEmpty || swCount > 0,
    ])
}

func cmdStop(args: [String]) {
    let startedAt = Date()
    var releaseAll = false
    var targets: [String] = []
    var waitMs = 2500

    var i = 0
    while i < args.count {
        let arg = args[i]
        if arg == "--all" {
            releaseAll = true
        } else if arg == "--target" && i + 1 < args.count {
            i += 1
            let val = args[i].trimmingCharacters(in: .whitespacesAndNewlines)
            if !val.isEmpty { targets.append(val) }
        } else if arg == "--wait-ms" && i + 1 < args.count {
            i += 1
            if let parsed = Int(args[i]), parsed >= 0 { waitMs = min(parsed, 15000) }
        } else if !arg.hasPrefix("-") {
            let val = arg.trimmingCharacters(in: .whitespacesAndNewlines)
            if !val.isEmpty { targets.append(val) }
        }
        i += 1
    }

    let effectiveTargets = releaseAll ? [] : targets
    let expandedSets = effectiveTargets.map { expandTargetTokens($0) }

    var snap = inspectSkyMenu()
    var swCount = softwareCursorOnScreenCount()
    let elapsedMs = { Int(Date().timeIntervalSince(startedAt) * 1000.0) }

    if !snap.axTrusted {
        emitJSON([
            "ok": false,
            "axTrusted": false,
            "chatGptRunning": snap.chatGptRunning,
            "menuAccessible": false,
            "reason": "ax_not_trusted",
            "method": "ax_menu_press",
            "alreadyClean": false,
            "released": [String](),
            "remaining": [String](),
            "remainingTargeted": [String](),
            "softwareCursorOnScreen": swCount,
            "elapsedMs": elapsedMs(),
        ])
        return
    }

    if !snap.chatGptRunning {
        let clean = swCount == 0
        emitJSON([
            "ok": clean,
            "axTrusted": true,
            "chatGptRunning": false,
            "menuAccessible": false,
            "reason": clean ? "already_clean" : "chatgpt_not_running",
            "method": clean ? "already_clean" : "ax_menu_press",
            "alreadyClean": clean,
            "released": [String](),
            "remaining": [String](),
            "remainingTargeted": [String](),
            "softwareCursorOnScreen": swCount,
            "elapsedMs": elapsedMs(),
        ])
        return
    }

    if !snap.menuAccessible {
        emitJSON([
            "ok": false,
            "axTrusted": true,
            "chatGptRunning": true,
            "menuAccessible": false,
            "reason": "menu_not_accessible",
            "method": "ax_menu_press",
            "alreadyClean": false,
            "released": [String](),
            "remaining": [String](),
            "remainingTargeted": [String](),
            "softwareCursorOnScreen": swCount,
            "elapsedMs": elapsedMs(),
        ])
        return
    }

    var initialMatching = snap.entries.filter {
        matchesReleaseTargets(appLabel: $0.appLabel, targets: effectiveTargets, expandedSets: expandedSets)
    }

    // ChatGPT.app updates its menu bar status items asynchronously (~250-800 ms)
    // after SkyComputerUseService spawns the Software Cursor. If the cursor is
    // already on screen when `stop` runs right after a fast `js` call, wait
    // briefly for the menu entry to appear (or for an in-flight teardown to clear).
    if initialMatching.isEmpty && swCount > 0 && waitMs > 0 {
        let syncBudgetMs = snap.entries.isEmpty ? min(waitMs, 1500) : min(waitMs, 600)
        let syncDeadline = Date().addingTimeInterval(Double(syncBudgetMs) / 1000.0)
        while Date() < syncDeadline {
            usleep(100_000)
            snap = inspectSkyMenu()
            swCount = softwareCursorOnScreenCount()
            initialMatching = snap.entries.filter {
                matchesReleaseTargets(appLabel: $0.appLabel, targets: effectiveTargets, expandedSets: expandedSets)
            }
            if !initialMatching.isEmpty || swCount == 0 {
                break
            }
        }
    }

    if initialMatching.isEmpty {
        let remaining = snap.entries.map { $0.appLabel }
        let clean = remaining.isEmpty ? (swCount == 0) : true
        emitJSON([
            "ok": clean,
            "axTrusted": true,
            "chatGptRunning": true,
            "menuAccessible": true,
            "reason": clean ? "already_clean" : "software_cursor_still_visible",
            "method": "already_clean",
            "alreadyClean": clean,
            "released": [String](),
            "remaining": remaining,
            "remainingTargeted": [String](),
            "softwareCursorOnScreen": swCount,
            "elapsedMs": elapsedMs(),
        ])
        return
    }

    var pressedLabels: [String] = []
    var pressCounts: [String: Int] = [:]

    // Press each matching AXMenuItem silently (re-querying AX tree between presses).
    for _ in 0..<12 {
        let matching = snap.entries.filter {
            matchesReleaseTargets(appLabel: $0.appLabel, targets: effectiveTargets, expandedSets: expandedSets)
        }
        guard let nextItem = matching.first(where: { (pressCounts[$0.appLabel.lowercased()] ?? 0) < 2 }) else {
            break
        }
        let key = nextItem.appLabel.lowercased()
        pressCounts[key, default: 0] += 1
        let err = AXUIElementPerformAction(nextItem.element, kAXPressAction as CFString)
        if err == .success {
            if !pressedLabels.contains(nextItem.appLabel) {
                pressedLabels.append(nextItem.appLabel)
            }
        }
        usleep(120_000)
        snap = inspectSkyMenu()
        if !snap.entries.contains(where: {
            matchesReleaseTargets(appLabel: $0.appLabel, targets: effectiveTargets, expandedSets: expandedSets)
                && (pressCounts[$0.appLabel.lowercased()] ?? 0) == 0
        }) {
            break
        }
    }

    // Poll until targeted Stop Using items vanish (and Software Cursor clears if no other sessions remain).
    let deadline = Date().addingTimeInterval(Double(waitMs) / 1000.0)
    while true {
        snap = inspectSkyMenu()
        swCount = softwareCursorOnScreenCount()
        let remaining = snap.entries.map { $0.appLabel }
        let remainingTargeted = snap.entries
            .filter { matchesReleaseTargets(appLabel: $0.appLabel, targets: effectiveTargets, expandedSets: expandedSets) }
            .map { $0.appLabel }
        let cursorOk = !remaining.isEmpty || swCount == 0
        if remainingTargeted.isEmpty && cursorOk {
            emitJSON([
                "ok": true,
                "axTrusted": true,
                "chatGptRunning": true,
                "menuAccessible": true,
                "method": "ax_menu_press",
                "alreadyClean": false,
                "released": pressedLabels,
                "remaining": remaining,
                "remainingTargeted": [String](),
                "softwareCursorOnScreen": swCount,
                "elapsedMs": elapsedMs(),
            ])
            return
        }
        if Date() >= deadline {
            emitJSON([
                "ok": false,
                "axTrusted": true,
                "chatGptRunning": true,
                "menuAccessible": true,
                "reason": remainingTargeted.isEmpty ? "software_cursor_still_visible" : "targets_still_active",
                "method": "ax_menu_press",
                "alreadyClean": false,
                "released": pressedLabels.filter { !remainingTargeted.contains($0) },
                "remaining": remaining,
                "remainingTargeted": remainingTargeted,
                "softwareCursorOnScreen": swCount,
                "elapsedMs": elapsedMs(),
            ])
            return
        }
        usleep(100_000)
    }
}

func cmdIcon() {
    let displays = activeDisplayRects()
    let mainBounds = displays.first(where: { $0.isMain })?.bounds ?? CGRect(x: 0, y: 0, width: 1920, height: 1080)
    let opts: CGWindowListOption = [.optionOnScreenOnly]
    guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
        emitJSON(["found": false, "error": "CGWindowListCopyWindowInfo failed"])
        return
    }
    var candidates: [[String: Any]] = []
    for w in list {
        let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
        if layer != 25 { continue }
        let name = (w[kCGWindowName as String] as? String) ?? ""
        if name == "com.openai.codex" || name == "com.openai.chat" || name.contains("com.openai.codex") {
            let bounds = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
            let x = (bounds["X"] as? Double) ?? Double((bounds["X"] as? Int) ?? 0)
            let y = (bounds["Y"] as? Double) ?? Double((bounds["Y"] as? Int) ?? 0)
            let width = (bounds["Width"] as? Double) ?? Double((bounds["Width"] as? Int) ?? 0)
            let height = (bounds["Height"] as? Double) ?? Double((bounds["Height"] as? Int) ?? 0)
            let cx = x + width / 2.0
            let cy = y + height / 2.0
            let ownerDisplay = displays.first(where: { d in
                cx >= Double(d.bounds.minX) && cx <= Double(d.bounds.maxX) &&
                cy >= Double(d.bounds.minY) && cy <= Double(d.bounds.maxY)
            })
            let isPrimary = ownerDisplay?.isMain ?? (cx >= Double(mainBounds.minX) && cx <= Double(mainBounds.maxX) && cy >= Double(mainBounds.minY) && cy <= Double(mainBounds.minY) + 60)
            let dispX = Double(ownerDisplay?.bounds.minX ?? 0)
            let dispY = Double(ownerDisplay?.bounds.minY ?? 0)
            let dispW = Double(ownerDisplay?.bounds.width ?? mainBounds.width)
            candidates.append([
                "name": name,
                "x": x,
                "y": y,
                "width": width,
                "height": height,
                "centerX": cx,
                "centerY": cy,
                "relCenterX": cx - dispX,
                "relCenterY": cy - dispY,
                "displayWidth": dispW,
                "isPrimary": isPrimary,
            ])
        }
    }
    let primary = candidates.first(where: { ($0["isPrimary"] as? Bool) == true })
    if var item = primary {
        item["found"] = true
        item["primaryVisible"] = true
        item["all"] = candidates
        emitJSON(item)
    } else if let fallback = candidates.first {
        // Primary display menu bar is likely hidden (e.g. full-screen Space). Provide estimated
        // primary-display coordinates from the same-width secondary display's menu bar layout.
        let dispW = (fallback["displayWidth"] as? Double) ?? Double(mainBounds.width)
        let relX = (fallback["relCenterX"] as? Double) ?? 700.0
        let estPrimaryX = Double(mainBounds.width) - (dispW - relX)
        emitJSON([
            "found": true,
            "primaryVisible": false,
            "name": fallback["name"] ?? "com.openai.codex",
            "centerX": estPrimaryX,
            "centerY": 15.0,
            "all": candidates,
        ])
    } else {
        emitJSON(["found": false, "primaryVisible": false, "all": candidates])
    }
}

func cmdOCR(args: [String]) {
    guard let path = args.first else {
        emitJSON(["error": "Missing image path"])
        return
    }
    let url = URL(fileURLWithPath: path)
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let fullImage = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        emitJSON(["error": "Failed to load image: \(path)"])
        return
    }

    let imgW = fullImage.width
    let imgH = fullImage.height
    var cropX = 0
    var cropY = 0
    var cropW = imgW
    var cropH = imgH

    if args.count >= 5,
       let rx = Int(args[1]), let ry = Int(args[2]),
       let rw = Int(args[3]), let rh = Int(args[4]) {
        cropX = max(0, min(rx, imgW - 1))
        cropY = max(0, min(ry, imgH - 1))
        cropW = max(1, min(rw, imgW - cropX))
        cropH = max(1, min(rh, imgH - cropY))
    }

    let rect = CGRect(x: cropX, y: cropY, width: cropW, height: cropH)
    guard let targetImage = (cropX == 0 && cropY == 0 && cropW == imgW && cropH == imgH)
        ? fullImage
        : fullImage.cropping(to: rect) else {
        emitJSON(["error": "Failed to crop image"])
        return
    }

    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    request.recognitionLanguages = ["zh-Hans", "en-US", "zh-Hant"]

    let handler = VNImageRequestHandler(cgImage: targetImage, options: [:])
    do {
        try handler.perform([request])
    } catch {
        emitJSON(["error": "Vision OCR failed: \(error.localizedDescription)"])
        return
    }

    var items: [[String: Any]] = []
    for obs in request.results ?? [] {
        guard let cand = obs.topCandidates(1).first else { continue }
        let box = obs.boundingBox
        let x = Double(cropX) + Double(box.origin.x) * Double(cropW)
        let w = Double(box.size.width) * Double(cropW)
        let h = Double(box.size.height) * Double(cropH)
        let y = Double(cropY) + (1.0 - Double(box.origin.y) - Double(box.size.height)) * Double(cropH)
        items.append([
            "text": cand.string,
            "confidence": Double(cand.confidence),
            "x": (x * 10).rounded() / 10,
            "y": (y * 10).rounded() / 10,
            "w": (w * 10).rounded() / 10,
            "h": (h * 10).rounded() / 10,
            "cx": ((x + w / 2.0) * 10).rounded() / 10,
            "cy": ((y + h / 2.0) * 10).rounded() / 10,
        ])
    }
    items.sort { (($0["y"] as? Double) ?? 0) < (($1["y"] as? Double) ?? 0) }
    emitJSON(["width": imgW, "height": imgH, "items": items])
}

func cmdAuth(args: [String]) {
    let reason = args.first?.trimmingCharacters(in: .whitespacesAndNewlines)
    let authReason = (reason?.isEmpty == false)
        ? reason!
        : "Modify codex-cu-bridge Computer Use allowlist policy"

    guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
          (session[kCGSessionOnConsoleKey as String] as? Bool) == true || (session["kCGSSessionOnConsoleKey"] as? Int) == 1 else {
        emitJSON(["ok": false, "unavailable": true, "error": "No active macOS graphical console session"])
        exit(2)
    }

    let context = LAContext()
    var authError: NSError?
    guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &authError) else {
        emitJSON([
            "ok": false,
            "unavailable": true,
            "error": authError?.localizedDescription ?? "Owner authentication unavailable",
        ])
        exit(2)
    }

    let semaphore = DispatchSemaphore(value: 0)
    var successResult = false
    var evalErrorMessage: String?

    context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: authReason) { success, evalError in
        successResult = success
        evalErrorMessage = evalError?.localizedDescription
        semaphore.signal()
    }
    semaphore.wait()

    if successResult {
        emitJSON(["ok": true])
        exit(0)
    } else {
        emitJSON([
            "ok": false,
            "error": evalErrorMessage ?? "Authentication cancelled or failed",
        ])
        exit(1)
    }
}

let args = Array(CommandLine.arguments.dropFirst())
switch args.first {
case "state":
    cmdState()
case "stop":
    cmdStop(args: Array(args.dropFirst()))
case "icon":
    cmdIcon()
case "ocr":
    cmdOCR(args: Array(args.dropFirst()))
case "auth":
    cmdAuth(args: Array(args.dropFirst()))
default:
    emitJSON(["error": "Usage: sky-menu-inspector <state | stop [--all] [--wait-ms ms] [--target app]... | icon | ocr <png> [x y w h] | auth [reason]>"])
    exit(1)
}
