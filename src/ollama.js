// src/ollama.js — Ollama HTTP API 客户端（聊天流式、非流式、向量嵌入）
import { requestSignal } from './request-timeout.js';
const BASE = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';

async function ensureOk(res, label) {
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Ollama ${label} 返回 ${res.status}: ${text.slice(0, 200)}`);
  }
}

/** 列出本地模型 */
export async function listModels() {
  const res = await fetch(`${BASE}/api/tags`, { signal: requestSignal('models') });
  await ensureOk(res, '/api/tags');
  const data = await res.json();
  return (data.models || []).map((m) => ({
    name: m.name,
    size: m.size,
    parameterSize: m.details?.parameter_size ?? '',
  }));
}

/**
 * 流式聊天：逐块 yield { content, done, error }
 */
export async function* chatStream(model, messages, options = {}, signal) {
  const res = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, stream: true, options }),
    signal: requestSignal('chat', signal),
  });
  if (!res.ok || !res.body) throw new Error(`Ollama /api/chat 返回 ${res.status}`);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const obj = JSON.parse(line);
      yield obj; // { message: { content }, done, error? }
      if (obj.done || obj.error) return;
    }
  }
  throw new Error('Ollama 模型响应未正常完成');
}

/** 非流式聊天（用于书稿分析等后台任务） */
export async function chatOnce(model, messages, options = {}) {
  let out = '';
  for await (const obj of chatStream(model, messages, options)) {
    if (obj.error) throw new Error(String(obj.error));
    out += obj.message?.content ?? '';
    if (obj.done || obj.error) break;
  }
  return out.trim();
}

/** 批量生成向量：返回 number[][]，与 input 顺序一致 */
export async function embed(model, input) {
  const res = await fetch(`${BASE}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input }),
    signal: requestSignal('embed'),
  });
  await ensureOk(res, '/api/embed');
  const data = await res.json();
  if (!Array.isArray(data.embeddings)) throw new Error('Ollama /api/embed 返回格式异常');
  return data.embeddings;
}