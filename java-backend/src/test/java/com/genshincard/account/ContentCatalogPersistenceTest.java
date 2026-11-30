package com.genshincard.account;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.io.ClassPathResource;
import org.springframework.core.io.ByteArrayResource;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.json.JsonMapper;

import java.nio.file.Path;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doCallRealMethod;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;

class ContentCatalogPersistenceTest {
    @TempDir Path directory;

    @Test
    void aFreshServiceKeepsThePublishedDatabaseVersionInsteadOfRestoringTheSeed() throws Exception {
        String url = "jdbc:h2:file:" + directory.resolve("content").toAbsolutePath().toString().replace('\\', '/');
        JsonMapper json = JsonMapper.builder().build();
        ContentCatalogCache noRedis = new ContentCatalogCache(mock(StringRedisTemplate.class), json, false, Duration.ofHours(1));
        DriverManagerDataSource firstSource = new DriverManagerDataSource(url, "sa", "");
        new ResourceDatabasePopulator(new ClassPathResource("content-schema.sql")).execute(firstSource);
        ContentCatalogService first = new ContentCatalogService(new ContentCatalogRepository(new JdbcTemplate(firstSource), json), noRedis, json);
        TransactionTemplate firstTransactions = new TransactionTemplate(new DataSourceTransactionManager(firstSource));
        assertThatThrownBy(() -> firstTransactions.executeWithoutResult(ignored -> first.initialize())).hasMessageContaining("content:import");
        firstTransactions.executeWithoutResult(ignored -> first.importCatalog(fixture(json)));
        ContentCatalog initial = first.latest();
        var changedHeroes = new ArrayList<>(initial.heroes());
        ContentCatalog.Hero hero = changedHeroes.getFirst();
        changedHeroes.set(0, new ContentCatalog.Hero(hero.id(), hero.name(), hero.enName(), "数据库中的发布版本", hero.region(), hero.element(),
                hero.maxHp(), hero.isGod(), hero.gender(), hero.role(), hero.skillName(), hero.skillDesc(), hero.skills()));
        var changedChapters = new ArrayList<>(initial.chapters());
        ContentCatalog.Chapter chapter = changedChapters.getFirst();
        var changedLevels = new ArrayList<>(chapter.levels());
        ContentCatalog.Level prototype = changedLevels.getFirst();
        changedLevels.add(new ContentCatalog.Level(36, "重启后仍保留的新增关卡", prototype.enemyCount(), prototype.allyCount(),
                prototype.enemyHeroes(), prototype.turnOrder(), prototype.bannedHeroes(), "数据库发布的关卡"));
        changedChapters.set(0, new ContentCatalog.Chapter(chapter.id(), chapter.name(), chapter.nameEn(), chapter.region(), chapter.cssClass(),
                "数据库发布的章节说明", chapter.requiredLevel(), chapter.requiredStars(), chapter.placeholder(), changedLevels));
        ContentCatalog published = firstTransactions.execute(ignored -> first.publish(new ContentCatalog.Seed(3, changedHeroes, changedChapters, initial.rules())));
        assertThat(published.version()).isNotEqualTo(initial.version());

        // Each DriverManagerDataSource operation closes its JDBC connection; reopen the file afresh.
        DriverManagerDataSource secondSource = new DriverManagerDataSource(url, "sa", "");
        new ResourceDatabasePopulator(new ClassPathResource("content-schema.sql")).execute(secondSource);
        JdbcTemplate secondJdbc = new JdbcTemplate(secondSource);
        ContentCatalogService second = new ContentCatalogService(new ContentCatalogRepository(secondJdbc, json), noRedis, json);
        new TransactionTemplate(new DataSourceTransactionManager(secondSource)).executeWithoutResult(ignored -> second.initialize());
        assertThat(second.latest()).isEqualTo(published);
        ContentCatalog refreshedRules = new TransactionTemplate(new DataSourceTransactionManager(secondSource))
                .execute(ignored -> second.updateRules(fixture(json)));
        assertThat(refreshedRules).isEqualTo(published);
        assertThat(second.version(initial.version())).isEqualTo(initial);
        assertThat(secondJdbc.queryForObject("SELECT COUNT(*) FROM skills WHERE catalog_version=?", Integer.class, published.version())).isEqualTo(118);
        assertThat(secondJdbc.queryForObject("SELECT COUNT(*) FROM pve_chapters WHERE catalog_version=?", Integer.class, published.version())).isEqualTo(9);
        assertThat(secondJdbc.queryForObject("SELECT COUNT(*) FROM pve_levels WHERE catalog_version=?", Integer.class, published.version())).isEqualTo(36);
        assertThat(second.latest().chapters().getFirst().levels().getLast().name()).isEqualTo("重启后仍保留的新增关卡");
    }

    @Test
    void failedInitializationRollsBackTheVersionRowsAndCanBeRetried() throws Exception {
        String url = "jdbc:h2:file:" + directory.resolve("failed-import").toAbsolutePath().toString().replace('\\', '/');
        DriverManagerDataSource source = new DriverManagerDataSource(url, "sa", "");
        new ResourceDatabasePopulator(new ClassPathResource("content-schema.sql")).execute(source);
        JsonMapper json = JsonMapper.builder().build();
        JdbcTemplate jdbc = new JdbcTemplate(source);
        ContentCatalogRepository repository = spy(new ContentCatalogRepository(jdbc, json));
        ContentCatalogCache noRedis = new ContentCatalogCache(mock(StringRedisTemplate.class), json, false, Duration.ofHours(1));
        ContentCatalogService service = new ContentCatalogService(repository, noRedis, json);
        TransactionTemplate transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        doThrow(new IllegalStateException("activation failed")).when(repository).activate(anyString());

        assertThatThrownBy(() -> transactions.executeWithoutResult(ignored -> service.importCatalog(fixture(json))))
                .isInstanceOf(IllegalStateException.class).hasMessage("activation failed");
        for (String table : java.util.List.of("content_versions", "heroes", "skills", "hero_skills", "pve_chapters", "pve_levels",
                "pve_level_enemy_heroes", "pve_level_banned_heroes", "pve_level_turn_order")) {
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM " + table, Integer.class)).as(table).isZero();
        }
        assertThat(jdbc.queryForObject("SELECT current_version FROM content_head WHERE id=1", String.class)).isNull();

        doCallRealMethod().when(repository).activate(anyString());
        transactions.executeWithoutResult(ignored -> service.importCatalog(fixture(json)));
        ContentCatalog catalog = service.latest();
        assertThat(catalog.heroes()).hasSize(52);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM hero_skills WHERE catalog_version=?", Integer.class, catalog.version())).isEqualTo(118);
    }

    @Test
    void anActualVersionOneDatabaseMigratesWithoutChangingItsEditedHeroesOrHistoricalHash() throws Exception {
        String url = "jdbc:h2:file:" + directory.resolve("legacy-v1").toAbsolutePath().toString().replace('\\', '/');
        JsonMapper json = JsonMapper.builder().build();
        DriverManagerDataSource oldSource = new DriverManagerDataSource(url, "sa", "");
        new ResourceDatabasePopulator(new ByteArrayResource(LEGACY_SCHEMA.getBytes(StandardCharsets.UTF_8))).execute(oldSource);
        JdbcTemplate oldJdbc = new JdbcTemplate(oldSource);
        ContentCatalog.Seed seed = json.readValue(new ClassPathResource("catalog.json").getContentAsString(StandardCharsets.UTF_8), ContentCatalog.Seed.class);
        List<ContentCatalog.Hero> editedHeroes = editedLegacyHeroes(seed.heroes());
        String oldVersion = insertLegacyVersion(oldJdbc, json, editedHeroes);
        assertThat(oldJdbc.queryForObject("SELECT COUNT(*) FROM information_schema.tables WHERE table_name='PVE_LEVELS'", Integer.class)).isZero();

        // The next process sees an existing v1 file, then applies the new additive table script.
        DriverManagerDataSource newSource = new DriverManagerDataSource(url, "sa", "");
        new ResourceDatabasePopulator(new ClassPathResource("content-schema.sql")).execute(newSource);
        JdbcTemplate jdbc = new JdbcTemplate(newSource);
        ContentCatalogCache noRedis = new ContentCatalogCache(mock(StringRedisTemplate.class), json, false, Duration.ofHours(1));
        ContentCatalogService upgraded = new ContentCatalogService(new ContentCatalogRepository(jdbc, json), noRedis, json);
        TransactionTemplate transactions = new TransactionTemplate(new DataSourceTransactionManager(newSource));
        assertThatThrownBy(() -> transactions.executeWithoutResult(ignored -> upgraded.initialize())).hasMessageContaining("显式升级");
        transactions.executeWithoutResult(ignored -> upgraded.importCatalog(seed));

        ContentCatalog latest = upgraded.latest();
        assertThat(latest.schemaVersion()).isEqualTo(3);
        assertThat(latest.version()).isNotEqualTo(oldVersion);
        assertThat(latest.heroes()).usingRecursiveComparison().ignoringFieldsMatchingRegexes(".*aliases").isEqualTo(editedHeroes);
        assertThat(latest.chapters()).hasSize(9);
        assertThat(latest.chapters().stream().mapToInt(chapter -> chapter.levels().size()).sum()).isEqualTo(35);
        assertThat(upgraded.version(oldVersion)).isEqualTo(new ContentCatalog(1, oldVersion, editedHeroes));
        assertThat(ContentCatalog.fingerprint(json, new ContentCatalog.Seed(1, editedHeroes))).isEqualTo(oldVersion);
        assertThat(jdbc.queryForObject("SELECT snapshot_json FROM content_versions WHERE version=?", String.class, oldVersion))
                .doesNotContain("\"chapters\"");
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM pve_chapters WHERE catalog_version=?", Integer.class, latest.version())).isEqualTo(9);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM pve_levels WHERE catalog_version=?", Integer.class, latest.version())).isEqualTo(35);
        transactions.executeWithoutResult(ignored -> upgraded.initialize());
        assertThat(upgraded.latest()).isEqualTo(latest);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM content_versions", Integer.class)).isEqualTo(2);
    }

    @Test
    void failedVersionOneUpgradeKeepsTheOldHeadAndAllOldDataUntilRetry() throws Exception {
        String url = "jdbc:h2:file:" + directory.resolve("legacy-upgrade-failure").toAbsolutePath().toString().replace('\\', '/');
        DriverManagerDataSource source = new DriverManagerDataSource(url, "sa", "");
        new ResourceDatabasePopulator(new ByteArrayResource(LEGACY_SCHEMA.getBytes(StandardCharsets.UTF_8))).execute(source);
        JdbcTemplate jdbc = new JdbcTemplate(source);
        JsonMapper json = JsonMapper.builder().build();
        ContentCatalog.Seed seed = json.readValue(new ClassPathResource("catalog.json").getContentAsString(StandardCharsets.UTF_8), ContentCatalog.Seed.class);
        List<ContentCatalog.Hero> editedHeroes = editedLegacyHeroes(seed.heroes());
        String oldVersion = insertLegacyVersion(jdbc, json, editedHeroes);
        new ResourceDatabasePopulator(new ClassPathResource("content-schema.sql")).execute(source);
        ContentCatalogRepository repository = spy(new ContentCatalogRepository(jdbc, json));
        ContentCatalogCache noRedis = new ContentCatalogCache(mock(StringRedisTemplate.class), json, false, Duration.ofHours(1));
        ContentCatalogService service = new ContentCatalogService(repository, noRedis, json);
        TransactionTemplate transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        doThrow(new IllegalStateException("upgrade activation failed")).when(repository).activate(anyString());

        assertThatThrownBy(() -> transactions.executeWithoutResult(ignored -> service.importCatalog(seed)))
                .isInstanceOf(IllegalStateException.class).hasMessage("upgrade activation failed");
        assertThat(jdbc.queryForObject("SELECT current_version FROM content_head WHERE id=1", String.class)).isEqualTo(oldVersion);
        assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM content_versions", Integer.class)).isEqualTo(1);
        for (String table : List.of("pve_chapters", "pve_levels", "pve_level_enemy_heroes", "pve_level_banned_heroes", "pve_level_turn_order")) {
            assertThat(jdbc.queryForObject("SELECT COUNT(*) FROM " + table, Integer.class)).as(table).isZero();
        }
        assertThat(service.version(oldVersion).heroes()).isEqualTo(editedHeroes);
        doCallRealMethod().when(repository).activate(anyString());
        transactions.executeWithoutResult(ignored -> service.importCatalog(seed));
        assertThat(service.latest().schemaVersion()).isEqualTo(3);
        assertThat(service.latest().heroes()).usingRecursiveComparison().ignoringFieldsMatchingRegexes(".*aliases").isEqualTo(editedHeroes);
    }

    private static List<ContentCatalog.Hero> editedLegacyHeroes(List<ContentCatalog.Hero> originals) {
        List<ContentCatalog.Hero> heroes = new ArrayList<>(originals.stream().map(original -> new ContentCatalog.Hero(
                original.id(), original.name(), original.enName(), original.title(), original.region(), original.element(), original.maxHp(), original.isGod(),
                original.gender(), original.role(), original.skillName(), original.skillDesc(), original.skills().stream().map(skill -> new ContentCatalog.Skill(
                skill.id(), skill.name(), skill.desc(), skill.type(), skill.handlerKey(), skill.parameters())).toList())).toList());
        ContentCatalog.Hero hero = heroes.getFirst();
        List<ContentCatalog.Skill> skills = new ArrayList<>(hero.skills());
        ContentCatalog.Skill skill = skills.getFirst();
        skills.set(0, new ContentCatalog.Skill(skill.id(), skill.name(), "升级前已发布的技能说明", skill.type(), skill.handlerKey(), skill.parameters()));
        heroes.set(0, new ContentCatalog.Hero(hero.id(), hero.name(), hero.enName(), "升级前已编辑的角色称号", hero.region(), hero.element(),
                6, hero.isGod(), hero.gender(), hero.role(), hero.skillName(), hero.skillDesc(), skills));
        return List.copyOf(heroes);
    }

    private static ContentCatalog.Seed fixture(JsonMapper json) {
        try { return json.readValue(new ClassPathResource("catalog.json").getContentAsString(StandardCharsets.UTF_8), ContentCatalog.Seed.class); }
        catch (Exception error) { throw new IllegalStateException(error); }
    }

    /** Independent old serializer and SQL fixture: no v2 DTO fields or repository insertion are used. */
    private static String insertLegacyVersion(JdbcTemplate jdbc, JsonMapper json, List<ContentCatalog.Hero> heroes) throws Exception {
        Map<String, Object> seed = new LinkedHashMap<>();
        seed.put("schemaVersion", 1);
        var legacyHeroes = json.readValue(json.writeValueAsString(heroes), new tools.jackson.core.type.TypeReference<List<Map<String, Object>>>() {});
        for (var hero : legacyHeroes) for (Object skill : (List<?>) hero.get("skills")) ((Map<?, ?>) skill).remove("aliases");
        seed.put("heroes", legacyHeroes);
        String version = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                .digest(json.writeValueAsString(seed).getBytes(StandardCharsets.UTF_8)));
        Map<String, Object> snapshot = new LinkedHashMap<>();
        snapshot.put("schemaVersion", 1);
        snapshot.put("version", version);
        snapshot.put("heroes", legacyHeroes);
        jdbc.update("INSERT INTO content_versions(version,schema_version,published_at,snapshot_json) VALUES(?,?,?,?)",
                version, 1, 1L, json.writeValueAsString(snapshot));
        int heroOrder = 0;
        for (ContentCatalog.Hero hero : heroes) {
            jdbc.update("""
                    INSERT INTO heroes(catalog_version,hero_id,name,en_name,title,region,element,max_hp,is_god,gender,role_label,skill_name,skill_desc,sort_order)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    """, version, hero.id(), hero.name(), hero.enName(), hero.title(), hero.region(), hero.element(), hero.maxHp(), hero.isGod(),
                    hero.gender(), hero.role(), hero.skillName(), hero.skillDesc(), heroOrder++);
            int skillOrder = 0;
            for (ContentCatalog.Skill skill : hero.skills()) {
                jdbc.update("INSERT INTO skills(catalog_version,skill_id,name,description,skill_type,handler_key,parameters_json) VALUES(?,?,?,?,?,?,?)",
                        version, skill.id(), skill.name(), skill.desc(), skill.type(), skill.handlerKey(), json.writeValueAsString(skill.parameters()));
                jdbc.update("INSERT INTO hero_skills(catalog_version,hero_id,skill_id,sort_order) VALUES(?,?,?,?)", version, hero.id(), skill.id(), skillOrder++);
            }
        }
        jdbc.update("UPDATE content_head SET current_version=? WHERE id=1", version);
        return version;
    }

    private static final String LEGACY_SCHEMA = """
            CREATE TABLE content_versions(version VARCHAR(64) PRIMARY KEY,schema_version INTEGER NOT NULL,published_at BIGINT NOT NULL,snapshot_json CLOB NOT NULL);
            CREATE TABLE heroes(catalog_version VARCHAR(64) NOT NULL REFERENCES content_versions(version),hero_id VARCHAR(80) NOT NULL,
                name VARCHAR(80) NOT NULL,en_name VARCHAR(160) NOT NULL,title VARCHAR(160) NOT NULL,region VARCHAR(40) NOT NULL,
                element VARCHAR(16) NOT NULL,max_hp INTEGER NOT NULL,is_god BOOLEAN NOT NULL,gender VARCHAR(16) NOT NULL,role_label VARCHAR(80) NOT NULL,
                skill_name VARCHAR(512) NOT NULL,skill_desc CLOB NOT NULL,sort_order INTEGER NOT NULL,PRIMARY KEY(catalog_version,hero_id),UNIQUE(catalog_version,sort_order));
            CREATE TABLE skills(catalog_version VARCHAR(64) NOT NULL REFERENCES content_versions(version),skill_id VARCHAR(120) NOT NULL,name VARCHAR(80) NOT NULL,
                description CLOB NOT NULL,skill_type VARCHAR(16) NOT NULL,handler_key VARCHAR(120) NOT NULL,parameters_json CLOB NOT NULL,PRIMARY KEY(catalog_version,skill_id));
            CREATE TABLE hero_skills(catalog_version VARCHAR(64) NOT NULL,hero_id VARCHAR(80) NOT NULL,skill_id VARCHAR(120) NOT NULL,sort_order INTEGER NOT NULL,
                PRIMARY KEY(catalog_version,hero_id,skill_id),UNIQUE(catalog_version,hero_id,sort_order),
                FOREIGN KEY(catalog_version,hero_id) REFERENCES heroes(catalog_version,hero_id),FOREIGN KEY(catalog_version,skill_id) REFERENCES skills(catalog_version,skill_id));
            CREATE TABLE content_head(id INTEGER PRIMARY KEY,current_version VARCHAR(64) REFERENCES content_versions(version));
            INSERT INTO content_head(id,current_version) VALUES(1,NULL);
            """;
}
