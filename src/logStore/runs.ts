import * as fs from "node:fs";
import * as path from "node:path";
import type { Run } from "./types";

export const EVENTS_SUBDIR = "events";
export const CRASHES_SUBDIR = "crashes";
export const BREADCRUMBS_SUBDIR = "breadcrumbs";
/** A worker is spawned after its main process, so its file is never older by more than startup. */
export const RUN_LOWER_SLACK_MS = 60_000;
/** mtime fresher than this is *possibly* live (the panel ANDs it with /api/system). */
export const LIVE_MTIME_MS = 30_000;

const EVENT_FILE_RE = /^(.*)-(\d+)-g(\d+)\.jsonl(?:\.(\d+))?$/;

export interface ParsedEventFile {
  file: string;
  proc: string;
  pid: number;
  generation: number;
  /** Rotation index: 0 for `x.jsonl`, 1 for `x.jsonl.1`, … */
  rotation: number;
  mtimeMs: number;
  size: number;
  /**
   * Timestamp of the file's last record, read from a 64 KB tail, or `undefined`
   * when the tail is empty/unparseable.
   *
   * Ordering uses this rather than `mtimeMs`, because post-mortem logs are
   * routinely *copied* (`cp -r`, rsync, a zip off the robot) and copying
   * flattens mtimes — the capture in `test/fixtures/log` arrived that way, with
   * every file at the same mtime. Content time survives the copy; the byte
   * budget decides how far back we look. `mtimeMs` is still what liveness uses,
   * since a live tail is only ever read in place.
   */
  lastEventMs?: number;
}

/** Timestamp of the last complete record, from a bounded tail read. */
function lastTsMs(file: string): number | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    if (size === 0) {
      return undefined;
    }
    const length = Math.min(65_536, size);
    const start = size - length;
    const buffer = Buffer.allocUnsafe(length);
    const got = fs.readSync(fd, buffer, 0, length, start);
    const lines = buffer.subarray(0, got).toString("utf8").split("\n");
    // The final element may be a torn line (writer still appending); walk back
    // to the last line that parses.
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const trimmed = String(lines[i]).trim();
      if (trimmed === "") {
        continue;
      }
      try {
        const ms = Date.parse(String((JSON.parse(trimmed) as { ts?: string }).ts ?? ""));
        if (!Number.isNaN(ms)) {
          return ms;
        }
      } catch {
        // torn line above a readable one: keep walking back
      }
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
  return undefined;
}

/** Parse `{proc}-{pid}-g{gen}.jsonl[.N]`; `undefined` for anything else. */
export function parseEventFileName(
  name: string,
): { proc: string; pid: number; generation: number; rotation: number } | undefined {
  const m = EVENT_FILE_RE.exec(name);
  if (!m) {
    return undefined;
  }
  return {
    proc: m[1] as string,
    pid: Number(m[2]),
    generation: Number(m[3]),
    rotation: m[4] === undefined ? 0 : Number(m[4]),
  };
}

/**
 * List live JSONL event files for a log dir.
 *
 * Rotated siblings (`x.jsonl.1`) are skipped whenever the base file exists:
 * keeping both would double-count the same records, which is exactly how
 * p95 silently drifts. The rotated copy is only a fallback when the base was
 * removed while we were not looking.
 */
export function listEventFiles(dir: string, eventsDir = EVENTS_SUBDIR): ParsedEventFile[] {
  const abs = path.join(dir, eventsDir);
  let names: string[] = [];
  try {
    names = fs.readdirSync(abs);
  } catch {
    return [];
  }
  const byBase = new Map<string, ParsedEventFile[]>();
  for (const name of names) {
    const parsed = parseEventFileName(name);
    if (!parsed) {
      continue;
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(path.join(abs, name));
    } catch {
      continue;
    }
    if (!stat.isFile()) {
      continue;
    }
    const base = `${parsed.proc}-${parsed.pid}-g${parsed.generation}.jsonl`;
    const list = byBase.get(base) ?? [];
    const full = path.join(abs, name);
    list.push({
      file: full,
      ...parsed,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      lastEventMs: lastTsMs(full),
    });
    byBase.set(base, list);
  }
  const out: ParsedEventFile[] = [];
  for (const list of byBase.values()) {
    list.sort((a, b) => a.rotation - b.rotation);
    const base = list.find((item) => item.rotation === 0);
    if (base) {
      // Rotated siblings hold bytes the base file no longer has; reading them
      // alongside the base would double-count. Follow-renumber churn is rare
      // enough that post-mortem reads take the live file alone.
      out.push(base);
    } else {
      // The base is gone (rotation raced the read): fall back to the lowest
      // surviving generation rather than losing the process entirely.
      out.push(list[0] as ParsedEventFile);
    }
  }
  return out.sort((a, b) => orderMs(a) - orderMs(b));
}

/** Content time when available, mtime only as a fallback. */
export function orderMs(file: ParsedEventFile): number {
  return file.lastEventMs ?? file.mtimeMs;
}

/**
 * Runs are anchored on the `main` process file (ADR-0001):
 * `install_file_log_sinks()` runs exactly once per supervisor process and
 * immediately installs `events/main-{pid}-g0.jsonl`.
 */
export function discoverRuns(
  dir: string,
  opts: { now?: number; liveMtimeMs?: number; eventsDir?: string } = {},
): { runs: Run[]; files: ParsedEventFile[] } {
  const now = opts.now ?? Date.now();
  const fresh = opts.liveMtimeMs ?? LIVE_MTIME_MS;
  const files = listEventFiles(dir, opts.eventsDir);
  const anchors = files
    .filter((f) => f.proc === "main")
    .sort((a, b) => orderMs(a) - orderMs(b));
  const runs: Run[] = anchors.map((anchor) => ({
    key: anchor.pid,
    files: [],
    minTs: "",
    maxTs: "",
    // File freshness only; the caller ANDs this with /api/system reachability
    // so a crashed supervisor stops driving refreshes.
    live: now - anchor.mtimeMs < fresh,
    unattributed: [],
  }));
  return { runs, files };
}

/** Lower time bound of a run: its own main file's first record minus startup slack. */
export function runLowerBound(firstMainTsMs: number): number {
  return firstMainTsMs - RUN_LOWER_SLACK_MS;
}

export interface Attribution {
  /** runKey → files belonging to it. */
  byRun: Map<number, ParsedEventFile[]>;
  unattributed: ParsedEventFile[];
}

/**
 * Attribute every event file to a run by comparing the file's own last record
 * time against each run's lower bound (content time, so a copied log tree
 * attributes the same way as the original).
 *
 * Each file joins the *newest* run its own end time reaches. Nothing is
 * interpolated across time gaps: a file that ends before every run bound stays
 * in `unattributed`, which the panel shows as a banner instead of silently
 * merging it into the oldest run.
 */
export function attributeFilesByRun(
  files: ParsedEventFile[],
  lowers: Array<{ key: number; lowerMs: number }>,
): Attribution {
  const byRun = new Map<number, ParsedEventFile[]>();
  for (const run of lowers) {
    byRun.set(run.key, []);
  }
  const sorted = [...lowers].sort((a, b) => a.lowerMs - b.lowerMs);
  const unattributed: ParsedEventFile[] = [];
  for (const file of files) {
    let match: number | undefined;
    for (const run of sorted) {
      if (orderMs(file) >= run.lowerMs || file.pid === run.key) {
        match = run.key;
      }
    }
    if (match === undefined) {
      unattributed.push(file);
    } else {
      (byRun.get(match) as ParsedEventFile[]).push(file);
    }
  }
  return { byRun, unattributed };
}
