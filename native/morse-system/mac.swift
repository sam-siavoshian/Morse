import Foundation
import AppKit
import CoreGraphics
import ApplicationServices

// morse-system (macOS): unified JSON-lines OS substrate helper.
// Modes:
//   --windows                           list visible desktop windows as JSON
//   --clipboard-watch [--interval ms]   stream NSPasteboard changes as JSON-lines
//   --set-window <pid> <x> <y> <w> <h>  move/resize front window of pid via AX
//   --hotkey <keycode> <modsMask>       listen for global hotkey via CGEventTap

func jsonLine(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
       let text = String(data: data, encoding: .utf8) {
        print(text)
        fflush(stdout)
    }
}

func listWindows() {
    let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let info = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
        jsonLine(["ok": true, "windows": []])
        return
    }
    var out: [[String: Any]] = []
    for w in info {
        guard let pid = w[kCGWindowOwnerPID as String] as? Int,
              let id = w[kCGWindowNumber as String] as? Int,
              let layer = w[kCGWindowLayer as String] as? Int, layer == 0,
              let b = w[kCGWindowBounds as String] as? [String: Any] else { continue }
        let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
        let title = (w[kCGWindowName as String] as? String) ?? ""
        out.append([
            "id": id,
            "pid": pid,
            "owner": owner,
            "title": title,
            "bounds": [
                "x": Int((b["X"] as? Double) ?? 0),
                "y": Int((b["Y"] as? Double) ?? 0),
                "width": Int((b["Width"] as? Double) ?? 0),
                "height": Int((b["Height"] as? Double) ?? 0),
            ],
        ])
    }
    jsonLine(["ok": true, "windows": out])
}

func setWindow(pid: Int32, x: Double, y: Double, w: Double, h: Double) {
    let app = AXUIElementCreateApplication(pid)
    var winRef: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &winRef)
    guard err == .success, let win = winRef else {
        jsonLine(["ok": false, "error": "no focused window for pid \(pid)"])
        exit(1)
    }
    let axWin = win as! AXUIElement
    var pt = CGPoint(x: x, y: y)
    var sz = CGSize(width: w, height: h)
    if let posVal = AXValueCreate(.cgPoint, &pt) {
        AXUIElementSetAttributeValue(axWin, kAXPositionAttribute as CFString, posVal)
    }
    if let szVal = AXValueCreate(.cgSize, &sz) {
        AXUIElementSetAttributeValue(axWin, kAXSizeAttribute as CFString, szVal)
    }
    jsonLine(["ok": true, "pid": pid, "bounds": ["x": x, "y": y, "width": w, "height": h]])
}

func watchClipboard(intervalMs: Int) {
    let pb = NSPasteboard.general
    var last = pb.changeCount
    jsonLine(["ready": true, "mode": "clipboard-watch"])
    while true {
        usleep(UInt32(max(50, intervalMs)) * 1000)
        if pb.changeCount != last {
            last = pb.changeCount
            let text = pb.string(forType: .string) ?? ""
            jsonLine(["event": "clipboard", "changeCount": last, "text": text])
        }
    }
}

var targetKeyCode: Int64 = -1
var targetModMask: UInt64 = 0

func runHotkeyTap(keyCode: Int64, modMask: UInt64) {
    targetKeyCode = keyCode
    targetModMask = modMask
    let mask = CGEventMask(1 << CGEventType.keyDown.rawValue)
    guard let tap = CGEvent.tapCreate(
        tap: .cgSessionEventTap,
        place: .headInsertEventTap,
        options: .listenOnly,
        eventsOfInterest: mask,
        callback: { _, type, event, _ in
            if type == .keyDown {
                let code = event.getIntegerValueField(.keyboardEventKeycode)
                let flags = event.flags.rawValue & targetModMask
                if code == targetKeyCode && flags == targetModMask {
                    jsonLine(["event": "hotkey", "keyCode": code, "modifiers": flags])
                }
            }
            return Unmanaged.passUnretained(event)
        },
        userInfo: nil
    ) else {
        jsonLine(["ok": false, "error": "CGEventTap requires Accessibility permission"])
        exit(2)
    }
    let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
    CFRunLoopAddSource(CFRunLoopGetCurrent(), src, .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    jsonLine(["ready": true, "mode": "hotkey", "keyCode": keyCode])
    CFRunLoopRun()
}

let args = CommandLine.arguments
if args.contains("--windows") {
    listWindows()
} else if args.contains("--clipboard-watch") {
    var ms = 250
    if let i = args.firstIndex(of: "--interval"), i + 1 < args.count, let v = Int(args[i + 1]) { ms = v }
    watchClipboard(intervalMs: ms)
} else if let i = args.firstIndex(of: "--set-window"), i + 5 < args.count,
          let pid = Int32(args[i + 1]),
          let x = Double(args[i + 2]), let y = Double(args[i + 3]),
          let w = Double(args[i + 4]), let h = Double(args[i + 5]) {
    setWindow(pid: pid, x: x, y: y, w: w, h: h)
} else if let i = args.firstIndex(of: "--hotkey"), i + 2 < args.count,
          let kc = Int64(args[i + 1]), let mm = UInt64(args[i + 2]) {
    runHotkeyTap(keyCode: kc, modMask: mm)
} else {
    jsonLine(["ok": true, "helper": "morse-system-mac", "modes": ["--windows", "--clipboard-watch", "--set-window", "--hotkey"]])
}
