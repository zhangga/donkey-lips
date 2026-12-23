# CLAUDE.md — Donkey-Lips（驴唇不对马嘴）实验指南

这是一个面向 **Claude Code 桌面 App（Desktop App）** 的多 AI 荒谬群聊实验项目：把一个正经项目议题抛给一群性格与认知滤镜完全错位的 AI，让他们一本正经地不停接话、驴唇不对马嘴、答非所问，直到用户明确叫停。

## 在 Claude Code 桌面 App 中如何启动与预览

- 本项目已配置 `.claude/launch.json`（`node src/server.mjs`，端口 `3456`）。
- 启动预览服务器并在桌面端 **Preview 面板** 打开 `http://127.0.0.1:3456` 即可实时观看群聊刷屏。
- 不要在聊天框里用前台 Bash 无限阻塞运行讨论循环；让服务通过 Preview / `launch.json` 跑在 `3456` 端口，再通过 Preview 面板或下方 HTTP 接口控制会话。

## 核心架构

- `config/chaos-levels.json`：1~10 级疯癫等级矩阵（控制发言严谨度/胡扯风格、上下文视野、策略池与角色相关性权重，支持运行时热重载）。
- `config/personas.json`：固定预设参会角色人设与执念滤镜（支持运行时热重载，也可作为动态组局的经典外行池）。
- `config/tactics.json`：分层策略卡（`pseudoRigorous` 伪严谨论证 / `crossDomain` 跨界硬套 / `classic` 经典驴唇 / `unhinged` 高阶发癫）、假衔接开头与突发搅局事件（支持运行时热重载）。
- `src/roster.mjs`：按话题、参会人数（`2~12`）与疯癫度（`1~10`）模拟角色相关性的动态阵容生成器（含离线/容错话题适配回退）。
- `src/engine.mjs`：调度循环、10 级上下文失真与分层提示词管道（`chaos 1~10`）、插话队列、优雅停止与风格化会议纪要。
- `src/drivers/index.mjs`：可插拔流式 AI 驱动（默认 `claude-cli` 直接调用本机 `claude -p`，免配外部 Key；亦支持 `openai-compat` / `anthropic` / `mock`）。
- `src/server.mjs`：零依赖 Node.js HTTP + SSE 服务端。
- `public/index.html`：适配桌面端侧边 Preview 面板的实时群聊室。
- `runs/`：每次实验自动保存的 Markdown 对话记录（`runs/latest.md` 始终指向最新一局）。

## 从 Claude Code 聊天框直接遥控正在运行的会议

当服务已在 `http://127.0.0.1:3456` 运行时，可以直接用 HTTP 接口控制，右侧 Preview 面板会实时同步：

- 预生成按话题与疯癫度定制的角色阵容：`POST http://127.0.0.1:3456/api/roster/generate`
  - JSON 示例：`{"topic":"证明下黎曼猜想","chaos":1,"participantCount":5,"driver":"claude-cli","model":"haiku"}`
- 启动新讨论：`POST http://127.0.0.1:3456/api/start`
  - JSON 示例：`{"topic":"证明下黎曼猜想","chaos":1,"participantCount":5,"rosterMode":"auto","driver":"claude-cli","model":"haiku"}`
- 发起人中途插话：`POST http://127.0.0.1:3456/api/interject`
  - JSON 示例：`{"text":"你们这个引理是不是循环论证啊？"}`
- 实时调疯癫度（1~10）：`POST http://127.0.0.1:3456/api/config`
  - JSON 示例：`{"chaos":8}`
- 热重载修改后的角色/策略配置：`POST http://127.0.0.1:3456/api/reload`
- 停止会议（并出离谱纪要）：`POST http://127.0.0.1:3456/api/stop`
  - JSON 示例：`{"generateSummary":true}`

## 调优约定

- 修改 `config/personas.json` 或 `config/tactics.json` 后，记得调用 `/api/reload` 或让用户在页面点“热重载配置”。
- 评估实验效果时，可直接读取 `runs/latest.md` 查看每一轮的发言内容、抽到的歪楼策略卡与失真视野。
- 跑单元测试：`npm test`（使用 `mock` 驱动，不消耗真实模型额度）。
