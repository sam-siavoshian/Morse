// morse-audio-tap: what one app plays, as a person would hear it.
//
// A Core Audio process tap (macOS 14.2+) on the app's processes: only their
// output, mixed to stereo, never muted for the person. The tap sits in a
// private aggregate device; its audio is converted to 16 kHz mono signed
// 16-bit little-endian PCM and written to stdout, raw, until SIGTERM, SIGINT
// or stdin closes. No file is written. No other app is heard. Nothing touches
// the app's files, keys or decoding: this is the sound after the app played it.
//
//   morse-audio-tap --pid <pid> [--pid <pid> ...]   stream PCM on stdout
//   morse-audio-tap --check                         {"supported":bool,"macos":"x.y.z"} on stdout, no prompt
//   morse-audio-tap --help
//
// Exit codes: 0 stopped, 2 bad arguments, 3 this macOS can't, 4 none of those
// processes has played sound yet, 5 the tap was refused (most often: the
// "System Audio Recording Only" permission isn't given), 6 an audio device error.
// The first tap asks macOS for that permission; the person allows it once in
// System Settings › Privacy & Security › Screen & System Audio Recording.

import Foundation
import CoreAudio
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
  print("usage: morse-audio-tap --pid <pid> [--pid <pid> ...] | --check")
  exit(args.isEmpty ? 2 : 0)
}
if args.contains("--check") {
  print("{\"supported\":\(supported),\"macos\":\"\(osv.majorVersion).\(osv.minorVersion).\(osv.patchVersion)\"}")
  exit(0)
}

var pids: [pid_t] = []
var i = 0
while i < args.count {
  if args[i] == "--pid", i + 1 < args.count, let p = Int32(args[i + 1]), p > 0 { pids.append(p); i += 2 }
  else { fail(2, "unknown argument \(args[i]); usage: --pid <pid> [--pid <pid> ...] | --check") }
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
tapDescription.muteBehavior = .unmuted // the person keeps hearing the app as before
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

// ---- 16 kHz mono s16le out ------------------------------------------------------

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

func cleanup(_ code: Int32) -> Never {
  stopping = true
  if let p = procID { AudioDeviceStop(deviceID, p); AudioDeviceDestroyIOProcID(deviceID, p) }
  AudioHardwareDestroyAggregateDevice(deviceID)
  AudioHardwareDestroyProcessTap(tapID)
  exit(code)
}

let ioStatus = AudioDeviceCreateIOProcIDWithBlock(&procID, deviceID, queue) { _, inputData, _, _, _ in
  if stopping { return }
  guard let input = AVAudioPCMBuffer(pcmFormat: inFormat, bufferListNoCopy: inputData, deallocator: nil), input.frameLength > 0 else { return }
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
  // A reader that went away ends the tap (SIGPIPE is ignored below, so write throws instead).
  do { try out.write(contentsOf: Data(bytes: samples, count: bytes)) } catch { cleanup(0) }
}
if ioStatus != noErr || procID == nil { cleanup(6) }
if AudioDeviceStart(deviceID, procID) != noErr { cleanup(6) }

// ---- stop on a signal, or when stdin closes (the parent went away) ---------------

signal(SIGPIPE, SIG_IGN)
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
  signal(sig, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
  source.setEventHandler { cleanup(0) }
  source.resume()
  signalSources.append(source)
}
DispatchQueue.global().async {
  while true {
    let chunk = FileHandle.standardInput.availableData
    if chunk.isEmpty { DispatchQueue.main.async { cleanup(0) }; return }
  }
}
dispatchMain()
