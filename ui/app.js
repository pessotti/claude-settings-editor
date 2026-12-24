const { invoke } = window.__TAURI__.core;

const ALL = 'Todas';
const EXTRA = 'Outras chaves no arquivo';
const DOCS_PAGE = 'https://code.claude.com/docs/en/settings-reference';
const KIND_LABELS = { boolean: 'Boolean', enum: 'enum', string: 'string', text: 'string', number: 'number', stringArray: 'array', json: 'JSON', none: 'via chave pai' };
const UNSET = 'não definido';

const state = {
  settings: [],
  extras: [],
  sections: [],
  byKey: new Map(),
  anchors: new Map(),
  paths: null,
  projects: [],
  files: [],
  file: null,
  orig: {},
  work: {},
  exists: true,
  fileError: null,
  refWarning: null,
  section: ALL,
  query: '',
  filter: 'all',
  showOut: false,
  open: new Set(),
  message: '',
};

const $ = (selector) => document.querySelector(selector);

function h(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === false || value == null) continue;
    if (name === 'html') node.innerHTML = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? '' : value);
  }
  node.append(...kids.flat(Infinity).filter((kid) => kid != null && kid !== false));
  return node;
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function equal(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => equal(v, b[i]));
  if (isObj(a) && isObj(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => own(b, k) && equal(a[k], b[k]));
  }
  return false;
}

function getAt(root, path) {
  let node = root;
  for (const key of path) {
    if (!isObj(node) || !own(node, key)) return undefined;
    node = node[key];
  }
  return node;
}

function setAt(root, path, value) {
  let node = root;
  for (const key of path.slice(0, -1)) {
    if (!own(node, key) || !isObj(node[key])) node[key] = {};
    node = node[key];
  }
  node[path[path.length - 1]] = value;
}

function removeAt(root, path) {
  const chain = [root];
  for (const key of path.slice(0, -1)) {
    const next = chain[chain.length - 1][key];
    if (!isObj(next)) return;
    chain.push(next);
  }
  delete chain[chain.length - 1][path[path.length - 1]];
  // An object emptied by this removal goes too, so no `"sandbox": {}` is left behind.
  for (let i = chain.length - 1; i > 0 && Object.keys(chain[i]).length === 0; i -= 1) delete chain[i - 1][path[i - 1]];
}

function diff(before, after, path = [], ops = []) {
  for (const key of Object.keys(before)) if (!own(after, key)) ops.push({ path: [...path, key], remove: true });
  for (const key of Object.keys(after)) {
    const here = [...path, key];
    if (!own(before, key)) ops.push({ path: here, value: after[key] });
    else if (isObj(before[key]) && isObj(after[key])) diff(before[key], after[key], here, ops);
    else if (!equal(before[key], after[key])) ops.push({ path: here, value: after[key] });
  }
  return ops;
}

const pending = () => diff(state.orig, state.work);
const valueOf = (s) => getAt(state.work, s.path);
const isSet = (s) => valueOf(s) !== undefined;
const isChanged = (s) => !equal(getAt(state.orig, s.path), valueOf(s));
const rows = () => [...state.settings, ...state.extras];

function appliesTo(s, kind) {
  if (s.extra) return true;
  const scope = s.scope.toLowerCase();
  if (kind === 'global' || scope === 'global config') return kind === 'global' && scope === 'global config';
  return scope.includes('any file') || scope.includes(kind);
}

function inFile(s) {
  const global = s.scope === 'Global config';
  return state.file.kind === 'global' ? global : !global;
}

function visibleRows() {
  const query = state.query.trim().toLowerCase();
  return rows().filter((s) => {
    if (!inFile(s)) return false;
    const touched = isSet(s) || isChanged(s);
    if (!appliesTo(s, state.file.kind) && !state.showOut && !touched) return false;
    if (state.filter === 'set' && !isSet(s)) return false;
    if (state.filter === 'changed' && !isChanged(s)) return false;
    if (query) return s.haystack.includes(query);
    return state.section === ALL || s.section === state.section;
  });
}

function fits(kind, value) {
  if (value === undefined) return true;
  if (kind === 'boolean') return typeof value === 'boolean';
  if (kind === 'string' || kind === 'text') return typeof value === 'string';
  if (kind === 'number') return typeof value === 'number';
  if (kind === 'stringArray') return Array.isArray(value) && value.every((item) => typeof item === 'string' && !item.includes('\n'));
  return true;
}

function commit(s, value, rerender = false) {
  if (value === undefined) removeAt(state.work, s.path);
  else setAt(state.work, s.path, value);
  for (const row of document.querySelectorAll('#list .row')) {
    const key = row.dataset.key;
    const related = key.startsWith(`${s.key}.`) || s.key.startsWith(`${key}.`);
    if (key === s.key && !rerender) syncRow(row, s);
    else if (key === s.key || related) row.replaceWith(renderRow(state.byKey.get(key)));
  }
  renderChrome();
}

function hintFor(s, value) {
  if (value === undefined) return '';
  const option = s.options.find((o) => equal(o.value, value));
  return option && option.desc ? MD.inline(option.desc) : '';
}

function syncRow(row, s) {
  const value = valueOf(s);
  row.classList.toggle('set', value !== undefined);
  row.classList.toggle('changed', isChanged(s));
  const hint = row.querySelector('.hint');
  if (hint) hint.innerHTML = hintFor(s, value);
  const field = row.querySelector('[data-empty]');
  if (field) field.placeholder = value === undefined ? UNSET : field.dataset.empty;
}

function boolEditor(s, value) {
  const wrap = h('div', { class: 'seg', role: 'group' });
  for (const [option, label] of [[undefined, UNSET], [true, 'true'], [false, 'false']]) {
    const button = h('button', { type: 'button', class: value === option && 'on' }, label);
    button.addEventListener('click', () => {
      for (const other of wrap.children) other.classList.toggle('on', other === button);
      commit(s, option);
    });
    wrap.append(button);
  }
  return wrap;
}

function enumEditor(s, value) {
  const options = [...s.options];
  if (value !== undefined && !options.some((o) => equal(o.value, value))) options.push({ value, desc: '' });
  const label = (v) => (typeof v === 'string' ? v : JSON.stringify(v));
  const select = h('select', {},
    h('option', { value: '' }, UNSET),
    options.map((o, i) => h('option', { value: String(i) }, label(o.value))),
    h('option', { value: 'other' }, 'Outro valor…'));
  select.value = value === undefined ? '' : String(options.findIndex((o) => equal(o.value, value)));
  select.addEventListener('change', () => {
    if (select.value === 'other') {
      const input = stringEditor(s, typeof value === 'string' ? value : undefined);
      select.replaceWith(input);
      input.focus();
    } else {
      commit(s, select.value === '' ? undefined : options[Number(select.value)].value);
    }
  });
  return select;
}

function stringEditor(s, value) {
  const multiline = s.kind === 'text';
  const input = multiline
    ? h('textarea', { rows: 6, spellcheck: 'false', 'data-empty': '"" (string vazia)' })
    : h('input', { type: 'text', spellcheck: 'false', autocomplete: 'off', 'data-empty': '"" (string vazia)' });
  input.value = value === undefined ? '' : value;
  input.placeholder = value === undefined ? UNSET : input.dataset.empty;
  input.addEventListener('change', () => {
    if (input.value !== '' || isSet(s)) commit(s, input.value);
  });
  return input;
}

function numberEditor(s, value) {
  const input = h('input', { type: 'number', step: 'any', placeholder: UNSET });
  input.value = value === undefined ? '' : String(value);
  input.addEventListener('change', () => {
    const parsed = Number(input.value);
    if (input.value.trim() === '') commit(s, undefined);
    else if (Number.isFinite(parsed)) commit(s, parsed);
  });
  return input;
}

function arrayEditor(s, value) {
  const items = value === undefined ? [] : value;
  const area = h('textarea', { rows: Math.max(2, Math.min(10, items.length + 1)), spellcheck: 'false', 'data-empty': '[] (lista vazia) — um item por linha' });
  area.value = items.join('\n');
  area.placeholder = value === undefined ? `${UNSET} — um item por linha` : area.dataset.empty;
  area.addEventListener('change', () => {
    const lines = area.value.split('\n').map((line) => line.trim()).filter(Boolean);
    if (lines.length || isSet(s)) commit(s, lines);
  });
  return area;
}

function jsonEditor(s, value) {
  const text = value === undefined ? '' : JSON.stringify(value, null, 2);
  const area = h('textarea', { class: 'json', rows: Math.max(2, Math.min(14, text.split('\n').length)), spellcheck: 'false', placeholder: `${UNSET} — JSON` });
  const error = h('div', { class: 'error' });
  area.value = text;
  const parse = () => {
    if (area.value.trim() === '') return { ok: true, value: undefined };
    try {
      return { ok: true, value: JSON.parse(area.value) };
    } catch (e) {
      return { ok: false, message: e.message };
    }
  };
  area.addEventListener('input', () => {
    const result = parse();
    area.classList.toggle('invalid', !result.ok);
    error.textContent = result.ok ? '' : `JSON inválido: ${result.message}`;
  });
  area.addEventListener('change', () => {
    const result = parse();
    if (result.ok && !equal(result.value, valueOf(s))) commit(s, result.value);
  });
  return [area, error];
}

function buildEditor(s, value) {
  if (s.kind === 'none') {
    const parent = s.key.split('.').slice(0, -1).join('.');
    return h('div', { class: 'note' }, 'Editada pela chave pai ', h('a', { href: '#', 'data-key': parent }, h('code', {}, parent)));
  }
  if (!fits(s.kind, value)) {
    return [h('div', { class: 'note warn' }, `O valor atual não é do tipo esperado (${KIND_LABELS[s.kind]}); edite como JSON.`), jsonEditor(s, value)];
  }
  if (s.kind === 'boolean') return boolEditor(s, value);
  if (s.kind === 'enum') return enumEditor(s, value);
  if (s.kind === 'string' && s.options.length) {
    const input = stringEditor(s, value);
    input.setAttribute('list', `opts-${s.key}`);
    return [input, h('datalist', { id: `opts-${s.key}` }, s.options.map((o) => h('option', { value: String(o.value) })))];
  }
  if (s.kind === 'string' || s.kind === 'text') return stringEditor(s, value);
  if (s.kind === 'number') return numberEditor(s, value);
  if (s.kind === 'stringArray') return arrayEditor(s, value);
  return jsonEditor(s, value);
}

const firstLine = (text) => text.split('\n')[0];

function fillDetails(box, s) {
  const field = (label, text) => text && [h('dt', {}, label), h('dd', { html: MD.block(text) })];
  box.append(
    h('dl', {}, field('Escopo', s.scopeNote), field('Tipo', s.typeText), field('Default', s.defaultText), field('Override por sessão', s.overrides)),
    h('div', { class: 'body', html: MD.block(s.body) }));
}

function renderRow(s) {
  const value = valueOf(s);
  const applies = appliesTo(s, state.file.kind);
  const opened = state.open.has(s.key);
  const details = h('div', { class: 'details', hidden: !opened });
  if (opened) fillDetails(details, s);
  const more = h('button', { type: 'button', class: 'link more', 'aria-expanded': String(opened) }, opened ? 'Ocultar detalhes' : 'Detalhes');
  more.addEventListener('click', () => {
    const show = details.hidden;
    if (show && !details.childNodes.length) fillDetails(details, s);
    details.hidden = !show;
    more.textContent = show ? 'Ocultar detalhes' : 'Detalhes';
    more.setAttribute('aria-expanded', String(show));
    state.open[show ? 'add' : 'delete'](s.key);
  });
  const canBeEmpty = (s.kind === 'string' || s.kind === 'text' || s.kind === 'stringArray') && fits(s.kind, value);
  const unset = h('button', { type: 'button', class: 'unset', title: 'Remover a chave do arquivo' }, 'Remover');
  unset.addEventListener('click', () => commit(s, undefined, true));
  const empty = canBeEmpty && h('button', { type: 'button', class: 'empty', title: 'Definir a chave com valor vazio' }, s.kind === 'stringArray' ? 'Definir []' : 'Definir ""');
  if (empty) empty.addEventListener('click', () => commit(s, s.kind === 'stringArray' ? [] : '', true));

  const row = h('article', { class: 'row', 'data-key': s.key },
    h('div', { class: 'info' },
      h('div', { class: 'title' },
        h('code', { class: 'key' }, s.key),
        s.scope && h('span', { class: 'badge' }, s.scope),
        h('span', { class: 'badge' }, KIND_LABELS[s.kind]),
        s.status && h('span', { class: 'badge warn' }, s.status === 'removed' ? 'removida' : 'depreciada'),
        !applies && h('span', { class: 'badge warn', title: 'O Claude Code não lê esta chave neste tipo de arquivo' }, 'sem efeito neste arquivo'),
        h('span', { class: 'badge changed' }, 'alterada')),
      h('p', { class: 'summary', html: MD.inline(s.summary) }),
      s.typeText && h('p', { class: 'meta' }, h('span', { class: 'label' }, 'Tipo'), h('span', { html: MD.inline(firstLine(s.typeText)) })),
      s.defaultText && h('p', { class: 'meta' }, h('span', { class: 'label' }, 'Default'), h('span', { html: MD.inline(firstLine(s.defaultText)) })),
      !s.extra && more),
    h('div', { class: 'editor' },
      buildEditor(s, value),
      h('div', { class: 'hint' }),
      h('div', { class: 'actions' }, empty, unset)),
    details);
  syncRow(row, s);
  return row;
}

function renderList() {
  const list = $('#list');
  const shown = visibleRows();
  const nodes = [];
  const section = !state.query.trim() && state.sections.find((sec) => sec.name === state.section);
  if (section && section.intro) nodes.push(h('div', { class: 'intro', html: MD.block(section.intro) }));
  let last = null;
  for (const s of shown) {
    if ((state.section === ALL || state.query.trim()) && s.section !== last) nodes.push(h('h2', {}, s.section));
    last = s.section;
    nodes.push(renderRow(s));
  }
  if (!shown.length) nodes.push(h('p', { class: 'emptyList' }, state.fileError ? 'O arquivo não pôde ser lido.' : 'Nenhuma chave corresponde aos filtros.'));
  list.replaceChildren(...nodes);
  list.scrollTop = 0;
}

function renderSections() {
  const kind = state.file.kind;
  const groups = new Map();
  for (const s of rows()) {
    if (!inFile(s) || (!appliesTo(s, kind) && !state.showOut && !isSet(s))) continue;
    const group = groups.get(s.section) || { total: 0, set: 0 };
    group.total += 1;
    if (isSet(s)) group.set += 1;
    groups.set(s.section, group);
  }
  const totals = [...groups.values()].reduce((acc, g) => ({ total: acc.total + g.total, set: acc.set + g.set }), { total: 0, set: 0 });
  const item = (name, group) => {
    const button = h('button', { type: 'button', class: name === state.section && !state.query.trim() && 'on' },
      h('span', { class: 'name' }, name),
      group.set > 0 && h('span', { class: 'count set', title: 'Definidas no arquivo' }, String(group.set)),
      h('span', { class: 'count' }, String(group.total)));
    button.addEventListener('click', () => {
      state.section = name;
      state.query = '';
      $('#search').value = '';
      render();
    });
    return button;
  };
  $('#sections').replaceChildren(item(ALL, totals), ...[...groups].map(([name, group]) => item(name, group)));
}

function renderChrome() {
  const ops = pending();
  const dirty = ops.length > 0;
  $('#save').disabled = !dirty || Boolean(state.fileError);
  $('#save').textContent = dirty ? `Salvar (${ops.length})` : 'Salvar';
  $('#revert').disabled = !dirty;
  $('#file').disabled = dirty;
  $('#addProject').disabled = dirty;
  $('#removeProject').disabled = dirty;
  $('#removeProject').hidden = state.file.kind !== 'project' && state.file.kind !== 'local';
  $('#file').title = dirty ? 'Salve ou descarte as alterações antes de trocar de arquivo' : 'Arquivo em edição';
  renderSections();
  if (!$('#jsonPane').hidden) {
    $('#jsonOps').textContent = dirty ? JSON.stringify(ops, null, 2) : 'Nenhuma.';
    const global = state.file.kind === 'global';
    $('#jsonFileTitle').hidden = global;
    $('#jsonFile').hidden = global;
    $('#jsonFile').textContent = global ? '' : JSON.stringify(state.work, null, 2);
  }
  const set = rows().filter((s) => inFile(s) && isSet(s)).length;
  $('#status').textContent = state.message || `${set} chaves definidas em ${state.file.path}`;
}

function renderNotices() {
  const notices = [];
  if (state.fileError) notices.push(['error', state.fileError]);
  else if (!state.exists) notices.push(['info', 'Este arquivo ainda não existe; ele é criado ao salvar.']);
  if (state.file.kind === 'global') notices.push(['info', 'O Claude Code regrava ~/.claude.json com frequência. Ao salvar, só as chaves alteradas aqui são aplicadas sobre a versão mais recente do arquivo.']);
  if (state.refWarning) notices.push(['warn', `Referência carregada do cache local: ${state.refWarning}.`]);
  $('#notices').replaceChildren(...notices.map(([type, text]) => h('div', { class: `notice ${type}` }, text)));
}

function render() {
  renderNotices();
  renderList();
  renderChrome();
}

function computeExtras() {
  const documented = new Set(state.settings.map((s) => s.path[0]));
  const keys = state.file.kind === 'global' ? [] : Object.keys(state.orig).filter((key) => !documented.has(key));
  state.extras = keys.map((key) => ({
    key, path: [key], section: EXTRA, extra: true, kind: 'json', options: [], scope: '', status: '',
    summary: 'Chave presente no arquivo, sem entrada na referência.', typeText: '', defaultText: '', scopeNote: '', overrides: '', body: '',
    haystack: key.toLowerCase(),
  }));
  state.byKey = new Map(rows().map((s) => [s.key, s]));
}

function buildFiles() {
  const { home, user, globalConfig } = state.paths;
  const short = (path) => (path.startsWith(home) ? `~${path.slice(home.length)}` : path);
  state.files = [
    { id: 'user', kind: 'user', path: user, label: `Usuário — ${short(user)}` },
    ...state.projects.flatMap((dir) => [
      { id: `project:${dir}`, kind: 'project', path: `${dir}/.claude/settings.json`, label: `Projeto — ${short(dir)}/.claude/settings.json` },
      { id: `local:${dir}`, kind: 'local', path: `${dir}/.claude/settings.local.json`, label: `Local — ${short(dir)}/.claude/settings.local.json` },
    ]),
    { id: 'global', kind: 'global', path: globalConfig, label: `Config global — ${short(globalConfig)}` },
  ];
  $('#file').replaceChildren(...state.files.map((file) => h('option', { value: file.id }, file.label)));
}

async function openFile(id) {
  state.file = state.files.find((file) => file.id === id) || state.files[0];
  $('#file').value = state.file.id;
  state.message = '';
  try {
    const result = await invoke('read_settings', { path: state.file.path });
    state.orig = result.value;
    state.exists = result.exists;
    state.fileError = null;
  } catch (e) {
    state.orig = {};
    state.exists = true;
    state.fileError = String(e);
  }
  state.work = structuredClone(state.orig);
  if (state.section !== ALL && !state.sections.some((sec) => sec.name === state.section)) state.section = ALL;
  computeExtras();
  render();
}

async function loadReference(refresh) {
  $('#refresh').disabled = true;
  try {
    const ref = await invoke('load_reference', { refresh });
    state.sections = ref.sections;
    state.settings = ref.settings.map((s) => ({
      ...s,
      path: s.key.split('.'),
      haystack: [s.key, s.summary, s.typeText, s.defaultText, s.section].join(' ').toLowerCase(),
    }));
    state.anchors = new Map(state.settings.map((s) => [s.key.toLowerCase().replace(/\./g, '-'), s.key]));
    state.refWarning = ref.warning;
    const when = ref.fetchedAt ? new Date(ref.fetchedAt * 1000).toLocaleString('pt-BR') : '—';
    $('#refInfo').textContent = `${state.settings.length} chaves · referência (${ref.source}) de ${when}`;
  } catch (e) {
    state.refWarning = null;
    $('#refInfo').textContent = `Sem referência: ${e}`;
  }
  $('#refresh').disabled = false;
}

async function save() {
  const ops = pending();
  if (!ops.length || state.fileError) return;
  try {
    const result = await invoke('save_settings', { path: state.file.path, ops });
    state.orig = result.value;
    state.work = structuredClone(result.value);
    state.exists = true;
    state.message = result.backup ? `Salvo. Backup da versão anterior: ${result.backup}` : 'Arquivo criado.';
    computeExtras();
    render();
  } catch (e) {
    state.message = `Erro ao salvar: ${e}`;
    renderChrome();
  }
}

function goTo(key) {
  const s = state.byKey.get(key);
  if (!s) return;
  state.query = '';
  $('#search').value = '';
  state.filter = 'all';
  $('#filter').value = 'all';
  state.section = s.section;
  if (!appliesTo(s, state.file.kind) && inFile(s)) {
    state.showOut = true;
    $('#showOut').checked = true;
  }
  render();
  const row = [...document.querySelectorAll('#list .row')].find((node) => node.dataset.key === key);
  if (!row) return;
  row.scrollIntoView({ block: 'center' });
  row.classList.add('flash');
  setTimeout(() => row.classList.remove('flash'), 1200);
}

function loadProjects() {
  try {
    const saved = JSON.parse(localStorage.getItem('projects') || '[]');
    return Array.isArray(saved) ? saved.filter((dir) => typeof dir === 'string') : [];
  } catch {
    return [];
  }
}

function saveProjects() {
  try {
    localStorage.setItem('projects', JSON.stringify(state.projects));
  } catch { /* the list still works for this run */ }
}

function bind() {
  $('#file').addEventListener('change', (e) => openFile(e.target.value));
  $('#addProject').addEventListener('click', async () => {
    const dir = await invoke('pick_project_dir');
    if (!dir) return;
    if (!state.projects.includes(dir)) state.projects.push(dir);
    saveProjects();
    buildFiles();
    openFile(`project:${dir}`);
  });
  $('#removeProject').addEventListener('click', () => {
    const dir = state.file.id.slice(state.file.id.indexOf(':') + 1);
    state.projects = state.projects.filter((project) => project !== dir);
    saveProjects();
    buildFiles();
    openFile('user');
  });
  $('#search').addEventListener('input', (e) => {
    state.query = e.target.value;
    renderList();
    renderSections();
  });
  $('#filter').addEventListener('change', (e) => {
    state.filter = e.target.value;
    renderList();
  });
  $('#showOut').addEventListener('change', (e) => {
    state.showOut = e.target.checked;
    render();
  });
  $('#toggleJson').addEventListener('click', () => {
    $('#jsonPane').hidden = !$('#jsonPane').hidden;
    $('#toggleJson').classList.toggle('on', !$('#jsonPane').hidden);
    renderChrome();
  });
  $('#revert').addEventListener('click', () => {
    state.work = structuredClone(state.orig);
    state.message = '';
    render();
  });
  $('#save').addEventListener('click', save);
  $('#refresh').addEventListener('click', async () => {
    await loadReference(true);
    computeExtras();
    render();
  });
  document.addEventListener('click', (e) => {
    const link = e.target.closest('a');
    if (!link) return;
    e.preventDefault();
    if (link.dataset.key) goTo(link.dataset.key);
    else if (link.dataset.anchor && state.anchors.has(link.dataset.anchor)) goTo(state.anchors.get(link.dataset.anchor));
    else if (link.dataset.anchor) invoke('open_url', { url: `${DOCS_PAGE}#${link.dataset.anchor}` });
    else if (link.dataset.url) invoke('open_url', { url: link.dataset.url.replace(/\.md(?=#|$)/, '') });
  });
  document.addEventListener('keydown', (e) => {
    if (!e.metaKey) return;
    if (e.key === 's') {
      e.preventDefault();
      // Blur first so a field still being typed in commits its value.
      if (document.activeElement) document.activeElement.blur();
      save();
    } else if (e.key === 'f') {
      e.preventDefault();
      $('#search').focus();
      $('#search').select();
    }
  });
  window.addEventListener('focus', async () => {
    if (!state.file || state.fileError || pending().length) return;
    try {
      const result = await invoke('read_settings', { path: state.file.path });
      if (equal(result.value, state.orig) || pending().length) return;
      state.orig = result.value;
      state.work = structuredClone(result.value);
      state.exists = result.exists;
      computeExtras();
      render();
    } catch { /* a broken file is reported the next time it is opened */ }
  });
}

async function start() {
  bind();
  state.paths = await invoke('default_paths');
  state.projects = loadProjects();
  buildFiles();
  await loadReference(false);
  await openFile('user');
}

start();
