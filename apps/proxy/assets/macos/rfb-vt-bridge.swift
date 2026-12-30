// Local Apple Screen Sharing client. No host, port, user name or password in argv.
// stdout or authenticated GUI socket = JSON line followed by "bytes" bytes of binary.
#if !RFB_SOCKETPAIR_TEST
import AppKit
import IOKit.pwr_mgt
#endif
import CoreGraphics
import Darwin
import Foundation
import VideoToolbox
import zlib

// The LaunchDaemon cannot pass inherited descriptors through launchctl.
// Authenticate the per-launch socket before reaching Screen or reading RFB.
private func unixSocket(_ path: String) -> Int32 {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0, path.utf8.count < 100 else { _exit(1) }
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: path.utf8) }
    let result = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    var yes: Int32 = 1
    guard result == 0, setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes,
                                 socklen_t(MemoryLayout<Int32>.size)) == 0 else { _exit(1) }
    return fd
}

private func writeExact(_ fd: Int32, _ bytes: UnsafeRawBufferPointer) -> Bool {
    var offset = 0
    while offset < bytes.count {
        let n = Darwin.write(fd, bytes.baseAddress!.advanced(by: offset), bytes.count - offset)
        if n < 0 && errno == EINTR { continue }
        guard n > 0 else { return false }
        offset += n
    }
    return true
}

private final class AquaChannel {
    private struct Bootstrap: Decodable {
        let socketPath: String
        let parentPid: pid_t
        let nonce: String
    }

    static func openIfRequested() -> AquaChannel? {
        var args = CommandLine.arguments.dropFirst()
        guard args.contains("--bootstrap") else { return nil }
#if RFB_SOCKETPAIR_TEST
        // The test build alone accepts a synthetic console as the first argument.
        if args.first?.hasPrefix("/") == true { args.removeFirst() }
#endif
        guard args.count == 2, args.first == "--bootstrap",
              let path = args.last, path.hasPrefix("/") else { _exit(1) }
        alarm(5)
        guard let record = consume(path) else { _exit(1) }
        let channel = AquaChannel(record)
        alarm(0)
        return channel
    }

    private static func owned(_ info: stat, _ kind: mode_t, _ mode: mode_t) -> Bool {
        info.st_uid == getuid() && (info.st_mode & S_IFMT) == kind && (info.st_mode & 0o7777) == mode
    }

    private static func consume(_ path: String) -> Bootstrap? {
        let name = "bootstrap.json"
        guard path.hasSuffix("/" + name) else { return nil }
        let directory = String(path.dropLast(name.count + 1))
        let dir = open(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
        guard dir >= 0 else { return nil }
        defer { close(dir) }
        var info = stat()
        guard fstat(dir, &info) == 0, owned(info, S_IFDIR, 0o700) else { return nil }
        let file = openat(dir, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard file >= 0 else { return nil }
        defer { close(file) }
        guard fstat(file, &info) == 0, owned(info, S_IFREG, 0o600), info.st_nlink == 1,
              info.st_size > 0, info.st_size <= 1024 else { return nil }
        var data = Data(count: Int(info.st_size))
        guard data.withUnsafeMutableBytes({ read(file, $0.baseAddress, $0.count) }) == info.st_size,
              unlinkat(dir, name, 0) == 0,
              let b = try? JSONDecoder().decode(Bootstrap.self, from: data),
              b.parentPid > 1, b.socketPath == directory + "/bridge.sock",
              b.socketPath.utf8.count < 100, b.nonce.utf8.count == 64,
              b.nonce.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              fstatat(dir, "bridge.sock", &info, AT_SYMLINK_NOFOLLOW) == 0,
              owned(info, S_IFSOCK, 0o600) else { return nil }
        return b
    }

    private let fd: Int32
    private let lifetime = NSLock()
    private var screen: Screen?

    private init(_ b: Bootstrap) {
        fd = unixSocket(b.socketPath)
        var uid = uid_t(), gid = gid_t(), pid = pid_t()
        var size = socklen_t(MemoryLayout<pid_t>.size)
        guard getpeereid(fd, &uid, &gid) == 0, uid == getuid(),
              getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &size) == 0, pid == b.parentPid else { _exit(1) }
        watchOwner(pid)
        write(Data((b.nonce + "\n").utf8))
        guard line(limit: 6) == Data("ready".utf8) else { _exit(1) }
    }

    private func stop() -> Never {
        let current = lifetime.withLock { screen }
        current?.stop()
        _exit(0)
    }

    private func watchOwner(_ pid: pid_t) {
        // Observe EOF even while the main thread is blocked in the RFB
        // handshake or a framebuffer read. A duplicated fd cannot mask exit.
        let queue = kqueue()
        let changes = [
            kevent(ident: UInt(pid), filter: Int16(EVFILT_PROC), flags: UInt16(EV_ADD),
                   fflags: UInt32(NOTE_EXIT), data: 0, udata: nil),
            kevent(ident: UInt(fd), filter: Int16(EVFILT_READ), flags: UInt16(EV_ADD | EV_CLEAR),
                   fflags: 0, data: 0, udata: nil),
        ]
        guard queue >= 0, kevent(queue, changes, 2, nil, 0, nil) == 0, kill(pid, 0) == 0 else { _exit(1) }
        Thread.detachNewThread { [self] in
            var event = kevent()
            while true {
                let result = kevent(queue, nil, 0, &event, 1, nil)
                if result < 0 && errno == EINTR { continue }
                if result != 1 || event.filter == EVFILT_PROC || event.flags & UInt16(EV_EOF | EV_ERROR) != 0 {
                    stop()
                }
            }
        }
    }

    func write(_ data: Data) {
        guard data.withUnsafeBytes({ writeExact(fd, $0) }) else { _exit(0) }
    }

    // Only the two short handshake lines are read bytewise. Do not read
    // ahead into the binary challenge response or a later command.
    private func line(limit: Int) -> Data {
        var data = Data()
        while data.count < limit {
            var byte: UInt8 = 0
            let n = Darwin.read(fd, &byte, 1)
            if n < 0 && errno == EINTR { continue }
            if n <= 0 { _exit(0) }
            if byte == 10 { return data }
            data.append(byte)
        }
        _exit(1)
    }

    func answer(_ count: Int) -> Data {
        struct Response: Decodable {
            let type: String
            let bytes: Int
        }
        guard let response = try? JSONDecoder().decode(Response.self, from: line(limit: 256)),
              response.type == "challenge_response", response.bytes == count else { fail("protocol") }
        var answer = Data(count: count)
        answer.withUnsafeMutableBytes { bytes in
            // A partial response followed by EOF is a Proxy cancellation.
            readExact(fd, bytes.baseAddress!, count, onEOF: { _exit(0) })
        }
        return answer
    }

    func observe(_ screen: Screen) {
        lifetime.withLock { self.screen = screen }
    }

    // Exactly one reader owns the channel. Transfer ownership from
    // authenticate() to the command thread only after emitting ready.
    func startCommands(_ screen: Screen) {
        Thread.detachNewThread { [self] in
            var bytes = [UInt8](repeating: 0, count: 8192)
            var pending = Data()
            let limit = 64 * 1024
            while true {
                let n = Darwin.read(fd, &bytes, bytes.count)
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { stop() }
                pending.append(contentsOf: bytes.prefix(n))
                while let end = pending.firstIndex(of: 10) {
                    let line = pending[..<end]
                    guard line.count <= limit else { stop() }
                    pending.removeSubrange(...end)
                    autoreleasepool {
                        guard let value = try? JSONSerialization.jsonObject(with: line) as? [String: Any]
                        else { stop() }
                        screen.command(value)
                    }
                }
                if pending.count > limit { stop() }
            }
        }
    }
}

private let aqua = AquaChannel.openIfRequested()
private let maxPacket = 2 * 1024 * 1024
private let outputLock = NSLock()
private let commandLock = NSLock()
private let stoppingLock = NSLock()
private var stoppingProcess = false
private func isStoppingProcess() -> Bool { stoppingLock.withLock { stoppingProcess } }
private func emit(_ metadata: [String: Any], _ data: Data = Data()) {
    if isStoppingProcess() { return }
    var header = metadata
    header["bytes"] = data.count
    guard var line = try? JSONSerialization.data(withJSONObject: header) else { _exit(1) }
    line.append(10)
    outputLock.lock()
    defer { outputLock.unlock() }
    if isStoppingProcess() { return }
    if let aqua {
        aqua.write(line)
        if !data.isEmpty { aqua.write(data) }
        return
    }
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
    if isStoppingProcess() { _exit(0) }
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
private func readExact(_ fd: Int32, _ dest: UnsafeMutableRawPointer, _ size: Int,
                       onEOF: () -> Never = { fail("disconnected") }) {
    var offset = 0
    while offset < size {
        let n = Darwin.read(fd, dest.advanced(by: offset), size - offset)
        if n < 0 && errno == EINTR { continue }
        guard n > 0 else { onEOF() }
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
    if let value = state["CGSSessionScreenIsLocked"], !(value is Bool) { return nil }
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

private enum CaptureLimit: Int {
    case smooth = 720, balanced = 1080, hd = 1440

    var defaultBitrate: Int { self == .smooth ? 1_500_000 : 3_500_000 }

    // Fit the same 16:9 bounds in either orientation, without upscaling.
    func scale(_ width: Int, _ height: Int) -> Double {
        let longEdge = rawValue * 16 / 9
        return min(1, Double(longEdge) / Double(max(width, height)), Double(rawValue) / Double(min(width, height)))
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
    private var currentRate: Int
    private var rejectedRate: Int?
    private var retryRateAt = 0.0
    var permitsOutput: () -> Bool = { true }
    var interval: Double { 1 / Double(Self.frameRate) }

    init(_ w: Int, _ h: Int, limit: CaptureLimit, generation: Int = 0, bitrate: Int? = nil, smoke: Bool = false) {
        currentRate = bitrate ?? limit.defaultBitrate
        self.generation = generation
        let ratio = limit.scale(w, h)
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
        set(kVTCompressionPropertyKey_AverageBitRate, NSNumber(value: currentRate))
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

    // Hot updates run on the same thread as encode(), without a new GOP.
    // A rejected hint must not tear down a healthy compression session.
    @discardableResult func tune(_ bits: Int) -> Bool {
        if bits == currentRate { return true }
        if bits == rejectedRate && now() < retryRateAt { return false }
        let status = VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate,
                                          value: NSNumber(value: bits))
        guard status == noErr else {
            rejectedRate = bits
            retryRateAt = now() + 2
            return false
        }
        currentRate = bits
        rejectedRate = nil
#if RFB_SOCKETPAIR_TEST
        if CommandLine.arguments.contains("--trace-encoder") {
            emit(["type": "tuned", "bitrate": bits, "generation": generation])
        }
#endif
        return true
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
        guard permitsOutput() else { return .dropped }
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

// This object is accessed only under commandLock. Observing starts with a
// counter, never the pre-existing value. No pasteboard API in fixture builds.
private final class LocalClipboard {
    private let excluded: Set<String> = [
        "org.nspasteboard.ConcealedType", "org.nspasteboard.TransientType",
        "org.nspasteboard.AutoGeneratedType"
    ]
    private var seen = 0
    private(set) var syncID: Int?
    private var echo: (hash: Int, expires: Double)?

#if RFB_SOCKETPAIR_TEST
    private var count = 0
    private var types = Set<String>()
    private var text: String?
    func simulate(_ value: String?, types: [String]) {
        count += 1
        text = value
        self.types = Set(types)
    }
#else
    private var count: Int { NSPasteboard.general.changeCount }
#endif

    func observe(_ id: Int?) {
        syncID = id
        echo = nil
        if id != nil { seen = count }
    }

    func write(_ value: String) -> Bool {
#if RFB_SOCKETPAIR_TEST
        simulate(value, types: ["public.utf8-plain-text"])
        seen = count
        return true
#else
        let board = NSPasteboard.general
        let ownership = board.prepareForNewContents(with: .currentHostOnly)
        seen = ownership
        return board.setString(value, forType: .string) && board.changeCount == ownership
#endif
    }

    // Extended Clipboard writes are asynchronous and don't return a changeCount.
    // Ignore the corresponding echo without retaining the text.
    func expectEcho(_ hash: Int) {
        if syncID != nil { echo = (hash, now() + 2) }
    }

    func poll() -> (id: Int, bytes: Data)? {
        guard let id = syncID else { return nil }
        let current = count
        guard current != seen else { return nil }
        seen = current
#if RFB_SOCKETPAIR_TEST
        guard types.isDisjoint(with: excluded), types.contains("public.utf8-plain-text"),
              let value = text else { return nil }
#else
        let board = NSPasteboard.general
        guard let types = board.types, types.contains(.string),
              excluded.isDisjoint(with: types.map({ $0.rawValue })),
              let items = board.pasteboardItems, items.count == 1,
              let item = items.first, excluded.isDisjoint(with: item.types.map({ $0.rawValue })),
              item.types.contains(.string), board.changeCount == current,
              let value = item.string(forType: .string) else { return nil }
#endif
        guard !value.isEmpty, value.utf8.count <= 16384, !value.utf8.contains(0),
              count == current else { return nil }
        if let echo {
            self.echo = nil
            if now() < echo.expires && value.replacingOccurrences(of: "\r\n", with: "\n").hashValue == echo.hash {
                return nil
            }
        }
        return (id, Data(value.utf8))
    }
}

private struct Rate {
    var bitrate: Int
    var fps: Int
    var refinement: Int
    var blocked: Bool

    init(_ command: [String: Any], limit: CaptureLimit) {
        bitrate = min(16_000_000, max(800_000, command["bitrate"] as? Int ?? limit.defaultBitrate))
        fps = min(60, max(20, command["fps"] as? Int ?? 60))
        blocked = command["blocked"] as? Bool == true
        refinement = min(16_000_000, max(0, command["refineBitrate"] as? Int ?? 0))
    }
}

// RFB coordinates are absolute framebuffer pixels. CG coordinates may
// start to the left or above the main display and use logical points.
private struct PixelRect: Equatable {
    let x, y, w, h: Int

    func contains(_ rect: PixelRect) -> Bool {
        rect.x >= x && rect.y >= y && rect.x+rect.w <= x+w && rect.y+rect.h <= y+h
    }

    func intersects(_ rect: PixelRect) -> Bool {
        x < rect.x+rect.w && rect.x < x+w && y < rect.y+rect.h && rect.y < y+h
    }
}

// Both Apple servers pad Raw updates by two pixels, can add the
// request's x a second time to the right edge, and shift bottom down
// when clipping top to a display's upper edge, even on RFB 3.8.
private struct DrainProbe {
    let rect: PixelRect
    private let bounds: PixelRect

    init(_ rect: PixelRect, in framebuffer: PixelRect) {
        self.rect = rect
        let left = max(0, rect.x - 2), top = max(0, rect.y - 2)
        let topShift = rect.y - top
        let right = min(framebuffer.w, rect.x + rect.w + rect.x + 2)
        let bottom = min(framebuffer.h, rect.y + rect.h + 2 + topShift)
        bounds = PixelRect(x: left, y: top, w: right - left, h: bottom - top)
    }

    func matches(_ raw: PixelRect) -> Bool {
        bounds.contains(raw) && rect.intersects(raw)
    }
}

// DisplayInfo2 replaces DesktopSize on Apple servers. A well-formed header
// still announces the framebuffer size when the panel map cannot be trusted.
private struct DisplayInfo2 {
    let width, height: Int
    let pixels: [UInt32: PixelRect]?

    init?(_ data: Data) {
        guard data.count >= 22, number(data, 2, 2) == 5 else { return nil }
        let count = number(data, 20, 2)
        guard data.count == 22 + 56*count else { return nil }
        width = number(data, 8, 2)
        height = number(data, 10, 2)
        guard width >= 2, height >= 2, width*height <= 36_000_000 else { return nil }
        let full = PixelRect(x: 0, y: 0, w: width, h: height)
        pixels = Self.rectangles(data, count: count, full: full)
    }

    private static func rectangles(_ data: Data, count: Int, full: PixelRect) -> [UInt32: PixelRect]? {
        guard (2...8).contains(count), number(data, 12, 4) == 0xffff_ffff else { return nil }
        var result = [UInt32: PixelRect]()
        for i in 0..<count {
            let base = 22 + 56*i
            let id = UInt32(number(data, base+16, 4))
            // +20 is in logical points. +28 is the signed QuickDraw rect
            // already translated to the combined framebuffer's pixel origin.
            func edge(_ offset: Int) -> Int {
                Int(Int16(truncatingIfNeeded: number(data, base+offset, 2)))
            }
            let top = edge(28), left = edge(30), bottom = edge(32), right = edge(34)
            let rect = PixelRect(x: left, y: top, w: right-left, h: bottom-top)
            guard id != 0, id != UInt32.max, result[id] == nil,
                  rect.w >= 2, rect.h >= 2, full.contains(rect),
                  !result.values.contains(where: { $0.intersects(rect) }) else { return nil }
            result[id] = rect
        }
        // Offset monitors can leave holes, but the bounding box must be exact.
        let rects = result.values
        guard rects.contains(where: { $0.x == 0 }), rects.contains(where: { $0.y == 0 }),
              rects.contains(where: { $0.x+$0.w == full.w }),
              rects.contains(where: { $0.y+$0.h == full.h }) else { return nil }
        return result
    }
}

private struct DisplayLayout: Equatable {
    struct Display: Equatable {
        let id: String
        let rect: PixelRect
    }
    let full: PixelRect
    let displays: [Display] // primary first
    let multiple: Bool
    struct Bounds: Equatable {
        let id: UInt32
        let rect: CGRect
        let primary, asleep: Bool
    }

    struct Topology: Equatable {
        let panels: [Bounds]
        let multiple: Bool

        init() {
            panels = panelList(online: false).sorted {
                if $0.primary != $1.primary { return $0.primary }
                return ($0.rect.minX, $0.rect.minY, $0.id) < ($1.rect.minX, $1.rect.minY, $1.id)
            }
            // Online-only panels can explain gaps, never crops or click targets.
            multiple = Set(panels.map(\.id)).count > 1 || Set(panelList(online: true).map(\.id)).count > 1
        }

        var canRequestInfo: Bool {
            // The agent waits for a sleeping main display and may wake it.
            guard let main = panels.first, main.primary, !main.asleep else { return false }
            return panels.contains { !$0.primary && $0.id != main.id }
        }
    }

#if RFB_SOCKETPAIR_TEST
    private struct Fixture: Decodable {
        struct Panel: Decodable {
            let id: UInt32
            let x, y, w, h: Double
            let primary, mirrored, asleep: Bool?
        }
        let displays, onlineDisplays: [Panel]?
    }
#endif

    private static func panelList(online: Bool) -> [Bounds] {
#if RFB_SOCKETPAIR_TEST
        guard let path = CommandLine.arguments.dropFirst().first,
              let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
              let fixture = try? JSONDecoder().decode(Fixture.self, from: data) else { return [] }
        let list = online ? fixture.onlineDisplays : fixture.displays
        return (list ?? []).filter { $0.mirrored != true }.map {
            Bounds(id: $0.id, rect: CGRect(x: $0.x, y: $0.y, width: $0.w, height: $0.h),
                   primary: $0.primary == true, asleep: $0.asleep == true)
        }
#else
        // Never publish a truncated list: it would give us the wrong origin.
        var ids = [CGDirectDisplayID](repeating: 0, count: 65)
        var count: UInt32 = 0
        let result = online ? CGGetOnlineDisplayList(65, &ids, &count) : CGGetActiveDisplayList(65, &ids, &count)
        guard result == .success, count < 65 else { return [] }
        let main = CGMainDisplayID()
        return ids.prefix(Int(count)).filter { CGDisplayMirrorsDisplay($0) == kCGNullDirectDisplay }.map {
            Bounds(id: $0, rect: CGDisplayBounds($0), primary: $0 == main,
                   asleep: !online && $0 == main && CGDisplayIsAsleep($0) != 0)
        }
#endif
    }

    static func resolve(_ width: Int, _ height: Int, topology: Topology, info: DisplayInfo2?) -> DisplayLayout {
        let full = PixelRect(x: 0, y: 0, w: width, h: height)
        let panels = topology.panels
        let ids = Set(panels.map(\.id))
        let single = DisplayLayout(full: full, displays: [], multiple: topology.multiple)
        guard (2...8).contains(panels.count), panels.filter({ $0.primary }).count == 1,
              ids.count == panels.count else { return single }
        if let pixels = info?.pixels, Set(pixels.keys) == ids {
            let displays = panels.map { Display(id: String($0.id), rect: pixels[$0.id]!) }
            return DisplayLayout(full: full, displays: displays, multiple: true)
        }
        var union = CGRect.null
        for (index, panel) in panels.enumerated() {
            let r = panel.rect
            guard panel.id != 0, r.minX.isFinite, r.minY.isFinite, r.width.isFinite, r.height.isFinite,
                  r.width > 0, r.height > 0, !panels.prefix(index).contains(where: {
                      let overlap = $0.rect.intersection(r)
                      return !overlap.isEmpty && !overlap.isNull
                  })
            else { return single }
            union = union.union(r)
        }
        let sx = CGFloat(width) / union.width, sy = CGFloat(height) / union.height
        guard (0.4...3.5).contains(sx), (0.4...3.5).contains(sy),
              abs(sx - sy) <= 0.02 * max(sx, sy) else { return single }

        // Round boundaries, not widths: adjoining screens must share the
        // same pixel boundary even with a fractional scale.
        var displays: [Display] = []
        for panel in panels {
            let r = panel.rect
            let x = Int(((r.minX - union.minX) * sx).rounded())
            let y = Int(((r.minY - union.minY) * sy).rounded())
            let right = Int(((r.maxX - union.minX) * sx).rounded())
            let bottom = Int(((r.maxY - union.minY) * sy).rounded())
            guard x >= 0, y >= 0, right <= width, bottom <= height,
                  right - x >= 2, bottom - y >= 2 else { return single }
            displays.append(Display(id: String(panel.id), rect: PixelRect(x: x, y: y, w: right-x, h: bottom-y)))
        }
        return DisplayLayout(full: full, displays: displays, multiple: true)
    }

    func viewport(_ id: String) -> PixelRect {
        displays.first { $0.id == id }?.rect ?? full
    }

    func drainProbe(for view: PixelRect, after previous: DrainProbe?) -> DrainProbe {
        var target = view
        var width = 1
        if view == full && multiple {
            if let main = displays.first {
                target = displays.first { $0.rect.x == 0 && $0.rect.y == 0 }?.rect ?? main.rect
            } else {
                // (0,0) can be a hole. The server clips this thin row to
                // the topmost display(s) without guessing a CG transform.
                width = full.w
            }
        }
        // Keep consecutive seven-row reply bands apart, including on wrap.
        var offset = 0
        if let previous {
            let last = previous.rect.y - target.y
            offset = max(0, last + 8) % target.h
            if abs(offset - last) < 7 {
                offset = last < target.h / 2 ? target.h - 1 : 0
            }
        }
        return DrainProbe(PixelRect(x: target.x, y: target.y + offset, w: width, h: 1), in: full)
    }

    func describe(_ id: String, in header: inout [String: Any]) {
        let view = viewport(id)
        header["activeDisplayId"] = id
        header["sourceWidth"] = view.w
        header["sourceHeight"] = view.h
        header["displays"] = displays.enumerated().map { i, panel -> [String: Any] in
            ["id": panel.id, "label": "显示器 \(i+1)", "primary": i == 0,
             "width": panel.rect.w, "height": panel.rect.h]
        }
    }
}

private final class Screen {
    private let fd: Int32
    private var width = 0, height = 0
    private enum DisplayInfoState { case unsupported, available, requested }
    private var displayInfoState = DisplayInfoState.unsupported
    private var topology: DisplayLayout.Topology?
    private var layout: DisplayLayout!
    private var selected: String?
    private var activeID: String {
        if let selected, selected == "all" || layout.displays.contains(where: { $0.id == selected }) {
            return selected
        }
        return layout.displays.first?.id ?? "all"
    }
    private var nextLayoutCheck = 0.0
    // Only the RFB reader accesses or replaces the viewport buffer. Other
    // threads retire its epoch, never mutate it under a blocked socket read.
    private var surface: CVPixelBuffer!
    private var captureLimit = CaptureLimit.smooth
    private var paused = true, reset = false, needsWake = false, needsDrain = false
    private var captureGeneration = 0
    private var rate = Rate([:], limit: .smooth)
    private var activity = 0
    private var refreshEpoch = 0
    private var fullDeadline: Double?
    private var edge = 0
    private var ready = false
    private var locked: Bool
    private var requestedLock = false
    private var stopping = false
    private var wireClosed = false
    private let clipboard = LocalClipboard()
    private var monitor: DispatchSourceTimer?
    private var keys = Set<Int>()
    // The negotiated banner sets button order even when the server has no
    // extended event capability. Keep logical button masks in lastPointer.
    private var appleRFB = false
    private var supportsAppleScroll = false
    private var supportsAutoUpdate = false
    // Protected by commandLock once the RFB session is ready.
    private var autoUpdateView: PixelRect?
    private struct Pointer: Equatable {
        let x, y, buttons: Int
        func bytes(appleRFB: Bool) -> [UInt8] {
            let mask = appleRFB ? (buttons & 1) | ((buttons & 2) << 1) | ((buttons & 4) >> 1) : buttons
            return [5, UInt8(mask)] + word(x) + word(y)
        }
    }
    private var lastPointer: Pointer?
    private var textLimit: Int?
    private var canNotify = false
    private var pendingPaste: (serial: Int, data: [UInt8], deadline: Double, hash: Int, syncID: Int)?
    // RFB clipboard requests have no id. After cancellation an old response
    // must not consume a new paste; use the local board for that case.
    private var abandonedNotify = false
    private let initialUUID: String?
#if RFB_SOCKETPAIR_TEST
    private static let fullFrameTimeout = 5.0
#else
    private static let fullFrameTimeout = 12.0
    private var userActivity = IOPMAssertionID(0)
#endif

    // AppleVNCServer only declares user activity on initial connect or input.
    // Declare remote user activity when resuming capture so sleeping displays wake.
    private func wakeDisplay() {
#if RFB_SOCKETPAIR_TEST
        if CommandLine.arguments.contains("--trace-wake") { emit(["type": "fixtureWake"]) }
#else
        var id = userActivity
        if IOPMAssertionDeclareUserActivity(
            "DEV Anywhere remote desktop" as CFString,
            kIOPMUserActiveRemote,
            &id
        ) == kIOReturnSuccess {
            userActivity = id
        }
#endif
    }

    init() {
        let initial = consoleState()
        initialUUID = initial?.uuid
        locked = initial?.locked ?? true
#if RFB_SOCKETPAIR_TEST
        // A real launchd job cannot inherit the synthetic fd 4 socketpair.
        // Its synthetic RFB endpoint lives beside the console fixture.
        if aqua != nil, let path = CommandLine.arguments.dropFirst().first, path.hasPrefix("/"),
           FileManager.default.fileExists(atPath: path + ".sock") {
            fd = unixSocket(path + ".sock")
        } else {
            fd = 4
        }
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

    // Called under commandLock. A lock edge is a new privacy generation
    // even if pause and resume both arrived during a single blocked read.
    private func checkConsole() {
        guard let current = consoleState(), current.uuid == initialUUID else { fail("locked") }
        if current.locked { requestedLock = false }
        guard locked != current.locked else { return }
        locked = current.locked
        if ready {
            edge += 1
            needsDrain = true
            suspend()
            emit(["type": "lock", "locked": locked, "edge": edge])
        }
    }

    private func suspend() {
        paused = true
        refreshEpoch += 1
        fullDeadline = nil
        disableAutoUpdate()
        clipboard.observe(nil)
        release()
    }

    // Screen reads can block for seconds. Identity changes must still revoke
    // the old grant, release keys and stop clipboard observation independently.
    private func observeConsole() {
        let timer = DispatchSource.makeTimerSource(queue: .global(qos: .userInitiated))
        timer.schedule(deadline: .now(), repeating: .milliseconds(150))
        timer.setEventHandler { [weak self] in
            guard let self else { return }
            autoreleasepool {
                commandLock.withLock {
                    if self.stopping { return }
                    self.checkConsole()
                    if !self.paused && now() >= self.nextLayoutCheck {
                        self.refreshLayout()
                    }
                    // No RFB data is guaranteed to arrive after Notify.
                    if let paste = self.pendingPaste, now() >= paste.deadline { self.cancelPaste(.deadline) }
                    if let deadline = self.fullDeadline, now() >= deadline { fail("timeout") }
                    self.pollClipboard()
                }
            }
        }
        monitor = timer
        timer.resume()
    }

    private func pollClipboard() {
        guard !paused, !locked, let item = clipboard.poll() else { return }
        checkConsole()
        guard !paused && !locked else { return }
        emit(["type": "clipboard_text", "edge": edge, "syncId": item.id], item.bytes)
    }

    private func send(_ bytes: [UInt8]) {
        if wireClosed { return }
        guard bytes.withUnsafeBytes({ writeExact(fd, $0) }) else {
            if stopping { _exit(0) }
            fail("disconnected")
        }
#if RFB_SOCKETPAIR_TEST
        if (bytes.first == 5 || bytes.first == 0x17) && CommandLine.arguments.contains("--trace-pointer") {
            emit(["type": "fixturePointerWrite", "length": bytes.count])
        }
#endif
    }

    private func setEncodings(displays: Bool) {
        // SetEncodings replaces the entire list. Apple requires DisplayInfo
        // as well as DisplayInfo2 to send the latter instead of DesktopSize.
        var encodings = [0, -223, -224, 0xc0a1e5ce]
        if displays { encodings += [0x44d, 0x451] }
        send([2, 0] + word(encodings.count) + encodings.flatMap(long))
    }

    private func sendAutoUpdate(_ rect: PixelRect, interval: Int) {
        let origin = word(rect.x) + word(rect.y)
        let size = word(rect.w) + word(rect.h)
        send([9, 0, 0, 0] + long(interval) + origin + size)
    }

    private func disableAutoUpdate() {
        guard let view = autoUpdateView else { return }
        sendAutoUpdate(view, interval: -1)
        autoUpdateView = nil
    }

    func authenticate(probe: Bool) {
        guard let version = String(data: receive(12), encoding: .ascii),
              ["RFB 003.889\n", "RFB 003.008\n"].contains(version) else { fail("unsupported_server") }
        appleRFB = !probe && version == "RFB 003.889\n"
        send(Array((appleRFB ? version : "RFB 003.008\n").utf8))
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
        // The Proxy constructs the wire response. The GUI process never
        // receives a password or private key.
        emit(["type": "challenge", "generator": generator], receive(2 * length))
        var answer = aqua?.answer(128 + length) ?? readData(3, 128 + length)
        if aqua == nil { Darwin.close(3) }
        commandLock.withLock { checkConsole() }
        let sent = answer.withUnsafeBytes { writeExact(fd, $0) }
        answer.resetBytes(in: 0..<answer.count)
        guard sent else { fail("disconnected") }
        guard uint(4) == 0 else { fail("auth_failed") }
        send([appleRFB ? 0x81 : 1]) // Always shared, request the extension only with .889.
        let w = uint(2), h = uint(2)
        _ = receive(16)
        // The length already includes the extension: reserved(2), flags(4),
        // MSB-first command bitmap(16), then the name.
        let payload = receive(uint(4))
        let hasAppleCommands = appleRFB && payload.count >= 22 && payload[0] == 0 && payload[1] == 0
        supportsAppleScroll = hasAppleCommands && (payload[8] & 0x01) != 0
        supportsAutoUpdate = hasAppleCommands && (payload[7] & 0x40) != 0
        if hasAppleCommands && (payload[7] & 0x04) != 0 { displayInfoState = .available }
        resize(w, h)
        send([0,0,0,0,32,24,0,1,0,255,0,255,0,255,16,8,0,0,0,0])
        setEncodings(displays: false)
        if supportsAutoUpdate {
            // Prime capture after SetEncodings. The first frame is always an explicit pull.
            sendAutoUpdate(layout.full, interval: -1)
        }
        commandLock.withLock {
            checkConsole()
            ready = true
            var header: [String: Any] = ["type": "ready", "edge": edge, "locked": locked,
                                         "utf8": true]
            header["consoleUUID"] = initialUUID
            layout.describe(activeID, in: &header)
            if supportsAppleScroll { header["preciseScroll"] = true }
            emit(header)
        }
        observeConsole()
    }

    @discardableResult
    private func resize(_ w: Int, _ h: Int, info: DisplayInfo2? = nil) -> Bool {
        guard w >= 2, h >= 2, w * h <= 36_000_000 else { fail("protocol") }
        return commandLock.withLock {
            width = w
            height = h
            return refreshLayout(replaceMap: true, info: info)
        }
    }

    // Keep exact RFB pixels across periodic CG polls only while the same
    // active topology is present. Never reapply an old map after a hotplug.
    @discardableResult
    private func refreshLayout(replaceMap: Bool = false, info: DisplayInfo2? = nil) -> Bool {
        nextLayoutCheck = now() + 0.6
        let current = DisplayLayout.Topology()
        guard replaceMap || topology != current else { return false }
        topology = current
        let next = DisplayLayout.resolve(width, height, topology: current, info: info)
        // Remember a manual selection during a transient mapping failure,
        // but forget it on removal even if both snapshots are uncropped.
        if let id = selected {
            let present = id == "all" ? current.multiple : current.panels.contains { String($0.id) == id }
            if !present { selected = nil }
        }
        guard layout != next else { return false }
        layout = next
        if ready { changeViewport() }
        return true
    }

    private func changeViewport() {
        edge += 1
        suspend()
        var header: [String: Any] = ["type": "displays", "edge": edge]
        layout.describe(activeID, in: &header)
        emit(header)
    }

    // Apple Screen Sharing takes Super as Command and Meta as Option.
    // Keep held keys in wire coordinates for chords, release and paste guards.
    private func macKeysym(_ symbol: Int) -> Int {
        switch symbol {
        case 0xffe9: return 0xffe7
        case 0xffea: return 0xffe8
        default: return symbol
        }
    }

    private func key(_ symbol: Int, down: Bool) {
        let wire = macKeysym(symbol)
        if down { keys.insert(wire) } else { keys.remove(wire) }
        send([4, down ? 1 : 0, 0, 0] + long(wire))
    }

    private func chord(_ symbols: [Int]) {
        var added = [Int]()
        for symbol in symbols where !keys.contains(macKeysym(symbol)) {
            key(symbol, down: true)
            added.append(symbol)
        }
        for k in added.reversed() { key(k, down: false) }
    }

    private func isLockShortcut(_ symbols: [Int]) -> Bool {
        symbols.count == 3 && symbols.contains(0xffe3) &&
            symbols.contains(0xffeb) &&
            (symbols.contains(0x71) || symbols.contains(0x51))
    }

    private typealias LockScreen = @convention(c) () -> Void
    private static let lockScreen: LockScreen? = {
#if RFB_SOCKETPAIR_TEST
        if CommandLine.arguments.contains("--no-lock-symbol") { return nil }
        return {
            emit(["type": "fixtureLock"])
        }
#else
        // Resolve lazily and keep the framework loaded for the cached function.
        guard let library = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login",
                                   RTLD_LAZY | RTLD_LOCAL) else { return nil }
        guard let symbol = dlsym(library, "SACLockScreenImmediate") else {
            dlclose(library)
            return nil
        }
        return unsafeBitCast(symbol, to: LockScreen.self)
#endif
    }()

    private func point(_ target: Pointer, wheel: Int, horizontal: Bool) {
        // AppleVNCServer ignores positioning on wheel pulses and treats
        // buttons 6/7 as ordinary pointer input, not horizontal scrolling.
        let base = target.bytes(appleRFB: appleRFB)
        let scrolling = wheel != 0 || horizontal
        var bytes = scrolling && target == lastPointer ? [] : base
        if wheel != 0 {
            let count = abs(max(-24, min(24, wheel)))
            var pressed = base
            pressed[1] |= wheel < 0 ? 8 : 16
            bytes.reserveCapacity(bytes.count + count * 12)
            for _ in 0..<count {
                bytes += pressed
                bytes += base
            }
        }
        guard !bytes.isEmpty else { return }
        send(bytes)
        lastPointer = target
    }

    private func scroll(_ target: Pointer, dx: Int, dy: Int) {
        // Apple EventMessage2, scroll subtype. Quartz encodes horizontal
        // before vertical, positive left/up. A continuous event carries all
        // three representations of the same displacement, including sub-line motion.
        func lines(_ pixels: Int) -> Int {
            pixels == 0 ? 0 : pixels.signum() * max(1, abs(pixels) / 10)
        }
        let x = -dx, y = -dy
        var bytes = target == lastPointer ? [] : target.bytes(appleRFB: appleRFB)
        bytes.reserveCapacity(bytes.count + 58)
        bytes += [0x17, 0, 0, 54, 0, 0, 0, 11]
        bytes += word(lines(x)) + word(lines(y)) + word(0)
        bytes += long(x * 65536 / 10) + long(y * 65536 / 10) + long(0)
        bytes += long(x) + long(y) + long(0)
        bytes += long(0) + long(0) + long(0) // no synthetic phase, count or momentum
        bytes += long(2) + word(target.x) + word(target.y)
        send(bytes)
        lastPointer = target
    }

    private func release() {
        for k in Array(keys) { key(k, down: false) }
        if let p = lastPointer, p.buttons != 0 {
            send(Pointer(x: p.x, y: p.y, buttons: 0).bytes(appleRFB: appleRFB))
        }
        lastPointer = nil
        cancelPaste()
    }

    private enum Rejection: String {
        case edge, paused, deadline, paste, locked, invalid
    }

    private func cancelPaste(_ reason: Rejection = .paste) {
        guard let paste = pendingPaste else { return }
        abandonedNotify = true
        pendingPaste = nil
        ack(paste.serial, false, reason)
    }

    // Never wait on a stalled framebuffer read, output pipe or RFB server
    // during termination. TCP closure is the final release barrier.
    func stop() -> Never {
        stoppingLock.withLock { stoppingProcess = true }
        DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(250)) { _exit(0) }
        commandLock.lock()
        if stopping {
            commandLock.unlock()
            while true { Thread.sleep(forTimeInterval: 10) }
        }
        stopping = true
        pendingPaste = nil
        let disarmRelock: Bool
        if ready {
            if let current = consoleState(), current.uuid == initialUUID {
                if current.locked { requestedLock = false }
                locked = current.locked
            } else {
                locked = true
            }
            disarmRelock = !locked && !requestedLock && appleRFB && supportsAutoUpdate
        } else {
            disarmRelock = false
        }
        suspend()
        if disarmRelock {
            // Switch primaryCodec to 0x3f2 and issue AutoFrameBufferUpdate(-1) so
            // screensharingd calls SSAgent_MonitorScreenChanges(1, 0), forcing
            // ScreensharingAgent's ScreenState_Save() to record the unlocked state
            // before EOF triggers ScreenState_Restore().
            send([2, 0, 0, 1] + long(0x3f2))
            sendAutoUpdate(layout.full, interval: -1)
        }
        wireClosed = true
        if disarmRelock {
            _ = Darwin.shutdown(fd, SHUT_WR)
        }
        commandLock.unlock()
        if disarmRelock {
            Thread.sleep(forTimeInterval: 0.12)
        }
        _exit(0)
    }

    private func ack(_ id: Int, _ ok: Bool, _ reason: Rejection = .invalid) {
        var header: [String: Any] = ["type":"ack", "serial":id, "ok":ok]
        if !ok { header["reason"] = reason.rawValue }
        emit(header)
    }

    private func rejection(current: Bool) -> Rejection {
        if !current { return .edge }
        if locked { return .locked }
        if paused { return .paused }
        if fullDeadline != nil { return .deadline }
        if pendingPaste != nil { return .paste }
        return .invalid
    }

    private func sendExtendedClipboard(_ bytes: [UInt8]) {
        send([6,0,0,0] + long(-bytes.count) + bytes)
    }

    // The RFB path consumes only capability/request bits. ServerCutText has
    // no privacy markers; never use that payload for reverse synchronization.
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
        if stopping { return }
        checkConsole()
        if flags & 0x01000000 != 0 {
            canNotify = flags & 0x08000000 != 0
            textLimit = flags & 0x10000001 == 0x10000001 ? limit : nil
            // Caps advertises actions we will *receive*: text requests only.
            sendExtendedClipboard(long(0x03000001) + long(0))
            emit(["type":"clipboard", "utf8": true])
        } else if flags == 0x02000001, signed == -4, let paste = pendingPaste {
            guard now() < paste.deadline, !paused, !locked,
                  paste.syncID == clipboard.syncID
            else { cancelPaste(now() >= paste.deadline ? .deadline : .paste); return }
            pendingPaste = nil
            clipboard.expectEcho(paste.hash)
            sendExtendedClipboard(paste.data)
            submitPaste(paste.serial)
        }
    }

    private func submitPaste(_ serial: Int) {
        checkConsole()
        guard !paused, !locked else { ack(serial, false, locked ? .locked : .paused); return }
        chord([0xffeb, 0x76])
        // Keep subsequent input behind the paste. This is never a retry and
        // we don't read, back up or restore the previous clipboard.
        DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(65)) {
            self.ack(serial, true)
        }
    }

    private func paste(_ text: String, serial: Int, syncID: Int) {
        guard !locked, !text.isEmpty, !text.utf8.contains(0), text.utf8.count <= 16384
        else { ack(serial, false, locked ? .locked : .invalid); return }
        let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of:"\r",with:"\n")
        if let limit = textLimit, (canNotify && !abandonedNotify) || normalized.utf8.count + normalized.utf8.filter({ $0 == 10 }).count + 1 <= limit {
            let utf8 = Array(normalized.replacingOccurrences(of: "\n", with: "\r\n").utf8) + [UInt8(0)]
            let payload = long(utf8.count) + utf8
            var size = compressBound(uLong(payload.count))
            var compressed = [UInt8](repeating: 0, count: Int(size))
            guard compress2(&compressed, &size, payload, uLong(payload.count), Z_BEST_SPEED) == Z_OK else { ack(serial, false, .paste); return }
            let body = long(0x10000001) + Array(compressed.prefix(Int(size)))
            if utf8.count > limit {
                guard canNotify && pendingPaste == nil else { ack(serial, false, .paste); return }
                pendingPaste = (serial, body, now() + 1.0, normalized.hashValue, syncID)
                sendExtendedClipboard(long(0x08000001))
                return
            }
            checkConsole()
            guard !paused && !locked else { ack(serial, false, locked ? .locked : .paused); return }
            clipboard.expectEcho(normalized.hashValue)
            sendExtendedClipboard(body)
        } else {
            checkConsole()
            guard !paused && !locked && clipboard.write(normalized) else { ack(serial, false, locked ? .locked : .paste); return }
        }
        submitPaste(serial)
    }

    private func blocksPaste(_ pressed: [Int]) -> Bool {
        let held = keys.union(pressed.map(macKeysym))
        let commandV = !held.isDisjoint(with: [0xffe9, 0xffea, 0xffeb, 0xffec]) &&
                       !held.isDisjoint(with: [0x56, 0x76])
        let shiftInsert = !held.isDisjoint(with: [0xffe1, 0xffe2]) && held.contains(0xff63)
        return commandV || shiftInsert
    }

    func command(_ command: [String: Any]) {
        commandLock.lock()
        defer { commandLock.unlock() }
        if stopping { return }
        checkConsole()
        if ready && (command["type"] as? String == "select_display" ||
                     (paused && command["type"] as? String == "capture")) {
            refreshLayout()
        }
        let current = command["edge"] as? Int == edge
        switch command["type"] as? String {
#if RFB_SOCKETPAIR_TEST
        case "fixtureClipboard":
            clipboard.simulate(command["text"] as? String, types: command["types"] as? [String] ?? [])
            pollClipboard()
            if let serial = command["serial"] as? Int { ack(serial, true) }
#endif
        case "select_display":
            guard let serial = command["serial"] as? Int else { return }
            guard ready, current, !locked, !paused, fullDeadline == nil,
                  let id = command["displayId"] as? String, layout.displays.count > 1,
                  id == "all" || layout.displays.contains(where: { $0.id == id })
            else { ack(serial, false, rejection(current: current)); return }
            if id != activeID {
                selected = id
                changeViewport()
            }
            ack(serial, true)
        case "prepare_unicode":
            guard let serial = command["serial"] as? Int else { return }
            guard ready, current, !locked, !paused, fullDeadline == nil, pendingPaste == nil else {
                ack(serial, false, rejection(current: current))
                return
            }
            for symbol in keys.filter({ (0xffe1...0xffee).contains($0) }) {
                key(symbol, down: false)
            }
            activity += 1
            ack(serial, true)
        case "clipboard_sync":
            guard let serial = command["serial"] as? Int else { return }
            guard let id = command["syncId"] as? Int else {
                cancelPaste()
                clipboard.observe(nil)
                ack(serial, true)
                return
            }
            guard current, id > 0, ready, !paused && !locked else { ack(serial, false, rejection(current: current)); return }
            cancelPaste()
            clipboard.observe(id)
            ack(serial, true)
        case "bitrate":
            if !paused && command["generation"] as? Int == captureGeneration {
                rate = Rate(command, limit: captureLimit)
            }
        case "capture":
            guard current, ready, let generation = command["generation"] as? Int,
                  let height = command["maxHeight"] as? Int, let limit = CaptureLimit(rawValue: height)
            else { return }
            captureGeneration = generation
            captureLimit = limit
            rate = Rate(command, limit: captureLimit)
            if paused {
                needsWake = true
                fullDeadline = now() + Self.fullFrameTimeout
            }
            paused = false
            reset = true
        case "resync":
            if fullDeadline != nil { needsWake = true }
            reset = true
        case "pause": suspend()
        case "input":
            guard let input = command["input"] as? [String: Any], let serial = command["serial"] as? Int else { return }
            if input["kind"] as? String == "release" { release(); ack(serial, true); return }
            guard current, !paused, fullDeadline == nil, width > 0, pendingPaste == nil else { ack(serial, false, rejection(current: current)); return }
            activity += 1
            switch input["kind"] as? String {
            case "pointer", "scroll":
                guard let x = input["x"] as? Double, (0...1).contains(x),
                      let y = input["y"] as? Double, (0...1).contains(y),
                      let buttons = input["buttons"] as? Int, (0...7).contains(buttons)
                else { ack(serial, false, .invalid); return }
                let view = layout.viewport(activeID)
                let target = Pointer(
                    x: view.x + Int((x * Double(view.w - 1)).rounded()),
                    y: view.y + Int((y * Double(view.h - 1)).rounded()),
                    buttons: buttons
                )
                if input["kind"] as? String == "scroll" {
                    guard supportsAppleScroll,
                          let dx = input["dx"] as? Int, (-480...480).contains(dx),
                          let dy = input["dy"] as? Int, (-480...480).contains(dy),
                          dx != 0 || dy != 0
                    else { ack(serial, false, .invalid); return }
                    scroll(target, dx: dx, dy: dy)
                } else {
                    point(target, wheel: input["wheel"] as? Int ?? 0,
                          horizontal: (input["wheelX"] as? Int ?? 0) != 0)
                }
            case "key":
                guard let symbol = input["keysym"] as? Int else { ack(serial, false); return }
                let down = input["down"] as? Bool == true
                if locked && down && blocksPaste([symbol]) { ack(serial, false, .locked); return }
                key(symbol, down: down)
            case "shortcut":
                guard let chordKeys = input["keys"] as? [Int] else { ack(serial, false); return }
                if isLockShortcut(chordKeys) {
                    if locked { ack(serial, true); return }
                    requestedLock = true
                    release()
                    if let lockScreen = Self.lockScreen {
                        lockScreen()
                        ack(serial, true)
                        return
                    }
                }
                if locked && blocksPaste(chordKeys) { ack(serial, false, .locked); return }
                chord(chordKeys)
            case "text":
                guard let text = input["text"] as? String else { ack(serial, false); return }
                if input["clipboard"] as? Bool == true {
                    guard let id = input["syncId"] as? Int, id == clipboard.syncID else {
                        ack(serial, false, locked ? .locked : .paste)
                        return
                    }
                    paste(text, serial: serial, syncID: id)
                    return
                }
                guard text.utf16.count <= 512, text.unicodeScalars.allSatisfy({ (32...126).contains($0.value) })
                else { ack(serial, false); return }
                if locked && text.unicodeScalars.contains(where: { blocksPaste([Int($0.value)]) }) {
                    ack(serial, false, .locked)
                    return
                }
                for scalar in text.unicodeScalars { chord([Int(scalar.value)]) }
            default: ack(serial, false); return
            }
            ack(serial, true)
        default: break
        }
    }

    // screensharingd can send one FramebufferUpdate per intersecting display.
    // Only a multi-display full desktop can span messages. A single screen
    // (including a crop) must still be complete in one update.
    private struct FirstFrame {
        let view: PixelRect
        let multipart: Bool
        let panels: [DisplayLayout.Display]
        private var pixels = IndexSet()
        private var columns = IndexSet()
        private var rows = IndexSet()

        init(_ view: PixelRect, layout: DisplayLayout) {
            self.view = view
            multipart = view == layout.full && layout.multiple
            panels = layout.displays
        }

        mutating func add(_ x: Int, _ y: Int, _ w: Int, _ h: Int) {
            if multipart && panels.isEmpty {
                // No reliable CG-to-RFB transform. Require the union of both
                // axis projections, including all intermediate columns/rows.
                columns.insert(integersIn: x..<(x+w))
                rows.insert(integersIn: y..<(y+h))
            } else if w == view.w {
                pixels.insert(integersIn: y*view.w..<(y+h)*view.w)
            } else {
                for row in y..<(y+h) {
                    let start = row*view.w + x
                    pixels.insert(integersIn: start..<(start+w))
                }
            }
        }

        var complete: Bool {
            if pixels.count == view.w*view.h { return true }
            guard multipart else { return false }
            if panels.isEmpty { return columns.count == view.w && rows.count == view.h }
            return panels.allSatisfy { panel in
                let r = panel.rect
                return (r.y..<(r.y+r.h)).allSatisfy { row in
                    let start = row*view.w + r.x
                    return pixels.contains(integersIn: start..<(start+r.w))
                }
            }
        }

        mutating func resetPixels() { pixels.removeAll() }
    }

    // A stale full request can be just as silent as a static incremental.
    // Keep ownership of its replies until the old view or our wake comes
    // back. Never count an individual stale display as the entire response.
    private struct Request {
        enum Mode { case pull, automatic, fullIncremental }
        var epoch: Int?
        let view: PixelRect
        let framebuffer: PixelRect
        var first: FirstFrame?
        let mode: Mode
        var answered = false
        var mustDrain = false
        var drain: DrainProbe?
        var retryAt = 0.0

        mutating func retire(mustDrain: Bool = false) {
            epoch = nil
            first = nil
            answered = false
            if mustDrain { self.mustDrain = true }
            drain = nil
            retryAt = 0
        }

        func finishesDrain(_ rect: PixelRect) -> Bool {
            guard let drain else { return false }
            // A subscription can have multiple complete old frames in flight.
            // A full-desktop incremental can also contain the next display.
            return drain.matches(rect) || (mode == .pull && rect.contains(view))
        }

        func canReplace(with target: PixelRect, in full: PixelRect, epoch current: Int) -> Bool {
            if epoch == current { return answered }
            return !mustDrain && mode != .fullIncremental && framebuffer == full && !view.intersects(target)
        }
    }

    private enum Update {
        case resized, waiting, drained, received(dirty: Bool)
    }

    private func clearSurface() {
        guard let surface else { return }
        checked(CVPixelBufferLockBaseAddress(surface, []))
        memset(CVPixelBufferGetBaseAddress(surface), 0,
               CVPixelBufferGetBytesPerRow(surface) * CVPixelBufferGetHeight(surface))
        checked(CVPixelBufferUnlockBaseAddress(surface, []))
    }

    private func discardBytes(_ bytes: Int) {
        var left = bytes
        var scratch = Data(count: min(bytes, 64 * 1024))
        scratch.withUnsafeMutableBytes { raw in
            while left > 0 {
                let n = min(raw.count, left)
                readExact(fd, raw.baseAddress!, n)
                left -= n
            }
        }
    }

    private func readDisplayInfo(_ encoding: Int32, w: Int, h: Int) -> Bool {
        if encoding == 0x44d {
            // The original DisplayInfo has no length prefix. Only the outer
            // rectangle can report a scaled size; these are not pixel maps.
            let header = receive(10)
            discardBytes(28 * number(header, 8, 2))
            guard displayInfoState == .requested, w >= 2, h >= 2, w*h <= 36_000_000,
                  w != width || h != height else { return false }
            return resize(w, h)
        }
        // The big-endian length excludes its own two bytes. Consume exactly
        // that many even for an unknown version or an inconsistent count.
        var data = receive(2)
        let length = number(data, 0, 2)
        data.append(receive(length))
        guard displayInfoState == .requested else { return false }
        let info = DisplayInfo2(data)
        return resize(info?.width ?? width, info?.height ?? height, info: info)
    }

    private func readUpdate(_ request: inout Request?, epoch: Int, stopped: Bool, wakes: [DrainProbe]) -> Update {
        _ = uint(1)
        let previous = PixelRect(x: 0, y: 0, w: width, h: height)
        var view = !stopped && request?.epoch == epoch ? request?.view : nil
        var dirty = false, drained = false
        var resized = false, metadata = false, hasRaw = false
        for _ in 0..<uint(2) {
            let header = receive(12)
            let x = number(header,0,2), y = number(header,2,2)
            let w = number(header,4,2), h = number(header,6,2)
            let encoding = Int32(truncatingIfNeeded: number(header,8,4))
            if encoding == -224 { break }
            if encoding == -223 || encoding == 0x451 || encoding == 0x44d {
                // Apple clears both update modes even for identical geometry.
                commandLock.withLock { autoUpdateView = nil }
                metadata = true
                let changed = encoding == -223
                    ? (w != width || h != height) && resize(w, h)
                    : readDisplayInfo(encoding, w: w, h: h)
                if changed {
                    // An unsolicited layout change does not answer a pending
                    // pixel request. Drain that request under its old identity.
                    if encoding != -223 || request?.mode != .pull { request?.retire() }
                    resized = true
                    view = nil
                }
                continue
            }
            let raw = PixelRect(x: x, y: y, w: w, h: h)
            // Late overscan inside the old framebuffer can only be discarded.
            let retired = (view == nil && request?.framebuffer.contains(raw) == true) ||
                          (resized && previous.contains(raw))
            guard encoding == 0, retired || (x+w <= width && y+h <= height) else { fail("protocol") }
            if w == 0 || h == 0 { continue }
            hasRaw = true
            guard let view, let surface else {
                if request?.finishesDrain(raw) == true { drained = true }
                discardBytes(w*h*4)
                continue
            }
            // A delayed wake (including another clipped segment of a row)
            // must neither contribute coverage nor write into a black gap.
            if !wakes.isEmpty, !raw.contains(view),
               (w == 1 && h == 1) || wakes.contains(where: { $0.matches(raw) }) {
                discardBytes(w*h*4)
                continue
            }
            let left = max(x, view.x), top = max(y, view.y)
            let columns = min(x+w, view.x+view.w) - left
            let rows = min(y+h, view.y+view.h) - top
            guard columns > 0, rows > 0 else { discardBytes(w*h*4); continue }
            let dx = left - view.x, dy = top - view.y
            checked(CVPixelBufferLockBaseAddress(surface, []))
            let stride = CVPixelBufferGetBytesPerRow(surface)
            let base = CVPixelBufferGetBaseAddress(surface)!.advanced(by: dy*stride + dx*4)
            // Most replies are entirely inside the requested viewport. Read
            // directly into its buffer, clipping unsolicited overscan by row.
            if y < top { discardBytes((top-y)*w*4) }
            if columns == w {
                if w*4 == stride { readExact(fd, base, stride*rows) }
                else { for row in 0..<rows { readExact(fd, base.advanced(by: row*stride), w*4) } }
            } else {
                var scratch = Data(count: w*4)
                scratch.withUnsafeMutableBytes { raw in
                    for row in 0..<rows {
                        readExact(fd, raw.baseAddress!, w*4)
                        memcpy(base.advanced(by: row*stride), raw.baseAddress!.advanced(by: (left-x)*4), columns*4)
                    }
                }
            }
            checked(CVPixelBufferUnlockBaseAddress(surface, []))
            if top+rows < y+h { discardBytes((y+h-top-rows)*w*4) }
            request?.first?.add(dx, dy, columns, rows)
            dirty = true
        }
        if resized { return .resized }
        if metadata {
            // The server also cancels a pending pull if the notification
            // shares its update with an unrelated strip of overscan.
            if view != nil { request?.answered = true }
            if !hasRaw { return .waiting }
        }
        guard view != nil else { return drained ? .drained : .waiting }
        if request?.first?.complete == false {
            // A separate update containing only neighboring overscan or
            // late probes did not touch the surface or its coverage.
            if dirty && request?.first?.multipart == false {
                request?.first?.resetPixels()
                clearSurface()
            }
            return .waiting
        }
        return .received(dirty: dirty)
    }

    func run() -> Never {
        var encoder: Encoder?
        var pending: Request?
        var wakes: [DrainProbe] = []
        var epoch = 0, inputRevision = 0
        var dirty = false, force = false, hasSurface = false
        var nextFrame = 0.0
        var nextFullIncremental = 0.0
        var refineAfter = 0.0, remaining = 0

        while true {
            let time = now()
            commandLock.lock()
            if displayInfoState == .available && topology?.canRequestInfo == true {
                // Subscribe once, without changing the server's selected display
                // or blocking capture on a metadata reply.
                displayInfoState = .requested
                setEncodings(displays: true)
            }
            let stopped = paused, limit = captureLimit, refresh = reset, generation = captureGeneration
            let current = refreshEpoch, revision = activity, budget = rate
            let view = layout.viewport(activeID)
            let framebuffer = layout.full
            let cropped = view != framebuffer
            let multipart = !cropped && layout.multiple
            let armed = autoUpdateView != nil
            let wake = !stopped && needsWake
            if wake { needsWake = false }
            let lockDrain = needsDrain
            if lockDrain { needsDrain = false }
            reset = false
            if let paste = pendingPaste, time >= paste.deadline { cancelPaste(.deadline) }
            commandLock.unlock()
            if wake { wakeDisplay() }

            if epoch != current {
                epoch = current
                // Preserve only the old request's identity for draining.
                pending?.retire(mustDrain: lockDrain)
                encoder = nil
                hasSurface = false
                dirty = false
                force = false
                remaining = 0
                surface = nil
            } else if lockDrain {
                pending?.mustDrain = true
            }
            if inputRevision != revision || refresh {
                inputRevision = revision
                remaining = 0
            }
            if !stopped {
                if encoder?.generation != generation {
#if RFB_SOCKETPAIR_TEST
                    let smoke = true
#else
                    let smoke = false
#endif
                    if surface == nil { surface = buffer(view.w, view.h, kCVPixelFormatType_32BGRA) }
                    encoder = Encoder(view.w, view.h, limit: limit, generation: generation, bitrate: budget.bitrate, smoke: smoke)
                    encoder!.permitsOutput = { [weak self] in
                        guard let self else { return false }
                        return commandLock.withLock {
                            self.checkConsole()
                            return !self.paused && self.refreshEpoch == current && self.captureGeneration == generation
                        }
                    }
                    force = true
                }
                let enc = encoder!
                if refresh { force = true }
                enc.tune(budget.bitrate)
                // Apple consumes a cropped incremental request on the first dirty
                // rectangle, even when it belongs to another display and sends no
                // reply. Subscribe after full coverage, or pull the entire desktop
                // and crop locally when auto-updates are unavailable.
                let canPull = pending?.canReplace(with: view, in: framebuffer, epoch: current) ?? true
                let pullAt = cropped ? nextFullIncremental : nextFrame
                if hasSurface && cropped && supportsAutoUpdate {
                    if !armed {
                        commandLock.withLock {
                            guard !paused && refreshEpoch == current else { return }
                            // Apple's 0x09 interval is in microseconds and compared against a
                            // 32-bit unsigned clock without wrap arithmetic; 0 takes its fast
                            // path while nextFrame paces encoding locally.
                            sendAutoUpdate(view, interval: 0)
                            autoUpdateView = view
                            pending = Request(epoch: current, view: view, framebuffer: framebuffer,
                                              first: nil, mode: .automatic)
                        }
                    }
                } else if canPull && (!hasSurface || time >= pullAt) {
                    commandLock.withLock {
                        guard !paused && refreshEpoch == current else { return }
                        if !hasSurface {
                            clearSurface()
                            dirty = false
                            nextFrame = time
                        }
                        let wide = hasSurface && cropped
                        let rect = wide ? framebuffer : view
                        let origin = word(rect.x) + word(rect.y)
                        send([3, hasSurface ? 1 : 0] + origin + word(rect.w) + word(rect.h))
                        pending = Request(epoch: current, view: view, framebuffer: framebuffer,
                                          first: hasSurface ? nil : FirstFrame(view, layout: layout),
                                          mode: wide ? .fullIncremental : .pull)
                        // Off-screen replies must not slide the encoder deadline.
                        if wide { nextFullIncremental = time + 0.008 }
                    }
                } else if let old = pending, old.epoch != current, time >= old.retryAt {
                    commandLock.withLock {
                        guard !paused && refreshEpoch == current else { return }
                        let probe = old.drain ?? layout.drainProbe(for: view, after: wakes.last)
                        let rect = probe.rect
                        send([3,0] + word(rect.x) + word(rect.y) + word(rect.w) + word(rect.h))
                        if old.drain == nil {
                            pending?.drain = probe
                            // A second switch can interrupt the first before
                            // its IDR. Retain recent probes, not their retries.
                            if wakes.count == 8 { wakes.removeFirst() }
                            wakes.append(probe)
                        }
                        // Coalescing may swallow a probe. Retry only within
                        // the original fullDeadline; never extend it.
                        pending?.retryAt = time + 0.5
                    }
                }
                // Check the console after the read and again after VT returns.
                // A late callback may never release a preceding display's pixels.
                if budget.blocked {
                    // Continue collecting the newest surface. Sending no AU
                    // keeps the reference chain valid while transport drains.
                    remaining = 0
                    if time >= nextFrame { nextFrame = time + enc.interval }
                } else if hasSurface && time >= nextFrame {
                    let refine = remaining > 0 && time >= refineAfter && time < refineAfter + 1.5 &&
                                 budget.refinement > budget.bitrate && !dirty && !force
                    if dirty || force || refine {
                        let allowed = commandLock.withLock {
                            checkConsole()
                            return !paused && !rate.blocked && refreshEpoch == current && generation == captureGeneration &&
                                   (!refine || (revision == activity && rate.refinement == budget.refinement))
                        }
                        if !allowed { continue }
                        if refine {
                            remaining -= 1
                            refineAfter = time + 0.14
                            if !enc.tune(budget.refinement) { remaining = 0; continue }
                        }
#if RFB_SOCKETPAIR_TEST
                        if CommandLine.arguments.contains("--trace-viewport") {
                            checked(CVPixelBufferLockBaseAddress(surface, .readOnly))
                            let base = CVPixelBufferGetBaseAddress(surface)!.assumingMemoryBound(to: UInt8.self)
                            let stride = CVPixelBufferGetBytesPerRow(surface)
                            let last = (view.h - 1) * stride + (view.w - 1) * 4
                            emit(["type": "fixturePixels", "first": Int(base[0]),
                                  "left": Int(base[(view.h / 2) * stride]), "last": Int(base[last])])
                            checked(CVPixelBufferUnlockBaseAddress(surface, .readOnly))
                        }
#endif
                        let result = enc.encode(surface, force: force)
                        // A blocked or dropped first IDR still needs the wake
                        // filter, even after the full surface was assembled.
                        if result == .emitted { wakes.removeAll(keepingCapacity: true) }
                        if refine { enc.tune(budget.bitrate) }
                        // Normal rate-control drops retain a dirty final frame.
                        // Optional refinements never demand an IDR or retry forever.
                        force = false
                        dirty = !refine && result != .emitted
                        let step = max(enc.interval, 1 / Double(budget.fps))
                        nextFrame = (time - nextFrame > step / 2 ? time : nextFrame) + step
                    }
                }
            }
            var p = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            let awaitingUpdate = pending?.answered == false
            let nextPoll = cropped && !supportsAutoUpdate ? nextFullIncremental : nextFrame
            let delay = stopped ? 60 : awaitingUpdate ? 16 : max(1, min(16, Int((nextPoll - now())*1000)))
            let result = poll(&p, 1, Int32(delay))
            if result == 0 || (result < 0 && errno == EINTR) { continue }
            guard result > 0 && p.revents & Int16(POLLIN) != 0 else { fail("disconnected") }
            switch uint(1) {
            case 0:
                switch readUpdate(&pending, epoch: current, stopped: stopped, wakes: wakes) {
                case .resized:
                    commandLock.withLock {
                        checkConsole()
                        if !paused && fullDeadline == nil { fullDeadline = now() + Self.fullFrameTimeout }
                    }
                    surface = nil
                    encoder = nil
                    if multipart || pending?.epoch == nil {
                        pending?.retire()
                    } else {
                        pending = nil
                    }
                    hasSurface = false
                    dirty = false
                    remaining = 0
                case .waiting:
                    commandLock.withLock { checkConsole() }
                case .drained:
                    pending = nil
                case .received(let changed):
                    let fresh = commandLock.withLock { () -> Bool in
                        checkConsole()
                        guard let pending, !paused && pending.epoch == refreshEpoch else { return false }
                        if pending.first != nil { fullDeadline = nil }
                        return true
                    }
                    guard fresh else { continue }
                    // The next display's incremental can arrive before the
                    // frame clock allows another pull. Keep its epoch guard.
                    if multipart || cropped {
                        pending?.first = nil
                        if pending?.mode != .automatic { pending?.answered = true }
                    } else {
                        pending = nil
                    }
                    if changed {
                        dirty = true
                        hasSurface = true
                        remaining = 2
                        refineAfter = now() + 0.35
                    } else if !cropped && !dirty && !force {
                        nextFrame = max(nextFrame, now() + (encoder?.interval ?? 0.1))
                    }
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
    let enc = Encoder(1280, 800, limit: .balanced, smoke: mode == "--smoke")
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
    let screen = mode == "--eof-smoke" ? nil : Screen()
    signal(SIGTERM, SIG_IGN)
    let termination = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    termination.setEventHandler { screen?.stop(); _exit(0) }
    termination.resume()
    if let aqua, let screen {
        aqua.observe(screen)
    } else {
        // Direct spawn retains the independent stdin lifetime pipe and fd 3.
        let commands = DispatchQueue(label: "desktop.commands")
        Thread.detachNewThread {
            while let line = readLine() {
                guard let value = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { _exit(1) }
                commands.async { screen?.command(value) }
            }
            screen?.stop()
            _exit(0)
        }
    }
    if let screen {
        screen.authenticate(probe: false)
        aqua?.startCommands(screen)
        screen.run()
    } else {
        emit(["type": "waiting"])
        while true { Darwin.pause() }
    }
}
