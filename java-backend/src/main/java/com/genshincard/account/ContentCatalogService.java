package com.genshincard.account;

import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import tools.jackson.databind.json.JsonMapper;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

@Service
class ContentCatalogService {
    private static final Set<String> SKILL_TYPES = Set.of("active", "passive", "trigger", "limited");
    private static final Set<String> ELEMENTS = Set.of("风", "岩", "雷", "草", "水", "火", "冰");
    private final ContentCatalogRepository repository;
    private final ContentCatalogCache cache;
    private final JsonMapper json;

    ContentCatalogService(ContentCatalogRepository repository, ContentCatalogCache cache, JsonMapper json) {
        this.repository = repository;
        this.cache = cache;
        this.json = json;
    }

    /** Normal startup only verifies the database. It never opens a bundled content file. */
    @Transactional
    public void initialize() {
        String current = repository.lockHead();
        if (current == null) throw new IllegalStateException("数据库尚无游戏内容，请先执行 npm run content:import");
        ContentCatalog stored = requireSnapshot(current);
        if (stored.schemaVersion() != 3) throw new IllegalStateException("游戏内容需要显式升级，请先执行 npm run content:import");
        normalize(stored.seed());
    }

    /** Explicit maintenance operation. Legacy edits survive migration; runtime never calls this. */
    @Transactional
    public ContentCatalog importCatalog(ContentCatalog.Seed request) {
        ContentCatalog.Seed supplied = normalize(request);
        String current = repository.lockHead();
        ContentCatalog previous = current == null ? null : repository.find(current);
        if (previous != null && previous.schemaVersion() == 3) {
            // Import is idempotent maintenance, not a reset of an already maintained database.
            return previous;
        }
        ContentCatalog.Seed upgraded = supplied;
        if (previous != null) {
            List<ContentCatalog.Hero> heroes = new ArrayList<>();
            Map<String, ContentCatalog.Hero> suppliedById = new HashMap<>();
            supplied.heroes().forEach(hero -> suppliedById.put(hero.id(), hero));
            for (ContentCatalog.Hero hero : previous.heroes()) {
                ContentCatalog.Hero template = suppliedById.get(hero.id());
                if (template == null) invalid("升级文件缺少旧角色：" + hero.id());
                Map<String, ContentCatalog.Skill> skillsById = new HashMap<>();
                template.skills().forEach(skill -> skillsById.put(skill.id(), skill));
                List<ContentCatalog.Skill> skills = new ArrayList<>();
                for (ContentCatalog.Skill old : hero.skills()) {
                    ContentCatalog.Skill skill = skillsById.get(old.id());
                    if (skill == null) invalid("升级文件缺少旧技能：" + old.id());
                    skills.add(new ContentCatalog.Skill(old.id(), old.name(), old.desc(), old.type(), old.handlerKey(), old.parameters(), skill.aliases()));
                }
                heroes.add(new ContentCatalog.Hero(hero.id(), hero.name(), hero.enName(), hero.title(), hero.region(), hero.element(),
                        hero.maxHp(), hero.isGod(), hero.gender(), hero.role(), hero.skillName(), hero.skillDesc(), skills));
            }
            upgraded = normalize(new ContentCatalog.Seed(3, heroes,
                    previous.schemaVersion() == 1 ? supplied.chapters() : previous.chapters(), supplied.rules()));
        }
        requireCompatibleChapters(upgraded, previous);
        return storeAndActivate(upgraded);
    }

    /** Explicitly replace a v3 rule program while retaining published configuration and progress. */
    @Transactional
    public ContentCatalog updateRules(ContentCatalog.Seed request) {
        ContentCatalog.Seed supplied = normalize(request);
        String current = repository.lockHead();
        ContentCatalog previous = current == null ? null : repository.find(current);
        if (previous == null || previous.schemaVersion() < 3) return importCatalog(request);
        ContentCatalog.Seed changed = normalize(new ContentCatalog.Seed(3, previous.heroes(), previous.chapters(), supplied.rules()));
        return storeAndActivate(changed);
    }

    @Transactional(readOnly = true)
    public ContentCatalog latest() {
        String version = repository.latestVersion();
        if (version == null) throw new ApiException(503, "角色技能目录尚未就绪");
        return cache.get(version, () -> requireSnapshot(version));
    }

    @Transactional(readOnly = true)
    public ContentCatalog version(String version) {
        if (version == null || !version.matches("[a-f0-9]{64}") || !repository.exists(version))
            throw new ApiException(404, "角色技能版本不存在");
        return cache.get(version, () -> requireSnapshot(version));
    }

    @Transactional
    public ContentCatalog publish(ContentCatalog.Seed request) {
        ContentCatalog.Seed seed = normalize(request);
        // Validation of existing level ownership must run after the head lock; otherwise a
        // concurrent stale draft could remove a level introduced by another publication.
        String current = repository.lockHead();
        ContentCatalog previous = current == null ? null : repository.find(current);
        requireCompatibleChapters(seed, previous);
        return storeAndActivate(seed);
    }

    private ContentCatalog storeAndActivate(ContentCatalog.Seed seed) {
        String version = ContentCatalog.fingerprint(json, seed);
        ContentCatalog catalog = repository.find(version);
        if (catalog == null) {
            catalog = new ContentCatalog(3, version, seed.heroes(), seed.chapters(), seed.rules());
            repository.insert(catalog);
        }
        repository.activate(version);
        return catalog;
    }

    private ContentCatalog requireSnapshot(String version) {
        ContentCatalog result = repository.find(version);
        if (result == null) throw new ApiException(404, "角色技能版本不存在");
        return result;
    }

    private void requireCompatibleChapters(ContentCatalog.Seed seed, ContentCatalog previous) {
        if (previous == null || previous.schemaVersion() == 1) return;
        List<ContentCatalog.Chapter> before = previous.chapters();
        if (before == null || seed.chapters().size() < before.size()) invalid("不能删除已发布章节");
        for (int index = 0; index < before.size(); index++) {
            if (!before.get(index).id().equals(seed.chapters().get(index).id()))
                invalid("已发布章节ID及顺序不能改变；新章节请追加到末尾");
        }
        Map<Integer, String> chapterByLevel = new HashMap<>();
        for (ContentCatalog.Chapter chapter : seed.chapters()) {
            for (ContentCatalog.Level level : chapter.levels()) chapterByLevel.put(level.id(), chapter.id());
        }
        for (ContentCatalog.Chapter chapter : before) {
            for (ContentCatalog.Level level : chapter.levels()) {
                if (!chapter.id().equals(chapterByLevel.get(level.id())))
                    invalid("已发布关卡ID不能删除或改换所属章节，避免破坏玩家进度");
            }
        }
    }

    private ContentCatalog.Seed normalize(ContentCatalog.Seed input) {
        if (input == null || input.schemaVersion() != 3 || input.heroes() == null
                || input.heroes().isEmpty() || input.heroes().size() > 200) invalid("角色技能目录格式无效");
        ContentRuleValidator.validate(input.rules(), json);
        Set<String> heroIds = new HashSet<>();
        Set<String> skillIds = new HashSet<>();
        Set<String> handlerKeys = new HashSet<>();
        List<ContentCatalog.Hero> heroes = new ArrayList<>();
        for (ContentCatalog.Hero hero : input.heroes()) {
            if (hero == null) invalid("角色不能为空");
            identifier(hero.id(), 80);
            if (!heroIds.add(hero.id())) invalid("角色ID重复");
            text(hero.name(), 80, false); text(hero.enName(), 160, false); text(hero.title(), 160, false);
            text(hero.region(), 40, false); text(hero.role(), 80, false);
            if (hero.element() == null || !ELEMENTS.contains(hero.element()) || hero.gender() == null
                    || !Set.of("male", "female").contains(hero.gender())
                    || hero.maxHp() < 1 || hero.maxHp() > 20) invalid("角色元素、性别或体力上限无效");
            if (hero.skills() == null || hero.skills().isEmpty() || hero.skills().size() > 20) invalid("角色技能列表无效");
            List<ContentCatalog.Skill> skills = new ArrayList<>();
            for (ContentCatalog.Skill skill : hero.skills()) {
                if (skill == null) invalid("技能不能为空");
                identifier(skill.id(), 120); identifier(skill.handlerKey(), 120);
                if (!skillIds.add(skill.id())) invalid("技能ID重复");
                text(skill.name(), 80, false); text(skill.desc(), 16_384, false);
                if (!handlerKeys.add(skill.handlerKey())) invalid("技能执行器标识重复");
                if (skill.aliases().size() > 20) invalid("技能别名过多");
                for (String alias : skill.aliases()) {
                    identifier(alias, 120);
                    if (!handlerKeys.add(alias)) invalid("技能执行器或别名重复");
                }
                if (skill.type() == null || !SKILL_TYPES.contains(skill.type()) || skill.parameters() == null || skill.parameters().size() > 64)
                    invalid("技能类型或参数无效");
                for (Map.Entry<String, Integer> entry : skill.parameters().entrySet()) {
                    identifier(entry.getKey(), 80);
                    if (entry.getValue() == null || entry.getValue() < -1_000_000 || entry.getValue() > 1_000_000)
                        invalid("技能参数须为正负1000000以内的整数");
                }
                skills.add(skill);
            }
            String summary = hero.skillName() == null ? "" : hero.skillName();
            String description = hero.skillDesc() == null ? "" : hero.skillDesc();
            text(summary, 512, true); text(description, 16_384, true);
            heroes.add(new ContentCatalog.Hero(hero.id(), hero.name(), hero.enName(), hero.title(), hero.region(),
                    hero.element(), hero.maxHp(), hero.isGod(), hero.gender(), hero.role(), summary, description, skills));
        }
        List<ContentCatalog.Chapter> chapters = normalizeChapters(input.chapters(), heroIds);
        requireRuleBindings(heroes, chapters, input.rules());
        return new ContentCatalog.Seed(3, List.copyOf(heroes), chapters, input.rules());
    }

    private static void requireRuleBindings(List<ContentCatalog.Hero> heroes, List<ContentCatalog.Chapter> chapters, ContentCatalog.Rules rules) {
        if (!(rules.program().get("regions") instanceof List<?>)) invalid("数据库规则必须声明地区");
        List<?> regions = (List<?>) rules.program().get("regions");
        for (var hero : heroes) if (!regions.contains(hero.region())) invalid("角色地区未在数据库规则中声明");
        for (var chapter : chapters) if (!regions.contains(chapter.region())) invalid("章节地区未在数据库规则中声明");
        Object raw = rules.program().get("bindings");
        if (!(raw instanceof List<?> bindings) || ((List<?>) raw).size() != heroes.size()) invalid("角色与数据库规则绑定不完整");
        List<?> bindings = (List<?>) raw;
        for (int index = 0; index < heroes.size(); index++) {
            ContentCatalog.Hero hero = heroes.get(index);
            if (!(bindings.get(index) instanceof Map<?, ?>)) invalid("数据库角色绑定格式无效");
            Map<?, ?> binding = (Map<?, ?>) bindings.get(index);
            if (!hero.id().equals(binding.get("heroId")) || !hero.name().equals(binding.get("name"))
                    || !hero.enName().equals(binding.get("enName")) || !Boolean.valueOf(hero.isGod()).equals(binding.get("isGod"))
                    || !(binding.get("skills") instanceof List<?>) || ((List<?>) binding.get("skills")).size() != hero.skills().size()) invalid("角色与数据库规则不兼容");
            List<?> skillRules = (List<?>) binding.get("skills");
            for (int number = 0; number < hero.skills().size(); number++) {
                ContentCatalog.Skill skill = hero.skills().get(number);
                if (!(skillRules.get(number) instanceof Map<?, ?>)) invalid("技能规则绑定格式无效");
                Map<?, ?> rule = (Map<?, ?>) skillRules.get(number);
                if (!skill.id().equals(rule.get("id")) || !skill.name().equals(rule.get("name")) || !skill.handlerKey().equals(rule.get("handlerKey"))
                        || !skill.type().equals(rule.get("kind")) || !skill.aliases().equals(rule.get("aliases"))
                        || !(rule.get("parameters") instanceof Map<?, ?>) || !skill.parameters().keySet().equals(((Map<?, ?>) rule.get("parameters")).keySet())) invalid("技能与数据库规则不兼容");
                Map<?, ?> ranges = (Map<?, ?>) rule.get("parameters");
                for (var parameter : skill.parameters().entrySet()) {
                    if (!(ranges.get(parameter.getKey()) instanceof Map<?, ?>)) invalid("技能参数范围格式无效");
                    Map<?, ?> range = (Map<?, ?>) ranges.get(parameter.getKey());
                    if (!(range.get("min") instanceof Number) || !(range.get("max") instanceof Number)) invalid("技能参数范围必须为数字");
                    double min = ((Number) range.get("min")).doubleValue(), max = ((Number) range.get("max")).doubleValue();
                    if (min != Math.rint(min) || max != Math.rint(max) || min > max || parameter.getValue() < min || parameter.getValue() > max) invalid("技能参数超过数据库规则范围");
                }
            }
        }
    }

    private static List<ContentCatalog.Chapter> normalizeChapters(List<ContentCatalog.Chapter> input, Set<String> heroIds) {
        if (input == null || input.isEmpty() || input.size() > 100) invalid("章节目录须包含1至100个章节");
        Set<String> chapterIds = new HashSet<>();
        Set<Integer> levelIds = new HashSet<>();
        List<ContentCatalog.Chapter> chapters = new ArrayList<>();
        for (ContentCatalog.Chapter chapter : input) {
            if (chapter == null) invalid("章节不能为空");
            safeChapterIdentifier(chapter.id());
            safeChapterIdentifier(chapter.cssClass());
            if (!chapterIds.add(chapter.id())) invalid("章节ID重复");
            text(chapter.name(), 160, false); text(chapter.nameEn(), 160, false);
            text(chapter.region(), 40, false); text(chapter.desc(), 16_384, true);
            if (chapter.requiredLevel() < 1 || chapter.requiredLevel() > 60
                    || chapter.requiredStars() < 0 || chapter.requiredStars() > 999_999)
                invalid("章节解锁等级须为1至60，前置星数须为0至999999");
            if (chapters.isEmpty() && chapter.requiredStars() != 0) invalid("第一章不能要求前置章节星数");
            if (chapter.levels() == null || chapter.levels().size() > 1000
                    || chapter.placeholder() != chapter.levels().isEmpty())
                invalid("占位章节必须没有关卡，正式章节必须包含关卡");
            if (!chapter.placeholder() && !chapters.isEmpty()
                    && chapter.requiredStars() > chapters.getLast().levels().size() * 3)
                invalid("正式章节的前置星数不能超过上一章可获得的最大星数");
            List<ContentCatalog.Level> levels = new ArrayList<>();
            for (ContentCatalog.Level level : chapter.levels()) {
                if (level == null) invalid("关卡不能为空");
                if (level.id() < 1 || level.id() > 999_999 || !levelIds.add(level.id())) invalid("关卡ID须为不重复的1至999999整数");
                if (levelIds.size() > 1000) invalid("关卡总数不能超过1000，以便完整同步玩家星级");
                text(level.name(), 200, false);
                if (level.allyCount() < 1 || level.allyCount() > 8 || level.enemyCount() < 1 || level.enemyCount() > 8
                        || level.allyCount() + level.enemyCount() > 8)
                    invalid("敌我双方人数须为正整数，总人数不能超过8人");
                List<String> enemies = validateHeroReferences(level.enemyHeroes(), heroIds, "敌方阵容");
                if (enemies.size() != level.enemyCount()) invalid("敌方人数与敌方阵容数量不一致");
                List<String> banned = validateHeroReferences(level.bannedHeroes(), heroIds, "禁选角色");
                if (heroIds.size() - banned.size() < level.allyCount()) invalid("可选角色数量不足以组成友方阵容");
                Set<String> orderIds = new HashSet<>(enemies);
                orderIds.add("main");
                for (int index = 1; index < level.allyCount(); index++) orderIds.add("ally" + index);
                if (level.turnOrder() == null || level.turnOrder().size() != level.allyCount() + level.enemyCount()
                        || new HashSet<>(level.turnOrder()).size() != level.turnOrder().size()
                        || !orderIds.equals(new HashSet<>(level.turnOrder())))
                    invalid("关卡座次须恰好包含主将、每位副将和每位敌将各一次");
                String description = level.description() == null ? "" : level.description();
                text(description, 16_384, true);
                levels.add(new ContentCatalog.Level(level.id(), level.name(), level.enemyCount(), level.allyCount(),
                        enemies, List.copyOf(level.turnOrder()), banned, description));
            }
            chapters.add(new ContentCatalog.Chapter(chapter.id(), chapter.name(), chapter.nameEn(), chapter.region(),
                    chapter.cssClass(), chapter.desc(), chapter.requiredLevel(), chapter.requiredStars(), chapter.placeholder(), levels));
        }
        return List.copyOf(chapters);
    }

    private static List<String> validateHeroReferences(List<String> ids, Set<String> heroIds, String label) {
        if (ids == null || ids.size() > heroIds.size()) invalid(label + "无效");
        Set<String> seen = new HashSet<>();
        for (String heroId : ids) {
            if (heroId == null || !heroIds.contains(heroId) || !seen.add(heroId)) invalid(label + "包含未知或重复角色");
        }
        return List.copyOf(ids);
    }

    private static void safeChapterIdentifier(String value) {
        if (value == null || !value.matches("[a-z][a-z0-9_-]{0,79}")) invalid("章节及样式标识须为安全的英文字母、数字、下划线或连字符");
    }

    private static void identifier(String value, int limit) {
        // Published identifiers must also fit the browser/game-server catalog validator.
        if (value == null || value.length() > Math.min(limit, 96) || !value.matches("[a-zA-Z][a-zA-Z0-9_.-]*"))
            invalid("角色、技能或参数标识无效");
    }

    private static void text(String value, int limit, boolean blankAllowed) {
        if (value == null || value.length() > limit || (!blankAllowed && value.isBlank())) invalid("角色或技能文本无效或过长");
    }

    private static void invalid(String reason) {
        throw new ApiException(400, reason);
    }
}
