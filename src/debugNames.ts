/**
 * Debug-session labels shared by the sidebar and the attach commands.
 * Kept free of the `vscode` module so the naming rules can be tested directly.
 */

import * as path from "node:path";

export interface LiveDebug {
  module: string;
  sessionId: string;
  sessionName: string;
  pid?: number;
  port?: number;
  main: boolean;
  pausedFile?: string;
  pausedLine?: number;
  frameId?: number;
  action?: string;
  requestId?: string;
}

const ATTACH_NAME = /^AutoSurg: (.+) \((?:pid (\d+) @ )?(\d+)\)$/;

export function formatAttachSessionName(
  module: string,
  port: number,
  pid?: number,
): string {
  const where =
    pid !== undefined && Number.isInteger(pid) ? `pid ${pid} @ ${port}` : String(port);
  return `AutoSurg: ${module} (${where})`;
}

export function parseAttachSessionName(
  name: string,
): { module: string; pid?: number; port: number } | undefined {
  const match = ATTACH_NAME.exec(name);
  if (!match) {
    return undefined;
  }
  const pid = match[2] ? Number(match[2]) : undefined;
  return {
    module: match[1],
    pid: pid !== undefined && Number.isInteger(pid) ? pid : undefined,
    port: Number(match[3]),
  };
}

export function debugLabel(live: LiveDebug | undefined): string {
  if (!live) {
    return "";
  }
  const bits = [
    live.pid !== undefined ? `attached pid ${live.pid}` : "attached",
  ];
  if (live.pausedFile && live.pausedLine) {
    bits.push(`paused ${path.basename(live.pausedFile)}:${live.pausedLine}`);
  }
  if (live.action) {
    bits.push(live.action);
  }
  if (live.requestId && live.requestId !== "-") {
    bits.push(live.requestId.length > 14 ? live.requestId.slice(0, 8) : live.requestId);
  }
  return bits.join(" · ");
}
