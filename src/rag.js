// src/rag.js — 书稿切块、向量索引与语义检索
import { embed } from './llm.js';
import { getChapter, replaceChunks, projectChunks, projectIndexIsStale } from './db.js';

/**
 * 按段落切块：优先按空行分段聚合，超长段落硬切（带重叠）。
 */
export function chunkText(text, maxLen = 500, overlap = 60) {
  const paras = String(text || '')
    .split(/\n[ \t]*\n/)
    .map((p) => p.trim())
    .filter(Boolean);

  const chunks = [];
  let cur = '';
  const flush = () => {
    if (cur.trim()) chunks.push(cur.trim());
    cur = '';
  };

  for (const p of paras) {
    if (p.length > maxLen) {
      flush();
      for (let i = 0; i < p.length; i += Math.max(1, maxLen - overlap)) {
        const part = p.slice(i, i + maxLen);
        if (part.trim()) chunks.push(part.trim());
        if (i + maxLen >= p.length) break;
      }
      continue;
    }
    if (cur && (cur.length + p.length + 2) > maxLen) flush();
    cur = cur ? `${cur}\n\n${p}` : p;
  }
  flush();
  return chunks;
}

export function cosine(a, b) {
  if (a.length !== b.length) throw new Error('向量维度不一致，请重建索引');
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = a.length;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** 对某一章重新切块并生成向量索引 */
export async function indexChapter(chapterId, embedModel, batchSize = 8) {
  const ch = getChapter(chapterId);
  if (!ch) throw new Error('章节不存在');
  const parts = chunkText(ch.content);
  if (!parts.length) {
    replaceChunks(chapterId, [], embedModel, ch.content);
    return 0;
  }
  const vectors = [];
  for (let i = 0; i < parts.length; i += batchSize) {
    const batch = parts.slice(i, i + batchSize);
    const vecs = await embed(embedModel, batch);
    if (!Array.isArray(vecs) || vecs.length !== batch.length || vecs.some((v) =>
      !Array.isArray(v) || !v.length || v.some((n) => typeof n !== 'number' || !Number.isFinite(n)) ||
      (vectors.length && v.length !== vectors[0].length) || v.length !== vecs[0].length
    )) throw new Error('向量服务返回的数量或维度异常，旧索引未更改');
    vectors.push(...vecs);
  }
  replaceChunks(
    chapterId,
    parts.map((content, i) => ({ content, embedding: JSON.stringify(vectors[i]) })),
    embedModel, ch.content
  );
  return parts.length;
}

/** 项目级语义检索：余弦相似度排序，返回 topK */
export async function searchProject(projectId, query, embedModel, topK = 6) {
  const rows = projectChunks(projectId);
  if (projectIndexIsStale(projectId) || rows.some((r) => !r.source_valid)) {
    throw new Error('章节正文已变化或索引来源未知，请重建索引后检索');
  }
  if (!rows.length) return [];
  if (rows.some((r) => !r.embedding || !r.embedding_model || r.embedding_model !== embedModel)) {
    throw new Error('索引向量模型未知或与当前模型不一致，请为全部章节重建索引');
  }
  const vectors = await embed(embedModel, [query]);
  const qv = vectors?.[0];
  if (!Array.isArray(vectors) || vectors.length !== 1 || !Array.isArray(qv) || !qv.length ||
    qv.some((n) => typeof n !== 'number' || !Number.isFinite(n))) {
    throw new Error('向量服务返回的查询向量异常');
  }
  const current = projectChunks(projectId);
  if (projectIndexIsStale(projectId) || current.length !== rows.length ||
      current.some((row, index) => !row.source_valid || row.chunk_id !== rows[index].chunk_id)) {
    throw new Error('检索期间正文或索引已变化，请重试');
  }
  return rows
    .map((r) => ({
      chapter_id: r.chapter_id,
      chapter_title: r.chapter_title,
      content: r.content,
      score: cosine(qv, JSON.parse(r.embedding)),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}