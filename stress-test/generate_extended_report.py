#!/usr/bin/env python3
"""Parse extended capacity stress test results, generate charts, and write report."""

import json
from collections import defaultdict
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np

ROOT_DIR = Path(__file__).resolve().parent.parent
RESULTS_DIR = ROOT_DIR / "stress-test-results" / "extended-capacity"
CHARTS_DIR = RESULTS_DIR / "charts"


def summarize_stage_resources(cfg_dir, stage_name):
    res_path = cfg_dir / stage_name / "resource_metrics.json"
    if not res_path.exists():
        return {}
    samples = json.loads(res_path.read_text())
    if not samples:
        return {}

    svc_cpu = defaultdict(list)
    svc_ram = defaultdict(list)
    total_cpu = []
    total_ram = []
    host_cpu = []
    host_mem_used = []
    host_swap = []
    pg_conns = []
    pg_active = []
    pg_lat = []
    rd_clients = []
    rd_ops = []
    rd_mem_mb = []
    rd_hits = []
    rd_misses = []

    for s in samples:
        h = s.get("host", {})
        if h:
            host_cpu.append(h.get("host_cpu_pct", 0.0))
            host_mem_used.append(h.get("mem_used_mb", 0.0))
            host_swap.append(h.get("swap_used_pct", 0.0))

        c_cpu = 0.0
        c_ram = 0.0
        for svc, vals in s.get("containers", {}).items():
            svc_cpu[svc].append(vals.get("cpu_pct", 0.0))
            svc_ram[svc].append(vals.get("mem_used_mb", 0.0))
            c_cpu += vals.get("cpu_pct", 0.0)
            c_ram += vals.get("mem_used_mb", 0.0)
        if s.get("containers"):
            total_cpu.append(c_cpu)
            total_ram.append(c_ram)

        pg = s.get("postgres")
        if pg and pg.get("ok"):
            pg_conns.append(pg.get("total_conns", 0))
            pg_active.append(pg.get("active_conns", 0))
            pg_lat.append(pg.get("query_latency_ms", 0.0))

        rd = s.get("redis")
        if rd:
            rd_clients.append(rd.get("connected_clients", 0))
            rd_ops.append(rd.get("instantaneous_ops_per_sec", 0))
            rd_mem_mb.append(rd.get("used_memory", 0) / (1024 * 1024))
            rd_hits.append(rd.get("keyspace_hits", 0))
            rd_misses.append(rd.get("keyspace_misses", 0))

    hit_rate = 0.0
    if rd_hits and rd_misses:
        dh = rd_hits[-1] - rd_hits[0]
        dm = rd_misses[-1] - rd_misses[0]
        if dh + dm > 0:
            hit_rate = round(dh / (dh + dm) * 100.0, 2)
        elif rd_hits[-1] + rd_misses[-1] > 0:
            hit_rate = round(rd_hits[-1] / (rd_hits[-1] + rd_misses[-1]) * 100.0, 2)

    return {
        "total_cpu_avg": round(float(np.mean(total_cpu)), 2) if total_cpu else 0.0,
        "total_cpu_peak": round(float(np.max(total_cpu)), 2) if total_cpu else 0.0,
        "total_ram_peak": round(float(np.max(total_ram)), 1) if total_ram else 0.0,
        "svc_cpu_avg": {k: round(float(np.mean(v)), 2) for k, v in svc_cpu.items()},
        "svc_ram_peak": {k: round(float(np.max(v)), 1) for k, v in svc_ram.items()},
        "host_cpu_avg": round(float(np.mean(host_cpu)), 2) if host_cpu else 0.0,
        "host_mem_used_peak": round(float(np.max(host_mem_used)), 1) if host_mem_used else 0.0,
        "host_swap_peak": round(float(np.max(host_swap)), 2) if host_swap else 0.0,
        "pg_conns_max": int(np.max(pg_conns)) if pg_conns else 0,
        "pg_active_max": int(np.max(pg_active)) if pg_active else 0,
        "pg_lat_avg": round(float(np.mean(pg_lat)), 2) if pg_lat else 0.0,
        "pg_lat_max": round(float(np.max(pg_lat)), 2) if pg_lat else 0.0,
        "rd_clients_max": int(np.max(rd_clients)) if rd_clients else 0,
        "rd_ops_avg": round(float(np.mean(rd_ops)), 1) if rd_ops else 0.0,
        "rd_mem_peak_mb": round(float(np.max(rd_mem_mb)), 2) if rd_mem_mb else 0.0,
        "rd_hit_rate_pct": hit_rate,
    }


def make_charts(configs_data):
    CHARTS_DIR.mkdir(parents=True, exist_ok=True)
    colors = ["#2563eb", "#10b981"]

    # 1. RPS vs VUs
    fig, ax = plt.subplots(figsize=(10, 5.5))
    for i, c in enumerate(configs_data):
        primary = [s for s in c["stages"] if not s.get("is_repeat")]
        vus = [s["vus_target"] for s in primary]
        rps = [s["rps"] for s in primary]
        ax.plot(vus, rps, marker="o", linewidth=2.5, color=colors[i], label=c["config"]["label"])
        for s in primary:
            if not s["stable"]:
                ax.scatter([s["vus_target"]], [s["rps"]], color="#ef4444", s=110, zorder=5)
    ax.set_xlabel("Target Concurrent Virtual Users (VUs)")
    ax.set_ylabel("Throughput (RPS)")
    ax.set_title("Throughput vs. Concurrent VUs (Red Dot = Stability Violated)")
    ax.grid(True, linestyle="--", alpha=0.4)
    ax.legend()
    plt.tight_layout()
    plt.savefig(CHARTS_DIR / "rps_vs_vus.png", dpi=150)
    plt.close()

    # 2. P95 & P99 Latency vs VUs
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(12, 5))
    for i, c in enumerate(configs_data):
        primary = [s for s in c["stages"] if not s.get("is_repeat")]
        vus = [s["vus_target"] for s in primary]
        ax1.plot(vus, [s["p95_ms"] for s in primary], marker="o", linewidth=2, color=colors[i], label=c["config"]["label"])
        ax2.plot(vus, [s["p99_ms"] for s in primary], marker="s", linewidth=2, color=colors[i], label=c["config"]["label"])
    ax1.axhline(2000, color="#ef4444", linestyle="--", label="Stability Limit (2000ms)")
    ax1.set_title("P95 Response Time vs. VUs")
    ax1.set_xlabel("Concurrent VUs")
    ax1.set_ylabel("P95 Latency (ms)")
    ax1.grid(True, linestyle="--", alpha=0.4)
    ax1.legend()

    ax2.set_title("P99 Response Time vs. VUs")
    ax2.set_xlabel("Concurrent VUs")
    ax2.set_ylabel("P99 Latency (ms)")
    ax2.grid(True, linestyle="--", alpha=0.4)
    ax2.legend()
    plt.tight_layout()
    plt.savefig(CHARTS_DIR / "latency_vs_vus.png", dpi=150)
    plt.close()

    # 3. Error Rate vs VUs
    fig, ax = plt.subplots(figsize=(10, 5))
    for i, c in enumerate(configs_data):
        primary = [s for s in c["stages"] if not s.get("is_repeat")]
        vus = [s["vus_target"] for s in primary]
        ax.plot(vus, [s["err_pct"] for s in primary], marker="o", linewidth=2.5, color=colors[i], label=c["config"]["label"])
    ax.axhline(1.0, color="#ef4444", linestyle="--", label="Stability Limit (1.0%)")
    ax.set_xlabel("Concurrent VUs")
    ax.set_ylabel("Error Rate (%)")
    ax.set_title("Error Percentage vs. Concurrent VUs")
    ax.grid(True, linestyle="--", alpha=0.4)
    ax.legend()
    plt.tight_layout()
    plt.savefig(CHARTS_DIR / "error_rate_vs_vus.png", dpi=150)
    plt.close()

    # 4. Container CPU % & DB Latency per stage
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(13, 5))
    for i, c in enumerate(configs_data):
        primary = [s for s in c["stages"] if not s.get("is_repeat")]
        vus = [s["vus_target"] for s in primary]
        blog_cpu = [s["res"].get("svc_cpu_avg", {}).get("blog", 0.0) for s in primary]
        pg_cpu = [s["res"].get("svc_cpu_avg", {}).get("postgres", 0.0) for s in primary]
        pg_lat = [s["res"].get("pg_lat_avg", 0.0) for s in primary]
        ax1.plot(vus, blog_cpu, marker="o", linewidth=2, color=colors[i], label=f"{c['config']['label']} - blog")
        ax1.plot(vus, pg_cpu, marker="^", linestyle="--", linewidth=1.8, color=colors[i], label=f"{c['config']['label']} - postgres")
        ax2.plot(vus, pg_lat, marker="s", linewidth=2, color=colors[i], label=c["config"]["label"])
    ax1.set_title("Key Service CPU Utilization (%) vs. VUs")
    ax1.set_xlabel("Concurrent VUs")
    ax1.set_ylabel("Avg CPU % (100% = 1 Core)")
    ax1.grid(True, linestyle="--", alpha=0.4)
    ax1.legend(fontsize=8)

    ax2.set_title("PostgreSQL Probe Query Latency vs. VUs")
    ax2.set_xlabel("Concurrent VUs")
    ax2.set_ylabel("Avg Query Latency (ms)")
    ax2.grid(True, linestyle="--", alpha=0.4)
    ax2.legend()
    plt.tight_layout()
    plt.savefig(CHARTS_DIR / "resource_saturation.png", dpi=150)
    plt.close()


def write_report(host, configs_data):
    lines = [
        "# Extended Capacity Stress Test Report — `depix-ecommerce`",
        "",
        f"**Generated:** {host['timestamp']}  ",
        "**Load Progression:** `200 → 300 → 400 → 500 → 600 → 800 → 1000+` VUs (5s ramp + 30s hold per stage)  ",
        "**Stability Criteria:** Error rate `< 1.0%`, P95 latency `< 2000 ms`, 0 container restarts, 0 OOM kills, safe host resources",
        "",
        "---",
        "",
        "## 1. Executive Summary & Capacity Limits",
        "",
        "| Configuration | Max Tested VUs | Max Stable VUs | Max Sustainable RPS | First Degradation / Violation Stage | Reproducibility Check |",
        "|---|---:|---:|---:|---|---|",
    ]

    for c in configs_data:
        primary = [s for s in c["stages"] if not s.get("is_repeat")]
        repeats = [s for s in c["stages"] if s.get("is_repeat")]
        max_tested = max((s["vus_target"] for s in primary), default=0)
        stable_stages = [s for s in primary if s["stable"]]
        max_stable = max((s["vus_target"] for s in stable_stages), default=0)
        max_sust_rps = max((s["rps"] for s in stable_stages), default=0.0)
        violated = next((s for s in primary if not s["stable"]), None)
        viol_str = f"{violated['vus_target']} VUs ({', '.join(violated['violations'])})" if violated else "None"
        rep_str = "; ".join(f"{r['vus_target']} VUs: Stable={r['stable']} (P95={r['p95_ms']}ms, Err={r['err_pct']}%)" for r in repeats) or "N/A"

        lines.append(
            f"| **{c['config']['label']}** | {max_tested} | **{max_stable}** | **{max_sust_rps}** | {viol_str} | {rep_str} |"
        )

    lines.extend([
        "",
        "---",
        "",
        "## 2. Stage-by-Stage Metrics",
        "",
    ])

    for c in configs_data:
        lines.extend([
            f"### {c['config']['label']}",
            "",
            "| Stage | Target VUs | Actual VUs | Reqs | RPS | Avg (ms) | P95 (ms) | P99 (ms) | Err % | Total CPU % | Peak RAM (MB) | PG Conns (Max/Act) | PG Query (ms) | Redis Ops/s | Host CPU % | Stable |",
            "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---|",
        ])
        for s in c["stages"]:
            r = s.get("res", {})
            lines.append(
                f"| `{s['stage']}` | {s['vus_target']} | {s.get('vus_actual', 0)} | {s.get('total_reqs', 0)} | "
                f"{s.get('rps', 0)} | {s.get('avg_ms', 0)} | {s.get('p95_ms', 0)} | {s.get('p99_ms', 0)} | "
                f"{s.get('err_pct', 0)}% | {r.get('total_cpu_avg', 0)}% | {r.get('total_ram_peak', 0)} | "
                f"{r.get('pg_conns_max', 0)} / {r.get('pg_active_max', 0)} | {r.get('pg_lat_avg', 0)} | "
                f"{r.get('rd_ops_avg', 0)} | {r.get('host_cpu_avg', 0)}% | {'YES' if s['stable'] else 'NO'} |"
            )
        lines.append("")

    lines.extend([
        "---",
        "",
        "## 3. Failed Request Analysis",
        "",
        "| Configuration | Stage | Failed / Total | Timeout / Conn Err | 4xx | 5xx |",
        "|---|---|---:|---:|---:|---:|",
    ])
    for c in configs_data:
        for s in c["stages"]:
            if s.get("failed_reqs", 0) > 0:
                lines.append(
                    f"| {c['config']['label']} | `{s['stage']}` | {s['failed_reqs']} / {s['total_reqs']} | "
                    f"{s.get('err_timeout', 0)} | {s.get('err_4xx', 0)} | {s.get('err_5xx', 0)} |"
                )

    lines.extend([
        "",
        "---",
        "",
        "## 4. Performance Graphs",
        "",
        "![RPS vs VUs](charts/rps_vs_vus.png)",
        "",
        "![Latency vs VUs](charts/latency_vs_vus.png)",
        "",
        "![Error Rate vs VUs](charts/error_rate_vs_vus.png)",
        "",
        "![Resource Saturation](charts/resource_saturation.png)",
        "",
    ])

    (RESULTS_DIR / "EXTENDED_CAPACITY_REPORT.md").write_text("\n".join(lines))
    print(f"Extended report written to {RESULTS_DIR / 'EXTENDED_CAPACITY_REPORT.md'}")


def main():
    host = json.loads((RESULTS_DIR / "host_environment.json").read_text())
    all_cfgs = json.loads((RESULTS_DIR / "all_configs_summary.json").read_text())
    for c in all_cfgs:
        cfg_dir = RESULTS_DIR / c["config"]["id"]
        for s in c["stages"]:
            s["res"] = summarize_stage_resources(cfg_dir, s["stage"])
    make_charts(all_cfgs)
    write_report(host, all_cfgs)


if __name__ == "__main__":
    main()
