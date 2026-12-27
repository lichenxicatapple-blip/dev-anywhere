using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace DevAnywhere.Desktop {
    sealed class DesktopInput {
        // INPUT has an eight-byte aligned union on x64. No device or keyboard
        // hook is installed; events target only the active ordinary desktop.
        [StructLayout(LayoutKind.Explicit, Size=40)]
        internal struct Entry {
            [FieldOffset(0)] internal int Type;
            [FieldOffset(8)] internal int X;
            [FieldOffset(12)] internal int Y;
            [FieldOffset(16)] internal int MouseData;
            [FieldOffset(20)] internal int MouseFlags;
            [FieldOffset(8)] internal ushort Virtual;
            [FieldOffset(10)] internal ushort Scan;
            [FieldOffset(12)] internal int KeyFlags;
        }
        [DllImport("user32.dll")] static extern uint SendInput(uint count, Entry[] entries, int size);
        [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
        [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern short VkKeyScanW(char c);
        [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern uint MapVirtualKeyW(uint key,uint type);
        [DllImport("user32.dll")] static extern bool LockWorkStation();

        readonly List<int> held = new List<int>();
        int buttons, horizontal, vertical;
        static readonly int[] Press = { 2,32,8 };
        static readonly int[] Up = { 4,64,16 };

        static bool Send(List<Entry> entries) {
            if (entries.Count==0) return true;
            ConsoleOwner.RequireActive();
            return SendInput((uint)entries.Count,entries.ToArray(),40) == (uint)entries.Count;
        }
        static int VirtualKey(int sym) {
            if (sym>=0xffbe && sym<=0xffd5) return 0x70+sym-0xffbe;
            if (sym>=97 && sym<=122) return sym-32;
            if ((sym>=65 && sym<=90) || (sym>=48 && sym<=57)) return sym;
            switch(sym) {
                case 0xff08: return 8;
                case 0xff09: return 9;
                case 0xff0d: return 13;
                case 0xff1b: return 27;
                case 0xffff: return 0x2e;
                case 0xff50: return 0x24;
                case 0xff51: return 0x25;
                case 0xff52: return 0x26;
                case 0xff53: return 0x27;
                case 0xff54: return 0x28;
                case 0xff55: return 0x21;
                case 0xff56: return 0x22;
                case 0xff57: return 0x23;
                case 0xff63: return 0x2d;
                case 0xffe1: return 0xa0;
                case 0xffe2: return 0xa1;
                case 0xffe3: return 0xa2;
                case 0xffe4: return 0xa3;
                case 0xffe5: return 0x14;
                case 0xffe9: return 0xa4;
                case 0xffea: return 0xa5;
                case 0xffeb: return 0x5b;
                case 0xffec: return 0x5c;
                default:
                    if (sym<32 || sym>126) return 0;
                    int vk=VkKeyScanW((char)sym);
                    return vk==-1?0:vk&255;
            }
        }
        internal static Entry Key(int sym,bool down) {
            int key=VirtualKey(sym);
            if (key==0) throw new ArgumentException();
            uint scan=MapVirtualKeyW((uint)key,4); // MAPVK_VK_TO_VSC_EX
            bool extended=(scan>>8)==0xe0 || key==0xa5 || key==0xa3 || key==0x5b || key==0x5c ||
                (key>=0x21 && key<=0x28) || key==0x2d || key==0x2e;
            return new Entry {Type=1, Virtual=(ushort)(scan==0?key:0), Scan=(ushort)(scan&255),
                KeyFlags=(scan==0?0:8)|(down?0:2)|(extended?1:0)};
        }
        internal static int Position(int coordinate,int origin,int span) {
            if (span<=0) throw new ArgumentException();
            int local=Math.Max(0,Math.Min(span-1,coordinate-origin));
            return (int)Math.Min(65535L, (2L*local+1)*32768/span);
        }
        internal static int Wheel(ref int remainder,int pixels) {
            // One high-resolution detent per 100 CSS pixels. Keep each axis's
            // signed fractional ticks independently, including through reversals.
            int total = remainder + pixels*120;
            remainder = total%100;
            return total/100;
        }
        static int ChangeButtons(int before,int after) {
            int flags=0;
            for (int i=0;i<3;++i)
                if (((before^after)&(1<<i))!=0) flags|=(after&(1<<i))!=0?Press[i]:Up[i];
            return flags;
        }
        bool Pointer(InputAction a,Rect monitor) {
            if (a.buttons<0 || a.buttons>7 || !(a.x>=0 && a.x<=1 && a.y>=0 && a.y<=1)) return false;
            int x=monitor.Left+(int)Math.Round((monitor.Width-1)*a.x,MidpointRounding.AwayFromZero);
            int y=monitor.Top+(int)Math.Round((monitor.Height-1)*a.y,MidpointRounding.AwayFromZero);
            var list=new List<Entry> {new Entry {
                X=Position(x,GetSystemMetrics(76),GetSystemMetrics(78)),
                Y=Position(y,GetSystemMetrics(77),GetSystemMetrics(79)),
                MouseFlags=0xc001|ChangeButtons(buttons,a.buttons)
            }};
            int dx=a.kind=="scroll"?Wheel(ref horizontal,a.dx):a.wheelX*120;
            int dy=a.kind=="scroll"?Wheel(ref vertical,-a.dy):-a.wheel*120;
            if (dy!=0) list.Add(new Entry {MouseFlags=0x0800,MouseData=dy});
            if (dx!=0) list.Add(new Entry {MouseFlags=0x1000,MouseData=dx});
            if (!Send(list)) {buttons|=a.buttons;return false;}
            buttons=a.buttons;
            return true;
        }
        bool ReleaseKeys() {
            var list=new List<Entry>();
            for (int i=held.Count-1;i>=0;--i) list.Add(Key(held[i],false));
            held.Clear();
            return Send(list);
        }
        internal bool Release() {
            horizontal=vertical=0;
            bool keys=ReleaseKeys();
            int prevButtons=buttons;
            buttons=0;
            if (prevButtons!=0 && !Send(new List<Entry>{new Entry{MouseFlags=ChangeButtons(prevButtons,0)}})) return false;
            return keys;
        }
        static bool L(int key) { return key=='L' || key=='l'; }
        static bool Win(int key) { return key==0xffeb || key==0xffec; }
        static bool Ctrl(int key) { return key==0xffe3 || key==0xffe4; }
        static bool Shift(int key) { return key==0xffe1 || key==0xffe2; }
        static bool V(int key) { return key=='V' || key=='v'; }
        static bool IsPasteChord(int[] keys) {
            if (keys == null) return false;
            bool ctrl = Array.Exists(keys, Ctrl), shift = Array.Exists(keys, Shift);
            return (ctrl && Array.Exists(keys, V)) || (shift && Array.Exists(keys, delegate(int k) { return k == 0xff63; }));
        }
        bool Lock() {
            if (ConsoleOwner.IsLocked) return true;
            if (!Release()) return false;
            ConsoleOwner.RequireActive();
            return LockWorkStation();
        }
        bool Physical(int sym, bool down) {
            if (VirtualKey(sym)==0) return false;
            if (!down && !held.Contains(sym)) return true;
            if (down && ConsoleOwner.IsLocked &&
                ((V(sym) && held.Exists(Ctrl)) || (sym==0xff63 && held.Exists(Shift)))) return false;
            if (down && L(sym) && held.Exists(Win)) return Lock();
            if (!Send(new List<Entry>{Key(sym,down)})) return false;
            if (down && !held.Contains(sym)) held.Add(sym);
            if (!down) held.Remove(sym);
            return true;
        }
        bool Chord(int[] keys) {
            if (keys==null || keys.Length<1 || keys.Length>5 || Array.Exists(keys,k=>VirtualKey(k)==0)) return false;
            if (ConsoleOwner.IsLocked && IsPasteChord(keys)) return false;
            if (keys.Length==2 && Win(keys[0]) && L(keys[1])) return Lock();
            if (!ReleaseKeys()) return false;
            var list=new List<Entry>();
            foreach (int key in keys) list.Add(Key(key,true));
            for (int i=keys.Length-1;i>=0;--i) list.Add(Key(keys[i],false));
            if (Send(list)) return true;
            held.AddRange(keys); ReleaseKeys();
            return false;
        }

        static List<Entry> Text(string text) {
            if (String.IsNullOrEmpty(text) || text.Length>512) return null;
            var list=new List<Entry>(text.Length*2);
            for(int i=0;i<text.Length;++i) {
                char c=text[i];
                if (Char.IsControl(c) || c=='\u2028' || c=='\u2029' ||
                    (Char.IsHighSurrogate(c) && !Char.IsSurrogatePair(text,i)) ||
                    (Char.IsLowSurrogate(c) && (i==0 || !Char.IsHighSurrogate(text[i-1])))) return null;
                list.Add(new Entry {Type=1,Scan=c,KeyFlags=4});
                list.Add(new Entry {Type=1,Scan=c,KeyFlags=6});
            }
            return list;
        }
        internal bool Apply(InputAction input, Rect monitor, ClipboardMonitor clipboard) {
            ConsoleOwner.RequireActive();
            if (input==null) return false;
            switch(input.kind) {
                case "release": return Release();
                case "pointer": case "scroll": return Pointer(input,monitor);
                case "key": return Physical(input.keysym,input.down);
                case "shortcut": return Chord(input.keys);
                case "text":
                    if (input.clipboard) {
                        if (ConsoleOwner.IsLocked || ConsoleOwner.OnSecureDesktop) return false;
                        return ReleaseKeys() && clipboard.Write(input.syncId,input.text) && Chord(new int[]{0xffe3,'v'});
                    }
                    var entries=Text(input.text);
                    return entries!=null && ReleaseKeys() && Send(entries);
                default: return false;
            }
        }

        internal static bool SelfTest() {
            int x=0,y=0;
            var emoji=Text("\ud83d\ude80");
            return Marshal.SizeOf(typeof(Entry))==40 && Position(-3840,-3840,5760)==5 &&
                Position(1919,-3840,5760)==65530 && ChangeButtons(0,2)==32 && ChangeButtons(0,4)==8 &&
                (Key(0xff51,true).KeyFlags&1)==1 && (Key(0xffea,false).KeyFlags&3)==3 &&
                Wheel(ref x,3)==3 && Wheel(ref y,-5)==-6 && Wheel(ref x,2)==3 &&
                emoji.Count==4 && emoji[0].Scan==0xd83d && emoji[2].Scan==0xde80 &&
                Text("\ud800")==null && Text("\t")==null;
        }
    }
}
