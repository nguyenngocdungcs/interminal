import assert from 'node:assert/strict';
import { PtyManager, stripAnsi } from '../src/backend/pty/pty-manager.js';
import { TerminalHistory } from '../src/backend/pty/terminal-history.js';

async function waitForOutput(manager, predicate, cursor = 0, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let currentCursor = cursor;
  let accumulatedText = '';
  while (Date.now() < deadline) {
    const result = manager.readTerminal({ cursor: currentCursor });
    if (result.text.length > 0) {
      accumulatedText += (accumulatedText.length > 0 ? '\n' : '') + result.text;
      currentCursor = result.cursor;
    }
    if (predicate(accumulatedText, result)) {
      return { result, accumulatedText, nextCursor: currentCursor };
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timeout waiting for predicate. Accumulated text:\n${accumulatedText}`);
}

async function testWriteAndReadBasic() {
  console.log('[Test 1] writeToTerminal and readTerminal basic flow');
  const manager = new PtyManager();
  manager.spawnSession();

  // Initial read should be empty or shell prompt
  const initial = manager.readTerminal();
  assert.equal(typeof initial.cursor, 'number');
  assert.equal(typeof initial.total_lines, 'number');

  // Write command with default auto_enter = true
  manager.writeToTerminal('echo "OBSERVER_BASIC_TEST"');
  const found = await waitForOutput(manager, (text) => text.includes('OBSERVER_BASIC_TEST'), initial.cursor);
  assert.ok(found.accumulatedText.includes('echo "OBSERVER_BASIC_TEST"'), 'readTerminal must capture typed command line');
  assert.ok(found.accumulatedText.includes('OBSERVER_BASIC_TEST'));
  assert.ok(found.nextCursor >= initial.cursor);
  console.log('  -> Basic write and read: PASS');
}

async function testAnsiStrippingAndCarriageReturns() {
  console.log('[Test 2] ANSI stripping and CR progress bar overwriting');
  const manager = new PtyManager();
  
  // Test unit stripAnsi
  const rawWithAnsi = '\x1b[31mRed\x1b[0m \x1b[1;32mGreen\x1b[0m \x1b]777;osc\x07Text';
  const stripped = stripAnsi(rawWithAnsi);
  assert.equal(stripped, 'Red Green Text');

  // Test appendRawData with carriage return overwrites
  manager.appendRawData('Step 1: Downloading 10%\rStep 1: Downloading 50%\rStep 1: Downloading 100%\nDone!\n');
  const res = manager.readTerminal();
  assert.ok(!res.text.includes('Downloading 10%'), 'Overwritten CR text should be replaced');
  assert.ok(res.text.includes('Step 1: Downloading 100%'));
  assert.ok(res.text.includes('Done!'));
  console.log('  -> ANSI stripping and CR handling: PASS');
}

async function testPaginationAndHasMore() {
  console.log('[Test 3] Cursor-based pagination with 500-line cap and has_more flag');
  const manager = new PtyManager();
  manager.spawnSession();

  // Write a command generating 600 lines
  const initial = manager.readTerminal();
  manager.writeToTerminal('node -e "for(let i=1;i<=600;i++) console.log(\'LINE_\' + i)"');
  
  // Wait until all 600 lines have arrived
  await waitForOutput(manager, (text) => text.includes('LINE_600'), initial.cursor, 8000);

  // Read first batch with default limit (capped at 500)
  const batch1 = manager.readTerminal({ cursor: initial.cursor, limit: 500 });
  const lines1 = batch1.text.split('\n');
  assert.equal(lines1.length, 500, 'Batch 1 should have exactly 500 lines');
  assert.equal(batch1.has_more, true, 'has_more should be true when > 500 lines available');
  assert.equal(batch1.cursor, initial.cursor + 499);

  // Read next batch starting from batch1.cursor
  const batch2 = manager.readTerminal({ cursor: batch1.cursor });
  assert.ok(batch2.text.includes('LINE_600'), 'Batch 2 should contain tail lines');
  assert.equal(batch2.has_more, false, 'has_more should be false after reaching end');
  console.log('  -> Pagination and has_more: PASS');
}

async function testRollingBufferEviction() {
  console.log('[Test 4] Rolling buffer eviction up to 5,000 lines');
  const manager = new PtyManager();
  
  // Directly append 5200 lines to test buffer eviction
  for (let i = 0; i < 5200; i++) {
    manager.appendRawData(`Line ${i}\n`);
  }

  const status = manager.readTerminal({ cursor: 0 });
  assert.equal(status.total_lines, 5200);
  assert.ok(status.text.includes('Line 200'), 'Oldest lines before 200 should have been trimmed');
  assert.ok(!status.text.includes('Line 50\n'), 'Evicted line should not appear');
  console.log('  -> Rolling buffer eviction: PASS');
}

async function testControlInterrupt() {
  console.log('[Test 5] Control character interrupt (Ctrl+C / \\x03)');
  const manager = new PtyManager();
  manager.spawnSession();

  const initial = manager.readTerminal();
  // Start a sleep command that would run for 30s
  manager.writeToTerminal('sleep 30');
  await new Promise((r) => setTimeout(r, 400));

  // Send Ctrl+C without auto_enter
  manager.writeToTerminal('\x03', false);
  await new Promise((r) => setTimeout(r, 200));

  // Verify terminal accepts new commands immediately
  manager.writeToTerminal('echo "AFTER_INTERRUPT"');
  const found = await waitForOutput(manager, (text) => text.includes('AFTER_INTERRUPT'), initial.cursor);
  assert.ok(found.accumulatedText.includes('AFTER_INTERRUPT'));
  console.log('  -> Control interrupt: PASS');
}

async function testExactCursorIndex() {
  console.log('[Test 6] Explicit cursor indexing (cursor = 10 includes line 10)');
  const manager = new PtyManager();
  
  for (let i = 0; i < 20; i++) {
    manager.appendRawData(`Line ${i}\n`);
  }

  // Reading with cursor = 10 and limit = 1 should return exactly "Line 10"
  const res10 = manager.readTerminal({ cursor: 10, limit: 1 });
  assert.equal(res10.text, 'Line 10', 'Passing cursor = 10 must read line 10');
  assert.equal(res10.cursor, 10);
  assert.equal(res10.has_more, true);

  // Reading with cursor = 10 and limit = 3 should return "Line 10\nLine 11\nLine 12"
  const res10_3 = manager.readTerminal({ cursor: 10, limit: 3 });
  assert.equal(res10_3.text, 'Line 10\nLine 11\nLine 12');
  assert.equal(res10_3.cursor, 12);
  console.log('  -> Exact cursor indexing: PASS');
}

async function testTerminalHistoryDirect() {
  console.log('[Test 7] TerminalHistory object direct operations (append, read, reset, stats)');
  const history = new TerminalHistory({ maxLines: 50 });
  
  history.append('First line\nSecond line\nPartial line');
  const read1 = history.read({ limit: 2 });
  assert.equal(read1.text, 'First line\nSecond line');
  assert.equal(read1.cursor, 1);
  assert.equal(read1.has_more, true);
  assert.equal(history.getTotalLines(), 3);

  history.reset();
  assert.equal(history.getTotalLines(), 0);
  const readAfterReset = history.read();
  assert.equal(readAfterReset.text, '');
  console.log('  -> TerminalHistory direct operations: PASS');
}

async function testInPlaceRedraw() {
  console.log('[Test 8] In-place redraw with cursor movement (docker build style)');
  const history = new TerminalHistory();
  history.append('$ docker build .\r\n');

  // BuildKit tty frames: move up over the previous block, go to column 0, rewrite every line.
  let lineCount = 0;
  for (const pct of ['  1', ' 10', ' 50', '100']) {
    let frame = `\x1b[${lineCount + 1}A`;
    if (lineCount === 0) frame += '\x1b[1B';
    frame += '\x1b[0G\x1b[?25l';
    frame += `[+] Building (1/2)\r\n => [1/2] FROM node:20  ${pct}%\r\n => [2/2] RUN npm ci    ${pct}%\r\n`;
    lineCount = 2;
    // Split each frame in the middle of an escape sequence to check chunk boundaries.
    history.append(frame.slice(0, 2));
    history.append(frame.slice(2));
  }
  history.append('$ ');

  const res = history.read();
  assert.equal(res.text, [
    '$ docker build .',
    '[+] Building (1/2)',
    ' => [1/2] FROM node:20  100%',
    ' => [2/2] RUN npm ci    100%',
    '$',
  ].join('\n'));
  assert.equal(res.total_lines, 5);

  // Erase in line (EL) and erase below (ED 0)
  const h2 = new TerminalHistory();
  h2.append('Progress: 99%\r\x1b[KDone\r\nline A\r\nline B\x1b[1A\x1b[1G\x1b[J');
  assert.equal(h2.read().text, 'Done');

  // Save / restore cursor (ESC 7 / ESC 8)
  const h3 = new TerminalHistory();
  h3.append('a\r\n\x1b7status 1\r\nb\r\n\x1b8\x1b[2Kstatus 2\x1b8');
  assert.equal(h3.read().text, 'a\nstatus 2\nb');
  console.log('  -> In-place redraw: PASS');
}

async function testLineWrap() {
  console.log('[Test 9] Line wrap at the screen width (zsh long commands, PROMPT_SP)');
  const prompt = 'user@host project % ';
  const promptSp = '\x1b[7m%\x1b[27m' + ' '.repeat(79) + '\r \r\r\x1b[J';

  // Output without a trailing newline: zsh marks it with % and the next prompt must not overwrite it.
  const h1 = new TerminalHistory({ screenCols: 80 });
  h1.append(`${prompt}echo -n abc\r\r\nabc${promptSp}${prompt}\x1b[K`);
  assert.equal(h1.read().text, `${prompt}echo -n abc\nabc%\n${prompt.trimEnd()}`);

  // A command typed past the right edge: zsh forces the wrap with " \r" and redraws the next row.
  const h2 = new TerminalHistory({ screenCols: 80 });
  const head = 'echo ' + 'x'.repeat(80 - prompt.length - 5);
  h2.append(`${prompt}${head} \r\x1b[Kx\rxxxx; echo hi\r\r\n`);
  assert.equal(h2.read().text, `${prompt}${head}\nxxxx; echo hi`);

  // A long output line wraps on screen but is read as one logical line.
  const h3 = new TerminalHistory({ screenCols: 80 });
  h3.append('y'.repeat(200) + '\r\nnext\r\n');
  assert.equal(h3.read().text, 'y'.repeat(200) + '\nnext');
  assert.equal(h3.getTotalLines(), 2);

  // Wide characters use two columns; tabs move to the next tab stop.
  const h4 = new TerminalHistory({ screenCols: 10 });
  h4.append('你好世界\tok\r\n你好世界你好\r\n');
  assert.equal(h4.read().text, '你好世界 ok\n你好世界你好');

  // ✨ is 2 columns for the shell (Unicode 9+), so zsh's " \r" wrap trick must start a new row.
  const h5 = new TerminalHistory({ screenCols: 10 });
  h5.append('abcdefgh✨ \r\x1b[Kz');
  assert.equal(h5.read().text, 'abcdefgh✨\nz');
  console.log('  -> Line wrap: PASS');
}

async function runAll() {
  console.log('--- Starting Terminal Observer Tests ---');
  await testWriteAndReadBasic();
  await testAnsiStrippingAndCarriageReturns();
  await testPaginationAndHasMore();
  await testRollingBufferEviction();
  await testControlInterrupt();
  await testExactCursorIndex();
  await testTerminalHistoryDirect();
  await testInPlaceRedraw();
  await testLineWrap();
  console.log('\n--- All Terminal Observer Tests Passed! ---');
  process.exit(0);
}

runAll().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
