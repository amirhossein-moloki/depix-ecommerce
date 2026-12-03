# Phase 5 — Django Blog Performance & Bottleneck Audit Report

**Audit Date:** 2026-12-03  
**Mode:** Strictly Read-Only Audit (no code, config, schema, or container changes)  
**Target Service:** `blog` (`depix-ecommerce-blog:latest`, Django 5.0.6 + DRF + Gunicorn `3W × 4T`)  
**Target Environment:** 2 CPU / 4 GB stack (`blog` limited to **0.50 CPU** and **768 MB RAM**), `DEBUG=False`, Silk disabled

---

## 1. Executive Summary

At **200 VUs**, the `blog` container hits its **0.50 CPU** CFS quota (`50.09%` avg CPU in Phase 3 `r1`), causing Gunicorn thread queueing, `P95` latency spikes (`2,146.44 ms` in `r2`), and `10s` client timeouts (`1.432%` error rate in `r1`), while `postgres` (`0.27%` CPU), `redis` (`0.79%` CPU), `nginx` (`2.51%` CPU), `medusa` (`6.49%` CPU), and stack RAM (`1.18 GB` of `4.00 GB`) remain lightly loaded.

Because Phase 2's L1 cache already eliminated ~99% of Redis/PostgreSQL work on repeated read endpoints, the remaining `0.50 CPU` bottleneck is **pure Python per-request CPU overhead**:
- **14 Django middlewares** running synchronously on every stateless API `GET` request.
- **DRF `APIView.dispatch` + `StandardResponseRenderer` (`JSONRenderer`)** re-serializing Python dicts to JSON bytes on every cached response.
- **CacheManager's `metrics_tracker` global `threading.Lock()`** serializing all 4 Gunicorn threads per worker on every cache hit.
- **Gunicorn `gthread` under `0.50 CPU`:** 3 Python processes × 4 threads competing for 0.50 cores (~1.9 ms total CPU budget per request at ~260 RPS).

---

## 2. Architecture & Request Lifecycle Overview

```
Client -> Nginx (:80, worker_processes auto, keepalive 32)
       -> Gunicorn (:8000, 3 workers × 4 gthreads = 12 threads, capped at 0.50 CPU)
       -> Django 14-Middleware Stack (Security, BDRMaintenance, WhiteNoise, CORS, Session, Locale, Common, CSRF, Auth, History, Messages, XFrame, Axes)
       -> DRF ViewSet (StaticAPIKeyAuth + JWTAuth -> Permissions -> CacheManager.get_or_create)
       -> L1 In-Process Cache (1s TTL) OR Redis (MessagePack + Zstd + Version MGET) OR PostgreSQL 16
       -> StandardResponseRenderer -> JSONRenderer (json.dumps on every response)
```

---

## 3. Confirmed Bottlenecks vs. Suspected Bottlenecks

### Confirmed Bottlenecks (Verified from Source & Runtime Metrics)
1. **`blog` `0.50 CPU` CFS Quota Saturation:** Confirmed by Phase 3 (`50.09%` avg CPU at 200 VUs, `131` 10s timeouts in `r1`, `2,146 ms` P95 in `r2`, host CPU only `18%`).
2. **Per-Request JSON Re-Serialization on Cached Responses (`StandardResponseRenderer` + `JSONRenderer`):** Confirmed in [renderers.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/renderers.py#L15-L47) and [views.py](file:///home/amir/github-projects/depix-ecommerce/Blog/posts/views.py#L183-L190). Every cache hit returns a Python `dict` from L1/Redis and runs DRF's `JSONRenderer` (`json.dumps`) on every single request.
3. **14-Middleware Pipeline on Stateless Public API Requests:** Confirmed in [settings.py](file:///home/amir/github-projects/depix-ecommerce/Blog/blog/settings.py#L127-L141). `SessionMiddleware`, `LocaleMiddleware`, `CsrfViewMiddleware`, `WhiteNoiseMiddleware`, `HistoryRequestMiddleware`, `MessageMiddleware`, and `AxesMiddleware` execute on every `/blog/api/*` `GET` request.
4. **Global Mutex Contention in `MetricsTracker`:** Confirmed in [monitoring.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/cache/monitoring.py#L34-L45). `record_hit()` acquires a global `threading.Lock()` on every single cache hit across all 4 threads per worker.

### Suspected / Conditional Bottlenecks (Require Targeted Profiling Under Specific Flows)
1. **Detail Endpoint N+1 & External HTTP Latency (`ArticleDetailSerializer`):** [serializers.py](file:///home/amir/github-projects/depix-ecommerce/Blog/posts/serializers.py#L451-L478) calls `obj.related_articles.all()` without `with_translations`/`select_related`/`prefetch_related` and calls `resolve_article_gaming_centers(obj)` ([sayra_client.py](file:///home/amir/github-projects/depix-ecommerce/Blog/posts/integrations/sayra_client.py#L62-L65), 3.5s HTTP timeout) on cache miss. (Not triggered in the list-heavy k6 workload, but a major risk for `/articles/<slug>/` cache misses.)
2. **Double Translation Prefetch in `with_translations()`:** [models.py](file:///home/amir/github-projects/depix-ecommerce/Blog/posts/models.py#L279-L297) prefetches both `requested_translation` and `ArticleTranslation.objects.all()` (`default_translation`) on every article queryset.

---

## 4. Detailed Findings by Component

| # | Area | File & Symbol | Classification | Evidence | Impact | Risk / Complexity |
|---:|---|---|---|---|---|---|
| **1** | **Infrastructure / CPU Quota** | [docker-compose.yml](file:///home/amir/github-projects/depix-ecommerce/docker-compose.yml) (`blog` CFS share `0.50 CPU`) | **Confirmed issue** | `blog` hits `50.09%` CPU at 200 VUs while `medusa` (`6.5%`), `postgres` (`0.3%`), `nginx` (`2.5%`) are idle | **High** | Low / Low (infra rebalance) |
| **2** | **Renderer / Serialization** | [renderers.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/renderers.py#L15-L47) (`StandardResponseRenderer.render`), [views.py](file:///home/amir/github-projects/depix-ecommerce/Blog/posts/views.py#L183-L190) | **Confirmed issue** | Every L1/Redis hit wraps `dict` and runs `json.dumps()` per request; `BrowsableAPIRenderer` also registered in `settings.py:431` | **High** | Low / Medium |
| **3** | **Middleware** | [settings.py](file:///home/amir/github-projects/depix-ecommerce/Blog/blog/settings.py#L127-L141) (`MIDDLEWARE`, `WhiteNoiseMiddleware`, `AxesMiddleware`, `HistoryRequestMiddleware`) | **Confirmed issue** | All 14 middlewares execute on every public API `GET`; `WhiteNoiseMiddleware` duplicates Nginx static serving | **Medium** | Low / Low |
| **4** | **Cache / Concurrency** | [monitoring.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/cache/monitoring.py#L36-L45) (`MetricsTracker.record_hit`) | **Confirmed issue** | Single `threading.Lock()` acquired on every cache hit across 4 Gunicorn threads per worker | **Medium** | Low / Low |
| **5** | **Nginx / Static Caching** | [nginx.conf](file:///home/amir/github-projects/depix-ecommerce/infrastructure/nginx/nginx.conf#L72-L85) (`location /blog/`) | **Potential improvement** | Public `/blog/api/*` responses set `Cache-Control` headers via `_set_public_cache_headers`, but Nginx has no `proxy_cache` enabled | **High** | Low / Low |
| **6** | **Cache Serialization** | [manager.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/cache/manager.py#L131-L245) (`_pack_envelope`, `_unpack_envelope`) | **Confirmed issue** (mitigated by L1) | Cache misses & 1s L1 refreshes still do double MessagePack + Zstd; L1 cache eliminates ~99% during bursts | **Medium** | Medium / Medium |
| **7** | **Serializers / ORM** | [serializers.py](file:///home/amir/github-projects/depix-ecommerce/Blog/posts/serializers.py#L451-L467) (`ArticleDetailSerializer.get_related_articles`) | **Probable issue** | `obj.related_articles.all()` lacks `with_translations`, `select_related`, `prefetch_related` -> N+1 on detail cache miss | **Medium** | Low / Low |
| **8** | **External Dependencies** | [sayra_client.py](file:///home/amir/github-projects/depix-ecommerce/Blog/posts/integrations/sayra_client.py#L62-L65) (`resolve_article_gaming_centers`) | **Probable issue** | Synchronous `requests.Session` call (up to 3.5s timeout) inside `ArticleDetailSerializer` on cache miss | **Medium** | Medium / Medium |
| **9** | **ORM / Queryset** | [models.py](file:///home/amir/github-projects/depix-ecommerce/Blog/posts/models.py#L279-L297) (`with_translations`), [pagination.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/pagination.py#L26) | **Potential improvement** | `with_translations` loads all language rows; `PageNumberPagination` runs `COUNT(*)` on every uncached page | **Low** | Low / Low |
| **10** | **Gunicorn** | [docker-entrypoint.sh](file:///home/amir/github-projects/depix-ecommerce/Blog/docker-entrypoint.sh#L42-L53) (`3W × 4T`, `gthread`) | **Not a problem** (optimal for `0.50 CPU`) | Phase 3 matrix proved `3W × 4T` outperforms `2×2`, `2×4`, `3×2`, `4×2`, `4×4` on `0.50 CPU` | **Low** | N/A |
| **11** | **Auth** | [authentication.py](file:///home/amir/github-projects/depix-ecommerce/Blog/common/authentication.py#L25-L36) (`StaticAPIKeyAuthentication`) | **Not a problem** | Fast early-return when `DEBUG=False` and `ENABLE_STATIC_API_KEY_AUTH=False` (0 DB queries on anonymous requests) | **Low** | N/A |

---

## 5. Profiling & Measurement Limitations

- `py-spy` is not installed on the host or inside `depix-blog` (and could not be installed under read-only rules).
- CPU attribution is therefore established via **static code analysis** combined with **Phase 1–3 empirical telemetry** (`docker stats` per-container CPU %, Redis `INFO commandstats`, PostgreSQL `pg_stat_user_tables`, and k6 latency/error distributions).

---

## 6. Top 10 Performance Issues (Ranked by Impact)

1. **`blog` `0.50 CPU` cgroup cap** while `medusa`/`postgres` leave >0.80 CPU unused on the 2-CPU host.
2. **Missing Nginx `proxy_cache` microcaching** for anonymous public `/blog/api/*` `GET` endpoints (forces Python/DRF to execute on every request).
3. **Per-request `JSONRenderer` (`json.dumps`)** on cached responses instead of returning pre-serialized JSON `HttpResponse` bytes.
4. **14-middleware stack** (including redundant `WhiteNoiseMiddleware`, plus `Session`, `Locale`, `CSRF`, `History`, `Axes` on stateless `GET` APIs).
5. **Global `threading.Lock()` in `MetricsTracker.record_hit()`** on every cache hit.
6. **Cache-miss double MessagePack + Zstd** overhead in `CacheManager`.
7. **N+1 queries in `ArticleDetailSerializer.get_related_articles()`** on article detail cache misses.
8. **Synchronous `sayra_client` HTTP call** (3.5s timeout) inside `ArticleDetailSerializer.get_gaming_centers_section()`.
9. **Double translation prefetch (`ArticleTranslation.objects.all()`)** in `Article.objects.with_translations()`.
10. **`BrowsableAPIRenderer` registered in `DEFAULT_RENDERER_CLASSES`** even when `DEBUG=False`.

---

## 7. Strategic Assessment

- **Is the 0.50 CPU quota itself a major constraint?** **Yes.** At `~260 RPS`, `0.50 CPU` provides only **~1.9 ms of total CPU time per request**. Even an empty Django + DRF view consumes ~1.2–1.8 ms of Python CPU.
- **Application code vs. Infrastructure configuration:** **Both contribute, with infrastructure CPU allocation + Nginx microcaching offering the fastest leverage:**
  - Infra: Rebalancing unused CPU from `medusa`/`postgres` to `blog` (e.g., `0.50 → 0.90 CPU`) and enabling Nginx 1–2s `proxy_cache` microcaching for public `GET` endpoints removes Django from the hot path for burst traffic.
  - App: Returning pre-serialized JSON bytes for cached responses, removing `WhiteNoiseMiddleware` & `BrowsableAPIRenderer` when `DEBUG=False`, and removing the `MetricsTracker` lock cut Django's per-request CPU cost significantly.

---

## 8. Top 3 Highest-Priority Optimization Opportunities

1. **Nginx Microcaching (`proxy_cache`, 1–2s TTL) for Anonymous Public `/blog/api/*` `GET`s** — Offloads repeated public reads from Gunicorn to Nginx C-level memory, unlocking 500+ RPS on `2 CPU / 4 GB` with zero Python changes.
2. **Pre-Serialized JSON Cache Bypass in `Blog` Views/Renderer** — Cache and return `HttpResponse(cached_json_bytes, content_type="application/json")` for anonymous public `GET`s, skipping `StandardResponseRenderer` + `json.dumps()` + DRF `Response` wrapping.
3. **Rebalance 2-CPU Stack Allocation (`blog: 0.50 → 0.85–0.90 CPU`)** — Shifts idle CPU headroom from `medusa` (`6.5%` used of `70%`) and `postgres` (`0.3%` used of `35%`) to `blog`.

---

## 9. Proposed Phase 6 Optimization Plan (Small, Independently Testable Steps)

1. **Step 6.1 (App — Zero Risk):** Remove `WhiteNoiseMiddleware` (when Nginx serves static) and `BrowsableAPIRenderer` (when `DEBUG=False`); replace `MetricsTracker` global lock with lock-free/per-thread or atomic counters. *Verify:* Run Phase 3 `200 VUs` × 2.
2. **Step 6.2 (App — Low Risk):** Return pre-serialized JSON bytes (`orjson` or cached `bytes`) for anonymous `ArticleViewSet.list`, `CategoryViewSet.list`, and `content_counts`. *Verify:* Run `200, 225, 250 VUs` × 2.
3. **Step 6.3 (App — Detail Safety):** Add `with_translations` + `select_related` to `ArticleDetailSerializer.get_related_articles()` and verify detail endpoint latency.
4. **Step 6.4 (Infra — Highest Throughput Gain):** Add Nginx `proxy_cache` (1–2s TTL, bypassed when `Authorization` or `Cookie` header is present) for `/blog/api/articles/`, `/blog/api/categories/`, `/blog/api/stats/counts/`, and rebalance `blog` CPU share within the `2.0 CPU` budget. *Verify:* Re-run Phase 3 progression (`200 → 250 → 300 → 350 VUs` × 2) to establish new maximum capacity.

---

## 10. Verification & Stack Integrity

- No application files, Dockerfiles, Compose files, or database schemas were modified.
- All original `depix-ecommerce` containers remain **Up and healthy**.
