// dsh-tips 离线自测：不连宿主、不碰任何 profile；只用临时目录。
// 跑法：node test.mjs   （或 npm test）

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'dsh-tips-test-'));
const rulesPath = join(dir, 'rules.json');
const { apply } = await import(pathToFileURL(join(process.cwd(), 'index.js')).href);

function makeHarness(config) {
  let handler = null;
  const ctx = {
    on(event, fn) {
      if (event === 'agent/pre-step') handler = fn;
      return () => {};
    },
  };
  apply(ctx, { enabled: true, logPath: join(dir, 'dsh-tips.log'), ...config });
  assert.equal(typeof handler, 'function', 'handler must be registered');

  const call = async (text, { sid = 's1', turn = 1, step = 1 } = {}) => {
    const decision = await handler(
      { agent: { session: { id: sid } }, turn, step, signal: undefined },
      async () => ({ kind: 'allow', messages: [{ role: 'user', content: [{ type: 'text', text }] }] }),
    );
    const added = (decision.messages ?? []).filter((m) => m.source && m.source.kind === 'dsh-tips');
    if (!added.length) return null;
    return added.map((m) => m.content.map((b) => b.text).join('')).join('\n');
  };
  return { call };
}

let passed = 0;
const ok = (label) => { passed++; console.log('ok', label); };

try {
  // 1) rulesFile 字符串配置生效 + 命中
  writeFileSync(rulesPath, JSON.stringify({ rules: [{ id: 'a', match: 'alpha', tip: 'TIP-ONE' }] }));
  const h1 = makeHarness({ rulesFile: rulesPath });
  assert.equal(await h1.call('say alpha'), 'TIP-ONE');
  ok('rulesFile 字符串路径生效');

  // 2) 改规则文件后，下一轮读到新内容（不重启）
  writeFileSync(rulesPath, JSON.stringify({ rules: [{ id: 'a', match: 'alpha', tip: 'TIP-TWO-LONGER' }] }));
  assert.equal(await h1.call('say alpha', { turn: 2 }), 'TIP-TWO-LONGER');
  ok('规则文件修改后下一轮生效');

  // 3) 规则文件缺失 ⇒ 回到内置默认规则（默认里有 B站 那条）
  unlinkSync(rulesPath);
  const fellBack = await h1.call('bilibili.com/video/BV1xx', { turn: 3 });
  assert.ok(fellBack && fellBack.includes('B站'), 'fallback to DEFAULTS.rules');
  ok('规则文件缺失回退默认规则');

  // 4) rulesFile:false ⇒ 只用 cfg.rules，不读文件
  writeFileSync(rulesPath, JSON.stringify({ rules: [{ id: 'a', match: 'alpha', tip: 'FROM-FILE' }] }));
  const h2 = makeHarness({
    rulesFile: false,
    rules: [{ id: 'g', match: 'gamma', tip: 'GAMMA' }],
  });
  assert.equal(await h2.call('gamma'), 'GAMMA');
  assert.equal(await h2.call('alpha'), null);
  ok('rulesFile:false 只用 rules 配置');

  // 5) oncePerTurn：同一会话同一 turn 只追加一次
  writeFileSync(rulesPath, JSON.stringify({ rules: [{ id: 'a', match: 'alpha', tip: 'TIP-ONE' }] }));
  const h3 = makeHarness({ rulesFile: rulesPath });
  assert.equal(await h3.call('alpha', { sid: 's1', turn: 1 }), 'TIP-ONE');
  assert.equal(await h3.call('alpha', { sid: 's1', turn: 1 }), null);
  ok('oncePerTurn 去重');

  // 6) seenTurn 有界：超过上限后旧会话被淘汰，新会话保留
  const h4 = makeHarness({ rulesFile: rulesPath });
  for (let i = 0; i < 550; i++) {
    assert.equal(await h4.call('alpha', { sid: `s${i}`, turn: 1 }), 'TIP-ONE');
  }
  assert.equal(await h4.call('alpha', { sid: 's0', turn: 1 }), 'TIP-ONE');     // 已被淘汰 ⇒ 重新判
  assert.equal(await h4.call('alpha', { sid: 's549', turn: 1 }), null);        // 仍在表内 ⇒ 去重
  ok('seenTurn 有界（512）');

  console.log(`\n${passed}/6 passed`);
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
