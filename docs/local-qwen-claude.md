# 本地 Qwen4 + Claude Code 快速跑通指南（`start.bat` 一键版）

这套方案用 `llama.cpp` 在本地跑 **Qwen4-35B-A3B**，原生兼容 Anthropic 接口，不需要装任何代理。配好一次后，日常使用只需要两下双击：

1. 双击 **`start-qwen.bat`** 启动本地模型（约 7 秒就绪）
2. 双击仓库根目录的 **`start.bat`** 启动 Donkey-Lips（自动弹出浏览器，直接开聊）
3. 用完双击 **`stop-qwen.bat`** 立即释放显存

> 本机实测基线（RTX 4080 SUPER 16 GB + i7-14700 + 64 GB DDR5）：显存占用约 14.4 GB，生成速度 62 tok/s～76 tok/s，后续轮次 KV 缓存 100% 命中。

## 第 1 步：准备目录、引擎与模型

找一块剩余空间 35 GB 以上的 SSD，建一个目录（下面以 `D:\ai\llm` 为例，放其他盘符也可以）。

### 1.1 复制随仓一键脚本

在 `donkey-lips` 仓库根目录打开 PowerShell，把 [docs/local-qwen/](local-qwen/) 里的脚本和模板复制过去：

```powershell
New-Item -ItemType Directory -Force -Path D:\ai\llm\llama-cpp, D:\ai\llm\models | Out-Null
Copy-Item -Path .\docs\local-qwen\* -Destination D:\ai\llm\ -Force
```

### 1.2 下载 `llama.cpp`（CUDA 12.4 版）

打开 [ggml-org/llama.cpp Releases](https://github.com/ggml-org/llama.cpp/releases)（选择 **b13562 及以上版本**），下载下面两个压缩包并**一起解压到 `D:\ai\llm\llama-cpp\`**：

- `llama-bXXXXX-bin-win-cuda-12.4-x64.zip`（主程序）
- `cudart-llama-bin-win-cuda-12.4-x64.zip`（CUDA 运行库 DLL，缺了会报错）

### 1.3 下载 Qwen4-35B-A3B 模型权重

从 Hugging Face 的 [`unsloth/Qwen4-35B-A3B-GGUF`](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF) 下载 `UD-IQ4_XS` 两个分卷（共约 30 GB，可选再下 `mmproj-BF16.gguf` 支持看图）：

```powershell
# 没装 hf 命令可先运行：pip install -U huggingface_hub
# 国内直连较慢可先加一行：$env:HF_ENDPOINT = "https://hf-mirror.com"

hf download unsloth/Qwen4-35B-A3B-GGUF `
  UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf `
  UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf `
  mmproj-BF16.gguf `
  --local-dir D:\ai\llm\models\Qwen4-35B-A3B-GGUF
```

放好后的目录结构如下：

```text
D:\ai\llm\
├── start-qwen.bat                  # 双击启动本地模型
├── stop-qwen.bat                   # 双击停模型、释放显存
├── qwen4-claude.jinja              # Claude Code 兼容模板（自动加载，勿删）
├── llama-cpp\llama-server.exe      # 以及同目录下的 cudart64_12.dll 等
└── models\Qwen4-35B-A3B-GGUF\
    ├── mmproj-BF16.gguf
    └── UD-IQ4_XS\
        ├── Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf
        └── Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf
```

## 第 2 步：双击 `start-qwen.bat` 启动本地模型

进入 `D:\ai\llm\`，直接双击 **`start-qwen.bat`**。

等待约 7 秒～15 秒，看到窗口提示开始监听 `127.0.0.1:18080` 即可。浏览器打开 `http://127.0.0.1:18080/health`，显示 `{"status":"ok"}` 说明本地模型已就绪（窗口保持开着别关）。

> 脚本会自动加载 `qwen4-claude.jinja`（修复了 Claude Code 工具调用和思考深度映射的兼容问题），并开启 MTP 加速与 128K 上下文。

## 第 3 步：配置 Claude Code（一次性）

前提：本机已安装 Node.js 20+ 和 Claude Code CLI（命令行执行 `claude --version` 能正常显示版本号）。

打开（或新建）用户配置文件 `C:\Users\<你的用户名>\.claude\settings.json`，**先备份原文件**，然后把下面的 `env` 字段合并进去：

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:18080",
    "ANTHROPIC_AUTH_TOKEN": "local-qwen4",
    "ANTHROPIC_API_KEY": "",
    "ANTHROPIC_MODEL": "claude-fable-5-2",
    "ANTHROPIC_DEFAULT_FABLE_MODEL": "claude-fable-5-2",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "claude-fable-5-2",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "claude-fable-5-2",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "claude-fable-5-2",
    "CLAUDE_CODE_ATTRIBUTION_HEADER": "0",
    "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "100000",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    "API_FORCE_IDLE_TIMEOUT": "0",
    "CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS": "1200000",
    "API_TIMEOUT_MS": "1200000"
  }
}
```

> 关键点：`ANTHROPIC_BASE_URL` 结尾**不要**加 `/v1`；`CLAUDE_CODE_ATTRIBUTION_HEADER` 设为 `"0"` 才能让 KV 缓存每轮 100% 命中，否则每轮都要重新算几十秒。另外请检查系统环境变量里有没有残留旧的 `ANTHROPIC_BASE_URL`。

新开一个终端，跑一句冒烟测试：

```powershell
claude -p "用一句话回复 OK"
```

终端正常输出 `OK`，同时 `start-qwen.bat` 窗口出现 `POST /v1/messages 200`，就彻底打通了。

## 第 4 步：双击 `start.bat` 直接开玩

回到 `donkey-lips` 仓库根目录，直接双击 **`start.bat`**：

1. 窗口会自动检测本机局域网地址并打开浏览器（同局域网其他人访问同一链接也能同步围观和插话）。
2. 页面默认使用 `Claude CLI` 驱动，已经自动走你的本地 Qwen4，**什么都不用改**，输入议题点「开始讨论」即可看到流式群聊。
3. 聊完后，关掉 `start.bat` 黑框，再双击 `D:\ai\llm\stop-qwen.bat` 即可释放显存。

## 按需调整与常见问题

### 不同显存怎么调参

默认配置按 **16 GB 显存 + 64 GB 内存** 调优。如果显卡显存不同，用记事本打开 `D:\ai\llm\start-server.ps1` 改顶部默认值（`-Ncmoe` 每 +1 可多省约 416 MiB 显存）：

| 显卡显存 | 推荐量化 | `-Ctx` | `-Ncmoe` |
| --- | --- | --- | --- |
| 12 GB | `UD-IQ3_XXS` 或 `UD-IQ2_XXS` | `65536` | `24`～`28` |
| 16 GB（默认） | `UD-IQ4_XS` | `131072` | `22`（桌面卡顿可改 `24`） |
| 24 GB | `UD-IQ4_XS` 或 `UD-Q4_K_XL` | `131072` | `8`～`14` |
| 32 GB+ | `UD-Q4_K_XL` 及以上 | `131072` | `0` |

### 不想改全局 Claude 配置，或者没装 Claude Code？

- **仅在网页直连（免装 Claude Code，单轮更快）**：双击 `start-qwen.bat` 和 `start.bat` 后，点页面右上角「设置」，驱动选 **`Anthropic Messages API`**，`API Base URL` 填 `http://127.0.0.1:18080`，模型填 `qwen4-35b-a3b`，`API Key` 随便填 `local-qwen4`，保存即可（或选 `OpenAI 兼容`，地址填 `http://127.0.0.1:18080/v1`）。
- **保留云端 `claude`、按需用本地**：不要改 `~/.claude/settings.json`，直接用随仓附带的 `D:\ai\llm\cc-local.cmd` 启动本地版 Claude Code。

### 常见 4 个报错

1. **提示缺少 `cudart64_12.dll` / `cublas64_12.dll`**：只解压了主程序包，请把 `cudart-...zip` 也解压到 `D:\ai\llm\llama-cpp\`。
2. **显存爆了（OOM）或桌面卡顿**：把 `start-server.ps1` 里的 `$Ncmoe` 从 `22` 改成 `24`～`26`，或把 `$Ctx` 降到 `65536`。
3. **Donkey-Lips 提示单轮超过 45 秒超时**：把 `start-server.ps1` 里的 `$ReasoningEffort` 保持为 `"low"` 或改成 `"off"`（关闭长思考后回复更快）。
4. **报 404 或连到了云端**：检查 `~/.claude/settings.json` 里 `ANTHROPIC_BASE_URL` 是 `http://127.0.0.1:18080`（没有 `/v1`），并确认系统环境变量里没有旧的 `ANTHROPIC_BASE_URL` 覆盖它。
