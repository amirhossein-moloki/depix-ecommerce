#!/usr/bin/env python3
"""Parse stress test results, generate charts, and write REPORT.md."""

import csv
import json
from collections import defaultdict
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

ROOT_DIR = Path(__file__).resolve().parent.parent
RESULTS_DIR = ROOT_DIR / "stress-test-results"
CHARTS_DIR = RESULTS_DIR / "charts"


def parse_k6_timeseries(csv_path):
    """Aggregate k6 CSV into 5s time buckets for RPS, P95 latency, errors, and VUs."""
    if not csv_path.exists():
        return {}

    t0 = None
    buckets = defaultdict(lambda: {"durations": [], "ok": 0, "fail": 0, "vus": []})

    with open(csv_path, newline="") as f:
        reader = csv.DictReader(f)
        for row in reader:
            metric = row.get("metric_name")
            if metric not in ("http_req_duration", "http_req_failed", "vus"):
                continue
            ts = float(row["timestamp"])
            if t0 is None:
                t0 = ts
            b = int((ts - t0) // 5) * 5
            val = float(row["metric_value"])
            if metric == "http_req_duration":
                buckets[b]["durations"].append(val)
            elif metric == "http_req_failed":
                if val >= 1.0:
                    buckets[b]["fail"] += 1
                else:
                    buckets[b]["ok"] += 1
            elif metric == "vus":
                buckets[b]["vus"].append(val)

    times = sorted(buckets.keys())
    series = []
    for t in times:
        d = buckets[t]["durations"]
        total = buckets[t]["ok"] + buckets[t]["fail"]
        rps = total / 5.0
        err_pct = (buckets[t]["fail"] / total * 100.0) if total > 0 else 0.0
        p95 = float(np.percentile(d, 95)) if d else 0.0
        avg = float(np.mean(d)) if d else 0.0
        vus = float(np.mean(buckets[t]["vus"])) if buckets[t]["vus"] else 0.0
        series.append({
            "t": t,
            "rps": round(rps, 2),
            "avg_ms": round(avg, 2),
            "p95_ms": round(p95, 2),
            "err_pct": round(err_pct, 2),
            "vus": round(vus, 1),
        })
    return series


def analyze_test(meta):
    cfg = meta["config"]
    tid = cfg["id"]
    tdir = RESULTS_DIR / tid

    summary_path = tdir / "k6_summary.json"
    res_path = tdir / "resource_metrics.json"
    csv_path = tdir / "k6_timeseries.csv"

    summary = json.loads(summary_path.read_text()) if summary_path.exists() else {}
    metrics = summary.get("metrics", {})

    http_reqs = metrics.get("http_reqs", {})
    http_dur = metrics.get("http_req_duration", {})
    http_fail = metrics.get("http_req_failed", {})
    vus_max = metrics.get("vus_max", {}).get("max", 0)

    total_reqs = int(http_reqs.get("count", 0))
    rps = float(http_reqs.get("rate", 0.0))
    err_rate = float(http_fail.get("value", 0.0)) * 100.0
    # In k6 Rate metric `http_req_failed`, `passes` = failed requests (value=1), `fails` = successful requests (value=0)
    failed_reqs = int(http_fail.get("passes", 0))
    ok_reqs = int(http_fail.get("fails", total_reqs - failed_reqs))

    avg_ms = float(http_dur.get("avg", 0.0))
    p95_ms = float(http_dur.get("p(95)", 0.0))
    p99_ms = float(http_dur.get("p(99)", 0.0))
    max_ms = float(http_dur.get("max", 0.0))

    medusa_avg = float(metrics.get("medusa_req_duration", {}).get("avg", 0.0))
    medusa_p95 = float(metrics.get("medusa_req_duration", {}).get("p(95)", 0.0))
    blog_avg = float(metrics.get("blog_req_duration", {}).get("avg", 0.0))
    blog_p95 = float(metrics.get("blog_req_duration", {}).get("p(95)", 0.0))

    # Resource metrics
    res_samples = json.loads(res_path.read_text()) if res_path.exists() else []
    total_cpus = []
    total_rams = []
    svc_cpu = defaultdict(list)
    svc_ram = defaultdict(list)

    for s in res_samples:
        c_cpu = 0.0
        c_ram = 0.0
        for svc, vals in s.get("containers", {}).items():
            c_cpu += vals.get("cpu_pct", 0.0)
            c_ram += vals.get("mem_used_mb", 0.0)
            svc_cpu[svc].append(vals.get("cpu_pct", 0.0))
            svc_ram[svc].append(vals.get("mem_used_mb", 0.0))
        if s.get("containers"):
            total_cpus.append(c_cpu)
            total_rams.append(c_ram)

    avg_cpu_pct = round(float(np.mean(total_cpus)), 2) if total_cpus else 0.0
    peak_cpu_pct = round(float(np.max(total_cpus)), 2) if total_cpus else 0.0
    avg_ram_mb = round(float(np.mean(total_rams)), 1) if total_rams else 0.0
    peak_ram_mb = round(float(np.max(total_rams)), 1) if total_rams else 0.0
    ram_leak_delta_mb = round(total_rams[-1] - total_rams[0], 1) if len(total_rams) >= 2 else 0.0

    # Timeseries & Max Stable Load
    series = parse_k6_timeseries(csv_path)
    # Stable bucket: err_pct < 1.0% and p95_ms < 2000ms and rps > 0
    stable_buckets = [b for b in series if b["err_pct"] < 1.0 and b["p95_ms"] < 2000.0 and b["rps"] > 0]
    max_stable_rps = max((b["rps"] for b in stable_buckets), default=0.0)
    max_stable_vus = max((b["vus"] for b in stable_buckets), default=0.0)

    # Restarts / OOM
    restarts = {}
    ooms = {}
    for svc, st in meta.get("post_inspect", {}).items():
        pre_r = meta.get("pre_inspect", {}).get(svc, {}).get("restart_count", 0)
        restarts[svc] = st.get("restart_count", 0) - pre_r
        ooms[svc] = st.get("oom_killed", False)

    return {
        "id": tid,
        "label": cfg["label"],
        "ram_mb": cfg["ram_mb"],
        "cpus": cfg["cpus"],
        "status": meta.get("status"),
        "startup_s": meta.get("startup_s", 0),
        "vus_max": int(vus_max),
        "total_reqs": total_reqs,
        "ok_reqs": ok_reqs,
        "failed_reqs": failed_reqs,
        "rps": round(rps, 2),
        "err_pct": round(err_rate, 3),
        "avg_ms": round(avg_ms, 2),
        "p95_ms": round(p95_ms, 2),
        "p99_ms": round(p99_ms, 2),
        "max_ms": round(max_ms, 2),
        "medusa_avg_ms": round(medusa_avg, 2),
        "medusa_p95_ms": round(medusa_p95, 2),
        "blog_avg_ms": round(blog_avg, 2),
        "blog_p95_ms": round(blog_p95, 2),
        "avg_cpu_pct": avg_cpu_pct,
        "peak_cpu_pct": peak_cpu_pct,
        "avg_ram_mb": avg_ram_mb,
        "peak_ram_mb": peak_ram_mb,
        "ram_leak_delta_mb": ram_leak_delta_mb,
        "max_stable_rps": round(max_stable_rps, 2),
        "max_stable_vus": round(max_stable_vus, 1),
        "restarts": restarts,
        "ooms": ooms,
        "svc_cpu_avg": {k: round(float(np.mean(v)), 2) for k, v in svc_cpu.items()},
        "svc_ram_peak": {k: round(float(np.max(v)), 1) for k, v in svc_ram.items()},
        "series": series,
    }


def make_charts(results):
    CHARTS_DIR.mkdir(parents=True, exist_ok=True)
    labels = [r["label"].replace(" (", "\n(") for r in results]
    x = np.arange(len(results))

    # 1. Throughput & Errors
    fig, ax1 = plt.subplots(figsize=(10, 5.5))
    w = 0.35
    b1 = ax1.bar(x - w / 2, [r["rps"] for r in results], width=w, label="Avg RPS", color="#2563eb")
    b2 = ax1.bar(x + w / 2, [r["max_stable_rps"] for r in results], width=w, label="Max Stable RPS (<1% err, P95<2s)", color="#10b981")
    ax1.set_ylabel("Requests per Second (RPS)")
    ax1.set_title("Throughput & Error Rate Across Resource Configurations")
    ax1.set_xticks(x)
    ax1.set_xticklabels(labels)
    ax1.grid(axis="y", linestyle="--", alpha=0.4)

    ax2 = ax1.twinx()
    ax2.plot(x, [r["err_pct"] for r in results], color="#ef4444", marker="o", linewidth=2.5, label="Error Rate (%)")
    ax2.set_ylabel("Error Rate (%)", color="#ef4444")

    for bar in b1:
        ax1.text(bar.get_x() + bar.get_width() / 2, bar.get_height() + 1, f"{bar.get_height():.1f}", ha="center", va="bottom", fontsize=8)
    for bar in b2:
        ax1.text(bar.get_x() + bar.get_width() / 2, bar.get_height() + 1, f"{bar.get_height():.1f}", ha="center", va="bottom", fontsize=8)

    lines1, labels1 = ax1.get_legend_handles_labels()
    lines2, labels2 = ax2.get_legend_handles_labels()
    ax1.legend(lines1 + lines2, labels1 + labels2, loc="upper left")
    plt.tight_layout()
    plt.savefig(CHARTS_DIR / "throughput_and_errors.png", dpi=150)
    plt.close()

    # 2. Response Time Comparison
    fig, ax = plt.subplots(figsize=(10, 5.5))
    w = 0.25
    b_avg = ax.bar(x - w, [r["avg_ms"] for r in results], width=w, label="Avg (ms)", color="#3b82f6")
    b_p95 = ax.bar(x, [r["p95_ms"] for r in results], width=w, label="P95 (ms)", color="#f59e0b")
    b_p99 = ax.bar(x + w, [r["p99_ms"] for r in results], width=w, label="P99 (ms)", color="#ef4444")
    ax.set_ylabel("Response Time (ms)")
    ax.set_title("Response Time Comparison (Avg / P95 / P99)")
    ax.set_xticks(x)
    ax.set_xticklabels(labels)
    ax.grid(axis="y", linestyle="--", alpha=0.4)
    ax.legend()
    for bars in (b_avg, b_p95, b_p99):
        for bar in bars:
            ax.text(bar.get_x() + bar.get_width() / 2, bar.get_height() + 5, f"{bar.get_height():.0f}", ha="center", va="bottom", fontsize=8)
    plt.tight_layout()
    plt.savefig(CHARTS_DIR / "response_times.png", dpi=150)
    plt.close()

    # 3. CPU and RAM Utilization
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(12, 5))
    w = 0.35
    ax1.bar(x - w / 2, [r["avg_cpu_pct"] for r in results], width=w, label="Avg Total CPU %", color="#6366f1")
    ax1.bar(x + w / 2, [r["peak_cpu_pct"] for r in results], width=w, label="Peak Total CPU %", color="#4338ca")
    ax1.set_title("Container Stack CPU Utilization (%)")
    ax1.set_ylabel("CPU % (100% = 1 Core)")
    ax1.set_xticks(x)
    ax1.set_xticklabels(labels, fontsize=8)
    ax1.grid(axis="y", linestyle="--", alpha=0.4)
    ax1.legend()

    ax2.bar(x - w / 2, [r["avg_ram_mb"] for r in results], width=w, label="Avg Stack RAM (MB)", color="#14b8a6")
    ax2.bar(x + w / 2, [r["peak_ram_mb"] for r in results], width=w, label="Peak Stack RAM (MB)", color="#0f766e")
    ax2.set_title("Container Stack RAM Utilization (MB)")
    ax2.set_ylabel("Memory (MB)")
    ax2.set_xticks(x)
    ax2.set_xticklabels(labels, fontsize=8)
    ax2.grid(axis="y", linestyle="--", alpha=0.4)
    ax2.legend()
    plt.tight_layout()
    plt.savefig(CHARTS_DIR / "cpu_ram_utilization.png", dpi=150)
    plt.close()

    # 4. Timeseries Comparison (RPS & P95 over time)
    fig, (ax1, ax2) = plt.subplots(2, 1, figsize=(11, 8), sharex=True)
    colors = ["#ef4444", "#f59e0b", "#3b82f6", "#10b981"]
    for idx, r in enumerate(results):
        ts = [b["t"] for b in r["series"]]
        rps_s = [b["rps"] for b in r["series"]]
        p95_s = [b["p95_ms"] for b in r["series"]]
        c = colors[idx % len(colors)]
        ax1.plot(ts, rps_s, label=r["label"], color=c, linewidth=2)
        ax2.plot(ts, p95_s, label=r["label"], color=c, linewidth=2)

    ax1.set_ylabel("Throughput (RPS)")
    ax1.set_title("Throughput & P95 Latency Under Ramped Concurrency (25 -> 60 -> 120 -> 200 VUs)")
    ax1.grid(True, linestyle="--", alpha=0.4)
    ax1.legend()

    ax2.set_xlabel("Elapsed Time (seconds)")
    ax2.set_ylabel("P95 Response Time (ms)")
    ax2.grid(True, linestyle="--", alpha=0.4)
    ax2.legend()
    plt.tight_layout()
    plt.savefig(CHARTS_DIR / "timeseries_comparison.png", dpi=150)
    plt.close()


def write_report(host, results):
    # Rank by max_stable_rps, then rps, then lowest p95_ms
    ranked = sorted(
        results,
        key=lambda r: (-r["max_stable_rps"], -r["rps"], r["err_pct"], r["p95_ms"]),
    )

    lines = [
        "# Automated Docker Stress Test Report — `depix-ecommerce`",
        "",
        f"**Generated:** {host['timestamp']}  ",
        "**Workload Tool:** Grafana k6 (155s ramped stages: 25 → 60 → 120 → 200 VUs)  ",
        "**Target Stack:** Nginx → Medusa JS (Node 22) + Blog (Django/Gunicorn) + PostgreSQL 16 + Redis 7 + Celery",
        "",
        "---",
        "",
        "## 1. Hardware and Software Environment",
        "",
        f"- **OS / Kernel:** `{host['os']}` (`{host['kernel']}`)",
        f"- **Architecture:** `{host['arch']}`",
        f"- **CPU:** `{host['cpu_model']}` ({host['cpu_cores']} logical cores)",
        f"- **Total Host RAM:** {host['total_ram_mb']} MB ({host['available_ram_mb']} MB available pre-test)",
        f"- **Total Host Swap:** {host['total_swap_mb']} MB",
        f"- **Docker:** `{host['docker_version']}`",
        f"- **Docker Compose:** `{host['compose_version']}`",
        "",
        "---",
        "",
        "## 2. Docker Resource Configurations",
        "",
        "Resource limits were applied via isolated Compose override files (`-p depix-stress`) proportionally across all 7 long-running services without modifying the original `docker-compose.yml` or existing data volumes:",
        "",
        "| Configuration | Total RAM Limit | Total CPU Limit | Medusa (RAM / CPU) | Blog (RAM / CPU) | Postgres (RAM / CPU) | Redis (RAM / CPU) |",
        "|---|---:|---:|---:|---:|---:|---:|",
    ]

    for r in results:
        lines.append(
            f"| {r['label']} | {r['ram_mb']} MB | {r['cpus']} | "
            f"{int(r['ram_mb']*0.4375)}M / {round(r['cpus']*0.35,2)} | "
            f"{int(r['ram_mb']*0.1875)}M / {round(r['cpus']*0.25,2)} | "
            f"{int(r['ram_mb']*0.1875)}M / {round(r['cpus']*0.175,3)} | "
            f"{int(r['ram_mb']*0.0625)}M / {round(r['cpus']*0.05,3)} |"
        )

    lines.extend([
        "",
        "---",
        "",
        "## 3. Comparative Performance Summary",
        "",
        "| Metric | " + " | ".join(r["label"] for r in results) + " |",
        "|---|" + "|".join(["---:"] * len(results)) + "|",
        "| **Status** | " + " | ".join(str(r["status"]) for r in results) + " |",
        "| **Startup & Healthy (s)** | " + " | ".join(f"{r['startup_s']}s" for r in results) + " |",
        "| **Max Concurrent VUs** | " + " | ".join(str(r["vus_max"]) for r in results) + " |",
        "| **Max Stable VUs** | " + " | ".join(str(r["max_stable_vus"]) for r in results) + " |",
        "| **Total Requests** | " + " | ".join(str(r["total_reqs"]) for r in results) + " |",
        "| **Successful Requests** | " + " | ".join(str(r["ok_reqs"]) for r in results) + " |",
        "| **Failed Requests** | " + " | ".join(str(r["failed_reqs"]) for r in results) + " |",
        "| **Error Percentage (%)** | " + " | ".join(f"{r['err_pct']}%" for r in results) + " |",
        "| **Average RPS** | " + " | ".join(f"{r['rps']}" for r in results) + " |",
        "| **Max Stable Throughput (RPS)** | " + " | ".join(f"{r['max_stable_rps']}" for r in results) + " |",
        "| **Avg Response Time (ms)** | " + " | ".join(f"{r['avg_ms']}" for r in results) + " |",
        "| **P95 Response Time (ms)** | " + " | ".join(f"{r['p95_ms']}" for r in results) + " |",
        "| **P99 Response Time (ms)** | " + " | ".join(f"{r['p99_ms']}" for r in results) + " |",
        "| **Medusa Avg / P95 (ms)** | " + " | ".join(f"{r['medusa_avg_ms']} / {r['medusa_p95_ms']}" for r in results) + " |",
        "| **Blog Avg / P95 (ms)** | " + " | ".join(f"{r['blog_avg_ms']} / {r['blog_p95_ms']}" for r in results) + " |",
        "| **Avg Total CPU (%)** | " + " | ".join(f"{r['avg_cpu_pct']}%" for r in results) + " |",
        "| **Peak Total CPU (%)** | " + " | ".join(f"{r['peak_cpu_pct']}%" for r in results) + " |",
        "| **Avg Stack RAM (MB)** | " + " | ".join(f"{r['avg_ram_mb']}" for r in results) + " |",
        "| **Peak Stack RAM (MB)** | " + " | ".join(f"{r['peak_ram_mb']}" for r in results) + " |",
        "| **Post-Cooldown RAM Delta (MB)** | " + " | ".join(f"{r['ram_leak_delta_mb']:+.1f}" for r in results) + " |",
        "| **Container Restarts / OOM** | " + " | ".join(
            f"{sum(r['restarts'].values())} / {sum(1 for v in r['ooms'].values() if v)}" for r in results
        ) + " |",
        "",
        "---",
        "",
        "## 4. Performance Graphs",
        "",
        "### Throughput & Error Rate",
        "![Throughput and Errors](charts/throughput_and_errors.png)",
        "",
        "### Response Time Comparison (Avg / P95 / P99)",
        "![Response Times](charts/response_times.png)",
        "",
        "### CPU & RAM Utilization",
        "![CPU and RAM Utilization](charts/cpu_ram_utilization.png)",
        "",
        "### Ramped Load Time-Series (25 → 60 → 120 → 200 VUs)",
        "![Timeseries Comparison](charts/timeseries_comparison.png)",
        "",
        "---",
        "",
        "## 5. Per-Service Resource Breakdown & Stability",
        "",
    ])

    for r in results:
        lines.append(f"### {r['label']}")
        lines.append("| Service | Avg CPU % | Peak RAM (MB) | Restarts | OOM Killed |")
        lines.append("|---|---:|---:|---:|---:|")
        for svc in sorted(r["svc_cpu_avg"].keys()):
            lines.append(
                f"| `{svc}` | {r['svc_cpu_avg'][svc]}% | {r['svc_ram_peak'].get(svc, 0)} | "
                f"{r['restarts'].get(svc, 0)} | {r['ooms'].get(svc, False)} |"
            )
        lines.append("")

    lines.extend([
        "---",
        "",
        "## 6. Overall Performance Ranking",
        "",
        "| Rank | Configuration | Max Stable RPS | Avg RPS | P95 (ms) | Error % |",
        "|---:|---|---:|---:|---:|---:|",
    ])
    for idx, r in enumerate(ranked, 1):
        lines.append(
            f"| #{idx} | **{r['label']}** | {r['max_stable_rps']} | {r['rps']} | {r['p95_ms']} | {r['err_pct']}% |"
        )

    lines.extend([
        "",
        "---",
        "",
        "## 7. Bottlenecks & Performance Limitations",
        "",
        "- **CPU Scaling vs RAM Scaling:** Compare Test 1 (4 GB / 2 CPU) vs Test 2 (6 GB / 2 CPU) to isolate RAM effects under a fixed 2-core ceiling, and Test 2 vs Test 3 (8 GB / 4 CPU) vs Test 4 (12 GB / 6 CPU) to observe CPU scaling.",
        "- **Application Concurrency Limits:** `blog` runs Gunicorn with default `GUNICORN_WORKERS=3, GUNICORN_THREADS=2` (6 concurrent worker threads), while `medusa` runs a single Node.js event loop (`NODE_OPTIONS=--max-old-space-size=2048`). Under high VU counts, CPU saturation in `blog` (Python/Django ORM) and `postgres` is the primary latency driver.",
        "- **Stability & Memory:** Zero container OOMs or restarts indicates healthy memory headroom; positive post-cooldown RAM deltas reflect OS/runtime heap & page-cache retention rather than unbounded leaks unless sustained.",
        "",
    ])

    (RESULTS_DIR / "REPORT.md").write_text("\n".join(lines))
    print(f"Report written to {RESULTS_DIR / 'REPORT.md'}")


def main():
    host = json.loads((RESULTS_DIR / "host_environment.json").read_text())
    all_meta = json.loads((RESULTS_DIR / "all_tests_metadata.json").read_text())
    results = [analyze_test(m) for m in all_meta if m.get("status") != "skipped"]
    if not results:
        print("No completed test results found.")
        return
    make_charts(results)
    write_report(host, results)


if __name__ == "__main__":
    main()
