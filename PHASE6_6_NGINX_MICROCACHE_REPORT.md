# Phase 6.6 — Nginx Microcaching Report

**Date:** 2026-12-03  
**Modified File:** [infrastructure/nginx/nginx.conf](file:///home/amir/github-projects/depix-ecommerce/infrastructure/nginx/nginx.conf)  
**Backup:** `stress-test-results/phase6/backups/nginx.conf.phase6_6.bak`

---

## 1. Configuration Implemented

- **Cache Zone:** `proxy_cache_path /var/cache/nginx/blog_api levels=1:2 keys_zone=blog_api_cache:10m max_size=64m inactive=60s use_temp_path=off;`
- **Target Endpoints:** `location ~ ^/blog/api/(articles|categories|stats/counts)/$` (strictly proven-public read-only list/count endpoints).
- **TTL & Stampede Protection:** `proxy_cache_valid 200 2s;`, `proxy_cache_lock on;`, `proxy_cache_lock_timeout 5s;`. Error responses (`4xx`/`5xx`) are not cached.
- **Safety & Isolation:**
  - Bypass (`proxy_cache_bypass` + `proxy_no_cache`) whenever `Authorization`, `Cookie`, or `X-API-Key` headers are present.
  - Only `GET`/`HEAD` cached; `POST`/`PUT`/`PATCH`/`DELETE` never cached.
  - Cache key `"$scheme$request_method$host$request_uri$http_accept_language"` separates languages, query parameters, and hosts.

---

## 2. Isolation & Safety Verification

- Anonymous `GET /blog/api/articles/`: `MISS` -> `HIT`
- With `Authorization: Bearer dummy`: `BYPASS`
- With `Cookie: sessionid=abc`: `BYPASS`
- With `X-API-Key: dummy`: `BYPASS`
- Query separation `?lang=en`: `MISS` -> `HIT` (independent of default `fa`)

---

## 3. Benchmark Results (`0.50 CPU / 768 MB`)

| Stage | RPS (r1 / r2) | Avg (r1 / r2) | P95 (r1 / r2) | P99 (r1 / r2) | Err % (r1 / r2) | `blog` CPU | Stable (2/2) |
|---|---:|---|---|---|---|---:|---|
| `warmup_50vus` | 747.08 | 5.12 ms | 19.51 ms | 115.16 ms | 0.000% | 13.38% | YES |
| `150 VUs` | **953.08 / 1,227.85** | 93.11 / 60.23 ms | **243.98 / 240.23 ms** | 450.35 / 765.43 ms | 0.003% / 0.000% | 32.8–40.8% | **YES** |
| `175 VUs` | **1,050.17 / 1,087.89** | 101.22 / 96.29 ms | **250.37 / 250.81 ms** | 992.03 / 1,231.83 ms | 0.009% / 0.000% | 32.1–34.0% | **YES** |
| `200 VUs` | **1,188.88 / 1,359.62** | 102.93 / 82.66 ms | **349.69 / 347.80 ms** | 1,459.63 / 672.81 ms | 0.000% / 0.000% | 38.3–43.9% | **YES** |
| `250 VUs` | **1,422.29 / 1,382.38** | 108.39 / 113.84 ms | **449.36 / 555.70 ms** | 1,105.31 / 1,795.46 ms | 0.002% / 0.002% | 42.6–42.7% | **YES** |
| `300 VUs` | **1,311.79 / 1,128.70** | 155.91 / 192.11 ms | **548.83 / 543.87 ms** | 2,892.86 / 1,377.42 ms | 0.002% / 0.003% | 37.3–38.3% | **YES** |

**Impact:** Throughput jumped **4–5×** (to `1,129–1,422 RPS`), `P95` at `200 VUs` dropped from `1,452–2,453 ms` down to **`348–350 ms`**, and `blog` CPU usage at `300 VUs` was only `37–38%`.
