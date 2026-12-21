#!/usr/bin/env python3
"""Real POSIX OS PTY terminal-emulator test driver for harness-mgr (#651).

Runs a scripted interactive scenario against a real pty.openpty() slave TTY,
tracking termios raw-mode transitions, TIOCSWINSZ / SIGWINCH resize bursts,
split multi-byte UTF-8 input, bracketed paste, SGR 1006 mouse events, and
virtual VT screen rows without any third-party packages.
"""

import base64
import codecs
from contextlib import suppress
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import time
import unicodedata


def char_display_width(ch):
    code = ord(ch)
    if code < 32 or code == 127:
        return 0
    if unicodedata.combining(ch):
        return 0
    if unicodedata.east_asian_width(ch) in ("W", "F"):
        return 2
    return 1


class VtScreen:
    """Lightweight VT100/xterm cursor-grid emulator for verifying live TUI frames."""

    def __init__(self, cols, rows):
        self.cols = max(1, int(cols))
        self.rows = max(1, int(rows))
        self.grid = {}
        self.cur_row = 1
        self.cur_col = 1
        self._decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self._state = "text"
        self._csi_buf = []
        self._osc_esc = False
        self.full_redraw_count = 0
        self.last_full_redraw_max_width = 0
        self.last_full_redraw_rows = {}

    def resize(self, cols, rows):
        self.cols = max(1, int(cols))
        self.rows = max(1, int(rows))
        self.cur_row = max(1, min(self.cur_row, self.rows))
        self.cur_col = max(1, min(self.cur_col, self.cols))

    def _ensure_row(self, row_num):
        row = self.grid.get(row_num)
        if row is None:
            row = [" "] * self.cols
            self.grid[row_num] = row
        elif len(row) < self.cols:
            row.extend([" "] * (self.cols - len(row)))
        return row

    def _clear_screen(self):
        self.grid.clear()
        self.cur_row = 1
        self.cur_col = 1

    def _clear_eol(self):
        row = self._ensure_row(self.cur_row)
        start = max(0, self.cur_col - 1)
        for i in range(start, len(row)):
            row[i] = " "

    def _snapshot_full_redraw(self):
        self.full_redraw_count += 1
        snap = {}
        max_w = 0
        for r in range(1, self.rows + 1):
            text = self.row_text(r)
            snap[r] = text
            stripped = text.rstrip()
            if stripped:
                w = sum(char_display_width(ch) for ch in stripped)
                if w > max_w:
                    max_w = w
        self.last_full_redraw_rows = snap
        self.last_full_redraw_max_width = max_w

    def _handle_csi(self, params_str, final_ch):
        if final_ch in ("H", "f"):
            parts = params_str.split(";") if params_str else []
            r = int(parts[0]) if len(parts) >= 1 and parts[0].isdigit() else 1
            c = int(parts[1]) if len(parts) >= 2 and parts[1].isdigit() else 1
            self.cur_row = max(1, min(r, self.rows))
            self.cur_col = max(1, min(c, self.cols))
            return
        if final_ch == "J":
            mode = int(params_str) if params_str.isdigit() else 0
            if mode in (2, 3):
                self._clear_screen()
            elif mode == 0:
                self._clear_eol()
                for r in list(self.grid.keys()):
                    if r > self.cur_row:
                        del self.grid[r]
            return
        if final_ch == "K":
            mode = int(params_str) if params_str.isdigit() else 0
            if mode == 0:
                self._clear_eol()
            elif mode == 2:
                self.grid[self.cur_row] = [" "] * self.cols
            return
        if final_ch == "C":
            n = int(params_str) if params_str.isdigit() else 1
            self.cur_col = min(self.cols, self.cur_col + max(1, n))
            return
        if final_ch == "D":
            n = int(params_str) if params_str.isdigit() else 1
            self.cur_col = max(1, self.cur_col - max(1, n))
            return
        if final_ch == "A":
            n = int(params_str) if params_str.isdigit() else 1
            self.cur_row = max(1, self.cur_row - max(1, n))
            return
        if final_ch == "B":
            n = int(params_str) if params_str.isdigit() else 1
            self.cur_row = min(self.rows, self.cur_row + max(1, n))
            return
        if final_ch == "G":
            n = int(params_str) if params_str.isdigit() else 1
            self.cur_col = max(1, min(self.cols, n))
            return
        if final_ch == "l" and params_str == "?2026":
            self._snapshot_full_redraw()

    def feed(self, raw_bytes):
        if not raw_bytes:
            return
        text = self._decoder.decode(raw_bytes)
        for ch in text:
            if self._state == "text":
                if ch == "\x1b":
                    self._state = "esc"
                elif ch == "\r":
                    self.cur_col = 1
                elif ch == "\n":
                    self.cur_row = min(self.rows, self.cur_row + 1)
                    self.cur_col = 1
                elif ch == "\b":
                    self.cur_col = max(1, self.cur_col - 1)
                elif ord(ch) >= 32 and ch != "\x7f":
                    w = char_display_width(ch)
                    if w == 0:
                        continue
                    if 1 <= self.cur_row <= self.rows and 1 <= self.cur_col <= self.cols:
                        row = self._ensure_row(self.cur_row)
                        idx = self.cur_col - 1
                        row[idx] = ch
                        if w == 2 and idx + 1 < self.cols:
                            row[idx + 1] = ""
                    self.cur_col = min(self.cols + 1, self.cur_col + w)
            elif self._state == "esc":
                if ch == "[":
                    self._state = "csi"
                    self._csi_buf = []
                elif ch == "]":
                    self._state = "osc"
                    self._osc_esc = False
                elif ch in ("(", ")", "*", "+"):
                    self._state = "charset"
                else:
                    self._state = "text"
            elif self._state == "charset":
                self._state = "text"
            elif self._state == "csi":
                code = ord(ch)
                if 0x40 <= code <= 0x7E:
                    self._handle_csi("".join(self._csi_buf), ch)
                    self._state = "text"
                else:
                    self._csi_buf.append(ch)
            elif self._state == "osc":
                if self._osc_esc:
                    self._osc_esc = False
                    if ch == "\\":
                        self._state = "text"
                elif ch == "\x07":
                    self._state = "text"
                elif ch == "\x1b":
                    self._osc_esc = True

    def row_text(self, row_num):
        row = self.grid.get(row_num)
        if not row:
            return ""
        return "".join(row[: self.cols])

    def all_rows(self):
        return [self.row_text(r) for r in range(1, self.rows + 1)]

    def has_text(self, needle):
        if not needle:
            return True
        return any(needle in self.row_text(r) for r in range(1, self.rows + 1))

    def find_text_col(self, row_num, needle):
        """Return 1-based terminal display column of the midpoint of needle on row_num, or None."""
        row = self.grid.get(row_num)
        if not row or not needle:
            return None
        col_map = []
        chars = []
        for idx in range(min(self.cols, len(row))):
            cell = row[idx]
            if cell == "":
                continue
            chars.append(cell)
            col_map.append(idx + 1)
        joined = "".join(chars)
        pos = joined.find(needle)
        if pos == -1:
            return None
        mid = min(len(col_map) - 1, pos + max(0, len(needle) // 2))
        return col_map[mid]

    def max_visible_row_width(self):
        max_w = 0
        for r in range(1, self.rows + 1):
            stripped = self.row_text(r).rstrip()
            if not stripped:
                continue
            w = sum(char_display_width(ch) for ch in stripped)
            if w > max_w:
                max_w = w
        return max_w


def write_all(fd, data):
    view = memoryview(data)
    written = 0
    while written < len(view):
        n = os.write(fd, view[written:])
        if n <= 0:
            raise OSError("short write to PTY master")
        written += n


def mouse_flags(raw):
    click = b"\x1b[?1000h\x1b[?1006h"
    hover = b"\x1b[?1003h\x1b[?1006h"
    reset = b"\x1b[?1003l\x1b[?1000l\x1b[?1006l"
    # The TUI also resets before enabling. Only the reset after the last
    # enable and before leaving the alternate screen counts as teardown.
    last_on = -1
    last_frame = raw.rfind(b"\x1b[?2026h")
    end = raw.rfind(b"\x1b[?1049l")
    first_frame = raw.find(b"\x1b[?2026h")
    # Injected motion reaches stdin even if a later command cancelled
    # tracking. DECSET/DECRST can change several modes in one command.
    tracking = {b"9", b"1000", b"1002", b"1003"}
    encoding = {b"1005", b"1006", b"1015", b"1016"}
    active = set()
    for command in re.finditer(rb"\x1b\[\?([0-9;]+)([hl])", raw):
        for param in command[1].split(b";"):
            mode = param.lstrip(b"0")
            if mode not in tracking and mode not in encoding:
                continue
            enable = command[2] == b"h"
            if enable:
                last_on = command.start()
            if command.end() <= first_frame:
                # Treat each group as one terminal setting. A reset can
                # cancel tracking even if it names another protocol.
                active.difference_update(tracking if mode in tracking else encoding)
                if enable:
                    active.add(mode)
    # Require both the exact startup sequence and the effective mode.
    click_on = active == {b"1000", b"1006"} and raw.find(click, 0, first_frame) >= 0
    hover_on = active == {b"1003", b"1006"} and raw.find(hover, 0, first_frame) >= 0
    return {
        "sawMouseOn": click_on or hover_on,
        "sawClickOn": click_on,
        "sawHoverOn": hover_on,
        "sawMouseOff": end >= 0 and raw.rfind(reset, 0, end) > max(last_on, last_frame),
    }


def run_plan(plan):
    argv = plan["argv"]
    cwd = plan.get("cwd") or os.getcwd()
    initial_cols = int(plan.get("initialCols", 100))
    initial_rows = int(plan.get("initialRows", 30))
    step_s = float(plan.get("stepTimeoutSec", 30.0))
    steps = plan.get("steps", [])

    master_fd, slave_fd = pty.openpty()
    proc = None
    buf = bytearray()
    screen = VtScreen(initial_cols, initial_rows)
    step_results = []
    timed_out = False
    initial_echo = False
    initial_canon = False
    raw_mode_entered = False
    restored_echo = False
    restored_canon = False
    rendered_initial = False

    def drain(duration, stop_fn=None):
        end = time.monotonic() + duration
        while True:
            if stop_fn is not None and stop_fn():
                return True
            rem = end - time.monotonic()
            if rem <= 0:
                return bool(stop_fn()) if stop_fn is not None else False
            try:
                r, _, _ = select.select([master_fd], [], [], min(0.03, rem))
            except OSError:
                break
            if r:
                try:
                    chunk = os.read(master_fd, 4096)
                except OSError:
                    time.sleep(0.01)
                    break
                if not chunk:
                    time.sleep(0.01)
                    break
                buf.extend(chunk)
                screen.feed(chunk)
                if stop_fn is not None and stop_fn():
                    return True
        return bool(stop_fn()) if stop_fn is not None else False

    def in_raw_mode():
        lflag = termios.tcgetattr(slave_fd)[3]
        return not (lflag & (termios.ICANON | termios.ECHO))

    def has_initial_frame():
        idx = buf.find(b"\x1b[?1049h")
        if idx == -1:
            return False
        end = buf.find(b"\x1b[?2026l", idx)
        if end == -1:
            return False
        return screen.has_text("Installed") or screen.has_text("Harness Manager")

    def is_main_screen_restored(modal_title):
        if modal_title and screen.has_text(modal_title):
            return False
        if screen.has_text("Preferences") or screen.has_text("Activity & Notices"):
            return False
        footer = screen.row_text(screen.rows)
        if ("actions" in footer) and ("commands" in footer) and ("quit" in footer):
            return True
        return ("dismiss" in footer) and (not screen.has_text("Close")) and (not screen.has_text("close"))

    def set_pty_size(cols, rows):
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        screen.resize(cols, rows)
        if proc is not None and proc.poll() is None:
            # The child can exit between poll() and this resize notification.
            with suppress(OSError):
                os.kill(proc.pid, signal.SIGWINCH)

    def wait_for_resized_frame(target_cols, target_rows, min_line_len, start_offset):
        def ready():
            if screen.cols != target_cols or screen.rows != target_rows:
                return False
            if screen.has_text("Too small"):
                return False
            if len(buf) <= start_offset:
                return False
            chunk = bytes(buf[start_offset:])
            if b"\x1b[2J" not in chunk or b"\x1b[?2026l" not in chunk:
                return False
            return screen.max_visible_row_width() >= min_line_len

        deadline = time.monotonic() + step_s
        while not ready() and proc.poll() is None and time.monotonic() < deadline:
            set_pty_size(target_cols, target_rows)
            drain(0.6, ready)
        return ready()

    try:
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", initial_rows, initial_cols, 0, 0))
        initial_lflag = termios.tcgetattr(slave_fd)[3]
        initial_echo = bool(initial_lflag & termios.ECHO)
        initial_canon = bool(initial_lflag & termios.ICANON)

        proc = subprocess.Popen(
            argv,
            stdin=slave_fd,
            stdout=slave_fd,
            stderr=slave_fd,
            cwd=cwd,
            env=os.environ.copy(),
            start_new_session=True,
            close_fds=True,
        )

        for idx, step in enumerate(steps):
            stype = step["type"]
            rec = {"index": idx, "type": stype, "ok": True}
            if proc.poll() is not None and stype != "exit_wait":
                rec["ok"] = False
                rec["error"] = f"process exited early with code {proc.returncode}"
                step_results.append(rec)
                break

            if stype == "wait_initial":
                ok = drain(step_s, lambda: has_initial_frame() and in_raw_mode())
                rendered_initial = has_initial_frame()
                if rendered_initial:
                    raw_mode_entered = in_raw_mode()
                    drain(0.15)
                rec["ok"] = bool(ok and rendered_initial and raw_mode_entered)
                rec["renderedInitial"] = rendered_initial
                rec["rawModeEntered"] = raw_mode_entered

            elif stype == "resize":
                t_cols = int(step["cols"])
                t_rows = int(step["rows"])
                min_len = int(step.get("minLineLen", max(40, t_cols - 6)))
                start_offset = len(buf)
                set_pty_size(t_cols, t_rows)
                ok = wait_for_resized_frame(t_cols, t_rows, min_len, start_offset)
                actual_rows, actual_cols = struct.unpack(
                    "HHHH", fcntl.ioctl(slave_fd, termios.TIOCGWINSZ, b"\x00" * 8)
                )[:2]
                rec["ok"] = bool(ok and proc.poll() is None)
                rec["actualCols"] = actual_cols
                rec["actualRows"] = actual_rows
                rec["maxVisibleWidth"] = screen.max_visible_row_width()

            elif stype == "sigwinch_storm":
                sizes = step.get("sizes", [])
                delay_s = max(0.001, float(step.get("delayMs", 10)) / 1000.0)
                final_cols = int(step["finalCols"])
                final_rows = int(step["finalRows"])
                min_len = int(step.get("minLineLen", max(40, final_cols - 6)))
                saw_too_small = False
                applied = 0
                for pair in sizes:
                    c, r = int(pair[0]), int(pair[1])
                    set_pty_size(c, r)
                    applied += 1
                    drain(delay_s)
                    if screen.has_text("Too small"):
                        saw_too_small = True
                    if proc.poll() is not None:
                        break
                start_offset = len(buf)
                set_pty_size(final_cols, final_rows)
                ok = wait_for_resized_frame(final_cols, final_rows, min_len, start_offset)
                actual_rows, actual_cols = struct.unpack(
                    "HHHH", fcntl.ioctl(slave_fd, termios.TIOCGWINSZ, b"\x00" * 8)
                )[:2]
                rec["ok"] = bool(ok and proc.poll() is None and actual_cols == final_cols and actual_rows == final_rows)
                rec["appliedCount"] = applied
                rec["sawTooSmall"] = saw_too_small
                rec["stuckTooSmall"] = screen.has_text("Too small")
                rec["actualCols"] = actual_cols
                rec["actualRows"] = actual_rows
                rec["maxVisibleWidth"] = screen.max_visible_row_width()

            elif stype == "write":
                data = step["text"].encode("utf-8")
                write_all(master_fd, data)
                drain(float(step.get("settleMs", 40)) / 1000.0)

            elif stype == "write_chunks":
                delay_s = max(0.0, float(step.get("delayMs", 15)) / 1000.0)
                chunks_b64 = step.get("chunksB64", [])
                for b64 in chunks_b64:
                    write_all(master_fd, base64.b64decode(b64))
                    if delay_s > 0:
                        drain(delay_s)
                drain(float(step.get("settleMs", 60)) / 1000.0)
                rec["chunksWritten"] = len(chunks_b64)

            elif stype == "bracketed_paste":
                payload_bytes = step["payload"].encode("utf-8")
                full = b"\x1b[200~" + payload_bytes + b"\x1b[201~"
                chunk_size = max(1, int(step.get("chunkSize", 3)))
                delay_s = max(0.0, float(step.get("delayMs", 10)) / 1000.0)
                chunks = [full[i : i + chunk_size] for i in range(0, len(full), chunk_size)]
                for ch in chunks:
                    write_all(master_fd, ch)
                    if delay_s > 0:
                        drain(delay_s)
                drain(float(step.get("settleMs", 80)) / 1000.0)
                rec["chunksWritten"] = len(chunks)

            elif stype == "hover_chip":
                col = None
                for label in step["labels"]:
                    col = screen.find_text_col(1, label)
                    if col is not None:
                        break
                rec["ok"] = col is not None
                if col:
                    write_all(master_fd, f"\x1b[<35;{col};1M".encode("ascii"))

            elif stype == "wait_discover":
                # In the fixed ASCII layout, the list starts beside Categories.
                # A modal owns the footer and suppresses the main view's help.
                def matches():
                    title = screen.row_text(3)
                    footer = screen.row_text(screen.rows)
                    return ("Discover" in title and " 1/" in title and "| > " in screen.row_text(7)
                            and step["contains"] in footer)
                rec["ok"] = drain(step_s, matches)
                rec["contains"] = step["contains"]

            elif stype == "sgr_mouse_click_text":
                row_num = int(step["row"])
                needle = step["text"]
                col = screen.find_text_col(row_num, needle)
                if col is None:
                    rec["ok"] = False
                    rec["error"] = f"text {needle!r} not found on row {row_num}: {screen.row_text(row_num)!r}"
                else:
                    btn = int(step.get("btn", 0))
                    press_seq = f"\x1b[<{btn};{col};{row_num}M".encode("ascii")
                    rel_seq = f"\x1b[<{btn};{col};{row_num}m".encode("ascii")
                    delay_s = max(0.0, float(step.get("delayMs", 10)) / 1000.0)
                    if step.get("split", False):
                        mid = max(1, len(press_seq) // 2)
                        write_all(master_fd, press_seq[:mid])
                        drain(delay_s)
                        write_all(master_fd, press_seq[mid:])
                        drain(delay_s)
                        mid_r = max(1, len(rel_seq) // 2)
                        write_all(master_fd, rel_seq[:mid_r])
                        drain(delay_s)
                        write_all(master_fd, rel_seq[mid_r:])
                    else:
                        write_all(master_fd, press_seq + rel_seq)
                    drain(float(step.get("settleMs", 80)) / 1000.0)
                    rec["col"] = col
                    rec["row"] = row_num

            elif stype == "sgr_mouse":
                btn = int(step["btn"])
                col = int(step["col"])
                row_num = int(step["row"])
                suffix = "m" if step.get("release", False) else "M"
                seq = f"\x1b[<{btn};{col};{row_num}{suffix}".encode("ascii")
                delay_s = max(0.0, float(step.get("delayMs", 10)) / 1000.0)
                if step.get("split", False):
                    mid = max(1, len(seq) // 2)
                    write_all(master_fd, seq[:mid])
                    drain(delay_s)
                    write_all(master_fd, seq[mid:])
                else:
                    write_all(master_fd, seq)
                drain(float(step.get("settleMs", 60)) / 1000.0)
                rec["col"] = col
                rec["row"] = row_num

            elif stype == "wait_screen":
                needle = step["contains"]
                absent = bool(step.get("absent", False))
                timeout_s = float(step.get("timeoutSec", step_s))
                pred = (lambda: not screen.has_text(needle)) if absent else (lambda: screen.has_text(needle))
                ok = drain(timeout_s, pred)
                rec["ok"] = bool(ok)
                rec["contains"] = needle
                rec["absent"] = absent
                if not ok:
                    rec["screenSnapshot"] = screen.all_rows()

            elif stype == "wait_main_restored":
                modal_title = step.get("modalTitle", "")
                timeout_s = float(step.get("timeoutSec", step_s))
                ok = drain(timeout_s, lambda: is_main_screen_restored(modal_title))
                rec["ok"] = bool(ok)
                if not ok:
                    rec["screenSnapshot"] = screen.all_rows()

            elif stype == "assert_alive":
                wait_s = float(step.get("waitMs", 150)) / 1000.0
                drain(wait_s)
                alive = proc.poll() is None
                forbidden = step.get("forbidTexts", [])
                leaked = [t for t in forbidden if screen.has_text(t)]
                rec["ok"] = bool(alive and not leaked)
                rec["alive"] = alive
                rec["leakedTexts"] = leaked

            elif stype == "signal":
                sig_name = step["name"]
                sig_num = getattr(signal, sig_name)
                try:
                    os.kill(proc.pid, sig_num)
                except OSError as exc:
                    rec["ok"] = False
                    rec["error"] = str(exc)

            elif stype == "exit_wait":
                pass

            else:
                rec["ok"] = False
                rec["error"] = f"unknown step type: {stype}"

            step_results.append(rec)

        exit_deadline = time.monotonic() + step_s
        while proc.poll() is None:
            rem = exit_deadline - time.monotonic()
            if rem <= 0:
                timed_out = True
                # Reap the child even if its process group already exited.
                with suppress(OSError):
                    os.killpg(proc.pid, signal.SIGKILL)
                proc.wait(timeout=2.0)
                break
            drain(min(0.1, rem))
        drain(0.25)

        after_lflag = termios.tcgetattr(slave_fd)[3]
        restored_echo = bool(after_lflag & termios.ECHO)
        restored_canon = bool(after_lflag & termios.ICANON)
        final_rows, final_cols = struct.unpack(
            "HHHH", fcntl.ioctl(slave_fd, termios.TIOCGWINSZ, b"\x00" * 8)
        )[:2]
    finally:
        if proc is not None and proc.poll() is None:
            # A vanished process group must not prevent closing the PTY.
            with suppress(OSError):
                os.killpg(proc.pid, signal.SIGKILL)
        for fd in (slave_fd, master_fd):
            # Close both ends independently, even if one is already closed.
            with suppress(OSError):
                os.close(fd)

    raw_out = bytes(buf)
    return {
        "exitCode": proc.returncode if proc is not None else None,
        "timedOut": timed_out,
        "renderedInitial": rendered_initial,
        "initialEcho": initial_echo,
        "initialCanon": initial_canon,
        "rawModeEntered": raw_mode_entered,
        "restoredEcho": restored_echo,
        "restoredCanon": restored_canon,
        "finalCols": final_cols,
        "finalRows": final_rows,
        "sawAltEnter": b"\x1b[?1049h" in raw_out,
        "sawAltExit": b"\x1b[?1049l" in raw_out,
        "sawCursorHide": b"\x1b[?25l" in raw_out,
        "sawCursorRestore": b"\x1b[?25h" in raw_out,
        **mouse_flags(raw_out),
        "sawBracketedPasteOn": b"\x1b[?2004h" in raw_out,
        "sawBracketedPasteOff": b"\x1b[?2004l" in raw_out,
        "sawOscProgressClear": b"\x1b]9;4;0" in raw_out,
        "sawOscProgressAny": b"\x1b]9;4;" in raw_out,
        "stepResults": step_results,
        "screenRows": screen.all_rows(),
        "outputB64": base64.b64encode(raw_out).decode("ascii"),
    }


def main():
    if len(sys.argv) != 2:
        sys.stderr.write("Usage: posix-pty-driver.py <plan.json>\n")
        sys.exit(2)
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        plan = json.load(fh)
    result = run_plan(plan)
    sys.stdout.write(json.dumps(result))
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
