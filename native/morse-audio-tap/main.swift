// morse-audio-tap: persistent macOS native media & CoreMIDI helper.
//
// Modes:
//   morse-audio-tap --check
//     -> {"supported":bool,"macos":"x.y.z","midi":true}
//   morse-audio-tap --pid <pid> [--pid <pid> ...]
//     -> streams 16 kHz mono s16le PCM on stdout (app_audio transcription)
//   morse-audio-tap --pid <pid> --mute --replay [--gain <f>] [--pitch <cents>]
//                   [--rate <f>] [--eq <low,mid,high>] [--mute-ranges <s-e,...>]
//                   [--output-device <name>] [--control]
//     -> real-time CoreAudio process tap + AVAudioEngine DSP (gain, 3-band EQ,
//        pitch/rate, mute ranges) + optional stdin JSON-lines live control
//   morse-audio-tap --midi-daemon [--port-name <name>]
//     -> persistent CoreMIDI virtual source kept alive for the session; reads
//        JSON-lines {"op":"midi","events":[{"atMs":0,"bytes":[144,60,100]}]}
//        on stdin and writes {"ok":true,"sent":N} on stdout.

import Foundation
import CoreAudio
import CoreMIDI
import AudioToolbox
import AVFoundation

let stderr = FileHandle.standardError
func fail(_ code: Int32, _ message: String) -> Never {
  stderr.write("morse-audio-tap: \(message)\n".data(using: .utf8)!)
  exit(code)
}

let osv = ProcessInfo.processInfo.operatingSystemVersion
let supported = osv.majorVersion > 14 || (osv.majorVersion == 14 && osv.minorVersion >= 2)
let args = Array(CommandLine.arguments.dropFirst())

if args.isEmpty || args.contains("--help") || args.contains("-h") {
  print("usage: morse-audio-tap --pid <pid> [--mute] [--replay] [--gain <f>] [--pitch <cents>] [--rate <f>] [--eq <l,m,h>] [--mute-ranges <s-e,...>] [--output-device <name>] [--control] | --midi-daemon [--port-name <name>] | --check")
  exit(args.isEmpty ? 2 : 0)
}
if args.contains("--check") {
  print("{\"supported\":\(supported),\"macos\":\"\(osv.majorVersion).\(osv.minorVersion).\(osv.patchVersion)\",\"midi\":true}")
  exit(0)
}

// ---- persistent CoreMIDI virtual source daemon --------------------------------

if args.contains("--midi-daemon") {
  var portName = "Morse MIDI"
  if let idx = args.firstIndex(of: "--port-name"), idx + 1 < args.count {
    portName = args[idx + 1]
  }
  var client = MIDIClientRef()
  var source = MIDIEndpointRef()
  guard MIDIClientCreateWithBlock("MorseMIDI" as CFString, &client, nil) == noErr else {
    fail(6, "MIDIClientCreateWithBlock failed")
  }
  guard MIDISourceCreate(client, portName as CFString, &source) == noErr else {
    fail(6, "MIDISourceCreate failed")
  }
  let readyJson = "{\"ready\":true,\"portName\":\(String(data: try! JSONSerialization.data(withJSONObject: portName, options: .fragmentsAllowed), encoding: .utf8)!)}\n"
  FileHandle.standardOutput.write(readyJson.data(using: .utf8)!)

  while let line = readLine() {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      FileHandle.standardOutput.write("{\"ok\":false,\"error\":\"invalid json\"}\n".data(using: .utf8)!)
      continue
    }
    let op = obj["op"] as? String ?? ""
    if op == "quit" { break }
    if op == "midi", let rawEvents = obj["events"] as? [[String: Any]] {
      var parsed: [(Int, [UInt8])] = []
      for ev in rawEvents {
        let atMs = max(0, (ev["atMs"] as? NSNumber)?.intValue ?? 0)
        let bytes = (ev["bytes"] as? [NSNumber] ?? []).map { UInt8(clamping: $0.intValue) }
        if !bytes.isEmpty { parsed.append((atMs, bytes)) }
      }
      parsed.sort { $0.0 < $1.0 }
      var elapsed = 0
      for (atMs, bytes) in parsed {
        if atMs > elapsed {
          usleep(UInt32((atMs - elapsed) * 1000))
          elapsed = atMs
        }
        var pktList = MIDIPacketList()
        let pkt = MIDIPacketListInit(&pktList)
        _ = MIDIPacketListAdd(&pktList, MemoryLayout<MIDIPacketList>.size, pkt, 0, bytes.count, bytes)
        MIDIReceived(source, &pktList)
      }
      FileHandle.standardOutput.write("{\"ok\":true,\"sent\":\(parsed.count)}\n".data(using: .utf8)!)
    } else {
      FileHandle.standardOutput.write("{\"ok\":false,\"error\":\"unknown op\"}\n".data(using: .utf8)!)
    }
  }
  MIDIEndpointDispose(source)
  MIDIClientDispose(client)
  exit(0)
}

// ---- parse audio tap arguments ------------------------------------------------

var pids: [pid_t] = []
var muteOriginal = false
var replayOutput = false
var replayGain: Float = 1.0
var pitchCents: Float = 0.0
var playbackRate: Float = 1.0
var eqBands: [Float] = [0.0, 0.0, 0.0] // low (100Hz), mid (1kHz), high (8kHz) dB
var muteRanges: [(Double, Double)] = []
var outputDeviceQuery: String? = nil
var enableControl = false

var i = 0
while i < args.count {
  if args[i] == "--pid", i + 1 < args.count, let p = Int32(args[i + 1]), p > 0 { pids.append(p); i += 2 }
  else if args[i] == "--mute" { muteOriginal = true; i += 1 }
  else if args[i] == "--replay" { replayOutput = true; i += 1 }
  else if args[i] == "--control" { enableControl = true; i += 1 }
  else if args[i] == "--gain", i + 1 < args.count, let g = Float(args[i + 1]), g >= 0 { replayGain = min(g, 8.0); i += 2 }
  else if args[i] == "--pitch", i + 1 < args.count, let c = Float(args[i + 1]) { pitchCents = max(-2400, min(2400, c)); i += 2 }
  else if args[i] == "--rate", i + 1 < args.count, let r = Float(args[i + 1]), r > 0 { playbackRate = max(0.25, min(4.0, r)); i += 2 }
  else if args[i] == "--eq", i + 1 < args.count {
    let vals = args[i + 1].split(separator: ",").compactMap { Float($0.trimmingCharacters(in: .whitespaces)) }
    if vals.count >= 1 { eqBands[0] = max(-24, min(24, vals[0])) }
    if vals.count >= 2 { eqBands[1] = max(-24, min(24, vals[1])) }
    if vals.count >= 3 { eqBands[2] = max(-24, min(24, vals[2])) }
    i += 2
  }
  else if args[i] == "--mute-ranges", i + 1 < args.count {
    for seg in args[i + 1].split(separator: ",") {
      let parts = seg.split(separator: "-").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
      if parts.count == 2 && parts[1] > parts[0] { muteRanges.append((parts[0], parts[1])) }
    }
    i += 2
  }
  else if args[i] == "--output-device", i + 1 < args.count { outputDeviceQuery = args[i + 1]; i += 2 }
  else { fail(2, "unknown argument \(args[i])") }
}
if pids.isEmpty { fail(2, "give at least one --pid") }
guard supported else { fail(3, "hearing one app needs macOS 14.2 or later (this is \(osv.majorVersion).\(osv.minorVersion))") }

// ---- the app's audio process objects ------------------------------------------

func processObject(for pid: pid_t) -> AudioObjectID? {
  var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
                                           mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var qualifier = pid
  var object = AudioObjectID(kAudioObjectUnknown)
  var size = UInt32(MemoryLayout<AudioObjectID>.size)
  let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address,
                                          UInt32(MemoryLayout<pid_t>.size), &qualifier, &size, &object)
  return status == noErr && object != kAudioObjectUnknown ? object : nil
}

func findAudioDeviceID(matching query: String) -> AudioObjectID? {
  var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices,
                                           mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr else { return nil }
  let count = Int(size) / MemoryLayout<AudioObjectID>.size
  var ids = [AudioObjectID](repeating: AudioObjectID(kAudioObjectUnknown), count: count)
  guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &ids) == noErr else { return nil }
  let needle = query.lowercased()
  for id in ids {
    var nameAddr = AudioObjectPropertyAddress(mSelector: kAudioObjectPropertyName,
                                              mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var cfName: Unmanaged<CFString>? = nil
    var nameSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    if AudioObjectGetPropertyData(id, &nameAddr, 0, nil, &nameSize, &cfName) == noErr,
       let name = cfName?.takeRetainedValue() as String?,
       name.lowercased().contains(needle) {
      return id
    }
  }
  return nil
}

let objects = pids.compactMap(processObject(for:))
if objects.isEmpty { fail(4, "none of those processes has played sound yet; start playback and try again") }

// ---- the tap and its private aggregate device ---------------------------------

func systemOutputUID() -> String? {
  var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultSystemOutputDevice,
                                           mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var device = AudioObjectID(kAudioObjectUnknown)
  var size = UInt32(MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device) == noErr else { return nil }
  address.mSelector = kAudioDevicePropertyDeviceUID
  var uid: Unmanaged<CFString>? = nil
  size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &uid) == noErr, let s = uid?.takeRetainedValue() else { return nil }
  return s as String
}

let tapDescription = CATapDescription(stereoMixdownOfProcesses: objects)
tapDescription.uuid = UUID()
tapDescription.isPrivate = true
tapDescription.muteBehavior = muteOriginal ? .mutedWhenTapped : .unmuted
tapDescription.name = "Morse"

var tapID = AudioObjectID(kAudioObjectUnknown)
let tapStatus = AudioHardwareCreateProcessTap(tapDescription, &tapID)
if tapStatus != noErr || tapID == kAudioObjectUnknown {
  fail(5, "macOS refused the audio tap (\(tapStatus)); allow Morse in System Settings › Privacy & Security › Screen & System Audio Recording")
}

var formatAddress = AudioObjectPropertyAddress(mSelector: kAudioTapPropertyFormat, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
var tapFormat = AudioStreamBasicDescription()
var formatSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
if AudioObjectGetPropertyData(tapID, &formatAddress, 0, nil, &formatSize, &tapFormat) != noErr {
  AudioHardwareDestroyProcessTap(tapID)
  fail(6, "couldn't read the tap's audio format")
}

var aggregate: [String: Any] = [
  kAudioAggregateDeviceNameKey: "Morse",
  kAudioAggregateDeviceUIDKey: "dev.morse.audio-tap.\(UUID().uuidString)",
  kAudioAggregateDeviceIsPrivateKey: true,
  kAudioAggregateDeviceIsStackedKey: false,
  kAudioAggregateDeviceTapAutoStartKey: true,
  kAudioAggregateDeviceTapListKey: [[kAudioSubTapDriftCompensationKey: true, kAudioSubTapUIDKey: tapDescription.uuid.uuidString]],
]
if let output = systemOutputUID() {
  aggregate[kAudioAggregateDeviceMainSubDeviceKey] = output
  aggregate[kAudioAggregateDeviceSubDeviceListKey] = [[kAudioSubDeviceUIDKey: output]]
}
var deviceID = AudioObjectID(kAudioObjectUnknown)
if AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &deviceID) != noErr {
  AudioHardwareDestroyProcessTap(tapID)
  fail(6, "couldn't make the private audio device for the tap")
}

guard let inFormat = AVAudioFormat(streamDescription: &tapFormat),
      let outFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true),
      let converter = AVAudioConverter(from: inFormat, to: outFormat) else {
  AudioHardwareDestroyAggregateDevice(deviceID); AudioHardwareDestroyProcessTap(tapID)
  fail(6, "couldn't convert the tap's audio")
}

let out = FileHandle.standardOutput
let queue = DispatchQueue(label: "dev.morse.audio-tap")
var procID: AudioDeviceIOProcID? = nil
var stopping = false
let startedAt = Date()

// ---- optional real-time DSP replay engine (gain + 3-band EQ + pitch/rate + virtual device routing) ----

var replayEngine: AVAudioEngine? = nil
var replayPlayer: AVAudioPlayerNode? = nil
var replayPitch: AVAudioUnitTimePitch? = nil
var replayEq: AVAudioUnitEQ? = nil
var liveMuted = false

func configureEq(_ eq: AVAudioUnitEQ, gains: [Float]) {
  let freqs: [Float] = [100.0, 1000.0, 8000.0]
  let types: [AVAudioUnitEQFilterType] = [.lowShelf, .parametric, .highShelf]
  for idx in 0..<min(3, eq.bands.count) {
    eq.bands[idx].filterType = types[idx]
    eq.bands[idx].frequency = freqs[idx]
    eq.bands[idx].bandwidth = 1.0
    eq.bands[idx].gain = idx < gains.count ? gains[idx] : 0.0
    eq.bands[idx].bypass = false
  }
}

if replayOutput {
  let engine = AVAudioEngine()
  let player = AVAudioPlayerNode()
  let timePitch = AVAudioUnitTimePitch()
  let eq = AVAudioUnitEQ(numberOfBands: 3)
  timePitch.pitch = pitchCents
  timePitch.rate = playbackRate
  configureEq(eq, gains: eqBands)

  if let query = outputDeviceQuery, let targetDev = findAudioDeviceID(matching: query),
     let audioUnit = engine.outputNode.audioUnit {
    var devId = targetDev
    AudioUnitSetProperty(audioUnit, kAudioOutputUnitProperty_CurrentDevice,
                         kAudioUnitScope_Global, 0, &devId, UInt32(MemoryLayout<AudioObjectID>.size))
  }

  engine.attach(player)
  engine.attach(timePitch)
  engine.attach(eq)
  engine.connect(player, to: timePitch, format: inFormat)
  engine.connect(timePitch, to: eq, format: inFormat)
  engine.connect(eq, to: engine.mainMixerNode, format: inFormat)
  engine.mainMixerNode.outputVolume = replayGain
  do {
    try engine.start()
    player.play()
    replayEngine = engine
    replayPlayer = player
    replayPitch = timePitch
    replayEq = eq
  } catch {
    AudioHardwareDestroyAggregateDevice(deviceID); AudioHardwareDestroyProcessTap(tapID)
    fail(6, "couldn't start filtered audio replay: \(error.localizedDescription)")
  }
}

func inMuteRange(_ sec: Double) -> Bool {
  for (s, e) in muteRanges {
    if sec >= s && sec <= e { return true }
  }
  return false
}

func cleanup(_ code: Int32) -> Never {
  stopping = true
  replayPlayer?.stop()
  replayEngine?.stop()
  if let p = procID { AudioDeviceStop(deviceID, p); AudioDeviceDestroyIOProcID(deviceID, p) }
  AudioHardwareDestroyAggregateDevice(deviceID)
  AudioHardwareDestroyProcessTap(tapID)
  exit(code)
}

let ioStatus = AudioDeviceCreateIOProcIDWithBlock(&procID, deviceID, queue) { _, inputData, _, _, _ in
  if stopping { return }
  guard let input = AVAudioPCMBuffer(pcmFormat: inFormat, bufferListNoCopy: inputData, deallocator: nil), input.frameLength > 0 else { return }
  if let player = replayPlayer {
    let elapsed = Date().timeIntervalSince(startedAt)
    if let eng = replayEngine {
      eng.mainMixerNode.outputVolume = (liveMuted || inMuteRange(elapsed)) ? 0.0 : replayGain
    }
    if let copy = AVAudioPCMBuffer(pcmFormat: inFormat, frameCapacity: input.frameLength) {
      copy.frameLength = input.frameLength
      let srcList = input.audioBufferList.pointee
      let dstList = copy.mutableAudioBufferList.pointee
      if let s = srcList.mBuffers.mData, let d = dstList.mBuffers.mData {
        memcpy(d, s, Int(min(srcList.mBuffers.mDataByteSize, dstList.mBuffers.mDataByteSize)))
      }
      player.scheduleBuffer(copy, completionHandler: nil)
    }
    return
  }
  let capacity = AVAudioFrameCount(Double(input.frameLength) * outFormat.sampleRate / inFormat.sampleRate) + 32
  guard let output = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: capacity) else { return }
  var given = false
  var error: NSError?
  converter.convert(to: output, error: &error) { _, status in
    if given { status.pointee = .noDataNow; return nil }
    given = true
    status.pointee = .haveData
    return input
  }
  if error != nil || output.frameLength == 0 { return }
  let bytes = Int(output.frameLength) * MemoryLayout<Int16>.size
  guard let samples = output.int16ChannelData?[0] else { return }
  do { try out.write(contentsOf: Data(bytes: samples, count: bytes)) } catch { cleanup(0) }
}
if ioStatus != noErr || procID == nil { cleanup(6) }
if AudioDeviceStart(deviceID, procID) != noErr { cleanup(6) }

// ---- stop on a signal, or handle JSON-lines control on stdin ------------------

signal(SIGPIPE, SIG_IGN)
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
  signal(sig, SIG_IGN)
  let s = DispatchSource.makeSignalSource(signal: sig, queue: queue)
  s.setEventHandler { cleanup(0) }
  s.resume()
  signalSources.append(s)
}

DispatchQueue.global().async {
  if enableControl {
    while let line = readLine() {
      let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty { continue }
      guard let data = trimmed.data(using: .utf8),
            let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { continue }
      queue.async {
        if let g = (obj["gain"] as? NSNumber)?.floatValue { replayGain = max(0, min(8.0, g)); replayEngine?.mainMixerNode.outputVolume = liveMuted ? 0 : replayGain }
        if let m = obj["mute"] as? Bool { liveMuted = m; replayEngine?.mainMixerNode.outputVolume = liveMuted ? 0 : replayGain }
        if let p = (obj["pitch"] as? NSNumber)?.floatValue { pitchCents = max(-2400, min(2400, p)); replayPitch?.pitch = pitchCents }
        if let r = (obj["rate"] as? NSNumber)?.floatValue, r > 0 { playbackRate = max(0.25, min(4.0, r)); replayPitch?.rate = playbackRate }
        if let eqArr = obj["eq"] as? [NSNumber], let eqNode = replayEq {
          let gains = eqArr.prefix(3).map { max(-24.0, min(24.0, $0.floatValue)) }
          configureEq(eqNode, gains: gains)
        }
      }
    }
    queue.async { cleanup(0) }
  } else {
    var buf = [UInt8](repeating: 0, count: 64)
    while read(STDIN_FILENO, &buf, buf.count) > 0 {}
    queue.async { cleanup(0) }
  }
}

dispatchMain()
