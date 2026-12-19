import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { killProcessTree, resolveWindowsPowerShellExe } from '../updater.js';
import { buildSafeHandoffEnv } from './troubleshoot.js';
import { sleepSyncMs } from '../fs-safe.js';

const TRUSTED_POSIX_BIN_DIRS = ['/bin', '/usr/bin', '/sbin', '/usr/sbin', '/run/current-system/sw/bin'];
const TRUSTED_LINUX_PYTHON3_PATHS = [
  '/usr/bin/python3',
  '/bin/python3',
  '/usr/local/bin/python3',
  '/run/current-system/sw/bin/python3',
];
// On macOS, never probe `/usr/bin/python3` directly because it is an xcrun stub that triggers a GUI prompt
// when Xcode Command Line Tools are not installed. Check concrete CLT / Xcode / Homebrew installs instead.
const TRUSTED_DARWIN_PYTHON3_PATHS = [
  '/Library/Developer/CommandLineTools/usr/bin/python3',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/python3',
  '/opt/homebrew/bin/python3',
  '/usr/local/bin/python3',
];

const POSIX_TTY_SUPERVISOR_PY = String.raw`
import fcntl, os, select, signal, sys, termios, time

argv = sys.argv[1:]
if argv and argv[0] == '--':
    argv = argv[1:]
if not argv:
    sys.exit(2)

status_fd = 3
ctrl_fd = 4

def send_status(line):
    try:
        os.write(status_fd, (line + '\n').encode('utf-8', 'replace'))
    except OSError:
        pass

for fd in (status_fd, ctrl_fd):
    try:
        flags = fcntl.fcntl(fd, fcntl.F_GETFD)
        fcntl.fcntl(fd, fcntl.F_SETFD, flags | fcntl.FD_CLOEXEC)
    except OSError:
        pass

tty_fd = -1
close_tty = False
try:
    tty_fd = os.open('/dev/tty', os.O_RDWR | os.O_NOCTTY)
    close_tty = True
    flags = fcntl.fcntl(tty_fd, fcntl.F_GETFD)
    fcntl.fcntl(tty_fd, fcntl.F_SETFD, flags | fcntl.FD_CLOEXEC)
except OSError:
    if os.isatty(0):
        tty_fd = 0

orig_pgrp = None
orig_termios = None
my_pgrp = None
my_sid = None
try:
    my_pgrp = os.getpgrp()
except OSError:
    my_pgrp = None
try:
    my_sid = os.getsid(0)
except OSError:
    my_sid = None
if tty_fd >= 0:
    try:
        orig_pgrp = os.tcgetpgrp(tty_fd)
    except OSError:
        orig_pgrp = None
    try:
        orig_termios = termios.tcgetattr(tty_fd)
    except (OSError, termios.error):
        orig_termios = None

orig_stop_sigs = {}
for sig_name in ('SIGTSTP', 'SIGTTIN', 'SIGTTOU'):
    sig = getattr(signal, sig_name, None)
    if sig is not None:
        orig_stop_sigs[sig] = signal.getsignal(sig)

for sig_name in ('SIGTTOU', 'SIGTTIN', 'SIGTSTP', 'SIGINT'):
    sig = getattr(signal, sig_name, None)
    if sig is not None:
        signal.signal(sig, signal.SIG_IGN)

wake_r, wake_w = os.pipe()
for fd in (wake_r, wake_w):
    os.set_blocking(fd, False)
    flags = fcntl.fcntl(fd, fcntl.F_GETFD)
    fcntl.fcntl(fd, fcntl.F_SETFD, flags | fcntl.FD_CLOEXEC)

terminated = False
parent_eof = False
cont_seq = 0
interrupt_on_term = False

class _TerminateInterrupt(BaseException):
    pass

def on_term(_signum, _frame):
    global terminated
    terminated = True
    try:
        os.write(wake_w, b'T')
    except OSError:
        pass
    if interrupt_on_term:
        raise _TerminateInterrupt()

def on_chld(_signum, _frame):
    try:
        os.write(wake_w, b'C')
    except OSError:
        pass

def on_cont(_signum, _frame):
    global cont_seq
    cont_seq += 1
    try:
        os.write(wake_w, b'R')
    except OSError:
        pass

for sig_name in ('SIGTERM', 'SIGHUP'):
    sig = getattr(signal, sig_name, None)
    if sig is not None:
        signal.signal(sig, on_term)
signal.signal(signal.SIGCHLD, on_chld)
if hasattr(signal, 'SIGCONT'):
    signal.signal(signal.SIGCONT, on_cont)

def get_fg_pgrp():
    if tty_fd < 0:
        return None
    try:
        return os.tcgetpgrp(tty_fd)
    except OSError:
        return None

def set_fg_pgrp(pgrp):
    if tty_fd < 0 or pgrp is None:
        return False
    try:
        os.tcsetpgrp(tty_fd, pgrp)
        return True
    except OSError:
        return False

def get_termios():
    if tty_fd < 0:
        return None
    try:
        return termios.tcgetattr(tty_fd)
    except (OSError, termios.error):
        return None

def set_termios(attrs):
    if tty_fd < 0 or attrs is None:
        return
    try:
        termios.tcsetattr(tty_fd, termios.TCSADRAIN, attrs)
    except (OSError, termios.error):
        try:
            termios.tcsetattr(tty_fd, termios.TCSANOW, attrs)
        except (OSError, termios.error):
            pass

def can_signal_bg_stop(sig):
    if tty_fd < 0 or my_pgrp is None:
        return False
    if my_sid is not None and my_pgrp == my_sid:
        return False
    if orig_stop_sigs.get(sig, signal.SIG_IGN) == signal.SIG_IGN:
        return False
    return True

ctrl_buf = b''

def drain_ctrl():
    global terminated, parent_eof, ctrl_buf
    while True:
        try:
            cr, _, _ = select.select([ctrl_fd], [], [], 0)
        except OSError:
            terminated = True
            parent_eof = True
            return
        if ctrl_fd not in cr:
            return
        try:
            chunk = os.read(ctrl_fd, 256)
        except OSError:
            terminated = True
            parent_eof = True
            return
        if not chunk:
            terminated = True
            parent_eof = True
            return
        ctrl_buf += chunk
        while b'\n' in ctrl_buf:
            line, ctrl_buf = ctrl_buf.split(b'\n', 1)
            if line.strip() == b'TERMINATE':
                terminated = True
                return

def check_terminated():
    global terminated, parent_eof
    if terminated:
        return True
    if os.getppid() != initial_ppid:
        terminated = True
        parent_eof = True
        return True
    drain_ctrl()
    return terminated

initial_ppid = os.getppid()

# If hm started in the background while another job/shell owns the controlling TTY,
# suspend our job group with SIGTTIN BEFORE forking/executing the agent so the agent
# cannot write over the shell prompt or exit before hm acquires the foreground.
def abort_without_tty(err_msg):
    send_status('TTY_SUSPENDED')
    if close_tty and tty_fd >= 0:
        try:
            os.close(tty_fd)
        except OSError:
            pass
    for fd in (wake_r, wake_w):
        try:
            os.close(fd)
        except OSError:
            pass
    send_status(err_msg)
    sys.exit(0)

def stop_if_background():
    """Atomically stop my_pgrp via kernel SIGTTOU only if still in background (no-op if foregrounded)."""
    global interrupt_on_term
    if check_terminated():
        return 'terminated'
    if not can_signal_bg_stop(signal.SIGTTOU):
        return 'cannot_stop'
    before_cont = cont_seq
    try:
        interrupt_on_term = True
        if check_terminated():
            return 'terminated'
        signal.signal(signal.SIGTTOU, signal.SIG_DFL)
        try:
            # POSIX tcsetpgrp from a background pgrp with SIGTTOU=SIG_DFL atomically delivers
            # SIGTTOU to the entire pgrp without touching the foreground owner; if the shell
            # foregrounded my_pgrp right before this syscall, it succeeds as a no-op.
            os.tcsetpgrp(tty_fd, my_pgrp)
        except OSError:
            pass
    except _TerminateInterrupt:
        return 'terminated'
    finally:
        interrupt_on_term = False
        signal.signal(signal.SIGTTOU, signal.SIG_IGN)
    if check_terminated():
        return 'terminated'
    return 'continued' if cont_seq != before_cont else 'no_stop'

owns_tty = True
if tty_fd >= 0 and orig_pgrp is not None and my_pgrp is not None and orig_pgrp != my_pgrp:
    owns_tty = False
    if not can_signal_bg_stop(signal.SIGTTOU):
        abort_without_tty('ERR Controlling terminal is owned by another foreground process group')
    send_status('TTY_SUSPENDED')
    ineffective_stops = 0
    while True:
        cur = get_fg_pgrp()
        if cur is None:
            abort_without_tty('ERR Controlling terminal disconnected')
        if cur == my_pgrp:
            owns_tty = True
            break
        outcome = stop_if_background()
        if outcome == 'terminated':
            abort_without_tty('EXIT null SIGTERM')
        if outcome == 'cannot_stop':
            abort_without_tty('ERR Controlling terminal is owned by another foreground process group')
        cur = get_fg_pgrp()
        if cur is None:
            abort_without_tty('ERR Controlling terminal disconnected')
        if cur == my_pgrp:
            owns_tty = True
            break
        if outcome == 'no_stop':
            ineffective_stops += 1
            if ineffective_stops >= 3:
                abort_without_tty('ERR Controlling terminal is owned by another foreground process group')
            time.sleep(0.05)
        else:
            ineffective_stops = 0
    send_status('TTY_RESUMED')
    orig_pgrp = get_fg_pgrp()
    orig_termios = get_termios()

sync_r, sync_w = os.pipe()
exec_err_r, exec_err_w = os.pipe()
for fd in (exec_err_r, exec_err_w):
    flags = fcntl.fcntl(fd, fcntl.F_GETFD)
    fcntl.fcntl(fd, fcntl.F_SETFD, flags | fcntl.FD_CLOEXEC)

pid = os.fork()
if pid == 0:
    try:
        os.close(sync_w)
        os.close(exec_err_r)
        for fd in (wake_r, wake_w, status_fd, ctrl_fd):
            try:
                os.close(fd)
            except OSError:
                pass
        if close_tty and tty_fd >= 0:
            try:
                os.close(tty_fd)
            except OSError:
                pass
        for sig_name in ('SIGINT', 'SIGQUIT', 'SIGTSTP', 'SIGTTIN', 'SIGTTOU', 'SIGCONT', 'SIGTERM', 'SIGHUP', 'SIGPIPE', 'SIGCHLD'):
            sig = getattr(signal, sig_name, None)
            if sig is not None:
                signal.signal(sig, signal.SIG_DFL)
        try:
            os.setpgid(0, 0)
        except OSError:
            pass
        try:
            os.read(sync_r, 1)
        except OSError:
            pass
        try:
            os.close(sync_r)
        except OSError:
            pass
        if '/' in argv[0]:
            os.execv(argv[0], argv)
        else:
            os.execvp(argv[0], argv)
    except OSError as exc:
        try:
            msg = f'{exc.errno or 0} {exc.strerror or str(exc)}'
            os.write(exec_err_w, msg.encode('utf-8', 'replace')[:512])
        except OSError:
            pass
        os._exit(127)
    except BaseException:
        os._exit(127)

os.close(sync_r)
os.close(exec_err_w)
try:
    os.setpgid(pid, pid)
except OSError:
    pass
def can_suspend_job(sig):
    if tty_fd < 0 or orig_pgrp is None or my_pgrp is None:
        return False
    if my_pgrp != orig_pgrp:
        return False
    if my_sid is not None and my_pgrp == my_sid:
        return False
    if orig_stop_sigs.get(sig, signal.SIG_IGN) == signal.SIG_IGN:
        return False
    return True

if tty_fd >= 0 and orig_pgrp is not None and (my_pgrp is None or orig_pgrp == my_pgrp):
    set_fg_pgrp(pid)
try:
    os.write(sync_w, b'1')
except OSError:
    pass
os.close(sync_w)
send_status(f'PGID {pid}')

child_status = None
child_stopped = False
tty_relinquished = False
saved_child_termios = None
exec_err = b''

def suspend_job(stop_sig, save_tty=True):
    global child_status, child_stopped, saved_child_termios, tty_relinquished, terminated, interrupt_on_term
    if check_terminated():
        return
    if save_tty:
        # Stop all remaining same-group helpers (even those ignoring/blocking SIGTSTP) before
        # relinquishing the TTY so they cannot keep writing over the shell prompt.
        if child_status is None:
            try:
                os.killpg(pid, signal.SIGSTOP)
            except OSError:
                pass
        saved_child_termios = get_termios()
        if orig_termios is not None:
            set_termios(orig_termios)
        # Restore shell-facing display modes (bracketed paste off, mouse off, visible cursor)
        # before yielding the TTY in case the agent stopped with default SIGTSTP.
        if tty_fd >= 0:
            try:
                os.write(tty_fd, b'\x1b[?2004l\x1b[?1003l\x1b[?1000l\x1b[?1006l\x1b[?25h')
            except OSError:
                pass
        set_fg_pgrp(orig_pgrp)
    tty_relinquished = True
    send_status('TTY_SUSPENDED')

    ineffective_stops = 0
    first_stop = True
    while True:
        if first_stop:
            first_stop = False
            before_cont = cont_seq
            try:
                interrupt_on_term = True
                if check_terminated():
                    return
                signal.signal(stop_sig, signal.SIG_DFL)
                try:
                    os.killpg(my_pgrp, stop_sig)
                except OSError:
                    pass
            except _TerminateInterrupt:
                return
            finally:
                interrupt_on_term = False
                signal.signal(stop_sig, signal.SIG_IGN)
            if check_terminated():
                return
            outcome = 'continued' if cont_seq != before_cont else 'no_stop'
        else:
            outcome = stop_if_background()
            if outcome == 'terminated':
                return
            if outcome == 'cannot_stop':
                terminated = True
                return

        resumed_pgrp = get_fg_pgrp()
        if resumed_pgrp is None:
            # Controlling PTY was revoked/disconnected while suspended; terminate stopped child cleanly.
            terminated = True
            return
        if resumed_pgrp == my_pgrp or resumed_pgrp == pid:
            try:
                rpid, rst = os.waitpid(pid, os.WNOHANG | os.WUNTRACED)
            except ChildProcessError:
                tty_relinquished = False
                send_status('TTY_RESUMED')
                return
            if rpid == pid and not os.WIFSTOPPED(rst):
                child_status = rst
                child_stopped = False
                tty_relinquished = False
                send_status('TTY_RESUMED')
                return
            if saved_child_termios is not None:
                set_termios(saved_child_termios)
                saved_child_termios = None
            set_fg_pgrp(pid)
            tty_relinquished = False
            send_status('TTY_RESUMED')
            try:
                os.killpg(pid, signal.SIGCONT)
                child_stopped = False
            except OSError:
                pass
            return
        # Resumed via bg while shell owns TTY: interactive handoff cannot run in background or
        # return to hm TUI over the shell prompt. Next iteration atomically re-stops via kernel
        # SIGTTOU only if still backgrounded (no-op if shell foregrounded us in the meantime).
        if outcome == 'no_stop':
            ineffective_stops += 1
            if ineffective_stops >= 3:
                terminated = True
                return
            time.sleep(0.05)
        else:
            ineffective_stops = 0

try:
    while True:
        if child_status is None:
            try:
                wpid, st = os.waitpid(pid, os.WNOHANG | os.WUNTRACED)
            except ChildProcessError:
                break
        else:
            break

        if wpid == pid:
            if os.WIFSTOPPED(st):
                child_stopped = True
                if check_terminated():
                    break
                stop_sig = os.WSTOPSIG(st)
                cur_pgrp = get_fg_pgrp()
                if stop_sig in (signal.SIGTTIN, signal.SIGTTOU):
                    if not tty_relinquished or cur_pgrp is None or cur_pgrp == my_pgrp or cur_pgrp == pid:
                        if orig_pgrp is not None and not tty_relinquished:
                            set_fg_pgrp(pid)
                        try:
                            os.killpg(pid, signal.SIGCONT)
                            child_stopped = False
                        except OSError:
                            pass
                    elif can_signal_bg_stop(stop_sig):
                        suspend_job(stop_sig, save_tty=False)
                    else:
                        try:
                            os.killpg(pid, signal.SIGCONT)
                            child_stopped = False
                        except OSError:
                            pass
                else:
                    suspend_sig = signal.SIGTSTP
                    if can_suspend_job(suspend_sig):
                        suspend_job(suspend_sig, save_tty=(not tty_relinquished))
                    else:
                        if orig_pgrp is not None and not tty_relinquished:
                            set_fg_pgrp(pid)
                        try:
                            os.killpg(pid, signal.SIGCONT)
                            child_stopped = False
                        except OSError:
                            pass
                if check_terminated() or child_status is not None:
                    break
                continue
            else:
                child_stopped = False
                child_status = st
                break

        if check_terminated():
            break

        try:
            rlist, _, _ = select.select([ctrl_fd, wake_r], [], [], 0.2)
        except InterruptedError:
            continue
        except OSError:
            terminated = True
            parent_eof = True
            break

        if wake_r in rlist:
            try:
                while os.read(wake_r, 64):
                    pass
            except OSError:
                pass
        if ctrl_fd in rlist:
            drain_ctrl()
            if terminated:
                break
finally:
    try:
        os.set_blocking(exec_err_r, False)
        exec_err = os.read(exec_err_r, 512)
    except OSError:
        pass
    try:
        os.close(exec_err_r)
    except OSError:
        pass

    def pgid_alive():
        try:
            os.killpg(pid, 0)
            return True
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        except OSError:
            return False

    if child_stopped and tty_relinquished:
        # Never SIGCONT a stopped agent when the shell owns the TTY (an agent catching
        # SIGCONT could redraw over the shell prompt); SIGKILL reaps stopped groups directly.
        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            pass
    else:
        try:
            os.killpg(pid, signal.SIGTERM)
        except OSError:
            pass
        if child_stopped:
            try:
                os.killpg(pid, signal.SIGCONT)
            except OSError:
                pass

        deadline = time.monotonic() + 0.25
        while time.monotonic() < deadline:
            if child_status is None:
                try:
                    wpid, st = os.waitpid(pid, os.WNOHANG)
                    if wpid == pid:
                        child_status = st
                except ChildProcessError:
                    break
            if not pgid_alive():
                break
            time.sleep(0.02)

        try:
            os.killpg(pid, signal.SIGKILL)
        except OSError:
            pass
    if child_status is None:
        try:
            _, st = os.waitpid(pid, 0)
            child_status = st
        except OSError:
            pass

    if tty_fd >= 0:
        # Because the supervisor shares hm's process group, whenever hm is alive and we have not
        # relinquished the TTY, the invoking shell is waiting on hm and has not reclaimed the TTY,
        # so restore orig_pgrp + orig_termios (covering normal foreground exits, nested subprocess
        # crashes, and non-controlling PTYs where orig_pgrp is None). If hm died or the TTY was
        # relinquished, never steal the TTY from the shell (only restore termios if pid owns it).
        cur_pgrp = get_fg_pgrp()
        parent_alive = (os.getppid() == initial_ppid) and (not parent_eof)
        can_restore_tty = parent_alive and owns_tty and (not tty_relinquished)
        restore_pgrp = orig_pgrp if orig_pgrp == my_pgrp else my_pgrp
        if orig_pgrp is not None and restore_pgrp is not None and (can_restore_tty or (parent_alive and cur_pgrp == pid)):
            set_fg_pgrp(restore_pgrp)
        if orig_termios is not None and (can_restore_tty or cur_pgrp == pid):
            set_termios(orig_termios)
        if close_tty:
            try:
                os.close(tty_fd)
            except OSError:
                pass

    for fd in (wake_r, wake_w):
        try:
            os.close(fd)
        except OSError:
            pass

if exec_err:
    send_status('ERR ' + exec_err.decode('utf-8', 'replace').replace('\n', ' '))
elif child_status is not None:
    if os.WIFEXITED(child_status):
        send_status(f'EXIT {os.WEXITSTATUS(child_status)} null')
    elif os.WIFSIGNALED(child_status):
        sig_num = os.WTERMSIG(child_status)
        try:
            sig_name = signal.Signals(sig_num).name
        except Exception:
            sig_name = f'SIG{sig_num}'
        send_status(f'EXIT null {sig_name}')
    else:
        send_status('EXIT null null')
else:
    send_status('EXIT null null')
`.trim();

// Static PowerShell + C# atomic Kill-on-Close Job Object launcher.
// Uses STARTUPINFOEXW + PROC_THREAD_ATTRIBUTE_JOB_LIST (EXTENDED_STARTUPINFO_PRESENT) so
// CreateProcessW atomically attaches the target agent process to a JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
// Job Object inside the Windows kernel before user code executes, eliminating the
// CREATE_SUSPENDED -> AssignProcessToJobObject cancellation micro-window.
// No dynamic values are interpolated into this script; launch parameters arrive via HM_JOB_* env vars
// which are scrubbed from the environment before CreateProcessW.
const WINDOWS_JOB_LAUNCHER_PS = String.raw`
$ErrorActionPreference = 'Stop'
$specB64 = $env:HM_JOB_SPEC
$parentPidRaw = $env:HM_JOB_PARENT_PID
$statusFile = $env:HM_JOB_STATUS_FILE
Remove-Item Env:HM_JOB_SPEC, Env:HM_JOB_PARENT_PID, Env:HM_JOB_STATUS_FILE -ErrorAction SilentlyContinue

function Write-HmStatus([string]$line) {
  if ($statusFile) {
    try {
      [System.IO.File]::AppendAllText($statusFile, $line + [Environment]::NewLine, [System.Text.Encoding]::UTF8)
    } catch {}
  }
}

$src = @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class HmJobLauncher {
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  const uint STARTF_USESTDHANDLES = 0x00000100;
  const uint SYNCHRONIZE = 0x00100000;
  const uint INFINITE = 0xFFFFFFFF;
  const int STD_INPUT_HANDLE = -10, STD_OUTPUT_HANDLE = -11, STD_ERROR_HANDLE = -12;
  const uint CTRL_C_EVENT = 0, CTRL_BREAK_EVENT = 1;
  const int ERROR_ACCESS_DENIED = 5, ERROR_NOT_SUPPORTED = 50, ERROR_INSUFFICIENT_BUFFER = 122;
  static readonly IntPtr PROC_THREAD_ATTRIBUTE_JOB_LIST = new IntPtr(0x0002000D);

  delegate bool ConsoleCtrlDelegate(uint ctrlType);
  static readonly ConsoleCtrlDelegate KeepAliveCtrlHandler = OnConsoleCtrl;
  static bool OnConsoleCtrl(uint t) { return t == CTRL_C_EVENT || t == CTRL_BREAK_EVENT; }

  [StructLayout(LayoutKind.Sequential)]
  struct JOB_ACCT {
    public long a, b, c, d;
    public uint e, f, Active, g;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOB_BASIC {
    public long a, b;
    public uint LimitFlags;
    public UIntPtr c, d;
    public uint e;
    public UIntPtr f;
    public uint g, h;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct IO_CNT {
    public ulong a, b, c, d, e, f;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct JOB_EXT {
    public JOB_BASIC Basic;
    public IO_CNT Io;
    public UIntPtr a, b, c, d;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct STARTUPINFOW {
    public uint cb;
    public IntPtr lpReserved, lpDesktop, lpTitle;
    public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public ushort wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct STARTUPINFOEXW {
    public STARTUPINFOW StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread;
    public uint dwProcessId, dwThreadId;
  }

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateJobObjectW(IntPtr a, string n);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetInformationJobObject(IntPtr j, int cls, ref JOB_EXT info, uint len);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateJobObject(IntPtr j, uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr list, uint count, uint flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr val, IntPtr cb, IntPtr prev, IntPtr ret);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern void DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inh, uint flags, IntPtr env, string cwd, ref STARTUPINFOEXW si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr p, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr OpenProcess(uint access, bool inh, uint pid);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForMultipleObjects(uint n, IntPtr[] h, bool all, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr GetStdHandle(int n);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetConsoleCtrlHandler(ConsoleCtrlDelegate fn, bool add);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool res);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr j, int cls, out uint info, uint len, out uint ret);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool QueryInformationJobObject(IntPtr j, int cls, out JOB_ACCT info, uint len, out uint ret);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr h);

  static void DrainJob(IntPtr j, int ms) {
    uint len = (uint)Marshal.SizeOf(typeof(JOB_ACCT)), ret;
    var sw = Stopwatch.StartNew();
    JOB_ACCT a;
    while (QueryInformationJobObject(j, 1, out a, len, out ret) && a.Active > 0 && sw.ElapsedMilliseconds < ms) {
      Thread.Sleep(15);
    }
  }

  static bool HasRestrictedParentJob() {
    bool inJob = false;
    if (!IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out inJob) || !inJob) return false;
    uint ui = 0, ret = 0;
    if (!QueryInformationJobObject(IntPtr.Zero, 4, out ui, 4, out ret)) return true;
    return ui != 0;
  }

  static void AppendStatus(string statusFile, string line) {
    if (string.IsNullOrEmpty(statusFile)) return;
    try { File.AppendAllText(statusFile, line + "\n", Encoding.UTF8); } catch {}
  }

  public static int Run(string cmd, string commandLine, string cwd, uint parentPid, string statusFile) {
    SetConsoleCtrlHandler(KeepAliveCtrlHandler, true);

    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    if (job == IntPtr.Zero) {
      AppendStatus(statusFile, "FALLBACK create_job " + Marshal.GetLastWin32Error());
      return 250;
    }

    IntPtr parentHandle = IntPtr.Zero;
    IntPtr attrList = IntPtr.Zero;
    IntPtr jobListBuf = IntPtr.Zero;
    bool attrListInitialized = false;
    bool jobTerminated = false;
    var pi = new PROCESS_INFORMATION();
    try {
      var info = new JOB_EXT();
      info.Basic.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      uint len = (uint)Marshal.SizeOf(typeof(JOB_EXT));
      if (!SetInformationJobObject(job, 9, ref info, len)) {
        AppendStatus(statusFile, "FALLBACK set_info " + Marshal.GetLastWin32Error());
        return 250;
      }

      if (parentPid == 0) {
        AppendStatus(statusFile, "FALLBACK invalid_parent_pid");
        return 250;
      }
      parentHandle = OpenProcess(SYNCHRONIZE, false, parentPid);
      if (parentHandle == IntPtr.Zero || WaitForSingleObject(parentHandle, 0) == 0) {
        AppendStatus(statusFile, "PARENT_EXIT");
        return 1;
      }

      IntPtr attrListSize = IntPtr.Zero;
      if (InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrListSize)) {
        if (attrListSize.ToInt64() <= 0) {
          AppendStatus(statusFile, "FALLBACK attr_list_size 0");
          return 250;
        }
      } else {
        int sizeErr = Marshal.GetLastWin32Error();
        if (sizeErr != ERROR_INSUFFICIENT_BUFFER || attrListSize.ToInt64() <= 0) {
          AppendStatus(statusFile, "FALLBACK attr_list_size " + sizeErr);
          return 250;
        }
      }

      attrList = Marshal.AllocHGlobal(attrListSize);
      if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrListSize)) {
        AppendStatus(statusFile, "FALLBACK attr_list_init " + Marshal.GetLastWin32Error());
        return 250;
      }
      attrListInitialized = true;

      jobListBuf = Marshal.AllocHGlobal(IntPtr.Size);
      Marshal.WriteIntPtr(jobListBuf, job);
      if (!UpdateProcThreadAttribute(attrList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobListBuf, new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)) {
        AppendStatus(statusFile, "FALLBACK attr_job_list " + Marshal.GetLastWin32Error());
        return 250;
      }

      if (WaitForSingleObject(parentHandle, 0) == 0) {
        AppendStatus(statusFile, "PARENT_EXIT");
        return 1;
      }

      var siEx = new STARTUPINFOEXW();
      siEx.StartupInfo.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFOEXW));
      siEx.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
      siEx.StartupInfo.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
      siEx.StartupInfo.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
      siEx.StartupInfo.hStdError = GetStdHandle(STD_ERROR_HANDLE);
      siEx.lpAttributeList = attrList;

      var cmdLineBuf = new StringBuilder(commandLine ?? string.Empty);
      string workDir = string.IsNullOrEmpty(cwd) ? null : cwd;
      if (!CreateProcessW(cmd, cmdLineBuf, IntPtr.Zero, IntPtr.Zero, true, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, workDir, ref siEx, out pi)) {
        int err = Marshal.GetLastWin32Error();
        if (err == ERROR_NOT_SUPPORTED || (err == ERROR_ACCESS_DENIED && HasRestrictedParentJob())) {
          AppendStatus(statusFile, "FALLBACK create_job_attr " + err);
          return 250;
        }
        AppendStatus(statusFile, "CREATE_ERROR " + err);
        return 251;
      }

      DeleteProcThreadAttributeList(attrList);
      attrListInitialized = false;
      Marshal.FreeHGlobal(attrList);
      attrList = IntPtr.Zero;
      Marshal.FreeHGlobal(jobListBuf);
      jobListBuf = IntPtr.Zero;

      if (pi.hThread != IntPtr.Zero) {
        CloseHandle(pi.hThread);
        pi.hThread = IntPtr.Zero;
      }

      AppendStatus(statusFile, "STARTED " + pi.dwProcessId);

      IntPtr[] waitHandles = new IntPtr[] { pi.hProcess, parentHandle };
      uint waitRes = WaitForMultipleObjects(2, waitHandles, false, INFINITE);

      if (waitRes == 0) {
        uint exitCode = 0;
        GetExitCodeProcess(pi.hProcess, out exitCode);
        TerminateJobObject(job, 0);
        jobTerminated = true;
        DrainJob(job, 5000);
        AppendStatus(statusFile, "EXIT " + exitCode);
        return unchecked((int)exitCode);
      }

      TerminateJobObject(job, 1);
      jobTerminated = true;
      DrainJob(job, 5000);
      AppendStatus(statusFile, "PARENT_EXIT");
      return 1;
    } finally {
      if (attrListInitialized && attrList != IntPtr.Zero) {
        try { DeleteProcThreadAttributeList(attrList); } catch {}
        attrListInitialized = false;
      }
      if (attrList != IntPtr.Zero) {
        Marshal.FreeHGlobal(attrList);
        attrList = IntPtr.Zero;
      }
      if (jobListBuf != IntPtr.Zero) {
        Marshal.FreeHGlobal(jobListBuf);
        jobListBuf = IntPtr.Zero;
      }
      if (job != IntPtr.Zero) {
        if (!jobTerminated) {
          try { TerminateJobObject(job, 1); } catch {}
        }
        CloseHandle(job);
      }
      if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
      if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
      if (parentHandle != IntPtr.Zero) CloseHandle(parentHandle);
    }
  }
}
'@

try {
  $specJson = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($specB64))
  $spec = $specJson | ConvertFrom-Json
  $ppid = [uint32]0
  [void][uint32]::TryParse($parentPidRaw, [ref]$ppid)
  Add-Type -TypeDefinition $src -Language CSharp
  $rc = [HmJobLauncher]::Run([string]$spec.cmd, [string]$spec.commandLine, [string]$spec.cwd, $ppid, [string]$statusFile)
  [Environment]::Exit($rc)
} catch {
  Write-HmStatus ('FALLBACK add_type ' + ($_.Exception.Message -replace '[\r\n]+', ' '))
  [Environment]::Exit(250)
}
`.trim();

const WINDOWS_JOB_LAUNCHER_COMPACT = WINDOWS_JOB_LAUNCHER_PS.split(/\r?\n/)
  .map((line) => line.trim())
  .filter(Boolean)
  .join('\n');
const WINDOWS_JOB_LAUNCHER_ENCODED = Buffer.from(WINDOWS_JOB_LAUNCHER_COMPACT, 'utf16le').toString('base64');

/**
 * Quote a single argument for Win32 CreateProcessW following Microsoft CRT CommandLineToArgvW rules.
 */
export function quoteWindowsArg(arg) {
  const s = String(arg ?? '');
  if (s.length === 0) return '""';
  if (!/[ \t"]/.test(s)) return s;
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes > 0) {
        out += '\\'.repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) {
    out += '\\'.repeat(backslashes * 2);
  }
  out += '"';
  return out;
}

/**
 * Build a Win32 CreateProcessW command line string, respecting `verbatim` (`windowsVerbatimArguments`).
 */
export function buildWindowsCommandLine(cmd, args = [], verbatim = false) {
  const list = Array.isArray(args) ? args.map((a) => String(a ?? '')) : [];
  const head = quoteWindowsArg(cmd);
  if (list.length === 0) return head;
  if (verbatim) {
    return `${head} ${list.join(' ')}`;
  }
  return `${head} ${list.map(quoteWindowsArg).join(' ')}`;
}

export function resolveTrustedPosixSystemBin(binName, opts = {}) {
  const platform = opts.platform || process.platform;
  const fsOps = opts.fs || fs;
  if (platform === 'win32' || !binName || typeof binName !== 'string' || /[/\\\0\s]/.test(binName)) {
    return null;
  }
  const dirs = Array.isArray(opts.searchDirs) ? opts.searchDirs : TRUSTED_POSIX_BIN_DIRS;
  for (const dir of dirs) {
    const candidate = `${dir}/${binName}`;
    try {
      if (!fsOps.statSync(candidate).isFile()) continue;
      if (typeof fsOps.accessSync === 'function') {
        fsOps.accessSync(candidate, fs.constants.X_OK);
      }
      return candidate;
    } catch { /* candidate binary absent or not executable; try next */ }
  }
  return null;
}

export function resolveTrustedPosixPython3(opts = {}) {
  const platform = opts.platform || process.platform;
  const fsOps = opts.fs || fs;
  if (platform === 'win32') return null;
  const candidates = Array.isArray(opts.candidates)
    ? opts.candidates
    : platform === 'darwin'
      ? TRUSTED_DARWIN_PYTHON3_PATHS
      : TRUSTED_LINUX_PYTHON3_PATHS;
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.startsWith('/')) continue;
    try {
      if (!fsOps.statSync(candidate).isFile()) continue;
      if (typeof fsOps.accessSync === 'function') {
        fsOps.accessSync(candidate, fs.constants.X_OK);
      }
      return candidate;
    } catch { /* candidate binary absent or not executable; try next */ }
  }
  return null;
}

/**
 * @feature subprocess
 * @boundary Runs ps with shell: false to check foreground terminal ownership.
 */
export function isPosixForegroundTty(opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform === 'win32' || opts.isTTY === false || opts.isProcessStdin === false) return true;
  const childPgid = Number.isInteger(opts.childPgid) && opts.childPgid > 0 ? opts.childPgid : null;
  const failClosed = Boolean(opts.failClosed);
  const fsOps = opts.fs || fs;

  if (platform === 'linux') {
    try {
      const stat = fsOps.readFileSync('/proc/self/stat', 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1) {
        const fields = stat.slice(rparen + 2).trim().split(/\s+/);
        const myPgrp = Number(fields[2]);
        const tpgid = Number(fields[5]);
        if (Number.isInteger(myPgrp) && myPgrp > 0 && Number.isInteger(tpgid)) {
          if (tpgid <= 0) return true;
          return tpgid === myPgrp || (childPgid !== null && tpgid === childPgid);
        }
      }
    } catch { /* /proc or ps foreground probe unavailable; fall through to default */ }
  }

  // Cross-POSIX fallback (macOS/BSD without /proc, and without requiring Python):
  // query trusted system `ps` for our own pgid and controlling terminal tpgid.
  const psBin = opts.psBin !== undefined ? opts.psBin : resolveTrustedPosixSystemBin('ps', { platform, fs: fsOps });
  if (psBin) {
    const spawnSyncFn = opts.spawnSync || spawnSync;
    const pid = Number.isInteger(opts.pid) && opts.pid > 0 ? opts.pid : process.pid;
    try {
      const res = spawnSyncFn(psBin, ['-o', 'pgid=,tpgid=', '-p', String(pid)], {
        stdio: ['ignore', 'pipe', 'ignore'],
        encoding: 'utf8',
        timeout: 500,
        shell: false,
      });
      if (!res.error && res.status === 0 && typeof res.stdout === 'string') {
        const parts = res.stdout.trim().split(/\s+/);
        const myPgrp = Number(parts[0]);
        const tpgid = Number(parts[1]);
        if (Number.isInteger(myPgrp) && myPgrp > 0 && Number.isInteger(tpgid)) {
          if (tpgid <= 0) return true;
          return tpgid === myPgrp || (childPgid !== null && tpgid === childPgid);
        }
      }
    } catch { /* /proc or ps foreground probe unavailable; fall through to default */ }
  }
  return !failClosed;
}

/**
 * @feature subprocess
 * @boundary Runs stty with shell: false to capture terminal settings.
 */
export function capturePosixTermios(opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform === 'win32') return null;
  if (opts.isTTY === false || opts.isProcessStdin === false) return null;
  const spawnSyncFn = opts.spawnSync || spawnSync;
  const sttyBin = opts.sttyBin ?? resolveTrustedPosixSystemBin('stty', opts);
  if (!sttyBin) return '';
  try {
    const res = spawnSyncFn(sttyBin, ['-g'], {
      stdio: ['inherit', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: 1000,
      shell: false,
    });
    if (!res.error && res.status === 0 && typeof res.stdout === 'string' && res.stdout.trim()) {
      return res.stdout.trim();
    }
  } catch { /* stty probe failed; return empty string */ }
  return '';
}

/**
 * @feature subprocess
 * @boundary Runs stty with shell: false to restore terminal settings.
 */
export function restorePosixTermios(savedMode, opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform === 'win32' || opts.isTTY === false || savedMode === null || savedMode === undefined) return false;
  const spawnSyncFn = opts.spawnSync || spawnSync;
  const sttyBin = opts.sttyBin ?? resolveTrustedPosixSystemBin('stty', opts);
  if (!sttyBin) return false;
  const mode = typeof savedMode === 'string' && savedMode.trim() ? savedMode.trim() : 'sane';
  try {
    const res = spawnSyncFn(sttyBin, [mode], {
      stdio: ['inherit', 'ignore', 'ignore'],
      timeout: 1000,
      shell: false,
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

/**
 * @feature subprocess
 * @boundary Reads the process table, running ps with shell: false when needed.
 */
export function readPosixProcessTable(opts = {}) {
  const platform = opts.platform || process.platform;
  const fsOps = opts.fs || fs;
  const spawnSyncFn = opts.spawnSync || spawnSync;
  const procs = new Map();
  const childrenByParent = new Map();
  if (platform === 'win32') return { procs, childrenByParent };

  const recordProc = (pid, ppid, startToken) => {
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || !startToken) return;
    procs.set(pid, { ppid, startToken });
    if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
    childrenByParent.get(ppid).push(pid);
  };

  if (platform === 'linux') {
    try {
      for (const entry of fsOps.readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number(entry);
        try {
          const stat = fsOps.readFileSync(`/proc/${entry}/stat`, 'utf8');
          const rparen = stat.lastIndexOf(')');
          if (rparen === -1) continue;
          const fields = stat.slice(rparen + 2).trim().split(/\s+/);
          const ppid = Number(fields[1]);
          const startTime = fields[19];
          if (Number.isInteger(ppid) && startTime) recordProc(pid, ppid, `proc:${startTime}`);
        } catch { /* process exited mid-scan */ }
      }
      if (procs.size > 0) return { procs, childrenByParent };
    } catch { /* /proc unavailable; fall back to ps below */ }
  }

  const psBin = opts.psBin ?? resolveTrustedPosixSystemBin('ps', opts);
  if (psBin) {
    try {
      const psOut = spawnSyncFn(psBin, ['-eo', 'pid=,ppid=,lstart='], {
        encoding: 'utf8',
        timeout: 1000,
        shell: false,
      });
      if (!psOut.error && psOut.status === 0 && psOut.stdout) {
        for (const line of psOut.stdout.split(/\r?\n/)) {
          const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
          if (m) recordProc(Number(m[1]), Number(m[2]), m[3].trim());
        }
        return { procs, childrenByParent };
      }
    } catch { /* ps probe failed; return empty process table */ }
  }
  return { procs, childrenByParent };
}

function collectPosixDescendantsWithIdentity(rootPid, opts = {}) {
  const out = new Map();
  if (!Number.isInteger(rootPid) || rootPid <= 0) return out;
  try {
    const { procs, childrenByParent } = readPosixProcessTable(opts);
    const stack = [rootPid];
    const visited = new Set([rootPid]);
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const kid of childrenByParent.get(cur) || []) {
        if (!visited.has(kid)) {
          visited.add(kid);
          const meta = procs.get(kid);
          if (meta?.startToken) out.set(kid, meta.startToken);
          stack.push(kid);
        }
      }
    }
  } catch { /* process table probe failed; return descendants collected so far */ }
  return out;
}

function reapVerifiedPosixProcs(targetProcs, opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform === 'win32') return;
  const killFn = opts.killFn || ((pid, sig) => process.kill(pid, sig));
  const graceMs = Math.max(0, Number(opts.graceMs ?? 200));
  const entries = [...(targetProcs?.entries?.() || [])].filter(
    ([pid, token]) => Number.isInteger(pid) && pid > 0 && pid !== process.pid && typeof token === 'string' && token
  );
  if (entries.length === 0) return;

  const getMatchingAlive = () => {
    const { procs } = readPosixProcessTable(opts);
    return entries.filter(([pid, token]) => procs.get(pid)?.startToken === token);
  };

  const initialAlive = getMatchingAlive();
  if (initialAlive.length === 0) return;
  for (const [pid] of initialAlive) {
    try {
      killFn(pid, 'SIGTERM');
    } catch { /* process already exited */ }
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && getMatchingAlive().length > 0) {
    sleepSyncMs(25);
  }
  for (const [pid] of getMatchingAlive()) {
    try {
      killFn(pid, 'SIGKILL');
    } catch { /* process already exited */ }
  }
}

export function reapPosixProcessGroup(pgid, opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform === 'win32' || !Number.isInteger(pgid) || pgid <= 0 || pgid === process.pid) {
    return { signaled: false, escalated: false };
  }
  const killFn = opts.killFn || ((pid, sig) => process.kill(pid, sig));
  const graceMs = Math.max(0, Number(opts.graceMs ?? 250));
  const groupAlive = () => {
    try {
      killFn(-pgid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  };

  let signaled = false;
  try {
    killFn(-pgid, 'SIGTERM');
    signaled = true;
  } catch (err) {
    if (err?.code === 'ESRCH') {
      return { signaled: false, escalated: false };
    }
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && groupAlive()) {
    sleepSyncMs(20);
  }

  let escalated = false;
  if (groupAlive()) {
    try {
      killFn(-pgid, 'SIGKILL');
      escalated = true;
    } catch { /* process group already exited */ }
  }
  return { signaled, escalated };
}

const WIN32_FALLBACK_ERR_STAGES = new Set([
  'create_job',
  'set_info',
  'attr_list_size',
  'attr_list_init',
  'attr_job_list',
  'create_job_attr',
]);

function wrapWindowsFallbackSpawnError(fallbackErr, fallbackContext) {
  const baseErr = fallbackErr instanceof Error ? fallbackErr : new Error(String(fallbackErr ?? 'Unknown spawn error'));
  const fallbackReason =
    typeof fallbackContext?.fallbackReason === 'string' ? fallbackContext.fallbackReason.trim() : '';
  const helperError = fallbackContext?.helperError ?? null;
  if (!fallbackReason && !helperError) return baseErr;

  const details = [];
  let win32Code = null;
  if (fallbackReason) {
    const m = fallbackReason.match(/^([a-z_]+)\s+(\d+)$/);
    if (m && WIN32_FALLBACK_ERR_STAGES.has(m[1])) {
      const parsedCode = Number(m[2]);
      if (Number.isInteger(parsedCode) && parsedCode > 0) {
        win32Code = parsedCode;
        details.push(`${m[1]} (Win32 error ${win32Code})`);
      } else {
        details.push(fallbackReason);
      }
    } else {
      details.push(fallbackReason);
    }
  }
  if (helperError) {
    const helperMsg = helperError instanceof Error ? helperError.message : String(helperError);
    if (helperMsg) details.push(helperMsg);
  }
  if (details.length === 0) return baseErr;

  const baseMsg = baseErr.message || `Failed to launch ${fallbackContext?.cmd || 'process'}`;
  /** @type {Error & { jobFallbackReason?: string, jobWin32Error?: number, jobHelperError?: unknown }} */
  const wrapped = new Error(`${baseMsg} (original Windows Job launcher failure: ${details.join('; ')})`, {
    cause: baseErr,
  });
  if (baseErr.name && baseErr.name !== 'Error') wrapped.name = baseErr.name;
  for (const key of ['code', 'errno', 'syscall', 'path', 'spawnargs']) {
    if (baseErr[key] !== undefined) wrapped[key] = baseErr[key];
  }
  if (fallbackReason) wrapped.jobFallbackReason = fallbackReason;
  if (win32Code !== null) wrapped.jobWin32Error = win32Code;
  if (helperError) wrapped.jobHelperError = helperError;
  return wrapped;
}

function parseWindowsJobStatusFile(statusFile) {
  const parsed = { startedPid: null, exitCode: null, fallbackReason: null, createError: null, parentExit: false };
  if (!statusFile) return parsed;
  let text = '';
  try {
    text = fs.readFileSync(statusFile, 'utf8');
  } catch {
    return parsed;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('STARTED ')) {
      const pid = Number(line.slice(8).trim());
      if (Number.isInteger(pid) && pid > 0) parsed.startedPid = pid;
    } else if (line.startsWith('EXIT ')) {
      const code = Number(line.slice(5).trim());
      if (Number.isInteger(code)) parsed.exitCode = code;
    } else if (line.startsWith('FALLBACK ')) {
      parsed.fallbackReason = line.slice(9).trim() || 'fallback';
    } else if (line.startsWith('CREATE_ERROR ')) {
      parsed.createError = line.slice(13).trim() || 'create_process_failed';
    } else if (line === 'PARENT_EXIT') {
      parsed.parentExit = true;
    }
  }
  return parsed;
}

/**
 * Supervise an interactive troubleshooting agent handoff across POSIX and Windows:
 * - POSIX TTY: runs in a dedicated foreground process group via isolated Python 3 supervisor,
 *   guaranteeing tcsetpgrp (only while child still owns TTY) + termios restoration and full
 *   `-pgid` reaping on exit, signal, or parent death.
 * - POSIX non-TTY: spawns in a dedicated process group (`detached: true`) and reaps `-pgid` + verified descendants.
 * - POSIX fallback (when python3 is unavailable on TTY): spawns directly + tracks & reaps verified descendants.
 * - Windows: spawns the agent via a trusted System32 PowerShell Kill-on-Close Job Object launcher
 *   using STARTUPINFOEXW + PROC_THREAD_ATTRIBUTE_JOB_LIST so the kernel atomically attaches the child
 *   to the Job Object inside CreateProcessW (closing spawn-to-assign races, cancellation micro-windows,
 *   and PID-reuse risks), and falls back cleanly to direct `spawn` + `killProcessTree` only if Job
 *   Object / attribute-list setup or job-attributed process creation fails before any child executes.
 * @feature subprocess
 * @boundary Spawns and supervises an interactive troubleshooting agent with shell: false.
 * @feature config-writes
 * @boundary Creates and removes a temporary status file for the supervised handoff.
 */
export function startInteractiveHandoff(agent, args = [], opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const spawnFn = opts.spawn || spawn;
  const isTTY = Boolean(opts.isTTY);
  const isProcessStdin = Boolean(opts.isProcessStdin);
  const stdio = opts.stdio ?? 'inherit';
  const env = opts.env || buildSafeHandoffEnv(process.env, { platform });
  const useVerbatim = Boolean(agent?.useCmdBatch || agent?.resolution === 'cmd-batch');

  let active = true;
  let terminated = false;
  let ttyRelinquished = false;
  let supervisionMode = isWin ? 'win32-fallback' : 'posix-fallback';
  let childProc = null;
  let supervisorProc = null;
  let childPgid = null;
  const trackedPosixProcs = new Map();
  let trackTimer = null;

  const stopTracker = () => {
    if (trackTimer) {
      clearInterval(trackTimer);
      trackTimer = null;
    }
  };

  const safePipeClose = (stream, payload = null) => {
    if (!stream) return;
    if (payload && !stream.destroyed && !stream.writableEnded) {
      try {
        stream.write(payload, () => {});
      } catch { /* supervisor pipe already closed */ }
    }
    if (!stream.destroyed && !stream.writableEnded) {
      try {
        stream.end();
      } catch { /* supervisor pipe already closed */ }
    }
  };

  const terminate = () => {
    if (terminated) return;
    terminated = true;
    stopTracker();

    if (isWin) {
      // Killing the Job Object launcher closes hJob -> JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      // immediately terminates the agent and all its descendants in the OS kernel.
      if (supervisorProc && !supervisorProc.killed) {
        try {
          supervisorProc.kill();
        } catch { /* supervisor already exited */ }
      }
      if (childProc && !childProc.killed) {
        try {
          killProcessTree(childProc);
        } catch { /* child already exited */ }
      }
      return;
    }

    // POSIX termination: signal supervisor ctrl pipe, wake if stopped, kill dedicated process group, and reap verified descendants
    if (supervisorProc) {
      safePipeClose(supervisorProc.stdio?.[4], 'TERMINATE\n');
      try {
        supervisorProc.kill('SIGTERM');
      } catch { /* supervisor already exited */ }
      try {
        supervisorProc.kill('SIGCONT');
      } catch { /* supervisor already exited */ }
    }

    const targets = new Map(trackedPosixProcs);
    trackedPosixProcs.clear();
    const rootPid = childPgid || childProc?.pid;
    if (Number.isInteger(rootPid) && rootPid > 0) {
      const { procs } = readPosixProcessTable({ platform });
      for (const [pid, token] of collectPosixDescendantsWithIdentity(rootPid, { platform })) {
        targets.set(pid, token);
      }
      const rootMeta = procs.get(rootPid);
      if (rootMeta?.startToken) targets.set(rootPid, rootMeta.startToken);
    }

    if (Number.isInteger(childPgid) && childPgid > 0) {
      reapPosixProcessGroup(childPgid, { platform });
    }
    reapVerifiedPosixProcs(targets, { platform });
  };

  const runPosixTtySupervised = (pythonBin) => {
    supervisionMode = 'posix-tty-pgrp';
    return new Promise((resolve) => {
      let settled = false;
      let parsedExit = null;
      let parsedErr = null;
      let statusBuf = '';

      const finish = (res) => {
        if (settled) return;
        settled = true;
        active = false;
        stopTracker();
        safePipeClose(supervisorProc?.stdio?.[4]);
        const supervisorCleanlyFinished = Boolean(parsedExit || parsedErr) && !terminated;
        if (!supervisorCleanlyFinished && Number.isInteger(childPgid) && childPgid > 0) {
          reapPosixProcessGroup(childPgid, { platform });
        }
        reapVerifiedPosixProcs(trackedPosixProcs, { platform });
        trackedPosixProcs.clear();
        resolve({ ...res, supervisionMode });
      };

      const stdioArr = Array.isArray(stdio)
        ? [stdio[0] ?? 'inherit', stdio[1] ?? 'inherit', stdio[2] ?? 'inherit', 'pipe', 'pipe']
        : [stdio, stdio, stdio, 'pipe', 'pipe'];

      try {
        supervisorProc = spawnFn(pythonBin, ['-I', '-c', POSIX_TTY_SUPERVISOR_PY, '--', agent.cmd, ...args], {
          stdio: stdioArr,
          shell: false,
          env,
          cwd: opts.cwd,
        });
      } catch (err) {
        finish({ error: err, status: null, signal: null });
        return;
      }

      const statusStream = supervisorProc.stdio?.[3];
      const ctrlStream = supervisorProc.stdio?.[4];
      // Prevent unhandled async EPIPE/stream errors if supervisor exits while parent writes/closes ctrl pipe
      statusStream?.on?.('error', () => {});
      ctrlStream?.on?.('error', () => {});

      const handleStatusLine = (raw) => {
        const line = raw.trim();
        if (!line) return;
        if (line === 'TTY_SUSPENDED') {
          ttyRelinquished = true;
        } else if (line === 'TTY_RESUMED') {
          ttyRelinquished = false;
        } else if (line.startsWith('PGID ')) {
          const parsed = Number(line.slice(5).trim());
          if (Number.isInteger(parsed) && parsed > 0) {
            childPgid = parsed;
            const snapshot = () => {
              for (const [pid, token] of collectPosixDescendantsWithIdentity(childPgid, { platform })) {
                trackedPosixProcs.set(pid, token);
              }
            };
            snapshot();
            trackTimer = setInterval(snapshot, 500);
            trackTimer.unref?.();
          }
        } else if (line.startsWith('EXIT ')) {
          const parts = line.slice(5).trim().split(/\s+/);
          const code = parts[0] && parts[0] !== 'null' ? Number(parts[0]) : null;
          const sig = parts[1] && parts[1] !== 'null' ? parts[1] : null;
          parsedExit = { status: Number.isInteger(code) ? code : null, signal: sig };
        } else if (line.startsWith('ERR ')) {
          parsedErr = new Error(line.slice(4).trim() || `Failed to execute ${agent.cmd}`);
        }
      };

      statusStream?.on('data', (chunk) => {
        statusBuf += chunk.toString('utf8');
        let nl = statusBuf.indexOf('\n');
        while (nl !== -1) {
          handleStatusLine(statusBuf.slice(0, nl));
          statusBuf = statusBuf.slice(nl + 1);
          nl = statusBuf.indexOf('\n');
        }
      });

      supervisorProc.once('error', (err) => finish({ error: err, status: null, signal: null }));
      supervisorProc.once('close', (code, signal) => {
        if (statusBuf.trim()) handleStatusLine(statusBuf);
        if (parsedErr) {
          finish({ error: parsedErr, status: null, signal: null });
        } else if (parsedExit) {
          finish({ error: null, status: parsedExit.status, signal: parsedExit.signal });
        } else {
          finish({ error: null, status: code, signal });
        }
      });

      if (terminated) {
        terminate();
      }
    });
  };

  const runDirectPosix = (useDetachedPgrp) => {
    supervisionMode = useDetachedPgrp ? 'posix-pgrp' : 'posix-fallback';
    return new Promise((resolve) => {
      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        active = false;
        stopTracker();
        if (Number.isInteger(childPgid) && childPgid > 0) {
          reapPosixProcessGroup(childPgid, { platform });
        }
        reapVerifiedPosixProcs(trackedPosixProcs, { platform });
        trackedPosixProcs.clear();
        resolve({ ...res, supervisionMode });
      };

      try {
        childProc = spawnFn(agent.cmd, args, {
          stdio,
          shell: false,
          detached: useDetachedPgrp,
          env,
          cwd: opts.cwd,
        });
      } catch (err) {
        finish({ error: err, status: null, signal: null });
        return;
      }

      if (Number.isInteger(childProc.pid) && childProc.pid > 0) {
        if (useDetachedPgrp) childPgid = childProc.pid;
        const snapshot = () => {
          for (const [pid, token] of collectPosixDescendantsWithIdentity(childProc.pid, { platform })) {
            trackedPosixProcs.set(pid, token);
          }
        };
        snapshot();
        trackTimer = setInterval(snapshot, 500);
        trackTimer.unref?.();
        childProc.once('exit', snapshot);
      }

      childProc.once('error', (err) => finish({ error: err, status: null, signal: null }));
      childProc.once('close', (code, signal) => finish({ error: null, status: code, signal }));

      if (terminated) {
        terminate();
      }
    });
  };

  const runDirectWindows = (fallbackContext = null) => {
    supervisionMode = 'win32-fallback';
    return new Promise((resolve) => {
      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        active = false;
        resolve({ ...res, supervisionMode });
      };

      if (terminated) {
        finish({ error: null, status: null, signal: 'SIGTERM' });
        return;
      }

      try {
        childProc = spawnFn(agent.cmd, args, {
          stdio,
          shell: false,
          env,
          cwd: opts.cwd,
          windowsVerbatimArguments: useVerbatim,
        });
      } catch (err) {
        finish({ error: wrapWindowsFallbackSpawnError(err, fallbackContext), status: null, signal: null });
        return;
      }

      childProc.once('error', (err) =>
        finish({ error: wrapWindowsFallbackSpawnError(err, fallbackContext), status: null, signal: null })
      );
      childProc.once('close', (code, signal) => finish({ error: null, status: code, signal }));

      if (terminated) {
        terminate();
      }
    });
  };

  const runWindowsSupervised = async () => {
    const useWinJob = opts.enableWinJob !== false;
    const psExe = useWinJob ? (opts.powerShellExe ?? resolveWindowsPowerShellExe({ platform, env })) : null;
    if (!psExe) {
      return runDirectWindows();
    }

    let tmpDir = null;
    let statusFile = null;
    try {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-handoff-'));
      statusFile = path.join(tmpDir, 'status.txt');
      fs.writeFileSync(statusFile, '', 'utf8');
    } catch (err) {
      if (tmpDir) {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch { /* best-effort temp dir cleanup on fallback */ }
      }
      return runDirectWindows({ cmd: agent.cmd, fallbackReason: 'status_file_init', helperError: err });
    }

    const commandLine = buildWindowsCommandLine(agent.cmd, args, useVerbatim);
    const specB64 = Buffer.from(
      JSON.stringify({
        cmd: agent.cmd,
        commandLine,
        cwd: typeof opts.cwd === 'string' && opts.cwd ? opts.cwd : '',
      }),
      'utf8'
    ).toString('base64');

    const parentPid = Number.isInteger(opts.parentPid) && opts.parentPid > 0 ? opts.parentPid : process.pid;
    const helperEnv = {
      ...env,
      HM_JOB_SPEC: specB64,
      HM_JOB_PARENT_PID: String(parentPid),
      HM_JOB_STATUS_FILE: statusFile,
    };

    supervisionMode = 'win32-job';

    const helperRes = await new Promise((resolve) => {
      let settled = false;
      const finishHelper = (res) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };

      if (terminated) {
        finishHelper({ spawnError: null, code: null, signal: 'SIGTERM' });
        return;
      }

      try {
        supervisorProc = spawnFn(psExe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', WINDOWS_JOB_LAUNCHER_ENCODED], {
          stdio,
          shell: false,
          windowsHide: !isTTY,
          env: helperEnv,
          cwd: opts.cwd,
        });
      } catch (err) {
        finishHelper({ spawnError: err, code: null, signal: null });
        return;
      }

      supervisorProc.once('error', (err) => finishHelper({ spawnError: err, code: null, signal: null }));
      supervisorProc.once('close', (code, signal) => finishHelper({ spawnError: null, code, signal }));

      if (terminated) {
        terminate();
      }
    });

    const status = parseWindowsJobStatusFile(statusFile);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch { /* best-effort temp dir cleanup after reading status */ }

    if (status.startedPid) {
      childPgid = status.startedPid;
    }

    // Only fall back to direct spawn on confirmed pre-launch failures (helper spawn error or
    // explicit FALLBACK marker written before any child process is created), never on ambiguous status output.
    if (!terminated && !status.startedPid && !status.parentExit && (helperRes.spawnError || status.fallbackReason)) {
      supervisorProc = null;
      return runDirectWindows({
        cmd: agent.cmd,
        fallbackReason: status.fallbackReason,
        helperError: helperRes.spawnError,
      });
    }

    active = false;
    if (status.createError) {
      return {
        error: new Error(`Failed to launch ${agent.cmd} (Win32 error ${status.createError})`),
        status: null,
        signal: null,
        supervisionMode,
      };
    }
    if (status.exitCode !== null) {
      return { error: null, status: status.exitCode, signal: null, supervisionMode };
    }
    return {
      error: helperRes.spawnError || null,
      status: helperRes.code,
      signal: helperRes.signal || (terminated ? 'SIGTERM' : null),
      supervisionMode,
    };
  };

  let promise;
  if (isWin) {
    promise = runWindowsSupervised();
  } else if (isTTY && isProcessStdin) {
    const pythonBin = opts.pythonBin !== undefined ? opts.pythonBin : resolveTrustedPosixPython3({ platform });
    promise = pythonBin ? runPosixTtySupervised(pythonBin) : runDirectPosix(false);
  } else {
    promise = runDirectPosix(true);
  }

  return {
    promise,
    terminate,
    isActive: () => active,
    isTtyRelinquished: () => ttyRelinquished,
    getPid: () => childPgid || childProc?.pid || supervisorProc?.pid || null,
    getSupervisionMode: () => supervisionMode,
  };
}
