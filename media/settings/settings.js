/* Cockpit settings webview. Vanilla JS, no build step. Receives the field catalog from the
 * host (built from package.json + NLS), renders a section nav + a form, and writes each field
 * back on change. Scope (User/Workspace) is chosen at the top; every write carries it. */
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();

  // Minimal inline icons (stroke = currentColor) so the nav matches the MCP screens without codicons.
  const ICONS = {
    server: '<path d="M2 3h12v4H2zM2 9h12v4H2z" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="4.5" cy="5" r=".8" fill="currentColor"/><circle cx="4.5" cy="11" r=".8" fill="currentColor"/>',
    rocket: '<path d="M8 1c2.5 1.5 3.5 4 3.5 6L8 11 4.5 7C4.5 5 5.5 2.5 8 1z" fill="none" stroke="currentColor" stroke-width="1.2"/><circle cx="8" cy="5.5" r="1.1" fill="currentColor"/><path d="M5 11l-1.5 3 3-1.5M11 11l1.5 3-3-1.5" fill="none" stroke="currentColor" stroke-width="1.2"/>',
    layout: '<rect x="2" y="2.5" width="12" height="11" rx="1" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M2 6h12M6 6v7.5" stroke="currentColor" stroke-width="1.2"/>',
    shield: '<path d="M8 1.5l5 2v4c0 3-2 5.5-5 7-3-1.5-5-4-5-7v-4z" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M5.5 8l1.8 1.8L11 6" fill="none" stroke="currentColor" stroke-width="1.2"/>',
    mic: '<rect x="6" y="2" width="4" height="7" rx="2" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M4 8a4 4 0 0 0 8 0M8 12v2" fill="none" stroke="currentColor" stroke-width="1.2"/>',
    note: '<path d="M3.5 2h6l3 3v9h-9z" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M9.5 2v3h3M5.5 8h5M5.5 10.5h5" stroke="currentColor" stroke-width="1.2"/>',
    gear: '<circle cx="8" cy="8" r="2.2" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.5 3.5l1.4 1.4M11.1 11.1l1.4 1.4M12.5 3.5l-1.4 1.4M4.9 11.1l-1.4 1.4" stroke="currentColor" stroke-width="1.2"/>',
    folder: '<path d="M2 4h4l1.2 1.5H14V13H2z" fill="none" stroke="currentColor" stroke-width="1.2"/>',
  };

  const T = {
    en: { title: 'Cockpit Settings', sub: 'All Tootega Cockpit settings in one place.',
      user: 'User', workspace: 'Workspace', browse: 'Browse…', reset: 'Reset to default',
      saved: 'Saved', def: 'default' },
    pt: { title: 'Configurações do Cockpit', sub: 'Todas as configurações do Tootega Cockpit num só lugar.',
      user: 'Usuário', workspace: 'Workspace', browse: 'Procurar…', reset: 'Restaurar padrão',
      saved: 'Salvo', def: 'padrão' },
    es: { title: 'Configuración del Cockpit', sub: 'Toda la configuración de Tootega Cockpit en un solo lugar.',
      user: 'Usuario', workspace: 'Área de trabajo', browse: 'Examinar…', reset: 'Restaurar el valor predeterminado',
      saved: 'Guardado', def: 'predeterminado' },
  };

  let state = { lang: 'en', sections: [], fields: [], values: {}, active: null, scope: 'user' };
  const byKey = {};
  const inputs = {}; // key → element (to refresh on external change / filePicked)

  function t(k) { return (T[state.lang] || T.en)[k]; }
  function svg(id) { return '<span class="icon"><svg viewBox="0 0 16 16" width="16" height="16">' + (ICONS[id] || ICONS.gear) + '</svg></span>'; }
  function el(tag, cls, html) { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; }

  function send(type, extra) { vscode.postMessage(Object.assign({ type: type }, extra)); }

  function setField(key, value) {
    state.values[key] = value;
    send('set', { key: key, value: value, scope: state.scope });
    flashSaved();
  }

  let savedTimer = null;
  function flashSaved() {
    const s = document.getElementById('state');
    if (!s) return;
    s.textContent = t('saved');
    s.className = 'state saved';
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => { s.textContent = ''; s.className = 'state'; }, 1600);
  }

  function render() {
    const app = document.getElementById('app');
    app.innerHTML = '';

    // header
    const top = el('div', 'top');
    const brand = el('div', 'brand');
    brand.appendChild(el('h1', null, t('title')));
    brand.appendChild(el('p', null, t('sub')));
    top.appendChild(brand);
    const scope = el('div', 'scope');
    [['user', t('user')], ['workspace', t('workspace')]].forEach(function (pair) {
      const b = el('button', state.scope === pair[0] ? 'active' : null, pair[1]);
      b.onclick = function () { state.scope = pair[0]; render(); };
      scope.appendChild(b);
    });
    top.appendChild(scope);
    app.appendChild(top);

    // split
    const split = el('div', 'split');
    const nav = el('div', 'nav');
    state.sections.forEach(function (sec) {
      const b = el('button', sec.id === state.active ? 'active' : null, svg(sec.icon) + '<span>' + esc(sec.title) + '</span>');
      b.onclick = function () { state.active = sec.id; render(); };
      nav.appendChild(b);
    });
    split.appendChild(nav);

    const pane = el('div', 'pane');
    const scroll = el('div', 'pane-scroll');
    const sec = state.sections.find(function (s) { return s.id === state.active; }) || state.sections[0];
    scroll.appendChild(el('h2', 'section-head', esc(sec.title)));
    scroll.appendChild(el('p', 'section-sub', esc(sec.subtitle)));
    sec.keys.forEach(function (key) {
      const f = byKey[key];
      if (f) scroll.appendChild(renderField(f));
    });
    pane.appendChild(scroll);
    split.appendChild(pane);
    app.appendChild(split);

    // action bar
    const bar = el('div', 'bar');
    const left = el('div', 'bar-left');
    left.appendChild(el('span', 'state', ''));
    left.firstChild.id = 'state';
    bar.appendChild(left);
    app.appendChild(bar);
  }

  function renderField(f) {
    const wrap = el('div', 'field');
    const curr = state.values[f.key];

    if (f.type === 'boolean') {
      wrap.className = 'field check';
      const label = el('label', 'check-label');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!curr;
      cb.onchange = function () { setField(f.key, cb.checked); };
      inputs[f.key] = cb;
      label.appendChild(cb);
      label.appendChild(el('span', null, '<strong>' + esc(f.label) + '</strong>'));
      wrap.appendChild(label);
      if (f.description) wrap.appendChild(el('p', 'hint', esc(f.description)));
      return wrap;
    }

    wrap.appendChild(el('label', null, esc(f.label)));

    if (f.type === 'enum') {
      const sel = document.createElement('select');
      f.enum.forEach(function (v, i) {
        const o = document.createElement('option');
        o.value = v;
        o.textContent = (f.enumLabels && f.enumLabels[i]) || v || '(auto)';
        if (v === curr) o.selected = true;
        sel.appendChild(o);
      });
      sel.onchange = function () { setField(f.key, sel.value); };
      inputs[f.key] = sel;
      wrap.appendChild(sel);
    } else if (f.type === 'number') {
      const row = el('div', 'slider');
      const range = document.createElement('input');
      range.type = 'range';
      if (f.min != null) range.min = f.min;
      if (f.max != null) range.max = f.max;
      range.value = curr;
      const num = document.createElement('input');
      num.type = 'number';
      num.className = 'val';
      if (f.min != null) num.min = f.min;
      if (f.max != null) num.max = f.max;
      num.value = curr;
      range.oninput = function () { num.value = range.value; };
      range.onchange = function () { setField(f.key, Number(range.value)); };
      num.onchange = function () { range.value = num.value; setField(f.key, Number(num.value)); };
      inputs[f.key] = num;
      row.appendChild(range);
      row.appendChild(num);
      wrap.appendChild(row);
    } else if (f.type === 'multiline') {
      const ta = document.createElement('textarea');
      ta.value = curr == null ? '' : String(curr);
      ta.rows = 8;
      ta.onchange = function () { setField(f.key, ta.value); };
      inputs[f.key] = ta;
      wrap.appendChild(ta);
    } else {
      // string — with a Browse button for *Path keys
      const isPath = /path$/i.test(f.short) || /ffmpeg/i.test(f.short);
      const input = document.createElement('input');
      input.type = 'text';
      input.value = curr == null ? '' : String(curr);
      input.placeholder = f.default == null ? '' : String(f.default);
      input.onchange = function () { setField(f.key, input.value); };
      inputs[f.key] = input;
      if (isPath) {
        const row = el('div', 'with-button');
        row.appendChild(input);
        const btn = el('button', 'ghost', t('browse'));
        btn.onclick = function () { send('pickFile', { key: f.key }); };
        row.appendChild(btn);
        wrap.appendChild(row);
      } else {
        wrap.appendChild(input);
      }
    }

    if (f.description) wrap.appendChild(el('p', 'hint', esc(f.description)));
    return wrap;
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function refreshValues() {
    // Update live inputs without a full re-render (keeps focus/scroll).
    Object.keys(inputs).forEach(function (key) {
      const e = inputs[key];
      const v = state.values[key];
      if (!e) return;
      if (e.type === 'checkbox') e.checked = !!v;
      else e.value = v == null ? '' : String(v);
    });
  }

  window.addEventListener('message', function (ev) {
    const m = ev.data;
    if (!m || !m.type) return;
    if (m.type === 'init') {
      state.lang = m.lang;
      state.sections = m.sections;
      state.fields = m.fields;
      state.values = m.values;
      state.active = m.sections[0] && m.sections[0].id;
      m.fields.forEach(function (f) { byKey[f.key] = f; });
      render();
    } else if (m.type === 'values') {
      state.values = m.values;
      refreshValues();
    } else if (m.type === 'filePicked') {
      state.values[m.key] = m.path;
      const e = inputs[m.key];
      if (e) e.value = m.path;
      setField(m.key, m.path);
    }
  });

  send('ready');
})();
