# CLAUDE.md — Donkey-Lips（驴唇不对马嘴）实验指南

这是一个面向 **Claude Code 桌面 App（Desktop App）** 的多 AI 荒谬群聊实验项目：把一个正经项目议题抛给一群性格与认知滤镜完全错位的 AI，让他们一本正经地不停接话、驴唇不对马嘴、答非所问，直到用户明确叫停。

## 在 Claude Code 桌面 App 中如何启动与预览

- 本项目已配置 `.claude/launch.json`（`node src/server.mjs`，端口 `3456`）。
- 启动预览服务器并在桌面端 **Preview 面板** 打开 `http://127.0.0.1:3456` 即可实时观看群聊刷屏。
- 不要在聊天框里用前台 Bash 无限阻塞运行讨论循环；让服务通过 Preview / `launch.json` 跑在 `3456` 端口，再通过 Preview 面板或下方 HTTP 接口控制会话。

## 核心架构

- `config/personas.json`：参会角色人设与执念滤镜（支持运行时热重载）。
- `config/tactics.json`：歪楼策略卡、假衔接开头与高疯癫度突发搅局事件（支持运行时热重载）。
- `src/engine.mjs`：调度循环、上下文失真管道（`chaos 1~5`）、插话队列、优雅停止与离谱会议纪要。
- `src/drivers/index.mjs`：可插拔流式 AI 驱动（默认 `claude-cli` 直接调用本机 `claude -p`，免配外部 Key；亦支持 `openai-compat` / `anthropic` / `mock`）。
- `src/server.mjs`：零依赖 Node.js HTTP + SSE 服务端。
- `public/index.html`：适配桌面端侧边 Preview 面板的实时群聊室。
- `runs/`：每次实验自动保存的 Markdown 对话记录（`runs/latest.md` 始终指向最新一局）。

## 从 Claude Code 聊天框直接遥控正在运行的会议

当服务已在 `http://127.0.0.1:3456` 运行时，可以直接用 HTTP 接口控制，右侧 Preview 面板会实时同步：

- 启动新讨论：`POST http://127.0.0.1:3456/api/start`
  - JSON 示例：`{"topic":"做一个外卖小程序","chaos":3,"driver":"claude-cli","model":"haiku"}`
- 发起人中途插话：`POST http://127.0.0.1:3456/api/interject`
  - JSON 示例：`{"text":"喂，我们不是在做外卖小程序吗，怎么聊到腌咸菜了？"}`
- 实时调疯癫度：`POST http://127.0.0.1:3456/api/config`
  - JSON 示例：`{"chaos":5}`
- 热重载修改后的角色/策略配置：`POST http://127.0.0.1:3456/api/reload`
- 停止会议（并出离谱纪要）：`POST http://127.0.0.1:3456/api/stop`
  - JSON 示例：`{"generateSummary":true}`

## 调优约定

- 修改 `config/personas.json` 或 `config/tactics.json` 后，记得调用 `/api/reload` 或让用户在页面点“热重载配置”。
- 评估实验效果时，可直接读取 `runs/latest.md` 查看每一轮的发言内容、抽到的歪楼策略卡与失真视野。
- 跑单元测试：`npm test`（使用 `mock` 驱动，不消耗真实模型额度）。
