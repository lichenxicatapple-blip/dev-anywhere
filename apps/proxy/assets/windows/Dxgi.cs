using System;
using System.IO;
using System.Runtime.InteropServices;

namespace DevAnywhere.Desktop {
    // Each duplication object, context and video processor shares the
    // adapter which owns the monitor (including switchable-GPU laptops).
    sealed class Duplication : IDisposable {
        [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
        struct OutputDesc {
            [MarshalAs(UnmanagedType.ByValTStr,SizeConst=32)] internal string Name;
            internal Rect Area;
            internal int Attached, Rotation;
            internal IntPtr Monitor;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct Texture {
            internal int Width,Height,Levels,ArraySize,Format,Count,Quality,Usage,Bind,Cpu,Misc;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct FrameInfo {
            internal long Presented, MouseChanged;
            internal int Frames,Coalesced,Protected,X,Y,Visible,Metadata,Shape;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct Mapping { internal IntPtr Data; internal int RowPitch, DepthPitch; }

        [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid iid, out IntPtr factory);
        [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter,int driver,IntPtr software,
            int flags,IntPtr levels,int count,int sdk,out IntPtr device,out int selected,out IntPtr context);
        [DllImport("kernel32.dll",EntryPoint="RtlMoveMemory")]
        static extern void CopyMemory(IntPtr dest, IntPtr src, UIntPtr count);

        delegate int EnumObject(IntPtr obj,int index,out IntPtr value);
        delegate int Description(IntPtr output,out OutputDesc desc);
        delegate int Duplicate(IntPtr output,IntPtr device,out IntPtr result);
        delegate int Acquire(IntPtr dup,int timeout,out FrameInfo info,out IntPtr resource);
        delegate int Release(IntPtr dup);
        delegate void TextureInfo(IntPtr texture,out Texture info);
        delegate int CreateTexture(IntPtr device,ref Texture desc,IntPtr initial,out IntPtr texture);
        delegate void Copy(IntPtr context,IntPtr dest,IntPtr src);
        delegate int Map(IntPtr context,IntPtr src,int resource,int mode,int flags,out Mapping mapping);
        delegate void Unmap(IntPtr context,IntPtr src,int resource);

        readonly Display screen;
        readonly int width,height;
        IntPtr device,context,duplication,desktop,staging;
        int rotation;
        Processor gpu;
        bool cpuOnly, cursorVisible, hasDesktop;

        internal Duplication(Display target, int w, int h) {
            screen=target; width=w; height=h;
            var iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
            IntPtr factory;
            Com.Check(CreateDXGIFactory1(ref iid,out factory));
            try {
                for(int a=0; a<32; ++a) {
                    IntPtr adapter;
                    if (Com.Slot<EnumObject>(factory,12)(factory,a,out adapter)<0) break;
                    try {
                        for (int i=0;i<32;++i) {
                            IntPtr output;
                            if (Com.Slot<EnumObject>(adapter,7)(adapter,i,out output)<0) break;
                            try {
                                OutputDesc info;
                                Com.Check(Com.Slot<Description>(output,7)(output,out info));
                                if (info.Attached==0 || info.Monitor!=target.Handle) continue;
                                if (!info.Area.Equals(target.Bounds)) throw new InvalidDataException();
                                rotation = info.Rotation;
                                if (rotation < 1 || rotation > 4) throw new InvalidDataException();
                                int selected;
                                Com.Check(D3D11CreateDevice(adapter,0,IntPtr.Zero,0x20,IntPtr.Zero,0,7,out device,out selected,out context));
                                IntPtr output1=Com.Query(output,"00cddea8-939b-4b83-a340-a685226666cc");
                                try {
                                    Com.Check(Com.Slot<Duplicate>(output1,22)(output1,device,out duplication));
                                } finally { Com.Drop(ref output1); }
                                return;
                            } finally { Com.Drop(ref output); }
                        }
                    } finally { Com.Drop(ref adapter); }
                }
                throw new NotSupportedException();
            } catch { Dispose(); throw; }
            finally { Com.Drop(ref factory); }
        }
        IntPtr Make(int w,int h,int format,bool readback,int bind,int misc) {
            IntPtr result;
            var tex = new Texture {Width=w,Height=h,Format=format,Levels=1,Count=1,ArraySize=1,
                Usage=readback?3:0,Cpu=readback?0x20000:0, Bind=bind,Misc=misc};
            Com.Check(Com.Slot<CreateTexture>(device,5)(device,ref tex,IntPtr.Zero,out result));
            return result;
        }
        void CopyTo(IntPtr dest,IntPtr src) {
            Com.Slot<Copy>(context,47)(context,dest,src);
        }
        Mapping Read(IntPtr texture) {
            Mapping map;
            Com.Check(Com.Slot<Map>(context,14)(context,texture,0,1,0,out map));
            return map;
        }
        void Done(IntPtr texture) { Com.Slot<Unmap>(context,15)(context,texture,0); }
        internal bool Grab(byte[] nv12,CpuScale scaler,ref Dib dib) {
            FrameInfo info;
            IntPtr resource, texture=IntPtr.Zero;
            int hr = Com.Slot<Acquire>(duplication,8)(duplication,0,out info,out resource);
            if (hr == unchecked((int)0x887a0027)) return false; // DXGI_ERROR_WAIT_TIMEOUT
            if (hr == unchecked((int)0x80070005)) throw new DesktopFailure("locked");
            Com.Check(hr);
            try {
                texture=Com.Query(resource,"6f15aaf2-d208-4e89-9ab4-489535d34f9c");
                Texture desc;
                Com.Slot<TextureInfo>(texture,10)(texture,out desc);
                bool sideways = rotation==2 || rotation==4;
                if (desc.Format!=87 || desc.Width!=(sideways?screen.Height:screen.Width) ||
                    desc.Height!=(sideways?screen.Width:screen.Height)) throw new InvalidDataException();
                if (info.MouseChanged != 0) cursorVisible = info.Visible!=0;
                if (info.Presented != 0) {
                    if (desktop == IntPtr.Zero) desktop = Make(desc.Width, desc.Height, 87, false, 0, 0);
                    CopyTo(desktop, texture);
                    hasDesktop = true;
                }
                if (!hasDesktop || (info.Presented == 0 && info.MouseChanged == 0)) return false;
                // DXGI reports a separate cursor only when it isn't already
                // composited into the acquired texture. Re-composite over the
                // last presented desktop frame on mouse-only updates.
                if (!cpuOnly && rotation==1) {
                    try {
                        if (gpu==null) gpu=new Processor(this);
                        gpu.Convert(desktop,cursorVisible,nv12);
                        return true;
                    } catch {
                        if (gpu!=null) gpu.Dispose();
                        gpu=null; cpuOnly=true;
                    }
                }
                if (staging==IntPtr.Zero) staging=Make(desc.Width,desc.Height,87,true,0,0);
                if (dib==null) dib=new Dib(screen.Width,screen.Height);
                CopyTo(staging,desktop);
                Mapping mapped=Read(staging);
                try { Rotate(mapped,desc,dib.Bits); }
                finally { Done(staging); }
                if (cursorVisible) dib.DrawPointer(screen.Bounds);
                scaler.Convert(dib.Bits,nv12);
                return true;
            } finally {
                Com.Drop(ref texture); Com.Drop(ref resource);
                Com.Check(Com.Slot<Release>(duplication,14)(duplication));
            }
        }
        unsafe void Rotate(Mapping src, Texture desc, IntPtr dest) {
            if (src.RowPitch < desc.Width*4 || src.Data==IntPtr.Zero) throw new InvalidDataException();
            int w=screen.Width, h=screen.Height;
            for (int y=0; y<desc.Height; ++y) {
                uint* row=(uint*)((byte*)src.Data + y*src.RowPitch);
                if (rotation==1) {
                    CopyMemory(IntPtr.Add(dest, y*w*4),(IntPtr)row,new UIntPtr((uint)(w*4)));
                    continue;
                }
                uint* dst=(uint*)dest;
                for(int x=0;x<desc.Width;++x) {
                    if (rotation==2) dst[x*w+(w-1-y)]=row[x];
                    else if (rotation==3) dst[(h-1-y)*w+(w-1-x)]=row[x];
                    else dst[(h-1-x)*w+y]=row[x];
                }
            }
        }
        public void Dispose() {
            if (gpu!=null) gpu.Dispose();
            Com.Drop(ref desktop); Com.Drop(ref staging); Com.Drop(ref duplication);
            Com.Drop(ref context); Com.Drop(ref device);
        }

        // Convert on the owning GPU and read back only the scaled NV12
        // planes. Unsupported drivers fall back once per duplication lifetime.
        sealed class Processor : IDisposable {
            [StructLayout(LayoutKind.Sequential)]
            struct Content {
                internal int Progressive,InRate,InScale,InW,InH,OutRate,OutScale,OutW,OutH,Usage;
            }
            [StructLayout(LayoutKind.Sequential)]
            struct View { internal int A,B,C,D; }
            [StructLayout(LayoutKind.Sequential)]
            struct Stream {
                internal int Enabled,Index,Field,PastCount,FutureCount;
                internal IntPtr Past,Surface,Future,PastRight,SurfaceRight,FutureRight;
            }
            delegate int CreateEnum(IntPtr device, ref Content info, out IntPtr result);
            delegate int Create(IntPtr device,IntPtr formats,int index,out IntPtr processor);
            delegate int Bind(IntPtr device,IntPtr resource,IntPtr formats,ref View desc,out IntPtr result);
            delegate void InputColor(IntPtr context,IntPtr processor,int index,ref int color);
            delegate void OutputColor(IntPtr context,IntPtr processor,ref int color);
            delegate void Source(IntPtr context,IntPtr processor,int index,int enabled,ref Rect rect);
            delegate void Auto(IntPtr context,IntPtr processor,int index,int enabled);
            delegate int Blt(IntPtr context,IntPtr processor,IntPtr output,int frame,int count,ref Stream streams);
            delegate int GetDc(IntPtr surface,int discard,out IntPtr dc);
            delegate int ReleaseDc(IntPtr surface,IntPtr dirty);

            readonly Duplication owner;
            IntPtr device,context,formats,processor,source,destination,input,output,surface,reader;
            internal Processor(Duplication parent) {
                owner = parent;
                try {
                    device=Com.Query(parent.device,"10ec4d5b-975a-4689-b9e4-d0aac30fe333");
                    context=Com.Query(parent.context,"61f21c45-3c0e-4a74-9cea-67100d9ad5e4");
                    var info = new Content {InW=parent.screen.Width,InH=parent.screen.Height,OutW=parent.width,OutH=parent.height,
                        InRate=60,OutRate=60,InScale=1,OutScale=1,Usage=1};
                    Com.Check(Com.Slot<CreateEnum>(device,10)(device,ref info,out formats));
                    Com.Check(Com.Slot<Create>(device,4)(device,formats,0,out processor));
                    source=owner.Make(info.InW,info.InH,87,false,0x28,0x200); // BGRA, GDI-compatible
                    destination=owner.Make(info.OutW,info.OutH,103,false,0x20,0); // NV12
                    reader=owner.Make(info.OutW,info.OutH,103,true,0,0);
                    var inDesc = new View {B=1};
                    var outDesc = new View {A=1};
                    Com.Check(Com.Slot<Bind>(device,8)(device,source,formats,ref inDesc,out input));
                    Com.Check(Com.Slot<Bind>(device,9)(device,destination,formats,ref outDesc,out output));
                    int rgb=0x24, yuv=0x14; // BT.709 full RGB -> studio NV12
                    Com.Slot<InputColor>(context,28)(context,processor,0,ref rgb);
                    Com.Slot<OutputColor>(context,15)(context,processor,ref yuv);
                    Com.Slot<Auto>(context,37)(context,processor,0,0);
                    var src=new Rect {Right=info.InW,Bottom=info.InH};
                    var dst=new Rect {Right=info.OutW,Bottom=info.OutH};
                    Com.Slot<Source>(context,30)(context,processor,0,1,ref src);
                    Com.Slot<Source>(context,31)(context,processor,0,1,ref dst);
                } catch { Dispose(); throw; }
            }
            internal void Convert(IntPtr texture,bool pointer,byte[] nv12) {
                owner.CopyTo(source,texture);
                if (pointer) {
                    if (surface==IntPtr.Zero) surface=Com.Query(source,"4ae63092-6327-4c1b-80ae-bfe12ea32b86");
                    IntPtr dc;
                    Com.Check(Com.Slot<GetDc>(surface,11)(surface,0,out dc));
                    try { Dib.Cursor(dc,owner.screen.Bounds); }
                    finally { Com.Check(Com.Slot<ReleaseDc>(surface,12)(surface,IntPtr.Zero)); }
                }
                var stream=new Stream {Enabled=1,Surface=input};
                Com.Check(Com.Slot<Blt>(context,53)(context,processor,output,0,1,ref stream));
                owner.CopyTo(reader,destination);
                var data=owner.Read(reader);
                try {
                    int w=owner.width;
                    if (data.Data==IntPtr.Zero || data.RowPitch<w) throw new InvalidDataException();
                    if (data.RowPitch==w) Marshal.Copy(data.Data,nv12,0,nv12.Length);
                    else for(int row=0;row<owner.height*3/2;++row)
                        Marshal.Copy(IntPtr.Add(data.Data,row*data.RowPitch),nv12,row*w,w);
                } finally { owner.Done(reader); }
            }
            public void Dispose() {
                Com.Drop(ref surface); Com.Drop(ref input); Com.Drop(ref output);
                Com.Drop(ref source); Com.Drop(ref destination); Com.Drop(ref reader);
                Com.Drop(ref processor); Com.Drop(ref formats); Com.Drop(ref context); Com.Drop(ref device);
            }
        }
    }
}
