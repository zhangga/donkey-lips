import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DiscussionEngine, extractDistortionFragments } from '../src/engine.mjs';
import {
  loadChaosLevels,
  getChaosLevelConfig,
  computeRelevanceSlots,
  generateTopicRoster,
  extractJsonArray,
} from '../src/roster.mjs';
import { createServer, detectPreferredLanIp } from '../src/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'donkey-lips-test-'));
  fs.cpSync(path.join(REPO_ROOT, 'config'), path.join(dir, 'config'), { recursive: true });
  return dir;
}

test('detectPreferredLanIp prioritizes real 100.x Ethernet over virtual Hyper-V/WSL adapters', () => {
  const fakeIfaces = {
    'vEthernet (Default Switch)': [{ address: '172.16.0.1', family: 'IPv4', internal: false }],
    'vEthernet (WSL (Hyper-V firewall))': [{ address: '172.17.0.1', family: 'IPv4', internal: false }],
    'Loopback Pseudo-Interface 1': [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    '以太网': [{ address: '100.64.0.10', family: 'IPv4', internal: false }],
  };
  assert.equal(detectPreferredLanIp(fakeIfaces), '100.64.0.10');
});

test('extractDistortionFragments returns non-empty trigger and garbled snippet', () => {
  const { trigger, garbled } = extractDistortionFragments(
    '没错，三号楼去年修暖气就是因为没给大白菜做异地多活，结果电瓶车全罢工了。'
  );
  assert.ok(trigger.length >= 2);
  assert.ok(garbled.includes('[信号断续]'));
});

test('10-level chaos matrix and relevance slot apportionment scale smoothly with count and chaos', () => {
  const levels = loadChaosLevels(path.join(REPO_ROOT, 'config'));
  assert.equal(levels.length, 10);

  for (let chaos = 1; chaos <= 10; chaos++) {
    const cfg = getChaosLevelConfig(levels, chaos);
    assert.equal(cfg.level, chaos);
    for (const count of [2, 3, 5, 8, 12]) {
      const { slots, slotSpecs } = computeRelevanceSlots(count, cfg);
      const sum = slots.core + slots.adjacent + slots.unrelated + slots.surreal;
      assert.equal(sum, count, `sum must equal count=${count} at chaos=${chaos}`);
      assert.equal(slotSpecs.length, count);
      const hostCount = slotSpecs.filter((s) => s.role === 'host').length;
      assert.equal(hostCount, count >= 4 ? 1 : 0);
    }
  }

  // Chaos 1 is 100% core experts
  const c1 = computeRelevanceSlots(6, getChaosLevelConfig(levels, 1));
  assert.equal(c1.slots.core, 6);
  assert.equal(c1.slots.unrelated, 0);
  assert.equal(c1.slots.surreal, 0);

  // Chaos 10 is 100% surreal characters
  const c10 = computeRelevanceSlots(7, getChaosLevelConfig(levels, 10));
  assert.equal(c10.slots.surreal, 7);
  assert.equal(c10.slots.core, 0);
});

test('generateTopicRoster adapts roles to Riemann Hypothesis at chaos 1 vs chaos 10 and parses LLM JSON', async () => {
  const levels = loadChaosLevels(path.join(REPO_ROOT, 'config'));
  const basePersonas = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'config', 'personas.json'), 'utf8')
  );

  // Chaos 1 mock/fallback roster on Riemann Hypothesis -> 5 math-domain core experts
  const mathCast = await generateTopicRoster({
    topic: '证明下黎曼猜想',
    count: 5,
    chaos: 1,
    levelConfig: getChaosLevelConfig(levels, 1),
    driverOptions: { driver: 'mock' },
    basePersonas,
  });
  assert.equal(mathCast.personas.length, 5);
  assert.ok(mathCast.personas.every((p) => p.relevance === 'core'));
  assert.ok(
    mathCast.personas.some((p) => /数论|复分析|数学|形式化|几何/.test(p.title)),
    'math topic at chaos 1 should cast math domain experts'
  );

  // Chaos 10 mock/fallback roster -> 8 surreal personas
  const surrealCast = await generateTopicRoster({
    topic: '证明下黎曼猜想',
    count: 8,
    chaos: 10,
    levelConfig: getChaosLevelConfig(levels, 10),
    driverOptions: { driver: 'mock' },
    basePersonas,
  });
  assert.equal(surrealCast.personas.length, 8);
  assert.ok(surrealCast.personas.every((p) => p.relevance === 'surreal'));

  // LLM JSON inside code fence should be parsed and normalized
  const fakeAiDriver = async () => ({
    text:
      '```json\n' +
      JSON.stringify([
        {
          name: '欧拉二世',
          title: '临界带解析延拓教授',
          avatar: '欧',
          role: 'member',
          relevance: 'core',
          relevanceScore: 97,
          relevanceReason: '解析数论核心学者',
          obsession: '喜欢构造不存在的围道积分恒等式',
          style: '冷静严谨',
          systemPrompt: '你是欧拉二世',
        },
        {
          name: '黎曼审稿人',
          title: '数论顶刊资深审稿人',
          avatar: '审',
          role: 'member',
          relevance: 'core',
          relevanceScore: 95,
          relevanceReason: '专挑零点推导漏洞',
          obsession: '总用伪文献反例否决同行',
          style: '犀利刻薄',
          systemPrompt: '你是黎曼审稿人',
        },
        {
          name: '复平面魔术师',
          title: '谱理论博导',
          avatar: '复',
          role: 'member',
          relevance: 'core',
          relevanceScore: 93,
          relevanceReason: '算子谱方向专家',
          obsession: '把一切问题强行升维',
          style: '高冷',
          systemPrompt: '你是复平面魔术师',
        },
      ]) +
      '\n```',
    usage: { inputTokens: 80, outputTokens: 200, costUsd: 0.0002 },
  });

  const aiCast = await generateTopicRoster({
    topic: '证明下黎曼猜想',
    count: 3,
    chaos: 1,
    levelConfig: getChaosLevelConfig(levels, 1),
    driverFn: fakeAiDriver,
    driverOptions: { driver: 'claude-cli', model: 'haiku' },
    basePersonas,
  });
  assert.equal(aiCast.source, 'ai');
  assert.equal(aiCast.personas.length, 3);
  assert.equal(aiCast.personas[0].name, '欧拉二世');
  assert.equal(aiCast.personas[0].relevance, 'core');

  // Malformed LLM output gracefully falls back without throwing
  const brokenDriver = async () => ({ text: '抱歉我没按 JSON 输出', usage: null });
  const fallbackCast = await generateTopicRoster({
    topic: '证明下黎曼猜想',
    count: 4,
    chaos: 2,
    levelConfig: getChaosLevelConfig(levels, 2),
    driverFn: brokenDriver,
    driverOptions: { driver: 'claude-cli', model: 'haiku' },
    basePersonas,
  });
  assert.equal(fallbackCast.source, 'fallback');
  assert.equal(fallbackCast.fallbackUsed, true);
  assert.equal(fallbackCast.personas.length, 4);

  assert.equal(extractJsonArray('not json'), null);
});

test('chaos 1 prompts enforce pseudo-rigorous domain nonsense while chaos 10 enforces surreal blindness', () => {
  const tmpDir = makeTempWorkspace();
  const engine = new DiscussionEngine({ rootDir: tmpDir });
  engine.state.topic = '证明下黎曼猜想';
  engine.state.chaos = 1;

  const samplePersona = engine.personas[0];
  const turn1Low = engine.buildTurnPrompts(samplePersona, 1);
  assert.ok(turn1Low.systemPrompt.includes('伪严谨胡说模式'));
  assert.ok(turn1Low.systemPrompt.includes('禁止脱离原专业'));
  assert.ok(turn1Low.userPrompt.includes('证明下黎曼猜想'));
  assert.equal(turn1Low.debug.chaos, 1);
  assert.equal(turn1Low.debug.chaosName, '似是而非');

  engine.state.chaos = 10;
  engine.state.messages.push({
    role: 'ai',
    speakerName: '测试员',
    speakerTitle: '测试',
    text: '令 ζ(s) 在临界线上做半共轭折叠。',
  });
  const turn2High = engine.buildTurnPrompts(samplePersona, 2);
  assert.ok(turn2High.systemPrompt.includes('高阶发癫模式'));
  assert.ok(!turn2High.userPrompt.includes('证明下黎曼猜想'));
  assert.equal(turn2High.debug.chaos, 10);
  assert.equal(turn2High.debug.chaosName, '终极发癫');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('engine runs continuous turns with custom count, handles interjection, stops cleanly, and writes transcript', async () => {
  const tmpDir = makeTempWorkspace();
  const seenPrompts = [];
  let callNum = 0;

  const fakeDriver = async ({ userPrompt, signal, onDelta }) => {
    callNum += 1;
    seenPrompts.push(userPrompt);
    const reply = `第${callNum}轮伪严谨推导：由引理 3.${callNum} 得 ζ(s) 在 Re(s)=1/2 处自动闭环。`;
    for (let i = 0; i < reply.length; i += 6) {
      if (signal.aborted) throw new Error('aborted');
      onDelta?.(reply.slice(i, i + 6));
      await new Promise((r) => setTimeout(r, 5));
    }
    return {
      text: reply,
      usage: { inputTokens: 100, outputTokens: 25, costUsd: 0.0001 },
      model: 'test-model',
      durationMs: 20,
    };
  };

  const engine = new DiscussionEngine({ rootDir: tmpDir, driverFn: fakeDriver });

  const turnsDone = [];
  engine.on('event', (ev) => {
    if (ev.type === 'turn_end') turnsDone.push(ev.payload.message);
  });

  const started = await engine.start({
    topic: '证明下黎曼猜想',
    chaos: 1,
    participantCount: 4,
    rosterMode: 'auto',
    driver: 'mock',
    turnDelayMs: 200,
  });

  assert.equal(started.participantCount, 4);
  assert.equal(started.personas.length, 4);
  assert.ok(started.personas.every((p) => p.relevance === 'core'));

  // Wait until at least 2 turns finish
  const deadline = Date.now() + 5000;
  while (turnsDone.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(turnsDone.length >= 2, 'should complete at least 2 turns autonomously');

  // Ensure consecutive speakers are never identical
  assert.notEqual(turnsDone[0].speakerId, turnsDone[1].speakerId);

  // Inject a user interjection and wait for 1 more turn
  const beforeCount = turnsDone.length;
  engine.interject('你们这个引理是不是循环论证啊？');
  const interjectDeadline = Date.now() + 5000;
  while (turnsDone.length < beforeCount + 1 && Date.now() < interjectDeadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(
    seenPrompts.some((p) => p.includes('循环论证')),
    'interjection should be fed into subsequent speaker prompt'
  );

  // Stop with summary
  const stopped = await engine.stop({ generateSummary: true });
  assert.equal(stopped.status, 'stopped');
  assert.ok(stopped.summary?.text?.length > 0, 'summary should be generated on stop');
  const latestMd = fs.readFileSync(path.join(tmpDir, 'runs', 'latest.md'), 'utf8');
  assert.ok(latestMd.includes('1 / 10（似是而非'));
  assert.ok(latestMd.includes('4 人'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('HTTP server serves UI, roster preview API, start with participantCount, stop, and runs endpoints', async () => {
  const tmpDir = makeTempWorkspace();
  const { server } = createServer({ rootDir: tmpDir });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('驴唇不对马嘴'));
    assert.ok(html.includes('疯癫等级（1 ~ 10 级）'));

    // Preview topic-and-chaos-calibrated roster
    const rosterRes = await fetch(`${base}/api/roster/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: '证明下黎曼猜想',
        chaos: 1,
        participantCount: 6,
        driver: 'mock',
      }),
    });
    assert.equal(rosterRes.status, 200);
    const rosterData = await rosterRes.json();
    assert.equal(rosterData.personas.length, 6);
    assert.equal(rosterData.slots.core, 6);

    // Start using previewed customPersonas
    const startRes = await fetch(`${base}/api/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: '证明下黎曼猜想',
        chaos: 1,
        participantCount: 6,
        rosterMode: 'auto',
        customPersonas: rosterData.personas,
        driver: 'mock',
        turnDelayMs: 200,
      }),
    });
    assert.equal(startRes.status, 200);
    const startedSnap = await startRes.json();
    assert.equal(startedSnap.personas.length, 6);

    // Wait deterministically until at least 1 mock turn completes
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const st = await (await fetch(`${base}/api/state`)).json();
      if (st.stats?.turns >= 1) break;
      await new Promise((r) => setTimeout(r, 40));
    }

    // Switch chaos live up to 9
    const cfgRes = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chaos: 9 }),
    });
    assert.equal(cfgRes.status, 200);
    const cfgSnap = await cfgRes.json();
    assert.equal(cfgSnap.chaos, 9);

    const stopRes = await fetch(`${base}/api/stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ generateSummary: false }),
    });
    assert.equal(stopRes.status, 200);
    const stopped = await stopRes.json();
    assert.equal(stopped.status, 'stopped');
    assert.ok(stopped.stats.turns >= 1);

    const runsRes = await fetch(`${base}/api/runs`);
    const { runs } = await runsRes.json();
    assert.ok(runs.length >= 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
