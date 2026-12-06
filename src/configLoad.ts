/**
 * Read modules.yaml the way `autosurg.runtime.module_paths.load_yaml_config` does.
 *
 * The entry file is either a legacy single document or a split pointer:
 * exactly `system:` and `application:`, each naming a fragment beside it.
 * Computes and orchestrators live in the application fragment; ingress and
 * gateways live in the system fragment.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { parseDocument } from "yaml";

export interface JsonMap {
  [key: string]: unknown;
}

export interface LoadedConfig {
  modules: Record<string, JsonMap>;
  orchestrators: Record<string, JsonMap>;
  pathPresets: Record<string, string[]>;
  workspace: JsonMap;
  sharedMemory: Record<string, JsonMap>;
  /** Fragment files to watch, empty for a legacy single-file config. */
  fragmentPaths: string[];
}

function asRecord(value: unknown): JsonMap {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonMap)
    : {};
}

function asModuleMap(value: unknown): Record<string, JsonMap> {
  const record = asRecord(value);
  const modules: Record<string, JsonMap> = {};
  for (const [name, spec] of Object.entries(record)) {
    if (spec && typeof spec === "object" && !Array.isArray(spec)) {
      modules[name] = spec as JsonMap;
    }
  }
  return modules;
}

function readYaml(file: string): JsonMap {
  const text = fs.readFileSync(file, "utf8");
  return asRecord(parseDocument(text, { uniqueKeys: false }).toJS());
}

function isSplitEntry(raw: JsonMap): raw is { system: string; application: string } {
  const keys = Object.keys(raw);
  return (
    keys.length === 2 &&
    typeof raw.system === "string" &&
    raw.system.trim() !== "" &&
    typeof raw.application === "string" &&
    raw.application.trim() !== ""
  );
}

function compose(configPath: string, raw: JsonMap): LoadedConfig {
  const dir = path.dirname(configPath);
  const systemPath = path.resolve(dir, String(raw.system));
  const applicationPath = path.resolve(dir, String(raw.application));
  const system = readYaml(systemPath);
  const application = readYaml(applicationPath);
  const systemModules = asModuleMap(system.modules);
  const ingress: Record<string, JsonMap> = {};
  const gateways: Record<string, JsonMap> = {};
  for (const [name, spec] of Object.entries(systemModules)) {
    const kind = String(spec.kind ?? "compute");
    if (kind === "ingress") {
      ingress[name] = spec;
    } else if (kind === "gateway") {
      gateways[name] = spec;
    }
  }
  const merged = { ...system, ...application };
  return {
    modules: { ...ingress, ...asModuleMap(application.modules), ...gateways },
    orchestrators: asModuleMap(application.orchestrators),
    pathPresets: asRecord(merged.path_presets) as Record<string, string[]>,
    workspace: asRecord(merged.workspace),
    sharedMemory: asModuleMap(merged.shared_memory),
    fragmentPaths: [systemPath, applicationPath],
  };
}

export function loadAutosurgConfig(configPath: string): LoadedConfig {
  const raw = readYaml(configPath);
  if (!isSplitEntry(raw)) {
    return {
      modules: asModuleMap(raw.modules),
      orchestrators: asModuleMap(raw.orchestrators),
      pathPresets: asRecord(raw.path_presets) as Record<string, string[]>,
      workspace: asRecord(raw.workspace),
      sharedMemory: asModuleMap(raw.shared_memory),
      fragmentPaths: [],
    };
  }
  return compose(configPath, raw);
}

export function controlPortFromConfig(configPath: string): number {
  try {
    const port = Number(loadAutosurgConfig(configPath).modules.control_plane?.client_port);
    return Number.isInteger(port) && port > 0 ? port : 5560;
  } catch {
    return 5560;
  }
}

export function computePackageFromConfig(configPath: string): string {
  try {
    const name = String(loadAutosurgConfig(configPath).workspace.compute_package ?? "").trim();
    return name || "compute";
  } catch {
    return "compute";
  }
}
