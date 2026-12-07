package com.genshincard.account;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import tools.jackson.databind.json.JsonMapper;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.*;

@Service
class AccountService {
    private final AccountRepository repository;
    private final JsonMapper json;
    private final AccountProfileCache profileCache;
    private final ContentCatalogService contentCatalog;
    private final String gameServiceKey;
    private final Duration sessionTtl;
    private final BCryptPasswordEncoder passwords = new BCryptPasswordEncoder(12);
    private final SecureRandom random = new SecureRandom();
    private static final Set<String> ROLES = Set.of("Monarch", "Minister", "Rebel", "Traitor");
    private static final String PREHASHED_BCRYPT = "{bcrypt-sha256}";

    AccountService(AccountRepository repository, JsonMapper json, AccountProfileCache profileCache, ContentCatalogService contentCatalog,
                   @Value("${app.game-service-key}") String gameServiceKey,
                   @Value("${app.session-ttl}") Duration sessionTtl) {
        if (gameServiceKey == null || gameServiceKey.isBlank()) throw new IllegalStateException("GAME_SERVICE_KEY 必须设置；请使用项目启动脚本");
        if (sessionTtl.isZero() || sessionTtl.isNegative()) throw new IllegalStateException("ACCOUNT_SESSION_TTL 必须大于零");
        this.repository = repository;
        this.json = json;
        this.profileCache = profileCache;
        this.contentCatalog = contentCatalog;
        this.gameServiceKey = gameServiceKey;
        this.sessionTtl = sessionTtl;
    }

    @Transactional
    public Map<String, Object> signup(String name, String password) {
        String normalized = normalizedName(name);
        checkPassword(password);
        AccountData account = new AccountData(UUID.randomUUID().toString(), normalized,
                passwords.encode(password), normalized, "", 0, System.currentTimeMillis(),
                new LinkedHashMap<>(), new LinkedHashMap<>(), emptyStats());
        try {
            repository.insert(account);
        } catch (DuplicateKeyException e) {
            throw new ApiException(409, "该名称已被注册");
        }
        return loginResult(account);
    }

    @Transactional
    public Map<String, Object> login(String name, String password) {
        String normalized = normalizedName(name);
        if (password == null || password.length() < 3 || password.length() > 1024)
            throw new ApiException(400, "密码格式无效");
        AccountData account = repository.findByName(normalized, true);
        if (account == null) throw new ApiException(401, "账号或密码错误");
        boolean legacy = account.passwordHash().matches("[a-fA-F0-9]{64}");
        boolean prehashed = account.passwordHash().startsWith(PREHASHED_BCRYPT);
        if (!legacy && !prehashed) checkPassword(password);
        boolean correct = legacy
                ? MessageDigest.isEqual(sha256(password).getBytes(StandardCharsets.US_ASCII), account.passwordHash().toLowerCase(Locale.ROOT).getBytes(StandardCharsets.US_ASCII))
                : prehashed
                    ? passwords.matches(sha256(password), account.passwordHash().substring(PREHASHED_BCRYPT.length()))
                    : passwords.matches(password, account.passwordHash());
        if (!correct) throw new ApiException(401, "账号或密码错误");
        if (legacy) {
            // Upgrade only after a successful verification; the source JSON file is never modified.
            // Old Node accounts allowed passwords longer than BCrypt's 72-byte limit.
            // Give those hashes an explicit format tag so future logins use the same prehash.
            String upgraded = password.getBytes(StandardCharsets.UTF_8).length > 72
                    ? PREHASHED_BCRYPT + passwords.encode(sha256(password)) : passwords.encode(password);
            account = account.withPassword(upgraded);
            repository.update(account);
        }
        return loginResult(account);
    }

    private Map<String, Object> loginResult(AccountData account) {
        byte[] bytes = new byte[32];
        random.nextBytes(bytes);
        String token = HexFormat.of().formatHex(bytes);
        repository.createSession(sha256(token), account.id(), System.currentTimeMillis() + sessionTtl.toMillis());
        return Map.of("success", true, "account", view(account), "token", token);
    }

    @Transactional(readOnly = true)
    public Map<String, Object> profile(String authorization) {
        // Cached profiles never grant access: session expiry and logout remain authoritative in SQL.
        String accountId = authenticatedAccountId(authorization);
        // A caller can join this read method to an outer write transaction. Never publish its
        // uncommitted row (or hide its own changes behind a cache hit) to other requests.
        if (TransactionSynchronizationManager.isActualTransactionActive()
                && !TransactionSynchronizationManager.isCurrentTransactionReadOnly()) {
            return Map.of("success", true, "account", view(requireAccount(accountId, false)));
        }
        Map<String, Object> profile = profileCache.get(accountId, () -> view(requireAccount(accountId, false)));
        return Map.of("success", true, "account", profile);
    }

    @Transactional
    public void logout(String authorization) {
        String token = bearer(authorization);
        repository.revoke(sha256(token));
    }

    @Transactional
    public Map<String, Object> updateProfile(String authorization, String nickname, String avatar) {
        AccountData account = authenticated(authorization, true);
        String nextNickname = nickname == null ? account.nickname() : nickname.trim();
        if (nextNickname.isEmpty() || nextNickname.length() > 12) throw new ApiException(400, "昵称长度应为1至12个字符");
        if (avatar != null && avatar.length() > 262144) throw new ApiException(400, "头像数据过大");
        AccountData changed = account.withProfile(nextNickname, avatar == null ? account.avatar() : avatar);
        repository.update(changed);
        evictProfileAfterCommit(account.id());
        return Map.of("success", true, "account", view(changed));
    }

    @Transactional
    public void saveSettings(String authorization, Map<String, Object> settings) {
        if (settings == null || settings.size() > 64 || json.writeValueAsString(settings).length() > 16384)
            throw new ApiException(400, "设置数据无效或过大");
        if (settings.keySet().stream().anyMatch(k -> k.isBlank() || k.length() > 64 || k.equals("__proto__") || k.equals("constructor") || k.equals("prototype")))
            throw new ApiException(400, "设置字段无效");
        AccountData account = authenticated(authorization, true);
        account.settings().putAll(settings);
        if (account.settings().size() > 64 || json.writeValueAsString(account.settings()).length() > 16384)
            throw new ApiException(400, "设置总量过大");
        repository.update(account);
        evictProfileAfterCommit(account.id());
    }

    public void requireGameService(String supplied) {
        if (supplied == null || !MessageDigest.isEqual(supplied.getBytes(StandardCharsets.UTF_8), gameServiceKey.getBytes(StandardCharsets.UTF_8)))
            throw new ApiException(403, "游戏服务认证失败");
    }

    @Transactional
    public Map<String, Object> settle(String accountId, int amount, String operationId, String role, Boolean won) {
        if (operationId == null || !operationId.matches("[A-Za-z0-9_.:-]{1,128}")) throw new ApiException(400, "结算操作编号无效");
        if (amount < 0 || amount > 100000) throw new ApiException(400, "经验值应为0至100000的整数");
        if (role != null && (!ROLES.contains(role) || won == null)) throw new ApiException(400, "对局身份或胜负无效");
        AccountData account = repository.findById(accountId, true);
        if (account == null) throw new ApiException(404, "账号不存在");
        String requestHash = sha256(amount + ":" + role + ":" + won);
        Map<String, Object> previous = repository.previousOperation(accountId, operationId, requestHash);
        if (previous != null) return previous;
        int oldLevel = LevelProgress.of(account.exp()).level();
        AccountData changed = account.withExp(Math.min(LevelProgress.MAX_EXP, account.exp() + amount));
        int newLevel = LevelProgress.of(changed.exp()).level();
        if (role != null) {
            increment(changed.stats(), "totalGames", 1);
            if (won) increment(changed.stats(), "totalWins", 1);
            @SuppressWarnings("unchecked")
            Map<String, Object> roleStats = (Map<String, Object>) changed.stats().get(role.toLowerCase(Locale.ROOT));
            increment(roleStats, "games", 1);
            if (won) increment(roleStats, "wins", 1);
        }
        repository.update(changed);
        Map<String, Object> result = Map.of("success", true, "oldLevel", oldLevel, "newLevel", newLevel,
                "totalExp", changed.exp(), "leveledUp", newLevel > oldLevel);
        repository.rememberOperation(accountId, operationId, requestHash, result);
        evictProfileAfterCommit(accountId);
        return result;
    }

    /** Only the authoritative game service submits this command; clients cannot award stars. */
    @Transactional
    public Map<String, Object> settlePve(String accountId, int amount, String operationId,
                                       int levelId, String contentVersion, int stars) {
        if (operationId == null || !operationId.matches("[A-Za-z0-9_.:-]{1,128}")) throw new ApiException(400, "结算操作编号无效");
        if (amount < 0 || amount > 100000) throw new ApiException(400, "经验值应为0至100000的整数");
        if (levelId < 1 || stars < 0 || stars > 3) throw new ApiException(400, "关卡或星级无效");
        if (contentVersion == null || !contentVersion.matches("[a-f0-9]{64}")) throw new ApiException(400, "对局内容版本无效");
        AccountData account = repository.findById(accountId, true);
        if (account == null) throw new ApiException(404, "账号不存在");
        String requestHash = sha256("pve:" + amount + ":" + levelId + ":" + contentVersion + ":" + stars);
        Map<String, Object> previous = repository.previousOperation(accountId, operationId, requestHash);
        if (previous != null) return previous;

        // A live match is pinned to its own published snapshot, even after newer content exists.
        ContentCatalog catalog = contentCatalog.version(contentVersion);
        if (catalog.schemaVersion() != 3 || catalog.chapters() == null)
            throw new ApiException(400, "对局内容版本不支持PVE结算");
        boolean validLevel = catalog.chapters().stream().filter(chapter -> !chapter.placeholder())
                .flatMap(chapter -> chapter.levels().stream()).anyMatch(level -> level.id() == levelId);
        if (!validLevel) throw new ApiException(400, "关卡不属于本局已发布内容");

        int oldLevel = LevelProgress.of(account.exp()).level();
        AccountData changed = account.withExp(Math.min(LevelProgress.MAX_EXP, account.exp() + amount));
        if (stars > 0) changed.pveStars().merge(Integer.toString(levelId), stars, Math::max);
        int newLevel = LevelProgress.of(changed.exp()).level();
        repository.update(changed);
        Map<String, Object> result = Map.of("success", true, "oldLevel", oldLevel, "newLevel", newLevel,
                "totalExp", changed.exp(), "leveledUp", newLevel > oldLevel,
                "pveStars", new LinkedHashMap<>(changed.pveStars()));
        repository.rememberOperation(accountId, operationId, requestHash, result);
        evictProfileAfterCommit(accountId);
        return result;
    }

    private static void increment(Map<String, Object> map, String key, int amount) {
        map.put(key, ((Number) map.getOrDefault(key, 0)).longValue() + amount);
    }

    private AccountData authenticated(String authorization, boolean lock) {
        return requireAccount(authenticatedAccountId(authorization), lock);
    }

    private String authenticatedAccountId(String authorization) {
        String id = repository.sessionAccount(sha256(bearer(authorization)));
        if (id == null) throw new ApiException(401, "登录已失效，请重新登录");
        return id;
    }

    private AccountData requireAccount(String id, boolean lock) {
        AccountData account = repository.findById(id, lock);
        if (account == null) throw new ApiException(401, "登录已失效，请重新登录");
        return account;
    }

    private void evictProfileAfterCommit(String accountId) {
        // Deleting before commit would allow another reader to cache the old SQL row again.
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                @Override
                public void afterCommit() {
                    profileCache.evict(accountId);
                }
            });
        } else {
            profileCache.evict(accountId);
        }
    }

    private static String bearer(String header) {
        if (header == null || !header.startsWith("Bearer ") || !header.substring(7).matches("[a-f0-9]{64}")) throw new ApiException(401, "请先登录");
        return header.substring(7);
    }

    static String normalizedName(String name) {
        if (name == null || name.trim().isEmpty() || name.trim().length() > 12) throw new ApiException(400, "名称长度应为1至12个字符");
        return name.trim();
    }

    private static void checkPassword(String password) {
        if (password == null || password.length() < 3 || password.getBytes(StandardCharsets.UTF_8).length > 72)
            throw new ApiException(400, "密码至少3位，UTF-8编码后不能超过72字节");
    }

    static String sha256(String value) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private Map<String, Object> view(AccountData account) {
        LevelProgress progress = LevelProgress.of(account.exp());
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("id", account.id()); result.put("name", account.name());
        result.put("nickname", account.nickname()); result.put("avatar", account.avatar());
        result.put("level", progress.level()); result.put("exp", account.exp()); result.put("createdAt", account.createdAt());
        result.put("currentLevelExp", progress.currentExp()); result.put("nextLevelExp", progress.nextExp());
        result.put("pveStars", account.pveStars()); result.put("settings", account.settings()); result.put("stats", account.stats());
        return result;
    }

    static Map<String, Object> emptyStats() {
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("totalGames", 0); result.put("totalWins", 0);
        for (String role : List.of("monarch", "minister", "rebel", "traitor")) {
            Map<String, Object> values = new LinkedHashMap<>();
            values.put("games", 0); values.put("wins", 0);
            result.put(role, values);
        }
        return result;
    }
}
