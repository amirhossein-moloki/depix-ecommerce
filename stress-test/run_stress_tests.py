#!/usr/bin/env python3
"""Automated Docker stress testing orchestrator for depix-ecommerce."""

import json
import os
import platform
import re
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
STRESS_DIR = ROOT_DIR / "stress-test"
RESULTS_DIR = ROOT_DIR / "stress-test-results"
PROJECT_NAME = "depix-stress"

# Proportional weights summing to 1.0 across all 7 long-running services
SERVICE_WEIGHTS = {
    "medusa": {"ram": 0.4375, "cpu": 0.35},
    "blog": {"ram": 0.1875, "cpu": 0.25},
    "postgres": {"ram": 0.1875, "cpu": 0.175},
    "redis": {"ram": 0.0625, "cpu": 0.05},
    "nginx": {"ram": 0.03125, "cpu": 0.05},
    "blog-celery-worker": {"ram": 0.0625, "cpu": 0.075},
    "blog-celery-beat": {"ram": 0.03125, "cpu": 0.05},
}

CONFIGURATIONS = [
    {"id": "test1_4gb_2cpu", "label": "Test 1 (4 GB RAM / 2 CPU)", "ram_mb": 4096, "cpus": 2.0},
    {"id": "test2_6gb_2cpu", "label": "Test 2 (6 GB RAM / 2 CPU)", "ram_mb": 6144, "cpus": 2.0},
    {"id": "test3_8gb_4cpu", "label": "Test 3 (8 GB RAM / 4 CPU)", "ram_mb": 8192, "cpus": 4.0},
    {"id": "test4_12gb_6cpu", "label": "Test 4 (12 GB RAM / 6 CPU)", "ram_mb": 12288, "cpus": 6.0},
]

LONG_RUNNING_SERVICES = list(SERVICE_WEIGHTS.keys())


def run_cmd(cmd, check=True, capture=True, cwd=ROOT_DIR):
    return subprocess.run(
        cmd,
        cwd=cwd,
        check=check,
        text=True,
        capture_output=capture,
    )


def get_host_info():
    meminfo = {}
    with open("/proc/meminfo") as f:
        for line in f:
            k, v = line.split(":", 1)
            meminfo[k.strip()] = int(v.strip().split()[0])  # kB

    cpu_model = "Unknown"
    with open("/proc/cpuinfo") as f:
        for line in f:
            if line.startswith("model name"):
                cpu_model = line.split(":", 1)[1].strip()
                break

    docker_ver = run_cmd(["docker", "--version"]).stdout.strip()
    compose_ver = run_cmd(["docker", "compose", "version"]).stdout.strip()

    return {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "os": platform.platform(),
        "kernel": platform.release(),
        "arch": platform.machine(),
        "cpu_model": cpu_model,
        "cpu_cores": os.cpu_count(),
        "total_ram_mb": round(meminfo["MemTotal"] / 1024, 1),
        "available_ram_mb": round(meminfo["MemAvailable"] / 1024, 1),
        "total_swap_mb": round(meminfo["SwapTotal"] / 1024, 1),
        "docker_version": docker_ver,
        "compose_version": compose_ver,
    }


def get_host_mem_snapshot():
    meminfo = {}
    with open("/proc/meminfo") as f:
        for line in f:
            k, v = line.split(":", 1)
            meminfo[k.strip()] = int(v.strip().split()[0])
    with open("/proc/loadavg") as f:
        loadavg = f.read().strip().split()[:3]
    swap_total = meminfo.get("SwapTotal", 1) or 1
    swap_free = meminfo.get("SwapFree", 0)
    return {
        "mem_available_mb": round(meminfo["MemAvailable"] / 1024, 1),
        "mem_used_mb": round((meminfo["MemTotal"] - meminfo["MemAvailable"]) / 1024, 1),
        "swap_used_pct": round(((swap_total - swap_free) / swap_total) * 100, 2),
        "load_1m": float(loadavg[0]),
    }


def parse_size_mb(size_str):
    size_str = size_str.strip()
    m = re.match(r"^([0-9.]+)\s*([A-Za-z]+)$", size_str)
    if not m:
        return 0.0
    val = float(m.group(1))
    unit = m.group(2).lower()
    if unit in ("b",):
        return val / (1024 * 1024)
    if unit in ("kib", "kb", "k"):
        return val / 1024
    if unit in ("mib", "mb", "m"):
        return val
    if unit in ("gib", "gb", "g"):
        return val * 1024
    return val


def generate_override_file(cfg, dest_path):
    lines = [
        "services:",
    ]
    for svc, w in SERVICE_WEIGHTS.items():
        ram_m = max(64, int(round(cfg["ram_mb"] * w["ram"])))
        cpu_c = round(cfg["cpus"] * w["cpu"], 3)
        lines.extend([
            f"  {svc}:",
            f"    container_name: {PROJECT_NAME}-{svc}",
            f"    mem_limit: {ram_m}m",
            f"    cpus: {cpu_c}",
        ])
    lines.extend([
        "  db-init:",
        f"    container_name: {PROJECT_NAME}-db-init",
        "    mem_limit: 128m",
        "    cpus: 0.25",
        "",
        "networks:",
        "  depix_network:",
        f"    name: {PROJECT_NAME}-network",
        "    driver: bridge",
    ])
    dest_path.write_text("\n".join(lines) + "\n")


def wait_for_healthy(override_path, timeout_s=240):
    start = time.time()
    while time.time() - start < timeout_s:
        res = run_cmd(
            [
                "docker", "compose",
                "-f", "docker-compose.yml",
                "-f", str(override_path),
                "-p", PROJECT_NAME,
                "ps", "-a", "--format", "json",
            ],
            check=False,
        )
        statuses = {}
        for line in res.stdout.strip().splitlines():
            if not line.strip():
                continue
            obj = json.loads(line)
            svc = obj.get("Service", "")
            statuses[svc] = {
                "state": obj.get("State", ""),
                "health": obj.get("Health", ""),
                "exit": obj.get("ExitCode", 0),
            }

        all_ok = True
        for svc in LONG_RUNNING_SERVICES:
            st = statuses.get(svc, {})
            if st.get("state") != "running" or st.get("health") != "healthy":
                all_ok = False
                break
        db_init = statuses.get("db-init", {})
        if db_init.get("state") != "exited" or db_init.get("exit", 1) != 0:
            all_ok = False

        if all_ok:
            # Verify HTTP endpoints respond 200
            try:
                import urllib.request
                for url in [
                    "http://127.0.0.1/health",
                    "http://127.0.0.1/api/medusa/health",
                    "http://127.0.0.1/blog/health/cache",
                ]:
                    with urllib.request.urlopen(url, timeout=5) as r:
                        if r.status != 200:
                            all_ok = False
                            break
                if all_ok:
                    return True, round(time.time() - start, 1)
            except Exception:
                pass
        time.sleep(3)
    return False, round(time.time() - start, 1)


def inspect_containers():
    info = {}
    for svc in LONG_RUNNING_SERVICES:
        cname = f"{PROJECT_NAME}-{svc}"
        res = run_cmd(
            ["docker", "inspect", cname],
            check=False,
        )
        if res.returncode == 0:
            data = json.loads(res.stdout)[0]
            state = data.get("State", {})
            info[svc] = {
                "status": state.get("Status"),
                "running": state.get("Running"),
                "oom_killed": state.get("OOMKilled"),
                "exit_code": state.get("ExitCode"),
                "restart_count": data.get("RestartCount", 0),
            }
    return info


class ResourceMonitor:
    def __init__(self, out_path, abort_event):
        self.out_path = out_path
        self.abort_event = abort_event
        self.stop_event = threading.Event()
        self.samples = []
        self.thread = threading.Thread(target=self._run, daemon=True)

    def start(self):
        self.thread.start()

    def stop(self):
        self.stop_event.set()
        self.thread.join(timeout=10)
        self.out_path.write_text(json.dumps(self.samples, indent=2))

    def _run(self):
        t0 = time.time()
        names = [f"{PROJECT_NAME}-{svc}" for svc in LONG_RUNNING_SERVICES]
        while not self.stop_event.is_set():
            ts = round(time.time() - t0, 2)
            host_mem = get_host_mem_snapshot()
            if host_mem["mem_available_mb"] < 400 and host_mem["swap_used_pct"] > 80:
                print(f"[SAFETY] Critical host memory ({host_mem['mem_available_mb']} MB avail). Triggering abort.")
                self.abort_event.set()

            res = run_cmd(
                ["docker", "stats", "--no-stream", "--format", "{{json .}}"] + names,
                check=False,
            )
            containers = {}
            for line in res.stdout.strip().splitlines():
                if not line.strip():
                    continue
                try:
                    d = json.loads(line)
                    svc = d["Name"].replace(f"{PROJECT_NAME}-", "")
                    mem_parts = d["MemUsage"].split("/")
                    used_mb = parse_size_mb(mem_parts[0]) if len(mem_parts) > 0 else 0.0
                    limit_mb = parse_size_mb(mem_parts[1]) if len(mem_parts) > 1 else 0.0
                    containers[svc] = {
                        "cpu_pct": float(d["CPUPerc"].rstrip("%") or 0.0),
                        "mem_used_mb": round(used_mb, 2),
                        "mem_limit_mb": round(limit_mb, 2),
                        "mem_pct": float(d["MemPerc"].rstrip("%") or 0.0),
                        "pids": int(d["PIDs"] or 0),
                    }
                except Exception:
                    pass

            self.samples.append({
                "elapsed_s": ts,
                "host": host_mem,
                "containers": containers,
            })
            self.stop_event.wait(2.0)


def run_k6(test_dir):
    cmd = [
        "docker", "run", "--rm",
        "--name", f"{PROJECT_NAME}-k6",
        "--user", f"{os.getuid()}:{os.getgid()}",
        "--network", "host",
        "-v", f"{STRESS_DIR}:/scripts:ro",
        "-v", f"{test_dir}:/results",
        "-e", "TARGET_URL=http://127.0.0.1",
        "grafana/k6:latest",
        "run",
        "--summary-export=/results/k6_summary.json",
        "--out", "csv=/results/k6_timeseries.csv",
        "/scripts/k6_workload.js",
    ]
    return subprocess.run(cmd, cwd=ROOT_DIR, text=True, capture_output=True)


def main():
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    host_info = get_host_info()
    (RESULTS_DIR / "host_environment.json").write_text(json.dumps(host_info, indent=2))
    print(f"Host: {host_info['cpu_cores']} CPUs ({host_info['cpu_model']}), "
          f"{host_info['total_ram_mb']} MB RAM ({host_info['available_ram_mb']} MB available)")

    # Check if original stack is running; pause it cleanly without touching volumes
    orig_running = run_cmd(["docker", "compose", "ps", "-q"], check=False).stdout.strip()
    was_running = bool(orig_running)
    if was_running:
        print("Pausing original depix-ecommerce containers (preserving all volumes and state)...")
        run_cmd(["docker", "compose", "stop"])

    try:
        # Ensure images are built up-to-date once before running sequential tests
        print("Ensuring Docker images are built...")
        run_cmd(["docker", "compose", "build"], capture=False)

        all_summaries = []

        for cfg in CONFIGURATIONS:
            print(f"\n{'='*70}")
            print(f"Starting {cfg['label']}...")
            print(f"{'='*70}")

            if cfg["cpus"] > host_info["cpu_cores"] or cfg["ram_mb"] > host_info["total_ram_mb"]:
                msg = f"SKIPPED: Requested {cfg['ram_mb']}MB / {cfg['cpus']} CPU exceeds host capacity."
                print(msg)
                all_summaries.append({"config": cfg, "status": "skipped", "reason": msg})
                continue

            test_dir = RESULTS_DIR / cfg["id"]
            test_dir.mkdir(parents=True, exist_ok=True)
            override_path = test_dir / "docker-compose.override.yml"
            generate_override_file(cfg, override_path)

            # Clean any leftover stress project first
            run_cmd(
                ["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                 "-p", PROJECT_NAME, "down", "-v", "--remove-orphans"],
                check=False,
            )

            print(f"[{cfg['id']}] Starting containers with resource limits...")
            run_cmd(
                ["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                 "-p", PROJECT_NAME, "up", "-d"],
                capture=False,
            )

            print(f"[{cfg['id']}] Waiting for all services to become healthy...")
            healthy, startup_s = wait_for_healthy(override_path, timeout_s=360)
            if not healthy:
                print(f"[{cfg['id']}] ERROR: Services failed to become healthy within {startup_s}s.")
                logs = run_cmd(
                    ["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                     "-p", PROJECT_NAME, "logs", "--tail=80"],
                    check=False,
                ).stdout
                (test_dir / "startup_failure.log").write_text(logs)
                all_summaries.append({"config": cfg, "status": "unhealthy", "startup_s": startup_s})
                run_cmd(
                    ["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                     "-p", PROJECT_NAME, "down", "-v", "--remove-orphans"],
                    check=False,
                )
                continue

            print(f"[{cfg['id']}] All services healthy in {startup_s}s. Capturing baseline...")
            pre_inspect = inspect_containers()
            abort_event = threading.Event()
            monitor = ResourceMonitor(test_dir / "resource_metrics.json", abort_event)
            monitor.start()
            time.sleep(4)  # Capture 2 baseline samples before load

            print(f"[{cfg['id']}] Executing k6 stress test (155s)...")
            k6_res = run_k6(test_dir)
            (test_dir / "k6_stdout.log").write_text(k6_res.stdout + "\n" + k6_res.stderr)

            time.sleep(6)  # Capture post-cooldown memory samples
            monitor.stop()
            post_inspect = inspect_containers()

            # Save container logs tail for crash/error inspection
            logs = run_cmd(
                ["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                 "-p", PROJECT_NAME, "logs", "--tail=100"],
                check=False,
            ).stdout
            (test_dir / "container_logs_tail.log").write_text(logs)

            result_meta = {
                "config": cfg,
                "status": "completed" if k6_res.returncode in (0, 99) else "error",
                "k6_exit_code": k6_res.returncode,
                "startup_s": startup_s,
                "pre_inspect": pre_inspect,
                "post_inspect": post_inspect,
                "host_aborted": abort_event.is_set(),
            }
            (test_dir / "test_metadata.json").write_text(json.dumps(result_meta, indent=2))
            all_summaries.append(result_meta)

            print(f"[{cfg['id']}] Tearing down temporary containers and volumes...")
            run_cmd(
                ["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                 "-p", PROJECT_NAME, "down", "-v", "--remove-orphans"],
                check=False,
            )
            time.sleep(3)

        (RESULTS_DIR / "all_tests_metadata.json").write_text(json.dumps(all_summaries, indent=2))
        print("\nAll 4 configurations completed!")

    finally:
        if was_running:
            print("\nRestoring original depix-ecommerce stack...")
            run_cmd(["docker", "compose", "start"], check=False)


if __name__ == "__main__":
    main()
