# Interactive interface QA

[README](../README.md) › Interactive interface QA

Run one surface with Node 26. On Linux, WSL and macOS, install Python 3 with PTY support.
On Windows, use a host with ConPTY and a C# compiler.

```sh
node scripts/qa-interface-sweep.mjs --only advisor --mode 110x32-color
```

Omit both options for the full sweep. The runner creates a private `interface-qa-*` directory in the current directory.
Open `coverage-ledger.json` for results and `screens.json` for filtered screen captures.
The runner exits with code 1 if a check fails, even if the failure disappears on replay.

Each surface runs at 60×18, 110×32 and 160×45. Each size has three modes.

- `color` uses Unicode and color.
- `plain` sets `NO_COLOR=1`.
- `ascii` uses ASCII icons.

The parent sends the first keystroke through the PTY. The child sends adaptive keys and mouse bytes through the local input handler.
Remote sessions disable mouse hover. The full sweep also runs the sandboxed remote journeys at 140×42.

## Read the ledger

A planned unit ends in one of four states.

- `covered` means the check passed.
- `confirmed` means the same assertion failed again in a fresh sandbox.
- `needs_validation` means replay disagreed or the runner could not establish a reliable result.
- `out_of_scope` names the input mode, item or external operation outside the fixture.

The `outcome` field records the functional check separately. For example, Advisor can save a file and still fail the progress check.
A slow apply or scan needs a changing spinner, a phase and elapsed time after 300 ms.

Menu dispatch checks stop at the selected callback. The mutation journeys check files in the sandbox.
The Windows fixture checks the guided Node.js handoff and the text sent to an isolated clipboard.
It never starts an upgrade or replaces the operator's clipboard.
Discover checks the install preview and cancellation. Doctor checks the diff, applies the fix and uses the backup engine to restore the original bytes.

## Continuous runs

The workflow runs every six hours and on manual dispatch. Only the filing job on `main` can write issues.
It groups matching failures across viewports and operating systems. Each run can create up to three issues and add up to ten comments.
The local command never posts to GitHub.

On the Mac Studio, run the following command from a clone with an `origin/main` remote and a writable `~/src` directory.
Use the command as the long-running process in the local service manager.

```sh
node scripts/qa-interface-loop.mjs
```

The loop checks for a new commit every minute while idle. It repeats the sweep after two hours without a change.
Each run uses a detached worktree under `~/src/hm-interface-*`. The loop removes the checkout and keeps the reports beside it.
Stop the loop with Ctrl+C.
