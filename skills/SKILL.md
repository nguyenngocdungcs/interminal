---
name: interminal
description: Guidelines for operating the Interminal interactive terminal companion, handling long-running tasks, reading terminal output efficiently with cursor, and managing interactive prompts and sensitive commands.
---

# Interminal Guidelines

### 🛠️ Quick Tools Overview
- **`tab_list`**: List all active terminal tabs with numeric `id` and `title`.
- **`tab_create`**: Create a new standalone terminal tab (optional `title`). Returns `{ tab: { id, title } }`.
- **`tab_close`**: Close a tab by its required numeric `tabId`.
- **`tab_rename`**: Rename a tab given its required numeric `tabId` and `title`.
- **`terminal_write`**: Send commands, interactive inputs, or control characters (e.g. `\x03` with `auto_enter: false` for `Ctrl+C`) to a specific `tabId` (required integer). Defaults to `auto_enter: true`. It waits and returns the output: `{ text, cursor, has_more, status, exit_code }`. Optional `wait_ms` (default 3000, or 500 with `auto_enter: false`).
- **`terminal_read`**: Read cleaned plain-text terminal output from a specific `tabId` (required integer). Always pass `cursor` from previous calls. Use it only when `terminal_write` returned `status: "running"` or `has_more: true`.

### 0. When to Use Interminal
- When the user says "use interminal", "do it using interminal", or signals that they want commands executed via the Interminal web terminal, **use Interminal MCP tools (`terminal_write`/`terminal_read`/`tab_create`) instead of the native Hermes `terminal` tool** for all command execution.
- The native `terminal` tool runs commands invisibly in a server-side shell. Interminal runs them in a visible PTY the user can watch and interact with. Prefer Interminal when the user wants to see output live or when commands need interactive input (SSH passwords, `sudo` prompts, menu selections).

### 1. Opening the Web Companion
- When the user asks to open Interminal, open `http://localhost:3010` using the agent environment's built-in browser (e.g., the **Preview pane** in Hermes).

### 2. Multi-Tab Session Management
- **Explicit `tabId`:** All `terminal_write` and `terminal_read` calls require `tabId` (0-indexed integer: `0`, `1`, `2`...).
- **Concurrent Tasks:** Use `tab_create` to spawn a dedicated tab for persistent dev servers or long-running jobs so main tab remains available.

### 3. Running Commands (Read the `terminal_write` Result First)
- `terminal_write` returns the output from the line the input was echoed on. Most commands need no `terminal_read`.
- **`status: "done"`**: The command finished. `exit_code` is its exit code (`0` = success, `130` = stopped with Ctrl+C).
- **`status: "running"`**: The command did not finish within `wait_ms`, or it waits for input.
  - If the output ends with a question or prompt (e.g. `Name? `, `[y/N]`), answer with `terminal_write`.
  - Otherwise, continue with `terminal_read` from the returned `cursor`.
- **`has_more: true`**: The output is longer than one page. Continue with `terminal_read` from the returned `cursor`.
- **Long jobs:** Pass a larger `wait_ms` (max 60000) when you expect the command to take longer and want the result in one call.
- **No exit code inside ssh, REPLs, or other shells:** Only the local zsh/bash tab reports `status: "done"`. In other shells `status` stays `"running"`; check that the shell prompt is back at the end of `text`.

### 4. Reading Output (Always Use Cursor)
- **Always provide `cursor`:** Always pass the `cursor` index returned by the previous `terminal_read` call (e.g., `{"tabId": 0, "cursor": 42}`).
- **Avoid context bloat:** Reading without a cursor returns the entire terminal buffer history for that tab, which wastes context window tokens.
- **Read in chunks:** When `has_more: true` in the read result, keep reading with an incremented cursor until `has_more: false`. Do not assume the first read captured everything.
- **Detecting command completion:** `terminal_read` has no `status`. You can know whether a command is finished running by checking the end of the `terminal_read` response. When the shell prompt reappears at the end (e.g., `"username@macbook % "`, `user@host:~$ `, or ending with `% ` / `$ `), execution is completed. If the shell prompt has not returned yet, simply read again until the prompt appears.

### 5. SSH Workflow (Remote Commands)
- **Pattern**: `terminal_write(tabId, "ssh host")` to connect, then read to confirm the prompt is back before sending further commands.
- **Self-contained commands**: Once connected, run commands via `terminal_write(tabId, "command")` on the remote server. Use `&&` chains for multi-step; avoid interactive prompts (sudo, menus, password-dependent flags). Non-interactive SSH keys make this work; if the server asks for a password, stop and notify the user.
- **Prompt confirmation**: After sending commands, inspect the `terminal_write` result (and `terminal_read` output if needed). Confirm the shell prompt has returned at the end before sending the next command. Do not send more commands until the prompt confirms completion.
- **Reading long output**: Commands that produce a lot of output (e.g., `cat` large files, `docker logs`, long listings) may span several buffer pages. Read in chunks by following `cursor` from each read until `has_more: false`.
- **Commands needing interaction** (sudo, menu selections, input loops): send each answer with a separate `terminal_write` and read the next question from its result. Use `auto_enter: false` for single keystrokes.

### 6. Handling Long-Running Tasks
- **Check completion via prompt:** Check `terminal_read` with the latest `cursor` to see if the shell prompt (e.g., `"username@macbook % "`, `$ `) has reappeared at the end of the output.
- **Progress output that redraws in place** (`docker build`, `npm install`, `pip`, progress bars, spinners): `terminal_read` returns the latest state as the screen shows it, not every frame. The returned `cursor` is the last line, so a read from it shows only that line and new lines. Lines above it that were redrawn (e.g. `[+] Building 9.0s (3/6)`, the % of earlier steps) are not shown again. To check progress:
  1. Before you run the command, call `terminal_read` and keep its `cursor` as the start cursor.
  2. While the command runs, read from the start cursor each time. You get the full progress block in its latest state, with no duplicates.
  3. When the prompt is back, continue with the `cursor` from the last read as usual.
- **Silent / Background tasks:** If no new output appears and the prompt has not returned yet, do not send additional commands. Re-read with `terminal_read` until the prompt or new output arrives.
- **Still no progress:** If there are still no signs of completion after multiple reads, stop, notify the user to inspect the state, and let them provide confirmation before taking any further action.

### 7. Sensitive & Destructive Commands
- **Ask for confirmation first:** Before executing any destructive, irreversible, or high-impact commands (e.g., `rm -rf`, `sudo`, `git push --force`, `git reset --hard`, modifying system configurations, killing arbitrary processes, dropping databases), **always ask the user for explicit permission** before sending the command with `terminal_write`.
- **State the intent & command:** Present the exact command line and explain what it does when asking for confirmation.


### 8. Password & Unknown Prompts
- If the terminal asks for a password (e.g., `sudo`, SSH passphrase) or information you do not have, **stop immediately**.
- Notify the user so they can provide the input directly via the terminal or web companion. Do not attempt to guess or send arbitrary inputs.
