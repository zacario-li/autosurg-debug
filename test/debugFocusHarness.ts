/**
 * Pure checks for the debug-first helpers: traceback → workspace line,
 * action handler location, and attach session names.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { locateActionHandler } from "../src/actionLocate";
import {
  debugLabel,
  formatAttachSessionName,
  parseAttachSessionName,
  type LiveDebug,
} from "../src/debugNames";
import {
  framesInText,
  isLibraryFrame,
  matchBySuffix,
  resolveFailureFrame,
  textFromTail,
} from "../src/failureFrame";

let pass = 0;
const fails: string[] = [];
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    pass += 1;
    console.log(`ok   ${name}`);
  } else {
    fails.push(name + (detail ? ` → ${detail}` : ""));
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ""}`);
  }
}

const trace = [
  'Traceback (most recent call last):',
  '  File "/opt/gpu/system/compute/compute_stereo.py", line 1981, in _handle_run_point_cloud',
  '  File "/usr/lib/python3.12/site-packages/torch/nn/modules/module.py", line 3, in _call',
  "RuntimeError: engine",
].join("\n");

const frames = framesInText(trace);
ok("traceback finds both frames", frames.length === 2);
ok("innermost frame is the library", frames[1]?.line === 3);
ok("site-packages is a library frame", isLibraryFrame(frames[1].file));
ok("compute file is not a library frame", !isLibraryFrame(frames[0].file));

const root = fs.mkdtempSync(path.join(os.tmpdir(), "autosurg-debug-"));
const local = path.join(root, "compute", "compute_stereo.py");
fs.mkdirSync(path.dirname(local), { recursive: true });
fs.writeFileSync(local, "def _handle_run_point_cloud(self, request):\n    return request\n");

const resolved = resolveFailureFrame(frames, [root]);
ok(
  "remote traceback resolves to the workspace file",
  resolved?.file === path.resolve(local) && resolved.line === 1981,
  JSON.stringify(resolved),
);

ok(
  "stderr tail may be a list of lines",
  framesInText(textFromTail(trace.split("\n"))).length === 2,
);

const ambiguous = [
  path.join(root, "compute", "utils.py"),
  path.join(root, "orchestrators", "utils.py"),
];
ok(
  "two utils.py files are not guessed",
  matchBySuffix("/opt/other/utils.py", ambiguous) === undefined,
);
ok(
  "a two-part suffix picks one file",
  matchBySuffix("/opt/gpu/system/compute/compute_stereo.py", [local]) ===
    path.resolve(local),
);

const source = [
  "class Stereo:",
  "    def _handle_custom(self, request):",
  "        action = request.get('action')",
  '        if action == "help":',
  "            return {}",
  "    def _handle_run_point_cloud(self, request):",
  "        return request",
].join("\n");
ok("handler def wins over the action branch", locateActionHandler(source, "run_point_cloud")?.line === 6);
ok("inlined action uses the comparison", locateActionHandler(source, "help")?.line === 4);
ok("unknown action has no line", locateActionHandler(source, "missing") === undefined);
ok("unsafe action text is rejected", locateActionHandler(source, "help\\n") === undefined);

const named = formatAttachSessionName("stereo#1", 5682, 4321);
const parsed = parseAttachSessionName(named);
ok("session name round-trips pid and replica", parsed?.module === "stereo#1" && parsed.pid === 4321 && parsed.port === 5682, named);
ok(
  "port-only names still parse",
  parseAttachSessionName("AutoSurg: stereo (5682)")?.port === 5682,
);

const live: LiveDebug = {
  module: "stereo#1",
  sessionId: "1",
  sessionName: named,
  pid: 4321,
  port: 5682,
  main: false,
  pausedFile: local,
  pausedLine: 6,
  action: "run_point_cloud",
  requestId: "abc123",
};
ok(
  "pause label names the file, action, and request",
  debugLabel(live) === "attached pid 4321 · paused compute_stereo.py:6 · run_point_cloud · abc123",
  debugLabel(live),
);

fs.rmSync(root, { recursive: true, force: true });

if (fails.length) {
  console.error(`\n${fails.length} failed`);
  process.exit(1);
}
console.log(`\n${pass} passed`);
