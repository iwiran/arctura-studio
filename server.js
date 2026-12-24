// server.js — Express 入口：项目/章节 CRUD、流式聊天（SSE）、书稿分析、RAG 检索
import express from 'express';
import { exec } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import * as store from './src/db.js';
import { inspectModelSources, chatStream, chatOnce } from './src/llm.js';
import * as openaiClient from './src/openai.js';
import { indexChapter, searchProject } from './src/rag.js';
import * as analyze from './src/analyze.js';
import * as write from './src/write.js';
import { exportWorkPackage, previewWorkPackage, importWorkPackage } from './src/work-package.js';
import { exportEpub } from './src/epub.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 5178);

const sessionToken = randomBytes(32).toString('hex');
app.use((req, res, next) => {
  const host = req.headers.host?.toLowerCase();
  const port = req.socket.localPort;
  if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) {
    return res.status(403).json({ error: '不允许的服务地址' });
  }
  const origin = req.headers.origin;
  if ((origin && origin !== `http://${host}`) || req.headers['sec-fetch-site'] === 'cross-site') {
    return res.status(403).json({ error: '不允许跨站访问' });
  }
  res.set('Cache-Control', 'no-store');
  if (req.path === '/api/session' && req.method === 'GET') return res.json({ token: sessionToken });
  if (req.path.startsWith('/api/') && req.get('X-Novel-Session') !== sessionToken) {
    return res.status(403).json({ error: '会话无效，请刷新页面' });
  }
  next();
});
app.use(express.json({ limit: '100mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// 统一错误包装：异步路由抛出异常时返回 400/500 JSON
const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch((e) => next(e));

// Phase D：章节保存后防抖自动重建向量索引（需在设置中选定 embed_model 才生效）
const autoIndexTimers = new Map();
const autoIndexStatuses = new Map();
function scheduleAutoIndex(chapterId) {
  const embedModel = store.getSetting('embed_model');
  if (!embedModel) return false;
  clearTimeout(autoIndexTimers.get(chapterId));
  const job = { status: 'pending', error: '' };
  autoIndexStatuses.set(chapterId, job);
  autoIndexTimers.set(chapterId, setTimeout(() => {
    autoIndexTimers.delete(chapterId);
    job.status = 'running';
    indexChapter(chapterId, embedModel).then(() => { job.status = 'completed'; }).catch((e) => {
      job.status = 'failed';
      job.error = String(e?.message || e);
      console.error(`[auto-index] 章节 ${chapterId} 索引失败:`, job.error);
    });
  }, 3000));
  return true;
}

// ---------- 健康检查 / 模型 ----------
app.get('/api/health', wrap(async (_req, res) => {
  const { ollama, providers } = await inspectModelSources();
  res.json({ ok: true, ollama, providers });
}));

app.get('/api/models', wrap(async (_req, res) => {
  res.json(await inspectModelSources());
}));

// ---------- 远程 LLM Provider（OpenAI 兼容）CRUD ----------
/** 对外输出时掩码 api_key，永不回传明文 */
function maskProvider(p) {
  if (!p) return p;
  const key = String(p.api_key || '');
  const masked = key ? `sk-***${key.slice(-4)}` : '';
  return { ...p, api_key: masked, api_key_masked: true, consented: store.hasProviderConsent(p) };
}

app.get('/api/providers', wrap((_req, res) => {
  res.json({ providers: store.listProviders().map(maskProvider) });
}));

app.post('/api/providers', wrap((req, res) => {
  try {
    res.json({ provider: maskProvider(store.createProvider(req.body || {})) });
  } catch (e) {
    res.status(400).json({ error: String(e?.message || e) });
  }
}));

app.put('/api/providers/:id', wrap((req, res) => {
  const body = { ...req.body };
  // 掩码值回传视为"未修改"，避免把掩码写进库
  if (typeof body.api_key === 'string' && body.api_key.includes('***')) delete body.api_key;
  const p = store.updateProvider(Number(req.params.id), body);
  if (!p) return res.status(404).json({ error: 'Provider 不存在' });
  res.json({ provider: maskProvider(p) });
}));

app.delete('/api/providers/:id', wrap((req, res) => {
  store.deleteProvider(Number(req.params.id));
  res.json({ ok: true });
}));

app.post('/api/providers/:id/consent', wrap((req, res) => {
  if (req.body?.confirm !== true) return res.status(400).json({ error: '必须明确确认远程发送' });
  store.consentProvider(Number(req.params.id), req.body?.expectedBaseUrl, req.body?.expectedRevision);
  res.json({ ok: true });
}));

/** 连通性测试：拉 /models 并试一条 1-token 补全；同时返回可用模型列表 */
app.post('/api/providers/:id/test', wrap(async (req, res) => {
  const p = store.getProvider(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'Provider 不存在' });
  if (store.getSetting('local_only') === 'true') return res.status(403).json({ error: '已启用仅本地模式' });
  try {
    const models = await openaiClient.listModels(p);
    let probe = '';
    const first = req.body?.model || models[0]?.name;
    if (first) probe = await openaiClient.chatOnce(p, first, [{ role: 'user', content: '回复"ok"两个字母即可' }]);
    res.json({ ok: true, models: models.map((m) => m.name), probe });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e?.message || e) });
  }
}));

// ---------- 项目 ----------
app.post('/api/work-packages/export', wrap((req, res) => {
  const bundle = exportWorkPackage(req.body?.projectIds);
  res.set('Cache-Control', 'no-store').attachment('arctura-studio-works.json').json(bundle);
}));

app.post('/api/work-packages/preview', wrap((req, res) => {
  res.set('Cache-Control', 'no-store').json(previewWorkPackage(req.body?.bundle));
}));

app.post('/api/work-packages/import', wrap((req, res) => {
  res.set('Cache-Control', 'no-store').json({ works: importWorkPackage(req.body?.bundle, req.body?.indexes) });
}));

app.post('/api/exports/epub', wrap(async (req, res) => {
  const projectId = Number(req.body?.projectId);
  if (!Number.isSafeInteger(projectId) || projectId <= 0) {
    return res.status(400).json({ error: '请指定要导出的作品' });
  }
  if (req.body?.author !== undefined && typeof req.body.author !== 'string') {
    return res.status(400).json({ error: '作者名称必须是文本' });
  }
  if (req.body?.includeToc !== undefined && typeof req.body.includeToc !== 'boolean') {
    return res.status(400).json({ error: '目录选项无效' });
  }
  if (req.body?.groupByVolume !== undefined && typeof req.body.groupByVolume !== 'boolean') {
    return res.status(400).json({ error: '分卷选项无效' });
  }
  const result = await exportEpub(projectId, req.body || {});
  res.type('application/epub+zip').attachment(result.filename).send(result.data);
}));

app.get('/api/projects', wrap((_req, res) => res.json({ projects: store.listProjects() })));

app.post('/api/projects', wrap((req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: '项目名称不能为空' });
  res.json({ project: store.createProject(name) });
}));

app.delete('/api/projects/:id', wrap((req, res) => {
  store.deleteProject(Number(req.params.id));
  res.json({ ok: true });
}));

// ---------- 章节 ----------
app.get('/api/projects/:id/chapters', wrap((req, res) => {
  res.json({ chapters: store.listChapters(Number(req.params.id)) });
}));

app.post('/api/projects/:id/chapters', wrap((req, res) => {
  const title = String(req.body?.title || '').trim() || '未命名章节';
  const content = String(req.body?.content ?? '');
  res.json({ chapter: store.createChapter(Number(req.params.id), title, content) });
}));

app.put('/api/chapters/:id', wrap((req, res) => {
  const ch = store.updateChapter(Number(req.params.id), {
    title: req.body?.title,
    content: req.body?.content,
    outline: req.body?.outline,
    volume: req.body?.volume,
    expectedContent: req.body?.expectedContent,
    expectedTitle: req.body?.expectedTitle,
    expectedVolume: req.body?.expectedVolume,
  });
  if (!ch) return res.status(404).json({ error: '章节不存在' });
  // Phase D：内容变更后自动延迟重建该章索引（防抖 3s）
  const indexScheduled = req.body?.content !== undefined && scheduleAutoIndex(ch.id);
  res.json({ chapter: ch, indexScheduled });
}));

app.delete('/api/chapters/:id', wrap((req, res) => {
  const id = Number(req.params.id);
  clearTimeout(autoIndexTimers.get(id));
  autoIndexTimers.delete(id);
  autoIndexStatuses.delete(id);
  store.deleteChapter(id);
  res.json({ ok: true });
}));

app.get('/api/chapters/:id', wrap((req, res) => {
  const ch = store.getChapter(Number(req.params.id));
  if (!ch) return res.status(404).json({ error: '章节不存在' });
  res.json(ch);
}));

app.get('/api/chapters/:id/index-status', wrap((req, res) => {
  const id = Number(req.params.id);
  if (!store.getChapter(id)) return res.status(404).json({ error: '章节不存在' });
  res.json(autoIndexStatuses.get(id) || { status: 'not_scheduled', error: '' });
}));

app.get('/api/chapters/:id/versions', wrap((req, res) => {
  res.json({ versions: store.listChapterVersions(Number(req.params.id)) });
}));

app.post('/api/chapters/:id/versions/:versionId/restore', wrap((req, res) => {
  const chapter = store.restoreChapterVersion(Number(req.params.id), Number(req.params.versionId), req.body?.expected);
  const indexScheduled = scheduleAutoIndex(chapter.id);
  res.json({ chapter, indexScheduled });
}));

app.get('/api/chapters/:id/scenes', wrap((req, res) => {
  const chapterId = Number(req.params.id);
  if (!store.getChapter(chapterId)) return res.status(404).json({ error: '章节不存在' });
  res.json({ scenes: store.listScenes(chapterId).map((scene) => ({
    ...scene, acceptance: scene.status === 'accepted' ? store.getSceneAcceptance(scene.id) : null,
  })) });
}));

app.post('/api/chapters/:id/scenes', wrap((req, res) => {
  const body = req.body || {};
  if (body.status !== undefined && body.status !== 'draft') {
    return res.status(400).json({ error: '当前仅支持保存场景草稿' });
  }
  const beat_id = body.beat_id == null ? null : Number(body.beat_id);
  res.json({ scene: store.createScene(Number(req.params.id), { title: body.title ?? '', content: body.content ?? '', beat_id }) });
}));

app.put('/api/scenes/:id', wrap((req, res) => {
  const body = { ...req.body };
  if (body.status !== undefined && body.status !== 'draft') {
    return res.status(400).json({ error: '场景接受和定稿流程尚未实现' });
  }
  if (body.beat_id != null) body.beat_id = Number(body.beat_id);
  const scene = store.updateScene(Number(req.params.id), body);
  if (!scene) return res.status(404).json({ error: '场景不存在' });
  res.json({ scene });
}));

app.delete('/api/scenes/:id', wrap((req, res) => {
  const id = Number(req.params.id);
  if (!store.getScene(id)) return res.status(404).json({ error: '场景不存在' });
  store.deleteScene(id);
  res.json({ ok: true });
}));

app.post('/api/scenes/:id/accept', wrap((req, res) => {
  if (typeof req.body?.expectedSceneTitle !== 'string' ||
      !(req.body?.expectedBeatId === null || (Number.isSafeInteger(req.body?.expectedBeatId) && req.body.expectedBeatId > 0))) {
    return res.status(400).json({ error: '需要确认场景标题和关联节拍' });
  }
  const result = store.acceptScene(Number(req.params.id), req.body || {});
  const indexScheduled = scheduleAutoIndex(result.chapter.id);
  res.json({ ...result, indexScheduled });
}));

app.post('/api/scenes/:id/reject', wrap((req, res) => {
  res.json({ scene: store.rejectScene(Number(req.params.id), req.body?.expectedSceneContent) });
}));

const activeAcceptanceSummaries = new Set();
app.post('/api/scene-acceptances/:id/summary/recover', wrap((req, res) => {
  const id = Number(req.params.id);
  if (req.body?.confirm !== true) return res.status(400).json({ error: '需要确认任务已中断' });
  if (activeAcceptanceSummaries.has(id)) return res.status(409).json({ error: '当前服务仍在处理此任务' });
  res.json({ acceptance: store.recoverAcceptanceSummary(id) });
}));

app.post('/api/scene-acceptances/:id/summary', wrap(async (req, res) => {
  const model = req.body?.model;
  if (!model) return res.status(400).json({ error: '请选择模型' });
  const id = Number(req.params.id);
  let acceptance;
  try { acceptance = store.beginAcceptanceSummary(id); }
  catch (error) {
    const prefix = store.getAcceptance(id) ? '稿件已接受，但摘要和钩子未更新' : '摘要和钩子未更新';
    return res.status(error.status || 500).json({ error: `${prefix}：${error.message}` });
  }
  activeAcceptanceSummaries.add(id);
  const sourceContent = store.getChapter(acceptance.chapter_id).content;
  try {
    const result = await analyze.summarizeChapter(model, acceptance.chapter_id);
    res.json({ acceptance: store.finishAcceptanceSummary(id), result });
  } catch (error) {
    const updated = store.finishAcceptanceSummary(id, error.message);
    const current = store.getChapter(acceptance.chapter_id);
    const prefix = current?.content === sourceContent ? '稿件已保存' : '章节已变化或删除';
    res.status(error.status || 500).json({ error: `${prefix}，但摘要和钩子更新失败：${error.message}`, acceptance: updated });
  } finally {
    activeAcceptanceSummaries.delete(id);
  }
}));

app.put('/api/chapters/:id/scenes-reorder', wrap((req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : null;
  store.reorderScenes(Number(req.params.id), ids);
  res.json({ ok: true });
}));

app.put('/api/chapters/:id/beats-reorder', wrap((req, res) => {
  const chapterId = Number(req.params.id);
  const chapter = store.getChapter(chapterId);
  if (!chapter) return res.status(404).json({ error: '章节不存在' });
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : null;
  store.reorderBeats(chapter.project_id, chapterId, ids);
  res.json({ ok: true });
}));

app.put('/api/chapters/:chapterId/beats/:beatId', wrap((req, res) => {
  const chapterId = Number(req.params.chapterId);
  const beat = store.getBeat(Number(req.params.beatId));
  if (!beat || beat.chapter_id !== chapterId) return res.status(404).json({ error: '当前章节中不存在该节拍' });
  if (req.body?.chapter_id !== undefined || req.body?.position !== undefined) {
    return res.status(400).json({ error: '请使用归属或排序操作修改章节和顺序' });
  }
  res.json({ beat: store.updateBeat(beat.id, req.body) });
}));

app.delete('/api/chapters/:chapterId/beats/:beatId', wrap((req, res) => {
  const beat = store.getBeat(Number(req.params.beatId));
  if (!beat || beat.chapter_id !== Number(req.params.chapterId)) {
    return res.status(404).json({ error: '当前章节中不存在该节拍' });
  }
  store.deleteBeat(beat.id);
  res.json({ ok: true });
}));

app.put('/api/projects/:id/chapters-reorder', wrap((req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number) : [];
  store.reorderChapters(Number(req.params.id), ids);
  res.json({ ok: true });
}));

// ---------- 流式聊天（SSE） ----------
app.post('/api/chat', (req, res) => {
  const { model, messages } = req.body || {};
  if (!model || !Array.isArray(messages)) {
    res.status(400).json({ error: '缺少 model 或 messages' });
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const send = (obj) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };

  // 客户端断开时中止对 Ollama 的请求（res 的 close 在响应真正结束/中断时触发）
  const ac = new AbortController();
  res.on('close', () => ac.abort());

  (async () => {
    try {
      for await (const obj of chatStream(model, messages, {}, ac.signal)) {
        send({ content: obj.message?.content ?? '', done: !!obj.done, error: obj.error });
        if (obj.done || obj.error) break;
      }
    } catch (e) {
      if (e.name !== 'AbortError') send({ error: String(e?.message || e) });
    }
    if (!res.writableEnded) res.write('data: [DONE]\n\n');
    res.end();
  })();
});

// ---------- 书稿分析 ----------
app.post('/api/analyze/summary/chapter', wrap(async (req, res) => {
  const { chapterId, model } = req.body || {};
  if (!chapterId || !model) return res.status(400).json({ error: '缺少 chapterId 或 model' });
  res.json(await analyze.summarizeChapter(model, Number(chapterId)));
}));

app.post('/api/analyze/summary/book', wrap(async (req, res) => {
  const { projectId, model } = req.body || {};
  if (!projectId || !model) return res.status(400).json({ error: '缺少 projectId 或 model' });
  res.json(await analyze.fullBookSummary(model, Number(projectId)));
}));

app.post('/api/analyze/characters', wrap(async (req, res) => {
  const { projectId, model } = req.body || {};
  if (!projectId || !model) return res.status(400).json({ error: '缺少 projectId 或 model' });
  const count = await analyze.extractCharacters(model, Number(projectId));
  res.json({ count, entities: store.listEntities(Number(projectId)) });
}));

app.get('/api/analyze/characters', wrap((req, res) => {
  res.json({ entities: store.listEntities(Number(req.query.projectId)) });
}));

app.post('/api/analyze/consistency', wrap(async (req, res) => {
  const { projectId, model } = req.body || {};
  if (!projectId || !model) return res.status(400).json({ error: '缺少 projectId 或 model' });
  res.json({ report: await analyze.consistencyReport(model, Number(projectId)) });
}));

// Phase 2：跨章防漂移审计（chapterIds 为空时审计全书）
app.post('/api/analyze/continuity-audit', wrap(async (req, res) => {
  const { projectId, model, chapterIds } = req.body || {};
  if (!projectId || !model) return res.status(400).json({ error: '缺少 projectId 或 model' });
  const audit = await analyze.continuityAudit(model, Number(projectId), chapterIds ?? []);
  res.json({ report: audit.report, audit });
}));

app.get('/api/analyze/continuity-audits', wrap((req, res) => {
  const projectId = Number(req.query.projectId);
  if (!projectId) return res.status(400).json({ error: '缺少 projectId' });
  res.json({ audits: store.listContinuityAudits(projectId) });
}));

app.put('/api/analyze/continuity-findings/:id', wrap((req, res) => {
  res.json({ finding: store.updateAuditFinding(Number(req.params.id), req.body?.status) });
}));

app.get('/api/analyze/reminders', wrap((req, res) => {
  const projectId = Number(req.query.projectId);
  if (!projectId) return res.status(400).json({ error: '缺少 projectId' });
  const settings = store.getReminderSettings(projectId);
  const asOfChapterId = optionalId(req.query.asOfChapterId, '截止章节');
  res.json({ settings, ...analyze.forgottenElements(projectId, { ...settings, asOfChapterId }) });
}));

app.put('/api/analyze/reminder-settings', wrap((req, res) => {
  const projectId = Number(req.body?.projectId);
  if (!projectId) return res.status(400).json({ error: '缺少 projectId' });
  res.json({ settings: store.saveReminderSettings(projectId, req.body) });
}));

app.get('/api/analyze/reminder-settings', wrap((req, res) => {
  const projectId = Number(req.query.projectId);
  if (!projectId) return res.status(400).json({ error: '缺少 projectId' });
  res.json({ settings: store.getReminderSettings(projectId) });
}));

// ---------- 钩子节奏图（Phase 3）：各章 outline 的钩子序列 ----------
app.get('/api/analyze/hooks', wrap((req, res) => {
  const projectId = Number(req.query.projectId);
  if (!projectId) return res.status(400).json({ error: '缺少 projectId' });
  res.json({ hooks: analyze.hookSeries(store.listChapters(projectId).map((chapter) => ({
    ...chapter, summary_stale: store.hasStaleSummary(chapter.id),
  }))) });
}));

// ---------- RAG ----------
app.post('/api/rag/index', wrap(async (req, res) => {
  const { projectId, embedModel } = req.body || {};
  if (!projectId || !embedModel) return res.status(400).json({ error: '缺少 projectId 或 embedModel' });
  const chapters = store.listChapters(Number(projectId));
  let total = 0;
  for (const c of chapters) total += await indexChapter(c.id, embedModel);
  res.json({ ok: true, chapters: chapters.length, chunks: total });
}));

app.post('/api/rag/search', wrap(async (req, res) => {
  const { projectId, query, embedModel, topK } = req.body || {};
  if (!projectId || !query || !embedModel) {
    return res.status(400).json({ error: '缺少 projectId / query / embedModel' });
  }
  const results = await searchProject(Number(projectId), String(query), embedModel, Number(topK) || 6);
  res.json({ results });
}));

// ---------- 故事圣经：意图 / 实体 / 关系 / 节拍 ----------
app.get('/api/bible', wrap((req, res) => {
  const projectId = Number(req.query.projectId);
  if (!projectId) return res.status(400).json({ error: '缺少 projectId' });
  res.json({
    bible: store.getBible(projectId),
    entities: store.listEntities(projectId),
    relations: store.listRelations(projectId),
    beats: store.listBeats(projectId),
    ledger: store.listLedger(projectId),
    chapters: store.listChapters(projectId),
  });
}));

app.put('/api/bible', wrap((req, res) => {
  const projectId = Number(req.body?.projectId);
  if (!projectId) return res.status(400).json({ error: '缺少 projectId' });
  if (!req.body?.expected) return res.status(400).json({ error: '需要提供故事圣经保存基线' });
  res.json({ bible: store.saveBible(projectId, req.body, req.body.expected) });
}));

app.post('/api/entities', wrap((req, res) => {
  const projectId = Number(req.body?.projectId);
  const name = String(req.body?.name || '').trim();
  if (!projectId || !name) return res.status(400).json({ error: '缺少 projectId 或 name' });
  res.json({ entity: store.createEntity(projectId, req.body) });
}));

app.put('/api/entities/:id', wrap((req, res) => {
  const entity = store.updateEntity(Number(req.params.id), req.body);
  if (!entity) return res.status(404).json({ error: '实体不存在' });
  res.json({ entity });
}));

app.delete('/api/entities/:id', wrap((req, res) => {
  store.deleteEntity(Number(req.params.id));
  res.json({ ok: true });
}));

app.post('/api/relations', wrap((req, res) => {
  const { projectId, from, to, rel_type, note } = req.body || {};
  if (!projectId || !from || !to) return res.status(400).json({ error: '缺少 projectId / from / to' });
  res.json({ relations: store.addRelation(Number(projectId), Number(from), Number(to), rel_type || '', note || '') });
}));

app.delete('/api/relations/:id', wrap((req, res) => {
  store.deleteRelation(Number(req.params.id));
  res.json({ ok: true });
}));

app.post('/api/beats', wrap((req, res) => {
  const projectId = Number(req.body?.projectId);
  const directive = String(req.body?.directive || '').trim();
  const chapterId = req.body.chapter_id == null ? null : Number(req.body.chapter_id);
  if (!projectId || !chapterId || !directive) return res.status(400).json({ error: '缺少 projectId、chapter_id 或 directive' });
  res.json({ beat: store.addBeat(projectId, directive, chapterId, req.body.intensity ?? 0) });
}));

app.put('/api/beats/:id', wrap((req, res) => {
  const body = { ...req.body };
  if (body.chapter_id != null) body.chapter_id = Number(body.chapter_id);
  const beat = store.updateBeat(Number(req.params.id), body);
  if (!beat) return res.status(404).json({ error: '节拍不存在' });
  res.json({ beat });
}));

app.delete('/api/beats/:id', wrap((req, res) => {
  store.deleteBeat(Number(req.params.id));
  res.json({ ok: true });
}));

// ---------- 动态状态账本（防回退：身体状态/物品归属/未回收伏笔） ----------
app.get('/api/ledger', wrap((req, res) => {
  const projectId = Number(req.query.projectId);
  if (!projectId) return res.status(400).json({ error: '缺少 projectId' });
  res.json({ entries: store.listLedger(projectId) });
}));

app.post('/api/ledger', wrap((req, res) => {
  const projectId = Number(req.body?.projectId);
  const name = String(req.body?.name || '').trim();
  if (!projectId || !name) return res.status(400).json({ error: '缺少 projectId 或 name' });
  const entry = store.upsertLedgerEntry(projectId, {
    name,
    kind: req.body?.kind,
    state: req.body?.state ?? req.body?.state_text ?? '',
    sourceChapterId: optionalId(req.body?.chapterId, '来源章节'),
    sourceSceneId: optionalId(req.body?.sceneId, '来源场景'),
  });
  res.json({ entry, entries: store.listLedger(projectId) });
}));

app.delete('/api/ledger/:id', wrap((req, res) => {
  if (!store.deleteLedgerEntry(Number(req.params.id))) return res.status(404).json({ error: '账本记录不存在' });
  res.json({ ok: true });
}));

app.get('/api/ledger/history', wrap((req, res) => {
  const projectId = Number(req.query.projectId);
  if (!projectId) return res.status(400).json({ error: '缺少 projectId' });
  res.json({ history: store.listLedgerHistory(projectId).map(publicCandidate) });
}));

function publicCandidate(candidate) {
  const { source_content, ...visible } = candidate;
  return visible;
}

app.get('/api/ledger/candidates', wrap((req, res) => {
  const projectId = Number(req.query.projectId);
  if (!projectId) return res.status(400).json({ error: '缺少 projectId' });
  res.json({ candidates: store.listLedgerCandidates(projectId).map(publicCandidate) });
}));

app.post('/api/ledger/candidates', wrap((req, res) => {
  const projectId = Number(req.body?.projectId);
  if (!projectId) return res.status(400).json({ error: '缺少 projectId' });
  const candidates = store.createLedgerCandidates(projectId, req.body?.changes, {
    sourceChapterId: optionalId(req.body?.chapterId, '来源章节'),
    sourceSceneId: optionalId(req.body?.sceneId, '来源场景'),
  });
  res.json({ candidates: candidates.map(publicCandidate) });
}));

app.post('/api/ledger/candidates/:id/review', wrap((req, res) => {
  res.json({ candidate: publicCandidate(store.reviewLedgerCandidate(Number(req.params.id), req.body?.decision)) });
}));

app.post('/api/ledger/propose', wrap(async (req, res) => {
  const projectId = Number(req.body?.projectId);
  const chapterId = optionalId(req.body?.chapterId, '来源章节');
  const sceneId = optionalId(req.body?.sceneId, '来源场景');
  const model = req.body?.model;
  const chapter = store.getChapter(chapterId);
  const scene = sceneId === null ? null : store.getScene(sceneId);
  if (!projectId || !model || !chapter || chapter.project_id !== projectId ||
      (sceneId !== null && (!scene || scene.chapter_id !== chapterId))) {
    return res.status(400).json({ error: '请指定模型以及属于当前作品的来源章节和场景' });
  }
  const source = scene ? scene.content : chapter.content;
  if (!source.trim()) return res.status(400).json({ error: '来源正文为空，请先保存' });
  store.setAcceptanceLedgerStatus(sceneId, 'running');
  try {
    const before = JSON.stringify(store.listLedger(projectId));
    const context = write.buildContextDetails(projectId, { chapterId, sceneId });
    const response = await chatOnce(model, [{ role: 'user', content:
      `从以下小说正文中提出明确发生的状态变化。只返回 JSON 数组，每项包含非空字符串 name、kind、state；无变化返回 []。不得推测。\n\n【可用前情】\n${context.text}\n\n【来源正文（最多 12000 字）】\n${source.slice(0, 12000)}` }]);
    const latest = scene ? store.getScene(sceneId) : store.getChapter(chapterId);
    if (!latest || latest.content !== source || JSON.stringify(store.listLedger(projectId)) !== before) {
      throw Object.assign(new Error('生成候选期间来源或账本已变化，请重试'), { status: 409 });
    }
    let changes;
    try { changes = JSON.parse(String(response).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); }
    catch { throw Object.assign(new Error('模型未返回有效的状态候选 JSON，账本未修改'), { status: 502 }); }
    let candidates;
    try { candidates = store.createLedgerCandidates(projectId, changes, { sourceChapterId: chapterId, sourceSceneId: sceneId }); }
    catch (error) {
      if (error.status !== 400) throw error;
      throw Object.assign(new Error(`模型返回的状态候选无效：${error.message}`), { status: 502 });
    }
    res.json({ candidates: candidates.map(publicCandidate) });
  } catch (error) {
    store.setAcceptanceLedgerStatus(sceneId, 'failed', error.message);
    throw error;
  }
}));

// ---------- Active Context Package ----------
function optionalId(value, label) {
  if (value === undefined || value === null || value === '') return null;
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    const error = new Error(`${label} ID 无效`); error.status = 400; throw error;
  }
  return id;
}

function contextOptions(input) {
  return {
    directive: String(input.directive || ''),
    chapterId: optionalId(input.chapterId, '章节'),
    sceneId: optionalId(input.sceneId, '场景'),
    beatId: optionalId(input.beatId, '节拍'),
    previousSceneId: optionalId(input.previousSceneId, '前一场景'),
  };
}

app.get('/api/context/package', wrap((req, res) => {
  const projectId = Number(req.query.projectId);
  if (!projectId) return res.status(400).json({ error: '缺少 projectId' });
  res.json(write.buildContextDetails(projectId, contextOptions(req.query)));
}));

// ---------- 受约束场景生成（SSE） ----------
app.post('/api/write/scene', (req, res) => {
  const { model, projectId, directive, saveTitle, prevEnding, targetWords, slowMotion, chainFromLast, generateCheck } = req.body || {};
  if (!model || !projectId) {
    res.status(400).json({ error: '缺少 model 或 projectId' });
    return;
  }
  let selection;
  let context;
  const wordTarget = targetWords == null || targetWords === '' ? 0 : Number(targetWords);
  try {
    if (!Number.isSafeInteger(wordTarget) || wordTarget < 0) throw Object.assign(new Error('目标字数必须是非负整数'), { status: 400 });
    selection = contextOptions(req.body);
    if (!selection.chapterId) throw Object.assign(new Error('生成场景需要指定当前作品的章节'), { status: 400 });
    if (prevEnding || chainFromLast) throw Object.assign(new Error('请使用当前章节和场景选择前情，不支持手工前情或全书末章回退'), { status: 400 });
    context = write.buildContextDetails(Number(projectId), selection);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
    return;
  }
  const { chapterId, beatId } = selection;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (obj) => {
    if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };
  const ac = new AbortController();
  res.on('close', () => ac.abort());

  (async () => {
    let full = '';
    let saved = false;
    try {
      const opts = {
        context,
        targetWords: wordTarget,
        slowMotion: !!slowMotion,
        signal: ac.signal,
      };
      send({ type: 'context', context: context.sources, contextText: context.text, warnings: context.warnings, budget: context.budget, selection: context.selection });
      let completed = false;
      for await (const obj of write.generateSceneStream(model, Number(projectId), String(directive || ''), opts)) {
        if (obj.error) throw new Error(String(obj.error));
        const c = obj.message?.content ?? '';
        full += c;
        if (c) send({ type: 'content', content: c, done: false });
        if (obj.done) { completed = true; break; }
      }
      if (!completed) throw new Error('模型响应未正常完成，未自动保存场景');
      send({ type: 'length_check', length: write.measureSceneLength(full, opts.targetWords) });
      // 生成后一致性校验（可选）：对照圣经/前情摘要输出三项清单报告
      if (generateCheck && full.trim()) {
        try { send({ type: 'check', check: await write.sceneConsistencyCheck(model, Number(projectId), full.trim(), context) }); }
        catch (e) { send({ type: 'warning', warning: `一致性校验失败：${e.message}` }); }
      }
      // 生成结果只保存为独立草稿，不改变定稿或节拍状态。
      if (full.trim() && saveTitle) {
        const scene = store.createScene(Number(chapterId), {
          title: String(saveTitle), content: full.trim(), beat_id: beatId ? Number(beatId) : null, generation_status: 'completed',
        });
        saved = true;
        send({ type: 'saved', savedDraft: scene });
      }
      send({ type: 'complete', done: true });
    } catch (e) {
      let saveError;
      if (!saved && full.trim() && saveTitle) {
        try {
          const scene = store.createScene(Number(chapterId), {
            title: String(saveTitle), content: full.trim(), beat_id: beatId ? Number(beatId) : null, generation_status: 'interrupted',
          });
          send({ type: 'saved', savedDraft: scene });
        } catch (error) {
          saveError = error;
          console.error('保存中断场景失败:', error.message);
        }
      }
      if (e.name !== 'AbortError' || saveError) {
        send({ type: 'error', error: `${String(e?.message || e)}${saveError ? `；保存部分草稿失败：${saveError.message}` : ''}` });
      }
    }
    if (!res.writableEnded) res.write('data: [DONE]\n\n');
    res.end();
  })();
});

// ---------- Phase 2：全章统稿（多选场景 → 四支柱缝合 → 存为新章节） ----------
app.post('/api/write/stitch-chapter', wrap(async (req, res) => {
  const { model, projectId, chapterIds, title } = req.body || {};
  if (!model || !projectId) return res.status(400).json({ error: '缺少 model 或 projectId' });
  const ids = Array.isArray(chapterIds) ? chapterIds.map(Number) : [];
  if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(ids).size !== ids.length) {
    return res.status(400).json({ error: '请选择不重复的有效章节' });
  }
  const wanted = new Set(ids);
  const selected = store.listChapters(Number(projectId)).filter((chapter) => wanted.has(chapter.id));
  if (selected.length !== ids.length) return res.status(400).json({ error: '所选章节必须全部属于当前作品' });
  const scenes = selected.map((chapter) => store.getChapter(chapter.id).content);
  const text = await write.stitchScenes(model, scenes);
  const ch = store.createChapter(Number(projectId), String(title || '').trim() || '统稿章节', text.trim());
  res.json({ chapter: ch, text });
}));

// ---------- Phase 3：写作戒律模板库 ----------
app.get('/api/precepts', wrap((_req, res) => {
  res.json({ precepts: store.listPrecepts() });
}));

app.post('/api/precepts', wrap((req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: '缺少模板名称' });
  const precepts = store.savePrecept(name, {
    constraints: req.body?.constraints ?? '',
    style: req.body?.style ?? '',
  });
  res.json({ precepts });
}));

app.delete('/api/precepts/:name', wrap((req, res) => {
  const precepts = store.deletePrecept(decodeURIComponent(req.params.name));
  res.json({ precepts });
}));

// ---------- 生成后一致性校验 ----------
app.post('/api/write/consistency', wrap(async (req, res) => {
  const { model, projectId, draft } = req.body || {};
  if (!model || !projectId) return res.status(400).json({ error: '缺少 model 或 projectId' });
  res.json({ report: await write.sceneConsistencyCheck(model, Number(projectId), String(draft || '')) });
}));

// ---------- 键值设置（embed_model 用于保存后自动索引；chat/analyze/write_model 用于刷新后恢复模型选择） ----------
app.get('/api/settings', wrap((_req, res) => {
  res.json({ settings: {
    embed_model: store.getSetting('embed_model'),
    chat_model: store.getSetting('chat_model') || '',
    analyze_model: store.getSetting('analyze_model') || '',
    write_model: store.getSetting('write_model') || '',
    local_only: store.getSetting('local_only') === 'true',
  } });
}));

app.put('/api/settings', wrap((req, res) => {
  const body = req.body || {};
  if (body.local_only !== undefined && typeof body.local_only !== 'boolean') {
    return res.status(400).json({ error: '仅本地模式必须为布尔值' });
  }
  const localOnly = body.local_only === undefined ? store.getSetting('local_only') === 'true' : body.local_only;
  if (localOnly && typeof body.embed_model === 'string' && body.embed_model.startsWith('remote:')) {
    return res.status(403).json({ error: '仅本地模式不能启用远程自动索引' });
  }
  for (const [k, v] of Object.entries(body)) store.setSetting(k, v);
  if (localOnly && store.getSetting('embed_model').startsWith('remote:')) store.setSetting('embed_model', '');
  res.json({ ok: true });
}));

// ---------- 兜底错误 ----------
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(err.status || 500).json({ error: String(err?.message || err) });
});

const server = app.listen(PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}`;
  console.log(`Arctura Writer 已启动: ${url}`);
  if (process.argv.includes('--open-browser') && process.platform === 'win32') {
    exec(`start "" "${url}"`, (error) => {
      if (error) console.error(`无法自动打开浏览器，请手动访问 ${url}: ${error.message}`);
    });
  }
});