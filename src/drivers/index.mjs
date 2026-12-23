import { spawn } from 'node:child_process';

export class AbortError extends Error {
  constructor(message = 'Aborted') {
    super(message);
    this.name = 'AbortError';
  }
}

function buildCleanClaudeEnv() {
  const env = { ...process.env };
  // Strip nested Claude Code session markers so `claude -p` works cleanly
  // even when this server is launched by Claude Code Desktop App (.claude/launch.json).
  for (const key of Object.keys(env)) {
    if (
      key === 'CLAUDECODE' ||
      key === 'CLAUDE_CODE_ENTRYPOINT' ||
      key === 'CLAUDE_CODE_SESSION_ID' ||
      key === 'CLAUDE_CODE_SSE_PORT'
    ) {
      delete env[key];
    }
  }
  return env;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AbortError());
      return;
    }
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function runClaudeCli({
  model = 'haiku',
  systemPrompt,
  userPrompt,
  claudeBin,
  timeoutMs = 45000,
  signal,
  onDelta,
}) {
  const startedAt = Date.now();
  const bin = claudeBin || process.env.CLAUDE_BIN || 'claude';
  const args = [
    '-p',
    '--model',
    model || 'haiku',
    '--safe-mode',
    '--no-session-persistence',
    '--tools',
    '',
    '--effort',
    'low',
    '--system-prompt',
    systemPrompt,
    '--output-format',
    'stream-json',
    '--include-partial-messages',
    '--verbose',
  ];

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AbortError());
      return;
    }

    const child = spawn(bin, args, {
      env: buildCleanClaudeEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdoutBuffer = '';
    let stderrText = '';
    let streamedText = '';
    let assistantFallback = '';
    let resultFallback = '';
    let resolvedModel = model || 'haiku';
    let usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    let errorFromStream = null;
    let settled = false;
    let timedOut = false;

    const killChild = () => {
      try {
        if (!child.killed) {
          child.kill();
        }
      } catch {
        // ignore kill race
      }
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killChild();
      finish(new Error(`单轮调用超时（>${Math.round(timeoutMs / 1000)}s），将自动跳过或重试`));
    }, timeoutMs);

    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(data);
    };

    const onAbort = () => {
      killChild();
      finish(new AbortError('Generation aborted'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    const processLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line || !line.startsWith('{')) return;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }

      if (obj.type === 'system' && obj.subtype === 'init' && obj.model) {
        resolvedModel = obj.model;
      }

      if (
        obj.type === 'stream_event' &&
        obj.event?.type === 'content_block_delta' &&
        obj.event?.delta?.type === 'text_delta' &&
        typeof obj.event.delta.text === 'string'
      ) {
        const chunk = obj.event.delta.text;
        streamedText += chunk;
        onDelta?.(chunk);
      }

      if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
        const combined = obj.message.content
          .filter((b) => b.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text)
          .join('');
        if (combined) assistantFallback = combined;
        if (obj.message?.model) resolvedModel = obj.message.model;
      }

      if (obj.type === 'result') {
        if (typeof obj.result === 'string') resultFallback = obj.result;
        if (obj.is_error) {
          errorFromStream = obj.result || 'Claude CLI returned an error result';
        }
        if (obj.usage) {
          usage.inputTokens = obj.usage.input_tokens || 0;
          usage.outputTokens = obj.usage.output_tokens || 0;
        }
        if (typeof obj.total_cost_usd === 'number') {
          usage.costUsd = obj.total_cost_usd;
        }
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      let idx;
      while ((idx = stdoutBuffer.indexOf('\n')) !== -1) {
        const line = stdoutBuffer.slice(0, idx);
        stdoutBuffer = stdoutBuffer.slice(idx + 1);
        processLine(line);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrText += chunk;
    });

    child.on('error', (err) => {
      if (err.code === 'ENOENT') {
        finish(
          new Error(
            `找不到 claude 命令 (${bin})。请确认已安装 Claude Code CLI，或在设置里切换到 OpenAI 兼容 / Anthropic API 模式。`
          )
        );
        return;
      }
      finish(err);
    });

    child.on('close', (code) => {
      if (stdoutBuffer.trim()) {
        processLine(stdoutBuffer);
      }
      if (signal?.aborted) {
        finish(new AbortError('Generation aborted'));
        return;
      }
      if (errorFromStream) {
        finish(new Error(errorFromStream));
        return;
      }
      const finalText = (streamedText || assistantFallback || resultFallback).trim();
      if (code !== 0 && !finalText) {
        finish(
          new Error(
            `claude -p 退出异常 (code=${code})${stderrText.trim() ? `: ${stderrText.trim()}` : ''}`
          )
        );
        return;
      }
      if (!streamedText && finalText) {
        onDelta?.(finalText);
      }
      finish(null, {
        text: finalText || '（话筒滋啦响了两声，没听清）',
        usage,
        model: resolvedModel,
        durationMs: Date.now() - startedAt,
      });
    });

    child.stdin.on('error', () => {
      // ignore EPIPE if child exited early
    });
    child.stdin.end(userPrompt, 'utf8');
  });
}

async function runOpenAiCompat({
  model = 'gpt-4o-mini',
  systemPrompt,
  userPrompt,
  temperature = 1.0,
  apiBaseUrl,
  apiKey,
  signal,
  onDelta,
}) {
  const startedAt = Date.now();
  const base = (apiBaseUrl || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(
    /\/+$/,
    ''
  );
  const key = apiKey || process.env.OPENAI_API_KEY || '';
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;

  const res = await fetch(`${base}/chat/completions`, {
    method: 'POST',
    headers,
    signal,
    body: JSON.stringify({
      model,
      temperature: Number.isFinite(temperature) ? temperature : 1.0,
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`OpenAI 兼容接口报错 (${res.status}): ${body.slice(0, 300)}`);
  }

  let fullText = '';
  let usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf8');
  let buf = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const json = JSON.parse(payload);
        const delta = json.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta.length > 0) {
          fullText += delta;
          onDelta?.(delta);
        }
        if (json.usage) {
          usage.inputTokens = json.usage.prompt_tokens || 0;
          usage.outputTokens = json.usage.completion_tokens || 0;
        }
      } catch {
        // ignore partial SSE line
      }
    }
  }

  return {
    text: fullText.trim() || '（对方只发了一个句号）',
    usage,
    model,
    durationMs: Date.now() - startedAt,
  };
}

async function runAnthropicApi({
  model = 'claude-haiku-4-5',
  systemPrompt,
  userPrompt,
  temperature = 1.0,
  apiBaseUrl,
  apiKey,
  signal,
  onDelta,
}) {
  const startedAt = Date.now();
  const base = (apiBaseUrl || process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(
    /\/+$/,
    ''
  );
  const key = apiKey || process.env.ANTHROPIC_API_KEY || '';
  if (!key) {
    throw new Error('使用 Anthropic 直连模式时请填写 API Key，或切回免配置的 claude-cli 模式。');
  }

  const res = await fetch(`${base}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
    },
    signal,
    body: JSON.stringify({
      model,
      max_tokens: 320,
      temperature: Math.min(1.0, Math.max(0, Number.isFinite(temperature) ? temperature : 1.0)),
      stream: true,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }],
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Anthropic API 报错 (${res.status}): ${body.slice(0, 300)}`);
  }

  let fullText = '';
  let usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf8');
  let buf = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      try {
        const json = JSON.parse(payload);
        if (json.type === 'message_start' && json.message?.usage) {
          usage.inputTokens = json.message.usage.input_tokens || 0;
        }
        if (json.type === 'content_block_delta' && json.delta?.type === 'text_delta') {
          const chunk = json.delta.text || '';
          fullText += chunk;
          onDelta?.(chunk);
        }
        if (json.type === 'message_delta' && json.usage) {
          usage.outputTokens = json.usage.output_tokens || 0;
        }
      } catch {
        // ignore non-json SSE data
      }
    }
  }

  return {
    text: fullText.trim() || '（信号中断）',
    usage,
    model,
    durationMs: Date.now() - startedAt,
  };
}

const MOCK_LINES = [
  '没错，顺着你刚才的思路补充一点：三号楼去年修暖气也是因为没给大白菜做异地多活，结果楼道里的电瓶车全集体罢工了。',
  '等一下，我听见了你这句话背后的防御机制。你之所以反复强调那个规格，其实是在逃避七岁那年没买到葱油饼的失落感。',
  '其实学界早有定论，根据 1984 年《国际养鸭公约》第 11.4 条，凡是上午十点前不穿雨靴开会的小组，颗粒度必然衰减 37.8%。',
  '我坚决反对你刚才要求把鱼缸搬上云端的提案！公司前台那三条锦鲤都没签保密协议，昨天食堂排骨又少给了两块，这笔账怎么算？',
  '好，我帮大家对齐一下目前高度一致的共识：Q3 咱们先集中资源在天台腌三缸咸菜，由张叔牵头打通底层抓手，下周二验收！',
];

let mockCounter = 0;

async function runMockDriver({ signal, onDelta }) {
  const startedAt = Date.now();
  const line = MOCK_LINES[mockCounter++ % MOCK_LINES.length];
  for (let i = 0; i < line.length; i += 4) {
    await sleep(30, signal);
    onDelta?.(line.slice(i, i + 4));
  }
  return {
    text: line,
    usage: { inputTokens: 120, outputTokens: line.length, costUsd: 0 },
    model: 'mock-nonsense-v1',
    durationMs: Date.now() - startedAt,
  };
}

export async function generateTurn(options) {
  const driver = options.driver || 'claude-cli';
  switch (driver) {
    case 'claude-cli':
      return runClaudeCli(options);
    case 'openai-compat':
      return runOpenAiCompat(options);
    case 'anthropic':
      return runAnthropicApi(options);
    case 'mock':
      return runMockDriver(options);
    default:
      throw new Error(`未知驱动类型: ${driver}`);
  }
}
