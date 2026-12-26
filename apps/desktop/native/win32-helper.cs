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
using System.Windows.Automation;
using Microsoft.Win32;
using Rect = System.Windows.Rect;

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
        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        private const int SW_RESTORE = 9;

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
        [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr FindWindow(string lpClassName, string lpWindowName);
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
        private static int _thresholdPx = 120;
        private static bool _hasPhysicalAnchor = false;
        private static int _anchorX = 0;
        private static int _anchorY = 0;
        private static int _anchorTick = 0;
        private static int _uiaScanInFlight = 0;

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
                    int nowTick = Environment.TickCount;
                    if (!_hasPhysicalAnchor || unchecked(nowTick - _anchorTick) > 800)
                    {
                        _anchorX = data.pt.X;
                        _anchorY = data.pt.Y;
                        _anchorTick = nowTick;
                        _hasPhysicalAnchor = true;
                    }
                    else
                    {
                        _anchorTick = nowTick;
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
            if (string.IsNullOrEmpty(text)) return;
            int inputSize = Marshal.SizeOf(typeof(INPUT));
            for (int i = 0; i < text.Length; i++)
            {
                char ch = text[i];
                if (ch == '\r')
                {
                    if (i + 1 < text.Length && text[i + 1] == '\n') i++;
                    var enterPair = new INPUT[]
                    {
                        new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0x0D } } },
                        new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0x0D, dwFlags = KEYEVENTF_KEYUP } } }
                    };
                    if (SendInput(2, enterPair, inputSize) != 2)
                        throw new InvalidOperationException("SendInput blocked or dropped newline keystroke");
                }
                else if (ch == '\n')
                {
                    var enterPair = new INPUT[]
                    {
                        new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0x0D } } },
                        new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = 0x0D, dwFlags = KEYEVENTF_KEYUP } } }
                    };
                    if (SendInput(2, enterPair, inputSize) != 2)
                        throw new InvalidOperationException("SendInput blocked or dropped newline keystroke");
                }
                else
                {
                    // Send one UTF-16 character pair per SendInput call with brief pacing so
                    // Windows 11 TSF / RichEditD2DPT drains each VK_PACKET scan code cleanly
                    // instead of overwriting queued scan codes with the final character.
                    var pair = new INPUT[]
                    {
                        new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wScan = ch, dwFlags = KEYEVENTF_UNICODE } } },
                        new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wScan = ch, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP } } }
                    };
                    if (SendInput(2, pair, inputSize) != 2)
                        throw new InvalidOperationException("SendInput blocked or dropped unicode character at index " + i);
                }
                if (i + 1 < text.Length) Thread.Sleep(8);
            }
        }

        private static ushort ResolveVk(string key)
        {
            string k = (key ?? "").Trim().ToLowerInvariant();
            if (k.Length == 1 && k[0] >= 'a' && k[0] <= 'z') return (ushort)('A' + (k[0] - 'a'));
            if (k.Length == 1 && k[0] >= '0' && k[0] <= '9') return (ushort)k[0];
            switch (k)
            {
                case "enter": case "return": return 0x0D;
                case "tab": return 0x09;
                case "escape": case "esc": return 0x1B;
                case "backspace": case "back": return 0x08;
                case "delete": case "del": return 0x2E;
                case "insert": case "ins": return 0x2D;
                case "space": case " ": return 0x20;
                case "up": case "arrowup": return 0x26;
                case "down": case "arrowdown": return 0x28;
                case "left": case "arrowleft": return 0x25;
                case "right": case "arrowright": return 0x27;
                case "home": return 0x24;
                case "end": return 0x23;
                case "pageup": case "pgup": return 0x21;
                case "pagedown": case "pgdn": return 0x22;
                case "ctrl": case "control": return 0x11;
                case "alt": case "menu": return 0x12;
                case "shift": return 0x10;
                case "win": case "meta": case "super": case "cmd": case "command": return 0x5B;
                case "-": case "minus": return 0xBD;
                case "=": case "equal": case "plus": return 0xBB;
                case ",": case "comma": return 0xBC;
                case ".": case "period": return 0xBE;
                case "/": case "slash": return 0xBF;
                case ";": case "semicolon": return 0xBA;
                case "'": case "quote": return 0xDE;
                case "[": case "bracketleft": return 0xDB;
                case "]": case "bracketright": return 0xDD;
                case "\\": case "backslash": return 0xDC;
                case "`": case "backquote": return 0xC0;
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
                foreach (object m in modifiers)
                {
                    ushort vk = ResolveVk(Convert.ToString(m, CultureInfo.InvariantCulture));
                    if (!mods.Contains(vk)) mods.Add(vk);
                }
            }
            string rawKey = (key ?? "").Trim();
            if (rawKey.Length > 1 && rawKey.IndexOf('+') >= 0)
            {
                string[] parts = rawKey.Split(new[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
                for (int i = 0; i < parts.Length - 1; i++)
                {
                    ushort vk = ResolveVk(parts[i]);
                    if (!mods.Contains(vk)) mods.Add(vk);
                }
                rawKey = parts[parts.Length - 1];
            }
            ushort mainVk = ResolveVk(rawKey);
            var inputs = new List<INPUT>();
            foreach (ushort vk in mods) inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = vk } } });
            inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = mainVk } } });
            inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = mainVk, dwFlags = KEYEVENTF_KEYUP } } });
            for (int i = mods.Count - 1; i >= 0; i--)
                inputs.Add(new INPUT { type = INPUT_KEYBOARD, U = new INPUTUNION { ki = new KEYBDINPUT { wVk = mods[i], dwFlags = KEYEVENTF_KEYUP } } });
            uint expected = (uint)inputs.Count;
            if (SendInput(expected, inputs.ToArray(), Marshal.SizeOf(typeof(INPUT))) != expected)
                throw new InvalidOperationException("SendInput blocked or dropped key combo: " + key);
        }

        private static readonly HashSet<string> BlockedLaunchApps = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "1password", "1password.exe", "bitwarden", "bitwarden.exe",
            "keepass", "keepass.exe", "keepassxc", "keepassxc.exe",
            "lastpass", "lastpass.exe", "dashlane", "dashlane.exe",
            "enpass", "enpass.exe", "secedit", "secedit.exe", "regedit", "regedit.exe"
        };

        private static readonly Dictionary<string, string> FriendlyAppAliases = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            { "edge", "msedge" }, { "microsoft edge", "msedge" }, { "msedge", "msedge" },
            { "chrome", "chrome" }, { "google chrome", "chrome" },
            { "firefox", "firefox" },
            { "notepad", "notepad" }, { "记事本", "notepad" },
            { "calc", "calc" }, { "calculator", "calc" }, { "计算器", "calc" },
            { "explorer", "explorer" }, { "文件管理器", "explorer" }, { "资源管理器", "explorer" },
            { "paint", "mspaint" }, { "画图", "mspaint" },
            { "cmd", "cmd" }, { "powershell", "powershell" }, { "pwsh", "pwsh" },
            { "terminal", "wt" }, { "wt", "wt" }, { "终端", "wt" },
            { "vscode", "code" }, { "code", "code" },
            { "word", "winword" }, { "excel", "excel" }, { "powerpoint", "powerpnt" }, { "ppt", "powerpnt" },
            { "settings", "ms-settings:" }, { "设置", "ms-settings:" }
        };

        private static readonly string[][] AppSynonymGroups = new[]
        {
            new[] { "飞书", "feishu", "lark" },
            new[] { "微信", "wechat", "weixin" },
            new[] { "企业微信", "wecom", "wxwork" },
            new[] { "钉钉", "dingtalk" },
            new[] { "腾讯会议", "wemeet", "tencent meeting" },
            new[] { "网易云音乐", "cloudmusic", "netease" },
            new[] { "qq音乐", "qqmusic" },
            new[] { "剪映", "jianying", "capcut" },
            new[] { "哔哩哔哩", "bilibili", "b站" },
            new[] { "浏览器", "edge", "msedge" },
        };

        private static readonly string[] IgnoredShortcutTokens = new[]
        {
            "卸载", "uninstall", "remove", "repair", "updater", "更新程序", "帮助", "help", "readme", "manual", "官网", "website"
        };

        private static readonly HashSet<string> BrowserProcesses = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "msedge.exe", "chrome.exe", "firefox.exe", "brave.exe", "opera.exe", "arc.exe"
        };

        private static List<string> ExpandAppTerms(string raw)
        {
            var terms = new List<string>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            Action<string> add = (s) =>
            {
                string t = (s ?? "").Trim();
                if (t.Length > 0 && seen.Add(t)) terms.Add(t);
            };
            add(raw);
            if (raw.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) && raw.Length > 4)
            {
                add(raw.Substring(0, raw.Length - 4));
            }
            string mapped;
            if (FriendlyAppAliases.TryGetValue(raw, out mapped))
            {
                add(mapped);
            }
            foreach (var group in AppSynonymGroups)
            {
                bool hit = false;
                foreach (var g in group)
                {
                    if (string.Equals(g, raw, StringComparison.OrdinalIgnoreCase))
                    {
                        hit = true;
                        break;
                    }
                }
                if (hit)
                {
                    foreach (var g in group) add(g);
                }
            }
            return terms;
        }

        private static bool IsBlockedTarget(string pathOrName)
        {
            string s = (pathOrName ?? "").Trim();
            if (string.IsNullOrEmpty(s)) return false;
            string file = Path.GetFileName(s);
            string stem = Path.GetFileNameWithoutExtension(s);
            return BlockedLaunchApps.Contains(s) || BlockedLaunchApps.Contains(file) || BlockedLaunchApps.Contains(stem);
        }

        private static bool TryFocusExistingAppWindow(List<string> terms)
        {
            IntPtr bestHwnd = IntPtr.Zero;
            int bestScore = 0;
            EnumWindows((hWnd, lParam) =>
            {
                if (!IsWindowVisible(hWnd)) return true;
                var sb = new StringBuilder(256);
                if (GetWindowText(hWnd, sb, sb.Capacity) <= 0) return true;
                string title = sb.ToString().Trim();
                if (string.IsNullOrEmpty(title)) return true;
                string proc = GetProcessNameByHwnd(hWnd);
                if (string.IsNullOrEmpty(proc) || IsBlockedTarget(proc)) return true;
                string procLower = proc.ToLowerInvariant();
                string stemLower = procLower.EndsWith(".exe") ? procLower.Substring(0, procLower.Length - 4) : procLower;
                string titleLower = title.ToLowerInvariant();
                bool isBrowser = BrowserProcesses.Contains(procLower);
                int score = 0;
                foreach (var term in terms)
                {
                    string q = term.ToLowerInvariant();
                    if (stemLower == q || procLower == q)
                    {
                        score = Math.Max(score, 100);
                    }
                    else if (!isBrowser && (stemLower.Contains(q) || titleLower == q))
                    {
                        score = Math.Max(score, 80);
                    }
                    else if (!isBrowser && q.Length >= 2 && titleLower.Contains(q))
                    {
                        score = Math.Max(score, 60);
                    }
                }
                if (score > bestScore)
                {
                    bestScore = score;
                    bestHwnd = hWnd;
                }
                return true;
            }, IntPtr.Zero);

            if (bestHwnd == IntPtr.Zero) return false;
            if (IsIconic(bestHwnd)) ShowWindow(bestHwnd, SW_RESTORE);
            SetForegroundWindow(bestHwnd);
            return true;
        }

        private static string FindMatchingShortcut(List<string> terms)
        {
            var roots = new[]
            {
                Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms),
                Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory)
            };

            string bestPath = null;
            int bestScore = 0;
            int bestLen = int.MaxValue;

            foreach (var root in roots)
            {
                if (string.IsNullOrEmpty(root) || !Directory.Exists(root)) continue;
                try
                {
                    var stack = new Stack<string>();
                    stack.Push(root);
                    while (stack.Count > 0)
                    {
                        string dir = stack.Pop();
                        string[] subdirs;
                        try { subdirs = Directory.GetDirectories(dir); }
                        catch { subdirs = new string[0]; }
                        foreach (var sd in subdirs) stack.Push(sd);

                        string[] files;
                        try { files = Directory.GetFiles(dir, "*.lnk"); }
                        catch { files = new string[0]; }
                        foreach (var file in files)
                        {
                            string stem = Path.GetFileNameWithoutExtension(file).Trim();
                            if (string.IsNullOrEmpty(stem) || IsBlockedTarget(stem)) continue;
                            string stemLower = stem.ToLowerInvariant();
                            bool skip = false;
                            foreach (var bad in IgnoredShortcutTokens)
                            {
                                if (stemLower.Contains(bad))
                                {
                                    skip = true;
                                    break;
                                }
                            }
                            if (skip) continue;

                            int score = 0;
                            foreach (var term in terms)
                            {
                                string q = term.ToLowerInvariant();
                                if (stemLower == q)
                                {
                                    score = Math.Max(score, 100);
                                }
                                else if (stemLower.StartsWith(q) || q.StartsWith(stemLower))
                                {
                                    score = Math.Max(score, 70);
                                }
                                else if (q.Length >= 2 && stemLower.Contains(q))
                                {
                                    score = Math.Max(score, 45);
                                }
                            }
                            if (score > bestScore || (score > 0 && score == bestScore && stem.Length < bestLen))
                            {
                                bestScore = score;
                                bestLen = stem.Length;
                                bestPath = file;
                            }
                        }
                    }
                }
                catch { }
            }
            return bestPath;
        }

        private static string FindExecutableFromRegistry(List<string> terms)
        {
            var hives = new[] { Registry.CurrentUser, Registry.LocalMachine };
            var uninstallPaths = new[]
            {
                @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
                @"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
            };
            foreach (var hive in hives)
            {
                foreach (var subPath in uninstallPaths)
                {
                    try
                    {
                        using (var root = hive.OpenSubKey(subPath))
                        {
                            if (root == null) continue;
                            foreach (var name in root.GetSubKeyNames())
                            {
                                try
                                {
                                    using (var appKey = root.OpenSubKey(name))
                                    {
                                        if (appKey == null) continue;
                                        string displayName = Convert.ToString(appKey.GetValue("DisplayName"), CultureInfo.InvariantCulture) ?? "";
                                        if (string.IsNullOrEmpty(displayName)) continue;
                                        string dnLower = displayName.ToLowerInvariant();
                                        bool matched = false;
                                        foreach (var term in terms)
                                        {
                                            string q = term.ToLowerInvariant();
                                            if (dnLower == q || (q.Length >= 2 && dnLower.Contains(q)))
                                            {
                                                matched = true;
                                                break;
                                            }
                                        }
                                        if (!matched) continue;
                                        string icon = Convert.ToString(appKey.GetValue("DisplayIcon"), CultureInfo.InvariantCulture) ?? "";
                                        if (!string.IsNullOrEmpty(icon))
                                        {
                                            int comma = icon.IndexOf(',');
                                            string exePath = (comma >= 0 ? icon.Substring(0, comma) : icon).Trim().Trim('"');
                                            if (exePath.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) &&
                                                File.Exists(exePath) &&
                                                !IsBlockedTarget(exePath) &&
                                                exePath.IndexOf("uninst", StringComparison.OrdinalIgnoreCase) < 0)
                                            {
                                                return exePath;
                                            }
                                        }
                                    }
                                }
                                catch { }
                            }
                        }
                    }
                    catch { }
                }
            }
            return null;
        }

        private static string GetProcessNameByHwnd(IntPtr hwnd)
        {
            uint pid;
            GetWindowThreadProcessId(hwnd, out pid);
            if (pid == 0) return "";
            IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (hProc == IntPtr.Zero) return "";
            try
            {
                uint sz = 512;
                var pathSb = new StringBuilder((int)sz);
                if (QueryFullProcessImageName(hProc, 0, pathSb, ref sz))
                    return Path.GetFileName(pathSb.ToString());
            }
            finally { CloseHandle(hProc); }
            return "";
        }

        private static List<Dictionary<string, object>> ListVisibleWindows()
        {
            var list = new List<Dictionary<string, object>>();
            IntPtr fg = GetForegroundWindow();
            EnumWindows((hWnd, lParam) =>
            {
                if (!IsWindowVisible(hWnd)) return true;
                var sb = new StringBuilder(256);
                if (GetWindowText(hWnd, sb, sb.Capacity) <= 0) return true;
                string title = sb.ToString().Trim();
                if (string.IsNullOrEmpty(title)) return true;
                string proc = GetProcessNameByHwnd(hWnd);
                if (string.IsNullOrEmpty(proc)) return true;
                list.Add(new Dictionary<string, object>
                {
                    { "process", proc },
                    { "title", title.Length <= 160 ? title : title.Substring(0, 160) },
                    { "foreground", hWnd == fg },
                    { "minimized", IsIconic(hWnd) }
                });
                return list.Count < 30;
            }, IntPtr.Zero);
            return list;
        }

        private static Dictionary<string, object> FocusWindowByQuery(string procQuery, string titleQuery)
        {
            string pq = (procQuery ?? "").Trim().ToLowerInvariant();
            string tq = (titleQuery ?? "").Trim().ToLowerInvariant();
            IntPtr matched = IntPtr.Zero;
            string matchedProc = "";
            string matchedTitle = "";
            EnumWindows((hWnd, lParam) =>
            {
                if (!IsWindowVisible(hWnd)) return true;
                var sb = new StringBuilder(256);
                if (GetWindowText(hWnd, sb, sb.Capacity) <= 0) return true;
                string title = sb.ToString().Trim();
                if (string.IsNullOrEmpty(title)) return true;
                string proc = GetProcessNameByHwnd(hWnd);
                string procLower = proc.ToLowerInvariant();
                string stemLower = procLower.EndsWith(".exe") ? procLower.Substring(0, procLower.Length - 4) : procLower;
                bool procOk = string.IsNullOrEmpty(pq) || procLower == pq || stemLower == pq || procLower.Contains(pq);
                bool titleOk = string.IsNullOrEmpty(tq) || title.ToLowerInvariant().Contains(tq);
                if (procOk && titleOk)
                {
                    matched = hWnd;
                    matchedProc = proc;
                    matchedTitle = title;
                    return false;
                }
                return true;
            }, IntPtr.Zero);

            if (matched == IntPtr.Zero)
                throw new InvalidOperationException("matching window not found");
            if (IsIconic(matched)) ShowWindow(matched, SW_RESTORE);
            SetForegroundWindow(matched);
            return new Dictionary<string, object>
            {
                { "process", matchedProc },
                { "title", matchedTitle }
            };
        }

        private static void OpenUrlSafe(string rawUrl)
        {
            Uri uri;
            if (!Uri.TryCreate((rawUrl ?? "").Trim(), UriKind.Absolute, out uri))
                throw new ArgumentException("invalid url");
            if (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)
                throw new ArgumentException("only http/https urls are allowed");
            Process.Start(new ProcessStartInfo { FileName = uri.AbsoluteUri, UseShellExecute = true });
        }

        private static void LaunchAppSafe(string rawApp)
        {
            string trimmed = (rawApp ?? "").Trim();
            if (string.IsNullOrEmpty(trimmed) || trimmed.Length > 128)
                throw new ArgumentException("invalid app name");
            if (trimmed.IndexOfAny(new[] { '&', '|', ';', '`', '$', '>', '<', '"', '\'', '\r', '\n' }) >= 0)
                throw new ArgumentException("invalid characters in app name");
            if (IsBlockedTarget(trimmed))
                throw new UnauthorizedAccessException("blocked security application");

            string mapped;
            bool isKnownBuiltin = FriendlyAppAliases.TryGetValue(trimmed, out mapped);
            if (!isKnownBuiltin)
            {
                mapped = trimmed;
            }
            if (IsBlockedTarget(mapped))
                throw new UnauthorizedAccessException("blocked security application");

            var terms = ExpandAppTerms(trimmed);

            // 1. If the app already has a visible/minimized window (skip URI schemes like ms-settings:),
            // restore and focus it instead of spawning duplicate instances.
            if (mapped.IndexOf(':') < 0 && TryFocusExistingAppWindow(terms))
            {
                return;
            }

            // 2. Fast path for known Windows built-ins / URI schemes (edge, notepad, calc, wt, ms-settings:).
            if (isKnownBuiltin)
            {
                Process.Start(new ProcessStartInfo { FileName = mapped, UseShellExecute = true });
                return;
            }

            // 3. Search Start Menu & Desktop .lnk shortcuts (works for Feishu, WeChat, QQ, DingTalk, etc.).
            string shortcutPath = FindMatchingShortcut(terms);
            if (!string.IsNullOrEmpty(shortcutPath))
            {
                Process.Start(new ProcessStartInfo { FileName = shortcutPath, UseShellExecute = true });
                return;
            }

            // 4. Try direct shell execution (PATH / App Paths / explicit file path).
            try
            {
                Process.Start(new ProcessStartInfo { FileName = mapped, UseShellExecute = true });
                return;
            }
            catch { }

            // 5. Fallback to Windows Uninstall registry DisplayName -> DisplayIcon executable path.
            string regExe = FindExecutableFromRegistry(terms);
            if (!string.IsNullOrEmpty(regExe))
            {
                Process.Start(new ProcessStartInfo { FileName = regExe, UseShellExecute = true });
                return;
            }

            throw new FileNotFoundException("application not found on this PC: " + trimmed);
        }

        private static string MapUiaRole(ControlType ct)
        {
            if (ct == ControlType.Button) return "button";
            if (ct == ControlType.Edit) return "input";
            if (ct == ControlType.Hyperlink) return "link";
            if (ct == ControlType.MenuItem) return "menu_item";
            if (ct == ControlType.TabItem) return "tab";
            if (ct == ControlType.ListItem) return "list_item";
            if (ct == ControlType.TreeItem) return "tree_item";
            if (ct == ControlType.CheckBox) return "checkbox";
            if (ct == ControlType.RadioButton) return "radio";
            if (ct == ControlType.ComboBox) return "combobox";
            if (ct == ControlType.SplitButton) return "button";
            if (ct == ControlType.Document) return "input";
            return "";
        }

        private static readonly Condition InteractiveUiCondition = new AndCondition(
            new PropertyCondition(AutomationElement.IsOffscreenProperty, false),
            new PropertyCondition(AutomationElement.IsEnabledProperty, true),
            new OrCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Hyperlink),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ListItem),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.CheckBox),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.RadioButton),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.ComboBox),
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.SplitButton)
            )
        );

        private static List<Dictionary<string, object>> CollectUiElements(int dispX, int dispY, int dispW, int dispH)
        {
            var results = new List<Dictionary<string, object>>();
            if (Interlocked.CompareExchange(ref _uiaScanInFlight, 1, 0) != 0)
            {
                return results;
            }
            var seenCenters = new List<Point>();
            const int maxElements = 55;
            IntPtr fgHwnd = GetForegroundWindow();
            IntPtr trayHwnd = FindWindow("Shell_TrayWnd", null);

            var done = new ManualResetEventSlim(false);
            var worker = new Thread(() =>
            {
                try
                {
                    var cacheReq = new CacheRequest();
                    cacheReq.Add(AutomationElement.ControlTypeProperty);
                    cacheReq.Add(AutomationElement.NameProperty);
                    cacheReq.Add(AutomationElement.BoundingRectangleProperty);
                    cacheReq.TreeScope = TreeScope.Element;
                    cacheReq.AutomationElementMode = AutomationElementMode.None;

                    Action<IntPtr, int> scanRoot = (hwnd, limitForRoot) =>
                    {
                        if (hwnd == IntPtr.Zero || results.Count >= maxElements) return;
                        try
                        {
                            var root = AutomationElement.FromHandle(hwnd);
                            if (root == null) return;
                            AutomationElementCollection found;
                            using (cacheReq.Activate())
                            {
                                found = root.FindAll(TreeScope.Descendants, InteractiveUiCondition);
                            }
                            if (found == null) return;
                            int added = 0;
                            for (int idx = 0; idx < found.Count && results.Count < maxElements && added < limitForRoot; idx++)
                            {
                                try
                                {
                                    var cached = found[idx].Cached;
                                    string role = MapUiaRole(cached.ControlType);
                                    Rect rect = cached.BoundingRectangle;
                                    if (string.IsNullOrEmpty(role) || rect.IsEmpty || rect.Width < 8 || rect.Height < 8 || rect.Width > dispW * 0.95 || rect.Height > dispH * 0.9)
                                        continue;
                                    if (cached.ControlType == ControlType.Document && rect.Height > dispH * 0.55)
                                        continue;
                                    double cx = rect.Left + rect.Width / 2.0;
                                    double cy = rect.Top + rect.Height / 2.0;
                                    if (cx < dispX || cx >= dispX + dispW || cy < dispY || cy >= dispY + dispH)
                                        continue;
                                    string name = (cached.Name ?? "").Replace('\r', ' ').Replace('\n', ' ').Trim();
                                    if (role != "input" && role != "combobox" && string.IsNullOrEmpty(name))
                                        continue;
                                    bool dup = false;
                                    for (int i = 0; i < seenCenters.Count; i++)
                                    {
                                        if (Math.Abs(seenCenters[i].X - cx) < 14 && Math.Abs(seenCenters[i].Y - cy) < 14)
                                        {
                                            dup = true;
                                            break;
                                        }
                                    }
                                    if (dup) continue;
                                    seenCenters.Add(new Point((int)cx, (int)cy));
                                    double xNorm = Math.Round(Math.Max(0, Math.Min(1000, ((cx - dispX) / Math.Max(1, dispW - 1)) * 1000.0)), 1);
                                    double yNorm = Math.Round(Math.Max(0, Math.Min(1000, ((cy - dispY) / Math.Max(1, dispH - 1)) * 1000.0)), 1);
                                    double wNorm = Math.Round(Math.Max(1, Math.Min(1000, (rect.Width / Math.Max(1, dispW)) * 1000.0)), 1);
                                    double hNorm = Math.Round(Math.Max(1, Math.Min(1000, (rect.Height / Math.Max(1, dispH)) * 1000.0)), 1);
                                    string shortName = name.Length <= 64 ? name : name.Substring(0, 64);
                                    lock (results)
                                    {
                                        if (results.Count >= maxElements) break;
                                        results.Add(new Dictionary<string, object>
                                        {
                                            { "id", results.Count + 1 },
                                            { "role", role },
                                            { "name", shortName },
                                            { "x_norm", xNorm },
                                            { "y_norm", yNorm },
                                            { "width_norm", wNorm },
                                            { "height_norm", hNorm }
                                        });
                                    }
                                    added++;
                                }
                                catch { }
                            }
                        }
                        catch { }
                    };

                    scanRoot(fgHwnd, maxElements);
                    if (results.Count == 0 && trayHwnd != fgHwnd)
                    {
                        string fgProc = GetProcessNameByHwnd(fgHwnd).ToLowerInvariant();
                        if (fgProc == "explorer.exe" || string.IsNullOrEmpty(fgProc))
                        {
                            scanRoot(trayHwnd, 13);
                        }
                    }
                }
                catch { }
                finally
                {
                    Interlocked.Exchange(ref _uiaScanInFlight, 0);
                    done.Set();
                }
            });
            worker.IsBackground = true;
            worker.SetApartmentState(ApartmentState.MTA);
            worker.Start();
            done.Wait(700);
            lock (results)
            {
                return new List<Dictionary<string, object>>(results);
            }
        }

        private static void DrawSetOfMarkBadges(Graphics g, List<Dictionary<string, object>> elements, int tw, int th)
        {
            if (elements == null || elements.Count == 0) return;
            using (var pen = new Pen(Color.FromArgb(190, 56, 189, 248), 1.5f))
            using (var bg = new SolidBrush(Color.FromArgb(230, 15, 23, 42)))
            using (var fg = new SolidBrush(Color.White))
            using (var border = new Pen(Color.FromArgb(240, 56, 189, 248), 1f))
            using (var font = new Font("Segoe UI", 8.5f, System.Drawing.FontStyle.Bold))
            {
                foreach (var el in elements)
                {
                    double xn = Convert.ToDouble(el["x_norm"]);
                    double yn = Convert.ToDouble(el["y_norm"]);
                    double wn = Convert.ToDouble(el["width_norm"]);
                    double hn = Convert.ToDouble(el["height_norm"]);
                    string label = Convert.ToString(el["id"], CultureInfo.InvariantCulture);

                    float bw = (float)Math.Max(8, (wn / 1000.0) * tw);
                    float bh = (float)Math.Max(8, (hn / 1000.0) * th);
                    float bx = (float)Math.Max(0, Math.Min(tw - bw, (xn / 1000.0) * tw - bw / 2.0));
                    float by = (float)Math.Max(0, Math.Min(th - bh, (yn / 1000.0) * th - bh / 2.0));
                    g.DrawRectangle(pen, bx, by, bw, bh);

                    SizeF textSize = g.MeasureString(label, font);
                    float pillW = Math.Max(16f, textSize.Width + 4f);
                    float pillH = Math.Max(14f, textSize.Height);
                    float px = Math.Max(0f, Math.Min(tw - pillW, bx));
                    float py = Math.Max(0f, by - pillH + 2f);
                    g.FillRectangle(bg, px, py, pillW, pillH);
                    g.DrawRectangle(border, px, py, pillW, pillH);
                    g.DrawString(label, font, fg, px + 2f, py);
                }
            }
        }

        private static Dictionary<string, object> CaptureDisplayJpeg(
            string displayId,
            int maxEdge,
            bool annotate = false,
            double? cropX = null,
            double? cropY = null,
            double? cropW = null,
            double? cropH = null)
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

            bool hasCrop = cropX.HasValue && cropY.HasValue && cropW.HasValue && cropH.HasValue;
            int capX = sx, capY = sy, capW = sw, capH = sh;
            if (hasCrop)
            {
                int rx = (int)Math.Round(Math.Max(0, Math.Min(999, cropX.Value)) / 1000.0 * sw);
                int ry = (int)Math.Round(Math.Max(0, Math.Min(999, cropY.Value)) / 1000.0 * sh);
                int rw = Math.Max(64, (int)Math.Round(Math.Max(20, Math.Min(1000, cropW.Value)) / 1000.0 * sw));
                int rh = Math.Max(64, (int)Math.Round(Math.Max(20, Math.Min(1000, cropH.Value)) / 1000.0 * sh));
                capX = sx + Math.Min(sw - 64, rx);
                capY = sy + Math.Min(sh - 64, ry);
                capW = Math.Min(sw - (capX - sx), rw);
                capH = Math.Min(sh - (capY - sy), rh);
            }

            int limit = Math.Max(320, Math.Min(1920, maxEdge));
            double ratio = Math.Min(1.0, (double)limit / Math.Max(capW, capH));
            int tw = Math.Max(1, (int)Math.Round(capW * ratio));
            int th = Math.Max(1, (int)Math.Round(capH * ratio));

            List<Dictionary<string, object>> elements = (annotate && !hasCrop)
                ? CollectUiElements(sx, sy, sw, sh)
                : new List<Dictionary<string, object>>();

            using (var raw = new Bitmap(capW, capH, PixelFormat.Format24bppRgb))
            {
                using (var g = Graphics.FromImage(raw))
                {
                    g.CopyFromScreen(capX, capY, 0, 0, new Size(capW, capH), CopyPixelOperation.SourceCopy);
                }
                using (var scaled = (tw == capW && th == capH) ? raw : new Bitmap(tw, th, PixelFormat.Format24bppRgb))
                {
                    if (!ReferenceEquals(scaled, raw))
                    {
                        using (var gs = Graphics.FromImage(scaled))
                        {
                            gs.InterpolationMode = InterpolationMode.HighQualityBicubic;
                            gs.DrawImage(raw, 0, 0, tw, th);
                        }
                    }
                    if (annotate && !hasCrop && elements.Count > 0)
                    {
                        using (var ga = Graphics.FromImage(scaled))
                        {
                            ga.SmoothingMode = SmoothingMode.AntiAlias;
                            DrawSetOfMarkBadges(ga, elements, tw, th);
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
                            { "jpeg_base64", Convert.ToBase64String(ms.ToArray()) },
                            { "elements", elements }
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
                object reqId = null;
                Action<Dictionary<string, object>> emitReply = (payload) =>
                {
                    if (reqId != null) payload["req_id"] = reqId;
                    Emit(payload);
                };
                try
                {
                    var req = Json.Deserialize<Dictionary<string, object>>(line);
                    if (req.ContainsKey("req_id")) reqId = req["req_id"];
                    string cmd = Convert.ToString(req["cmd"], CultureInfo.InvariantCulture);
                    if (cmd == "quit") break;
                    if (cmd == "displays")
                    {
                        emitReply(new Dictionary<string, object> { { "reply", "displays" }, { "data", new Dictionary<string, object> { { "displays", EnumDisplays() } } } });
                    }
                    else if (cmd == "foreground")
                    {
                        emitReply(new Dictionary<string, object> { { "reply", "foreground" }, { "data", InspectForeground() } });
                    }
                    else if (cmd == "arm")
                    {
                        _pausedByHuman = false;
                        _hasPhysicalAnchor = false;
                        if (req.ContainsKey("control_generation")) _controlGeneration = Convert.ToInt32(req["control_generation"]);
                        if (req.ContainsKey("threshold_px")) _thresholdPx = Convert.ToInt32(req["threshold_px"]);
                        _armed = true;
                        emitReply(new Dictionary<string, object> { { "reply", "arm" }, { "ok", true } });
                    }
                    else if (cmd == "disarm")
                    {
                        _armed = false;
                        _pausedByHuman = false;
                        _hasPhysicalAnchor = false;
                        emitReply(new Dictionary<string, object> { { "reply", "disarm" }, { "ok", true } });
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
                        emitReply(new Dictionary<string, object> { { "reply", "set_ptt" }, { "ok", true } });
                    }
                    else if (cmd == "capture")
                    {
                        string did = req.ContainsKey("display_id") ? Convert.ToString(req["display_id"], CultureInfo.InvariantCulture) : "";
                        int maxEdge = req.ContainsKey("max_edge") ? Convert.ToInt32(req["max_edge"]) : 1280;
                        bool annotate = req.ContainsKey("annotate") && Convert.ToBoolean(req["annotate"], CultureInfo.InvariantCulture);
                        double? cx = req.ContainsKey("crop_x_norm") ? (double?)Convert.ToDouble(req["crop_x_norm"], CultureInfo.InvariantCulture) : null;
                        double? cy = req.ContainsKey("crop_y_norm") ? (double?)Convert.ToDouble(req["crop_y_norm"], CultureInfo.InvariantCulture) : null;
                        double? cw = req.ContainsKey("crop_w_norm") ? (double?)Convert.ToDouble(req["crop_w_norm"], CultureInfo.InvariantCulture) : null;
                        double? ch = req.ContainsKey("crop_h_norm") ? (double?)Convert.ToDouble(req["crop_h_norm"], CultureInfo.InvariantCulture) : null;
                        emitReply(new Dictionary<string, object> { { "reply", "capture" }, { "data", CaptureDisplayJpeg(did, maxEdge, annotate, cx, cy, cw, ch) } });
                    }
                    else if (cmd == "list_windows")
                    {
                        emitReply(new Dictionary<string, object> { { "reply", "list_windows" }, { "data", new Dictionary<string, object> { { "windows", ListVisibleWindows() } } } });
                    }
                    else if (_pausedByHuman)
                    {
                        emitReply(new Dictionary<string, object> { { "reply", "error" }, { "msg", "paused_by_human" } });
                    }
                    else if (cmd == "open_url")
                    {
                        OpenUrlSafe(Convert.ToString(req["url"], CultureInfo.InvariantCulture));
                        emitReply(new Dictionary<string, object> { { "reply", "ok" } });
                    }
                    else if (cmd == "launch_app")
                    {
                        LaunchAppSafe(Convert.ToString(req["app"], CultureInfo.InvariantCulture));
                        emitReply(new Dictionary<string, object> { { "reply", "ok" } });
                    }
                    else if (cmd == "focus_window")
                    {
                        string proc = req.ContainsKey("process") ? Convert.ToString(req["process"], CultureInfo.InvariantCulture) : "";
                        string title = req.ContainsKey("title") ? Convert.ToString(req["title"], CultureInfo.InvariantCulture) : "";
                        emitReply(new Dictionary<string, object> { { "reply", "focus_window" }, { "data", FocusWindowByQuery(proc, title) } });
                    }
                    else if (cmd == "move")
                    {
                        SendMouse(Convert.ToInt32(req["x"]), Convert.ToInt32(req["y"]), 0);
                        emitReply(new Dictionary<string, object> { { "reply", "ok" } });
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
                        emitReply(new Dictionary<string, object> { { "reply", "ok" } });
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
                        emitReply(new Dictionary<string, object> { { "reply", "ok" } });
                    }
                    else if (cmd == "scroll")
                    {
                        int x = Convert.ToInt32(req["x"]), y = Convert.ToInt32(req["y"]);
                        int dx = Convert.ToInt32(req["dx"]), dy = Convert.ToInt32(req["dy"]);
                        SendMouse(x, y, 0);
                        if (dy != 0) SendMouse(x, y, MOUSEEVENTF_WHEEL, unchecked((uint)dy));
                        if (dx != 0) SendMouse(x, y, MOUSEEVENTF_HWHEEL, unchecked((uint)dx));
                        emitReply(new Dictionary<string, object> { { "reply", "ok" } });
                    }
                    else if (cmd == "type_text")
                    {
                        TypeUnicode(Convert.ToString(req["text"], CultureInfo.InvariantCulture));
                        emitReply(new Dictionary<string, object> { { "reply", "ok" } });
                    }
                    else if (cmd == "press_key")
                    {
                        PressKeyCombo(
                            Convert.ToString(req["key"], CultureInfo.InvariantCulture),
                            req.ContainsKey("modifiers") ? req["modifiers"] as IEnumerable : null);
                        emitReply(new Dictionary<string, object> { { "reply", "ok" } });
                    }
                    else
                    {
                        emitReply(new Dictionary<string, object> { { "reply", "error" }, { "msg", "unknown command: " + cmd } });
                    }
                }
                catch (Exception ex)
                {
                    emitReply(new Dictionary<string, object> { { "reply", "error" }, { "msg", ex.Message } });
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
