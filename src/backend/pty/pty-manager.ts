import * as pty from 'node-pty';
import { EventEmitter } from 'events';
import {
  TerminalHistory,
  type ReadTerminalOptions,
  type ReadTerminalResult,
  stripAnsi,
} from './terminal-history.js';
import { getShellLaunch } from './shell-integration.js';

export {
  TerminalHistory,
  type ReadTerminalOptions,
  type ReadTerminalResult,
  stripAnsi,
};

export interface WriteAndWaitResult extends ReadTerminalResult {
  /** `done`: the shell printed the command-finished marker. `running`: it did not within the wait. */
  status: 'done' | 'running';
  exit_code: number | null;
}

/** After the marker, wait this long without output so the new prompt is in the result. */
const SETTLE_MS = 30;
const MAX_SETTLE_MS = 200;
/**
 * Stop waiting when there is no new output for this long and the last line is not finished:
 * most likely a prompt that waits for input (`Name? `, `[y/N] `, a remote shell prompt).
 */
const QUIET_MS = 500;

export interface SessionStatus {
  pid: number;
  cols: number;
  rows: number;
}

export class PtyManager extends EventEmitter {
  private ptyProcess: pty.IPty | null = null;
  private cols = 80;
  private rows = 24;
  private history: TerminalHistory;
  // True when the shell was started with the hook that prints the OSC 133;D marker.
  private hasMarker = false;
  // True after the first marker, which the shell prints before its first prompt.
  private markerSeen = false;

  constructor(history?: TerminalHistory) {
    super();
    this.history = history ?? new TerminalHistory();
    this.history.setScreenSize(this.cols, this.rows);
    this.history.onCommandDone = (exitCode) => {
      this.markerSeen = true;
      this.emit('command_done', exitCode);
    };
  }

  public getHistory(): TerminalHistory {
    return this.history;
  }

  public spawnSession(): SessionStatus {
    if (this.ptyProcess) {
      try {
        this.ptyProcess.kill();
      } catch {
        // Ignore cleanup errors while replacing a session.
      }
      this.ptyProcess = null;
    }

    this.history.reset();

    const shell = process.platform === 'win32'
      ? 'powershell.exe'
      : (process.env.SHELL || '/bin/zsh');
    const launch = getShellLaunch(shell, {
      ...(process.env as Record<string, string>),
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
    });
    this.hasMarker = launch.hasMarker;
    this.markerSeen = false;

    let workingDir = process.env.HOME || '/';
    try {
      workingDir = process.cwd();
    } catch {
      // Fall back when the parent process has an invalid cwd.
    }
    this.ptyProcess = pty.spawn(shell, launch.args, {
      name: 'xterm-256color',
      cols: this.cols,
      rows: this.rows,
      cwd: workingDir,
      env: launch.env,
    });

    const sessionPty = this.ptyProcess;
    sessionPty.onData((data: string) => {
      if (this.ptyProcess !== sessionPty) {
        return;
      }
      this.emit('data', data);
      this.appendRawData(data);
    });

    sessionPty.onExit(({ exitCode, signal }) => {
      if (this.ptyProcess !== sessionPty) {
        return;
      }
      this.emit('exit', { exitCode, signal });
      this.ptyProcess = null;
    });

    return this.getStatus();
  }

  public write(data: string): void {
    this.ptyProcess?.write(data);
  }

  public writeToTerminal(input: string, autoEnter = true): void {
    if (!this.ptyProcess) {
      this.spawnSession();
    }
    const formatted = autoEnter && !/[\r\n]$/.test(input) ? `${input}\n` : input;
    this.write(formatted);
  }

  /**
   * Write input, then wait until the command finishes (OSC 133;D marker), output stops on an unfinished
   * line for QUIET_MS (a prompt that waits for input), or waitMs passes. Returns the output from the line the input was echoed on.
   */
  public writeAndWait(input: string, autoEnter = true, waitMs = 3000): Promise<WriteAndWaitResult> {
    if (!this.ptyProcess) {
      this.spawnSession();
    }
    const startCursor = this.history.getLastLineIndex();
    // The marker of the shell's first prompt can arrive after this write; it is not this command's.
    let skipMarker = this.hasMarker && !this.markerSeen;

    return new Promise((resolve) => {
      let exitCode: number | null = null;
      let done = false;
      let quietTimer: NodeJS.Timeout | undefined;
      let settleTimer: NodeJS.Timeout | undefined;
      let settleCapTimer: NodeJS.Timeout | undefined;

      const finish = () => {
        clearTimeout(deadlineTimer);
        clearTimeout(quietTimer);
        clearTimeout(settleTimer);
        clearTimeout(settleCapTimer);
        this.off('data', onData);
        this.off('command_done', onCommandDone);
        this.off('exit', finish);
        resolve({
          ...this.history.read({ cursor: startCursor }),
          status: done ? 'done' : 'running',
          exit_code: exitCode,
        });
      };
      const armQuiet = () => {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(() => {
          // A silent command (sleep, a build step) leaves the cursor at the start of a line: keep waiting.
          if (!this.history.isCursorAtLineStart()) {
            finish();
          }
        }, QUIET_MS);
      };
      const armSettle = () => {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(finish, SETTLE_MS);
      };
      const onData = () => {
        if (done) {
          armSettle();
        } else {
          armQuiet();
        }
      };
      const onCommandDone = (code: number | null) => {
        if (skipMarker) {
          skipMarker = false;
          return;
        }
        if (done) {
          return;
        }
        done = true;
        exitCode = code;
        clearTimeout(quietTimer);
        armSettle();
        settleCapTimer = setTimeout(finish, MAX_SETTLE_MS);
      };

      const deadlineTimer = setTimeout(finish, Math.max(0, waitMs));
      this.on('data', onData);
      this.on('command_done', onCommandDone);
      this.on('exit', finish);
      armQuiet();
      this.writeToTerminal(input, autoEnter);
    });
  }

  public readTerminal(options: ReadTerminalOptions = {}): ReadTerminalResult {
    return this.history.read(options);
  }

  public appendRawData(data: string): void {
    this.history.append(data);
  }

  public resize(cols: number, rows: number): void {
    this.cols = Math.max(10, cols);
    this.rows = Math.max(5, rows);
    this.history.setScreenSize(this.cols, this.rows);
    if (this.ptyProcess) {
      try {
        this.ptyProcess.resize(this.cols, this.rows);
      } catch {
        // Ignore resize while the PTY is transitioning.
      }
    }
  }

  public getStatus(): SessionStatus {
    return {
      pid: this.ptyProcess?.pid ?? -1,
      cols: this.cols,
      rows: this.rows,
    };
  }

  public destroy(): void {
    if (this.ptyProcess) {
      try {
        this.ptyProcess.kill();
      } catch {
        // Ignore errors during cleanup
      }
      this.ptyProcess = null;
    }
  }
}
