# Donkey-Lips · 驴唇不对马嘴

一个面向 **Claude Code 桌面 App** 的多 AI 荒谬群聊实验项目：输入任意正经项目议题，让一群由独立 AI 驱动、执念完全错位的角色一本正经地不停接话、答非所问、越聊越离谱，直到你亲自喊停。

## 快速开始（Claude Code 桌面 App）

1. 在 Claude Code 桌面 App 的 **Code** 标签页中打开本仓库根目录并新建/进入一个会话。
2. 用任意一种方式打开内置预览：
   - **最省事**：直接在对话框里发一句 `帮我启动 donkey-lips 预览服务并打开浏览器面板`（或直接发 `/discuss 做一个外卖小程序`），Claude 会自动调用内置预览工具启动 `.claude/launch.json`（端口 `3456`）并弹出右侧面板。
   - **快捷键**：按 `Ctrl + Shift + B`（macOS 为 `Cmd + Shift + B`）打开 **Browser** 面板，或在会话右上角找 **Browser / Preview** 按钮（窗口较窄时藏在右上角 `⋮` 菜单里），打开后在顶部 **Dev servers** 下拉菜单里启动 `donkey-lips`。
   - **备用方式**：在桌面端内置终端执行 `npm start`，然后在 Browser 面板（或系统浏览器）访问 `http://127.0.0.1:3456`。
4. 支持自由选择 **1~10 级疯癫度**（最低 1 级为「似是而非」：满屏伪公式、伪引理、看似顶级论文实则精妙胡扯；一路演进到 6 级经典驴唇不对马嘴、10 级跨次元终极发癫），并可按话题选择 **2~12 位参会人数**，由系统根据疯癫等级动态模拟角色与话题的相关性并组局（支持开会前预览/换一批阵容，也可切回固定预设角色）。
5. 随时在底部输入框 **中途插话** 提问或纠偏，实时调节 **疯癫度（1~10）**，点击 **透视** 查看每个 AI 的疯癫层级、策略卡与失真视野，最后点 **停止开会** 收获一份与当前疯癫度风格一致的《会议纪要》。

## 脱离 Claude App 直接启动（支持局域网多人同步观战）

无需打开 Claude 桌面 App，直接双击项目根目录的 `start.bat` 即可自动监听 `0.0.0.0:3456` 并优先使用本机局域网 IP（如 `100.x.x.x` / `192.168.x.x`，自动跳过 Hyper-V / WSL 虚拟网卡）打开浏览器，同局域网其他人访问同一地址即可实时同步观看和插话（页面右上角点 **分享** 可一键复制地址；关闭黑框窗口或按 `Ctrl + C` 停止）。

也可以在命令行手动运行（需要 Node.js >= 20，零第三方依赖，无需 `npm install`）：

```bash
npm start
# 终端会打印局域网访问地址，例如 http://100.x.x.x:3456
```

## 默认 AI 驱动与多后端支持

- **默认：`claude-cli`** — 直接通过子进程调用本机 `claude -p --model haiku`，复用 Claude Code 已有登录态，**免配额外 API Key**，支持逐字流式输出与实时 Token/费用统计。
- **本地零费用运行（推荐）**：想用本地显卡跑 Qwen4 + Claude Code 并直接双击 `start.bat` 开玩，见 [**本地 Qwen4 + Claude Code 快速跑通指南**](docs/local-qwen-claude.md)（内含 [随仓一键脚本](docs/local-qwen/)）。
- **扩展驱动**：点击页面右上角「设置」可随时切换至：
  - `openai-compat`：Ollama、DeepSeek、OpenRouter、OpenAI 或任意 OpenAI 兼容接口（可调高 `temperature` 增加荒谬感）
  - `anthropic`：Anthropic Messages API 直连
  - `mock`：离线演示模式

## 自定义角色与歪楼策略

- 编辑 `config/chaos-levels.json` 调整 1~10 级疯癫度说明、上下文视野与角色相关性配比权重
- 编辑 `config/personas.json` 增删固定预设角色人设与执念滤镜
- 编辑 `config/tactics.json` 增加分层策略卡（伪严谨 / 跨界 / 经典 / 终极发癫）或突发搅局事件
- 修改后无需重启服务，点击页面「设置 → 热重载配置」立即生效
- 每次实验记录自动保存到 `runs/`（`runs/latest.md` 为最新一局）

## 运行测试

```bash
npm test
```
