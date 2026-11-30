CREATE TABLE IF NOT EXISTS content_versions (
    version VARCHAR(64) PRIMARY KEY,
    schema_version INTEGER NOT NULL,
    published_at BIGINT NOT NULL,
    snapshot_json CLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS heroes (
    catalog_version VARCHAR(64) NOT NULL REFERENCES content_versions(version),
    hero_id VARCHAR(80) NOT NULL,
    name VARCHAR(80) NOT NULL,
    en_name VARCHAR(160) NOT NULL,
    title VARCHAR(160) NOT NULL,
    region VARCHAR(40) NOT NULL,
    element VARCHAR(16) NOT NULL,
    max_hp INTEGER NOT NULL CHECK(max_hp BETWEEN 1 AND 20),
    is_god BOOLEAN NOT NULL,
    gender VARCHAR(16) NOT NULL,
    role_label VARCHAR(80) NOT NULL,
    skill_name VARCHAR(512) NOT NULL,
    skill_desc CLOB NOT NULL,
    sort_order INTEGER NOT NULL,
    PRIMARY KEY(catalog_version, hero_id),
    UNIQUE(catalog_version, sort_order)
);
CREATE TABLE IF NOT EXISTS skills (
    catalog_version VARCHAR(64) NOT NULL REFERENCES content_versions(version),
    skill_id VARCHAR(120) NOT NULL,
    name VARCHAR(80) NOT NULL,
    description CLOB NOT NULL,
    skill_type VARCHAR(16) NOT NULL,
    handler_key VARCHAR(120) NOT NULL,
    parameters_json CLOB NOT NULL,
    PRIMARY KEY(catalog_version, skill_id)
);
CREATE TABLE IF NOT EXISTS hero_skills (
    catalog_version VARCHAR(64) NOT NULL,
    hero_id VARCHAR(80) NOT NULL,
    skill_id VARCHAR(120) NOT NULL,
    sort_order INTEGER NOT NULL,
    PRIMARY KEY(catalog_version, hero_id, skill_id),
    UNIQUE(catalog_version, hero_id, sort_order),
    FOREIGN KEY(catalog_version, hero_id) REFERENCES heroes(catalog_version, hero_id),
    FOREIGN KEY(catalog_version, skill_id) REFERENCES skills(catalog_version, skill_id)
);
ALTER TABLE skills ADD COLUMN IF NOT EXISTS aliases_json CLOB DEFAULT '[]' NOT NULL;
CREATE TABLE IF NOT EXISTS content_rule_programs (
    catalog_version VARCHAR(64) PRIMARY KEY REFERENCES content_versions(version),
    rule_format VARCHAR(40) NOT NULL,
    entry_class VARCHAR(120) NOT NULL,
    program_json CLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS pve_chapters (
    catalog_version VARCHAR(64) NOT NULL REFERENCES content_versions(version),
    chapter_id VARCHAR(80) NOT NULL,
    name VARCHAR(160) NOT NULL,
    name_en VARCHAR(160) NOT NULL,
    region VARCHAR(40) NOT NULL,
    css_class VARCHAR(80) NOT NULL,
    description CLOB NOT NULL,
    required_level INTEGER NOT NULL CHECK(required_level BETWEEN 1 AND 60),
    required_stars INTEGER NOT NULL CHECK(required_stars BETWEEN 0 AND 999999),
    placeholder BOOLEAN NOT NULL,
    sort_order INTEGER NOT NULL,
    PRIMARY KEY(catalog_version, chapter_id),
    UNIQUE(catalog_version, sort_order)
);
CREATE TABLE IF NOT EXISTS pve_levels (
    catalog_version VARCHAR(64) NOT NULL,
    level_id INTEGER NOT NULL CHECK(level_id BETWEEN 1 AND 999999),
    chapter_id VARCHAR(80) NOT NULL,
    name VARCHAR(200) NOT NULL,
    enemy_count INTEGER NOT NULL CHECK(enemy_count BETWEEN 1 AND 7),
    ally_count INTEGER NOT NULL CHECK(ally_count BETWEEN 1 AND 7),
    description CLOB NOT NULL,
    sort_order INTEGER NOT NULL,
    PRIMARY KEY(catalog_version, level_id),
    UNIQUE(catalog_version, chapter_id, sort_order),
    FOREIGN KEY(catalog_version, chapter_id) REFERENCES pve_chapters(catalog_version, chapter_id),
    CHECK(enemy_count + ally_count <= 8)
);
CREATE TABLE IF NOT EXISTS pve_level_enemy_heroes (
    catalog_version VARCHAR(64) NOT NULL,
    level_id INTEGER NOT NULL,
    hero_id VARCHAR(80) NOT NULL,
    sort_order INTEGER NOT NULL,
    PRIMARY KEY(catalog_version, level_id, hero_id),
    UNIQUE(catalog_version, level_id, sort_order),
    FOREIGN KEY(catalog_version, level_id) REFERENCES pve_levels(catalog_version, level_id),
    FOREIGN KEY(catalog_version, hero_id) REFERENCES heroes(catalog_version, hero_id)
);
CREATE TABLE IF NOT EXISTS pve_level_banned_heroes (
    catalog_version VARCHAR(64) NOT NULL,
    level_id INTEGER NOT NULL,
    hero_id VARCHAR(80) NOT NULL,
    sort_order INTEGER NOT NULL,
    PRIMARY KEY(catalog_version, level_id, hero_id),
    UNIQUE(catalog_version, level_id, sort_order),
    FOREIGN KEY(catalog_version, level_id) REFERENCES pve_levels(catalog_version, level_id),
    FOREIGN KEY(catalog_version, hero_id) REFERENCES heroes(catalog_version, hero_id)
);
CREATE TABLE IF NOT EXISTS pve_level_turn_order (
    catalog_version VARCHAR(64) NOT NULL,
    level_id INTEGER NOT NULL,
    seat_key VARCHAR(80) NOT NULL,
    sort_order INTEGER NOT NULL,
    PRIMARY KEY(catalog_version, level_id, seat_key),
    UNIQUE(catalog_version, level_id, sort_order),
    FOREIGN KEY(catalog_version, level_id) REFERENCES pve_levels(catalog_version, level_id)
);
CREATE TABLE IF NOT EXISTS content_head (
    id INTEGER PRIMARY KEY CHECK(id=1),
    current_version VARCHAR(64) REFERENCES content_versions(version)
);
INSERT INTO content_head(id,current_version)
SELECT 1,NULL WHERE NOT EXISTS(SELECT 1 FROM content_head WHERE id=1);
