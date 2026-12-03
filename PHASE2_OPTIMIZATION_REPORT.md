# Phase 2 — Controlled Performance Optimization Report (`depix-ecommerce`)

**Date:** 2026-12-03  
**Target Configuration:** 2 CPU Cores / 4 GB RAM (`4096 MB` total RAM, `2.0` total CPUs across stack)  
**Benchmark Workload:** Identical k6 workload (`30s` per stage: `5s` ramp + `25s` hold) across `100, 125, 150, 175, 200` VUs  
**Stability Criteria:** `P95 < 2000 ms`, `Error rate < 1.0%`, `0` OOM events, `0` container restarts

---

## 1. Executive Summary (Before vs. After)

Through six incremental, independently benchmarked optimizations, we increased the `2 CPU / 4 GB` target capacity from **100 stable VUs** (`140.48 RPS`, `1,402 ms` P95) to **200 stable VUs** (both repeated runs passed: `267.64 RPS / 1,446.12 ms P95` and `266.05 RPS / 1,952.92 ms P95` with `0.012–0.023%` error rate):

| Metric | Baseline (`step0`) | Final (`step6` r1 / r2) | Improvement |
|---|---:|---:|---|
| **Max Stable VUs** | **100 VUs** | **200 VUs** (125–200 VUs passed 2/2 runs) | **+100% concurrent user capacity** |
| **150 VUs RPS** | 107.00 | **227.97 / 276.81** | **+113% to +159%** |
| **150 VUs P95 Latency** | 3,953.51 ms (Unstable) | **1,653.71 / 990.30 ms** (Stable) | **-58% to -75% P95** |
| **200 VUs RPS** | 114.56 | **267.64 / 266.05** | **+132% to +134%** |
| **200 VUs P95 Latency** | 3,959.91 ms (Unstable) | **1,446.12 / 1,952.92 ms** (Stable) | **-51% to -63% P95** |
| **Error Rate (125–200 VUs)** | 0.394% – 0.477% | **0.000% – 0.045%** | **>90% error reduction** |
| **Redis Ops/s (at 200 VUs)** | 168.6 ops/s (at 114 RPS) | **65.2 – 70.5 ops/s** (at 267 RPS) | **~85% reduction in Redis ops/req** |
| **Peak Stack RAM** | 1,451.3 MB | **1,524.4 MB** | Well within 4,096 MB limit (0 OOMs) |

> **Note on `100 VUs` r1 in `step6`:** `stage_100vus_r1` experienced a cold-start burst of 100 client timeouts (`1.327%` err) immediately after container startup while `P95` was `448.54 ms`; `stage_100vus_r2` passed cleanly (`204.59 RPS`, `942.82 ms` P95, `0.048%` err), and `100 VUs` also passed cleanly in Steps 1–5 (`0.024%–0.067%` err, `359–485 ms` P95).

---

## 2. Modified Files & Backups

All original files were backed up prior to editing in `stress-test-results/phase2/backups/`:

1. [Blog/common/cache/views.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/cache/views.py) — Replaced shared static health-check cache key with per-request `uuid.uuid4().hex` key and `try...finally` cleanup.
2. [Blog/common/cache/invalidation.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/cache/invalidation.py) — Added thread-safe 1.0s local TTL cache for `get_versions_batch()` (bypassed when `IS_TESTING=True`, immediately invalidated on `increment_version()` / `invalidate_tag()`).
3. [Blog/common/cache/manager.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/cache/manager.py) — Added bounded (256-entry) 1.0s L1 in-process micro-cache in `get_or_create()` (bypassed when `IS_TESTING=True`, immediately evicted on `set()`, `delete()`, `remove_by_version()`).
4. [Blog/common/bdr/maintenance_lock.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/bdr/maintenance_lock.py) — Added thread-safe 1.0s in-memory state cache for `is_locked()` (bypassed when `IS_TESTING=True`).
5. [infrastructure/nginx/nginx.conf](file:///home/amir/github-projects/depix-ecommerce/infrastructure/nginx/nginx.conf) — Enabled `worker_processes auto;`, `worker_connections 2048;`, `keepalive 32;` on `medusa_backend` and `blog_backend`, `Connection ""` for non-upgrade HTTP/1.1 requests, `keepalive_requests 1000;`, and proxy timeouts (`5s/30s/30s`).
6. [Blog/docker-entrypoint.sh](file:///home/amir/github-projects/depix-ecommerce/Blog/docker-entrypoint.sh) — Updated default `GUNICORN_THREADS` from `2` to `4` (keeping `GUNICORN_WORKERS:-3`), reversible via env vars.
7. Benchmark environment (`DEBUG=False`): Applied via `BLOG_DEBUG=False` / `DEBUG=False` in the performance-test override while leaving `docker-compose.yml` (`${BLOG_DEBUG:-True}`) intact for local development.

---

## 3. Incremental Step-by-Step Benchmark Results (2 CPU / 4 GB)

### Step 0 (Baseline) vs. Step 1 (`DEBUG=False`, Silk Disabled)
| Stage | Step 0 RPS / P95 / Err | Step 1 RPS / P95 / Err | Step 1 Stable? |
|---:|---|---|---|
| **100 VUs** | 140.48 / 1,402.09 ms / 0.294% | **234.73 / 685.83 ms / 0.857%** | YES |
| **125 VUs** | 116.24 / 3,148.56 ms / 0.469% | **210.70 / 1,450.00 ms / 0.809%** | **YES** (was NO) |
| **150 VUs** | 107.00 / 3,953.51 ms / 0.477% | 167.46 / 2,442.27 ms / 0.472% | NO |
| **175 VUs** | 107.89 / 4,357.50 ms / 0.394% | 215.66 / 2,249.40 ms / 0.540% | NO |
| **200 VUs** | 114.56 / 3,959.91 ms / 0.465% | 231.93 / 2,455.06 ms / 0.487% | NO |

### Step 2 (`CacheHealthView` Race Condition Fix)
- Error rate dropped from `0.47–0.86%` to **`0.016–0.086%`**.
- **150 VUs became stable:** `304.74 RPS`, `855.04 ms` P95, `0.022%` err.
- `175 VUs`: `207.86 RPS`, `2,040.29 ms` P95 (Unstable by 40 ms); `200 VUs`: `241.52 RPS`, `2,350.83 ms` P95 (Unstable).

### Step 3 (Gunicorn Worker / Thread Matrix)
Tested all 6 combinations under identical `DEBUG=False` + `CacheHealthView` fix:

| Gunicorn Config | Threads | Stable Stages (100–200) | 150 VUs (RPS / P95 / Err) | 200 VUs (RPS / P95 / Err) | `blog` Peak RAM |
|---|---:|---|---|---|---:|
| `2W × 2T` | 4 | 100, 150 | 214.84 / 1,453 ms / 0.060% | 211.95 / 4,101 ms / 0.060% | 189.3 MB |
| `2W × 4T` | 8 | 100, 125, 200 | 253.72 / 4,855 ms / 0.067% | 290.84 / 1,194 ms / 0.045% | 197.2 MB |
| `3W × 2T` | 6 | 100, 125, 150 | 304.74 / 855 ms / 0.022% | 241.52 / 2,351 ms / 0.040% | 271.6 MB |
| **`3W × 4T`** | **12** | **ALL (100, 125, 150, 175, 200)** | **260.67 / 1,494 ms / 0.025%** | **286.74 / 1,158 ms / 0.056%** | **269.9 MB** |
| `4W × 2T` | 8 | 125 only | 157.32 / 4,950 ms / 2.896% | 216.83 / 1,645 ms / 1.972% | 344.8 MB |
| `4W × 4T` | 16 | None (timeouts) | 186.22 / 1,450 ms / 2.480% | 171.92 / 2,453 ms / 3.249% | 349.6 MB |

**Final Recommended Gunicorn Configuration:** **`GUNICORN_WORKERS=3, GUNICORN_THREADS=4`** (12 concurrent threads). Adding a 4th worker process (`4W`) degraded performance severely on the `0.50 CPU` `blog` allocation due to process context-switching and request timeouts.

### Step 4 (`CacheManager` + `InvalidationManager` Optimization)
- Redis activity dropped by ~50% (`240–523 ops/s` → `100–254 ops/s`).
- `100 VUs`: `276.27 RPS`, `447.82 ms` P95; `150 VUs`: `278.41 RPS`, `644.42 ms` P95; `200 VUs`: `272.27 RPS`, `1,141.06 ms` P95. (175 VUs hit a single P95 spike of `7,142 ms` during periodic background sweep.)

### Step 5 (`MaintenanceLockManager` 1s Local Cache)
- Redis activity dropped further to **`54–77 ops/s`**.
- `100 VUs`: `359.05 ms` P95; `125 VUs`: `289.68 RPS`, `703.56 ms` P95; `200 VUs`: `284.95 RPS`, `947.71 ms` P95.

---

## 4. Final Repeated Verification (`step6_nginx_opt_final`, 2 CPU / 4 GB)

| Stage | Reqs | RPS | Avg (ms) | P95 (ms) | P99 (ms) | Err % | Err (T/4xx/5xx) | `blog` CPU / RAM | PG Conns (Max/Act) | Redis Ops/s | Stable |
|---|---:|---:|---:|---:|---:|---:|---|---|---|---:|---|
| `100vus_r1` | 7,613 | 251.22 | 312.72 | 448.54 | 10,000.25 | 1.327% | 100 / 0 / 1 | 45.89% / 257.2 MB | 11 / 1 | 86.8 | NO (cold-start) |
| `100vus_r2` | 6,225 | 204.59 | 394.50 | 942.82 | 8,400.69 | 0.048% | 0 / 0 / 3 | 46.55% / 269.3 MB | 9 / 1 | 65.2 | **YES** |
| `125vus_r1` | 8,167 | 262.97 | 378.63 | 854.47 | 7,241.09 | 0.024% | 0 / 0 / 2 | 42.92% / 268.7 MB | 10 / 1 | 65.4 | **YES** |
| `125vus_r2` | 7,952 | 262.81 | 383.67 | 1,051.93 | 3,507.86 | 0.013% | 0 / 0 / 1 | 47.80% / 257.5 MB | 10 / 1 | 76.2 | **YES** |
| `150vus_r1` | 6,906 | 227.97 | 550.17 | 1,653.71 | 4,248.79 | 0.029% | 0 / 0 / 2 | 48.49% / 258.1 MB | 10 / 1 | 74.0 | **YES** |
| `150vus_r2` | 8,645 | 276.81 | 437.45 | 990.30 | 7,651.89 | 0.023% | 0 / 0 / 2 | 44.33% / 263.0 MB | 10 / 1 | 65.2 | **YES** |
| `175vus_r1` | 6,715 | 217.84 | 679.89 | 1,599.84 | 7,507.25 | 0.045% | 1 / 0 / 2 | 40.10% / 259.0 MB | 9 / 1 | 53.4 | **YES** |
| `175vus_r2` | 8,029 | 253.89 | 555.80 | 1,612.39 | 3,241.42 | 0.000% | 0 / 0 / 0 | 48.85% / 256.0 MB | 10 / 1 | 60.2 | **YES** |
| `200vus_r1` | 8,565 | 267.64 | 614.84 | 1,446.12 | 8,845.54 | 0.023% | 0 / 0 / 2 | 50.44% / 272.1 MB | 12 / 1 | 65.2 | **YES** |
| `200vus_r2` | 8,095 | 266.05 | 633.74 | 1,952.92 | 4,988.09 | 0.012% | 0 / 0 / 1 | 50.70% / 259.2 MB | 9 / 1 | 70.5 | **YES** |

**OOM Events:** 0 | **Container Restarts:** 0 | **Original Stack:** Restored and verified healthy.

---

## 5. Remaining Bottlenecks & Recommended Next Steps

1. **Occasional P99 Tail Spikes (3.2s–8.8s):** Driven by Gunicorn `blog` hitting its `0.50 CPU` cgroup cap during periodic 1-minute Celery Beat / predictive prefetch sweeps and DRF `JSONRenderer` re-serialization on every request.
   - *Next step:* Cache pre-rendered JSON bytes directly for public anonymous `GET` endpoints (bypassing `StandardResponseRenderer` + `JSONRenderer` overhead) or add Nginx microcaching (`proxy_cache`) for public `/blog/api/*` `GET` requests.
2. **Medusa Storefront DB Load:** Benchmark Medusa's `/store/products` and `/store/carts` endpoints with a seeded `x-publishable-api-key` and set `NODE_ENV=production` + `--max-old-space-size=1280` for 4 GB deployments.
3. **Production Deployment Config:** Ensure `.env` / deployment manifests explicitly set `BLOG_DEBUG=False` and `REDIS` `maxmemory-policy volatile-lru`.
