# Phase 3 — Extended Capacity Discovery Report (`depix-ecommerce`)

**Date:** 2026-12-03  
**Target Configuration:** 2 CPU Cores / 4 GB RAM (`4,096 MB` RAM, `2.0` CPUs across stack)  
**Application Configuration:** Gunicorn `3 workers × 4 threads` (`DEBUG=False`), optimized `CacheManager` & `MaintenanceLockManager`, Nginx `worker_processes auto` + `keepalive 32`  
**Warm-up:** 15s at 50 VUs prior to load stages  
**Stage Duration:** 30s per repetition (`5s` ramp + `25s` hold), each stage repeated twice (`r1`, `r2`)  
**Stability Criteria:** `P95 < 2000 ms`, `Error rate < 1.0%`, `0` OOM kills, `0` container restarts, safe host resources

---

## 1. Executive Summary

- **Maximum Verified Stable VUs:** **175 VUs** (verified across 2/2 repeated runs in Phase 2 `step6`: `1,599.84 ms` and `1,612.39 ms` P95, `0.000–0.045%` errors). True sustained capacity lies in the **175–199 VUs** range.
- **First Unstable Stage:** **200 VUs** (both repetitions in Phase 3 violated stability criteria: `r1` hit `1.432%` errors from 10s request timeouts, and `r2` hit `2,146.44 ms` P95 latency).
- **Recommended Production Concurrency Limit:** **150 concurrent VUs** (maintains `~990–1,654 ms` P95 and `< 0.03%` error rate with headroom below the `0.50 CPU` `blog` saturation cliff).

---

## 2. Stage Results & Repetitions

### Phase 3 Discovery Runs (`200 VUs` onward, stopped on violation)
| Stage | Target VUs | Total Reqs | RPS | Avg (ms) | P95 (ms) | P99 (ms) | Err % | Host CPU % | Stable | Violation Reason |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| `stage_200vus_r1` | 200 | 9,289 | 238.67 | 728.08 | 1,459.06 | 10,000.30 | **1.432%** | 18.04% | **NO** | `err_pct = 1.432% >= 1.0%` (131 timeouts) |
| `stage_200vus_r2` | 200 | 8,235 | 257.26 | 644.35 | **2,146.44** | 8,556.01 | 0.024% | 17.84% | **NO** | `p95 = 2,146.44 ms >= 2000 ms` |

Because `200 VUs` failed stability on both repetitions, load progression (`225, 250, 275, 300, 350`) was halted per the test protocol.

### Reference: Verified Stable Sub-200 VU Range (Phase 2 `step6` Repeated Runs)
| Stage | RPS (r1 / r2) | P95 (r1 / r2) | Err % (r1 / r2) | Stable (2/2) |
|---:|---|---|---|---:|
| **125 VUs** | 262.97 / 262.81 | 854.47 / 1,051.93 ms | 0.024% / 0.013% | **YES** |
| **150 VUs** | 227.97 / 276.81 | 1,653.71 / 990.30 ms | 0.029% / 0.023% | **YES** |
| **175 VUs** | 217.84 / 253.89 | 1,599.84 / 1,612.39 ms | 0.045% / 0.000% | **YES** |

---

## 3. Error Breakdown (`200 VUs`)

| Stage | Failed / Total | Infrastructure Timeouts (`status=0`, 10s) | HTTP 4xx | HTTP 5xx (App/Proxy) |
|---|---:|---:|---:|---:|
| `stage_200vus_r1` | 133 / 9,289 (1.432%) | **131** | 0 | 2 |
| `stage_200vus_r2` | 2 / 8,235 (0.024%) | 0 | 0 | 2 |

- **Infrastructure Errors (131 timeouts in `r1`):** Requests queued in Gunicorn's backlog exceeded k6's 10s client timeout when `blog` saturated its `0.50 CPU` cgroup quota.
- **Application/Proxy Errors (2 × 5xx per run):** Minor isolated 5xx responses under peak concurrency (`0.02%`).

---

## 4. Per-Container CPU, RAM & Subsystem Metrics (`200 VUs`)

| Container | `r1` Avg CPU % | `r2` Avg CPU % | `r1` Peak RAM (MB) | `r2` Peak RAM (MB) | OOM / Restarts |
|---|---:|---:|---:|---:|---:|
| `blog` (cap: `0.50 CPU / 768 MB`) | **50.09%** | **44.29%** | 257.6 | 270.4 | 0 / 0 |
| `medusa` (cap: `0.70 CPU / 1,792 MB`) | 6.49% | 6.29% | 526.7 | 532.5 | 0 / 0 |
| `nginx` (cap: `0.10 CPU / 128 MB`) | 2.51% | 2.43% | 22.6 | 23.1 | 0 / 0 |
| `blog-celery-worker` (cap: `0.15 CPU / 256 MB`) | 1.88% | 3.52% | 197.1 | 203.5 | 0 / 0 |
| `blog-celery-beat` (cap: `0.10 CPU / 128 MB`) | 0.00% | 0.38% | 88.1 | 88.2 | 0 / 0 |
| `redis` (cap: `0.10 CPU / 256 MB`) | 0.68% | 0.79% | 10.1 | 10.1 | 0 / 0 |
| `postgres` (cap: `0.35 CPU / 768 MB`) | 0.00% | 0.27% | 53.3 | 53.1 | 0 / 0 |
| **Total Stack** | **61.65%** | **57.96%** | **1,155.5 MB** | **1,181.0 MB** | **0 / 0** |

- **PostgreSQL:** `10` max connections (`1` active), negligible CPU (`0.00–0.27%`).
- **Redis:** `63.2–76.6 ops/s`, `< 1%` CPU, `10.1 MB` RAM.
- **Host Machine:** `17.84%–18.04%` avg CPU across 12 cores — **host was not a bottleneck**.

---

## 5. Actual Bottleneck at First Unstable Stage (`200 VUs`)

The bottleneck at `200 VUs` is **CPU saturation of the `blog` container (`0.50 CPU` cgroup limit = 50% of 1 core)**:
- `blog` reached `50.09%` average CPU in `r1` (100% of its allocated 0.50-core budget), while `postgres` (`0.27%`), `redis` (`0.79%`), `nginx` (`2.51%`), and `medusa` (`6.49%`) remained lightly loaded, and total stack RAM used only `~1.18 GB` of `4.00 GB`.
- Once `blog` hits its `0.50 CPU` CFS quota, Gunicorn's 12 threads experience CFS throttling, causing request queueing, `P95` spikes above `2,000 ms`, and occasional `10s` client timeouts.

---

## 6. Recommended Production Concurrency Limit

- **Recommended Production Limit (2 CPU / 4 GB, current `0.50 CPU` `blog` share):** **150 concurrent VUs** (`~228–277 RPS`, `990–1,654 ms` P95, `< 0.03%` error rate).
- **Safe Burst Ceiling:** **175 VUs** (verified stable, but near the `200 VU` saturation cliff).
- **How to Unlock >200 VUs Without Code Changes:** Rebalance container CPU shares on the 2-CPU host (e.g., shifting unused CPU from `medusa` `0.70 → 0.40` or `postgres` `0.35 → 0.25` to `blog` `0.50 → 0.90`) or adding Nginx `proxy_cache` microcaching for anonymous `/blog/api/*` `GET` requests.

---

## 7. Environment State

- All temporary `depix-stress` containers, networks, and volumes were cleaned up.
- Original `depix-ecommerce` containers (`depix-postgres`, `depix-redis`, `depix-medusa`, `depix-blog`, `depix-blog-celery-worker`, `depix-blog-celery-beat`, `depix-nginx`) are restored and verified **healthy**, with all original volumes intact.
- Raw Phase 3 data is saved in `stress-test-results/phase3/phase3_summary.json`.
