// The only process that posts Unicode keyboard events. This tool has no
// listener, clipboard access, credentials, or connection to the RFB server.
import Foundation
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

private let parent = getppid()
private func sameConsole(_ request: Request, at index: Int) -> Bool {
    guard parent > 1, getppid() == parent else { return false }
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

// Only a private parent pipe is expected. Do not echo request contents, even
// for malformed records. EOF ends the process without replaying anything.
private func privatePipe(_ fd: Int32) -> Bool {
    var info = stat()
    guard fstat(fd, &info) == 0 else { return false }
    switch info.st_mode & S_IFMT {
    case S_IFIFO: return true
    case S_IFSOCK:
        // libuv implements child stdio pipes with local socket pairs.
        var address = sockaddr()
        var size = socklen_t(MemoryLayout<sockaddr>.size)
        return getsockname(fd, &address, &size) == 0 && Int32(address.sa_family) == AF_UNIX
    default: return false
    }
}
guard privatePipe(STDIN_FILENO), privatePipe(STDOUT_FILENO) else { exit(1) }
private let decoder = JSONDecoder(), encoder = JSONEncoder()
while let line = readLine() {
    guard line.utf8.count <= 8192,
          let request = try? decoder.decode(Request.self, from: Data(line.utf8)),
          let response = try? encoder.encode(handle(request)) else { exit(1) }
    FileHandle.standardOutput.write(response + Data([10]))
}
