import * as fs from "node:fs";

export interface WindowRead {
  file: string;
  /** Absolute byte offset of the first delivered line. */
  start: number;
  /** Byte offset consumed so far; the next incremental read continues here. */
  end: number;
  size: number;
  /** True when the file was larger than the window, so older bytes were skipped. */
  windowed: boolean;
  /** Newline-terminated complete lines only. */
  lines: string[];
  /** True when the file shrank since the last read (rotation / truncation). */
  rotated: boolean;
  /** True when a leading partial line was dropped (window boundary). */
  droppedFirst: boolean;
}

const DECODER = new TextDecoder("utf-8");
const NEWLINE = 0x0a;

interface ReaderState {
  /**
   * Raw bytes seen after the last newline: written, but not yet a record.
   * Kept as bytes (not decoded text) so the byte cursor stays exact — decoding a
   * carried tail again after re-slicing would corrupt multi-byte characters.
   */
  pending: Buffer;
  /** Absolute offset up to which bytes were delivered as lines. */
  consumed: number;
  sawRotation: boolean;
}

/**
 * Reads JSONL log files without loading them whole.
 *
 * Two modes:
 *  - `readWindow(file)`: read only the last `windowBytes` — the post-mortem
 *    default. The returned `end` is the cursor for later `readAppended(file)`.
 *  - `readAppended(file)`: incremental, keeping a per-file byte cursor plus the
 *    undelivered tail from the previous read.
 *
 * Line integrity matters more than byte-exact coverage: a JSONL record must
 * never be parsed half. The supervisor writes these files while it is dying, so
 * a torn final line is normal rather than exceptional. A slice that begins
 * mid-line is detected by *reading the preceding byte* rather than by guessing
 * from the first line's shape, and that partial line is dropped.
 */
export class TailReader {
  private readonly states = new Map<string, ReaderState>();

  constructor(public windowBytes: number) {}

  readWindow(file: string): WindowRead {
    return this.compute(file, undefined);
  }

  /** Read only what appeared since the previous read of this file. */
  readAppended(file: string): WindowRead {
    const known = this.states.get(file);
    if (known === undefined) {
      return this.compute(file, undefined);
    }
    // After a rotation the old cursor is meaningless: take a fresh window.
    return this.compute(file, known.sawRotation ? undefined : known.consumed);
  }

  /** True once any file was seen to shrink; lets callers mark the fold partial. */
  sawRotation(): boolean {
    for (const state of this.states.values()) {
      if (state.sawRotation) {
        return true;
      }
    }
    return false;
  }

  reset(file?: string): void {
    if (file === undefined) {
      this.states.clear();
    } else {
      this.states.delete(file);
    }
  }

  private state(file: string): ReaderState {
    let state = this.states.get(file);
    if (state === undefined) {
      state = { pending: Buffer.alloc(0), consumed: 0, sawRotation: false };
      this.states.set(file, state);
    }
    return state;
  }

  /** Is the byte before `offset` a newline? Unknown offsets are treated as unaligned. */
  private static alignedAt(file: string, offset: number): boolean {
    if (offset <= 0) {
      return true;
    }
    let handle: number | undefined;
    try {
      handle = fs.openSync(file, "r");
      const one = Buffer.allocUnsafe(1);
      const read = fs.readSync(handle, one, 0, 1, offset - 1);
      return read === 1 && one[0] === NEWLINE;
    } catch {
      return false;
    } finally {
      if (handle !== undefined) {
        fs.closeSync(handle);
      }
    }
  }

  private compute(file: string, startHint: number | undefined): WindowRead {
    let handle: number | undefined;
    try {
      handle = fs.openSync(file, "r");
      const size = fs.fstatSync(handle).size;
      const state = this.state(file);
      let rotated = false;
      let start = startHint ?? 0;
      if (startHint !== undefined && size < startHint) {
        rotated = true;
        state.sawRotation = true;
        state.pending = Buffer.alloc(0);
        start = 0;
      }
      const windowed = start === 0 && size > this.windowBytes;
      if (windowed) {
        start = size - this.windowBytes;
      }
      const length = Math.max(0, size - start);
      const fresh = Buffer.allocUnsafe(length);
      if (length > 0) {
        fs.readSync(handle, fresh, 0, length, start);
      }

      // Carried bytes are *prefix* bytes of the file region we are about to
      // hand out, so the cursor must account for them once, not per read.
      const carried = state.pending.length;
      const text = DECODER.decode(Buffer.concat([state.pending, fresh]));
      state.pending = Buffer.alloc(0);

      let delivered = text;
      const lastNewline = text.lastIndexOf("\n");
      if (lastNewline < 0) {
        // Nothing terminated yet: hold everything for the next read.
        state.pending = Buffer.from(text, "utf8");
        delivered = "";
      } else {
        const tail = text.slice(lastNewline + 1);
        delivered = text.slice(0, lastNewline + 1);
        if (tail !== "") {
          state.pending = Buffer.from(tail, "utf8");
        }
      }

      const raw = delivered.split("\n").filter((line) => line !== "");
      let droppedFirst = false;
      let firstLineOffset = start;
      if (raw.length > 0 && !TailReader.alignedAt(file, start)) {
        droppedFirst = true;
        firstLineOffset = start + Buffer.byteLength(String(raw.shift()), "utf8") + 1;
      }
      // Delivery stopped just before whatever we are still holding.
      const consumed = size - state.pending.length;
      state.consumed = consumed;
      return {
        file,
        start: droppedFirst ? firstLineOffset : start,
        end: consumed,
        size,
        windowed,
        lines: raw.map((line) => line.replace(/\r$/, "")),
        rotated,
        droppedFirst,
      };
    } finally {
      if (handle !== undefined) {
        fs.closeSync(handle);
      }
    }
  }
}
