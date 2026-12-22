// Local Apple Screen Sharing client. No host, port, user name or password in argv.
// stdout = one JSON header per line followed by exactly "bytes" bytes of binary.
import CoreGraphics
import Darwin
import Foundation
import VideoToolbox
import zlib

private let maxPacket = 2 * 1024 * 1024
private let outputLock = NSLock()
private let commandLock = NSLock()
private func emit(_ metadata: [String: Any], _ data: Data = Data()) {
    var header = metadata
    header["bytes"] = data.count
    guard var line = try? JSONSerialization.data(withJSONObject: header) else { _exit(1) }
    line.append(10)
    outputLock.lock()
    defer { outputLock.unlock() }
    do {
        try FileHandle.standardOutput.write(contentsOf: line)
        if !data.isEmpty { try FileHandle.standardOutput.write(contentsOf: data) }
    } catch { _exit(0) }
}

private enum EncoderStage: String {
    case create, checked, encode, packetize
    case idrTimeout = "idr_timeout"
}

private func fail(_ reason: String, stage: EncoderStage? = nil, osStatus: OSStatus? = nil) -> Never {
    var header: [String: Any] = ["type": "error", "code": reason]
    if let stage { header["stage"] = stage.rawValue }
    if let osStatus { header["osStatus"] = osStatus }
    emit(header)
    _exit(1)
}

private func now() -> Double { ProcessInfo.processInfo.systemUptime }
private func word(_ x: Int) -> [UInt8] { [UInt8(truncatingIfNeeded: x >> 8), UInt8(truncatingIfNeeded: x)] }
private func long(_ x: Int) -> [UInt8] { word(x >> 16) + word(x) }
private func number(_ bytes: Data, _ at: Int, _ count: Int) -> Int {
    var value = 0
    for i in at..<(at + count) { value = value << 8 | Int(bytes[i]) }
    return value
}
private func readExact(_ fd: Int32, _ dest: UnsafeMutableRawPointer, _ size: Int) {
    var offset = 0
    while offset < size {
        let n = Darwin.read(fd, dest.advanced(by: offset), size - offset)
        if n < 0 && errno == EINTR { continue }
        guard n > 0 else { fail("disconnected") }
        offset += n
    }
}
private func readData(_ fd: Int32, _ size: Int) -> Data {
    guard size >= 0 && size <= maxPacket else { fail("protocol") }
    var data = Data(count: size)
    if size > 0 { data.withUnsafeMutableBytes { readExact(fd, $0.baseAddress!, size) } }
    return data
}
private func checked(_ status: OSStatus, stage: EncoderStage = .checked) {
    if status != noErr { fail("encoder_unavailable", stage: stage, osStatus: status) }
}

private func consoleState() -> (uuid: String, locked: Bool)? {
#if RFB_SOCKETPAIR_TEST
    // Only the socketpair test build can supply a synthetic console dictionary.
    guard let path = CommandLine.arguments.dropFirst().first else { return ("fixture", false) }
    guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
          let state = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    else { return nil }
    let user = "fixture"
#else
    guard let state = CGSessionCopyCurrentDictionary() as? [String: Any] else { return nil }
    let user = NSUserName()
#endif
    guard state["kCGSSessionOnConsoleKey"] as? Bool == true,
          state["kCGSessionLoginDoneKey"] as? Bool == true,
          state["kCGSSessionUserNameKey"] as? String == user,
          let uuid = state["CGSSessionUniqueSessionUUID"] as? String, !uuid.isEmpty
    else { return nil }
    return (uuid, state["CGSSessionScreenIsLocked"] as? Bool == true)
}

// The encoder is synchronous at the framebuffer boundary. One mutable RFB
// surface, one scaled image and one in-flight AU, even with a slow stdout.
private func buffer(_ width: Int, _ height: Int, _ type: OSType) -> CVPixelBuffer {
    var image: CVPixelBuffer?
    let options = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary] as CFDictionary
    checked(CVPixelBufferCreate(nil, width, height, type, options, &image))
    guard let image else { fail("encoder_unavailable", stage: .create) }
    return image
}

private enum EncodeResult: Equatable {
    case emitted, dropped, failed(OSStatus)
}

private struct EncoderRecovery {
    private(set) var needsIDR = true
    private var failures = 0
    private var droppedIDRSince: Double?

    mutating func record(_ result: EncodeResult, requestedIDR: Bool, at time: Double) {
        // Preserve an outstanding request, but never turn a missed P frame
        // into a costly forced IDR while rate control is already saturated.
        needsIDR = requestedIDR && result != .emitted
        switch result {
        case .emitted:
            failures = 0
            droppedIDRSince = nil
        case .dropped:
            failures = 0
            guard requestedIDR else { return }
            let since = droppedIDRSince ?? time
            droppedIDRSince = since
            if time - since >= 5 {
                fail("encoder_unavailable", stage: .idrTimeout, osStatus: noErr)
            }
        case .failed(let status):
            failures += 1
            if failures >= 3 { fail("encoder_unavailable", stage: .encode, osStatus: status) }
        }
    }
}

private final class Encoder {
    private static let frameRate = 60
    private let session: VTCompressionSession
    private let transfer: VTPixelTransferSession
    private let image: CVPixelBuffer
    let generation: Int
    private let hardware: Bool
    private let width: Int
    private let height: Int
    private var last = 0.0
    private var pts: Int64 = 0
    private var recovery = EncoderRecovery()
    var interval: Double { 1 / Double(Self.frameRate) }

    init(_ w: Int, _ h: Int, hd: Bool, generation: Int = 0, smoke: Bool = false) {
        self.generation = generation
        let ratio = min(1, min((hd ? 1920.0 : 1280.0) / Double(max(w,h)), (hd ? 1080.0 : 720.0) / Double(min(w,h))))
        width = max(2, Int(Double(w) * ratio) & ~1)
        height = max(2, Int(Double(h) * ratio) & ~1)
        image = buffer(width, height, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)
        var converter: VTPixelTransferSession?
        checked(VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &converter))
        transfer = converter!
        var encoder: VTCompressionSession?
        var settings: [CFString: Any] = [
            kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true
        ]
        if #available(macOS 12, *) {
            settings[kVTVideoEncoderSpecification_EnableLowLatencyRateControl] = true
        }
        func create(_ x: Int, _ y: Int, _ spec: CFDictionary?) -> OSStatus {
            VTCompressionSessionCreate(allocator: nil, width: Int32(x), height: Int32(y),
                codecType: kCMVideoCodecType_H264, encoderSpecification: spec,
                imageBufferAttributes: nil, compressedDataAllocator: nil,
                outputCallback: nil, refcon: nil, compressionSessionOut: &encoder)
        }
        // A virtual CI runner may have no hardware. Never silently use software in production.
        let status = create(width, height, settings as CFDictionary)
        if status != noErr && smoke { checked(create(width, height, nil), stage: .create) }
        else { checked(status, stage: .create) }
        session = encoder!

        func set(_ key: CFString, _ value: CFTypeRef) {
            checked(VTSessionSetProperty(encoder!, key: key, value: value))
        }
        set(kVTCompressionPropertyKey_RealTime, kCFBooleanTrue)
        set(kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse)
        set(kVTCompressionPropertyKey_AverageBitRate, NSNumber(value: hd ? 3_500_000 : 1_500_000))
        set(kVTCompressionPropertyKey_ExpectedFrameRate, NSNumber(value: Self.frameRate))
        // Route changes and slow receivers explicitly request fresh keyframes.
        // Keep a finite GOP for MSE eviction without a burst every two seconds.
        set(kVTCompressionPropertyKey_MaxKeyFrameInterval, NSNumber(value: Self.frameRate * 10))
        checked(VTCompressionSessionPrepareToEncodeFrames(encoder!))
        // Apple's low-latency RTVC encoder can return kVTPropertyNotSupportedErr
        // for UsingHardwareAcceleratedVideoEncoder. Check the selected encoder ID too.
        func property(_ key: CFString) -> CFTypeRef? {
            var value: Unmanaged<CFTypeRef>?
            let code = VTSessionCopyProperty(encoder!, key: key, allocator: nil, valueOut: &value)
            return code == noErr ? value?.takeRetainedValue() : nil
        }
        var list: CFArray?
        VTCopyVideoEncoderList(nil, &list)
        let encoderID = property(kVTCompressionPropertyKey_EncoderID) as? String
        let descriptor = (list as? [[String: Any]])?.first {
            encoderID != nil && $0[kVTVideoEncoderList_EncoderID as String] as? String == encoderID
        }
        hardware = (property(kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder) as? Bool)
            ?? (descriptor?[kVTVideoEncoderList_IsHardwareAccelerated as String] as? Bool)
            ?? (status == noErr)
        if !hardware && !smoke { fail("encoder_unavailable", stage: .create) }
        emit(["type": "size", "generation": generation, "width": width, "height": height, "sourceWidth": w, "sourceHeight": h, "hardware": hardware])
#if RFB_SOCKETPAIR_TEST
        if CommandLine.arguments.contains("--trace-encoder") {
            emit([
                "type": "settings", "interval": interval,
                "fps": property(kVTCompressionPropertyKey_ExpectedFrameRate) as? NSNumber ?? -1,
                "gop": property(kVTCompressionPropertyKey_MaxKeyFrameInterval) as? NSNumber ?? -1,
                "bitrate": property(kVTCompressionPropertyKey_AverageBitRate) as? NSNumber ?? -1
            ])
        }
#endif
    }

    func encode(_ source: CVPixelBuffer, force: Bool) -> EncodeResult {
        checked(VTPixelTransferSessionTransferImage(transfer, from: source, to: image))
        let start = now()
        let duration = last == 0 ? Int(interval * 1000) : max(1, min(66, Int(((start-last)*1000).rounded())))
        last = start
        pts += Int64(duration)
        let requestIDR = force || recovery.needsIDR
        let result = compress(duration: duration, requestIDR: requestIDR)
        recovery.record(result, requestedIDR: requestIDR, at: start)
#if RFB_SOCKETPAIR_TEST
        if CommandLine.arguments.contains("--trace-encoder") {
            emit(["type": "attempt", "requestedIDR": requestIDR, "dropped": result == .dropped])
        }
#endif
        return result
    }

    // One callback per submission. CompleteFrames drains it before the caller
    // reads the result or reuses the pixel buffer.
    private final class Output {
        var status: OSStatus = noErr
        var dropped = false
        var sample: CMSampleBuffer?
    }

    private func compress(duration: Int, requestIDR: Bool) -> EncodeResult {
        let options = [kVTEncodeFrameOptionKey_ForceKeyFrame: requestIDR] as CFDictionary
        let output = Output()
        var flags: VTEncodeInfoFlags = []
        let submitted = VTCompressionSessionEncodeFrame(session, imageBuffer: image,
            presentationTimeStamp: CMTime(value: pts, timescale: 1000),
            duration: CMTime(value: Int64(duration), timescale: 1000),
            frameProperties: options, infoFlagsOut: &flags) { status, info, sample in
                output.status = status
                output.dropped = info.contains(.frameDropped)
                output.sample = sample
            }
        guard submitted == noErr else { return .failed(submitted) }
        let completed = VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
        guard completed == noErr else { return .failed(completed) }
        guard output.status == noErr else { return .failed(output.status) }
        if output.dropped || flags.contains(.frameDropped) { return .dropped }
        guard let sample = output.sample, emitPacket(sample, duration: duration, needIDR: requestIDR)
        else { return .failed(noErr) }
        return .emitted
    }

    private func emitPacket(_ sample: CMSampleBuffer, duration: Int, needIDR: Bool) -> Bool {
        // Once VT has emitted a sample, future frames may reference it. Never
        // skip malformed output and carry on with a broken reference chain.
        guard let format = CMSampleBufferGetFormatDescription(sample),
              let block = CMSampleBufferGetDataBuffer(sample) else { fail("protocol", stage: .packetize) }
        var sets = 0
        var prefix: Int32 = 0
        checked(CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: 0,
            parameterSetPointerOut: nil, parameterSetSizeOut: nil, parameterSetCountOut: &sets, nalUnitHeaderLengthOut: &prefix))
        guard (1...4).contains(prefix), (2...32).contains(sets) else { fail("protocol") }
        let length = CMBlockBufferGetDataLength(block)
        guard length > 0 && length <= maxPacket else { fail("frame_too_large") }
        var avcc = Data(count: length)
        avcc.withUnsafeMutableBytes {
            checked(CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: $0.baseAddress!))
        }
        let marker: [UInt8] = [0, 0, 0, 1]
        var frame = Data(), index = 0, key = false
        while index < length {
            guard index + Int(prefix) <= length else { fail("protocol") }
            let n = number(avcc, index, Int(prefix))
            index += Int(prefix)
            guard n > 0 && n <= length - index && frame.count + 4 + n <= maxPacket else { fail("frame_too_large") }
            let kind = avcc[index] & 31
            if kind == 5 { key = true }
            if kind != 7 && kind != 8 {
                frame.append(contentsOf: marker)
                frame.append(avcc[index..<(index+n)])
            }
            index += n
        }
        guard !frame.isEmpty else { fail("protocol", stage: .packetize) }
        if needIDR && !key { return false }
        if key {
            var config = Data()
            for i in 0..<sets {
                var address: UnsafePointer<UInt8>?
                var n = 0
                checked(CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: i,
                    parameterSetPointerOut: &address, parameterSetSizeOut: &n, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil))
                guard let address, n > 0 && config.count + n + 4 <= maxPacket else { fail("protocol") }
                config.append(contentsOf: marker)
                config.append(address, count: n)
            }
            emit(["type": "configuration", "generation": generation], config)
        }
        emit(["type": "frame", "generation": generation, "keyframe": key, "durationMs": duration], frame)
        return true
    }

    deinit {
        VTCompressionSessionInvalidate(session)
        VTPixelTransferSessionInvalidate(transfer)
    }
}

private final class Screen {
    private let fd: Int32
    private var width = 0, height = 0
    private var surface: CVPixelBuffer!
    private var quality = false, paused = true, reset = false
    private var captureGeneration = 0
    private var keys = Set<Int>()
    private var mouseX = 0, mouseY = 0, buttons = 0
    private var textLimit: Int?
    private var canNotify = false
    private var pendingPaste: (Int, [UInt8], Double)?
    private let initialUUID: String?
    private var seenUnlocked: Bool

    init() {
        let initial = consoleState()
        initialUUID = initial?.uuid
        seenUnlocked = initial?.locked == false
#if RFB_SOCKETPAIR_TEST
        fd = 4 // Inherited socketpair from the synthetic test driver. Never compiled for distribution.
#else
        fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { fail("setup_required") }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = UInt16(5900).bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let result = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard result == 0 else { fail("setup_required") }
#endif
        var timeout = timeval(tv_sec: 5, tv_usec: 0)
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &yes, socklen_t(MemoryLayout<Int32>.size))
    }

    private func receive(_ n: Int) -> Data { readData(fd, n) }
    private func uint(_ n: Int) -> Int { number(receive(n), 0, n) }

    // Called under commandLock, including from the input and clipboard paths.
    // A fresh ARD login may start at the same user's lock screen. Once unlocked,
    // the next lock ends this helper and requires a fresh login.
    private func checkConsole() {
        guard let current = consoleState(), current.uuid == initialUUID,
              !(current.locked && seenUnlocked) else { fail("locked") }
        if !current.locked { seenUnlocked = true }
    }

    private func send(_ bytes: [UInt8]) {
        bytes.withUnsafeBytes { raw in
            var offset = 0
            while offset < raw.count {
                let n = Darwin.write(fd, raw.baseAddress!.advanced(by: offset), raw.count - offset)
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { fail("disconnected") }
                offset += n
            }
        }
    }

    func authenticate(probe: Bool) {
        guard let version = String(data: receive(12), encoding: .ascii),
              ["RFB 003.889\n", "RFB 003.008\n"].contains(version) else { fail("unsupported_server") }
        send(Array("RFB 003.008\n".utf8))
        let types = receive(uint(1))
        guard types.contains(30) else { fail("unsupported_server") }
        if probe {
            emit(["type": "probe", "username": NSUserName(), "canObserveLock": false])
            return
        }
        commandLock.withLock { checkConsole() }
        send([30])
        let generator = uint(2), length = uint(2)
        guard generator >= 2 && (64...512).contains(length) else { fail("unsupported_server") }
        // Use the host's Node crypto implementation. Only the wire response
        // (encrypted ARD credentials + public key) enters this one-shot pipe.
        emit(["type": "challenge", "generator": generator], receive(2 * length))
        var answer = readData(3, 128 + length)
        Darwin.close(3)
        commandLock.withLock { checkConsole() }
        send(Array(answer))
        answer.resetBytes(in: 0..<answer.count)
        guard uint(4) == 0 else { fail("auth_failed") }
        send([1]) // shared ClientInit must not disconnect another screen-sharing user
        let w = uint(2), h = uint(2)
        _ = receive(16)
        _ = receive(uint(4))
        resize(w, h)
        send([0,0,0,0,32,24,0,1,0,255,0,255,0,255,16,8,0,0,0,0])
        send([2,0,0,4] + long(0) + long(-223) + long(-224) + long(0xc0a1e5ce))
        commandLock.withLock { checkConsole() }
        emit(["type": "ready"])
    }

    private func resize(_ w: Int, _ h: Int) {
        guard w >= 2, h >= 2, w * h <= 36_000_000 else { fail("protocol") }
        commandLock.lock()
        release()
        width = w
        height = h
        surface = buffer(w, h, kCVPixelFormatType_32BGRA)
        // An incremental rectangle must never reveal uninitialised surface bytes.
        checked(CVPixelBufferLockBaseAddress(surface, []))
        memset(CVPixelBufferGetBaseAddress(surface), 0, CVPixelBufferGetBytesPerRow(surface) * h)
        checked(CVPixelBufferUnlockBaseAddress(surface, []))
        commandLock.unlock()
    }

    private func key(_ symbol: Int, down: Bool) {
        if down { keys.insert(symbol) } else { keys.remove(symbol) }
        send([4, down ? 1 : 0, 0, 0] + long(symbol))
    }

    private func chord(_ symbols: [Int]) {
        let added = symbols.filter { !keys.contains($0) }
        for k in added { key(k, down: true) }
        for k in added.reversed() { key(k, down: false) }
    }

    private func point(_ mask: Int) {
        send([5, UInt8(mask)] + word(mouseX) + word(mouseY))
    }

    private func release() {
        for k in Array(keys) { key(k, down: false) }
        if buttons != 0 { buttons = 0; point(0) }
        if let pendingPaste { ack(pendingPaste.0, false) }
        pendingPaste = nil
    }

    // Never wait on a stalled framebuffer read, output pipe or RFB server
    // during termination. TCP closure is the final release barrier.
    func stop() -> Never {
        DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(100)) { _exit(0) }
        commandLock.lock()
        pendingPaste = nil
        release()
        commandLock.unlock()
        _exit(0)
    }

    private func ack(_ id: Int, _ ok: Bool) {
        emit(["type":"ack", "serial":id, "ok":ok])
    }

    private func cut(_ bytes: [UInt8], extended: Bool) {
        send([6,0,0,0] + long(extended ? -bytes.count : bytes.count) + bytes)
    }

    // Never sync the host clipboard back to a viewer. Only consume the protocol
    // capability / request bits, and only publish an explicitly confirmed paste.
    private func serverClipboard() {
        _ = receive(3)
        let signed = Int(Int32(truncatingIfNeeded: uint(4)))
        // Do not materialise unsolicited ServerCutText. The two fields we need
        // are the extended flags and (only for Caps) the text byte limit.
        var remaining = abs(signed)
        guard remaining <= 64 * 1024 * 1024 else { fail("protocol") }
        var flags = 0, limit: Int?
        if signed <= -4 {
            flags = uint(4)
            remaining -= 4
            if flags & 0x01000001 == 0x01000001 && remaining >= 4 {
                limit = uint(4)
                remaining -= 4
            }
        }
        if remaining > 0 {
            var scratch = [UInt8](repeating: 0, count: min(remaining, 8192))
            scratch.withUnsafeMutableBytes { bytes in
                while remaining > 0 {
                    let n = min(remaining, bytes.count)
                    readExact(fd, bytes.baseAddress!, n)
                    remaining -= n
                }
                memset(bytes.baseAddress!, 0, bytes.count)
            }
        }
        guard flags != 0 else { return }
        commandLock.lock()
        defer { commandLock.unlock() }
        checkConsole()
        if flags & 0x01000000 != 0 {
            canNotify = flags & 0x08000000 != 0
            textLimit = flags & 0x10000001 == 0x10000001 ? limit : nil
            // Caps advertises actions we will *receive*: text requests only.
            cut(long(0x03000001) + long(0), extended: true)
            emit(["type":"clipboard", "utf8": textLimit != nil && (textLimit! > 0 || canNotify)])
        } else if flags == 0x02000001, signed == -4, let paste = pendingPaste {
            pendingPaste = nil
            guard now() < paste.2, !paused
            else { ack(paste.0, false); return }
            cut(paste.1, extended: true)
            chord([0xffe7, 0x76])
            ack(paste.0, true)
        }
    }

    private func paste(_ text: String, serial: Int) {
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of:"\r",with:"\n")
        if let limit = textLimit {
            let utf8 = Array(normalized.replacingOccurrences(of: "\n", with: "\r\n").utf8) + [UInt8(0)]
            let payload = long(utf8.count) + utf8
            var size = compressBound(uLong(payload.count))
            var compressed = [UInt8](repeating: 0, count: Int(size))
            guard compress2(&compressed, &size, payload, uLong(payload.count), Z_BEST_SPEED) == Z_OK else { ack(serial, false); return }
            let body = long(0x10000001) + Array(compressed.prefix(Int(size)))
            if utf8.count > limit {
                guard canNotify && pendingPaste == nil else { ack(serial, false); return }
                pendingPaste = (serial, body, now() + 1.0)
                cut(long(0x08000001), extended: true)
                return
            }
            cut(body, extended: true)
        } else {
            guard let latin = normalized.data(using: .isoLatin1) else { ack(serial, false); return }
            cut(Array(latin), extended: false)
        }
        chord([0xffe7, 0x76])
        ack(serial, true)
    }

    func command(_ command: [String: Any]) {
        commandLock.lock()
        defer { commandLock.unlock() }
        checkConsole()
        switch command["type"] as? String {
        case "capture":
            captureGeneration = command["generation"] as? Int ?? captureGeneration + 1
            quality = command["hd"] as? Bool == true
            paused = false
            reset = true
        case "resync": reset = true
        case "pause": paused = true; release()
        case "input":
            guard let input = command["input"] as? [String: Any], let serial = command["serial"] as? Int else { return }
            if input["kind"] as? String == "release" { release(); ack(serial, true); return }
            guard !paused && width > 0 else { ack(serial, false); return }
            switch input["kind"] as? String {
            case "pointer":
                let x = input["x"] as? Double ?? 0, y = input["y"] as? Double ?? 0
                mouseX = Int((min(1, max(0,x)) * Double(width - 1)).rounded())
                mouseY = Int((min(1, max(0,y)) * Double(height - 1)).rounded())
                buttons = (input["buttons"] as? Int ?? 0) & 7
                if let wheel = input["wheel"] as? Int, wheel != 0 { point(buttons | (wheel < 0 ? 8 : 16)) }
                point(buttons)
            case "key":
                guard let symbol = input["keysym"] as? Int else { ack(serial, false); return }
                key(symbol, down: input["down"] as? Bool == true)
            case "shortcut":
                guard let chordKeys = input["keys"] as? [Int] else { ack(serial, false); return }
                chord(chordKeys)
            case "text":
                guard let text = input["text"] as? String else { ack(serial, false); return }
                if input["clipboard"] as? Bool == true { paste(text, serial: serial); return }
                guard text.unicodeScalars.allSatisfy({ (32...126).contains($0.value) || (160...255).contains($0.value) }) else { ack(serial, false); return }
                for scalar in text.unicodeScalars { chord([Int(scalar.value)]) }
            default: ack(serial, false); return
            }
            ack(serial, true)
        default: break
        }
    }

    private func updateRequest(full: Bool) {
        commandLock.lock()
        defer { commandLock.unlock() }
        send([3,full ? 0 : 1,0,0,0,0] + word(width) + word(height))
    }

    private func readUpdate() -> (dirty: Bool, resized: Bool) {
        _ = uint(1)
        var dirty = false
        for _ in 0..<uint(2) {
            let header = receive(12)
            let x = number(header,0,2), y = number(header,2,2)
            let w = number(header,4,2), h = number(header,6,2)
            let encoding = Int32(truncatingIfNeeded: number(header,8,4))
            if encoding == -224 { break }
            if encoding == -223 { resize(w,h); return (false, true) }
            guard encoding == 0, x+w <= width, y+h <= height else { fail("protocol") }
            if w == 0 || h == 0 { continue }
            checked(CVPixelBufferLockBaseAddress(surface, []))
            let stride = CVPixelBufferGetBytesPerRow(surface)
            let base = CVPixelBufferGetBaseAddress(surface)!.advanced(by: y*stride + x*4)
            if w*4 == stride { readExact(fd, base, stride*h) }
            else {
                for row in 0..<h { readExact(fd, base.advanced(by: row*stride), w*4) }
            }
            checked(CVPixelBufferUnlockBaseAddress(surface, []))
            dirty = true
        }
        return (dirty, false)
    }

    func run() -> Never {
        var encoder: Encoder?
        var hd = false, waiting = false, dirty = false, force = false, needFull = true
        var lastConsole = 0.0, nextFrame = 0.0
        var hasSurface = false
        while true {
            let time = now()
            commandLock.lock()
            if time - lastConsole >= 0.5 {
                checkConsole()
                lastConsole = time
            }
            let stopped = paused, high = quality, refresh = reset, generation = captureGeneration
            reset = false
            if let paste = pendingPaste, time >= paste.2 {
                pendingPaste = nil
                ack(paste.0,false)
            }
            commandLock.unlock()
            if stopped {
                encoder = nil
                needFull = true
                dirty = false
            } else {
                if encoder?.generation != generation || hd != high {
                    hd = high
#if RFB_SOCKETPAIR_TEST
                    encoder = Encoder(width, height, hd: hd, generation: generation, smoke: true)
#else
                    encoder = Encoder(width, height, hd: hd, generation: generation)
#endif
                    force = true
                }
                if refresh { force = true }
                if needFull || (!waiting && time >= nextFrame) {
                    updateRequest(full: needFull)
                    waiting = true
                    if needFull { needFull = false; hasSurface = false; dirty = false; nextFrame = time }
                }
                if (dirty || force) && time >= nextFrame && hasSurface {
                    let result = encoder!.encode(surface, force: force)
                    // Encoder retains any outstanding IDR request. Retry the latest
                    // surface even if this was the last change before a static screen.
                    force = false
                    dirty = result != .emitted
                    // Pace against the previous deadline, not the late poll wake.
                    // Reset after an idle period instead of sending catch-up bursts.
                    let step = encoder!.interval
                    nextFrame = (time - nextFrame > step / 2 ? time : nextFrame) + step
                }
            }
            var p = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            let delay = stopped ? 100 : waiting ? 16 : max(1, min(16, Int((nextFrame - now())*1000)))
            let result = poll(&p, 1, Int32(delay))
            if result == 0 || (result < 0 && errno == EINTR) { continue }
            guard result > 0 && p.revents & Int16(POLLIN) != 0 else { fail("disconnected") }
            switch uint(1) {
            case 0:
                let update = readUpdate()
                waiting = false
                if update.resized {
                    encoder = nil
                    needFull = true
                    dirty = false
                } else if update.dirty {
                    dirty = true
                    hasSurface = true
                } else if !dirty && !force {
                    // Some RFB servers respond immediately with empty updates.
                    nextFrame = max(nextFrame, now() + (encoder?.interval ?? 0.1))
                }
            case 2: break
            case 3: serverClipboard()
            default: fail("protocol")
            }
        }
    }
}

signal(SIGPIPE, SIG_IGN)
private let mode = CommandLine.arguments.dropFirst().first
#if RFB_SOCKETPAIR_TEST
// Deterministic policy checks also run on CI hosts without a hardware encoder.
if mode == "--test-recovery" {
    var recovery = EncoderRecovery()
    for (second, step) in CommandLine.arguments.dropFirst(2).enumerated() {
        let requestIDR = recovery.needsIDR || step == "resync"
        let result: EncodeResult = step == "frame" ? .emitted : step == "error" ? .failed(kVTInvalidSessionErr) : .dropped
        recovery.record(result, requestedIDR: requestIDR, at: Double(second))
        emit(["type": "recovery", "needsIDR": recovery.needsIDR])
    }
    _exit(0)
}
#endif
if mode == "--smoke" || mode == "--hardware-smoke" {
    let image = buffer(1280, 800, kCVPixelFormatType_32BGRA)
    checked(CVPixelBufferLockBaseAddress(image, []))
    memset(CVPixelBufferGetBaseAddress(image), 128, CVPixelBufferGetBytesPerRow(image)*800)
    checked(CVPixelBufferUnlockBaseAddress(image, []))
    let enc = Encoder(1280, 800, hd: true, smoke: mode == "--smoke")
    for force in [true, false, true] {
        let deadline = now() + 5
        while enc.encode(image, force: force) != .emitted {
            if now() >= deadline { fail("encoder_unavailable", stage: .encode) }
            Thread.sleep(forTimeInterval: enc.interval)
        }
    }
    emit(["type": "complete"])
} else if mode == "--probe" {
    Screen().authenticate(probe: true)
} else {
    // stdin is a lifetime pipe. Run its reader independently of both the
    // framebuffer reader and encoder so an abruptly killed parent cannot orphan us.
    let commands = DispatchQueue(label: "desktop.commands")
    let screen = mode == "--eof-smoke" ? nil : Screen()
    signal(SIGTERM, SIG_IGN)
    let termination = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    termination.setEventHandler { screen?.stop(); _exit(0) }
    termination.resume()
    Thread.detachNewThread {
        while let line = readLine() {
            guard let value = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { _exit(1) }
            commands.async { screen?.command(value) }
        }
        screen?.stop()
        _exit(0)
    }
    if let screen {
        screen.authenticate(probe: false)
        screen.run()
    } else {
        emit(["type": "waiting"])
        while true { Darwin.pause() }
    }
}
