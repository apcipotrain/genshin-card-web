package com.genshincard.account;

import tools.jackson.databind.json.JsonMapper;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Collections;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/** Immutable database-owned game configuration, including interpreted rule programs. */
public record ContentCatalog(int schemaVersion, String version, List<Hero> heroes, List<Chapter> chapters, Rules rules) {
    public ContentCatalog {
        heroes = heroes == null ? null : List.copyOf(heroes);
        chapters = chapters == null ? null : List.copyOf(chapters);
    }

    /** Kept for explicitly constructed legacy snapshots; new catalogs must use schema 2. */
    public ContentCatalog(int schemaVersion, String version, List<Hero> heroes) {
        this(schemaVersion, version, heroes, null, null);
    }

    public ContentCatalog(int schemaVersion, String version, List<Hero> heroes, List<Chapter> chapters) {
        this(schemaVersion, version, heroes, chapters, null);
    }

    public record Seed(int schemaVersion, List<Hero> heroes, List<Chapter> chapters, Rules rules) {
        public Seed {
            heroes = heroes == null ? null : List.copyOf(heroes);
            chapters = chapters == null ? null : List.copyOf(chapters);
        }

        public Seed(int schemaVersion, List<Hero> heroes) {
            this(schemaVersion, heroes, null, null);
        }
        public Seed(int schemaVersion, List<Hero> heroes, List<Chapter> chapters) { this(schemaVersion, heroes, chapters, null); }
    }

    public Seed seed() {
        return new Seed(schemaVersion, heroes, chapters, rules);
    }

    public record Hero(String id, String name, String enName, String title, String region, String element,
                       int maxHp, boolean isGod, String gender, String role, String skillName,
                       String skillDesc, List<Skill> skills) {
        public Hero {
            skills = skills == null ? null : List.copyOf(skills);
        }
    }

    public record Skill(String id, String name, String desc, String type, String handlerKey,
                        Map<String, Integer> parameters, List<String> aliases) {
        public Skill {
            parameters = parameters == null ? null : Collections.unmodifiableMap(new TreeMap<>(parameters));
            aliases = aliases == null ? List.of() : List.copyOf(aliases);
        }
        public Skill(String id, String name, String desc, String type, String handlerKey, Map<String, Integer> parameters) {
            this(id, name, desc, type, handlerKey, parameters, List.of());
        }
    }

    public record Rules(String format, String entry, Map<String, Object> program) {
        public Rules { program = program == null ? null : freezeMap(program); }
    }

    private static Map<String, Object> freezeMap(Map<String, ?> source) {
        Map<String, Object> copy = new TreeMap<>();
        source.forEach((key, value) -> copy.put(key, freeze(value)));
        return Collections.unmodifiableMap(copy);
    }

    private static Object freeze(Object value) {
        if (value instanceof Map<?, ?> map) {
            Map<String, Object> copy = new TreeMap<>();
            map.forEach((key, item) -> copy.put((String) key, freeze(item)));
            return Collections.unmodifiableMap(copy);
        }
        if (value instanceof List<?> list) {
            List<Object> copy = new ArrayList<>();
            list.forEach(item -> copy.add(freeze(item)));
            return Collections.unmodifiableList(copy);
        }
        return value;
    }

    public record Chapter(String id, String name, String nameEn, String region, String cssClass, String desc,
                          int requiredLevel, int requiredStars, boolean placeholder, List<Level> levels) {
        public Chapter {
            levels = levels == null ? null : List.copyOf(levels);
        }
    }

    public record Level(int id, String name, int enemyCount, int allyCount, List<String> enemyHeroes,
                        List<String> turnOrder, List<String> bannedHeroes, String description) {
        public Level {
            enemyHeroes = enemyHeroes == null ? null : List.copyOf(enemyHeroes);
            turnOrder = turnOrder == null ? null : List.copyOf(turnOrder);
            bannedHeroes = bannedHeroes == null ? null : List.copyOf(bannedHeroes);
        }
    }

    /** Reproduce the exact v1 shape, including field order, so published legacy IDs stay valid. */
    private record LegacySkill(String id, String name, String desc, String type, String handlerKey, Map<String, Integer> parameters) {}
    private record LegacyHero(String id, String name, String enName, String title, String region, String element,
                              int maxHp, boolean isGod, String gender, String role, String skillName,
                              String skillDesc, List<LegacySkill> skills) {}
    private record LegacySeed(int schemaVersion, List<LegacyHero> heroes) {}
    private record LegacyChapterSeed(int schemaVersion, List<LegacyHero> heroes, List<Chapter> chapters) {}

    private static List<LegacyHero> legacyHeroes(List<Hero> heroes) {
        return heroes.stream().map(hero -> new LegacyHero(hero.id(), hero.name(), hero.enName(), hero.title(), hero.region(), hero.element(),
                hero.maxHp(), hero.isGod(), hero.gender(), hero.role(), hero.skillName(), hero.skillDesc(),
                hero.skills().stream().map(skill -> new LegacySkill(skill.id(), skill.name(), skill.desc(), skill.type(), skill.handlerKey(), skill.parameters())).toList())).toList();
    }

    static String fingerprint(JsonMapper json, Seed seed) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(json.writeValueAsString(seed.schemaVersion() == 1 ? new LegacySeed(1, legacyHeroes(seed.heroes()))
                            : seed.schemaVersion() == 2 ? new LegacyChapterSeed(2, legacyHeroes(seed.heroes()), seed.chapters())
                            : seed).getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }
}
