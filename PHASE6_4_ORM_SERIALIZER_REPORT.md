# Phase 6.4 — Article Detail, ORM and Serializer Optimization Report

**Date:** 2026-12-03  
**Modified File:** [Blog/posts/serializers.py](file:///home/amir/github-projects/depix-ecommerce/Blog/posts/serializers.py)  
**Backup:** `stress-test-results/phase6/backups/serializers.py.bak`

---

## 1. Changes & Evaluations

1. **`ArticleDetailSerializer.get_related_articles()` (`Blog/posts/serializers.py:450-476`):**
   - Replaced `obj.related_articles.all()` with `Article.objects.with_translations(lang).filter(id__in=obj.related_articles.values("id")).select_related("author__avatar", "category", "cover_image").prefetch_related("author__avatar__variants", "cover_image__variants", "tags")`.
   - Eliminates per-related-article N+1 queries for translations, author avatars, categories, cover images, and tags, while preserving `ArticleManager` `likes_count`/`comments_count` annotations and visibility filtering.
2. **`Article.objects.with_translations()` (`Blog/posts/models.py:279-297`):**
   - Inspected and intentionally preserved as-is to guarantee missing-translation fallback (`requested_translation` → `fa` → `en` → `first()`).
3. **`CustomPageNumberPagination` (`Blog/common/pagination.py`):**
   - Inspected and intentionally preserved `PageNumberPagination` to maintain exact `pagination` metadata (`totalPage`, `totalCount`, `pageNo`, `pageSize`) and ordering guarantees; list endpoints are already cached by `CacheManager`.

---

## 2. Test & Benchmark Verification

- `python manage.py test posts.tests.unit`: **66/66 passed** (`18.534s`).
- Benchmark (`0.50 CPU / 768 MB`):
  - `150 VUs`: `282.58 / 222.06 RPS`, `843.25 / 1,551.89 ms` P95, `0.023% / 0.014%` err — **STABLE**
  - `175 VUs`: `275.38 / 265.62 RPS`, `1,555.02 / 1,656.77 ms` P95, `0.035% / 0.023%` err — **STABLE**
  - `200 VUs`: `283.96 / 216.68 RPS`, `1,452.49 / 1,696.75 ms` P95, `0.023% / 0.060%` err — **STABLE**
