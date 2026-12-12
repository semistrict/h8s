#!/usr/bin/env python3
"""Deterministic multi-region, multi-cloud simulation for hallucin8s (h8s) on Mac HVF.

Boots 5 real Linux VMs inside Rewind VM (`ClusterService` gRPC):
  - proxy      (10.0.0.10) : Rust `h8s-node` in weighted reverse-proxy mode
  - us-east-1  (10.0.0.11) : Rust `h8s-node` worker in `rewind:us-east`
  - us-east-2  (10.0.0.12) : Rust `h8s-node` worker in `rewind:us-east`
  - eu-west-1  (10.0.0.21) : Rust `h8s-node` worker in `rewind:eu-west`
  - traffic    (10.0.0.5)  : HTTP traffic generator over the deterministic virtual switch

Bridges guest VMs (`http://rewind` signals & barriers) to the local Cloudflare Workers
control plane (`GlobalAgentDO` + `RegionAgentDO` SQLite Drizzle DOs via Workers RPC).
"""

import asyncio
import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
REWIND_SDK = Path(os.environ.get("REWIND_SDK_DIR", str(Path.home() / "src" / "rewindvm" / "sdk" / "python")))
sys.path.insert(0, str(REWIND_SDK))

from rewind import Cluster  # noqa: E402

BIN_DIR = REPO_ROOT / "node" / "target" / "aarch64-unknown-linux-musl" / "release"
H8S_NODE_BIN = BIN_DIR / "h8s-node"
DEMO_APP_BIN = BIN_DIR / "demo-app"


def http_json(url: str, method: str = "GET", body: dict[str, Any] | None = None) -> Any:
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        err_body = err.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"HTTP {err.code} on {method} {url}: {err_body}") from err


def wait_for_control_plane(base_url: str, timeout_s: float = 25.0) -> None:
    deadline = time.monotonic() + timeout_s
    last_err = None
    while time.monotonic() < deadline:
        try:
            http_json(f"{base_url}/api/bridge/overview")
            return
        except Exception as err:  # noqa: BLE001
            last_err = err
            time.sleep(0.3)
    raise RuntimeError(f"Control plane at {base_url} did not become ready: {last_err}")


def ensure_binaries() -> tuple[str, str]:
    if not H8S_NODE_BIN.exists() or not DEMO_APP_BIN.exists():
        print("[sim] building static aarch64-unknown-linux-musl Rust binaries...", flush=True)
        subprocess.run(
            ["cargo", "build", "--release", "--target", "aarch64-unknown-linux-musl"],
            cwd=REPO_ROOT / "node",
            check=True,
        )
    node_b64 = base64.b64encode(H8S_NODE_BIN.read_bytes()).decode("ascii")
    app_b64 = base64.b64encode(DEMO_APP_BIN.read_bytes()).decode("ascii")
    return node_b64, app_b64


async def dispatch_and_await(
    c: Cluster,
    node_name: str,
    region_id: str,
    cmd: dict[str, Any],
    base_url: str,
) -> dict[str, Any]:
    """Delivers one command to a parked h8s-node over http://rewind/barrier/cmd and waits for result."""
    await c.wait_signal("cmd", node=node_name, barrier=True, timeout_ms=25_000)
    await c.release("cmd", cmd, node=node_name)
    sig = await c.wait_signal("h8s", node=node_name, timeout_ms=25_000)
    assert sig is not None, f"timed out waiting for h8s command_result from {node_name}"
    event = sig.json()
    encoded_region = urllib.parse.quote(region_id, safe="")
    http_json(f"{base_url}/api/bridge/regions/{encoded_region}/events", method="POST", body=event)
    return event


async def drain_pending_commands(
    c: Cluster,
    base_url: str,
    node_regions: dict[str, str],
) -> list[dict[str, Any]]:
    """Polls all pending commands queued by RegionAgentDOs and executes them on the guest VMs."""
    results: list[dict[str, Any]] = []
    for node_name, region_id in node_regions.items():
        encoded_region = urllib.parse.quote(region_id, safe="")
        encoded_node = urllib.parse.quote(node_name, safe="")
        resp = http_json(f"{base_url}/api/bridge/regions/{encoded_region}/nodes/{encoded_node}/commands")
        for cmd in resp.get("commands", []):
            print(f"[bridge] -> {node_name} ({region_id}): {cmd['type']}", flush=True)
            res = await dispatch_and_await(c, node_name, region_id, cmd, base_url)
            results.append(res)
    return results


def make_boot_script(region_id: str, role: str) -> str:
    return (
        "set -e\n"
        "mkdir -p /app\n"
        "/rewind/tools/bin/base64 -d /app/h8s-node.b64 > /app/h8s-node\n"
        "/rewind/tools/bin/base64 -d /app/demo-app.b64 > /app/demo-app\n"
        "chmod +x /app/h8s-node /app/demo-app\n"
        f"export H8S_TRANSPORT=rewind H8S_REGION_ID={region_id} H8S_PROVIDER=rewind H8S_ROLE={role} H8S_PROXY_PORT=8080\n"
        "exec /app/h8s-node\n"
    )


TRAFFIC_SCRIPT = """\
set -e
sig() {
  printf 'POST /signal/%s HTTP/1.1\\r\\nHost: rewind\\r\\nContent-Length: %d\\r\\nConnection: close\\r\\n\\r\\n%s' \
    "$1" "${#2}" "$2" | /rewind/tools/bin/nc 10.0.0.254 80 >/dev/null
}
bar() {
  printf 'GET /barrier/%s HTTP/1.1\\r\\nHost: rewind\\r\\nConnection: close\\r\\n\\r\\n' \
    "$1" | /rewind/tools/bin/nc 10.0.0.254 80 >/dev/null
}
send_batch() {
  count="$1"
  ok=0
  err=0
  i=0
  while [ "$i" -lt "$count" ]; do
    resp=$(printf 'GET /checkout HTTP/1.1\\r\\nHost: api\\r\\nConnection: close\\r\\n\\r\\n' | /rewind/tools/bin/nc -w 2 10.0.0.10 8080 2>/dev/null || true)
    case "$resp" in
      *"200 OK"*) ok=$((ok + 1)) ;;
      *) err=$((err + 1)) ;;
    esac
    i=$((i + 1))
  done
  echo "ok=$ok err=$err"
}
sig traffic_ready ready
bar batch1
sig batch1 "$(send_batch 12)"
bar batch2
sig batch2 "$(send_batch 20)"
bar batch3
sig batch3 "$(send_batch 10)"
sig traffic_done done
"""


async def run_simulation(base_url: str) -> None:
    node_b64, app_b64 = ensure_binaries()
    guest_files = {
        "/app/h8s-node.b64": node_b64,
        "/app/demo-app.b64": app_b64,
    }

    node_regions = {
        "proxy": "rewind:us-east",
        "us-east-1": "rewind:us-east",
        "us-east-2": "rewind:us-east",
        "eu-west-1": "rewind:eu-west",
    }

    print("[sim] 1. Registering multi-region control plane (rewind:us-east + rewind:eu-west)...", flush=True)
    http_json(
        f"{base_url}/api/bridge/regions",
        method="POST",
        body={
            "regionId": "rewind:us-east",
            "provider": "rewind",
            "locationHint": "enam",
            "displayName": "Rewind US-East",
        },
    )
    http_json(
        f"{base_url}/api/bridge/regions",
        method="POST",
        body={
            "regionId": "rewind:eu-west",
            "provider": "rewind",
            "locationHint": "weur",
            "displayName": "Rewind EU-West",
        },
    )

    async with Cluster(
        "h8s-multi-region-canary",
        latency_ms=1,
        jitter_us=100,
        mem_mib=192,
        stop_when="driver",
        max_virtual_ms=120_000,
        echo=os.environ.get("REWIND_ECHO") == "1",
    ) as c:
        c.add_node(
            "proxy",
            make_boot_script("rewind:us-east", "proxy"),
            ip="10.0.0.10",
            dc="us-east",
            role="service",
            files=guest_files,
        )
        n_us1 = c.add_node(
            "us-east-1",
            make_boot_script("rewind:us-east", "worker"),
            ip="10.0.0.11",
            dc="us-east",
            role="service",
            files=guest_files,
        )
        n_us2 = c.add_node(
            "us-east-2",
            make_boot_script("rewind:us-east", "worker"),
            ip="10.0.0.12",
            dc="us-east",
            role="service",
            files=guest_files,
        )
        c.add_node(
            "eu-west-1",
            make_boot_script("rewind:eu-west", "worker"),
            ip="10.0.0.21",
            dc="eu-west",
            role="service",
            files=guest_files,
        )
        traffic = c.add_node(
            "traffic",
            TRAFFIC_SCRIPT,
            ip="10.0.0.5",
            dc="us-east",
            role="driver",
        )

        print("[sim] 2. Booting 5-VM deterministic cluster on Apple Silicon HVF...", flush=True)
        await c.start()

        # Simulate realistic 85ms transatlantic RTT between us-east and eu-west!
        await c.set_link("proxy", "eu-west-1", latency_ms=85, bidirectional=True)

        # Wait for all 4 h8s-node VMs to register via http://rewind/signal/h8s.
        seen: set[str] = set()
        while len(seen) < len(node_regions):
            sig = await c.wait_signal("h8s", timeout_ms=40_000)
            assert sig is not None, f"timed out waiting for node hello; seen={seen}"
            event = sig.json()
            assert event["type"] == "hello", event
            node_id = event["nodeId"]
            region_id = event["regionId"]
            seen.add(node_id)
            encoded_region = urllib.parse.quote(region_id, safe="")
            http_json(f"{base_url}/api/bridge/regions/{encoded_region}/events", method="POST", body=event)
            print(f"[sim]    node online: {node_id} ({region_id}) ip={event['ip']} role={event['role']}", flush=True)

        await traffic.wait_signal("traffic_ready", timeout_ms=20_000)

        # Phase 1: Direct deploy healthy baseline api@v1 to BOTH regions.
        print("[sim] 3. Deploying healthy baseline api@v1 to both regions...", flush=True)
        r1 = http_json(
            f"{base_url}/api/bridge/deploy",
            method="POST",
            body={
                "service": "api",
                "version": "v1",
                "command": "/app/demo-app",
                "port": 8081,
                "strategy": "direct",
                "env": {"ERROR_RATE_PCT": "0"},
            },
        )
        print(f"[sim]    global rollout {r1['id']}: status={r1['status']} phase={r1['phase']}", flush=True)
        await drain_pending_commands(c, base_url, node_regions)
        await c.advance(ms=150)

        # Run baseline traffic batch 1.
        await traffic.wait_signal("batch1", barrier=True, timeout_ms=20_000)
        await traffic.release("batch1")
        b1 = await traffic.wait_signal("batch1", timeout_ms=20_000)
        print(f"[sim]    baseline traffic (v1): {b1.payload}", flush=True)
        assert b1 is not None and "err=0" in b1.payload, f"Expected 0 baseline errors, got {b1}"

        # Snapshot steady state right before canary deploy (for instant time-travel skill TDD!).
        snap = await c.snapshot("steady-state-v1")
        print(f"[sim]    saved Rewind snapshot: {snap}", flush=True)

        # Phase 2: Canary rollout of BUGGY api@v2 (50% 500s + panic logs) in Wave 0 (rewind:us-east).
        print("[sim] 4. Deploying BUGGY api@v2 as multi-region canary (Wave 0: rewind:us-east)...", flush=True)
        r2 = http_json(
            f"{base_url}/api/bridge/deploy",
            method="POST",
            body={
                "service": "api",
                "version": "v2",
                "command": "/app/demo-app",
                "port": 8081,
                "strategy": "canary",
                "canaryRegion": "rewind:us-east",
                "env": {
                    "ERROR_RATE_PCT": "50",
                    "BUG_LOG": "ERROR: panic in checkout handler: nil pointer dereference",
                },
                "prompt": "Roll out api@v2 canary in rewind:us-east first; abort globally if logs look bad.",
            },
        )
        print(f"[sim]    global rollout {r2['id']}: phase={r2['phase']} statuses={r2['regionStatuses']}", flush=True)
        assert r2["regionStatuses"]["rewind:eu-west"]["status"] == "pending_wave", r2

        # Execute start_workload (v2 on us-east-2) and set_routes (90% v1 / 10% v2 on proxy).
        await drain_pending_commands(c, base_url, node_regions)
        await c.advance(ms=150)

        # Run canary soak traffic batch 2 (20 requests -> ~18 to v1, ~2 to buggy v2!).
        await traffic.wait_signal("batch2", barrier=True, timeout_ms=20_000)
        await traffic.release("batch2")
        b2 = await traffic.wait_signal("batch2", timeout_ms=20_000)
        print(f"[sim]    canary soak traffic (90% v1 / 10% v2): {b2.payload}", flush=True)

        # Pull real workload logs from BOTH us-east-1 (v1) and us-east-2 (v2) via h8s-node!
        v1_logs_res = await dispatch_and_await(
            c,
            "us-east-1",
            "rewind:us-east",
            {"type": "fetch_logs", "requestId": "logs-v1", "workloadId": "api@v1", "tail": 100},
            base_url,
        )
        v2_logs_res = await dispatch_and_await(
            c,
            "us-east-2",
            "rewind:us-east",
            {"type": "fetch_logs", "requestId": "logs-v2", "workloadId": "api@v2", "tail": 100},
            base_url,
        )
        v1_logs = v1_logs_res.get("logs", [])
        v2_logs = v2_logs_res.get("logs", [])
        print(f"[sim]    fetched real guest logs: v1={len(v1_logs)} lines, v2={len(v2_logs)} lines", flush=True)
        for line in v2_logs:
            if "ERROR" in line:
                print(f"[sim]    [v2 log] {line}", flush=True)

        # Evaluate canary soak using `skills/regional/canary-rollout/SKILL.md`!
        encoded_us = urllib.parse.quote("rewind:us-east", safe="")
        eval_res = http_json(
            f"{base_url}/api/bridge/regions/{encoded_us}/rollouts/{r2['id']}/evaluate",
            method="POST",
            body={"baselineLogs": v1_logs, "candidateLogs": v2_logs},
        )
        print(f"[sim]    canary evaluation result: status={eval_res['status']} usedLlm={eval_res['usedLlm']}", flush=True)
        print(f"[sim]    diagnosis: {eval_res['diagnosis']}", flush=True)
        assert eval_res["status"] == "rolled_back", f"Expected automatic rollback, got {eval_res}"

        # Execute rollback commands (set_routes 100% v1 + stop_workload api@v2)!
        await drain_pending_commands(c, base_url, node_regions)
        await c.advance(ms=100)

        # Verify traffic batch 3 is back to 100% healthy v1!
        await traffic.wait_signal("batch3", barrier=True, timeout_ms=20_000)
        await traffic.release("batch3")
        b3 = await traffic.wait_signal("batch3", timeout_ms=20_000)
        print(f"[sim]    post-rollback traffic (100% v1): {b3.payload}", flush=True)
        assert b3 is not None and "err=0" in b3.payload, f"Expected 0 post-rollback errors, got {b3}"

        # Verify GlobalAgentDO halted Wave 1 so rewind:eu-west was NEVER touched!
        overview = http_json(f"{base_url}/api/bridge/overview")
        latest = overview["rollouts"][0]
        assert latest["status"] == "halted", latest
        assert latest["regionStatuses"]["rewind:eu-west"]["status"] == "halted_untouched", latest
        print("[sim] 5. Verified: GlobalAgentDO HALTED rollout; rewind:eu-west untouched!", flush=True)

        # Phase 3: Simulate full rewind:us-east blackout -> test global multi-cloud-failover skill!
        print("[sim] 6. Simulating full rewind:us-east regional blackout (crash us-east-1 + us-east-2)...", flush=True)
        await n_us1.crash()
        await n_us2.crash()
        http_json(
            f"{base_url}/api/bridge/regions/{encoded_us}/nodes/us-east-1/offline",
            method="POST",
            body={"reason": "vm_crashed"},
        )
        http_json(
            f"{base_url}/api/bridge/regions/{encoded_us}/nodes/us-east-2/offline",
            method="POST",
            body={"reason": "vm_crashed"},
        )
        overview_after = http_json(f"{base_url}/api/bridge/overview")
        by_region = {r["regionId"]: r for r in overview_after["regions"]}
        print(
            f"[sim]    post-failover weights: us-east={by_region['rewind:us-east']['trafficWeight']}% "
            f"eu-west={by_region['rewind:eu-west']['trafficWeight']}%",
            flush=True,
        )
        assert by_region["rewind:us-east"]["trafficWeight"] == 0, by_region
        assert by_region["rewind:eu-west"]["trafficWeight"] == 100, by_region

        await traffic.wait_signal("traffic_done", timeout_ms=10_000)
        await traffic.wait_exit(timeout_ms=10_000)
        res = await c.finish(verdict="passed")
        print(
            f"\n[PASS] hallucin8s deterministic HVF multi-region simulation recorded: "
            f"cluster={res['id']} virtual_time={res['outcome']['cluster_ns'] / 1e6:.1f}ms",
            flush=True,
        )


def main() -> None:
    external_url = os.environ.get("H8S_URL")
    server_proc: subprocess.Popen[bytes] | None = None
    state_dir: str | None = None

    if external_url:
        base_url = external_url.rstrip("/")
    else:
        port = os.environ.get("H8S_DEV_PORT", "8791")
        base_url = f"http://127.0.0.1:{port}"
        state_dir = tempfile.mkdtemp(prefix="h8s-sim-state-")
        print(f"[sim] starting local Cloudflare dev server (`cf dev -- --port {port}`, state={state_dir})...", flush=True)
        dev_env = dict(os.environ)
        dev_env["H8S_DEV_STATE"] = state_dir
        server_proc = subprocess.Popen(
            ["cf", "dev", "--", "--port", port, "--host", "127.0.0.1"],
            cwd=REPO_ROOT / "apps" / "web",
            env=dev_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )

    try:
        wait_for_control_plane(base_url)
        asyncio.run(run_simulation(base_url))
    finally:
        if server_proc is not None:
            server_proc.terminate()
            try:
                server_proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                server_proc.kill()
        if state_dir is not None:
            shutil.rmtree(state_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
