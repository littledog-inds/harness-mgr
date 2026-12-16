using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

// Native Win32 ConPTY terminal-emulator test driver for harness-mgr (#651).
// Compiles cleanly with only mscorlib.dll and System.dll (Roslyn csc.dll or .NET Framework 4.x csc.exe).
internal static class HmConPtyDriver
{
    private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
    private const int STARTF_USESTDHANDLES = 0x00000100;
    private const uint INFINITE = 0xFFFFFFFF;
    private const uint WAIT_OBJECT_0 = 0x00000000;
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

    [StructLayout(LayoutKind.Sequential)]
    private struct SMALL_RECT
    {
        public short Left;
        public short Top;
        public short Right;
        public short Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CONSOLE_SCREEN_BUFFER_INFO
    {
        public COORD dwSize;
        public COORD dwCursorPosition;
        public ushort wAttributes;
        public SMALL_RECT srWindow;
        public COORD dwMaximumWindowSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SECURITY_ATTRIBUTES
    {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        [MarshalAs(UnmanagedType.Bool)]
        public bool bInheritHandle;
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

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreatePipe(
        out IntPtr hReadPipe,
        out IntPtr hWritePipe,
        ref SECURITY_ATTRIBUTES lpPipeAttributes,
        uint nSize
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern int CreatePseudoConsole(
        COORD size,
        IntPtr hInput,
        IntPtr hOutput,
        uint dwFlags,
        out IntPtr phPC
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern int ResizePseudoConsole(IntPtr hPC, COORD size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern void ClosePseudoConsole(IntPtr hPC);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool InitializeProcThreadAttributeList(
        IntPtr lpAttributeList,
        int dwAttributeCount,
        int dwFlags,
        ref IntPtr lpSize
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UpdateProcThreadAttribute(
        IntPtr lpAttributeList,
        uint dwFlags,
        IntPtr Attribute,
        IntPtr lpValue,
        IntPtr cbSize,
        IntPtr lpPreviousValue,
        IntPtr lpReturnSize
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateProcessW(
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation
    );

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateProcessW")]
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

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ReadFile(
        IntPtr hFile,
        byte[] lpBuffer,
        uint nNumberOfBytesToRead,
        out uint lpNumberOfBytesRead,
        IntPtr lpOverlapped
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool WriteFile(
        IntPtr hFile,
        byte[] lpBuffer,
        uint nNumberOfBytesToWrite,
        out uint lpNumberOfBytesWritten,
        IntPtr lpOverlapped
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetConsoleMode(IntPtr hConsoleHandle, out uint lpMode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetConsoleScreenBufferInfo(
        IntPtr hConsoleOutput,
        out CONSOLE_SCREEN_BUFFER_INFO lpConsoleScreenBufferInfo
    );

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
            if (finalCh == 'H' || finalCh == 'f')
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
                _curCol = Math.Min(_cols, _curCol + n);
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
                _curRow = Math.Min(_rows, _curRow + n);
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
                    else if (ch == '\r') _curCol = 1;
                    else if (ch == '\n')
                    {
                        _curRow = Math.Min(_rows, _curRow + 1);
                        _curCol = 1;
                    }
                    else if (ch == '\b') _curCol = Math.Max(1, _curCol - 1);
                    else if (ch >= ' ' && ch != '\x7f')
                    {
                        if (_curRow >= 1 && _curRow <= _rows && _curCol >= 1 && _curCol <= _cols)
                        {
                            char[] row = EnsureRow(_curRow);
                            row[_curCol - 1] = ch;
                        }
                        _curCol = Math.Min(_cols + 1, _curCol + 1);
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

        IntPtr hStdIn = GetStdHandle(STD_INPUT_HANDLE);
        IntPtr hStdOut = GetStdHandle(STD_OUTPUT_HANDLE);

        uint initialInMode = 0;
        uint initialOutMode = 0;
        bool hasInitialIn = GetConsoleMode(hStdIn, out initialInMode);
        bool hasInitialOut = GetConsoleMode(hStdOut, out initialOutMode);

        bool initialCursorVisible;
        bool hasInitialCursor = TryGetCursorVisible(out initialCursorVisible);

        CONSOLE_SCREEN_BUFFER_INFO initialSb = new CONSOLE_SCREEN_BUFFER_INFO();
        bool hasInitialSb = GetConsoleScreenBufferInfo(hStdOut, out initialSb);
        int initialWidth = hasInitialSb ? (initialSb.srWindow.Right - initialSb.srWindow.Left + 1) : 0;
        int initialHeight = hasInitialSb ? (initialSb.srWindow.Bottom - initialSb.srWindow.Top + 1) : 0;

        StringBuilder cmdLine = new StringBuilder();
        cmdLine.Append(QuoteWindowsArg(targetExe));
        for (int i = 0; i < targetArgs.Count; i++)
        {
            cmdLine.Append(' ');
            cmdLine.Append(QuoteWindowsArg(targetArgs[i]));
        }

        STARTUPINFO si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

        if (!CreateProcessW(
            targetExe,
            cmdLine,
            IntPtr.Zero,
            IntPtr.Zero,
            true,
            0,
            IntPtr.Zero,
            null,
            ref si,
            out pi
        ))
        {
            int err = Marshal.GetLastWin32Error();
            File.WriteAllText(
                probeOutPath,
                "{\"ok\":false,\"error\":" + JsonEscape("CreateProcessW failed: " + err) + "}",
                new UTF8Encoding(false)
            );
            return 1;
        }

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

        uint exitCode = 1;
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
                    if (GetConsoleMode(hStdOut, out curOut) && (curOut & ENABLE_VIRTUAL_TERMINAL_PROCESSING) != 0)
                    {
                        sawVtOutputOn = true;
                    }
                    CONSOLE_SCREEN_BUFFER_INFO sb;
                    if (GetConsoleScreenBufferInfo(hStdOut, out sb))
                    {
                        int w = sb.srWindow.Right - sb.srWindow.Left + 1;
                        int h = sb.srWindow.Bottom - sb.srWindow.Top + 1;
                        if (w > 0 && h > 0)
                        {
                            string key = w + "x" + h;
                            if (!seenSizes.ContainsKey(key))
                            {
                                seenSizes[key] = true;
                                observedSizes.Add(key);
                            }
                        }
                    }
                }
            });
            pollThread.IsBackground = true;
            pollThread.Start();

            try
            {
                WaitForSingleObject(pi.hProcess, INFINITE);
                GetExitCodeProcess(pi.hProcess, out exitCode);
            }
            finally
            {
                stopPoll.Set();
                pollThread.Join(1500);
                if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
                if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            }
        }

        uint afterInMode = 0;
        uint afterOutMode = 0;
        bool hasAfterIn = GetConsoleMode(hStdIn, out afterInMode);
        bool hasAfterOut = GetConsoleMode(hStdOut, out afterOutMode);

        bool afterCursorVisible;
        bool hasAfterCursor = TryGetCursorVisible(out afterCursorVisible);

        CONSOLE_SCREEN_BUFFER_INFO afterSb = new CONSOLE_SCREEN_BUFFER_INFO();
        bool hasAfterSb = GetConsoleScreenBufferInfo(hStdOut, out afterSb);
        int afterWidth = hasAfterSb ? (afterSb.srWindow.Right - afterSb.srWindow.Left + 1) : 0;
        int afterHeight = hasAfterSb ? (afterSb.srWindow.Bottom - afterSb.srWindow.Top + 1) : 0;

        StringBuilder json = new StringBuilder();
        json.Append('{');
        json.Append("\"ok\":true,");
        json.Append("\"targetExitCode\":").Append(unchecked((int)exitCode)).Append(',');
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
        return unchecked((int)exitCode);
    }

    private static bool WritePipeAll(IntPtr hWrite, byte[] data)
    {
        if (data == null || data.Length == 0) return true;
        int offset = 0;
        while (offset < data.Length)
        {
            byte[] slice;
            if (offset == 0)
            {
                slice = data;
            }
            else
            {
                slice = new byte[data.Length - offset];
                Array.Copy(data, offset, slice, 0, slice.Length);
            }
            uint written = 0;
            if (!WriteFile(hWrite, slice, (uint)slice.Length, out written, IntPtr.Zero) || written == 0)
            {
                return false;
            }
            offset += (int)written;
        }
        return true;
    }

    private delegate bool BoolPredicate();

    private static bool WaitUntil(int timeoutMs, BoolPredicate predicate, IntPtr hProcess)
    {
        Stopwatch sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeoutMs)
        {
            if (predicate()) return true;
            if (WaitForSingleObject(hProcess, 0) == WAIT_OBJECT_0)
            {
                return predicate();
            }
            Thread.Sleep(25);
        }
        return predicate();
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

        SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
        sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
        sa.bInheritHandle = false;

        IntPtr hInRead = IntPtr.Zero;
        IntPtr hInWrite = IntPtr.Zero;
        IntPtr hOutRead = IntPtr.Zero;
        IntPtr hOutWrite = IntPtr.Zero;
        IntPtr hPC = IntPtr.Zero;
        IntPtr attrList = IntPtr.Zero;
        bool attrInitialized = false;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

        object sync = new object();
        bool readerStop = false;
        VtScreen screen = new VtScreen(initialCols, initialRows);
        List<string> stepResultsJson = new List<string>();
        bool timedOut = false;
        bool renderedInitial = false;
        uint exitCode = 1;
        Thread readerThread = null;
        byte[] outBytes;
        List<string> rowsSnapshot;
        int finalColsOut;
        int finalRowsOut;

        using (MemoryStream rawOut = new MemoryStream())
        {
            try
            {
                if (!CreatePipe(out hInRead, out hInWrite, ref sa, 0) ||
                    !CreatePipe(out hOutRead, out hOutWrite, ref sa, 0))
                {
                    throw new InvalidOperationException("CreatePipe failed: " + Marshal.GetLastWin32Error());
                }

                COORD initSize = new COORD();
                initSize.X = (short)initialCols;
                initSize.Y = (short)initialRows;
                int hr = CreatePseudoConsole(initSize, hInRead, hOutWrite, 0, out hPC);
                if (hr != 0)
                {
                    throw new InvalidOperationException("CreatePseudoConsole failed with HRESULT 0x" + hr.ToString("X8"));
                }

                // Close ConPTY-side pipe ends in host so EOF propagates on ClosePseudoConsole.
                CloseHandle(hInRead);
                hInRead = IntPtr.Zero;
                CloseHandle(hOutWrite);
                hOutWrite = IntPtr.Zero;

                IntPtr attrSize = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
                attrList = Marshal.AllocHGlobal(attrSize);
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

                IntPtr readerHandle = hOutRead;
                readerThread = new Thread(delegate()
                {
                    byte[] chunk = new byte[4096];
                    while (true)
                    {
                        uint readCount = 0;
                        if (!ReadFile(readerHandle, chunk, (uint)chunk.Length, out readCount, IntPtr.Zero) || readCount == 0)
                        {
                            break;
                        }
                        lock (sync)
                        {
                            if (!readerStop)
                            {
                                rawOut.Write(chunk, 0, (int)readCount);
                                screen.Feed(chunk, (int)readCount);
                            }
                        }
                    }
                });
                readerThread.IsBackground = true;
                readerThread.Start();

                for (int idx = 0; idx < steps.Count; idx++)
                {
                    string[] parts = steps[idx].Split('|');
                    string stype = parts[0];

                    if (WaitForSingleObject(pi.hProcess, 0) == WAIT_OBJECT_0 && stype != "exit_wait")
                    {
                        stepResultsJson.Add("{\"index\":" + idx + ",\"type\":" + JsonEscape(stype) + ",\"ok\":false,\"error\":\"process exited early\"}");
                        break;
                    }

                    if (stype == "wait_initial")
                    {
                        bool ok = WaitUntil(stepTimeoutMs, delegate()
                        {
                            lock (sync)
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
                        COORD next = new COORD();
                        next.X = (short)cols;
                        next.Y = (short)rows;
                        int rHr = ResizePseudoConsole(hPC, next);
                        lock (sync)
                        {
                            screen.Resize(cols, rows);
                        }
                        bool ok = (rHr == 0) && WaitUntil(stepTimeoutMs, delegate()
                        {
                            lock (sync)
                            {
                                return !screen.HasText("Too small") && screen.MaxVisibleRowWidth() >= minLen;
                            }
                        }, pi.hProcess);
                        int maxW;
                        lock (sync) { maxW = screen.MaxVisibleRowWidth(); }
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
                            if (dims.Length != 2) continue;
                            int c = int.Parse(dims[0]);
                            int r = int.Parse(dims[1]);
                            COORD sz = new COORD();
                            sz.X = (short)c;
                            sz.Y = (short)r;
                            ResizePseudoConsole(hPC, sz);
                            lock (sync) { screen.Resize(c, r); }
                            applied++;
                            Thread.Sleep(Math.Max(10, delayMs));
                            lock (sync)
                            {
                                if (screen.HasText("Too small")) sawTooSmall = true;
                            }
                            if (WaitForSingleObject(pi.hProcess, 0) == WAIT_OBJECT_0) break;
                        }
                        COORD fin = new COORD();
                        fin.X = (short)finalCols;
                        fin.Y = (short)finalRows;
                        int fHr = ResizePseudoConsole(hPC, fin);
                        lock (sync) { screen.Resize(finalCols, finalRows); }
                        bool ok = (fHr == 0) && WaitUntil(stepTimeoutMs, delegate()
                        {
                            lock (sync)
                            {
                                return !screen.HasText("Too small") && screen.MaxVisibleRowWidth() >= minLen;
                            }
                        }, pi.hProcess);
                        int maxW;
                        bool stuckTooSmall;
                        lock (sync)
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
                        bool ok = WritePipeAll(hInWrite, payload);
                        int settleMs = parts.Length > 2 ? int.Parse(parts[2]) : 80;
                        if (settleMs > 0) Thread.Sleep(settleMs);
                        stepResultsJson.Add("{\"index\":" + idx + ",\"type\":\"write_b64\",\"ok\":" + (ok ? "true" : "false") + "}");
                    }
                    else if (stype == "wait_screen")
                    {
                        if (parts.Length < 2) throw new FormatException("Malformed wait_screen step: " + steps[idx]);
                        string needle = parts[1];
                        bool ok = WaitUntil(stepTimeoutMs, delegate()
                        {
                            lock (sync) { return screen.HasText(needle); }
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
                            lock (sync) { return !screen.HasText(needle); }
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
                        bool ok = WaitForSingleObject(pi.hProcess, 0) != WAIT_OBJECT_0;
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

                uint waitRes = WaitForSingleObject(pi.hProcess, (uint)stepTimeoutMs);
                if (waitRes != WAIT_OBJECT_0)
                {
                    timedOut = true;
                    TerminateProcess(pi.hProcess, 1);
                    WaitForSingleObject(pi.hProcess, 3000);
                }
                GetExitCodeProcess(pi.hProcess, out exitCode);

                if (hPC != IntPtr.Zero)
                {
                    ClosePseudoConsole(hPC);
                    hPC = IntPtr.Zero;
                }
                if (readerThread != null)
                {
                    readerThread.Join(2500);
                }
            }
            finally
            {
                if (pi.hProcess != IntPtr.Zero)
                {
                    if (WaitForSingleObject(pi.hProcess, 0) != WAIT_OBJECT_0)
                    {
                        TerminateProcess(pi.hProcess, 1);
                    }
                    CloseHandle(pi.hProcess);
                }
                if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
                if (hPC != IntPtr.Zero) ClosePseudoConsole(hPC);
                if (readerThread != null && readerThread.IsAlive) readerThread.Join(1000);
                lock (sync)
                {
                    readerStop = true;
                }
                if (attrInitialized) DeleteProcThreadAttributeList(attrList);
                if (attrList != IntPtr.Zero) Marshal.FreeHGlobal(attrList);
                if (hInRead != IntPtr.Zero) CloseHandle(hInRead);
                if (hInWrite != IntPtr.Zero) CloseHandle(hInWrite);
                if (hOutRead != IntPtr.Zero) CloseHandle(hOutRead);
                if (hOutWrite != IntPtr.Zero) CloseHandle(hOutWrite);
            }

            lock (sync)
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
        Console.Error.WriteLine("Usage: conpty-driver.exe --plan <plan.txt> | --child-probe <probe.json> -- <exe> [args...]");
        return 2;
    }
}
