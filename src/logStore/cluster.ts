import type { ErrorCluster, Ev, Burst } from "./types";
import { tsMs } from "./parseEvents";

export interface ClusterOptions {
  /** Max gap between events that still count as one continuous burst. */
  burstWindowMs?: number;
  /** Events in one burst needed before the cluster is folded by default. */
  foldMin?: number;
  /** Levels folded into clusters at all. */
  levels?: string[];
  /** Max representatives kept per cluster. */
  sampleSize?: number;
}

const DEFAULT_LEVELS = ["ERROR", "CRITICAL", "WARNING"];

/**
 * Reduce a message to a template so repeats collapse.
 *
 * Rule of construction: **any substring that can differ between two occurrences
 * of the same failure is masked, everything structural is kept.** Concretely:
 * paths → `#`, numbers (with or without a unit) → `#`, request ids → `<rid>`.
 * A mask list keyed on specific units (`ms`, `MB`…) would put every distinct
 * latency in its own cluster — the failure this exists to prevent. Request ids
 * keep their own marker because the panel correlates on them separately.
 *
 * Order matters: request ids are masked before generic hex, because the rid form
 * `NNNNNN-xxxx` is itself all-hex on the left; paths and ids go before bare
 * digits, otherwise `/dev/shm/seg3` becomes `#/seg#` and one failure splits into
 * several clusters.
 */
export function normalizeMessage(message: string): string {
  return message
    .replace(/0x[0-9a-fA-F]+/g, "#")
    .replace(
      /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g,
      "#",
    )
    // request ids are `NNNNNN-xxxx` (system/infra/request_context.py:new_request_id)
    .replace(/\b\d{6}-[0-9a-f]{4}\b/g, "<rid>")
    // Pointer/hash-like tokens identify an occurrence, not the failure. Only
    // tokens that are *entirely* hex and at least 6 long, so arithmetic such as
    // "retry 3 times" or a bare "be" is never mistaken for an identifier.
    .replace(/\b[0-9a-fA-F]{6,}\b/g, "#")
    .replace(/(?:\/\w[\w.+-]*){2,}/g, "#")
    .replace(/\d[\d.,_]*/g, "#")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * `runtime.managed_worker._emit_forwarded` prefixes forwarded child-process log
 * lines with `[module/logger:function:line]`, while the same record also exists
 * bare in that worker's own file. The supervisor is simply saving its child's
 * messages, so its file names must not create a signature of its own: without
 * this, a single real incident shows up twice and doubles in weight.
 *
 * The tag is parsed back into the structural fields it quotes and stripped from
 * the message; only fully shaped tags qualify, so a bracketed word inside a
 * hand-written message stays part of the text.
 */
const FORWARD_TAG_RE = /^\[([\w#.:-]+)\/([\w.]+):([\w.<>-]+):(\d+)\]\s*/;

export interface MessageShape {
  module: string;
  logger: string;
  function: string;
  line: number | null;
  message: string;
}

export function unwrapForwarded(ev: Ev): MessageShape {
  const tag = FORWARD_TAG_RE.exec(ev.message);
  if (!tag) {
    return {
      module: ev.module,
      logger: ev.logger,
      function: ev.function,
      line: ev.line,
      message: ev.message,
    };
  }
  const lineNo = Number(tag[4]);
  return {
    module: tag[1] ?? ev.module,
    logger: tag[2] ?? ev.logger,
    // The frame's own record stores the module's logger tag verbatim.
    function: tag[3] ?? ev.function,
    line: Number.isFinite(lineNo) ? lineNo : null,
    message: ev.message.slice(tag[0].length),
  };
}

export function signatureOf(ev: Ev, template?: string): string {
  const shape = unwrapForwarded(ev);
  const tpl = template ?? normalizeMessage(shape.message);
  return `${ev.level}|${shape.module}|${shape.logger}|${shape.function}|${tpl}`;
}

/** Longest gap-free run inside a cluster; drives the fold decision. */
function longestBurst(
  events: Ev[],
  windowMs: number,
): { best: Burst; runs: Burst[] } {
  const runs: Burst[] = [];
  let start = 0;
  for (let i = 1; i <= events.length; i += 1) {
    const broke =
      i === events.length ||
      tsMs(events[i] as Ev) - tsMs(events[i - 1] as Ev) > windowMs;
    if (broke) {
      const slice = events.slice(start, i);
      runs.push({
        firstTs: (slice[0] as Ev).ts,
        lastTs: (slice[slice.length - 1] as Ev).ts,
        count: slice.length,
      });
      start = i;
    }
  }
  const best = runs.reduce<Burst>(
    (acc, run) => (run.count > acc.count ? run : acc),
    runs[0] ?? { firstTs: "", lastTs: "", count: 0 },
  );
  return { best, runs };
}

/**
 * Fold repeated log lines into countable findings.
 *
 * This is the whole reason the panel exists: one real incident in a captured
 * run emitted ~1.8k ERROR lines, all from `_sample_latency`, all the same
 * symptom. Sorted by `count × level weight` so a single network stall does not
 * occupy 1.8k rows and hide the one real crash beside it.
 */
export function clusterErrors(
  events: Ev[],
  opts: ClusterOptions = {},
): ErrorCluster[] {
  const windowMs = opts.burstWindowMs ?? 5_000;
  const foldMin = opts.foldMin ?? 5;
  const levels = new Set(opts.levels ?? DEFAULT_LEVELS);
  const sampleSize = opts.sampleSize ?? 40;

  const groups = new Map<string, { evs: Ev[]; template: string; shape: MessageShape }>();
  for (const ev of events) {
    if (!levels.has(ev.level)) {
      continue;
    }
    const shape = unwrapForwarded(ev);
    const template = normalizeMessage(shape.message);
    const key = signatureOf(ev, template);
    const group = groups.get(key);
    if (group) {
      group.evs.push(ev);
    } else {
      groups.set(key, { evs: [ev], template, shape });
    }
  }

  const weight: Record<string, number> = { CRITICAL: 4, ERROR: 3, WARNING: 1 };
  const out: ErrorCluster[] = [];
  for (const [signature, group] of groups) {
    const evs = group.evs.slice().sort((a, b) => tsMs(a) - tsMs(b));
    const head = evs[0] as Ev;
    const shape = group.shape;
    const { best, runs } = longestBurst(evs, windowMs);
    const startIdx = evs.findIndex((ev) => ev.ts === best.firstTs);
    const runEvents =
      startIdx >= 0 ? evs.slice(startIdx, startIdx + best.count) : evs;
    const pick = (frac: number): Ev | undefined =>
      runEvents[Math.min(runEvents.length - 1, Math.floor((runEvents.length - 1) * frac))];
    const sample = [pick(0), pick(0.5), pick(1)].filter(
      (ev, index, all): ev is Ev => ev !== undefined && all.indexOf(ev) === index,
    );
    out.push({
      signature,
      level: head.level,
      module: shape.module,
      logger: shape.logger,
      function: shape.function,
      line: shape.line,
      count: evs.length,
      forwardedCopies: evs.filter((ev) => FORWARD_TAG_RE.test(ev.message)).length,
      nativeCopies: evs.filter((ev) => !FORWARD_TAG_RE.test(ev.message)).length,
      firstTs: head.ts,
      lastTs: (evs[evs.length - 1] as Ev).ts,
      burst: best.count >= foldMin,
      bursts: runs.filter((run) => run.count >= 2),
      sample: sample.slice(0, sampleSize),
      template: group.template,
    });
  }
  return out.sort(
    (a, b) =>
      b.count * (weight[b.level] ?? 1) - a.count * (weight[a.level] ?? 1) ||
      Date.parse(b.lastTs) - Date.parse(a.lastTs),
  );
}

/** All clusters of one finding, for the drill-down row. */
export function clusterBySignature(
  events: Ev[],
  signature: string,
): Ev[] {
  return events.filter((ev) => signatureOf(ev) === signature);
}
