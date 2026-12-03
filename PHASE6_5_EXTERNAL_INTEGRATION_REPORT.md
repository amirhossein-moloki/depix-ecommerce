# Phase 6.5 — External Sayra Integration Report

**Date:** 2026-12-03  
**Modified File:** [Blog/posts/integrations/sayra_client.py](file:///home/amir/github-projects/depix-ecommerce/Blog/posts/integrations/sayra_client.py)  
**Backup:** `stress-test-results/phase6/backups/sayra_client.py.bak`

---

## 1. Inspection & Findings

- `resolve_article_gaming_centers()` in `sayra_client.py` short-circuits immediately when `gaming_center_mode == "none"`.
- For `"manual"` or `"auto_ranking"` modes, `_fetch_with_cache_and_fallback()` already uses a shared `requests.Session()` (`get_http_session()`), Redis fresh cache (`120s` TTL), Redis stale fallback (`86400s` TTL), and `DistributedLock` stampede protection.
- **Gap Found:** When the external Sayra API is unreachable or times out (`2.0s` connect / `3.5s` total timeout), consecutive cache-miss requests still blocked for up to `3.5s` each because there was no short circuit-breaker/cooldown after failure.

---

## 2. Change Implemented

- Added a **15-second circuit breaker** (`sayra:circuit_open` key in Django cache, bypassed when `IS_TESTING=True`) inside `_fetch_with_cache_and_fallback()`:
  - On HTTP/connection/timeout failure, sets `sayra:circuit_open` for `15s`.
  - While `sayra:circuit_open` is active, subsequent cache-miss calls immediately serve `stale_cache` (if present) or `unavailable` with the exact same response schema instead of blocking for `3.5s`.

---

## 3. Verification

- `python manage.py test posts.tests.unit`: **66/66 passed** (`18.292s`) on rebuilt `depix-ecommerce-blog:latest`.
