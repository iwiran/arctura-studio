// src/write.js — 受约束生成：Active Context Package 组装 + 场景生成 + 生成后一致性校验
import { chatStream, chatOnce } from './llm.js';
import {
  getBible, listEntities, listRelations, listBeats, listSummaries,
  getChapter, listChapters, listLedger, listLedgerHistory, getScene, listScenes, getBeat, getSceneAcceptance,
} from './db.js';

const ENTITY_TYPES = ['角色', '地点', '事件', '秘密', '组织', '道具', '其他'];

/** 关键词匹配实体：实体名出现在文本中即视为相关（长度>=2 的名字才匹配） */
export function matchEntities(entities, text) {
  const t = String(text || '');
  return entities.filter((e) => e.name && e.name.length >= 2 && t.includes(e.name));
}

function formatEntity(e) {
  const parts = [e.name];
  if (e.role) parts.push(`定位:${e.role}`);
  if (e.type && e.type !== '角色') parts.push(`类型:${e.type}`);
  if (e.is_hidden) parts.push('【隐藏信息/伏笔】');
  const body = [e.info, e.ai_info].filter(Boolean).join(' | ');
  return `· ${parts.join(' ')}${body ? `：${body}` : ''}`;
}

/**
 * 组装 Active Context Package（工作流第 3 步的核心）：
 * Premise + 风格约束 + 相关实体档案 + 实体关系 + 隐藏伏笔 + 前情摘要 + 待写节拍
 */
export function buildContextDetails(projectId, { directive = '', chapterId = null, sceneId = null,
  beatId = null, previousSceneId, maxEntities = 40, maxChars = 12000 } = {}) {
  const invalid = (message) => { const error = new Error(message); error.status = 400; throw error; };
  const chapters = listChapters(projectId);
  const chapterIndex = chapterId === null ? -1 : chapters.findIndex((c) => c.id === chapterId);
  if (chapterId !== null && chapterIndex < 0) invalid('当前章节不存在或不属于当前作品');
  if (chapterId === null && (sceneId !== null || beatId !== null || previousSceneId != null)) invalid('场景和节拍需要当前章节');
  const chapter = chapterIndex < 0 ? null : chapters[chapterIndex];
  const scenes = chapter ? listScenes(chapter.id).filter((scene) => scene.status !== 'rejected') : [];
  const sceneIndex = sceneId === null ? scenes.length : scenes.findIndex((scene) => scene.id === sceneId);
  if (sceneIndex < 0) invalid('当前场景不属于当前章节');
  const sceneAcceptance = new Map(scenes.filter((scene) => scene.status === 'accepted')
    .map((scene) => [scene.id, getSceneAcceptance(scene.id)]));
  const validAccepted = scenes.filter((scene) => sceneAcceptance.get(scene.id)?.source_valid);
  const orderMismatch = validAccepted.some((scene, index) => index > 0 &&
    sceneAcceptance.get(validAccepted[index - 1].id).source_start > sceneAcceptance.get(scene.id).source_start);
  const previous = sceneIndex > 0 ? scenes[sceneIndex - 1] : null;
  if (previousSceneId != null && previous?.id !== previousSceneId) invalid('指定的前一场景不是实际相邻场景');
  const beat = beatId === null ? null : getBeat(beatId);
  if (beatId !== null && (!beat || beat.project_id !== projectId || beat.chapter_id !== chapterId)) {
    invalid('当前节拍不属于当前章节');
  }
  const limit = Number.isFinite(Number(maxChars)) ? Math.max(256, Math.min(12000, Math.floor(Number(maxChars)))) : 12000;
  const candidates = [];
  const warnings = [];
  if (orderMismatch) warnings.push('场景顺序与已接受正文的位置不一致，已保守排除受影响的场景前情和账本状态；请核对场景排序。');
  if (chapter && !chapter.outline) warnings.push('当前章节尚无大纲，可继续自由写作。');
  if (chapter && !beat) warnings.push('未指定当前节拍，可继续自由写作。');
  const add = (kind, id, label, content) => {
    if (content) candidates.push({ kind, id, label, content: String(content) });
  };
  if (chapter) add('chapter', chapter.id, '当前章节', `【当前章节】\n《${chapter.title}》`);
  if (beat) add('beat', beat.id, '当前节拍', `【当前节拍】\n${beat.directive}`);
  if (chapter?.outline) {
    try {
      const outline = JSON.parse(chapter.outline);
      if (!outline || typeof outline !== 'object' || Array.isArray(outline)) throw new Error('invalid outline');
      const fields = [['目标', outline.goal], ['视角', outline.pov]]
        .filter(([, value]) => typeof value === 'string' && value.trim())
        .map(([label, value]) => `${label}：${value.trim()}`);
      if (fields.length) add('outline', chapter.id, '当前章节目标与视角', `【章节大纲】\n${fields.join('\n')}`);
      else warnings.push('当前章节大纲缺少目标或视角，可继续自由写作。');
    } catch {
      warnings.push('当前章节大纲格式异常，未注入大纲。');
    }
  }
  if (chapter && sceneId === null && getChapter(chapter.id).content.trim()) {
    add('previous_chapter_content', chapter.id, '当前章定稿结尾', `【当前章定稿结尾】\n${getChapter(chapter.id).content.slice(-300)}`);
    if (chapterIndex > 0) {
      const previousChapter = getChapter(chapters[chapterIndex - 1].id);
      add('previous_chapter', previousChapter.id, '上一章定稿', `【上一章定稿结尾】\n${previousChapter.content.slice(-300)}`);
    }
    if (previous && previous.status !== 'accepted') warnings.push('章末前情使用当前定稿，未采用尚未接受的场景草稿。');
  } else if (previous) {
    const accepted = previous.status === 'accepted';
    if (accepted && (!sceneAcceptance.get(previous.id)?.source_valid || orderMismatch)) {
      warnings.push('前一场景与当前定稿的位置无法确认，未注入其正文。');
    } else {
      const label = accepted ? '前一场景来源记录' : '前一场景草稿';
      add('previous_scene', previous.id, label, `【${label}结尾】\n${previous.content.slice(-300)}`);
      if (!accepted) warnings.push('前情使用尚未接受的场景草稿，请作者核对。');
    }
  } else if (chapterIndex > 0) {
    const previousChapter = getChapter(chapters[chapterIndex - 1].id);
    add('previous_chapter', previousChapter.id, '上一章定稿', `【上一章定稿结尾】\n${previousChapter.content.slice(-300)}`);
  }
  if (sceneId !== null) warnings.push('当前章摘要可能包含目标场景之后的内容，已排除。');
  const summaries = listSummaries(projectId);
  if (chapter && sceneId === null) {
    const currentSummary = summaries.find((s) => s.chapter_id === chapter.id);
    if (currentSummary) add('current_summary', chapter.id, '当前章摘要', `【当前章摘要】\n${currentSummary.content}`);
  }
  const previousIds = new Set(chapters.slice(Math.max(0, chapterIndex - 3), Math.max(0, chapterIndex)).map((c) => c.id));
  for (const summary of summaries.filter((s) => previousIds.has(s.chapter_id))) {
    add('summary', summary.chapter_id, `前情摘要：${summary.title}`, `【前情摘要：${summary.title}】\n${summary.content}`);
  }
  const history = listLedgerHistory(projectId);
  const ledger = listLedger(projectId);
  const sceneOrders = new Map();
  const sourceOrder = (record, index) => {
    if (!record.source_scene_set) return Number.POSITIVE_INFINITY;
    if (!record.source_scene_id) return -1;
    if (!sceneOrders.has(index)) sceneOrders.set(index, listScenes(chapters[index].id).filter((scene) => scene.status !== 'rejected'));
    return sceneOrders.get(index).findIndex((scene) => scene.id === record.source_scene_id);
  };
  let omittedLedger = false;
  for (const entry of ledger) {
    const records = history.filter((h) => h.entity_key === entry.entity_key && h.kind === entry.kind);
    if (!chapter || !records.length || !records[0].source_chapter_id) { omittedLedger = true; continue; }
    if (records.some((record) => !record.source_valid)) omittedLedger = true;
    const eligible = records.map((record) => {
      const index = chapters.findIndex((c) => c.id === record.source_chapter_id);
      return { record, index, sceneOrder: index < 0 ? -1 : sourceOrder(record, index) };
    }).filter(({ record, index, sceneOrder }) => {
        if (index < 0 || index > chapterIndex || !record.source_valid) return false;
        if (record.source_scene_set && sceneOrder < 0) return false;
        if (index !== chapterIndex) return true;
        if (record.source_scene_set && orderMismatch) return false;
        return record.source_scene_set && sceneOrder < sceneIndex;
      }).sort((a, b) => b.index - a.index || b.sceneOrder - a.sceneOrder || b.record.id - a.record.id);
    const record = eligible[0]?.record;
    if (record && record.action !== 'deleted') add('ledger', record.id, `账本：${entry.entity_key}〔${entry.kind}〕`,
      `【状态账本 · ${record.source_chapter_title}${record.source_scene_title ? ` / ${record.source_scene_title}` : ''}】\n${entry.entity_key}〔${entry.kind}〕：${record.state_text}`);
    else omittedLedger = true;
  }
  if (omittedLedger) warnings.push('部分账本状态缺少可确认的前情来源，已排除。');
  const bible = getBible(projectId);
  for (const [label, value] of [['故事核心', bible.premise], ['主题', bible.theme], ['风格', bible.style_notes], ['禁忌与边界', bible.constraints]]) {
    add('bible', null, label, value ? `【${label}】\n${value}` : '');
  }
  const relevant = matchEntities(listEntities(projectId), `${directive}\n${beat?.directive || ''}`).slice(0, maxEntities);
  const visible = [];
  for (const entity of relevant) {
    const secret = entity.is_hidden || entity.type === '秘密';
    const gateIndex = entity.reveal_chapter_id === null ? -1 : chapters.findIndex((c) => c.id === entity.reveal_chapter_id);
    const canReveal = !secret || (entity.reveal_state === 'revealed' &&
      (!entity.reveal_gate_set || (gateIndex >= 0 && chapterIndex >= gateIndex)));
    if (canReveal) {
      visible.push(entity);
      add('entity', entity.id, `实体：${entity.name}`, `【相关实体】\n${formatEntity(entity)}`);
    } else if (entity.reveal_state === 'hint' && entity.reveal_hint) {
      add('hint', entity.id, '作者允许的暗示', `【作者允许的暗示】\n${entity.reveal_hint}`);
    }
  }
  const ids = new Set(visible.map((e) => e.id));
  for (const relation of listRelations(projectId).filter((r) => ids.has(r.from_entity) && ids.has(r.to_entity))) {
    add('relation', relation.id, '实体关系', `【实体关系】\n${relation.from_name} —${relation.rel_type || '关系'}→ ${relation.to_name}${relation.note ? `（${relation.note}）` : ''}`);
  }
  const parts = [];
  const sources = [];
  for (const item of candidates) {
    const separator = parts.length ? 2 : 0;
    const remaining = limit - parts.reduce((sum, part) => sum + part.length, 0) - separator;
    const included = Math.max(0, Math.min(item.content.length, remaining));
    if (included) parts.push(item.content.slice(0, included));
    const truncated = included < item.content.length;
    sources.push({ kind: item.kind, id: item.id, label: item.label, chars: item.content.length, includedChars: included, truncated });
    if (truncated) warnings.push(`上下文预算截断：${item.label}`);
  }
  const text = parts.join('\n\n');
  return { text, sources, warnings, budget: { limit, used: text.length }, selection: { chapterId, sceneId, beatId, previousSceneId: previous?.id ?? null } };
}

export function buildContextPackage(projectId, options = {}) {
  return buildContextDetails(projectId, options).text;
}

export function measureSceneLength(text, targetWords = 0) {
  const actual = Array.from(String(text || '').replace(/\s/gu, '')).length;
  const target = Number.isSafeInteger(targetWords) && targetWords > 0 ? targetWords : 0;
  const minimum = Math.ceil(target * 0.8);
  return { actual, target, minimum, belowTarget: target > 0 && actual < target, short: target > 0 && actual < minimum };
}

/** 场景生成 system prompt：意图 + 圣经 + 节拍指令 + 缝合链（上一场结尾/字数锚点/物理减速） */
export function sceneSystemPrompt(projectId, directive, opts = {}) {
  const pkg = opts.context?.text ?? buildContextPackage(projectId, { ...opts, directive });
  const base = [
    '你是一位受严格约束的小说执笔人。你必须遵守下方"故事圣经"中的全部设定与禁忌，围绕给定的场景指令写作。',
    '要求：只输出场景正文，不要解释、不要标题；保持既定视角与时态；不得提前泄露隐藏信息；结尾按指令留下悬念。',
    pkg ? `===== 故事圣经 =====\n${pkg}` : '（故事圣经为空，仅按场景指令自由创作）',
  ];
  if (opts.targetWords > 0) {
    base.push(`===== 字数锚点 =====\n本场景正文目标约 ${opts.targetWords} 字；宁可细节充实，不得仓促收尾，篇幅不得低于目标的80%。`);
  }
  if (opts.slowMotion) {
    base.push('===== 物理减速 =====\n放慢叙事节奏：逐拍展开动作与感官细节（视觉/听觉/触觉/环境），关键物理过程不得一笔带过，禁止时间跳跃式概述。');
  }
  if (directive) base.push(`===== 本场景指令 =====\n${directive}`);
  return base.join('\n\n');
}

/** 流式生成一个场景，返回异步迭代器 { content, done, error } */
export function generateSceneStream(model, projectId, directive, opts = {}) {
  const system = sceneSystemPrompt(projectId, directive, opts);
  return chatStream(model, [{ role: 'system', content: system }], {}, opts.signal);
}

/** 生成后一致性校验：对照圣经做三项清单检查（角色目标/信息差/时间线） */
export async function sceneConsistencyCheck(model, projectId, draftText, context) {
  const visible = context ?? buildContextDetails(projectId);
  const prompt = `你是一位严谨的小说编辑。以下是一段刚生成的场景草稿，请对照故事资料做一致性检查，仅回答三项：
1. 角色行为是否违反其已知目标/性格？
2. 是否存在可见资料表明的信息差风险？未提供的秘密无法核验。
3. 与前情摘要是否存在时间线矛盾？
每项一行，格式"①/②/③ + 结论（通过/问题描述）"。若无问题请明确说通过。

===== 当前允许的故事资料 =====
${visible.text || '（无）'}

===== 场景草稿 =====
${String(draftText || '').slice(0, 8000)}`;
  return chatOnce(model, [{ role: 'user', content: prompt }]);
}

// ---------- Phase 2：全章统稿（Stitching Protocol 四支柱） ----------
const STITCH_SYSTEM = `你是一位资深小说统稿编辑，负责把多个场景片段缝合为完整的一章。严格遵守四支柱：
1. 注入水泥：每个场景接缝处补写 1-3 句过渡（时间推移/地点转换/身体感受），消除跳崖式切换；
2. POV 平滑：全章统一叙事视角与时态，视角切换处必须有明确的锚点句；
3. 去重：合并重复的动作、描写与解释，同一信息只保留一次；
4. 呼吸感：高潮处用短句短段加速，过渡处放缓节奏，形成张弛交替。
只输出统稿后的全章正文，不要解释、不要小节标题；不得改变既有情节事实与人物设定。`;

/**
 * 全章统稿：把多个场景文本拼成一章（一次 chatOnce）。
 * @param {string} model Ollama 模型名
 * @param {string[]} scenes 按顺序排列的场景文本
 * @returns {Promise<string>} 统稿后的全章正文
 */
export async function stitchScenes(model, scenes) {
  const list = (Array.isArray(scenes) ? scenes : []).map((s) => String(s || '').trim()).filter(Boolean);
  if (!list.length) throw new Error('没有可统稿的场景内容');
  const user = list.length === 1
    ? list[0]
    : list.map((s, i) => `----- 场景 ${i + 1} -----\n${s}`).join('\n\n');
  return chatOnce(model, [
    { role: 'system', content: STITCH_SYSTEM },
    { role: 'user', content: user },
  ]);
}

export { ENTITY_TYPES };