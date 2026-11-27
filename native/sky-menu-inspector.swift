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
case "icon":
    cmdIcon()
case "ocr":
    cmdOCR(args: Array(args.dropFirst()))
case "auth":
    cmdAuth(args: Array(args.dropFirst()))
default:
    emitJSON(["error": "Usage: sky-menu-inspector <icon | ocr <png> [x y w h] | auth [reason]>"])
    exit(1)
}
