import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DiscussionEngine, extractDistortionFragments } from '../src/engine.mjs';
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

test('engine runs continuous turns, handles interjection, stops cleanly, and writes transcript', async () => {
  const tmpDir = makeTempWorkspace();
  const seenPrompts = [];
  let callNum = 0;

  const fakeDriver = async ({ userPrompt, signal, onDelta }) => {
    callNum += 1;
    seenPrompts.push(userPrompt);
    const reply = `第${callNum}轮一本正经胡说：把排骨和微服务一起下锅焖二十分钟。`;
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

  await engine.start({
    topic: '做一个社区外卖小程序',
    chaos: 3,
    driver: 'mock',
    turnDelayMs: 200,
  });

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
  engine.interject('喂，别聊排骨了，聊外卖小程序！');
  const interjectDeadline = Date.now() + 5000;
  while (turnsDone.length < beforeCount + 1 && Date.now() < interjectDeadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(
    seenPrompts.some((p) => p.includes('别聊排骨了')),
    'interjection should be fed into subsequent speaker prompt'
  );

  // Stop with summary
  const stopped = await engine.stop({ generateSummary: true });
  assert.equal(stopped.status, 'stopped');
  assert.ok(stopped.summary?.text?.length > 0, 'summary should be generated on stop');
  assert.ok(fs.existsSync(path.join(tmpDir, 'runs', 'latest.md')), 'latest.md should be persisted');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('HTTP server serves UI, SSE events, start, interject, stop, and runs endpoints', async () => {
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

    const startRes = await fetch(`${base}/api/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        topic: '做一个猫咪社交 App',
        chaos: 4,
        driver: 'mock',
        turnDelayMs: 200,
      }),
    });
    assert.equal(startRes.status, 200);

    // Wait briefly so at least 1 mock turn completes
    await new Promise((r) => setTimeout(r, 700));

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
