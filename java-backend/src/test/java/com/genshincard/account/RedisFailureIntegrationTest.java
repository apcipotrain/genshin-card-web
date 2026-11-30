package com.genshincard.account;

import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.json.JsonMapper;

import java.io.IOException;
import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mockingDetails;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;

/** Exercises an actual refused Redis connection; it never requires Docker or a Redis process. */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "app.content-import-file=../content/bootstrap/catalog.json",
        "spring.datasource.url=jdbc:h2:mem:account-redis-failure-tests;DB_CLOSE_DELAY=-1",
        "app.game-service-key=redis-failure-test-secret",
        "app.profile-cache.enabled=true",
        "app.legacy-accounts=",
        "spring.data.redis.host=127.0.0.1",
        "spring.data.redis.username=",
        "spring.data.redis.password=",
        "spring.data.redis.connect-timeout=100ms",
        "spring.data.redis.timeout=100ms"
})
class RedisFailureIntegrationTest {
    @LocalServerPort int port;
    @Autowired JsonMapper json;
    @Autowired JdbcTemplate jdbc;
    @MockitoSpyBean AccountRepository repository;
    @MockitoSpyBean StringRedisTemplate redis;
    private final HttpClient client = HttpClient.newHttpClient();

    @DynamicPropertySource
    static void unusedRedisPort(DynamicPropertyRegistry properties) throws IOException {
        // Ask the OS for a free port, then release it so connecting to it is refused.
        try (ServerSocket socket = new ServerSocket(0)) {
            int unusedPort = socket.getLocalPort();
            properties.add("spring.data.redis.port", () -> unusedPort);
        }
    }

    @Test
    void unavailableRedisFallsBackToSqlAndShortCircuitsFurtherCacheAttempts() throws Exception {
        Map<String, Object> registration = call("POST", "/api/auth/signup",
                Map.of("name", "redis-down", "password", "test-password"), null);
        String token = (String) registration.get("token");
        String id = (String) nested(registration, "account").get("id");
        clearInvocations(redis, repository);

        assertThat(nested(call("GET", "/api/account", null, token), "account")).containsEntry("id", id);
        assertThat(mockingDetails(redis).getInvocations()).anyMatch(invocation -> invocation.getMethod().getName().equals("execute"));
        verify(repository, times(1)).findById(id, false);
        clearInvocations(redis, repository);

        call("PATCH", "/api/account/profile", Map.of("nickname", "离线缓存更新"), token);
        call("PUT", "/api/account/settings", Map.of("bgmEnabled", false), token);
        Map<String, Object> updated = nested(call("GET", "/api/account", null, token), "account");
        assertThat(updated).containsEntry("nickname", "离线缓存更新");
        assertThat(nested(updated, "settings")).containsEntry("bgmEnabled", false);
        assertThat(nested(call("GET", "/api/account", null, token), "account")).isEqualTo(updated);
        assertThat(jdbc.queryForObject("SELECT nickname FROM accounts WHERE id=?", String.class, id)).isEqualTo("离线缓存更新");
        verify(repository, times(2)).findById(id, false);
        verifyNoInteractions(redis);
    }

    private Map<String, Object> call(String method, String path, Object body, String token) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path)).timeout(Duration.ofSeconds(10));
        if (token != null) builder.header("Authorization", "Bearer " + token);
        if (body != null) builder.header("Content-Type", "application/json");
        builder.method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        HttpResponse<String> response = client.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as("%s %s response: %s", method, path, response.body()).isEqualTo(200);
        return json.readValue(response.body(), new TypeReference<Map<String, Object>>() {});
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> nested(Map<String, Object> source, String field) {
        return (Map<String, Object>) source.get(field);
    }
}
