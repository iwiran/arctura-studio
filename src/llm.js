// src/llm.js — Provider 解析路由：用模型名前缀编码来源，对下游调用点透明
//   本地 Ollama：无前缀            例 "qwen3:14b"
//   远程 OpenAI 兼容：remote:<providerId>::<model>   例 "remote:1::gpt-4o-mini"
import * as store from './db.js';
import * as ollama from './ollama.js';
import * as openai from './openai.js';

const PREFIX = 'remote:';

/** 解析模型字符串 → { kind, provider?, model, providerId? } */
export function resolve(modelStr) {
  const s = String(modelStr || '');
  if (s.startsWith(PREFIX)) {
    // remote:<id>::<model> —— provider id 为数字（无歧义切分）
    const rest = s.slice(PREFIX.length);
    const sep = rest.indexOf('::');
    if (sep < 0) throw new Error(`模型标识格式错误：${s}（应为 remote:<providerId>::<model>）`);
    const providerId = Number(rest.slice(0, sep));
    const provider = store.getProvider(providerId);
    if (!provider) throw new Error(`Provider #${providerId} 不存在，请在设置（⚙）中配置或删除旧模型选择`);
    if (store.getSetting('local_only') === 'true') throw Object.assign(new Error('已启用仅本地模式，远程模型不可用'), { status: 403 });
    if (!store.hasProviderConsent(provider)) throw Object.assign(new Error(`远程 Provider「${provider.name}」尚未确认发送到 ${provider.base_url}`), { status: 403 });
    return { kind: 'openai', provider, providerId, model: rest.slice(sep + 2) };
  }
  return { kind: 'ollama', provider: null, providerId: null, model: s };
}

/** 前端展示/回传用的完整模型标识（带前缀） */
export function encodeProviderModel(providerId, model) {
  return `${PREFIX}${providerId}::${model}`;
}

/**
 * 合并本地 + 全部远程 provider 的模型列表。
 * 每项：{ name(展示名), value(完整标识), source, provider?, providerName?, embed? }
 */
export async function inspectModelSources() {
  const out = [];
  let ollamaOk = false;
  let ollamaError = '';
  try {
    const local = await ollama.listModels();
    ollamaOk = true;
    for (const m of local) out.push({ name: m.name, value: m.name, source: 'ollama', embed: /embed/i.test(m.name) });
  } catch (error) {
    ollamaError = error.name === 'TimeoutError' ? '模型列表请求超时' : error.message;
    console.error('[models] Ollama 模型列表获取失败:', error.message);
  }
  const providers = [];
  for (const p of store.listProviders()) {
    if (store.getSetting('local_only') === 'true') {
      providers.push({ id: p.id, name: p.name, ok: false, error: '仅本地模式' });
      continue;
    }
    let ok = false;
    let failure = '';
    try {
      const remote = await openai.listModels(p);
      ok = true;
      for (const m of remote) {
        out.push({
          name: m.name, value: encodeProviderModel(p.id, m.name),
          source: 'remote', provider: p.id, providerName: p.name,
          embed: /embed/i.test(m.name) || m.name === p.embed_model,
          embeddingUnverified: m.name === p.embed_model,
        });
      }
    } catch (error) {
      failure = error.name === 'TimeoutError' ? '模型列表请求超时' : error.message;
      console.error(`[models] Provider #${p.id} 模型列表获取失败:`, error.message);
    }
    providers.push({ id: p.id, name: p.name, ok, ...(ok ? {} : { error: failure }) });
    const configured = p.embed_model.trim();
    if (configured && !out.some((m) => m.value === encodeProviderModel(p.id, configured))) {
      out.push({
        name: configured, value: encodeProviderModel(p.id, configured), source: 'remote',
        provider: p.id, providerName: p.name, embed: true, embeddingUnverified: true,
      });
    }
  }
  return { models: out, ollama: ollamaOk, ollamaError, providers };
}

export async function listAllModels() {
  return (await inspectModelSources()).models;
}

/** 流式聊天（透明分流）：签名与 ollama.chatStream 相同 (model, messages, options, signal) */
export async function* chatStream(model, messages, options = {}, signal) {
  const r = resolve(model);
  yield* r.kind === 'openai'
    ? openai.chatStream(r.provider, r.model, messages, options, signal)
    : ollama.chatStream(r.model, messages, options, signal);
}

/** 非流式聊天 */
export async function chatOnce(model, messages, options = {}) {
  const r = resolve(model);
  return r.kind === 'openai'
    ? openai.chatOnce(r.provider, r.model, messages, options)
    : ollama.chatOnce(r.model, messages, options);
}

/** 批量向量嵌入：input 为字符串数组，返回 number[][] */
export async function embed(model, input) {
  const r = resolve(model);
  return r.kind === 'openai'
    ? openai.embed(r.provider, r.model, input)
    : ollama.embed(r.model, input);
}