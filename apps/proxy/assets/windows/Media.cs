// Synchronous Windows Media Foundation encoder. All COM objects stay on the
// worker's MTA thread; no RCW finalizers hold DXGI or encoder resources.
using System;
using System.IO;
using System.Runtime.InteropServices;

namespace DevAnywhere.Desktop {
    static class Com {
        internal static T Slot<T>(IntPtr obj, int index) where T:class {
            if (obj == IntPtr.Zero) throw new InvalidOperationException();
            var address = Marshal.ReadIntPtr(Marshal.ReadIntPtr(obj), index * IntPtr.Size);
            return (T)(object)Marshal.GetDelegateForFunctionPointer(address, typeof(T));
        }
        internal static void Check(int hr) {
            if (hr < 0) Marshal.ThrowExceptionForHR(hr, new IntPtr(-1));
        }
        internal static IntPtr Query(IntPtr obj, string guid) {
            Guid iid = new Guid(guid);
            IntPtr result;
            Check(Marshal.QueryInterface(obj, ref iid, out result));
            return result;
        }
        internal static void Drop(ref IntPtr obj) {
            if (obj != IntPtr.Zero) Marshal.Release(obj);
            obj = IntPtr.Zero;
        }
    }

    // MF emits Annex B access units. Resolve parameter sets independently of
    // the clean-point attribute so only a real IDR can start a new stream.
    sealed class AnnexB {
        byte[] sps, pps;
        static int Find(byte[] buffer, int from) {
            for (int i = from; i + 2 < buffer.Length; ++i)
                if (buffer[i] == 0 && buffer[i + 1] == 0 && buffer[i + 2] == 1) return i;
            return -1;
        }
        internal byte[] Split(byte[] bytes, out bool idr) {
            idr = false;
            bool slice = false;
            using (var frame = new MemoryStream()) {
                for (int i = Find(bytes, 0); i >= 0; ) {
                    int start = i + 3;
                    i = Find(bytes, start);
                    int end = i < 0 ? bytes.Length : i;
                    while (end > start && bytes[end - 1] == 0) --end;
                    if (end <= start) continue;
                    int type = bytes[start] & 31;
                    if (type == 7 || type == 8) {
                        byte[] set = new byte[4 + end - start];
                        set[3] = 1;
                        Buffer.BlockCopy(bytes, start, set, 4, end - start);
                        if (type == 7) sps = set; else pps = set;
                        continue;
                    }
                    if (type == 5) idr = true;
                    if (type == 1 || type == 5) slice = true;
                    frame.WriteByte(0); frame.WriteByte(0); frame.WriteByte(0); frame.WriteByte(1);
                    frame.Write(bytes, start, end - start);
                }
                return slice ? frame.ToArray() : null;
            }
        }
        internal byte[] Config() {
            if (sps == null || pps == null) throw new DesktopFailure("encoder_unavailable");
            var packet = new byte[sps.Length + pps.Length];
            Buffer.BlockCopy(sps, 0, packet, 0, sps.Length);
            Buffer.BlockCopy(pps, 0, packet, sps.Length, pps.Length);
            return packet;
        }
    }

    sealed class Encoder : IDisposable {
        [DllImport("mfplat.dll")] static extern int MFStartup(int version, int flags);
        [DllImport("mfplat.dll")] static extern int MFShutdown();
        [DllImport("ole32.dll")] static extern int CoInitializeEx(IntPtr reserved, uint threading);
        [DllImport("ole32.dll")] static extern void CoUninitialize();
        [DllImport("mfplat.dll")] static extern int MFCreateMediaType(out IntPtr media);
        [DllImport("mfplat.dll")] static extern int MFCreateSample(out IntPtr sample);
        [DllImport("mfplat.dll")] static extern int MFCreateMemoryBuffer(int size, out IntPtr buffer);
        [DllImport("mfplat.dll")] static extern int MFCreateAlignedMemoryBuffer(int size, int alignment, out IntPtr buffer);
        [DllImport("ole32.dll")] static extern int CoCreateInstance(ref Guid clsid, IntPtr outer, uint ctx, ref Guid iid, out IntPtr result);

        [StructLayout(LayoutKind.Explicit, Size=24)]
        struct Variant {
            [FieldOffset(0)] public ushort Type;
            [FieldOffset(8)] public int Value;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct StreamInfo { public int Flags, Size, Alignment; }
        [StructLayout(LayoutKind.Sequential)]
        struct Output { public int Stream; public IntPtr Sample; public int Status; public IntPtr Events; }
        delegate int Attribute32(IntPtr p, ref Guid id, int value);
        delegate int Attribute64(IntPtr p, ref Guid id, long value);
        delegate int AttributeGuid(IntPtr p, ref Guid id, ref Guid value);
        delegate int GetAllocatedBlob(IntPtr p, ref Guid id, out IntPtr data, out int size);
        delegate int SetValue(IntPtr p, ref Guid key, ref Variant value);
        delegate int SetType(IntPtr p, int stream, IntPtr media, int flags);
        delegate int GetTypeForStream(IntPtr p, int stream, out IntPtr media);
        delegate int Info(IntPtr p, int stream, out StreamInfo info);
        delegate int Message(IntPtr p, int type, IntPtr param);
        delegate int AddBuffer(IntPtr p, IntPtr buffer);
        delegate int Lock(IntPtr p, out IntPtr data, out int capacity, out int size);
        delegate int Unlock(IntPtr p);
        delegate int Length(IntPtr p, int value);
        delegate int Stamp(IntPtr p, long value);
        delegate int Input(IntPtr p, int id, IntPtr sample, int flags);
        delegate int GetOutput(IntPtr p, int flags, int count, ref Output output, out int status);
        delegate int Contiguous(IntPtr p, out IntPtr buffer);

        readonly AnnexB units = new AnnexB();
        readonly int width, height;
        int rate;
        long time;
        bool started, initialized;
        IntPtr encoder, codec;
        StreamInfo output;
        const int MaxPacket = 2 * 1024 * 1024;
        const string MeanRate = "f7222374-2144-4815-b550-a37f8e12ee52";
        const string KeyFrame = "398c1b98-8353-475a-9ef2-8f265d260345";
        const int NeedMore = unchecked((int)0xc00d6d72);
        const int StreamChange = unchecked((int)0xc00d6d61);

        static void UInt(IntPtr media, string key, int value) {
            Guid id = new Guid(key);
            Com.Check(Com.Slot<Attribute32>(media,21)(media,ref id,value));
        }
        static void Pair(IntPtr media, string key, int hi, int lo) {
            Guid id = new Guid(key);
            Com.Check(Com.Slot<Attribute64>(media,22)(media,ref id,((long)hi<<32)|(uint)lo));
        }
        static void Id(IntPtr media, string key, string value) {
            Guid id = new Guid(key), data = new Guid(value);
            Com.Check(Com.Slot<AttributeGuid>(media,24)(media,ref id,ref data));
        }
        bool Set(string key, int value, bool boolean = false) {
            var v = new Variant { Type = (ushort)(boolean ? 11 : 19), Value = value };
            Guid id = new Guid(key);
            return Com.Slot<SetValue>(codec,9)(codec,ref id,ref v) >= 0;
        }

        void Configure(bool compressed) {
            IntPtr media;
            Com.Check(MFCreateMediaType(out media));
            try {
                Id(media, "48eba18e-f8c9-4687-bf11-0a74c9f96a8f", "73646976-0000-0010-8000-00aa00389b71"); // Video
                Id(media, "f7e34c9a-42e8-4714-b74b-cb29d72c35e5", compressed ?
                    "34363248-0000-0010-8000-00aa00389b71" : "3231564e-0000-0010-8000-00aa00389b71"); // H264 / NV12
                Pair(media, "1652c33d-d6b2-4012-b834-72030849a37d", width, height);
                Pair(media, "c459a2e8-3d2c-4e44-b132-fee5156c7bb0", 60, 1);
                Pair(media, "c6376a1e-8d0a-4027-be45-6d9a0ad39bb6", 1, 1);
                UInt(media, "e2724bb8-e676-4806-b4b2-a8d6efb44ccd", 2); // progressive
                UInt(media, "3e23d450-2c75-4d25-a00e-b91670d12327", 1); // BT.709
                UInt(media, "c21b8ee5-b956-4071-8daf-325edf5cab11", 2); // studio range
                if (compressed) {
                    UInt(media, "20332624-fb0d-4d9e-bd0d-cbf6786c102e", rate);
                    UInt(media, "ad76a80b-2d5c-4e0b-b375-64e520137036", 77); // main
                }
                Com.Check(Com.Slot<SetType>(encoder,compressed ? 16 : 15)(encoder,0,media,0));
            } finally { Com.Drop(ref media); }
        }

        void ReadOutputInfo() {
            Com.Check(Com.Slot<Info>(encoder,7)(encoder,0,out output));
            if (output.Size < 0 || output.Size > 32*1024*1024) throw new DesktopFailure("encoder_unavailable");
            IntPtr type;
            Com.Check(Com.Slot<GetTypeForStream>(encoder,18)(encoder,0,out type));
            IntPtr data = IntPtr.Zero;
            try {
                Guid key = new Guid("3c036de7-3ad0-4c9e-9216-ee6d6ac21cb3");
                int size;
                // IMFMediaType inherits IMFAttributes::GetAllocatedBlob (slot 16).
                if (Com.Slot<GetAllocatedBlob>(type,16)(type,ref key,out data,out size) >= 0 && size > 0 && size <= 65536) {
                    byte[] header = new byte[size]; bool ignored;
                    Marshal.Copy(data, header, 0, size);
                    units.Split(header, out ignored);
                }
            } finally {
                Marshal.FreeCoTaskMem(data);
                Com.Drop(ref type);
            }
        }
        internal Encoder(int w, int h, int bitrate) {
            width = w; height = h; rate = bitrate;
            try {
                Com.Check(CoInitializeEx(IntPtr.Zero,0)); initialized = true;
                Com.Check(MFStartup(0x20070,0)); started = true;
                Guid cls = new Guid("6ca50344-051a-4ded-9779-a43305165e35");
                Guid mft = new Guid("bf94c121-5b05-4e6f-8000-ba598961414d");
                Com.Check(CoCreateInstance(ref cls,IntPtr.Zero,1,ref mft,out encoder));
                codec = Com.Query(encoder,"901db4c7-31ce-41a2-85dc-8fa0bf41b8da");
                Set("9c27891a-ed7a-40e1-88e8-b22727a024ee", -1, true);
                Set("8d390aac-dc5c-4200-b57f-814d04babab2", 0); // B pictures
                Set("95f31b26-95a4-41aa-9303-246a7fc6eef1", 600);
                Configure(true);
                Configure(false);
                ReadOutputInfo();
                Com.Check(Com.Slot<Message>(encoder,23)(encoder,0x10000000,IntPtr.Zero));
                Com.Check(Com.Slot<Message>(encoder,23)(encoder,0x10000003,IntPtr.Zero));
            } catch { Dispose(); throw; }
        }

        static IntPtr Sample(int capacity, int alignment, byte[] source) {
            IntPtr buffer, sample = IntPtr.Zero;
            if (alignment > 1) {
                // MFCreateAlignedMemoryBuffer takes a mask. Round up even
                // when the MFT has already supplied an alignment mask.
                int boundary=16;
                if (alignment>65536) throw new InvalidDataException();
                while (boundary<alignment) boundary*=2;
                Com.Check(MFCreateAlignedMemoryBuffer(capacity, boundary-1, out buffer));
            }
            else Com.Check(MFCreateMemoryBuffer(capacity,out buffer));
            try {
                if (source != null) {
                    IntPtr data; int available, used;
                    Com.Check(Com.Slot<Lock>(buffer,3)(buffer,out data,out available,out used));
                    try {
                        if (available < source.Length) throw new InvalidDataException();
                        Marshal.Copy(source,0,data,source.Length);
                    } finally { Com.Check(Com.Slot<Unlock>(buffer,4)(buffer)); }
                    Com.Check(Com.Slot<Length>(buffer,6)(buffer,source.Length));
                }
                Com.Check(MFCreateSample(out sample));
                Com.Check(Com.Slot<AddBuffer>(sample,42)(sample,buffer));
                return sample;
            } catch { Com.Drop(ref sample); throw; }
            finally { Com.Drop(ref buffer); }
        }
        static byte[] Bytes(IntPtr sample) {
            IntPtr buffer;
            Com.Check(Com.Slot<Contiguous>(sample,41)(sample,out buffer));
            try {
                IntPtr bytes; int available, size;
                Com.Check(Com.Slot<Lock>(buffer,3)(buffer,out bytes,out available,out size));
                try {
                    if (size < 0 || size > MaxPacket || size > available) throw new DesktopFailure("frame_too_large");
                    byte[] copy = new byte[size];
                    Marshal.Copy(bytes, copy, 0, size);
                    return copy;
                } finally { Com.Check(Com.Slot<Unlock>(buffer,4)(buffer)); }
            } finally { Com.Drop(ref buffer); }
        }

        // Always drain through NEED_MORE_INPUT. No work queue or retry of a
        // sample which the transform has already accepted.
        internal bool Encode(byte[] nv12, bool force, int bitrate, int duration, Action<byte[],bool,bool> emit) {
            if (nv12.Length != width*height*3/2) throw new InvalidDataException();
            if (rate != bitrate && Set(MeanRate,bitrate)) rate = bitrate;
            if (force) Set(KeyFrame,1);
            var input = Sample(nv12.Length, 32, nv12);
            try {
                Com.Check(Com.Slot<Stamp>(input,36)(input,time));
                Com.Check(Com.Slot<Stamp>(input,38)(input,10000L*duration));
                Com.Check(Com.Slot<Input>(encoder,24)(encoder,0,input,0));
                time += 10000L*duration;
            } finally { Com.Drop(ref input); }

            bool sent = false;
            for (int count = 0; count < 10; count++) {
                IntPtr supplied = (output.Flags & 0x100) != 0 ? IntPtr.Zero :
                    Sample(Math.Max(output.Size, MaxPacket), output.Alignment, null);
                var value = new Output {Sample=supplied};
                try {
                    int status;
                    int hr = Com.Slot<GetOutput>(encoder,25)(encoder,0,1,ref value,out status);
                    if (hr == NeedMore) return sent;
                    if (hr == StreamChange) {
                        Configure(true);
                        ReadOutputInfo();
                        continue;
                    }
                    Com.Check(hr);
                    if (value.Sample == IntPtr.Zero || (value.Status & 0x300) == 0x300) continue;
                    bool idr;
                    byte[] frame = units.Split(Bytes(value.Sample),out idr);
                    if (frame == null || (force && !idr)) continue;
                    if (frame.Length > MaxPacket) throw new DesktopFailure("frame_too_large");
                    if (idr) emit(units.Config(),true,false);
                    emit(frame,false,idr);
                    sent = true;
                    force = false;
                } finally {
                    if (value.Sample != supplied) Com.Drop(ref value.Sample);
                    Com.Drop(ref supplied);
                    Com.Drop(ref value.Events);
                }
            }
            throw new DesktopFailure("encoder_unavailable");
        }
        public void Dispose() {
            if (encoder != IntPtr.Zero) {
                Com.Slot<Message>(encoder,23)(encoder,0,IntPtr.Zero); // flush
                Com.Slot<Message>(encoder,23)(encoder,0x10000001,IntPtr.Zero);
            }
            Com.Drop(ref codec);
            Com.Drop(ref encoder);
            if (started) { MFShutdown(); started = false; }
            if (initialized) { CoUninitialize(); initialized = false; }
        }
    }
}
