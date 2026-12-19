using System;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

internal static class HmLauncher
{
    private const uint FILE_READ_ATTRIBUTES = 0x00000080;
    private const uint FILE_SHARE_ALL = 0x00000001 | 0x00000002 | 0x00000004;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;

    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x00000800;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint INFINITE = 0xFFFFFFFF;

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public uint cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public uint dwX;
        public uint dwY;
        public uint dwXSize;
        public uint dwYSize;
        public uint dwXCountChars;
        public uint dwYCountChars;
        public uint dwFillAttribute;
        public uint dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile
    );

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(
        SafeFileHandle hFile,
        StringBuilder lpszFilePath,
        uint cchFilePath,
        uint dwFlags
    );

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob,
        int JobObjectInfoClass,
        ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo,
        uint cbJobObjectInfoLength
    );

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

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

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr hObject);

    private static bool SetJobLimitFlags(IntPtr job, uint limitFlags)
    {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = limitFlags;
        uint size = (uint)Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        return SetInformationJobObject(job, JobObjectExtendedLimitInformation, ref info, size);
    }

    private static IntPtr CreateKillOnCloseJob()
    {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return IntPtr.Zero;

        if (!SetJobLimitFlags(job, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK))
        {
            CloseHandle(job);
            return IntPtr.Zero;
        }
        return job;
    }

    private static string ResolveFinalPath(string path)
    {
        if (string.IsNullOrEmpty(path)) return path;
        // WinGet may link hm.exe into a different directory. Path.GetFullPath
        // cannot follow that link to the install directory on .NET Framework.
        using (SafeFileHandle handle = CreateFileW(
            path,
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_ALL,
            IntPtr.Zero,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            IntPtr.Zero
        ))
        {
            if (handle == null || handle.IsInvalid) return path;
            StringBuilder sb = new StringBuilder(1024);
            uint len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0);
            if (len == 0) return path;
            if (len >= sb.Capacity)
            {
                sb = new StringBuilder((int)len + 2);
                len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, 0);
                // A rename can grow the final path again between calls.
                if (len == 0 || len >= sb.Capacity) return path;
            }
            string raw = sb.ToString();
            if (raw.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
            {
                return @"\\" + raw.Substring(8);
            }
            if (raw.StartsWith(@"\\?\", StringComparison.Ordinal))
            {
                return raw.Substring(4);
            }
            return raw;
        }
    }

    private static bool IsAbsoluteWindowsDir(string dir)
    {
        if (string.IsNullOrEmpty(dir)) return false;
        if (dir.Length >= 3 && char.IsLetter(dir[0]) && dir[1] == ':' && (dir[2] == '\\' || dir[2] == '/'))
        {
            return true;
        }
        if (dir.StartsWith(@"\\", StringComparison.Ordinal) && dir.Length > 2)
        {
            return true;
        }
        return false;
    }

    // .NET Framework lacks Path.Join. Append only fixed relative literals to this prefix.
    private static string DirectoryPrefix(string dir)
    {
        char last = dir[dir.Length - 1];
        return last == '\\' || last == '/' ? dir : dir + Path.DirectorySeparatorChar;
    }

    private static string FindNodeOnPath()
    {
        string pathEnv = Environment.GetEnvironmentVariable("PATH");
        if (string.IsNullOrEmpty(pathEnv)) return null;

        char[] invalid = Path.GetInvalidPathChars();
        string[] segments = pathEnv.Split(';');
        for (int i = 0; i < segments.Length; i++)
        {
            string dir = segments[i].Trim().Trim('"');
            if (!IsAbsoluteWindowsDir(dir) || dir.IndexOfAny(invalid) >= 0) continue;
            string candidate = DirectoryPrefix(dir) + "node.exe";
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    private static string QuoteWindowsArg(string arg)
    {
        if (arg == null) return "\"\"";
        if (arg.Length == 0) return "\"\"";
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
        if (backslashes > 0)
        {
            sb.Append('\\', backslashes * 2);
        }
        sb.Append('"');
        return sb.ToString();
    }

    public static int Main(string[] args)
    {
        string exePath = Assembly.GetExecutingAssembly().Location;
        string realExePath = ResolveFinalPath(exePath);
        string appDir = Path.GetDirectoryName(realExePath);
        string entryScript = string.IsNullOrEmpty(appDir) ? null : DirectoryPrefix(appDir) + @"bin\hm.js";

        if (string.IsNullOrEmpty(entryScript) || !File.Exists(entryScript))
        {
            Console.Error.WriteLine("harness-mgr (hm) launcher error: could not locate bin\\hm.js beside hm.exe.");
            return 1;
        }

        string nodeExe = FindNodeOnPath();
        if (string.IsNullOrEmpty(nodeExe))
        {
            Console.Error.WriteLine("harness-mgr (hm) requires Node.js >= 24.11.0 on PATH. Install from https://nodejs.org/ or run: winget install OpenJS.NodeJS.LTS");
            return 1;
        }

        StringBuilder fullCmdLine = new StringBuilder();
        fullCmdLine.Append(QuoteWindowsArg(nodeExe));
        fullCmdLine.Append(' ');
        fullCmdLine.Append(QuoteWindowsArg(entryScript));
        for (int i = 0; i < args.Length; i++)
        {
            fullCmdLine.Append(' ');
            fullCmdLine.Append(QuoteWindowsArg(args[i]));
        }

        Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e)
        {
            e.Cancel = true;
        };

        STARTUPINFO si = new STARTUPINFO();
        si.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFO));
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

        IntPtr jobHandle = CreateKillOnCloseJob();
        try
        {
            if (!CreateProcessW(
                nodeExe,
                fullCmdLine,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                CREATE_SUSPENDED,
                IntPtr.Zero,
                null,
                ref si,
                out pi
            ))
            {
                int err = Marshal.GetLastWin32Error();
                Console.Error.WriteLine("harness-mgr (hm) launcher error: CreateProcessW failed (Win32 error " + err + ").");
                return 1;
            }

            // Assign to Job Object while suspended (eliminating startup race); check return value and
            // release the job handle cleanly if restricted on non-nested job environments.
            if (jobHandle != IntPtr.Zero && !AssignProcessToJobObject(jobHandle, pi.hProcess))
            {
                CloseHandle(jobHandle);
                jobHandle = IntPtr.Zero;
            }

            if (ResumeThread(pi.hThread) == 0xFFFFFFFF)
            {
                int err = Marshal.GetLastWin32Error();
                Console.Error.WriteLine("harness-mgr (hm) launcher error: ResumeThread failed (Win32 error " + err + ").");
                return 1;
            }

            CloseHandle(pi.hThread);
            pi.hThread = IntPtr.Zero;

            WaitForSingleObject(pi.hProcess, INFINITE);

            uint exitCode = 1;
            GetExitCodeProcess(pi.hProcess, out exitCode);

            // Foreground node.exe exited normally: clear KILL_ON_JOB_CLOSE before closing the job handle
            // so detached child sessions spawned by `hm` survive normal exit.
            if (jobHandle != IntPtr.Zero)
            {
                SetJobLimitFlags(jobHandle, JOB_OBJECT_LIMIT_BREAKAWAY_OK);
            }

            return unchecked((int)exitCode);
        }
        finally
        {
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            if (jobHandle != IntPtr.Zero) CloseHandle(jobHandle);
        }
    }
}
