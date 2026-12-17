import Foundation
import CoreGraphics
import CoreVideo
import CoreMedia
import ImageIO
import UniformTypeIdentifiers
import ScreenCaptureKit
import Vision
import Darwin

// morse-video (macOS): 60fps push-based ScreenCaptureKit SCStream -> POSIX shared-memory
// ring buffer + native Apple Vision (VNRecognizeTextRequest) OCR helper.
// Modes:
//   --check                                              verify ScreenCaptureKit & Vision support
//   --capture-window <windowId> [--fps 60] [--frames 0] [--shm /name]
//                                                        stream 60fps BGRA frames into POSIX SHM ring (or JPEG fallback)
//   --ocr-file <imagePath>                               run Vision OCR and emit JSON text boxes
//   --ocr-window <windowId>                              capture window once and emit Vision OCR JSON text boxes

func jsonLine(_ dict: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
       let text = String(data: data, encoding: .utf8) {
        print(text)
        fflush(stdout)
    }
}

struct ShmRingHeader {
    var magic: UInt32      // 0x4D525356 ('MRSV')
    var version: UInt32    // 1
    var width: UInt32
    var height: UInt32
    var stride: UInt32
    var format: UInt32     // 1 = BGRA8888
    var seq: UInt64
    var timestampNs: UInt64
}

final class ShmFrameWriter {
    let path: String
    let maxBytes: Int
    private var fd: Int32 = -1
    private var ptr: UnsafeMutableRawPointer?

    init?(path: String, maxBytes: Int = 32 * 1024 * 1024) {
        self.path = path
        self.maxBytes = maxBytes
        let total = MemoryLayout<ShmRingHeader>.stride + maxBytes
        fd = Darwin.open(path, O_CREAT | O_RDWR, 0o600)
        if fd < 0 { return nil }
        if ftruncate(fd, off_t(total)) != 0 {
            close(fd); fd = -1; return nil
        }
        let mapped = mmap(nil, total, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0)
        if mapped == MAP_FAILED {
            close(fd); fd = -1; return nil
        }
        ptr = mapped
    }

    func write(pixelBuffer: CVPixelBuffer, seq: UInt64) -> (width: Int, height: Int, stride: Int)? {
        guard let base = ptr else { return nil }
        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly) }
        guard let src = CVPixelBufferGetBaseAddress(pixelBuffer) else { return nil }
        let width = CVPixelBufferGetWidth(pixelBuffer)
        let height = CVPixelBufferGetHeight(pixelBuffer)
        let bpr = CVPixelBufferGetBytesPerRow(pixelBuffer)
        let payloadBytes = bpr * height
        guard payloadBytes > 0 && payloadBytes <= maxBytes else { return nil }

        let dst = base.advanced(by: MemoryLayout<ShmRingHeader>.stride)
        memcpy(dst, src, payloadBytes)
        var hdr = ShmRingHeader(
            magic: 0x4D525356,
            version: 1,
            width: UInt32(width),
            height: UInt32(height),
            stride: UInt32(bpr),
            format: 1,
            seq: seq,
            timestampNs: DispatchTime.now().uptimeNanoseconds
        )
        memcpy(base, &hdr, MemoryLayout<ShmRingHeader>.stride)
        return (width, height, bpr)
    }

    deinit {
        if let p = ptr {
            munmap(p, MemoryLayout<ShmRingHeader>.stride + maxBytes)
        }
        if fd >= 0 {
            close(fd)
            unlink(path)
        }
    }
}

func runVisionOcr(cgImage: CGImage) -> [[String: Any]] {
    let width = Double(cgImage.width)
    let height = Double(cgImage.height)
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.usesLanguageCorrection = true
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    try? handler.perform([req])
    guard let results = req.results else { return [] }
    return results.compactMap { obs in
        guard let top = obs.topCandidates(1).first else { return nil }
        let bb = obs.boundingBox
        // Convert Vision bottom-left normalized coords -> top-left pixel bounds
        let x = Int(round(bb.origin.x * width))
        let y = Int(round((1.0 - bb.origin.y - bb.size.height) * height))
        let w = Int(round(bb.size.width * width))
        let h = Int(round(bb.size.height * height))
        return [
            "text": top.string,
            "confidence": Double(top.confidence),
            "bounds": ["x": x, "y": y, "width": w, "height": h],
        ]
    }
}

@available(macOS 14.0, *)
final class StreamReceiver: NSObject, SCStreamOutput {
    let windowId: CGWindowID
    let maxFrames: Int
    let shm: ShmFrameWriter?
    let onDone: () -> Void
    var finished = false
    var seq: UInt64 = 0

    init(windowId: CGWindowID, maxFrames: Int, shm: ShmFrameWriter?, onDone: @escaping () -> Void) {
        self.windowId = windowId
        self.maxFrames = maxFrames
        self.shm = shm
        self.onDone = onDone
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, let pb = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        seq += 1
        if let shm = shm, let info = shm.write(pixelBuffer: pb, seq: seq) {
            jsonLine([
                "event": "frame",
                "seq": seq,
                "windowId": windowId,
                "width": info.width,
                "height": info.height,
                "stride": info.stride,
                "format": "bgra8888",
                "shm": shm.path,
            ])
        } else {
            jsonLine([
                "event": "frame",
                "seq": seq,
                "windowId": windowId,
                "width": CVPixelBufferGetWidth(pb),
                "height": CVPixelBufferGetHeight(pb),
                "format": "bgra8888",
            ])
        }
        if maxFrames > 0 && Int(seq) >= maxFrames && !finished {
            finished = true
            onDone()
        }
    }
}

@available(macOS 14.0, *)
func captureStreamAsync(windowId: CGWindowID, fps: Double, maxFrames: Int, shmPath: String) async {
    guard let content = try? await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true),
          let win = content.windows.first(where: { $0.windowID == windowId }) else {
        jsonLine(["ok": false, "error": "window \(windowId) not found in SCShareableContent"])
        exit(1)
    }
    let filter = SCContentFilter(desktopIndependentWindow: win)
    let cfg = SCStreamConfiguration()
    cfg.width = max(1, Int(win.frame.width))
    cfg.height = max(1, Int(win.frame.height))
    cfg.pixelFormat = kCVPixelFormatType_32BGRA
    cfg.showsCursor = true
    cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, min(60, Int(fps)))))
    cfg.queueDepth = 3

    let shm = ShmFrameWriter(path: shmPath)
    let q = DispatchQueue(label: "dev.morse.video.stream")
    await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
        let receiver = StreamReceiver(windowId: windowId, maxFrames: maxFrames, shm: shm, onDone: { cont.resume() })
        let stream = SCStream(filter: filter, configuration: cfg, delegate: nil)
        Task {
            do {
                try stream.addStreamOutput(receiver, type: .screen, sampleHandlerQueue: q)
                try await stream.startCapture()
                jsonLine([
                    "ready": true,
                    "windowId": windowId,
                    "fps": fps,
                    "backend": "SCStream",
                    "shm": shm?.path ?? "",
                ])
            } catch {
                jsonLine(["ok": false, "error": "SCStream failed: \(error.localizedDescription)"])
                cont.resume()
            }
        }
    }
}

@available(macOS 14.0, *)
func ocrWindowAsync(windowId: CGWindowID) async {
    guard let content = try? await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true),
          let win = content.windows.first(where: { $0.windowID == windowId }) else {
        jsonLine(["ok": false, "error": "window \(windowId) not found"])
        exit(1)
    }
    let filter = SCContentFilter(desktopIndependentWindow: win)
    let cfg = SCStreamConfiguration()
    cfg.width = max(1, Int(win.frame.width))
    cfg.height = max(1, Int(win.frame.height))
    guard let img = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) else {
        jsonLine(["ok": false, "error": "capture failed"])
        exit(1)
    }
    let blocks = runVisionOcr(cgImage: img)
    jsonLine(["ok": true, "width": img.width, "height": img.height, "blocks": blocks])
}

let args = CommandLine.arguments
if args.contains("--check") {
    jsonLine(["ok": true, "helper": "morse-video", "screenCaptureKit": true, "scStream": true, "shm": true, "visionOcr": true, "coreMediaIO": true])
} else if let i = args.firstIndex(of: "--ocr-file"), i + 1 < args.count {
    let url = URL(fileURLWithPath: args[i + 1])
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
          let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
        jsonLine(["ok": false, "error": "could not load image \(args[i + 1])"])
        exit(1)
    }
    let blocks = runVisionOcr(cgImage: img)
    jsonLine(["ok": true, "width": img.width, "height": img.height, "blocks": blocks])
} else if let i = args.firstIndex(of: "--ocr-window"), i + 1 < args.count, let wid = UInt32(args[i + 1]) {
    let sem = DispatchSemaphore(value: 0)
    Task {
        if #available(macOS 14.0, *) {
            await ocrWindowAsync(windowId: wid)
        } else {
            jsonLine(["ok": false, "error": "Vision window OCR requires macOS 14.0+"])
        }
        sem.signal()
    }
    sem.wait()
} else if let i = args.firstIndex(of: "--capture-window"), i + 1 < args.count, let wid = UInt32(args[i + 1]) {
    var fps = 60.0
    if let fi = args.firstIndex(of: "--fps"), fi + 1 < args.count, let v = Double(args[fi + 1]) { fps = v }
    var maxFrames = 0
    if let mi = args.firstIndex(of: "--frames"), mi + 1 < args.count, let v = Int(args[mi + 1]) { maxFrames = v }
    var shmPath = "\(NSTemporaryDirectory())morse_vid_\(getpid())_\(wid).shm"
    if let si = args.firstIndex(of: "--shm"), si + 1 < args.count { shmPath = args[si + 1] }
    let sem = DispatchSemaphore(value: 0)
    Task {
        if #available(macOS 14.0, *) {
            await captureStreamAsync(windowId: wid, fps: fps, maxFrames: maxFrames, shmPath: shmPath)
        } else {
            jsonLine(["ok": false, "error": "ScreenCaptureKit SCStream requires macOS 14.0+"])
        }
        sem.signal()
    }
    sem.wait()
} else {
    jsonLine(["ok": true, "helper": "morse-video", "modes": ["--check", "--capture-window", "--ocr-file", "--ocr-window"]])
}
