#!/usr/bin/env python3
"""CLI client for AutoSurg ControlPlane (:5560)."""

import argparse
import json
import sys
import time

import zmq


class ControlClient:
    def __init__(self, host: str = "localhost", port: int = 5560, timeout_ms: int = 10000):
        self.host = host
        self.port = port
        self.timeout_ms = timeout_ms
        self.context = zmq.Context()
        self.socket = None

    def connect(self) -> bool:
        self.socket = self.context.socket(zmq.REQ)
        # Never block shutdown when a ControlPlane endpoint is unavailable.
        self.socket.setsockopt(zmq.LINGER, 0)
        self.socket.setsockopt(zmq.RCVTIMEO, self.timeout_ms)
        self.socket.setsockopt(zmq.SNDTIMEO, self.timeout_ms)
        self.socket.connect(f"tcp://{self.host}:{self.port}")
        return True

    def request(self, payload: dict) -> dict:
        self.socket.send_string(json.dumps(payload))
        reply = self.socket.recv_string()
        return json.loads(reply)

    def close(self):
        if self.socket:
            self.socket.close(linger=0)
        self.context.term()


def main():
    parser = argparse.ArgumentParser(description="AutoSurg ControlPlane client")
    parser.add_argument("--host", default="localhost")
    parser.add_argument("--port", type=int, default=5560)
    parser.add_argument("--timeout-ms", type=int, default=10000)
    parser.add_argument(
        "action",
        choices=[
            "list",
            "status",
            "restart",
            "start",
            "stop",
            "ping",
            "start_debug",
            "logs",
            "crashes",
            "crash-get",
        ],
        help="Control action",
    )
    parser.add_argument(
        "--module",
        default=None,
        help="Yaml module name (compute / gateway / ingress). Prefer --compute for a compute worker.",
    )
    parser.add_argument(
        "--compute",
        default=None,
        help="Compute worker name (for status/restart/start/stop/start_debug)",
    )
    parser.add_argument(
        "--orchestrator",
        default=None,
        help="Orchestrator name (for restart / start / stop / start_debug)",
    )
    parser.add_argument("--python", default=None, help="Override python executable on restart")
    parser.add_argument("--force", action="store_true", help="Start a disabled module")
    parser.add_argument(
        "--env",
        action="append",
        default=[],
        metavar="KEY=VALUE",
        help="Temporary environment override for a compute start/restart",
    )
    parser.add_argument(
        "--debug-port",
        type=int,
        default=None,
        help="debugpy port for start_debug (default: conventional launch.json port)",
    )
    parser.add_argument(
        "--debug-host",
        default="localhost",
        help="debugpy bind host for start_debug (default: localhost)",
    )
    parser.add_argument("--json", action="store_true", help="Print raw JSON only")
    parser.add_argument("--replica", default=None, help="Replica key (e.g. stereo#0) for logs")
    parser.add_argument("--tail", type=int, default=200, help="Max log/crash lines to return")
    parser.add_argument("--level", default=None, help="Log level filter (comma-separated)")
    parser.add_argument("--request-id", default=None, help="Filter logs by request_id")
    parser.add_argument("--since", default=None, help="ISO timestamp lower bound for logs")
    parser.add_argument("--until", default=None, help="ISO timestamp upper bound for logs")
    parser.add_argument("--crash-id", default=None, help="crash_id for crash-get")
    parser.add_argument("--limit", type=int, default=20, help="Max crash history entries")
    args = parser.parse_args()

    n_targets = sum(
        value is not None for value in (args.module, args.compute, args.orchestrator)
    )
    if n_targets > 1:
        parser.error("use only one of --module, --compute, --orchestrator")

    target = args.orchestrator or args.compute or args.module or "all"

    client = ControlClient(
        host=args.host,
        port=args.port,
        timeout_ms=args.timeout_ms,
    )
    client.connect()

    payload = {"action": args.action}
    if args.action in ("status", "restart", "start", "stop", "start_debug"):
        payload["module"] = target
    if args.action == "logs":
        payload = {
            "action": "logs",
            "module": args.compute or args.module,
            "replica": args.replica,
            "tail": args.tail,
            "level": args.level,
            "request_id": args.request_id,
            "since": args.since,
            "until": args.until,
        }
        payload = {k: v for k, v in payload.items() if v is not None}
    if args.action == "crashes":
        payload = {"action": "crash_history", "limit": args.limit}
        if args.compute or args.module:
            payload["module"] = args.compute or args.module
    if args.action == "crash-get":
        crash_id = args.crash_id or args.module
        if not crash_id:
            parser.error("crash-get requires --crash-id")
        payload = {"action": "crash_get", "crash_id": crash_id}
    if args.action == "start_debug":
        if not args.module and not args.orchestrator and not args.compute:
            parser.error("start_debug requires --compute, --module, or --orchestrator")
        if args.debug_port is not None:
            payload["port"] = args.debug_port
        payload["host"] = args.debug_host
    if args.action == "restart" and args.python:
        payload["python"] = args.python
    if args.action == "start" and args.force:
        payload["force"] = True
    if args.env:
        env = {}
        for item in args.env:
            key, separator, value = item.partition("=")
            if not separator or not key:
                parser.error(f"--env expects KEY=VALUE, got: {item}")
            env[key] = value
        payload["env"] = env
    if args.orchestrator and args.action in (
        "restart",
        "start",
        "stop",
        "start_debug",
    ):
        payload["is_orchestrator"] = True
    if args.compute and args.action in (
        "restart",
        "start",
        "stop",
        "start_debug",
    ):
        payload["is_compute"] = True

    try:
        response = client.request(payload)
    except zmq.Again:
        print("Request timed out", file=sys.stderr)
        sys.exit(1)
    finally:
        client.close()

    if args.json:
        print(json.dumps(response, indent=2))
        return

    if args.action == "list" and "items" in response:
        _print_list_table(response["items"])
        return

    print(json.dumps(response, indent=2))
    if response.get("status") in ("error", "started_not_ready"):
        sys.exit(1)


def _print_list_table(items: list) -> None:
    """Pretty-print modules + orchestrators listing."""
    print(f"{'NAME':<25} {'KIND':<12} {'TYPE':<14} {'ADDR':<45} {'RESTARTABLE'}")
    print("-" * 112)
    for item in items:
        name = item.get("name", "")
        kind = item.get("kind", "")
        typ = item.get("type", "")
        addr = str(item.get("addr", "-"))
        restartable = "yes" if item.get("restartable") else "no"
        print(f"{name:<25} {kind:<12} {typ:<14} {addr:<45} {restartable}")


if __name__ == "__main__":
    main()
