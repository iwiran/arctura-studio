// 临时验证：settings 模型选择键往返
(async () => {
  const token = (await (await globalThis.fetch('http://127.0.0.1:5178/api/session')).json()).token;
  const fetch = (url, options = {}) => globalThis.fetch(url, {
    ...options, headers: { ...options.headers, 'X-Novel-Session': token },
  });
  const put = (body) => fetch('http://127.0.0.1:5178/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const get = async () => (await fetch('http://127.0.0.1:5178/api/settings')).json();
  console.log('GET settings:', JSON.stringify((await get()).settings));
  await put({ chat_model: 'remote::test-x', analyze_model: 'qwen3:14b', write_model: 'deepseek-chat' });
  const r = await get();
  console.log('roundtrip chat_model:', r.settings.chat_model, '| analyze:', r.settings.analyze_model, '| write:', r.settings.write_model);
  await put({ chat_model: '', analyze_model: '', write_model: '' }); // 清理，避免污染真实使用
  console.log('cleaned:', JSON.stringify((await get()).settings));
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });