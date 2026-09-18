import * as fs from "node:fs";
import { TailReader } from "./tailReader";
import { parseLines, sortByTs, type ParseStats } from "./parseEvents";
import {
  DEFAULT_WINDOW_BYTES,
  type Ev,
  type LogSource,
  type Run,
  type ScanResult,
} from "./types";
import {
  attributeFilesByRun,
  discoverRuns,
  runLowerBound,
  type ParsedEventFile,
} from "./runs";
import { clusterErrors } from "./cluster";
import { computeLatency, gapCoverage, networkGap } from "./latency";
import { spansOf } from "./trace";
import {
  listTimingFiles,
  parseTimingLines,
  type TimingFileResult,
} from "./parseTiming";
import { crashesForRun, listCrashes } from "./crashes";

export interface ScanOptions {
  /** Per-file tail window. */
  windowBytes?: number;
  /**
   * Total bytes read per pass across *all* files of the run. Without it a
   * directory with 70 JSONL files cost 70 × `windowBytes` per refresh: on the
   * live capture (71 files / 376 MB) a 4 MB per-file window meant ~300 MB read
   * and a 3.4 s synchronous freeze of the extension host, every refresh, which
   * is indistinguishable from "the panel buttons do nothing". Newest files are
   * read first; skipped size is reported through coverage, never dropped
   * silently from the denominator.
   */
  totalWindowBytes?: number;
  /**
   * Tail window per `*_timing.log` file. These stage dumps live next to the
   * JSONL dir and reach tens of MB (observed: orch 26 MB, tracker 12 MB);
   * re-reading them in full cost 2.2 s of every synchronous refresh.
   */
  timingWindowBytes?: number;
  /** Run to scan; defaults to the newest one (design §5). */
  runKey?: number;
  burstWindowMs?: number;
  foldMin?: number;
  now?: number;
  liveMtimeMs?: number;
}

/** Total bytes read per pass at the panel/library default. */
export const DEFAULT_TOTAL_WINDOW_BYTES = 12 * 1024 * 1024;

/** Tail window per `*_timing.log` file. */
export const DEFAULT_TIMING_WINDOW_BYTES = 2 * 1024 * 1024;

interface FileState {
  mtimeMs: number;
  size: number;
  events: Ev[];
  parsed: number;
  bad: number;
}

/**
 * First record timestamp, from a small prefix (no full parse).
 *
 * A torn leading line is normal here — the supervisor appends while we read — so
 * an unparseable line advances instead of aborting, with a small cap so a
 * garbage prefix cannot turn this into a scan.
 */
function firstTsMs(file: string): number | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(65_536, size));
    const got = fs.readSync(fd, buffer, 0, buffer.length, 0);
    let attempts = 0;
    for (const line of buffer.subarray(0, got).toString("utf8").split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") {
        continue;
      }
      attempts += 1;
      if (attempts > 32) {
        return undefined;
      }
      try {
        const ms = Date.parse(String((JSON.parse(trimmed) as { ts?: string }).ts ?? ""));
        if (!Number.isNaN(ms)) {
          return ms;
        }
      } catch {
        // torn or non-JSON prefix line: try the next one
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

interface Selection {
  dir: string;
  run: Run;
  runs: Run[];
  /** Every file owned by the run — the denominator universe. */
  files: ParsedEventFile[];
  /** Owned files the budget allowed to be read this pass (newest first). */
  readFiles: ParsedEventFile[];
  /** Owned files skipped by the total budget (still counted in estimates). */
  skippedFiles: ParsedEventFile[];
  unanchored: boolean;
  sinceMs?: number;
  untilMs?: number;
}

/**
 * Incremental reader over one log dir.
 *
 * A file whose size and mtime are unchanged reuses its previously parsed
 * events: that is what makes a 2 s panel refresh affordable at 32 MB windows.
 * `follow()` additionally tracks read cursors, so it is the path that can see
 * rotation (`x.jsonl` renamed to `x.jsonl.1`) and re-establish a window.
 */
export class LogStore {
  private readonly cache = new Map<string, FileState>();
  private readonly reader: TailReader;
  private readonly timingReader: TailReader;
  /** Parsed stage dumps, reused while (size, mtime) is unchanged. */
  private readonly timing = new Map<
    string,
    { mtimeMs: number; size: number; result: TimingFileResult }
  >();

  constructor(private readonly opts: ScanOptions = {}) {
    this.reader = new TailReader(opts.windowBytes ?? DEFAULT_WINDOW_BYTES);
    this.timingReader = new TailReader(opts.timingWindowBytes ?? DEFAULT_TIMING_WINDOW_BYTES);
  }

  /** Full pass with cached parsing for unchanged files. */
  scan(source: LogSource): ScanResult {
    const selection = this.select(source);
    for (const file of selection.readFiles) {
      const cached = this.cache.get(file.file);
      if (cached && cached.mtimeMs === file.mtimeMs && cached.size === file.size) {
        continue;
      }
      const read = this.reader.readWindow(file.file);
      const stats = { parsed: 0, jsonErrors: 0, missingTs: 0 };
      const events = parseLines(read.lines, file.file, stats);
      this.cache.set(file.file, {
        mtimeMs: file.mtimeMs,
        size: file.size,
        events,
        parsed: stats.parsed,
        bad: stats.jsonErrors + stats.missingTs,
      });
    }
    return this.build(selection);
  }

  /** Incremental pass: read only appended bytes, re-window on rotation. */
  follow(source: LogSource): ScanResult {
    const selection = this.select(source);
    // Only budgeted files: a file not read this pass keeps no fresh state, and
    // reading every owned file each refresh is what froze the host.
    for (const file of selection.readFiles) {
      const cached = this.cache.get(file.file);
      if (!cached) {
        const read = this.reader.readWindow(file.file);
        const stats = { parsed: 0, jsonErrors: 0, missingTs: 0 };
        const events = parseLines(read.lines, file.file, stats);
        this.cache.set(file.file, {
          mtimeMs: file.mtimeMs,
          size: file.size,
          events,
          parsed: stats.parsed,
          bad: stats.jsonErrors + stats.missingTs,
        });
        continue;
      }
      const appended = this.reader.readAppended(file.file);
      if (!appended.rotated && appended.lines.length === 0) {
        continue;
      }
      if (appended.rotated) {
        // Same path now holds a different (fresh) file: keep the old events as
        // history, but never re-parse the new bytes as a continuation.
        const stats = { parsed: 0, jsonErrors: 0, missingTs: 0 };
        const events = parseLines(appended.lines, file.file, stats);
        this.cache.set(file.file, {
          mtimeMs: file.mtimeMs,
          size: file.size,
          events: cached.events.concat(events),
          parsed: cached.parsed + stats.parsed,
          bad: cached.bad + stats.jsonErrors + stats.missingTs,
        });
        continue;
      }
      const stats = { parsed: 0, jsonErrors: 0, missingTs: 0 };
      const events = parseLines(appended.lines, file.file, stats);
      cached.events.push(...events);
      cached.parsed += stats.parsed;
      cached.bad += stats.jsonErrors + stats.missingTs;
      try {
        const stat = fs.statSync(file.file);
        cached.mtimeMs = stat.mtimeMs;
        cached.size = stat.size;
      } catch {
        /* file vanished between stat and read; next pass re-selects it */
      }
    }
    return this.build(selection);
  }

  clearCache(): void {
    this.cache.clear();
    this.reader.reset();
  }

  private select(source: LogSource): Selection {
    const dir = source.dir;
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new Error(`日志目录不存在: ${dir}`);
    }
    const { runs, files } = discoverRuns(dir, {
      now: this.opts.now,
      liveMtimeMs: this.opts.liveMtimeMs,
    });
    const anchors: Array<{ key: number; lowerMs: number }> = [];
    for (const run of runs) {
      const anchorFile = files.find((f) => f.proc === "main" && f.pid === run.key);
      if (anchorFile) {
        const first = firstTsMs(anchorFile.file);
        anchors.push({ key: run.key, lowerMs: first === undefined ? 0 : runLowerBound(first) });
      }
    }
    const unanchored = anchors.length === 0;
    const wantedKey = source.runKey ?? this.opts.runKey;
    let selected: Run | undefined = runs.find((run) => run.key === wantedKey);
    if (!selected && !unanchored) {
      selected = runs[runs.length - 1];
    }
    const attribution = attributeFilesByRun(files, anchors);
    if (selected) {
      const owned = attribution.byRun.get(selected.key) ?? [];
      const plan = this.planRead(owned);
      return {
        dir,
        sinceMs: source.sinceMs,
        untilMs: source.untilMs,
        run: { ...selected, files: owned.map((f) => f.file), unattributed: [] },
        runs,
        files: owned,
        readFiles: plan.read,
        skippedFiles: plan.skipped,
        unanchored,
      };
    }
    // Design §5.4: no `main-*` anchor. Show the newest files inside the byte
    // budget and say so, instead of inventing run boundaries from time gaps.
    const newest = files.slice(-500);
    const plan = this.planRead(newest);
    return {
      dir,
      sinceMs: source.sinceMs,
      untilMs: source.untilMs,
      run: {
        key: wantedKey ?? 0,
        files: newest.map((f) => f.file),
        minTs: "",
        maxTs: "",
        live: false,
        unattributed: files.map((f) => f.file),
      },
      runs,
      files: newest,
      readFiles: plan.read,
      skippedFiles: plan.skipped,
      unanchored,
    };
  }

  get totalWindowBytes(): number {
    return this.opts.totalWindowBytes ?? DEFAULT_TOTAL_WINDOW_BYTES;
  }

  /**
   * Newest-first budget plan over owned files. The newest file always makes it
   * in, however large: an empty panel for a live run is worse than one slightly
   * over budget. While any budget remains another file is admitted, so the pass
   * can overshoot by at most one per-file window — bounded, and stated here
   * because the harness asserts exactly this behaviour.
   */
  private planRead(owned: ParsedEventFile[]): {
    read: ParsedEventFile[];
    skipped: ParsedEventFile[];
  } {
    const per = this.reader.windowBytes;
    const order = owned
      .slice()
      .sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));
    let left = this.totalWindowBytes;
    const read: ParsedEventFile[] = [];
    const skipped: ParsedEventFile[] = [];
    for (const file of order) {
      if (left <= 0) {
        skipped.push(file);
        continue;
      }
      read.push(file);
      left -= Math.min(file.size, per);
    }
    // Keep ownership order for downstream code that assumes it.
    const keep = new Set(read.map((f) => f.file));
    return {
      read: owned.filter((f) => keep.has(f.file)),
      skipped: owned.filter((f) => !keep.has(f.file)),
    };
  }

  /**
   * Stage dumps, cached and tail-windowed.
   *
   * `parseTimingDir` used to `readFileSync` every `*_timing.log` on every pass;
   * with 42 MB of stage dumps that alone was 2.2 s per refresh — the real reason
   * the panel felt frozen. Unchanged files reuse their parsed result; grown
   * files contribute only freshly appended lines (rotated files restart).
   */
  private timingFilesFor(dir: string): {
    files: TimingFileResult[];
    truncated: number;
    bytesRead: number;
    bytesTotal: number;
  } {
    const files: TimingFileResult[] = [];
    let truncated = 0;
    let bytesRead = 0;
    let bytesTotal = 0;
    for (const file of listTimingFiles(dir)) {
      let size = 0;
      let mtimeMs = 0;
      try {
        const st = fs.statSync(file);
        size = st.size;
        mtimeMs = st.mtimeMs;
      } catch {
        continue;
      }
      bytesTotal += size;
      const cached = this.timing.get(file);
      if (cached && cached.size === size && cached.mtimeMs === mtimeMs) {
        files.push(cached.result);
        bytesRead += cached.result.windowBytes;
        truncated += cached.result.truncated ? 1 : 0;
        continue;
      }
      const read = this.timingReader.readAppended(file);
      const fresh = parseTimingLines(read.lines, file, mtimeMs);
      const continued = cached !== undefined && !read.rotated;
      const result: TimingFileResult = {
        file,
        samples: continued ? cached.result.samples.concat(fresh.samples) : fresh.samples,
        lines: continued ? cached.result.lines + fresh.lines : fresh.lines,
        unparsedLines: continued
          ? cached.result.unparsedLines + fresh.unparsedLines
          : fresh.unparsedLines,
        projected: true,
        truncated: size > this.timingReader.windowBytes,
        windowBytes: continued
          ? cached.result.windowBytes +
            Math.min(Math.max(0, size - cached.size), this.timingReader.windowBytes)
          : Math.min(size, this.timingReader.windowBytes),
        totalBytes: size,
      };
      if (result.truncated) {
        truncated += 1;
      }
      bytesRead += result.windowBytes;
      this.timing.set(file, { mtimeMs, size, result });
      files.push(result);
    }
    return { files, truncated, bytesRead, bytesTotal };
  }

  private build(selection: Selection): ScanResult {
    const events: Ev[] = [];
    let parsed = 0;
    let bad = 0;
    let windowedBytes = 0;
    let totalBytes = 0;
    let windowedFiles = 0;
    // Aggregation follows the budget: only files read this pass contribute
    // events. The denominator below still covers every owned file, so a budget
    // cut shows up as "partial sampling", never as a smaller universe.
    for (const file of selection.readFiles) {
      const state = this.cache.get(file.file);
      if (!state) {
        continue;
      }
      events.push(...state.events);
      parsed += state.parsed;
      bad += state.bad;
      totalBytes += file.size;
      // Coverage is counted in events (not files): the UI compares it against
      // `totalEstimate` to decide whether to show "部分采样" and inodes or byte
      // windows do not describe sampling density to a user reading counts.
      const readBytes =
        file.size > this.reader.windowBytes ? this.reader.windowBytes : file.size;
      if (file.size > this.reader.windowBytes) {
        windowedFiles += 1;
      }
      windowedBytes += readBytes;
    }
    sortByTs(events);
    // Optional time slice over the already-read window. It deliberately does not
    // change `coverage`: coverage describes how much of the log was read, and
    // mixing a user-chosen window into it would understate the scan.
    if (selection.sinceMs !== undefined || selection.untilMs !== undefined) {
      const from = selection.sinceMs ?? -Infinity;
      const to = selection.untilMs ?? Infinity;
      const kept = events.filter((ev) => {
        const at = Date.parse(ev.ts);
        return at >= from && at <= to;
      });
      events.length = 0;
      events.push(...kept);
    }
    let skippedBytes = 0;
    for (const file of selection.skippedFiles) {
      skippedBytes += file.size;
    }

    const run = selection.run;
    if (events.length > 0) {
      run.minTs = (events[0] as Ev).ts;
      run.maxTs = (events[events.length - 1] as Ev).ts;
    }

    const now = this.opts.now ?? Date.now();
    const liveLimit = this.opts.liveMtimeMs ?? 30_000;
    for (const other of selection.runs) {
      if (other.key === run.key) {
        other.live = selection.files.some(
          (f) => f.proc === "main" && f.pid === other.key && now - f.mtimeMs < liveLimit,
        );
      } else {
        other.live = false;
      }
    }

    const spans = spansOf(events);
    const allCrashes = listCrashes(selection.dir);
    // `minTs` is the *scanned* span, so it is never a run-boundary test; an
    // unanchored scan has no boundary at all and must therefore show every
    // crash rather than filter against a span that is not a run.
    const crashes = selection.unanchored ? allCrashes : crashesForRun(allCrashes, run);
    const timing = this.timingFilesFor(selection.dir);
    const timingFiles = timing.files;
    const stages = timingFiles.flatMap((file) => file.samples);
    const unparsedTiming = timingFiles.reduce((sum, file) => sum + file.unparsedLines, 0);

    const avgLineBytes = windowedBytes > 0 && parsed > 0 ? windowedBytes / parsed : 0;
    const totalEstimate =
      windowedFiles > 0 && avgLineBytes > 0
        ? Math.round(totalBytes / avgLineBytes)
        : parsed + bad;

    return {
      run,
      runs: selection.runs.map((other) => (other.key === run.key ? run : other)),
      events,
      coverage: {
        scanned: parsed,
        covered: parsed + bad,
        totalEstimate,
        parseErrors: bad + unparsedTiming,
        windowBytes: this.reader.windowBytes,
        totalWindowBytes: this.totalWindowBytes,
        skippedFiles: selection.skippedFiles.length,
        skippedBytes,
        timingWindowBytes: this.timingReader.windowBytes,
        timingTruncatedFiles: timing.truncated,
        timingBytesRead: timing.bytesRead,
        timingBytesTotal: timing.bytesTotal,
        estimated:
          windowedFiles > 0 ||
          selection.skippedFiles.length > 0 ||
          timing.truncated > 0,
        rotated: this.reader.sawRotation(),
      },
      errors: clusterErrors(events, {
        burstWindowMs: this.opts.burstWindowMs,
        foldMin: this.opts.foldMin,
      }),
      latency: computeLatency(spans, { estimated: windowedFiles > 0 }),
      gaps: networkGap(spans),
      gap: gapCoverage(spans),
      stages,
      crashes,
      unanchored: selection.unanchored,
    };
  }
}

/** Convenience wrapper for one-shot scans (tests, exports, ad-hoc analysis). */
export function scanRun(source: LogSource, opts: ScanOptions = {}): ScanResult {
  return new LogStore(opts).scan(source);
}
