using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace AlongWin32Helper
{
    internal static class Program
    {
        private static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);
        private const int MDT_EFFECTIVE_DPI = 0;

        private const int WH_MOUSE_LL = 14;
        private const int WM_MOUSEMOVE = 0x0200;
        private const int WM_HOTKEY = 0x0312;
        private const uint LLMHF_INJECTED = 0x00000001;
        private const uint LLMHF_LOWER_IL_INJECTED = 0x00000002;
        private const uint MOD_ALT = 0x0001;
        private const uint MOD_CONTROL = 0x0002;
        private const uint MOD_NOREPEAT = 0x4000;
        private const uint VK_BACK = 0x08;
        private const int VK_RCONTROL = 0xA3;
        private const int HOTKEY_ID_KILL = 1;

        private const uint INPUT_MOUSE = 0;
        private const uint INPUT_KEYBOARD = 1;
        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_HWHEEL = 0x01000;
        private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;

        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;

        private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        private const uint TOKEN_QUERY = 0x0008;
        private const int TokenElevation = 20;

        [StructLayout(LayoutKind.Sequential)] private struct POINT { public int X; public int Y; }
        [StructLayout(LayoutKind.Sequential)] private struct RECT { public int Left, Top, Right, Bottom; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct MONITORINFOEX
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string szDevice;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSLLHOOKSTRUCT
        {
            public POINT pt;
            public uint mouseData;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSG
        {
            public IntPtr hwnd;
            public uint message;
            public IntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public POINT pt;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct INPUT { public uint type; public INPUTUNION U; }

        [StructLayout(LayoutKind.Explicit)]
        private struct INPUTUNION
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MOUSEINPUT
        {
            public int dx, dy;
            public uint mouseData, dwFlags, time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk, wScan;
            public uint dwFlags, time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL, wParamH;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct TOKEN_ELEVATION { public uint TokenIsElevated; }

        private delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);
        private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

        [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")] private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX lpmi);
        [DllImport("shcore.dll")] private static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);
        [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc lpfn, IntPtr hMod, uint dwThreadId);
        [DllImport("user32.dll")] private static extern bool UnhookWindowsHookEx(IntPtr hhk);
        [DllImport("user32.dll")] private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
        [DllImport("user32.dll")] private static extern bool PostThreadMessage(uint idThread, uint Msg, IntPtr wParam, IntPtr lParam);
        [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string lpModuleName);
        [DllImport("user32.dll", SetLastError = true)] private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
        [DllImport("user32.dll")] private static extern bool UnregisterHotKey(IntPtr hWnd, int id);
        [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int vKey);
        [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
        [DllImport("user32.dll")] private static extern int GetSystemMetrics(int nIndex);
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
        [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr hObject);
        [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);
        [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, ref TOKEN_ELEVATION TokenInformation, int TokenInformationLength, out int ReturnLength);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool QueryFullProcessImageName(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);

        private static readonly object StdoutLock = new object();
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
        private static LowLevelMouseProc _hookDelegate;
        private static IntPtr _hookHandle = IntPtr.Zero;
        private static uint _hookThreadId = 0;

        private static volatile bool _armed = false;
        private static volatile bool _pausedByHuman = false;
        private static volatile bool _pttWatchEnabled = false;
        private static volatile bool _pttPressed = false;
        private static volatile bool _exiting = false;
        private static int _controlGeneration = 1;
        private static int _thresholdPx = 24;
        private static bool _hasPhysicalAnchor = false;
        private static int _anchorX = 0;
        private static int _anchorY = 0;

        private static void Emit(object payload)
        {
            lock (StdoutLock)
            {
                Console.WriteLine(Json.Serialize(payload));
                Console.Out.Flush();
            }
        }

        private static IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && wParam.ToInt32() == WM_MOUSEMOVE)
            {
                var data = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                bool injected = (data.flags & (LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED)) != 0;
                if (!injected && _armed && !_pausedByHuman)
                {
                    if (!_hasPhysicalAnchor)
                    {
                        _anchorX = data.pt.X;
                        _anchorY = data.pt.Y;
                        _hasPhysicalAnchor = true;
                    }
                    else
                    {
                        int dx = data.pt.X - _anchorX;
                        int dy = data.pt.Y - _anchorY;
                        if (Math.Sqrt(dx * dx + dy * dy) >= _thresholdPx)
                        {
                            _pausedByHuman = true;
                            int gen = Interlocked.Increment(ref _controlGeneration);
                            Emit(new Dictionary<string, object>
                            {
                                { "event", "human_takeover" },
                                { "reason", "physical_mouse_move" },
                                { "control_generation", gen }
                            });
                        }
                    }
                }
            }
            return CallNextHookEx(_hookHandle, nCode, wParam, lParam);
        }

        private static void StartHookThread(ManualResetEventSlim ready)
        {
            _hookThreadId = GetCurrentThreadId();
            _hookDelegate = MouseHookCallback;
            _hookHandle = SetWindowsHookEx(WH_MOUSE_LL, _hookDelegate, GetModuleHandle(null), 0);
            int hookErr = _hookHandle == IntPtr.Zero ? Marshal.GetLastWin32Error() : 0;
            bool hkOk = RegisterHotKey(IntPtr.Zero, HOTKEY_ID_KILL, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, VK_BACK);
            int hkErr = hkOk ? 0 : Marshal.GetLastWin32Error();

            Emit(new Dictionary<string, object>
            {
                { "event", "hook_ready" },
                { "mouse_hook_ok", _hookHandle != IntPtr.Zero },
                { "mouse_hook_err", hookErr },
                { "hotkey_ok", hkOk },
                { "hotkey_err", hkErr }
            });
            ready.Set();

            MSG msg;
            while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
            {
                if (msg.message == WM_HOTKEY && msg.wParam.ToInt32() == HOTKEY_ID_KILL)
                {
                    _pausedByHuman = true;
                    int gen = Interlocked.Increment(ref _controlGeneration);
                    Emit(new Dictionary<string, object>
                    {
                        { "event", "hotkey_kill" },
                        { "control_generation", gen }
                    });
                }
            }

            if (hkOk) UnregisterHotKey(IntPtr.Zero, HOTKEY_ID_KILL);
            if (_hookHandle != IntPtr.Zero) UnhookWindowsHookEx(_hookHandle);
        }

        private static void StartPttWatchThread()
        {
            while (!_exiting)
            {
                if (!_pttWatchEnabled)
                {
                    if (_pttPressed)
                    {
                        _pttPressed = false;
                        Emit(new Dictionary<string, object>
                        {
                            { "event", "ptt_state" },
                            { "pressed", false }
                        });
                    }
                    Thread.Sleep(120);
                    continue;
                }
                bool down = (GetAsyncKeyState(VK_RCONTROL) & 0x8000) != 0;
                if (down != _pttPressed)
                {
                    _pttPressed = down;
                    Emit(new Dictionary<string, object>
                    {
                        { "event", "ptt_state" },
                        { "pressed", down }
                    });
                }
                Thread.Sleep(25);
            }
        }

        private static List<Dictionary<string, object>> EnumDisplays()
        {
            var list = new List<Dictionary<string, object>>();
            EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr hMon, IntPtr hdc, ref RECT rc, IntPtr data) =>
            {
                var info = new MONITORINFOEX { cbSize = Marshal.SizeOf(typeof(MONITORINFOEX)) };
                GetMonitorInfo(hMon, ref info);
                uint dpiX = 96, dpiY = 96;
                GetDpiForMonitor(hMon, MDT_EFFECTIVE_DPI, out dpiX, out dpiY);
                list.Add(new Dictionary<string, object>
                {
                    { "device", info.szDevice },
                    { "primary", (info.dwFlags & 1) != 0 },
                    { "x", info.rcMonitor.Left },
                    { "y", info.rcMonitor.Top },
                    { "width", info.rcMonitor.Right - info.rcMonitor.Left },
                    { "height", info.rcMonitor.Bottom - info.rcMonitor.Top },
                    { "scale", Math.Round(dpiX / 96.0, 2) }
                });
                return true;
            }, IntPtr.Zero);
            return list;
        }

        private static Dictionary<string, object> InspectForeground()
        {
            IntPtr hwnd = GetForegroundWindow();
            if (hwnd == IntPtr.Zero)
            {
                return new Dictionary<string, object>
                {
                    { "process", "" }, { "title", "" }, { "privilege", "standard" }
                };
            }
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            var titleSb = new StringBuilder(512);
            GetWindowText(hwnd, titleSb, titleSb.Capacity);

            string procName = "";
            string priv = "unknown";
            IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (hProc != IntPtr.Zero)
            {
                try
                {
                    uint sz = 512;
                    var pathSb = new StringBuilder((int)sz);
                    if (QueryFullProcessImageName(hProc, 0, pathSb, ref sz))
                        procName = Path.GetFileName(pathSb.ToString());
                    IntPtr hTok;
                    if (OpenProcessToken(hProc, TOKEN_QUERY, out hTok))
                    {
                        try
                        {
                            var elev = new TOKEN_ELEVATION();
                            int retLen;
                            if (GetTokenInformation(hTok, TokenElevation, ref elev, Marshal.SizeOf(typeof(TOKEN_ELEVATION)), out retLen))
                                priv = elev.TokenIsElevated != 0 ? "elevated" : "standard";
                        }
                        finally { CloseHandle(hTok); }
                    }
                    else
                    {
                        priv = Marshal.GetLastWin32Error() == 5 ? "access_denied_uipi_or_protected" : "unknown";
                    }
                }
                finally { CloseHandle(hProc); }
            }
            else if (Marshal.GetLastWin32Error() == 5)
            {
                priv = "access_denied_uipi_or_protected";
            }

            return new Dictionary<string, object>
            {
                { "process", procName },
                { "title", titleSb.ToString() },
                { "privilege", priv }
            };
        }

        private static void ToAbsVirtual(int physX, int physY, out int absX, out int absY)
        {
            int vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            int vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            int vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            int vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            absX = (int)Math.Round(((double)(physX - vx) * 65535.0) / Math.Max(1, vw - 1));
            absY = (int)Math.Round(((double)(physY - vy) * 65535.0) / Math.Max(1, vh - 1));
        }

        private static void SendMouse(int physX, int physY, uint extraFlags, uint mouseData = 0)
        {
            int ax, ay;
            ToAbsVirtual(physX, physY, out ax, out ay);
            var inputs = new[]
            {
                new INPUT
                {
                    type = INPUT_MOUSE,
                    U = new INPUTUNION
                    {
                        mi = new MOUSEINPUT
                        {
                            dx = ax, dy = ay, mouseData = mouseData,
                            dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | extraFlags
                        }
                    }
                }
            };
            SendInput(1, inputs, Marshal.SizeOf(typeof(INPUT)));
        }

        private static void TypeUnicode(string text)
        {
            var inputs = new List<INPUT>(text.Length * 2);
            foreach (char ch in text)
            {
                inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wScan = ch, dwFlags = KEYEVENTF_UNICODE } } });
                inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wScan = ch, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP } } });
            }
            if (inputs.Count > 0) SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
        }

        private static ushort ResolveVk(string key)
        {
            string k = key.Trim().ToLowerInvariant();
            if (k.Length == 1 && k[0] >= 'a' && k[0] <= 'z') return (ushort)('A' + (k[0] - 'a'));
            if (k.Length == 1 && k[0] >= '0' && k[0] <= '9') return (ushort)k[0];
            switch (k)
            {
                case "enter": case "return": return 0x0D;
                case "tab": return 0x09;
                case "escape": case "esc": return 0x1B;
                case "backspace": return 0x08;
                case "delete": case "del": return 0x2E;
                case "space": return 0x20;
                case "up": case "arrowup": return 0x26;
                case "down": case "arrowdown": return 0x28;
                case "left": case "arrowleft": return 0x25;
                case "right": case "arrowright": return 0x27;
                case "home": return 0x24;
                case "end": return 0x23;
                case "pageup": return 0x21;
                case "pagedown": return 0x22;
                case "ctrl": case "control": return 0x11;
                case "alt": return 0x12;
                case "shift": return 0x10;
                case "win": case "meta": return 0x5B;
                default:
                    if (k.StartsWith("f") && k.Length <= 3)
                    {
                        int n;
                        if (int.TryParse(k.Substring(1), out n) && n >= 1 && n <= 12) return (ushort)(0x6F + n);
                    }
                    throw new ArgumentException("unsupported key: " + key);
            }
        }

        private static void PressKeyCombo(string key, IEnumerable modifiers)
        {
            var mods = new List<ushort>();
            if (modifiers != null)
            {
                foreach (object m in modifiers) mods.Add(ResolveVk(Convert.ToString(m, CultureInfo.InvariantCulture)));
            }
            ushort mainVk = ResolveVk(key);
            var inputs = new List<INPUT>();
            foreach (ushort vk in mods) inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = vk } } });
            inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = mainVk } } });
            inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = mainVk, dwFlags = KEYEVENTF_KEYUP } } });
            for (int i = mods.Count - 1; i >= 0; i--)
                inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = mods[i], dwFlags = KEYEVENTF_KEYUP } } });
            SendInput((uint)inputs.Count, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT)));
        }

        private static Dictionary<string, object> CaptureDisplayJpeg(string displayId, int maxEdge)
        {
            var displays = EnumDisplays();
            Dictionary<string, object> chosen = null;
            foreach (var d in displays)
            {
                string dev = Convert.ToString(d["device"], CultureInfo.InvariantCulture).Replace("\\\\.\\", "");
                if (!string.IsNullOrEmpty(displayId) && string.Equals(dev, displayId, StringComparison.OrdinalIgnoreCase))
                {
                    chosen = d;
                    break;
                }
                if (chosen == null && Convert.ToBoolean(d["primary"])) chosen = d;
            }
            if (chosen == null && displays.Count > 0) chosen = displays[0];
            if (chosen == null) throw new InvalidOperationException("no display available");

            int sx = Convert.ToInt32(chosen["x"]);
            int sy = Convert.ToInt32(chosen["y"]);
            int sw = Convert.ToInt32(chosen["width"]);
            int sh = Convert.ToInt32(chosen["height"]);
            int limit = Math.Max(320, Math.Min(1920, maxEdge));
            double ratio = Math.Min(1.0, (double)limit / Math.Max(sw, sh));
            int tw = Math.Max(1, (int)Math.Round(sw * ratio));
            int th = Math.Max(1, (int)Math.Round(sh * ratio));

            using (var raw = new Bitmap(sw, sh, PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(raw))
                {
                    g.CopyFromScreen(sx, sy, 0, 0, new Size(sw, sh), CopyPixelOperation.SourceCopy);
                }
                using (var scaled = (tw == sw && th == sh) ? raw : new Bitmap(tw, th, PixelFormat.Format24bppRgb))
                {
                    if (!ReferenceEquals(scaled, raw))
                    {
                        using (var gs = Graphics.FromImage(scaled))
                        {
                            gs.InterpolationMode = InterpolationMode.HighQualityBicubic;
                            gs.DrawImage(raw, 0, 0, tw, th);
                        }
                    }
                    using (var ms = new MemoryStream())
                    {
                        ImageCodecInfo jpegCodec = null;
                        foreach (var c in ImageCodecInfo.GetImageEncoders())
                            if (c.MimeType == "image/jpeg") { jpegCodec = c; break; }
                        if (jpegCodec != null)
                        {
                            using (var ep = new EncoderParameters(1))
                            {
                                ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 75L);
                                scaled.Save(ms, jpegCodec, ep);
                            }
                        }
                        else
                        {
                            scaled.Save(ms, ImageFormat.Jpeg);
                        }
                        return new Dictionary<string, object>
                        {
                            { "width", tw },
                            { "height", th },
                            { "jpeg_base64", Convert.ToBase64String(ms.ToArray()) }
                        };
                    }
                }
            }
        }

        public static void Main(string[] args)
        {
            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = Encoding.UTF8;
            SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);

            var ready = new ManualResetEventSlim(false);
            var t = new Thread(() => StartHookThread(ready)) { IsBackground = true };
            t.Start();
            var pttThread = new Thread(StartPttWatchThread) { IsBackground = true };
            pttThread.Start();
            ready.Wait(3000);

            string line;
            while ((line = Console.ReadLine()) != null)
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                try
                {
                    var req = Json.Deserialize<Dictionary<string, object>>(line);
                    string cmd = Convert.ToString(req["cmd"], CultureInfo.InvariantCulture);
                    if (cmd == "quit") break;
                    if (cmd == "displays")
                    {
                        Emit(new Dictionary<string, object> { { "reply", "displays" }, { "data", new Dictionary<string, object> { { "displays", EnumDisplays() } } } });
                    }
                    else if (cmd == "foreground")
                    {
                        Emit(new Dictionary<string, object> { { "reply", "foreground" }, { "data", InspectForeground() } });
                    }
                    else if (cmd == "arm")
                    {
                        _pausedByHuman = false;
                        _hasPhysicalAnchor = false;
                        if (req.ContainsKey("control_generation")) _controlGeneration = Convert.ToInt32(req["control_generation"]);
                        if (req.ContainsKey("threshold_px")) _thresholdPx = Convert.ToInt32(req["threshold_px"]);
                        _armed = true;
                        Emit(new Dictionary<string, object> { { "reply", "arm" }, { "ok", true } });
                    }
                    else if (cmd == "disarm")
                    {
                        _armed = false;
                        Emit(new Dictionary<string, object> { { "reply", "disarm" }, { "ok", true } });
                    }
                    else if (cmd == "set_ptt")
                    {
                        bool enabled = req.ContainsKey("enabled") && Convert.ToBoolean(req["enabled"], CultureInfo.InvariantCulture);
                        _pttWatchEnabled = enabled;
                        if (!enabled && _pttPressed)
                        {
                            _pttPressed = false;
                            Emit(new Dictionary<string, object>
                            {
                                { "event", "ptt_state" },
                                { "pressed", false }
                            });
                        }
                        Emit(new Dictionary<string, object> { { "reply", "set_ptt" }, { "ok", true } });
                    }
                    else if (cmd == "capture")
                    {
                        string did = req.ContainsKey("display_id") ? Convert.ToString(req["display_id"], CultureInfo.InvariantCulture) : "";
                        int maxEdge = req.ContainsKey("max_edge") ? Convert.ToInt32(req["max_edge"]) : 1280;
                        Emit(new Dictionary<string, object> { { "reply", "capture" }, { "data", CaptureDisplayJpeg(did, maxEdge) } });
                    }
                    else if (_pausedByHuman)
                    {
                        Emit(new Dictionary<string, object> { { "reply", "error" }, { "msg", "paused_by_human" } });
                    }
                    else if (cmd == "move")
                    {
                        SendMouse(Convert.ToInt32(req["x"]), Convert.ToInt32(req["y"]), 0);
                        Emit(new Dictionary<string, object> { { "reply", "ok" } });
                    }
                    else if (cmd == "click" || cmd == "double_click" || cmd == "right_click")
                    {
                        int x = Convert.ToInt32(req["x"]), y = Convert.ToInt32(req["y"]);
                        uint down = cmd == "right_click" ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_LEFTDOWN;
                        uint up = cmd == "right_click" ? MOUSEEVENTF_RIGHTUP : MOUSEEVENTF_LEFTUP;
                        SendMouse(x, y, 0);
                        SendMouse(x, y, down);
                        SendMouse(x, y, up);
                        if (cmd == "double_click") { Thread.Sleep(40); SendMouse(x, y, down); SendMouse(x, y, up); }
                        Emit(new Dictionary<string, object> { { "reply", "ok" } });
                    }
                    else if (cmd == "drag")
                    {
                        int x1 = Convert.ToInt32(req["x1"]), y1 = Convert.ToInt32(req["y1"]);
                        int x2 = Convert.ToInt32(req["x2"]), y2 = Convert.ToInt32(req["y2"]);
                        SendMouse(x1, y1, 0);
                        SendMouse(x1, y1, MOUSEEVENTF_LEFTDOWN);
                        Thread.Sleep(30);
                        SendMouse(x2, y2, 0);
                        Thread.Sleep(30);
                        SendMouse(x2, y2, MOUSEEVENTF_LEFTUP);
                        Emit(new Dictionary<string, object> { { "reply", "ok" } });
                    }
                    else if (cmd == "scroll")
                    {
                        int x = Convert.ToInt32(req["x"]), y = Convert.ToInt32(req["y"]);
                        int dx = Convert.ToInt32(req["dx"]), dy = Convert.ToInt32(req["dy"]);
                        SendMouse(x, y, 0);
                        if (dy != 0) SendMouse(x, y, MOUSEEVENTF_WHEEL, unchecked((uint)dy));
                        if (dx != 0) SendMouse(x, y, MOUSEEVENTF_HWHEEL, unchecked((uint)dx));
                        Emit(new Dictionary<string, object> { { "reply", "ok" } });
                    }
                    else if (cmd == "type_text")
                    {
                        TypeUnicode(Convert.ToString(req["text"], CultureInfo.InvariantCulture));
                        Emit(new Dictionary<string, object> { { "reply", "ok" } });
                    }
                    else if (cmd == "press_key")
                    {
                        PressKeyCombo(
                            Convert.ToString(req["key"], CultureInfo.InvariantCulture),
                            req.ContainsKey("modifiers") ? req["modifiers"] as IEnumerable : null);
                        Emit(new Dictionary<string, object> { { "reply", "ok" } });
                    }
                    else
                    {
                        Emit(new Dictionary<string, object> { { "reply", "error" }, { "msg", "unknown command: " + cmd } });
                    }
                }
                catch (Exception ex)
                {
                    Emit(new Dictionary<string, object> { { "reply", "error" }, { "msg", ex.Message } });
                }
            }

            _exiting = true;
            _pttWatchEnabled = false;
            PostThreadMessage(_hookThreadId, 0x0012, IntPtr.Zero, IntPtr.Zero);
            t.Join(1000);
            pttThread.Join(500);
        }
    }
}
