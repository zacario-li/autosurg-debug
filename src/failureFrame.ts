/**
 * Turn a crash traceback or structured error into a workspace source line.
 *
 * The system console already explains a failure. This module only finds the
 * file and line the debugger should stop on. Library frames are skipped, and
 * a path recorded on another machine is accepted when its suffix lands inside
 * a workspace root.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface CodeFrame {
  file: string;
  line: number;
}

const FRAME_RE = /File "([^"\n]+?\.py)", line (\d{1,7})/g;

const LIBRARY_RE =
  /(?:^|\/)(?:site-packages|dist-packages|debugpy|pydevd|_pydevd)(?:\/|$)|\/lib\/python\d|\/Lib\//;

const PATH_MARKERS = [
  "system/compute/",
  "system/orchestrators/",
  "system/autosurg/",
  "compute/",
  "orchestrators/",
  "autosurg/",
];

const SKIP_DIRS = new Set([
  ".git",
  ".venv",
  "venv",
  "node_modules",
  "dist",
  "__pycache__",
  "site-packages",
  "dist-packages",
]);

export function textFromTail(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map((line) => String(line ?? "")).join("\n");
  }
  return typeof value === "string" ? value : "";
}

export function framesInText(text: string): CodeFrame[] {
  const frames: CodeFrame[] = [];
  for (const match of text.matchAll(FRAME_RE)) {
    const line = Number(match[2]);
    if (Number.isInteger(line) && line > 0) {
      frames.push({ file: match[1], line });
    }
  }
  return frames;
}

export function isLibraryFrame(file: string): boolean {
  return LIBRARY_RE.test(file.replace(/\\/g, "/"));
}

export function candidatePaths(file: string, roots: string[]): string[] {
  const out: string[] = [];
  const push = (candidate: string) => {
    if (candidate && !out.includes(candidate)) {
      out.push(candidate);
    }
  };
  if (path.isAbsolute(file)) {
    push(path.normalize(file));
  } else {
    for (const root of roots) {
      push(path.join(root, file));
    }
  }
  const norm = file.replace(/\\/g, "/");
  for (const marker of PATH_MARKERS) {
    const at = norm.lastIndexOf(marker);
    if (at < 0) {
      continue;
    }
    const rel = norm.slice(at);
    for (const root of roots) {
      push(path.join(root, rel));
    }
  }
  return out;
}

function isInside(file: string, root: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function resolveUserFrame(
  frames: readonly CodeFrame[],
  roots: readonly string[],
  exists: (file: string) => boolean,
): CodeFrame | undefined {
  let fallback: CodeFrame | undefined;
  for (const frame of [...frames].reverse()) {
    if (isLibraryFrame(frame.file)) {
      continue;
    }
    for (const candidate of candidatePaths(frame.file, [...roots])) {
      if (!exists(candidate)) {
        continue;
      }
      const hit = { file: path.resolve(candidate), line: frame.line };
      if (roots.some((root) => isInside(hit.file, root))) {
        return hit;
      }
      fallback ??= hit;
    }
  }
  return fallback;
}

/** How many trailing path parts `remote` and `local` share. */
export function suffixScore(remote: string, local: string): number {
  const left = remote.replace(/\\/g, "/").split("/").filter(Boolean);
  const right = local.replace(/\\/g, "/").split("/").filter(Boolean);
  let score = 0;
  while (
    score < left.length &&
    score < right.length &&
    left[left.length - 1 - score] === right[right.length - 1 - score]
  ) {
    score += 1;
  }
  return score;
}

/**
 * Pick a local file when the recorded path does not exist here.
 * A single shared directory name is not enough: two `utils.py` files must not
 * collapse into one guess. Ties return nothing.
 */
export function matchBySuffix(
  file: string,
  files: readonly string[],
): string | undefined {
  let best: { file: string; score: number } | undefined;
  let tie = false;
  for (const local of files) {
    const score = suffixScore(file, local);
    if (score < 2) {
      continue;
    }
    if (!best || score > best.score) {
      best = { file: local, score };
      tie = false;
    } else if (
      score === best.score &&
      path.resolve(local) !== path.resolve(best.file)
    ) {
      tie = true;
    }
  }
  return best && !tie ? path.resolve(best.file) : undefined;
}

export function collectPythonFiles(roots: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (dir: string, depth: number) => {
    if (depth < 0 || seen.has(dir)) {
      return;
    }
    seen.add(dir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        continue;
      }
      if (entry.isDirectory()) {
        walk(full, depth - 1);
      } else if (entry.isFile() && entry.name.endsWith(".py")) {
        out.push(full);
      }
    }
  };
  for (const root of roots) {
    for (const name of ["compute", "orchestrators", "autosurg"]) {
      walk(path.join(root, name), 6);
      walk(path.join(root, "system", name), 6);
    }
  }
  return out;
}

export function resolveFailureFrame(
  frames: readonly CodeFrame[],
  roots: readonly string[],
  exists: (file: string) => boolean = fs.existsSync,
  files: readonly string[] = [],
): CodeFrame | undefined {
  const direct = resolveUserFrame(frames, roots, exists);
  if (direct) {
    return direct;
  }
  for (const frame of [...frames].reverse()) {
    if (isLibraryFrame(frame.file)) {
      continue;
    }
    const local = matchBySuffix(frame.file, files);
    if (local && exists(local)) {
      return { file: local, line: frame.line };
    }
  }
  return undefined;
}
