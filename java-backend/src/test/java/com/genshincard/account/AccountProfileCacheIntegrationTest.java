package com.genshincard.account;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.json.JsonMapper;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;

/** Opt in with -Dredis.integration=true; requires a real Redis at the configured connection. */
@EnabledIfSystemProperty(named = "redis.integration", matches = "true")
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "app.content-import-file=../content/bootstrap/catalog.json",
        "spring.datasource.url=jdbc:h2:mem:account-redis-tests;DB_CLOSE_DELAY=-1;LOCK_TIMEOUT=10000",
        "app.game-service-key=redis-test-game-service-secret",
        "app.profile-cache.enabled=true",
        "app.profile-cache.ttl=PT2M",
        "app.legacy-accounts="
})
class AccountProfileCacheIntegrationTest {
    private static final String INTERNAL_KEY = "redis-test-game-service-secret";
    private static final TypeReference<Map<String, Object>> MAP_TYPE = new TypeReference<>() {};

    @LocalServerPort int port;
    @Autowired JsonMapper json;
    @Autowired JdbcTemplate jdbc;
    @Autowired StringRedisTemplate redis;
    @Autowired AccountProfileCache cache;
    @Autowired AccountService service;
    @Autowired TransactionTemplate transactions;
    @Autowired ContentCatalogService contentCatalog;
    @MockitoSpyBean AccountRepository repository;
    private final HttpClient client = HttpClient.newHttpClient();
    private final Set<String> ownedAccountIds = new LinkedHashSet<>();

    record Response(int status, Map<String, Object> body) {}
    record Session(String id, String token) {
        String authorization() { return "Bearer " + token; }
    }

    @BeforeEach
    void requireRealRedis() {
        try (var connection = redis.getConnectionFactory().getConnection()) {
            assertThat(connection.ping()).isEqualTo("PONG");
        }
    }

    @AfterEach
    void removeOnlyThisTestsKeysAndRows() {
        for (String id : ownedAccountIds) {
            redis.delete(List.of(dataKey(id), generationKey(id)));
            jdbc.update("DELETE FROM account_operations WHERE account_id=?", id);
            jdbc.update("DELETE FROM account_sessions WHERE account_id=?", id);
            jdbc.update("DELETE FROM accounts WHERE id=?", id);
        }
    }

    @Test
    void repeatedReadsCachePublicProfileButValidateSessionEveryTime() throws Exception {
        Session session = signup();
        clearInvocations(repository);

        Map<String, Object> first = profile(session);
        Map<String, Object> second = profile(session);

        assertThat(second).isEqualTo(first).doesNotContainKeys("passwordHash", "password", "token");
        verify(repository, times(1)).findById(session.id(), false);
        verify(repository, times(2)).sessionAccount(anyString());
        String cached = redis.opsForValue().get(dataKey(session.id()));
        assertThat(cached).isNotNull();
        assertThat(json.readValue(cached, MAP_TYPE)).isEqualTo(first);
        assertThat(redis.getExpire(dataKey(session.id()), TimeUnit.MILLISECONDS)).isBetween(1L, 120_000L);
    }

    @Test
    void committedProfileSettingsAndStarsInvalidateCachedViews() throws Exception {
        Session session = signup();
        profile(session);

        assertThat(call("PATCH", "/api/account/profile", Map.of("nickname", "缓存更新", "avatar", "hero:raiden"), session.token(), null).status()).isEqualTo(200);
        assertThat(readAfterInvalidation(session)).containsEntry("nickname", "缓存更新").containsEntry("avatar", "hero:raiden");

        assertThat(call("PUT", "/api/account/settings", Map.of("bgmEnabled", false, "bgmVolume", 25), session.token(), null).status()).isEqualTo(200);
        assertThat(nested(readAfterInvalidation(session), "settings")).containsEntry("bgmEnabled", false).containsEntry("bgmVolume", 25);

        assertThat(call("POST", "/internal/accounts/" + session.id() + "/pve-result",
                Map.of("amount", 20, "operationId", "cache:pve", "levelId", 1,
                        "contentVersion", contentCatalog.latest().version(), "stars", 3), null, INTERNAL_KEY).status()).isEqualTo(200);
        Map<String, Object> changed = readAfterInvalidation(session);
        assertThat(changed).containsEntry("exp", 20);
        assertThat(nested(changed, "pveStars")).containsEntry("1", 3);
    }

    @Test
    void committedExperienceAndPvpResultsInvalidateCachedViews() throws Exception {
        Session session = signup();
        profile(session);

        assertThat(call("POST", "/internal/accounts/" + session.id() + "/exp",
                Map.of("amount", 50, "operationId", "cache:exp"), null, INTERNAL_KEY).status()).isEqualTo(200);
        assertThat(readAfterInvalidation(session)).containsEntry("exp", 50);

        assertThat(call("POST", "/internal/accounts/" + session.id() + "/pvp-result",
                Map.of("amount", 100, "operationId", "cache:pvp", "role", "Rebel", "won", true), null, INTERNAL_KEY).status()).isEqualTo(200);
        Map<String, Object> changed = readAfterInvalidation(session);
        assertThat(changed).containsEntry("exp", 150).containsEntry("level", 2);
        assertThat(nested(changed, "stats")).containsEntry("totalGames", 1).containsEntry("totalWins", 1);
        assertThat(nested(nested(changed, "stats"), "rebel")).containsEntry("games", 1).containsEntry("wins", 1);
    }

    @Test
    void invalidationWaitsForOuterTransactionCommit() throws Exception {
        Session session = signup();
        profile(session);
        String original = redis.opsForValue().get(dataKey(session.id()));
        assertThat(original).isNotNull();

        transactions.executeWithoutResult(status -> {
            service.updateProfile(session.authorization(), "提交后可见", null);
            assertThat(jdbc.queryForObject("SELECT nickname FROM accounts WHERE id=?", String.class, session.id())).isEqualTo("提交后可见");
            assertThat(redis.opsForValue().get(dataKey(session.id()))).isEqualTo(original);
        });

        assertThat(readAfterInvalidation(session)).containsEntry("nickname", "提交后可见");
    }

    @Test
    void rolledBackProfileSettingsStarsAndSettlementsKeepOriginalCache() throws Exception {
        Session session = signup();
        Map<String, Object> originalProfile = profile(session);
        String originalCache = redis.opsForValue().get(dataKey(session.id()));
        assertThat(originalCache).isNotNull();
        clearInvocations(repository);

        transactions.executeWithoutResult(status -> {
            service.updateProfile(session.authorization(), "应当回滚", null);
            service.saveSettings(session.authorization(), Map.of("bgmEnabled", false));
            service.settlePve(session.id(), 20, "rollback:pve", 1, contentCatalog.latest().version(), 3);
            service.settle(session.id(), 25, "rollback:exp", null, null);
            service.settle(session.id(), 100, "rollback:pvp", "Minister", true);
            assertThat(redis.opsForValue().get(dataKey(session.id()))).isEqualTo(originalCache);
            status.setRollbackOnly();
        });

        assertThat(redis.opsForValue().get(dataKey(session.id()))).isEqualTo(originalCache);
        assertThat(profile(session)).isEqualTo(originalProfile);
        verify(repository, never()).findById(session.id(), false);
        assertThat(jdbc.queryForObject("SELECT exp FROM accounts WHERE id=?", Long.class, session.id())).isZero();
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM account_operations WHERE account_id=?", Integer.class, session.id())).isZero();
        assertThat(jdbc.queryForObject("SELECT nickname FROM accounts WHERE id=?", String.class, session.id())).isEqualTo(originalProfile.get("nickname"));
        assertThat(jdbc.queryForObject("SELECT settings FROM accounts WHERE id=?", String.class, session.id())).isEqualTo("{}");
        assertThat(jdbc.queryForObject("SELECT pve_stars FROM accounts WHERE id=?", String.class, session.id())).isEqualTo("{}");
    }

    @ParameterizedTest
    @ValueSource(booleans = {false, true})
    void readsInsideWriteTransactionsSeeOwnWritesWithoutCachingUncommittedData(boolean warmCache) throws Exception {
        Session session = signup();
        String originalNickname = jdbc.queryForObject("SELECT nickname FROM accounts WHERE id=?", String.class, session.id());
        if (warmCache) profile(session);
        String originalCache = redis.opsForValue().get(dataKey(session.id()));
        if (warmCache) assertThat(originalCache).isNotNull();
        else assertThat(originalCache).isNull();

        transactions.executeWithoutResult(status -> {
            service.updateProfile(session.authorization(), "事务内可见", null);
            assertThat(nested(service.profile(session.authorization()), "account")).containsEntry("nickname", "事务内可见");
            assertThat(redis.opsForValue().get(dataKey(session.id()))).isEqualTo(originalCache);
            status.setRollbackOnly();
        });

        assertThat(redis.opsForValue().get(dataKey(session.id()))).isEqualTo(originalCache);
        clearInvocations(repository);
        assertThat(profile(session)).containsEntry("nickname", originalNickname);
        verify(repository, times(warmCache ? 0 : 1)).findById(session.id(), false);
    }

    @Test
    void cachedProfilesDoNotAuthorizeLoggedOutOrExpiredSessions() throws Exception {
        Session loggedOut = signup();
        profile(loggedOut);
        assertThat(call("POST", "/api/auth/logout", null, loggedOut.token(), null).status()).isEqualTo(200);
        assertThat(redis.hasKey(dataKey(loggedOut.id()))).isTrue();
        assertThat(call("GET", "/api/account", null, loggedOut.token(), null).status()).isEqualTo(401);

        Session expired = signup();
        profile(expired);
        jdbc.update("UPDATE account_sessions SET expires_at=0 WHERE token_hash=?", AccountService.sha256(expired.token()));
        assertThat(redis.hasKey(dataKey(expired.id()))).isTrue();
        assertThat(call("GET", "/api/account", null, expired.token(), null).status()).isEqualTo(401);
    }

    @Test
    void expiredRedisDataReloadsFromTheDatabase() throws Exception {
        Session session = signup();
        Map<String, Object> original = profile(session);
        assertThat(redis.expire(dataKey(session.id()), Duration.ZERO)).isTrue();
        assertThat(redis.hasKey(dataKey(session.id()))).isFalse();
        clearInvocations(repository);

        assertThat(profile(session)).isEqualTo(original);
        assertThat(profile(session)).isEqualTo(original);
        verify(repository, times(1)).findById(session.id(), false);
        assertThat(redis.getExpire(dataKey(session.id()), TimeUnit.MILLISECONDS)).isBetween(1L, 120_000L);
    }

    @Test
    void invalidationRejectsStaleFillThatStartedBeforeCommit() throws Exception {
        String id = UUID.randomUUID().toString();
        ownedAccountIds.add(id);
        Map<String, Object> oldView = publicView(id, "old");
        Map<String, Object> newView = publicView(id, "new");
        CountDownLatch oldLoadStarted = new CountDownLatch(1);
        CountDownLatch finishOldLoad = new CountDownLatch(1);

        try (var pool = Executors.newSingleThreadExecutor()) {
            var oldRead = pool.submit(() -> cache.get(id, () -> {
                oldLoadStarted.countDown();
                await(finishOldLoad);
                return oldView;
            }));
            try {
                assertThat(oldLoadStarted.await(5, TimeUnit.SECONDS)).isTrue();
                cache.evict(id);
                assertThat(cache.get(id, () -> newView)).isEqualTo(newView);
            } finally {
                finishOldLoad.countDown();
            }
            assertThat(oldRead.get(5, TimeUnit.SECONDS)).isEqualTo(oldView);
        }

        assertThat(cache.get(id, () -> { throw new AssertionError("The new cached view must survive the older fill"); })).isEqualTo(newView);
        assertThat(json.readValue(redis.opsForValue().get(dataKey(id)), MAP_TYPE)).isEqualTo(newView);
    }

    private Map<String, Object> readAfterInvalidation(Session session) throws Exception {
        assertThat(redis.hasKey(dataKey(session.id()))).isFalse();
        clearInvocations(repository);
        Map<String, Object> changed = profile(session);
        assertThat(profile(session)).isEqualTo(changed);
        verify(repository, times(1)).findById(session.id(), false);
        return changed;
    }

    private Session signup() throws Exception {
        String name = "rc" + UUID.randomUUID().toString().replace("-", "").substring(0, 10);
        Response response = call("POST", "/api/auth/signup", Map.of("name", name, "password", "test-password"), null, null);
        assertThat(response.status()).isEqualTo(200);
        String id = (String) nested(response.body(), "account").get("id");
        ownedAccountIds.add(id);
        return new Session(id, (String) response.body().get("token"));
    }

    private Map<String, Object> profile(Session session) throws Exception {
        Response response = call("GET", "/api/account", null, session.token(), null);
        assertThat(response.status()).isEqualTo(200);
        return nested(response.body(), "account");
    }

    private Response call(String method, String path, Object body, String token, String key) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path)).timeout(Duration.ofSeconds(10));
        if (token != null) builder.header("Authorization", "Bearer " + token);
        if (key != null) builder.header("X-Game-Service-Key", key);
        if (body != null) builder.header("Content-Type", "application/json");
        builder.method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        HttpResponse<String> response = client.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        return new Response(response.statusCode(), json.readValue(response.body(), MAP_TYPE));
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> nested(Map<String, Object> source, String field) {
        return (Map<String, Object>) source.get(field);
    }

    private static String dataKey(String id) { return "gc:account-profile:v1:{" + id + "}:data"; }
    private static String generationKey(String id) { return "gc:account-profile:v1:{" + id + "}:generation"; }

    private static Map<String, Object> publicView(String id, String nickname) {
        return Map.ofEntries(Map.entry("id", id), Map.entry("name", "concurrent"), Map.entry("nickname", nickname),
                Map.entry("avatar", ""), Map.entry("level", 1), Map.entry("exp", 0), Map.entry("createdAt", 1),
                Map.entry("currentLevelExp", 0), Map.entry("nextLevelExp", 100), Map.entry("pveStars", Map.of()),
                Map.entry("settings", Map.of()), Map.entry("stats", Map.of()));
    }

    private static void await(CountDownLatch latch) {
        try {
            if (!latch.await(5, TimeUnit.SECONDS)) throw new AssertionError("Timed out waiting for the concurrent cache load");
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new AssertionError(e);
        }
    }
}
