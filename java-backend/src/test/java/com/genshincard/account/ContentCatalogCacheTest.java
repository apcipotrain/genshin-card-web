package com.genshincard.account;

import org.junit.jupiter.api.Test;
import org.springframework.core.io.ClassPathResource;
import org.springframework.data.redis.RedisConnectionFailureException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ValueOperations;
import tools.jackson.databind.json.JsonMapper;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

class ContentCatalogCacheTest {
    private final JsonMapper json = JsonMapper.builder().build();

    @Test
    @SuppressWarnings("unchecked")
    void versionedCacheReturnsRepeatedReadsWithoutLoadingAgain() throws Exception {
        ContentCatalog catalog = catalog();
        StringRedisTemplate redis = mock(StringRedisTemplate.class);
        ValueOperations<String, String> values = mock(ValueOperations.class);
        Map<String, String> stored = new ConcurrentHashMap<>();
        when(redis.opsForValue()).thenReturn(values);
        when(values.get(anyString())).thenAnswer(call -> stored.get(call.getArgument(0)));
        doAnswer(call -> { stored.put(call.getArgument(0), call.getArgument(1)); return null; })
                .when(values).set(anyString(), anyString(), any(Duration.class));
        ContentCatalogCache cache = new ContentCatalogCache(redis, json, true, Duration.ofHours(1));
        assertThat(cache.get(catalog.version(), () -> catalog)).isEqualTo(catalog);
        assertThat(cache.get(catalog.version(), () -> { throw new AssertionError("SQL should not load twice"); })).isEqualTo(catalog);
        String key = "gc:content-catalog:v1:" + catalog.version();
        verify(values, times(2)).get(key);
        verify(values).set(key, json.writeValueAsString(catalog), Duration.ofHours(1));
    }

    @Test
    @SuppressWarnings("unchecked")
    void corruptOrMismatchedCachedContentFallsBackToThePublishedDatabaseSnapshot() throws Exception {
        ContentCatalog catalog = catalog();
        for (String invalid : List.of("{broken-json", json.writeValueAsString(new ContentCatalog(2, "f".repeat(64), catalog.heroes(), catalog.chapters())),
                json.writeValueAsString(new ContentCatalog(2, catalog.version(), List.of(), catalog.chapters())))) {
            StringRedisTemplate redis = mock(StringRedisTemplate.class);
            ValueOperations<String, String> values = mock(ValueOperations.class);
            when(redis.opsForValue()).thenReturn(values);
            when(values.get(anyString())).thenReturn(invalid);
            ContentCatalogCache cache = new ContentCatalogCache(redis, json, true, Duration.ofHours(1));
            assertThat(cache.get(catalog.version(), () -> catalog)).isEqualTo(catalog);
            verify(values).set("gc:content-catalog:v1:" + catalog.version(), json.writeValueAsString(catalog), Duration.ofHours(1));
        }
    }

    @Test
    void connectionFailureUsesSqlAndSkipsFurtherRedisAttemptsDuringTheRetryWindow() throws Exception {
        ContentCatalog catalog = catalog();
        StringRedisTemplate redis = mock(StringRedisTemplate.class);
        when(redis.opsForValue()).thenThrow(new RedisConnectionFailureException("offline-test"));
        ContentCatalogCache cache = new ContentCatalogCache(redis, json, true, Duration.ofHours(1));
        AtomicInteger loads = new AtomicInteger();
        for (int attempt = 0; attempt < 2; attempt++) {
            assertThat(cache.get(catalog.version(), () -> { loads.incrementAndGet(); return catalog; })).isEqualTo(catalog);
        }
        assertThat(loads).hasValue(2);
        verify(redis, times(1)).opsForValue();
    }

    @Test
    void disabledCacheNeverContactsRedisAndSqlErrorsKeepTheirSemantics() throws Exception {
        ContentCatalog catalog = catalog();
        StringRedisTemplate redis = mock(StringRedisTemplate.class);
        ContentCatalogCache cache = new ContentCatalogCache(redis, json, false, Duration.ofHours(1));
        assertThat(cache.get(catalog.version(), () -> catalog)).isEqualTo(catalog);
        ApiException missing = new ApiException(404, "unknown content");
        assertThatThrownBy(() -> cache.get("f".repeat(64), () -> { throw missing; })).isSameAs(missing);
        verifyNoInteractions(redis);
    }

    private ContentCatalog catalog() throws Exception {
        ContentCatalog.Seed seed = json.readValue(new ClassPathResource("catalog.json").getContentAsString(StandardCharsets.UTF_8), ContentCatalog.Seed.class);
        return new ContentCatalog(3, ContentCatalog.fingerprint(json, seed), seed.heroes(), seed.chapters(), seed.rules());
    }
}
