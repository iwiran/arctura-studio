import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { db } from './db.js';

const FORMAT = 'arctura-studio-work-package';
const LEGACY_FORMAT = 'novel-studio-work-package';
export const MAX_PACKAGE_BYTES = 25 * 1024 * 1024;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// These fields are deliberately fixed: workspace settings, providers and vectors are not exported.
const definitions = {
  projects: ['id name created_at work_uuid source_uuid', 'id = ?'],
  chapters: ['id project_id title content position updated_at outline volume', 'project_id = ?'],
  project_bible: ['project_id premise theme style_notes constraints alternatives updated_at', 'project_id = ?'],
  entities: ['id project_id name info updated_at type role tags is_hidden ai_info reveal_state reveal_hint reveal_chapter_id reveal_gate_set', 'project_id = ?'],
  beats: ['id project_id chapter_id position directive status updated_at intensity', 'project_id = ?'],
  scenes: ['id chapter_id beat_id position title content status created_at updated_at generation_status', 'chapter_id IN (SELECT id FROM chapters WHERE project_id = ?)'],
  chapter_versions: ['id chapter_id title content outline volume reason created_at', 'chapter_id IN (SELECT id FROM chapters WHERE project_id = ?)'],
  scene_acceptances: ['id scene_id chapter_id snapshot_id beat_id beat_status summary_status hook_status ledger_status accepted_content source_start source_end summary_error ledger_error created_at', 'chapter_id IN (SELECT id FROM chapters WHERE project_id = ?)'],
  summaries: ['chapter_id content updated_at source_content', 'chapter_id IN (SELECT id FROM chapters WHERE project_id = ?)'],
  relations: ['id project_id from_entity to_entity rel_type note', 'project_id = ?'],
  state_ledger: ['id project_id entity_key kind state_text updated_at', 'project_id = ?'],
  ledger_candidates: ['id project_id entity_key kind state_text base_state base_history_id source_chapter_id source_scene_id source_chapter_title source_scene_title source_scene_set source_content status created_at reviewed_at', 'project_id = ?'],
  ledger_history: ['id project_id entity_key kind state_text action source_chapter_id source_scene_id source_chapter_title source_scene_title source_scene_set source_content candidate_id confirmed_at', 'project_id = ?'],
  continuity_audits: ['id project_id sources report created_at', 'project_id = ?'],
  continuity_findings: ['id audit_id description chapter_ids status updated_at', 'audit_id IN (SELECT id FROM continuity_audits WHERE project_id = ?)'],
  continuity_finding_history: ['id finding_id status created_at', 'finding_id IN (SELECT f.id FROM continuity_findings f JOIN continuity_audits a ON a.id = f.audit_id WHERE a.project_id = ?)'],
  reminder_settings: ['project_id threshold excluded', 'project_id = ?'],
};

const refs = {
  chapters: { project_id: 'projects' },
  project_bible: { project_id: 'projects' },
  entities: { project_id: 'projects', reveal_chapter_id: 'chapters' },
  beats: { project_id: 'projects', chapter_id: 'chapters' },
  scenes: { chapter_id: 'chapters', beat_id: 'beats' },
  chapter_versions: { chapter_id: 'chapters' },
  scene_acceptances: { scene_id: 'scenes', chapter_id: 'chapters', snapshot_id: 'chapter_versions', beat_id: 'beats' },
  summaries: { chapter_id: 'chapters' },
  relations: { project_id: 'projects', from_entity: 'entities', to_entity: 'entities' },
  state_ledger: { project_id: 'projects' },
  ledger_candidates: { project_id: 'projects', source_chapter_id: 'chapters', source_scene_id: 'scenes' },
  ledger_history: { project_id: 'projects', source_chapter_id: 'chapters', source_scene_id: 'scenes', candidate_id: 'ledger_candidates' },
  continuity_audits: { project_id: 'projects' },
  continuity_findings: { audit_id: 'continuity_audits' },
  continuity_finding_history: { finding_id: 'continuity_findings' },
  reminder_settings: { project_id: 'projects' },
};

function badPackage(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function columns(table) {
  return definitions[table][0].split(' ');
}

function checkSize(value) {
  const json = JSON.stringify(value);
  if (typeof json !== 'string') throw badPackage('缺少作品包');
  if (Buffer.byteLength(json, 'utf8') > MAX_PACKAGE_BYTES) {
    throw badPackage('作品包超过 25 MiB，请分批备份或使用整库快照');
  }
}

function atomic(fn) {
  db.exec('SAVEPOINT work_package');
  try {
    const result = fn();
    db.exec('RELEASE SAVEPOINT work_package');
    return result;
  } catch (error) {
    db.exec('ROLLBACK TO SAVEPOINT work_package');
    db.exec('RELEASE SAVEPOINT work_package');
    throw error;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkKeys(object, expected, label) {
  if (!isObject(object) || Object.keys(object).length !== expected.length ||
      expected.some((key) => !Object.hasOwn(object, key))) {
    throw badPackage(`${label}的字段不符合作品包格式`);
  }
}

function validatePackage(bundle) {
  checkSize(bundle);
  checkKeys(bundle, ['format', 'version', 'exportedAt', 'works'], '作品包');
  if (![FORMAT, LEGACY_FORMAT].includes(bundle.format) || bundle.version !== 1 || typeof bundle.exportedAt !== 'string' ||
      !Array.isArray(bundle.works) || !bundle.works.length || bundle.works.length > 500) {
    throw badPackage('作品包格式、版本或作品数量无效');
  }
  const projectIds = new Set();
  const identities = new Set();
  const seenIds = Object.fromEntries(Object.keys(definitions).map((table) => [table, new Set()]));
  const schemas = {};
  for (const table of Object.keys(definitions)) {
    const schema = db.prepare(`PRAGMA table_info(${table})`).all();
    const expected = columns(table);
    if (schema.length !== expected.length || schema.some((entry) => !expected.includes(entry.name))) {
      throw new Error(`本地数据库表 ${table} 与作品包版本不兼容，请更新作品包实现`);
    }
    schemas[table] = schema;
  }
  for (const work of bundle.works) {
    checkKeys(work, ['tables'], '作品');
    checkKeys(work.tables, Object.keys(definitions), '作品数据');
    for (const table of Object.keys(definitions)) {
      const rows = work.tables[table];
      if (!Array.isArray(rows) || (table === 'projects' && rows.length !== 1)) {
        throw badPackage(`${table} 数据无效`);
      }
      const schema = schemas[table];
      const fields = columns(table);
      for (const row of rows) {
        checkKeys(row, fields, table);
        for (const field of fields) {
          const spec = schema.find((entry) => entry.name === field);
          if (!spec) throw new Error(`本地数据库缺少 ${table}.${field}`);
          const value = row[field];
          if (value === null) {
            if (spec.notnull || spec.pk) throw badPackage(`${table}.${field} 不能为空`);
          } else if (spec.type === 'INTEGER' ? !Number.isSafeInteger(value) : typeof value !== 'string') {
            throw badPackage(`${table}.${field} 类型无效`);
          }
        }
        const key = table === 'summaries' ? 'chapter_id' :
          table === 'project_bible' || table === 'reminder_settings' ? 'project_id' : 'id';
        if (row[key] <= 0 || seenIds[table].has(row[key])) throw badPackage(`${table} 存在无效或重复标识`);
        seenIds[table].add(row[key]);
      }
    }
    const project = work.tables.projects[0];
    if (!project.name.trim() || !uuidPattern.test(project.work_uuid) ||
        (project.source_uuid !== null && !uuidPattern.test(project.source_uuid)) ||
        projectIds.has(project.id) || identities.has(project.work_uuid)) {
      throw badPackage('作品名称或身份标识无效或重复');
    }
    projectIds.add(project.id);
    identities.add(project.work_uuid);
  }
}

function insertRow(target, table, row) {
  const fields = columns(table).filter((field) => field !== 'id');
  const sql = `INSERT INTO ${table} (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`;
  return Number(target.prepare(sql).run(...fields.map((field) => row[field])).lastInsertRowid);
}

function parseArray(value, label) {
  let result;
  try { result = JSON.parse(value); } catch { throw badPackage(`${label} 不是有效 JSON`); }
  if (!Array.isArray(result)) throw badPackage(`${label} 不是数组`);
  return result;
}

function importWork(work, target) {
  const maps = Object.fromEntries(Object.keys(definitions).map((table) => [table, new Map()]));
  const orphans = { chapters: new Map(), ledger_history: new Map() };
  let nextOrphan = -1;
  function reference(table, id, allowMissing = false) {
    if (id === null) return null;
    if (!Number.isSafeInteger(id) || id === 0) throw badPackage(`${table} 引用无效`);
    if (maps[table].has(id)) return maps[table].get(id);
    if (!allowMissing) throw badPackage(`${table} 引用不存在或不属于该作品`);
    if (!orphans[table].has(id)) {
      while (target.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(nextOrphan)) nextOrphan--;
      orphans[table].set(id, nextOrphan--);
    }
    return orphans[table].get(id);
  }

  const source = work.tables.projects[0];
  const identityConflict = !!target.prepare('SELECT 1 FROM projects WHERE work_uuid = ?').get(source.work_uuid);
  const nameExists = target.prepare('SELECT 1 FROM projects WHERE name = ?');
  let name = source.name;
  if (nameExists.get(name)) {
    let suffix = 1;
    do { name = `${source.name}（导入副本${suffix === 1 ? '' : ` ${suffix}`}）`; suffix++; } while (nameExists.get(name));
  }
  const project = {
    ...source, name,
    work_uuid: identityConflict ? randomUUID() : source.work_uuid,
    source_uuid: identityConflict ? source.work_uuid : source.source_uuid,
  };
  const projectId = insertRow(target, 'projects', project);
  maps.projects.set(source.id, projectId);

  for (const table of Object.keys(definitions).filter((name) => name !== 'projects')) {
    const key = table === 'summaries' ? 'chapter_id' :
      table === 'project_bible' || table === 'reminder_settings' ? 'project_id' : 'id';
    const rows = [...work.tables[table]].sort((left, right) => left[key] - right[key]);
    for (const original of rows) {
      const row = { ...original };
      for (const [field, target] of Object.entries(refs[table] || {})) {
        row[field] = reference(target, row[field]);
      }
      if (table === 'ledger_candidates') row.base_history_id = null;
      if (table === 'continuity_audits') {
        const sources = parseArray(row.sources, '审计来源');
        const sourceIds = new Set();
        if (!sources.length) throw badPackage('审计章节来源为空');
        row.sources = JSON.stringify(sources.map((item) => {
          if (!isObject(item) || typeof item.title !== 'string' || typeof item.content !== 'string' ||
              !Number.isSafeInteger(item.id) || item.id === 0 || sourceIds.has(item.id)) {
            throw badPackage('审计章节来源无效');
          }
          sourceIds.add(item.id);
          const mapped = { ...item, id: reference('chapters', item.id, true) };
          if (Object.hasOwn(mapped, 'project_id')) mapped.project_id = reference('projects', mapped.project_id);
          return mapped;
        }));
      }
      if (table === 'continuity_findings') {
        row.chapter_ids = JSON.stringify(parseArray(row.chapter_ids, '审计发现章节').map((id) => {
          if (!Number.isSafeInteger(id) || id === 0) throw badPackage('审计发现章节引用无效');
          return reference('chapters', id, true);
        }));
      }
      const newId = insertRow(target, table, row);
      if (Object.hasOwn(original, 'id')) maps[table].set(original.id, newId);
    }
  }
  const updateBase = target.prepare('UPDATE ledger_candidates SET base_history_id = ? WHERE id = ?');
  for (const candidate of work.tables.ledger_candidates) {
    updateBase.run(reference('ledger_history', candidate.base_history_id, true), reference('ledger_candidates', candidate.id));
  }
  return { id: projectId, name, identityConflict };
}

function importWorks(bundle, indexes, target) {
  try {
    return indexes.map((index) => importWork(bundle.works[index], target));
  } catch (error) {
    if (typeof error.message === 'string' && /(?:constraint failed|datatype mismatch)/i.test(error.message)) {
      throw badPackage(`作品包数据不符合数据库约束：${error.message}`);
    }
    throw error;
  }
}

function validateReferences(bundle) {
  const scratch = new DatabaseSync(':memory:');
  try {
    scratch.exec('PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY');
    const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?");
    for (const table of Object.keys(definitions)) {
      const entry = schema.get(table);
      if (!entry?.sql) throw new Error(`本地数据库缺少 ${table} 表`);
      scratch.exec(entry.sql);
    }
    scratch.exec('CREATE UNIQUE INDEX idx_projects_work_uuid ON projects(work_uuid)');
    importWorks(bundle, bundle.works.map((_, index) => index), scratch);
  } finally { scratch.close(); }
}

export function exportWorkPackage(projectIds) {
  if (!Array.isArray(projectIds) || !projectIds.length || projectIds.length > 500 ||
      projectIds.some((id) => !Number.isSafeInteger(id) || id <= 0) || new Set(projectIds).size !== projectIds.length) {
    throw badPackage('请选择一部或多部有效作品');
  }
  return atomic(() => {
    const works = projectIds.map((id) => {
      const tables = {};
      for (const [table, [, scope]] of Object.entries(definitions)) {
        const fields = columns(table);
        const sort = fields.includes('id') ? 'id' : fields[0];
        tables[table] = db.prepare(`SELECT ${fields.join(', ')} FROM ${table} WHERE ${scope} ORDER BY ${sort}`).all(id);
      }
      if (!tables.projects.length) throw badPackage('所选作品不存在，请刷新后重试');
      return { tables };
    });
    const bundle = { format: FORMAT, version: 1, exportedAt: new Date().toISOString(), works };
    validatePackage(bundle);
    validateReferences(bundle);
    return bundle;
  });
}

export function previewWorkPackage(bundle) {
  validatePackage(bundle);
  const works = bundle.works.map((work, index) => {
    const project = work.tables.projects[0];
    return {
      index, name: project.name, chapters: work.tables.chapters.length,
      identityConflict: !!db.prepare('SELECT 1 FROM projects WHERE work_uuid = ?').get(project.work_uuid),
      nameConflict: !!db.prepare('SELECT 1 FROM projects WHERE name = ?').get(project.name),
    };
  });
  validateReferences(bundle);
  return { exportedAt: bundle.exportedAt, works };
}

export function importWorkPackage(bundle, indexes) {
  validatePackage(bundle);
  if (!Array.isArray(indexes) || !indexes.length || new Set(indexes).size !== indexes.length ||
      indexes.some((index) => !Number.isSafeInteger(index) || index < 0 || index >= bundle.works.length)) {
    throw badPackage('请选择需要导入的作品');
  }
  validateReferences(bundle);
  return atomic(() => importWorks(bundle, indexes, db));
}
