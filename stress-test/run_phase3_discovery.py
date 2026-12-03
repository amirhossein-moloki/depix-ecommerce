#!/usr/bin/env python3
"""Phase 3 extended capacity discovery for 2 CPU / 4 GB RAM target."""

import json
import os
import re
import subprocess
import sys
import threading
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

ROOT_DIR = Path(__file__).resolve().parent.parent
STRESS_DIR = ROOT_DIR / "stress-test"
RESULTS_DIR = ROOT_DIR / "stress-test-results" / "phase3"
PROJECT_NAME = "depix-stress"

SERVICE_WEIGHTS = {
    "medusa": {"ram": 0.4375, "cpu": 0.35},
    "blog": {"ram": 0.1875, "cpu": 0.25},
    "postgres": {"ram": 0.1875, "cpu": 0.175},
    "redis": {"ram": 0.0625, "cpu": 0.05},
    "nginx": {"ram": 0.03125, "cpu": 0.05},
    "blog-celery-worker": {"ram": 0.0625, "cpu": 0.075},
    "blog-celery-beat": {"ram": 0.03125, "cpu": 0.05},
}
LONG_RUNNING_SERVICES = list(SERVICE_WEIGHTS.keys())
RAM_MB = 4096
CPUS = 2.0
STAGES = [200, 225, 250, 275, 300, 350]


def run_cmd(cmd, check=True, capture=True, cwd=ROOT_DIR):
    return subprocess.run(cmd, cwd=cwd, check=check, text=True, capture_output=capture)


def read_proc_stat():
    with open("/proc/stat") as f:
        vals = [int(x) for x in f.readline().strip().split()[1:]]
        idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
        return idle, sum(vals)


def get_host_snapshot(prev_stat):
    meminfo = {}
    with open("/proc/meminfo") as f:
        for line in f:
            k, v = line.split(":", 1)
            meminfo[k.strip()] = int(v.strip().split()[0])
    swap_total = meminfo.get("SwapTotal", 1) or 1
    swap_free = meminfo.get("SwapFree", 0)
    cur_idle, cur_total = read_proc_stat()
    d_idle, d_total = cur_idle - prev_stat[0], cur_total - prev_stat[1]
    host_cpu = round((1.0 - (d_idle / d_total)) * 100.0, 2) if d_total > 0 else 0.0
    return {
        "host_cpu_pct": host_cpu,
        "mem_avail_mb": round(meminfo["MemAvailable"] / 1024, 1),
        "swap_used_pct": round(((swap_total - swap_free) / swap_total) * 100, 2),
    }, (cur_idle, cur_total)


def parse_size_mb(size_str):
    m = re.match(r"^([0-9.]+)\s*([A-Za-z]+)$", size_str.strip())
    if not m:
        return 0.0
    val, unit = float(m.group(1)), m.group(2).lower()
    if unit == "b":
        return val / (1024 * 1024)
    if unit in ("kib", "kb", "k"):
        return val / 1024
    if unit in ("mib", "mb", "m"):
        return val
    if unit in ("gib", "gb", "g"):
        return val * 1024
    return val


def generate_override_file(dest_path):
    lines = ["services:"]
    for svc, w in SERVICE_WEIGHTS.items():
        ram_m = max(64, int(round(RAM_MB * w["ram"])))
        cpu_c = round(CPUS * w["cpu"], 3)
        lines.extend([
            f"  {svc}:",
            f"    container_name: {PROJECT_NAME}-{svc}",
            f"    mem_limit: {ram_m}m",
            f"    cpus: {cpu_c}",
        ])
        if svc == "blog":
            lines.extend([
                "    environment:",
                '      DEBUG: "False"',
                '      GUNICORN_WORKERS: "3"',
                '      GUNICORN_THREADS: "4"',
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


def wait_for_healthy(override_path, timeout_s=360):
    start = time.time()
    while time.time() - start < timeout_s:
        res = run_cmd(
            ["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
             "-p", PROJECT_NAME, "ps", "-a", "--format", "json"],
            check=False,
        )
        statuses = {}
        for line in res.stdout.strip().splitlines():
            if not line.strip():
                continue
            obj = json.loads(line)
            statuses[obj.get("Service", "")] = {
                "state": obj.get("State", ""),
                "health": obj.get("Health", ""),
                "exit": obj.get("ExitCode", 0),
            }
        all_ok = all(
            statuses.get(s, {}).get("state") == "running" and statuses.get(s, {}).get("health") == "healthy"
            for s in LONG_RUNNING_SERVICES
        )
        db_init = statuses.get("db-init", {})
        if db_init.get("state") != "exited" or db_init.get("exit", 1) != 0:
            all_ok = False
        if all_ok:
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
        res = run_cmd(["docker", "inspect", f"{PROJECT_NAME}-{svc}"], check=False)
        if res.returncode == 0:
            data = json.loads(res.stdout)[0]
            st = data.get("State", {})
            info[svc] = {
                "oom_killed": st.get("OOMKilled", False),
                "restart_count": data.get("RestartCount", 0),
            }
    return info


def sample_postgres():
    res = run_cmd(
        ["docker", "exec", f"{PROJECT_NAME}-postgres", "psql", "-U", "postgres", "-d", "blog_db",
         "-t", "-A", "-c", "SELECT count(*), count(*) FILTER (WHERE state='active') FROM pg_stat_activity;"],
        check=False,
    )
    if res.returncode != 0:
        return {"total_conns": 0, "active_conns": 0}
    parts = res.stdout.strip().split("|")
    return {
        "total_conns": int(parts[0] or 0) if len(parts) == 2 else 0,
        "active_conns": int(parts[1] or 0) if len(parts) == 2 else 0,
    }


def sample_redis():
    res = run_cmd(["docker", "exec", f"{PROJECT_NAME}-redis", "redis-cli", "INFO"], check=False)
    if res.returncode != 0:
        return {}
    m = {}
    for line in res.stdout.splitlines():
        if ":" in line and not line.startswith("#"):
            k, v = line.split(":", 1)
            if k in ("connected_clients", "instantaneous_ops_per_sec", "used_memory"):
                m[k] = int(v.strip())
    return m


class StageMonitor:
    def __init__(self):
        self.stop_event = threading.Event()
        self.samples = []
        self.thread = threading.Thread(target=self._run, daemon=True)

    def start(self):
        self.thread.start()

    def stop(self):
        self.stop_event.set()
        self.thread.join(timeout=10)
        return self.samples

    def _run(self):
        names = [f"{PROJECT_NAME}-{s}" for s in LONG_RUNNING_SERVICES]
        prev_stat = read_proc_stat()
        tick = 0
        while not self.stop_event.is_set():
            host_snap, prev_stat = get_host_snapshot(prev_stat)
            res = run_cmd(["docker", "stats", "--no-stream", "--format", "{{json .}}"] + names, check=False)
            containers = {}
            for line in res.stdout.strip().splitlines():
                if not line.strip():
                    continue
                try:
                    d = json.loads(line)
                    svc = d["Name"].replace(f"{PROJECT_NAME}-", "")
                    mem_parts = d["MemUsage"].split("/")
                    containers[svc] = {
                        "cpu_pct": float(d["CPUPerc"].rstrip("%") or 0.0),
                        "mem_used_mb": round(parse_size_mb(mem_parts[0]), 2),
                    }
                except Exception:
                    pass
            pg = sample_postgres() if tick % 2 == 0 else None
            rd = sample_redis() if tick % 2 == 0 else None
            self.samples.append({"host": host_snap, "containers": containers, "postgres": pg, "redis": rd})
            tick += 1
            self.stop_event.wait(2.0)


def run_k6(out_dir, vus, ramp="5s", hold="25s"):
    cmd = [
        "docker", "run", "--rm", "--name", f"{PROJECT_NAME}-k6",
        "--user", f"{os.getuid()}:{os.getgid()}", "--network", "host",
        "-v", f"{STRESS_DIR}:/scripts:ro", "-v", f"{out_dir}:/results",
        "-e", "TARGET_URL=http://127.0.0.1",
        "-e", f"STAGE_VUS={vus}", "-e", f"RAMP_DUR={ramp}", "-e", f"HOLD_DUR={hold}",
        "grafana/k6:latest", "run", "--summary-export=/results/k6_summary.json", "/scripts/k6_workload.js",
    ]
    return subprocess.run(cmd, cwd=ROOT_DIR, text=True, capture_output=True)


def run_stage(stage_name, vus):
    sdir = RESULTS_DIR / stage_name
    sdir.mkdir(parents=True, exist_ok=True)
    pre = inspect_containers()
    mon = StageMonitor()
    mon.start()
    time.sleep(1)

    k6_res = run_k6(sdir, vus)
    (sdir / "k6_stdout.log").write_text(k6_res.stdout + "\n" + k6_res.stderr)

    time.sleep(1)
    samples = mon.stop()
    post = inspect_containers()

    summary = json.loads((sdir / "k6_summary.json").read_text())
    m = summary.get("metrics", {})
    http_reqs = m.get("http_reqs", {})
    http_dur = m.get("http_req_duration", {})
    http_fail = m.get("http_req_failed", {})

    total_reqs = int(http_reqs.get("count", 0))
    failed_reqs = int(http_fail.get("passes", 0))
    err_pct = round(float(http_fail.get("value", 0.0)) * 100.0, 3)
    p95_ms = round(float(http_dur.get("p(95)", 0.0)), 2)

    svc_cpu = defaultdict(list)
    svc_ram = defaultdict(list)
    host_cpus, pg_conns, pg_act, rd_ops = [], [], [], []
    for s in samples:
        if s.get("host"):
            host_cpus.append(s["host"]["host_cpu_pct"])
        for svc, v in s.get("containers", {}).items():
            svc_cpu[svc].append(v["cpu_pct"])
            svc_ram[svc].append(v["mem_used_mb"])
        if s.get("postgres"):
            pg_conns.append(s["postgres"]["total_conns"])
            pg_act.append(s["postgres"]["active_conns"])
        if s.get("redis"):
            rd_ops.append(s["redis"].get("instantaneous_ops_per_sec", 0))

    restarts = sum(max(0, post[s]["restart_count"] - pre[s]["restart_count"]) for s in post)
    ooms = sum(1 for s in post.values() if s["oom_killed"])
    stable = (err_pct < 1.0) and (p95_ms < 2000.0) and (restarts == 0) and (ooms == 0)

    res = {
        "stage": stage_name,
        "vus": vus,
        "total_reqs": total_reqs,
        "rps": round(float(http_reqs.get("rate", 0.0)), 2),
        "avg_ms": round(float(http_dur.get("avg", 0.0)), 2),
        "p95_ms": p95_ms,
        "p99_ms": round(float(http_dur.get("p(99)", 0.0)), 2),
        "err_pct": err_pct,
        "failed_reqs": failed_reqs,
        "err_timeout": int(m.get("err_timeout_or_conn", {}).get("count", 0)),
        "err_4xx": int(m.get("err_4xx", {}).get("count", 0)),
        "err_5xx": int(m.get("err_5xx", {}).get("count", 0)),
        "svc_cpu_avg": {k: round(float(np.mean(v)), 2) for k, v in svc_cpu.items()},
        "svc_ram_peak": {k: round(float(np.max(v)), 1) for k, v in svc_ram.items()},
        "total_cpu_avg": round(sum(float(np.mean(v)) for v in svc_cpu.values()), 2),
        "total_ram_peak": round(sum(float(np.max(v)) for v in svc_ram.values()), 1),
        "host_cpu_avg": round(float(np.mean(host_cpus)), 2) if host_cpus else 0.0,
        "pg_conns_max": max(pg_conns) if pg_conns else 0,
        "pg_active_max": max(pg_act) if pg_act else 0,
        "rd_ops_avg": round(float(np.mean(rd_ops)), 1) if rd_ops else 0.0,
        "restarts": restarts,
        "ooms": ooms,
        "stable": stable,
    }
    (sdir / "stage_result.json").write_text(json.dumps(res, indent=2))
    print(
        f"  [{stage_name}] VUs={vus} | RPS={res['rps']} | Avg={res['avg_ms']}ms | "
        f"P95={p95_ms}ms | P99={res['p99_ms']}ms | Err={err_pct}% | "
        f"BlogCPU={res['svc_cpu_avg'].get('blog',0)}% | HostCPU={res['host_cpu_avg']}% | Stable={stable}"
    )
    return res


def main():
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    orig_running = run_cmd(["docker", "compose", "ps", "-q"], check=False).stdout.strip()
    was_running = bool(orig_running)
    if was_running:
        run_cmd(["docker", "compose", "stop"])

    try:
        override_path = RESULTS_DIR / "docker-compose.override.yml"
        generate_override_file(override_path)

        run_cmd(["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                 "-p", PROJECT_NAME, "down", "-v", "--remove-orphans"], check=False)
        run_cmd(["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                 "-p", PROJECT_NAME, "up", "-d"])

        healthy, startup_s = wait_for_healthy(override_path)
        if not healthy:
            print(f"ERROR: unhealthy after {startup_s}s")
            sys.exit(1)
        print(f"Healthy in {startup_s}s. Running 15s warmup at 50 VUs...")
        warmup_dir = RESULTS_DIR / "warmup"
        warmup_dir.mkdir(parents=True, exist_ok=True)
        run_k6(warmup_dir, 50, ramp="5s", hold="10s")
        time.sleep(3)

        all_results = []
        max_stable_vus = 0
        first_unstable_vus = None

        for vus in STAGES:
            if vus == 350 and max_stable_vus < 300:
                break
            r1 = run_stage(f"stage_{vus}vus_r1", vus)
            all_results.append(r1)
            time.sleep(4)
            r2 = run_stage(f"stage_{vus}vus_r2", vus)
            all_results.append(r2)
            time.sleep(4)

            if r1["stable"] and r2["stable"]:
                max_stable_vus = vus
            else:
                first_unstable_vus = vus
                print(f"Stability violated at {vus} VUs. Stopping load progression.")
                break

        logs = run_cmd(
            ["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
             "-p", PROJECT_NAME, "logs", "--tail=120"],
            check=False,
        ).stdout
        (RESULTS_DIR / "container_logs_tail.log").write_text(logs)

        (RESULTS_DIR / "phase3_summary.json").write_text(json.dumps({
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "max_stable_vus": max_stable_vus,
            "first_unstable_vus": first_unstable_vus,
            "results": all_results,
        }, indent=2))
        print(f"\nPhase 3 completed: max_stable_vus={max_stable_vus}, first_unstable_vus={first_unstable_vus}")

    finally:
        run_cmd(["docker", "compose", "-f", "docker-compose.yml", "-f", str(RESULTS_DIR / "docker-compose.override.yml"),
                 "-p", PROJECT_NAME, "down", "-v", "--remove-orphans"], check=False)
        if was_running:
            run_cmd(["docker", "compose", "start"], check=False)


if __name__ == "__main__":
    main()
