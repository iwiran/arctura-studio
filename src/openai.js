// src/openai.js — OpenAI 兼容 API 客户端（聊天流式、非流式、向量嵌入）
// 所有方法第一个参数为 provider 行：{ id, base_url, api_key }
// 输出形状与 src/ollama.js 完全一致，下游（server.js / write.js / analyze.js / rag.js）零改动
import { requestSignal } from './request-timeout.js';

function headers(provider) {
  const h = { 'Content-Type': 'application/json' };
  if (provider?.api_key) h.Authorization = `Bearer ${provider.api_key}`;
  return h;
}

function baseOf(provider) {
  return String(provider?.base_url || '').replace(/\/+$/, '');
}

async function ensureOk(res, label) {
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`OpenAI 兼容 ${label} 返回 ${res.status}: ${text.slice(0, 200)}`);
  }
}

/** 列出远程模型：GET {baseUrl}/models（OpenAI 形状 { data: [{ id }] }） */
export async function listModels(provider) {
  const res = await fetch(`${baseOf(provider)}/models`, { headers: headers(provider), signal: requestSignal('models') });
  await ensureOk(res, '/models');
  const data = await res.json();
  return (data.data || []).map((m) => ({ name: m.id, size: 0, parameterSize: '' }));
}

/**
 * 流式聊天：POST {baseUrl}/chat/completions（stream: true）
 * 逐块 yield 与 ollama.chatStream 相同形状：{ message: { content }, done, error? }
 */
export async function* chatStream(provider, model, messages, _options = {}, signal) {
  const res = await fetch(`${baseOf(provider)}/chat/completions`, {
    method: 'POST',
    headers: headers(provider),
    body: JSON.stringify({ model, messages, stream: true }),
    signal: requestSignal('chat', signal),
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(`OpenAI 兼容 /chat/completions 返回 ${res.status}: ${text.slice(0, 200)}`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') {
        yield { message: { content: '' }, done: true };
        return;
      }
      const obj = JSON.parse(payload);
      const content = obj.choices?.[0]?.delta?.content ?? obj.choices?.[0]?.message?.content ?? '';
      if (content) yield { message: { content }, done: false };
      if (obj.choices?.[0]?.finish_reason) {
        yield { message: { content: '' }, done: true };
        return;
      }
    }
  }
  throw new Error('OpenAI 兼容模型响应未正常完成');
}

/** 非流式聊天（聚合流式实现，与 ollama.chatOnce 行为一致） */
export async function chatOnce(provider, model, messages, options = {}) {
  let out = '';
  for await (const obj of chatStream(provider, model, messages, options)) {
    if (obj.error) throw new Error(String(obj.error));
    out += obj.message?.content ?? '';
    if (obj.done || obj.error) break;
  }
  return out.trim();
}

/** 批量生成向量：POST {baseUrl}/embeddings → number[][]，与 input 顺序一致 */
export async function embed(provider, model, input) {
  const res = await fetch(`${baseOf(provider)}/embeddings`, {
    method: 'POST',
    headers: headers(provider),
    body: JSON.stringify({ model, input }),
    signal: requestSignal('embed'),
  });
  await ensureOk(res, '/embeddings');
  const data = await res.json();
  if (!Array.isArray(data.data)) throw new Error('OpenAI 兼容 /embeddings 返回格式异常');
  return data.data
    .slice()
    .sort((a, b) => a.index - b.index)
    .map((d) => d.embedding);
}