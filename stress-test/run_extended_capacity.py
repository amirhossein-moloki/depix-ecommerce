#!/usr/bin/env python3
"""Extended capacity stress testing orchestrator for depix-ecommerce."""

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
RESULTS_DIR = ROOT_DIR / "stress-test-results" / "extended-capacity"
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

CONFIGURATIONS = [
    {"id": "config1_8gb_4cpu", "label": "8 GB RAM / 4 CPU", "ram_mb": 8192, "cpus": 4.0},
    {"id": "config2_12gb_6cpu", "label": "12 GB RAM / 6 CPU", "ram_mb": 12288, "cpus": 6.0},
]

BASE_STAGES = [200, 300, 400, 500, 600, 800, 1000]
EXTRA_STAGES = [1200, 1400, 1600, 1800, 2000]
LONG_RUNNING_SERVICES = list(SERVICE_WEIGHTS.keys())


def run_cmd(cmd, check=True, capture=True, cwd=ROOT_DIR):
    return subprocess.run(cmd, cwd=cwd, check=check, text=True, capture_output=capture)


def get_host_info():
    meminfo = {}
    with open("/proc/meminfo") as f:
        for line in f:
            k, v = line.split(":", 1)
            meminfo[k.strip()] = int(v.strip().split()[0])
    cpu_model = "Unknown"
    with open("/proc/cpuinfo") as f:
        for line in f:
            if line.startswith("model name"):
                cpu_model = line.split(":", 1)[1].strip()
                break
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
        "docker_version": run_cmd(["docker", "--version"]).stdout.strip(),
        "compose_version": run_cmd(["docker", "compose", "version"]).stdout.strip(),
    }


def read_proc_stat():
    with open("/proc/stat") as f:
        parts = f.readline().strip().split()[1:]
        vals = [int(x) for x in parts]
        idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
        total = sum(vals)
        return idle, total


def get_host_snapshot(prev_stat=None):
    meminfo = {}
    with open("/proc/meminfo") as f:
        for line in f:
            k, v = line.split(":", 1)
            meminfo[k.strip()] = int(v.strip().split()[0])
    with open("/proc/loadavg") as f:
        loadavg = f.read().strip().split()[:3]
    swap_total = meminfo.get("SwapTotal", 1) or 1
    swap_free = meminfo.get("SwapFree", 0)

    cur_idle, cur_total = read_proc_stat()
    host_cpu_pct = 0.0
    if prev_stat is not None:
        d_idle = cur_idle - prev_stat[0]
        d_total = cur_total - prev_stat[1]
        if d_total > 0:
            host_cpu_pct = round((1.0 - (d_idle / d_total)) * 100.0, 2)

    snap = {
        "host_cpu_pct": host_cpu_pct,
        "mem_available_mb": round(meminfo["MemAvailable"] / 1024, 1),
        "mem_used_mb": round((meminfo["MemTotal"] - meminfo["MemAvailable"]) / 1024, 1),
        "swap_used_pct": round(((swap_total - swap_free) / swap_total) * 100, 2),
        "load_1m": float(loadavg[0]),
    }
    return snap, (cur_idle, cur_total)


def parse_size_mb(size_str):
    size_str = size_str.strip()
    m = re.match(r"^([0-9.]+)\s*([A-Za-z]+)$", size_str)
    if not m:
        return 0.0
    val = float(m.group(1))
    unit = m.group(2).lower()
    if unit == "b":
        return val / (1024 * 1024)
    if unit in ("kib", "kb", "k"):
        return val / 1024
    if unit in ("mib", "mb", "m"):
        return val
    if unit in ("gib", "gb", "g"):
        return val * 1024
    return val


def generate_override_file(cfg, dest_path):
    lines = ["services:"]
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


def wait_for_healthy(override_path, timeout_s=360):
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
            statuses[obj.get("Service", "")] = {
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
        res = run_cmd(["docker", "inspect", cname], check=False)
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


def sample_postgres():
    """Query pg_stat_activity and time a representative query."""
    t0 = time.perf_counter()
    res = run_cmd(
        [
            "docker", "exec", f"{PROJECT_NAME}-postgres",
            "psql", "-U", "postgres", "-d", "blog_db", "-t", "-A", "-c",
            "SELECT count(*), count(*) FILTER (WHERE state='active') FROM pg_stat_activity; "
            "SELECT count(*) FROM posts_article;",
        ],
        check=False,
    )
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    if res.returncode != 0:
        return {"total_conns": 0, "active_conns": 0, "query_latency_ms": elapsed_ms, "ok": False}
    lines = [l.strip() for l in res.stdout.strip().splitlines() if l.strip()]
    total_conns, active_conns = 0, 0
    if lines:
        parts = lines[0].split("|")
        if len(parts) == 2:
            total_conns = int(parts[0] or 0)
            active_conns = int(parts[1] or 0)
    return {
        "total_conns": total_conns,
        "active_conns": active_conns,
        "query_latency_ms": elapsed_ms,
        "ok": True,
    }


def sample_redis():
    res = run_cmd(
        ["docker", "exec", f"{PROJECT_NAME}-redis", "redis-cli", "INFO"],
        check=False,
    )
    if res.returncode != 0:
        return {}
    metrics = {}
    for line in res.stdout.splitlines():
        if ":" not in line or line.startswith("#"):
            continue
        k, v = line.split(":", 1)
        if k in (
            "connected_clients",
            "used_memory",
            "instantaneous_ops_per_sec",
            "keyspace_hits",
            "keyspace_misses",
        ):
            metrics[k] = int(v.strip())
    return metrics


class ExtendedMonitor:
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
        prev_stat = read_proc_stat()
        tick = 0
        while not self.stop_event.is_set():
            ts = round(time.time() - t0, 2)
            host_snap, prev_stat = get_host_snapshot(prev_stat)
            if host_snap["mem_available_mb"] < 400 and host_snap["swap_used_pct"] > 80:
                print(f"[SAFETY] Host memory critical ({host_snap['mem_available_mb']} MB avail). Aborting.")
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

            pg = sample_postgres() if tick % 2 == 0 else None
            rd = sample_redis() if tick % 2 == 0 else None

            self.samples.append({
                "elapsed_s": ts,
                "host": host_snap,
                "containers": containers,
                "postgres": pg,
                "redis": rd,
            })
            tick += 1
            self.stop_event.wait(2.0)


def run_k6_stage(stage_dir, vus, ramp_dur="5s", hold_dur="30s"):
    cmd = [
        "docker", "run", "--rm",
        "--name", f"{PROJECT_NAME}-k6",
        "--user", f"{os.getuid()}:{os.getgid()}",
        "--network", "host",
        "-v", f"{STRESS_DIR}:/scripts:ro",
        "-v", f"{stage_dir}:/results",
        "-e", "TARGET_URL=http://127.0.0.1",
        "-e", f"STAGE_VUS={vus}",
        "-e", f"RAMP_DUR={ramp_dur}",
        "-e", f"HOLD_DUR={hold_dur}",
        "grafana/k6:latest",
        "run",
        "--summary-export=/results/k6_summary.json",
        "/scripts/k6_workload.js",
    ]
    return subprocess.run(cmd, cwd=ROOT_DIR, text=True, capture_output=True)


def evaluate_stage(stage_dir, pre_inspect, post_inspect, host_aborted):
    summary = json.loads((stage_dir / "k6_summary.json").read_text())
    metrics = summary.get("metrics", {})
    http_reqs = metrics.get("http_reqs", {})
    http_dur = metrics.get("http_req_duration", {})
    http_fail = metrics.get("http_req_failed", {})

    total_reqs = int(http_reqs.get("count", 0))
    rps = float(http_reqs.get("rate", 0.0))
    err_pct = float(http_fail.get("value", 0.0)) * 100.0
    failed_reqs = int(http_fail.get("passes", 0))
    ok_reqs = int(http_fail.get("fails", total_reqs - failed_reqs))
    vus_actual = int(metrics.get("vus_max", {}).get("max", 0))

    avg_ms = float(http_dur.get("avg", 0.0))
    p95_ms = float(http_dur.get("p(95)", 0.0))
    p99_ms = float(http_dur.get("p(99)", 0.0))

    restarts = 0
    oom_kills = 0
    for svc, st in post_inspect.items():
        pre_r = pre_inspect.get(svc, {}).get("restart_count", 0)
        restarts += max(0, st.get("restart_count", 0) - pre_r)
        if st.get("oom_killed"):
            oom_kills += 1

    violations = []
    if err_pct >= 1.0:
        violations.append(f"error_rate={err_pct:.2f}% >= 1.0%")
    if p95_ms >= 2000.0:
        violations.append(f"p95={p95_ms:.1f}ms >= 2000ms")
    if restarts > 0:
        violations.append(f"container_restarts={restarts}")
    if oom_kills > 0:
        violations.append(f"oom_kills={oom_kills}")
    if host_aborted:
        violations.append("host_memory_critical")

    return {
        "vus_actual": vus_actual,
        "total_reqs": total_reqs,
        "ok_reqs": ok_reqs,
        "failed_reqs": failed_reqs,
        "err_timeout": int(metrics.get("err_timeout_or_conn", {}).get("count", 0)),
        "err_4xx": int(metrics.get("err_4xx", {}).get("count", 0)),
        "err_5xx": int(metrics.get("err_5xx", {}).get("count", 0)),
        "rps": round(rps, 2),
        "err_pct": round(err_pct, 3),
        "avg_ms": round(avg_ms, 2),
        "p95_ms": round(p95_ms, 2),
        "p99_ms": round(p99_ms, 2),
        "restarts": restarts,
        "oom_kills": oom_kills,
        "stable": len(violations) == 0,
        "violations": violations,
    }


def execute_stage(cfg_dir, stage_name, vus):
    stage_dir = cfg_dir / stage_name
    stage_dir.mkdir(parents=True, exist_ok=True)
    pre_inspect = inspect_containers()
    abort_event = threading.Event()
    monitor = ExtendedMonitor(stage_dir / "resource_metrics.json", abort_event)
    monitor.start()
    time.sleep(2)

    print(f"  -> Running {stage_name} ({vus} VUs, 5s ramp + 30s hold)...")
    k6_res = run_k6_stage(stage_dir, vus)
    (stage_dir / "k6_stdout.log").write_text(k6_res.stdout + "\n" + k6_res.stderr)

    time.sleep(2)
    monitor.stop()
    post_inspect = inspect_containers()

    if not (stage_dir / "k6_summary.json").exists():
        return {"stage": stage_name, "vus_target": vus, "stable": False, "violations": ["k6_no_summary"]}

    stats = evaluate_stage(stage_dir, pre_inspect, post_inspect, abort_event.is_set())
    stats["stage"] = stage_name
    stats["vus_target"] = vus
    stats["is_repeat"] = stage_name.endswith("_repeat")
    (stage_dir / "stage_result.json").write_text(json.dumps(stats, indent=2))
    print(
        f"     Result: VUs={stats['vus_actual']} | RPS={stats['rps']} | "
        f"Avg={stats['avg_ms']}ms | P95={stats['p95_ms']}ms | P99={stats['p99_ms']}ms | "
        f"Err={stats['err_pct']}% | Stable={stats['stable']} {stats['violations']}"
    )
    return stats


def main():
    RESULTS_DIR.mkdir(parents=True, exist_ok=True)
    host_info = get_host_info()
    (RESULTS_DIR / "host_environment.json").write_text(json.dumps(host_info, indent=2))
    print(f"Host: {host_info['cpu_cores']} CPUs, {host_info['total_ram_mb']} MB RAM")

    orig_running = run_cmd(["docker", "compose", "ps", "-q"], check=False).stdout.strip()
    was_running = bool(orig_running)
    if was_running:
        print("Pausing original depix-ecommerce containers...")
        run_cmd(["docker", "compose", "stop"])

    try:
        all_results = []
        for cfg in CONFIGURATIONS:
            print(f"\n{'='*70}")
            print(f"Configuration: {cfg['label']}")
            print(f"{'='*70}")
            cfg_dir = RESULTS_DIR / cfg["id"]
            cfg_dir.mkdir(parents=True, exist_ok=True)
            override_path = cfg_dir / "docker-compose.override.yml"
            generate_override_file(cfg, override_path)

            run_cmd(
                ["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                 "-p", PROJECT_NAME, "down", "-v", "--remove-orphans"],
                check=False,
            )
            run_cmd(
                ["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                 "-p", PROJECT_NAME, "up", "-d"],
                capture=False,
            )
            healthy, startup_s = wait_for_healthy(override_path, timeout_s=360)
            if not healthy:
                print(f"[{cfg['id']}] Failed to become healthy in {startup_s}s!")
                all_results.append({"config": cfg, "status": "unhealthy", "stages": []})
                run_cmd(
                    ["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                     "-p", PROJECT_NAME, "down", "-v", "--remove-orphans"],
                    check=False,
                )
                continue

            print(f"[{cfg['id']}] Healthy in {startup_s}s. Starting gradual load ramp...")
            stages_out = []
            last_stable_vus = None
            first_unstable_vus = None

            for vus in BASE_STAGES + EXTRA_STAGES:
                res = execute_stage(cfg_dir, f"stage_{vus}vus", vus)
                stages_out.append(res)
                if res["stable"]:
                    last_stable_vus = vus
                    time.sleep(5)
                else:
                    first_unstable_vus = vus
                    print(f"[{cfg['id']}] Stability violated at {vus} VUs: {res['violations']}")
                    break

            # Repeat borderline stages for reproducibility
            print(f"[{cfg['id']}] Cooling down 10s before repeating borderline stages...")
            time.sleep(10)
            if last_stable_vus is not None:
                stages_out.append(execute_stage(cfg_dir, f"stage_{last_stable_vus}vus_repeat", last_stable_vus))
                time.sleep(5)
            if first_unstable_vus is not None:
                stages_out.append(execute_stage(cfg_dir, f"stage_{first_unstable_vus}vus_repeat", first_unstable_vus))

            logs = run_cmd(
                ["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                 "-p", PROJECT_NAME, "logs", "--tail=120"],
                check=False,
            ).stdout
            (cfg_dir / "container_logs_tail.log").write_text(logs)

            cfg_summary = {
                "config": cfg,
                "status": "completed",
                "startup_s": startup_s,
                "max_stable_vus": last_stable_vus or 0,
                "first_unstable_vus": first_unstable_vus,
                "stages": stages_out,
            }
            (cfg_dir / "config_summary.json").write_text(json.dumps(cfg_summary, indent=2))
            all_results.append(cfg_summary)

            print(f"[{cfg['id']}] Cleaning up temporary containers & volumes...")
            run_cmd(
                ["docker", "compose", "-f", "docker-compose.yml", "-f", str(override_path),
                 "-p", PROJECT_NAME, "down", "-v", "--remove-orphans"],
                check=False,
            )
            time.sleep(3)

        (RESULTS_DIR / "all_configs_summary.json").write_text(json.dumps(all_results, indent=2))
        print("\nExtended capacity stress testing completed!")

    finally:
        if was_running:
            print("\nRestoring original depix-ecommerce stack...")
            run_cmd(["docker", "compose", "start"], check=False)


if __name__ == "__main__":
    main()
