package com.genshincard.account;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.core.io.ClassPathResource;
import org.springframework.dao.DataIntegrityViolationException;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ValueOperations;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.json.JsonMapper;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties = {
        "app.content-import-file=../content/bootstrap/catalog.json",
        "spring.datasource.url=jdbc:h2:mem:content-api-tests;DB_CLOSE_DELAY=-1;LOCK_TIMEOUT=10000",
        "app.game-service-key=content-test-game-service-secret",
        "app.profile-cache.enabled=false",
        "app.content-cache.enabled=true",
        "app.legacy-accounts="
})
class ContentCatalogApiTest {
    private static final String KEY = "content-test-game-service-secret";
    private static final TypeReference<Map<String, Object>> MAP = new TypeReference<>() {};
    @LocalServerPort int port;
    @Autowired JsonMapper json;
    @Autowired JdbcTemplate jdbc;
    @Autowired ContentCatalogService service;
    @Autowired TransactionTemplate transactions;
    @MockitoBean StringRedisTemplate redis;
    private final HttpClient client = HttpClient.newHttpClient();
    private ContentCatalog.Seed baseline;
    private Map<String, Object> original;

    record Response(int status, Map<String, Object> body) {}

    @BeforeEach
    @SuppressWarnings("unchecked")
    void resetHead() throws Exception {
        Map<String, String> cachedVersions = new ConcurrentHashMap<>();
        ValueOperations<String, String> values = mock(ValueOperations.class);
        when(redis.opsForValue()).thenReturn(values);
        when(values.get(anyString())).thenAnswer(call -> cachedVersions.get(call.getArgument(0)));
        doAnswer(call -> {
            cachedVersions.put(call.getArgument(0), call.getArgument(1));
            return null;
        }).when(values).set(anyString(), anyString(), any(Duration.class));
        baseline = json.readValue(new ClassPathResource("catalog.json").getContentAsString(StandardCharsets.UTF_8), ContentCatalog.Seed.class);
        jdbc.update("UPDATE content_head SET current_version=NULL WHERE id=1");
        for (String table : List.of("pve_level_turn_order", "pve_level_banned_heroes", "pve_level_enemy_heroes",
                "pve_levels", "pve_chapters", "hero_skills", "skills", "heroes", "content_rule_programs", "content_versions")) {
            jdbc.update("DELETE FROM " + table);
        }
        service.publish(baseline);
        original = getLatest();
    }

    @Test
    void allHeroesSkillsAndBindingsAreStoredAndReturnedFromSql() throws Exception {
        String version = (String) original.get("version");
        assertThat(original.get("schemaVersion")).isEqualTo(3);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM content_rule_programs WHERE catalog_version=?", Integer.class, version)).isEqualTo(1);
        assertThat(version).matches("[a-f0-9]{64}");
        assertThat(heroes(original)).hasSize(52);
        assertThat(heroes(original).stream().mapToInt(hero -> skills(hero).size()).sum()).isEqualTo(118);
        assertThat(heroes(original).getFirst()).containsEntry("isGod", true).containsEntry("maxHp", 5);
        assertThat(heroes(original).stream().flatMap(hero -> skills(hero).stream()).map(skill -> skill.get("id")).distinct().count()).isEqualTo(118);
        for (Map<String, Object> hero : heroes(original)) {
            for (Map<String, Object> skill : skills(hero)) {
                assertThat(skill).containsKeys("id", "name", "desc", "type", "handlerKey", "parameters");
            }
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM heroes WHERE catalog_version=?", Integer.class, version)).isEqualTo(52);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM skills WHERE catalog_version=?", Integer.class, version)).isEqualTo(118);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM hero_skills WHERE catalog_version=?", Integer.class, version)).isEqualTo(118);
        assertThat(chapters(original)).hasSize(9);
        assertThat(chapters(original).stream().mapToInt(chapter -> levels(chapter).size()).sum()).isEqualTo(35);
        assertThat(chapters(original).stream().filter(chapter -> Boolean.TRUE.equals(chapter.get("placeholder"))).count()).isEqualTo(6);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM pve_chapters WHERE catalog_version=?", Integer.class, version)).isEqualTo(9);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM pve_levels WHERE catalog_version=?", Integer.class, version)).isEqualTo(35);
        for (var relation : Map.of("pve_level_enemy_heroes", "enemyHeroes", "pve_level_banned_heroes", "bannedHeroes",
                "pve_level_turn_order", "turnOrder").entrySet()) {
            int expected = chapters(original).stream().flatMap(chapter -> levels(chapter).stream())
                    .mapToInt(level -> ((List<?>) level.get(relation.getValue())).size()).sum();
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM " + relation.getKey() + " WHERE catalog_version=?", Integer.class, version))
                    .as(relation.getKey()).isEqualTo(expected);
        }
        assertThat(call("GET", "/api/content/catalog/" + version, null, null).body()).isEqualTo(original);
        assertThat(call("GET", "/api/content/catalog/unknown", null, null).status()).isEqualTo(404);
        assertThat(call("GET", "/api/content/catalog/" + "f".repeat(64), null, null).status()).isEqualTo(404);
    }

    @Test
    void publishingRequiresServiceCredentialAndKeepsOldVersionsImmutable() throws Exception {
        Map<String, Object> draft = changedDraft();
        parameters(magic(draft)).put("correctHeal", 2);
        parameters(magic(draft)).put("wrongHpLoss", 3);
        assertThat(call("POST", "/internal/content/catalog", draft, null).status()).isEqualTo(403);
        assertThat(call("POST", "/internal/content/catalog", draft, "wrong-key").status()).isEqualTo(403);
        assertThat(getLatest()).isEqualTo(original);

        Response response = call("POST", "/internal/content/catalog", draft, KEY);
        assertThat(response.status()).as(response.body().toString()).isEqualTo(200);
        Map<String, Object> changed = response.body();
        assertThat(changed.get("version")).isNotEqualTo(original.get("version"));
        assertThat(getLatest()).isEqualTo(changed);
        assertThat(parameters(magic(changed))).containsEntry("correctHeal", 2).containsEntry("wrongHpLoss", 3);
        assertThat(call("GET", "/api/content/catalog/" + original.get("version"), null, null).body()).isEqualTo(original);
        assertThat(jdbc.queryForObject("SELECT description FROM skills WHERE catalog_version=? AND skill_id=?", String.class,
                changed.get("version"), skills(heroes(changed).getFirst()).getFirst().get("id")))
                .isEqualTo(skills(heroes(changed).getFirst()).getFirst().get("desc"));
    }

    @Test
    void sameContentIsIdempotentAndRepublishingOldContentReactivatesIt() throws Exception {
        Map<String, Object> draft = changedDraft();
        Response first = call("POST", "/internal/content/catalog", draft, KEY);
        assertThat(first.status()).isEqualTo(200);
        int count = jdbc.queryForObject("SELECT COUNT(*) FROM content_versions", Integer.class);
        Response again = call("POST", "/internal/content/catalog", draft, KEY);
        assertThat(again.status()).isEqualTo(200);
        assertThat(again.body()).isEqualTo(first.body());
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM content_versions", Integer.class)).isEqualTo(count);
        Response rollback = call("POST", "/internal/content/catalog", seedBody(original), KEY);
        assertThat(rollback.status()).isEqualTo(200);
        assertThat(getLatest()).isEqualTo(original);
        assertThat(call("GET", "/api/content/catalog/" + first.body().get("version"), null, null).body()).isEqualTo(first.body());
    }

    @Test
    void publishedChapterAndLevelEditsAreVersionedWithTheirHeroRoster() throws Exception {
        Map<String, Object> draft = seedBody(original);
        Map<String, Object> firstChapter = chapters(draft).getFirst();
        firstChapter.put("desc", "数据库中的章节说明");
        firstChapter.put("requiredLevel", 2);
        chapters(draft).get(1).put("requiredStars", 12);
        Map<String, Object> level = levels(firstChapter).getFirst();
        level.put("name", "数据库关卡：双人协作");
        level.put("allyCount", 2);
        level.put("enemyCount", 2);
        level.put("enemyHeroes", List.of("lyney", "kaeya"));
        level.put("bannedHeroes", List.of("lyney", "kaeya"));
        level.put("turnOrder", List.of("lyney", "main", "ally1", "kaeya"));
        level.put("description", "选将、人数和座次来自同一份数据库快照");
        Response published = call("POST", "/internal/content/catalog", draft, KEY);
        assertThat(published.status()).as(published.body().toString()).isEqualTo(200);
        assertThat(published.body().get("version")).isNotEqualTo(original.get("version"));
        assertThat(getLatest()).isEqualTo(published.body());
        assertThat(chapters(published.body()).getFirst()).containsEntry("requiredLevel", 2).containsEntry("desc", "数据库中的章节说明");
        assertThat(levels(chapters(published.body()).getFirst()).getFirst())
                .containsEntry("name", "数据库关卡：双人协作").containsEntry("allyCount", 2).containsEntry("enemyCount", 2)
                .containsEntry("enemyHeroes", List.of("lyney", "kaeya"))
                .containsEntry("turnOrder", List.of("lyney", "main", "ally1", "kaeya"));
        assertThat(call("GET", "/api/content/catalog/" + original.get("version"), null, null).body()).isEqualTo(original);
        String version = (String) published.body().get("version");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM pve_levels WHERE catalog_version=?", Integer.class, version)).isEqualTo(35);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM pve_level_enemy_heroes WHERE catalog_version=? AND level_id=?", Integer.class, version, 1)).isEqualTo(2);
    }

    @Test
    void newLevelCanBePublishedButPublishedProgressIdsCannotBeDeletedOrMoved() throws Exception {
        Map<String, Object> draft = seedBody(original);
        Map<String, Object> added = copy(levels(chapters(draft).getFirst()).getFirst());
        added.put("id", 36);
        added.put("name", "数据库追加关卡");
        levels(chapters(draft).getFirst()).add(added);
        Response published = call("POST", "/internal/content/catalog", draft, KEY);
        assertThat(published.status()).as(published.body().toString()).isEqualTo(200);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM pve_levels WHERE catalog_version=?", Integer.class, published.body().get("version"))).isEqualTo(36);

        assertThat(call("POST", "/internal/content/catalog", seedBody(original), KEY).status()).isEqualTo(400);
        Map<String, Object> moved = seedBody(published.body());
        Map<String, Object> movedLevel = levels(chapters(moved).getFirst()).removeLast();
        levels(chapters(moved).get(1)).add(movedLevel);
        assertThat(call("POST", "/internal/content/catalog", moved, KEY).status()).isEqualTo(400);
        assertThat(getLatest()).isEqualTo(published.body());
    }

    @Test
    void publicationRejectsBrokenLevelReferencesSeatingAndUnlockRequirements() throws Exception {
        List<Consumer<Map<String, Object>>> invalidChanges = new ArrayList<>();
        invalidChanges.add(draft -> levelOne(draft).put("id", 0));
        invalidChanges.add(draft -> levelOne(draft).put("id", 1_000_000));
        invalidChanges.add(draft -> {
            for (int id = 36; id <= 1001; id++) {
                Map<String, Object> extra = copy(levelOne(draft));
                extra.put("id", id);
                levels(chapters(draft).get(id % 2)).add(extra);
            }
        });
        invalidChanges.add(draft -> levelOne(draft).put("id", 2));
        invalidChanges.add(draft -> levelOne(draft).put("enemyHeroes", List.of("missing_hero")));
        invalidChanges.add(draft -> levelOne(draft).put("bannedHeroes", List.of("missing_hero")));
        invalidChanges.add(draft -> levelOne(draft).put("enemyCount", 2));
        invalidChanges.add(draft -> levelOne(draft).put("enemyCount", 0));
        invalidChanges.add(draft -> levelOne(draft).put("allyCount", 0));
        invalidChanges.add(draft -> levelOne(draft).put("allyCount", 8));
        invalidChanges.add(draft -> {
            levelOne(draft).put("enemyCount", 2);
            levelOne(draft).put("enemyHeroes", List.of("kaeya", "kaeya"));
        });
        invalidChanges.add(draft -> levelOne(draft).put("turnOrder", List.of("ally1", "ally2", "kaeya")));
        invalidChanges.add(draft -> levelOne(draft).put("turnOrder", List.of("main", "main", "ally2", "kaeya")));
        invalidChanges.add(draft -> levelOne(draft).put("turnOrder", List.of("main", "ally1", "ally7", "kaeya")));
        invalidChanges.add(draft -> levelOne(draft).put("turnOrder", List.of("main", "ally1", "ally2", "lyney")));
        invalidChanges.add(draft -> levelOne(draft).put("bannedHeroes", heroes(draft).stream().map(hero -> (String) hero.get("id")).toList()));
        invalidChanges.add(draft -> chapters(draft).getFirst().put("placeholder", true));
        invalidChanges.add(draft -> chapters(draft).getFirst().put("requiredLevel", 0));
        invalidChanges.add(draft -> chapters(draft).getFirst().put("requiredStars", -1));
        invalidChanges.add(draft -> chapters(draft).getFirst().put("id", "liyue"));
        invalidChanges.add(draft -> levels(chapters(draft).getFirst()).removeFirst());
        invalidChanges.add(draft -> {
            Map<String, Object> moved = levels(chapters(draft).getFirst()).removeFirst();
            levels(chapters(draft).get(1)).add(moved);
        });
        invalidChanges.add(draft -> draft.put("schemaVersion", 1));
        invalidChanges.add(draft -> draft.remove("chapters"));
        for (int index = 0; index < invalidChanges.size(); index++) {
            Map<String, Object> draft = seedBody(original);
            invalidChanges.get(index).accept(draft);
            Response rejected = call("POST", "/internal/content/catalog", draft, KEY);
            assertThat(rejected.status()).as("invalid level publication %s: %s", index, rejected.body()).isEqualTo(400);
            assertThat(getLatest()).isEqualTo(original);
        }
    }

    @Test
    void publicationRejectsChangesWithoutMatchingGameHandlersAndInvalidParameters() throws Exception {
        List<Consumer<Map<String, Object>>> invalidChanges = new ArrayList<>();
        invalidChanges.add(draft -> heroes(draft).getFirst().put("id", "unimplemented_hero"));
        invalidChanges.add(draft -> heroes(draft).getFirst().put("name", "改名会破坏规则绑定"));
        invalidChanges.add(draft -> heroes(draft).getFirst().put("enName", "UnknownHero"));
        invalidChanges.add(draft -> heroes(draft).getFirst().put("isGod", false));
        invalidChanges.add(draft -> skills(heroes(draft).getFirst()).getFirst().put("id", "unimplemented_skill"));
        invalidChanges.add(draft -> skills(heroes(draft).getFirst()).getFirst().put("name", "任意新技能名"));
        invalidChanges.add(draft -> skills(heroes(draft).getFirst()).getFirst().put("handlerKey", "unknown_handler"));
        invalidChanges.add(draft -> skills(heroes(draft).getFirst()).getFirst().put("type", "passive"));
        invalidChanges.add(draft -> heroes(draft).removeLast());
        invalidChanges.add(draft -> Collections.swap(heroes(draft), 0, 1));
        invalidChanges.add(draft -> Collections.swap(skills(heroes(draft).getFirst()), 0, 1));
        invalidChanges.add(draft -> parameters(magic(draft)).put("arbitraryScript", 1));
        invalidChanges.add(draft -> parameters(magic(draft)).put("correctHeal", -1));
        invalidChanges.add(draft -> parameters(magic(draft)).put("correctHeal", 11));
        invalidChanges.add(draft -> parameters(magic(draft)).put("correctHeal", 1.5));
        invalidChanges.add(draft -> parameters(magic(draft)).remove("wrongHpLoss"));
        invalidChanges.add(draft -> heroes(draft).getFirst().put("maxHp", 0));
        invalidChanges.add(draft -> heroes(draft).getFirst().put("maxHp", 21));
        invalidChanges.add(draft -> heroes(draft).getFirst().put("element", null));
        invalidChanges.add(draft -> heroes(draft).getFirst().put("region", "不存在的地区"));
        for (int index = 0; index < invalidChanges.size(); index++) {
            Map<String, Object> draft = seedBody(original);
            invalidChanges.get(index).accept(draft);
            Response rejected = call("POST", "/internal/content/catalog", draft, KEY);
            assertThat(rejected.status()).as("invalid draft %s: %s", index, rejected.body()).isEqualTo(400);
        }
        assertThat(getLatest()).isEqualTo(original);
    }

    @Test
    void rollingBackPublicationRestoresHeadAndEveryVersionedTable() throws Exception {
        ContentCatalog.Seed draft = json.readValue(json.writeValueAsString(changedDraft()), ContentCatalog.Seed.class);
        String rejectedVersion = transactions.execute(status -> {
            ContentCatalog catalog = service.publish(draft);
            assertThat(jdbc.queryForObject("SELECT current_version FROM content_head WHERE id=1", String.class)).isEqualTo(catalog.version());
            status.setRollbackOnly();
            return catalog.version();
        });
        for (String table : List.of("heroes", "skills", "hero_skills", "pve_chapters", "pve_levels",
                "pve_level_enemy_heroes", "pve_level_banned_heroes", "pve_level_turn_order")) {
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM " + table + " WHERE catalog_version=?", Integer.class, rejectedVersion)).isZero();
        }
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM content_versions WHERE version=?", Integer.class, rejectedVersion)).isZero();
        assertThat(getLatest()).isEqualTo(original);
        assertThat(call("GET", "/api/content/catalog/" + rejectedVersion, null, null).status()).isEqualTo(404);
    }

    @Test
    void initializationDoesNotOverwriteAnExistingPublishedHead() throws Exception {
        Map<String, Object> draft = changedDraft();
        Response changed = call("POST", "/internal/content/catalog", draft, KEY);
        assertThat(changed.status()).isEqualTo(200);
        service.initialize();
        assertThat(getLatest()).isEqualTo(changed.body());
    }

    @Test
    @SuppressWarnings("unchecked")
    void publicationRejectsMissingPublicFunctionsAndMalformedRuleMethods() throws Exception {
        for (int mode = 0; mode < 3; mode++) {
            Map<String, Object> draft = seedBody(original);
            Map<String, Object> program = (Map<String, Object>) ((Map<String, Object>) draft.get("rules")).get("program");
            List<Map<String, Object>> body = (List<Map<String, Object>>) program.get("body");
            if (mode == 0) body.removeIf(node -> "FunctionDeclaration".equals(node.get("type"))
                    && "getHandLimit".equals(((Map<?, ?>) node.get("id")).get("name")));
            if (mode == 1) {
                Map<String, Object> ruleClass = body.stream().filter(node -> "ClassDeclaration".equals(node.get("type"))).findFirst().orElseThrow();
                List<Map<String, Object>> members = (List<Map<String, Object>>) ((Map<String, Object>) ruleClass.get("body")).get("body");
                members.stream().filter(node -> "MethodDefinition".equals(node.get("type"))).findFirst().orElseThrow().put("value", null);
            }
            if (mode == 2) program.put("aliasPrefixes", List.of(""));
            assertThat(call("POST", "/internal/content/catalog", draft, KEY).status()).isEqualTo(400);
            assertThat(getLatest().get("version")).isEqualTo(original.get("version"));
        }
    }

    @Test
    void publicationRejectsUndeclaredChapterRegionsBeforeActivatingTheVersion() throws Exception {
        Map<String, Object> draft = seedBody(original);
        chapters(draft).getFirst().put("region", "undeclared-contract-region");
        Response response = call("POST", "/internal/content/catalog", draft, KEY);
        assertThat(response.status()).as(response.body().toString()).isEqualTo(400);
        assertThat(getLatest()).isEqualTo(original);
    }

    @Test
    @SuppressWarnings("unchecked")
    void publicationMatchesClientIdentifierBoundaryCases() throws Exception {
        Map<String, Object> examples = json.readValue(new ClassPathResource("content-contract-cases.json")
                .getContentAsString(StandardCharsets.UTF_8), MAP);
        for (String field : List.of("id", "handlerKey", "aliases")) {
            for (Map<String, Object> example : (List<Map<String, Object>>) examples.get("identifiers")) {
                Map<String, Object> draft = seedBody(original);
                Object value = "aliases".equals(field) ? List.of(example.get("value")) : example.get("value");
                skills(heroes(draft).getFirst()).getFirst().put(field, value);
                List<Map<String, Object>> bindings = (List<Map<String, Object>>) ruleProgram(draft).get("bindings");
                ((List<Map<String, Object>>) bindings.getFirst().get("skills")).getFirst().put(field, value);
                Object previousVersion = getLatest().get("version");
                Response response = call("POST", "/internal/content/catalog", draft, KEY);
                boolean accepted = Boolean.TRUE.equals(example.get("accepted"));
                assertThat(response.status()).as("%s: %s: %s", field, example.get("label"), response.body())
                        .isEqualTo(accepted ? 200 : 400);
                assertThat(getLatest().get("version")).isEqualTo(accepted ? response.body().get("version") : previousVersion);
            }
        }
    }

    @Test
    @SuppressWarnings("unchecked")
    void publicationMatchesClientAstNodeContract() throws Exception {
        Map<String, Object> examples = json.readValue(new ClassPathResource("content-contract-cases.json")
                .getContentAsString(StandardCharsets.UTF_8), MAP);
        for (Map<String, Object> example : (List<Map<String, Object>>) examples.get("ruleNodes")) {
            Map<String, Object> draft = seedBody(original);
            ((List<Map<String, Object>>) ruleProgram(draft).get("body")).add(copy((Map<String, Object>) example.get("node")));
            Object previousVersion = getLatest().get("version");
            Response response = call("POST", "/internal/content/catalog", draft, KEY);
            boolean accepted = Boolean.TRUE.equals(example.get("accepted"));
            assertThat(response.status()).as("%s: %s", example.get("label"), response.body()).isEqualTo(accepted ? 200 : 400);
            assertThat(getLatest().get("version")).isEqualTo(accepted ? response.body().get("version") : previousVersion);
        }
    }

    @Test
    void concurrentPublicationsStoreCompleteVersionsAndDeduplicateTheSameDraft() throws Exception {
        Map<String, Object> firstDraft = changedDraft();
        Map<String, Object> secondDraft = changedDraft();
        List<Map<String, Object>> drafts = List.of(firstDraft, firstDraft, secondDraft, secondDraft);
        int versionsBefore = jdbc.queryForObject("SELECT COUNT(*) FROM content_versions", Integer.class);
        CountDownLatch begin = new CountDownLatch(1);
        List<Response> responses = new ArrayList<>();
        try (var pool = Executors.newFixedThreadPool(drafts.size())) {
            List<Future<Response>> requests = new ArrayList<>();
            for (var draft : drafts) {
                requests.add(pool.submit(() -> {
                    if (!begin.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("publication start timed out");
                    return call("POST", "/internal/content/catalog", draft, KEY);
                }));
            }
            begin.countDown();
            for (var request : requests) responses.add(request.get(15, TimeUnit.SECONDS));
        }

        for (Response response : responses) assertThat(response.status()).as(response.body().toString()).isEqualTo(200);
        assertThat(responses.get(0).body()).isEqualTo(responses.get(1).body());
        assertThat(responses.get(2).body()).isEqualTo(responses.get(3).body());
        String firstVersion = (String) responses.get(0).body().get("version");
        String secondVersion = (String) responses.get(2).body().get("version");
        assertThat(firstVersion).isNotEqualTo(secondVersion);
        assertThat(getLatest().get("version")).isIn(firstVersion, secondVersion);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM content_versions", Integer.class)).isEqualTo(versionsBefore + 2);
        for (Response response : List.of(responses.get(0), responses.get(2))) {
            String version = (String) response.body().get("version");
            assertThat(call("GET", "/api/content/catalog/" + version, null, null).body()).isEqualTo(response.body());
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM heroes WHERE catalog_version=?", Integer.class, version)).isEqualTo(52);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM skills WHERE catalog_version=?", Integer.class, version)).isEqualTo(118);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM hero_skills WHERE catalog_version=?", Integer.class, version)).isEqualTo(118);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM pve_chapters WHERE catalog_version=?", Integer.class, version)).isEqualTo(9);
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM pve_levels WHERE catalog_version=?", Integer.class, version)).isEqualTo(35);
        }
    }

    @Test
    void databaseRejectsBindingsToMissingHeroesOrSkills() {
        String version = (String) original.get("version");
        String heroId = (String) heroes(original).getFirst().get("id");
        String skillId = (String) skills(heroes(original).getFirst()).getFirst().get("id");
        assertThatThrownBy(() -> jdbc.update(
                "INSERT INTO hero_skills(catalog_version,hero_id,skill_id,sort_order) VALUES(?,?,?,?)",
                version, "missing_hero", skillId, 99)).isInstanceOf(DataIntegrityViolationException.class);
        assertThatThrownBy(() -> jdbc.update(
                "INSERT INTO hero_skills(catalog_version,hero_id,skill_id,sort_order) VALUES(?,?,?,?)",
                version, heroId, "missing_skill", 99)).isInstanceOf(DataIntegrityViolationException.class);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM hero_skills WHERE catalog_version=?", Integer.class, version)).isEqualTo(118);
    }

    private Map<String, Object> getLatest() throws Exception {
        Response response = call("GET", "/api/content/catalog", null, null);
        assertThat(response.status()).as(response.body().toString()).isEqualTo(200);
        return response.body();
    }

    private Map<String, Object> changedDraft() {
        Map<String, Object> draft = seedBody(original);
        String unique = UUID.randomUUID().toString();
        heroes(draft).getFirst().put("title", "版本测试 " + unique);
        heroes(draft).getFirst().put("maxHp", 6);
        skills(heroes(draft).getFirst()).getFirst().put("desc", "版本发布描述 " + unique);
        return draft;
    }

    private Map<String, Object> seedBody(Map<String, Object> catalog) {
        Map<String, Object> copy = json.readValue(json.writeValueAsString(catalog), MAP);
        copy.remove("version");
        return copy;
    }

    private Map<String, Object> copy(Map<String, Object> value) {
        return json.readValue(json.writeValueAsString(value), MAP);
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> ruleProgram(Map<String, Object> catalog) {
        return (Map<String, Object>) ((Map<String, Object>) catalog.get("rules")).get("program");
    }

    private Response call(String method, String path, Object body, String key) throws Exception {
        HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path)).timeout(Duration.ofSeconds(10));
        if (key != null) builder.header("X-Game-Service-Key", key);
        if (body != null) builder.header("Content-Type", "application/json");
        builder.method(method, body == null ? HttpRequest.BodyPublishers.noBody() : HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body)));
        HttpResponse<String> response = client.send(builder.build(), HttpResponse.BodyHandlers.ofString());
        return new Response(response.statusCode(), json.readValue(response.body(), MAP));
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> heroes(Map<String, Object> catalog) {
        return (List<Map<String, Object>>) catalog.get("heroes");
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> skills(Map<String, Object> hero) {
        return (List<Map<String, Object>>) hero.get("skills");
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> chapters(Map<String, Object> catalog) {
        return (List<Map<String, Object>>) catalog.get("chapters");
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> levels(Map<String, Object> chapter) {
        return (List<Map<String, Object>>) chapter.get("levels");
    }

    private static Map<String, Object> levelOne(Map<String, Object> catalog) {
        return levels(chapters(catalog).getFirst()).getFirst();
    }

    private static Map<String, Object> magic(Map<String, Object> catalog) {
        Map<String, Object> lyney = heroes(catalog).stream().filter(hero -> hero.get("id").equals("lyney")).findFirst().orElseThrow();
        return skills(lyney).stream()
                .filter(skill -> skill.get("id").equals("lyney_magic")).findFirst().orElseThrow();
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> parameters(Map<String, Object> skill) {
        return (Map<String, Object>) skill.get("parameters");
    }
}
