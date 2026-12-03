# Phase 1 — Deep Project Audit & Performance Analysis (`depix-ecommerce`)

**Audit Date:** 2026-12-03  
**Scope:** Read-only architecture, source code, runtime configuration, and stress-test log audit  
**Target Deployment Profile:** 2 CPU Cores / 4 GB RAM  
**Baseline Benchmark (2 CPU / 4 GB):** ~107 stable VUs | 98.90 avg RPS | 923 ms avg latency | 3,944 ms P95 latency | 0.294% error rate | 0 restarts / 0 OOMs

---

## 1. Executive Summary

`depix-ecommerce` is a multi-service Docker Compose stack combining **Nginx**, **Medusa JS (Node.js 22)**, **Django 5 / DRF (Gunicorn)**, **Celery Worker + Beat**, **PostgreSQL 16**, and **Redis 7**. Across all four resource-constrained stress tests (`4 GB / 2 CPU` through `12 GB / 6 CPU`) and the extended capacity tests (`8 GB / 4 CPU` and `12 GB / 6 CPU`), the stack is **strictly CPU-bound**, not RAM-bound:

- Peak total stack RAM stayed between **1.23 GB and 1.54 GB** across all tests (0 OOM kills, 0 container restarts).
- Increasing RAM from 4 GB to 6 GB at 2 CPU yielded virtually identical throughput (`98.90` → `100.63` avg RPS), whereas scaling CPU from 2 → 4 → 6 cores scaled throughput nearly linearly (`100.63` → `206.98` → `290.13` avg RPS).
- **Primary Bottleneck:** The **Django `blog` service** (Gunicorn `3 workers × 2 threads = 6` concurrent threads, `DEBUG=True` with `SilkyMiddleware` active on every request, synchronous per-request Redis + filesystem checks in `BDRMaintenanceMiddleware`, multi-round-trip cache envelope unpacking, and per-request JSON re-serialization) saturates its CPU allocation and queues requests under concurrency.
- **Confirmed Failure Root Cause:** 64.4% of failed requests in Test 1 (`29 / 45`) were **HTTP 503** from a race condition on a shared static Redis key in `CacheHealthView` (`/blog/health/cache`); the remaining failures were HTTP 500/502/timeout responses on `/blog/api/*` under Gunicorn thread saturation.

---

## 2. Verified Project Architecture

Verified from [docker-compose.yml](file:///home/amir/github-projects/depix-ecommerce/docker-compose.yml), [nginx.conf](file:///home/amir/github-projects/depix-ecommerce/infrastructure/nginx/nginx.conf), [Blog/blog/urls.py](file:///home/amir/github-projects/depix-ecommerce/Blog/blog/urls.py), and [medusa-config.ts](file:///home/amir/github-projects/depix-ecommerce/medusa/medusa-config.ts):

### Services & Topology
1. **`nginx` (`nginx:alpine`, port 80):** Reverse proxy & static asset server (`/blog/static/`, `/blog/media/`). Routes `/blog/` to `blog:8000` and `/api/medusa/` + `/` to `medusa:9000`. Applies IP rate limiting (`limit_req_zone`) on OTP and admin login endpoints.
2. **`blog` (`depix-ecommerce-blog:latest`, `python:3.12-slim`, port 8000):** Django 5.0.6 + DRF + Unfold Admin + Channels + `django-redis` + `drf-spectacular` + `django-silk`. Runs Gunicorn (`gthread`, 3 workers, 2 threads) via [Blog/docker-entrypoint.sh](file:///home/amir/github-projects/depix-ecommerce/Blog/docker-entrypoint.sh).
3. **`blog-celery-worker` & `blog-celery-beat`:** Background task execution (`--concurrency=2`) and periodic scheduler (`publish_scheduled_articles_task` every 1m, `flush_article_view_counts_task` every 2m, plus daily/weekly backup tasks).
4. **`medusa` (`depix-ecommerce-medusa:latest`, `node:22-bookworm-slim`, port 9000):** Medusa v2 backend with Redis cache (`@medusajs/medusa/cache-redis`), Redis locking (`@medusajs/medusa/locking-redis`), and custom modules (`wallet`, `brand`, `invoice`, `price-alert`, `media`, `size-guide`, `banner`, `payment-wallet`).
5. **`postgres` (`postgres:16-alpine`, port 5432):** Shared PostgreSQL instance hosting `depix_db` (Medusa) and `blog_db` (Django), initialized by `db-init`.
6. **`redis` (`redis:7-alpine`, port 6379):** Shared Redis instance: DB 0 (Django Channels / Celery broker / `BDRMaintenanceMiddleware`), DB 1 (Django `django-redis` cache), DB 2 (Medusa cache & locking).

### Request Lifecycle (`/blog/api/*`)
```
Client -> Nginx (:80, 1 worker, no upstream keepalive)
       -> Gunicorn (:8000, 3 workers × 2 gthreads = 6 concurrent threads)
       -> 15 Django Middlewares (incl. SilkyMiddleware, BDRMaintenanceMiddleware, WhiteNoise, Session, Locale, CSRF, Auth, History, Axes)
       -> DRF ViewSet -> CacheManager.get_or_create() [Redis GET + MGET version check + MessagePack/Zstd]
       -> (On miss) PostgreSQL 16 ORM query -> MessagePack/Zstd pack -> Redis SET
       -> StandardResponseRenderer -> JSONRenderer -> HTTP Response
```

---

## 3. Current Resource Utilization

Measured during the 155s ramped stress test (`25 → 60 → 120 → 200 VUs`) and extended capacity runs:

| Configuration | Avg Stack CPU | Peak Stack CPU | `blog` Avg CPU | `postgres` Avg CPU | `medusa` Avg CPU | Peak Stack RAM |
|---|---:|---:|---:|---:|---:|---:|
| **4 GB / 2 CPU** | 67.61% | 90.16% | 46.47% | 11.26% | 4.69% | 1,231.8 MB |
| **6 GB / 2 CPU** | 66.88% | 124.57% | 46.68% | 10.65% | 4.51% | 1,414.4 MB |
| **8 GB / 4 CPU** | 127.46% | 176.51% | 91.11% | 22.17% | 7.18% | 1,425.1 MB |
| **12 GB / 6 CPU** | 181.81% | 296.02% | 129.72% | 33.24% | 9.27% | 1,504.5 MB |

**Key Observation:** Even at peak 200–300 VUs, total stack RAM remained ~1.23–1.54 GB, leaving >2.4 GB unused on the 4 GB configuration. CPU—specifically inside `blog` and `postgres`—is the limiting resource.

---

## 4. Django / Gunicorn Analysis

Inspected files: [Blog/blog/settings.py](file:///home/amir/github-projects/depix-ecommerce/Blog/blog/settings.py), [Blog/docker-entrypoint.sh](file:///home/amir/github-projects/depix-ecommerce/Blog/docker-entrypoint.sh), [Blog/posts/views.py](file:///home/amir/github-projects/depix-ecommerce/Blog/posts/views.py), [Blog/common/middleware.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/middleware.py), [Blog/common/cache/manager.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/cache/manager.py), [Blog/common/cache/views.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/cache/views.py), and [Blog/common/renderers.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/renderers.py).

1. **`DEBUG=True` & `SilkyMiddleware` Active in Runtime (`docker-compose.yml:23`, `settings.py:522-523`):**
   - Verified via `docker exec depix-blog env`: `DEBUG=True` is active.
   - `SilkyMiddleware` is dynamically inserted into `MIDDLEWARE` whenever `DEBUG=True`, adding per-request profiling overhead, SQL interception, and `BrowsableAPIRenderer` overhead.
2. **Gunicorn Worker/Thread Saturation (`Blog/docker-entrypoint.sh:42-53`):**
   - Defaults to `GUNICORN_WORKERS=3`, `GUNICORN_THREADS=2` (`gthread`), providing only **6 concurrent request-handling threads**.
   - Above ~100 VUs, requests queue waiting for a free Gunicorn thread, driving P95 latency to `3,944 ms` on 2 CPU and `2,220 ms` at 300 VUs on 6 CPU.
3. **Synchronous Per-Request Middleware Overhead (`settings.py:127-141`, `maintenance_lock.py:143-179`):**
   - `BDRMaintenanceMiddleware` runs on **every** request and performs both a synchronous `redis.exists("bdr:maintenance:lock")` call (on a separate unpooled/direct Redis client) and a filesystem `Path.exists()` check.
   - `WhiteNoiseMiddleware` runs in Django even though Nginx already serves `/blog/static/` directly.
   - `SessionMiddleware`, `LocaleMiddleware`, `CsrfViewMiddleware`, `HistoryRequestMiddleware`, `MessageMiddleware`, and `AxesMiddleware` execute on every stateless public API `GET` request.
4. **Cache Envelope Unpacking & JSON Re-Serialization (`manager.py:180-245`, `renderers.py:15-47`):**
   - On every cache hit in `ArticleViewSet.list`, `CategoryViewSet.list`, and `content_counts`, `CacheManager` executes:
     1. Redis `GET` for the key.
     2. `MessagePackSerializer.deserialize()` for the outer envelope.
     3. `invalidation.get_versions_batch()` -> **a second Redis `MGET` round-trip** to validate group/tag versions.
     4. Optional `ZstdCompressor.decompress()`.
     5. Second `MessagePackSerializer.deserialize()` for the payload.
     6. `StandardResponseRenderer` -> `JSONRenderer.render()` re-serializes the Python dict into JSON bytes on every single response.
5. **Race Condition in `CacheHealthView` (`Blog/common/cache/views.py:25-45`):**
   - `GET /blog/health/cache` writes, reads, and deletes the exact same key `"project:v1:health:cache_test"`. Concurrent callers delete the key mid-flight, causing `ValueError` and **HTTP 503**.

---

## 5. Medusa Analysis

Inspected files: [medusa/Dockerfile](file:///home/amir/github-projects/depix-ecommerce/medusa/Dockerfile), [medusa/medusa-config.ts](file:///home/amir/github-projects/depix-ecommerce/medusa/medusa-config.ts).

- **Observed Stress-Test Performance:** `/api/medusa/health` averaged `1.80–2.55 ms` (P95 `2.67–3.60 ms`) with **0 errors** across all configurations. Average CPU was `4.51–9.27%`, and peak RAM was `577–932 MB`.
- **Configuration Findings:**
  - `NODE_ENV` defaults to `development` in `docker-compose.yml:116` (`NODE_ENV: ${NODE_ENV:-development}`). Running Node/Medusa in `development` mode disables production Express/framework optimizations and increases logging/diagnostic overhead.
  - `NODE_OPTIONS="--max-old-space-size=2048"` is hardcoded in `medusa/Dockerfile:21`. On a `4 GB RAM` total stack where `medusa` is capped at ~1.75 GB (`1792m`), allowing V8 old-space to grow to 2048 MB risks an OOM kill if Medusa experiences heavy catalog/cart traffic.
  - Note: Stress tests only exercised `/api/medusa/health`; database-backed `/store/*` endpoints (requiring `x-publishable-api-key`) were not under load and remain untested for DB/ORM bottlenecks.

---

## 6. PostgreSQL Analysis

Verified via live `docker exec depix-postgres psql` and `run_extended_capacity.py` probe metrics:

- **Runtime Configuration:** `postgres:16-alpine` runs with stock defaults:
  - `max_connections = 100`
  - `shared_buffers = 128MB`
  - `work_mem = 4MB`
  - `effective_cache_size = 4GB`
- **Observed Load Metrics:**
  - During 200–300 VUs, total connections reached `15–18` (2–7 active), well below `max_connections = 100`.
  - Probe query latency (`SELECT count(*) FROM posts_article`) averaged `44.7–53.7 ms` under load (including `docker exec` + `psql` startup overhead).
- **Django DB Settings (`settings.py:184-189`):** `CONN_MAX_AGE` defaults to `60`s with `conn_health_checks=True`, which is good for persistent connections, though `shared_buffers=128MB` is conservative if catalog/article data grows.

---

## 7. Redis Analysis

Verified via live `docker exec depix-redis redis-cli`:

- **Runtime Configuration:** `maxmemory = 0` (unbounded) and `maxmemory-policy = noeviction`.
  - Risk: Under sustained cache growth on a 256 MB container limit (Test 1), unbounded Redis memory with `noeviction` could hit the container cgroup limit and cause OOM or write failures.
- **Observed Load Metrics:** `354–539 ops/s`, `10–18 MB` peak RAM, `1.2–2.0%` CPU. Redis itself is nowhere near saturation, but `django-redis` (`settings.py:675-683`) lacks `CONNECTION_POOL_KWARGS` (`max_connections`), `SOCKET_TIMEOUT`, and `IGNORE_EXCEPTIONS`.

---

## 8. Celery Analysis

Inspected `docker-compose.yml:171-213` and `Blog/blog/settings.py:554-635`:

- `blog-celery-worker` runs with `--concurrency=2` (`prefork`) and `CELERY_WORKER_MAX_TASKS_PER_CHILD=100`.
- `blog-celery-beat` schedules `publish_scheduled_articles_task` every 1 minute and `flush_article_view_counts_task` every 2 minutes, plus predictive prefetch sweeps.
- **Observed Resource Usage:** `2.24–3.94%` avg CPU and `191–202 MB` peak RAM for `blog-celery-worker`; `<0.2%` CPU and `~88 MB` RAM for `blog-celery-beat`.
- Under 2 CPU limits, Celery worker startup healthchecks (`celery inspect ping`) were sensitive to CPU starvation when allocated `< 0.10` CPU, but at `0.15` CPU (7.5% share) it ran stably with minimal interference.

---

## 9. Nginx Analysis

Inspected [infrastructure/nginx/nginx.conf](file:///home/amir/github-projects/depix-ecommerce/infrastructure/nginx/nginx.conf):

- **`worker_processes`:** Not explicitly configured in `nginx.conf` (defaults to `1` in `nginx:alpine`).
- **Missing Upstream Keepalive (`nginx.conf:29-36`):**
  - `upstream medusa_backend` and `upstream blog_backend` do not define `keepalive` connection pools, and `location` blocks do not clear `proxy_set_header Connection ""` for non-upgrade HTTP requests. Every proxied request opens and closes a new TCP connection to Gunicorn/Medusa.
- **Observed Resource Usage:** `1.42–3.54%` avg CPU and `10.6–16.3 MB` peak RAM. Nginx itself is not saturated, though upstream TCP churn adds unnecessary latency and ephemeral port usage.

---

## 10. Identified Bottlenecks (Ranked by Impact)

1. **`DEBUG=True` + `SilkyMiddleware` in `blog` (`docker-compose.yml:23`, `settings.py:522`):** Profiling overhead + SQL interception on every request.
2. **Gunicorn Concurrency Ceiling (`Blog/docker-entrypoint.sh:42-46`):** Only 6 threads (`3 workers × 2 threads`) handling all Django requests, causing severe queueing above ~100 VUs.
3. **Cache Envelope Overhead + Per-Hit `MGET` + JSON Re-Serialization (`manager.py:180-245`, `renderers.py:15-47`):** Two Redis round-trips, two MessagePack deserializations, Zstd decompression, and full JSON re-serialization on every cached API hit.
4. **Per-Request Synchronous Redis + Filesystem Check in `BDRMaintenanceMiddleware` (`maintenance_lock.py:143-179`):** Extra Redis `EXISTS` + disk `stat()` on every single request.
5. **Nginx Upstream Keepalive Missing (`nginx.conf:29-36`):** New TCP connection per proxied request to `blog` and `medusa`.
6. **`CacheHealthView` Race Condition (`Blog/common/cache/views.py:25-45`):** Shared static key causes 503 errors under concurrent health checks.
7. **Medusa `NODE_ENV=development` & `max-old-space-size=2048` (`docker-compose.yml:116`, `medusa/Dockerfile:21`):** Non-production Node mode and V8 heap limit exceeding 4 GB stack container allocation.

---

## 11. Confirmed Problems vs. Hypotheses

### Confirmed (Verified by Source Code & Benchmark Evidence)
- **CPU Saturation in `blog`:** Confirmed by `docker stats` (`46.5%` avg CPU on 2-core, `129.7%` on 6-core) and linear throughput scaling with CPU cores (2 → 4 → 6).
- **`CacheHealthView` 503 Race Condition:** Confirmed by `k6_timeseries.csv` (`29/45` failures in Test 1 were HTTP 503 on `/blog/health/cache`) and source code deleting a shared static key.
- **`DEBUG=True` & `SilkyMiddleware` Active:** Confirmed by `docker exec depix-blog env` (`DEBUG=True`) and `settings.py:522`.
- **Gunicorn 6-Thread Limit:** Confirmed by `Blog/docker-entrypoint.sh:42-46`.
- **No Nginx Upstream Keepalive:** Confirmed by `nginx.conf:29-36`.

### Hypotheses (Require Targeted Profiling / Further Testing)
- **Exact CPU % contribution of `SilkyMiddleware` vs. `MessagePack`/`Zstd`/DRF `JSONRenderer`:** Needs an A/B benchmark with `BLOG_DEBUG=False` and pre-rendered JSON caching.
- **Medusa `/store/*` DB-backed endpoint performance:** Only `/api/medusa/health` was benchmarked; catalog/cart/checkout endpoints with `x-publishable-api-key` may reveal TypeORM/MikroORM or PostgreSQL query bottlenecks.
- **PostgreSQL `shared_buffers=128MB` impact under larger datasets:** Current `blog_db` has minimal seeded rows; larger datasets may require tuning `shared_buffers` and `work_mem`.

---

## 12. Optimization Recommendations (Prioritized)

| Priority | Target File / Config | Current Implementation | Proposed Improvement | Expected Impact | Potential Risks |
|---:|---|---|---|---|---|
| **1** | `docker-compose.yml` (`BLOG_DEBUG`) & `Blog/blog/settings.py` | `BLOG_DEBUG` defaults to `True`, enabling `SilkyMiddleware` & `BrowsableAPIRenderer` | Set `BLOG_DEBUG=False` for benchmark/prod profiles; disable `SilkyMiddleware` unless `ENABLE_SILK=True` | **High:** Eliminates per-request profiling & SQL tracking overhead (-20–40% CPU) | Disables Django debug error pages & Silk UI (intentional in prod) |
| **2** | `Blog/docker-entrypoint.sh` & `docker-compose.yml` | `GUNICORN_WORKERS=3`, `GUNICORN_THREADS=2` (6 threads) | Tune to `workers=4, threads=4` (16 threads) for 2 CPU / 4 GB (~350–450 MB RAM, well within 768 MB limit) | **High:** Reduces Gunicorn socket queueing, lowering P95 latency at 100–200 VUs | Slightly higher baseline RAM (~100 MB); monitor CPU context switching |
| **3** | `Blog/common/cache/manager.py` & `Blog/posts/views.py` | Every cache hit does Redis `GET` + `MGET` version check + 2× MessagePack + Zstd + DRF `JSONRenderer` | Cache pre-serialized JSON response bytes (or bypass `MGET` when `tags=[]` and use local in-process TTL cache for group versions, e.g., 1–2s TTL) | **High:** Cuts per-hit CPU & Redis round-trips by >50% | 1–2s delay on group invalidation propagation if local version cache is used |
| **4** | `Blog/common/bdr/maintenance_lock.py` | `is_locked()` calls Redis `EXISTS` + `Path.exists()` on every request | Cache lock status in-process for 1–2s (or use Redis pub/sub / local memory TTL) and pool the Redis connection | **Medium:** Eliminates 1 Redis RTT + 1 disk `stat()` per request | Up to 1–2s delay before maintenance mode takes effect |
| **5** | `infrastructure/nginx/nginx.conf` | `worker_processes` unset (1); no `keepalive` in `upstream` blocks | Set `worker_processes auto;`, add `keepalive 32;` to `medusa_backend` and `blog_backend`, and `proxy_set_header Connection "";` for HTTP | **Medium:** Eliminates per-request TCP handshake overhead to upstreams | Ensure upstream `keepalive_timeout` > Nginx keepalive |
| **6** | `Blog/common/cache/views.py` | Static key `project:v1:health:cache_test` deleted by concurrent callers | Use a unique UUID suffix per request (`f"project:v1:health:cache_test:{uuid4().hex}"`) | **Low (Reliability):** Eliminates 503 race condition on `/blog/health/cache` | None |
| **7** | `docker-compose.yml` (`redis`, `medusa`) & `settings.py` | Redis `noeviction` / `maxmemory 0`; Medusa `NODE_ENV=development` & `max-old-space-size=2048` | Set Redis `--maxmemory 192mb --maxmemory-policy allkeys-lru` (for 4 GB profile); set Medusa `NODE_ENV=production` and `--max-old-space-size=1280` for 4 GB stack | **Medium:** Prevents Redis/Medusa OOM under sustained load | `allkeys-lru` evicts cache keys if Redis fills (safe for cache, keep separate from broker if needed) |

---

## 13. Risks and Compatibility Considerations

- **Redis Shared Instance:** Redis currently hosts both Celery broker/Channels (DB 0) and Django cache (DB 1) + Medusa (DB 2). Applying `allkeys-lru` globally on a single Redis instance could evict Celery/session keys under extreme memory pressure; `volatile-lru` (evicting only keys with TTL) is safer when sharing Redis with Celery.
- **Gunicorn Worker Memory:** Increasing Gunicorn workers increases `blog` RAM linearly (~70–90 MB per worker). On `4 GB / 2 CPU` (`blog` limit `768m`), `4 workers × 4 threads` stays safely under `~450 MB`, whereas `8+` workers could approach the 768 MB limit.
- **Local Version Caching:** Caching invalidation group versions in-process for 1–2s introduces brief eventual consistency on article publish/update, which is acceptable for public read endpoints but should be bypassed for admin/write views.

---

## 14. Proposed Benchmark Plan (Phase 2 Validation)

1. Apply optimizations incrementally (or in clean grouped commits) and test against the **exact same** [k6_workload.js](file:///home/amir/github-projects/depix-ecommerce/stress-test/k6_workload.js) on the `2 CPU / 4 GB` configuration using [run_stress_tests.py](file:///home/amir/github-projects/depix-ecommerce/stress-test/run_stress_tests.py).
2. Run the extended capacity progression (`100 → 150 → 200 → 300 VUs`) via [run_extended_capacity.py](file:///home/amir/github-projects/depix-ecommerce/stress-test/run_extended_capacity.py) on `2 CPU / 4 GB`.
3. Add a secondary Medusa catalog/storefront k6 scenario (using a seeded `x-publishable-api-key`) to verify Medusa's real DB-backed endpoints under 2 CPU / 4 GB.

---

## 15. Estimated Capacity for 2 CPU / 4 GB

Based on the measured baseline (`~107 stable VUs`, `98.90 avg RPS`, `3,944 ms P95` across the 155s ramp):
- **100 Concurrent Users:** **Supported** (within the measured `~107` stable VU threshold, though P95 approaches the 2000 ms limit if sustained).
- **150 Concurrent Users:** **Not currently supported stably** under the `< 2000 ms` P95 criterion (CPU saturation in `blog` drives P95 above 2000 ms).
- **200 Concurrent Users:** **Not currently supported stably** (even `4 CPU / 8 GB` violated `P95 < 2000 ms` at sustained 200 VUs with `2,364.7 ms`).
- **Verification Needed:** Re-run sustained 30s stages at `100`, `150`, and `200` VUs on `2 CPU / 4 GB` after disabling `DEBUG=True`/`SilkyMiddleware` and tuning Gunicorn + CacheManager.

---

## 16. Recommended Next Steps

1. Review and approve the prioritized optimizations above for **Phase 2**.
2. Implement the top 5 optimizations cleanly without altering business logic.
3. Re-run the `2 CPU / 4 GB` benchmark and compare before/after RPS, P95/P99 latency, and maximum stable VUs.

---

## Concise Summary: Top 5 Highest-Priority Optimizations

1. **Disable `DEBUG=True` / `SilkyMiddleware` in `blog` (`docker-compose.yml`):** Removes per-request Silk profiling and SQL interception overhead.
2. **Tune Gunicorn Concurrency (`Blog/docker-entrypoint.sh`):** Increase from `3 workers × 2 threads` (6) to `4 workers × 4 threads` (16) to eliminate request queueing.
3. **Optimize `CacheManager` & Response Rendering (`Blog/common/cache/manager.py`):** Cache pre-rendered JSON bytes and avoid per-hit Redis `MGET` version round-trips via short-TTL local version caching.
4. **Eliminate Per-Request Redis/Disk Checks in `BDRMaintenanceMiddleware` (`Blog/common/bdr/maintenance_lock.py`):** Cache lock state in memory for 1–2s instead of hitting Redis and filesystem on every request.
5. **Enable Nginx Upstream Keepalive & `worker_processes auto` (`infrastructure/nginx/nginx.conf`):** Reuse persistent TCP connections to `blog` and `medusa` upstreams.
