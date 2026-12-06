/**
 * Split modules.yaml must yield the same modules the running system shows.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { loadAutosurgConfig } from "../src/configLoad";

const configPath = path.resolve(
  __dirname,
  "../../srt-h/system/config/modules.yaml",
);

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    console.log(`ok   ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL ${name}${detail ? ` → ${detail}` : ""}`);
  }
}

if (!fs.existsSync(configPath)) {
  console.log(`SKIP real config missing at ${configPath}`);
  process.exit(0);
}

const loaded = loadAutosurgConfig(configPath);
const computes = Object.entries(loaded.modules).filter(
  ([, spec]) => (spec.kind ?? "compute") === "compute",
);
ok("split config loads computes", computes.length > 0, String(computes.length));
ok("calib is listed", "calib" in loaded.modules);
ok("example is listed", "example" in loaded.modules);
ok("orchestrators are listed", Object.keys(loaded.orchestrators).length > 0);
ok(
  "control plane port stays 5560",
  Number(loaded.modules.control_plane?.client_port) === 5560,
);
ok("compute package comes from the system fragment", loaded.workspace.compute_package === "compute");
ok("ingress is included", loaded.modules.ingress_frame?.kind === "ingress");

const inline = path.join(path.dirname(configPath), "modules.dev.yaml");
if (fs.existsSync(inline)) {
  const dev = loadAutosurgConfig(inline);
  ok("legacy single file still loads", Object.keys(dev.modules).length > 0 || Object.keys(dev.orchestrators).length > 0);
}

if (failed) {
  process.exit(1);
}
console.log("config load ok");
