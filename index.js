/**
 * dsh-tips —— 入站「环境 ＋ 指路」提示（DSH 侧 · `agent/pre-step`）
 *
 * 为什么要它：
 *   知识库里的"轮子"（怎么读某类链接、走哪扇门）写在文档里，但"想不起来去翻"没有机制保证。
 *   本插件在每次入站消息命中正则时，往本轮 pre-step 追加一条带来源的指针；用户原话一字不动。
 *
 * 落点为什么是 `agent/pre-step`：
 *   钩子在每一步组装 messages 之前跑，能读本轮 user 消息、也能追加一条；
 *   追加的是带 `source` 的新消息，原话一字不动。
 *
 * 硬要求：
 *   ① 开头写清"插件自动加，不是用户说的"——否则会被当成用户指令；
 *   ② 指到节号／文件名，不说"去翻能力库"；
 *   ③ 一条一句话，≤140 字；命中才加，不命中零成本。
 *
 * 依赖：只用 Node 内置（`randomUUID`／`appendFileSync`／`os`／`path`）。
 *   不 import 任何 @deepseek-ai/* 包。
 */

import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';

export const name = 'dsh-tips';
const NAME = name;

const DEFAULTS = {
  /** 关闭开关：false ⇒ 一个字不加（回滚就置这个）。 */
  enabled: true,
  /** 每个 turn 只在 step 1 判一次（多步工具轮不重复注入）。 */
  oncePerTurn: true,
  /** 日志（只记"命中哪条、多长"，不记用户原话）。 */
  logPath: joinPath(tmpdir(), 'dsh-tips.log'),
  /** 规则：match 是字符串正则（i 标志）；命中第一条就用它的 tip。 */
  rules: [
    {
      match: 'mp\\.weixin\\.qq\\.com|公众号|微信(文章|链接|那篇)',
      tip: '［提示 · 插件自动加，不是用户说的：这是微信链接。读它别用 web_fetch（可能回验证页）；优先用你的浏览器/CDP 通道抓正文，读不到就要原文，别猜。］',
    },
    {
      match: 'bilibili\\.com|b23\\.tv',
      tip: '［提示 · 插件自动加，不是用户说的：这是 B站链接。视频页 web_fetch 读不到；用浏览器通道看片抽帧（切点＋转折点各 1 帧），别只看 1 帧。］',
    },
    {
      match: 'tieba\\.baidu\\.com|贴吧',
      tip: '［提示 · 插件自动加，不是用户说的：这是贴吧链接。用浏览器通道读单帖；只认「我的回贴」页，页面提示"发布成功"不算。］',
    },
  ],
};

/** 共享规则表：读不到 / 解析坏 / 空表 ⇒ 退回 DEFAULTS.rules（宁可少提示，不可不提示）。
 *  缓存键＝mtime+size：每次 pre-step 现取 ⇒ 改表即生效，不用重启。 */
const RULES_FILE = process.env.DSH_TIPS_RULES || joinPath(tmpdir(), 'dsh-tips-rules.json');
let RULES_CACHE = { key: '', list: null };
function loadRules(fallback, file = RULES_FILE) {
  let key = 'x';
  try { const s = statSync(file); key = file + '|' + s.mtimeMs + ':' + s.size; } catch { return fallback; }
  if (RULES_CACHE.list && RULES_CACHE.key === key) return RULES_CACHE.list;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    const list = (Array.isArray(j && j.rules) ? j.rules : [])
      .filter((r) => r && r.match && r.tip && !r.off)
      .filter((r) => !Array.isArray(r.scope) || r.scope.includes('web'))
      .map((r) => ({ id: String(r.id || ''), match: r.match, tip: r.tip }));
    if (!list.length) return fallback;
    RULES_CACHE = { key, list };
    return list;
  } catch { return fallback; }
}

/** 手造一条带来源的 user 消息 —— 形状逐字照 `createUserMessage` 的产物（见 dsh-llm\lib\types\message.js L34–L58）。 */
function tipMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: NAME,
      form: 'snapshot',
      sections: [{ name: NAME, text }],   // 与 time-context 同：keys 恰三个、section 恰两条
    },
  };
}

/** 取本轮最后一条"真正的用户输入"（排除本插件自己加的那条）。 */
function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    if (m.source && m.source.kind === NAME) continue;
    const blocks = Array.isArray(m.content) ? m.content : [];
    const text = blocks.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n');
    if (text) return text;
  }
  return '';
}

function pickTip(rules, text) {
  for (const r of Array.isArray(rules) ? rules : []) {
    if (!r || r.off || !r.match || !r.tip) continue;
    let re;
    try { re = new RegExp(r.match, 'i'); } catch { continue; }   // 坏正则跳过，绝不炸这一步
    if (re.test(text)) return { tip: r.tip, id: String(r.id || '') };
  }
  return null;
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config };
  // rulesFile: 字符串 ⇒ 用该文件；false ⇒ 只用 cfg.rules；缺省 ⇒ DSH_TIPS_RULES 或临时目录那个文件。
  // 每次 pre-step 现取（loadRules 自按 mtime+size 缓存）⇒ 改规则文件立即生效，不用重启。
  const rulesFor = () => {
    if (cfg.rulesFile === false) return cfg.rules;
    const file = typeof cfg.rulesFile === 'string' && cfg.rulesFile ? cfg.rulesFile : RULES_FILE;
    return loadRules(cfg.rules, file);
  };
  // sessionId → 已经判过的 turn（oncePerTurn 用）；有界，避免长期运行时无限增长。
  const MAX_SEEN_SESSIONS = 512;
  const seenTurn = new Map();

  const log = (line) => {
    try { appendFileSync(cfg.logPath, `${new Date().toISOString()} ${line}\n`, 'utf8'); } catch { /* 日志写不了不挡主活 */ }
  };

  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
    const decision = await next();
    if (!cfg.enabled) return decision;
    if (!decision || decision.kind === 'reject' || (signal && signal.aborted)) return decision;
    if (cfg.oncePerTurn && step !== 1) return decision;

    let sid = '';
    try { sid = String(agent?.session?.id ?? agent?.session?.sid ?? ''); } catch { /* 拿不到 id 就退化成"每步都判"之外的保守路径 */ }
    if (cfg.oncePerTurn && sid) {
      if (seenTurn.get(sid) === turn) return decision;
      seenTurn.delete(sid);                 // 重新插入 ⇒ 最近用过的排在最后
      seenTurn.set(sid, turn);
      if (seenTurn.size > MAX_SEEN_SESSIONS) seenTurn.delete(seenTurn.keys().next().value);
    }

    let text = '';
    try { text = lastUserText(decision.messages); } catch { return decision; }
    if (!text) return decision;

    let hit = null;
    try { hit = pickTip(rulesFor(), text); } catch { return decision; }
    if (!hit) return decision;

    log(`turn ${turn} · 命中 ${hit.id || '?'} · ${hit.tip.length} 字`);
    return { ...decision, messages: [...(decision.messages ?? []), tipMessage(hit.tip)] };
  }, { prepend: true });

  return () => { seenTurn.clear(); };
}
