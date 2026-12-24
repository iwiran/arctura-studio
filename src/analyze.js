// src/analyze.js — 书稿分析：章节摘要、全书摘要（map-reduce）、人物提取、一致性检查
import { chatOnce } from './llm.js';
import {
  getChapter,
  getSummary,
  saveSummary,
  listSummaries,
  upsertEntity,
  listChapters,
  listEntities,
  listLedger,
  listLedgerHistory,
  getScene,
  saveContinuityAudit,
  createEntity,
} from './db.js';

const SUMMARY_PROMPT = `你是一位专业的小说编辑。请为下面这章内容写一段简洁的摘要（150字以内），保留关键人物、事件、伏笔和地点变化。只输出摘要本身。

章节内容：
`;

/** 单章摘要 + 章末钩子抽取（结果会缓存到 SQLite） */
export async function summarizeChapter(model, chapterId) {
  const ch = getChapter(chapterId);
  if (!ch) throw new Error('章节不存在');
  const content = ch.content.slice(0, 12000);
  const summary = await chatOnce(model, [
    { role: 'user', content: SUMMARY_PROMPT + content },
  ]);
  if (!summary.trim()) throw new Error('模型返回空摘要，未更新摘要和钩子');
  const hook = await extractHook(model, ch.content);
  saveSummary(chapterId, summary, '', '', ch.content);
  return { summary, hook: hook.hook, hook_type: hook.hook_type };
}

/** 从章节结尾生成待作者核对的钩子建议。 */
export async function extractHook(model, text) {
  const t = String(text || '').trim();
  if (!t) return { hook: '', hook_type: '' };
  const ending = Array.from(t).slice(-2000).join('');
  const prompt = `判断以下小说章节实际结尾属于哪种"章末钩子"类型，只输出一个词：悬念 / 冲突 / 危机 / 反常 / 伏笔 / 情绪。\n\n${ending}`;
  const raw = await chatOnce(model, [{ role: 'user', content: prompt }]);
  const types = ['悬念', '冲突', '危机', '反常', '伏笔', '情绪'];
  const hook_type = types.find((h) => raw.includes(h));
  if (!hook_type) throw new Error('模型未返回有效的钩子类型，未更新摘要和钩子');
  return { hook: Array.from(t).slice(-60).join(''), hook_type };
}

/** 全书摘要：先逐章摘要（map），再汇总（reduce） */
export async function fullBookSummary(model, projectId) {
  const chapters = listChapters(projectId);
  if (!chapters.length) throw new Error('项目下没有章节');

  // map：逐章摘要（优先复用已缓存摘要）
  const parts = [];
  for (const c of chapters) {
    const cached = getSummary(c.id);
    const summary = cached ? cached.content : (await summarizeChapter(model, c.id)).summary;
    parts.push(`【${c.title}】${summary}`);
  }

  // reduce：汇总为全书概要
  const reducePrompt = `你是一位专业的小说编辑。以下是一部小说各章的摘要，请汇总成一份全书概要（400字以内），包括：主线剧情、主要人物关系、核心冲突与未解伏笔。

${parts.join('\n')}`;
  const overview = await chatOnce(model, [{ role: 'user', content: reducePrompt }]);
  return { chapterSummaries: parts, overview };
}

/** 从各章提取人物档案，写入 entities 表 */
export async function extractCharacters(model, projectId) {
  const chapters = listChapters(projectId);
  if (!chapters.length) throw new Error('项目下没有章节');

  const materials = [];
  for (const c of chapters) {
    const ch = getChapter(c.id);
    materials.push(`【${c.title}】\n${(ch.content || '').slice(0, 4000)}`);
  }
  const text = materials.join('\n\n').slice(0, 60000);

  const prompt = `以下是若干小说章节。请提取其中出现的所有人物，输出一个 JSON 数组，每项格式为 {"name":"人名","type":"角色|地点|事件|秘密|组织|道具","role":"主角/反派/配角等（人物专用，其他类型留空）","info":"身份、性格、关键经历、人物关系（100字以内）"}。只输出 JSON，不要输出其他文字。

${text}`;

  const raw = await chatOnce(model, [{ role: 'user', content: prompt }]);
  const jsonText = raw.slice(raw.indexOf('['), raw.lastIndexOf(']') + 1);
  let list = [];
  try {
    list = JSON.parse(jsonText);
  } catch {
    throw new Error('模型返回的人物 JSON 解析失败，请重试或更换模型');
  }
  if (!Array.isArray(list)) throw new Error('模型返回格式异常');

  for (const item of list) {
    if (item && item.name) {
      upsertEntity(projectId, String(item.name).trim(), String(item.info ?? ''), {
        type: String(item.type || '角色').trim() || '角色',
        role: String(item.role ?? '').trim(),
      });
    }
  }
  return list.length;
}

/** 一致性检查：基于各章摘要做交叉比对（纳入隐藏伏笔清单） */
export async function consistencyReport(model, projectId) {
  const summaries = listSummaries(projectId);
  if (summaries.length < 1) throw new Error('请先为章节生成摘要（书稿分析 → 生成全书摘要）');

  const hidden = listEntities(projectId).filter((e) => e.is_hidden);
  const hiddenBlock = hidden.length
    ? `\n\n===== 隐藏信息 / 伏笔（检查是否被提前泄露） =====\n${hidden.map((e) => `· ${e.name}${e.info ? `：${e.info}` : ''}`).join('\n')}`
    : '';

  const prompt = `你是一位严谨的小说编辑。以下是一部小说各章的摘要，请做一致性检查，找出：
1. 人名/称呼前后不一致的地方
2. 时间线矛盾
3. 人物动机或行为前后矛盾
4. 埋下但未回收的伏笔
用中文分条输出，每条注明涉及的章节。若未发现问题也请说明。${hiddenBlock}

${summaries.map((s) => `【${s.title}】${s.content}`).join('\n')}`;

  return chatOnce(model, [{ role: 'user', content: prompt }]);
}

/**
 * Phase 3：钩子节奏图数据（纯函数）。
 * 从各章节 outline JSON 中解析 { hook, hook_type, pov }，按章节顺序输出。
 */
export function hookSeries(chapters) {
  return chapters.map((c) => {
    let o = {};
    try { o = JSON.parse(c.outline || '{}'); } catch { o = {}; }
    return { id: c.id, title: c.title, hook: o.ending_hook ?? o.hook ?? '', hook_type: o.ending_hook_type ?? o.hook_type ?? '', pov: o.pov || '', stale: !!c.summary_stale };
  });
}

/**
 * Phase 2：跨章防漂移审计（Drift Check）。
 * 对指定区间章节做原文级审查：物理状态追踪表 + 穿帮预警 + 章间桥段补丁建议。
 * chapterIds 为空时审计全书。
 */
export async function continuityAudit(model, projectId, chapterIds = []) {
  const all = listChapters(projectId);
  if (!all.length) throw new Error('项目下没有章节，无法审计');
  if (!Array.isArray(chapterIds) || chapterIds.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
      new Set(chapterIds).size !== chapterIds.length) throw Object.assign(new Error('审计章节列表无效'), { status: 400 });
  const ids = chapterIds.length ? new Set(chapterIds) : null;
  const picked = ids ? all.filter((c) => ids.has(c.id)) : all;
  if (!picked.length || (ids && picked.length !== ids.size)) throw Object.assign(new Error('所选章节不存在或不属于当前作品'), { status: 400 });

  const materials = [];
  const sources = [];
  for (const c of picked) {
    const ch = getChapter(c.id);
    sources.push({ id: ch.id, title: ch.title, content: ch.content });
    materials.push(`【第${all.indexOf(c) + 1}章 · ${c.title}】\n${(ch.content || '').slice(0, 4000)}`);
  }

  const ledger = listLedger(projectId);
  const ledgerBlock = ledger.length
    ? `\n\n===== 动态状态账本（当前记录值，用于比对原文是否倒退） =====\n${ledger.map((l) => `· ${l.entity_key}〔${l.kind}〕：${l.state_text}`).join('\n')}`
    : '';

  const prompt = `你是一位以"防漂移"著称的小说审校编辑。以下是所选章节的原文节选，每章最多提供前4000字符。请做跨章审计：

一、物理状态追踪表：逐角色/关键道具列出其在各章中的物理状态（伤情、位置、持有物品、能力损耗），并给出区间结束时的最终状态。用"对象 | 各章变化 | 最终状态"格式。
二、穿帮预警：列出物理状态矛盾、时间线矛盾、物品归属矛盾、称呼漂移，每条注明涉及章节；若无问题请明确说明。
三、桥段补丁：针对相邻章之间的接缝（时间跳跃、场景突变、信息断层），各给出一句 20-60 字的过渡/桥段建议。${ledgerBlock}

只输出 JSON 对象，格式为 {"report":"完整审计报告","issues":[{"description":"一项待作者核对的问题","chapterIds":[章节ID]}]}。
chapterIds 只能使用以下所选章节 ID：${picked.map((c) => `${c.id}（${c.title}）`).join('、')}。没有发现问题时 issues 为空数组，不要把“未发现问题”作为问题。

${materials.join('\n\n')}`;

  const raw = await chatOnce(model, [{ role: 'user', content: prompt }]);
  let parsed;
  try {
    parsed = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
  } catch {
    throw Object.assign(new Error('模型返回的审计 JSON 无法解析，请重试'), { status: 502 });
  }
  if (!parsed || typeof parsed.report !== 'string' || !parsed.report.trim() || !Array.isArray(parsed.issues) ||
      parsed.issues.some((issue) => !issue || typeof issue.description !== 'string' || !issue.description.trim() ||
        !Array.isArray(issue.chapterIds) || issue.chapterIds.some((id) => !Number.isSafeInteger(id) || !sources.some((source) => source.id === id)))) {
    throw Object.assign(new Error('模型返回的审计内容或章节范围无效'), { status: 502 });
  }
  return saveContinuityAudit(projectId, sources, parsed.report, parsed.issues);
}

export function forgottenElements(projectId, { asOfChapterId = null, threshold = 5, excluded = [] } = {}) {
  if (!Number.isSafeInteger(threshold) || threshold < 1 || !Array.isArray(excluded) ||
      excluded.some((name) => typeof name !== 'string')) throw Object.assign(new Error('提醒配置无效'), { status: 400 });
  const chapters = listChapters(projectId);
  const current = asOfChapterId === null ? chapters.length - 1 : chapters.findIndex((chapter) => chapter.id === asOfChapterId);
  if (current < 0) throw Object.assign(new Error('提醒截止章节不存在'), { status: 400 });
  const tracked = new Set(['角色出场', '情节线', '未回收伏笔']);
  const history = listLedgerHistory(projectId);
  const reminders = [];
  const warnings = [];
  for (const entry of listLedger(projectId)) {
    if (!tracked.has(entry.kind) || excluded.includes(entry.entity_key)) continue;
    const records = history.filter((record) => record.entity_key === entry.entity_key && record.kind === entry.kind);
    const positioned = records.map((record) => ({
      record, position: chapters.findIndex((chapter) => chapter.id === record.source_chapter_id),
    }));
    const eligible = positioned.filter(({ position }) => position >= 0 && position <= current)
      .sort((a, b) => b.position - a.position || b.record.id - a.record.id);
    const latest = eligible[0];
    if (!latest || !latest.record.source_valid ||
        (latest.record.source_scene_set && (!latest.record.source_scene_id || getScene(latest.record.source_scene_id)?.status !== 'accepted')) ||
        positioned.some(({ record, position }) => position < 0 && record.id > latest.record.id)) {
      warnings.push(`${entry.entity_key}〔${entry.kind}〕没有截止章节内有效的定稿来源，未参与提醒。`);
      continue;
    }
    const { record, position } = latest;
    if (record.action !== 'deleted' && current - position >= threshold) reminders.push({
      name: entry.entity_key, kind: entry.kind, state: record.state_text,
      sourceChapterId: record.source_chapter_id, sourceChapterTitle: record.source_chapter_title,
      chaptersSince: current - position,
    });
  }
  return { asOfChapterId: chapters[current].id, threshold, reminders, warnings };
}