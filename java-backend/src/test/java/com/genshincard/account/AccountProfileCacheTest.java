package com.genshincard.account;

import org.junit.jupiter.api.Test;
import org.mockito.Answers;
import org.mockito.invocation.InvocationOnMock;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.script.RedisScript;
import tools.jackson.databind.json.JsonMapper;

import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;

class AccountProfileCacheTest {
    private static final JsonMapper JSON = JsonMapper.builder().build();
    private static final Map<String, Object> PROFILE = Map.ofEntries(
            Map.entry("id", "account-one"), Map.entry("name", "traveler"), Map.entry("nickname", "旅行者"),
            Map.entry("avatar", ""), Map.entry("level", 1), Map.entry("exp", 0), Map.entry("createdAt", 1),
            Map.entry("currentLevelExp", 0), Map.entry("nextLevelExp", 100), Map.entry("pveStars", Map.of()),
            Map.entry("settings", Map.of()), Map.entry("stats", Map.of()));
    private final AtomicLong now = new AtomicLong(1_000_000);
    private final RedisDouble store = new RedisDouble();
    private final AccountProfileCache cache = new AccountProfileCache(store.redis, JSON, true,
            Duration.ofMinutes(5), now::get);

    @Test
    void missingProfileLoadsOnceAndSubsequentRequestHitsPublicView() {
        assertThat(cache.get("account-one", () -> PROFILE)).isSameAs(PROFILE);
        assertThat(cache.get("account-one", () -> { throw new AssertionError("unexpected DB read"); }))
                .isEqualTo(PROFILE);
        assertThat(store.reads).isEqualTo(2);
        assertThat(store.fills).isEqualTo(1);
        assertThat(store.calls.getFirst().keys()).containsExactly(
                "gc:account-profile:v1:{account-one}:generation", "gc:account-profile:v1:{account-one}:data");
        Call fill = store.calls.get(1);
        assertThat(fill.args().get(0)).isEqualTo(store.generation);
        assertThat(fill.args().subList(2, 4)).containsExactly("300000", "360000");
        assertThat(store.payload).doesNotContain("password", "token");
    }

    @Test
    void disabledCacheNeverContactsRedisIncludingInvalidation() {
        var disabled = new AccountProfileCache(store.redis, JSON, false, Duration.ofMinutes(5), now::get);
        assertThat(disabled.get("account-one", () -> PROFILE)).isSameAs(PROFILE);
        disabled.evict("account-one");
        verifyNoInteractions(store.redis);
    }

    @Test
    void invalidJsonReloadsAndRepairsTheEntry() {
        store.generation = "existing";
        store.payload = "{broken-json";
        assertThat(cache.get("account-one", () -> PROFILE)).isSameAs(PROFILE);
        assertThat(store.fills).isEqualTo(1);
        assertThat(cache.get("account-one", () -> { throw new AssertionError("unexpected DB read"); }))
                .isEqualTo(PROFILE);
    }

    @Test
    void wrongAccountIncompleteAndUnexpectedSensitiveFieldsAreNeverReturnedFromCache() {
        Map<String, Object> wrongAccount = new LinkedHashMap<>(PROFILE);
        wrongAccount.put("id", "another-account");
        Map<String, Object> sensitive = new LinkedHashMap<>(PROFILE);
        sensitive.put("passwordHash", "must-not-expose");
        for (String invalid : List.of(JSON.writeValueAsString(wrongAccount), JSON.writeValueAsString(sensitive),
                "{\"id\":\"account-one\"}", "null", "[]")) {
            store.generation = "existing";
            store.payload = invalid;
            assertThat(cache.get("account-one", () -> PROFILE)).isSameAs(PROFILE);
        }
    }

    @Test
    void unexpectedFieldsFromLoaderAreNotStored() {
        Map<String, Object> unsafe = new LinkedHashMap<>(PROFILE);
        unsafe.put("passwordHash", "test-secret");
        assertThat(cache.get("account-one", () -> unsafe)).isSameAs(unsafe);
        assertThat(store.fills).isZero();
        assertThat(store.payload).isEmpty();
    }

    @Test
    void redisReadFailureFallsBackAndShortCircuitsForTenSecondsThenRecovers() {
        store.failRead = true;
        assertThat(cache.get("account-one", () -> PROFILE)).isSameAs(PROFILE);
        assertThat(store.reads).isEqualTo(1);
        cache.evict("account-one");
        now.addAndGet(9_999);
        assertThat(cache.get("account-one", () -> PROFILE)).isSameAs(PROFILE);
        assertThat(store.reads).isEqualTo(1);
        assertThat(store.evictions).isZero();
        now.incrementAndGet();
        store.failRead = false;
        assertThat(cache.get("account-one", () -> PROFILE)).isSameAs(PROFILE);
        assertThat(store.reads).isEqualTo(2);
        assertThat(store.fills).isEqualTo(1);
    }

    @Test
    void redisWriteAndInvalidationFailuresDoNotFailDatabaseResult() {
        store.failWrite = true;
        assertThat(cache.get("account-one", () -> PROFILE)).isSameAs(PROFILE);
        now.addAndGet(10_000);
        cache.evict("account-one");
        assertThat(store.evictions).isEqualTo(1);
        assertThat(store.payload).isEmpty();
    }

    @Test
    void loaderExceptionsPropagateWithoutRetryOrCacheWrite() {
        var loads = new AtomicLong();
        var failure = new ApiException(401, "expired session");
        assertThatThrownBy(() -> cache.get("account-one", () -> {
            loads.incrementAndGet();
            throw failure;
        })).isSameAs(failure);
        assertThat(loads).hasValue(1);
        assertThat(store.fills).isZero();
    }

    @Test
    void invalidationRotatesGenerationAndRejectsAnOlderInFlightRead() {
        assertThat(cache.get("account-one", () -> {
            String beforeWrite = store.generation;
            cache.evict("account-one");
            assertThat(store.generation).isNotEqualTo(beforeWrite);
            return PROFILE;
        })).isSameAs(PROFILE);
        assertThat(store.rejectedFills).isEqualTo(1);
        assertThat(store.payload).isEmpty();
        Map<String, Object> updated = new LinkedHashMap<>(PROFILE);
        updated.put("nickname", "更新资料");
        assertThat(cache.get("account-one", () -> updated)).isSameAs(updated);
        assertThat(cache.get("account-one", () -> { throw new AssertionError("unexpected DB read"); }))
                .isEqualTo(updated);
    }

    @Test
    void invalidationDeletesAnExistingEntryAndRetainsVersionForLongerThanData() {
        cache.get("account-one", () -> PROFILE);
        String previous = store.generation;
        cache.evict("account-one");
        assertThat(store.generation).isNotEqualTo(previous);
        assertThat(store.payload).isEmpty();
        assertThat(store.calls.getLast().args().getLast()).isEqualTo("360000");
    }

    @Test
    void subMillisecondZeroAndNegativeTtlsAreRejected() {
        for (Duration ttl : List.of(Duration.ZERO, Duration.ofMillis(-1), Duration.ofNanos(1))) {
            assertThatIllegalArgumentException().isThrownBy(() ->
                    new AccountProfileCache(store.redis, JSON, true, ttl, now::get));
        }
    }

    private record Call(List<String> keys, List<Object> args) {}

    /** Models generation behavior; the opt-in integration suite runs the actual Lua against Redis. */
    private static class RedisDouble {
        final StringRedisTemplate redis = mock(StringRedisTemplate.class, this::answer);
        final List<Call> calls = new ArrayList<>();
        String generation;
        String payload = "";
        boolean failRead;
        boolean failWrite;
        int reads;
        int fills;
        int evictions;
        int rejectedFills;

        @SuppressWarnings("unchecked")
        private Object answer(InvocationOnMock invocation) throws Throwable {
            if (!invocation.getMethod().getName().equals("execute")
                    || !(invocation.getRawArguments()[0] instanceof RedisScript<?> script))
                return Answers.RETURNS_DEFAULTS.answer(invocation);
            Object[] raw = invocation.getRawArguments();
            List<String> keys = (List<String>) raw[1];
            List<Object> args = Arrays.asList((Object[]) raw[2]);
            calls.add(new Call(keys, args));
            if (script.getResultType() == List.class) {
                reads++;
                if (failRead) throw new RedisConnectionFailureException("test offline");
                if (generation == null) {
                    generation = args.getFirst().toString();
                    payload = "";
                }
                return List.of(generation, payload);
            }
            if (args.size() == 4) {
                fills++;
                if (failWrite) throw new RedisConnectionFailureException("test offline");
                if (!args.getFirst().equals(generation)) {
                    rejectedFills++;
                    return 0L;
                }
                payload = args.get(1).toString();
                return 1L;
            }
            evictions++;
            if (failWrite) throw new RedisConnectionFailureException("test offline");
            generation = args.getFirst().toString();
            payload = "";
            return 1L;
        }
    }
}
