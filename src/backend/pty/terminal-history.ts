export interface ReadTerminalOptions {
  cursor?: number;
  limit?: number;
}

export interface ReadTerminalResult {
  text: string;
  cursor: number;
  has_more: boolean;
  total_lines: number;
}

export const MAX_BUFFER_LINES = 5000;
export const MAX_BUFFER_CHARS = 1000000;
export const MAX_PAGE_LIMIT = 500;
export const DEFAULT_SCREEN_COLS = 80;
export const DEFAULT_SCREEN_ROWS = 24;

// Escape sequences: OSC, CSI, character set designation, and single-char escapes (ESC 7, ESC =, ESC M, ...)
const ANSI_REGEX = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[()*+][0-~]|[0-Z\\^-~])/g;

// Same alternatives, anchored at a position, with the OSC body and the CSI parts captured.
const ESCAPE_AT = /\x1B(?:\]([^\x07\x1B]*)(?:\x07|\x1B\\)|\[([0-?]*)[ -/]*([@-~])|[()*+][0-~]|([0-Z\\^-~]))/y;

// OSC 133;D[;exit code]: the shell integration hook prints it when a command has finished.
const COMMAND_DONE_OSC = /^133;D(?:;(-?\d+))?/;

// An escape sequence that was cut off at the end of a chunk.
const INCOMPLETE_ESCAPE = /^\x1B(?:\][^\x07\x1B]*\x1B?|\[[0-?]*[ -/]*|[()*+])?$/;
const MAX_PENDING_ESCAPE = 4096;

// Runs of characters that are written as-is (everything except ESC and C0 controls).
const PRINTABLE_RUN = /[^\x00-\x1F\x7F]+/y;

const TAB_WIDTH = 8;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, '');
}

// BMP symbols with default emoji presentation (Unicode 9+ wcwidth = 2), e.g. ⌚ ⏳ ⚡ ✅ ✨ ❌ ⭐.
const WIDE_BMP_EMOJI = new Set([
  0x231a, 0x231b, 0x23e9, 0x23ea, 0x23eb, 0x23ec, 0x23f0, 0x23f3, 0x25fd, 0x25fe, 0x2614, 0x2615,
  0x2648, 0x2649, 0x264a, 0x264b, 0x264c, 0x264d, 0x264e, 0x264f, 0x2650, 0x2651, 0x2652, 0x2653,
  0x267f, 0x2693, 0x26a1, 0x26aa, 0x26ab, 0x26bd, 0x26be, 0x26c4, 0x26c5, 0x26ce, 0x26d4, 0x26ea,
  0x26f2, 0x26f3, 0x26f5, 0x26fa, 0x26fd, 0x2705, 0x270a, 0x270b, 0x2728, 0x274c, 0x274e, 0x2753,
  0x2754, 0x2755, 0x2757, 0x2795, 0x2796, 0x2797, 0x27b0, 0x27bf, 0x2b1b, 0x2b1c, 0x2b50, 0x2b55,
]);

/**
 * Number of terminal columns a code point uses (0 for combining marks, 2 for wide CJK and emoji).
 * It follows the shell's wcwidth (Unicode 9+), because the shell positions its line editor with it.
 */
function charWidth(cp: number): number {
  if (
    (cp >= 0x0300 && cp <= 0x036f) // Combining diacritical marks
    || (cp >= 0x200b && cp <= 0x200f) // Zero-width space, joiners, direction marks
    || (cp >= 0xfe00 && cp <= 0xfe0f) // Variation selectors
    || (cp >= 0x1f3fb && cp <= 0x1f3ff) // Emoji skin tone modifiers
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f)
    || (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe30 && cp <= 0xfe4f)
    || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || WIDE_BMP_EMOJI.has(cp)
    || cp === 0x1f004 || cp === 0x1f0cf || cp === 0x1f18e
    || (cp >= 0x1f191 && cp <= 0x1f19a)
    || (cp >= 0x1f200 && cp <= 0x1f64f)
    || (cp >= 0x1f680 && cp <= 0x1f6ff)
    || (cp >= 0x1f7e0 && cp <= 0x1f7eb)
    || (cp >= 0x1f90c && cp <= 0x1f9ff)
    || (cp >= 0x1fa70 && cp <= 0x1faff)
    || (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

interface Row {
  // One entry per screen column. A wide character is followed by an empty-string placeholder.
  cells: string[];
  // True when this row continues the previous row because the text reached the right edge.
  wrapped: boolean;
}

function newRow(): Row {
  return { cells: [], wrapped: false };
}

/**
 * Plain-text terminal history.
 *
 * It is a small terminal emulator that keeps only text. It keeps screen rows and a cursor (row, column),
 * wraps text at the right edge, and applies the cursor-movement and erase sequences that progress UIs
 * and shells use (CR, CUU/CUD, CHA, EL, ED, ...). So output that redraws itself in place
 * (docker build, npm, pip, spinners) is stored once, in its latest state, as the web UI shows it,
 * and not as a copy of every frame.
 *
 * read() returns logical lines: rows that were wrapped at the right edge are joined again.
 */
export class TerminalHistory {
  // Rolling row buffer. rows[row] is the row the cursor is on. There is always at least one row.
  private rows: Row[] = [newRow()];
  private row = 0;
  private col = 0;
  private savedCursor: { absRow: number; col: number } | null = null;
  private pendingEscape = '';
  private trimmedRows = 0; // Rows removed from the top so far
  private startLineIndex = 0; // Absolute index of the oldest logical line in the buffer
  private totalCells = 0;
  private screenCols = DEFAULT_SCREEN_COLS;
  private screenRows = DEFAULT_SCREEN_ROWS;

  private readonly maxLines: number;
  private readonly maxChars: number;
  private readonly maxPageLimit: number;

  /** Called once per OSC 133;D marker, after the chunk that holds it has been applied. */
  public onCommandDone: ((exitCode: number | null) => void) | null = null;

  constructor(options?: {
    maxLines?: number;
    maxChars?: number;
    maxPageLimit?: number;
    screenCols?: number;
    screenRows?: number;
  }) {
    this.maxLines = options?.maxLines ?? MAX_BUFFER_LINES;
    this.maxChars = options?.maxChars ?? MAX_BUFFER_CHARS;
    this.maxPageLimit = options?.maxPageLimit ?? MAX_PAGE_LIMIT;
    this.setScreenSize(options?.screenCols ?? DEFAULT_SCREEN_COLS, options?.screenRows ?? DEFAULT_SCREEN_ROWS);
  }

  /** Screen size of the PTY. Text wraps at `cols`; cursor-up cannot move above the top `rows`. */
  public setScreenSize(cols: number, rows: number): void {
    this.screenCols = Math.max(2, Math.floor(cols));
    this.screenRows = Math.max(1, Math.floor(rows));
  }

  public reset(): void {
    this.rows = [newRow()];
    this.row = 0;
    this.col = 0;
    this.savedCursor = null;
    this.pendingEscape = '';
    this.trimmedRows = 0;
    this.startLineIndex = 0;
    this.totalCells = 0;
  }

  public append(data: string): void {
    const text = this.pendingEscape + data;
    this.pendingEscape = '';
    const doneCodes: (number | null)[] = [];

    let i = 0;
    while (i < text.length) {
      const code = text.charCodeAt(i);

      if (code === 0x1b) {
        ESCAPE_AT.lastIndex = i;
        const match = ESCAPE_AT.exec(text);
        if (match) {
          if (match[1] !== undefined) {
            const done = COMMAND_DONE_OSC.exec(match[1]);
            if (done) {
              doneCodes.push(done[1] !== undefined ? parseInt(done[1], 10) : null);
            }
          } else if (match[3] !== undefined) {
            this.handleCsi(match[2], match[3]);
          } else if (match[4] !== undefined) {
            this.handleEscape(match[4]);
          }
          i = ESCAPE_AT.lastIndex;
          continue;
        }
        const rest = text.slice(i);
        if (rest.length <= MAX_PENDING_ESCAPE && INCOMPLETE_ESCAPE.test(rest)) {
          // Wait for the rest of the sequence in the next chunk.
          this.pendingEscape = rest;
          break;
        }
        i += 1; // Malformed sequence: drop the ESC.
        continue;
      }

      if (code === 0x0a) { // \n (the PTY translates output newlines to \r\n)
        this.lineFeed();
        this.col = 0;
      } else if (code === 0x0d) { // \r
        this.col = 0;
      } else if (code === 0x08) { // \b
        this.restrictCursor();
        this.col = Math.max(0, this.col - 1);
      } else if (code === 0x09) { // \t
        this.tab();
      } else if (code >= 0x20 && code !== 0x7f) {
        PRINTABLE_RUN.lastIndex = i;
        const run = PRINTABLE_RUN.exec(text)!;
        this.writeText(run[0]);
        i += run[0].length;
        continue;
      }
      // Other control characters (bell, ...) have no text.
      i += 1;
    }

    this.trimBuffer();
    for (const code of doneCodes) {
      this.onCommandDone?.(code);
    }
  }

  /** True when the cursor is at the start of a line, e.g. after a newline. False after a prompt such as `Name? `. */
  public isCursorAtLineStart(): boolean {
    return this.col === 0;
  }

  /** Absolute index of the last logical line: the line a new command is echoed on. */
  public getLastLineIndex(): number {
    return Math.max(0, this.startLineIndex + this.getAllLines().length - 1);
  }

  public read(options: ReadTerminalOptions = {}): ReadTerminalResult {
    const allLines = this.getAllLines();
    const totalLines = this.startLineIndex + allLines.length;
    const requestedLimit = typeof options.limit === 'number' && options.limit > 0
      ? Math.min(options.limit, this.maxPageLimit)
      : this.maxPageLimit;

    let cursor = typeof options.cursor === 'number' && Number.isInteger(options.cursor) && options.cursor >= 0
      ? options.cursor
      : this.startLineIndex;

    // If requested cursor is before the oldest retained line, clamp to startLineIndex
    if (cursor < this.startLineIndex) {
      cursor = this.startLineIndex;
    }

    if (cursor >= totalLines) {
      return {
        text: '',
        cursor: Math.max(0, totalLines - 1),
        has_more: false,
        total_lines: totalLines,
      };
    }

    const relativeStart = cursor - this.startLineIndex;
    const batch = allLines.slice(relativeStart, relativeStart + requestedLimit);
    const lastLineIndex = cursor + Math.max(0, batch.length - 1);
    const hasMore = (relativeStart + batch.length) < allLines.length;

    return {
      text: batch.join('\n'),
      cursor: lastLineIndex,
      has_more: hasMore,
      total_lines: totalLines,
    };
  }

  /** Logical lines (wrapped rows joined), without trailing spaces. */
  public getAllLines(): string[] {
    const lines: string[] = [];
    for (const r of this.rows) {
      const text = r.cells.join('');
      if (r.wrapped && lines.length > 0) {
        lines[lines.length - 1] += text;
      } else {
        lines.push(text);
      }
    }
    // The empty line after a trailing newline is not a line of output yet.
    const last = this.rows[this.rows.length - 1];
    if (last.cells.length === 0 && !last.wrapped) {
      lines.pop();
    }
    return lines.map((line) => line.trimEnd());
  }

  public getTotalLines(): number {
    return this.startLineIndex + this.getAllLines().length;
  }

  public getStartLineIndex(): number {
    return this.startLineIndex;
  }

  private writeText(chunk: string): void {
    for (const ch of chunk) {
      const width = charWidth(ch.codePointAt(0)!);
      if (width === 0) {
        this.appendToPreviousCell(ch);
        continue;
      }
      if (this.col + width > this.screenCols) {
        // Auto-wrap to the next row.
        this.lineFeed();
        this.rows[this.row].wrapped = true;
        this.col = 0;
      }
      this.putCell(ch, width);
    }
  }

  private putCell(ch: string, width: number): void {
    const cells = this.rows[this.row].cells;
    const before = cells.length;
    while (cells.length < this.col) {
      cells.push(' ');
    }
    // Do not leave half of a wide character behind.
    if (cells[this.col] === '' && this.col > 0) {
      cells[this.col - 1] = ' ';
    }
    const end = this.col + width;
    if (cells[end] === '') {
      cells[end] = ' ';
    }
    cells[this.col] = ch;
    if (width === 2) {
      cells[this.col + 1] = '';
    }
    this.col = end;
    this.totalCells += cells.length - before;
  }

  private appendToPreviousCell(ch: string): void {
    const cells = this.rows[this.row].cells;
    let idx = Math.min(this.col, cells.length) - 1;
    if (idx >= 0 && cells[idx] === '') {
      idx -= 1;
    }
    if (idx >= 0) {
      cells[idx] += ch;
    }
  }

  private tab(): void {
    this.restrictCursor();
    const next = Math.min(this.screenCols - 1, (Math.floor(this.col / TAB_WIDTH) + 1) * TAB_WIDTH);
    const cells = this.rows[this.row].cells;
    const before = cells.length;
    while (cells.length < next) {
      cells.push(' ');
    }
    this.totalCells += cells.length - before;
    this.col = next;
  }

  private lineFeed(): void {
    this.row += 1;
    if (this.row === this.rows.length) {
      this.rows.push(newRow());
    }
  }

  // After the last column is written the cursor waits at `cols` for a wrap; most sequences first pull it back.
  private restrictCursor(): void {
    this.col = Math.min(this.col, this.screenCols - 1);
  }

  private handleCsi(params: string, final: string): void {
    if (/^[<=>?]/.test(params)) {
      return; // Private modes (cursor visibility, bracketed paste, ...) do not change text.
    }
    const args = params.split(';').map((p) => parseInt(p, 10));
    const n = Number.isNaN(args[0]) || args[0] < 1 ? 1 : args[0];
    const mode = Number.isNaN(args[0]) ? 0 : args[0];

    switch (final) {
      case 'A': // Cursor up
        this.restrictCursor();
        this.moveUp(n);
        break;
      case 'F': // Cursor to start of line, n lines up
        this.moveUp(n);
        this.col = 0;
        break;
      case 'B': // Cursor down (does not scroll)
        this.restrictCursor();
        this.row = Math.min(this.rows.length - 1, this.row + n);
        break;
      case 'E': // Cursor to start of line, n lines down
        this.row = Math.min(this.rows.length - 1, this.row + n);
        this.col = 0;
        break;
      case 'C': // Cursor forward
        this.col = Math.min(this.screenCols - 1, this.col + n);
        break;
      case 'D': // Cursor back
        this.restrictCursor();
        this.col = Math.max(0, this.col - n);
        break;
      case 'G': // Cursor to column n
        this.col = Math.min(this.screenCols - 1, n - 1);
        break;
      case 'K': // Erase in line
        this.restrictCursor();
        this.eraseInLine(mode);
        break;
      case 'J': // Erase in display
        if (mode === 0) {
          // Erase from the cursor to the end of the screen.
          this.restrictCursor();
          this.eraseInLine(0);
          this.removeRowsBelowCursor();
        }
        // Full screen clears (1, 2, 3) keep the history: it is a log, not a screen.
        break;
      case 's':
        this.saveCursor();
        break;
      case 'u':
        this.restoreCursor();
        break;
      default:
        // Colors (m) and other sequences do not change text.
        // Absolute positioning (H) is not supported: it is for full-screen apps, which a log cannot show.
        break;
    }
  }

  private handleEscape(ch: string): void {
    if (ch === '7') {
      this.saveCursor();
    } else if (ch === '8') {
      this.restoreCursor();
    } else if (ch === 'M') { // Reverse index
      this.moveUp(1);
    } else if (ch === 'E') { // Next line
      this.lineFeed();
      this.col = 0;
    } else if (ch === 'D') { // Index
      this.lineFeed();
    }
  }

  private moveUp(n: number): void {
    const screenTop = Math.max(0, this.rows.length - this.screenRows);
    this.row = Math.max(screenTop, this.row - n);
  }

  private eraseInLine(mode: number): void {
    const r = this.rows[this.row];
    const before = r.cells.length;
    if (mode === 0) {
      r.cells.length = Math.min(r.cells.length, this.col);
      if (this.col === 0) {
        r.wrapped = false; // As xterm.js: a row erased from column 0 no longer continues the row above.
      }
    } else if (mode === 1) {
      for (let c = 0; c <= this.col && c < r.cells.length; c++) {
        r.cells[c] = ' ';
      }
    } else if (mode === 2) {
      r.cells = [];
      r.wrapped = false;
    }
    this.totalCells += r.cells.length - before;
  }

  private removeRowsBelowCursor(): void {
    for (let r = this.row + 1; r < this.rows.length; r++) {
      this.totalCells -= this.rows[r].cells.length;
    }
    this.rows.length = this.row + 1;
  }

  private saveCursor(): void {
    this.savedCursor = { absRow: this.trimmedRows + this.row, col: this.col };
  }

  private restoreCursor(): void {
    if (!this.savedCursor) {
      return;
    }
    const row = this.savedCursor.absRow - this.trimmedRows;
    this.row = Math.min(this.rows.length - 1, Math.max(0, row));
    this.col = this.savedCursor.col;
  }

  private trimBuffer(): void {
    // Never trim the row the cursor is on.
    while (this.row > 0 && (this.rows.length > this.maxLines + 1 || this.totalCells + this.rows.length > this.maxChars)) {
      const removed = this.rows.shift()!;
      this.totalCells -= removed.cells.length;
      this.trimmedRows += 1;
      this.row -= 1;
      if (this.rows[0].wrapped) {
        // The oldest logical line lost its start but is still in the buffer.
        this.rows[0].wrapped = false;
      } else {
        this.startLineIndex += 1;
      }
    }
  }
}
