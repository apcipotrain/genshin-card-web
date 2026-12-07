# Java 后端使用指南

> 按当前源码核对：2026-12-07。本文解释账号、角色技能和关卡内容服务的代码和配置；安装步骤见[使用文档](使用文档.md)，请求字段见[接口文档](接口文档.md)。

## Java 在本项目中负责什么

项目有三个独立进程：浏览器页面、Node.js 游戏服务和 Java 账号／内容服务。Java 使用 Spring Boot 组织 HTTP 接口、业务处理和数据库访问，负责注册登录、资料、设置、PVE 星级、经验、PVP 战绩，以及角色、技能、章节和关卡配置的持久化与版本发布。

```text
网页 src/ ── Socket.IO ──> server/index.ts
                              │
                       AccountApiClient
                              │ HTTP
                              ▼
AccountController → AccountService → AccountRepository → H2
                         └─ AccountProfileCache → Redis
```

网页的账号操作当前主要沿 Socket.IO 转到 Java；Vite 同时将 `/api` 代理到 Java，便于同源访问。正式 PVE 与 PVP 都由 Node.js 的 `GameHost` 执行共享核心，浏览器提交选择并显示状态。回合循环、出牌响应、技能和伤害结算都不在 Java 服务里；Java 接收可信游戏服务的完成命令，并负责原子持久化。

## 启动与检查

在项目根目录的 PowerShell 中确认 `java -version`、`mvn -version`、`node -v` 可用。项目按 JDK 21 编译，Node.js 需要支持 `--import`（18.19 或以上）。脚本会从 `JAVA_HOME`、`MAVEN_HOME` 或 `PATH` 找工具。

```powershell
npm install
npm run content:import   # 首次使用或旧目录升级，先停止旧 Java 服务
npm start
```

| 服务 | 默认地址 |
|---|---|
| 网页 | `http://localhost:3000` |
| Node.js / Socket.IO | `http://localhost:3457` |
| Java 账号接口 | `http://127.0.0.1:8080` |

首次构建会下载 Maven 依赖。启动器先打包 Java，再启动三个服务；游戏服务等待 `/api/health` 返回就绪。`Ctrl+C` 停止启动器管理的服务，某个子服务退出也会使其他子服务停止。

```powershell
npm run backend          # 构建并运行 Java，运行任务跳过测试
npm run server           # 等待 Java 就绪，再启动游戏服务
npm run dev              # 网页开发服务器
npm run backend:test     # 运行 Java 测试
npm run backend:package  # 执行测试并打包
```

单独运行前三条命令时各使用一个终端。`npm start` 和 `npm run backend` 会初始化本地内部服务密钥；随后 `npm run server` 可以读取同一文件。

## 文件应该按什么顺序读

Java 包目录是 `java-backend/src/main/java/com/genshincard/account/`。

| 文件 | 作用 | 建议先看 |
|---|---|---|
| `AccountApplication.java` | Spring Boot 启动入口 | `main` 与应用注解 |
| `AccountController.java` | 定义 HTTP 路径、输入结构和请求参数 | `Credentials`、`login`、`account` |
| `AccountService.java` | 密码验证、会话、资料更新、星级与事务结算 | `login`、`profile`、`evictProfileAfterCommit`、`settle`、`settlePve` |
| `AccountRepository.java` | 使用 `JdbcTemplate` 执行参数化 SQL | `findByName`、`createSession`、`findById` |
| `AccountProfileCache.java` | Redis 公开资料缓存、TTL、失效与故障回源 | `get`、`evict`、三个 Lua 脚本 |
| `ContentCatalog.java` | 角色、技能、种子与已发布目录的数据结构 | 稳定 ID、`handlerKey`、参数 |
| `ContentCatalogController.java`、`ContentCatalogService.java` | 公开读取、内部发布、校验和事务 | `latest`、指定版本、发布 |
| `ContentCatalogRepository.java` | 内容表与版本快照的 JDBC 存储 | 当前版本指针与行锁 |
| `ContentCatalogImporter.java`、`ContentCatalogCache.java` | 显式导入／正常启动检查、按不可变版本缓存 | 维护命令与正常读取的区别 |
| `AccountData.java` | 数据库账号对应的 Java `record` | 字段与 `withProfile`、`withExp` |
| `LevelProgress.java` | 根据累计经验计算等级和本级进度 | `cost`、`of` |
| `LegacyAccountImporter.java` | 启动时单向导入旧 JSON 账号 | `run`、`importRows` |
| `ApiException.java`、`ApiErrorHandler.java` | 将业务错误、参数错误和系统异常转为 JSON 响应 | HTTP 状态码与 `reason` |

资源目录中，`application.properties` 管配置，`schema.sql` 创建账号表，`content-schema.sql` 创建内容和规则程序表。完整离线数据位于项目根目录 `content/bootstrap/catalog.json`，不打进生产 jar，仅供显式维护命令和测试读取。`src/test/java/` 放测试；`target/` 是 Maven 产物。

## 用登录功能串起各层

以网页登录为例：

1. `LoginPage` 通过 `SocketManager` 发送 `login`。
2. `server/index.ts` 调用 `AccountApiClient.login`，请求 Java 的 `POST /api/auth/login`。
3. `AccountController` 接收 JSON，`@Valid` 先检查输入结构，然后调用 `AccountService.login`。
4. Service 规范化名称，通过 Repository 查询账号并验证密码；失败时抛出 `ApiException`。
5. 成功后生成随机 Token，数据库只保存 Token 的 SHA-256 摘要和到期时间。
6. Java 返回账号公开视图与 Token；Node.js 发出 `login_result` 和 `logged_in`，建立当前连接与账号的映射。

这里的 Controller 负责“怎样接收请求”，Service 负责“业务规则是什么”，Repository 负责“怎样执行 SQL”。Service 使用构造函数取得依赖，Spring 创建并连接这些对象。

## 数据库与认证

默认使用 H2 文件数据库，脚本从 `java-backend/` 目录运行 Java，因此默认文件位于 `java-backend/data/`。启动时执行 `schema.sql` 与 `content-schema.sql`，无需单独安装数据库；当前没有 MySQL 或 ORM 实体映射。

| 表 | 保存内容 |
|---|---|
| `accounts` | 名称、密码哈希、昵称、头像、累计经验，以及 JSON 格式的设置、星级和统计 |
| `account_sessions` | Token 摘要、账号 ID、到期时间 |
| `account_operations` | 账号与结算操作编号、请求摘要、第一次结算结果 |

新密码用 BCrypt（成本参数 12）保存。注册密码至少 3 个字符，UTF-8 编码后不超过 72 字节。登录 Token 为 32 字节随机值的十六进制文本，默认有效期 7 天；登出撤销当前 Token。认证通过 `Authorization: Bearer <token>` 完成，不是 JWT。

旧 `server/accounts.json` 仅作为导入源，正常业务写入 H2。导入按账号 ID 或名称跳过已有记录，保留源文件。旧 SHA-256 密码在登录成功后升级为 BCrypt；超过 72 字节的旧密码使用带格式标识的 SHA-256 预处理后再 BCrypt，以兼容旧账号。

## PVP 结算为什么可以重试

`AccountService.settle` 使用 `@Transactional`，Repository 对账号行执行 `SELECT ... FOR UPDATE`。同一事务中完成经验、胜负统计和操作记录写入，避免并发请求覆盖同一账号的数据。

结算命令包含 `operationId`。数据库以 `(account_id, operation_id)` 为主键：同编号同参数返回第一次结果，不重复加经验；同编号改参数返回 HTTP 409。`totalExp` 在响应中表示结算后的累计经验。

Node.js 的 `PvpSettlementQueue` 将未确认命令保存在 `.runtime/pvp-settlements.json`，启动和后台重试会继续提交。每条命令包含账号 ID、经验、身份、胜负和操作编号，不包含玩家 Token。内部接口使用单独的 `X-Game-Service-Key`，网页不需要这个密钥。

## PVE 如何可信结算

正式 PVE 的状态保存在 Node.js，不由浏览器上传胜负或奖励。`PveMatchService` 先读取 Java 账号进度与已发布目录，检查解锁条件，在服务器生成候选并保存选将步骤；完成选将后使用 `GameHost` 执行本局数据库规则。终局按友方阵亡人数评为 3／2／1 星，失败为 0 星；正常完成沿用 20 点基础经验，提前退出或异常中止不发奖。

```text
PveMatchService.finish（可信终局）
  → PveSettlementQueue（先持久化命令）
  → AccountApiClient.settlePVE
  → POST /internal/accounts/{id}/pve-result
  → AccountService.settlePve（事务、账号行锁）
  → 经验 + 最高星级 + account_operations
  → 提交后失效资料缓存，返回确认结果
```

内部请求携带 `X-Game-Service-Key` 和 `{ amount, operationId, levelId, contentVersion, stars }`。`contentVersion` 使用本局固定版本，Java 验证这个历史快照中存在该正式关卡，因此发布新内容不会阻止旧局结算。账号行锁串行化同一账号的并发更新；事务保证经验、星级和账本同时提交或回滚；操作编号和请求摘要保证重试不重复发奖，同编号改参数返回 409。这三者分别处理并发、部分成功与重复请求。

`PveSettlementQueue` 将已完成但未确认的命令保存在 `.runtime/pve-settlements.json`，启动和后台重试继续提交。Java 暂不可用时网页显示待结算；确认后读取账号进度。公开 `PUT /api/account/pve-stars` 返回 403，Socket `save_pve_stars`／`add_exp` 返回失败，浏览器不能直接提高星级或经验。星级展示只取当前账号的服务端确认记录，不再与旧全局 `localStorage` 星级合并。

结算队列可以恢复未确认命令，PVE/PVP 活动对局仍是进程内状态；已有 60 秒断线恢复和原 15 秒操作时限，尚不能在游戏服务重启后恢复牌局。Java 不重放每张牌，而是信任经过服务密钥认证的游戏服务，不能把内部密钥提供给客户端。

## Redis 资料缓存

Redis 在这里保存可以从数据库重新生成的资料副本。H2 仍是持久化来源，会话、密码校验、经验结算和结算去重仍由数据库处理。本节介绍 `GET /api/account` 的资料读取；角色目录另按不可变版本缓存，见下文。房间、回合、排行榜和登录认证没有迁到 Redis。

### 先运行起来

安装并启动 Docker Desktop，在项目根目录执行：

```powershell
npm run redis:start        # 拉取官方镜像，后台启动并等待健康检查
npm run redis:status
npm start
```

`compose.yaml` 固定使用官方 `redis:7.4.12-alpine` 镜像，只绑定 `127.0.0.1:6379`。开发实例无密码，仅供本机使用；连接自己的实例时可配置用户名和密码。缓存内存上限 128 MB，采用 `allkeys-lru`，关闭 RDB 和 AOF；容器停止或重建后由下次查询回填。`npm start` 不管理这个容器，停应用后可执行 `npm run redis:stop`；删除本项目容器和网络用 `docker compose down`。

### 一次查询怎样经过缓存

1. Controller 收到 `GET /api/account`，Service 先将 Token 求 SHA-256，查询 `account_sessions`，确认会话尚未过期或撤销。
2. 取得账号 ID 后调用 `AccountProfileCache.get(id, loader)`，通过 `StringRedisTemplate` 执行 Lua 读取资料。
3. 命中时用 Jackson 将 JSON 还原为公开资料 Map，返回响应，省掉 `accounts` 查询和资料组装。**会话查询依然存在，因此不是一次 SQL 都不执行。**
4. 未命中、JSON 损坏或字段不完整时，执行 loader：查询 H2、调用 `view()` 组装公开字段，再尝试写入 Redis，默认存活 5 分钟。

这就是 Cache Aside：应用按需读缓存，未命中回数据库，再填缓存。我们显式使用模板而没有给整个 `profile` 加 `@Cacheable`，是为了让认证始终执行，并明确处理失效时机、并发与降级。Spring Boot 的 Redis starter 提供 Lettuce 连接客户端；`StringRedisTemplate` 使用字符串键值，JSON 的序列化由项目自己的 Jackson 负责。

缓存键有两个，例如账号 ID 为 `abc`：

```text
gc:account-profile:v1:{abc}:data         # 公开资料 JSON，默认 TTL 300 秒
gc:account-profile:v1:{abc}:generation   # UUID 版本标识，默认 TTL 360 秒
```

`v1` 表示缓存结构版本；`{abc}` 是 Redis hash tag，使同一账号的两个键在 Cluster 中处于同一槽位，Lua 可一起处理。当前 Compose 仍是单节点 Redis。缓存字段与公开 `account` 完全对应，不序列化包含密码哈希的 `AccountData`，也不缓存登录 Token 或内部服务密钥。

### 修改后为什么删除缓存

`updateProfile`、`saveSettings`、`saveStars` 和 `settle` 仍从数据库读取并锁定账号行，再写入数据库。Service 注册 `TransactionSynchronization.afterCommit`，只有事务成功提交才调用 `evict`，更新 generation 并删除资料。下一次读会回源取得新值。

如果其他业务把 `profile` 加入一个尚未提交的外层写事务，它会直接读取数据库并跳过缓存，既能读到本事务刚修改的值，也不会把可能随后回滚的数据发布到 Redis。

如果先删缓存再提交，其他请求可能在提交前读到旧数据库值，又把旧值缓存起来。放到提交后失效，事务回滚也不会误删已提交数据的缓存。重复结算的提前返回没有修改数据，不需要再次失效。

另外，普通“查库再回填”仍有竞争：请求 A 未命中并开始读取旧值，请求 B 修改并提交，然后 A 才尝试写缓存。缓存层通过三段 Lua 缩小这个问题：

- `READ` 原子读取 generation 和资料；版本键缺失时生成新 UUID，同时丢弃可能残留的旧资料。
- `EVICT` 原子替换 generation 并删除资料。
- `FILL` 只有在 generation 与 A 开始时相同的情况下才回填；B 已修改版本时，A 的旧回填被拒绝。

generation 比资料多存活 1 分钟，成功回填时续期；UUID 避免键删除再创建后重复使用同一个版本号。这个保护针对正常时长的并发请求，不是数据库与 Redis 之间的分布式事务。

### Redis 停了会怎样

连接与命令超时配置为 300 ms；缓存异常被捕获后直接查询数据库，数据库异常仍照常向上传递。失败后 10 秒内跳过 Redis，之后再尝试连接；简要警告最多每 30 秒输出一次，不输出账号资料或 Token。

故障期间的数据库更新可以成功，不能成功执行的缓存失效也不会撤销已提交事务。**因此这里提供最终一致性：Redis 恢复后，未能失效的旧资料可能继续存在，直到资料 TTL 到期。**不以此缓存承担扣款、鉴权或经验去重判定，也不声称解决所有超长事务、缓存集中失效或高并发击穿问题。

### 怎样观察和验证

```powershell
# 先让测试使用真实 Redis
npm run backend:test:redis

# 看 key 和 TTL；用实际测试账号 ID 替换 abc
docker compose exec redis redis-cli --scan --pattern 'gc:account-profile:v1:*'
docker compose exec redis redis-cli TTL 'gc:account-profile:v1:{abc}:data'
```

真实集成测试使用独立 H2 内存库与 UUID 测试账号，只清理这些账号的缓存键，不执行 `FLUSHDB`。普通 `npm run backend:test` 无需 Docker：缓存逻辑用 mock 测试，另有不可连接端口验证真实连接失败后的数据库回退。可选集成测试覆盖缓存命中、提交与回滚、失效、TTL、登出／过期认证和旧回填竞态。

学习时先看 `AccountService.profile` 如何传入 loader，再看缓存的 `get`；接着读一个修改资料接口和 `evictProfileAfterCommit`，最后读 Lua 与并发集成测试。这样可以先理解业务数据流，再理解并发保护。

原理参考：[Redis Cache Aside](https://redis.io/docs/latest/develop/use-cases/cache-aside/)、[Spring StringRedisTemplate](https://docs.spring.io/spring-data/redis/reference/api/java/org/springframework/data/redis/core/StringRedisTemplate.html)、[Spring 事务提交回调](https://docs.spring.io/spring-framework/docs/current/javadoc-api/org/springframework/transaction/support/TransactionSynchronization.html#afterCommit())。

## 角色与全部技能入库

角色基础资料、全部技能的说明／绑定／参数，以及实际条件、数值、选牌、费用和结算规则都保存在 H2。`heroes.ts` 和 `SkillCatalog.ts` 只查询数据库快照；原技能、伤害、回合、距离与 AI 模块已改为类型和通用分派，由 `RuleVM` 解释数据库规则程序。完整结构和阅读顺序见 [数据库规则说明](数据库规则说明.md)，角色说明见 [技能手册](技能手册.md)。

同一个目录包含 9 个章节、35 个初始关卡，结构版本为 `schemaVersion: 3`。章节名称、介绍、地区、开放状态、等级／星级门槛，以及关卡敌我人数、敌将、禁选与行动顺序均入库。`src/data/PVELevels.ts` 仅查询加载后的目录并处理星级辅助逻辑。

### 表与首次初始化

| 表 | 作用 |
|---|---|
| `content_versions` | 不可变目录的版本号、发布时间与完整 JSON 快照 |
| `heroes` | 按目录版本保存角色基础资料 |
| `skills` | 按目录版本保存技能说明、类型、处理器与参数 JSON |
| `hero_skills` | 按版本关联角色和技能，保留展示顺序 |
| `pve_chapters` | 按版本保存章节介绍、地区、样式标识、解锁条件与开放状态 |
| `pve_levels` | 按版本保存关卡 ID、所属章节、名称、说明和敌我人数 |
| `pve_level_enemy_heroes`、`pve_level_banned_heroes` | 同版本角色引用，分别保存敌将和禁选顺序 |
| `pve_level_turn_order` | 每关的主将、副将、敌将行动顺序 |
| `content_head` | 当前已发布目录的版本指针 |
| `content_rule_programs` | 按内容版本保存规则格式、入口和完整可解释指令；技能别名另存 `skills.aliases_json` |

`npm run content:import` 明确传入外部导入文件并执行事务导入，完成后退出。正常 `npm start` 只校验已发布数据库目录；空库／旧结构会提示先执行维护命令，不读取种子文件。修改离线导入文件不会覆盖已运行数据库，后续修改通过发布接口完成。

显式升级 v1／v2 时保留已发布角色与技能修改，以及 v2 已有关卡配置，加入规则程序和别名，切换到 v3；失败回滚。历史指纹、账号、星级和战绩保留。已是 v3 时重复导入不恢复默认值。

### 游戏怎样读取数据库配置

1. 网页启动先请求 `GET /api/content/catalog`，验证后安装目录，再创建图鉴、章节和登录页面。失败时提供重新加载入口，不使用隐藏的静态降级。
2. 章节页打开时读取当前目录；PVE 每次准备由 Node.js 读取并固定目录，检查账号等级、数据库星级、关卡所属章节和解锁条件。阵容、禁选、座次、背景与该局 `SkillManager` 使用同一份快照。
3. PVP 每次开始选将由 Node.js 请求当前目录，选将期间固定该版本；异步请求返回后再次验证成员、准备状态和 AI 数量。
4. 选将消息及 `game_start` 携带 `contentVersion` 与 `contentCatalog`。浏览器先同步验证安装，再向页面分发，后续 prompt 不会因额外异步拉取而漏接。
5. `GameHost` 和 `SkillManager` 捕获不可变快照，其他房间读取或发布新版本不会改变正在进行的规则。新发布的内容在后续新局生效。

若浏览器收到与当前规则处理器不兼容的目录，会结束本地交互并阻断后续对局事件，直到收到可验证的新 `game_start`。选将与活动对局恢复携带原目录，网页通过 `game_resume → resume_game_ready` 握手恢复牌桌，再接收状态和未过期询问；恢复原 15 秒截止时间，不重新计时。该恢复只在同一 Node.js 进程、原登录会话与 60 秒窗口内有效。

旧版本仍可通过 `GET /api/content/catalog/{version}` 读取。版本是种子结构序列化后的 SHA-256，与 npm 包版本、账号经验等级无关。

### 怎样发布配置

公开目录接口无需登录，发布入口 `POST /internal/content/catalog` 需要内部 `X-Game-Service-Key`。目前没有管理员编辑页面；在本地可信开发终端可以读取目录、修改允许字段、再提交。下面演示将林尼「魔术」猜对回复数值改为 2，并同步修改说明：

```powershell
# 项目根目录，Java 服务已经启动
$publishedContent = Invoke-RestMethod 'http://127.0.0.1:8080/api/content/catalog'
$lyneyContent = $publishedContent.heroes | Where-Object { $_.id -eq 'lyney' }
$magicContent = $lyneyContent.skills | Where-Object { $_.id -eq 'lyney_magic' }
$magicContent.parameters.correctHeal = 2
$magicContent.desc = $magicContent.desc -replace '回复1点体力', '回复2点体力'
$contentBody = @{ schemaVersion = 3; heroes = $publishedContent.heroes; chapters = $publishedContent.chapters; rules = $publishedContent.rules } | ConvertTo-Json -Depth 100 -Compress
$contentServiceKey = $env:GAME_SERVICE_KEY
if (-not $contentServiceKey) { $contentServiceKey = (Get-Content '.cache/game-service-key' -Raw).Trim() }
Invoke-RestMethod 'http://127.0.0.1:8080/internal/content/catalog' -Method Post `
  -Headers @{ 'X-Game-Service-Key' = $contentServiceKey } `
  -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($contentBody))
```

请求体包含 `schemaVersion`、`heroes`、`chapters` 和 `rules`，版本由后端生成。规则嵌套较深，PowerShell 需 `-Depth 100`。发布对 `content_head` 加行锁，在同一事务内保存内容关系表、规则程序与完整快照，再切换指针。

修改关卡同样先读取当前目录，例如 `$publishedContent.chapters[0].levels[0].description = '新的关卡说明'`，然后提交完整结构。新增关卡使用全局唯一正整数 ID；总关卡数上限为 1000，与账号星级同步容量一致。人数、角色引用、禁选候选容量、完整座次与解锁条件都经过校验。

为保护已有进度，发布不能删除／换序已有章节，也不能删除关卡或更换其所属章节，新章节只能追加。恢复历史配置时也要遵守这些规则；旧版本缺少后来新增内容时，应保留新增内容再恢复目标字段，不能直接切回缺关卡的旧目录。v1／v2 历史目录保留供读取，重新发布需补齐 v3 当前章节与规则程序。

不要直接修改已发布目录的数据行；它们属于不可变版本，读取使用该版本的完整快照。修改应通过发布接口保存完整新版本并切换指针，保证关系表、快照和缓存一致。

角色、技能和参数必须匹配当前提交的数据库程序 `bindings` 声明；程序不再读取静态角色名单校验。林尼两个参数仍受数据库声明的 0～10 范围限制；其他原固定数值也已在数据库指令中。新增机制需要修改数据库规则程序及其声明，单改说明文字不会改变行为。解释器只支持规定的语法和宿主能力，增加新基础指令仍需修改通用程序。

### 目录缓存与故障边界

当前版本指针每次从 SQL 读取，完整目录按版本键 `gc:content-catalog:v1:<version>` 缓存，默认 TTL 1 小时。目录不可变，因此发布新版本后无需删除正在使用的旧版本缓存。Redis 出错会回到 H2，失败后 10 秒内跳过 Redis，警告日志限频 30 秒。Java 数据库／目录服务不可用时，新网页无法完成角色资料加载，新 PVP 选将会被拒绝；已持有快照的进行中对局不依赖逐次查询配置。

生产浏览器和 jar 不打包完整初始化数据。自动化测试通过 `tests/setup-content.ts` 显式安装离线导入包；测试装配不属于正式启动的回退路径。

## 配置与运行文件

默认值来自 `application.properties` 和启动脚本；设置环境变量后，需要重启对应服务。

| 环境变量 | 默认值 / 用途 |
|---|---|
| `JAVA_HOME`、`MAVEN_HOME` | 可选；分别帮助启动脚本查找 JDK 与 Maven |
| `JAVA_BACKEND_HOST` | `127.0.0.1`，Java 监听地址 |
| `JAVA_BACKEND_PORT` | `8080`，Java HTTP 端口 |
| `ACCOUNT_API_URL` | `http://127.0.0.1:8080`；Node.js 和 Vite 请求 Java 的地址 |
| `ACCOUNT_DB_URL` | `jdbc:h2:file:./data/accounts;DB_CLOSE_ON_EXIT=FALSE` |
| `ACCOUNT_DB_USER`、`ACCOUNT_DB_PASSWORD` | 默认 `sa` 和空密码 |
| `ACCOUNT_SESSION_TTL` | `PT168H`，Token 有效期 |
| `ACCOUNT_CACHE_ENABLED` | `true`，是否启用资料缓存；`false` 时完全绕过缓存 |
| `ACCOUNT_CACHE_TTL` | `PT5M`，正数 ISO-8601 Duration，如 `PT30S` |
| `CONTENT_CACHE_ENABLED` | `true`，是否缓存已发布角色技能及关卡目录 |
| `CONTENT_CACHE_TTL` | `PT1H`，不可变目录的缓存时间 |
| `REDIS_HOST`、`REDIS_PORT` | `127.0.0.1`、`6379` |
| `REDIS_USERNAME`、`REDIS_PASSWORD` | 默认空；连接有认证的 Redis 时设置 |
| `REDIS_DATABASE` | `0`，Redis 逻辑数据库编号 |
| `LEGACY_ACCOUNTS_FILE` | 启动脚本默认设置为本项目 `server/accounts.json` 的绝对路径 |
| `GAME_SERVICE_KEY` | 两个后端共用；未设置时启动脚本生成并读取 `.cache/game-service-key` |
| `PORT` | Node.js 默认 `3457`；更改后还需同步 Vite 的 `/socket.io` 代理目标 |
| `SETTLEMENT_JOURNAL` | 覆盖 Node.js PVP 待结算文件路径 |
| `PVE_SETTLEMENT_JOURNAL` | 覆盖 Node.js PVE 待结算文件路径 |

修改 Java 端口时同时更新 `ACCOUNT_API_URL`，仅改监听端口不会自动更新调用地址。

| 路径 | 内容 |
|---|---|
| `java-backend/data/` | 默认 H2 持久化数据 |
| `.cache/maven/` | 项目使用的 Maven 依赖缓存 |
| `java-backend/target/genshin-card-backend.jar` | Maven 打包结果 |
| `.cache/backend-runtime/*.jar` | 启动器复制出的运行副本，退出时清理 |
| `.cache/game-service-key` | 本地内部服务密钥 |
| `.runtime/pvp-settlements.json` | 未确认的 PVP 结算命令 |
| `.runtime/pve-settlements.json` | 已完成对局、未确认的 PVE 结算命令 |

Windows 会锁定正在运行的 jar。当前启动器运行独立副本，使 Maven 可以重新打包 `target` 中的构建产物；如果手动运行旧的 `target` jar 后遇到 `Unable to rename ...jar.original`，先停止那个 Java 进程，再使用项目启动脚本。端口占用时也应先确认是否已有服务在运行，避免混用不同启动批次。

## 如何验证与继续学习

`npm run backend:test` 的接口测试使用独立的 H2 内存数据库，文件持久化测试使用临时目录。`PveSettlementApiTest` 覆盖内部认证、XP／星级原子提交、并发去重、最高星级、历史版本、账本失败回滚和提交后缓存失效。`npm run test:backend:smoke` 连接已运行的 Java 和游戏服务并创建测试账号，应配合独立测试数据库和 `GAME_SERVICE_KEY` 使用；它不会自动为现有服务切换数据库。

内容目录跨服务验收先运行 `npm run backend:package`，再分别运行 `npm run test:content:smoke` 和 `npm run test:pve:smoke`。两者自动创建隔离 H2 文件和临时服务，验证内容发布、关卡新增、历史快照、选将固定版本、星级保留和重启持久化，无需 Redis，也不会连接正常账号库。

推荐依次阅读并验证：

1. 注册、登录、读取资料、退出后 Token 失效。
2. 修改资料与设置，观察 Controller、Service、Repository 各改什么。
3. 服务端 PVE 终局如何生成可信命令，Java 如何在同一事务保存经验和最高星级。
4. 同编号结算重试、不同编号并发结算，理解事务、行锁与幂等的分工。
5. `AccountApiClient` 的 5 秒请求超时，以及 `PvpSettlementQueue`／`PveSettlementQueue` 的持久化重试。
6. 资料缓存的命中、TTL、事务提交后失效与 generation 校验，区分数据库事务和缓存最终一致性。

接口调用示例、Socket.IO 事件和对局交互格式统一维护在[接口文档](接口文档.md)。
