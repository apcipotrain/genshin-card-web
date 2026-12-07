package com.genshincard.account;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.json.JsonMapper;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.Executors;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.reset;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;

/** Isolated H2 regression tests: no application database or Redis instance is used. */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "app.content-import-file=../content/bootstrap/catalog.json",
        "spring.datasource.url=jdbc:h2:mem:pve-settlement-tests;DB_CLOSE_DELAY=-1;LOCK_TIMEOUT=10000",
        "app.game-service-key=pve-test-service-secret",
        "app.profile-cache.enabled=false",
        "app.content-cache.enabled=false",
        "app.legacy-accounts="
})
class PveSettlementApiTest {
    private static final String KEY = "pve-test-service-secret";
    @LocalServerPort int port;
    @Autowired JsonMapper json;
    @Autowired JdbcTemplate jdbc;
    @Autowired ContentCatalogService catalog;
    @Autowired AccountService service;
    @Autowired TransactionTemplate transactions;
    @MockitoSpyBean AccountRepository repository;
    @MockitoSpyBean AccountProfileCache cache;
    private final HttpClient client = HttpClient.newHttpClient();
    private String id;
    private String token;
    private String version;

    record Response(int status, Map<String, Object> body) {}

    @BeforeEach
    @SuppressWarnings("unchecked")
    void resetAccount() throws Exception {
        reset(repository, cache);
        jdbc.update("DELETE FROM account_operations");
        jdbc.update("DELETE FROM account_sessions");
        jdbc.update("DELETE FROM accounts");
        Response registration = call("POST", "/api/auth/signup", Map.of("name", "pve-player", "password", "test-password"), null, null);
        assertThat(registration.status()).isEqualTo(200);
        id = (String) ((Map<String, Object>) registration.body().get("account")).get("id");
        token = (String) registration.body().get("token");
        version = catalog.latest().version();
        clearInvocations(cache);
    }

    private Response call(String method, String path, Object body, String bearer, String key) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path));
        if (bearer != null) request.header("Authorization", "Bearer " + bearer);
        if (key != null) request.header("X-Game-Service-Key", key);
        if (body != null) request.header("Content-Type", "application/json");
        request.method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        HttpResponse<String> result = client.send(request.build(), HttpResponse.BodyHandlers.ofString());
        return new Response(result.statusCode(), json.readValue(result.body(), new TypeReference<Map<String, Object>>() {}));
    }

    private String path() { return "/internal/accounts/" + id + "/pve-result"; }

    private Map<String, Object> reward(String operation, int amount, int stars) {
        return new LinkedHashMap<>(Map.of("operationId", operation, "amount", amount, "levelId", 1, "contentVersion", version, "stars", stars));
    }

    private Response settle(Map<String, Object> reward) throws Exception { return call("POST", path(), reward, null, KEY); }

    @SuppressWarnings("unchecked")
    private Map<String, Object> profile() throws Exception {
        return (Map<String, Object>) call("GET", "/api/account", null, token, null).body().get("account");
    }

    @Test
    void publicStarsAndAuthenticatedBrowserCannotAwardRewards() throws Exception {
        assertThat(call("PUT", "/api/account/pve-stars", Map.of("stars", Map.of("1", 3)), token, null).status()).isEqualTo(403);
        assertThat(call("POST", path(), reward("no-key", 20, 3), token, null).status()).isEqualTo(403);
        assertThat(call("POST", path(), reward("wrong-key", 20, 3), null, "wrong").status()).isEqualTo(403);
        assertThat(profile()).containsEntry("exp", 0).containsEntry("pveStars", Map.of());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM account_operations", Integer.class)).isZero();
    }

    @Test
    void validResultsAtomicallyPersistXpAndMaximumStarsWithoutPvpStatistics() throws Exception {
        Response first = settle(reward("pve:first", 150, 3));
        assertThat(first.status()).isEqualTo(200);
        assertThat(first.body()).containsEntry("oldLevel", 1).containsEntry("newLevel", 2)
                .containsEntry("totalExp", 150).containsEntry("leveledUp", true).containsEntry("pveStars", Map.of("1", 3));
        assertThat(settle(reward("pve:second", 20, 1)).status()).isEqualTo(200);
        assertThat(profile()).containsEntry("exp", 170).containsEntry("pveStars", Map.of("1", 3));
        assertThat(profile().get("stats")).isEqualTo(Map.of("totalGames", 0, "totalWins", 0,
                "monarch", Map.of("games", 0, "wins", 0), "minister", Map.of("games", 0, "wins", 0),
                "rebel", Map.of("games", 0, "wins", 0), "traitor", Map.of("games", 0, "wins", 0)));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM account_operations", Integer.class)).isEqualTo(2);
    }

    @Test
    void duplicateReplaysOriginalResultAndEveryChangedFieldConflicts() throws Exception {
        Map<String, Object> original = reward("pve:retry", 20, 3);
        Response first = settle(original);
        assertThat(settle(original).body()).isEqualTo(first.body());
        for (Map.Entry<String, Object> change : Map.<String, Object>of("amount", 40, "stars", 2, "levelId", 2, "contentVersion", "f".repeat(64)).entrySet()) {
            Map<String, Object> conflicting = new LinkedHashMap<>(original);
            conflicting.put(change.getKey(), change.getValue());
            assertThat(settle(conflicting).status()).as(change.getKey()).isEqualTo(409);
        }
        assertThat(profile()).containsEntry("exp", 20).containsEntry("pveStars", Map.of("1", 3));
        verify(cache, times(1)).evict(id);
    }

    @Test
    void concurrentDuplicateAndDifferentMatchesDoNotLoseXpOrRegressStars() throws Exception {
        try (var pool = Executors.newFixedThreadPool(6)) {
            List<Callable<Response>> requests = new ArrayList<>();
            for (int i = 0; i < 6; i++) requests.add(() -> settle(reward("pve:duplicate", 20, 3)));
            for (var future : pool.invokeAll(requests)) assertThat(future.get().status()).isEqualTo(200);
            requests.clear();
            for (int i = 0; i < 6; i++) {
                String operation = "pve:distinct:" + i;
                requests.add(() -> settle(reward(operation, 20, 1)));
            }
            for (var future : pool.invokeAll(requests)) assertThat(future.get().status()).isEqualTo(200);
        }
        assertThat(profile()).containsEntry("exp", 140).containsEntry("pveStars", Map.of("1", 3));
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM account_operations", Integer.class)).isEqualTo(7);
    }

    @Test
    void rejectsInvalidFieldsUnknownVersionsAndLevelsWithoutPartialWrites() throws Exception {
        for (Map.Entry<String, Object> invalid : Map.<String, Object>of("amount", -1, "stars", 4, "levelId", 0,
                "operationId", "invalid operation", "contentVersion", "bad").entrySet()) {
            Map<String, Object> body = reward("pve:invalid", 20, 3);
            body.put(invalid.getKey(), invalid.getValue());
            assertThat(settle(body).status()).as(invalid.getKey()).isEqualTo(400);
        }
        for (String field : List.of("amount", "stars", "levelId")) {
            Map<String, Object> body = reward("pve:fractional", 20, 3);
            body.put(field, 1.5);
            assertThat(settle(body).status()).as(field).isEqualTo(400);
            body.remove(field);
            assertThat(settle(body).status()).as("missing " + field).isEqualTo(400);
        }
        Map<String, Object> unknown = reward("pve:unknown-version", 20, 3);
        unknown.put("contentVersion", "f".repeat(64));
        assertThat(settle(unknown).status()).isEqualTo(404);
        unknown = reward("pve:unknown-level", 20, 3);
        unknown.put("levelId", 999999);
        assertThat(settle(unknown).status()).isEqualTo(400);
        assertThat(profile()).containsEntry("exp", 0).containsEntry("pveStars", Map.of());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM account_operations", Integer.class)).isZero();
        verify(cache, never()).evict(id);
    }

    @Test
    void historicalPinnedVersionStillSettlesAfterPublishingNewContent() throws Exception {
        ContentCatalog original = catalog.latest();
        ContentCatalog.Chapter before = original.chapters().getFirst();
        List<ContentCatalog.Chapter> chapters = new ArrayList<>(original.chapters());
        chapters.set(0, new ContentCatalog.Chapter(before.id(), before.name() + " updated", before.nameEn(), before.region(),
                before.cssClass(), before.desc(), before.requiredLevel(), before.requiredStars(), before.placeholder(), before.levels()));
        ContentCatalog newer = catalog.publish(new ContentCatalog.Seed(3, original.heroes(), chapters, original.rules()));
        try {
            assertThat(newer.version()).isNotEqualTo(version);
            assertThat(settle(reward("pve:old-snapshot", 20, 3)).status()).isEqualTo(200);
            assertThat(profile()).containsEntry("exp", 20).containsEntry("pveStars", Map.of("1", 3));
        } finally {
            catalog.publish(original.seed());
        }
    }

    @Test
    void lossDoesNotWriteStarsAndExperienceRespectsLevelSixtyCap() throws Exception {
        jdbc.update("UPDATE accounts SET exp=? WHERE id=?", LevelProgress.MAX_EXP - 5, id);
        Response loss = settle(reward("pve:loss", 20, 0));
        assertThat(loss.status()).isEqualTo(200);
        assertThat(loss.body()).containsEntry("newLevel", 60).containsEntry("totalExp", (int) LevelProgress.MAX_EXP).containsEntry("pveStars", Map.of());
        assertThat(profile()).containsEntry("pveStars", Map.of());
    }

    @Test
    void journalFailureRollsBackAccountAndDoesNotInvalidateCache() throws Exception {
        doThrow(new IllegalStateException("simulated journal failure")).when(repository)
                .rememberOperation(eq(id), eq("pve:rollback"), any(), any());
        assertThatThrownBy(() -> service.settlePve(id, 150, "pve:rollback", 1, version, 3))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("journal failure");
        assertThat(profile()).containsEntry("exp", 0).containsEntry("pveStars", Map.of());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM account_operations", Integer.class)).isZero();
        verify(cache, never()).evict(id);
    }

    @Test
    void invalidationWaitsForCommitAndOuterRollbackRemovesBothRewardAndJournal() throws Exception {
        transactions.executeWithoutResult(status -> {
            service.settlePve(id, 20, "pve:outer-rollback", 1, version, 3);
            verify(cache, never()).evict(id);
            status.setRollbackOnly();
        });
        assertThat(profile()).containsEntry("exp", 0).containsEntry("pveStars", Map.of());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM account_operations", Integer.class)).isZero();
        verify(cache, never()).evict(id);
        transactions.executeWithoutResult(status -> {
            service.settlePve(id, 20, "pve:commit", 1, version, 3);
            verify(cache, never()).evict(id);
        });
        verify(cache, times(1)).evict(id);
        assertThat(profile()).containsEntry("exp", 20).containsEntry("pveStars", Map.of("1", 3));
    }
}
