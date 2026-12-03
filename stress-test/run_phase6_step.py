#!/usr/bin/env python3
"""Phase 6 controlled benchmark runner for 2 CPU / 4 GB RAM target."""

import argparse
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
RESULTS_DIR = ROOT_DIR / "stress-test-results" / "phase6"
PROJECT_NAME = "depix-stress"

BASE_WEIGHTS = {
    "medusa": {"ram": 0.4375, "cpu": 0.35},
    "blog": {"ram": 0.1875, "cpu": 0.25},
    "postgres": {"ram": 0.1875, "cpu": 0.175},
    "redis": {"ram": 0.0625, "cpu": 0.05},
    "nginx": {"ram": 0.03125, "cpu": 0.05},
    "blog-celery-worker": {"ram": 0.0625, "cpu": 0.075},
    "blog-celery-beat": {"ram": 0.03125, "cpu": 0.05},
}
LONG_RUNNING_SERVICES = list(BASE_WEIGHTS.keys())
RAM_MB = 4096
TOTAL_CPUS = 2.0


def run_cmd(cmd, check=True, capture=True, cwd=ROOT_DIR):
    return subprocess.run(cmd, cwd=cwd, check=check, text=True, capture_output=capture)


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


def compute_cpu_allocations(blog_cpu):
    """Allocate blog_cpu to blog and scale remaining services proportionally within 2.0 CPUs."""
    default_blog = TOTAL_CPUS * BASE_WEIGHTS["blog"]["cpu"]  # 0.50
    if abs(blog_cpu - default_blog) < 1e-6:
        return {svc: round(TOTAL_CPUS * w["cpu"], 3) for svc, w in BASE_WEIGHTS.items()}

    remaining_budget = TOTAL_CPUS - blog_cpu
    other_base_sum = sum(w["cpu"] for s, w in BASE_WEIGHTS.items() if s != "blog")
    alloc = {"blog": round(blog_cpu, 3)}
    for svc, w in BASE_WEIGHTS.items():
        if svc != "blog":
            alloc[svc] = round(remaining_budget * (w["cpu"] / other_base_sum), 3)
    return alloc


def generate_override_file(dest_path, blog_cpu=0.50):
    cpu_alloc = compute_cpu_allocations(blog_cpu)
    lines = ["services:"]
    for svc, w in BASE_WEIGHTS.items():
        ram_m = max(64, int(round(RAM_MB * w["ram"])))
        lines.extend([
            f"  {svc}:",
            f"    container_name: {PROJECT_NAME}-{svc}",
            f"    mem_limit: {ram_m}m",
            f"    cpus: {cpu_alloc[svc]}",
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
    return cpu_alloc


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
        tick = 0
        while not self.stop_event.is_set():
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
            self.samples.append({"containers": containers, "postgres": pg, "redis": rd})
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


def run_stage(step_dir, stage_name, vus, ramp="5s", hold="25s"):
    sdir = step_dir / stage_name
    sdir.mkdir(parents=True, exist_ok=True)
    pre = inspect_containers()
    mon = StageMonitor()
    mon.start()
    time.sleep(1)

    k6_res = run_k6(sdir, vus, ramp=ramp, hold=hold)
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
    pg_conns, pg_act, rd_ops, rd_mem = [], [], [], []
    for s in samples:
        for svc, v in s.get("containers", {}).items():
            svc_cpu[svc].append(v["cpu_pct"])
            svc_ram[svc].append(v["mem_used_mb"])
        if s.get("postgres"):
            pg_conns.append(s["postgres"]["total_conns"])
            pg_act.append(s["postgres"]["active_conns"])
        if s.get("redis"):
            rd_ops.append(s["redis"].get("instantaneous_ops_per_sec", 0))
            rd_mem.append(s["redis"].get("used_memory", 0) / (1024 * 1024))

    restarts = sum(max(0, post[s]["restart_count"] - pre[s]["restart_count"]) for s in post)
    ooms = sum(1 for s in post.values() if s["oom_killed"])
    stable = (err_pct < 1.0) and (p95_ms < 2000.0) and (restarts == 0) and (ooms == 0)

    res = {
        "stage": stage_name,
        "vus": vus,
        "total_reqs": total_reqs,
        "rps": round(float(http_reqs.get("rate", 0.0)), 2),
        "avg_ms": round(float(http_dur.get("avg", 0.0)), 2),
        "p50_ms": round(float(http_dur.get("med", 0.0)), 2),
        "p90_ms": round(float(http_dur.get("p(90)", 0.0)), 2),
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
        "pg_conns_max": max(pg_conns) if pg_conns else 0,
        "pg_active_max": max(pg_act) if pg_act else 0,
        "rd_ops_avg": round(float(np.mean(rd_ops)), 1) if rd_ops else 0.0,
        "rd_mem_mb": round(float(np.max(rd_mem)), 2) if rd_mem else 0.0,
        "restarts": restarts,
        "ooms": ooms,
        "stable": stable,
    }
    (sdir / "stage_result.json").write_text(json.dumps(res, indent=2))
    print(
        f"  [{stage_name}] VUs={vus} | RPS={res['rps']} | Avg={res['avg_ms']}ms | "
        f"P95={p95_ms}ms | P99={res['p99_ms']}ms | Err={err_pct}% | "
        f"BlogCPU={res['svc_cpu_avg'].get('blog',0)}% | BlogRAM={res['svc_ram_peak'].get('blog',0)}MB | Stable={stable}"
    )
    return res


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--step", required=True)
    parser.add_argument("--stages", default="150,175,200")
    parser.add_argument("--repeat", type=int, default=2)
    parser.add_argument("--stop-on-fail", action="store_true")
    parser.add_argument("--rebuild", action="store_true")
    parser.add_argument("--blog-cpu", type=float, default=0.50)
    args = parser.parse_args()

    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    step_dir = RESULTS_DIR / args.step
    step_dir.mkdir(parents=True, exist_ok=True)

    orig_running = run_cmd(["docker", "compose", "ps", "-q"], check=False).stdout.strip()
    was_running = bool(orig_running)
    if was_running:
        run_cmd(["docker", "compose", "stop"])

    try:
        if args.rebuild:
            print(f"[{args.step}] Rebuilding blog images...")
            run_cmd(["docker", "compose", "build", "blog", "blog-celery-worker", "blog-celery-beat"])

        override_path = step_dir / "docker-compose.override.yml"
        cpu_alloc = generate_override_file(override_path, blog_cpu=args.blog_cpu)

        run_cmd(["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                 "-p", PROJECT_NAME, "down", "-v", "--remove-orphans"], check=False)
        run_cmd(["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                 "-p", PROJECT_NAME, "up", "-d"])

        healthy, startup_s = wait_for_healthy(override_path)
        if not healthy:
            print(f"[{args.step}] ERROR: unhealthy after {startup_s}s")
            sys.exit(1)

        print(f"[{args.step}] Healthy in {startup_s}s (blog_cpu={args.blog_cpu}). Running 15s warmup at 50 VUs...")
        warmup_res = run_stage(step_dir, "warmup_50vus", 50, ramp="5s", hold="10s")
        time.sleep(3)

        vus_list = [int(x.strip()) for x in args.stages.split(",")]
        results = []
        max_stable_vus = 0
        first_unstable_vus = None

        for vus in vus_list:
            stage_runs = []
            for r in range(1, args.repeat + 1):
                sname = f"stage_{vus}vus" if args.repeat == 1 else f"stage_{vus}vus_r{r}"
                res = run_stage(step_dir, sname, vus)
                results.append(res)
                stage_runs.append(res)
                time.sleep(3)
            if all(x["stable"] for x in stage_runs):
                max_stable_vus = vus
            else:
                if first_unstable_vus is None:
                    first_unstable_vus = vus
                if args.stop_on_fail:
                    print(f"[{args.step}] Stability violated at {vus} VUs. Stopping.")
                    break

        (step_dir / "step_summary.json").write_text(json.dumps({
            "step": args.step,
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "cpu_alloc": cpu_alloc,
            "startup_s": startup_s,
            "warmup": warmup_res,
            "max_stable_vus": max_stable_vus,
            "first_unstable_vus": first_unstable_vus,
            "results": results,
        }, indent=2))
    finally:
        run_cmd(["docker", "compose", "-f", "docker-compose.yml", "-f", str(step_dir / "docker-compose.override.yml"),
                 "-p", PROJECT_NAME, "down", "-v", "--remove-orphans"], check=False)
        if was_running:
            run_cmd(["docker", "compose", "start"], check=False)


if __name__ == "__main__":
    main()
