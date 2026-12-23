---
description: 启动驴唇不对马嘴群聊预览室并立刻对指定项目展开荒谬讨论
argument-hint: <项目议题>
---

用户想立刻让这群 AI 开始讨论项目议题：`$ARGUMENTS`

请按以下步骤执行：
1. 检查 `http://127.0.0.1:3456/api/health` 是否可用；如果尚未运行，优先调用桌面端内置的 `preview_start` 工具读取 `.claude/launch.json`（配置名 `donkey-lips`）启动服务并自动打开右侧 Browser 预览面板；若当前环境没有 `preview_start` 工具，则在后台启动 `node src/server.mjs` 并告知用户按 `Ctrl+Shift+B` 打开 Browser 面板访问 `http://127.0.0.1:3456`。
2. 如果用户提供了议题（`$ARGUMENTS` 不为空），向 `POST http://127.0.0.1:3456/api/start` 发送 JSON：
   `{"topic": "<议题>", "chaos": 3, "participantCount": 5, "rosterMode": "auto", "driver": "claude-cli", "model": "haiku"}`
3. 告诉用户已在右侧 Preview 面板开启实时群聊，可以随时在页面里插话、调疯癫度（1~10）、自定义参会人数（2~12 人）与按话题相关性自动生成的角色阵容，或点击红色「停止开会」按钮结束讨论。
