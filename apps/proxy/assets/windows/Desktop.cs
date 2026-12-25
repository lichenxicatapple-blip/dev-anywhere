// Supports both ordinary interactive user-session workers (`--worker`) and
// console-session workers (`--system-worker <ownerSid>`) spawned by the
// LocalSystem broker service after authentication.
using System;
using System.IO;
using System.Text;
using System.Diagnostics;
using System.ServiceProcess;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;

namespace DevAnywhere.Desktop {
    sealed class DesktopFailure : Exception {
        internal DesktopFailure(string code) : base(code) {}
    }

    sealed class InputAction {
        public string kind { get; set; }
        public int keysym { get; set; }
        public int[] keys { get; set; }
        public bool down { get; set; }
        public string text { get; set; }
        public bool clipboard { get; set; }
        public long syncId { get; set; }
        public int buttons { get; set; }
        public double x { get; set; }
        public double y { get; set; }
        public int dx { get; set; }
        public int dy { get; set; }
        public int wheel { get; set; }
        public int wheelX { get; set; }
    }

    sealed class Command {
        public string type { get; set; }
        public string method { get; set; }
        public string username { get; set; }
        public string password { get; set; }
        public int edge { get; set; }
        public long serial { get; set; }
        public long? syncId { get; set; }
        public int generation { get; set; }
        public string displayId { get; set; }
        public int maxHeight { get; set; }
        public int fps { get; set; }
        public int bitrate { get; set; }
        public int refineBitrate { get; set; }
        public bool blocked { get; set; }
        public InputAction input { get; set; }
    }

    static class Wire {
        static readonly Stream Output = Console.OpenStandardOutput();
        internal static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
        static readonly JavaScriptSerializer Writer = new JavaScriptSerializer();
        static readonly JavaScriptSerializer Reader = new JavaScriptSerializer { MaxJsonLength = 131072, RecursionLimit = 6 };
        static readonly StreamReader Stdin = new StreamReader(Console.OpenStandardInput(), Utf8, false, 4096);

        internal static Command Read() {
            var text = new StringBuilder();
            for (;;) {
                int c = Stdin.Read();
                if (c < 0) return null;
                if (c == '\n') break;
                if (text.Length >= 131072) throw new DesktopFailure("protocol");
                text.Append((char)c);
            }
            return Reader.Deserialize<Command>(text.ToString());
        }

        internal static void Send(object header, byte[] data = null) {
            lock (Output) {
                string json = Writer.Serialize(header);
                int size = data == null ? 0 : data.Length;
                byte[] line = Utf8.GetBytes(json.Substring(0, json.Length - 1) + ",\"bytes\":" + size + "}\n");
                Output.Write(line, 0, line.Length);
                if (size > 0) Output.Write(data, 0, size);
                Output.Flush();
            }
        }

        internal static void Ack(Command cmd, bool ok) {
            Send(new { type = "ack", serial = cmd.serial, ok = ok });
        }
    }

    static class ConsoleOwner {
        [DllImport("kernel32.dll")] static extern uint WTSGetActiveConsoleSessionId();
        [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
        [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint id);
        [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr handle);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetUserObjectInformationW(IntPtr handle, int index, StringBuilder name, int size, out int used);
        [DllImport("wtsapi32.dll", CharSet=CharSet.Unicode)] static extern bool WTSQuerySessionInformationW(IntPtr server, int id, int info, out IntPtr data, out int size);
        [DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr data);
        [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr token, int info, out int result, int size, out int used);
        [DllImport("advapi32.dll", CharSet=CharSet.Unicode)] static extern bool LogonUserW(string user, string domain, IntPtr password, int logonType, int provider, out IntPtr token);
        [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

        internal static readonly int SessionId = CurrentSession();
        internal static readonly string Name = AccountName();
        internal static readonly string Sid = AccountSid();
        static readonly bool Ordinary = IsOrdinary();
        internal static volatile bool Lost;
        internal static volatile bool SystemMode;
        internal static volatile bool IsLocked;
        internal static volatile bool OnSecureDesktop;
        static SecurityIdentifier ExpectedOwnerSid;

        static int CurrentSession() {
            using (var process = Process.GetCurrentProcess()) return process.SessionId;
        }
        static string AccountName() {
            using (var identity = WindowsIdentity.GetCurrent()) return identity.Name;
        }
        static string AccountSid() {
            using (var identity = WindowsIdentity.GetCurrent()) return identity.User != null ? identity.User.Value : "";
        }
        internal static bool IsElevatedAdmin() {
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent()) {
                if (identity.IsSystem) return true;
                var principal = new WindowsPrincipal(identity);
                return principal.IsInRole(WindowsBuiltInRole.Administrator);
            }
        }
        static bool IsOrdinary() {
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent()) {
                int elevated, size;
                return identity.IsAuthenticated && !identity.IsSystem && !identity.IsGuest &&
                    GetTokenInformation(identity.Token, 20, out elevated, 4, out size) && elevated == 0;
            }
        }
        internal static string ObjectName(IntPtr obj) {
            int used;
            var value = new StringBuilder(128);
            if (obj == IntPtr.Zero || !GetUserObjectInformationW(obj, 2, value, 256, out used)) return "";
            return value.ToString();
        }
        static bool Named(IntPtr obj, string name) {
            return String.Equals(name, ObjectName(obj), StringComparison.OrdinalIgnoreCase);
        }
        static string SessionText(int sessionId, int info) {
            IntPtr data; int size;
            if (!WTSQuerySessionInformationW(IntPtr.Zero, sessionId, info, out data, out size)) return "";
            try { return size >= 2 ? (Marshal.PtrToStringUni(data) ?? "") : ""; }
            finally { WTSFreeMemory(data); }
        }
        internal static SecurityIdentifier SessionUserSid(int sessionId) {
            string user = SessionText(sessionId, 5);
            if (String.IsNullOrEmpty(user)) return null;
            string domain = SessionText(sessionId, 7);
            string full = String.IsNullOrEmpty(domain) ? user : (domain + "\\" + user);
            try {
                return (SecurityIdentifier)new NTAccount(full).Translate(typeof(SecurityIdentifier));
            } catch {
                try { return (SecurityIdentifier)new NTAccount(user).Translate(typeof(SecurityIdentifier)); }
                catch { return null; }
            }
        }
        internal static bool IsOwner() {
            string user = SessionText(SessionId, 5);
            if (String.IsNullOrEmpty(user)) return false;
            string account = SessionText(SessionId, 7) + "\\" + user;
            if (String.Equals(account, Name, StringComparison.OrdinalIgnoreCase)) return true;
            try {
                using (var me = WindowsIdentity.GetCurrent())
                    return new NTAccount(account).Translate(typeof(SecurityIdentifier)).Equals(me.User);
            } catch { return false; }
        }
        internal static bool UnlockedForSession(int sessionId) {
            IntPtr data; int size;
            if (!WTSQuerySessionInformationW(IntPtr.Zero, sessionId, 25, out data, out size)) return false;
            try {
                // WTSINFOEXW (x64) aligns its level-1 union to 8 bytes. On Win8+, 1 = UNLOCK, 0 = LOCK.
                return size >= 20 && Marshal.ReadInt32(data, 0) == 1 &&
                    Marshal.ReadInt32(data, 8) == sessionId && Marshal.ReadInt32(data, 12) == 0 &&
                    Marshal.ReadInt32(data, 16) == 1;
            } finally { WTSFreeMemory(data); }
        }
        internal static string State() {
            if (Lost) return "locked";
            if (SessionId == 0 || WTSGetActiveConsoleSessionId() != SessionId) return "inactive";
            if (!Ordinary) return "elevated";
            if (!Named(GetProcessWindowStation(), "WinSta0") ||
                !Named(GetThreadDesktop(GetCurrentThreadId()), "Default") || !UnlockedForSession(SessionId)) return "locked";
            IntPtr desktop = OpenInputDesktop(0, false, 1); // DESKTOP_READOBJECTS only
            if (desktop == IntPtr.Zero) return "locked";
            try { return Named(desktop, "Default") ? "ready" : "locked"; }
            finally { CloseDesktop(desktop); }
        }
        internal static string ConsoleStateIgnoringElevation() {
            if (SessionId == 0 || WTSGetActiveConsoleSessionId() != SessionId) return "inactive";
            if (!UnlockedForSession(SessionId)) return "locked";
            IntPtr desktop = OpenInputDesktop(0, false, 1);
            if (desktop == IntPtr.Zero) return "locked";
            try { return Named(desktop, "Default") ? "ready" : "locked"; }
            finally { CloseDesktop(desktop); }
        }
        internal static void ConfigureSystemWorker(string ownerSid) {
            using (var me = WindowsIdentity.GetCurrent()) {
                if (!me.IsSystem || SessionId == 0) throw new DesktopFailure("forbidden");
            }
            ExpectedOwnerSid = new SecurityIdentifier(ownerSid);
            SystemMode = true;
        }
        // Returns false only during a transient millisecond desktop switch when OpenInputDesktop is briefly NULL.
        internal static bool SampleSystemSurface(out string desktopName, out bool locked) {
            desktopName = "";
            locked = true;
            if (SessionId == 0 || WTSGetActiveConsoleSessionId() != (uint)SessionId)
                throw new DesktopFailure("locked");
            SecurityIdentifier activeUser = SessionUserSid(SessionId);
            if (activeUser != null && !activeUser.Equals(ExpectedOwnerSid))
                throw new DesktopFailure("locked");
            bool hasOwner = activeUser != null && activeUser.Equals(ExpectedOwnerSid);
            locked = !(hasOwner && UnlockedForSession(SessionId));
            IntPtr desk = OpenInputDesktop(0, false, 0x0001);
            if (desk == IntPtr.Zero) return false;
            try {
                desktopName = ObjectName(desk);
                return !String.IsNullOrEmpty(desktopName);
            } finally {
                CloseDesktop(desk);
            }
        }
        internal static void RequireActive() {
            if (SystemMode) {
                if (Lost || SessionId == 0 || WTSGetActiveConsoleSessionId() != (uint)SessionId) {
                    Lost = true;
                    throw new DesktopFailure("locked");
                }
                SecurityIdentifier activeUser = SessionUserSid(SessionId);
                if (activeUser != null && !activeUser.Equals(ExpectedOwnerSid)) {
                    Lost = true;
                    throw new DesktopFailure("locked");
                }
                return;
            }
            if (State() != "ready") { Lost = true; throw new DesktopFailure("locked"); }
        }
        internal static void Verify(Command auth) {
            if (auth == null || auth.type != "open") throw new DesktopFailure("protocol");
            RequireActive();
            if (!IsOwner()) throw new DesktopFailure("forbidden");
            // Independent passwords are verified by the parent, before spawning.
            if (auth.method == "access_password" && auth.password == null && auth.username == null) return;
            // Verify only this console owner's account. No client-selected domain,
            // token impersonation, retries or fallback to a different method.
            int split = Name.IndexOf('\\');
            if (auth.method != "system_password" || split < 1 ||
                !(String.Equals(auth.username, Name, StringComparison.OrdinalIgnoreCase) ||
                  String.Equals(auth.username, Name.Substring(split + 1), StringComparison.OrdinalIgnoreCase)) ||
                String.IsNullOrEmpty(auth.password) || auth.password.Length > 256 || auth.password.IndexOf('\0') >= 0)
                throw new DesktopFailure("auth_failed");
            IntPtr secret = Marshal.StringToCoTaskMemUni(auth.password);
            auth.password = null;
            IntPtr token = IntPtr.Zero;
            try {
                if (!LogonUserW(Name.Substring(split+1), Name.Substring(0,split), secret, 2, 0, out token) &&
                    !LogonUserW(Name.Substring(split+1), Name.Substring(0,split), secret, 3, 0, out token))
                    throw new DesktopFailure("auth_failed");
                using (WindowsIdentity other = new WindowsIdentity(token))
                using (WindowsIdentity user = WindowsIdentity.GetCurrent())
                    if (!user.User.Equals(other.User)) throw new DesktopFailure("auth_failed");
            } finally {
                Marshal.ZeroFreeCoTaskMemUnicode(secret);
                if (token != IntPtr.Zero) CloseHandle(token);
            }
            RequireActive();
        }
    }

    static class Program {
        [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
        static extern bool MoveFileExW(string existing, string target, int flags);
        static void Save(string path) {
            path = Path.GetFullPath(path);
            if (Path.GetFileName(path) != "windows-desktop-auth.json") throw new IOException();
            string folder = Path.GetDirectoryName(path);
            if ((File.GetAttributes(folder) & FileAttributes.ReparsePoint) != 0 ||
                (File.Exists(path) && (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)) throw new IOException();
            var permissions = new FileSecurity();
            permissions.SetAccessRuleProtection(true, false);
            using (var me = WindowsIdentity.GetCurrent()) {
                if (me.IsSystem || me.IsGuest) throw new IOException();
                permissions.AddAccessRule(new FileSystemAccessRule(me.User, FileSystemRights.FullControl, AccessControlType.Allow));
            }
            string temp = Path.Combine(folder, Path.GetRandomFileName());
            bool created = false;
            try {
                byte[] data = new byte[4097];
                int n = 0;
                using (Stream input = Console.OpenStandardInput()) {
                    int count;
                    while (n < data.Length && (count = input.Read(data,n,data.Length-n)) > 0) n += count;
                }
                if (n == 0 || n == data.Length) throw new IOException();
                using (var stream = new FileStream(temp, FileMode.CreateNew, FileSystemRights.FullControl, FileShare.None, 4096, FileOptions.WriteThrough, permissions)) {
                    created = true;
                    stream.Write(data, 0, n);
                    stream.Flush(true);
                }
                if (!MoveFileExW(temp, path, 1 | 8)) throw new IOException();
                created = false;
            } finally { if (created) File.Delete(temp); }
        }
        [MTAThread]
        static int Main(string[] args) {
            bool worker = args.Length == 1 && args[0] == "--worker";
            bool systemWorker = args.Length == 2 && args[0] == "--system-worker";
            try {
                if (IntPtr.Size != 8) return 1;
                if (args.Length == 2 && args[0] == "--save") { Save(args[1]); return 0; }
                if (args.Length == 2 && args[0] == "--service") {
                    ServiceBase.Run(new DesktopService(args[1]));
                    return 0;
                }
                if (args.Length == 8 && args[0] == "--install-service") {
                    DesktopService.Install(args[1], args[2], args[3], args[4], args[5], args[6], args[7]);
                    return 0;
                }
                if (args.Length == 3 && args[0] == "--sync-service-auth") {
                    DesktopService.SyncAuth(args[1], args[2]);
                    return 0;
                }
                if (args.Length == 3 && args[0] == "--uninstall-service") {
                    DesktopService.Uninstall(args[1], args[2]);
                    return 0;
                }
                if (args.Length == 4 && args[0] == "--verify-service-security") {
                    DesktopService.VerifySecurity(args[1], args[2], args[3]);
                    return 0;
                }
                if (args.Length == 2 && args[0] == "--elevate") {
                    return DesktopService.Elevate(args[1]);
                }
                if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) return 1;
                if (args.Length == 1 && args[0] == "--status") {
                    string state = ConsoleOwner.State();
                    if (state == "ready" && !ConsoleOwner.IsOwner()) state = "inactive";
                    var json = new JavaScriptSerializer().Serialize(new {
                        username = ConsoleOwner.Name,
                        sid = ConsoleOwner.Sid,
                        elevated = ConsoleOwner.IsElevatedAdmin(),
                        console = ConsoleOwner.ConsoleStateIgnoringElevation(),
                        state = state
                    });
                    byte[] bytes = new UTF8Encoding(false).GetBytes(json);
                    using (var output = Console.OpenStandardOutput()) output.Write(bytes, 0, bytes.Length);
                    return 0;
                }
                if (args.Length == 1 && args[0] == "--self-test") { Worker.SelfTest(); return 0; }
                if (systemWorker) {
                    ConsoleOwner.ConfigureSystemWorker(args[1]);
                    using (var session = new Worker()) session.Run();
                    return 0;
                }
                if (!worker) return 1;
                ConsoleOwner.Verify(Wire.Read());
                using (var session = new Worker()) session.Run();
                return 0;
            } catch (Exception error) {
                if (worker || systemWorker) {
                    string code = error is DesktopFailure ? error.Message : "disconnected";
                    try { Wire.Send(new {type="error",code=code}); } catch {}
                } else if (args.Length >= 1 && (args[0] == "--self-test" || args[0] == "--install-service" ||
                    args[0] == "--sync-service-auth" || args[0] == "--uninstall-service" ||
                    args[0] == "--verify-service-security")) {
                    Console.Error.WriteLine(error.GetType().Name + " " + error.HResult.ToString("X8") + " " + error.Message);
                }
                return 1;
            }
        }
    }
}
