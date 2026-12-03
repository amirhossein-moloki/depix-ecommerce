# Phase 6.0 — Baseline Report (`depix-ecommerce`)

**Date:** 2026-12-03  
**Target Stack:** 2 CPU / 4 GB RAM (`blog` capped at `0.50 CPU` / `768 MB RAM`, Gunicorn `3 workers × 4 threads`, `DEBUG=False`, Silk disabled)  
**Pre-Phase 6 Unit Tests:** `posts.tests.unit`: **54/54 passed** (`13.524s`) with `FORCE_SCRIPT_NAME=""`

---

## 1. Container Resource Allocation (Baseline)

| Service | CPU Limit | RAM Limit |
|---|---:|---:|
| `blog` | 0.50 | 768 MB |
| `medusa` | 0.70 | 1,792 MB |
| `postgres` | 0.35 | 768 MB |
| `blog-celery-worker` | 0.15 | 256 MB |
| `blog-celery-beat` | 0.10 | 128 MB |
| `redis` | 0.10 | 256 MB |
| `nginx` | 0.10 | 128 MB |
| **Total** | **2.00** | **4,096 MB** |

---

## 2. Baseline Benchmark Results (`150, 175, 200` VUs × 2, after 15s 50-VU Warm-up)

| Stage | VUs | RPS | Avg (ms) | P95 (ms) | P99 (ms) | Err % (T/5xx) | `blog` CPU / RAM | Stack CPU / RAM | PG Conns (Max/Act) | Redis Ops/s (MB) | Stable |
|---|---:|---:|---:|---:|---:|---|---|---|---|---:|---|
| `warmup_50vus` | 50 | 240.22 | 128.07 | 161.00 | 7,499.65 | 0.000% (0/0) | 35.23% / 255.4 MB | 55.92% / 1,150.5 MB | 11 / 1 | 88.7 (2.24) | YES |
| `150vus_r1` | 150 | 266.95 | 454.39 | 1,351.61 | 8,805.18 | 0.036% (0/3) | 46.15% / 262.4 MB | 60.71% / 1,201.0 MB | 9 / 1 | 75.2 (2.18) | **YES** |
| `150vus_r2` | 150 | 256.12 | 482.78 | 1,243.30 | 5,848.59 | 0.000% (0/0) | 50.16% / 259.5 MB | 64.40% / 1,207.1 MB | 10 / 1 | 70.5 (2.20) | **YES** |
| `175vus_r1` | 175 | 215.37 | 684.72 | 1,848.91 | 7,644.01 | 0.045% (0/3) | 43.31% / 271.6 MB | 55.38% / 1,228.5 MB | 10 / 1 | 58.6 (2.00) | **YES** |
| `175vus_r2` | 175 | 245.64 | 597.74 | 1,639.84 | 2,601.22 | 0.027% (0/2) | 48.87% / 259.9 MB | 59.56% / 1,203.5 MB | 10 / 1 | 76.5 (2.00) | **YES** |
| `200vus_r1` | 200 | 194.15 | 864.04 | **2,453.09** | 8,885.28 | 0.064% (1/3) | 42.47% / 257.1 MB | 53.81% / 1,217.0 MB | 10 / 1 | 49.0 (2.02) | **NO** |
| `200vus_r2` | 200 | 235.14 | 715.61 | 1,953.55 | 5,525.91 | 0.041% (0/3) | 43.68% / 268.7 MB | 57.98% / 1,220.1 MB | 10 / 1 | 64.8 (2.11) | YES |

**Baseline Verdict:**
- **Max Verified Stable VUs:** **175 VUs**
- **First Unstable Stage:** **200 VUs** (`r1` P95 `2,453.09 ms >= 2000 ms`)
- **OOMs / Restarts:** 0 / 0
