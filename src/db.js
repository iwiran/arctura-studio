// src/db.js — SQLite 存储层（基于 Node 24 内置 node:sqlite，零原生依赖）
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.join(__dirname, '..', 'data');
const databasePath = process.env.ARCTURA_STUDIO_DB_PATH ?? process.env.NOVEL_STUDIO_DB_PATH;
if (databasePath !== undefined && (!databasePath.trim() || !path.isAbsolute(databasePath))) {
  throw new Error('ARCTURA_STUDIO_DB_PATH 必须是非空的绝对路径');
}
if (databasePath === undefined) fs.mkdirSync(dataDir, { recursive: true });

const legacyDatabasePath = path.join(dataDir, 'novel-studio.db');
const defaultDatabasePath = path.join(dataDir, 'arctura-studio.db');
if (databasePath === undefined && !fs.existsSync(defaultDatabasePath) && fs.existsSync(legacyDatabasePath)) {
  fs.renameSync(legacyDatabasePath, defaultDatabasePath);
}

export const db = new DatabaseSync(databasePath ?? defaultDatabasePath);

db.exec('PRAGMA foreign_keys = ON;');
db.exec(`
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS chapters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL,
  embedding TEXT
);
CREATE TABLE IF NOT EXISTS summaries (
  chapter_id INTEGER PRIMARY KEY REFERENCES chapters(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS entities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  info TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(project_id, name)
);
CREATE INDEX IF NOT EXISTS idx_chapters_project ON chapters(project_id, position);
CREATE INDEX IF NOT EXISTS idx_chunks_chapter ON chunks(chapter_id);
CREATE TABLE IF NOT EXISTS chapter_index_sources (
  chapter_id INTEGER PRIMARY KEY REFERENCES chapters(id) ON DELETE CASCADE,
  source_content TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_bible (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  premise TEXT NOT NULL DEFAULT '',
  theme TEXT NOT NULL DEFAULT '',
  style_notes TEXT NOT NULL DEFAULT '',
  constraints TEXT NOT NULL DEFAULT '',
  alternatives TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS beats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
  position INTEGER NOT NULL DEFAULT 0,
  directive TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_beats_project ON beats(project_id, position);
CREATE TABLE IF NOT EXISTS scenes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  beat_id INTEGER REFERENCES beats(id) ON DELETE SET NULL,
  position INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_scenes_chapter ON scenes(chapter_id, position);
CREATE TABLE IF NOT EXISTS chapter_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  outline TEXT NOT NULL,
  volume TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS scene_acceptances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scene_id INTEGER REFERENCES scenes(id) ON DELETE SET NULL,
  chapter_id INTEGER NOT NULL REFERENCES chapters(id) ON DELETE CASCADE,
  snapshot_id INTEGER REFERENCES chapter_versions(id) ON DELETE SET NULL,
  beat_id INTEGER REFERENCES beats(id) ON DELETE SET NULL,
  beat_status TEXT NOT NULL,
  summary_status TEXT NOT NULL DEFAULT 'pending',
  hook_status TEXT NOT NULL DEFAULT 'pending',
  ledger_status TEXT NOT NULL DEFAULT 'pending',
  accepted_content TEXT NOT NULL,
  source_start INTEGER,
  source_end INTEGER,
  summary_error TEXT NOT NULL DEFAULT '',
  ledger_error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS continuity_audits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  sources TEXT NOT NULL,
  report TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS continuity_findings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  audit_id INTEGER NOT NULL REFERENCES continuity_audits(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  chapter_ids TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'model',
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS continuity_finding_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  finding_id INTEGER NOT NULL REFERENCES continuity_findings(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS reminder_settings (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  threshold INTEGER NOT NULL DEFAULT 5,
  excluded TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS relations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  from_entity INTEGER NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  to_entity INTEGER NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
  rel_type TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  UNIQUE(project_id, from_entity, to_entity, rel_type)
);
CREATE TABLE IF NOT EXISTS state_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  entity_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT '状态',
  state_text TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(project_id, entity_key, kind)
);
CREATE INDEX IF NOT EXISTS idx_ledger_project ON state_ledger(project_id, entity_key);

CREATE TABLE IF NOT EXISTS ledger_candidates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  entity_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  state_text TEXT NOT NULL,
  base_state TEXT,
  base_history_id INTEGER,
  source_chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
  source_scene_id INTEGER REFERENCES scenes(id) ON DELETE SET NULL,
  source_chapter_title TEXT NOT NULL DEFAULT '',
  source_scene_title TEXT NOT NULL DEFAULT '',
  source_scene_set INTEGER NOT NULL DEFAULT 0,
  source_content TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  reviewed_at TEXT
);
CREATE TABLE IF NOT EXISTS ledger_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  entity_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  state_text TEXT,
  action TEXT NOT NULL,
  source_chapter_id INTEGER REFERENCES chapters(id) ON DELETE SET NULL,
  source_scene_id INTEGER REFERENCES scenes(id) ON DELETE SET NULL,
  source_chapter_title TEXT NOT NULL DEFAULT '',
  source_scene_title TEXT NOT NULL DEFAULT '',
  source_scene_set INTEGER NOT NULL DEFAULT 0,
  source_content TEXT,
  candidate_id INTEGER REFERENCES ledger_candidates(id) ON DELETE SET NULL,
  confirmed_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_ledger_history_project ON ledger_history(project_id, id);

CREATE TABLE IF NOT EXISTS llm_providers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key TEXT NOT NULL DEFAULT '',
  embed_model TEXT NOT NULL DEFAULT '',
  rerank_model TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS provider_consents (
  provider_id INTEGER PRIMARY KEY REFERENCES llm_providers(id) ON DELETE CASCADE,
  base_url TEXT NOT NULL,
  consented_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
`);

// ---------- 迁移：为 entities 补齐新列（旧库自动升级） ----------
function ensureColumns(table, cols) {
  const existing = new Set(
    db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name)
  );
  for (const [name, decl] of Object.entries(cols)) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${decl}`);
  }
}
ensureColumns('entities', {
  type: `TEXT NOT NULL DEFAULT '角色'`,
  role: `TEXT NOT NULL DEFAULT ''`,
  tags: `TEXT NOT NULL DEFAULT ''`,
  is_hidden: 'INTEGER NOT NULL DEFAULT 0',
  ai_info: `TEXT NOT NULL DEFAULT ''`,
  reveal_state: `TEXT NOT NULL DEFAULT 'unrevealed'`,
  reveal_hint: `TEXT NOT NULL DEFAULT ''`,
  reveal_chapter_id: 'INTEGER REFERENCES chapters(id) ON DELETE SET NULL',
  reveal_gate_set: 'INTEGER NOT NULL DEFAULT 0',
});
// Phase 2/4：章节大纲层（outline JSON）与分卷（volume）；Phase 3：节拍情感强度
ensureColumns('chapters', {
  outline: `TEXT NOT NULL DEFAULT ''`,
  volume: `TEXT NOT NULL DEFAULT ''`,
});
ensureColumns('beats', { intensity: 'INTEGER NOT NULL DEFAULT 0' });
ensureColumns('summaries', { source_content: 'TEXT' });
ensureColumns('chunks', { embedding_model: 'TEXT' });
ensureColumns('scenes', { generation_status: `TEXT NOT NULL DEFAULT 'manual'` });
ensureColumns('llm_providers', { config_revision: 'INTEGER NOT NULL DEFAULT 0' });
ensureColumns('provider_consents', { config_revision: 'INTEGER NOT NULL DEFAULT 0' });
ensureColumns('scene_acceptances', {
  accepted_content: `TEXT NOT NULL DEFAULT ''`,
  summary_error: `TEXT NOT NULL DEFAULT ''`,
  ledger_error: `TEXT NOT NULL DEFAULT ''`,
  source_start: 'INTEGER',
  source_end: 'INTEGER',
});
ensureColumns('projects', { work_uuid: 'TEXT', source_uuid: 'TEXT' });
db.exec('SAVEPOINT project_identity_migration');
try {
  const assignIdentity = db.prepare('UPDATE projects SET work_uuid = ? WHERE id = ? AND work_uuid IS NULL');
  for (const project of db.prepare('SELECT id FROM projects WHERE work_uuid IS NULL').all()) {
    assignIdentity.run(randomUUID(), project.id);
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_work_uuid ON projects(work_uuid)');
  db.exec('RELEASE SAVEPOINT project_identity_migration');
} catch (error) {
  db.exec('ROLLBACK TO SAVEPOINT project_identity_migration');
  db.exec('RELEASE SAVEPOINT project_identity_migration');
  throw error;
}

function transaction(fn) {
  db.exec('SAVEPOINT arctura_studio_change');
  try {
    const result = fn();
    db.exec('RELEASE SAVEPOINT arctura_studio_change');
    return result;
  } catch (error) {
    db.exec('ROLLBACK TO SAVEPOINT arctura_studio_change');
    db.exec('RELEASE SAVEPOINT arctura_studio_change');
    throw error;
  }
}

// ---------- 项目 ----------
export function listProjects() {
  return db.prepare(`
    SELECT p.*, (SELECT COUNT(*) FROM chapters c WHERE c.project_id = p.id) AS chapter_count
    FROM projects p ORDER BY p.id
  `).all();
}

export function createProject(name) {
  const r = db.prepare('INSERT INTO projects (name, work_uuid) VALUES (?, ?)').run(name, randomUUID());
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(Number(r.lastInsertRowid));
}

export function deleteProject(id) {
  db.prepare('DELETE FROM projects WHERE id = ?').run(id);
}

// ---------- 章节 ----------
export function listChapters(projectId) {
  return db.prepare(`
    SELECT id, project_id, title, length(content) AS chars, position, outline, volume, updated_at
    FROM chapters WHERE project_id = ? ORDER BY position, id
  `).all(projectId);
}

export function getChapter(id) {
  return db.prepare('SELECT * FROM chapters WHERE id = ?').get(id);
}

export function createChapter(projectId, title, content = '') {
  const row = db.prepare(
    'SELECT COALESCE(MAX(position), -1) + 1 AS p FROM chapters WHERE project_id = ?'
  ).get(projectId);
  const r = db.prepare(
    'INSERT INTO chapters (project_id, title, content, position) VALUES (?, ?, ?, ?)'
  ).run(projectId, title, content, row.p);
  return getChapter(Number(r.lastInsertRowid));
}

function snapshotChapter(chapter, reason) {
  const result = db.prepare(`INSERT INTO chapter_versions (chapter_id, title, content, outline, volume, reason)
    VALUES (?, ?, ?, ?, ?, ?)`).run(chapter.id, chapter.title, chapter.content, chapter.outline, chapter.volume, reason);
  db.prepare(`DELETE FROM chapter_versions WHERE chapter_id = ? AND id NOT IN
    (SELECT id FROM chapter_versions WHERE chapter_id = ? ORDER BY id DESC LIMIT 20)`).run(chapter.id, chapter.id);
  return Number(result.lastInsertRowid);
}

export function listChapterVersions(chapterId) {
  if (!getChapter(chapterId)) throw badRequest('章节不存在');
  return db.prepare('SELECT * FROM chapter_versions WHERE chapter_id = ? ORDER BY id DESC').all(chapterId);
}

export function restoreChapterVersion(chapterId, versionId, expected) {
  return transaction(() => {
    const chapter = getChapter(chapterId);
    if (!chapter) throw badRequest('章节不存在');
    const version = db.prepare('SELECT * FROM chapter_versions WHERE id = ? AND chapter_id = ?').get(versionId, chapterId);
    if (!version) throw badRequest('章节版本不存在');
    if (!expected || ['title', 'content', 'outline', 'volume'].some((key) => typeof expected[key] !== 'string')) {
      throw badRequest('需要确认当前章节完整内容');
    }
    if (['title', 'content', 'outline', 'volume'].some((key) => (chapter[key] ?? '') !== expected[key])) {
      throw Object.assign(new Error('章节已变化，请重新比较后恢复'), { status: 409 });
    }
    snapshotChapter(chapter, 'version_restore');
    db.prepare('UPDATE scene_acceptances SET source_start = NULL, source_end = NULL WHERE chapter_id = ?').run(chapterId);
    db.prepare(`UPDATE chapters SET title = ?, content = ?, outline = ?, volume = ?,
      updated_at = datetime('now','localtime') WHERE id = ?`)
      .run(version.title, version.content, version.outline, version.volume, chapterId);
    return getChapter(chapterId);
  });
}

export function updateChapter(id, { title, content, outline, volume, expectedContent, expectedTitle, expectedVolume } = {}) {
  return transaction(() => {
    const ch = getChapter(id);
    if (!ch) return null;
    if (expectedContent !== undefined && (typeof expectedContent !== 'string' || ch.content !== expectedContent)) {
      throw Object.assign(new Error('章节正文已变化，请重新加载并核对'), { status: 409 });
    }
    if ((expectedTitle !== undefined && (typeof expectedTitle !== 'string' || ch.title !== expectedTitle)) ||
        (expectedVolume !== undefined && (typeof expectedVolume !== 'string' || (ch.volume || '') !== expectedVolume))) {
      throw Object.assign(new Error('章节标题或分卷已变化，请重新加载并核对'), { status: 409 });
    }
    if (content !== undefined && content !== ch.content) {
      snapshotChapter(ch, 'chapter_edit');
      db.prepare('UPDATE scene_acceptances SET source_start = NULL, source_end = NULL WHERE chapter_id = ?').run(id);
    }
    db.prepare(`
      UPDATE chapters SET title = ?, content = ?, outline = ?, volume = ?, updated_at = datetime('now','localtime')
      WHERE id = ?
    `).run(
      title ?? ch.title, content ?? ch.content,
      outline ?? ch.outline ?? '', volume ?? ch.volume ?? '', id
    );
    return getChapter(id);
  });
}

export function deleteChapter(id) {
  db.prepare('DELETE FROM chapters WHERE id = ?').run(id);
}

export function reorderChapters(projectId, ids) {
  const stmt = db.prepare('UPDATE chapters SET position = ? WHERE id = ? AND project_id = ?');
  for (let i = 0; i < ids.length; i++) stmt.run(i, ids[i], projectId);
}

// ---------- 摘要 ----------
export function saveSummary(chapterId, content, hook = '', hookType = '', sourceContent) {
  return transaction(() => {
    const chapter = getChapter(chapterId);
    if (!chapter) throw new Error('章节不存在');
    const source = sourceContent ?? chapter.content;
    if (chapter.content !== source) throw new Error('生成摘要期间章节正文已修改，请重新生成摘要');
    let outline;
    if (hook || hookType) {
      outline = JSON.parse(chapter.outline || '{}');
      if (!outline || typeof outline !== 'object' || Array.isArray(outline)) {
        throw new Error('章节大纲格式异常，无法保存摘要');
      }
    }
    db.prepare(`
      INSERT INTO summaries (chapter_id, content, source_content) VALUES (?, ?, ?)
      ON CONFLICT(chapter_id) DO UPDATE SET content = excluded.content,
        source_content = excluded.source_content, updated_at = datetime('now','localtime')
    `).run(chapterId, content, source);
    if (outline) {
      db.prepare('UPDATE chapters SET outline = ? WHERE id = ?').run(
        JSON.stringify({ ...outline, ending_hook: hook, ending_hook_type: hookType }), chapterId
      );
    }
  });
}

export function getSummary(chapterId) {
  return db.prepare(`
    SELECT s.content FROM summaries s JOIN chapters c ON c.id = s.chapter_id
    WHERE s.chapter_id = ? AND s.source_content IS NOT NULL AND s.source_content = c.content
  `).get(chapterId);
}

export function hasStaleSummary(chapterId) {
  const row = db.prepare(`SELECT s.source_content IS NULL OR s.source_content != c.content AS stale
    FROM summaries s JOIN chapters c ON c.id = s.chapter_id WHERE s.chapter_id = ?`).get(chapterId);
  return !!row?.stale;
}

export function listSummaries(projectId) {
  return db.prepare(`
    SELECT s.chapter_id, c.title, s.content, s.updated_at
    FROM summaries s JOIN chapters c ON c.id = s.chapter_id
    WHERE c.project_id = ? AND s.source_content IS NOT NULL AND s.source_content = c.content
    ORDER BY c.position, c.id
  `).all(projectId);
}

// ---------- 人物/实体档案（故事圣经） ----------
export function upsertEntity(projectId, name, info, extra = {}) {
  const type = extra.type || '角色';
  const role = extra.role ?? '';
  const tags = extra.tags ?? '';
  // AI 提取写 ai_info，人工编辑写 info，互不覆盖
  db.prepare(`
    INSERT INTO entities (project_id, name, info, type, role, tags, ai_info)
    VALUES (?, ?, '', ?, ?, ?, ?)
    ON CONFLICT(project_id, name) DO UPDATE SET
      ai_info = CASE WHEN ? THEN excluded.ai_info ELSE entities.ai_info END
  `).run(
    projectId, name, type, role, tags, info,
    info ? 1 : 0
  );
}

function validateReveal(projectId, state, chapterId, hint) {
  if (!['unrevealed', 'hint', 'revealed'].includes(state)) throw badRequest('无效的揭示状态');
  if (chapterId !== null) chapterInProject(projectId, chapterId);
  if (typeof hint !== 'string') throw badRequest('暗示内容必须是文本');
}

export function createEntity(projectId, { name, info = '', type = '角色', role = '', tags = '', isHidden, is_hidden, reveal_state = 'unrevealed', reveal_hint = '', reveal_chapter_id = null } = {}) {
  const hidden = is_hidden !== undefined ? is_hidden : isHidden;
  validateReveal(projectId, reveal_state, reveal_chapter_id, reveal_hint);
  if (db.prepare('SELECT id FROM entities WHERE project_id = ? AND name = ?').get(projectId, name)) {
    const error = new Error('该作品中已存在同名实体');
    error.status = 409;
    throw error;
  }
  const r = db.prepare(
    `INSERT INTO entities (project_id, name, info, type, role, tags, is_hidden, reveal_state, reveal_hint, reveal_chapter_id, reveal_gate_set)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(projectId, name, info, type, role, tags, hidden ? 1 : 0, reveal_state, reveal_hint, reveal_chapter_id, reveal_chapter_id === null ? 0 : 1);
  return db.prepare('SELECT * FROM entities WHERE id = ?').get(Number(r.lastInsertRowid) || r.lastInsertRowid);
}

export function updateEntity(id, { name, info, ai_info, type, role, tags, is_hidden, reveal_state, reveal_hint, reveal_chapter_id } = {}) {
  const cur = db.prepare('SELECT * FROM entities WHERE id = ?').get(id);
  if (!cur) return null;
  if (name !== undefined && db.prepare('SELECT id FROM entities WHERE project_id = ? AND name = ? AND id != ?').get(cur.project_id, name, id)) {
    const error = new Error('该作品中已存在同名实体');
    error.status = 409;
    throw error;
  }
  const revealChapter = reveal_chapter_id === undefined ? cur.reveal_chapter_id : reveal_chapter_id;
  validateReveal(cur.project_id, reveal_state ?? cur.reveal_state, revealChapter, reveal_hint ?? cur.reveal_hint);
  const gateSet = reveal_chapter_id === undefined ? cur.reveal_gate_set : (revealChapter === null ? 0 : 1);
  db.prepare(`
    UPDATE entities SET name = ?, info = ?, ai_info = ?, type = ?, role = ?, tags = ?, is_hidden = ?,
      reveal_state = ?, reveal_hint = ?, reveal_chapter_id = ?, reveal_gate_set = ?,
      updated_at = datetime('now','localtime')
    WHERE id = ?
  `).run(
    name ?? cur.name, info ?? cur.info, ai_info ?? cur.ai_info,
    type ?? cur.type, role ?? cur.role, tags ?? cur.tags,
    is_hidden !== undefined ? (is_hidden ? 1 : 0) : cur.is_hidden,
    reveal_state ?? cur.reveal_state, reveal_hint ?? cur.reveal_hint, revealChapter, gateSet, id
  );
  return db.prepare('SELECT * FROM entities WHERE id = ?').get(id);
}

export function deleteEntity(id) {
  db.prepare('DELETE FROM entities WHERE id = ?').run(id);
}

export function listEntities(projectId) {
  return db.prepare(
    'SELECT * FROM entities WHERE project_id = ? ORDER BY type, name'
  ).all(projectId);
}

// ---------- 实体关系 ----------
export function addRelation(projectId, fromEntity, toEntity, relType = '', note = '') {
  const belongs = db.prepare('SELECT id FROM entities WHERE id = ? AND project_id = ?');
  if (!belongs.get(fromEntity, projectId) || !belongs.get(toEntity, projectId)) {
    const error = new Error('关系两端的实体必须属于当前作品');
    error.status = 400;
    throw error;
  }
  db.prepare(`
    INSERT OR IGNORE INTO relations (project_id, from_entity, to_entity, rel_type, note)
    VALUES (?, ?, ?, ?, ?)
  `).run(projectId, fromEntity, toEntity, relType, note);
  return listRelations(projectId);
}

export function deleteRelation(id) {
  db.prepare('DELETE FROM relations WHERE id = ?').run(id);
}

export function listRelations(projectId) {
  return db.prepare(`
    SELECT r.*, a.name AS from_name, b.name AS to_name
    FROM relations r
    JOIN entities a ON a.id = r.from_entity
    JOIN entities b ON b.id = r.to_entity
    WHERE r.project_id = ?
    ORDER BY r.id
  `).all(projectId);
}

// ---------- 故事圣经（意图固化） ----------
export function getBible(projectId) {
  db.prepare('INSERT OR IGNORE INTO project_bible (project_id) VALUES (?)').run(projectId);
  return db.prepare('SELECT * FROM project_bible WHERE project_id = ?').get(projectId);
}

export function saveBible(projectId, fields = {}, expected) {
  return transaction(() => {
    const cur = getBible(projectId);
    const keys = ['premise', 'theme', 'style_notes', 'constraints', 'alternatives'];
    if (expected !== undefined) {
      if (!expected || keys.some((key) => typeof expected[key] !== 'string')) throw badRequest('故事圣经保存基线无效');
      if (keys.some((key) => expected[key] !== cur[key])) {
        throw Object.assign(new Error('故事圣经已在别处修改，请复制当前编辑并重新载入后核对'), { status: 409 });
      }
    }
    if (keys.some((key) => fields[key] !== undefined && typeof fields[key] !== 'string')) throw badRequest('故事圣经字段必须是文本');
    db.prepare(`
      UPDATE project_bible SET premise = ?, theme = ?, style_notes = ?, constraints = ?, alternatives = ?,
        updated_at = datetime('now','localtime')
      WHERE project_id = ?
    `).run(
      fields.premise ?? cur.premise, fields.theme ?? cur.theme,
      fields.style_notes ?? cur.style_notes, fields.constraints ?? cur.constraints,
      fields.alternatives ?? cur.alternatives, projectId
    );
    return getBible(projectId);
  });
}

// ---------- 场景节拍 Beats ----------
export function listBeats(projectId) {
  return db.prepare(`
    SELECT b.*, c.title AS chapter_title FROM beats b
    LEFT JOIN chapters c ON c.id = b.chapter_id
    WHERE b.project_id = ? ORDER BY c.position IS NULL, c.position, c.id, b.position, b.id
  `).all(projectId);
}

export function getBeat(id) {
  return db.prepare('SELECT * FROM beats WHERE id = ?').get(id);
}

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

function chapterInProject(projectId, chapterId) {
  if (!Number.isSafeInteger(chapterId) || chapterId <= 0 ||
      !db.prepare('SELECT id FROM chapters WHERE id = ? AND project_id = ?').get(chapterId, projectId)) {
    throw badRequest('章节不存在或不属于当前作品');
  }
}

function nextBeatPosition(projectId, chapterId) {
  return db.prepare(
    'SELECT COALESCE(MAX(position), -1) + 1 AS p FROM beats WHERE project_id = ? AND chapter_id IS ?'
  ).get(projectId, chapterId).p;
}

export function addBeat(projectId, directive, chapterId = null, intensity = 0) {
  if (chapterId !== null) chapterInProject(projectId, chapterId);
  const r = db.prepare(
    'INSERT INTO beats (project_id, chapter_id, position, directive, intensity) VALUES (?, ?, ?, ?, ?)'
  ).run(projectId, chapterId, nextBeatPosition(projectId, chapterId), directive, clampIntensity(intensity));
  return db.prepare('SELECT * FROM beats WHERE id = ?').get(Number(r.lastInsertRowid));
}

function clampIntensity(v) {
  const n = Math.round(Number(v) || 0);
  return n < 0 ? 0 : n > 5 ? 5 : n;
}

export function updateBeat(id, { directive, status, chapter_id, position, intensity } = {}) {
  const cur = db.prepare('SELECT * FROM beats WHERE id = ?').get(id);
  if (!cur) return null;
  if (chapter_id === null && cur.chapter_id !== null) throw badRequest('已归属的节拍必须属于某个章节');
  const targetChapter = chapter_id !== undefined ? chapter_id : cur.chapter_id;
  if (targetChapter !== null) chapterInProject(cur.project_id, targetChapter);
  const changedChapter = targetChapter !== cur.chapter_id;
  if (changedChapter && db.prepare('SELECT id FROM scenes WHERE beat_id = ? LIMIT 1').get(id)) {
    const error = new Error('节拍已关联场景，请先解除场景关联');
    error.status = 409;
    throw error;
  }
  if (status !== undefined && !['pending', 'done'].includes(status)) throw badRequest('无效的节拍状态');
  db.prepare(`
    UPDATE beats SET directive = ?, status = ?, chapter_id = ?, position = ?, intensity = ?,
      updated_at = datetime('now','localtime')
    WHERE id = ?
  `).run(
    directive ?? cur.directive, status ?? cur.status,
    targetChapter,
    changedChapter ? nextBeatPosition(cur.project_id, targetChapter) : (position ?? cur.position),
    intensity !== undefined ? clampIntensity(intensity) : (cur.intensity ?? 0), id
  );
  return db.prepare('SELECT * FROM beats WHERE id = ?').get(id);
}

export function deleteBeat(id) {
  db.prepare('DELETE FROM beats WHERE id = ?').run(id);
}

function validateOrdering(actual, ids, label) {
  if (!Array.isArray(ids) || ids.length !== actual.length ||
      ids.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !actual.includes(id))) {
    throw badRequest(`${label}排序必须包含当前章节的全部记录`);
  }
}

export function reorderBeats(projectId, chapterId, ids) {
  chapterInProject(projectId, chapterId);
  const actual = db.prepare('SELECT id FROM beats WHERE project_id = ? AND chapter_id = ?').all(projectId, chapterId).map((b) => b.id);
  validateOrdering(actual, ids, '节拍');
  transaction(() => {
    const stmt = db.prepare('UPDATE beats SET position = ? WHERE id = ? AND project_id = ? AND chapter_id = ?');
    ids.forEach((id, i) => stmt.run(i, id, projectId, chapterId));
  });
}

// ---------- 独立场景草稿 ----------
export function getScene(id) {
  return db.prepare('SELECT * FROM scenes WHERE id = ?').get(id);
}

export function listScenes(chapterId) {
  return db.prepare('SELECT * FROM scenes WHERE chapter_id = ? ORDER BY position, id').all(chapterId);
}

function validateSceneBeat(chapterId, beatId) {
  if (beatId !== null && (!Number.isSafeInteger(beatId) || beatId <= 0 ||
      !db.prepare('SELECT id FROM beats WHERE id = ? AND chapter_id = ?').get(beatId, chapterId))) {
    throw badRequest('场景关联的节拍必须属于同一章节');
  }
}

export function createScene(chapterId, { title = '', content = '', beat_id = null, generation_status = 'manual' } = {}) {
  if (!getChapter(chapterId)) throw badRequest('章节不存在');
  validateSceneBeat(chapterId, beat_id);
  if (typeof title !== 'string' || typeof content !== 'string') throw badRequest('场景标题和正文必须是文本');
  if (!['manual', 'completed', 'interrupted'].includes(generation_status)) throw badRequest('生成状态无效');
  const { p } = db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS p FROM scenes WHERE chapter_id = ?').get(chapterId);
  const result = db.prepare('INSERT INTO scenes (chapter_id, beat_id, position, title, content, generation_status) VALUES (?, ?, ?, ?, ?, ?)')
    .run(chapterId, beat_id, p, title, content, generation_status);
  return getScene(Number(result.lastInsertRowid));
}

export function updateScene(id, { title, content, beat_id, expected } = {}) {
  const scene = getScene(id);
  if (!scene) return null;
  if (scene.status !== 'draft') throw Object.assign(new Error('场景已处理，不能再编辑'), { status: 409 });
  if (expected !== undefined) {
    if (!expected || typeof expected.title !== 'string' || typeof expected.content !== 'string' ||
        !(expected.beat_id === null || (Number.isSafeInteger(expected.beat_id) && expected.beat_id > 0))) {
      throw badRequest('场景保存基线无效');
    }
    if (scene.title !== expected.title || scene.content !== expected.content || scene.beat_id !== expected.beat_id) {
      throw Object.assign(new Error('场景已在别处修改，请重新核对'), { status: 409 });
    }
  }
  const beat = beat_id !== undefined ? beat_id : scene.beat_id;
  validateSceneBeat(scene.chapter_id, beat);
  if ((title !== undefined && typeof title !== 'string') ||
      (content !== undefined && typeof content !== 'string')) throw badRequest('场景标题和正文必须是文本');
  db.prepare(`UPDATE scenes SET title = ?, content = ?, beat_id = ?, updated_at = datetime('now','localtime') WHERE id = ?`)
    .run(title ?? scene.title, content ?? scene.content, beat, id);
  return getScene(id);
}

export function deleteScene(id) {
  const scene = getScene(id);
  if (scene?.status === 'accepted') throw Object.assign(new Error('已接受的场景是定稿来源，不能删除'), { status: 409 });
  db.prepare('DELETE FROM scenes WHERE id = ?').run(id);
}

export function acceptScene(id, { expectedChapterContent, expectedSceneContent, expectedSceneTitle, expectedBeatId, offset, markBeatDone = false } = {}) {
  return transaction(() => {
    const scene = getScene(id);
    if (!scene) throw badRequest('场景不存在');
    if (scene.status !== 'draft') throw Object.assign(new Error('场景已处理'), { status: 409 });
    const chapter = getChapter(scene.chapter_id);
    if (typeof expectedChapterContent !== 'string' || typeof expectedSceneContent !== 'string') throw badRequest('需要确认章节和场景正文');
    if (chapter.content !== expectedChapterContent || scene.content !== expectedSceneContent ||
        (expectedSceneTitle !== undefined && scene.title !== expectedSceneTitle) ||
        (expectedBeatId !== undefined && scene.beat_id !== expectedBeatId)) {
      throw Object.assign(new Error('章节或场景内容、标题或节拍已变化，请重新检查'), { status: 409 });
    }
    if (!scene.content.trim()) throw badRequest('不能接受空场景');
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > chapter.content.length) throw badRequest('插入位置无效');
    if (offset > 0 && offset < chapter.content.length &&
        /[\uD800-\uDBFF]/.test(chapter.content[offset - 1]) && /[\uDC00-\uDFFF]/.test(chapter.content[offset])) {
      throw badRequest('插入位置不能拆分字符');
    }
    if (typeof markBeatDone !== 'boolean') throw badRequest('节拍选项无效');
    if (markBeatDone && !scene.beat_id) throw badRequest('场景未关联节拍');
    const snapshotId = snapshotChapter(chapter, 'scene_accept');
    const before = chapter.content.slice(0, offset);
    const after = chapter.content.slice(offset);
    const merged = `${before}${before ? '\n\n' : ''}${scene.content}${after ? '\n\n' : ''}${after}`;
    const added = merged.length - chapter.content.length;
    db.prepare(`UPDATE scene_acceptances SET source_start = source_start + ?, source_end = source_end + ?
      WHERE chapter_id = ? AND source_start >= ?`).run(added, added, chapter.id, offset);
    db.prepare(`UPDATE scene_acceptances SET source_start = NULL, source_end = NULL
      WHERE chapter_id = ? AND source_start < ? AND source_end > ?`).run(chapter.id, offset, offset);
    db.prepare("UPDATE chapters SET content = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(merged, chapter.id);
    db.prepare("UPDATE scenes SET status = 'accepted', updated_at = datetime('now','localtime') WHERE id = ?").run(id);
    if (markBeatDone) updateBeat(scene.beat_id, { status: 'done' });
    const beatStatus = markBeatDone ? 'done' : 'not_requested';
    const start = offset + (before ? 2 : 0);
    const acceptance = db.prepare(`INSERT INTO scene_acceptances (scene_id, chapter_id, snapshot_id, beat_id, beat_status, accepted_content, source_start, source_end)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, chapter.id, snapshotId, scene.beat_id, beatStatus, merged, start, start + scene.content.length);
    return {
      scene: getScene(id), chapter: getChapter(chapter.id),
      acceptance: getAcceptance(Number(acceptance.lastInsertRowid)),
    };
  });
}

export function getAcceptance(id) {
  const record = db.prepare('SELECT * FROM scene_acceptances WHERE id = ?').get(id);
  if (!record) return null;
  const { accepted_content, ...visible } = record;
  return { ...visible, source_valid: acceptedSceneSourceValid(record.scene_id) };
}

function acceptedSceneSourceValid(sceneId) {
  if (!sceneId) return false;
  const scene = getScene(sceneId);
  if (!scene || scene.status !== 'accepted') return false;
  const chapter = getChapter(scene.chapter_id);
  const acceptance = db.prepare('SELECT source_start, source_end FROM scene_acceptances WHERE scene_id = ? ORDER BY id DESC LIMIT 1').get(sceneId);
  return !!chapter && acceptance?.source_start != null && acceptance.source_end != null &&
    chapter.content.slice(acceptance.source_start, acceptance.source_end) === scene.content;
}

export function getSceneAcceptance(sceneId) {
  const row = db.prepare('SELECT id FROM scene_acceptances WHERE scene_id = ? ORDER BY id DESC LIMIT 1').get(sceneId);
  return row ? getAcceptance(row.id) : null;
}

export function beginAcceptanceSummary(id) {
  const result = transaction(() => {
    const acceptance = db.prepare('SELECT * FROM scene_acceptances WHERE id = ?').get(id);
    if (!acceptance) throw badRequest('接受记录不存在');
    if (acceptance.summary_status === 'running') throw Object.assign(new Error('摘要更新正在进行'), { status: 409 });
    const chapter = getChapter(acceptance.chapter_id);
    if (!chapter || chapter.content !== acceptance.accepted_content) {
      const message = '章节自接受后已变化，请从当前章节重新生成摘要';
      db.prepare("UPDATE scene_acceptances SET summary_status = 'failed', hook_status = 'failed', summary_error = ? WHERE id = ?").run(message, id);
      return { error: message };
    }
    db.prepare("UPDATE scene_acceptances SET summary_status = 'running', hook_status = 'running', summary_error = '' WHERE id = ?").run(id);
    return getAcceptance(id);
  });
  if (result.error) throw Object.assign(new Error(result.error), { status: 409 });
  return result;
}

export function finishAcceptanceSummary(id, error = '') {
  const status = error ? 'failed' : 'completed';
  db.prepare('UPDATE scene_acceptances SET summary_status = ?, hook_status = ?, summary_error = ? WHERE id = ?')
    .run(status, error ? 'failed' : 'pending', String(error), id);
  return getAcceptance(id);
}

export function recoverAcceptanceSummary(id) {
  const result = db.prepare(`UPDATE scene_acceptances SET summary_status = 'failed', hook_status = 'failed',
    summary_error = '任务被中断，请重新生成' WHERE id = ? AND summary_status = 'running'`).run(id);
  if (!result.changes) throw badRequest('没有需要恢复的摘要任务');
  return getAcceptance(id);
}

export function setAcceptanceLedgerStatus(sceneId, status, error = '') {
  if (!sceneId) return;
  db.prepare('UPDATE scene_acceptances SET ledger_status = ?, ledger_error = ? WHERE scene_id = ?')
    .run(status, String(error), sceneId);
}

export function rejectScene(id, expectedSceneContent) {
  return transaction(() => {
    const scene = getScene(id);
    if (!scene) throw badRequest('场景不存在');
    if (scene.status !== 'draft') throw Object.assign(new Error('场景已处理'), { status: 409 });
    if (typeof expectedSceneContent !== 'string') throw badRequest('需要确认场景正文');
    if (scene.content !== expectedSceneContent) throw Object.assign(new Error('场景正文已变化，请重新检查'), { status: 409 });
    db.prepare("UPDATE scenes SET status = 'rejected', updated_at = datetime('now','localtime') WHERE id = ?").run(id);
    return getScene(id);
  });
}

export function saveContinuityAudit(projectId, sources, report, findings) {
  return transaction(() => {
    if (!Array.isArray(sources) || !sources.length || typeof report !== 'string' || !report.trim() || !Array.isArray(findings)) {
      throw badRequest('审计内容或章节范围无效');
    }
    const ids = new Set();
    for (const source of sources) {
      const chapter = getChapter(source.id);
      if (!chapter || chapter.project_id !== projectId || chapter.content !== source.content || chapter.title !== source.title || ids.has(source.id)) {
        throw Object.assign(new Error('审计期间章节已变化、删除或不属于作品'), { status: 409 });
      }
      ids.add(source.id);
    }
    for (const finding of findings) {
      if (typeof finding.description !== 'string' || !finding.description.trim() ||
          !Array.isArray(finding.chapterIds) || finding.chapterIds.some((id) => !ids.has(id))) {
        throw badRequest('审计发现格式或章节范围无效');
      }
    }
    const result = db.prepare('INSERT INTO continuity_audits (project_id, sources, report) VALUES (?, ?, ?)')
      .run(projectId, JSON.stringify(sources), report);
    const auditId = Number(result.lastInsertRowid);
    const insert = db.prepare('INSERT INTO continuity_findings (audit_id, description, chapter_ids) VALUES (?, ?, ?)');
    for (const finding of findings) insert.run(auditId, finding.description, JSON.stringify(finding.chapterIds));
    return listContinuityAudits(projectId).find((audit) => audit.id === auditId);
  });
}

export function listContinuityAudits(projectId) {
  const chapters = listChapters(projectId);
  return db.prepare('SELECT * FROM continuity_audits WHERE project_id = ? ORDER BY id DESC').all(projectId).map((audit) => {
    const sources = JSON.parse(audit.sources);
    const selected = chapters.filter((chapter) => sources.some((source) => source.id === chapter.id));
    const stale = selected.length !== sources.length || sources.some((source, index) => {
      const chapter = getChapter(source.id);
      return !chapter || chapter.content !== source.content || chapter.title !== source.title || selected[index]?.id !== source.id;
    });
    const findings = db.prepare('SELECT * FROM continuity_findings WHERE audit_id = ? ORDER BY id').all(audit.id).map((finding) => ({
      ...finding, chapterIds: JSON.parse(finding.chapter_ids),
      history: db.prepare('SELECT status, created_at FROM continuity_finding_history WHERE finding_id = ? ORDER BY id').all(finding.id),
    }));
    return {
      id: audit.id, project_id: audit.project_id, report: audit.report, created_at: audit.created_at, stale,
      chapters: sources.map(({ id, title }) => ({ id, title })), findings,
    };
  });
}

export function updateAuditFinding(id, status) {
  if (!['model', 'confirmed', 'resolved', 'false_positive'].includes(status)) throw badRequest('审计状态无效');
  return transaction(() => {
    const finding = db.prepare('SELECT * FROM continuity_findings WHERE id = ?').get(id);
    if (!finding) throw badRequest('审计发现不存在');
    db.prepare("UPDATE continuity_findings SET status = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(status, id);
    db.prepare('INSERT INTO continuity_finding_history (finding_id, status) VALUES (?, ?)').run(id, status);
    return db.prepare('SELECT * FROM continuity_findings WHERE id = ?').get(id);
  });
}

export function getReminderSettings(projectId) {
  if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)) throw badRequest('作品不存在');
  const settings = db.prepare('SELECT threshold, excluded FROM reminder_settings WHERE project_id = ?').get(projectId);
  return settings ? { threshold: settings.threshold, excluded: JSON.parse(settings.excluded) } : { threshold: 5, excluded: [] };
}

export function saveReminderSettings(projectId, { threshold, excluded } = {}) {
  if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)) throw badRequest('作品不存在');
  if (!Number.isSafeInteger(threshold) || threshold < 1 || !Array.isArray(excluded) ||
      excluded.some((name) => typeof name !== 'string' || !name.trim())) throw badRequest('提醒阈值或排除项无效');
  db.prepare(`INSERT INTO reminder_settings (project_id, threshold, excluded) VALUES (?, ?, ?)
    ON CONFLICT(project_id) DO UPDATE SET threshold = excluded.threshold, excluded = excluded.excluded`)
    .run(projectId, threshold, JSON.stringify([...new Set(excluded.map((name) => name.trim()))]));
  return getReminderSettings(projectId);
}

export function reorderScenes(chapterId, ids) {
  if (!getChapter(chapterId)) throw badRequest('章节不存在');
  validateOrdering(listScenes(chapterId).map((scene) => scene.id), ids, '场景');
  transaction(() => {
    const stmt = db.prepare('UPDATE scenes SET position = ? WHERE id = ? AND chapter_id = ?');
    ids.forEach((id, i) => stmt.run(i, id, chapterId));
  });
}

// ---------- 动态状态账本（防回退：身体状态/物品归属/未回收伏笔） ----------
export function listLedger(projectId) {
  return db.prepare(`
    SELECT l.*, h.source_chapter_id, h.source_scene_id, h.source_chapter_title,
      h.source_scene_title, h.confirmed_at,
      CASE WHEN h.source_chapter_id IS NULL THEN 0
        WHEN h.source_scene_set = 1 THEN CASE WHEN s.id IS NOT NULL AND s.content = h.source_content THEN 1 ELSE 0 END
        ELSE CASE WHEN c.id IS NOT NULL AND c.content = h.source_content THEN 1 ELSE 0 END END AS source_valid
    FROM state_ledger l LEFT JOIN ledger_history h ON h.id = (
      SELECT id FROM ledger_history WHERE project_id = l.project_id AND entity_key = l.entity_key
      AND kind = l.kind ORDER BY id DESC LIMIT 1
    )
    LEFT JOIN chapters c ON c.id = h.source_chapter_id
    LEFT JOIN scenes s ON s.id = h.source_scene_id
    WHERE l.project_id = ? ORDER BY l.entity_key, l.kind
  `).all(projectId).map((entry) => ({
    ...entry,
    source_valid: entry.source_valid && entry.source_scene_id ? Number(acceptedSceneSourceValid(entry.source_scene_id)) : entry.source_valid,
  }));
}

function ledgerSource(projectId, sourceChapterId = null, sourceSceneId = null) {
  if (!db.prepare('SELECT id FROM projects WHERE id = ?').get(projectId)) throw badRequest('作品不存在');
  if (sourceChapterId !== null) chapterInProject(projectId, sourceChapterId);
  const scene = sourceSceneId === null ? null : getScene(sourceSceneId);
  if (sourceSceneId !== null && (!scene || !sourceChapterId || scene.chapter_id !== sourceChapterId)) {
    throw badRequest('来源场景必须属于来源章节');
  }
  return { chapter: sourceChapterId === null ? null : getChapter(sourceChapterId), scene };
}

function ledgerRevision(projectId, key, kind) {
  return db.prepare(`SELECT id FROM ledger_history WHERE project_id = ? AND entity_key = ? AND kind = ?
    ORDER BY id DESC LIMIT 1`).get(projectId, key, kind)?.id ?? null;
}

function writeLedgerHistory(projectId, key, kind, value, action, source, candidateId = null) {
  db.prepare(`INSERT INTO ledger_history
    (project_id, entity_key, kind, state_text, action, source_chapter_id, source_scene_id,
     source_chapter_title, source_scene_title, source_scene_set, source_content, candidate_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    projectId, key, kind, value, action, source.chapter?.id ?? null, source.scene?.id ?? null,
    source.chapter?.title ?? '', source.scene?.title ?? '', source.scene ? 1 : 0,
    source.scene?.content ?? source.chapter?.content ?? null, candidateId
  );
}

function preserveLegacyLedger(projectId, key, kind) {
  const previous = db.prepare('SELECT state_text FROM state_ledger WHERE project_id = ? AND entity_key = ? AND kind = ?')
    .get(projectId, key, kind);
  if (previous && ledgerRevision(projectId, key, kind) === null) {
    writeLedgerHistory(projectId, key, kind, previous.state_text, 'legacy', { chapter: null, scene: null });
  }
}

export function upsertLedgerEntry(projectId, { name, kind = '状态', state = '', sourceChapterId = null, sourceSceneId = null }) {
  const key = String(name || '').trim();
  const k = String(kind || '状态').trim() || '状态';
  if (!key) throw badRequest('账本对象不能为空');
  const source = ledgerSource(projectId, sourceChapterId, sourceSceneId);
  if (source.scene && !acceptedSceneSourceValid(source.scene.id)) throw Object.assign(new Error('来源场景未接受或与当前定稿不一致，无法更新账本'), { status: 409 });
  return transaction(() => {
    preserveLegacyLedger(projectId, key, k);
    db.prepare(`
      INSERT INTO state_ledger (project_id, entity_key, kind, state_text)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(project_id, entity_key, kind) DO UPDATE SET
        state_text = excluded.state_text,
        updated_at = datetime('now','localtime')
    `).run(projectId, key, k, String(state ?? ''));
    writeLedgerHistory(projectId, key, k, String(state ?? ''), 'manual', source);
    if (sourceSceneId && !db.prepare(
      "SELECT id FROM ledger_candidates WHERE source_scene_id = ? AND status = 'pending' LIMIT 1"
    ).get(sourceSceneId)) setAcceptanceLedgerStatus(sourceSceneId, 'reviewed');
    return listLedger(projectId).find((row) => row.entity_key === key && row.kind === k);
  });
}

export function deleteLedgerEntry(id) {
  return transaction(() => {
    const entry = db.prepare('SELECT * FROM state_ledger WHERE id = ?').get(id);
    if (!entry) return false;
    preserveLegacyLedger(entry.project_id, entry.entity_key, entry.kind);
    db.prepare('DELETE FROM state_ledger WHERE id = ?').run(id);
    writeLedgerHistory(entry.project_id, entry.entity_key, entry.kind, null, 'deleted', { chapter: null, scene: null });
    return true;
  });
}

export function listLedgerHistory(projectId) {
  return db.prepare(`SELECT h.*, CASE WHEN h.source_chapter_id IS NULL THEN 0
    WHEN h.source_scene_set = 1 THEN CASE WHEN s.id IS NOT NULL AND s.content = h.source_content THEN 1 ELSE 0 END
    ELSE CASE WHEN c.id IS NOT NULL AND c.content = h.source_content THEN 1 ELSE 0 END END AS source_valid
    FROM ledger_history h LEFT JOIN chapters c ON c.id = h.source_chapter_id
    LEFT JOIN scenes s ON s.id = h.source_scene_id
    WHERE h.project_id = ? ORDER BY h.id DESC`).all(projectId).map((entry) => ({
      ...entry,
      source_valid: entry.source_valid && entry.source_scene_id ? Number(acceptedSceneSourceValid(entry.source_scene_id)) : entry.source_valid,
    }));
}

export function listLedgerCandidates(projectId) {
  return db.prepare('SELECT * FROM ledger_candidates WHERE project_id = ? ORDER BY id DESC').all(projectId);
}

export function createLedgerCandidates(projectId, changes, { sourceChapterId = null, sourceSceneId = null } = {}) {
  const source = ledgerSource(projectId, sourceChapterId, sourceSceneId);
  if (!source.chapter) throw badRequest('账本候选必须指定来源章节');
  if (!Array.isArray(changes) || changes.length > 50) throw badRequest('候选必须是最多 50 项的数组');
  const seen = new Set();
  return transaction(() => {
    const candidates = changes.map((item) => {
    if (!item || typeof item.name !== 'string' || typeof item.kind !== 'string' ||
        typeof item.state !== 'string' || !item.name.trim() || !item.kind.trim() || !item.state.trim()) {
      throw badRequest('每项候选需要非空的 name、kind 和 state 文本');
    }
    const key = item.name.trim();
    const kind = item.kind.trim();
    const unique = JSON.stringify([key, kind]);
    if (seen.has(unique)) throw badRequest('同一次候选中对象和类别不能重复');
    seen.add(unique);
    const current = db.prepare('SELECT state_text FROM state_ledger WHERE project_id = ? AND entity_key = ? AND kind = ?').get(projectId, key, kind);
    const result = db.prepare(`INSERT INTO ledger_candidates
      (project_id, entity_key, kind, state_text, base_state, base_history_id, source_chapter_id, source_scene_id,
       source_chapter_title, source_scene_title, source_scene_set, source_content)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      projectId, key, kind, item.state.trim(), current?.state_text ?? null, ledgerRevision(projectId, key, kind),
      source.chapter.id, source.scene?.id ?? null, source.chapter.title, source.scene?.title ?? '',
      source.scene ? 1 : 0, source.scene?.content ?? source.chapter.content
    );
    return db.prepare('SELECT * FROM ledger_candidates WHERE id = ?').get(Number(result.lastInsertRowid));
    });
    const pending = sourceSceneId && db.prepare(
      "SELECT id FROM ledger_candidates WHERE source_scene_id = ? AND status = 'pending' LIMIT 1"
    ).get(sourceSceneId);
    setAcceptanceLedgerStatus(sourceSceneId, pending ? 'awaiting_review' : 'no_changes');
    return candidates;
  });
}

export function reviewLedgerCandidate(id, decision) {
  if (!['accept', 'reject'].includes(decision)) throw badRequest('审核操作必须为 accept 或 reject');
  return transaction(() => {
    const candidate = db.prepare('SELECT * FROM ledger_candidates WHERE id = ?').get(id);
    if (!candidate) throw badRequest('账本候选不存在');
    if (candidate.status !== 'pending') {
      const error = new Error('候选已处理'); error.status = 409; throw error;
    }
    if (decision === 'accept') {
      if (!candidate.source_chapter_id || (candidate.source_scene_set && !candidate.source_scene_id)) {
        const error = new Error('候选来源已删除，无法确认'); error.status = 409; throw error;
      }
      const source = ledgerSource(candidate.project_id, candidate.source_chapter_id, candidate.source_scene_id);
      if ((source.scene?.content ?? source.chapter.content) !== candidate.source_content) {
        const error = new Error('候选来源正文已变化，请重新生成候选'); error.status = 409; throw error;
      }
      if (source.scene && !acceptedSceneSourceValid(source.scene.id)) {
        throw Object.assign(new Error('请先接受来源场景并确认其与定稿一致，再确认账本候选'), { status: 409 });
      }
      const current = db.prepare('SELECT state_text FROM state_ledger WHERE project_id = ? AND entity_key = ? AND kind = ?')
        .get(candidate.project_id, candidate.entity_key, candidate.kind);
      if ((current?.state_text ?? null) !== candidate.base_state ||
          ledgerRevision(candidate.project_id, candidate.entity_key, candidate.kind) !== candidate.base_history_id) {
        const error = new Error('账本已变化，请重新生成候选或手动纠正'); error.status = 409; throw error;
      }
      preserveLegacyLedger(candidate.project_id, candidate.entity_key, candidate.kind);
      db.prepare(`INSERT INTO state_ledger (project_id, entity_key, kind, state_text) VALUES (?, ?, ?, ?)
        ON CONFLICT(project_id, entity_key, kind) DO UPDATE SET
        state_text = excluded.state_text, updated_at = datetime('now','localtime')`)
        .run(candidate.project_id, candidate.entity_key, candidate.kind, candidate.state_text);
      writeLedgerHistory(candidate.project_id, candidate.entity_key, candidate.kind, candidate.state_text, 'accepted', source, id);
    }
    db.prepare(`UPDATE ledger_candidates SET status = ?, reviewed_at = datetime('now','localtime') WHERE id = ?`)
      .run(decision === 'accept' ? 'accepted' : 'rejected', id);
    if (candidate.source_scene_id && !db.prepare(
      "SELECT id FROM ledger_candidates WHERE source_scene_id = ? AND status = 'pending' LIMIT 1"
    ).get(candidate.source_scene_id)) setAcceptanceLedgerStatus(candidate.source_scene_id, 'reviewed');
    return db.prepare('SELECT * FROM ledger_candidates WHERE id = ?').get(id);
  });
}

// ---------- 远程 LLM Provider（OpenAI 兼容 API） ----------
export function listProviders() {
  return db.prepare('SELECT * FROM llm_providers ORDER BY id').all();
}

export function getProvider(id) {
  return db.prepare('SELECT * FROM llm_providers WHERE id = ?').get(Number(id));
}

export function createProvider({ name, base_url, api_key, embed_model, rerank_model } = {}) {
  const n = String(name || '').trim();
  const u = String(base_url || '').trim();
  if (!n || !u) throw new Error('Provider 名称与 Base URL 不能为空');
  const r = db.prepare(
    'INSERT INTO llm_providers (name, base_url, api_key, embed_model, rerank_model) VALUES (?, ?, ?, ?, ?)'
  ).run(n, u, String(api_key || ''), String(embed_model || ''), String(rerank_model || ''));
  return getProvider(Number(r.lastInsertRowid));
}

export function updateProvider(id, { name, base_url, api_key, embed_model, rerank_model } = {}) {
  return transaction(() => {
    const cur = getProvider(id);
    if (!cur) return null;
    const changed = (base_url !== undefined && base_url !== cur.base_url) || (api_key !== undefined && api_key !== cur.api_key);
    db.prepare(`
      UPDATE llm_providers SET name = ?, base_url = ?, api_key = ?, embed_model = ?, rerank_model = ?,
        config_revision = config_revision + ? WHERE id = ?
    `).run(
      name ?? cur.name, base_url ?? cur.base_url, api_key ?? cur.api_key,
      embed_model ?? cur.embed_model, rerank_model ?? cur.rerank_model, changed ? 1 : 0, Number(id)
    );
    if (changed) db.prepare('DELETE FROM provider_consents WHERE provider_id = ?').run(Number(id));
    return getProvider(id);
  });
}

export function deleteProvider(id) {
  db.prepare('DELETE FROM llm_providers WHERE id = ?').run(Number(id));
}

export function hasProviderConsent(provider) {
  return !!provider && !!db.prepare('SELECT 1 FROM provider_consents WHERE provider_id = ? AND base_url = ? AND config_revision = ?')
    .get(provider.id, provider.base_url, provider.config_revision);
}

export function consentProvider(id, expectedBaseUrl, expectedRevision) {
  return transaction(() => {
    const provider = getProvider(id);
    if (!provider) throw badRequest('Provider 不存在');
    if (typeof expectedBaseUrl !== 'string' || expectedBaseUrl !== provider.base_url ||
        !Number.isSafeInteger(expectedRevision) || expectedRevision !== provider.config_revision) {
      throw Object.assign(new Error('Provider 地址或配置已变化，请重新确认'), { status: 409 });
    }
    db.prepare(`INSERT INTO provider_consents (provider_id, base_url, config_revision) VALUES (?, ?, ?)
      ON CONFLICT(provider_id) DO UPDATE SET base_url = excluded.base_url, config_revision = excluded.config_revision,
        consented_at = datetime('now','localtime')`).run(provider.id, provider.base_url, provider.config_revision);
  });
}

// ---------- 键值设置 ----------
export function getSetting(key, def = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : def;
}

export function setSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

// ---------- 写作戒律模板库（Phase 3：存 settings 表，key=precept_templates） ----------
const PRECEPT_KEY = 'precept_templates';

export function listPrecepts() {
  try {
    const list = JSON.parse(getSetting(PRECEPT_KEY, '[]'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function savePrecept(name, { constraints = '', style = '' } = {}) {
  const key = String(name || '').trim();
  if (!key) return null;
  const list = listPrecepts().filter((p) => p.name !== key);
  list.push({
    name: key,
    constraints: String(constraints || ''),
    style: String(style || ''),
    updated_at: new Date().toISOString(),
  });
  setSetting(PRECEPT_KEY, JSON.stringify(list));
  return list;
}

export function deletePrecept(name) {
  const key = String(name || '').trim();
  const list = listPrecepts().filter((p) => p.name !== key);
  setSetting(PRECEPT_KEY, JSON.stringify(list));
  return list;
}

// ---------- 向量块（RAG） ----------
export function replaceChunks(chapterId, items, model = null, sourceContent) {
  return transaction(() => {
    const chapter = getChapter(chapterId);
    if (!chapter) throw new Error('章节不存在');
    if (sourceContent !== undefined && chapter.content !== sourceContent) {
      throw new Error('索引生成期间章节正文已修改，请重新索引');
    }
    db.prepare('DELETE FROM chunks WHERE chapter_id = ?').run(chapterId);
    const stmt = db.prepare(
      'INSERT INTO chunks (chapter_id, position, content, embedding, embedding_model) VALUES (?, ?, ?, ?, ?)'
    );
    items.forEach((it, i) => stmt.run(chapterId, i, it.content, it.embedding ?? null, model));
    db.prepare(`INSERT INTO chapter_index_sources (chapter_id, source_content) VALUES (?, ?)
      ON CONFLICT(chapter_id) DO UPDATE SET source_content = excluded.source_content`)
      .run(chapterId, sourceContent ?? chapter.content);
    return items.length;
  });
}

export function projectChunks(projectId) {
  return db.prepare(`
    SELECT ch.id AS chunk_id, c.id AS chapter_id, c.title AS chapter_title, ch.position, ch.content, ch.embedding, ch.embedding_model,
      CASE WHEN s.source_content = c.content THEN 1 ELSE 0 END AS source_valid
    FROM chunks ch JOIN chapters c ON c.id = ch.chapter_id
    LEFT JOIN chapter_index_sources s ON s.chapter_id = c.id
    WHERE c.project_id = ? ORDER BY c.position, c.id, ch.position
  `).all(projectId);
}

export function projectIndexIsStale(projectId) {
  return !!db.prepare(`SELECT 1 FROM chapter_index_sources s JOIN chapters c ON c.id = s.chapter_id
    WHERE c.project_id = ? AND s.source_content != c.content LIMIT 1`).get(projectId);
}