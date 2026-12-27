using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

namespace DevAnywhere.Desktop {
    sealed class Worker : IDisposable {
        [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint flags);
        const uint ExecutionContinuous = 0x80000000u;
        const uint ExecutionKeepDisplayAndSystemAwake = 0x80000003u;

        readonly Stopwatch clock = Stopwatch.StartNew();
        readonly BlockingCollection<Command> commands = new BlockingCollection<Command>(64);
        readonly DesktopInput input = new DesktopInput();
        readonly ClipboardMonitor clipboard;
        DesktopThread actor;
        List<Display> displays;
        Display active;
        Capture capture;
        Encoder encoder;
        Command settings;
        string surfaceName = "Default";
        bool currentLocked;
        long surfaceUnavailableSince;
        volatile int edge;
        volatile bool disconnected;
        int generation, idrAttempts, refinements, retries;
        long nextFrame, lastFrame, refineAt, topologyCheck;
        bool force, dirty, keepingAwake;

        void SetAwake(bool awake) {
            if (keepingAwake == awake) return;
            keepingAwake = awake;
            try { SetThreadExecutionState(awake ? ExecutionKeepDisplayAndSystemAwake : ExecutionContinuous); }
            catch {}
        }

        internal Worker() {
            clipboard = new ClipboardMonitor(delegate(long grant, byte[] data) {
                if (!ConsoleOwner.IsLocked && !ConsoleOwner.OnSecureDesktop)
                    Wire.Send(new {type="clipboard_text",edge=edge,syncId=grant},data);
            });
            if (ConsoleOwner.SystemMode) {
                string desk = "";
                bool locked = true;
                for (int i = 0; i < 20 && !ConsoleOwner.SampleSystemSurface(out desk, out locked); ++i)
                    Thread.Sleep(40);
                if (String.IsNullOrEmpty(desk)) throw new DesktopFailure("locked");
                currentLocked = locked;
                ConsoleOwner.IsLocked = locked;
                actor = new DesktopThread();
                surfaceName = actor.DesktopName;
                ConsoleOwner.OnSecureDesktop = actor.IsSecure;
                displays = RunOnDesktop(delegate { return Display.List(true); });
            } else {
                displays = Display.List(false);
            }
            active = displays[0];
        }

        T RunOnDesktop<T>(Func<T> fn) {
            return actor != null ? actor.Invoke(fn) : fn();
        }
        void RunOnDesktop(Action fn) {
            if (actor != null) actor.Invoke(fn);
            else fn();
        }

        void Layout(string type) {
            var list = new List<object>();
            for(int n=0; n<displays.Count; n++) {
                var d=displays[n];
                list.Add(new {id=d.Id,label="显示器 "+(n+1),primary=d.Primary,width=d.Width,height=d.Height});
            }
            Wire.Send(new {type=type, edge=edge, locked=currentLocked, activeDisplayId=active.Id, displays=list,
                sourceWidth=active.Width, sourceHeight=active.Height});
        }
        void StopCapture() {
            SetAwake(false);
            if (encoder!=null) { encoder.Dispose(); encoder=null; }
            if (capture!=null) {
                Capture old = capture;
                capture = null;
                try { RunOnDesktop(delegate { old.Dispose(); }); } catch { try { old.Dispose(); } catch {} }
            }
            dirty=force=false;
            nextFrame=lastFrame=refineAt=0;
            retries=idrAttempts=refinements=0;
        }
        void Suspend() {
            clipboard.Set(0);
            try { RunOnDesktop(delegate { input.Release(); }); }
            catch {}
            StopCapture();
        }
        void Select(List<Display> fresh,Display target) {
            Suspend();
            displays=fresh; active=target;
            ++edge;
            Layout("displays");
        }
        bool SyncSystemSurface(long now) {
            if (!ConsoleOwner.SystemMode) return true;
            string desk;
            bool locked;
            if (!ConsoleOwner.SampleSystemSurface(out desk, out locked)) {
                if (surfaceUnavailableSince == 0) surfaceUnavailableSince = now;
                else if (now - surfaceUnavailableSince > 2500) throw new DesktopFailure("locked");
                return false;
            }
            surfaceUnavailableSince = 0;
            bool sameDesk = actor != null && String.Equals(desk, surfaceName, StringComparison.OrdinalIgnoreCase);
            if (sameDesk && locked == currentLocked) return true;

            // Seal old surface before rebinding to the new desktop.
            clipboard.Set(0);
            try { if (actor != null) actor.Invoke(delegate { input.Release(); }); } catch {}
            StopCapture();
            if (actor != null) { actor.Dispose(); actor = null; }

            ConsoleOwner.IsLocked = locked;
            actor = new DesktopThread();
            surfaceName = actor.DesktopName;
            ConsoleOwner.OnSecureDesktop = actor.IsSecure;
            List<Display> fresh = RunOnDesktop(delegate { return Display.List(true); });
            Display nextActive = fresh.Find(delegate(Display d) { return d.Id == active.Id; }) ?? fresh[0];
            bool layoutChanged = !Display.Same(displays, fresh) || nextActive.Id != active.Id;
            displays = fresh;
            active = nextActive;

            if (locked != currentLocked) {
                currentLocked = locked;
                if (layoutChanged) {
                    ++edge;
                    Layout("displays");
                }
                ++edge;
                Wire.Send(new { type = "lock", edge = edge, locked = currentLocked });
            } else {
                // Same lock boolean (e.g. Default <-> UAC Winlogon): emit displays edge to advance generation.
                ++edge;
                Layout("displays");
            }
            return false;
        }
        bool Topology() {
            var fresh = RunOnDesktop(delegate { return Display.List(ConsoleOwner.SystemMode); });
            if (Display.Same(displays,fresh)) return true;
            Select(fresh,fresh.Find(d=>d.Id==active.Id) ?? fresh[0]);
            return false;
        }
        void Start(Command cmd) {
            StopCapture();
            SetAwake(true);
            generation=cmd.generation;
            settings=cmd;
            capture = RunOnDesktop(delegate { return new Capture(active, cmd.maxHeight); });
            Wire.Send(new {type="size", generation=generation, edge=edge, width=capture.Width, height=capture.Height,
                sourceWidth=active.Width,sourceHeight=active.Height});
            force=true;
        }

        bool TryHandleCleanup(Command cmd) {
            if (cmd.type == "clipboard_sync" && !cmd.syncId.HasValue) {
                try { clipboard.Set(0); } catch {}
                if (cmd.serial > 0) Wire.Ack(cmd, true);
                return true;
            }
            if (cmd.type == "input" && cmd.input != null && cmd.input.kind == "release") {
                try { RunOnDesktop(delegate { input.Release(); }); } catch {}
                if (cmd.serial > 0) Wire.Ack(cmd, true);
                return true;
            }
            return false;
        }

        void Execute(Command cmd) {
            if (TryHandleCleanup(cmd)) return;
            if (cmd.edge!=edge) {
                if (cmd.serial>0) Wire.Ack(cmd,false);
                return;
            }
            switch (cmd.type) {
                case "capture": Start(cmd); break;
                case "pause": Suspend(); break;
                case "resync":
                    if (capture!=null && cmd.generation==generation) {force=true; nextFrame=0;}
                    break;
                case "bitrate":
                    if (capture!=null && cmd.generation==generation) settings=cmd;
                    break;
                case "clipboard_sync":
                    if (cmd.syncId.HasValue && (currentLocked || ConsoleOwner.OnSecureDesktop)) {
                        Wire.Ack(cmd, false);
                        break;
                    }
                    Wire.Ack(cmd,(!cmd.syncId.HasValue || capture!=null) && clipboard.Set(cmd.syncId ?? 0));
                    break;
                case "select_display":
                    if (currentLocked) { Wire.Ack(cmd, false); break; }
                    var chosen=displays.Find(d=>d.Id==cmd.displayId);
                    if (chosen!=null && chosen!=active) Select(displays,chosen);
                    Wire.Ack(cmd,chosen!=null);
                    break;
                case "input":
                    if (cmd.input==null) throw new DesktopFailure("protocol");
                    bool up=cmd.input.kind=="release";
                    if (!up && (capture==null || !Topology())) { Wire.Ack(cmd,false); break; }
                    refinements=0;
                    bool ok = RunOnDesktop(delegate { return input.Apply(cmd.input, active.Bounds, clipboard); });
                    Wire.Ack(cmd,ok);
                    break;
                default: throw new DesktopFailure("protocol");
            }
        }
        void Frame(long now) {
            if (!SyncSystemSurface(now) || capture == null) return;
            int fps=Math.Min(60,Math.Max(1,settings.fps));
            int interval=(1000+fps-1)/fps;
            // Build at most one sample at a time; late encodes skip intervening
            // screen changes instead of building a second queue of raw frames.
            nextFrame=now+interval;
            if (settings.blocked && !force) return;
            bool changed;
            try {
                changed = RunOnDesktop(delegate { return capture.Update(now); });
            } catch (DesktopFailure) {
                if (ConsoleOwner.SystemMode && !SyncSystemSurface(clock.ElapsedMilliseconds)) return;
                throw;
            }
            ConsoleOwner.RequireActive();
            if (changed && !Topology()) return;
            if (changed) {
                dirty=true;
                refinements=2;
                refineAt=now+350;
            }
            bool refine=!dirty && !force && refinements>0 && settings.refineBitrate>0 && now>=refineAt;
            if ((!force && !dirty && !refine) || !capture.HasFrame) return;
            if (refine) { --refinements; refineAt=now+100; }
            int duration=lastFrame==0 ? interval : (int)Math.Max(1,Math.Min(100,now-lastFrame));
            try {
                if (encoder==null) encoder=new Encoder(capture.Width,capture.Height,settings.bitrate);
                bool sent=encoder.Encode(capture.Frame,force,refine?settings.refineBitrate:settings.bitrate,duration,
                    delegate(byte[] bytes, bool config, bool idr) {
                        ConsoleOwner.RequireActive();
                        if (disconnected || ! RunOnDesktop(delegate { return active.StillCurrent(); })) return;
                        Wire.Send(new {type=config?"configuration":"frame",generation=generation,edge=edge,
                            durationMs=config?0:duration,keyframe=idr},bytes);
                    });
                if (sent) {
                    lastFrame=now;
                    dirty=force=false;
                    retries=idrAttempts=0;
                } else if (force && ++idrAttempts>=8) {
                    // An encoder that declined a requested IDR can be reset
                    // without restarting the desktop session.
                    if (++retries>1) throw new DesktopFailure("encoder_unavailable");
                    encoder.Dispose(); encoder=null; idrAttempts=0;
                }
            } catch (DesktopFailure) {throw;}
            catch { throw new DesktopFailure("encoder_unavailable"); }
            long spent=clock.ElapsedMilliseconds-now;
            nextFrame=Math.Max(nextFrame,clock.ElapsedMilliseconds+spent/5);
        }

        void Read() {
            try {
                for (;;) {
                    Command msg=Wire.Read();
                    if (msg==null || !commands.TryAdd(msg)) break;
                }
            } catch { }
            finally { disconnected=true; commands.CompleteAdding(); }
        }
        void DispatchCommand(Command command) {
            ConsoleOwner.RequireActive();
            if (TryHandleCleanup(command)) return;
            if (ConsoleOwner.SystemMode && !SyncSystemSurface(clock.ElapsedMilliseconds)) {
                if (command.serial > 0) Wire.Ack(command, false);
                return;
            }
            Execute(command);
        }

        internal void Run() {
            try {
                ConsoleOwner.RequireActive();
                Layout("ready");
                new Thread(Read) {IsBackground=true}.Start();
                while (!disconnected) {
                    ConsoleOwner.RequireActive();
                    long now=clock.ElapsedMilliseconds;
                    if (ConsoleOwner.SystemMode && now >= topologyCheck) {
                        if (!SyncSystemSurface(now)) {
                            topologyCheck = now + 150;
                            Thread.Sleep(30);
                            continue;
                        }
                        Topology();
                        topologyCheck = now + 200;
                    } else if (!ConsoleOwner.SystemMode && now>=topologyCheck) {
                        if (!ConsoleOwner.IsOwner()) throw new DesktopFailure("forbidden");
                        Topology();
                        topologyCheck=now+500;
                    }
                    int wait=capture==null ? 80 : (int)Math.Max(0,Math.Min(80,nextFrame-now));
                    Command command;
                    if (commands.TryTake(out command,wait)) {
                        do {
                            DispatchCommand(command);
                        } while (!disconnected && commands.TryTake(out command, 0));
                    }
                    if (!disconnected && capture!=null && clock.ElapsedMilliseconds>=nextFrame)
                        Frame(clock.ElapsedMilliseconds);
                }
            } finally {
                SetAwake(false);
            }
        }
        public void Dispose() {
            disconnected=true;
            try {
                if (ConsoleOwner.SystemMode || ConsoleOwner.State()=="ready")
                    RunOnDesktop(delegate { input.Release(); });
            } catch {}
            clipboard.Dispose();
            StopCapture();
            if (actor != null) { actor.Dispose(); actor = null; }
        }

        internal static void SelfTest() {
            if (Marshal.SizeOf(typeof(DesktopService.StartupInfo)) != 104 || !Scrypt.SelfTest())
                throw new InvalidOperationException("Service or scrypt self-test failed");
            const int w=320, h=192;
            var scale=new CpuScale(w,h,w,h);
            var nv12=new byte[w*h*3/2];
            bool idr=false, delta=false, pending=false;
            int configs=0;
            using (var src=new Dib(w,h))
            using (var dst=new Dib(w,h))
            using (var enc=new Encoder(w,h,1500000)) {
                for (int i=0; i<40 && (!delta || configs<2); ++i) {
                    dst.Pattern(src,i);
                    scale.Convert(dst.Bits,nv12);
                    if (i==0 && (nv12[0]!=16 || nv12[w*20+20]!=235)) throw new InvalidOperationException();
                    enc.Encode(nv12,i==0 || i==16,i>8?2000000:1500000,17,delegate(byte[] bytes,bool config,bool key) {
                        if (pending!=key || (config && key)) throw new InvalidOperationException();
                        if (config) ++configs;
                        pending=config;
                        if (key) idr=true;
                        if (!config && !key && idr) delta=true;
                        Wire.Send(new {type=config?"configuration":"frame",keyframe=key,durationMs=config?0:17},bytes);
                    });
                }
            }
            bool uhdIdr = false, uhdCfg = false;
            var uhdScale = new CpuScale(3840, 2160, 1920, 1080);
            var uhdNv12 = new byte[1920 * 1080 * 3 / 2];
            using (var uhdSrc = new Dib(3840, 2160))
            using (var uhdDst = new Dib(3840, 2160))
            using (var uhdEnc = new Encoder(1920, 1080, 4500000)) {
                uhdDst.Pattern(uhdSrc, 0);
                uhdScale.Convert(uhdDst.Bits, uhdNv12);
                uhdEnc.Encode(uhdNv12, true, 4500000, 17, delegate(byte[] b, bool cfg, bool key) {
                    if (cfg && b.Length > 0) uhdCfg = true;
                    if (key && b.Length > 0) uhdIdr = true;
                });
            }
            bool policy=ClipboardMonitor.Allowed(false,true,true) && !ClipboardMonitor.Allowed(true,true,true) &&
                !ClipboardMonitor.Allowed(false,false,true) && !ClipboardMonitor.Allowed(false,true,false);
            if (!DesktopInput.SelfTest() || !policy || !idr || !delta || pending || configs<2 || !uhdCfg || !uhdIdr)
                throw new InvalidOperationException();
            Wire.Send(new {type="passed", input=true, clipboardPolicy=true, offscreen=true, scrypt=true, uhd4k=true});
        }
    }
}
