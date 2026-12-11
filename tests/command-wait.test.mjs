import assert from 'node:assert/strict';
import { TerminalHistory } from '../src/backend/pty/terminal-history.js';
import { PtyManager } from '../src/backend/pty/pty-manager.js';

console.log('--- Starting command wait tests ---');

// 1. TerminalHistory reads OSC 133;D markers, also when a chunk cuts them, and does not show them.
{
  const history = new TerminalHistory();
  const codes = [];
  history.onCommandDone = (code) => codes.push(code);
  history.append('out\r\n\x1b]133;D;0\x07prompt % ');
  history.append('false\r\n\x1b]13');
  history.append('3;D;1\x1b\\prompt % ');
  history.append('\x1b]133;D\x07');
  history.append('\x1b]0;window title\x07');
  assert.deepEqual(codes, [0, 1, null]);
  assert.equal(history.read().text, 'out\nprompt % false\nprompt %');
  assert.equal(history.getLastLineIndex(), 2);
  assert.equal(history.isCursorAtLineStart(), false);
  console.log('[ok] OSC 133;D parsing');
}

const pty = new PtyManager();
pty.spawnSession();

async function timed(...args) {
  const start = Date.now();
  const result = await pty.writeAndWait(...args);
  return { ...result, ms: Date.now() - start };
}

// 2. A quick command returns at once with its output and exit code.
{
  const result = await timed('echo "QUICK_$((40 + 2))"');
  assert.equal(result.status, 'done');
  assert.equal(result.exit_code, 0);
  assert.ok(result.text.includes('QUICK_42'), result.text);
  assert.ok(result.ms < 2000, `took ${result.ms}ms`);
  console.log(`[ok] quick command (${result.ms}ms)`);
}

// 3. The exit code of a failed command.
{
  const result = await timed('ls /interminal-does-not-exist');
  assert.equal(result.status, 'done');
  assert.notEqual(result.exit_code, 0);
  console.log('[ok] exit code of a failed command');
}

// 4. A silent command is not taken as finished or as waiting for input.
{
  const result = await timed('sleep 1.2; echo "SLEPT"', true, 5000);
  assert.equal(result.status, 'done');
  assert.ok(result.text.includes('SLEPT'), result.text);
  assert.ok(result.ms >= 1100, `took ${result.ms}ms`);
  console.log(`[ok] silent command waits for the marker (${result.ms}ms)`);
}

// 5. A command that runs longer than wait_ms returns as running; Ctrl+C then finishes it.
{
  const running = await timed('sleep 5', true, 800);
  assert.equal(running.status, 'running');
  assert.equal(running.exit_code, null);
  assert.ok(running.ms < 1500, `took ${running.ms}ms`);
  const stopped = await timed('\x03', false);
  assert.equal(stopped.status, 'done');
  assert.equal(stopped.exit_code, 130);
  console.log('[ok] wait_ms timeout and Ctrl+C');
}

// 6. A prompt that waits for input returns early, and each answer returns the next question.
{
  const first = await timed('node scripts/prompt.js', true, 5000);
  assert.equal(first.status, 'running');
  assert.ok(first.text.includes('What is your name?'), first.text);
  assert.ok(first.ms < 2000, `took ${first.ms}ms`);
  const second = await timed('Alice', true, 5000);
  assert.equal(second.status, 'running');
  assert.ok(second.text.includes('How old are you?'), second.text);
  const last = await timed('30', true, 5000);
  assert.equal(last.status, 'done');
  assert.equal(last.exit_code, 0);
  assert.ok(last.text.includes('Your name is Alice and you are 30 years old.'), last.text);
  console.log('[ok] interactive prompt');
}

// 7. wait_ms 0 returns at once.
{
  const result = await timed('echo "NO_WAIT"', true, 0);
  assert.equal(result.status, 'running');
  assert.ok(result.ms < 200, `took ${result.ms}ms`);
  console.log('[ok] wait_ms 0');
}

pty.destroy();
console.log('--- All command wait tests passed ---');
process.exit(0);
