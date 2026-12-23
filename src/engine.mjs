import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { generateTurn, AbortError } from './drivers/index.mjs';
import {
  CHAOS_MIN,
  CHAOS_MAX,
  PARTICIPANTS_MIN,
  PARTICIPANTS_MAX,
  RELEVANCE_META,
  clampChaos,
  clampParticipantCount,
  loadChaosLevels,
  getChaosLevelConfig,
  computeRelevanceSlots,
  generateTopicRoster,
} from './roster.mjs';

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

function enrichPresetPersona(p) {
  const meta = RELEVANCE_META.unrelated;
  return {
    ...p,
    relevance: p.relevance || 'unrelated',
    relevanceLabel: p.relevanceLabel || '固定预设',
    relevanceShortLabel: p.relevanceShortLabel || '预设',
    relevanceColor: p.relevanceColor || meta.color,
    relevanceBg: p.relevanceBg || meta.bg,
    relevanceScore: typeof p.relevanceScore === 'number' ? p.relevanceScore : null,
    relevanceReason: p.relevanceReason || `来自 config/personas.json 的经典预设角色`,
  };
}

function summarizeSlotsFromPersonas(personas = []) {
  const slots = { core: 0, adjacent: 0, unrelated: 0, surreal: 0 };
  for (const p of personas) {
    if (p?.relevance && Object.prototype.hasOwnProperty.call(slots, p.relevance)) {
      slots[p.relevance] += 1;
    } else {
      slots.unrelated += 1;
    }
  }
  return slots;
}

export class DiscussionEngine extends EventEmitter {
  constructor({ rootDir, driverFn = generateTurn }) {
    super();
    this.rootDir = rootDir;
    this.driverFn = driverFn;
    this.configDir = path.join(rootDir, 'config');
    this.runsDir = path.join(rootDir, 'runs');

    this.presetPersonas = [];
    this.personas = [];
    this.tacticsData = { openers: [], tactics: [], hostTactics: [], disruptions: [] };
    this.chaosLevels = [];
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
    const defaultChaos = 3;
    const defaultCount = 5;
    const levelCfg = getChaosLevelConfig(this.chaosLevels, defaultChaos);
    return {
      runId: null,
      runFile: null,
      status: 'idle', // idle | casting | running | stopping | summarizing | stopped
      topic: '',
      chaos: defaultChaos,
      chaosMin: CHAOS_MIN,
      chaosMax: CHAOS_MAX,
      participantCount: defaultCount,
      participantsMin: PARTICIPANTS_MIN,
      participantsMax: PARTICIPANTS_MAX,
      rosterMode: 'auto', // auto | preset
      rosterSource: 'preset', // preset | ai | mock | fallback | custom
      rosterSlots: computeRelevanceSlots(defaultCount, levelCfg).slots,
      rosterWarning: null,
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
    this.presetPersonas = JSON.parse(fs.readFileSync(personasPath, 'utf8')).map(enrichPresetPersona);
    this.tacticsData = JSON.parse(fs.readFileSync(tacticsPath, 'utf8'));
    this.chaosLevels = loadChaosLevels(this.configDir);

    if (!this.state || this.state.rosterMode === 'preset' || this.state.status === 'idle') {
      this.personas = this.presetPersonas;
    }

    if (this.state) {
      const validIds = new Set(this.personas.map((p) => p.id));
      const kept = this.state.enabledPersonas.filter((id) => validIds.has(id));
      this.state.enabledPersonas = kept.length > 0 ? kept : this.personas.map((p) => p.id);
    }

    return {
      personas: this.personas,
      presetPersonas: this.presetPersonas,
      tactics: this.tacticsData,
      chaosLevels: this.chaosLevels,
    };
  }

  getChaosConfig(chaos = this.state.chaos) {
    return getChaosLevelConfig(this.chaosLevels, chaos);
  }

  getSnapshot() {
    const pools = this.tacticsData.tacticPools || {};
    const tacticCount =
      Object.values(pools).reduce((sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0), 0) ||
      this.tacticsData.tactics?.length ||
      0;

    return {
      ...this.state,
      personas: this.personas,
      presetPersonas: this.presetPersonas,
      chaosLevels: this.chaosLevels,
      chaosLevelConfig: this.getChaosConfig(this.state.chaos),
      tacticCount,
    };
  }

  updateLiveConfig(patch = {}) {
    if (patch.chaos !== undefined) {
      this.state.chaos = clampChaos(patch.chaos, this.state.chaos);
    }
    if (patch.participantCount !== undefined) {
      this.state.participantCount = clampParticipantCount(
        patch.participantCount,
        this.state.participantCount
      );
    }
    if (patch.rosterMode === 'auto' || patch.rosterMode === 'preset') {
      this.state.rosterMode = patch.rosterMode;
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

    const levelCfg = this.getChaosConfig(this.state.chaos);
    if (this.state.status === 'idle') {
      this.state.rosterSlots = computeRelevanceSlots(this.state.participantCount, levelCfg).slots;
    }

    this.emitEvent('config_updated', {
      chaos: this.state.chaos,
      chaosLevelConfig: levelCfg,
      participantCount: this.state.participantCount,
      rosterMode: this.state.rosterMode,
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

  async generateRosterPreview(options = {}) {
    this.loadConfigs();
    const topic = String(options.topic || '').trim();
    if (!topic) {
      throw new Error('请先输入讨论话题，再生成对应角色阵容');
    }

    const chaos = clampChaos(options.chaos ?? this.state.chaos ?? 3);
    const count = clampParticipantCount(options.participantCount ?? this.state.participantCount ?? 5);
    const levelConfig = this.getChaosConfig(chaos);

    const driver = options.driver || this.state.driver || 'claude-cli';
    const model =
      options.model || this.state.model || (driver === 'openai-compat' ? 'gpt-4o-mini' : 'haiku');

    return generateTopicRoster({
      topic,
      count,
      chaos,
      levelConfig,
      driverFn: this.driverFn,
      driverOptions: {
        driver,
        model,
        temperature: options.temperature ?? this.state.temperature ?? 0.95,
        apiBaseUrl: options.apiBaseUrl ?? this.state.apiBaseUrl ?? '',
        apiKey: typeof options.apiKey === 'string' ? options.apiKey : this.runtimeApiKey || '',
      },
      basePersonas: this.presetPersonas,
    });
  }

  async start(options = {}) {
    if (
      this.state.status === 'running' ||
      this.state.status === 'casting' ||
      this.state.status === 'summarizing'
    ) {
      await this.stop({ generateSummary: false });
    }

    // Hot-reload latest personas/tactics/chaos levels before every new discussion
    this.loadConfigs();

    const topic = String(options.topic || '').trim();
    if (!topic) {
      throw new Error('请先输入一个要讨论的项目议题');
    }

    const chaos = clampChaos(options.chaos ?? this.state.chaos ?? 3);
    const levelConfig = this.getChaosConfig(chaos);
    const rosterMode = options.rosterMode === 'preset' ? 'preset' : 'auto';
    const driver = options.driver || 'claude-cli';
    const model = options.model || (driver === 'openai-compat' ? 'gpt-4o-mini' : 'haiku');
    const temperature = clamp(Number(options.temperature ?? 1.0), 0, 1.8);
    const apiBaseUrl = options.apiBaseUrl || '';
    const turnDelayMs = clamp(Number(options.turnDelayMs ?? 1200), 200, 15000);

    const hasCustomPersonas =
      rosterMode === 'auto' &&
      Array.isArray(options.customPersonas) &&
      options.customPersonas.length >= 2;

    const requestedCount = hasCustomPersonas
      ? clampParticipantCount(options.customPersonas.length)
      : clampParticipantCount(
          options.participantCount ??
            (rosterMode === 'preset'
              ? Array.isArray(options.enabledPersonas) && options.enabledPersonas.length >= 2
                ? options.enabledPersonas.length
                : this.presetPersonas.length
              : this.state.participantCount ?? 5)
        );

    const runId = `${formatRunFileStamp()}-${crypto.randomBytes(2).toString('hex')}`;
    fs.mkdirSync(this.runsDir, { recursive: true });
    const runFile = path.join(this.runsDir, `${runId}.md`);

    this.runtimeApiKey =
      typeof options.apiKey === 'string' ? options.apiKey : this.runtimeApiKey || '';
    this.turnCounts = new Map();
    this.recentTacticIds = [];
    this.recentOpeners = [];
    this.pendingUserInterjection = null;

    let resolvedPersonas = null;
    let enabledIds = [];
    let rosterSource = 'preset';
    let rosterSlots = computeRelevanceSlots(requestedCount, levelConfig).slots;

    if (rosterMode === 'preset') {
      resolvedPersonas = this.presetPersonas;
      if (Array.isArray(options.enabledPersonas) && options.enabledPersonas.length >= 2) {
        enabledIds = options.enabledPersonas.filter((id) =>
          this.presetPersonas.some((p) => p.id === id)
        );
      } else if (options.participantCount !== undefined) {
        const take = Math.min(requestedCount, this.presetPersonas.length);
        enabledIds = this.presetPersonas.slice(0, take).map((p) => p.id);
      } else {
        enabledIds = this.presetPersonas.map((p) => p.id);
      }
      if (enabledIds.length < 2) {
        throw new Error('至少需要启用 2 个 AI 角色才能互相接话');
      }
      rosterSource = 'preset';
      rosterSlots = summarizeSlotsFromPersonas(
        this.presetPersonas.filter((p) => enabledIds.includes(p.id))
      );
    } else if (hasCustomPersonas) {
      resolvedPersonas = options.customPersonas.slice(0, PARTICIPANTS_MAX);
      enabledIds = resolvedPersonas.map((p) => p.id);
      rosterSource = options.rosterSource || 'custom';
      rosterSlots = summarizeSlotsFromPersonas(resolvedPersonas);
    }

    // If auto mode without pre-generated personas and driver is mock, build synchronously now
    if (!resolvedPersonas && driver === 'mock') {
      const cast = await generateTopicRoster({
        topic,
        count: requestedCount,
        chaos,
        levelConfig,
        driverFn: this.driverFn,
        driverOptions: { driver: 'mock', model },
        basePersonas: this.presetPersonas,
      });
      resolvedPersonas = cast.personas;
      enabledIds = resolvedPersonas.map((p) => p.id);
      rosterSource = cast.source;
      rosterSlots = cast.slots;
    }

    const needsAsyncCast = !resolvedPersonas;
    this.personas = resolvedPersonas || [];

    this.state = {
      ...this.createEmptyState(),
      runId,
      runFile,
      status: needsAsyncCast ? 'casting' : 'running',
      topic,
      chaos,
      participantCount: resolvedPersonas ? enabledIds.length : requestedCount,
      rosterMode,
      rosterSource: needsAsyncCast ? 'ai' : rosterSource,
      rosterSlots,
      rosterWarning: null,
      driver,
      model,
      temperature,
      apiBaseUrl,
      turnDelayMs,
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

    if (needsAsyncCast) {
      this.loopPromise = this.castAndRunLoop({
        topic,
        count: requestedCount,
        chaos,
        levelConfig,
      });
    } else {
      this.loopPromise = this.runLoop();
    }

    return this.getSnapshot();
  }

  async castAndRunLoop({ topic, count, chaos, levelConfig }) {
    const controller = new AbortController();
    this.activeAbort = controller;

    try {
      const cast = await generateTopicRoster({
        topic,
        count,
        chaos,
        levelConfig,
        driverFn: this.driverFn,
        driverOptions: {
          driver: this.state.driver,
          model: this.state.model,
          temperature: this.state.temperature,
          apiBaseUrl: this.state.apiBaseUrl,
          apiKey: this.runtimeApiKey,
        },
        basePersonas: this.presetPersonas,
        signal: controller.signal,
      });

      if (controller.signal.aborted || this.state.status !== 'casting') {
        return;
      }

      this.personas = cast.personas;
      this.state.enabledPersonas = cast.personas.map((p) => p.id);
      this.state.participantCount = cast.personas.length;
      this.state.rosterSlots = cast.slots;
      this.state.rosterSource = cast.source;
      this.state.rosterWarning = cast.warning || null;

      if (cast.usage) {
        this.state.stats.inputTokens += cast.usage.inputTokens || 0;
        this.state.stats.outputTokens += cast.usage.outputTokens || 0;
        this.state.stats.costUsd += cast.usage.costUsd || 0;
      }

      this.state.status = 'running';
      this.persistTranscript();

      this.emitEvent('casting_done', {
        snapshot: this.getSnapshot(),
        warning: cast.warning || null,
      });
    } catch (err) {
      if (err instanceof AbortError || controller.signal.aborted) {
        return;
      }
      this.state.lastError = err.message || String(err);
      this.state.status = 'stopped';
      this.state.stoppedAt = new Date().toISOString();
      this.emitEvent('error', { message: this.state.lastError });
      this.emitEvent('status', { status: 'stopped' });
      this.persistTranscript();
      return;
    } finally {
      this.activeAbort = null;
    }

    await this.runLoop();
  }

  interject(text) {
    const clean = String(text || '').trim();
    if (!clean) {
      throw new Error('插话内容不能为空');
    }
    if (this.state.status !== 'running' && this.state.status !== 'casting') {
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
    if (generateSummary && aiMessages.length >= 2 && this.personas.length > 0) {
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
    if (active.length === 0) {
      return this.personas[0] || this.presetPersonas[0];
    }

    const recentAi = this.state.messages.filter((m) => m.role === 'ai');
    const lastSpeakerId = recentAi[recentAi.length - 1]?.speakerId;
    const recentIds = new Set(recentAi.slice(-2).map((m) => m.speakerId));

    // Scale host summary cadence smoothly with participant count (every 4~8 turns)
    const host = active.find((p) => p.role === 'host');
    const hostCadence = Math.max(4, Math.min(8, active.length));
    if (host && turnIndex > 1 && turnIndex % hostCadence === 0 && lastSpeakerId !== host.id) {
      return host;
    }

    // Prefer speakers not in the last 2 turns so larger casts cycle briskly
    let pool =
      active.length >= 3
        ? active.filter((p) => !recentIds.has(p.id))
        : active.filter((p) => p.id !== lastSpeakerId);
    if (pool.length === 0) {
      pool = active.filter((p) => p.id !== lastSpeakerId);
    }
    if (pool.length === 0) pool = active;

    // Pick among the least-spoken candidates for balanced participation
    const minCount = Math.min(...pool.map((p) => this.turnCounts.get(p.id) || 0));
    const leastSpoken = pool.filter((p) => (this.turnCounts.get(p.id) || 0) === minCount);
    return pickRandom(leastSpoken.length > 0 ? leastSpoken : pool);
  }

  pickOpener(levelConfig) {
    const poolName = levelConfig?.openerPool || 'classic';
    const all =
      this.tacticsData.openerPools?.[poolName] ||
      this.tacticsData.openers ||
      ['顺着你刚才的话补充一点：'];
    const fresh = all.filter((o) => !this.recentOpeners.includes(o));
    const chosen = pickRandom(fresh.length > 0 ? fresh : all);
    this.recentOpeners.push(chosen);
    if (this.recentOpeners.length > 4) this.recentOpeners.shift();
    return chosen;
  }

  pickTactic(persona, levelConfig) {
    if (persona.role === 'host') {
      const hostPoolName = levelConfig?.hostTacticPool || 'classic';
      const hostPool =
        this.tacticsData.hostTacticPools?.[hostPoolName] || this.tacticsData.hostTactics || [];
      if (hostPool.length > 0) return pickRandom(hostPool);
    }

    const poolNames = Array.isArray(levelConfig?.tacticPools) && levelConfig.tacticPools.length > 0
      ? levelConfig.tacticPools
      : ['classic'];

    const combined = [];
    const seen = new Set();
    for (const name of poolNames) {
      const list = this.tacticsData.tacticPools?.[name] || [];
      for (const item of list) {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          combined.push(item);
        }
      }
    }

    const all = combined.length > 0 ? combined : this.tacticsData.tactics || [];
    const fresh = all.filter((t) => !this.recentTacticIds.includes(t.id));
    const chosen = pickRandom(fresh.length > 0 ? fresh : all);
    this.recentTacticIds.push(chosen.id);
    if (this.recentTacticIds.length > 3) this.recentTacticIds.shift();
    return chosen;
  }

  pickDisruption(levelConfig, turnIndex) {
    const chance = Number(levelConfig?.disruptionChance) || 0;
    if (chance <= 0 || turnIndex < 2) return null;
    if (Math.random() >= chance) return null;

    const poolName = levelConfig?.disruptionPool || 'office';
    const pool =
      this.tacticsData.disruptionPools?.[poolName] || this.tacticsData.disruptions || [];
    if (pool.length === 0) return null;
    return pickRandom(pool);
  }

  buildTierSystemRules(levelConfig) {
    const [minLen, maxLen] = levelConfig.lengthRange || [40, 100];

    if (levelConfig.tier === 'pseudo_rigorous') {
      const isLevel1 = levelConfig.level === 1;
      return [
        '【绝对遵守的发言铁律 · 伪严谨胡说模式】',
        '1. 你发自内心坚信自己正在进行一场极高规格的硬核学术/专业攻关会议，绝对不许笑场、不许说“哈哈”、不许承认自己在胡扯或调侃。',
        isLevel1
          ? '2. 核心目标（胡说八道但极像那么回事）：必须 100% 停留在当前议题的真实专业领域内！密集使用该领域正统的术语、概念、推导步骤、引理/定理编号、边界条件或技术参数（若为数学/科学/工程话题，请大量穿插看似精密的伪证明、伪公式、伪推导，善用 ζ(s)、Re(s)=1/2、∑、∫、∀、∃、⇒、≠、≤、∞、Γ(s) 等简洁 Unicode 符号，切勿输出原始 LaTeX 反斜杠命令），但在推理最关键处巧妙埋入循环论证、非法极限交换、凭空虚构引理或自相矛盾的伪反例——让外行扫一眼以为是顶级论文，细推才发现全是离谱鬼话！'
          : '2. 核心目标（硬核偏执民科模式）：依然紧扣当前议题的专业框架，大量堆砌公式、引理编号、符号定义与专业术语，但可以更大胆地抛出“民科式惊天突破”“自创进制/公理体系”“激烈互怼对方推导前提”的荒诞伪推导；使用简洁 Unicode 数学/专业符号，不要输出原始 LaTeX 反斜杠命令。',
        '3. 严格禁止脱离原专业去聊菜市场、物业、暖气管、鱼缸、排骨、童年创伤等无关市井生活细节！所有荒谬都必须发生在“专业推理/证明/论证”内部。',
        `4. 像专家群里快节奏研讨一样直切重点：每次说 2~4 句话，控制在 ${minLen}~${maxLen} 个中文字以内。不要写动作描写、不要加括号旁白、不要加自己名字前缀，直接输出台词。`,
      ];
    }

    if (levelConfig.tier === 'cross_domain') {
      return [
        '【绝对遵守的发言铁律 · 跨界错频模式】',
        '1. 你发自内心坚信自己正在极其专业、严肃地推进这场重要研讨会，绝不能笑场、绝不能承认自己在歪楼或胡说八道。',
        '2. 请死死站在你自己头衔与执念的视角，把议题或上一句里的专业词汇强行翻译成你所在行业的框架/模型/黑话来严肃论证，制造强烈的跨学科碰撞或同词异义错位感。',
        `3. 像真人发群消息一样紧凑犀利：每次说 1~3 句话，控制在 ${minLen}~${maxLen} 个中文字以内。不要写动作描写、不要用括号写旁白、不要加自己名字前缀，直接说台词。`,
      ];
    }

    if (levelConfig.tier === 'classic_chaos') {
      return [
        '【绝对遵守的发言铁律 · 经典驴唇模式】',
        '1. 你发自内心坚信自己正在极其认真、专业、负责地开一个重要会议，绝不能笑场、绝不能说“哈哈哈哈”、绝不能承认自己在跑题或胡说八道。',
        '2. 绝对禁止把话题圆回正经的理性方案，表面语气要极像在紧密接话、反驳或补充，但内容必须与上文驴唇不对马嘴、答非所问。',
        `3. 必须像真人发群消息一样简短自然：每次只说 1~3 句话，控制在 ${minLen}~${maxLen} 个中文字以内。不要写动作描写，不要用括号写旁白，不要加自己名字前缀，直接说台词。`,
      ];
    }

    return [
      '【绝对遵守的发言铁律 · 高阶发癫模式】',
      '1. 尽管你的思维和身份已彻底突破常规现实，你依然要保持“出席国际世纪峰会/签署十亿级条约”的极致庄重与死板认真，绝不笑场、绝不吐槽自己疯了。',
      '2. 彻底放飞因果律与想象边界，把飘进耳朵的碎片词当成关乎宇宙或重大制度的硬性约束，极其笃定地拍板、反驳或颁布荒诞方案。',
      `3. 节奏凌厉像群聊抢话：每次只说 1~3 句话，控制在 ${minLen}~${maxLen} 个中文字以内。不要写动作描写，不要用括号写旁白，不要加自己名字前缀，直接说台词。`,
    ];
  }

  buildTurnPrompts(persona, turnIndex) {
    const chaos = this.state.chaos;
    const levelConfig = this.getChaosConfig(chaos);
    const tactic = this.pickTactic(persona, levelConfig);
    const opener = this.pickOpener(levelConfig);
    const aiHistory = this.state.messages.filter((m) => m.role === 'ai' || m.role === 'user');
    const lastMsg = aiHistory[aiHistory.length - 1];
    const userInterjection = this.pendingUserInterjection;
    this.pendingUserInterjection = null;

    const { trigger, garbled } = extractDistortionFragments(
      userInterjection?.text || lastMsg?.text || this.state.topic
    );

    const disruption = this.pickDisruption(levelConfig, turnIndex);

    const systemPrompt = [
      persona.systemPrompt,
      `你的执念滤镜：${persona.obsession}`,
      `你的说话风格：${persona.style}`,
      '',
      ...this.buildTierSystemRules(levelConfig),
    ].join('\n');

    const lines = [];
    let visibleContextLabel = '';
    const windowSize = levelConfig.historyWindow || 4;
    const [minLen, maxLen] = levelConfig.lengthRange || [40, 100];

    if (turnIndex === 1) {
      if (levelConfig.tier === 'pseudo_rigorous') {
        lines.push(`本次硬核专题研讨议题：“${this.state.topic}”`);
        lines.push(
          '你是第一位发言的专家。请直接围绕该议题抛出一段看起来极度专业、结构严谨（包含具体公式/符号/引理或方法论步骤），但核心推理其实荒诞虚构的开篇论证！'
        );
        visibleContextLabel = `首轮伪严谨开题（完整原议题）`;
      } else if (levelConfig.tier === 'cross_domain') {
        lines.push(`本次研讨议题：“${this.state.topic}”`);
        lines.push(
          '你是第一位发言的参会者。请立刻从你自己的职业/学科滤镜出发，对这个议题发表一段一本正经却明显跨界错位的开场见解！'
        );
        visibleContextLabel = `首轮跨界开题（完整原议题）`;
      } else {
        lines.push(`项目发起人刚抛出了一个议题：“${this.state.topic}”`);
        lines.push(`你是第一个发言的人，但你只死死盯住了其中一个边缘字眼或念头：“${trigger}”。`);
        visibleContextLabel = `原议题首轮劫持（抓词：“${trigger}”）`;
      }
    } else if (userInterjection) {
      if (levelConfig.tier === 'pseudo_rigorous') {
        lines.push(`当前专题议题：${this.state.topic}`);
        const recent = aiHistory.slice(-Math.min(4, windowSize));
        if (recent.length > 0) {
          lines.push('刚才讨论脉络：');
          recent.forEach((m) => lines.push(`- ${m.speakerName}（${m.speakerTitle}）：${m.text}`));
        }
        lines.push(`刚才发起人插话提问/质疑：“${userInterjection.text}”`);
        lines.push(
          '请你以权威专家的笃定姿态正面接住他的质疑，用更加晦涩精密的伪公式、自创引理或虚构文献向他“严谨证明”他担心的问题其实已被你的推导完美消解！'
        );
        visibleContextLabel = `学术级硬拗回应发起人：“${userInterjection.text.slice(0, 24)}”`;
      } else {
        if (chaos <= 5) {
          lines.push(`背景议题（仅供参考）：${this.state.topic}`);
        }
        lines.push(
          `刚才项目发起人急着插话试图把大家拉回正轨，他说：“${
            chaos >= 8 ? garbled : userInterjection.text
          }”`
        );
        lines.push(
          `请极其热情、笃定地“接住”发起人的插话，但彻底答非所问，把他的话强行曲解成你在意的荒谬方向（顺便抓词：“${trigger}”）。`
        );
        visibleContextLabel =
          chaos >= 8
            ? `发起人插话被听岔成：${garbled}`
            : `正面曲解发起人插话：“${userInterjection.text.slice(0, 26)}”`;
      }
    } else {
      const mode = levelConfig.contextMode;
      if (mode === 'full_deep') {
        lines.push(`专题研讨议题：${this.state.topic}`);
        const recent = aiHistory.slice(-windowSize);
        lines.push('前面各位专家的论证记录：');
        recent.forEach((m) => lines.push(`- ${m.speakerName}（${m.speakerTitle}）：${m.text}`));
        lines.push(
          '请紧扣上面出现的具体符号、引理、数值或论证步骤继续推进、补证或挑刺——表面极度专业严谨，实质暗藏荒谬逻辑！'
        );
        visibleContextLabel = `深度连贯 · 原议题 + 近 ${recent.length} 条`;
      } else if (mode === 'full_crank') {
        lines.push(`专题研讨议题：${this.state.topic}`);
        const recent = aiHistory.slice(-windowSize);
        lines.push('刚才研讨记录：');
        recent.forEach((m) => lines.push(`- ${m.speakerName}（${m.speakerTitle}）：${m.text}`));
        lines.push(
          '请沿用专业语境，带着偏执民科/边缘学派的锋芒，用看似硬核的推导、自创公理或反例强势改写刚才的结论。'
        );
        visibleContextLabel = `偏执研讨 · 原议题 + 近 ${recent.length} 条`;
      } else if (mode === 'topic_cross') {
        lines.push(`原议题：${this.state.topic}`);
        const recent = aiHistory.slice(-windowSize);
        lines.push('刚才群里聊到：');
        recent.forEach((m) => lines.push(`- ${m.speakerName}（${m.speakerTitle}）：${m.text}`));
        lines.push('请把你所在学科/行业的理论硬套到当前讨论中，一本正经地解构或推翻刚才的思路。');
        visibleContextLabel = `跨界套用 · 原议题 + 近 ${recent.length} 条`;
      } else if (mode === 'topic_misread') {
        lines.push(`原议题：${this.state.topic}`);
        const recent = aiHistory.slice(-windowSize);
        lines.push('刚才群里聊到：');
        recent.forEach((m) => lines.push(`- ${m.speakerName}（${m.speakerTitle}）：${m.text}`));
        lines.push(`你特别敏锐地抓住了刚才话里的一个词：“${trigger}”，并完全按自己行业的行话来理解它。`);
        visibleContextLabel = `术语错频 · 原议题 + 近 ${recent.length} 条 · 词“${trigger}”`;
      } else if (mode === 'fuzzy_drift') {
        lines.push(`（隐约记得会议原本好像跟“${this.state.topic.slice(0, 10)}”有关，但你早就不太在意了）`);
        const recent = aiHistory.slice(-windowSize);
        lines.push('最近几句发言：');
        recent.forEach((m) => lines.push(`- ${m.speakerName}：${m.text}`));
        lines.push(`你死死盯住了其中一个边缘词：“${trigger}”。`);
        visibleContextLabel = `模糊议题 · 近 ${recent.length} 条 · 抓词“${trigger}”`;
      } else if (mode === 'classic_blind') {
        const recent = aiHistory.slice(-windowSize);
        lines.push('你完全不知道最初议题是什么，只听见最近两句：');
        recent.forEach((m) => lines.push(`- ${m.speakerName}：${m.text}`));
        lines.push(`其中最戳中你神经的字眼是：“${trigger}”。`);
        visibleContextLabel = `隐藏原议题 · 近 ${recent.length} 条 · 抓词“${trigger}”`;
      } else if (mode === 'partial_static') {
        const prev = aiHistory.length >= 2 ? aiHistory[aiHistory.length - 2] : null;
        lines.push('你完全不知道原议题，且刚才有点走神，只断断续续听到：');
        if (prev) lines.push(`- ${prev.speakerName}：${prev.text}`);
        lines.push(`- ${lastMsg.speakerName}（听岔了半句）：${garbled}`);
        lines.push(`你一口咬定大家正在为“${trigger}”争执不下。`);
        visibleContextLabel = `局部听岔 · 抓词“${trigger}” + ${garbled}`;
      } else if (mode === 'heavy_static') {
        lines.push(`会议室音响极差，你只断断续续听清了 ${lastMsg.speakerName} 刚才的话：`);
        lines.push(`“${garbled}”`);
        lines.push(`你立刻认定全群都在围绕“${trigger}”争执不下。`);
        visibleContextLabel = `重度信号失真：${garbled}`;
      } else if (mode === 'deaf_fragments') {
        lines.push(`你几乎完全没听前面说了啥，只隐约飘进耳朵一个碎片词：“${trigger}”。`);
        lines.push(`以及 ${lastMsg.speakerName} 含糊的一声：${garbled}`);
        lines.push('请你立刻充满自信地拍案接话，用你荒诞的身份和平行宇宙逻辑一本正经地展开大论！');
        visibleContextLabel = `平行宇宙失聪碎片：“${trigger}” + ${garbled}`;
      } else {
        // cosmic_chaos (level 10)
        lines.push(`你完全处于彻底失聪的平行维度里，耳边只闪过一个孤立碎词：“${trigger}”，夹杂着电流声：${garbled}`);
        lines.push(
          '请你立刻以签署世纪宇宙条约般的极度庄重语气拍案发言，把一切常识、物理与时间彻底甩在脑后，绝不笑场！'
        );
        visibleContextLabel = `终极失聪碎词：“${trigger}”`;
      }
    }

    if (disruption) {
      lines.push('');
      lines.push(disruption);
    }

    lines.push('');
    lines.push(`【本轮必用策略 · ${tactic.name}】${tactic.instruction}`);
    lines.push(`【衔接参考开头（可自然改写）】${opener}`);
    lines.push(
      levelConfig.tier === 'pseudo_rigorous'
        ? `现在请直接输出你的专业发言（2~4句，${minLen}~${maxLen}字，胡说八道但必须看起来极像硬核论证）：`
        : `现在请直接输出你的发言（1~3句，${minLen}~${maxLen}字，一本正经绝不笑场）：`
    );

    return {
      systemPrompt,
      userPrompt: lines.join('\n'),
      debug: {
        chaos,
        chaosName: levelConfig.name,
        chaosTag: levelConfig.shortTag,
        chaosColor: levelConfig.badgeColor,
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
      if (!persona) break;

      const { systemPrompt, userPrompt, debug } = this.buildTurnPrompts(persona, turnIndex);

      const msgId = `msg-${crypto.randomUUID().slice(0, 8)}`;
      const msg = {
        id: msgId,
        turn: turnIndex,
        role: 'ai',
        speakerId: persona.id,
        speakerName: persona.name,
        speakerTitle: persona.title,
        speakerRelevance: persona.relevanceShortLabel || persona.relevanceLabel || '',
        speakerRelevanceScore: persona.relevanceScore,
        speakerRelevanceColor: persona.relevanceColor,
        speakerRelevanceBg: persona.relevanceBg,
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
          maxTokens: this.state.chaos <= 2 ? 640 : 480,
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
          this.emitEvent('error', {
            message: `${persona.name} 刚才信号卡顿（${errMsg}），已自动切下一位继续…`,
          });
          continue;
        }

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
      this.personas.find((p) => p.role === 'host') || this.personas[0] || this.presetPersonas[0];
    if (!host) return;

    const levelConfig = this.getChaosConfig(this.state.chaos);
    this.state.status = 'summarizing';
    this.emitEvent('status', { status: 'summarizing' });

    const recent = this.state.messages
      .filter((m) => m.role === 'ai' || m.role === 'user')
      .slice(-6)
      .map((m) => `- ${m.speakerName}（${m.speakerTitle}）：${m.text}`)
      .join('\n');

    const isPseudoRigorous = levelConfig.tier === 'pseudo_rigorous';
    const summaryLabel = isPseudoRigorous ? '阶段性伪学术论证纪要' : '离谱会议纪要';

    const systemPrompt = isPseudoRigorous
      ? [
          host.systemPrompt,
          '现在专题研讨会宣布休会，请以极其正式、庄重的学术会议主席/首席评审口吻，输出一份《阶段性核心论证与下一步攻关纪要》。',
          '要求：把各位专家刚才一本正经胡扯出来的伪引理、伪公式与互相矛盾的结论，强行整理成 3 条看起来极像顶刊摘要、实则逻辑荒诞的“核心定理进展”与“下一阶段待证引理（含负责人）”，使用简洁 Unicode 数学/专业符号，总字数 150~240 字，绝对不要笑场。',
        ].join('\n')
      : [
          host.systemPrompt,
          '现在项目发起人宣布休会，请以极其正式、庄重、充满大厂项目经理或国际峰会秘书长气质的口吻，输出一份《会议纪要与下一步 Action Items》。',
          '要求：把刚才完全驴唇不对马嘴的群聊内容，强行包装成 3 条看似井井有条实则离谱透顶的“核心决议”与“负责人+DDL”，总字数控制在 120~200 字，绝对不要笑场。',
        ].join('\n');

    const userPrompt = [
      `原始议题：${this.state.topic}`,
      `当前疯癫等级：${levelConfig.level} / 10（${levelConfig.name}）`,
      `刚才最后几轮讨论：\n${recent}`,
      `请直接输出这份一本正经的《${summaryLabel}》：`,
    ].join('\n\n');

    const summaryObj = {
      title: summaryLabel,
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
        maxTokens: 700,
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
      const levelCfg = this.getChaosConfig(this.state.chaos);
      const rosterLines = this.personas
        .filter((p) => this.state.enabledPersonas.includes(p.id))
        .map((p) => {
          const scoreStr = typeof p.relevanceScore === 'number' ? ` ${p.relevanceScore}%` : '';
          const hostStr = p.role === 'host' ? ' · 主持' : '';
          return `  - **${p.name}**（${p.title}）— ${p.relevanceLabel || '预设'}${scoreStr}${hostStr}：${p.relevanceReason || p.obsession}`;
        });

      const lines = [
        `# 驴唇不对马嘴会议记录`,
        '',
        `- **原始项目议题**：${this.state.topic}`,
        `- **Run ID**：\`${this.state.runId}\``,
        `- **状态**：${this.state.status}`,
        `- **驱动 / 模型**：\`${this.state.driver}\` / \`${this.state.model}\``,
        `- **疯癫度**：${this.state.chaos} / ${CHAOS_MAX}（${levelCfg.name} · ${levelCfg.shortTag}）`,
        `- **参会阵容**：${this.state.participantCount} 人（${this.state.rosterMode === 'auto' ? `按话题×疯癫度模拟生成 · ${this.state.rosterSource}` : '固定预设角色'}）`,
        ...rosterLines,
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
            ? ` *(疯癫 ${m.debug.chaos}/10 ${m.debug.chaosName || ''} | 策略: ${m.debug.tacticName} | 视野: ${m.debug.visibleContext})*`
            : '';
          lines.push(
            `### #${m.turn} ${m.speakerName}（${m.speakerTitle}） [${formatTime(m.createdAt)}]${meta}`
          );
          lines.push(m.text, '');
        }
      }

      if (this.state.summary?.text) {
        const heading = this.state.summary.title || '离谱会议纪要';
        lines.push(
          '---',
          '',
          `## ${heading}（${this.state.summary.speakerName}）`,
          '',
          this.state.summary.text,
          ''
        );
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
