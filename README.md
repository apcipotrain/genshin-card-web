# 原神杀（Genshin Card）

以《原神》角色为武将、融合《三国杀》身份与卡牌规则的网页策略游戏，支持 PVE 闯关和八人 PVP 真人／AI 混合对战。

网页使用 TypeScript + Vite + 原生 DOM，Node.js 服务运行 PVP 对局，Java + Spring Boot 服务负责账号与持久化，Redis 缓存账号资料。文档按 **2026-11-24** 的代码整理，npm 包版本仍为 `2.0.0`。

## 快速开始

当前一键启动面向 **Windows PowerShell**。需要 Node.js 18.19 或以上、npm 9 或以上、JDK 21、Maven 3.6.3 或以上；本地核对环境为 Node.js 20.20.1，自动测试使用 `node:test` 的 MockTimers API。

```powershell
# 在项目根目录执行
npm install
npm start
```

打开 **http://localhost:3000**。首次启动会下载 Maven 依赖；启动器构建 Java 服务，并等待账号接口就绪后启动游戏服务。按 `Ctrl+C` 停止整套开发服务。

启用 Redis 缓存时，先启动 Docker Desktop，再在项目根目录执行 `npm run redis:start`，然后执行 `npm start`。Redis 默认地址为 `127.0.0.1:6379`；未启动或短暂不可用时，账号服务自动回退到数据库。停止缓存使用 `npm run redis:stop`，不会删除 H2 账号数据。配置和缓存原理见 [Java 后端使用指南](docs/Java后端使用指南.md#redis-资料缓存)。

| 服务 | 默认地址 | 职责 |
|---|---|---|
| Vite 网页 | `http://localhost:3000` | 登录、大厅、PVE/PVP 页面 |
| Node.js 游戏服务 | `http://localhost:3457` | Socket.IO、房间、选将、实时对局 |
| Java 账号服务 | `http://127.0.0.1:8080` | 账号接口、H2 数据存储 |

分开启动、配置和常见报错见 [使用文档](docs/使用文档.md)。只运行 `npm run dev` 不会启动账号和游戏服务。

## 当前功能

- **52 位武将、160 张卡牌数据**：主动技能、触发技能、转换牌、装备与状态标记；具体规则以角色资料和核心代码为准。
- **PVE 共 35 关**：蒙德 8 关、璃月 12 关、稻妻 15 关；支持敌友阵营、不同人数、关卡座次与最高星级记录。其余 6 个章节暂为占位。
- **PVP 八人身份局**：一主公、二忠臣、四反贼、一内奸；支持房间、准备、选将和 AI 补位。主公为一号位，其余七人随机排座。
- **牌桌交互**：需要目标的常规出牌先选目标再确认；五谷丰登、装备效果和区域选牌在牌桌内操作；可查看角色详情、四格装备、状态和扣置牌张数。
- **操作计时**：真人出牌与响应统一 15 秒；AI 默认每次决策等待 1.6 秒，PVE 可调整，PVP 使用房间统一间隔。选将为 30 秒。
- **对局反馈**：出牌、响应、弃牌和技能展示；纪事记录技能触发及转换牌的原牌名称、花色和点数。
- **账号与结算**：注册登录、资料、设置、经验等级、PVE 星级、PVP 统计；事务与操作编号保证结算去重，失败命令持久化重试。
- **Redis 资料缓存**：资料查询先校验数据库会话，再读缓存；默认缓存 5 分钟，资料与结算更新在事务提交后失效，Redis 故障时回源。
- **聊天与资源**：房间消息、最近历史、去重与限频；地区背景、音乐、角色和卡牌语音。

完整对局重连控制、PVP 手牌数据过滤、PVE 结果服务端校验、部分技能交互和移动端体验仍需完善，见 [待完成功能](docs/待完成功能.md)。已有实现与测试不代表所有武将组合均已验证。

## 架构与项目结构

```text
网页 src/ui/ ── Socket.IO ──> Node.js server/ ── HTTP ──> Java 账号服务
  页面与玩家操作               房间、PVP 规则、结算提交       账号业务、JDBC、H2
          └────────── 共用 src/core/ ──────────┘
                   PVE 在浏览器运行，PVP 在服务端运行
Java 资料查询 ──> Redis 缓存 ── 未命中／故障 ──> H2
```

Java 当前负责账号与数据，不运行卡牌回合。技术栈为 TypeScript 5、Vite 5、Socket.IO 4、Java 21、Spring Boot 4.1.2、JDBC、H2 和 Spring Data Redis（Lettuce 客户端）；尚未接入 MySQL。

```text
genshin-card-web/
├── README.md           # 项目入口
├── docs/               # 使用、架构、接口、Java、PVE、待办、更新日志
├── src/
│   ├── main.ts         # 网页入口
│   ├── core/           # 回合、卡牌、伤害、技能、日志、计时和生命周期
│   ├── ai/             # AI 策略与延迟包装
│   ├── data/           # 武将、卡牌、关卡与设置缓存
│   ├── network/        # Socket.IO 客户端与共享协议
│   ├── audio/          # 语音
│   └── ui/             # 页面、牌桌展示、聊天和样式
├── server/             # 实时对局、随机排座、身份过滤、账号适配与结算重试
├── java-backend/       # Controller / Service / Repository、配置、SQL 与 Java 测试
├── compose.yaml        # 本机 Redis 开发服务，不持久化缓存
├── scripts/            # 启动、打包、联调和核心模拟
├── tests/              # TypeScript 回归测试与浏览器验收场景
└── Resources/          # 角色、卡牌、背景、音乐和语音资源
```

模块职责和代码阅读顺序见 [设计文档](docs/设计文档.md)。Java 初学者可从 [Java 后端使用指南](docs/Java后端使用指南.md) 的登录请求开始阅读。

## 常用命令

| 命令 | 用途 |
|---|---|
| `npm start` | 同时启动三个开发服务 |
| `npm run backend` | 构建并运行 Java 账号服务 |
| `npm run server` | 等待账号接口就绪后运行 Node.js 游戏服务 |
| `npm run dev` | 仅启动网页 |
| `npm test` | TypeScript 自动化回归测试 |
| `npm run typecheck` | 网页与游戏服务的 TypeScript 类型检查 |
| `npm run backend:test` | Java 测试 |
| `npm run backend:test:redis` | Java 测试及真实 Redis 集成测试，需先启动 Redis |
| `npm run redis:start` | 通过 Docker Compose 启动 Redis 并等待健康检查 |
| `npm run redis:status` | 查看 Redis 容器状态 |
| `npm run redis:stop` | 停止本项目 Redis 容器 |
| `npm run backend:package` | 测试并打包 Java 服务 |
| `npm run build` | 构建网页到 `dist/` |
| `npm run preview` | 仅预览前端构建产物 |

另有 `npm run test:game:stress -- 30`（固定种子的核心对局模拟）和 `npm run test:backend:smoke`（跨服务联调）。冒烟脚本会创建账号并修改测试数据，应连接使用独立数据库的测试服务；准备步骤见 [使用文档](docs/使用文档.md)。

## 本地数据

| 路径 | 内容 |
|---|---|
| `java-backend/data/` | 默认 H2 账号数据库 |
| `.cache/game-service-key` | 启动器生成的内部服务密钥 |
| `.cache/maven/` | 启动脚本使用的 Maven 依赖缓存 |
| `.cache/backend-runtime/` | Java 运行副本，避免运行中的 jar 占用打包产物 |
| `.runtime/pvp-settlements.json` | 尚未成功入库的 PVP 结算命令 |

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
