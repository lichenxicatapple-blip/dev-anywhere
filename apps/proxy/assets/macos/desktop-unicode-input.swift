// The only process that posts Unicode keyboard events. This tool has no
// listener, clipboard access, credentials, or connection to the RFB server.
import Foundation
import Darwin
#if !DESKTOP_UNICODE_TEST
import AppKit
import CoreGraphics
#endif

private enum Operation: String, Decodable { case preflight, request, type }
private enum Availability: String, Encodable { case ready, permissionRequired = "permission_required", unavailable }
private struct Request: Decodable {
    let serial: Int
    let op: Operation
    let consoleUUID: String
    let text: String?
#if DESKTOP_UNICODE_TEST
    let granted: Bool?
    let lockedAt: Int?
    let revokedAt: Int?
#endif
}
private struct Reply: Encodable {
    let serial: Int
    var state = Availability.unavailable
    var ok = false
#if DESKTOP_UNICODE_TEST
    var chunks = [Int]()
    var requested = false
#endif
}

// Preflight the entire edit before posting its first key. Never split a
// grapheme across Quartz events, even for ZWJ sequences or combining marks.
private func splitEdit(_ text: String) -> [[UniChar]]? {
    guard !text.isEmpty, text.utf16.count <= 512,
          !text.unicodeScalars.contains(where: {
              $0.value < 32 || (127...159).contains($0.value) || $0.value == 0x2028 || $0.value == 0x2029
          }) else { return nil }
    var chunks = [[UniChar]]()
    var chunk = [UniChar]()
    for character in text {
        let units = String(character).utf16
        guard units.count <= 20 else { return nil }
        if chunk.count + units.count > 20 {
            chunks.append(chunk)
            chunk = []
        }
        chunk.append(contentsOf: units)
    }
    chunks.append(chunk)
    return chunks
}

private func sameConsole(_ request: Request, at index: Int) -> Bool {
#if DESKTOP_UNICODE_TEST
    return request.consoleUUID == "fixture" && index < (request.lockedAt ?? Int.max)
#else
    guard let state = CGSessionCopyCurrentDictionary() as? [String: Any],
          state["kCGSSessionOnConsoleKey"] as? Bool == true,
          state["kCGSessionLoginDoneKey"] as? Bool == true,
          state["kCGSSessionUserNameKey"] as? String == NSUserName(),
          !request.consoleUUID.isEmpty,
          state["CGSSessionUniqueSessionUUID"] as? String == request.consoleUUID else { return false }
    // An unlocked session normally omits this key. Fail closed on unknown types.
    return state["CGSSessionScreenIsLocked"] == nil || state["CGSSessionScreenIsLocked"] as? Bool == false
#endif
}

private func access(_ request: Request, at index: Int) -> Availability {
    guard sameConsole(request, at: index) else { return .unavailable }
#if DESKTOP_UNICODE_TEST
    let granted = request.granted == true && index < (request.revokedAt ?? Int.max)
#else
    let granted = CGPreflightPostEventAccess()
#endif
    return granted ? .ready : .permissionRequired
}

private func handle(_ request: Request) -> Reply {
    var reply = Reply(serial: request.serial)
    reply.state = access(request, at: 0)
    switch request.op {
    case .preflight:
        reply.ok = reply.state != .unavailable
    case .request:
        guard reply.state != .unavailable else { return reply }
        if reply.state == .permissionRequired {
#if DESKTOP_UNICODE_TEST
            reply.requested = true
#else
            if !CGRequestPostEventAccess(), sameConsole(request, at: 0),
               let panel = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
                NSWorkspace.shared.open(panel)
            }
#endif
            reply.state = access(request, at: 0)
        }
        reply.ok = reply.state != .unavailable
    case .type:
        guard reply.state == .ready, let text = request.text, let chunks = splitEdit(text) else { return reply }
#if !DESKTOP_UNICODE_TEST
        guard let source = CGEventSource(stateID: .privateState) else { return reply }
        source.localEventsSuppressionInterval = 0
#endif
        for (index, chunk) in chunks.enumerated() {
            reply.state = access(request, at: index)
            guard reply.state == .ready else { return reply }
#if DESKTOP_UNICODE_TEST
            reply.chunks.append(chunk.count)
#else
            guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else { return reply }
            down.flags = []
            up.flags = []
            chunk.withUnsafeBufferPointer { buffer in
                down.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
                up.keyboardSetUnicodeString(stringLength: buffer.count, unicodeString: buffer.baseAddress)
            }
            guard sameConsole(request, at: index) else {
                reply.state = .unavailable
                return reply
            }
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
#endif
        }
        reply.ok = true
    }
    return reply
}

// LaunchServices, rather than the Proxy, is our OS parent. Only accept a
// single private rendezvous owned by this user. Never log bootstrap data.
private struct Bootstrap: Decodable {
    let socketPath: String
    let parentPid: pid_t
    let nonce: String
}

private func owned(_ info: stat, _ kind: mode_t, _ mode: mode_t) -> Bool {
    info.st_uid == getuid() && (info.st_mode & S_IFMT) == kind && (info.st_mode & 0o7777) == mode
}

// LaunchServices may add a process serial number and user-default flags.
// Parse the entire command line before consuming the single-use record.
private func bootstrapPath() -> String? {
    var args = CommandLine.arguments.dropFirst()
    var path: String?
    while let arg = args.popFirst() {
        if arg == "--bootstrap" {
            guard path == nil, let value = args.popFirst(), value.hasPrefix("/") else { return nil }
            path = value
        } else if arg.hasPrefix("-psn_") {
            continue
        } else if arg.hasPrefix("-Apple") || arg.hasPrefix("-NS") {
            if let value = args.first, !value.hasPrefix("-"), !value.hasPrefix("/") {
                args.removeFirst()
            }
        } else {
            return nil
        }
    }
    return path
}

private func bootstrap(_ path: String) -> Bootstrap? {
    let name = "bootstrap.json"
    guard path.hasPrefix("/"), path.hasSuffix("/" + name) else { return nil }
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
          b.parentPid > 1, b.socketPath == directory + "/input.sock", b.socketPath.utf8.count < 100,
          b.nonce.utf8.count == 64, b.nonce.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
          fstatat(dir, "input.sock", &info, AT_SYMLINK_NOFOLLOW) == 0,
          owned(info, S_IFSOCK, 0o600) else { return nil }
    return b
}

private func watchOwner(_ pid: pid_t, socket fd: Int32) {
    // Watch EOF separately from the request loop, even if AppKit is busy.
    let queue = kqueue()
    let changes = [
        kevent(ident: UInt(pid), filter: Int16(EVFILT_PROC), flags: UInt16(EV_ADD),
               fflags: UInt32(NOTE_EXIT), data: 0, udata: nil),
        kevent(ident: UInt(fd), filter: Int16(EVFILT_READ), flags: UInt16(EV_ADD | EV_CLEAR),
               fflags: 0, data: 0, udata: nil),
    ]
    guard queue >= 0, kevent(queue, changes, 2, nil, 0, nil) == 0, kill(pid, 0) == 0 else { exit(1) }
    DispatchQueue.global().async {
        var event = kevent()
        while true {
            let result = kevent(queue, nil, 0, &event, 1, nil)
            if result < 0 && errno == EINTR { continue }
            if result != 1 || event.filter == EVFILT_PROC || event.flags & UInt16(EV_EOF | EV_ERROR) != 0 {
                _exit(0)
            }
        }
    }
}

private func connectToProxy(_ b: Bootstrap) -> Int32 {
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    var address = sockaddr_un()
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: b.socketPath.utf8) }
    let result = withUnsafePointer(to: &address) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    var uid = uid_t(), gid = gid_t(), pid = pid_t()
    var size = socklen_t(MemoryLayout<pid_t>.size)
    guard fd >= 0, result == 0, getpeereid(fd, &uid, &gid) == 0, uid == getuid(),
          getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &size) == 0, pid == b.parentPid else { exit(1) }
    watchOwner(pid, socket: fd)
    return fd
}

private func sendLine(_ data: Data) {
    let line = data + Data([10])
    guard line.withUnsafeBytes({ write(channel, $0.baseAddress, $0.count) }) == line.count else { exit(1) }
}

alarm(5)
guard let path = bootstrapPath(), let config = bootstrap(path) else { exit(1) }
private let channel = connectToProxy(config)
sendLine(Data(config.nonce.utf8))
private let decoder = JSONDecoder(), encoder = JSONEncoder()
private var bytes = [UInt8](repeating: 0, count: 4096)
private var pending = Data()
private var accepted = false
while true {
    let count = read(channel, &bytes, bytes.count)
    if count < 0 && errno == EINTR { continue }
    if count <= 0 { exit(0) }
    pending.append(contentsOf: bytes.prefix(count))
    while let end = pending.firstIndex(of: 10) {
        let line = pending[..<end]
        guard line.count <= 8192 else { exit(1) }
        pending.removeSubrange(...end)
        if !accepted {
            guard line == Data("ready".utf8) else { exit(1) }
            accepted = true
            alarm(0)
            continue
        }
        guard let request = try? decoder.decode(Request.self, from: line),
              let response = try? encoder.encode(handle(request)) else { exit(1) }
        sendLine(response)
    }
    if pending.count > 8192 { exit(1) }
}
