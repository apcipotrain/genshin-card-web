package com.genshincard.account;

import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import tools.jackson.databind.json.JsonMapper;

@Repository
class ContentCatalogRepository {
    private final JdbcTemplate jdbc;
    private final JsonMapper json;

    ContentCatalogRepository(JdbcTemplate jdbc, JsonMapper json) {
        this.jdbc = jdbc;
        this.json = json;
    }

    String latestVersion() {
        return jdbc.queryForObject("SELECT current_version FROM content_head WHERE id=1", String.class);
    }

    String lockHead() {
        return jdbc.queryForObject("SELECT current_version FROM content_head WHERE id=1 FOR UPDATE", String.class);
    }

    boolean exists(String version) {
        return Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT COUNT(*) > 0 FROM content_versions WHERE version=?", Boolean.class, version));
    }

    ContentCatalog find(String version) {
        return jdbc.query("SELECT snapshot_json FROM content_versions WHERE version=?",
                (row, ignored) -> json.readValue(row.getString(1), ContentCatalog.class), version)
                .stream().findFirst().orElse(null);
    }

    void insert(ContentCatalog catalog) {
        jdbc.update("INSERT INTO content_versions(version,schema_version,published_at,snapshot_json) VALUES(?,?,?,?)",
                catalog.version(), catalog.schemaVersion(), System.currentTimeMillis(), json.writeValueAsString(catalog));
        if (catalog.rules() != null) jdbc.update("INSERT INTO content_rule_programs(catalog_version,rule_format,entry_class,program_json) VALUES(?,?,?,?)",
                catalog.version(), catalog.rules().format(), catalog.rules().entry(), json.writeValueAsString(catalog.rules().program()));
        int heroOrder = 0;
        for (ContentCatalog.Hero hero : catalog.heroes()) {
            jdbc.update("""
                    INSERT INTO heroes(catalog_version,hero_id,name,en_name,title,region,element,max_hp,is_god,
                                       gender,role_label,skill_name,skill_desc,sort_order)
                    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                    """, catalog.version(), hero.id(), hero.name(), hero.enName(), hero.title(), hero.region(),
                    hero.element(), hero.maxHp(), hero.isGod(), hero.gender(), hero.role(), hero.skillName(),
                    hero.skillDesc(), heroOrder++);
            int skillOrder = 0;
            for (ContentCatalog.Skill skill : hero.skills()) {
                jdbc.update("""
                        INSERT INTO skills(catalog_version,skill_id,name,description,skill_type,handler_key,parameters_json,aliases_json)
                        VALUES(?,?,?,?,?,?,?,?)
                        """, catalog.version(), skill.id(), skill.name(), skill.desc(), skill.type(), skill.handlerKey(),
                        json.writeValueAsString(skill.parameters()), json.writeValueAsString(skill.aliases()));
                jdbc.update("INSERT INTO hero_skills(catalog_version,hero_id,skill_id,sort_order) VALUES(?,?,?,?)",
                        catalog.version(), hero.id(), skill.id(), skillOrder++);
            }
        }
        // Legacy snapshots remain unchanged and have no chapter rows. Schema 2 stores
        // the complete relational directory beside its immutable wire snapshot.
        if (catalog.schemaVersion() >= 2) {
            int chapterOrder = 0;
            for (ContentCatalog.Chapter chapter : catalog.chapters()) {
                jdbc.update("""
                        INSERT INTO pve_chapters(catalog_version,chapter_id,name,name_en,region,css_class,
                                                 description,required_level,required_stars,placeholder,sort_order)
                        VALUES(?,?,?,?,?,?,?,?,?,?,?)
                        """, catalog.version(), chapter.id(), chapter.name(), chapter.nameEn(), chapter.region(),
                        chapter.cssClass(), chapter.desc(), chapter.requiredLevel(), chapter.requiredStars(), chapter.placeholder(), chapterOrder++);
                int levelOrder = 0;
                for (ContentCatalog.Level level : chapter.levels()) {
                    jdbc.update("""
                            INSERT INTO pve_levels(catalog_version,level_id,chapter_id,name,enemy_count,
                                                   ally_count,description,sort_order)
                            VALUES(?,?,?,?,?,?,?,?)
                            """, catalog.version(), level.id(), chapter.id(), level.name(), level.enemyCount(),
                            level.allyCount(), level.description(), levelOrder++);
                    int enemyOrder = 0;
                    for (String heroId : level.enemyHeroes()) {
                        jdbc.update("INSERT INTO pve_level_enemy_heroes(catalog_version,level_id,hero_id,sort_order) VALUES(?,?,?,?)",
                                catalog.version(), level.id(), heroId, enemyOrder++);
                    }
                    int bannedOrder = 0;
                    for (String heroId : level.bannedHeroes()) {
                        jdbc.update("INSERT INTO pve_level_banned_heroes(catalog_version,level_id,hero_id,sort_order) VALUES(?,?,?,?)",
                                catalog.version(), level.id(), heroId, bannedOrder++);
                    }
                    int seatOrder = 0;
                    for (String seat : level.turnOrder()) {
                        jdbc.update("INSERT INTO pve_level_turn_order(catalog_version,level_id,seat_key,sort_order) VALUES(?,?,?,?)",
                                catalog.version(), level.id(), seat, seatOrder++);
                    }
                }
            }
        }
    }

    void activate(String version) {
        jdbc.update("UPDATE content_head SET current_version=? WHERE id=1", version);
    }
}
