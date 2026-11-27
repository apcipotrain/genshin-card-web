package com.genshincard.account;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.DefaultRedisScript;
import org.springframework.stereotype.Component;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.json.JsonMapper;

import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.LongSupplier;
import java.util.function.Supplier;

/** Optional cache of public account views. Authentication and durable state stay in the database. */
@Component
class AccountProfileCache {
    private static final Logger log = LoggerFactory.getLogger(AccountProfileCache.class);
    private static final TypeReference<Map<String, Object>> PROFILE_TYPE = new TypeReference<>() {};
    private static final Set<String> PUBLIC_FIELDS = Set.of("id", "name", "nickname", "avatar", "level", "exp",
            "createdAt", "currentLevelExp", "nextLevelExp", "pveStars", "settings", "stats");
    private static final long RETRY_DELAY_MS = 10_000;
    private static final long WARNING_INTERVAL_MS = 30_000;

    // Both keys have the same hash tag, so each Lua script also works on Redis Cluster.
    @SuppressWarnings("rawtypes")
    private static final DefaultRedisScript<List> READ = new DefaultRedisScript<>("""
            local generation = redis.call('GET', KEYS[1])
            if not generation then
              generation = ARGV[1]
              redis.call('SET', KEYS[1], generation, 'PX', ARGV[2])
              redis.call('DEL', KEYS[2])
            end
            return {generation, redis.call('GET', KEYS[2]) or ''}
            """, List.class);
    private static final DefaultRedisScript<Long> FILL = new DefaultRedisScript<>("""
            if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
            redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
            redis.call('PEXPIRE', KEYS[1], ARGV[4])
            return 1
            """, Long.class);
    private static final DefaultRedisScript<Long> EVICT = new DefaultRedisScript<>("""
            redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
            redis.call('DEL', KEYS[2])
            return 1
            """, Long.class);

    private final StringRedisTemplate redis;
    private final JsonMapper json;
    private final boolean enabled;
    private final long ttlMillis;
    private final long generationTtlMillis;
    private final LongSupplier clock;
    private final AtomicLong retryAt = new AtomicLong();
    private final AtomicLong warnAt = new AtomicLong();

    @Autowired
    AccountProfileCache(StringRedisTemplate redis, JsonMapper json,
                        @Value("${app.profile-cache.enabled:true}") boolean enabled,
                        @Value("${app.profile-cache.ttl:PT5M}") Duration ttl) {
        this(redis, json, enabled, ttl, System::currentTimeMillis);
    }

    AccountProfileCache(StringRedisTemplate redis, JsonMapper json, boolean enabled, Duration ttl,
                        LongSupplier clock) {
        if (ttl.isNegative() || ttl.isZero() || ttl.toMillis() < 1)
            throw new IllegalArgumentException("ACCOUNT_CACHE_TTL must be at least one millisecond");
        this.redis = redis;
        this.json = json;
        this.enabled = enabled;
        this.ttlMillis = ttl.toMillis();
        this.generationTtlMillis = ttl.plusMinutes(1).toMillis();
        this.clock = clock;
    }

    Map<String, Object> get(String accountId, Supplier<Map<String, Object>> loader) {
        if (!canUseRedis()) return loader.get();
        String generation = null;
        String payload = null;
        try {
            List<?> result = redis.execute(READ, keys(accountId), UUID.randomUUID().toString(),
                    Long.toString(generationTtlMillis));
            if (result != null && result.size() == 2 && result.get(0) instanceof String value) {
                generation = value;
                if (result.get(1) instanceof String valueJson) payload = valueJson;
            }
        } catch (RuntimeException failure) {
            unavailable(failure);
        }
        if (payload != null && !payload.isEmpty()) {
            try {
                Map<String, Object> profile = json.readValue(payload, PROFILE_TYPE);
                if (isPublicProfile(accountId, profile)) return profile;
                warn("Redis profile entry has an unexpected schema; reloading database");
            } catch (RuntimeException failure) {
                warn("Redis profile entry is invalid JSON; reloading database");
            }
        }

        // Do not catch loader exceptions: authentication/database failures must keep their semantics.
        Map<String, Object> profile = loader.get();
        if (generation != null && canUseRedis() && isPublicProfile(accountId, profile)) {
            try {
                // An invalidation changes the generation atomically, rejecting an older in-flight read.
                redis.execute(FILL, keys(accountId), generation, json.writeValueAsString(profile),
                        Long.toString(ttlMillis), Long.toString(generationTtlMillis));
            } catch (RuntimeException failure) {
                unavailable(failure);
            }
        }
        return profile;
    }

    /** Called after a committed database update. Redis failures never undo the durable write. */
    void evict(String accountId) {
        if (!canUseRedis()) return;
        try {
            redis.execute(EVICT, keys(accountId), UUID.randomUUID().toString(),
                    Long.toString(generationTtlMillis));
        } catch (RuntimeException failure) {
            unavailable(failure);
        }
    }

    private List<String> keys(String accountId) {
        String prefix = "gc:account-profile:v1:{" + accountId + "}:";
        return List.of(prefix + "generation", prefix + "data");
    }

    private boolean isPublicProfile(String accountId, Map<String, Object> profile) {
        return profile != null && accountId.equals(profile.get("id"))
                && PUBLIC_FIELDS.equals(profile.keySet());
    }

    private boolean canUseRedis() {
        return enabled && clock.getAsLong() >= retryAt.get();
    }

    private void unavailable(RuntimeException failure) {
        retryAt.set(clock.getAsLong() + RETRY_DELAY_MS);
        warn("Redis profile cache unavailable; using database for 10 seconds ("
                + failure.getClass().getSimpleName() + ")");
    }

    private void warn(String message) {
        long now = clock.getAsLong();
        long next = warnAt.get();
        if (now >= next && warnAt.compareAndSet(next, now + WARNING_INTERVAL_MS)) log.warn(message);
    }
}
