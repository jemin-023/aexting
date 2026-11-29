// Minimal ANSI toolkit for the TUI: width-aware truncation, wrapping and
// styled segments. No dependencies, works in any VT100-ish terminal.

export const ESC = '\x1b[';

export const style = {
  reset: `${ESC}0m`,
  bold: `${ESC}1m`,
  dim: `${ESC}2m`,
  italic: `${ESC}3m`,
  inverse: `${ESC}7m`,
  red: `${ESC}31m`,
  green: `${ESC}32m`,
  yellow: `${ESC}33m`,
  blue: `${ESC}34m`,
  magenta: `${ESC}35m`,
  cyan: `${ESC}36m`,
  white: `${ESC}37m`,
  gray: `${ESC}90m`,
  bgHeader: `${ESC}48;5;23m${ESC}97m`,
  bgSelect: `${ESC}48;5;236m`,
};

export type Seg = [text: string, sty?: string];
export type Line = Seg[];

/** Strip control chars so remote content can't inject escape sequences. */
export function clean(text: string): string {
  return String(text ?? '')
    .replace(/\t/g, '  ')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');
}

function charWidth(cp: number): number {
  if (cp === 0) return 0;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || cp === 0xfe0f || cp === 0xfe0e || cp === 0x200d) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function width(text: string): number {
  let w = 0;
  for (const ch of text) w += charWidth(ch.codePointAt(0)!);
  return w;
}

/** Cut plain text to at most `max` columns. */
export function cut(text: string, max: number): string {
  if (max <= 0) return '';
  let w = 0;
  let out = '';
  for (const ch of text) {
    const cw = charWidth(ch.codePointAt(0)!);
    if (w + cw > max) break;
    out += ch;
    w += cw;
  }
  return out;
}

export function ellipsis(text: string, max: number): string {
  if (width(text) <= max) return text;
  return cut(text, Math.max(0, max - 1)) + '…';
}

/** Render styled segments into exactly `cols` columns (truncate + pad). */
export function renderLine(line: Line, cols: number, base = ''): string {
  let out = base;
  let used = 0;
  for (const [text, sty] of line) {
    if (used >= cols) break;
    const piece = cut(text, cols - used);
    used += width(piece);
    out += sty ? `${sty}${piece}${style.reset}${base}` : piece;
  }
  if (used < cols) out += ' '.repeat(cols - used);
  return out + style.reset;
}

/** Word-wrap plain text into lines of at most `cols` columns. */
export function wrap(text: string, cols: number): string[] {
  if (cols <= 1) return [cut(text, Math.max(cols, 0))];
  const out: string[] = [];
  for (const para of clean(text).split('\n')) {
    if (!para) {
      out.push('');
      continue;
    }
    let line = '';
    for (const word of para.split(/(\s+)/)) {
      if (!word) continue;
      if (width(line) + width(word) <= cols) {
        line += word;
        continue;
      }
      if (line.trim()) out.push(line.trimEnd());
      line = /^\s+$/.test(word) ? '' : word;
      while (width(line) > cols) {
        const head = cut(line, cols);
        out.push(head);
        line = line.slice(head.length);
      }
    }
    if (line.trim() || !out.length) out.push(line.trimEnd());
  }
  return out;
}

export function ago(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export function clock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export type Key =
  | { name: 'char'; ch: string }
  | {
      name:
        | 'up'
        | 'down'
        | 'left'
        | 'right'
        | 'pageup'
        | 'pagedown'
        | 'home'
        | 'end'
        | 'enter'
        | 'tab'
        | 'shift-tab'
        | 'backspace'
        | 'delete'
        | 'escape'
        | 'ctrl-c'
        | 'ctrl-d'
        | 'ctrl-u'
        | 'ctrl-w'
        | 'ctrl-l'
        | 'ctrl-a'
        | 'ctrl-e';
    };

const SEQUENCES: Record<string, Key['name']> = {
  '\x1b[A': 'up',
  '\x1b[B': 'down',
  '\x1b[C': 'right',
  '\x1b[D': 'left',
  '\x1bOA': 'up',
  '\x1bOB': 'down',
  '\x1bOC': 'right',
  '\x1bOD': 'left',
  '\x1b[5~': 'pageup',
  '\x1b[6~': 'pagedown',
  '\x1b[H': 'home',
  '\x1b[F': 'end',
  '\x1b[1~': 'home',
  '\x1b[4~': 'end',
  '\x1bOH': 'home',
  '\x1bOF': 'end',
  '\x1b[3~': 'delete',
  '\x1b[Z': 'shift-tab',
};

const CONTROL: Record<string, Key['name']> = {
  '\r': 'enter',
  '\n': 'enter',
  '\t': 'tab',
  '\x7f': 'backspace',
  '\b': 'backspace',
  '\x03': 'ctrl-c',
  '\x04': 'ctrl-d',
  '\x15': 'ctrl-u',
  '\x17': 'ctrl-w',
  '\x0c': 'ctrl-l',
  '\x01': 'ctrl-a',
  '\x05': 'ctrl-e',
};

/** Split a raw stdin chunk into key events (handles pastes and escape codes). */
export function parseKeys(data: string): Key[] {
  const keys: Key[] = [];
  let i = 0;
  while (i < data.length) {
    if (data[i] === '\x1b') {
      const m = /^\x1b(\[[0-9;]*[A-Za-z~]|O[A-Za-z])/.exec(data.slice(i));
      if (m) {
        const name = SEQUENCES[m[0]];
        if (name) keys.push({ name } as Key);
        i += m[0].length;
        continue;
      }
      keys.push({ name: 'escape' });
      i++;
      continue;
    }
    const ch = String.fromCodePoint(data.codePointAt(i)!);
    i += ch.length;
    if (data[i - 1] === '\r' && data[i] === '\n') i++;
    const ctrl = CONTROL[ch];
    if (ctrl) keys.push({ name: ctrl } as Key);
    else if (ch >= ' ') keys.push({ name: 'char', ch });
  }
  return keys;
}
