// Optional LocalSystem broker service installed via explicit UAC approval
// (`dev-anywhere windows-desktop enable`). Lives in an Administrator/SYSTEM-only
// ProgramData directory, authenticates viewers independently before spawning a
// console-session worker, and supports Lock Screen (Winlogon) and UAC surfaces.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

namespace DevAnywhere.Desktop {
    sealed class StoredPassword {
        public string algorithm { get; set; }
        public string salt { get; set; }
        public string hash { get; set; }
    }

    sealed class AccessPolicy {
        public int version { get; set; }
        public bool enabled { get; set; }
        public StoredPassword password { get; set; }
    }

    sealed class ServiceBinding {
        public int version { get; set; }
        public string profile { get; set; }
        public string ownerSid { get; set; }
        public string ownerName { get; set; }
        public string pipeName { get; set; }
        public string serviceName { get; set; }
    }

    // RFC 7914 scrypt (N=131072, r=8, p=1, dkLen=32) matching Node crypto.scrypt.
    static class Scrypt {
        const int Cost = 131072;
        const int BlockSize = 8;

        static byte[] Pbkdf2Sha256Single(byte[] password, byte[] salt, int outputBytes) {
            byte[] result = new byte[outputBytes];
            int blocks = (outputBytes + 31) / 32;
            byte[] input = new byte[salt.Length + 4];
            Buffer.BlockCopy(salt, 0, input, 0, salt.Length);
            using (var hmac = new HMACSHA256(password)) {
                for (int i = 1; i <= blocks; ++i) {
                    input[salt.Length] = (byte)(i >> 24);
                    input[salt.Length + 1] = (byte)(i >> 16);
                    input[salt.Length + 2] = (byte)(i >> 8);
                    input[salt.Length + 3] = (byte)i;
                    byte[] digest = hmac.ComputeHash(input);
                    int offset = (i - 1) * 32;
                    int copy = Math.Min(32, outputBytes - offset);
                    Buffer.BlockCopy(digest, 0, result, offset, copy);
                    Array.Clear(digest, 0, digest.Length);
                }
            }
            Array.Clear(input, 0, input.Length);
            return result;
        }

        static uint R(uint a, int b) { return (a << b) | (a >> (32 - b)); }

        static unsafe void Salsa20_8(uint* b) {
            uint x0 = b[0], x1 = b[1], x2 = b[2], x3 = b[3],
                 x4 = b[4], x5 = b[5], x6 = b[6], x7 = b[7],
                 x8 = b[8], x9 = b[9], x10 = b[10], x11 = b[11],
                 x12 = b[12], x13 = b[13], x14 = b[14], x15 = b[15];
            for (int i = 0; i < 8; i += 2) {
                x4 ^= R(x0 + x12, 7); x8 ^= R(x4 + x0, 9); x12 ^= R(x8 + x4, 13); x0 ^= R(x12 + x8, 18);
                x9 ^= R(x5 + x1, 7); x13 ^= R(x9 + x5, 9); x1 ^= R(x13 + x9, 13); x5 ^= R(x1 + x13, 18);
                x14 ^= R(x10 + x6, 7); x2 ^= R(x14 + x10, 9); x6 ^= R(x2 + x14, 13); x10 ^= R(x6 + x2, 18);
                x3 ^= R(x15 + x11, 7); x7 ^= R(x3 + x15, 9); x11 ^= R(x7 + x3, 13); x15 ^= R(x11 + x7, 18);

                x1 ^= R(x0 + x3, 7); x2 ^= R(x1 + x0, 9); x3 ^= R(x2 + x1, 13); x0 ^= R(x3 + x2, 18);
                x6 ^= R(x5 + x4, 7); x7 ^= R(x6 + x5, 9); x4 ^= R(x7 + x6, 13); x5 ^= R(x4 + x7, 18);
                x11 ^= R(x10 + x9, 7); x8 ^= R(x11 + x10, 9); x9 ^= R(x8 + x11, 13); x10 ^= R(x9 + x8, 18);
                x12 ^= R(x15 + x14, 7); x13 ^= R(x12 + x15, 9); x14 ^= R(x13 + x12, 13); x15 ^= R(x14 + x13, 18);
            }
            b[0] += x0; b[1] += x1; b[2] += x2; b[3] += x3;
            b[4] += x4; b[5] += x5; b[6] += x6; b[7] += x7;
            b[8] += x8; b[9] += x9; b[10] += x10; b[11] += x11;
            b[12] += x12; b[13] += x13; b[14] += x14; b[15] += x15;
        }

        static unsafe void BlockMix(uint* src, uint* dst, uint* x) {
            const int twoR = 2 * BlockSize;
            for (int i = 0; i < 16; ++i) x[i] = src[(twoR - 1) * 16 + i];
            for (int i = 0; i < twoR; ++i) {
                uint* block = src + i * 16;
                for (int j = 0; j < 16; ++j) x[j] ^= block[j];
                Salsa20_8(x);
                int target = (i / 2) + ((i & 1) == 0 ? 0 : BlockSize);
                uint* outBlock = dst + target * 16;
                for (int j = 0; j < 16; ++j) outBlock[j] = x[j];
            }
        }

        internal static unsafe byte[] Derive(string password, byte[] salt) {
            byte[] pwd = Wire.Utf8.GetBytes(password);
            byte[] b = Pbkdf2Sha256Single(pwd, salt, 128 * BlockSize);
            Array.Clear(pwd, 0, pwd.Length);
            const int words = 32 * BlockSize; // 256 uint32 = 1024 bytes
            uint[] v = new uint[Cost * words];
            uint[] xy = new uint[words * 2 + 16];
            try {
                fixed (byte* bp = b)
                fixed (uint* vp = v, xyp = xy) {
                    uint* x = xyp;
                    uint* y = xyp + words;
                    uint* scratch = y + words;
                    Buffer.BlockCopy(b, 0, xy, 0, b.Length);
                    for (int i = 0; i < Cost; ++i) {
                        uint* slot = vp + (long)i * words;
                        for (int k = 0; k < words; ++k) slot[k] = x[k];
                        BlockMix(x, y, scratch);
                        uint* swap = x; x = y; y = swap;
                    }
                    for (int i = 0; i < Cost; ++i) {
                        int j = (int)(x[(2 * BlockSize - 1) * 16] & (Cost - 1));
                        uint* slot = vp + (long)j * words;
                        for (int k = 0; k < words; ++k) x[k] ^= slot[k];
                        BlockMix(x, y, scratch);
                        uint* swap = x; x = y; y = swap;
                    }
                    if (x != xyp) {
                        for (int k = 0; k < words; ++k) xyp[k] = x[k];
                    }
                }
                Buffer.BlockCopy(xy, 0, b, 0, b.Length);
                byte[] pwd2 = Wire.Utf8.GetBytes(password);
                try {
                    return Pbkdf2Sha256Single(pwd2, b, 32);
                } finally {
                    Array.Clear(pwd2, 0, pwd2.Length);
                }
            } finally {
                Array.Clear(b, 0, b.Length);
                Array.Clear(xy, 0, xy.Length);
            }
        }

        internal static byte[] FromHex(string hex) {
            if (hex == null || hex.Length % 2 != 0) return null;
            byte[] data = new byte[hex.Length / 2];
            for (int i = 0; i < data.Length; ++i) {
                int hi = HexVal(hex[i * 2]), lo = HexVal(hex[i * 2 + 1]);
                if (hi < 0 || lo < 0) return null;
                data[i] = (byte)((hi << 4) | lo);
            }
            return data;
        }

        static int HexVal(char c) {
            if (c >= '0' && c <= '9') return c - '0';
            if (c >= 'a' && c <= 'f') return c - 'a' + 10;
            if (c >= 'A' && c <= 'F') return c - 'A' + 10;
            return -1;
        }

        internal static string ToHex(byte[] bytes) {
            var sb = new StringBuilder(bytes.Length * 2);
            for (int i = 0; i < bytes.Length; ++i) sb.Append(bytes[i].ToString("x2"));
            return sb.ToString();
        }

        internal static bool Verify(string password, AccessPolicy policy) {
            if (policy == null || !policy.enabled || policy.password == null ||
                policy.password.algorithm != "scrypt" || String.IsNullOrEmpty(password) ||
                password.Length > 256 || password.IndexOf('\0') >= 0) return false;
            byte[] salt = FromHex(policy.password.salt);
            byte[] expected = FromHex(policy.password.hash);
            if (salt == null || salt.Length != 16 || expected == null || expected.Length != 32) return false;
            byte[] actual = Derive(password, salt);
            try {
                int diff = 0;
                for (int i = 0; i < 32; ++i) diff |= actual[i] ^ expected[i];
                return diff == 0;
            } finally {
                Array.Clear(actual, 0, actual.Length);
            }
        }

        internal static bool SelfTest() {
            byte[] salt = FromHex("000102030405060708090a0b0c0d0e0f");
            string hex = ToHex(Derive("dev-anywhere-scrypt-test", salt));
            if (hex != "01132b2d9227b9626d615e6a3d3014dbc8a4f8c370ffad1ae24f472dfd0ff5a5") return false;
            var policy = new AccessPolicy {
                version = 1, enabled = true,
                password = new StoredPassword { algorithm = "scrypt", salt = "000102030405060708090a0b0c0d0e0f", hash = hex }
            };
            return Verify("dev-anywhere-scrypt-test", policy) && !Verify("wrong-password", policy);
        }
    }

    // Executes capture and input on a fresh thread bound via SetThreadDesktop
    // to the active input desktop (Default or Winlogon), avoiding HWND/hook
    // restrictions on thread desktop switches.
    sealed class DesktopThread : IDisposable {
        [DllImport("user32.dll")] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll")] static extern bool SetThreadDesktop(IntPtr desktop);
        [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);

        sealed class WorkItem {
            internal Func<object> Action;
            internal object Result;
            internal Exception Error;
            internal readonly ManualResetEventSlim Done = new ManualResetEventSlim();
        }

        readonly System.Collections.Concurrent.BlockingCollection<WorkItem> queue =
            new System.Collections.Concurrent.BlockingCollection<WorkItem>();
        readonly Thread thread;
        readonly ManualResetEventSlim ready = new ManualResetEventSlim();
        Exception startError;
        internal string DesktopName { get; private set; }
        internal bool IsSecure { get; private set; }

        internal DesktopThread() {
            thread = new Thread(Loop) { IsBackground = true };
            thread.SetApartmentState(ApartmentState.MTA);
            thread.Start();
            ready.Wait();
            if (startError != null) {
                Dispose();
                throw startError;
            }
        }

        void Loop() {
            IntPtr desk = IntPtr.Zero;
            try {
                for (int attempt = 0; attempt < 15 && desk == IntPtr.Zero; ++attempt) {
                    desk = OpenInputDesktop(0, false, 0x01ff);
                    if (desk == IntPtr.Zero) Thread.Sleep(40);
                }
                if (desk == IntPtr.Zero || !SetThreadDesktop(desk))
                    throw new DesktopFailure("locked");
                DesktopName = ConsoleOwner.ObjectName(desk);
                if (String.IsNullOrEmpty(DesktopName)) throw new DesktopFailure("locked");
                IsSecure = !String.Equals(DesktopName, "Default", StringComparison.OrdinalIgnoreCase);
            } catch (Exception ex) {
                startError = ex;
                ready.Set();
                if (desk != IntPtr.Zero) CloseDesktop(desk);
                return;
            }
            ready.Set();
            try {
                foreach (var item in queue.GetConsumingEnumerable()) {
                    try { item.Result = item.Action(); }
                    catch (Exception ex) { item.Error = ex; }
                    finally { item.Done.Set(); }
                }
            } finally {
                if (desk != IntPtr.Zero) CloseDesktop(desk);
            }
        }

        internal T Invoke<T>(Func<T> fn) {
            var item = new WorkItem { Action = delegate { return (object)fn(); } };
            try {
                queue.Add(item);
                item.Done.Wait();
                if (item.Error != null) {
                    if (item.Error is DesktopFailure) throw new DesktopFailure(item.Error.Message);
                    throw item.Error;
                }
                return (T)item.Result;
            } finally {
                item.Done.Dispose();
            }
        }

        internal void Invoke(Action fn) {
            Invoke<int>(delegate { fn(); return 0; });
        }

        public void Dispose() {
            try { queue.CompleteAdding(); } catch {}
            if (thread != null && thread.IsAlive && Thread.CurrentThread != thread) thread.Join(800);
            ready.Dispose();
        }
    }

    sealed class DesktopService : ServiceBase {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        internal struct StartupInfo {
            public int cb;
            public string lpReserved, lpDesktop, lpTitle;
            public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
            public short wShowWindow, cbReserved2;
            public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct ProcessInfo {
            public IntPtr hProcess, hThread;
            public int dwProcessId, dwThreadId;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct SecurityAttrs {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            public bool bInheritHandle;
        }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct ShellExecuteInfo {
            public int cbSize;
            public uint fMask;
            public IntPtr hwnd;
            public string lpVerb, lpFile, lpParameters, lpDirectory;
            public int nShow;
            public IntPtr hInstApp, lpIDList;
            public string lpClass;
            public IntPtr hkeyClass;
            public uint dwHotKey;
            public IntPtr hIcon, hProcess;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateNamedPipeW(string name, uint openMode, uint pipeMode, uint maxInstances,
            uint outBufferSize, uint inBufferSize, uint defaultTimeout, ref SecurityAttrs securityAttributes);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool CancelIoEx(SafePipeHandle handle, IntPtr overlapped);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint pid);
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool CreatePipe(out IntPtr read, out IntPtr write, ref SecurityAttrs attrs, int size);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr obj, int mask, int flags);
        [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr handle, uint code);
        [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr handle, out uint code);
        [DllImport("kernel32.dll")] static extern uint WTSGetActiveConsoleSessionId();
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool MoveFileExW(string existing, string target, int flags);
        [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)] static extern bool DuplicateTokenEx(IntPtr existing, uint access, IntPtr attrs, int impLevel, int tokenType, out IntPtr duplicate);
        [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr token, int infoClass, ref int value, int length);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool CreateProcessAsUserW(IntPtr token, string app, string cmdLine, IntPtr procAttrs, IntPtr threadAttrs,
            bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfo si, out ProcessInfo pi);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool LogonUserW(string user, string domain, IntPtr password, int logonType, int provider, out IntPtr token);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr OpenSCManagerW(string machine, string db, uint access);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateServiceW(IntPtr scm, string name, string display, uint access, uint type, uint start,
            uint error, string binary, string group, IntPtr tag, string deps, string account, string password);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr OpenServiceW(IntPtr scm, string name, uint access);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool ChangeServiceConfigW(IntPtr service, uint type, uint start, uint error, string binary,
            string group, IntPtr tag, string deps, string account, string password, string display);
        [DllImport("advapi32.dll", SetLastError = true)] static extern bool DeleteService(IntPtr service);
        [DllImport("advapi32.dll", SetLastError = true)] static extern bool CloseServiceHandle(IntPtr handle);
        [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool ShellExecuteExW(ref ShellExecuteInfo info);

        const int PipePoolSize = 4;
        readonly string directory;
        readonly ServiceBinding binding;
        readonly SecurityIdentifier ownerSid;
        readonly JavaScriptSerializer serializer = new JavaScriptSerializer { MaxJsonLength = 65536, RecursionLimit = 6 };
        readonly List<NamedPipeServerStream> serverPipes = new List<NamedPipeServerStream>();
        readonly object authLock = new object();
        volatile bool stopping;
        int accessFailures, systemFailures;
        long accessCooldownUntil, systemCooldownUntil;

        internal DesktopService(string dir) {
            directory = Path.GetFullPath(dir);
            NoReparseChain(directory);
            binding = serializer.Deserialize<ServiceBinding>(File.ReadAllText(Path.Combine(directory, "service.json"), Wire.Utf8));
            if (binding == null || String.IsNullOrEmpty(binding.ownerSid) ||
                String.IsNullOrEmpty(binding.pipeName) || String.IsNullOrEmpty(binding.serviceName))
                throw new InvalidDataException("Invalid service configuration");
            ownerSid = new SecurityIdentifier(binding.ownerSid);
            ServiceName = binding.serviceName;
            CanStop = true;
            CanShutdown = true;
            AutoLog = false;
        }

        protected override void OnStart(string[] args) {
            try {
                for (int i = 0; i < PipePoolSize; ++i)
                    serverPipes.Add(CreateServerPipe(i == 0));
            } catch {
                foreach (var p in serverPipes) { try { p.Dispose(); } catch {} }
                serverPipes.Clear();
                throw;
            }
            foreach (var serverPipe in serverPipes) {
                NamedPipeServerStream localPipe = serverPipe;
                var listener = new Thread(delegate() { AcceptLoop(localPipe); }) { IsBackground = true };
                listener.Start();
            }
        }

        void SignalStop() {
            stopping = true;
            foreach (var p in serverPipes) {
                try { CancelIoEx(p.SafePipeHandle, IntPtr.Zero); } catch {}
            }
        }

        protected override void OnStop() { SignalStop(); }
        protected override void OnShutdown() { SignalStop(); }

        internal void StartConsoleTest() { OnStart(new string[0]); }

        PipeSecurity CreatePipeAcl() {
            var security = new PipeSecurity();
            security.SetAccessRuleProtection(true, false);
            security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
                PipeAccessRights.FullControl, AccessControlType.Deny));
            security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                PipeAccessRights.FullControl, AccessControlType.Allow));
            security.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
                PipeAccessRights.FullControl, AccessControlType.Allow));
            // Node.js / libuv connects to Windows named pipes via CreateFileW(GENERIC_READ | GENERIC_WRITE),
            // which requires FILE_GENERIC_READ | FILE_GENERIC_WRITE (0x0012019F) without WRITE_DAC/WRITE_OWNER/DELETE.
            // All PipePoolSize instances are created upfront (instance 0 with FILE_FLAG_FIRST_PIPE_INSTANCE) and
            // kept open across sessions via DisconnectNamedPipe, so no other process can ever create an instance.
            const PipeAccessRights clientRights = (PipeAccessRights)0x0012019F;
            security.AddAccessRule(new PipeAccessRule(ownerSid, clientRights, AccessControlType.Allow));
            return security;
        }

        unsafe NamedPipeServerStream CreateServerPipe(bool first) {
            PipeSecurity security = CreatePipeAcl();
            byte[] sd = security.GetSecurityDescriptorBinaryForm();
            fixed (byte* pSd = sd) {
                var sa = new SecurityAttrs {
                    nLength = Marshal.SizeOf(typeof(SecurityAttrs)),
                    lpSecurityDescriptor = (IntPtr)pSd,
                    bInheritHandle = false
                };
                // PIPE_ACCESS_DUPLEX (0x3) | FILE_FLAG_OVERLAPPED (0x40000000) | optional FILE_FLAG_FIRST_PIPE_INSTANCE (0x80000)
                uint openMode = 0x40000003u | (first ? 0x00080000u : 0u);
                // PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS (0x8)
                IntPtr raw = CreateNamedPipeW(@"\\.\pipe\" + binding.pipeName, openMode, 0x00000008u,
                    PipePoolSize, 65536, 65536, 0, ref sa);
                if (raw == IntPtr.Zero || raw == new IntPtr(-1))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                var handle = new SafePipeHandle(raw, true);
                try {
                    return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
                } catch {
                    handle.Dispose();
                    throw;
                }
            }
        }

        bool VerifyClientProcess(NamedPipeServerStream pipe) {
            uint pid;
            if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle, out pid) || pid == 0) return false;
            IntPtr proc = OpenProcess(0x1000, false, pid);
            if (proc == IntPtr.Zero) return false;
            IntPtr token = IntPtr.Zero;
            try {
                if (!OpenProcessToken(proc, 0x0008, out token)) return false;
                using (var id = new WindowsIdentity(token)) {
                    SecurityIdentifier sid = id.User;
                    return sid != null && (sid.Equals(ownerSid) || id.IsSystem);
                }
            } catch {
                return false;
            } finally {
                if (token != IntPtr.Zero) CloseHandle(token);
                CloseHandle(proc);
            }
        }

        AccessPolicy ReadPolicy() {
            string path = Path.Combine(directory, "auth.json");
            if (!File.Exists(path) || (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                return new AccessPolicy { version = 1, enabled = false, password = null };
            string raw = File.ReadAllText(path, Wire.Utf8);
            if (raw.Length > 4096) throw new InvalidDataException();
            var policy = serializer.Deserialize<AccessPolicy>(raw);
            if (policy == null || policy.version != 1) throw new InvalidDataException();
            return policy;
        }

        static string ReadLineBounded(Stream stream, int maxBytes) {
            var bytes = new List<byte>(256);
            for (;;) {
                int b = stream.ReadByte();
                if (b < 0) return bytes.Count == 0 ? null : Wire.Utf8.GetString(bytes.ToArray());
                if (b == '\n') break;
                if (bytes.Count >= maxBytes) throw new InvalidDataException();
                bytes.Add((byte)b);
            }
            return Wire.Utf8.GetString(bytes.ToArray());
        }

        static void WriteJsonLine(Stream stream, object payload, JavaScriptSerializer ser) {
            byte[] data = Wire.Utf8.GetBytes(ser.Serialize(payload) + "\n");
            stream.Write(data, 0, data.Length);
            stream.Flush();
        }

        static void WriteWireError(Stream stream, string code) {
            byte[] data = Wire.Utf8.GetBytes("{\"type\":\"error\",\"code\":\"" + code + "\",\"bytes\":0}\n");
            try { stream.Write(data, 0, data.Length); stream.Flush(); } catch {}
        }

        bool CheckRateLimit(bool accessMethod) {
            long now = Environment.TickCount & 0x7fffffffL;
            lock (authLock) {
                long until = accessMethod ? accessCooldownUntil : systemCooldownUntil;
                return now >= until;
            }
        }

        void RecordAuthOutcome(bool accessMethod, bool ok) {
            long now = Environment.TickCount & 0x7fffffffL;
            lock (authLock) {
                if (accessMethod) {
                    if (ok) { accessFailures = 0; accessCooldownUntil = 0; }
                    else if (++accessFailures >= 5) { accessCooldownUntil = now + 15000; accessFailures = 0; }
                } else {
                    if (ok) { systemFailures = 0; systemCooldownUntil = 0; }
                    else if (++systemFailures >= 5) { systemCooldownUntil = now + 15000; systemFailures = 0; }
                }
            }
        }

        bool Authenticate(Command cmd, AccessPolicy policy, out string usedSalt, out string usedHash) {
            usedSalt = null;
            usedHash = null;
            if (cmd.method == "access_password") {
                bool ok = Scrypt.Verify(cmd.password, policy);
                cmd.password = null;
                RecordAuthOutcome(true, ok);
                if (ok && policy.password != null) {
                    usedSalt = policy.password.salt;
                    usedHash = policy.password.hash;
                }
                return ok;
            }
            if (cmd.method == "system_password") {
                string expectedFull = binding.ownerName ?? "";
                int slash = expectedFull.IndexOf('\\');
                string domain = slash > 0 ? expectedFull.Substring(0, slash) : ".";
                string user = slash > 0 ? expectedFull.Substring(slash + 1) : expectedFull;
                string provided = cmd.username ?? "";
                bool nameMatch = String.Equals(provided, expectedFull, StringComparison.OrdinalIgnoreCase) ||
                    String.Equals(provided, user, StringComparison.OrdinalIgnoreCase);
                if (!nameMatch || String.IsNullOrEmpty(cmd.password) || cmd.password.Length > 256 || cmd.password.IndexOf('\0') >= 0) {
                    cmd.password = null;
                    RecordAuthOutcome(false, false);
                    return false;
                }
                IntPtr secret = Marshal.StringToCoTaskMemUni(cmd.password);
                cmd.password = null;
                IntPtr token = IntPtr.Zero;
                bool ok = false;
                try {
                    if (LogonUserW(user, domain, secret, 2, 0, out token) ||
                        LogonUserW(user, domain, secret, 3, 0, out token)) {
                        using (var logged = new WindowsIdentity(token)) {
                            ok = logged.User != null && logged.User.Equals(ownerSid);
                        }
                    }
                } finally {
                    Marshal.ZeroFreeCoTaskMemUnicode(secret);
                    if (token != IntPtr.Zero) CloseHandle(token);
                }
                RecordAuthOutcome(false, ok);
                return ok;
            }
            cmd.password = null;
            return false;
        }

        string ConsoleStatusForOwner(out uint activeSessionId) {
            activeSessionId = WTSGetActiveConsoleSessionId();
            if (activeSessionId == 0 || activeSessionId == 0xffffffff) return "inactive";
            SecurityIdentifier activeUser = ConsoleOwner.SessionUserSid((int)activeSessionId);
            if (activeUser != null && !activeUser.Equals(ownerSid)) return "inactive";
            bool unlocked = activeUser != null && ConsoleOwner.UnlockedForSession((int)activeSessionId);
            return unlocked ? "ready" : "locked";
        }

        void AcceptLoop(NamedPipeServerStream pipe) {
            try {
                while (!stopping) {
                    bool connected = false;
                    try {
                        IAsyncResult ar = pipe.BeginWaitForConnection(null, null);
                        while (!stopping && !ar.AsyncWaitHandle.WaitOne(250)) {}
                        if (stopping) {
                            try { CancelIoEx(pipe.SafePipeHandle, IntPtr.Zero); } catch {}
                            break;
                        }
                        pipe.EndWaitForConnection(ar);
                        connected = true;
                    } catch {
                        if (stopping) break;
                        try { pipe.Disconnect(); } catch {}
                        Thread.Sleep(50);
                        continue;
                    }
                    if (connected) {
                        HandleClient(pipe);
                        try { CancelIoEx(pipe.SafePipeHandle, IntPtr.Zero); } catch {}
                        try { pipe.Disconnect(); } catch {}
                    }
                }
            } finally {
                try { pipe.Dispose(); } catch {}
            }
        }

        static void WaitClientCloseBounded(NamedPipeServerStream pipe) {
            using (var timer = new Timer(delegate {
                try { CancelIoEx(pipe.SafePipeHandle, IntPtr.Zero); } catch {}
            }, null, 1000, Timeout.Infinite)) {
                try { while (pipe.ReadByte() >= 0) {} } catch {}
            }
        }

        void HandleClient(NamedPipeServerStream pipe) {
            bool bridged = false;
            try {
                if (!VerifyClientProcess(pipe)) return;
                string line = ReadLineBounded(pipe, 8192);
                if (String.IsNullOrEmpty(line)) return;
                var cmd = serializer.Deserialize<Command>(line);
                if (cmd == null) return;
                AccessPolicy policy = ReadPolicy();
                if (cmd.type == "probe") {
                    uint ignored;
                    string state = ConsoleStatusForOwner(out ignored);
                    WriteJsonLine(pipe, new {
                        ok = true,
                        service = "running",
                        enabled = policy.enabled,
                        hasAccessPassword = policy.password != null,
                        username = binding.ownerName,
                        console = state
                    }, serializer);
                    return;
                }
                if (cmd.type != "open" && cmd.type != "self_test") {
                    WriteWireError(pipe, "protocol");
                    return;
                }
                if (!policy.enabled) {
                    WriteWireError(pipe, "setup_required");
                    return;
                }
                bool isAccess = cmd.method == "access_password";
                if (cmd.method != "access_password" && cmd.method != "system_password") {
                    WriteWireError(pipe, "auth_failed");
                    return;
                }
                if (!CheckRateLimit(isAccess)) {
                    WriteWireError(pipe, "rate_limited");
                    return;
                }
                string usedSalt, usedHash;
                if (!Authenticate(cmd, policy, out usedSalt, out usedHash)) {
                    WriteWireError(pipe, "auth_failed");
                    return;
                }
                if (cmd.type == "self_test") {
                    using (var me = WindowsIdentity.GetCurrent()) {
                        WriteJsonLine(pipe, new { ok = true, isSystem = me.IsSystem, ownerSid = binding.ownerSid }, serializer);
                    }
                    return;
                }
                uint sessionId;
                string consoleState = ConsoleStatusForOwner(out sessionId);
                if (consoleState == "inactive") {
                    WriteWireError(pipe, "desktop_login_required");
                    return;
                }
                bridged = true;
                BridgeWorker(pipe, sessionId, isAccess, usedSalt, usedHash);
            } catch {
                try { WriteWireError(pipe, "disconnected"); } catch {}
            } finally {
                if (!bridged) WaitClientCloseBounded(pipe);
            }
        }

        void BridgeWorker(NamedPipeServerStream pipe, uint sessionId, bool usedAccessPassword, string salt, string hash) {
            IntPtr procToken = IntPtr.Zero, dupToken = IntPtr.Zero;
            IntPtr childInR = IntPtr.Zero, parentInW = IntPtr.Zero;
            IntPtr parentOutR = IntPtr.Zero, childOutW = IntPtr.Zero;
            IntPtr dummyErrR = IntPtr.Zero, childErrW = IntPtr.Zero;
            ProcessInfo pi = new ProcessInfo();
            try {
                if (!OpenProcessToken(GetCurrentProcess(), 0xf01ff, out procToken) ||
                    !DuplicateTokenEx(procToken, 0xf01ff, IntPtr.Zero, 2, 1, out dupToken)) {
                    WriteWireError(pipe, "setup_required");
                    return;
                }
                int targetSession = (int)sessionId;
                if (!SetTokenInformation(dupToken, 12, ref targetSession, 4)) {
                    WriteWireError(pipe, "setup_required");
                    return;
                }
                var sa = new SecurityAttrs { nLength = Marshal.SizeOf(typeof(SecurityAttrs)), bInheritHandle = true };
                if (!CreatePipe(out childInR, out parentInW, ref sa, 65536) ||
                    !SetHandleInformation(parentInW, 1, 0) ||
                    !CreatePipe(out parentOutR, out childOutW, ref sa, 131072) ||
                    !SetHandleInformation(parentOutR, 1, 0) ||
                    !CreatePipe(out dummyErrR, out childErrW, ref sa, 4096) ||
                    !SetHandleInformation(dummyErrR, 1, 0)) {
                    WriteWireError(pipe, "disconnected");
                    return;
                }
                string exe = Path.Combine(directory, "desktop.exe");
                string args = "\"" + exe + "\" --system-worker " + binding.ownerSid;
                var si = new StartupInfo {
                    cb = Marshal.SizeOf(typeof(StartupInfo)),
                    lpDesktop = @"WinSta0\Default",
                    dwFlags = 0x0100, // STARTF_USESTDHANDLES
                    hStdInput = childInR,
                    hStdOutput = childOutW,
                    hStdError = childErrW
                };
                if (!CreateProcessAsUserW(dupToken, exe, args, IntPtr.Zero, IntPtr.Zero, true,
                    0x08000000, IntPtr.Zero, directory, ref si, out pi)) {
                    WriteWireError(pipe, "desktop_login_required");
                    return;
                }
                CloseHandle(childInR); childInR = IntPtr.Zero;
                CloseHandle(childOutW); childOutW = IntPtr.Zero;
                CloseHandle(childErrW); childErrW = IntPtr.Zero;
                CloseHandle(pi.hThread); pi.hThread = IntPtr.Zero;

                using (var childIn = new FileStream(new SafeFileHandle(parentInW, true), FileAccess.Write, 16384, false))
                using (var childOut = new FileStream(new SafeFileHandle(parentOutR, true), FileAccess.Read, 65536, false))
                using (var errDrain = new FileStream(new SafeFileHandle(dummyErrR, true), FileAccess.Read, 4096, false)) {
                    parentInW = parentOutR = dummyErrR = IntPtr.Zero;
                    volatile_Pump(pipe, childIn, childOut, errDrain, pi.hProcess, usedAccessPassword, salt, hash);
                }
            } finally {
                if (childInR != IntPtr.Zero) CloseHandle(childInR);
                if (parentInW != IntPtr.Zero) CloseHandle(parentInW);
                if (parentOutR != IntPtr.Zero) CloseHandle(parentOutR);
                if (childOutW != IntPtr.Zero) CloseHandle(childOutW);
                if (dummyErrR != IntPtr.Zero) CloseHandle(dummyErrR);
                if (childErrW != IntPtr.Zero) CloseHandle(childErrW);
                if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
                if (pi.hProcess != IntPtr.Zero) {
                    if (WaitForSingleObject(pi.hProcess, 800) != 0) TerminateProcess(pi.hProcess, 1);
                    CloseHandle(pi.hProcess);
                }
                if (dupToken != IntPtr.Zero) CloseHandle(dupToken);
                if (procToken != IntPtr.Zero) CloseHandle(procToken);
            }
        }

        void volatile_Pump(NamedPipeServerStream pipe, Stream childIn, Stream childOut, Stream errDrain,
            IntPtr childProcess, bool checkPassword, string salt, string hash) {
            int closed = 0;
            Action shutdown = delegate {
                if (Interlocked.Exchange(ref closed, 1) != 0) return;
                try { childIn.Close(); } catch {}
                try { CancelIoEx(pipe.SafePipeHandle, IntPtr.Zero); } catch {}
            };
            ThreadPool.QueueUserWorkItem(delegate {
                byte[] sink = new byte[1024];
                try { while (errDrain.Read(sink, 0, sink.Length) > 0) {} } catch {}
            });
            var toChild = new Thread(delegate() {
                byte[] buf = new byte[16384];
                try {
                    int n;
                    while (!stopping && Volatile.Read(ref closed) == 0 && (n = pipe.Read(buf, 0, buf.Length)) > 0) {
                        childIn.Write(buf, 0, n);
                        childIn.Flush();
                    }
                } catch {}
                finally {
                    Array.Clear(buf, 0, buf.Length);
                    shutdown();
                }
            }) { IsBackground = true };
            var policyWatch = new Thread(delegate() {
                try {
                    while (!stopping && Volatile.Read(ref closed) == 0) {
                        if (WaitForSingleObject(childProcess, 400) == 0) break;
                        AccessPolicy current = ReadPolicy();
                        bool valid = current.enabled && (!checkPassword || (current.password != null &&
                            current.password.salt == salt && current.password.hash == hash));
                        if (!valid) {
                            WriteWireError(pipe, "expired");
                            shutdown();
                            break;
                        }
                    }
                } catch { shutdown(); }
                if (stopping) shutdown();
            }) { IsBackground = true };
            toChild.Start();
            policyWatch.Start();
            byte[] outBuf = new byte[65536];
            try {
                int n;
                while (!stopping && Volatile.Read(ref closed) == 0 && (n = childOut.Read(outBuf, 0, outBuf.Length)) > 0) {
                    pipe.Write(outBuf, 0, n);
                    pipe.Flush();
                }
            } catch {}
            finally {
                Array.Clear(outBuf, 0, outBuf.Length);
                shutdown();
                toChild.Join(500);
                policyWatch.Join(500);
            }
        }

        // --- Protected installer / uninstaller / UAC elevation helpers ---

        static void NoReparseChain(string fullPath) {
            string current = Path.GetFullPath(fullPath);
            while (!String.IsNullOrEmpty(current)) {
                if (Directory.Exists(current) || File.Exists(current)) {
                    if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
                        throw new IOException("Reparse point rejected: " + current);
                }
                string parent = Path.GetDirectoryName(current);
                if (parent == current) break;
                current = parent;
            }
        }

        static DirectorySecurity AdminOnlyDirAcl() {
            var sec = new DirectorySecurity();
            sec.SetAccessRuleProtection(true, false);
            var flags = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
            sec.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                FileSystemRights.FullControl, flags, PropagationFlags.None, AccessControlType.Allow));
            sec.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
                FileSystemRights.FullControl, flags, PropagationFlags.None, AccessControlType.Allow));
            return sec;
        }

        static FileSecurity AdminOnlyFileAcl() {
            var sec = new FileSecurity();
            sec.SetAccessRuleProtection(true, false);
            sec.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                FileSystemRights.FullControl, AccessControlType.Allow));
            sec.AddAccessRule(new FileSystemAccessRule(new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
                FileSystemRights.FullControl, AccessControlType.Allow));
            return sec;
        }

        static void EnsureProtectedDir(string path) {
            NoReparseChain(path);
            DirectorySecurity acl = AdminOnlyDirAcl();
            if (!Directory.Exists(path)) Directory.CreateDirectory(path, acl);
            else Directory.SetAccessControl(path, acl);
            NoReparseChain(path);
        }

        static void WriteProtectedFile(string target, byte[] bytes) {
            string dir = Path.GetDirectoryName(target);
            string temp = Path.Combine(dir, Path.GetRandomFileName());
            bool created = false;
            try {
                using (var fs = new FileStream(temp, FileMode.CreateNew, FileSystemRights.FullControl,
                    FileShare.None, 4096, FileOptions.WriteThrough, AdminOnlyFileAcl())) {
                    created = true;
                    fs.Write(bytes, 0, bytes.Length);
                    fs.Flush(true);
                }
                if (!MoveFileExW(temp, target, 1 | 8)) throw new IOException("Atomic replace failed");
                created = false;
            } finally {
                if (created) { try { File.Delete(temp); } catch {} }
            }
        }

        static string ProgramDataRoot() {
            string baseDir = Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);
            if (String.IsNullOrEmpty(baseDir)) baseDir = @"C:\ProgramData";
            string vendor = Path.Combine(baseDir, "DEV Anywhere");
            NoReparseChain(vendor);
            if (!Directory.Exists(vendor)) Directory.CreateDirectory(vendor);
            string root = Path.Combine(vendor, "windows-desktop");
            EnsureProtectedDir(root);
            return root;
        }

        static void StopExistingServiceIfPresent(string serviceName) {
            try {
                using (var sc = new ServiceController(serviceName)) {
                    if (sc.Status != ServiceControllerStatus.Stopped && sc.Status != ServiceControllerStatus.StopPending)
                        sc.Stop();
                    sc.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(10));
                }
            } catch (InvalidOperationException) {
                // Service is not installed yet.
            }
        }

        static byte[] ConsumeStagingFile(string stagingPath) {
            string full = Path.GetFullPath(stagingPath);
            if (!File.Exists(full) || (File.GetAttributes(full) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("Invalid staging file");
            byte[] content = File.ReadAllBytes(full);
            try {
                byte[] zeros = new byte[content.Length];
                File.WriteAllBytes(full, zeros);
            } catch {}
            try { File.Delete(full); } catch {}
            if (content.Length == 0 || content.Length > 4096) throw new InvalidDataException("Invalid auth size");
            var check = new JavaScriptSerializer().Deserialize<AccessPolicy>(Wire.Utf8.GetString(content));
            if (check == null || check.version != 1) throw new InvalidDataException("Invalid auth payload");
            return content;
        }

        internal static void Install(string id, string serviceName, string pipeName, string profile,
            string ownerSidStr, string ownerName, string stagingFile) {
            if (!ConsoleOwner.IsElevatedAdmin()) throw new UnauthorizedAccessException("Administrator required");
            if (!System.Text.RegularExpressions.Regex.IsMatch(id, @"^[0-9a-f]{16}$"))
                throw new ArgumentException("Invalid service id");
            new SecurityIdentifier(ownerSidStr); // Validate SID syntax.
            byte[] authBytes = ConsumeStagingFile(stagingFile);
            try {
                string root = ProgramDataRoot();
                string dir = Path.Combine(root, id);
                EnsureProtectedDir(dir);
                StopExistingServiceIfPresent(serviceName);

                string currentExe = Process.GetCurrentProcess().MainModule.FileName;
                string targetExe = Path.Combine(dir, "desktop.exe");
                if (!String.Equals(Path.GetFullPath(currentExe), Path.GetFullPath(targetExe), StringComparison.OrdinalIgnoreCase)) {
                    WriteProtectedFile(targetExe, File.ReadAllBytes(currentExe));
                } else {
                    File.SetAccessControl(targetExe, AdminOnlyFileAcl());
                }

                var cfg = new ServiceBinding {
                    version = 1,
                    profile = profile,
                    ownerSid = ownerSidStr,
                    ownerName = ownerName,
                    pipeName = pipeName,
                    serviceName = serviceName
                };
                WriteProtectedFile(Path.Combine(dir, "service.json"),
                    Wire.Utf8.GetBytes(new JavaScriptSerializer().Serialize(cfg)));
                WriteProtectedFile(Path.Combine(dir, "auth.json"), authBytes);

                string binPath = "\"" + targetExe + "\" --service \"" + dir + "\"";
                string display = "DEV Anywhere Windows Desktop (" + profile + ")";
                IntPtr scm = OpenSCManagerW(null, null, 0xf003f);
                if (scm == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
                try {
                    IntPtr svc = OpenServiceW(scm, serviceName, 0xf01ff);
                    if (svc == IntPtr.Zero) {
                        svc = CreateServiceW(scm, serviceName, display, 0xf01ff, 0x10, 2, 1,
                            binPath, null, IntPtr.Zero, null, "LocalSystem", null);
                        if (svc == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
                    } else {
                        if (!ChangeServiceConfigW(svc, 0x10, 2, 1, binPath, null, IntPtr.Zero, null,
                            "LocalSystem", null, display)) {
                            int err = Marshal.GetLastWin32Error();
                            CloseServiceHandle(svc);
                            throw new Win32Exception(err);
                        }
                    }
                    CloseServiceHandle(svc);
                } finally {
                    CloseServiceHandle(scm);
                }

                using (var sc = new ServiceController(serviceName)) {
                    sc.Start();
                    sc.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromSeconds(12));
                }
            } finally {
                Array.Clear(authBytes, 0, authBytes.Length);
            }
        }

        internal static void SyncAuth(string id, string stagingFile) {
            if (!ConsoleOwner.IsElevatedAdmin()) throw new UnauthorizedAccessException("Administrator required");
            if (!System.Text.RegularExpressions.Regex.IsMatch(id, @"^[0-9a-f]{16}$"))
                throw new ArgumentException("Invalid service id");
            byte[] authBytes = ConsumeStagingFile(stagingFile);
            try {
                string dir = Path.Combine(ProgramDataRoot(), id);
                if (!Directory.Exists(dir)) return;
                EnsureProtectedDir(dir);
                WriteProtectedFile(Path.Combine(dir, "auth.json"), authBytes);
            } finally {
                Array.Clear(authBytes, 0, authBytes.Length);
            }
        }

        internal static void Uninstall(string id, string serviceName) {
            if (!ConsoleOwner.IsElevatedAdmin()) throw new UnauthorizedAccessException("Administrator required");
            if (!System.Text.RegularExpressions.Regex.IsMatch(id, @"^[0-9a-f]{16}$"))
                throw new ArgumentException("Invalid service id");
            StopExistingServiceIfPresent(serviceName);
            IntPtr scm = OpenSCManagerW(null, null, 0xf003f);
            if (scm != IntPtr.Zero) {
                try {
                    IntPtr svc = OpenServiceW(scm, serviceName, 0x10000); // DELETE
                    if (svc != IntPtr.Zero) {
                        DeleteService(svc);
                        CloseServiceHandle(svc);
                    }
                } finally {
                    CloseServiceHandle(scm);
                }
            }
            string dir = Path.Combine(ProgramDataRoot(), id);
            for (int attempt = 0; attempt < 10 && Directory.Exists(dir); ++attempt) {
                try { Directory.Delete(dir, true); break; }
                catch { Thread.Sleep(150); }
            }
        }

        internal static void VerifySecurity(string dir, string pipeName, string ownerSidValue) {
            DirectorySecurity dacl = Directory.GetAccessControl(dir, AccessControlSections.Access);
            if (!dacl.AreAccessRulesProtected)
                throw new InvalidOperationException("Service directory DACL is not protected");
            var sids = new List<string>();
            foreach (FileSystemAccessRule rule in dacl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
                string val = rule.IdentityReference.Value;
                if (!sids.Contains(val)) sids.Add(val);
            }
            sids.Sort(StringComparer.Ordinal);
            string joined = String.Join(",", sids.ToArray());
            if (joined != "S-1-5-18,S-1-5-32-544")
                throw new InvalidOperationException("Unexpected service directory DACL: " + joined);

            using (var client = new NamedPipeClientStream(".", pipeName,
                PipeAccessRights.ReadWrite | PipeAccessRights.ReadPermissions,
                PipeOptions.None, TokenImpersonationLevel.None, HandleInheritability.None)) {
                client.Connect(3000);
                PipeSecurity pacl = client.GetAccessControl();
                if (!pacl.AreAccessRulesProtected)
                    throw new InvalidOperationException("Named pipe DACL is not protected");
                PipeAccessRule ownerRule = null;
                foreach (PipeAccessRule rule in pacl.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
                    if (rule.AccessControlType == AccessControlType.Allow &&
                        String.Equals(rule.IdentityReference.Value, ownerSidValue, StringComparison.OrdinalIgnoreCase)) {
                        ownerRule = rule;
                        break;
                    }
                }
                if (ownerRule == null)
                    throw new InvalidOperationException("Missing Allow pipe ACE for owner " + ownerSidValue);
                int mask = (int)ownerRule.PipeAccessRights;
                if ((mask & 0x0012019F) != 0x0012019F)
                    throw new InvalidOperationException("Owner pipe ACE missing libuv GENERIC_READ|GENERIC_WRITE bits: 0x" + mask.ToString("X"));
                if ((mask & 0x000D0000) != 0)
                    throw new InvalidOperationException("Owner pipe ACE grants DELETE/WRITE_DAC/WRITE_OWNER: 0x" + mask.ToString("X"));
            }

            bool squatted = false;
            try {
                using (new NamedPipeServerStream(pipeName, PipeDirection.InOut, PipePoolSize)) {
                    squatted = true;
                }
            } catch (IOException) {
            } catch (UnauthorizedAccessException) {
            }
            if (squatted)
                throw new InvalidOperationException("Expected all pipe server instances to be held by LocalSystem service");
        }

        // Returns 0 on success, 12 if user cancelled UAC (ERROR_CANCELLED = 1223), or child's exit code.
        internal static int Elevate(string parameters) {
            string exe = Process.GetCurrentProcess().MainModule.FileName;
            var sei = new ShellExecuteInfo {
                cbSize = Marshal.SizeOf(typeof(ShellExecuteInfo)),
                fMask = 0x00000040, // SEE_MASK_NOCLOSEPROCESS
                lpVerb = "runas",
                lpFile = exe,
                lpParameters = parameters,
                lpDirectory = Path.GetDirectoryName(exe),
                nShow = 0 // SW_HIDE
            };
            if (!ShellExecuteExW(ref sei)) {
                int err = Marshal.GetLastWin32Error();
                return err == 1223 ? 12 : 1;
            }
            try {
                if (sei.hProcess == IntPtr.Zero) return 1;
                if (WaitForSingleObject(sei.hProcess, 90000) != 0) return 1;
                uint code;
                return GetExitCodeProcess(sei.hProcess, out code) ? (int)code : 1;
            } finally {
                if (sei.hProcess != IntPtr.Zero) CloseHandle(sei.hProcess);
            }
        }
    }
}
