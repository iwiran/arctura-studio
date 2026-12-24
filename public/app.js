// public/app.js — 前端逻辑（原生 JS，无构建步骤）
const $ = (sel) => document.querySelector(sel);

const state = {
  projects: [],
  chapters: [],
  currentProject: null,
  currentChapterId: null,
  chapterSnapshot: null,
  bibleSnapshot: null,
  checkedChapters: new Set(),
  sceneEdits: new Map(),
  sceneCommitBusy: false,
  reminderProjectId: null,
};

// ---------- 通用请求 ----------
let sessionToken = null;
let sessionTokenPromise = null;
async function secureFetch(path, options = {}) {
  if (!sessionToken) {
    if (!sessionTokenPromise) sessionTokenPromise = (async () => {
      const response = await fetch('/api/session');
      if (!response.ok) throw new Error(`会话初始化失败：HTTP ${response.status}`);
      const data = await response.json();
      if (typeof data.token !== 'string' || !data.token) throw new Error('服务未返回有效会话');
      return data.token;
    })();
    try { sessionToken = await sessionTokenPromise; } finally { sessionTokenPromise = null; }
  }
  const res = await fetch(path, { ...options, headers: { ...options.headers, 'X-Novel-Session': sessionToken } });
  if (res.status === 403) sessionToken = null;
  return res;
}

async function api(path, method = 'GET', body) {
  if (body && typeof body === 'object') await ensureRemoteConsent(body.model || body.embedModel);
  const res = await secureFetch(path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function setStatus(text) { $('#status-bar').textContent = text; }

async function ensureRemoteConsent(model) {
  const match = /^remote:(\d+)::/.exec(String(model || ''));
  if (!match) return;
  const settings = await api('/api/settings');
  if (settings.settings.local_only) throw new Error('已启用仅本地模式，不能发送到远程模型');
  const { providers } = await api('/api/providers');
  const provider = providers.find((item) => item.id === Number(match[1]));
  if (!provider) throw new Error('所选远程 Provider 已不存在');
  if (provider.consented) return;
  if (!confirm(`即将向「${provider.name}」发送内容，目标：${provider.base_url}。\n可能包含章节正文、草稿、故事圣经、指令、聊天、分析材料或向量化文本。确认允许此 Provider 发送，并记住此选择？`)) {
    throw new Error('已取消远程发送');
  }
  await api(`/api/providers/${provider.id}/consent`, 'POST', {
    confirm: true, expectedBaseUrl: provider.base_url, expectedRevision: provider.config_revision,
  });
}

// ---------- 模型 ----------
// 会话级手动模型名：{ providerId: ['model-a', ...] }，用于远程列表拉取失败时兜底
const manualModels = new Map();
// 编辑中的 provider id（null = 新增）
let editingProviderId = null;

// 将扁平模型列表按来源分组填充到 <select>（optgroup：本地 Ollama / 远程·Provider名）
function fillModelSelect(sel, models, { embedOnly = false, settingsValue = '' } = {}) {
  const prev = sel.value;
  sel.innerHTML = '';
  const groups = new Map(); // 组名 → 模型数组
  for (const m of models) {
    if (embedOnly && !m.embed) continue;
    const g = m.source === 'remote' ? `远程 · ${m.providerName}` : '本地 Ollama';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(m);
  }
  for (const [label, list] of groups) {
    const og = document.createElement('optgroup');
    og.label = label;
    for (const m of list) og.appendChild(new Option(
      `${m.name}${embedOnly && m.embeddingUnverified ? '（向量能力未验证）' : ''}`, m.value
    ));
    sel.appendChild(og);
  }
  sel.selectedIndex = -1;
  if (prev) sel.value = prev;
  if (!sel.value) {
    // 恢复优先级：localStorage（本机主存）→ settings 表（跨浏览器兜底）
    let saved = '';
    try { saved = localStorage.getItem(`model:${sel.id}`) || ''; } catch { /* 忽略 */ }
    if (saved && [...sel.options].some((o) => o.value === saved)) sel.value = saved;
    else if (settingsValue && [...sel.options].some((o) => o.value === settingsValue)) sel.value = settingsValue;
  }
  if (!sel.value && sel.options.length) {
    // 默认只选本地模型；远程模型需作者明确选择
    for (const opt of sel.options) if (/^qwen3:14b/.test(opt.value)) { sel.value = opt.value; break; }
    if (!sel.value) {
      const local = [...sel.options].find((opt) => !opt.value.startsWith('remote:'));
      if (local) sel.value = local.value;
    }
  }
}

async function refreshModels() {
  const { models, ollama, ollamaError, providers } = await api('/api/models');
  if (!Array.isArray(models) || !Array.isArray(providers)) {
    throw new Error('服务接口与页面版本不匹配，请保存编辑后停止旧服务，再重新启动 Arctura Writer');
  }
  // 合并会话级手动模型名
  for (const [pid, names] of manualModels) {
    for (const n of names) {
      if (!models.some((m) => m.value === `remote:${pid}::${n}`)) {
        models.push({ name: `${n}（手动）`, value: `remote:${pid}::${n}`, source: 'remote', provider: pid });
      }
    }
  }
  // 拉取持久化的模型选择（settings 表兜底；localStorage 优先，由 fillModelSelect 内部处理）
  let persisted = {};
  try { persisted = (await api('/api/settings')).settings || {}; } catch { /* 忽略 */ }
  const available = persisted.local_only ? models.filter((model) => model.source !== 'remote') : models;
  fillModelSelect($('#chat-model'), available, { settingsValue: persisted.chat_model });
  fillModelSelect($('#analyze-model'), available, { settingsValue: persisted.analyze_model });
  fillModelSelect($('#write-model'), available, { settingsValue: persisted.write_model });
  fillModelSelect($('#embed-model'), available, { embedOnly: true, settingsValue: persisted.embed_model });
  for (const selector of ['#chat-model', '#analyze-model', '#write-model', '#embed-model']) {
    const select = $(selector);
    select.dataset.confirmedValue = select.value;
  }
  const localCount = models.filter((m) => m.source !== 'remote').length;
  const remoteCount = models.length - localCount;
  const onlineProviders = providers.filter((p) => p.ok).length;
  const failures = providers.filter((provider) => !provider.ok).map((provider) => `${provider.name}: ${provider.error}`).join('；');
  setStatus(`Ollama ${ollama ? '在线' : `离线（${ollamaError || '无法连接'}）`} · 远程 ${onlineProviders}/${providers.length} 在线 · ${localCount} 个本地模型 · ${remoteCount} 个远程模型（含未验证配置）${failures ? ` · ${failures}` : ''}`);
}

// ---------- 远程 Provider 设置弹窗 ----------
async function refreshProviders() {
  const { providers } = await api('/api/providers');
  const list = $('#provider-list');
  list.innerHTML = '';
  const msSel = $('#manual-model-provider');
  const prevMs = msSel.value;
  msSel.innerHTML = '<option value="">选择 Provider…</option>';
  for (const p of providers) {
    msSel.appendChild(new Option(`${p.name}（${p.base_url}）`, p.id));
    const row = document.createElement('div');
    row.className = 'entity-row';
    const name = document.createElement('span');
    name.className = 'entity-name';
    name.title = p.base_url;
    name.textContent = p.name;
    const details = document.createElement('span');
    details.className = 'muted small';
    details.textContent = `${p.base_url} · key: ${p.api_key || '（无）'}${p.embed_model ? ` · 向量: ${p.embed_model}` : ''}`;
    const spacer = document.createElement('span');
    spacer.className = 'grow';
    row.append(name, details, spacer);
    const test = document.createElement('button');
    test.className = 'btn small'; test.textContent = '测试连接';
    test.onclick = async () => {
      test.disabled = true; test.textContent = '测试中…';
      try {
        const r = await api(`/api/providers/${p.id}/test`, 'POST', {});
        $('#provider-status').textContent = `✅ ${p.name} 连通，${r.models.length} 个模型${r.probe ? `，探针回复：${r.probe.slice(0, 40)}` : ''}`;
      } catch (e) {
        $('#provider-status').textContent = `❌ ${p.name}：${e.message}`;
      } finally { test.disabled = false; test.textContent = '测试连接'; }
    };
    const edit = document.createElement('button');
    edit.className = 'btn small'; edit.textContent = '编辑';
    edit.onclick = () => {
      editingProviderId = p.id;
      $('#provider-name').value = p.name;
      $('#provider-base').value = p.base_url;
      $('#provider-key').value = ''; // 掩码不回传，留空 = 不修改
      $('#provider-embed').value = p.embed_model || '';
      $('#provider-key').placeholder = p.api_key ? '留空则不修改当前 Key' : 'API Key（可留空）';
      $('#btn-provider-cancel').style.display = '';
      $('#provider-status').textContent = `正在编辑：${p.name}`;
    };
    const del = document.createElement('button');
    del.className = 'btn small danger'; del.textContent = '删除';
    del.onclick = async () => {
      if (!confirm(`删除 Provider「${p.name}」？关联的已选模型将失效，可能回退到其他模型。`)) return;
      await api(`/api/providers/${p.id}`, 'DELETE');
      await refreshProviders();
      await refreshModels();
    };
    row.append(test, edit, del);
    list.appendChild(row);
  }
  msSel.value = prevMs;
}

function resetProviderForm() {
  editingProviderId = null;
  for (const sel of ['#provider-name', '#provider-base', '#provider-key', '#provider-embed', '#provider-manual']) $(sel).value = '';
  $('#provider-key').placeholder = 'API Key（可留空）';
  $('#btn-provider-cancel').style.display = 'none';
  $('#provider-status').textContent = '';
}

async function saveProvider() {
  const name = $('#provider-name').value.trim();
  const base = $('#provider-base').value.trim();
  if (!name || !base) { alert('名称与 Base URL 不能为空'); return; }
  const body = { name, base_url: base, embed_model: $('#provider-embed').value.trim() };
  const key = $('#provider-key').value;
  if (key) body.api_key = key; // 留空 = 编辑时不修改
  try {
    if (editingProviderId && !confirm('修改 Provider 可能使当前选用的模型失效；更改地址或密钥后须重新确认远程发送。继续吗？')) return;
    if (editingProviderId) await api(`/api/providers/${editingProviderId}`, 'PUT', body);
    else await api('/api/providers', 'POST', body);
    resetProviderForm();
    await refreshProviders();
    await refreshModels();
    $('#provider-status').textContent = '已保存';
  } catch (e) { alert(e.message); }
}

// ---------- 项目 ----------
async function refreshProjects() {
  const { projects } = await api('/api/projects');
  state.projects = projects;
  const ul = $('#project-list');
  ul.innerHTML = '';
  for (const p of projects) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = p.name;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = `${p.chapter_count} 章`;
    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = '×';
    del.title = '删除作品（含全部章节）';
    del.onclick = async (e) => {
      e.stopPropagation();
      if (state.sceneCommitBusy) return alert('正在提交场景，请稍候');
      if (!confirm(`确定删除作品《${p.name}》及其全部章节？此操作不可恢复。`)) return;
      await api(`/api/projects/${p.id}`, 'DELETE');
      for (const [id, edit] of state.sceneEdits) if (edit.projectId === p.id) state.sceneEdits.delete(id);
      if (state.currentProject?.id === p.id) {
        state.currentProject = null;
        state.currentChapterId = null;
        state.bibleSnapshot = null;
        setBibleEnabled(false);
        closeEditor();
      }
      refreshProjects();
    };
    li.append(name, meta, del);
    li.onclick = () => selectProject(p.id).catch((e) => alert(e.message));
    if (state.currentProject?.id === p.id) li.classList.add('active');
    ul.append(li);
  }
}

let chapterNavigationRequest = 0;
let chaptersRefreshRequest = 0;
let chapterSavePromise = null;
let chapterSaveTimer = null;

async function selectProject(id) {
  if (state.sceneCommitBusy) throw new Error('正在提交场景，请稍候');
  if (chapterSavePromise) throw new Error('章节正在保存，请稍候');
  if (bibleSavePromise) throw new Error('故事圣经正在保存，请稍候');
  if (state.currentProject?.id === id) return;
  if (chapterDirty() && !confirm('当前章节定稿有未保存修改，切换作品将丢弃这些修改。继续吗？')) return;
  if (bibleDirty() && !confirm('故事圣经有未保存修改，切换作品将丢弃这些修改。继续吗？')) return;
  chapterNavigationRequest++;
  setBibleEnabled(false);
  state.currentProject = state.projects.find((p) => p.id === id) || null;
  state.bibleSnapshot = null;
  state.currentChapterId = null;
  state.checkedChapters.clear();
  closeEditor();
  refreshProjects();
  await refreshChapters();
  if (state.currentProject) await refreshBible();
}

// ---------- 章节 ----------
async function refreshChapters() {
  const request = ++chaptersRefreshRequest;
  const ul = $('#chapter-list');
  ul.innerHTML = '';
  state.chapters = [];
  if (!state.currentProject) return;
  const projectId = state.currentProject.id;
  const { chapters } = await api(`/api/projects/${projectId}/chapters`);
  if (request !== chaptersRefreshRequest || state.currentProject?.id !== projectId) return;
  state.chapters = chapters;
  const grouped = $('#chapter-view-mode').value === 'volume';
  let entries = chapters.map((chapter, index) => ({ chapter, index }));
  if (grouped) {
    const groups = new Map();
    for (const entry of entries) {
      const volume = entry.chapter.volume || '';
      if (!groups.has(volume)) groups.set(volume, []);
      groups.get(volume).push(entry);
    }
    entries = [...groups.values()].flat();
  }
  let previousVolume = null;
  entries.forEach(({ chapter: c, index }) => {
    const volume = c.volume || '';
    if (volume !== previousVolume) {
      const heading = document.createElement('li');
      heading.className = 'vol-header';
      heading.textContent = volume || '未分卷';
      ul.append(heading);
      previousVolume = volume;
    }
    const li = document.createElement('li');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = state.checkedChapters.has(c.id);
    cb.title = '勾选后可用于：统稿 / 跨章审计';
    cb.onclick = (e) => {
      e.stopPropagation();
      if (cb.checked) state.checkedChapters.add(c.id);
      else state.checkedChapters.delete(c.id);
      setStatus(`已勾选 ${state.checkedChapters.size} 章`);
    };
    const name = document.createElement('span');
    name.textContent = grouped ? `${index + 1}. ${c.title}` : c.title;
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = `${c.chars} 字`;
    const up = document.createElement('button');
    up.className = 'del';
    up.textContent = '↑';
    up.style.visibility = 'visible';
    up.disabled = grouped;
    up.title = grouped ? '请切换到章节顺序视图调整顺序' : '上移';
    up.onclick = (e) => { e.stopPropagation(); moveChapter(index, -1); };
    const down = document.createElement('button');
    down.className = 'del';
    down.textContent = '↓';
    down.style.visibility = 'visible';
    down.disabled = grouped;
    down.title = grouped ? '请切换到章节顺序视图调整顺序' : '下移';
    down.onclick = (e) => { e.stopPropagation(); moveChapter(index, 1); };
    const del = document.createElement('button');
    del.className = 'del';
    del.textContent = '×';
    del.title = '删除章节';
    del.onclick = async (e) => {
      e.stopPropagation();
      if (state.sceneCommitBusy) return alert('正在提交场景，请稍候');
      if (!confirm(`删除章节「${c.title}」及其全部场景草稿？相关节拍将变为未分配。此操作不可恢复。`)) return;
      await api(`/api/chapters/${c.id}`, 'DELETE');
      for (const [id, edit] of state.sceneEdits) if (edit.chapterId === c.id) state.sceneEdits.delete(id);
      state.checkedChapters.delete(c.id);
      if (state.currentChapterId === c.id) { state.currentChapterId = null; closeEditor(); }
      await refreshChapters();
      try { await refreshBible(); } catch (e) { setStatus(`章节创作信息加载失败：${e.message}`); }
    };
    li.append(cb, name, meta, up, down, del);
    li.onclick = () => openChapter(c.id).catch((e) => alert(e.message));
    if (state.currentChapterId === c.id) li.classList.add('active');
    ul.append(li);
  });
}

async function moveChapter(index, dir) {
  const ids = state.chapters.map((c) => c.id);
  const j = index + dir;
  if (j < 0 || j >= ids.length) return;
  [ids[index], ids[j]] = [ids[j], ids[index]];
  await api(`/api/projects/${state.currentProject.id}/chapters-reorder`, 'PUT', { ids });
  await refreshChapters();
}

function closeEditor() {
  $('#chapter-title').value = '';
  $('#chapter-content').value = '';
  $('#chapter-volume').value = '';
  state.chapterSnapshot = null;
  $('#chapter-versions').hidden = true;
  $('#chapter-versions').textContent = '';
  updateCharCount();
  setEditorEnabled(false);
}

function setEditorEnabled(enabled) {
  for (const sel of ['#chapter-title', '#chapter-content', '#btn-save', '#btn-delete-chapter', '#btn-versions']) {
    $(sel).disabled = !enabled;
  }
  for (const b of document.querySelectorAll('.btn.act[data-act]')) b.disabled = !enabled;
}

async function openChapter(id) {
  if (state.sceneCommitBusy) throw new Error('正在提交场景，请稍候');
  if (chapterSavePromise) throw new Error('章节正在保存，请稍候');
  if (state.currentChapterId === id) { chapterNavigationRequest++; return; }
  if (chapterDirty() && !confirm('当前章节定稿有未保存修改，切换章节将丢弃这些修改。继续吗？')) return;
  const request = ++chapterNavigationRequest;
  const projectId = state.currentProject?.id;
  const previous = {
    chapterId: state.currentChapterId,
    title: $('#chapter-title').value,
    content: $('#chapter-content').value,
    volume: $('#chapter-volume').value,
  };
  const ch = await api(`/api/chapters/${id}`);
  if (request !== chapterNavigationRequest || state.currentProject?.id !== projectId) return;
  const changedWhileLoading = state.currentChapterId === previous.chapterId &&
    ($('#chapter-title').value !== previous.title || $('#chapter-content').value !== previous.content ||
      $('#chapter-volume').value !== previous.volume);
  if (changedWhileLoading && chapterDirty() && !confirm('章节加载期间有新的未保存修改，切换将丢弃这些修改。继续吗？')) return;
  state.currentChapterId = ch.id;
  $('#chapter-versions').hidden = true;
  $('#chapter-versions').textContent = '';
  $('#chapter-title').value = ch.title;
  $('#chapter-content').value = ch.content;
  const volInput = $('#chapter-volume');
  if (volInput) volInput.value = ch.volume || '';
  state.chapterSnapshot = { title: ch.title, content: ch.content, volume: ch.volume || '' };
  updateCharCount();
  setEditorEnabled(true);
  await refreshChapters();
  try { await refreshBible(); } catch (e) { setStatus(`章节创作信息加载失败：${e.message}`); }
}

function chapterDirty() {
  const saved = state.chapterSnapshot;
  return !!saved && ($('#chapter-title').value !== saved.title ||
    $('#chapter-content').value !== saved.content || $('#chapter-volume').value !== saved.volume);
}

function updateCharCount() {
  const text = $('#chapter-content').value;
  $('#char-count').textContent = `${text.replace(/\s/g, '').length} 字`;
}

async function showChapterVersions() {
  if (!state.currentChapterId || chapterDirty() || state.sceneCommitBusy || chapterSavePromise) throw new Error('请先保存当前章节再比较版本');
  const chapterId = state.currentChapterId;
  const [chapter, result] = await Promise.all([
    api(`/api/chapters/${chapterId}`),
    api(`/api/chapters/${chapterId}/versions`),
  ]);
  if (state.currentChapterId !== chapterId || chapterDirty() || chapter.content !== state.chapterSnapshot?.content ||
      chapter.title !== state.chapterSnapshot?.title || (chapter.volume || '') !== state.chapterSnapshot?.volume) {
    throw new Error('章节已变化，请保存或重新载入后再比较');
  }
  const box = $('#chapter-versions');
  box.textContent = '';
  box.hidden = false;
  if (!result.versions.length) { box.textContent = '本章暂无版本快照。'; return; }
  for (const version of result.versions) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = `${version.created_at} · ${version.reason} · ${version.title}`;
    const labels = document.createElement('div');
    labels.textContent = '当前正文（左/上）与历史正文（右/下）；恢复也会替换标题、分卷和大纲。';
    const metadata = document.createElement('pre');
    metadata.textContent = `当前：${chapter.title}〔${chapter.volume || '未分卷'}〕\n${chapter.outline || '无大纲'}\n\n历史：${version.title}〔${version.volume || '未分卷'}〕\n${version.outline || '无大纲'}`;
    const currentText = document.createElement('textarea');
    currentText.readOnly = true;
    currentText.value = chapter.content;
    const oldText = document.createElement('textarea');
    oldText.readOnly = true;
    oldText.value = version.content;
    const restore = document.createElement('button');
    restore.className = 'btn small';
    restore.textContent = '恢复此版本';
    restore.onclick = async () => {
      if (state.currentChapterId !== chapterId || chapterDirty() || state.sceneCommitBusy) return alert('章节已有未保存修改，请先保存');
      if (!confirm('恢复此版本的标题、正文、分卷和大纲？当前章节将先保存为新快照。')) return;
      state.sceneCommitBusy = true;
      chapterNavigationRequest++;
      setEditorEnabled(false);
      $('#chapter-volume').disabled = true;
      try {
        const expected = { title: chapter.title, content: chapter.content, outline: chapter.outline || '', volume: chapter.volume || '' };
        const { chapter: restored, indexScheduled } = await api(`/api/chapters/${chapterId}/versions/${version.id}/restore`, 'POST', { expected });
        $('#chapter-title').value = restored.title;
        $('#chapter-content').value = restored.content;
        $('#chapter-volume').value = restored.volume || '';
        state.chapterSnapshot = { title: restored.title, content: restored.content, volume: restored.volume || '' };
        box.hidden = true;
        updateCharCount();
        if (indexScheduled) watchAutoIndex(chapterId);
        await refreshChapters();
        setStatus('历史版本已恢复，恢复前的章节已保存为快照');
      } catch (error) { alert(`版本恢复失败：${error.message}`); }
      finally {
        state.sceneCommitBusy = false;
        setEditorEnabled(true);
        $('#chapter-volume').disabled = false;
      }
    };
    details.append(summary, labels, metadata, currentText, oldText, restore);
    box.append(details);
  }
}

// ---------- AI 对话（SSE 流式） ----------
let abortCtrl = null;

function appendMsg(role, text = '') {
  const div = document.createElement('div');
  div.className = `msg ${role}`;
  div.textContent = text;
  $('#chat-log').append(div);
  $('#chat-log').scrollTop = $('#chat-log').scrollHeight;
  return div;
}

async function streamChat(messages) {
  const model = $('#chat-model').value;
  if (!model) throw new Error('没有可用模型，请检查 Ollama 是否运行');
  await ensureRemoteConsent(model);
  const res = await secureFetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages }),
    signal: abortCtrl?.signal,
  });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) throw new Error('聊天响应流意外中断');
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') return;
      const obj = JSON.parse(payload);
      if (obj.error) throw new Error(obj.error);
      if (obj.content) {
        appendDelta(obj.content);
      }
    }
  }
}

let currentOutDiv = null;
function appendDelta(chunk) {
  if (!currentOutDiv) return;
  currentOutDiv.dataset.acc = (currentOutDiv.dataset.acc || '') + chunk;
  currentOutDiv.textContent = currentOutDiv.dataset.acc;
  $('#chat-log').scrollTop = $('#chat-log').scrollHeight;
}

async function sendChatFlow(messages) {
  switchTab('chat');
  appendMsg('user', String(messages[messages.length - 1]?.content ?? '').slice(0, 800));
  currentOutDiv = appendMsg('assistant');
  abortCtrl = new AbortController();
  try {
    await streamChat(messages);
    if (!currentOutDiv.dataset.acc) currentOutDiv.textContent = '（模型未返回内容）';
  } catch (e) {
    if (e.name !== 'AbortError') {
      currentOutDiv.className = 'msg error';
      currentOutDiv.textContent = `出错：${e.message}`;
    }
  } finally {
    abortCtrl = null;
    currentOutDiv = null;
  }
}

// ---------- AI 写作动作 ----------
const ACTION_PROMPTS = {
  续写: '你是一位专业的小说作家。请根据用户提供的文本继续创作，保持原有的文风、人称与情节走向，续写约500字。直接输出续写内容，不要解释。',
  润色: '你是一位资深小说编辑。请润色用户提供的文字：修正病句、提升文笔与画面感，但不得改变情节、人称和主要信息。直接输出润色后的文本。',
  改写: '你是一位资深小说编辑。请改写用户提供的段落：给出一个更出色的版本（可调整描写、节奏、对白），保持情节推进不变。直接输出生成的版本。',
  取名: '你是一位小说策划。请根据用户提供的内容，给出10个合适的命名候选（人物/地点/物品/书名，视内容而定），每个附一句话理由。',
  大纲: '你是一位小说策划。请根据用户提供的文本梳理本章结构化大纲：场景拆分、情节点、出场人物、埋下的伏笔，并给出下一章的3个可能走向。',
};

function selectionText() {
  const ta = $('#chapter-content');
  return ta.value.slice(ta.selectionStart, ta.selectionEnd).trim();
}

async function runAction(act) {
  const content = $('#chapter-content').value;
  if (!content.trim()) return alert('章节内容为空');
  let text;
  if (act === '改写') {
    const s = selectionText();
    if (!s) return alert('请先在编辑器中选中要改写的段落');
    text = s;
  } else if (act === '续写') {
    text = content.slice(-6000);
  } else {
    text = content.slice(0, 6000);
  }
  await sendChatFlow([
    { role: 'system', content: ACTION_PROMPTS[act] },
    { role: 'user', content: text },
  ]);
}

// ---------- Tab 切换 ----------
function switchTab(name) {
  for (const b of document.querySelectorAll('.tab')) b.classList.toggle('active', b.dataset.tab === name);
  for (const p of document.querySelectorAll('.tab-page')) p.classList.toggle('active', p.id === `tab-${name}`);
  if (name === 'bible') refreshBible().catch((e) => setStatus(`圣经加载失败：${e.message}`));
}

// ---------- 故事圣经：实体 / 关系 / 节拍 / 受约束生成 ----------
let editingEntityId = null;
let lastSceneText = '';
let bibleSavePromise = null;
let bibleRefreshSequence = 0;
const bibleFields = {
  premise: '#bible-premise', theme: '#bible-theme', style_notes: '#bible-style',
  constraints: '#bible-constraints', alternatives: '#bible-alternatives',
};
function bibleValues() {
  return Object.fromEntries(Object.entries(bibleFields).map(([key, selector]) => [key, $(selector).value]));
}
function bibleDirty() {
  const snapshot = state.bibleSnapshot;
  return !!snapshot && Object.entries(bibleValues()).some(([key, value]) => value !== snapshot[key]);
}
function setBibleEnabled(enabled) {
  for (const selector of Object.values(bibleFields)) $(selector).disabled = !enabled;
  $('#btn-save-bible').disabled = !enabled;
}

async function refreshBible() {
  const projectId = requireProject();
  const sequence = ++bibleRefreshSequence;
  const d = await api(`/api/bible?projectId=${projectId}`);
  if (state.currentProject?.id !== projectId || sequence !== bibleRefreshSequence) return;
  state.bibleEntities = d.entities;
  state.bibleBeats = d.beats;
  const revealChapter = $('#ent-reveal-chapter');
  const currentReveal = revealChapter.value;
  revealChapter.innerHTML = '';
  revealChapter.append(new Option('不限制揭示章节', ''));
  for (const chapter of state.chapters) revealChapter.append(new Option(chapter.title, String(chapter.id)));
  if (currentReveal === 'missing') revealChapter.append(new Option('原揭示章节已删除（保持锁定）', 'missing'));
  revealChapter.value = currentReveal;
  if (!bibleDirty() && !bibleSavePromise) {
    state.bibleSnapshot = Object.fromEntries(Object.keys(bibleFields).map((key) => [key, d.bible[key] || '']));
    for (const [key, selector] of Object.entries(bibleFields)) $(selector).value = state.bibleSnapshot[key];
    setBibleEnabled(true);
  } else {
    $('#bible-status').textContent = '保留未保存的圣经编辑；请保存后再切换作品';
  }
  renderEntities(d.entities);
  renderRelationSelects(d.entities);
  renderRelations(d.relations);
  renderBeats(d.beats);
  renderOutline(d.chapters || [], d.beats);
  renderLedger(d.ledger || []);
  await refreshSceneDrafts();
  await refreshLedgerReview(projectId);
  refreshHookChart().catch(() => {});
  refreshPrecepts().catch(() => {});
}

function renderEntities(entities) {
  const typeF = $('#entity-type-filter').value;
  const q = $('#entity-search').value.trim().toLowerCase();
  const list = entities.filter((e) =>
    (!typeF || e.type === typeF) &&
    (!q || `${e.name} ${e.info} ${e.ai_info || ''} ${e.tags || ''} ${e.role || ''}`.toLowerCase().includes(q))
  );
  const box = $('#entity-list');
  box.innerHTML = '';
  for (const e of list) {
    const card = document.createElement('div');
    card.className = 'entity-card' + (e.is_hidden ? ' hidden-entity' : '');
    const head = document.createElement('div');
    head.className = 'entity-head';
    const name = document.createElement('strong');
    name.textContent = e.name;
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = e.type || '角色';
    head.append(name, badge);
    if (e.role) {
      const role = document.createElement('span');
      role.className = 'muted small';
      role.textContent = e.role;
      head.append(role);
    }
    if (e.tags) {
      const tags = document.createElement('span');
      tags.className = 'muted small';
      tags.textContent = `#${(e.tags || '').split(/[,，]/).filter(Boolean).join(' #')}`;
      head.append(tags);
    }
    const btns = document.createElement('span');
    btns.className = 'entity-btns';
    const mk = (label, title, fn, primary) => {
      const b = document.createElement('button');
      b.className = 'btn small' + (primary ? ' primary' : '');
      b.textContent = label;
      b.title = title;
      b.onclick = fn;
      return b;
    };
    btns.append(
      mk('编辑', '编辑实体', () => startEditEntity(e)),
      mk(e.is_hidden ? '取消隐藏' : '标记隐藏', e.is_hidden ? '取消隐藏标记；秘密类型仍受揭示门控制' : '标记为隐藏信息，是否注入由揭示门控制', async () => {
        await api(`/api/entities/${e.id}`, 'PUT', { is_hidden: e.is_hidden ? 0 : 1 });
        refreshBible();
      }),
      mk('删除', '删除实体', async () => {
        if (!confirm(`删除实体「${e.name}」？相关关系也会删除。`)) return;
        await api(`/api/entities/${e.id}`, 'DELETE');
        refreshBible();
      })
    );
    head.append(btns);
    if (e.is_hidden || e.type === '秘密') {
      const reveal = document.createElement('span');
      reveal.className = 'muted small';
      const status = { unrevealed: '未揭示', hint: '可暗示', revealed: '已揭示' }[e.reveal_state] || '未揭示';
      const chapter = state.chapters.find((item) => item.id === e.reveal_chapter_id);
      reveal.textContent = `揭示门：${status}${chapter ? ` · 从《${chapter.title}》起` : e.reveal_gate_set ? ' · 原章节已删除，保持锁定' : ''}`;
      head.append(reveal);
    }
    const body = document.createElement('div');
    body.className = 'entity-body';
    if (e.info) {
      const p = document.createElement('div');
      p.innerHTML = '<span class="muted small">人工：</span>';
      p.append(document.createTextNode(e.info));
      body.append(p);
    }
    if (e.ai_info) {
      const p = document.createElement('div');
      p.innerHTML = '<span class="muted small">AI：</span>';
      p.append(document.createTextNode(e.ai_info));
      body.append(p);
    }
    card.append(head, body);
    box.append(card);
  }
}

function renderRelationSelects(entities) {
  for (const sel of [$('#rel-from'), $('#rel-to')]) {
    const prev = sel.value;
    sel.innerHTML = '';
    for (const e of entities) sel.add(new Option(`${e.name}（${e.type || '角色'}）`, e.id));
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  }
}

function renderRelations(relations) {
  const box = $('#relation-list');
  box.innerHTML = '';
  for (const r of relations) {
    const row = document.createElement('div');
    row.className = 'relation-row';
    const text = document.createElement('span');
    text.textContent = `${r.from_name} —${r.rel_type || '关系'}→ ${r.to_name}${r.note ? `（${r.note}）` : ''}`;
    const del = document.createElement('button');
    del.className = 'btn small';
    del.textContent = '×';
    del.title = '删除关系';
    del.onclick = async () => { await api(`/api/relations/${r.id}`, 'DELETE'); refreshBible(); };
    row.append(text, del);
    box.append(row);
  }
}

function renderBeats(beats) {
  const box = $('#beat-list');
  const unassignedBox = $('#unassigned-beat-list');
  box.innerHTML = '';
  unassignedBox.innerHTML = '';
  const current = beats.filter((b) => b.chapter_id === state.currentChapterId && b.chapter_id !== null);
  const beatSelect = $('#context-beat');
  const selectedBeat = beatSelect.value;
  beatSelect.innerHTML = '';
  beatSelect.append(new Option('不指定节拍', ''));
  for (const beat of current) beatSelect.append(new Option(beat.directive, String(beat.id)));
  beatSelect.value = current.some((beat) => String(beat.id) === selectedBeat) ? selectedBeat : '';
  const chapterIds = new Set(state.chapters.map((chapter) => chapter.id));
  const unassigned = beats.filter((b) => b.chapter_id === null || !chapterIds.has(b.chapter_id));
  const chapter = state.chapters.find((c) => c.id === state.currentChapterId);
  $('#current-writing-chapter').textContent = chapter
    ? `当前章节：${chapter.title}；未分配或归属异常的历史节拍可手动归属。`
    : '请先选择章节；未分配或归属异常的历史节拍可手动归属。';
  const draw = (b, index, list, target, isUnassigned) => {
    const row = document.createElement('div');
    row.className = 'beat-row' + (b.status === 'done' ? ' beat-done' : '');
    const text = document.createElement('span');
    text.className = 'beat-text';
    const dots = '●'.repeat(Math.max(0, Math.min(5, b.intensity || 0)));
    text.textContent = `${b.status === 'done' ? '✔ ' : '○ '}${b.directive}${b.chapter_title ? `〔${b.chapter_title}〕` : ''}${dots ? ` ${dots}` : ''}`;
    const btns = document.createElement('span');
    btns.className = 'entity-btns';
    const mk = (label, title, fn, primary) => {
      const bt = document.createElement('button');
      bt.className = 'btn small' + (primary ? ' primary' : '');
      bt.textContent = label;
      bt.title = title;
      bt.onclick = async () => { try { await fn(); } catch (e) { alert(e.message); } };
      return bt;
    };
    // Phase 3：强度 1-5 点击循环（用于节奏图）
    const cycle = async () => {
      const next = ((b.intensity || 0) + 1) % 6;
      await api(`/api/chapters/${b.chapter_id}/beats/${b.id}`, 'PUT', { intensity: next });
      await refreshBible();
    };
    if (isUnassigned) {
      const assign = mk('归入当前章', '将历史节拍分配给当前章节', async () => {
        await api(`/api/beats/${b.id}`, 'PUT', { chapter_id: state.currentChapterId });
        await refreshBible();
      });
      assign.disabled = !state.currentChapterId;
      btns.append(assign);
    } else {
      const move = async (direction) => {
        const ids = list.map((item) => item.id);
        const next = index + direction;
        if (next < 0 || next >= ids.length) return;
        [ids[index], ids[next]] = [ids[next], ids[index]];
        await api(`/api/chapters/${b.chapter_id}/beats-reorder`, 'PUT', { ids });
        await refreshBible();
      };
      btns.append(
        mk('生成', '按当前章节节拍生成场景草稿', () => generateScene(b.directive, b.id), true),
        mk('↑', '章节内上移', () => move(-1)),
        mk('↓', '章节内下移', () => move(1)),
        mk(b.intensity ? `强度${b.intensity}` : '强度', '循环设置情感强度 0–5', cycle),
        mk(b.status === 'done' ? '待写' : '完成', '手动切换节拍状态', async () => {
          await api(`/api/chapters/${b.chapter_id}/beats/${b.id}`, 'PUT', { status: b.status === 'done' ? 'pending' : 'done' });
          await refreshBible();
        })
      );
    }
    btns.append(mk('删除', '删除节拍', async () => {
      if (!confirm('删除该节拍？已关联场景会保留，但其节拍关联将解除。')) return;
      await api(isUnassigned ? `/api/beats/${b.id}` : `/api/chapters/${b.chapter_id}/beats/${b.id}`, 'DELETE');
      await refreshBible();
    }));
    row.append(text, btns);
    target.append(row);
  };
  current.forEach((b, i) => draw(b, i, current, box, false));
  if (unassigned.length) {
    const heading = document.createElement('div');
    heading.className = 'muted small';
    heading.textContent = '未分配或归属异常的历史节拍';
    unassignedBox.append(heading);
    unassigned.forEach((b, i) => draw(b, i, unassigned, unassignedBox, true));
  }
  renderRhythmChart(current);
}

// Phase 3：节奏图（节拍情感强度 1-5 的柱状可视化）
function renderRhythmChart(beats) {
  const box = $('#rhythm-chart');
  if (!box) return;
  box.innerHTML = '';
  for (const b of beats) {
    const level = Math.max(0, Math.min(5, b.intensity || 0));
    const bar = document.createElement('div');
    bar.className = 'rhythm-bar' + (level ? '' : ' rhythm-zero');
    bar.style.height = `${level * 12 + 2}px`;
    bar.title = `${b.directive} — 强度 ${level}/5`;
    box.append(bar);
  }
}

// Phase 3：钩子节奏图（各章 outline 的钩子类型序列可视化）
function renderHookChart(hooks) {
  const box = $('#hook-chart');
  if (!box) return;
  box.innerHTML = '';
  if (!hooks.length) {
    box.append(Object.assign(document.createElement('span'), { className: 'muted small', textContent: '（暂无钩子数据：先生成章节摘要或在大纲层填写）' }));
    return;
  }
  const HOOK_COLORS = { 悬念: '#7c6cf0', 冲突: '#e05c5c', 危机: '#e08b3c', 反常: '#3cb8a8', 伏笔: '#c8a03c', 情绪: '#e05c9c' };
  for (const h of hooks) {
    const cell = document.createElement('div');
    cell.className = 'rhythm-bar';
    const color = h.stale ? '#888' : (HOOK_COLORS[h.hook_type] || '#888');
    cell.style.background = color;
    cell.style.height = '18px';
    cell.style.width = '26px';
    cell.style.borderRadius = '4px';
    cell.style.display = 'flex';
    cell.style.alignItems = 'center';
    cell.style.justifyContent = 'center';
    cell.style.fontSize = '11px';
    cell.style.color = '#fff';
    cell.textContent = h.stale ? '旧' : (h.hook_type || '?');
    cell.title = `《${h.title}》钩子：${h.hook_type || '未标注'}${h.stale ? '（摘要来源已变化，可能过期）' : ''}${h.pov ? ` · POV:${h.pov}` : ''}${h.hook ? `\n${h.hook}` : ''}`;
    box.append(cell);
  }
}

async function refreshHookChart() {
  try {
    const projectId = requireProject();
    const { hooks } = await api(`/api/analyze/hooks?projectId=${projectId}`);
    renderHookChart(hooks);
  } catch { /* 忽略 */ }
}

// Phase 2/4：章节大纲层（首句钩子 / 钩子类型 / POV / 吸引力）
const HOOK_TYPES = ['悬念', '冲突', '危机', '反常', '伏笔', '情绪'];

function parseOutline(raw) {
  try {
    const o = JSON.parse(raw || '{}');
    return o && typeof o === 'object' ? o : {};
  } catch {
    return {};
  }
}

function renderOutline(chapters, beats = []) {
  const box = $('#outline-list');
  if (!box) return;
  box.innerHTML = '';
  for (const c of chapters) {
    const o = parseOutline(c.outline);
    const card = document.createElement('div');
    card.className = 'entity-card';
    const head = document.createElement('div');
    head.className = 'entity-head';
    const title = document.createElement('strong');
    title.textContent = c.title || '(无标题)';
    const volBadge = document.createElement('span');
    volBadge.className = 'badge';
    volBadge.textContent = c.volume || '未分卷';
    head.append(title, volBadge);
    const form = document.createElement('div');
    form.className = 'row wrap outline-form';
    const goal = document.createElement('input');
    goal.type = 'text';
    goal.placeholder = '本章目标';
    goal.value = o.goal || '';
    const chapterStatus = document.createElement('input');
    chapterStatus.type = 'text';
    chapterStatus.placeholder = '章节状态';
    chapterStatus.value = o.status || '';
    const hook = document.createElement('input');
    hook.type = 'text';
    hook.placeholder = '首句钩子：本章第一句要抓住读者的话';
    hook.value = o.opening_hook ?? o.hook ?? '';
    const endingHook = document.createElement('input');
    endingHook.type = 'text';
    endingHook.placeholder = '章末钩子';
    endingHook.value = o.ending_hook || '';
    const hookType = document.createElement('select');
    hookType.title = '章末钩子类型';
    hookType.append(new Option('章末钩子类型', ''));
    for (const t of HOOK_TYPES) hookType.add(new Option(t, t));
    hookType.value = o.ending_hook_type ?? o.hook_type ?? '';
    const pov = document.createElement('input');
    pov.type = 'text';
    pov.placeholder = 'POV';
    pov.value = o.pov || '';
    const appeal = document.createElement('input');
    appeal.type = 'number';
    appeal.min = '0';
    appeal.max = '5';
    appeal.title = '吸引力（0-5）';
    appeal.placeholder = '吸引力0-5';
    appeal.value = o.appeal ?? '';
    const saveBtn = document.createElement('button');
    saveBtn.className = 'btn small';
    saveBtn.textContent = '保存';
    saveBtn.onclick = async () => {
      try {
        const current = await api(`/api/chapters/${c.id}`);
        const next = {
          ...parseOutline(current.outline),
          goal: goal.value.trim(),
          status: chapterStatus.value.trim(),
          opening_hook: hook.value.trim(),
          ending_hook: endingHook.value.trim(),
          ending_hook_type: hookType.value,
          pov: pov.value.trim(),
          appeal: appeal.value === '' ? '' : String(Math.max(0, Math.min(5, Number(appeal.value) || 0))),
        };
        await api(`/api/chapters/${c.id}`, 'PUT', { outline: JSON.stringify(next) });
        setStatus(`大纲已保存：${c.title || '章节#' + c.id}`);
        await refreshBible().catch(() => {});
      } catch (e) { alert(e.message); }
    };
    const locate = document.createElement('button');
    locate.className = 'btn small';
    locate.textContent = c.id === state.currentChapterId ? '当前章节' : '定位';
    locate.onclick = () => openChapter(c.id).catch((e) => alert(e.message));
    head.append(locate);
    const beatSummary = document.createElement('div');
    beatSummary.className = 'muted small';
    const chapterBeats = beats.filter((b) => b.chapter_id === c.id);
    beatSummary.textContent = chapterBeats.length
      ? `节拍：${chapterBeats.map((b) => `${b.status === 'done' ? '✓' : '○'} ${b.directive}`).join('；')}`
      : '节拍：尚未设置';
    form.append(goal, chapterStatus, hook, endingHook, hookType, pov, appeal, saveBtn);
    card.append(head, form, beatSummary);
    box.append(card);
  }
}

const sceneSaveTimers = new Map();
const sceneSavePromises = new Map();
const visibleScenes = new Map();
const sceneStatusRenderers = new Map();
let sceneRefreshRequest = 0;

async function saveSceneEdit(id) {
  if (sceneSavePromises.has(id)) {
    await sceneSavePromises.get(id);
    if (state.sceneEdits.has(id)) return saveSceneEdit(id);
    return;
  }
  const edit = state.sceneEdits.get(id);
  if (!edit) return;
  const saved = { title: edit.title, content: edit.content, beat_id: edit.beat_id };
  const promise = (async () => {
    const { scene } = await api(`/api/scenes/${id}`, 'PUT', { ...saved, expected: edit.expected });
    sceneRefreshRequest++;
    const visible = visibleScenes.get(id);
    if (visible) Object.assign(visible, scene);
    const latest = state.sceneEdits.get(id);
    if (latest) {
      if (latest.title === saved.title && latest.content === saved.content && latest.beat_id === saved.beat_id) {
        state.sceneEdits.delete(id);
      } else {
        latest.expected = { title: scene.title, content: scene.content, beat_id: scene.beat_id };
      }
    }
  })();
  sceneSavePromises.set(id, promise);
  try { await promise; } finally { sceneSavePromises.delete(id); }
}

function queueSceneSave(id) {
  clearTimeout(sceneSaveTimers.get(id));
  sceneSaveTimers.set(id, setTimeout(async () => {
    sceneSaveTimers.delete(id);
    if (!state.sceneEdits.has(id)) return;
    try {
      await saveSceneEdit(id);
      setStatus(state.sceneEdits.has(id) ? '草稿有后续修改，尚未保存' : '场景草稿已自动保存');
    } catch (error) {
      setStatus(`草稿自动保存失败，编辑仍未保存：${error.message}`);
    }
    sceneStatusRenderers.get(id)?.();
  }, 2000));
}

async function refreshSceneDrafts() {
  const request = ++sceneRefreshRequest;
  const box = $('#scene-draft-list');
  const chapterId = state.currentChapterId;
  const sceneSelect = $('#context-scene');
  if (!chapterId) {
    visibleScenes.clear();
    sceneStatusRenderers.clear();
    sceneSelect.innerHTML = '';
    sceneSelect.append(new Option('在当前章节末尾生成', ''));
    sceneSelect.value = '';
    sceneSelect.dataset.chapterId = '';
    box.textContent = '请先选择章节。';
    return;
  }
  const { scenes } = await api(`/api/chapters/${chapterId}/scenes`);
  if (state.currentChapterId !== chapterId || request !== sceneRefreshRequest) return;
  visibleScenes.clear();
  sceneStatusRenderers.clear();
  const selectedScene = sceneSelect.dataset.chapterId === String(chapterId) ? sceneSelect.value : '';
  sceneSelect.innerHTML = '';
  sceneSelect.append(new Option('在当前章节末尾生成', ''));
  for (const scene of scenes.filter((item) => item.status !== 'rejected')) sceneSelect.append(new Option(`参考位置：${scene.title || '未命名场景'}`, String(scene.id)));
  sceneSelect.value = scenes.some((scene) => scene.status !== 'rejected' && String(scene.id) === selectedScene) ? selectedScene : '';
  sceneSelect.dataset.chapterId = String(chapterId);
  box.innerHTML = '';
  if (!scenes.length) box.textContent = '本章暂无场景草稿。';
  const beats = (state.bibleBeats || []).filter((b) => b.chapter_id === chapterId);
  scenes.forEach((scene, index) => {
    visibleScenes.set(scene.id, scene);
    const sceneStatus = scene.status || 'draft';
    const edit = state.sceneEdits.get(scene.id) || {
      projectId: state.currentProject.id, chapterId, title: scene.title, content: scene.content, beat_id: scene.beat_id,
    };
    const card = document.createElement('div');
    card.className = 'scene-draft';
    const title = document.createElement('input');
    title.type = 'text';
    title.placeholder = '场景草稿标题';
    title.value = edit.title;
    const content = document.createElement('textarea');
    content.placeholder = '独立场景草稿正文';
    content.value = edit.content;
    const beat = document.createElement('select');
    beat.title = '关联本章节节拍（可选）';
    beat.append(new Option('不关联节拍', ''));
    for (const b of beats) beat.append(new Option(b.directive, String(b.id)));
    beat.value = edit.beat_id == null ? '' : String(edit.beat_id);
    const status = document.createElement('span');
    status.className = 'muted small';
    const showStatus = () => {
      status.textContent = sceneStatus === 'accepted' ? '已接受 · 定稿来源记录' :
        sceneStatus === 'rejected' ? '已拒绝 · 不参与前情' :
        state.sceneEdits.has(scene.id) ? '草稿 · 有未保存修改' : '草稿 · 已保存（非定稿）';
      if (sceneStatus === 'draft' && scene.generation_status === 'interrupted') status.textContent += ' · 生成中断，正文可能不完整';
    };
    sceneStatusRenderers.set(scene.id, showStatus);
    const remember = () => {
      const previous = state.sceneEdits.get(scene.id);
      state.sceneEdits.set(scene.id, {
        projectId: state.currentProject.id, chapterId, title: title.value, content: content.value, beat_id: beat.value ? Number(beat.value) : null,
        expected: previous?.expected || { title: scene.title, content: scene.content, beat_id: scene.beat_id },
      });
      showStatus();
      queueSceneSave(scene.id);
    };
    title.addEventListener('input', remember);
    content.addEventListener('input', remember);
    beat.addEventListener('change', remember);
    showStatus();
    const buttons = document.createElement('div');
    buttons.className = 'row wrap';
    if (sceneStatus !== 'draft') {
      title.disabled = true;
      content.disabled = true;
      beat.disabled = true;
    }
    const makeButton = (label, action) => {
      const button = document.createElement('button');
      button.className = 'btn small';
      button.textContent = label;
      button.onclick = async () => {
        button.disabled = true;
        try { await action(); } catch (e) { alert(e.message); } finally { button.disabled = false; }
      };
      return button;
    };
    const move = async (direction) => {
      const ids = scenes.map((item) => item.id);
      const next = index + direction;
      if (next < 0 || next >= ids.length) return;
      [ids[index], ids[next]] = [ids[next], ids[index]];
      await api(`/api/chapters/${chapterId}/scenes-reorder`, 'PUT', { ids });
      await refreshSceneDrafts();
    };
    if (sceneStatus === 'draft') buttons.append(
      makeButton('保存草稿', async () => {
        clearTimeout(sceneSaveTimers.get(scene.id));
        sceneSaveTimers.delete(scene.id);
        await saveSceneEdit(scene.id);
        await refreshSceneDrafts();
        setStatus(state.sceneEdits.has(scene.id) ? '草稿已保存；之后的修改仍未保存' : '场景草稿已保存，章节定稿未修改');
      }),
      makeButton('接受到章末', async () => {
        await acceptSceneDraft(scene, chapterId, false);
      }),
      makeButton('插入光标处', async () => {
        await acceptSceneDraft(scene, chapterId, true);
      }),
      makeButton('拒绝草稿', async () => {
        if (state.sceneEdits.has(scene.id)) throw new Error('草稿有未保存修改，请先保存');
        if (!confirm('拒绝此草稿？不会修改章节定稿。')) return;
        await api(`/api/scenes/${scene.id}/reject`, 'POST', { expectedSceneContent: scene.content });
        await refreshSceneDrafts();
        setStatus('草稿已拒绝，章节定稿未修改');
      }),
      makeButton('↑', () => move(-1)),
      makeButton('↓', () => move(1)),
      makeButton('删除', async () => {
        if (!confirm('删除此场景草稿？此操作不会修改章节定稿。')) return;
        await api(`/api/scenes/${scene.id}`, 'DELETE');
        state.sceneEdits.delete(scene.id);
        await refreshSceneDrafts();
      })
    );
    if (sceneStatus === 'accepted' && scene.acceptance) {
      const step = scene.acceptance;
      if (!step.source_valid) status.textContent += ' · 与当前定稿的位置已失效';
      const names = {
        pending: '待作者操作', running: '进行中', completed: '已更新', failed: '失败',
        awaiting_review: '待作者审核', no_changes: '无候选变更', reviewed: '候选已审核',
        done: '已完成', not_requested: '未更改',
      };
      status.textContent += ` · 节拍：${names[step.beat_status] || step.beat_status} · 摘要：${names[step.summary_status] || step.summary_status} · 钩子：${names[step.hook_status] || step.hook_status} · 账本：${names[step.ledger_status] || step.ledger_status}`;
      if (step.summary_error) status.textContent += ` · 摘要错误：${step.summary_error}`;
      if (step.ledger_error) status.textContent += ` · 账本错误：${step.ledger_error}`;
      buttons.append(makeButton('更新摘要和钩子', async () => {
        const model = $('#analyze-model').value;
        if (!model) throw new Error('请选择分析模型');
        if (!confirm('将当前已保存的章节正文发送给所选模型，更新摘要并生成待核对的章末钩子建议？')) return;
        try {
          const result = await api(`/api/scene-acceptances/${step.id}/summary`, 'POST', { model });
          $('#analysis-output').textContent = `${result.result.summary}\n\n章末钩子建议（${result.result.hook_type}，请核对后手动填写）：\n${result.result.hook}`;
          switchTab('analysis');
          setStatus('摘要已更新；章末钩子建议显示在书稿分析中，请核对后填写');
        } catch (error) {
          await refreshSceneDrafts();
          throw error;
        }
        await refreshBible();
      }));
      if (step.summary_status === 'running') buttons.append(makeButton('恢复中断的摘要任务', async () => {
        if (!confirm('请先确认没有其他 Arctura Writer 服务实例仍在处理此任务。重置中断状态？')) return;
        await api(`/api/scene-acceptances/${step.id}/summary/recover`, 'POST', { confirm: true });
        await refreshSceneDrafts();
        setStatus('中断状态已重置，请重新生成摘要');
      }));
    }
    card.append(status, title, beat, content, buttons);
    box.append(card);
  });
}

async function acceptSceneDraft(scene, chapterId, atCursor) {
  if (state.sceneEdits.has(scene.id)) throw new Error('草稿有未保存修改，请先保存');
  if (state.sceneCommitBusy || chapterSavePromise) throw new Error('正在保存或提交，请稍候');
  if (state.currentChapterId !== chapterId || !state.chapterSnapshot || chapterDirty()) {
    throw new Error('请先保存当前章节的修改，再接受草稿');
  }
  const editor = $('#chapter-content');
  if (atCursor && editor.selectionStart !== editor.selectionEnd) throw new Error('请先取消章节文本选区，再将光标放到插入位置');
  const expectedChapterContent = state.chapterSnapshot.content;
  const offset = atCursor ? editor.selectionStart : expectedChapterContent.length;
  if (!Number.isSafeInteger(offset)) throw new Error('无法读取章节光标位置');
  if (!confirm(`将该草稿${atCursor ? '插入章节光标处' : '追加到章节末尾'}？接受前会保存章节快照。`)) return;
  const markBeatDone = scene.beat_id ? confirm('同时将关联节拍标记为完成吗？选择取消则保留当前节拍状态。') : false;
  chapterNavigationRequest++;
  state.sceneCommitBusy = true;
  setEditorEnabled(false);
  $('#chapter-volume').disabled = true;
  let result;
  try {
    result = await api(`/api/scenes/${scene.id}/accept`, 'POST', {
      expectedChapterContent, expectedSceneContent: scene.content,
      expectedSceneTitle: scene.title, expectedBeatId: scene.beat_id, offset, markBeatDone,
    });
    $('#chapter-title').value = result.chapter.title;
    $('#chapter-content').value = result.chapter.content;
    $('#chapter-volume').value = result.chapter.volume || '';
    state.chapterSnapshot = { title: result.chapter.title, content: result.chapter.content, volume: result.chapter.volume || '' };
    updateCharCount();
    if (result.indexScheduled) watchAutoIndex(chapterId);
  } finally {
    state.sceneCommitBusy = false;
    setEditorEnabled(true);
    $('#chapter-volume').disabled = false;
  }
  try {
    await refreshChapters();
    await refreshBible();
    setStatus('场景已写入定稿；摘要、钩子需重新生成，账本候选需作者确认');
  } catch (error) {
    setStatus(`场景已写入定稿，但界面刷新失败：${error.message}`);
  }
}

// Phase 3：写作戒律模板库
let editingPreceptName = null;

async function refreshPrecepts() {
  const { precepts } = await api('/api/precepts');
  const box = $('#precept-list');
  if (!box) return;
  box.innerHTML = '';
  for (const p of precepts) {
    const row = document.createElement('div');
    row.className = 'relation-row';
    const text = document.createElement('span');
    text.textContent = `📜 ${p.name}（禁忌${(p.constraints || '').split('\n').filter(Boolean).length}条 / 风格${(p.style || '').split('\n').filter(Boolean).length}条）`;
    const btns = document.createElement('span');
    btns.className = 'entity-btns';
    const apply = document.createElement('button');
    apply.className = 'btn small primary';
    apply.textContent = '应用';
    apply.title = '填入上方"禁忌与边界 / 风格与叙事要求"';
    apply.onclick = () => {
      $('#bible-constraints').value = p.constraints || '';
      $('#bible-style').value = p.style || '';
      editingPreceptName = p.name;
      $('#precept-name').value = p.name;
      $('#precept-name').disabled = true;
      $('#precept-constraints').value = p.constraints || '';
      $('#precept-style').value = p.style || '';
      $('#btn-precept-cancel').style.display = '';
      setStatus(`已应用戒律模板：${p.name}（记得点"保存圣经意图"入库）`);
    };
    const del = document.createElement('button');
    del.className = 'btn small danger';
    del.textContent = '×';
    del.title = '删除模板';
    del.onclick = async () => {
      if (!confirm(`删除戒律模板「${p.name}」？`)) return;
      await api(`/api/precepts/${encodeURIComponent(p.name)}`, 'DELETE');
      if (editingPreceptName === p.name) resetPreceptForm();
      refreshPrecepts();
    };
    btns.append(apply, del);
    row.append(text, btns);
    box.append(row);
  }
}

function resetPreceptForm() {
  editingPreceptName = null;
  $('#precept-name').value = '';
  $('#precept-name').disabled = false;
  $('#precept-constraints').value = '';
  $('#precept-style').value = '';
  $('#btn-precept-cancel').style.display = 'none';
}

function renderLedger(entries) {
  const box = $('#ledger-list');
  box.innerHTML = '';
  for (const l of entries) {
    const row = document.createElement('div');
    row.className = 'ledger-row';
    const text = document.createElement('span');
    text.className = 'ledger-text';
    text.textContent = `${l.entity_key}〔${l.kind}〕：${l.state_text} · ${l.source_chapter_title || '来源未知'}${l.source_scene_title ? ` / ${l.source_scene_title}` : ''}${l.source_valid ? '' : '（来源未知、已变更或删除）'}${l.confirmed_at ? ` · ${l.confirmed_at}` : ''}`;
    const btns = document.createElement('span');
    btns.className = 'entity-btns';
    const edit = document.createElement('button');
    edit.className = 'btn small';
    edit.textContent = '编辑';
    edit.title = '载入表单修改';
    edit.onclick = () => {
      $('#ledger-name').value = l.entity_key;
      $('#ledger-kind').value = l.kind;
      $('#ledger-state').value = l.state_text;
    };
    const del = document.createElement('button');
    del.className = 'btn small';
    del.textContent = '×';
    del.title = '删除记录';
    del.onclick = async () => {
      if (!confirm('删除当前账本状态？历史记录会保留。')) return;
      try { await api(`/api/ledger/${l.id}`, 'DELETE'); await refreshBible(); } catch (e) { alert(e.message); }
    };
    btns.append(edit, del);
    row.append(text, btns);
    box.append(row);
  }
}

async function refreshLedgerReview(projectId) {
  const [candidateData, historyData] = await Promise.all([
    api(`/api/ledger/candidates?projectId=${projectId}`),
    api(`/api/ledger/history?projectId=${projectId}`),
  ]);
  if (state.currentProject?.id !== projectId) return;
  const pending = $('#ledger-candidates');
  pending.innerHTML = '';
  for (const candidate of candidateData.candidates.filter((item) => item.status === 'pending')) {
    const row = document.createElement('div');
    row.className = 'ledger-row';
    const text = document.createElement('span');
    text.textContent = `${candidate.entity_key}〔${candidate.kind}〕：${candidate.base_state ?? '（无）'} → ${candidate.state_text} · 来源：${candidate.source_chapter_title || '已删除'}${candidate.source_scene_title ? ` / ${candidate.source_scene_title}` : ''}`;
    const actions = document.createElement('span');
    for (const [label, decision] of [['确认', 'accept'], ['拒绝', 'reject']]) {
      const button = document.createElement('button');
      button.className = 'btn small';
      button.textContent = label;
      button.onclick = async () => {
        if (!confirm(`${label}这条账本候选？`)) return;
        try {
          await api(`/api/ledger/candidates/${candidate.id}/review`, 'POST', { decision });
          await refreshBible();
        } catch (e) { alert(e.message); }
      };
      actions.append(button);
    }
    row.append(text, actions);
    pending.append(row);
  }
  if (!pending.children.length) pending.textContent = '暂无待审候选。';
  const history = $('#ledger-history');
  history.innerHTML = '';
  for (const item of historyData.history) {
    const row = document.createElement('div');
    row.className = 'ledger-row';
    const action = { accepted: '作者确认候选', manual: '人工修改', deleted: '人工删除', legacy: '历史记录（时间及来源未知）' }[item.action] || item.action;
    row.textContent = `${item.confirmed_at} · ${item.entity_key}〔${item.kind}〕：${item.action === 'deleted' ? '已删除' : item.state_text} · ${item.source_chapter_title || '来源未知'}${item.source_scene_title ? ` / ${item.source_scene_title}` : ''}${item.source_valid ? '' : '（来源未知、已变更或删除）'} · ${action}`;
    history.append(row);
  }
  if (!history.children.length) history.textContent = '暂无变更历史。';
}

function startEditEntity(e) {
  editingEntityId = e.id;
  $('#ent-name').value = e.name;
  $('#ent-type').value = e.type || '角色';
  $('#ent-role').value = e.role || '';
  $('#ent-tags').value = e.tags || '';
  $('#ent-info').value = e.info || '';
  $('#ent-reveal-state').value = e.reveal_state || 'unrevealed';
  $('#ent-reveal-hint').value = e.reveal_hint || '';
  if (e.reveal_gate_set && !e.reveal_chapter_id) {
    $('#ent-reveal-chapter').append(new Option('原揭示章节已删除（保持锁定）', 'missing'));
    $('#ent-reveal-chapter').value = 'missing';
  } else {
    $('#ent-reveal-chapter').value = e.reveal_chapter_id ? String(e.reveal_chapter_id) : '';
  }
  $('#btn-entity-save').textContent = '保存修改';
  $('#btn-entity-cancel').style.display = '';
}

function resetEntityForm() {
  editingEntityId = null;
  $('#ent-name').value = '';
  $('#ent-type').value = '角色';
  $('#ent-role').value = '';
  $('#ent-tags').value = '';
  $('#ent-info').value = '';
  $('#ent-reveal-state').value = 'unrevealed';
  $('#ent-reveal-hint').value = '';
  $('#ent-reveal-chapter').value = '';
  $('#btn-entity-save').textContent = '添加实体';
  $('#btn-entity-cancel').style.display = 'none';
}

// 通用 SSE POST：解析 data: 行并回调增量
async function postSSE(path, body, onEvent, signal) {
  await ensureRemoteConsent(body?.model || body?.embedModel);
  const res = await secureFetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) throw new Error('响应流意外中断');
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') return;
      onEvent(JSON.parse(payload));
    }
  }
}

let sceneAbort = null;
let pendingSceneTarget = null;
function currentContextParams(directive = $('#beat-input').value) {
  return {
    projectId: requireProject(),
    chapterId: state.currentChapterId,
    sceneId: $('#context-scene').value ? Number($('#context-scene').value) : null,
    beatId: $('#context-beat').value ? Number($('#context-beat').value) : null,
    directive,
  };
}

function contextQuery(params) {
  return Object.entries(params).filter(([, value]) => value !== null)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
}

function showContextPreview({ text, sources = [], warnings = [], budget }) {
  const summary = sources.map((item) => `· ${item.label}：${item.includedChars}/${item.chars} 字${item.truncated ? '（截断）' : ''}`).join('\n');
  const notices = warnings.map((warning) => `⚠ ${warning}`).join('\n');
  $('#context-preview').textContent = [
    budget ? `资料预算：${budget.used}/${budget.limit} 字符` : '',
    summary ? `来源清单：\n${summary}` : '无可注入的资料。',
    notices,
    `实际注入的故事资料：\n${text || '（空）'}`,
  ].filter(Boolean).join('\n\n');
}

async function generateScene(directive, beatId = null) {
  const d = String(directive || $('#beat-input').value || '').trim();
  if (!d) return alert('请输入场景指令');
  const model = $('#write-model').value || $('#chat-model').value;
  if (!model) return alert('没有可用模型');
  let projectId;
  try { projectId = requireProject(); } catch (e) { return alert(e.message); }
  if (!state.currentChapterId) return alert('请先选择当前写作章节');
  if (sceneAbort) return alert('场景正在生成，请等待完成');
  if (lastSceneText.trim() && !confirm('当前生成结果尚未保存，重新生成将丢弃它。继续吗？')) return;
  if (beatId !== null) {
    $('#context-beat').value = String(beatId);
    $('#beat-input').value = d;
  }
  const selection = currentContextParams(d);
  const chapter = state.chapters.find((c) => c.id === state.currentChapterId);
  pendingSceneTarget = { projectId, chapterId: state.currentChapterId, beatId: selection.beatId };
  $('#scene-target-label').textContent = `生成目标：${chapter?.title || `章节 #${state.currentChapterId}`}（场景草稿）`;

  const out = $('#scene-output');
  const checkOut = $('#scene-check-output');
  out.style.display = '';
  out.textContent = '生成中…';
  checkOut.style.display = 'none';
  checkOut.textContent = '';
  $('#btn-save-scene').style.display = 'none';
  lastSceneText = '';
  sceneAbort = new AbortController();
  const targetWords = Number($('#scene-target-words').value) || 0;
  const slowMotion = !!$('#scene-slowmo')?.checked;
  let savedDraft = null;
  try {
    await postSSE('/api/write/scene', {
      model, projectId, directive: d,
      chapterId: selection.chapterId, beatId: selection.beatId, sceneId: selection.sceneId,
      targetWords, slowMotion, saveTitle: d.slice(0, 60),
      generateCheck: !!$('#scene-check')?.checked, // 生成前后一致性校验
      chainFromLast: false,
    }, (obj) => {
      if (obj.error) throw new Error(obj.error);
      if (obj.savedDraft) savedDraft = obj.savedDraft;
      if (obj.context) showContextPreview({ text: obj.contextText, sources: obj.context, warnings: obj.warnings, budget: obj.budget });
      if (obj.check) {
        checkOut.style.display = '';
        checkOut.textContent += `${checkOut.textContent ? '\n\n' : ''}生成后一致性校验：\n${obj.check}`;
      }
      if (obj.type === 'length_check' && obj.length?.target) {
        const length = obj.length;
        checkOut.style.display = '';
        checkOut.textContent += `${checkOut.textContent ? '\n\n' : ''}实际 ${length.actual} 字，目标 ${length.target} 字。${length.belowTarget ? `未达目标${length.short ? `，且不足 80%（${length.minimum} 字）` : ''}；可保存后继续编辑补写，或接受当前长度。` : '已达到目标。'}`;
      }
      if (obj.warning) {
        checkOut.style.display = '';
        checkOut.textContent += `${checkOut.textContent ? '\n\n' : ''}提示：${obj.warning}`;
      }
      if (obj.content) {
        if (out.textContent === '生成中…') out.textContent = '';
        lastSceneText += obj.content;
        out.textContent = lastSceneText;
      }
    }, sceneAbort.signal);
    if (lastSceneText.trim()) $('#btn-save-scene').style.display = '';
    else out.textContent = '（模型未返回内容）';
  } catch (e) {
    if (lastSceneText.trim()) {
      out.textContent = lastSceneText;
      checkOut.style.display = '';
      checkOut.textContent += `${checkOut.textContent ? '\n\n' : ''}生成未完成：${e.message}。可手动保存已有内容为草稿。`;
      $('#btn-save-scene').style.display = '';
    } else if (e.name !== 'AbortError') {
      out.textContent = `出错：${e.message}`;
    }
  } finally {
    sceneAbort = null;
  }
  if (savedDraft) {
    lastSceneText = '';
    pendingSceneTarget = null;
    $('#btn-save-scene').style.display = 'none';
    try {
      if (state.currentChapterId === savedDraft.chapter_id) await refreshSceneDrafts();
      setStatus(savedDraft.generation_status === 'interrupted' ? '生成中断，已有内容已保存为场景草稿' : '生成内容已保存为场景草稿，尚未写入定稿');
    } catch (error) {
      setStatus(`场景草稿已保存，但刷新失败：${error.message}`);
    }
  }
}

// ---------- 书稿分析 ----------
function requireProject() {
  if (!state.currentProject) throw new Error('请先在左侧创建或选择一个作品');
  return state.currentProject.id;
}

async function runAnalysis(fn) {
  const out = $('#analysis-output');
  switchTab('analysis');
  out.textContent = '分析中…（视模型大小可能需要几十秒）';
  try {
    out.textContent = await fn();
  } catch (e) {
    out.textContent = `出错：${e.message}`;
  }
}

async function refreshContinuityAudits() {
  const projectId = requireProject();
  const { audits } = await api(`/api/analyze/continuity-audits?projectId=${projectId}`);
  if (state.currentProject?.id !== projectId) return;
  const box = $('#audit-history');
  box.innerHTML = '';
  if (!audits.length) box.textContent = '暂无审计记录。';
  const labels = [['model', '模型发现（未核实）'], ['confirmed', '作者确认'], ['resolved', '已处理'], ['false_positive', '误报']];
  for (const audit of audits) {
    const item = document.createElement('div');
    item.className = 'scene-draft';
    const header = document.createElement('div');
    header.textContent = `${audit.created_at} · ${audit.chapters.map((chapter) => chapter.title).join('、')}${audit.stale ? ' · 来源已变化，报告可能过期' : ''}`;
    const report = document.createElement('pre');
    report.textContent = audit.report;
    item.append(header, report);
    for (const finding of audit.findings) {
      const row = document.createElement('div');
      row.className = 'row wrap';
      const description = document.createElement('span');
      description.textContent = `${finding.description}${finding.chapterIds.length ? `（章节 ID：${finding.chapterIds.join('、')}）` : ''}`;
      const select = document.createElement('select');
      for (const [value, label] of labels) select.append(new Option(label, value));
      select.value = finding.status;
      const save = document.createElement('button');
      save.className = 'btn small';
      save.textContent = '保存处理状态';
      save.onclick = async () => {
        save.disabled = true;
        try {
          await api(`/api/analyze/continuity-findings/${finding.id}`, 'PUT', { status: select.value });
          await refreshContinuityAudits();
        } catch (error) { alert(error.message); } finally { save.disabled = false; }
      };
      row.append(description, select, save);
      item.append(row);
    }
    box.append(item);
  }
}

async function loadReminderSettings() {
  const projectId = requireProject();
  const { settings } = await api(`/api/analyze/reminder-settings?projectId=${projectId}`);
  if (state.currentProject?.id !== projectId) return;
  $('#reminder-threshold').value = String(settings.threshold);
  $('#reminder-excluded').value = settings.excluded.join('，');
  state.reminderProjectId = projectId;
}

// ---------- 语义检索 ----------
async function doSearch() {
  const out = $('#search-results');
  const query = $('#search-query').value.trim();
  const embedModel = $('#embed-model').value;
  if (!query) return alert('请输入检索内容');
  out.textContent = '检索中…';
  try {
    const { results } = await api('/api/rag/search', 'POST', {
      projectId: requireProject(), query, embedModel, topK: 6,
    });
    if (!results.length) {
      out.textContent = '没有命中结果。如果是首次使用，请先点击"重建当前作品索引"。';
      return;
    }
    out.innerHTML = '';
    for (const r of results) {
      const div = document.createElement('div');
      div.className = 'hit';
      const score = document.createElement('span');
      score.className = 'hit-score';
      score.textContent = `相似度 ${(r.score ?? 0).toFixed(3)}`;
      const title = document.createElement('div');
      title.className = 'hit-title';
      title.textContent = `📖 ${r.chapter_title}`;
      const body = document.createElement('div');
      body.textContent = r.content;
      div.append(score, title, body);
      div.onclick = () => openChapter(r.chapter_id);
      out.append(div);
    }
  } catch (e) {
    out.textContent = `出错：${e.message}`;
  }
}

async function doReindex() {
  const st = $('#index-status');
  st.textContent = '索引中…';
  try {
    const r = await api('/api/rag/index', 'POST', {
      projectId: requireProject(),
      embedModel: $('#embed-model').value,
    });
    st.textContent = `已索引 ${r.chapters} 章 / ${r.chunks} 个语义块`;
  } catch (e) {
    st.textContent = `出错：${e.message}`;
  }
}

// ---------- 保存 / 聊天发送 ----------
let indexWatchToken = 0;
function watchAutoIndex(chapterId) {
  const token = ++indexWatchToken;
  const check = async () => {
    if (token !== indexWatchToken || state.currentChapterId !== chapterId) return;
    try {
      const result = await api(`/api/chapters/${chapterId}/index-status`);
      if (token !== indexWatchToken || state.currentChapterId !== chapterId) return;
      if (result.status === 'failed') setStatus(`章节已保存，但自动索引失败：${result.error}`);
      else if (result.status === 'pending' || result.status === 'running') setTimeout(check, 2000);
    } catch (error) {
      setStatus(`章节已保存，但索引状态读取失败：${error.message}`);
    }
  };
  setTimeout(check, 3200);
}

async function saveCurrent() {
  if (!state.currentChapterId) return;
  if (state.sceneCommitBusy) { setStatus('正在提交场景，请稍候'); return; }
  if (chapterSavePromise) {
    await chapterSavePromise;
    if (chapterDirty()) return saveCurrent();
    return;
  }
  chapterSavePromise = (async () => {
    try {
    const chapterId = state.currentChapterId;
    const rawVolume = $('#chapter-volume').value;
    const volume = rawVolume.trim();
    const saved = {
      title: $('#chapter-title').value,
      content: $('#chapter-content').value,
      volume,
      expectedContent: state.chapterSnapshot?.content,
      expectedTitle: state.chapterSnapshot?.title,
      expectedVolume: state.chapterSnapshot?.volume,
    };
    const result = await api(`/api/chapters/${chapterId}`, 'PUT', saved);
    if (state.currentChapterId === chapterId) {
      state.chapterSnapshot = { title: saved.title, content: saved.content, volume: saved.volume };
      if ($('#chapter-volume').value === rawVolume) $('#chapter-volume').value = volume;
    }
    setStatus(`已保存 ${new Date().toLocaleTimeString()}${volume ? `〔${volume}〕` : ''}${chapterDirty() ? ' · 后续修改尚未保存' : ''}`);
    if (state.currentChapterId === chapterId && chapterDirty()) queueChapterSave();
    if (result.indexScheduled) watchAutoIndex(chapterId);
    refreshChapters().catch((error) => setStatus(`章节已保存，但列表刷新失败：${error.message}`));
  } catch (e) {
    setStatus(`保存失败，编辑仍未保存：${e.message}`);
  }
  })();
  try { await chapterSavePromise; } finally { chapterSavePromise = null; }
}

function queueChapterSave() {
  if (!state.currentChapterId || !chapterDirty()) return;
  setStatus('章节尚未保存，将在停顿后自动保存');
  clearTimeout(chapterSaveTimer);
  chapterSaveTimer = setTimeout(() => saveCurrent(), 2000);
}

async function sendFromInput() {
  const input = $('#chat-input');
  const text = input.value.trim();
  if (!text) return;
  try { await ensureRemoteConsent($('#chat-model').value); }
  catch (error) { alert(error.message); return; }
  input.value = '';
  const messages = [];
  // 可选：把故事圣经上下文包作为 system 消息注入
  if ($('#chat-bible-inject')?.checked && state.currentProject) {
    try {
      const { text: pkg } = await api(`/api/context/package?${contextQuery(currentContextParams(text))}`);
      if (pkg) messages.push({ role: 'system', content: pkg });
    } catch (e) {
      input.value = text;
      alert(`上下文加载失败，消息未发送：${e.message}`);
      return;
    }
  }
  messages.push({ role: 'user', content: text });
  await sendChatFlow(messages);
}

// ---------- 事件绑定与初始化 ----------
let pendingWorkPackage = null;
let workPackageSequence = 0;
const MAX_WORK_PACKAGE_BYTES = 25 * 1024 * 1024;

function resetWorkPackageImport() {
  workPackageSequence++;
  pendingWorkPackage = null;
  $('#backup-file').value = '';
  $('#backup-preview').innerHTML = '';
  $('#btn-backup-import').disabled = true;
}

async function refreshBackupProjects() {
  const { projects } = await api('/api/projects');
  const list = $('#backup-project-list');
  list.innerHTML = '';
  $('#backup-select-all').checked = true;
  for (const project of projects) {
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    const text = document.createElement('span');
    checkbox.type = 'checkbox';
    checkbox.value = String(project.id);
    checkbox.checked = true;
    checkbox.onchange = () => {
      const boxes = [...list.querySelectorAll('input[type="checkbox"]')];
      $('#backup-select-all').checked = boxes.every((box) => box.checked);
    };
    text.textContent = ` ${project.name}（${project.chapter_count} 章）`;
    label.append(checkbox, text);
    list.append(label);
  }
  if (!projects.length) list.textContent = '当前没有作品。';
}

function selectSettingsTab(tab) {
  for (const name of ['llm', 'backup', 'export']) {
    const selected = name === tab;
    $(`#settings-tab-${name}`).classList.toggle('active', selected);
    $(`#settings-tab-${name}`).setAttribute('aria-selected', String(selected));
    $(`#settings-${name}`).hidden = !selected;
  }
  if (tab === 'backup') {
    return refreshBackupProjects().catch((error) => { $('#backup-status').textContent = `加载作品失败：${error.message}`; });
  }
  if (tab === 'export') {
    return refreshExportProjects().catch((error) => { $('#export-status').textContent = `加载作品失败：${error.message}`; });
  }
}

async function refreshExportProjects() {
  const { projects } = await api('/api/projects');
  const select = $('#export-project');
  const previous = Number(select.value) || state.currentProject?.id || 0;
  select.innerHTML = '';
  select.append(new Option('请选择作品…', ''));
  for (const project of projects) {
    select.append(new Option(`${project.name}（${project.chapter_count} 章）`, String(project.id)));
  }
  select.value = projects.some((project) => project.id === previous) ? String(previous) : '';
  $('#btn-export-epub').disabled = !select.value;
  $('#export-status').textContent = select.value ? '已选择作品，可下载 EPUB。' : '请选择要导出的作品。';
}

function downloadFilename(headers, fallback) {
  const disposition = headers.get('Content-Disposition') || '';
  const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  if (encoded) {
    try { return decodeURIComponent(encoded[1]); } catch { /* 使用普通文件名 */ }
  }
  const plain = disposition.match(/filename="([^"]+)"/i);
  return plain?.[1] || fallback;
}

async function downloadEpub() {
  const projectId = Number($('#export-project').value);
  if (!Number.isSafeInteger(projectId) || projectId <= 0) {
    $('#export-status').textContent = '请先选择要导出的作品。';
    return;
  }
  const button = $('#btn-export-epub');
  button.disabled = true;
  $('#export-status').textContent = '正在生成 EPUB，请稍候……';
  try {
    const response = await secureFetch('/api/exports/epub', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId,
        author: $('#export-author').value.trim(),
        includeToc: $('#export-toc').checked,
        groupByVolume: $('#export-volume').checked,
      }),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result.error || `HTTP ${response.status}`);
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = downloadFilename(response.headers, '作品.epub');
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    $('#export-status').textContent = `EPUB 已生成：${link.download}。请确认浏览器已保存文件。`;
  } catch (error) {
    $('#export-status').textContent = `导出失败：${error.message}`;
  } finally {
    button.disabled = !$('#export-project').value;
  }
}

async function downloadWorkPackage() {
  const ids = [...$('#backup-project-list').querySelectorAll('input[type="checkbox"]:checked')].map((box) => Number(box.value));
  if (!ids.length) { $('#backup-status').textContent = '请至少选择一部作品。'; return; }
  const button = $('#btn-backup-export');
  button.disabled = true;
  $('#backup-status').textContent = '正在准备备份……';
  try {
    const response = await secureFetch('/api/work-packages/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectIds: ids }),
    });
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result.error || `HTTP ${response.status}`);
    }
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = `arctura-studio-works-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    $('#backup-status').textContent = '作品包已交给浏览器下载，请确认文件已保存并妥善保管。';
  } catch (error) {
    $('#backup-status').textContent = `备份失败：${error.message}`;
  } finally { button.disabled = false; }
}

async function previewSelectedWorkPackage() {
  const sequence = ++workPackageSequence;
  pendingWorkPackage = null;
  $('#backup-preview').innerHTML = '';
  $('#btn-backup-import').disabled = true;
  const file = $('#backup-file').files[0];
  if (!file) { $('#backup-status').textContent = ''; return; }
  if (file.size > MAX_WORK_PACKAGE_BYTES) {
    $('#backup-status').textContent = '作品包超过 25 MiB，请分批备份或使用整库快照。';
    return;
  }
  $('#backup-status').textContent = '正在校验并预览……';
  try {
    let bundle;
    try { bundle = JSON.parse(await file.text()); } catch { throw new Error('文件不是有效的 JSON 作品包'); }
    const preview = await api('/api/work-packages/preview', 'POST', { bundle });
    if (sequence !== workPackageSequence) return;
    const list = $('#backup-preview');
    for (const work of preview.works) {
      const label = document.createElement('label');
      const checkbox = document.createElement('input');
      const text = document.createElement('span');
      checkbox.type = 'checkbox';
      checkbox.value = String(work.index);
      checkbox.checked = true;
      const conflict = work.identityConflict ? '同一作品已存在，将创建副本' :
        work.nameConflict ? '仅名称相同，将重命名导入' : '新作品';
      text.textContent = ` ${work.name}（${work.chapters} 章；${conflict}）`;
      label.append(checkbox, text);
      list.append(label);
    }
    pendingWorkPackage = bundle;
    $('#btn-backup-import').disabled = false;
    $('#backup-status').textContent = `校验通过，共 ${preview.works.length} 部作品；取消勾选可跳过。`;
  } catch (error) {
    if (sequence === workPackageSequence) $('#backup-status').textContent = `预览失败：${error.message}`;
  }
}

async function importSelectedWorkPackage() {
  const indexes = [...$('#backup-preview').querySelectorAll('input[type="checkbox"]:checked')].map((box) => Number(box.value));
  if (!pendingWorkPackage || !indexes.length) { $('#backup-status').textContent = '请先预览并至少选择一部作品。'; return; }
  const bundle = pendingWorkPackage;
  const sequence = workPackageSequence;
  const button = $('#btn-backup-import');
  button.disabled = true;
  $('#backup-status').textContent = '正在导入……';
  let works;
  try {
    ({ works } = await api('/api/work-packages/import', 'POST', { bundle, indexes }));
  } catch (error) {
    if (sequence === workPackageSequence) {
      $('#backup-status').textContent = `导入结果未确认：${error.message}；请刷新作品列表核对后再重试。`;
      button.disabled = false;
    }
    return;
  }
  const message = `已导入 ${works.length} 部作品；请检查书稿并重建向量索引。`;
  setStatus(message);
  if (sequence === workPackageSequence) {
    resetWorkPackageImport();
    $('#backup-status').textContent = message;
  }
  try {
    await refreshProjects();
    await refreshBackupProjects();
  } catch (error) {
    setStatus(`${message} 列表刷新失败：${error.message}；请刷新页面。`);
    if (sequence + 1 === workPackageSequence) $('#backup-status').textContent = `${message} 列表刷新失败：${error.message}`;
  }
}

function bindEvents() {
  if (typeof window !== 'undefined') window.addEventListener('beforeunload', (event) => {
    if (chapterDirty() || chapterSavePromise || bibleDirty() || bibleSavePromise || state.sceneEdits.size || sceneSavePromises.size || lastSceneText.trim()) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  $('#chapter-view-mode').onchange = () => refreshChapters().catch((e) => alert(e.message));
  $('#btn-new-project').onclick = async () => {
    const name = prompt('新作品名称：');
    if (!name?.trim()) return;
    try {
      await api('/api/projects', 'POST', { name: name.trim() });
      await refreshProjects();
    } catch (e) { alert(e.message); }
  };

  $('#btn-new-chapter').onclick = async () => {
    if (!state.currentProject) return alert('请先创建或选择一个作品');
    const title = prompt('章节标题：') || '未命名章节';
    try {
      await api(`/api/projects/${state.currentProject.id}/chapters`, 'POST', { title, content: '' });
      await refreshChapters();
    } catch (e) { alert(e.message); }
  };

  $('#btn-save').onclick = saveCurrent;
  $('#btn-versions').onclick = () => showChapterVersions().catch((error) => alert(error.message));
  $('#btn-delete-chapter').onclick = async () => {
    if (!state.currentChapterId) return;
    if (!confirm('确定删除当前章节及其全部场景草稿？相关节拍将变为未分配。此操作不可恢复。')) return;
    const deletedChapterId = state.currentChapterId;
    await api(`/api/chapters/${deletedChapterId}`, 'DELETE');
    for (const [id, edit] of state.sceneEdits) if (edit.chapterId === deletedChapterId) state.sceneEdits.delete(id);
    state.currentChapterId = null;
    closeEditor();
    await refreshChapters();
  };

  $('#chapter-content').addEventListener('input', () => { updateCharCount(); queueChapterSave(); });
  $('#chapter-title').addEventListener('input', queueChapterSave);
  $('#chapter-volume').addEventListener('input', queueChapterSave);
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (state.currentChapterId) saveCurrent();
    }
  });

  for (const b of document.querySelectorAll('.tab')) b.onclick = () => switchTab(b.dataset.tab);
  for (const b of document.querySelectorAll('.btn.act[data-act]')) b.onclick = () => runAction(b.dataset.act);

  $('#btn-send').onclick = sendFromInput;
  $('#chat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendFromInput(); }
  });
  $('#btn-clear-chat').onclick = () => { $('#chat-log').innerHTML = ''; };

  $('#btn-book-summary').onclick = () => runAnalysis(async () => {
    const d = await api('/api/analyze/summary/book', 'POST', {
      projectId: requireProject(), model: $('#analyze-model').value,
    });
    return `══ 全书概要 ══\n\n${d.overview}\n\n══ 各章摘要 ══\n\n${d.chapterSummaries.join('\n\n')}`;
  });

  $('#btn-chapter-summary').onclick = () => runAnalysis(async () => {
    if (!state.currentChapterId) throw new Error('请先打开一个章节');
    const d = await api('/api/analyze/summary/chapter', 'POST', {
      chapterId: state.currentChapterId, model: $('#analyze-model').value,
    });
    return `${d.summary}\n\n章末钩子建议（${d.hook_type}，请核对后手动填写）：\n${d.hook}`;
  });

  $('#btn-characters').onclick = () => runAnalysis(async () => {
    const d = await api('/api/analyze/characters', 'POST', {
      projectId: requireProject(), model: $('#analyze-model').value,
    });
    return `已提取/更新 ${d.count} 个人物档案。\n\n` +
      d.entities.map((e) => `【${e.name}】${e.type || ''}${e.role ? `·${e.role}` : ''}：${[e.info, e.ai_info].filter(Boolean).join(' | ')}`).join('\n\n');
  });

  $('#btn-show-characters').onclick = () => runAnalysis(async () => {
    const d = await api(`/api/analyze/characters?projectId=${requireProject()}`);
    if (!d.entities.length) return '暂无人物档案，请先点击"提取人物档案"。';
    return d.entities.map((e) => `【${e.name}】${e.type || ''}${e.role ? `·${e.role}` : ''}${e.is_hidden ? '【隐藏】' : ''}：${[e.info, e.ai_info].filter(Boolean).join(' | ')}`).join('\n\n');
  });

  $('#btn-consistency').onclick = () => runAnalysis(async () => {
    const d = await api('/api/analyze/consistency', 'POST', {
      projectId: requireProject(), model: $('#analyze-model').value,
    });
    return d.report;
  });

  // Phase 2：跨章防漂移审计（勾选章节=审计区间，未勾选=全书）
  $('#btn-continuity-audit').onclick = () => runAnalysis(async () => {
    const chapterIds = [...state.checkedChapters];
    const d = await api('/api/analyze/continuity-audit', 'POST', {
      projectId: requireProject(), model: $('#analyze-model').value, chapterIds,
    });
    try { await refreshContinuityAudits(); }
    catch (error) { throw new Error(`审计已保存，但历史刷新失败：${error.message}`); }
    return `══ 跨章审计（${chapterIds.length ? `已勾选 ${chapterIds.length} 章` : '全书'}）══\n\n${d.report}`;
  });
  $('#btn-audit-history').onclick = async () => {
    try { await refreshContinuityAudits(); } catch (error) { alert(error.message); }
  };
  $('#btn-reminder-load').onclick = async () => {
    try { await loadReminderSettings(); } catch (error) { alert(error.message); }
  };
  $('#btn-reminder-run').onclick = async () => {
    try {
      const projectId = requireProject();
      if (state.reminderProjectId !== projectId) {
        await loadReminderSettings();
        $('#reminder-output').textContent = '已载入当前作品的提醒配置，请核对后再次点击保存并查看。';
        return;
      }
      const threshold = Number($('#reminder-threshold').value);
      const excluded = $('#reminder-excluded').value.split(/[,，\n]/).map((value) => value.trim()).filter(Boolean);
      await api('/api/analyze/reminder-settings', 'PUT', { projectId, threshold, excluded });
      const suffix = state.currentChapterId ? `&asOfChapterId=${state.currentChapterId}` : '';
      const data = await api(`/api/analyze/reminders?projectId=${projectId}${suffix}`);
      if (state.currentProject?.id !== projectId) return;
      $('#reminder-output').textContent = [
        ...data.reminders.map((item) => `${item.name}〔${item.kind}〕：自「${item.sourceChapterTitle}」后 ${item.chaptersSince} 章未更新记录；状态：${item.state}`),
        ...data.warnings.map((warning) => `⚠ ${warning}`),
      ].join('\n') || '没有达到阈值的已记录元素。';
    } catch (error) { $('#reminder-output').textContent = `提醒失败：${error.message}`; }
  };

  $('#btn-search').onclick = doSearch;
  $('#search-query').addEventListener('keydown', (e) => { if (e.key === 'Enter') doSearch(); });
  $('#btn-reindex').onclick = doReindex;

  // ---------- 故事圣经 ----------
  const reRenderEntities = () => renderEntities(state.bibleEntities || []);
  $('#entity-type-filter').onchange = reRenderEntities;
  $('#entity-search').oninput = reRenderEntities;
  $('#btn-refresh-bible').onclick = () => refreshBible().catch((e) => alert(e.message));

  $('#btn-save-bible').onclick = async () => {
    if (bibleSavePromise) return;
    try {
      const projectId = requireProject();
      if (!state.bibleSnapshot) throw new Error('故事圣经尚未加载，请先刷新');
      const values = bibleValues();
      bibleRefreshSequence++;
      bibleSavePromise = api('/api/bible', 'PUT', { projectId, ...values, expected: state.bibleSnapshot });
      await bibleSavePromise;
      if (state.currentProject?.id === projectId) state.bibleSnapshot = values;
      $('#bible-status').textContent = bibleDirty() ? '已保存；之后的修改仍未保存' : `已保存 ${new Date().toLocaleTimeString()}`;
    } catch (e) { alert(e.message); } finally { bibleSavePromise = null; }
  };

  $('#btn-entity-save').onclick = async () => {
    const name = $('#ent-name').value.trim();
    if (!name) return alert('实体名称不能为空');
    try {
      const payload = {
        name,
        type: $('#ent-type').value,
        role: $('#ent-role').value.trim(),
        tags: $('#ent-tags').value.trim(),
        info: $('#ent-info').value.trim(),
        reveal_state: $('#ent-reveal-state').value,
        reveal_hint: $('#ent-reveal-hint').value.trim(),
      };
      if ($('#ent-reveal-chapter').value !== 'missing') {
        payload.reveal_chapter_id = $('#ent-reveal-chapter').value ? Number($('#ent-reveal-chapter').value) : null;
      }
      if (editingEntityId) await api(`/api/entities/${editingEntityId}`, 'PUT', payload);
      else await api('/api/entities', 'POST', { projectId: requireProject(), ...payload });
      resetEntityForm();
      await refreshBible();
    } catch (e) { alert(e.message); }
  };
  $('#btn-entity-cancel').onclick = resetEntityForm;

  $('#btn-add-relation').onclick = async () => {
    try {
      await api('/api/relations', 'POST', {
        projectId: requireProject(),
        from: Number($('#rel-from').value),
        to: Number($('#rel-to').value),
        rel_type: $('#rel-type').value.trim(),
        note: $('#rel-note').value.trim(),
      });
      $('#rel-type').value = '';
      $('#rel-note').value = '';
      await refreshBible();
    } catch (e) { alert(e.message); }
  };

  $('#btn-add-beat').onclick = async () => {
    const directive = $('#beat-input').value.trim();
    if (!directive) return alert('请输入场景指令');
    if (!state.currentChapterId) return alert('请先选择章节');
    try {
      const intensity = Number($('#beat-intensity')?.value) || 0;
      await api('/api/beats', 'POST', { projectId: requireProject(), chapter_id: state.currentChapterId, directive, intensity });
      $('#beat-input').value = '';
      await refreshBible();
    } catch (e) { alert(e.message); }
  };
  $('#beat-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#btn-add-beat').click(); });

  $('#btn-refresh-hooks')?.addEventListener('click', refreshHookChart);
  $('#btn-add-scene-draft').onclick = async () => {
    if (!state.currentChapterId) return alert('请先选择章节');
    const chapterId = state.currentChapterId;
    try {
      await api(`/api/chapters/${chapterId}/scenes`, 'POST', { title: '未命名场景', content: '' });
      await refreshSceneDrafts();
      setStatus('空白场景草稿已创建，章节定稿未修改');
    } catch (e) { alert(e.message); }
  };
  $('#btn-gen-scene').onclick = () => generateScene('');
  $('#btn-save-scene').onclick = async () => {
    if (!lastSceneText.trim() || !pendingSceneTarget) return;
    try {
      const title = `AI草稿 ${new Date().toLocaleString()}`;
      const target = pendingSceneTarget;
      await api(`/api/chapters/${target.chapterId}/scenes`, 'POST', {
        title, content: lastSceneText, beat_id: target.beatId,
      });
      $('#btn-save-scene').style.display = 'none';
      lastSceneText = '';
      pendingSceneTarget = null;
      $('#scene-output').style.display = 'none';
      $('#scene-target-label').textContent = '';
      setStatus('场景草稿已保存；章节定稿和节拍状态未修改');
      if (state.currentChapterId === target.chapterId && state.currentProject?.id === target.projectId) {
        try { await refreshSceneDrafts(); }
        catch (e) { alert(`草稿已保存，但列表刷新失败：${e.message}`); }
      }
    } catch (e) { alert(e.message); }
  };

  $('#btn-ledger-add').onclick = async () => {
    const name = $('#ledger-name').value.trim();
    if (!name) return alert('请输入对象名称（人物/物品/伏笔）');
    try {
      await api('/api/ledger', 'POST', {
        projectId: requireProject(),
        name,
        kind: $('#ledger-kind').value,
        state: $('#ledger-state').value.trim(),
        chapterId: state.currentChapterId,
        sceneId: $('#context-scene').value ? Number($('#context-scene').value) : null,
      });
      $('#ledger-state').value = '';
      await refreshBible();
      setStatus(`账本已更新：${name}`);
    } catch (e) { alert(e.message); }
  };

  $('#btn-preview-context').onclick = async () => {
    try {
      const params = currentContextParams();
      showContextPreview(await api(`/api/context/package?${contextQuery(params)}`));
    } catch (e) { $('#context-preview').textContent = `出错：${e.message}`; }
  };

  $('#btn-ledger-refresh').onclick = async () => {
    try { await refreshLedgerReview(requireProject()); } catch (e) { alert(e.message); }
  };
  $('#btn-ledger-propose').onclick = async () => {
    try {
      const projectId = requireProject();
      const chapterId = state.currentChapterId;
      const sceneId = $('#context-scene').value ? Number($('#context-scene').value) : null;
      if (!chapterId) return alert('请先选择来源章节');
      if ((sceneId && state.sceneEdits.has(sceneId)) || (!sceneId && chapterDirty())) {
        return alert('来源有未保存修改，请先保存后再生成候选');
      }
      const model = $('#write-model').value || $('#chat-model').value;
      if (!model) return alert('请选择模型');
      if (!confirm('将已保存的来源正文（最多 12000 字）和可用前情发送给所选模型；仅生成待审候选。继续吗？')) return;
      const result = await api('/api/ledger/propose', 'POST', { projectId, chapterId, sceneId, model });
      await refreshLedgerReview(projectId);
      if (state.currentChapterId === chapterId) await refreshSceneDrafts();
      setStatus(`生成 ${result.candidates.length} 条待审候选，账本未修改`);
    } catch (e) {
      try { await refreshSceneDrafts(); } catch (refreshError) { setStatus(`候选更新后刷新失败：${refreshError.message}`); }
      alert(e.message);
    }
  };

  // Phase 2：统稿勾选章节（四支柱缝合 → 存为新章节）
  $('#btn-stitch-chapter').onclick = async () => {
    const chapterIds = [...state.checkedChapters];
    if (chapterIds.length < 2) return alert('请先在左侧章节列表勾选至少 2 章');
    if (!confirm(`将按书稿实际顺序统稿已勾选的 ${chapterIds.length} 章为一章，是否继续？`)) return;
    try {
      setStatus('统稿中…（视模型大小可能需要几十秒）');
      const title = prompt('统稿章节标题：', '统稿章节');
      if (title === null) { setStatus('已取消'); return; }
      const d = await api('/api/write/stitch-chapter', 'POST', {
        model: $('#write-model').value || $('#chat-model').value,
        projectId: requireProject(),
        chapterIds,
        title: title.trim() || '统稿章节',
      });
      state.checkedChapters.clear();
      await refreshChapters();
      if (d.chapter?.id) await openChapter(d.chapter.id);
      setStatus(`统稿完成：《${d.chapter?.title || '统稿章节'}》`);
    } catch (e) {
      setStatus(`统稿失败：${e.message}`);
      alert(e.message);
    }
  };

  // Phase 3：写作戒律模板库
  $('#btn-precept-save').onclick = async () => {
    const name = $('#precept-name').value.trim();
    if (!name) return alert('请输入模板名称');
    try {
      await api('/api/precepts', 'POST', {
        name,
        constraints: $('#precept-constraints').value,
        style: $('#precept-style').value,
      });
      resetPreceptForm();
      await refreshPrecepts();
      setStatus(`戒律模板已保存：${name}`);
    } catch (e) { alert(e.message); }
  };
  $('#btn-precept-cancel').onclick = resetPreceptForm;

  // 模型选择持久化（A+B）：localStorage 本机主存 + settings 表跨浏览器兜底
  // embed_model 额外触发章节保存后自动索引生效
  const persistModelChoice = async (sel, key, msg) => {
    try {
      await ensureRemoteConsent(sel.value);
      await api('/api/settings', 'PUT', { [key]: sel.value });
      try { localStorage.setItem(`model:${sel.id}`, sel.value); } catch { /* 忽略 */ }
      sel.dataset.confirmedValue = sel.value;
      if (msg) setStatus(msg);
    } catch (e) {
      sel.value = sel.dataset.confirmedValue || '';
      alert(e.message);
      await refreshModels();
    }
  };
  $('#chat-model').onchange = () => persistModelChoice($('#chat-model'), 'chat_model');
  $('#analyze-model').onchange = () => persistModelChoice($('#analyze-model'), 'analyze_model');
  $('#write-model').onchange = () => persistModelChoice($('#write-model'), 'write_model');
  $('#embed-model').onchange = () => persistModelChoice($('#embed-model'), 'embed_model', '已保存向量模型设置（章节保存后将自动索引）');

  // ---------- LLM 设置弹窗（远程 Provider） ----------
  $('#btn-open-settings').onclick = async () => {
    $('#settings-overlay').style.display = 'flex';
    selectSettingsTab('llm');
    try {
      $('#local-only').checked = (await api('/api/settings')).settings.local_only;
      await refreshProviders();
    } catch (e) { $('#provider-status').textContent = `加载失败：${e.message}`; }
  };
  $('#local-only').onchange = async (event) => {
    try {
      await api('/api/settings', 'PUT', { local_only: event.target.checked });
      await refreshModels();
      if (event.target.checked) {
        const embedModel = $('#embed-model').value;
        await api('/api/settings', 'PUT', { embed_model: embedModel });
        try { localStorage.setItem('model:embed-model', embedModel); } catch { /* 忽略 */ }
      }
    } catch (error) {
      event.target.checked = !event.target.checked;
      alert(error.message);
    }
  };
  const closeSettings = () => {
    $('#settings-overlay').style.display = 'none';
    resetProviderForm();
    resetWorkPackageImport();
  };
  $('#btn-close-settings').onclick = closeSettings;
  $('#settings-overlay').onclick = (e) => { if (e.target.id === 'settings-overlay') closeSettings(); };
  $('#settings-tab-llm').onclick = () => selectSettingsTab('llm');
  $('#settings-tab-backup').onclick = () => selectSettingsTab('backup');
  $('#settings-tab-export').onclick = () => selectSettingsTab('export');
  $('#export-project').onchange = () => {
    $('#btn-export-epub').disabled = !$('#export-project').value;
    $('#export-status').textContent = $('#export-project').value ? '已选择作品，可下载 EPUB。' : '请选择要导出的作品。';
  };
  $('#btn-export-epub').onclick = downloadEpub;
  $('#backup-select-all').onchange = (event) => {
    for (const box of $('#backup-project-list').querySelectorAll('input[type="checkbox"]')) box.checked = event.target.checked;
  };
  $('#btn-backup-export').onclick = downloadWorkPackage;
  $('#backup-file').onchange = previewSelectedWorkPackage;
  $('#btn-backup-import').onclick = importSelectedWorkPackage;
  $('#btn-provider-save').onclick = saveProvider;
  $('#btn-provider-cancel').onclick = resetProviderForm;
  $('#btn-add-manual-model').onclick = () => {
    const pid = $('#manual-model-provider').value;
    const names = $('#manual-model-input').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    if (!pid) { alert('请先在左侧下拉框选择一个 Provider'); return; }
    if (!names.length) return;
    if (!manualModels.has(Number(pid))) manualModels.set(Number(pid), []);
    for (const n of names) if (!manualModels.get(Number(pid)).includes(n)) manualModels.get(Number(pid)).push(n);
    $('#manual-model-input').value = '';
    refreshModels().catch(() => {});
    $('#provider-status').textContent = '已添加手动模型（本次会话有效）';
  };
}

(async function init() {
  bindEvents();
  try {
    await refreshModels();
    await refreshProjects();
  } catch (e) {
    setStatus(`初始化失败：${e.message}`);
  }
})();