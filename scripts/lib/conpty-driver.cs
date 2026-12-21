using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

// Native Win32 ConPTY terminal-emulator test driver for harness-mgr (#651).
// Compiles cleanly with mscorlib.dll, System.dll and System.Core.dll (Roslyn csc.dll or .NET Framework 4.x csc.exe).
internal static class HmConPtyDriver
{
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private const int STARTF_USESTDHANDLES = 0x00000100;
    private const int STD_INPUT_HANDLE = -10;
    private const int STD_OUTPUT_HANDLE = -11;

    private const uint ENABLE_PROCESSED_INPUT = 0x0001;
    private const uint ENABLE_LINE_INPUT = 0x0002;
    private const uint ENABLE_ECHO_INPUT = 0x0004;
    private const uint ENABLE_WINDOW_INPUT = 0x0008;
    private const uint ENABLE_VIRTUAL_TERMINAL_INPUT = 0x0200;
    private const uint ENABLE_VIRTUAL_TERMINAL_PROCESSING = 0x0004;

    private static readonly IntPtr PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = new IntPtr(0x00020016);

    [StructLayout(LayoutKind.Sequential)]
    private struct COORD
    {
        public short X;
        public short Y;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFOEX
    {
        public STARTUPINFO StartupInfo;
        public IntPtr lpAttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    // ConPTY has no .NET Framework API. Bind only the exact private Win32 exports.
    // Create/resize return HRESULTs. Close and attribute-list deletion return void.
    [DllImport("kernel32.dll", ExactSpelling = true, CallingConvention = CallingConvention.Winapi)]
    private static extern int CreatePseudoConsole(
        COORD size,
        SafePipeHandle hInput,
        SafePipeHandle hOutput,
        uint dwFlags,
        out SafePseudoConsoleHandle phPC
    );

    [DllImport("kernel32.dll", ExactSpelling = true, CallingConvention = CallingConvention.Winapi)]
    private static extern int ResizePseudoConsole(SafePseudoConsoleHandle hPC, COORD size);

    [DllImport("kernel32.dll", ExactSpelling = true, CallingConvention = CallingConvention.Winapi)]
    private static extern void ClosePseudoConsole(IntPtr hPC);

    [DllImport("kernel32.dll", ExactSpelling = true, CallingConvention = CallingConvention.Winapi, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool InitializeProcThreadAttributeList(
        IntPtr lpAttributeList,
        int dwAttributeCount,
        int dwFlags,
        ref IntPtr lpSize
    );

    [DllImport("kernel32.dll", ExactSpelling = true, CallingConvention = CallingConvention.Winapi, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UpdateProcThreadAttribute(
        IntPtr lpAttributeList,
        uint dwFlags,
        IntPtr Attribute,
        SafePseudoConsoleHandle lpValue,
        IntPtr cbSize,
        IntPtr lpPreviousValue,
        IntPtr lpReturnSize
    );

    [DllImport("kernel32.dll", ExactSpelling = true, CallingConvention = CallingConvention.Winapi)]
    private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", ExactSpelling = true, CallingConvention = CallingConvention.Winapi, CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateProcessW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateProcessExW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFOEX lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation
    );

    [DllImport("kernel32.dll", ExactSpelling = true, CallingConvention = CallingConvention.Winapi, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", ExactSpelling = true, CallingConvention = CallingConvention.Winapi, SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", ExactSpelling = true, CallingConvention = CallingConvention.Winapi, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetConsoleMode(SafeFileHandle hConsoleHandle, out uint lpMode);

    private sealed class NativeWaitHandle : WaitHandle
    {
        public NativeWaitHandle(IntPtr handle)
        {
            SafeWaitHandle = new SafeWaitHandle(handle, false);
        }
    }

    // Only ClosePseudoConsole can release an HPCON. The marshaller
    // keeps this owner alive across resize and process-attribute updates.
    private sealed class SafePseudoConsoleHandle : SafeHandleZeroOrMinusOneIsInvalid
    {
        public SafePseudoConsoleHandle() : base(true) { }

        protected override bool ReleaseHandle()
        {
            ClosePseudoConsole(handle);
            return true;
        }
    }

    private static void SafeCloseHandle(ref IntPtr handle)
    {
        if (handle != IntPtr.Zero)
        {
            using (new SafeFileHandle(handle, true))
            {
                handle = IntPtr.Zero;
            }
        }
    }

    private static COORD ConsoleSize(int cols, int rows)
    {
        if (cols < 1 || rows < 1 || cols > short.MaxValue || rows > short.MaxValue)
        {
            throw new FormatException("Invalid ConPTY size: " + cols + "x" + rows);
        }
        COORD size = new COORD();
        size.X = (short)cols;
        size.Y = (short)rows;
        return size;
    }

    private static void ResizeConsole(SafePseudoConsoleHandle hPC, VtScreen screen, int cols, int rows)
    {
        // Only the plan thread changes dimensions. Do not hold the reader lock
        // across a native resize: ConPTY may need its output drained to return.
        COORD size = ConsoleSize(cols, rows);
        if (screen.Cols == cols && screen.Rows == rows) return;
        int hr = ResizePseudoConsole(hPC, size);
        if (hr != 0)
        {
            throw new InvalidOperationException("ResizePseudoConsole failed for " + cols + "x" + rows + ": 0x" + hr.ToString("X8"));
        }
        lock (screen) { screen.Resize(cols, rows); }
    }

    private static bool WaitForProcessExit(IntPtr hProcess, int timeoutMs)
    {
        if (hProcess == IntPtr.Zero || hProcess == new IntPtr(-1)) return true;
        int clampedTimeout = timeoutMs < 0 ? 0 : timeoutMs;
        using (NativeWaitHandle waitHandle = new NativeWaitHandle(hProcess))
        {
            return waitHandle.WaitOne(clampedTimeout);
        }
    }

    private static uint WaitForChildExit(PROCESS_INFORMATION pi, int timeoutMs, out bool timedOut)
    {
        timedOut = !WaitForProcessExit(pi.hProcess, timeoutMs);
        if (timedOut)
        {
            SafeTerminateProcess(pi.dwProcessId);
            if (!WaitForProcessExit(pi.hProcess, 3000)) return 1;
        }

        // .NET Framework cannot attach Process to the CreateProcessW handle.
        // A PID lookup can miss a fast exit. Only query the signaled handle,
        // so STILL_ACTIVE cannot be mistaken for the child's exit status.
        uint exitCode;
        if (!GetExitCodeProcess(pi.hProcess, out exitCode))
        {
            throw new InvalidOperationException("GetExitCodeProcess failed: " + Marshal.GetLastWin32Error());
        }
        return exitCode;
    }

    private static void SafeTerminateProcess(uint processId)
    {
        if (processId == 0 || processId > (uint)int.MaxValue) return;
        try
        {
            using (Process proc = Process.GetProcessById((int)processId))
            {
                if (!proc.HasExited)
                {
                    proc.Kill();
                }
            }
        }
        catch (ArgumentException)
        {
            // Process already exited.
        }
        catch (InvalidOperationException)
        {
            // Process already exited.
        }
        catch (Win32Exception)
        {
            // Process is already terminating or inaccessible.
        }
    }

    private static bool TryGetWindowSize(out int width, out int height)
    {
        try
        {
            int w = Console.WindowWidth;
            int h = Console.WindowHeight;
            if (w > 0 && h > 0)
            {
                width = w;
                height = h;
                return true;
            }
            width = 0;
            height = 0;
            return false;
        }
        catch (IOException)
        {
            width = 0;
            height = 0;
            return false;
        }
        catch (UnauthorizedAccessException)
        {
            width = 0;
            height = 0;
            return false;
        }
        catch (ArgumentOutOfRangeException)
        {
            width = 0;
            height = 0;
            return false;
        }
    }

    private static bool TryGetCursorVisible(out bool visible)
    {
        try
        {
            visible = Console.CursorVisible;
            return true;
        }
        catch (IOException)
        {
            visible = false;
            return false;
        }
        catch (UnauthorizedAccessException)
        {
            visible = false;
            return false;
        }
    }

    private static string JsonEscape(string s)
    {
        if (s == null) return "null";
        StringBuilder sb = new StringBuilder(s.Length + 8);
        sb.Append('"');
        for (int i = 0; i < s.Length; i++)
        {
            char c = s[i];
            if (c == '\\') sb.Append("\\\\");
            else if (c == '"') sb.Append("\\\"");
            else if (c == '\b') sb.Append("\\b");
            else if (c == '\f') sb.Append("\\f");
            else if (c == '\n') sb.Append("\\n");
            else if (c == '\r') sb.Append("\\r");
            else if (c == '\t') sb.Append("\\t");
            else if (c < 0x20 || c > 0x7e) sb.AppendFormat("\\u{0:x4}", (int)c);
            else sb.Append(c);
        }
        sb.Append('"');
        return sb.ToString();
    }

    private static string QuoteWindowsArg(string arg)
    {
        if (string.IsNullOrEmpty(arg)) return "\"\"";
        bool needsQuotes = false;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == ' ' || c == '\t' || c == '"' || c == '\n' || c == '\v')
            {
                needsQuotes = true;
                break;
            }
        }
        if (!needsQuotes) return arg;

        StringBuilder sb = new StringBuilder(arg.Length + 4);
        sb.Append('"');
        int backslashes = 0;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0)
                {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(c);
            }
        }
        if (backslashes > 0) sb.Append('\\', backslashes * 2);
        sb.Append('"');
        return sb.ToString();
    }

    private sealed class VtScreen
    {
        private readonly Dictionary<int, char[]> _grid = new Dictionary<int, char[]>();
        private readonly Decoder _decoder = Encoding.UTF8.GetDecoder();
        private readonly StringBuilder _csiBuf = new StringBuilder();
        private int _cols;
        private int _rows;
        private int _curRow = 1;
        private int _curCol = 1;
        private bool _wrapPending;
        private bool _autoWrap = true;
        private int _state = 0; // 0=text, 1=esc, 2=csi, 3=osc, 4=charset
        private bool _oscEsc = false;

        public int Cols { get { return _cols; } }
        public int Rows { get { return _rows; } }

        public VtScreen(int cols, int rows)
        {
            _cols = Math.Max(1, cols);
            _rows = Math.Max(1, rows);
        }

        public void Resize(int cols, int rows)
        {
            _cols = Math.Max(1, cols);
            _rows = Math.Max(1, rows);
            _wrapPending = false;
            if (_curRow > _rows) _curRow = _rows;
            if (_curCol > _cols) _curCol = _cols;
        }

        private char[] EnsureRow(int rowNum)
        {
            char[] row;
            if (!_grid.TryGetValue(rowNum, out row) || row == null || row.Length < _cols)
            {
                char[] next = new char[_cols];
                for (int i = 0; i < _cols; i++) next[i] = ' ';
                if (row != null)
                {
                    int copyLen = Math.Min(row.Length, _cols);
                    Array.Copy(row, next, copyLen);
                }
                _grid[rowNum] = next;
                return next;
            }
            return row;
        }

        private void LineFeed()
        {
            // ConPTY uses LF for a same-column move and CRLF to return to column 1.
            _wrapPending = false;
            if (_curRow < _rows)
            {
                _curRow++;
                return;
            }
            for (int r = 1; r < _rows; r++)
            {
                char[] next;
                if (_grid.TryGetValue(r + 1, out next)) _grid[r] = next;
                else _grid.Remove(r);
            }
            _grid.Remove(_rows);
        }

        private void ClearScreen()
        {
            _grid.Clear();
            _curRow = 1;
            _curCol = 1;
        }

        private void ClearEol()
        {
            char[] row = EnsureRow(_curRow);
            int start = Math.Max(0, _curCol - 1);
            for (int i = start; i < row.Length; i++) row[i] = ' ';
        }

        private static int ParseIntOrDefault(string s, int fallback)
        {
            int val;
            if (int.TryParse(s, out val)) return val;
            return fallback;
        }

        private void HandleCsi(string paramStr, char finalCh)
        {
            // SGR between the last cell and the next printable byte preserves a pending wrap.
            if ("HfJKCDABGd".IndexOf(finalCh) >= 0) _wrapPending = false;
            if (paramStr == "?7" && (finalCh == 'h' || finalCh == 'l'))
            {
                _autoWrap = finalCh == 'h';
                _wrapPending = false;
            }
            else if (finalCh == 'H' || finalCh == 'f')
            {
                string[] parts = string.IsNullOrEmpty(paramStr) ? new string[0] : paramStr.Split(';');
                int r = parts.Length >= 1 ? ParseIntOrDefault(parts[0], 1) : 1;
                int c = parts.Length >= 2 ? ParseIntOrDefault(parts[1], 1) : 1;
                _curRow = Math.Max(1, Math.Min(_rows, r));
                _curCol = Math.Max(1, Math.Min(_cols, c));
            }
            else if (finalCh == 'J')
            {
                int mode = ParseIntOrDefault(paramStr, 0);
                if (mode == 2 || mode == 3)
                {
                    ClearScreen();
                }
                else if (mode == 0)
                {
                    ClearEol();
                    int[] keys = new int[_grid.Count];
                    _grid.Keys.CopyTo(keys, 0);
                    for (int i = 0; i < keys.Length; i++)
                    {
                        if (keys[i] > _curRow) _grid.Remove(keys[i]);
                    }
                }
            }
            else if (finalCh == 'K')
            {
                int mode = ParseIntOrDefault(paramStr, 0);
                if (mode == 0) ClearEol();
                else if (mode == 2)
                {
                    char[] blank = new char[_cols];
                    for (int i = 0; i < _cols; i++) blank[i] = ' ';
                    _grid[_curRow] = blank;
                }
            }
            else if (finalCh == 'C')
            {
                int n = Math.Max(1, ParseIntOrDefault(paramStr, 1));
                _curCol += Math.Min(_cols - _curCol, n);
            }
            else if (finalCh == 'D')
            {
                int n = Math.Max(1, ParseIntOrDefault(paramStr, 1));
                _curCol = Math.Max(1, _curCol - n);
            }
            else if (finalCh == 'A')
            {
                int n = Math.Max(1, ParseIntOrDefault(paramStr, 1));
                _curRow = Math.Max(1, _curRow - n);
            }
            else if (finalCh == 'B')
            {
                int n = Math.Max(1, ParseIntOrDefault(paramStr, 1));
                _curRow += Math.Min(_rows - _curRow, n);
            }
            else if (finalCh == 'G')
            {
                int n = ParseIntOrDefault(paramStr, 1);
                _curCol = Math.Max(1, Math.Min(_cols, n));
            }
            else if (finalCh == 'd')
            {
                int n = ParseIntOrDefault(paramStr, 1);
                _curRow = Math.Max(1, Math.Min(_rows, n));
            }
            else if (finalCh == 'X')
            {
                int n = Math.Max(1, ParseIntOrDefault(paramStr, 1));
                char[] row = EnsureRow(_curRow);
                for (int i = 0; i < n; i++)
                {
                    int idx = _curCol - 1 + i;
                    if (idx >= 0 && idx < row.Length) row[idx] = ' ';
                }
            }
        }

        public void Feed(byte[] bytes, int count)
        {
            if (count <= 0) return;
            char[] chars = new char[Encoding.UTF8.GetMaxCharCount(count)];
            int charCount = _decoder.GetChars(bytes, 0, count, chars, 0, false);
            for (int i = 0; i < charCount; i++)
            {
                char ch = chars[i];
                if (_state == 0)
                {
                    if (ch == '\x1b') _state = 1;
                    else if (ch == '\r')
                    {
                        _wrapPending = false;
                        _curCol = 1;
                    }
                    else if (ch == '\n') LineFeed();
                    else if (ch == '\b')
                    {
                        _wrapPending = false;
                        _curCol = Math.Max(1, _curCol - 1);
                    }
                    else if (ch >= ' ' && ch != '\x7f')
                    {
                        // ConPTY omits CRLF between soft-wrapped rows, even across reads.
                        if (_wrapPending)
                        {
                            LineFeed();
                            _curCol = 1;
                        }
                        EnsureRow(_curRow)[_curCol - 1] = ch;
                        if (_curCol < _cols) _curCol++;
                        else _wrapPending = _autoWrap;
                    }
                }
                else if (_state == 1)
                {
                    if (ch == '[')
                    {
                        _state = 2;
                        _csiBuf.Length = 0;
                    }
                    else if (ch == ']')
                    {
                        _state = 3;
                        _oscEsc = false;
                    }
                    else if (ch == '(' || ch == ')' || ch == '*' || ch == '+')
                    {
                        _state = 4;
                    }
                    else
                    {
                        _state = 0;
                    }
                }
                else if (_state == 4)
                {
                    _state = 0;
                }
                else if (_state == 2)
                {
                    if (ch >= '@' && ch <= '~')
                    {
                        HandleCsi(_csiBuf.ToString(), ch);
                        _state = 0;
                    }
                    else
                    {
                        _csiBuf.Append(ch);
                    }
                }
                else if (_state == 3)
                {
                    if (_oscEsc)
                    {
                        _oscEsc = false;
                        if (ch == '\\') _state = 0;
                    }
                    else if (ch == '\x07')
                    {
                        _state = 0;
                    }
                    else if (ch == '\x1b')
                    {
                        _oscEsc = true;
                    }
                }
            }
        }

        public string RowText(int rowNum)
        {
            char[] row;
            if (!_grid.TryGetValue(rowNum, out row) || row == null) return "";
            int len = Math.Min(_cols, row.Length);
            return new string(row, 0, len);
        }

        public List<string> AllRows()
        {
            List<string> rows = new List<string>(_rows);
            for (int r = 1; r <= _rows; r++) rows.Add(RowText(r));
            return rows;
        }

        public bool HasText(string needle)
        {
            if (string.IsNullOrEmpty(needle)) return true;
            for (int r = 1; r <= _rows; r++)
            {
                if (RowText(r).IndexOf(needle, StringComparison.Ordinal) >= 0) return true;
            }
            return false;
        }

        public int MaxVisibleRowWidth()
        {
            int maxW = 0;
            for (int r = 1; r <= _rows; r++)
            {
                string trimmed = RowText(r).TrimEnd();
                if (trimmed.Length > maxW) maxW = trimmed.Length;
            }
            return maxW;
        }
    }

    private static int RunChildProbe(string probeOutPath, string targetExe, List<string> targetArgs)
    {
        Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e)
        {
            e.Cancel = true;
        };

        // Console.OpenStandard* returns Stream, with no public SafeFileHandle.
        // Borrow both handles for the probe; the console owns them. Console's
        // managed properties do not expose the raw input and VT mode flags.
        using (SafeFileHandle input = new SafeFileHandle(GetStdHandle(STD_INPUT_HANDLE), false))
        using (SafeFileHandle output = new SafeFileHandle(GetStdHandle(STD_OUTPUT_HANDLE), false))
        {
            if (input.IsInvalid || output.IsInvalid)
            {
                Console.Error.WriteLine("conpty-driver: missing console handles");
                return 1;
            }
            return ProbeConsole(probeOutPath, targetExe, targetArgs, input, output);
        }
    }

    private static int ProbeConsole(string probeOutPath, string targetExe, List<string> targetArgs,
        SafeFileHandle hStdIn, SafeFileHandle hStdOut)
    {
        uint initialInMode = 0;
        uint initialOutMode = 0;
        bool hasInitialIn = GetConsoleMode(hStdIn, out initialInMode);
        bool hasInitialOut = GetConsoleMode(hStdOut, out initialOutMode);

        bool initialCursorVisible;
        bool hasInitialCursor = TryGetCursorVisible(out initialCursorVisible);

        int initialWidth;
        int initialHeight;
        TryGetWindowSize(out initialWidth, out initialHeight);

        StringBuilder argsLine = new StringBuilder();
        for (int i = 0; i < targetArgs.Count; i++)
        {
            if (i > 0) argsLine.Append(' ');
            argsLine.Append(QuoteWindowsArg(targetArgs[i]));
        }

        ProcessStartInfo psi = new ProcessStartInfo();
        psi.FileName = targetExe;
        psi.Arguments = argsLine.ToString();
        psi.UseShellExecute = false;

        bool sawRawMode = false;
        bool sawProcessedInputOff = false;
        bool sawVtInputOn = false;
        bool sawWindowInputOn = false;
        bool sawVtOutputOn = false;
        uint observedRawInMode = 0;
        List<string> observedSizes = new List<string>();
        Dictionary<string, bool> seenSizes = new Dictionary<string, bool>();
        if (initialWidth > 0 && initialHeight > 0)
        {
            string s0 = initialWidth + "x" + initialHeight;
            seenSizes[s0] = true;
            observedSizes.Add(s0);
        }

        Process proc = null;
        string launchError = null;
        try
        {
            proc = Process.Start(psi);
            if (proc == null) launchError = "Process.Start returned null";
        }
        catch (Win32Exception ex)
        {
            launchError = "Process.Start failed (" + ex.NativeErrorCode + "): " + ex.Message;
        }
        catch (InvalidOperationException ex)
        {
            launchError = "Process.Start failed: " + ex.Message;
        }
        catch (IOException ex)
        {
            launchError = "Process.Start failed: " + ex.Message;
        }

        if (proc == null)
        {
            File.WriteAllText(
                probeOutPath,
                "{\"ok\":false,\"error\":" + JsonEscape(launchError ?? "Process.Start failed") + "}",
                new UTF8Encoding(false)
            );
            return 1;
        }

        int exitCode = 1;
        using (proc)
        using (ManualResetEvent stopPoll = new ManualResetEvent(false))
        {
            Thread pollThread = new Thread(delegate()
            {
                while (!stopPoll.WaitOne(10))
                {
                    uint curIn;
                    if (GetConsoleMode(hStdIn, out curIn))
                    {
                        bool lineOff = (curIn & ENABLE_LINE_INPUT) == 0;
                        bool echoOff = (curIn & ENABLE_ECHO_INPUT) == 0;
                        if (lineOff && echoOff)
                        {
                            sawRawMode = true;
                            observedRawInMode = curIn;
                        }
                        if ((curIn & ENABLE_PROCESSED_INPUT) == 0) sawProcessedInputOff = true;
                        if ((curIn & ENABLE_VIRTUAL_TERMINAL_INPUT) != 0) sawVtInputOn = true;
                        if ((curIn & ENABLE_WINDOW_INPUT) != 0) sawWindowInputOn = true;
                    }
                    uint curOut;
                    // This observation is sticky. Still read both final modes after exit.
                    if (!sawVtOutputOn && GetConsoleMode(hStdOut, out curOut) && (curOut & ENABLE_VIRTUAL_TERMINAL_PROCESSING) != 0)
                    {
                        sawVtOutputOn = true;
                    }
                    int w;
                    int h;
                    if (TryGetWindowSize(out w, out h))
                    {
                        string key = w + "x" + h;
                        if (!seenSizes.ContainsKey(key))
                        {
                            seenSizes[key] = true;
                            observedSizes.Add(key);
                        }
                    }
                }
            });
            pollThread.IsBackground = true;
            pollThread.Start();

            try
            {
                proc.WaitForExit();
                exitCode = proc.ExitCode;
            }
            finally
            {
                stopPoll.Set();
                pollThread.Join(1500);
            }
        }

        uint afterInMode = 0;
        uint afterOutMode = 0;
        bool hasAfterIn = GetConsoleMode(hStdIn, out afterInMode);
        bool hasAfterOut = GetConsoleMode(hStdOut, out afterOutMode);

        bool afterCursorVisible;
        bool hasAfterCursor = TryGetCursorVisible(out afterCursorVisible);

        int afterWidth;
        int afterHeight;
        TryGetWindowSize(out afterWidth, out afterHeight);

        StringBuilder json = new StringBuilder();
        json.Append('{');
        json.Append("\"ok\":true,");
        json.Append("\"targetExitCode\":").Append(exitCode).Append(',');
        json.Append("\"hasInitialInputMode\":").Append(hasInitialIn ? "true" : "false").Append(',');
        json.Append("\"hasInitialOutputMode\":").Append(hasInitialOut ? "true" : "false").Append(',');
        json.Append("\"hasAfterInputMode\":").Append(hasAfterIn ? "true" : "false").Append(',');
        json.Append("\"hasAfterOutputMode\":").Append(hasAfterOut ? "true" : "false").Append(',');
        json.Append("\"initialInputMode\":").Append(initialInMode).Append(',');
        json.Append("\"initialOutputMode\":").Append(initialOutMode).Append(',');
        json.Append("\"observedRawInputMode\":").Append(observedRawInMode).Append(',');
        json.Append("\"afterInputMode\":").Append(afterInMode).Append(',');
        json.Append("\"afterOutputMode\":").Append(afterOutMode).Append(',');
        json.Append("\"sawRawMode\":").Append(sawRawMode ? "true" : "false").Append(',');
        json.Append("\"sawProcessedInputOff\":").Append(sawProcessedInputOff ? "true" : "false").Append(',');
        json.Append("\"sawVtInputOn\":").Append(sawVtInputOn ? "true" : "false").Append(',');
        json.Append("\"sawWindowInputOn\":").Append(sawWindowInputOn ? "true" : "false").Append(',');
        json.Append("\"sawVtOutputOn\":").Append(sawVtOutputOn ? "true" : "false").Append(',');
        json.Append("\"initialCursorVisible\":").Append((hasInitialCursor && initialCursorVisible) ? "true" : "false").Append(',');
        json.Append("\"afterCursorVisible\":").Append((hasAfterCursor && afterCursorVisible) ? "true" : "false").Append(',');
        json.Append("\"initialWidth\":").Append(initialWidth).Append(',');
        json.Append("\"initialHeight\":").Append(initialHeight).Append(',');
        json.Append("\"afterWidth\":").Append(afterWidth).Append(',');
        json.Append("\"afterHeight\":").Append(afterHeight).Append(',');
        json.Append("\"observedSizes\":[");
        for (int i = 0; i < observedSizes.Count; i++)
        {
            if (i > 0) json.Append(',');
            json.Append(JsonEscape(observedSizes[i]));
        }
        json.Append("]}");

        File.WriteAllText(probeOutPath, json.ToString(), new UTF8Encoding(false));
        return exitCode;
    }

    private static bool WritePipeAll(Stream input, byte[] data)
    {
        if (data == null || data.Length == 0) return true;
        try
        {
            input.Write(data, 0, data.Length);
            return true;
        }
        catch (IOException)
        {
            return false;
        }
    }

    private delegate bool BoolPredicate();

    private static bool WaitUntil(int timeoutMs, BoolPredicate predicate, IntPtr hProcess)
    {
        Stopwatch sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeoutMs)
        {
            if (predicate()) return true;
            if (WaitForProcessExit(hProcess, 0))
            {
                return predicate();
            }
            Thread.Sleep(25);
        }
        return predicate();
    }

    // STARTUPINFOEX needs a native attribute list only until CreateProcessW
    // returns. Delete the initialized list before freeing its backing storage.
    private static void StartAttachedProcess(SafePseudoConsoleHandle hPC, string launchExe,
        List<string> launchArgs, string cwd, out PROCESS_INFORMATION pi)
    {
        IntPtr attrSize = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
        if (attrSize.ToInt64() <= 0)
        {
            throw new InvalidOperationException("Cannot size process attribute list: " + Marshal.GetLastWin32Error());
        }
        IntPtr attrList = Marshal.AllocHGlobal(attrSize);
        bool attrInitialized = false;
        try
        {
            if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize))
            {
                throw new InvalidOperationException("InitializeProcThreadAttributeList failed: " + Marshal.GetLastWin32Error());
            }
            attrInitialized = true;

            if (!UpdateProcThreadAttribute(
                attrList,
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                hPC,
                new IntPtr(IntPtr.Size),
                IntPtr.Zero,
                IntPtr.Zero
            ))
            {
                throw new InvalidOperationException("UpdateProcThreadAttribute failed: " + Marshal.GetLastWin32Error());
            }

            STARTUPINFOEX siEx = new STARTUPINFOEX();
            siEx.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
            // Set STARTF_USESTDHANDLES with null std handles so Win32 does not duplicate
            // this host driver's redirected stdio pipes into the ConPTY child process
            // (microsoft/terminal#15814); the child binds cleanly to hPC instead.
            siEx.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            siEx.StartupInfo.hStdInput = IntPtr.Zero;
            siEx.StartupInfo.hStdOutput = IntPtr.Zero;
            siEx.StartupInfo.hStdError = IntPtr.Zero;
            siEx.lpAttributeList = attrList;

            StringBuilder cmdLine = new StringBuilder();
            cmdLine.Append(QuoteWindowsArg(launchExe));
            for (int i = 0; i < launchArgs.Count; i++)
            {
                cmdLine.Append(' ');
                cmdLine.Append(QuoteWindowsArg(launchArgs[i]));
            }

            if (!CreateProcessExW(
                launchExe,
                cmdLine,
                IntPtr.Zero,
                IntPtr.Zero,
                false,
                EXTENDED_STARTUPINFO_PRESENT,
                IntPtr.Zero,
                cwd,
                ref siEx,
                out pi
            ))
            {
                throw new InvalidOperationException("CreateProcessExW failed: " + Marshal.GetLastWin32Error());
            }
        }
        finally
        {
            if (attrInitialized) DeleteProcThreadAttributeList(attrList);
            Marshal.FreeHGlobal(attrList);
        }
    }

    private static int RunHostPlan(string planPath)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        string targetExe = null;
        List<string> targetArgs = new List<string>();
        string cwd = Directory.GetCurrentDirectory();
        int initialCols = 100;
        int initialRows = 30;
        int stepTimeoutMs = 30000;
        bool useProbe = true;
        string probeOutPath = null;
        List<string> steps = new List<string>();

        string[] lines = File.ReadAllLines(planPath, Encoding.UTF8);
        for (int i = 0; i < lines.Length; i++)
        {
            string line = lines[i];
            if (string.IsNullOrEmpty(line)) continue;
            int eq = line.IndexOf('=');
            if (eq <= 0) continue;
            string key = line.Substring(0, eq);
            string val = line.Substring(eq + 1);
            if (key == "TARGET_EXE") targetExe = val;
            else if (key == "TARGET_ARG") targetArgs.Add(val);
            else if (key == "CWD") cwd = val;
            else if (key == "INITIAL_COLS") int.TryParse(val, out initialCols);
            else if (key == "INITIAL_ROWS") int.TryParse(val, out initialRows);
            else if (key == "STEP_TIMEOUT_MS") int.TryParse(val, out stepTimeoutMs);
            else if (key == "USE_PROBE") useProbe = (val == "1" || val == "true");
            else if (key == "PROBE_OUT") probeOutPath = val;
            else if (key == "STEP") steps.Add(val);
        }

        if (string.IsNullOrEmpty(targetExe))
        {
            Console.Error.WriteLine("conpty-driver: missing TARGET_EXE in plan");
            return 2;
        }

        string launchExe = targetExe;
        List<string> launchArgs = new List<string>(targetArgs);
        if (useProbe)
        {
            if (string.IsNullOrEmpty(probeOutPath))
            {
                Console.Error.WriteLine("conpty-driver: USE_PROBE=1 requires PROBE_OUT");
                return 2;
            }
            launchExe = Assembly.GetExecutingAssembly().Location;
            launchArgs = new List<string>();
            launchArgs.Add("--child-probe");
            launchArgs.Add(probeOutPath);
            launchArgs.Add("--");
            launchArgs.Add(targetExe);
            launchArgs.AddRange(targetArgs);
        }

        COORD initSize = ConsoleSize(initialCols, initialRows);
        bool readerStop = false;
        VtScreen screen = new VtScreen(initialCols, initialRows);
        List<string> stepResultsJson = new List<string>();
        bool timedOut;
        bool renderedInitial = false;
        uint exitCode;
        Thread readerThread = null;
        byte[] outBytes;
        List<string> rowsSnapshot;
        int finalColsOut;
        int finalRowsOut;

        using (MemoryStream rawOut = new MemoryStream())
        using (AnonymousPipeServerStream input = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.None))
        using (AnonymousPipeServerStream output = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.None))
        {
            try
            {
                // ConPTY duplicates the client ends. Release our copies even on startup failure
                // so the output reader gets EOF when the pseudoconsole closes.
                int hr;
                SafePseudoConsoleHandle hPC;
                using (SafePipeHandle readEnd = input.ClientSafePipeHandle)
                using (SafePipeHandle writeEnd = output.ClientSafePipeHandle)
                {
                    hr = CreatePseudoConsole(initSize, readEnd, writeEnd, 0, out hPC);
                }
                using (hPC)
                {
                    if (hr != 0 || hPC == null || hPC.IsInvalid)
                    {
                        throw new InvalidOperationException("CreatePseudoConsole failed with HRESULT 0x" + hr.ToString("X8"));
                    }

                    PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
                    try
                    {
                        StartAttachedProcess(hPC, launchExe, launchArgs, cwd, out pi);

                        readerThread = new Thread(delegate()
                        {
                            byte[] chunk = new byte[4096];
                            try
                            {
                                while (true)
                                {
                                    int readCount = output.Read(chunk, 0, chunk.Length);
                                    if (readCount <= 0) break;
                                    lock (screen)
                                    {
                                        if (readerStop) break;
                                        rawOut.Write(chunk, 0, readCount);
                                        screen.Feed(chunk, readCount);
                                    }
                                }
                            }
                            catch (ObjectDisposedException)
                            {
                                // Host teardown closed the stream after the bounded reader join.
                            }
                            catch (IOException)
                            {
                                // ConPTY closed the output pipe (EOF / broken pipe).
                            }
                        });
                        readerThread.IsBackground = true;
                        readerThread.Start();

                        for (int idx = 0; idx < steps.Count; idx++)
                        {
                            string[] parts = steps[idx].Split('|');
                            string stype = parts[0];

                            if (WaitForProcessExit(pi.hProcess, 0) && stype != "exit_wait")
                            {
                                stepResultsJson.Add("{\"index\":" + idx + ",\"type\":" + JsonEscape(stype) + ",\"ok\":false,\"error\":\"process exited early\"}");
                                break;
                            }

                            if (stype == "wait_initial")
                            {
                                bool ok = WaitUntil(stepTimeoutMs, delegate()
                                {
                                    lock (screen)
                                    {
                                        return screen.HasText("Installed") || screen.HasText("Harness Manager");
                                    }
                                }, pi.hProcess);
                                renderedInitial = ok;
                                if (ok) Thread.Sleep(300);
                                stepResultsJson.Add("{\"index\":" + idx + ",\"type\":\"wait_initial\",\"ok\":" + (ok ? "true" : "false") + "}");
                            }
                            else if (stype == "resize")
                            {
                                if (parts.Length < 3) throw new FormatException("Malformed resize step: " + steps[idx]);
                                int cols = int.Parse(parts[1]);
                                int rows = int.Parse(parts[2]);
                                int minLen = parts.Length > 3 ? int.Parse(parts[3]) : Math.Max(40, cols - 10);
                                ResizeConsole(hPC, screen, cols, rows);
                                bool ok = WaitUntil(stepTimeoutMs, delegate()
                                {
                                    lock (screen)
                                    {
                                        return !screen.HasText("Too small") && screen.MaxVisibleRowWidth() >= minLen;
                                    }
                                }, pi.hProcess);
                                int maxW;
                                lock (screen) { maxW = screen.MaxVisibleRowWidth(); }
                                stepResultsJson.Add(
                                    "{\"index\":" + idx +
                                    ",\"type\":\"resize\",\"ok\":" + (ok ? "true" : "false") +
                                    ",\"cols\":" + cols + ",\"rows\":" + rows +
                                    ",\"maxVisibleWidth\":" + maxW + "}"
                                );
                            }
                            else if (stype == "resize_storm")
                            {
                                if (parts.Length < 5) throw new FormatException("Malformed resize_storm step: " + steps[idx]);
                                string[] pairs = parts[1].Split(new char[] { ',' }, StringSplitOptions.RemoveEmptyEntries);
                                int delayMs = int.Parse(parts[2]);
                                int finalCols = int.Parse(parts[3]);
                                int finalRows = int.Parse(parts[4]);
                                int minLen = parts.Length > 5 ? int.Parse(parts[5]) : Math.Max(40, finalCols - 10);
                                bool sawTooSmall = false;
                                int applied = 0;
                                for (int p = 0; p < pairs.Length; p++)
                                {
                                    string[] dims = pairs[p].Split('x');
                                    if (dims.Length != 2) throw new FormatException("Invalid resize pair: " + pairs[p]);
                                    int c = int.Parse(dims[0]);
                                    int r = int.Parse(dims[1]);
                                    ResizeConsole(hPC, screen, c, r);
                                    applied++;
                                    Thread.Sleep(Math.Max(10, delayMs));
                                    lock (screen)
                                    {
                                        if (screen.HasText("Too small")) sawTooSmall = true;
                                    }
                                    if (WaitForProcessExit(pi.hProcess, 0)) break;
                                }
                                ResizeConsole(hPC, screen, finalCols, finalRows);
                                bool ok = applied == pairs.Length && WaitUntil(stepTimeoutMs, delegate()
                                {
                                    lock (screen)
                                    {
                                        return !screen.HasText("Too small") && screen.MaxVisibleRowWidth() >= minLen;
                                    }
                                }, pi.hProcess);
                                int maxW;
                                bool stuckTooSmall;
                                lock (screen)
                                {
                                    maxW = screen.MaxVisibleRowWidth();
                                    stuckTooSmall = screen.HasText("Too small");
                                }
                                stepResultsJson.Add(
                                    "{\"index\":" + idx +
                                    ",\"type\":\"resize_storm\",\"ok\":" + (ok ? "true" : "false") +
                                    ",\"appliedCount\":" + applied +
                                    ",\"sawTooSmall\":" + (sawTooSmall ? "true" : "false") +
                                    ",\"stuckTooSmall\":" + (stuckTooSmall ? "true" : "false") +
                                    ",\"finalCols\":" + finalCols + ",\"finalRows\":" + finalRows +
                                    ",\"maxVisibleWidth\":" + maxW + "}"
                                );
                            }
                            else if (stype == "write_b64")
                            {
                                if (parts.Length < 2) throw new FormatException("Malformed write_b64 step: " + steps[idx]);
                                byte[] payload = Convert.FromBase64String(parts[1]);
                                bool ok = WritePipeAll(input, payload);
                                int settleMs = parts.Length > 2 ? int.Parse(parts[2]) : 80;
                                if (settleMs > 0) Thread.Sleep(settleMs);
                                stepResultsJson.Add("{\"index\":" + idx + ",\"type\":\"write_b64\",\"ok\":" + (ok ? "true" : "false") + "}");
                            }
                            else if (stype == "hover_chip")
                            {
                                int col = 0;
                                lock (screen)
                                {
                                    string header = screen.RowText(1);
                                    for (int j = 1; j < parts.Length; j++)
                                    {
                                        string label = Encoding.UTF8.GetString(Convert.FromBase64String(parts[j]));
                                        int pos = header.IndexOf(label, StringComparison.Ordinal);
                                        if (pos < 0) continue;
                                        col = pos + label.Length / 2 + 1;
                                        break;
                                    }
                                }
                                bool ok = col > 0 && WritePipeAll(input, Encoding.ASCII.GetBytes("\x1b[<35;" + col + ";1M"));
                                stepResultsJson.Add("{\"index\":" + idx + ",\"type\":\"hover_chip\",\"ok\":" + (ok ? "true" : "false") + "}");
                            }
                            else if (stype == "wait_discover")
                            {
                                string needle = Encoding.UTF8.GetString(Convert.FromBase64String(parts[1]));
                                string missing = "frame";
                                bool ok = WaitUntil(stepTimeoutMs, delegate()
                                {
                                    lock (screen)
                                    {
                                        string title = screen.RowText(3);
                                        if (!title.Contains("Discover")) missing = "Discover title";
                                        else if (!title.Contains(" 1/")) missing = "selection count";
                                        else if (!screen.RowText(7).Contains("| > ")) missing = "first row marker";
                                        else if (!screen.RowText(screen.Rows).Contains(needle)) missing = "footer";
                                        else return true;
                                        return false;
                                    }
                                }, pi.hProcess);
                                stepResultsJson.Add("{\"index\":" + idx + ",\"type\":\"wait_discover\",\"ok\":" +
                                    (ok ? "true" : "false") + ",\"contains\":" + JsonEscape(needle) +
                                    (ok ? "" : ",\"missing\":" + JsonEscape(missing)) + "}");
                            }
                            else if (stype == "wait_screen")
                            {
                                if (parts.Length < 2) throw new FormatException("Malformed wait_screen step: " + steps[idx]);
                                string needle = parts[1];
                                bool ok = WaitUntil(stepTimeoutMs, delegate()
                                {
                                    lock (screen) { return screen.HasText(needle); }
                                }, pi.hProcess);
                                stepResultsJson.Add(
                                    "{\"index\":" + idx + ",\"type\":\"wait_screen\",\"ok\":" + (ok ? "true" : "false") +
                                    ",\"contains\":" + JsonEscape(needle) + "}"
                                );
                            }
                            else if (stype == "wait_screen_absent")
                            {
                                if (parts.Length < 2) throw new FormatException("Malformed wait_screen_absent step: " + steps[idx]);
                                string needle = parts[1];
                                bool ok = WaitUntil(stepTimeoutMs, delegate()
                                {
                                    lock (screen) { return !screen.HasText(needle); }
                                }, pi.hProcess);
                                stepResultsJson.Add(
                                    "{\"index\":" + idx + ",\"type\":\"wait_screen_absent\",\"ok\":" + (ok ? "true" : "false") +
                                    ",\"absent\":" + JsonEscape(needle) + "}"
                                );
                            }
                            else if (stype == "assert_alive")
                            {
                                int waitMs = parts.Length > 1 ? int.Parse(parts[1]) : 150;
                                Thread.Sleep(Math.Max(0, waitMs));
                                bool ok = !WaitForProcessExit(pi.hProcess, 0);
                                stepResultsJson.Add("{\"index\":" + idx + ",\"type\":\"assert_alive\",\"ok\":" + (ok ? "true" : "false") + "}");
                            }
                            else if (stype == "exit_wait")
                            {
                                stepResultsJson.Add("{\"index\":" + idx + ",\"type\":\"exit_wait\",\"ok\":true}");
                            }
                            else
                            {
                                stepResultsJson.Add("{\"index\":" + idx + ",\"type\":" + JsonEscape(stype) + ",\"ok\":false,\"error\":\"unknown step\"}");
                            }
                        }

                        exitCode = WaitForChildExit(pi, stepTimeoutMs, out timedOut);
                    }
                    finally
                    {
                        if (pi.hProcess != IntPtr.Zero)
                        {
                            if (!WaitForProcessExit(pi.hProcess, 0))
                            {
                                SafeTerminateProcess(pi.dwProcessId);
                            }
                            SafeCloseHandle(ref pi.hProcess);
                        }
                        SafeCloseHandle(ref pi.hThread);
                    }
                }
                // Closing ConPTY delivers EOF. Keep the reader draining until then.
                readerThread.Join(2500);
            }
            finally
            {
                if (readerThread != null && readerThread.IsAlive) readerThread.Join(1000);
                lock (screen)
                {
                    readerStop = true;
                }
            }

            lock (screen)
            {
                outBytes = rawOut.ToArray();
                rowsSnapshot = screen.AllRows();
                finalColsOut = screen.Cols;
                finalRowsOut = screen.Rows;
            }
        }

        string probeJson = "null";
        if (useProbe && !string.IsNullOrEmpty(probeOutPath) && File.Exists(probeOutPath))
        {
            string rawProbe = File.ReadAllText(probeOutPath, Encoding.UTF8).Trim();
            if (!string.IsNullOrEmpty(rawProbe)) probeJson = rawProbe;
        }

        StringBuilder res = new StringBuilder();
        res.Append('{');
        res.Append("\"exitCode\":").Append(unchecked((int)exitCode)).Append(',');
        res.Append("\"timedOut\":").Append(timedOut ? "true" : "false").Append(',');
        res.Append("\"renderedInitial\":").Append(renderedInitial ? "true" : "false").Append(',');
        res.Append("\"finalCols\":").Append(finalColsOut).Append(',');
        res.Append("\"finalRows\":").Append(finalRowsOut).Append(',');
        res.Append("\"probe\":").Append(probeJson).Append(',');
        res.Append("\"stepResults\":[");
        for (int i = 0; i < stepResultsJson.Count; i++)
        {
            if (i > 0) res.Append(',');
            res.Append(stepResultsJson[i]);
        }
        res.Append("],\"screenRows\":[");
        for (int i = 0; i < rowsSnapshot.Count; i++)
        {
            if (i > 0) res.Append(',');
            res.Append(JsonEscape(rowsSnapshot[i]));
        }
        res.Append("],\"outputB64\":").Append(JsonEscape(Convert.ToBase64String(outBytes)));
        res.Append('}');

        Console.Out.WriteLine(res.ToString());
        return 0;
    }

    private static int ReportHostError(Exception ex)
    {
        Console.Error.WriteLine("conpty-driver error: " + ex.Message);
        return 1;
    }

    public static int Main(string[] args)
    {
        // Replay captured VT chunks without conhost normalizing the test input.
        if (args.Length >= 2 && args[0] == "--replay-vt")
        {
            VtScreen screen = new VtScreen(120, 30);
            for (int i = 1; i < args.Length; i++)
            {
                byte[] chunk = Convert.FromBase64String(args[i]);
                screen.Feed(chunk, chunk.Length);
            }
            foreach (string row in screen.AllRows()) Console.WriteLine(row.TrimEnd());
            return 0;
        }
        if (args.Length >= 4 && args[0] == "--child-probe" && args[2] == "--")
        {
            string probeOutPath = args[1];
            string targetExe = args[3];
            List<string> targetArgs = new List<string>();
            for (int i = 4; i < args.Length; i++) targetArgs.Add(args[i]);
            return RunChildProbe(probeOutPath, targetExe, targetArgs);
        }
        if (args.Length == 2 && args[0] == "--plan")
        {
            try
            {
                return RunHostPlan(args[1]);
            }
            catch (InvalidOperationException ex)
            {
                return ReportHostError(ex);
            }
            catch (IOException ex)
            {
                return ReportHostError(ex);
            }
            catch (UnauthorizedAccessException ex)
            {
                return ReportHostError(ex);
            }
            catch (ArgumentException ex)
            {
                return ReportHostError(ex);
            }
            catch (FormatException ex)
            {
                return ReportHostError(ex);
            }
            catch (OverflowException ex)
            {
                return ReportHostError(ex);
            }
            catch (EntryPointNotFoundException ex)
            {
                return ReportHostError(ex);
            }
        }
        Console.Error.WriteLine("Usage: conpty-driver.exe --plan <plan.txt> | --replay-vt <base64>... | --child-probe <probe.json> -- <exe> [args...]");
        return 2;
    }
}
