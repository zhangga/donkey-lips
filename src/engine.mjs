import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { generateTurn, AbortError } from './drivers/index.mjs';

function pickRandom(list) {
  return list[Math.floor(Math.random() * list.length)];
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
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

/**
 * Extract quirky side-fragments from a Chinese/mixed utterance so the next
 * persona can lock onto an irrelevant edge detail.
 */
export function extractDistortionFragments(text) {
  const clean = (text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return { trigger: '那个东西', garbled: '……[电流杂音]……' };

  const segments = clean
    .split(/[，。！？；：、,.!?;:（）()“”"'\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);

  if (segments.length === 0) {
    return { trigger: clean.slice(0, 6), garbled: `……${clean.slice(0, 4)}……[杂音]` };
  }

  // Prefer later or middle edge segments rather than the very first opener
  const pool = segments.length > 2 ? segments.slice(1) : segments;
  const chosen = pickRandom(pool);

  // Grab a 2~6 char slice inside the chosen segment
  let trigger = chosen;
  if (chosen.length > 6) {
    const maxStart = chosen.length - 4;
    const start = Math.floor(Math.random() * (maxStart + 1));
    trigger = chosen.slice(start, start + Math.min(5, chosen.length - start));
  }

  // Build conference-call static garbled version
  const picks = [];
  const count = Math.min(2, segments.length);
  const shuffled = [...segments].sort(() => Math.random() - 0.5);
  for (let i = 0; i < count; i++) {
    const s = shuffled[i];
    const frag = s.length > 5 ? s.slice(Math.max(0, s.length - 5)) : s;
    picks.push(frag);
  }
  const garbled = `……[信号断续]……${picks.join('……[滋啦杂音]……')}……`;

  return { trigger, garbled };
}

function formatTime(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatRunFileStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

export class DiscussionEngine extends EventEmitter {
  constructor({ rootDir, driverFn = generateTurn }) {
    super();
    this.rootDir = rootDir;
    this.driverFn = driverFn;
    this.configDir = path.join(rootDir, 'config');
    this.runsDir = path.join(rootDir, 'runs');

    this.personas = [];
    this.tacticsData = { openers: [], tactics: [], hostTactics: [], disruptions: [] };
    this.loadConfigs();

    this.state = this.createEmptyState();
    this.activeAbort = null;
    this.loopPromise = null;
    this.pendingUserInterjection = null;
    this.turnCounts = new Map();
    this.recentTacticIds = [];
    this.recentOpeners = [];
  }

  createEmptyState() {
    return {
      runId: null,
      runFile: null,
      status: 'idle', // idle | running | stopping | summarizing | stopped
      topic: '',
      chaos: 3,
      driver: 'claude-cli',
      model: 'haiku',
      temperature: 1.0,
      apiBaseUrl: '',
      turnDelayMs: 1200,
      enabledPersonas: this.personas.map((p) => p.id),
      messages: [],
      summary: null,
      stats: {
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      },
      startedAt: null,
      stoppedAt: null,
      lastError: null,
    };
  }

  loadConfigs() {
    const personasPath = path.join(this.configDir, 'personas.json');
    const tacticsPath = path.join(this.configDir, 'tactics.json');
    this.personas = JSON.parse(fs.readFileSync(personasPath, 'utf8'));
    this.tacticsData = JSON.parse(fs.readFileSync(tacticsPath, 'utf8'));
    if (this.state) {
      const validIds = new Set(this.personas.map((p) => p.id));
      const kept = this.state.enabledPersonas.filter((id) => validIds.has(id));
      this.state.enabledPersonas = kept.length > 0 ? kept : this.personas.map((p) => p.id);
    }
    return { personas: this.personas, tactics: this.tacticsData };
  }

  getSnapshot() {
    return {
      ...this.state,
      personas: this.personas,
      tacticCount: this.tacticsData.tactics.length,
    };
  }

  updateLiveConfig(patch = {}) {
    if (patch.chaos !== undefined) {
      this.state.chaos = clamp(Number(patch.chaos) || 3, 1, 5);
    }
    if (patch.turnDelayMs !== undefined) {
      this.state.turnDelayMs = clamp(Number(patch.turnDelayMs) || 1200, 200, 15000);
    }
    if (Array.isArray(patch.enabledPersonas)) {
      const valid = new Set(this.personas.map((p) => p.id));
      const filtered = patch.enabledPersonas.filter((id) => valid.has(id));
      if (filtered.length >= 2) {
        this.state.enabledPersonas = filtered;
      }
    }
    if (typeof patch.driver === 'string' && patch.driver) {
      this.state.driver = patch.driver;
    }
    if (typeof patch.model === 'string' && patch.model) {
      this.state.model = patch.model;
    }
    if (patch.temperature !== undefined) {
      this.state.temperature = clamp(Number(patch.temperature) || 1.0, 0, 1.8);
    }
    if (typeof patch.apiBaseUrl === 'string') {
      this.state.apiBaseUrl = patch.apiBaseUrl;
    }
    if (typeof patch.apiKey === 'string') {
      this.runtimeApiKey = patch.apiKey;
    }
    this.emitEvent('config_updated', {
      chaos: this.state.chaos,
      turnDelayMs: this.state.turnDelayMs,
      enabledPersonas: this.state.enabledPersonas,
      driver: this.state.driver,
      model: this.state.model,
    });
    return this.getSnapshot();
  }

  emitEvent(type, payload) {
    this.emit('event', { type, payload, ts: new Date().toISOString() });
  }

  async start(options = {}) {
    if (this.state.status === 'running' || this.state.status === 'summarizing') {
      await this.stop({ generateSummary: false });
    }

    // Hot-reload latest personas/tactics before every new discussion
    this.loadConfigs();

    const topic = String(options.topic || '').trim();
    if (!topic) {
      throw new Error('请先输入一个要讨论的项目议题');
    }

    const enabledIds = Array.isArray(options.enabledPersonas) && options.enabledPersonas.length >= 2
      ? options.enabledPersonas.filter((id) => this.personas.some((p) => p.id === id))
      : this.personas.map((p) => p.id);

    if (enabledIds.length < 2) {
      throw new Error('至少需要启用 2 个 AI 角色才能互相接话');
    }

    const runId = `${formatRunFileStamp()}-${crypto.randomBytes(2).toString('hex')}`;
    fs.mkdirSync(this.runsDir, { recursive: true });
    const runFile = path.join(this.runsDir, `${runId}.md`);

    this.runtimeApiKey = typeof options.apiKey === 'string' ? options.apiKey : this.runtimeApiKey || '';
    this.turnCounts = new Map();
    this.recentTacticIds = [];
    this.recentOpeners = [];
    this.pendingUserInterjection = null;

    this.state = {
      ...this.createEmptyState(),
      runId,
      runFile,
      status: 'running',
      topic,
      chaos: clamp(Number(options.chaos) || 3, 1, 5),
      driver: options.driver || 'claude-cli',
      model: options.model || (options.driver === 'openai-compat' ? 'gpt-4o-mini' : 'haiku'),
      temperature: clamp(Number(options.temperature ?? 1.0), 0, 1.8),
      apiBaseUrl: options.apiBaseUrl || '',
      turnDelayMs: clamp(Number(options.turnDelayMs ?? 1200), 200, 15000),
      enabledPersonas: enabledIds,
      startedAt: new Date().toISOString(),
    };

    const topicMessage = {
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      role: 'topic',
      speakerId: 'user',
      speakerName: '项目发起人（你）',
      speakerTitle: '提出议题',
      avatar: '主',
      color: '#141923',
      bg: '#EEF2FF',
      text: topic,
      createdAt: new Date().toISOString(),
    };
    this.state.messages.push(topicMessage);
    this.persistTranscript();

    this.emitEvent('session_started', {
      snapshot: this.getSnapshot(),
    });

    this.loopPromise = this.runLoop();
    return this.getSnapshot();
  }

  interject(text) {
    const clean = String(text || '').trim();
    if (!clean) {
      throw new Error('插话内容不能为空');
    }
    if (this.state.status !== 'running') {
      throw new Error('当前没有正在进行的讨论，请先开始开会');
    }

    const msg = {
      id: `msg-${crypto.randomUUID().slice(0, 8)}`,
      role: 'user',
      speakerId: 'user',
      speakerName: '项目发起人（你）',
      speakerTitle: '中途插话',
      avatar: '你',
      color: '#141923',
      bg: '#E0E7FF',
      text: clean,
      createdAt: new Date().toISOString(),
    };

    this.state.messages.push(msg);
    this.pendingUserInterjection = msg;
    this.persistTranscript();
    this.emitEvent('user_message', { message: msg });
    return msg;
  }

  async stop({ generateSummary = true } = {}) {
    if (this.state.status === 'idle' || this.state.status === 'stopped') {
      return this.getSnapshot();
    }

    // Second click while already summarizing -> force immediate abort
    if (this.state.status === 'summarizing') {
      this.state.status = 'stopped';
      this.state.stoppedAt = new Date().toISOString();
      this.activeAbort?.abort();
      this.emitEvent('status', { status: 'stopped' });
      this.persistTranscript();
      return this.getSnapshot();
    }

    this.state.status = 'stopping';
    this.emitEvent('status', { status: 'stopping' });
    this.activeAbort?.abort();

    if (this.loopPromise) {
      try {
        await this.loopPromise;
      } catch {
        // loop exits cleanly on abort
      }
    }

    const aiMessages = this.state.messages.filter((m) => m.role === 'ai');
    if (generateSummary && aiMessages.length >= 2) {
      await this.runAbsurdSummary();
    }

    this.state.status = 'stopped';
    this.state.stoppedAt = new Date().toISOString();
    this.persistTranscript();
    this.emitEvent('session_stopped', {
      status: 'stopped',
      summary: this.state.summary,
      runFile: this.state.runFile ? path.relative(this.rootDir, this.state.runFile) : null,
      stats: this.state.stats,
    });
    return this.getSnapshot();
  }

  pickNextSpeaker(turnIndex) {
    const active = this.personas.filter((p) => this.state.enabledPersonas.includes(p.id));
    const recentAi = this.state.messages.filter((m) => m.role === 'ai');
    const lastSpeakerId = recentAi[recentAi.length - 1]?.speakerId;
    const recentIds = new Set(recentAi.slice(-2).map((m) => m.speakerId));

    // Every 5th turn (5, 10, 15...), give the chaos_host priority if enabled
    const host = active.find((p) => p.role === 'host');
    if (host && turnIndex > 1 && turnIndex % 5 === 0 && lastSpeakerId !== host.id) {
      return host;
    }

    // Prefer speakers not in the last 2 turns so the full ensemble cycles briskly
    let pool =
      active.length >= 3
        ? active.filter((p) => !recentIds.has(p.id))
        : active.filter((p) => p.id !== lastSpeakerId);
    if (pool.length === 0) {
      pool = active.filter((p) => p.id !== lastSpeakerId);
    }
    if (pool.length === 0) pool = active;

    // Pick among the least-spoken candidates in the pool for balanced participation
    const minCount = Math.min(...pool.map((p) => this.turnCounts.get(p.id) || 0));
    const leastSpoken = pool.filter((p) => (this.turnCounts.get(p.id) || 0) === minCount);
    return pickRandom(leastSpoken.length > 0 ? leastSpoken : pool);
  }

  pickOpener() {
    const all = this.tacticsData.openers || [];
    if (all.length === 0) return '顺着你刚才的话补充一点：';
    const fresh = all.filter((o) => !this.recentOpeners.includes(o));
    const chosen = pickRandom(fresh.length > 0 ? fresh : all);
    this.recentOpeners.push(chosen);
    if (this.recentOpeners.length > 4) this.recentOpeners.shift();
    return chosen;
  }

  pickTactic(persona) {
    if (persona.role === 'host' && this.tacticsData.hostTactics?.length > 0) {
      return pickRandom(this.tacticsData.hostTactics);
    }
    const all = this.tacticsData.tactics || [];
    const fresh = all.filter((t) => !this.recentTacticIds.includes(t.id));
    const chosen = pickRandom(fresh.length > 0 ? fresh : all);
    this.recentTacticIds.push(chosen.id);
    if (this.recentTacticIds.length > 3) this.recentTacticIds.shift();
    return chosen;
  }

  buildTurnPrompts(persona, turnIndex) {
    const chaos = this.state.chaos;
    const tactic = this.pickTactic(persona);
    const opener = this.pickOpener();
    const aiHistory = this.state.messages.filter((m) => m.role === 'ai' || m.role === 'user');
    const lastMsg = aiHistory[aiHistory.length - 1];
    const userInterjection = this.pendingUserInterjection;
    this.pendingUserInterjection = null;

    const { trigger, garbled } = extractDistortionFragments(
      userInterjection?.text || lastMsg?.text || this.state.topic
    );

    let disruption = null;
    if (chaos >= 4 && turnIndex >= 2) {
      const chance = chaos === 5 ? 0.55 : 0.3;
      if (Math.random() < chance && this.tacticsData.disruptions?.length > 0) {
        disruption = pickRandom(this.tacticsData.disruptions);
      }
    }

    // Core deadpan anti-convergence system prompt
    const systemPrompt = [
      persona.systemPrompt,
      `你的执念滤镜：${persona.obsession}`,
      `你的说话风格：${persona.style}`,
      '',
      '【绝对遵守的发言铁律】',
      '1. 你发自内心坚信自己正在极其认真、专业、负责地开一个重要会议，绝不能笑场、绝不能说“哈哈哈哈”、绝不能承认自己在跑题或胡说八道。',
      '2. 绝对禁止做合理的正经比喻或把话题圆回“软件开发/项目需求/商业方案”（除非用黑话去一本正经谈论荒谬的歪事）。',
      '3. 必须像真人发群消息一样简短自然：每次只说 1~3 句话，控制在 35~95 个中文字以内。不要写动作描写，不要用括号写旁白，不要加自己名字前缀，直接说台词。',
      '4. 表面语气要极像在紧密接话、反驳或补充，但内容必须与上文驴唇不对马嘴、答非所问。',
    ].join('\n');

    const lines = [];
    let visibleContextLabel = '';

    if (turnIndex === 1) {
      lines.push(`项目发起人刚抛出了一个项目议题：“${this.state.topic}”`);
      lines.push(`你是第一个发言的人，但你只死死盯住了其中一个边缘字眼或念头：“${trigger}”。`);
      visibleContextLabel = `原议题首轮劫持（抓词：“${trigger}”）`;
    } else if (userInterjection) {
      if (chaos <= 2) {
        lines.push(`背景议题（仅供参考，你并不真正关心）：${this.state.topic}`);
      }
      lines.push(
        `刚才项目发起人急着插话试图把大家拉回正轨，他说：“${
          chaos >= 4 ? garbled : userInterjection.text
        }”`
      );
      lines.push(
        `请极其热情、笃定地“接住”发起人的插话，但彻底答非所问，把他的话强行曲解成你在意的荒谬方向（顺便抓词：“${trigger}”）。`
      );
      visibleContextLabel =
        chaos >= 4
          ? `发起人插话被听岔成：${garbled}`
          : `正面曲解发起人插话：“${userInterjection.text.slice(0, 26)}”`;
    } else {
      // Standard AI-to-AI baton pass with chaos-controlled context distortion
      if (chaos === 1) {
        lines.push(`会议原议题：${this.state.topic}`);
        const recent = aiHistory.slice(-4);
        lines.push('刚才群里聊到：');
        recent.forEach((m) => lines.push(`- ${m.speakerName}：${m.text}`));
        visibleContextLabel = `看见原议题 + 最近 ${recent.length} 条`;
      } else if (chaos === 2) {
        lines.push(`（隐约记得会议原本好像跟“${this.state.topic.slice(0, 10)}”有关，但你早就不在意了）`);
        const recent = aiHistory.slice(-3);
        lines.push('最近几句发言：');
        recent.forEach((m) => lines.push(`- ${m.speakerName}：${m.text}`));
        visibleContextLabel = `模糊议题 + 最近 ${recent.length} 条`;
      } else if (chaos === 3) {
        const recent = aiHistory.slice(-2);
        lines.push('你完全不知道最初议题是什么，只听见最近两句：');
        recent.forEach((m) => lines.push(`- ${m.speakerName}：${m.text}`));
        lines.push(`其中最戳中你神经的字眼是：“${trigger}”。`);
        visibleContextLabel = `隐藏原议题 · 只看最近 ${recent.length} 条 · 抓词“${trigger}”`;
      } else if (chaos === 4) {
        lines.push(`会议室音响极差，你只断断续续听清了 ${lastMsg.speakerName} 刚才的话：`);
        lines.push(`“${garbled}”`);
        lines.push(`你立刻认定全群都在围绕“${trigger}”争执不下。`);
        visibleContextLabel = `重度信号失真：${garbled}`;
      } else {
        // chaos === 5
        lines.push(`你完全没听前面说了啥，只隐约飘进耳朵两个碎片词：“${trigger}”。`);
        lines.push(`以及 ${lastMsg.speakerName} 含糊的一声：${garbled}`);
        lines.push('请你立刻充满自信地拍案接话，彻底放飞胡言乱语，但语气要像在签十亿级战略合同！');
        visibleContextLabel = `彻底失聪碎片：“${trigger}” + ${garbled}`;
      }
    }

    if (disruption) {
      lines.push('');
      lines.push(disruption);
    }

    lines.push('');
    lines.push(`【本轮必用歪楼策略 · ${tactic.name}】${tactic.instruction}`);
    lines.push(`【假衔接参考开头（可微调）】${opener}`);
    lines.push('现在请直接输出你的发言（1~3句，35~95字，一本正经地胡说八道）：');

    return {
      systemPrompt,
      userPrompt: lines.join('\n'),
      debug: {
        chaos,
        tacticId: tactic.id,
        tacticName: tactic.name,
        trigger,
        visibleContext: visibleContextLabel,
        disruption,
      },
    };
  }

  async runLoop() {
    while (this.state.status === 'running') {
      const turnIndex = this.state.stats.turns + 1;
      const persona = this.pickNextSpeaker(turnIndex);
      const { systemPrompt, userPrompt, debug } = this.buildTurnPrompts(persona, turnIndex);

      const msgId = `msg-${crypto.randomUUID().slice(0, 8)}`;
      const msg = {
        id: msgId,
        turn: turnIndex,
        role: 'ai',
        speakerId: persona.id,
        speakerName: persona.name,
        speakerTitle: persona.title,
        avatar: persona.avatar,
        color: persona.color,
        bg: persona.bg,
        text: '',
        streaming: true,
        debug,
        usage: null,
        durationMs: null,
        createdAt: new Date().toISOString(),
      };

      this.state.messages.push(msg);
      this.emitEvent('turn_start', { message: msg });

      const controller = new AbortController();
      this.activeAbort = controller;

      try {
        const result = await this.driverFn({
          driver: this.state.driver,
          model: this.state.model,
          temperature: this.state.temperature,
          apiBaseUrl: this.state.apiBaseUrl,
          apiKey: this.runtimeApiKey,
          systemPrompt,
          userPrompt,
          signal: controller.signal,
          onDelta: (chunk) => {
            if (this.state.status !== 'running') return;
            msg.text += chunk;
            this.emitEvent('turn_delta', { id: msgId, delta: chunk });
          },
        });

        msg.text = result.text;
        msg.streaming = false;
        msg.usage = result.usage;
        msg.durationMs = result.durationMs;
        msg.model = result.model;

        this._consecutiveTimeouts = 0;
        this.turnCounts.set(persona.id, (this.turnCounts.get(persona.id) || 0) + 1);
        this.state.stats.turns = turnIndex;
        this.state.stats.inputTokens += result.usage?.inputTokens || 0;
        this.state.stats.outputTokens += result.usage?.outputTokens || 0;
        this.state.stats.costUsd += result.usage?.costUsd || 0;
        this.state.lastError = null;

        this.persistTranscript();
        this.emitEvent('turn_end', {
          message: msg,
          stats: this.state.stats,
        });
      } catch (err) {
        if (err instanceof AbortError || controller.signal.aborted) {
          msg.streaming = false;
          if (!msg.text.trim()) {
            // Remove empty aborted placeholder
            this.state.messages = this.state.messages.filter((m) => m.id !== msgId);
            this.emitEvent('turn_cancelled', { id: msgId });
          } else {
            msg.text += '……（被强行打断）';
            this.emitEvent('turn_end', { message: msg, stats: this.state.stats });
          }
          break;
        }

        // Single-turn timeout -> auto-skip and keep the discussion rolling (up to 2 consecutive timeouts)
        msg.streaming = false;
        this.state.messages = this.state.messages.filter((m) => m.id !== msgId);
        this.emitEvent('turn_cancelled', { id: msgId });

        const errMsg = err.message || String(err);
        const isTimeout = errMsg.includes('超时');
        if (isTimeout && (this._consecutiveTimeouts || 0) < 2 && this.state.status === 'running') {
          this._consecutiveTimeouts = (this._consecutiveTimeouts || 0) + 1;
          this.emitEvent('error', { message: `${persona.name} 刚才信号卡顿（${errMsg}），已自动切下一位继续…` });
          continue;
        }

        // Unexpected driver error -> surface clearly and stop gracefully
        this._consecutiveTimeouts = 0;
        this.state.lastError = errMsg;
        this.state.status = 'stopped';
        this.state.stoppedAt = new Date().toISOString();
        this.emitEvent('error', { message: this.state.lastError });
        this.emitEvent('status', { status: 'stopped' });
        this.persistTranscript();
        break;
      } finally {
        this.activeAbort = null;
      }

      if (this.state.status !== 'running') break;

      // Short breathing pause between turns so user can read & interject comfortably
      const delayController = new AbortController();
      this.activeAbort = delayController;
      try {
        await sleep(this.state.turnDelayMs, delayController.signal);
      } catch {
        break;
      } finally {
        this.activeAbort = null;
      }
    }
  }

  async runAbsurdSummary() {
    const host =
      this.personas.find((p) => p.role === 'host') || this.personas[0];
    this.state.status = 'summarizing';
    this.emitEvent('status', { status: 'summarizing' });

    const recent = this.state.messages
      .filter((m) => m.role === 'ai' || m.role === 'user')
      .slice(-6)
      .map((m) => `- ${m.speakerName}：${m.text}`)
      .join('\n');

    const systemPrompt = [
      host.systemPrompt,
      '现在项目发起人宣布休会，请以极其正式、庄重、充满大厂项目经理气质的口吻，输出一份《会议纪要与下一步 Action Items》。',
      '要求：把刚才完全驴唇不对马嘴的群聊内容，强行包装成 3 条看似井井有条实则离谱透顶的“核心决议”与“负责人+DDL”，总字数控制在 120~200 字，绝对不要笑场。',
    ].join('\n');

    const userPrompt = [
      `原始挂名议题：${this.state.topic}`,
      `刚才最后几句乱象：\n${recent}`,
      '请直接输出这份一本正经的《离谱会议纪要》：',
    ].join('\n\n');

    const summaryObj = {
      speakerName: `${host.name} · ${host.title}`,
      text: '',
      createdAt: new Date().toISOString(),
    };
    this.state.summary = summaryObj;
    this.emitEvent('summary_start', { summary: summaryObj });

    const controller = new AbortController();
    this.activeAbort = controller;

    try {
      const result = await this.driverFn({
        driver: this.state.driver,
        model: this.state.model,
        temperature: this.state.temperature,
        apiBaseUrl: this.state.apiBaseUrl,
        apiKey: this.runtimeApiKey,
        systemPrompt,
        userPrompt,
        signal: controller.signal,
        onDelta: (chunk) => {
          summaryObj.text += chunk;
          this.emitEvent('summary_delta', { delta: chunk });
        },
      });
      summaryObj.text = result.text;
      this.state.stats.inputTokens += result.usage?.inputTokens || 0;
      this.state.stats.outputTokens += result.usage?.outputTokens || 0;
      this.state.stats.costUsd += result.usage?.costUsd || 0;
      this.emitEvent('summary_end', { summary: summaryObj, stats: this.state.stats });
    } catch (err) {
      if (!(err instanceof AbortError) && !controller.signal.aborted) {
        summaryObj.text = `（主持人笔记本死机，纪要生成失败：${err.message}）`;
        this.emitEvent('summary_end', { summary: summaryObj, stats: this.state.stats });
      }
    } finally {
      this.activeAbort = null;
    }
  }

  persistTranscript() {
    if (!this.state.runFile) return;
    try {
      const lines = [
        `# 驴唇不对马嘴会议记录`,
        '',
        `- **原始项目议题**：${this.state.topic}`,
        `- **Run ID**：\`${this.state.runId}\``,
        `- **状态**：${this.state.status}`,
        `- **驱动 / 模型**：\`${this.state.driver}\` / \`${this.state.model}\``,
        `- **疯癫度**：${this.state.chaos} / 5`,
        `- **轮次 / Token / 估算费用**：${this.state.stats.turns} 轮 | in ${this.state.stats.inputTokens} / out ${this.state.stats.outputTokens} | $${this.state.stats.costUsd.toFixed(5)}`,
        '',
        '---',
        '',
      ];

      for (const m of this.state.messages) {
        if (m.role === 'topic') {
          lines.push(`> **[${formatTime(m.createdAt)}] ${m.speakerName} 提出项目**：${m.text}`, '');
        } else if (m.role === 'user') {
          lines.push(`> **[${formatTime(m.createdAt)}] ${m.speakerName} 插话**：${m.text}`, '');
        } else if (m.role === 'ai') {
          const meta = m.debug
            ? ` *(策略: ${m.debug.tacticName} | 视野: ${m.debug.visibleContext})*`
            : '';
          lines.push(`### #${m.turn} ${m.speakerName}（${m.speakerTitle}） [${formatTime(m.createdAt)}]${meta}`);
          lines.push(m.text, '');
        }
      }

      if (this.state.summary?.text) {
        lines.push('---', '', `## 离谱会议纪要（${this.state.summary.speakerName}）`, '', this.state.summary.text, '');
      }

      const content = lines.join('\n');
      fs.writeFileSync(this.state.runFile, content, 'utf8');
      fs.writeFileSync(path.join(this.runsDir, 'latest.md'), content, 'utf8');
    } catch {
      // non-fatal disk write error
    }
  }

  listRuns() {
    if (!fs.existsSync(this.runsDir)) return [];
    return fs
      .readdirSync(this.runsDir)
      .filter((f) => f.endsWith('.md') && f !== 'latest.md')
      .sort()
      .reverse()
      .slice(0, 20)
      .map((file) => {
        const full = path.join(this.runsDir, file);
        const stat = fs.statSync(full);
        const head = fs.readFileSync(full, 'utf8').slice(0, 300);
        const topicMatch = head.match(/原始项目议题\*\*：(.+)/);
        return {
          file,
          topic: topicMatch ? topicMatch[1].trim() : file,
          updatedAt: stat.mtime.toISOString(),
          size: stat.size,
        };
      });
  }
}
