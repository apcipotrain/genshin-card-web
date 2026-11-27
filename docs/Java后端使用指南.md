# Java 后端使用指南

> 按当前源码核对：2026-11-24。本文解释账号服务的代码和配置；安装步骤见[使用文档](使用文档.md)，请求字段见[接口文档](接口文档.md)。

## Java 在本项目中负责什么

项目有三个独立进程：浏览器页面、Node.js 游戏服务和 Java 账号服务。Java 使用 Spring Boot 组织 HTTP 接口、业务处理和数据库访问，负责注册登录、资料、设置、PVE 星级、经验和 PVP 战绩持久化。

```text
网页 src/ ── Socket.IO ──> server/index.ts
                              │
                       AccountApiClient
                              │ HTTP
                              ▼
AccountController → AccountService → AccountRepository → H2
                         └─ AccountProfileCache → Redis
```

网页的账号操作当前主要沿 Socket.IO 转到 Java；Vite 同时将 `/api` 代理到 Java，便于同源访问。PVE 在浏览器运行共享的 TypeScript 核心，PVP 在 Node.js 服务端运行同一套核心。回合循环、出牌响应、技能和伤害结算都不在 Java 服务里。

## 启动与检查

在项目根目录的 PowerShell 中确认 `java -version`、`mvn -version`、`node -v` 可用。项目按 JDK 21 编译，Node.js 需要支持 `--import`（18.19 或以上）。脚本会从 `JAVA_HOME`、`MAVEN_HOME` 或 `PATH` 找工具。

```powershell
npm install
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
| `AccountService.java` | 密码验证、会话、资料更新、星级与事务结算 | `login`、`profile`、`evictProfileAfterCommit`、`settle` |
| `AccountRepository.java` | 使用 `JdbcTemplate` 执行参数化 SQL | `findByName`、`createSession`、`findById` |
| `AccountProfileCache.java` | Redis 公开资料缓存、TTL、失效与故障回源 | `get`、`evict`、三个 Lua 脚本 |
| `AccountData.java` | 数据库账号对应的 Java `record` | 字段与 `withProfile`、`withExp` |
| `LevelProgress.java` | 根据累计经验计算等级和本级进度 | `cost`、`of` |
| `LegacyAccountImporter.java` | 启动时单向导入旧 JSON 账号 | `run`、`importRows` |
| `ApiException.java`、`ApiErrorHandler.java` | 将业务错误、参数错误和系统异常转为 JSON 响应 | HTTP 状态码与 `reason` |

另有两个资源文件：`src/main/resources/application.properties` 管配置，`schema.sql` 建表。`src/test/java/` 放测试；`target/` 是 Maven 生成的产物，不是需要阅读的业务源码。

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

默认使用 H2 文件数据库，脚本从 `java-backend/` 目录运行 Java，因此默认文件位于 `java-backend/data/`。启动时执行 `schema.sql`，无需单独安装数据库；当前没有 MySQL 或 ORM 实体映射。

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

PVE 仍由浏览器模拟后上报星级和奖励，服务器目前验证数据格式与取值范围，尚未独立重放或验证 PVE 胜负。讲解项目时应区分这条链路和服务端运行的 PVP 对局。

## Redis 资料缓存

Redis 在这里保存可以从数据库重新生成的资料副本。H2 仍是持久化来源，会话、密码校验、经验结算和结算去重仍由数据库处理。本轮只接入 `GET /api/account` 的资料读取，没有将房间、回合、排行榜或登录认证迁到 Redis。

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
| `REDIS_HOST`、`REDIS_PORT` | `127.0.0.1`、`6379` |
| `REDIS_USERNAME`、`REDIS_PASSWORD` | 默认空；连接有认证的 Redis 时设置 |
| `REDIS_DATABASE` | `0`，Redis 逻辑数据库编号 |
| `LEGACY_ACCOUNTS_FILE` | 启动脚本默认设置为本项目 `server/accounts.json` 的绝对路径 |
| `GAME_SERVICE_KEY` | 两个后端共用；未设置时启动脚本生成并读取 `.cache/game-service-key` |
| `PORT` | Node.js 默认 `3457`；更改后还需同步 Vite 的 `/socket.io` 代理目标 |
| `SETTLEMENT_JOURNAL` | 覆盖 Node.js 待结算文件路径 |

修改 Java 端口时同时更新 `ACCOUNT_API_URL`，仅改监听端口不会自动更新调用地址。

| 路径 | 内容 |
|---|---|
| `java-backend/data/` | 默认 H2 持久化数据 |
| `.cache/maven/` | 项目使用的 Maven 依赖缓存 |
| `java-backend/target/genshin-card-backend.jar` | Maven 打包结果 |
| `.cache/backend-runtime/*.jar` | 启动器复制出的运行副本，退出时清理 |
| `.cache/game-service-key` | 本地内部服务密钥 |
| `.runtime/pvp-settlements.json` | 未确认的 PVP 结算命令 |

Windows 会锁定正在运行的 jar。当前启动器运行独立副本，使 Maven 可以重新打包 `target` 中的构建产物；如果手动运行旧的 `target` jar 后遇到 `Unable to rename ...jar.original`，先停止那个 Java 进程，再使用项目启动脚本。端口占用时也应先确认是否已有服务在运行，避免混用不同启动批次。

## 如何验证与继续学习

`npm run backend:test` 的接口测试使用独立的 H2 内存数据库，文件持久化测试使用临时目录。`npm run test:backend:smoke` 则连接已运行的 Java 和游戏服务并创建测试账号，应配合独立测试数据库使用；它不会自动为现有服务切换数据库。

推荐依次阅读并验证：

1. 注册、登录、读取资料、退出后 Token 失效。
2. 修改资料与设置，观察 Controller、Service、Repository 各改什么。
3. PVE 星级只保留每关较高值的合并规则。
4. 同编号结算重试、不同编号并发结算，理解事务、行锁与幂等的分工。
5. `AccountApiClient` 的 5 秒请求超时和 `PvpSettlementQueue` 的持久化重试。
6. 资料缓存的命中、TTL、事务提交后失效与 generation 校验，区分数据库事务和缓存最终一致性。

接口调用示例、Socket.IO 事件和对局交互格式统一维护在[接口文档](接口文档.md)。
