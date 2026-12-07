# 原神杀（Genshin Card）

以《原神》角色为武将、融合《三国杀》身份与卡牌规则的网页策略游戏，支持 PVE 闯关和八人 PVP 真人／AI 混合对战。

网页使用 TypeScript + Vite + 原生 DOM，Node.js 服务运行正式 PVE 与 PVP 对局，Java + Spring Boot 服务持久化账号、角色技能、章节关卡与可解释规则程序，Redis 缓存账号资料和已发布内容。文档按 **2026-12-07** 的代码整理，npm 包版本仍为 `2.0.0`。

## 快速开始

当前一键启动面向 **Windows PowerShell**。需要 Node.js 18.19 或以上、npm 9 或以上、JDK 21、Maven 3.6.3 或以上；本地核对环境为 Node.js 20.20.1，自动测试使用 `node:test` 的 MockTimers API。

```powershell
# 在项目根目录执行
npm install
npm run content:import   # 首次初始化或从旧目录升级，先停止旧 Java 服务
npm start
```

打开 **http://localhost:3000**。首次启动会下载 Maven 依赖；启动器构建 Java 服务，并等待账号接口就绪后启动游戏服务。按 `Ctrl+C` 停止整套开发服务。

角色、技能、章节、关卡和可执行规则程序由 Java 从 H2 提供。首次使用或从旧版升级时显式执行 `npm run content:import`，保留既有资料、参数、关卡修改和星级。正常启动只读取已发布数据库内容，每局固定版本。说明和技能手册见 [数据库规则说明](docs/数据库规则说明.md) 与 [技能手册](docs/技能手册.md)。

启用 Redis 缓存时，先启动 Docker Desktop，再在项目根目录执行 `npm run redis:start`，然后执行 `npm start`。Redis 默认地址为 `127.0.0.1:6379`；未启动或短暂不可用时，账号服务自动回退到数据库。停止缓存使用 `npm run redis:stop`，不会删除 H2 账号数据。配置和缓存原理见 [Java 后端使用指南](docs/Java后端使用指南.md#redis-资料缓存)。

| 服务 | 默认地址 | 职责 |
|---|---|---|
| Vite 网页 | `http://localhost:3000` | 登录、大厅、PVE/PVP 页面 |
| Node.js 游戏服务 | `http://localhost:3457` | Socket.IO、房间、选将、实时对局 |
| Java 账号与内容服务 | `http://127.0.0.1:8080` | 账号、角色技能与关卡目录、版本发布、H2 数据存储 |

分开启动、配置和常见报错见 [使用文档](docs/使用文档.md)。只运行 `npm run dev` 不会启动账号和游戏服务。

## 当前功能

- **52 位武将、160 张卡牌数据**：主动技能、触发技能、转换牌、装备与状态标记；具体规则以数据库中的角色资料和规则程序为准。
- **数据库规则程序**：全部角色技能配置、绑定、条件、数值和执行流程由数据库版本提供；伤害、回合、距离和 AI 中的角色特判一并迁入。TypeScript 保留通用解释器和类型适配器，生产不读取完整初始化文件。
- **PVE 关卡数据库**：9 个章节、35 个初始关卡（蒙德 8、璃月 12、稻妻 15），其余 6 章占位。章节解锁、敌我人数、敌将、禁选与行动顺序均可发布；原关卡 ID 和最高星级保留。
- **PVE 服务端对局**：服务端验证解锁条件、生成候选并逐步接收选将，在固定内容版本下执行规则；浏览器只提交选择。完成后由服务端计算星级，Java 原子保存经验、最高星级与幂等记录。
- **PVP 八人身份局**：一主公、二忠臣、四反贼、一内奸；支持房间、准备、选将和 AI 补位。主公为一号位，其余七人随机排座。
- **PVP 隐私与续局**：对手手牌仅发送背面与张数，契约共享由服务端授权；同一游戏进程内断线保留 60 秒恢复窗口，恢复原座位、规则版本和未过期操作，15 秒决策时限继续计时。
- **牌桌交互**：需要目标的常规出牌先选目标再确认；五谷丰登、装备效果和区域选牌在牌桌内操作；可查看角色详情、四格装备、状态和扣置牌张数。
- **操作计时**：真人出牌与响应统一由服务端限制 15 秒；AI 默认每次决策等待 1.6 秒，PVE 可调整，PVP 使用房间统一间隔。PVP 选将为 30 秒，PVE 整次选将保留 5 分钟。
- **对局反馈**：出牌、响应、弃牌和技能展示；纪事记录技能触发及转换牌的原牌名称、花色和点数，PVP 语音与技能通知按房间独立广播。
- **账号与结算**：注册登录、资料、设置、经验等级、PVE 星级、PVP 统计；事务与操作编号保证结算去重，失败命令持久化重试。
- **Redis 资料缓存**：资料查询先校验数据库会话，再读缓存；默认缓存 5 分钟，资料与结算更新在事务提交后失效，Redis 故障时回源。
- **聊天与资源**：房间消息、最近历史、去重与限频；地区背景、音乐、角色和卡牌语音。

游戏进程重启后的活动对局恢复、多实例路由、内容管理后台和完整移动端体验仍需完善，见 [待完成功能](docs/待完成功能.md)。已有实现与测试不代表所有武将组合均已验证。共享手牌目前支持服务端授权的主动出牌，响应仍从本人合法手牌中选择。

## 架构与项目结构

```text
网页 src/ui/ ── Socket.IO ──> Node.js server/ ── HTTP ──> Java 账号与内容服务
  页面与玩家操作               PVE/PVP 规则、结算提交        账号、内容版本、JDBC、H2
                                  ↓
                       src/core/ + 数据库 RuleVM
Java 资料／内容查询 ──> Redis 缓存 ── 未命中／故障 ──> H2
```

Java 当前负责账号、角色技能及关卡内容与版本，不运行卡牌回合。内容通过 `/api/content/catalog` 读取，每局从选将到结束使用同一份配置快照。技术栈为 TypeScript 5、Vite 5、Socket.IO 4、Java 21、Spring Boot 4.1.2、JDBC、H2 和 Spring Data Redis（Lettuce 客户端）；尚未接入 MySQL。

```text
genshin-card-web/
├── README.md           # 项目入口
├── docs/               # 使用、架构、接口、Java、PVE、待办、更新日志
├── src/
│   ├── main.ts         # 网页入口
│   ├── core/           # 回合、卡牌、伤害、技能、日志、计时和生命周期
│   ├── ai/             # AI 策略与延迟包装
│   ├── data/           # 数据库内容目录客户端、数据库技能索引、关卡查询、卡牌与设置缓存
│   ├── network/        # Socket.IO 客户端与共享协议
│   ├── audio/          # 语音
│   └── ui/             # 页面、牌桌展示、聊天和样式
├── server/             # 实时对局、随机排座、身份过滤、账号适配与结算重试
├── java-backend/       # Controller / Service / Repository、配置、SQL 与 Java 测试
├── compose.yaml        # 本机 Redis 开发服务，不持久化缓存
├── content/bootstrap/  # 仅显式维护与测试使用的离线导入包
├── scripts/            # 启动、打包、联调和核心模拟
├── tests/              # TypeScript 回归测试与浏览器验收场景
└── Resources/          # 角色、卡牌、背景、音乐和语音资源
```

模块职责和代码阅读顺序见 [设计文档](docs/设计文档.md)。Java 初学者可从 [Java 后端使用指南](docs/Java后端使用指南.md) 的登录请求开始阅读。

## 常用命令

| 命令 | 用途 |
|---|---|
| `npm run content:import` | 显式初始化或升级数据库内容，停止旧 Java 服务后运行 |
| `npm run content:docs` | 从数据库导出人可读技能手册 |
| `npm start` | 同时启动三个开发服务 |
| `npm run backend` | 构建并运行 Java 账号服务 |
| `npm run server` | 等待账号接口就绪后运行 Node.js 游戏服务 |
| `npm run dev` | 仅启动网页 |
| `npm test` | TypeScript 自动化回归测试 |
| `npm run typecheck` | 网页与游戏服务的 TypeScript 类型检查 |
| `npm run test:pve:smoke` | 隔离服务验证PVE选将、续局、真实终局、可信奖励入库与伪造请求拒绝 |
| `npm run test:pvp:smoke` | 隔离服务验证刷新续局、原截止时间、旧连接撤权和显式退出 |
| `npm run backend:test` | Java 测试 |
| `npm run backend:test:redis` | Java 测试及真实 Redis 集成测试，需先启动 Redis |
| `npm run redis:start` | 通过 Docker Compose 启动 Redis 并等待健康检查 |
| `npm run redis:status` | 查看 Redis 容器状态 |
| `npm run redis:stop` | 停止本项目 Redis 容器 |
| `npm run backend:package` | 测试并打包 Java 服务 |
| `npm run build` | 构建网页到 `dist/` |
| `npm run preview` | 仅预览前端构建产物 |

另有 `npm run test:game:stress -- 30`（核心对局模拟）和 `npm run test:backend:smoke`（需自行准备独立数据库的账号联调）。内容验收先执行 `npm run backend:package`，再执行 `npm run test:content:smoke`；脚本自动启动隔离服务，验证目录发布、关卡新增、版本固定、星级保留与重启持久化。详见 [使用文档](docs/使用文档.md)。

## 本地数据

| 路径 | 内容 |
|---|---|
| `java-backend/data/` | 默认 H2 账号、角色技能、章节关卡及发布版本数据库 |
| `.cache/game-service-key` | 启动器生成的内部服务密钥 |
| `.cache/maven/` | 启动脚本使用的 Maven 依赖缓存 |
| `.cache/backend-runtime/` | Java 运行副本，避免运行中的 jar 占用打包产物 |
| `.runtime/pvp-settlements.json` | 尚未成功入库的 PVP 结算命令 |
| `.runtime/pve-settlements.json` | 已完成但尚未成功入库的 PVE 结算命令 |

旧 `server/accounts.json` 仅作为兼容导入来源，不是当前正常业务的主存储。数据库、密钥和运行数据不应提交到 Git；备份时需保留数据库及尚未提交的结算队列。

## 文档导航

完整索引见 [docs/README.md](docs/README.md)。

| 文档 | 阅读目的 |
|---|---|
| [使用文档](docs/使用文档.md) | 启动、使用、测试与常见报错 |
| [设计文档](docs/设计文档.md) | 模块职责、数据流与扩展约定 |
| [接口文档](docs/接口文档.md) | Java HTTP 与 Socket.IO 协议 |
| [Java 后端使用指南](docs/Java后端使用指南.md) | Java 文件、业务、数据库与配置 |
| [PVE 设计文档](docs/PVE设计文档.md) | 章节、关卡、座次、解锁和星级 |
| [待完成功能](docs/待完成功能.md) | 当前边界、待实现与待验证事项 |
| [更新日志](docs/更新日志.md) | 近期修复与历史里程碑 |

## 项目说明

本项目用于个人学习与技术交流。角色、卡牌、图片、音乐和语音等资源的权利归各自权利方所有。
