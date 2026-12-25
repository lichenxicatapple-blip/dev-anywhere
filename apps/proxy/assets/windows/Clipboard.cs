using System;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace DevAnywhere.Desktop {
    // This message-only window lives on a fixed STA on the normal desktop.
    // The listener never samples pre-grant contents or replays failed writes.
    sealed class ClipboardMonitor : NativeWindow, IDisposable {
        [DllImport("user32.dll")] static extern bool AddClipboardFormatListener(IntPtr window);
        [DllImport("user32.dll")] static extern bool RemoveClipboardFormatListener(IntPtr window);
        [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
        [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern uint RegisterClipboardFormatW(string format);
        [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
        [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr window);
        [DllImport("user32.dll")] static extern bool CloseClipboard();
        [DllImport("user32.dll")] static extern bool EmptyClipboard();
        [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
        [DllImport("user32.dll")] static extern IntPtr SetClipboardData(uint format, IntPtr value);
        [DllImport("kernel32.dll")] static extern IntPtr GlobalAlloc(int flags,UIntPtr size);
        [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr data);
        [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr data);
        [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr data);
        [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr data);
        [DllImport("wtsapi32.dll")] static extern bool WTSRegisterSessionNotification(IntPtr window,int flags);
        [DllImport("wtsapi32.dll")] static extern bool WTSUnRegisterSessionNotification(IntPtr window);

        const uint UnicodeText=13;
        readonly Action<long,byte[]> receive;
        readonly object gate = new object();
        Thread thread;
        ManualResetEventSlim initialized;
        WindowsFormsSynchronizationContext context;
        uint excluded,history,cloud,baseline;
        long grant;
        bool listening, disposed;

        internal ClipboardMonitor(Action<long,byte[]> callback) {
            receive=callback;
        }

        bool EnsureStarted() {
            lock (gate) {
                if (disposed || ConsoleOwner.OnSecureDesktop || ConsoleOwner.IsLocked) return false;
                if (context != null && thread != null && thread.IsAlive) return true;
                initialized = new ManualResetEventSlim();
                context = null;
                thread = new Thread(Run) {IsBackground=true};
                thread.SetApartmentState(ApartmentState.STA);
                thread.Start();
            }
            return initialized.Wait(3000) && context != null;
        }

        void Run() {
            try {
                CreateHandle(new CreateParams { Parent = new IntPtr(-3) });
                WTSRegisterSessionNotification(Handle,0);
                excluded=RegisterClipboardFormatW("ExcludeClipboardContentFromMonitorProcessing");
                history=RegisterClipboardFormatW("CanIncludeInClipboardHistory");
                cloud=RegisterClipboardFormatW("CanUploadToCloudClipboard");
                context = new WindowsFormsSynchronizationContext();
                initialized.Set();
                Application.Run();
            } catch { ConsoleOwner.Lost=true; }
            finally {
                initialized.Set();
                if (listening) RemoveClipboardFormatListener(Handle);
                if (Handle!=IntPtr.Zero) { WTSUnRegisterSessionNotification(Handle); DestroyHandle(); }
                if (context!=null) context.Dispose();
            }
        }
        protected override void WndProc(ref Message m) {
            if (m.Msg==0x2b1) { // WM_WTSSESSION_CHANGE
                int change=m.WParam.ToInt32();
                if (change==2 || change==4 || change==6 || change==7) {
                    Interlocked.Exchange(ref grant,0);
                    if (!ConsoleOwner.SystemMode) ConsoleOwner.Lost=true;
                }
            }
            if (m.Msg==0x31d && Interlocked.Read(ref grant)>0) {
                try { Read(); } catch { /* Skip unavailable or malformed clipboard entries. */ }
            }
            base.WndProc(ref m);
        }
        bool OnThread(Func<bool> work) {
            var completed=new TaskCompletionSource<bool>();
            context.Post(delegate {
                if (completed.Task.IsCompleted) return;
                try { completed.TrySetResult(work()); }
                catch { completed.TrySetResult(false); }
            },null);
            if (!completed.Task.Wait(1500)) {
                completed.TrySetResult(false);
                Interlocked.Exchange(ref grant,0);
                throw new DesktopFailure("input_failed");
            }
            return completed.Task.Result;
        }

        internal bool Set(long id) {
            Interlocked.Exchange(ref grant,0);
            if (id == 0) {
                if (context == null || thread == null || !thread.IsAlive) return true;
            } else {
                if (ConsoleOwner.IsLocked || ConsoleOwner.OnSecureDesktop || !EnsureStarted()) return false;
            }
            return OnThread(delegate {
                if (listening) {RemoveClipboardFormatListener(Handle); listening=false;}
                if (id==0) return true;
                if (ConsoleOwner.IsLocked || ConsoleOwner.OnSecureDesktop) return false;
                ConsoleOwner.RequireActive();
                if (id<0 || excluded==0 || history==0 || cloud==0 || !AddClipboardFormatListener(Handle)) return false;
                listening=true;
                baseline=GetClipboardSequenceNumber();
                Interlocked.Exchange(ref grant,id);
                return true;
            });
        }
        static bool AllowedFlag(uint format) {
            if (!IsClipboardFormatAvailable(format)) return true;
            IntPtr item=GetClipboardData(format);
            if (item==IntPtr.Zero || GlobalSize(item).ToUInt64()<4) return false;
            IntPtr value=GlobalLock(item);
            if (value==IntPtr.Zero) return false;
            try { return Marshal.ReadInt32(value)==1; }
            finally {GlobalUnlock(item);}
        }
        internal static bool Allowed(bool concealed,bool historyAllowed,bool cloudAllowed) {
            return !concealed && historyAllowed && cloudAllowed;
        }

        void Read() {
            long id=Interlocked.Read(ref grant);
            uint seq=GetClipboardSequenceNumber();
            if (id<=0 || seq==0 || seq==baseline) return;
            baseline=seq;
            ConsoleOwner.RequireActive();
            if (!OpenClipboard(Handle)) return;
            string text;
            try {
                if (!IsClipboardFormatAvailable(UnicodeText) || IsClipboardFormatAvailable(excluded) ||
                    !Allowed(false,AllowedFlag(history),AllowedFlag(cloud))) return;
                IntPtr item=GetClipboardData(UnicodeText);
                if (item==IntPtr.Zero) return;
                ulong size=GlobalSize(item).ToUInt64();
                if (size<4 || size>65536 || size%2!=0) return;
                IntPtr data=GlobalLock(item);
                if (data==IntPtr.Zero) return;
                try {
                    int limit=(int)Math.Min(size/2,16385UL), count=0;
                    while (count<limit && Marshal.ReadInt16(data,count*2)!=0) ++count;
                    if (count==0 || count>=limit) return;
                    text=Marshal.PtrToStringUni(data,count);
                } finally { GlobalUnlock(item); }
            } finally { CloseClipboard(); }
            if (GetClipboardSequenceNumber()!=seq || id!=Interlocked.Read(ref grant)) return;
            byte[] bytes=Wire.Utf8.GetBytes(text);
            try {
                ConsoleOwner.RequireActive();
                if (bytes.Length<=16384 && id==Interlocked.Read(ref grant)) receive(id,bytes);
            } finally {Array.Clear(bytes,0,bytes.Length);}
        }

        static bool Put(uint format,byte[] bytes) {
            IntPtr item=GlobalAlloc(0x42,new UIntPtr((uint)bytes.Length));
            if (item==IntPtr.Zero) return false;
            try {
                IntPtr ptr=GlobalLock(item);
                if (ptr==IntPtr.Zero) return false;
                try {Marshal.Copy(bytes,0,ptr,bytes.Length);}
                finally { GlobalUnlock(item); }
                if (SetClipboardData(format,item)==IntPtr.Zero) return false;
                item=IntPtr.Zero;
                return true;
            } finally {if (item!=IntPtr.Zero) GlobalFree(item);}
        }
        internal bool Write(long id,string text) {
            if (ConsoleOwner.IsLocked || ConsoleOwner.OnSecureDesktop || !EnsureStarted()) return false;
            if (id<=0 || String.IsNullOrEmpty(text) || text.IndexOf('\0')>=0 || Wire.Utf8.GetByteCount(text)>16384) return false;
            return OnThread(delegate {
                if (id!=Interlocked.Read(ref grant)) return false;
                ConsoleOwner.RequireActive();
                if (!OpenClipboard(Handle)) return false;
                try {
                    if (!EmptyClipboard() || !Put(history,new byte[4]) || !Put(cloud,new byte[4])) return false;
                    byte[] bytes=System.Text.Encoding.Unicode.GetBytes(text+"\0");
                    try {return Put(UnicodeText,bytes);}
                    finally {Array.Clear(bytes,0,bytes.Length);}
                } finally {CloseClipboard();baseline=GetClipboardSequenceNumber();}
            });
        }
        public void Dispose() {
            disposed = true;
            Interlocked.Exchange(ref grant,0);
            Thread t = thread;
            WindowsFormsSynchronizationContext ctx = context;
            if (t != null && t.IsAlive) {
                try { if (ctx != null) ctx.Post(delegate {Application.ExitThread();},null); } catch {}
                t.Join(300);
            }
            if (initialized != null && (t == null || !t.IsAlive)) initialized.Dispose();
        }
    }
}
