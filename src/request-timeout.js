const DEFAULTS = { models: 10000, chat: 120000, embed: 60000 };

export function requestSignal(operation, parent) {
  const override = process.env.ARCTURA_STUDIO_TIMEOUT_MS ?? process.env.NOVEL_STUDIO_TIMEOUT_MS;
  const ms = override === undefined ? DEFAULTS[operation] : Number(override);
  if (!Number.isSafeInteger(ms) || ms < 1) throw new Error('模型请求超时配置必须是正整数毫秒');
  const timeout = AbortSignal.timeout(ms);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}
