package com.genshincard.account;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.stereotype.Component;
import tools.jackson.databind.json.JsonMapper;

import java.time.Duration;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Supplier;

/** Immutable snapshots use versioned keys; the current-version pointer always comes from SQL. */
@Component
class ContentCatalogCache {
    private static final Logger log = LoggerFactory.getLogger(ContentCatalogCache.class);
    private final StringRedisTemplate redis;
    private final JsonMapper json;
    private final boolean enabled;
    private final Duration ttl;
    private final AtomicLong retryAt = new AtomicLong();
    private final AtomicLong warnAt = new AtomicLong();

    ContentCatalogCache(StringRedisTemplate redis, JsonMapper json,
                        @Value("${app.content-cache.enabled:true}") boolean enabled,
                        @Value("${app.content-cache.ttl:PT1H}") Duration ttl) {
        if (ttl.isNegative() || ttl.isZero() || ttl.toMillis() < 1)
            throw new IllegalArgumentException("CONTENT_CACHE_TTL must be at least one millisecond");
        this.redis = redis;
        this.json = json;
        this.enabled = enabled;
        this.ttl = ttl;
    }

    ContentCatalog get(String version, Supplier<ContentCatalog> loader) {
        String key = "gc:content-catalog:v1:" + version;
        if (available()) {
            try {
                String payload = redis.opsForValue().get(key);
                if (payload != null) {
                    try {
                        ContentCatalog catalog = json.readValue(payload, ContentCatalog.class);
                        if (valid(catalog, version)) return catalog;
                        warning("Redis content snapshot has an invalid fingerprint; reloading database");
                    } catch (RuntimeException invalidJson) {
                        warning("Redis content snapshot is invalid JSON; reloading database");
                    }
                }
            } catch (RuntimeException unavailable) {
                failure();
            }
        }
        // SQL errors and unknown versions must remain visible instead of using bundled seed data.
        ContentCatalog catalog = loader.get();
        if (!valid(catalog, version)) throw new IllegalStateException("数据库角色技能快照损坏");
        if (available()) {
            try {
                redis.opsForValue().set(key, json.writeValueAsString(catalog), ttl);
            } catch (RuntimeException unavailable) {
                failure();
            }
        }
        return catalog;
    }

    private boolean valid(ContentCatalog catalog, String version) {
        return catalog != null && (catalog.schemaVersion() >= 1 && catalog.schemaVersion() <= 3) && version.equals(catalog.version())
                && catalog.heroes() != null && !catalog.heroes().isEmpty()
                && (catalog.schemaVersion() == 1 ? catalog.chapters() == null || catalog.chapters().isEmpty()
                    : catalog.chapters() != null && !catalog.chapters().isEmpty())
                && (catalog.schemaVersion() < 3 || catalog.rules() != null)
                && version.equals(ContentCatalog.fingerprint(json, catalog.seed()));
    }

    private boolean available() {
        return enabled && System.currentTimeMillis() >= retryAt.get();
    }

    private void failure() {
        retryAt.set(System.currentTimeMillis() + 10_000);
        warning("Redis content cache unavailable; using database for 10 seconds");
    }

    private void warning(String message) {
        long now = System.currentTimeMillis();
        long next = warnAt.get();
        if (now >= next && warnAt.compareAndSet(next, now + 30_000)) log.warn(message);
    }
}
