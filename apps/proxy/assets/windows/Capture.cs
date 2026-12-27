using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;

namespace DevAnywhere.Desktop {
    [StructLayout(LayoutKind.Sequential)]
    struct Rect {
        internal int Left, Top, Right, Bottom;
        internal int Width { get { return Right - Left; } }
        internal int Height { get { return Bottom - Top; } }
    }
    sealed class Display {
        [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
        struct Info {
            internal int Size;
            internal Rect Bounds, Work;
            internal int Flags;
            [MarshalAs(UnmanagedType.ByValTStr,SizeConst=32)] internal string Device;
        }
        delegate bool Enumerate(IntPtr monitor, IntPtr dc, IntPtr rect, IntPtr data);
        [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, Enumerate callback, IntPtr data);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool GetMonitorInfoW(IntPtr monitor, ref Info info);

        internal IntPtr Handle;
        internal string Id, Name;
        internal Rect Bounds;
        internal bool Primary;
        internal int Width { get { return Bounds.Width; } }
        internal int Height { get { return Bounds.Height; } }
        internal bool StillCurrent() {
            if (Handle == IntPtr.Zero) return true;
            var info=new Info { Size=Marshal.SizeOf(typeof(Info)) };
            return GetMonitorInfoW(Handle,ref info) && info.Bounds.Equals(Bounds) && info.Device==Name;
        }

        [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);

        internal static List<Display> List(bool allowFallback = false) {
            var displays = new List<Display>();
            int primaries = 0;
            bool success = EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr monitor, IntPtr dc, IntPtr rect, IntPtr data) {
                var info = new Info { Size = Marshal.SizeOf(typeof(Info)) };
                if (!GetMonitorInfoW(monitor, ref info)) return false;
                var bounds = info.Bounds;
                if (bounds.Width < 2 || bounds.Height < 2 || bounds.Width > 65535 || bounds.Height > 65535 ||
                    (long)bounds.Width * bounds.Height > 36000000) return false;
                string raw = info.Device.StartsWith(@"\\.\", StringComparison.Ordinal) ? info.Device.Substring(4) : info.Device;
                string id = System.Text.RegularExpressions.Regex.Replace(raw, @"[^A-Za-z0-9_-]", "_");
                if (id.Length == 0 || id.Length > 64 || id == "all" ||
                    displays.Exists(d => d.Id == id)) return false;
                bool primary = (info.Flags & 1) != 0;
                if (primary) ++primaries;
                displays.Add(new Display { Handle = monitor, Name = info.Device, Id = id, Primary = primary, Bounds = bounds });
                return true;
            }, IntPtr.Zero);
            if ((!success || primaries != 1) && allowFallback) {
                int w = GetSystemMetrics(0), h = GetSystemMetrics(1);
                if (w >= 2 && h >= 2 && w <= 65535 && h <= 65535 && (long)w * h <= 36000000) {
                    displays.Clear();
                    displays.Add(new Display {
                        Handle = IntPtr.Zero, Name = "DISPLAY1", Id = "DISPLAY1", Primary = true,
                        Bounds = new Rect { Left = 0, Top = 0, Right = w, Bottom = h }
                    });
                    return displays;
                }
            }
            if (!success || primaries != 1) throw new DesktopFailure("setup_required");
            displays.Sort(delegate(Display a, Display b) {
                int primary = b.Primary.CompareTo(a.Primary);
                if (primary != 0) return primary;
                int x = a.Bounds.Left.CompareTo(b.Bounds.Left);
                if (x != 0) return x;
                int y = a.Bounds.Top.CompareTo(b.Bounds.Top);
                return y != 0 ? y : String.CompareOrdinal(a.Id,b.Id);
            });
            if (displays.Count > 8) displays.RemoveRange(8, displays.Count-8);
            return displays;
        }
        internal static bool Same(List<Display> old, List<Display> current) {
            if (old.Count != current.Count) return false;
            for (int i = 0; i < old.Count; ++i)
                if (old[i].Id != current[i].Id || old[i].Handle != current[i].Handle ||
                    !old[i].Bounds.Equals(current[i].Bounds) || old[i].Primary != current[i].Primary) return false;
            return true;
        }
        internal void Size(int limit, out int w, out int h) {
            if (limit != 720 && limit != 1080 && limit != 1440) throw new DesktopFailure("protocol");
            double scale = Math.Min(1.0, Math.Min(limit*16.0/9.0/Math.Max(Width, Height), (double)limit/Math.Min(Width, Height)));
            w = Math.Max(2, ((int)(scale*Width)) & ~1);
            h = Math.Max(2, ((int)(scale*Height)) & ~1);
        }
    }

    sealed class Dib : IDisposable {
        [StructLayout(LayoutKind.Sequential)]
        struct BitmapInfo {
            internal int Size, Width, Height;
            internal ushort Planes, Bits;
            internal int Compression, Bytes, X, Y, Colors, Important, Mask;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct CursorInfo { internal int Size, Flags; internal IntPtr Icon; internal int X,Y; }
        [StructLayout(LayoutKind.Sequential)]
        struct IconInfo { internal int IsIcon, HotX, HotY; internal IntPtr Mask, Color; }

        [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hwnd);
        [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
        [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CursorInfo cursor);
        [DllImport("user32.dll")] static extern bool GetIconInfo(IntPtr icon,out IconInfo info);
        [DllImport("user32.dll")] static extern bool DrawIconEx(IntPtr dc, int x, int y, IntPtr icon, int width, int height, int step, IntPtr brush, int flags);
        [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
        [DllImport("gdi32.dll")] static extern IntPtr CreateDIBSection(IntPtr dc,ref BitmapInfo info,int mode,out IntPtr bits,IntPtr section,uint offset);
        [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc,IntPtr obj);
        [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
        [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr dest,int dx,int dy,int width,int height,IntPtr src,int x,int y,int op);
        [DllImport("gdi32.dll")] static extern bool GdiFlush();
        [DllImport("gdi32.dll")] static extern bool PatBlt(IntPtr dest,int x,int y,int width,int height,int op);

        internal IntPtr Bits;
        readonly int width,height;
        IntPtr dc,bitmap,old;

        internal Dib(int w,int h) {
            width = w; height = h;
            var header = new BitmapInfo {Size=40,Width=w,Height=-h,Planes=1,Bits=32};
            try {
                dc = CreateCompatibleDC(IntPtr.Zero);
                bitmap = CreateDIBSection(dc,ref header,0,out Bits,IntPtr.Zero,0);
                if (dc == IntPtr.Zero || bitmap == IntPtr.Zero || Bits == IntPtr.Zero) throw new IOException();
                old = SelectObject(dc,bitmap);
                if (old == IntPtr.Zero || old == new IntPtr(-1)) throw new IOException();
            } catch { Dispose(); throw; }
        }

        internal static void Cursor(IntPtr target, Rect bounds) {
            var cursor = new CursorInfo { Size = Marshal.SizeOf(typeof(CursorInfo)) };
            IconInfo info;
            if (!GetCursorInfo(ref cursor) || cursor.Flags != 1 || !GetIconInfo(cursor.Icon,out info)) return;
            try {
                DrawIconEx(target,cursor.X-bounds.Left-info.HotX,cursor.Y-bounds.Top-info.HotY,
                    cursor.Icon,0,0,0,IntPtr.Zero,3);
            } finally {
                if (info.Mask != IntPtr.Zero) DeleteObject(info.Mask);
                if (info.Color != IntPtr.Zero) DeleteObject(info.Color);
            }
        }

        [DllImport("gdi32.dll", CharSet=CharSet.Unicode)] static extern IntPtr CreateDCW(string driver, string device, string output, IntPtr init);

        internal void Grab(Rect bounds) {
            ConsoleOwner.RequireActive();
            IntPtr src = GetDC(IntPtr.Zero);
            bool created = false;
            if (src == IntPtr.Zero) {
                src = CreateDCW("DISPLAY", null, null, IntPtr.Zero);
                created = src != IntPtr.Zero;
            }
            if (src == IntPtr.Zero) throw new DesktopFailure("locked");
            try {
                if (!BitBlt(dc,0,0,width,height,src,bounds.Left,bounds.Top,0x40cc0020)) throw new DesktopFailure("disconnected");
                Cursor(dc,bounds);
                GdiFlush();
            } finally {
                if (created) DeleteDC(src);
                else ReleaseDC(IntPtr.Zero,src);
            }
        }

        // The Windows CI fixture uses only memory DCs, never the real screen.
        internal void Pattern(Dib source, int frame) {
            if (!PatBlt(source.dc,0,0,width,height,0x42) ||
                !PatBlt(source.dc,8+(frame*11)%200,12,96,60,0xff0062) ||
                !BitBlt(dc,0,0,width,height,source.dc,0,0,0xcc0020)) throw new IOException();
            GdiFlush();
        }
        internal void DrawPointer(Rect bounds) { Cursor(dc,bounds); GdiFlush(); }

        public void Dispose() {
            if (old != IntPtr.Zero) SelectObject(dc,old);
            if (bitmap != IntPtr.Zero) DeleteObject(bitmap);
            if (dc != IntPtr.Zero) DeleteDC(dc);
            old = bitmap = dc = Bits = IntPtr.Zero;
        }
    }

    // Sample a 2x2 block at a time and write both planes directly. All
    // arithmetic, including studio-range BT.709 chroma, stays in this loop.
    sealed class CpuScale {
        readonly int[] xs,ys;
        internal CpuScale(int sw,int sh,int w,int h) {
            xs = new int[w]; ys = new int[h];
            for (int i=0; i<w; ++i) xs[i] = ((2*i+1)*sw/(2*w))*4;
            for (int i=0; i<h; ++i) ys[i] = ((2*i+1)*sh/(2*h))*sw*4;
        }
        internal unsafe void Convert(IntPtr src, byte[] nv12) {
            int w=xs.Length,h=ys.Length;
            if (src == IntPtr.Zero || nv12.Length != w*h*3/2) throw new InvalidDataException();
            byte* input=(byte*)src;
            fixed(byte* dest=nv12) {
                for (int y=0; y<h; y+=2) {
                    byte* uv = dest + w*h + (y/2)*w;
                    for (int x=0; x<w; x+=2) {
                        int r=0,g=0,b=0;
                        for (int row=y; row<y+2; ++row) {
                            byte* line = input + ys[row];
                            byte* luma = dest + row*w;
                            for (int col=x; col<x+2; ++col) {
                                byte* p = line + xs[col];
                                r+=p[2]; g+=p[1]; b+=p[0];
                                luma[col] = (byte)(16 + ((47*p[2]+157*p[1]+16*p[0]+128)>>8));
                            }
                        }
                        uv[x] = (byte)(128+((-26*r-86*g+112*b+512)>>10));
                        uv[x+1] = (byte)(128+((112*r-102*g-10*b+512)>>10));
                    }
                }
            }
        }
    }

    sealed class Capture : IDisposable {
        [DllImport("msvcrt.dll", CallingConvention=CallingConvention.Cdecl)] static extern int memcmp(IntPtr first,IntPtr second, UIntPtr size);
        internal readonly int Width, Height;
        internal byte[] Frame;
        internal bool HasFrame { get; private set; }
        readonly Display display;
        readonly CpuScale scaler;
        byte[] scratch;
        Duplication dx;
        Dib dib;
        long retry;
        bool dxgiUnsupported;
        internal Capture(Display target,int maxHeight) {
            display = target;
            target.Size(maxHeight,out Width,out Height);
            Frame = new byte[Width*Height*3/2];
            scratch = new byte[Frame.Length];
            scaler = new CpuScale(display.Width,display.Height,Width,Height);
        }
        internal bool Update(long now) {
            bool allowDxgi = !dxgiUnsupported && !ConsoleOwner.OnSecureDesktop && display.Handle != IntPtr.Zero;
            if (!allowDxgi && dx != null) { dx.Dispose(); dx = null; }
            if (allowDxgi && dx == null && now >= retry) {
                try { dx = new Duplication(display,Width,Height); }
                catch (COMException ex) {
                    // Hybrid/Optimus systems reject DuplicateOutput under SYSTEM with DXGI_ERROR_UNSUPPORTED.
                    if (ex.ErrorCode == unchecked((int)0x887a0004)) dxgiUnsupported = true;
                    else retry = now + 5000;
                }
                catch { retry = now + 5000; }
            }
            if (dx != null) {
                try {
                    if (dx.Grab(scratch,scaler,ref dib)) { HasFrame=true; Swap(); return true; }
                    if (HasFrame) return false;
                } catch (DesktopFailure) { throw; }
                catch {
                    dx.Dispose(); dx=null;
                    retry=now+5000;
                }
            }
            if (dib == null) dib = new Dib(display.Width,display.Height);
            dib.Grab(display.Bounds);
            scaler.Convert(dib.Bits,scratch);
            if (HasFrame && Same()) return false;
            HasFrame=true; Swap(); return true;
        }
        void Swap() { byte[] tmp=Frame; Frame=scratch; scratch=tmp; }
        unsafe bool Same() {
            fixed(byte* a=Frame,b=scratch) {
                UIntPtr count = new UIntPtr((uint)Frame.Length);
                return memcmp((IntPtr)a,(IntPtr)b,count)==0;
            }
        }
        public void Dispose() {
            if (dx != null) dx.Dispose();
            if (dib != null) dib.Dispose();
            Array.Clear(Frame,0,Frame.Length); Array.Clear(scratch,0,scratch.Length);
        }
    }
}
