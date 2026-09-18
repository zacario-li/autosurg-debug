import * as fs from "node:fs";
import * as path from "node:path";
import type { StageSample } from "./types";

/**
 * One duration pair. Both separator families occur in the real files:
 * `freeze=0ms` (orchestrator stage), `EST 39ms` (tracker stage),
 * `DETECT: 197ms` (colon-separated stage dump).
 */
const PAIR_RE = /([A-Za-z][\w.]*)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*ms/g;
const TIMING_SUFFIX = "_timing.log";

export interface TimingFileResult {
  file: string;
  samples: StageSample[];
  /** Non-empty lines in the file. */
  lines: number;
  /** Lines that produced no sample. Surfaced, never silently dropped. */
  unparsedLines: number;
  /** True always: these files carry no timestamp (see `StageSample.ts`). */
  projected: boolean;
  /** True when only the tail window was read (file is larger than the window). */
  truncated: boolean;
  /** Bytes actually read for this result. */
  windowBytes: number;
  /** Real file size, so a truncated result never looks like a full one. */
  totalBytes: number;
}

export interface ParsedTimingLine {
  kind: string;
  /**
   * Every duration on the line, keyed by its own label, lowercased. Nothing is
   * invented: a line like `ORCH_CYCLE tracker=85ms stereo=117ms` has no total,
   * so there is no `total` key — inventing one would make the stacked bar
   * pretend a sum that the system never measured.
   */
  stages: Record<string, number>;
}

/**
 * Parse one timing line.
 *
 * Label-agnostic on purpose: an unknown label like `WARP 3ms` must appear as a
 * new stage rather than be silently dropped, because silently dropping new
 * telemetry is how a panel starts lying about coverage.
 *
 * Observed shapes (from `test/fixtures/log/*_timing.log`):
 *   `ORCH_CYCLE tracker=85ms stereo=117ms`   — leading bare token is the kind
 *   `POINTCLOUD 93721ms`                     — kind carries its own duration
 *   `TAPIR_FEAT 5ms EST 39ms`                — kind duration + stage durations
 *   `PBVS_TOTAL 237ms freeze=0ms init=10ms pipeline=226ms post=0ms`
 */
export function parseTimingLine(line: string): ParsedTimingLine | undefined {
  const re = new RegExp(PAIR_RE.source, "g");
  const pairs: Array<{ name: string; ms: number; at: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(line)) !== null) {
    const name = match[1];
    const ms = Number(match[2]);
    if (name && Number.isFinite(ms)) {
      pairs.push({ name, ms, at: match.index });
    }
  }
  if (pairs.length === 0) {
    return undefined;
  }
  const head = pairs[0] as { name: string; ms: number; at: number };
  const stages: Record<string, number> = {};
  for (const pair of pairs) {
    stages[pair.name.toLowerCase()] = pair.ms;
  }
  // A leading token in front of the first duration names the line
  // (`ORCH_CYCLE …`); otherwise the first label is both kind and measurement.
  const lead = line.slice(0, head.at).trim();
  return { kind: lead !== "" ? lead : head.name, stages };
}

/**
 * Parse one `*_timing.log` file.
 *
 * These files carry **no timestamps** (`PBVS_TOTAL 237ms freeze=0ms …`), so the
 * only honest anchor is the file mtime. Each line is placed at
 * `mtime − (linesAfterIt × gapMs)` with a fixed 50 ms gap: a projection, marked
 * by `projected: true`, never a measurement. The gap cannot be derived from the
 * file itself, because the files do not record spacing.
 */
/**
 * Project already-read lines into samples. Separated from `parseTimingFile` so
 * the panel can feed it a tail window or only freshly appended bytes instead of
 * re-reading a 26 MB stage dump on every refresh.
 *
 * `indexOffset` keeps `lineNo` meaningful when the caller supplies a slice.
 */
export function parseTimingLines(
  lines: string[],
  filePath: string,
  mtimeMs: number,
  opts: { gapMs?: number; indexOffset?: number } = {},
): { samples: StageSample[]; lines: number; unparsedLines: number } {
  const gap = opts.gapMs ?? 50;
  const offset = opts.indexOffset ?? 0;
  const kept = lines.filter((line) => line.trim() !== "");
  const parsed = kept
    .map((line, index) => ({ index, parsed: parseTimingLine(line) }))
    .filter(
      (row): row is { index: number; parsed: ParsedTimingLine } => row.parsed !== undefined,
    );
  const last = kept.length - 1;
  const samples: StageSample[] = parsed.map((row) => ({
    ts: Math.max(0, mtimeMs - (last - row.index) * gap),
    file: path.basename(filePath),
    lineNo: offset + row.index + 1,
    kind: row.parsed.kind,
    stages: row.parsed.stages,
  }));
  return {
    samples,
    lines: kept.length,
    unparsedLines: kept.length - parsed.length,
  };
}

export function parseTimingFile(
  filePath: string,
  opts: { gapMs?: number } = {},
): TimingFileResult {
  let text = "";
  let mtimeMs = 0;
  let size = 0;
  try {
    text = fs.readFileSync(filePath, "utf8");
    const st = fs.statSync(filePath);
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch {
    return {
      file: filePath,
      samples: [],
      lines: 0,
      unparsedLines: 0,
      projected: true,
      truncated: false,
      windowBytes: 0,
      totalBytes: 0,
    };
  }
  const parsed = parseTimingLines(text.split("\n"), filePath, mtimeMs, opts);
  return {
    file: filePath,
    samples: parsed.samples,
    lines: parsed.lines,
    unparsedLines: parsed.unparsedLines,
    projected: true,
    truncated: false,
    windowBytes: size,
    totalBytes: size,
  };
}

/** All `*_timing.log` files directly under the log dir. */
export function listTimingFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(TIMING_SUFFIX))
      .map((name) => path.join(dir, name))
      .sort();
  } catch {
    return [];
  }
}

export function parseTimingDir(dir: string): TimingFileResult[] {
  return listTimingFiles(dir).map((file) => parseTimingFile(file));
}
