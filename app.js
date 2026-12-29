/* PROJECT 2027: storage, screens and events.
   Sections: Store · State · Helpers · Screens · Goal sheet · Actions · Routing and boot */
'use strict';

/* ---------- Store: the only code that touches localStorage.
   Sync (sync.js) keeps its own small record and its sign-in session here too. ---------- */

const Store = (() => {
  const KEY = 'project2027';
  let lastRaw = null; // what this tab last read or wrote, to notice writes from other tabs

  function load() {
    let raw;
    try { raw = localStorage.getItem(KEY); } catch { return { status: 'unavailable' }; }
    lastRaw = raw;
    if (raw === null) return { status: 'ok', state: P27.freshState(), fresh: true };
    const broken = (reason) => ({ status: 'corrupt', raw, reason });
    let data;
    try { data = JSON.parse(raw); } catch { return broken('The saved data is not readable.'); }
    if (!data || data.app !== P27.APP_ID || !Number.isInteger(data.schemaVersion)) return broken('The saved data is not in a recognized format.');
    if (data.schemaVersion > P27.SCHEMA_VERSION) return { status: 'newer', raw };
    if (data.schemaVersion < P27.SCHEMA_VERSION) {
      try {
        let backupKey = `${KEY}.backup.v${data.schemaVersion}`;
        if (localStorage.getItem(backupKey) !== null) backupKey += `.${Date.now()}`;
        localStorage.setItem(backupKey, raw); // keep the old data before changing its shape
        data = P27.migrate(data);
        if (P27.validate(data)) return broken(P27.validate(data));
        const upgraded = JSON.stringify(data);
        localStorage.setItem(KEY, upgraded);
        lastRaw = upgraded;
      } catch (error) {
        return broken(`The data upgrade failed: ${error.message}`);
      }
    }
    const problem = P27.validate(data);
    return problem ? broken(problem) : { status: 'ok', state: data };
  }

  /* Returns 'ok', 'invalid' (not written), 'conflict' (another tab wrote first) or 'failed' (storage error). */
  function save(state) {
    if (P27.validate(state)) return 'invalid';
    try {
      if (localStorage.getItem(KEY) !== lastRaw) return 'conflict';
      const raw = JSON.stringify(state);
      localStorage.setItem(KEY, raw);
      lastRaw = raw;
      return 'ok';
    } catch {
      return 'failed';
    }
  }

  /* True when another tab has written since this tab last read or wrote. */
  function stale() {
    try { return localStorage.getItem(KEY) !== lastRaw; } catch { return false; }
  }

  /* The pre-upgrade copies. Only a confirmed "Reset all data" removes them. */
  function removeBackups() {
    try {
      Object.keys(localStorage).filter((k) => k.startsWith(`${KEY}.backup.`)).forEach((k) => localStorage.removeItem(k));
      return true;
    } catch {
      return false;
    }
  }

  /* What sync remembers about this device. Read fresh each time, so two tabs agree. */
  const META = `${KEY}.sync`;
  function loadMeta() {
    try { return JSON.parse(localStorage.getItem(META)) || {}; } catch { return {}; }
  }
  function saveMeta(value) {
    try { localStorage.setItem(META, JSON.stringify(value)); return true; } catch { return false; }
  }
  function clearMeta() {
    try { localStorage.removeItem(META); } catch { /* nothing to clear */ }
  }

  /* Keep a copy of the saved data as it is now, before something rearranges it. */
  function backup(label) {
    try {
      localStorage.setItem(`${KEY}.backup.${label}.${Date.now()}`, localStorage.getItem(KEY));
      return true;
    } catch {
      return false;
    }
  }
  function latestBackup(label) {
    try {
      const key = Object.keys(localStorage).filter((k) => k.startsWith(`${KEY}.backup.${label}.`)).sort().pop();
      return key ? localStorage.getItem(key) : null;
    } catch {
      return null;
    }
  }

  /* Where the sign-in library keeps its session. */
  const authStorage = {
    getItem: (key) => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value),
    removeItem: (key) => localStorage.removeItem(key),
  };

  return { KEY, load, save, stale, removeBackups, loadMeta, saveMeta, clearMeta, backup, latestBackup, authStorage };
})();

/* ---------- State ---------- */

const $ = (selector, root = document) => root.querySelector(selector);
const view = $('#view');
const sheet = $('#sheet');
const confirmDialog = $('#confirm');
const toastBox = $('#toast');

let state = null;
let blocked = null; // set when saved data cannot be used; nothing is written while set
let offeredUndo = null; // the Undo behind the visible toast; Cmd/Ctrl+Z runs the same one
let persisted = true; // whether the latest commit reached storage
let todayOverride = null;

const ui = {
  page: 'overview', goalId: null, quick: null, editing: false, dirty: false, entryId: null, calMonth: null,
  search: '', status: 'all', difficulty: 'all', category: 'all', reorder: false, showArchived: false, reviewOpen: false,
  tab: 'timeline', timeline: 'all', limit: 30, reviewMonth: null, showAllToday: false, importError: '',
  authError: '', authBusy: false, passwordOpen: false, passwordNote: '',
};

const today = () => todayOverride || P27.localDay(new Date());
const now = () => new Date().toISOString();
const profile = () => state.profiles.find((p) => p.id === state.activeProfileId);
const findGoal = (goalId, from = profile()) => from.goals.find((g) => g.id === goalId);
const activeGoals = () => profile().goals.filter((g) => !g.archived);
const points = () => state.settings.points;
const defaultPointsText = P27.DIFFICULTIES.map((d) => P27.DEFAULT_POINTS[d]).join('/');
const clone = (value) => JSON.parse(JSON.stringify(value));

/* Apply a change and save it. Returns false if the change was not kept. */
function commit(change) {
  const before = JSON.stringify(state);
  change(state);
  const result = Store.save(state);
  if (result === 'invalid') {
    const problem = P27.validate(state);
    state = JSON.parse(before);
    toast(`Not saved. ${problem}`);
    return false;
  }
  if (result === 'conflict') {
    reload();
    toast('Another tab changed your data, so that change was not applied. Please try again.');
    return false;
  }
  persisted = result === 'ok';
  $('#banner').hidden = result !== 'failed';
  Sync.changed();
  return true;
}

function reload() {
  const loaded = Store.load();
  if (loaded.status === 'ok') {
    state = loaded.state;
    blocked = null;
    lockProfile();
    Sync.changed();
  } else {
    blocked = loaded;
    hideToast();
  }
  render();
}

/* A success message, shown only if the change really was saved. */
const report = (message, action) => toast(persisted ? message : 'Not saved on this device. Export a backup now.', persisted ? action : undefined);

/* Change one goal (or, with goalId null, general notes) and offer Undo.
   `owner` is the active profile unless a group review names the other one.
   A change without a message leaves any offered Undo in place. */
function change(goalId, mutate, message, owner = profile()) {
  const slice = () => {
    const current = state.profiles.find((p) => p.id === owner.id);
    return clone({ goal: findGoal(goalId, current) || null, activity: current.activity.filter((a) => a.goalId === goalId) });
  };
  const before = slice();
  const kept = commit(() => {
    const current = state.profiles.find((p) => p.id === owner.id);
    const goal = findGoal(goalId, current);
    mutate(goal, current);
    if (goal) goal.updatedAt = now();
  });
  if (kept && message) {
    const step = { profileId: owner.id, goalId, before, after: slice() };
    report(message, () => undo(step));
  }
  render();
  return kept;
}

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function same(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => k in b && same(a[k], b[k]));
}
const CONFLICT = new Error('undo conflict');

/* Take back only what one action changed (before -> after), keeping everything changed since.
   Throws CONFLICT when the same thing has since been changed again. */
function revert(before, after, current) {
  if (same(before, after)) return current;
  if (same(current, after) || same(current, before)) return before;
  if ([before, after, current].every(Array.isArray)) return revertList(before, after, current);
  if (![before, after, current].every(isRecord)) throw CONFLICT;
  const result = {};
  for (const key of new Set([...Object.keys(current), ...Object.keys(before)])) {
    const value = revert(before[key], after[key], current[key]);
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/* Lists are matched by id (dated records by date, check-ins by day). */
function revertList(before, after, current) {
  const keyOf = (item) => (isRecord(item) ? item.id ?? item.date : item);
  const [was, became, is] = [before, after, current].map((list) => new Map(list.map((item) => [keyOf(item), item])));
  const result = [];
  for (const item of current) {
    const key = keyOf(item);
    if (!became.has(key)) result.push(item);
    else if (was.has(key)) result.push(revert(was.get(key), became.get(key), item));
    else if (!same(item, became.get(key))) throw CONFLICT; // added by the action, edited since
  }
  for (const [key, item] of became) if (was.has(key) && !is.has(key) && !same(item, was.get(key))) throw CONFLICT;
  before.forEach((item, i) => { // put back what the action removed, after what it used to follow
    if (became.has(keyOf(item)) || is.has(keyOf(item))) return;
    if (item.ref && result.some((x) => x.ref === item.ref)) return; // a newer activity entry replaced it
    let at = 0;
    for (let j = i - 1; j >= 0 && !at; j--) at = result.findIndex((x) => keyOf(x) === keyOf(before[j])) + 1;
    result.splice(at, 0, item);
  });
  // If the action moved an entry and nothing has reordered since, move it back.
  const shared = (list) => list.map(keyOf).filter((k) => was.has(k) && became.has(k) && is.has(k));
  if (same(shared(current), shared(after))) {
    const order = shared(before);
    const moved = new Map(result.map((x) => [keyOf(x), x]));
    let n = 0;
    return result.map((x) => (order.includes(keyOf(x)) ? moved.get(order[n++]) : x));
  }
  return result;
}

function undo({ profileId, goalId, before, after }) {
  if (Store.stale()) reload();
  if (blocked) return;
  const owner = state.profiles.find((p) => p.id === profileId);
  const goal = goalId === null ? null : findGoal(goalId, owner);
  const activity = owner.activity.filter((a) => a.goalId === goalId);
  // updatedAt moves with every edit, so it is left out of the comparison.
  const bare = (g) => g && { ...g, updatedAt: null };
  let nextGoal;
  let nextActivity;
  try {
    if (before.goal && !goal) throw CONFLICT;
    nextGoal = revert(bare(before.goal), bare(after.goal), bare(goal));
    nextActivity = revert(before.activity, after.activity, activity);
  } catch (error) {
    if (error !== CONFLICT) throw error;
    toast("Couldn't undo: this has changed since. Nothing was changed.");
    return;
  }
  // Starting a goal came with the action, but anything logged since still counts as started.
  const logged = (g) => g.log.length + g.checkins.length + g.measurements.length + g.rounds.length + g.income.length + g.milestones.filter((m) => m.done).length;
  if (nextGoal && goal.status === 'in_progress' && nextGoal.status === 'not_started' && logged(nextGoal) > logged(before.goal)) nextGoal.status = 'in_progress';
  if (same(nextGoal, bare(goal)) && same(nextActivity, activity)) {
    toast('Nothing to undo: that change is already gone.');
    return;
  }
  const kept = commit(() => {
    if (goal) {
      nextGoal.updatedAt = goal.updatedAt === after.goal.updatedAt ? before.goal.updatedAt : now();
      owner.goals[owner.goals.indexOf(goal)] = nextGoal;
    }
    owner.activity = owner.activity.filter((a) => a.goalId !== goalId).concat(nextActivity);
  });
  if (kept) report('Undone');
  render();
}

/* ---------- Activity and goal changes ---------- */

function record(owner, goal, kind, text, ref, day = today()) {
  owner.activity = owner.activity.filter((a) => !(ref && a.ref === ref && a.goalId === (goal ? goal.id : null)));
  owner.activity.push({ id: P27.newId('a'), at: now(), day, goalId: goal ? goal.id : null, kind, text: text.slice(0, 4000), ref: ref || '' });
}
const forget = (owner, goalId, ref) => { owner.activity = owner.activity.filter((a) => !(a.goalId === goalId && a.ref === ref)); };
const started = (goal) => { if (goal.status === 'not_started') goal.status = 'in_progress'; };

function setStatus(goalId, status) {
  const goal = findGoal(goalId);
  if (!goal || goal.status === status) return;
  const wasDone = goal.status === 'completed';
  const gained = P27.goalPoints({ ...goal, status, completedAt: status === 'completed' ? today() : null }, points()) - P27.goalPoints(goal, points());
  const message = status === 'completed' ? `Goal completed · +${P27.pts(gained)} pts` : wasDone ? `Reopened · ${P27.pts(-gained)} pts removed` : 'Status updated';
  change(goalId, (g, owner) => {
    g.status = status;
    g.completedAt = status === 'completed' ? today() : null;
    if (status === 'completed') record(owner, g, 'completion', 'Completed', 'done');
    else {
      forget(owner, g.id, 'done');
      if (!wasDone && status === 'in_progress') record(owner, g, 'progress', 'Started', 'started');
    }
  }, message);
}

function toggleCheckin(goalId, day) {
  const goal = findGoal(goalId);
  if (!goal || day < P27.YEAR_START || day > P27.YEAR_END || day > today()) return;
  const has = goal.checkins.includes(day);
  change(goalId, (g, owner) => {
    const ref = `c:${day}`;
    if (has) {
      g.checkins = g.checkins.filter((d) => d !== day);
      forget(owner, g.id, ref);
    } else {
      g.checkins.push(day);
      g.checkins.sort();
      started(g);
      record(owner, g, 'progress', `Checked in for ${P27.formatDay(day, { month: 'short', day: 'numeric' })}`, ref, day);
    }
  }, has ? 'Check-in removed' : 'Checked in');
}

/* A dated manual percentage (null clears it). The latest one wins; one is kept per day. */
function setOverride(owner, goalId, pct, agreed) {
  const label = agreed ? 'Agreed percentage' : 'Manual percentage';
  return change(goalId, (g, current) => {
    g.overrides = g.overrides.filter((e) => e.date !== today()).concat({ date: today(), at: now(), pct, agreed });
    if (pct > 0) started(g);
    record(current, g, 'progress', pct === null ? 'Manual percentage cleared' : `${label} ${P27.num(pct)}%`, `pct:${today()}`);
  }, pct === null ? 'Using the calculated percentage' : `${label} saved`, owner);
}

/* The manual earnings total, kept with the date it was recorded. */
function setEarnings(goal, value) {
  goal.money.manual = value;
  goal.money.history = goal.money.history.filter((e) => e.date !== today()).concat({ date: today(), at: now(), value });
}

const unitLabel = (goal) => {
  const unit = P27.templateOf(goal) === 'golfers' ? 'golfers' : goal.config.unit;
  return unit ? unit[0].toUpperCase() + unit.slice(1) : 'Value';
};

/* Numerical goals keep a dated log of totals. Golfer goals keep one total per month. */
function logValue(goalId, value, { entryId, date = today(), month, students, note } = {}) {
  const goal = findGoal(goalId);
  const template = P27.templateOf(goal);
  const previous = P27.currentEntry(goal);
  change(goalId, (g, owner) => {
    const useMonth = template === 'golfers' ? month || today().slice(0, 7) : null;
    let entry = g.log.find((e) => (entryId ? e.id === entryId : useMonth && e.month === useMonth));
    if (useMonth) g.log = g.log.filter((e) => e === entry || e.month !== useMonth);
    if (!entry) {
      entry = { id: P27.newId('e') };
      g.log.push(entry);
    }
    Object.assign(entry, { date, at: now(), value });
    if (useMonth) entry.month = useMonth;
    if (template === 'coaches') entry.students = students ?? previous?.students ?? 0;
    if (note) entry.note = note;
    else if (note === '') delete entry.note;
    started(g);
    const show = (n) => (P27.isDollars(g) ? P27.money(n) : P27.num(n));
    const label = template === 'loan' ? 'Balance' : P27.isDollars(g) ? 'Saved' : unitLabel(g);
    let text = `${label} ${entryId ? 'corrected to' : `${previous ? show(previous.value) : template === 'loan' ? '—' : show(0)} →`} ${show(value)}`;
    if (useMonth) text += ` (${P27.formatDay(`${useMonth}-01`, { month: 'short', year: 'numeric' })})`;
    if (entry.students !== undefined) text += `, ${P27.num(entry.students)} students`;
    if (entry.note) text += ` · ${entry.note}`;
    record(owner, g, 'progress', text, entry.id, date);
  }, 'Progress saved');
}

function removeEntry(goalId, field, entryId) {
  change(goalId, (g, owner) => {
    g[field] = g[field].filter((e) => e.id !== entryId);
    forget(owner, g.id, entryId);
  }, 'Entry deleted');
}

/* ---------- Helpers ---------- */

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (day) => P27.formatDay(day, { month: 'short', day: 'numeric' });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const cap = (word) => word[0].toUpperCase() + word.slice(1);

const ICONS = {
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  left: '<path d="M15 6l-6 6 6 6"/>',
  right: '<path d="M9 6l6 6-6 6"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  up: '<path d="M6 15l6-6 6 6"/>',
  pin: '<path d="M9 4h6l-1 6 3 3v2H7v-2l3-3-1-6zM12 15v5"/>',
  edit: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z"/>',
  archive: '<path d="M4 8h16v11H4zM3 4h18v4H3zM10 12h4"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>',
  cards: '<path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  lock: '<path d="M6 11h12v9H6zM9 11V8a3 3 0 0 1 6 0v3"/>',
  trophy: '<path d="M8 4h8v6a4 4 0 0 1-8 0zM8 6H4v2a4 4 0 0 0 4 4M16 6h4v2a4 4 0 0 1-4 4M12 14v6M8 20h8"/>',
  note: '<path d="M6 3h9l4 4v14H6zM9 11h7M9 15h7"/>',
  activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  alert: '<path d="M12 4l9 16H3zM12 10v4M12 17h.01"/>',
  dots: '<path d="M5 12h.01M12 12h.01M19 12h.01"/>',
};
const icon = (name) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

/* A button that runs ACTIONS[act] */
const btn = (act, label, { id, arg, cls = 'secondary', aria, disabled, extra = '' } = {}) =>
  `<button type="button" class="btn ${cls}" data-act="${act}"${id ? ` data-id="${esc(id)}"` : ''}${arg !== undefined ? ` data-arg="${esc(arg)}"` : ''}${aria ? ` aria-label="${esc(aria)}" title="${esc(aria)}"` : ''}${disabled ? ' disabled' : ''} ${extra}>${label}</button>`;

const attrs = (object) => Object.entries(object).map(([k, v]) => (v === false || v === undefined ? '' : v === true ? ` ${k}` : ` ${k}="${esc(v)}"`)).join('');
let fieldCounter = 0;
function field(label, name, value = '', options = {}) {
  const { type = 'text', hint, ...rest } = options;
  const fieldId = `f-${name}-${fieldCounter++}`;
  const control = type === 'textarea'
    ? `<textarea id="${fieldId}" name="${name}" rows="3"${attrs(rest)}>${esc(value)}</textarea>`
    : `<input id="${fieldId}" name="${name}" type="${type}" value="${esc(value)}"${attrs(rest)}>`;
  return `<div class="field"><label for="${fieldId}">${label}</label>${control}${hint ? `<p class="hint">${hint}</p>` : ''}</div>`;
}
const numberField = (label, name, value, options = {}) => field(label, name, value ?? '', { inputmode: 'decimal', autocomplete: 'off', ...options });
function selectField(label, name, value, options, extra = {}) {
  const fieldId = `f-${name}-${fieldCounter++}`;
  const items = options.map(([v, text]) => `<option value="${esc(v)}"${v === value ? ' selected' : ''}>${esc(text)}</option>`).join('');
  return `<div class="field"><label for="${fieldId}">${label}</label><select id="${fieldId}" name="${name}"${attrs(extra)}>${items}</select></div>`;
}

function fieldError(form, name, message) {
  form.querySelectorAll('.error-text').forEach((el) => el.remove());
  form.querySelectorAll('[aria-invalid]').forEach((el) => { el.removeAttribute('aria-invalid'); el.removeAttribute('aria-describedby'); });
  const input = form.elements[name];
  input.setAttribute('aria-invalid', 'true');
  input.setAttribute('aria-describedby', 'field-error');
  (input.type === 'checkbox' ? input.closest('label') : input).insertAdjacentHTML('afterend', `<p class="error-text" id="field-error">${icon('alert')} ${esc(message)}</p>`);
  input.focus();
  return false;
}

/* Read a number field. Returns null when blank and optional, or undefined after showing an error. */
function readNumber(form, name, { required = false, min = 0, max = 1e12, whole = false } = {}) {
  const raw = form.elements[name].value.replace(/[$,\s]/g, '');
  if (raw === '') {
    if (required) { fieldError(form, name, 'Enter a number.'); return undefined; }
    return null;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max || (whole && !Number.isInteger(value))) {
    fieldError(form, name, `Enter ${whole ? 'a whole number' : 'a number'}${min === 0 && max === 1e12 ? ' of 0 or more' : min >= 0 ? ` from ${P27.num(min)} to ${P27.num(max)}` : ''}.`);
    return undefined;
  }
  return value;
}

/* Read a required date field, optionally limited to a range. */
function readDay(form, name, min = '2000-01-01', max = today()) {
  const value = form.elements[name].value;
  if (!P27.isDay(value)) { fieldError(form, name, 'Choose a date.'); return undefined; }
  if (value < min || value > max) { fieldError(form, name, `Choose a date from ${P27.formatDay(min)} to ${P27.formatDay(max)}.`); return undefined; }
  return value;
}

const bar = (pct, cls = '', label = 'Progress') => (pct === null ? '' : `<span class="bar ${cls}" role="img" aria-label="${esc(label)} ${P27.pctText(pct)}"><span style="width:${pct}%"></span></span>`);
const difficultyTag = (d) => `<span class="difficulty ${d}"><span class="dot" aria-hidden="true"></span>${cap(d)}</span>`;
const empty = (message, action = '') => `<div class="empty"><p>${message}</p>${action}</div>`;
const section = (title, body, cls = '') => `<section class="section ${cls}"><h2 class="label">${title}</h2>${body}</section>`;

let toastTimer = null;
function toast(message, action, actionLabel = 'Undo') {
  clearTimeout(toastTimer);
  offeredUndo = action && actionLabel === 'Undo' ? action : null;
  (document.querySelector('dialog#confirm[open]') || document.querySelector('dialog#sheet[open]') || document.body).append(toastBox);
  toastBox.innerHTML = `<span>${esc(message)}</span>${action ? `<button type="button" class="btn ghost">${actionLabel}</button>` : ''}`;
  toastBox.classList.add('show');
  if (action) $('button', toastBox).onclick = () => { hideToast(); action(); };
  startToastTimer();
}
const hideToast = () => { offeredUndo = null; clearTimeout(toastTimer); toastBox.classList.remove('show'); toastBox.innerHTML = ''; };
const startToastTimer = () => { clearTimeout(toastTimer); toastTimer = setTimeout(hideToast, 6000); };
['mouseenter', 'focusin'].forEach((type) => toastBox.addEventListener(type, () => clearTimeout(toastTimer)));
['mouseleave', 'focusout'].forEach((type) => toastBox.addEventListener(type, startToastTimer));

const outside = (event, box) => {
  const r = box.getBoundingClientRect();
  return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
};

/* A confirmation dialog. Resolves with the value of the button pressed ('' for cancel/Escape). */
function ask({ title, body, buttons, requireText }) {
  if (confirmDialog.open) return Promise.resolve('');
  const opener = document.activeElement;
  confirmDialog.innerHTML = `<div class="confirm-body"><h2 id="confirm-title">${esc(title)}</h2><p>${esc(body)}</p>
    ${requireText ? field(`Type ${requireText} to confirm`, 'confirmText', '', { autocomplete: 'off', autocapitalize: 'characters' }) : ''}
    <div class="stack">${buttons.map((b) => `<button type="button" class="btn ${b.cls || 'secondary'}" value="${b.value}"${b.needsText ? ' disabled' : ''}>${esc(b.label)}</button>`).join('')}</div></div>`;
  return new Promise((resolve) => {
    let answered = false;
    const done = (value) => {
      if (answered) return;
      answered = true;
      confirmDialog.close();
      document.body.append(toastBox);
      confirmDialog.innerHTML = ''; // may name a private goal
      opener?.focus?.();
      resolve(value);
    };
    confirmDialog.querySelectorAll('button').forEach((b) => { b.onclick = () => done(b.value); });
    const input = $('input', confirmDialog);
    if (input) input.oninput = () => { $('[value="ok"]', confirmDialog).disabled = input.value !== requireText; };
    confirmDialog.oncancel = (event) => { event.preventDefault(); done(''); };
    confirmDialog.onclose = () => done('');
    confirmDialog.onclick = (event) => { if (event.target === confirmDialog && outside(event, confirmDialog)) done(''); };
    confirmDialog.showModal();
    $('button[value=""]', confirmDialog).focus();
  });
}

/* ---------- Charts (inline SVG, stored data only) ---------- */

const table = (rows) => `<details class="data"><summary>View data</summary><table><tbody>${rows.map(([a, b]) => `<tr><th scope="row">${esc(a)}</th><td>${esc(b)}</td></tr>`).join('')}</tbody></table></details>`;

/* points: [{x (0..slots-1), y, label}] */
function lineChart(title, series, { slots, xLabels, target = null, max = null, format = (v) => P27.num(v, 1) }) {
  const values = series.map((p) => p.y).concat(target === null ? [] : [target]);
  let low = Math.min(...values);
  let high = Math.max(...values);
  if (max !== null) { low = 0; high = max; }
  const room = (high - low) * 0.15 || Math.max(Math.abs(high) * 0.05, 1);
  if (max === null) { low -= room; high += room; }
  const x = (i) => (slots > 1 ? 40 + (i / (slots - 1)) * 270 : 175);
  const y = (v) => 130 - ((v - low) / (high - low)) * 112;
  const grid = [low, (low + high) / 2, high].map((v) => `<line class="grid" x1="36" x2="314" y1="${y(v)}" y2="${y(v)}"/><text x="32" y="${y(v) + 3}" text-anchor="end">${esc(format(v))}</text>`).join('');
  const last = series[series.length - 1];
  return `<figure class="chart"><svg viewBox="0 0 320 160" role="img" aria-label="${esc(`${title}: ${series.map((p) => `${p.label} ${format(p.y)}`).join(', ')}`)}">${grid}
    ${target === null ? '' : `<line class="target-line" x1="36" x2="314" y1="${y(target)}" y2="${y(target)}"/><text x="312" y="${y(target) - 4}" text-anchor="end">Target ${esc(format(target))}</text>`}
    <polyline class="line" points="${series.map((p) => `${x(p.x)},${y(p.y)}`).join(' ')}"/>
    ${series.map((p) => `<circle class="point" cx="${x(p.x)}" cy="${y(p.y)}" r="3"/>`).join('')}
    <text class="value" x="${Math.min(x(last.x), 300)}" y="${y(last.y) - 8}" text-anchor="middle">${esc(format(last.y))}</text>
    ${xLabels.map(([i, text]) => `<text x="${x(i)}" y="152" text-anchor="${text.length > 3 && slots > 1 && i === slots - 1 ? 'end' : 'middle'}">${esc(text)}</text>`).join('')}
    </svg>${table(series.map((p) => [p.label, format(p.y)]))}</figure>`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthKey = (i) => `2027-${String(i + 1).padStart(2, '0')}`;
const monthsSoFar = () => P27.monthsSoFar(today());

const barLabel = (v) => (v < 10000 ? P27.num(v) : v.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 }));

function monthChart(title, values) {
  const high = Math.max(...values, 1);
  const bars = values.map((v, i) => {
    const h = (v / high) * 110;
    const x = 8 + i * 26;
    return `${h ? `<path class="column" d="M${x} 134V${134 - h + Math.min(4, h)}q0-${Math.min(4, h)} 4-${Math.min(4, h)}h10q4 0 4 ${Math.min(4, h)}V134z"/>` : ''}
      <text class="value" x="${x + 9}" y="${128 - h}" text-anchor="middle">${barLabel(v)}</text><text x="${x + 9}" y="152" text-anchor="middle">${MONTHS[i]}</text>`;
  }).join('');
  return `<figure class="chart"><svg viewBox="0 0 320 160" role="img" aria-label="${esc(`${title}: ${values.map((v, i) => `${MONTHS[i]} ${P27.num(v)}`).join(', ')}`)}"><line class="grid" x1="4" x2="316" y1="134" y2="134"/>${bars}</svg>${table(values.map((v, i) => [MONTHS[i], P27.num(v)]))}</figure>`;
}

/* Two series side by side, one pair per month. Null months are left blank; values are in the table. */
function pairChart(title, series) {
  const high = Math.max(...series.flatMap((s) => s.values.map((v) => v ?? 0)), 1);
  const x = (i) => 36 + i * 23.5;
  const grid = [0, high / 2, high].map((v) => `<line class="grid" x1="32" x2="318" y1="${134 - (v / high) * 116}" y2="${134 - (v / high) * 116}"/><text x="28" y="${137 - (v / high) * 116}" text-anchor="end">${esc(barLabel(Math.round(v)))}</text>`).join('');
  const columns = series.map((s, n) => s.values.map((v, i) => (v ? `<rect class="${n ? 'column-b' : 'column'}" x="${x(i) + n * 9}" y="${134 - (v / high) * 116}" width="8" height="${(v / high) * 116}"/>` : '')).join('')).join('');
  const show = (v) => (v === null ? '' : P27.pts(v));
  const spoken = series.map((s) => `${s.name}: ${s.values.map((v, i) => (v === null ? '' : `${MONTHS[i]} ${show(v)}`)).filter(Boolean).join(', ')}`).join('. ');
  return `<figure class="chart"><p class="legend">${series.map((s, n) => `<span><span class="swatch${n ? ' b' : ''}" aria-hidden="true"></span>${esc(s.name)}</span>`).join('')}</p>
    <svg viewBox="0 0 320 160" role="img" aria-label="${esc(`${title}. ${spoken}`)}">${grid}${columns}${MONTHS.map((m, i) => `<text x="${x(i) + 8.5}" y="152" text-anchor="middle">${m}</text>`).join('')}</svg>
    <details class="data"><summary>View data</summary><table><thead><tr><th scope="col">Month</th>${series.map((s) => `<th scope="col">${esc(s.name)}</th>`).join('')}</tr></thead>
    <tbody>${MONTHS.map((m, i) => `<tr><th scope="row">${m}</th>${series.map((s) => `<td>${show(s.values[i])}</td>`).join('')}</tr>`).join('')}</tbody></table></details></figure>`;
}

const hbars = (rows) => `<ul class="hbars">${rows.map((r) => `<li><span class="hbar-name">${esc(r.name)}</span><span class="hbar-value">${esc(r.value)}</span>${bar(r.pct ?? 0, '', r.name)}</li>`).join('')}</ul>`;

/* ---------- Screens ---------- */

function profileMenu() {
  // While signed in this device is one person's, so there is nothing to switch.
  const items = Sync.person()
    ? '<a class="btn ghost" href="#/settings">Account</a>'
    : state.profiles.map((p) => btn('profile', esc(p.name), { arg: p.id, cls: 'ghost', extra: p.id === state.activeProfileId ? 'aria-current="true"' : '' })).join('');
  return `<details class="menu profile-menu"><summary class="btn secondary" aria-label="Profile: ${esc(profile().name)}">${esc(profile().name)} ${icon('down')}</summary>
    <div class="menu-list">${items}<a class="btn ghost" href="#/compete">Compare</a></div></details>`;
}

const syncLine = () => (Sync.person() ? `<a class="sync-state" data-sync href="#/settings">${esc(Sync.status())}</a>` : '');
const pageHead = (title, sub = '', { back = '', action = '' } = {}) => `<header class="page-head">${back}<div class="page-title"><h1 tabindex="-1">${title}</h1>${sub ? `<p class="muted">${sub}</p>` : ''}${syncLine()}</div>${action}${profileMenu()}</header>`;

function checkButton(goal) {
  const day = today();
  const done = goal.checkins.includes(day);
  const closed = day < P27.YEAR_START ? 'Opens Jan 1' : day > P27.YEAR_END ? '2027 is over' : '';
  return `<span class="check-wrap">${btn('checkin', icon('check'), { id: goal.id, cls: `check${done && !closed ? ' on' : ''}`, disabled: !!closed, aria: `${done ? 'Undo check-in' : 'Check in'}: ${goal.title}`, extra: `aria-pressed="${done}"` })}${closed ? `<span class="check-note">${closed}</span>` : ''}</span>`;
}

function goalRow(goal, { plusOne = false, reorder = null } = {}) {
  const p = P27.progress(goal, today());
  const done = goal.status === 'completed';
  let side = '';
  if (reorder) {
    side = `${btn('moveUp', icon('up'), { id: goal.id, cls: 'icon-btn', aria: `Move up: ${goal.title}`, disabled: reorder.first })}${btn('moveDown', icon('down'), { id: goal.id, cls: 'icon-btn', aria: `Move down: ${goal.title}`, disabled: reorder.last })}`;
  } else if (P27.hasCheckins(goal) && !done) side = checkButton(goal);
  else if (plusOne && goal.type === 'numerical' && !P27.isDollars(goal) && !done) side = btn('step', '+1', { id: goal.id, arg: 1, cls: 'secondary', aria: `Add 1: ${goal.title}` });
  return `<li class="row"><a class="row-main" href="#/goal/${esc(goal.id)}">
      <span class="dot ${goal.difficulty}" aria-hidden="true"></span>
      <span class="row-text"><span class="row-title">${esc(goal.title)}</span>
        <span class="row-sub">${cap(goal.difficulty)}${goal.category ? ` · ${esc(goal.category)}` : ''}</span></span>
      <span class="row-metric">${done ? `${icon('check')} ${short(goal.completedAt)}` : esc(p.metric)}</span>
      ${done ? '' : bar(p.pct)}
    </a>${side}</li>`;
}
const rows = (goals, options) => `<ul class="rows">${goals.map((g) => goalRow(g, options)).join('')}</ul>`;

function ring(pct) {
  const length = 2 * Math.PI * 79;
  return `<div class="ring"><svg viewBox="0 0 168 168" role="img" aria-label="Overall completion ${P27.pctText(pct)}">
      <circle class="ring-track" cx="84" cy="84" r="79"/>
      ${pct ? `<circle class="ring-fill" cx="84" cy="84" r="79" stroke-dasharray="${(pct / 100) * length} ${length}" transform="rotate(-90 84 84)"/>` : ''}
    </svg><div class="ring-text"><strong>${P27.pctText(pct)}</strong><span>complete</span></div></div>`;
}

function todaySection() {
  const day = today();
  const year = P27.yearInfo(day);
  if (year.after) return '';
  if (year.before) return readyCard();
  const habits = activeGoals().filter((g) => P27.hasCheckins(g) && g.status !== 'completed');
  if (!habits.length) return section('Today', empty('No habits to check in.'));
  const due = habits.filter((g) => {
    const s = P27.habitStats(g, day);
    return g.checkins.includes(day) || !(s.weekly && s.weekCount >= s.weekNeed);
  });
  const allDone = due.every((g) => g.checkins.includes(day));
  const shown = ui.showAllToday ? due : due.slice(0, 5);
  const list = shown.map((g) => {
    const s = P27.habitStats(g, day);
    return `<li class="row"><a class="row-main" href="#/goal/${esc(g.id)}"><span class="dot ${g.difficulty}" aria-hidden="true"></span>
      <span class="row-text"><span class="row-title">${esc(g.title)}</span><span class="row-sub">${s.weekly ? `${s.weekCount} of ${s.weekNeed} this week` : `${s.current}-day streak`}</span></span></a>${checkButton(g)}</li>`;
  }).join('');
  return section('Today', `${allDone ? '<p class="muted">All checked in for today.</p>' : ''}<ul class="rows">${list}</ul>
    ${due.length > 5 ? btn('showAllToday', ui.showAllToday ? 'Show fewer' : `Show all (${due.length})`, { cls: 'ghost' }) : ''}`);
}

function readyCard() {
  const missing = [];
  for (const g of activeGoals()) {
    const template = P27.templateOf(g);
    if (g.status === 'completed') continue;
    if (template === 'body') { if (g.config.weight.baseline === null || g.config.fat.baseline === null) missing.push(g); }
    else if (template === 'money') { if (g.money.netStart === null) missing.push(g); }
    else if ((g.type === 'performance' || template === 'loan') && g.config.baseline === null) missing.push(g);
  }
  const habits = activeGoals().filter((g) => g.type === 'habit' && !g.config.definition);
  const links = missing.map((g) => `<li><a href="#/goal/${esc(g.id)}">${esc(g.title)}</a></li>`).join('');
  return section('Get ready', `<div class="card"><p>Set starting values and habit rules before January 1.</p>
    ${links ? `<p class="muted">Missing a starting value:</p><ul class="links">${links}</ul>` : ''}
    ${habits.length ? `<p class="muted">${plural(habits.length, 'habit')} with no "definition of done" yet.</p><ul class="links"><li><a href="#/goal/${esc(habits[0].id)}">Define: ${esc(habits[0].title)}</a></li></ul>` : ''}
    ${links || habits.length ? '' : '<p class="muted">Everything is set up.</p>'}</div>`);
}

function renderOverview() {
  const day = today();
  const year = P27.yearInfo(day);
  const goals = activeGoals();
  const s = P27.score(profile(), points());
  const pinned = goals.filter((g) => g.pinned);
  const recent = goals.filter((g) => g.updatedAt && (g.status !== 'not_started' || g.log.length || g.milestones.some((m) => m.done)))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 4);
  const upcoming = goals.filter((g) => g.deadline && g.status !== 'completed').sort((a, b) => a.deadline.localeCompare(b.deadline)).slice(0, 5);
  const elapsed = Math.floor(year.elapsed); // never shows 100% before Dec 31
  const scores = (Sync.person() ? Sync.sides() : state.profiles.map((p) => ({ name: p.name, ...P27.score(p, points()) })))
    .map((x) => `${esc(x.name)} ${x.waiting ? 'not synced yet' : `${P27.pts(x.earned)} pts`}`).join(' · ');

  return `${pageHead('PROJECT 2027', P27.formatDay(day, { weekday: 'long', month: 'long', day: 'numeric' }), { action: btn('quick', `${icon('plus')} Quick update`, { cls: 'primary head-quick' }) })}
    ${syncNotice()}
    ${goals.length ? `<div class="hero card">${ring(s.completion)}
      <div class="hero-stats">
        <p><strong>${s.completed} / ${s.total}</strong><span>goals completed</span></p>
        <p><strong>${P27.pts(s.earned)} / ${P27.num(s.possible)}</strong><span>competition points</span></p>
        <p><strong>${P27.pctText(s.pointsPct)}</strong><span>of available points</span></p>
      </div></div>` : `<div class="card">${noGoals()}</div>`}
    <div class="year">
      <div class="year-text"><span>${year.before ? `Starts in ${plural(year.startsIn, 'day')} · ` : ''}${elapsed}% of year elapsed</span><span>${plural(year.daysLeft, 'day')} left</span></div>
      ${bar(year.elapsed, 'neutral', 'Year elapsed')}
    </div>
    <div class="difficulty-row">${P27.DIFFICULTIES.map((d) => `<div class="cell ${d}">${difficultyTag(d)}<strong>${s.by[d].completed}/${s.by[d].total}</strong><span class="row-sub">${P27.pts(s.by[d].earned)} pts</span>${bar(s.by[d].completion, d, `${cap(d)} completion`)}</div>`).join('')}</div>
    <div class="columns">
      <div>
        ${todaySection()}
        ${btn('quick', `${icon('plus')} Quick update`, { cls: 'primary wide', extra: 'id="quick-main"' })}
        ${section('Pinned', pinned.length ? rows(pinned, { plusOne: true }) : empty('Pin goals to keep them here.', '<a class="btn secondary" href="#/goals">Browse goals</a>'))}
      </div>
      <div>
        ${section('Recently updated', recent.length ? rows(recent) : empty('Nothing logged yet.'))}
        ${section('Upcoming target dates', upcoming.length ? `<ul class="rows">${upcoming.map((g) => `<li class="row"><a class="row-main" href="#/goal/${esc(g.id)}"><span class="dot ${g.difficulty}" aria-hidden="true"></span><span class="row-text"><span class="row-title">${esc(g.title)}</span><span class="row-sub">${g.deadline < day ? '<span class="overdue">Overdue</span> · ' : ''}${P27.formatDay(g.deadline)}</span></span></a></li>`).join('')}</ul>` : empty('No target dates set.'))}
        ${section('Competition', `<a class="card link-row" href="#/compete">${icon('trophy')}<span>${scores}</span>${icon('right')}</a>`)}
      </div>
    </div>`;
}

const noGoals = () => empty(`No goals yet. Add your first goal, or bring in your list: import a starter or backup file in Settings${Sync.on && !Sync.person() ? ', or sign in there' : ''}.`,
  '<a class="btn primary" href="#/goal/new">Add goal</a> <a class="btn secondary" href="#/settings">Open Settings</a>');

/* Goals */

const filtering = () => ui.search.trim() !== '' || ui.status !== 'all' || ui.difficulty !== 'all' || ui.category !== 'all';

function goalList() {
  const all = activeGoals();
  const search = ui.search.trim().toLowerCase();
  const shown = all.filter((g) => (ui.status === 'all' || g.status === ui.status)
    && (ui.difficulty === 'all' || g.difficulty === ui.difficulty)
    && (ui.category === 'all' || g.category === ui.category)
    && (!search || `${g.title} ${g.description} ${g.category}`.toLowerCase().includes(search)));
  if (!all.length) return noGoals();
  const clear = filtering() ? btn('clearFilters', 'Clear filters', { cls: 'ghost' }) : '';
  if (!shown.length) return empty('No goals match.', clear);
  const count = `<div class="list-meta"><span class="muted">${filtering() ? `${shown.length} of ${all.length}` : plural(all.length, 'goal')}</span>${clear}</div>`;
  if (ui.reorder && !filtering()) return count + `<ul class="rows">${shown.map((g, i) => goalRow(g, { reorder: { first: i === 0, last: i === shown.length - 1 } })).join('')}</ul>`;
  if (state.settings.goalsView === 'list') return count + rows(shown);
  return count + `<ul class="cards">${shown.map((g) => {
    const p = P27.progress(g, today());
    return `<li class="card goal-card"><a href="#/goal/${esc(g.id)}">
      <span class="card-top">${difficultyTag(g.difficulty)}<span class="card-icons">${g.pinned ? `<span role="img" aria-label="Pinned">${icon('pin')}</span>` : ''}${g.isPrivate ? `<span role="img" aria-label="Private">${icon('lock')}</span>` : ''}</span></span>
      <span class="row-title">${esc(g.title)}</span>
      <span class="card-metric">${esc(p.metric)}</span>
      ${bar(p.pct)}
      <span class="row-sub">${g.status === 'completed' ? `${icon('check')} Completed ${short(g.completedAt)}` : { not_started: 'Not started', in_progress: 'In progress' }[g.status]}</span>
    </a>${P27.hasCheckins(g) && g.status !== 'completed' ? checkButton(g) : ''}</li>`;
  }).join('')}</ul>`;
}

function renderGoals() {
  const all = activeGoals();
  const archived = profile().goals.filter((g) => g.archived);
  const categories = [...new Set(all.map((g) => g.category).filter(Boolean))].sort();
  if (ui.category !== 'all' && !categories.includes(ui.category)) ui.category = 'all';
  const chips = [['all', 'All'], ['not_started', 'Not started'], ['in_progress', 'In progress'], ['completed', 'Completed']]
    .map(([value, label]) => btn('status', label, { arg: value, cls: 'chip', extra: `aria-pressed="${ui.status === value}"` })).join('');
  const layout = state.settings.goalsView;
  return `${pageHead('Goals', plural(all.length, 'goal'), { action: `<a class="btn primary" href="#/goal/new">${icon('plus')} Add goal</a>` })}
    <div class="search"><label class="sr-only" for="search">Search goals</label>
      <input id="search" type="search" placeholder="Search goals" value="${esc(ui.search)}" autocomplete="off">
      ${btn('clearSearch', icon('x'), { cls: 'icon-btn', aria: 'Clear search' })}</div>
    <div class="chips" role="group" aria-label="Status">${chips}</div>
    <div class="toolbar">
      <label class="sr-only" for="difficulty-filter">Difficulty</label>
      <select id="difficulty-filter" data-change="difficulty">${[['all', 'All difficulties'], ['easy', 'Easy'], ['medium', 'Medium'], ['hard', 'Hard']].map(([v, t]) => `<option value="${v}"${ui.difficulty === v ? ' selected' : ''}>${t}</option>`).join('')}</select>
      <label class="sr-only" for="category-filter">Category</label>
      <select id="category-filter" data-change="category"><option value="all">All categories</option>${categories.map((c) => `<option value="${esc(c)}"${ui.category === c ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select>
      ${btn('goalsView', icon('list'), { arg: 'list', cls: 'toggle', aria: 'List view', extra: `aria-pressed="${layout === 'list'}"` })}
      ${btn('goalsView', icon('cards'), { arg: 'cards', cls: 'toggle', aria: 'Card view', extra: `aria-pressed="${layout === 'cards'}"` })}
      ${btn('reorder', ui.reorder ? 'Done' : 'Reorder', { cls: 'toggle', disabled: filtering() || all.length < 2, extra: `aria-pressed="${ui.reorder}"` })}
    </div>
    <p class="hint" id="reorder-note"${filtering() ? '' : ' hidden'}>Clear filters to reorder.</p>
    <div id="goal-list">${goalList()}</div>
    ${archived.length ? `<div class="archived">${btn('toggleArchived', `Archived (${archived.length}) ${icon(ui.showArchived ? 'up' : 'down')}`, { cls: 'ghost', extra: `aria-expanded="${ui.showArchived}"` })}
      ${ui.showArchived ? `<ul class="rows">${archived.map((g) => `<li class="row"><span class="row-main static"><span class="dot ${g.difficulty}" aria-hidden="true"></span><span class="row-text"><span class="row-title">${esc(g.title)}</span><span class="row-sub">${cap(g.difficulty)}</span></span></span>${btn('restore', 'Restore', { id: g.id })}${btn('deleteGoal', 'Delete', { id: g.id, cls: 'destructive' })}</li>`).join('')}</ul>` : ''}</div>` : ''}`;
}

/* Activity */

function timeline() {
  const owner = profile();
  const kinds = { completions: 'completion', progress: 'progress', notes: 'note' };
  const all = owner.activity.filter((a) => ui.timeline === 'all' || a.kind === kinds[ui.timeline])
    .sort((a, b) => b.day.localeCompare(a.day) || b.at.localeCompare(a.at));
  const chips = [['all', 'All'], ['completions', 'Completions'], ['progress', 'Progress'], ['notes', 'Notes']]
    .map(([v, t]) => btn('timeline', t, { arg: v, cls: 'chip', extra: `aria-pressed="${ui.timeline === v}"` })).join('');
  let day = '';
  const items = all.slice(0, ui.limit).map((a) => {
    const goal = a.goalId ? findGoal(a.goalId) : null;
    const heading = a.day !== day ? `<li class="day-head"><h2>${P27.formatDay((day = a.day), { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</h2></li>` : '';
    const inner = `<span class="kind">${icon({ completion: 'check', progress: 'activity', note: 'note' }[a.kind])}</span>
      <span class="row-text"><span class="row-title">${goal ? esc(goal.title) : 'Reflection'}</span><span class="row-sub">${esc(a.text)}</span></span>
      <time datetime="${a.at}">${new Date(a.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}</time>`;
    return `${heading}<li class="row">${goal ? `<a class="row-main" href="#/goal/${esc(goal.id)}">${inner}</a>` : `<span class="row-main static">${inner}</span>${btn('deleteNote', icon('x'), { id: a.id, cls: 'icon-btn', aria: 'Delete note' })}`}</li>`;
  }).join('');
  return `<div class="chips" role="group" aria-label="Filter">${chips}</div>
    <form data-form="note" class="card" novalidate>${field('Add a note or reflection', 'note', '', { type: 'textarea', maxlength: 4000 })}<button class="btn secondary">Add note</button></form>
    ${all.length ? `<ul class="rows timeline">${items}</ul>` : empty(ui.timeline === 'all' ? 'Your progress will appear here.' : 'Nothing here yet.')}
    ${all.length > ui.limit ? btn('more', 'Show more', { cls: 'secondary wide' }) : ''}`;
}

function insights() {
  const goals = activeGoals();
  const done = goals.filter((g) => g.status === 'completed').sort((a, b) => b.completedAt.localeCompare(a.completedAt));
  const months = monthsSoFar();
  const byMonth = P27.monthly(profile(), points(), today()).slice(0, months);
  const overall = byMonth.map((m, i) => ({ x: i, y: m.completion, label: MONTHS[i] }));
  // Net change: progress can go down, so a month can be negative.
  const net = byMonth.map((m, i) => Math.round((m.earned - (i ? byMonth[i - 1].earned : 0)) * 100) / 100);
  const widest = Math.max(...net.map(Math.abs), 1);
  const signedPts = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${P27.pts(Math.abs(v))}`;
  const perMonth = MONTHS.map((_, i) => done.filter((g) => g.completedAt.startsWith(monthKey(i))));
  const slice = perMonth.slice(0, months);
  const inYear = perMonth.some((m) => m.length);
  const card = (title, body, cls = '') => `<section class="card ${cls}"><h2 class="label">${title}</h2>${body}</section>`;
  const habits = goals.filter(P27.hasCheckins);
  const categories = [...new Set(goals.map((g) => g.category || 'Uncategorized'))].sort();
  return `<div class="insights">
    ${card('Overall progress over time', overall.length ? lineChart('Completion percentage by month', overall, { slots: 12, max: 100, xLabels: MONTHS.map((m, i) => [i, m]), format: P27.pctText }) : empty('Your progress line starts on January 1, 2027.'), 'span')}
    ${card('Goals completed per month', `${inYear ? monthChart('Goals completed by month', slice.map((m) => m.length)) : empty('Complete a goal to see monthly totals.')}
      <h3 class="label">Completion history</h3>${done.length ? `<ul class="history">${done.map((g) => `<li><a href="#/goal/${esc(g.id)}">${esc(g.title)}</a><span class="muted">${P27.formatDay(g.completedAt)}</span></li>`).join('')}</ul>` : '<p class="muted">No completed goals yet.</p>'}`)}
    ${card('Points per month (net change)', net.some(Boolean) ? `<ul class="hbars net">${net.map((v, i) => `<li><span class="hbar-name">${MONTHS[i]}</span><span class="hbar-value">${signedPts(v)}</span><span class="bar${v < 0 ? ' down' : ''}" aria-hidden="true"><span style="width:${(Math.abs(v) / widest) * 100}%"></span></span></li>`).join('')}</ul>` : empty(months ? 'No points yet.' : 'Monthly points start in January 2027.'))}
    ${card('Habit consistency', habits.length ? hbars(habits.map((g) => { const c = P27.habitStats(g, today()).consistency; return { name: g.title, pct: c, value: c === null ? '—' : P27.pctText(c) }; })) : empty('No habit goals.'))}
    ${card('Completion by category', goals.length ? hbars(categories.map((c) => { const inCategory = goals.filter((g) => (g.category || 'Uncategorized') === c); const n = inCategory.filter((g) => g.status === 'completed').length; return { name: c, pct: (n / inCategory.length) * 100, value: `${n}/${inCategory.length}` }; })) : empty('No goals yet.'))}
  </div>`;
}

const REVIEW_FIELDS = [['well', 'What went well'], ['accomplished', 'What I accomplished'], ['struggled', 'What I struggled with'], ['priorities', 'Priorities for next month']];

function review() {
  ui.reviewMonth ||= monthKey(Math.max(monthsSoFar(), 1) - 1);
  const saved = profile().reviews;
  const current = saved[ui.reviewMonth] || {};
  const monthName = (m) => P27.formatDay(`${m}-01`, { month: 'long', year: 'numeric' });
  return `<form data-form="review" class="card" novalidate>
      ${selectField('Month', 'month', ui.reviewMonth, MONTHS.map((_, i) => [monthKey(i), monthName(monthKey(i))]), { 'data-change': 'reviewMonth' })}
      ${REVIEW_FIELDS.map(([key, label]) => field(label, key, current[key] || '', { type: 'textarea', maxlength: 5000 })).join('')}
      <p class="hint">Saves as you type.</p>
      <button class="btn primary">Save review</button></form>
    ${section('Saved reviews', Object.keys(saved).length ? `<ul class="rows">${Object.keys(saved).sort().reverse().map((m) => `<li class="row">${btn('openReview', `${monthName(m)} ${icon('right')}`, { arg: m, cls: 'ghost wide' })}</li>`).join('')}</ul>` : empty('No saved reviews yet.'))}`;
}

function renderActivity() {
  const tabs = [['timeline', 'Timeline'], ['insights', 'Insights'], ['review', 'Review']]
    .map(([v, t]) => btn('tab', t, { arg: v, cls: 'segment', extra: `aria-pressed="${ui.tab === v}"` })).join('');
  return `${pageHead('Activity')}<div class="segmented" role="group" aria-label="Activity view">${tabs}</div>${{ timeline, insights, review }[ui.tab]()}`;
}

/* Settings */

/* ---------- Sync screens ---------- */

const nameOf = (id) => (id === Sync.person() ? profile().name : Sync.meta().remote?.people?.[id]?.name || state.profiles.find((p) => p.id === id).name);
const valuesText = (v) => P27.DIFFICULTIES.map((d) => `${cap(d)} ${P27.num(v[d])}`).join(' · ');

const takeOverButton = () => btn('takeOver', ui.authBusy ? 'Working…' : 'Track on this device from now on', { cls: 'primary', disabled: ui.authBusy });

/* Things that need a decision, shown at the top of the Overview. */
function syncNotice() {
  if (!Sync.person()) return '';
  const m = Sync.meta();
  const card = (text, buttons) => `<div class="card notice"><p>${text}</p><div class="buttons">${buttons}</div></div>`;
  const account = '<a class="btn secondary" href="#/settings">Open Account</a>';
  if (m.expired) return card('Your sign-in has expired. Everything on this device is kept. Sign in again to keep syncing.', account);
  if (m.mode === 'choosing') return card('Choose how this device syncs.', account);
  if (m.lost) return card('Another device is now tracking your goals. This one has stopped uploading. Everything on it is kept.', account);
  const q = m.remote?.proposal;
  if (q && q.from_person !== Sync.person()) return card(`${esc(nameOf(q.from_person))} proposes new point values.`, '<a class="btn secondary" href="#/settings">Review</a>');
  return '';
}

function signInForm() {
  return `<form data-form="signin" class="auth" novalidate>
      ${field('Email', 'email', '', { type: 'email', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false' })}
      ${field('Password', 'password', '', { type: 'password', autocomplete: 'current-password' })}
      ${ui.authError ? `<p class="error-text" role="alert">${icon('alert')} ${esc(ui.authError)}</p>` : ''}
      <button class="btn primary"${ui.authBusy ? ' disabled' : ''}>${ui.authBusy ? 'Signing in…' : 'Sign in'}</button>
    </form>`;
}

function accountBody() {
  if (Sync.error) return `<p class="error-text" role="alert">${icon('alert')} ${esc(Sync.error)}</p>`;
  const who = Sync.person();
  if (!who) {
    return `<p>Sign in to track on your own phone and see each other's score.</p>${signInForm()}
      <p class="hint">Accounts are made by the project owner; there is no sign-up here. Forgot your password? Ask the owner to reset the account.</p>`;
  }
  const m = Sync.meta();
  const out = btn('signOut', 'Sign out', { cls: 'ghost' });
  const problem = ui.authError && !m.expired ? `<p class="error-text" role="alert">${icon('alert')} ${esc(ui.authError)}</p>` : '';
  const head = `<p>Signed in as <strong>${esc(profile().name)}</strong> · <span data-sync>${esc(Sync.status())}</span></p>`;
  if (m.expired) return `${head}<p>Your sign-in expired. Sign in again; nothing on this device is lost.</p>${signInForm()}${out}`;
  if (m.mode === 'choosing') {
    return `${head}<p>Only one device uploads your goals at a time, and another one has been doing it.</p>
      <p class="hint"><strong>Track on this device</strong> brings in the synced goals and stops the other device uploading. Goals with progress recorded here keep this device's version; a backup copy is saved first. <strong>View only</strong> changes nothing here and uploads nothing.</p>
      ${problem}<div class="buttons">${takeOverButton()}${btn('viewOnly', 'View only', { disabled: ui.authBusy })}${out}</div>`;
  }
  const password = `<details class="password"${ui.passwordOpen ? ' open' : ''}><summary class="btn secondary">Change password</summary>
    <form data-form="password" class="auth" novalidate>
      ${field('Current password', 'current', '', { type: 'password', autocomplete: 'current-password' })}
      ${field('New password (at least 8 characters)', 'next', '', { type: 'password', autocomplete: 'new-password' })}
      ${field('New password again', 'again', '', { type: 'password', autocomplete: 'new-password' })}
      ${ui.passwordNote ? `<p class="hint" role="status">${esc(ui.passwordNote)}</p>` : ''}
      <button class="btn secondary">Save new password</button></form></details>`;
  if (m.mode === 'viewing') {
    return `${head}<p>${m.lost ? 'Another device took over tracking. This one has stopped uploading, and everything on it is kept.' : 'View only. This device uploads nothing; the comparison shows what your tracking device has synced.'}</p>
      ${problem}<div class="buttons">${takeOverButton()}${out}</div>${password}`;
  }
  const kept = (m.keptPrivate || []).map((id) => findGoal(id)).filter((g) => g?.isPrivate);
  const keptNote = kept.length ? `<p role="status">Kept private because this device and your synced copy disagreed: ${kept.map((g) => esc(g.title)).join(', ')}. To share one, edit it and untick “Private in comparison”.</p>` : '';
  return `${head}${keptNote}<p class="hint">This device uploads your progress. The other person sees your scores, and your goals that are not private. Notes, health and money figures never leave this device.</p>
    ${m.problem ? `<p class="error-text" role="alert">${icon('alert')} Sync problem: ${esc(m.problem)}. Your changes are saved here and will be sent later.</p>` : ''}
    <div class="buttons">${btn('syncNow', 'Sync now')}${out}</div>${password}`;
}

function pointsGroup() {
  const p = points();
  const inputs = `<div class="trio">${P27.DIFFICULTIES.map((d) => numberField(`${cap(d)} points`, d, p[d], { inputmode: 'numeric' })).join('')}</div>`;
  const compare = `<a class="btn secondary" href="#/compete">${icon('trophy')} Open comparison</a>`;
  if (!Sync.person()) {
    return `<form data-form="points" novalidate>${inputs}
      <label class="checkbox"><input type="checkbox" name="agree"> We both agree to these values</label>
      <div class="buttons"><button class="btn secondary">Save points</button>${btn('resetPoints', `Reset to ${defaultPointsText}`, { cls: 'ghost' })}</div></form>${compare}`;
  }
  const q = Sync.meta().remote?.proposal;
  const mine = q?.from_person === Sync.person();
  const waiting = !q ? ''
    : mine ? `<p>You proposed ${valuesText(q)}. Waiting for an answer.</p><div class="buttons">${btn('declinePoints', 'Withdraw', { id: q.id })}</div>`
      : `<p><strong>${esc(nameOf(q.from_person))}</strong> proposes ${valuesText(q)}.</p><div class="buttons">${btn('acceptPoints', 'Accept', { id: q.id, cls: 'primary' })}${btn('declinePoints', 'Decline', { id: q.id })}</div>`;
  return `<p class="muted">Shared by both of you: ${valuesText(p)}</p>${waiting}
    ${q && !mine ? '' : `<form data-form="propose" novalidate>${inputs}<button class="btn secondary">Propose new values</button></form>
    <p class="hint">Nothing changes until the other person accepts.</p>`}${compare}`;
}

function renderSettings() {
  const { goalsView, lastExport } = state.settings;
  const who = Sync.person();
  const group = (title, body, cls = '') => section(title, `<div class="card ${cls}">${body}</div>`);
  const singles = (who ? [profile()] : state.profiles).map((x) => btn('exportOne', `Export ${esc(x.name)} only`, { arg: x.id })).join('');
  return `${pageHead('Settings')}
    ${Sync.on || Sync.error ? group('Account and sync', accountBody()) : ''}
    ${group('Profile', `<p>Viewing <strong>${esc(profile().name)}</strong></p>
      ${who ? '' : `<div class="buttons">${state.profiles.map((x) => btn('profile', esc(x.name), { arg: x.id, cls: 'toggle', extra: `aria-pressed="${x.id === state.activeProfileId}"` })).join('')}</div>`}
      <form data-form="rename" novalidate class="inline-form">${field('Rename this profile', 'name', profile().name, { maxlength: 30 })}<button class="btn secondary">Rename</button></form>
      <p class="hint">${who ? 'While you are signed in this device shows your profile only.' : 'Profiles are stored only on this device and browser. Anyone using this device can switch profiles.'}</p>`)}
    ${group('Competition', pointsGroup())}
    ${group('Preferences', selectField('Default goals view', 'goalsView', goalsView, [['list', 'List'], ['cards', 'Cards']], { 'data-change': 'goalsView' }))}
    ${group('Backup', `<p class="muted">${lastExport ? `Last export: ${P27.formatDay(lastExport)}` : 'No backup exported yet.'}</p>
      <p class="hint">A backup holds private notes, health and money figures in plain text. "Export JSON" holds both profiles on this device; "only" holds one person's, which is the file to hand over.${who ? ` Import replaces ${esc(profile().name)}'s profile only.` : ''}</p>
      <div class="buttons">${btn('export', 'Export JSON')}${btn('import', 'Import JSON', { extra: 'id="import-btn"' })}</div>
      <div class="buttons">${singles}</div>
      ${Store.latestBackup('takeover') ? `<div class="buttons">${btn('exportTakeover', 'Export the copy saved before syncing', { cls: 'ghost' })}</div>` : ''}
      <input type="file" id="import-file" accept=".json,application/json" data-change="importFile" hidden>
      ${ui.importError ? `<p class="error-text" role="alert">${icon('alert')} ${esc(ui.importError)}</p>` : ''}`)}
    ${group('About', `<h3>Install on iPhone</h3><ol><li>Open this app's https web address in Safari.</li><li>Tap the Share button.</li><li>Tap "Add to Home Screen", then "Add".</li><li>Open it from the home screen and enter your data there.</li></ol>
      <p class="muted">PROJECT 2027 · version 1.2 · data format ${P27.SCHEMA_VERSION}</p>`)}
    ${group('Danger zone', `<p>Erase everything stored on this device.${who ? ' You will be signed out; the synced copy stays online.' : ''}</p>${btn('reset', 'Reset all data', { cls: 'destructive' })}`, 'danger')}`;
}

/* Competition: built only from P27.summary, never from raw goals. */

const percentSource = (source, date) => ({ complete: 'Marked complete', carried: `Carried over from your other device, ${date && short(date)}`, calculated: 'Calculated', manual: `Manual, set ${date && short(date)}`, agreed: `Agreed ${date && short(date)}` })[source];

function reviewForm(s) {
  const agreed = s.reviewable.filter((g) => g.source === 'agreed');
  return `<form data-form="agree" data-profile="${s.id}" novalidate>
      <h3>${esc(s.name)}</h3>
      ${s.reviewable.length ? `${selectField('Goal', 'goal', s.reviewable[0].id, s.reviewable.map((g) => [g.id, `${g.title} (${P27.pctText(g.pct)})`]))}
      ${numberField('Agreed percentage (0 to 100)', 'pct', '')}
      <button class="btn secondary">Save agreed percentage</button>` : '<p class="muted">No goals available to review.</p>'}
      ${agreed.length ? `<ul class="public">${agreed.map((g) => `<li>${esc(g.title)} <span class="muted">${P27.num(g.pct)}% · Agreed ${short(g.date)}</span></li>`).join('')}</ul>` : ''}
    </form>`;
}

function renderCompete() {
  const day = today();
  const year = P27.yearInfo(day);
  const synced = !!Sync.person();
  const sides = synced ? Sync.sides() : state.profiles.map((p) => P27.summary(p, points(), day));
  const [a, b] = sides;
  const gap = Math.round(Math.abs(a.earned - b.earned) * 100) / 100;
  const waiting = sides.find((s) => s.waiting);
  const leader = gap && !waiting ? (a.earned > b.earned ? a : b) : null;
  const updated = (s) => (s.at ? `<p class="hint">Last synced ${esc(new Date(s.at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</p>` : '');
  const column = (s) => `<section class="card versus-col${leader === s ? ' leading' : ''}" data-profile="${s.id}">
      <h2>${esc(s.name)}</h2>
      <p class="badge">${waiting ? '&nbsp;' : !leader ? 'Tied' : leader === s ? 'Leading' : '&nbsp;'}</p>
      ${updated(s)}
      ${s.stalePoints ? `<p class="hint">Still uses the old point values until ${esc(s.name)} next opens the app.</p>` : ''}
      ${s.total ? `
        <p class="metric">${P27.pts(s.earned)}</p><p class="muted">points of ${P27.num(s.possible)} possible (${P27.pctText(s.pointsPct)})</p>
        <p><strong>${P27.pctText(s.completion)}</strong> overall completion</p>
        <p><strong>${s.completed}/${s.total}</strong> fully completed</p>
        <p><strong>${s.inProgress}</strong> in progress</p>
        <dl>${P27.DIFFICULTIES.map((d) => `<div class="${d}"><dt>${difficultyTag(d)}</dt><dd>${P27.pctText(s.by[d].completion)} · ${s.by[d].completed}/${s.by[d].total} done</dd><dd>${P27.pts(s.by[d].earned)} of ${P27.num(s.by[d].possible)} pts</dd>${bar(s.by[d].completion, d, `${cap(d)} completion`)}</div>`).join('')}</dl>`
      : s.waiting ? '<p class="muted">Nothing synced yet.</p>'
        : `<p class="muted">No goals yet</p>${synced ? '' : btn('setup', `Set up ${esc(s.name)}'s goals`, { arg: s.id })}`}
    </section>`;
  const accomplishments = (s) => `<div><h3>${esc(s.name)}</h3>${s.recent.length ? `<ul class="public">${s.recent.map((r) => `<li>${r.title === null ? `<span class="muted">${icon('lock')} Private goal</span>` : esc(r.title)} <span class="muted">${short(r.date)}</span></li>`).join('')}</ul>` : '<p class="muted">Nothing completed yet.</p>'}</div>`;
  const card = (title, body) => `<section class="card"><h2 class="label">${title}</h2>${body}</section>`;
  return `${pageHead(`${esc(a.name)} vs ${esc(b.name)}`, synced ? 'Synced between your devices.' : 'Local profiles on this device only.', { back: `<a class="btn ghost back" href="#/overview" aria-label="Back to Overview">${icon('left')}</a>` })}
    <section class="card leader"><p class="leader-name">${waiting ? `Waiting for ${esc(waiting.name)} to sync` : leader ? `${esc(leader.name)} leads by ${P27.pts(gap)} points` : `Tied at ${P27.pts(a.earned)} points`}</p>
      <p class="muted">${waiting ? '' : `Point difference ${P27.pts(gap)} · `}${plural(year.daysLeft, 'day')} left in 2027</p></section>
    <div class="versus">${sides.map(column).join('')}</div>
    ${card('Monthly progress (points at month end)', monthsSoFar() ? pairChart('Points at each month end', sides.map((s) => ({ name: s.name, values: s.monthly }))) : empty('Monthly points appear from January 2027.'))}
    ${card('Recent accomplishments', `<div class="duo top">${sides.map(accomplishments).join('')}</div>`)}
    ${synced ? '<p class="hint">"Review together" is for one shared device. While signed in, each of you sets your own percentages.</p>'
      : `<details class="card review-together"${ui.reviewOpen ? ' open' : ''}><summary>Review together</summary>
      <p class="hint">Optional. Both of you do this together, on this device. It is not remote voting. An agreed percentage replaces the calculated one until the owner changes it. Private goals are not listed.</p>
      ${sides.map(reviewForm).join('')}</details>`}
    ${Sync.on && !synced ? '<p class="hint"><a href="#/settings">Sign in</a> to compare between two phones.</p>' : ''}`;
}

/* ---------- Goal sheet: detail, edit form and quick update ---------- */

/* Says so when a manual or agreed percentage is hiding tracked progress. */
function overrideNote(goal) {
  const { source, date } = P27.completion(goal);
  if (source === 'carried') return `<p class="hint override-note">Carried over from your other device (${short(date)}); its details are not here. What you record on this device is not counted until you choose "Use calculated percentage".</p>`;
  const tracked = (goal.type === 'milestone' && goal.milestones.length) || (goal.type === 'habit' && goal.checkins.length);
  if ((source !== 'manual' && source !== 'agreed') || !tracked) return '';
  const calculated = P27.completion({ ...goal, overrides: [] }).pct;
  return `<p class="hint override-note">Tracked progress (${P27.pctText(calculated)}) is not counted while the ${source} percentage is in use. Choose "Use calculated percentage" to count it.</p>`;
}

/* What the goal is worth right now and which percentage is in use. */
function scoreBlock(goal) {
  const c = P27.completion(goal);
  const manual = c.source === 'manual' || c.source === 'agreed' || c.source === 'carried';
  return `<div class="card score">
    <p class="status-line"><span>Completion <strong>${manual ? `${P27.num(c.pct)}%` : P27.pctText(c.pct)}</strong></span><span><strong>${P27.pts(P27.goalPoints(goal, points()))}</strong> of ${P27.num(points()[goal.difficulty])} pts</span></p>
    <p class="hint source">${percentSource(c.source, c.date)}${goal.archived ? ' · archived goals do not count' : ''}</p>
    ${c.note ? `<p class="hint">${esc(c.note)}</p>` : ''}
    ${overrideNote(goal)}
    ${c.source === 'carried' ? btn('clearOverride', 'Use calculated percentage', { id: goal.id, cls: 'ghost' }) : ''}
    ${goal.type === 'habit' && c.source === 'calculated' ? `<p class="hint">Completion is the share of every ${goal.config.frequency === 'weekly' ? 'week' : 'day'} in 2027. Consistency below covers only the time so far.</p>` : ''}
  </div>`;
}

function overrideBlock(goal) {
  if (!P27.MANUAL_TYPES.includes(goal.type) || goal.status === 'completed') return '';
  const manual = !['calculated', 'carried'].includes(P27.completion(goal).source);
  return `<div class="override"><form data-form="override" data-id="${esc(goal.id)}" class="inline-form" novalidate>${numberField('Manual percentage (0 to 100)', 'pct', '')}<button class="btn secondary">Set</button></form>
    ${manual ? btn('clearOverride', 'Use calculated percentage', { id: goal.id, cls: 'ghost' }) : ''}</div>`;
}

/* Check-ins for a milestone goal: streak and consistency only. */
const practiceBlock = (goal) => (P27.templateOf(goal) === 'practice' ? section('Practice check-ins', `<p class="hint">Streak and consistency are for you. They never add points; the milestones do.</p>${habitControl(goal)}`) : '');

function milestonesBlock(goal) {
  const list = goal.milestones.map((m, i) => `<li class="milestone">
      ${btn('toggleStep', icon('check'), { id: goal.id, arg: m.id, cls: `check${m.done ? ' on' : ''}`, aria: `${m.done ? 'Mark not done' : 'Mark done'}: ${m.title}`, extra: `aria-pressed="${m.done}"` })}
      <textarea id="step-${esc(m.id)}" rows="${Math.ceil(m.title.length / 30) || 1}" maxlength="200" aria-label="Step ${i + 1}" data-change="renameStep" data-id="${esc(goal.id)}" data-arg="${esc(m.id)}">${esc(m.title)}</textarea>
      <span class="step-tools">${btn('stepUp', icon('up'), { id: goal.id, arg: m.id, cls: 'icon-btn', aria: `Move step up: ${m.title}`, disabled: i === 0 })}${btn('stepDown', icon('down'), { id: goal.id, arg: m.id, cls: 'icon-btn', aria: `Move step down: ${m.title}`, disabled: i === goal.milestones.length - 1 })}${btn('deleteStep', icon('x'), { id: goal.id, arg: m.id, cls: 'icon-btn', aria: `Delete step: ${m.title}` })}</span></li>`).join('');
  const count = goal.milestones.filter((m) => m.done).length;
  return section('Milestones', `${goal.milestones.length ? `<p class="muted">${count} of ${goal.milestones.length} complete</p><ul class="milestones">${list}</ul>` : empty('Add the first step.')}
    <form data-form="step" data-id="${esc(goal.id)}" class="inline-form" novalidate>${field('New step', 'step', '', { maxlength: 200, autocomplete: 'off' })}<button class="btn secondary">Add step</button></form>`);
}

function valueControl(goal) {
  const template = P27.templateOf(goal);
  const entry = P27.currentEntry(goal);
  const value = entry ? entry.value : 0;
  const editing = goal.log.find((e) => e.id === ui.entryId);
  const stepper = `<div class="stepper">${btn('step', '−1', { id: goal.id, arg: -1, aria: 'Subtract 1', disabled: value < 1 })}<strong>${entry ? P27.num(entry.value) : '—'}</strong>${btn('step', '+1', { id: goal.id, arg: 1, aria: 'Add 1' })}</div>`;
  const form = (body, label) => `<form data-form="value" data-id="${esc(goal.id)}" novalidate>${body}<div class="buttons"><button class="btn primary">${label}</button>${editing ? btn('cancelEntry', 'Cancel', { cls: 'ghost' }) : ''}</div></form>`;
  const dateField = editing ? field('Date', 'date', editing.date, { type: 'date', max: today() }) : '';
  if (template === 'coaches') {
    const students = entry?.students ?? null;
    return stepper + form(`<div class="duo">${numberField('Active coaches', 'value', editing ? editing.value : entry?.value)}${numberField('Coach-referred students', 'students', editing ? editing.students : students)}</div>${dateField}`, editing ? 'Save changes' : 'Save')
      + `<p>Average students per coach: <strong>${entry && entry.value > 0 ? P27.num((students || 0) / entry.value, 1) : '—'}</strong></p>
        <p class="muted">Coaches ${entry ? P27.num(entry.value) : '—'} / ${P27.num(goal.config.target ?? 0)}</p>${bar(goal.config.target ? Math.min(100, (value / goal.config.target) * 100) : 0, '', 'Coaches')}
        <p class="muted">Students ${students === null ? '—' : P27.num(students)} / ${P27.num(goal.config.target2 ?? 0)} (approximate)</p>${bar(goal.config.target2 ? Math.min(100, ((students || 0) / goal.config.target2) * 100) : 0, '', 'Students')}`;
  }
  if (template === 'loan') {
    const start = goal.config.baseline;
    return `<p class="metric">${entry ? P27.money(entry.value) : '—'}</p><p class="muted">remaining balance</p>
      <form data-form="loanStart" data-id="${esc(goal.id)}" class="inline-form" novalidate>${numberField('Starting balance', 'start', start)}<button class="btn secondary">Save</button></form>
      ${form(`<div class="duo">${numberField('Remaining balance', 'value', editing ? editing.value : '')}${field('Date', 'date', editing?.date || today(), { type: 'date', max: today() })}</div>`, editing ? 'Save changes' : 'Log balance')}
      <p>Paid off: <strong>${start > 0 && entry ? `${P27.money(Math.max(0, start - entry.value))} of ${P27.money(start)}` : '—'}</strong></p>`;
  }
  if (P27.isDollars(goal)) {
    return `<p class="metric">${entry ? P27.money(entry.value) : '—'}</p><p class="muted">of ${goal.config.target === null ? '—' : P27.money(goal.config.target)}</p>
      ${form(`${numberField(editing ? 'Amount' : 'Current amount', 'value', editing ? editing.value : '')}${dateField}`, editing ? 'Save changes' : 'Save')}`;
  }
  if (template === 'golfers') {
    return stepper + form(`<div class="duo">${field('Month', 'month', editing ? editing.month : today().slice(0, 7), { type: 'month', max: today().slice(0, 7) })}${numberField('Total golfers', 'value', editing ? editing.value : '')}</div>`, editing ? 'Save changes' : 'Log month')
      + '<p class="hint">Exclude coach-referred students.</p>';
  }
  const books = template === 'books';
  return `${stepper}${books ? `${field('Book title (optional, used by +1)', 'bookTitle', '', { maxlength: 200, autocomplete: 'off' })}` : ''}
    ${form(`${numberField(editing ? 'Value' : 'Set value', 'value', editing ? editing.value : '')}${dateField}`, editing ? 'Save changes' : 'Save')}
    ${books ? `<div class="books-bar">${bar(Math.min(100, (value / (goal.config.target2 || 10)) * 100), '', 'Books toward stretch target')}${goal.config.target2 > goal.config.target ? `<span class="tick" style="left:${(goal.config.target / goal.config.target2) * 100}%"></span>` : ''}</div>
      <p class="muted">Minimum ${P27.num(goal.config.target ?? 0)} · Stretch ${P27.num(goal.config.target2 ?? 0)}</p>
      ${goal.config.target2 !== null && value >= goal.config.target2 ? '<p class="note-ok">Stretch target reached.</p>' : ''}` : ''}`;
}

function moneyControl(goal) {
  const total = P27.earnings(goal);
  const editing = goal.income.find((e) => e.id === ui.entryId);
  const { netStart, netCurrent } = goal.money;
  const netChange = netStart === null || netCurrent === null ? null : netCurrent - netStart;
  const before = today() < P27.YEAR_START;
  const last = [today(), P27.YEAR_END].sort()[0];
  return `<div class="card"><h3 class="label">Earnings in 2027</h3>
      <p class="metric">${total === null ? '—' : P27.money(total)}</p><p class="muted">of ${goal.config.target === null ? '—' : P27.money(goal.config.target)}</p>
      ${before ? '<p class="hint">Earnings tracking opens Jan 1.</p>' : `
      ${goal.income.length ? '<p class="hint">Total is the sum of your income entries.</p>' : `<form data-form="earnings" data-id="${esc(goal.id)}" class="inline-form" novalidate>${numberField('Total earned so far', 'total', goal.money.manual)}<button class="btn secondary">Save total</button></form>`}
      <form data-form="income" data-id="${esc(goal.id)}" novalidate><div class="duo">${numberField(editing ? 'Amount' : 'Income amount', 'amount', editing?.amount)}${field('Date', 'date', editing?.date || last, { type: 'date', min: P27.YEAR_START, max: last })}</div>
        ${field('Source', 'source', editing?.source || '', { maxlength: 120 })}<div class="buttons"><button class="btn primary">${editing ? 'Save changes' : 'Add income'}</button>${editing ? btn('cancelEntry', 'Cancel', { cls: 'ghost' }) : ''}</div></form>`}
    </div>
    <div class="card"><h3 class="label">Net worth</h3>
      <form data-form="networth" data-id="${esc(goal.id)}" novalidate><div class="duo">${field('Starting', 'netStart', netStart ?? '', { inputmode: 'text', autocomplete: 'off' })}${field('Current', 'netCurrent', netCurrent ?? '', { inputmode: 'text', autocomplete: 'off' })}</div>
      <p>Change: <strong>${netChange === null ? '—' : `${netChange > 0 ? '+' : ''}${P27.money(netChange)}`}</strong></p>
      <button class="btn secondary">Save net worth</button></form>
      <p class="hint">Net worth is tracked separately and does not count toward earnings.</p></div>`;
}

function golfControl(goal) {
  const average = P27.scoringAverage(goal);
  const editing = goal.rounds.find((e) => e.id === ui.entryId);
  const count = P27.roundsIn2027(goal).length;
  const last = [today(), P27.YEAR_END].sort()[0];
  return `<p class="metric">${average === null ? '—' : P27.formatAverage(average, goal.config.target)}</p>
    <p class="muted">scoring average over ${plural(count, 'round')} · target below ${goal.config.target === null ? '—' : P27.num(goal.config.target)}</p>
    ${today() < P27.YEAR_START ? '<p class="hint">Round logging opens Jan 1.</p>' : `<form data-form="round" data-id="${esc(goal.id)}" novalidate>
      <div class="duo">${numberField('Score', 'score', editing?.score, { inputmode: 'numeric' })}${field('Date', 'date', editing?.date || last, { type: 'date', min: P27.YEAR_START, max: last })}</div>
      ${field('Tournament', 'tournament', editing?.tournament || '', { maxlength: 120 })}${field('Course', 'course', editing?.course || '', { maxlength: 120 })}
      <div class="buttons"><button class="btn primary">${editing ? 'Save changes' : 'Add round'}</button>${editing ? btn('cancelEntry', 'Cancel', { cls: 'ghost' }) : ''}</div></form>`}`;
}

function measureControl(goal) {
  const template = P27.templateOf(goal);
  const editing = goal.measurements.find((e) => e.id === ui.entryId);
  const unit = goal.config.unit;
  let summary;
  if (template === 'body') {
    summary = P27.bodyMetrics(goal).map((m) => `<div class="card"><h3 class="label">${m.label}</h3>
      <p class="metric">${m.current === null ? '—' : P27.num(m.current)} <small>${m.unit}</small></p>
      <p class="muted">Target ${esc(P27.targetText(m.rule, m.unit))} · Start ${m.baseline === null ? '—' : P27.num(m.baseline)}</p>
      ${bar(m.pct, '', m.label)}${standing(m, m.current, m.rule)}
      ${m.baseline === null ? btn('edit', 'Set starting value', { id: goal.id, cls: 'ghost' }) : ''}</div>`).join('');
  } else {
    const p = P27.progress(goal, today());
    summary = `<p class="metric">${esc(p.metric)}</p>
      <p class="muted">Target: ${esc(P27.targetText(goal.config, unit))} · Start: ${goal.config.baseline === null ? '—' : P27.num(goal.config.baseline)}</p>
      ${standing(p, p.value, goal.config)}
      ${goal.config.baseline === null ? btn('edit', 'Set starting value', { id: goal.id, cls: 'ghost' }) : ''}`;
  }
  return `${summary}<form data-form="measure" data-id="${esc(goal.id)}" novalidate>
    ${template === 'body' ? selectField('Measurement', 'metric', editing?.metric || 'weight', [['weight', 'Weight (lb)'], ['fat', 'Body fat (%)']]) : ''}
    <div class="duo">${numberField('Value', 'value', editing?.value)}${field('Date', 'date', editing?.date || today(), { type: 'date', max: today() })}</div>
    <div class="buttons"><button class="btn primary">${editing ? 'Save changes' : 'Log entry'}</button>${editing ? btn('cancelEntry', 'Cancel', { cls: 'ghost' }) : ''}</div></form>`;
}

/* Neutral wording about where a measurement sits. */
function standing(result, current, rule) {
  if (current === null || current === undefined) return '';
  if (result.baselineInTarget && result.reached) return '<p class="muted">In target</p>';
  if (result.reached) return '<p class="muted">Within target</p>';
  if (rule.direction === 'range') return rule.min === null || rule.max === null ? '' : `<p class="muted">Outside target range (${P27.num(current < rule.min ? rule.min - current : current - rule.max)} from it)</p>`;
  return rule.target === null ? '' : `<p class="muted">${P27.num(Math.abs(current - rule.target))} from target</p>`;
}

function habitControl(goal) {
  const day = today();
  const s = P27.habitStats(goal, day);
  const open = day >= P27.YEAR_START && day <= P27.YEAR_END;
  const done = goal.checkins.includes(day);
  ui.calMonth ||= monthKey(Math.max(monthsSoFar(), 1) - 1);
  const first = `${ui.calMonth}-01`;
  const month = Number(ui.calMonth.slice(5));
  let cells = '<span></span>'.repeat(P27.weekday(first));
  for (let d = first; d.startsWith(ui.calMonth); d = P27.addDays(d, 1)) {
    const checked = goal.checkins.includes(d);
    const locked = d > day || d > P27.YEAR_END || d < P27.YEAR_START;
    cells += btn('calDay', `${Number(d.slice(8))}${checked ? icon('check') : ''}`, { id: goal.id, arg: d, cls: `cal-day${checked ? ' on' : ''}${d === day ? ' today' : ''}`, disabled: locked, aria: `${short(d)}, ${checked ? 'done' : 'not done'}`, extra: `aria-pressed="${checked}"` });
  }
  const unit = s.weekly ? 'week' : 'day';
  return `${btn('checkin', `${icon('check')} ${!open ? (day < P27.YEAR_START ? 'Opens Jan 1' : '2027 is over') : done ? 'Checked in today' : 'Check in today'}`, { id: goal.id, cls: `big-check wide ${done && open ? 'primary' : 'secondary'}`, disabled: !open, extra: `aria-pressed="${done}"` })}
    <div class="stats"><p><strong>${s.current}</strong><span>${unit} streak</span></p><p><strong>${s.longest}</strong><span>longest</span></p><p><strong>${s.consistency === null ? '—' : P27.pctText(s.consistency)}</strong><span>consistency</span></p></div>
    <p class="muted">${s.weekly ? `${goal.config.perWeek} per week · ${s.weekCount} of ${s.weekNeed} this week` : 'Every day'}</p>
    <p><span class="label">Definition of done</span><br>${goal.config.definition ? esc(goal.config.definition) : btn('edit', 'Define what counts', { id: goal.id, cls: 'ghost' })}</p>
    <div class="calendar"><div class="cal-head">${btn('calPrev', icon('left'), { cls: 'icon-btn', aria: 'Previous month', disabled: month === 1 })}<strong>${P27.formatDay(first, { month: 'long', year: 'numeric' })}</strong>${btn('calNext', icon('right'), { cls: 'icon-btn', aria: 'Next month', disabled: month === 12 })}</div>
      <div class="cal-grid">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((n) => `<span class="cal-name" aria-hidden="true">${n}</span>`).join('')}${cells}</div></div>`;
}

function primaryControl(goal) {
  if (goal.type === 'completion') {
    return `<div class="segmented" role="group" aria-label="Status">${[['not_started', 'Not started'], ['in_progress', 'In progress'], ['completed', 'Completed']]
      .map(([v, t]) => btn('setStatus', t, { id: goal.id, arg: v, cls: 'segment', extra: `aria-pressed="${goal.status === v}"` })).join('')}</div>`;
  }
  if (goal.type === 'habit') return habitControl(goal);
  if (goal.type === 'milestone') return ui.quick ? milestonesBlock(goal) : ''; // practice check-ins follow
  const template = P27.templateOf(goal);
  if (template === 'money') return moneyControl(goal);
  if (template === 'golf') return golfControl(goal);
  return goal.type === 'numerical' ? valueControl(goal) : measureControl(goal);
}

function historyBlock(goal) {
  const template = P27.templateOf(goal);
  const item = (listName, e, text) => {
    const when = template === 'golfers' ? P27.formatDay(e.date, { month: 'short', year: 'numeric' }) : P27.formatDay(e.date);
    return `<li><span class="history-text">${text}<span class="muted">${when}</span></span>
    ${btn('editEntry', icon('edit'), { id: goal.id, arg: e.id, cls: 'icon-btn', aria: `Edit entry from ${when}` })}${btn('deleteEntry', icon('x'), { id: goal.id, arg: `${listName}:${e.id}`, cls: 'icon-btn', aria: `Delete entry from ${when}` })}</li>`;
  };
  const sorted = (list) => [...list].sort(P27.latestFirst);
  const chart = (title, list, options) => {
    if (list.length < 2) return '';
    const ordered = sorted(list).reverse();
    const series = ordered.map((e, i) => ({ x: i, y: e.value, label: template === 'golfers' ? P27.formatDay(e.date, { month: 'short' }) : short(e.date) }));
    return lineChart(title, series, { slots: series.length, xLabels: [[0, series[0].label], [series.length - 1, series[series.length - 1].label]], ...options });
  };
  let body = '';
  if (goal.type === 'numerical' && template === 'money') {
    body = goal.income.length ? `<ul class="history">${sorted(goal.income).map((e) => item('income', e, `<strong>${P27.money(e.amount)}</strong> ${esc(e.source)}`)).join('')}</ul>` : empty('No income entries yet.');
  } else if (goal.type === 'numerical') {
    const monthly = template === 'golfers';
    const list = monthly ? goal.log.map((e) => ({ ...e, date: `${e.month || e.date.slice(0, 7)}-01` })) : goal.log;
    const text = (e) => `<strong>${P27.isDollars(goal) ? P27.money(e.value) : P27.num(e.value)}</strong> ${template === 'loan' ? 'remaining ' : ''}${e.students !== undefined ? `coaches, ${P27.num(e.students)} students` : ''}${e.note ? esc(e.note) : ''}`;
    body = list.length ? `${chart(monthly ? 'Golfers by month' : template === 'loan' ? 'Remaining balance' : 'Progress', list, P27.isDollars(goal) ? { format: barLabel } : {})}<ul class="history">${sorted(list).map((e) => item('log', e, text(e))).join('')}</ul>` : empty('No entries yet.');
  } else if (goal.type === 'performance' && template === 'golf') {
    const list = goal.rounds.map((r) => ({ ...r, value: r.score }));
    body = list.length ? `${list.length < 2 ? '<p class="muted">Log two rounds to see a trend.</p>' : chart('Round scores', list, { target: goal.config.target, format: (v) => P27.num(v, 0) })}<ul class="history">${sorted(goal.rounds).map((e) => item('rounds', e, `<strong>${e.score}</strong> ${esc([e.tournament, e.course].filter(Boolean).join(' · '))}`)).join('')}</ul>` : empty('No rounds yet.');
  } else if (goal.type === 'performance') {
    const metrics = template === 'body' ? [['weight', 'Weight', 'lb', goal.config.weight], ['fat', 'Body fat', '%', goal.config.fat]] : [['main', '', goal.config.unit, goal.config]];
    body = metrics.map(([key, label, unit, rule]) => {
      const list = goal.measurements.filter((m) => m.metric === key);
      if (!list.length) return template === 'body' ? '' : empty('No entries yet.');
      return `${label ? `<h3 class="label">${label}</h3>` : ''}${chart(label || 'History', list, { target: rule.target ?? null })}<ul class="history">${sorted(list).map((e) => item('measurements', e, `<strong>${P27.num(e.value)}</strong> ${esc(unit)}`)).join('')}</ul>`;
    }).join('') || empty('No entries yet.');
  } else {
    const events = profile().activity.filter((a) => a.goalId === goal.id && a.kind !== 'note').sort((a, b) => b.day.localeCompare(a.day) || b.at.localeCompare(a.at)).slice(0, 20);
    body = events.length ? `<ul class="history">${events.map((a) => `<li><span class="history-text">${esc(a.text)}<span class="muted">${P27.formatDay(a.day)}</span></span></li>`).join('')}</ul>` : empty('No history yet.');
  }
  return section('Progress history', body);
}

function detailView(goal) {
  const template = P27.templateOf(goal);
  const p = P27.progress(goal, today());
  const done = goal.status === 'completed';
  const statusText = { not_started: 'Not started', in_progress: 'In progress', completed: 'Completed' }[goal.status];
  const method = { completion: 'Completion', numerical: 'Numerical', habit: 'Habit', milestone: 'Milestones', performance: 'Performance' }[goal.type];
  let target = '—';
  if (template === 'loan') target = 'Paid off';
  else if (goal.type === 'numerical' && goal.config.target !== null) target = P27.isDollars(goal) ? P27.money(goal.config.target) : template === 'coaches' ? `${goal.config.target} coaches, about ${goal.config.target2 ?? '—'} students` : `${P27.num(goal.config.target)} ${goal.config.unit}`;
  if (goal.type === 'habit') target = goal.config.frequency === 'daily' ? 'Every day' : `${goal.config.perWeek} per week`;
  if (goal.type === 'milestone') target = goal.milestones.length ? `All ${goal.milestones.length} steps` : '—';
  if (goal.type === 'completion') target = 'Done';
  if (goal.type === 'performance') target = template === 'body' ? P27.bodyMetrics(goal).map((m) => P27.targetText(m.rule, m.unit)).join(' and ') : template === 'golf' ? `Average below ${goal.config.target ?? '—'}` : P27.targetText(goal.config, goal.config.unit);
  const facts = [['Target', target], ['Tracking', method], ['Start date', goal.startDate ? P27.formatDay(goal.startDate) : 'None'], ['Deadline', goal.deadline ? `${P27.formatDay(goal.deadline)}${!done && goal.deadline < today() ? ' (overdue)' : ''}` : 'None'], ['Completed', done ? P27.formatDay(goal.completedAt) : '—'], ['Current', p.metric]];
  const control = primaryControl(goal);

  return `<header class="sheet-head">
      <div class="sheet-tags">${difficultyTag(goal.difficulty)}<span class="muted">${esc(goal.category)}</span>${goal.isPrivate ? `<span role="img" aria-label="Private in comparison">${icon('lock')}</span>` : ''}</div>
      <div class="sheet-tools">
        ${btn('pin', icon('pin'), { id: goal.id, cls: 'icon-btn', aria: goal.pinned ? 'Unpin from dashboard' : 'Pin to dashboard', extra: `aria-pressed="${goal.pinned}"` })}
        ${btn('edit', icon('edit'), { id: goal.id, cls: 'icon-btn', aria: 'Edit goal' })}
        <details class="menu"><summary class="btn icon-btn" aria-label="More actions" title="More actions">${icon('dots')}</summary><div class="menu-list">${btn('archive', `${icon('archive')} Archive`, { id: goal.id, cls: 'ghost' })}</div></details>
        ${btn('close', icon('x'), { cls: 'icon-btn', aria: 'Close' })}
      </div>
      <h2 id="sheet-title" tabindex="-1">${esc(goal.title)}</h2>
    </header>
    <div class="sheet-body">
      ${p.reached && !done ? `<div class="banner-ok"><span>Target reached.</span>${btn('complete', 'Mark complete', { id: goal.id, cls: 'primary' })}</div>` : ''}
      <div class="status-line"><span>${done ? icon('check') : ''} ${statusText}</span><strong>${esc(p.metric === statusText ? '' : p.metric)}</strong></div>
      ${bar(p.pct)}
      ${scoreBlock(goal)}
      ${goal.health ? '<p class="hint">For your records only. Not medical advice.</p>' : ''}
      ${control ? `<div class="primary-control">${control}</div>` : ''}
      ${overrideBlock(goal)}
      <dl class="facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
      ${goal.description ? `<p class="description">${esc(goal.description)}</p>` : ''}
      ${milestonesBlock(goal)}
      ${practiceBlock(goal)}
      ${historyBlock(goal)}
      ${section('Notes', `<label class="sr-only" for="notes">Personal notes</label><textarea id="notes" rows="4" maxlength="20000" data-change="notes" data-id="${esc(goal.id)}" data-original="${esc(goal.notes)}" placeholder="Personal notes">${esc(goal.notes)}</textarea><p class="hint" id="notes-status" role="status">Saves when you leave the box.</p>`)}
    </div>
    <footer class="sheet-foot">${done ? btn('reopen', 'Reopen goal', { id: goal.id, cls: 'secondary wide' }) : btn('complete', 'Mark complete', { id: goal.id, cls: 'primary wide' })}</footer>`;
}

function editView(goal) {
  const isNew = !goal;
  const g = goal || P27.newGoal();
  const c = g.config;
  const show = (when, body) => `<div data-show="${when}">${body}</div>`;
  const categories = [...new Set(profile().goals.map((x) => x.category).filter(Boolean))].sort();
  const check = (label, name, on) => `<label class="checkbox"><input type="checkbox" name="${name}"${on ? ' checked' : ''}> ${label}</label>`;
  const metricFields = (key, label) => `<fieldset><legend>${label}</legend><div class="trio">${numberField('Target', `${key}Target`, c[key].target)}${numberField('Tolerance ±', `${key}Tolerance`, c[key].tolerance)}${numberField('Starting value', `${key}Baseline`, c[key].baseline)}</div></fieldset>`;
  return `<header class="sheet-head"><h2 id="sheet-title" tabindex="-1">${isNew ? 'New goal' : 'Edit goal'}</h2><div class="sheet-tools">${btn('cancelEdit', icon('x'), { cls: 'icon-btn', aria: 'Close' })}</div></header>
    <form data-form="edit" data-id="${isNew ? '' : esc(g.id)}" data-template="${esc(g.template)}" data-updated="${esc(g.updatedAt || '')}" class="sheet-form" novalidate>
    <div class="sheet-body">
      ${field('Title', 'title', g.title, { maxlength: 200, required: true })}
      ${field('Description', 'description', g.description, { type: 'textarea', maxlength: 4000 })}
      <div class="duo">${selectField('Difficulty', 'difficulty', g.difficulty, P27.DIFFICULTIES.map((d) => [d, cap(d)]))}${field('Category', 'category', g.category, { maxlength: 40, list: 'categories', autocomplete: 'off' })}</div>
      <datalist id="categories">${categories.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>
      ${selectField('Tracking method', 'type', g.type, [['completion', 'Completion'], ['numerical', 'Numerical'], ['habit', 'Habit'], ['milestone', 'Milestones'], ['performance', 'Performance']], { 'data-change': 'editType' })}
      ${isNew ? '' : '<p class="hint">Changing the tracking method keeps your earlier history.</p>'}
      ${show('tpl:loan', numberField('Starting balance', 'loanStart', c.baseline))}
      ${show('plain:numerical', `<div class="duo">${numberField(g.template === 'books' ? 'Minimum target' : 'Target', 'target', g.type === 'numerical' ? c.target : null)}${field('Unit', 'unit', g.type === 'numerical' ? c.unit : '', { maxlength: 30 })}</div>`)}
      ${show('tpl:books tpl:coaches', numberField(g.template === 'coaches' ? 'Student target (approximate)' : 'Stretch target', 'target2', c.target2))}
      ${show('habit tpl:practice', `<div class="duo">${selectField('Frequency', 'frequency', c.frequency, [['daily', 'Daily'], ['weekly', 'Weekly']])}${numberField('Times per week (weekly)', 'perWeek', c.perWeek, { inputmode: 'numeric' })}</div>
        ${field('Definition of done', 'definition', c.definition, { type: 'textarea', maxlength: 1000, placeholder: 'What counts as a successful check-in?' })}`)}
      ${show('tpl:golf', `<div class="duo">${numberField('Average must be below', 'golfTarget', c.target)}${numberField('Starting average', 'golfBaseline', c.baseline)}</div>`)}
      ${show('tpl:body', metricFields('weight', 'Weight (lb)') + metricFields('fat', 'Body fat (%)'))}
      ${show('tpl:none-performance', `<div class="duo">${selectField('Direction', 'direction', c.direction, [['higher', 'Higher is better'], ['lower', 'Lower is better'], ['atmost', 'At most'], ['exact', 'Exact value'], ['range', 'Target range']])}${field('Unit', 'perfUnit', g.type === 'performance' ? c.unit : '', { maxlength: 30 })}</div>
        <div class="duo">${numberField('Target', 'perfTarget', g.type === 'performance' ? c.target : null)}${numberField('Tolerance ± (exact)', 'tolerance', c.tolerance)}</div>
        <div class="duo">${numberField('Range minimum', 'min', c.min)}${numberField('Range maximum', 'max', c.max)}</div>
        ${numberField('Starting value', 'baseline', c.baseline)}`)}
      <div class="duo">${field('Start date', 'startDate', g.startDate, { type: 'date' })}${field('Deadline (optional)', 'deadline', g.deadline, { type: 'date' })}</div>
      ${g.status === 'completed' ? field('Completion date', 'completedAt', g.completedAt, { type: 'date', max: today() }) : ''}
      ${check('Private in comparison', 'isPrivate', g.isPrivate)}
      ${check('Health goal (shows a "not medical advice" note)', 'health', g.health)}
    </div>
    <footer class="sheet-foot">${btn('cancelEdit', 'Cancel', { cls: 'ghost' })}<button class="btn primary">${isNew ? 'Add goal' : 'Save'}</button></footer></form>`;
}

function syncEditFields() {
  const form = $('form[data-form="edit"]', sheet);
  if (!form) return;
  const type = form.elements.type.value;
  const template = P27.templateOf({ template: form.dataset.template, type });
  form.querySelectorAll('[data-show]').forEach((el) => {
    el.hidden = !el.dataset.show.split(' ').some((when) => (when === 'tpl:none-performance' ? type === 'performance' && !template
      : when === 'plain:numerical' ? type === 'numerical' && template !== 'loan'
      : when.startsWith('tpl:') ? template === when.slice(4) : when === type));
  });
}

function quickList() {
  const search = (ui.quick.search || '').trim().toLowerCase();
  const all = activeGoals().filter((g) => g.status !== 'completed');
  const match = all.filter((g) => !search || g.title.toLowerCase().includes(search));
  const row = (g) => `<li class="row">${btn('quickPick', `<span class="dot ${g.difficulty}" aria-hidden="true"></span><span class="row-text"><span class="row-title">${esc(g.title)}</span></span><span class="row-metric">${esc(P27.progress(g, today()).metric)}</span>`, { id: g.id, cls: 'row-main' })}</li>`;
  const group = (title, goals) => (goals.length ? section(title, `<ul class="rows">${goals.map(row).join('')}</ul>`) : '');
  if (!match.length) return empty(all.length ? 'No goals match.' : 'No open goals to update.');
  if (search) return group('Results', match);
  const pinned = match.filter((g) => g.pinned);
  const recent = match.filter((g) => g.updatedAt && !g.pinned).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 4);
  return group('Pinned', pinned) + group('Recent', recent) + group('All active', match);
}

function quickView() {
  const goal = ui.quick.goalId && findGoal(ui.quick.goalId);
  const close = btn('close', icon('x'), { cls: 'icon-btn', aria: 'Close' });
  if (goal) {
    return `<header class="sheet-head"><div class="sheet-tags">${btn('quickBack', `${icon('left')} Back`, { cls: 'ghost' })}</div><div class="sheet-tools">${close}</div><h2 id="sheet-title" tabindex="-1">${esc(goal.title)}</h2></header>
      <div class="sheet-body">${overrideNote(goal) ? overrideNote(goal) + btn('clearOverride', 'Use calculated percentage', { id: goal.id, cls: 'ghost' }) : ''}${primaryControl(goal)}${practiceBlock(goal)}${goal.health ? '<p class="hint">For your records only. Not medical advice.</p>' : ''}</div>
      <footer class="sheet-foot"><a class="btn secondary wide" href="#/goal/${esc(goal.id)}">Open goal</a></footer>`;
  }
  return `<header class="sheet-head"><h2 id="sheet-title" tabindex="-1">Quick update</h2><div class="sheet-tools">${close}</div></header>
    <div class="sheet-body"><label class="sr-only" for="quick-search">Search goals</label><input id="quick-search" type="search" placeholder="Search goals" value="${esc(ui.quick.search || '')}" autocomplete="off"><div id="quick-list">${quickList()}</div></div>`;
}

/* ---------- Rendering ---------- */

/* The two group review forms share field names, so the profile is part of the selector. */
const formKey = (form) => `form[data-form="${form.dataset.form}"]${form.dataset.profile ? `[data-profile="${form.dataset.profile}"]` : ''}`;

/* A selector that finds the same control again after a re-render. */
function focusKey(el) {
  if (!el || el === document.body) return null;
  if (el.id && !el.id.startsWith('f-')) return `#${CSS.escape(el.id)}`;
  if (el.dataset?.act) return ['act', 'id', 'arg'].filter((k) => el.dataset[k] !== undefined).map((k) => `[data-${k}="${CSS.escape(el.dataset[k])}"]`).join('');
  if (el.name && el.form?.dataset.form) return `${formKey(el.form)} [name="${el.name}"]`;
  return null;
}
let opener = null;
let sheetKey = null;
let sheetDraftKey = null;
let viewKey = null;
let submitted = null; // the form being submitted, whose fields should come back fresh

/* Remember typed-but-unsaved text, and return a function that puts it back after a re-render. */
function keepDrafts(root) {
  const fields = [...root.querySelectorAll('textarea, input[type="text"], input[type="email"], input[type="password"], input[type="date"], input[type="month"], form[data-profile] select')]
    .filter((el) => el.value !== el.defaultValue && el.form !== (submitted || undefined))
    .map((el) => {
      const key = el.form?.dataset.form ? `${formKey(el.form)} [name="${el.name}"]`
        : el.id && !el.id.startsWith('f-') ? `#${CSS.escape(el.id)}` : `[name="${el.name}"]`;
      return { key, value: el.value, original: el.dataset.original };
    });
  return () => fields.forEach(({ key, value, original }) => {
    const el = $(key, root);
    if (!el) return;
    el.value = value;
    if (original !== undefined) el.dataset.original = original; // so an edit from another tab is still detected
  });
}

function render() {
  if (blocked) return renderBlocked();
  const key = focusKey(document.activeElement);
  const inSheet = sheet.contains(document.activeElement);
  const screen = { overview: renderOverview, goals: renderGoals, activity: renderActivity, settings: renderSettings, compete: renderCompete }[ui.page];
  const screenKey = [ui.page, ui.tab, ui.reviewMonth, state.activeProfileId, Sync.person(), Sync.on && Sync.meta().mode].join('|');
  const restore = screenKey === viewKey ? keepDrafts(view) : null;
  view.innerHTML = screen();
  restore?.();
  viewKey = screenKey;
  view.dataset.page = ui.page;
  document.querySelectorAll('[data-nav]').forEach((a) => {
    if (a.dataset.nav === (ui.page === 'compete' ? 'overview' : ui.page)) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  $('#sidebar-profile').innerHTML = profileMenu();
  renderSheet();
  watchQuickButton();
  if (key) (sheet.open ? (inSheet ? $(key, sheet) : null) : $(key, view))?.focus({ preventScroll: true });
  if (sheet.open && !sheet.contains(document.activeElement) && !confirmDialog.open) $('#sheet-title', sheet)?.focus({ preventScroll: true });
}

function renderSheet() {
  let html = '';
  let key = null;
  if (ui.quick) {
    key = `quick:${ui.quick.goalId || ''}`;
    html = quickView();
  } else if (ui.goalId) {
    const goal = findGoal(ui.goalId);
    if (ui.goalId === 'new') { key = 'edit:new'; html = editView(null); }
    else if (goal) { key = `${ui.editing ? 'edit' : 'goal'}:${goal.id}`; html = ui.editing ? editView(goal) : detailView(goal); }
  }
  if (!html) {
    if (sheet.open) {
      sheet.close();
      document.body.append(toastBox);
      ((opener && $(opener)) || $('h1', view))?.focus({ preventScroll: true });
    }
    if (sheet.firstChild) { // keep nothing from a goal in the page once it is closed
      if (toastBox.parentElement === sheet) document.body.append(toastBox);
      sheet.innerHTML = '';
    }
    sheetKey = sheetDraftKey = null;
    return;
  }
  const same = key === sheetKey;
  if (same && key.startsWith('edit:')) return; // never wipe a form someone is typing in
  const scroll = same ? $('.sheet-body', sheet)?.scrollTop : 0;
  const keep = toastBox.parentElement === sheet;
  const draftKey = `${key}|${ui.entryId || ''}`;
  const restore = draftKey === sheetDraftKey ? keepDrafts(sheet) : null;
  sheet.innerHTML = html;
  restore?.();
  sheetDraftKey = draftKey;
  if (keep) sheet.append(toastBox);
  sheetKey = key;
  syncEditFields();
  if (!sheet.open) {
    sheet.showModal();
    sheet.append(toastBox);
    $('#sheet-title', sheet)?.focus({ preventScroll: true });
  } else if (!same) $('#sheet-title', sheet)?.focus({ preventScroll: true });
  const body = $('.sheet-body', sheet);
  if (body) body.scrollTop = scroll || 0;
}

/* The floating button appears once the main Quick update button has scrolled off the top. */
function watchQuickButton() {
  const button = $('#quick-main');
  $('#fab').hidden = !button || button.getBoundingClientRect().bottom > 0;
}

function renderBlocked() {
  if (sheet.open) sheet.close();
  document.body.classList.add('blocked');
  const messages = {
    newer: ['Your data is from a newer version', 'This copy of the app is older than your saved data. Reload to get the latest version. Nothing has been changed.'],
    corrupt: ['Your saved data could not be read', `${blocked.reason} Nothing has been changed or deleted. Export the raw data and keep that file safe.`],
    unavailable: ['Storage is unavailable', 'This browser is blocking storage, so nothing can be saved. Turn off private browsing or allow site data, then reload.'],
  };
  const [title, body] = messages[blocked.status];
  view.innerHTML = `<div class="blocked-screen"><h1 tabindex="-1">${title}</h1><p>${esc(body)}</p><div class="buttons">${blocked.raw !== undefined ? btn('exportRaw', 'Export raw data', { cls: 'primary' }) : ''}${btn('reloadPage', 'Reload')}</div></div>`;
}

/* ---------- Backup ---------- */

/* Share sheet on touch devices (reliable in an installed iPhone app), otherwise a download. */
async function saveFile(name, contents) {
  const file = new File([contents], name, { type: 'application/json' });
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return true; } catch (error) { if (error.name === 'AbortError') return false; }
  }
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  return true;
}

async function exportData() {
  const data = clone(state);
  data.settings.lastExport = today();
  const ok = await saveFile(`project2027-backup-${today()}.json`, JSON.stringify({ exportedAt: now(), ...data }, null, 2));
  if (!ok) return;
  commit((s) => { s.settings.lastExport = today(); });
  render();
  toast('Backup exported');
}

/* One person's profile, with the other one left empty. Safe to hand to that person. */
async function exportOne(id) {
  const data = clone(state);
  const blank = P27.freshState().profiles;
  data.profiles = data.profiles.map((p, i) => (p.id === id ? p : blank[i]));
  data.activeProfileId = id;
  const name = data.profiles.find((p) => p.id === id).name.replace(/[^A-Za-z0-9]+/g, '-') || id;
  if (await saveFile(`project2027-${name}-${today()}.json`, JSON.stringify({ exportedAt: now(), only: id, ...data }, null, 2))) toast('Profile exported');
}

/* Check a backup completely before anything is touched. */
function parseBackup(contents) {
  let data;
  try { data = JSON.parse(contents); } catch { throw new Error('This file is not valid JSON.'); }
  if (!data || typeof data !== 'object' || data.app !== P27.APP_ID) throw new Error('This is not a PROJECT 2027 backup.');
  if (!Number.isInteger(data.schemaVersion)) throw new Error('The backup has no data version.');
  if (data.schemaVersion > P27.SCHEMA_VERSION) throw new Error('This backup is from a newer version of the app.');
  const { exportedAt, only, ...rest } = data;
  if (only !== undefined && only !== 'p1' && only !== 'p2') throw new Error('This backup names a profile that does not exist.');
  const upgraded = P27.migrate(rest);
  const problem = P27.validate(upgraded);
  if (problem) throw new Error(`Invalid backup. ${problem}`);
  return { data: upgraded, only: only || null, exportedAt: typeof exportedAt === 'string' && !Number.isNaN(Date.parse(exportedAt)) ? new Date(exportedAt) : null };
}

async function importFile(input) {
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  const button = $('#import-btn');
  button.disabled = true;
  button.textContent = 'Checking file…';
  let backup;
  try {
    if (file.size > 20e6) throw new Error('This file is too large to be a backup.');
    backup = parseBackup(await file.text());
    if (Sync.person() && backup.only && backup.only !== Sync.person()) throw new Error(`This file holds only ${nameOf(backup.only)}'s profile, and you are signed in as ${profile().name}.`);
    ui.importError = '';
  } catch (error) {
    ui.importError = `${error.message} Your data was not changed.`;
    render();
    return;
  }
  render();
  // Signed in, or a one-person file: replace that profile only.
  const target = Sync.person() || backup.only;
  const incoming = target ? backup.data.profiles.filter((p) => p.id === target) : backup.data.profiles;
  const goals = incoming.reduce((n, p) => n + p.goals.length, 0);
  const when = backup.exportedAt ? `, exported ${P27.formatDay(P27.localDay(backup.exportedAt))}` : '';
  const owner = target && state.profiles.find((p) => p.id === target).name;
  for (;;) {
    const answer = await ask({
      title: target ? `Replace ${owner}'s profile?` : 'Replace all data?',
      body: target
        ? `${plural(goals, 'goal')}${when}. This replaces ${owner}'s profile only.${Sync.person() ? ' The synced copy changes to match.' : ''}`
        : `${plural(incoming.length, 'profile')}, ${plural(goals, 'goal')}${when}. This replaces current data.`,
      buttons: [{ label: 'Export current first', value: 'export' }, { label: 'Cancel', value: '' }, { label: 'Replace data', value: 'ok', cls: 'danger-fill' }],
    });
    if (answer === 'export') { await exportData(); continue; }
    let kept = 0;
    const safe = (p) => {
      const rows = p.id === Sync.person() ? (Sync.meta().remote?.goals || []).filter((g) => g.person === p.id) : [];
      const result = P27.keepPrivate(p, state.profiles.find((x) => x.id === p.id), rows);
      kept += result.kept;
      return result.profile;
    };
    const next = !target
      ? { ...backup.data, profiles: backup.data.profiles.map(safe) }
      : { ...state, activeProfileId: target, profiles: state.profiles.map((p) => (p.id === target ? safe(incoming[0]) : p)) };
    if (answer === 'ok' && commit(() => { state = next; })) {
      render();
      report(kept ? `Backup restored. ${plural(kept, 'goal')} stayed private.` : 'Backup restored');
    }
    return;
  }
}

/* ---------- Actions ---------- */

function closeSheet() {
  if (ui.quick) { ui.quick = null; ui.entryId = null; render(); return; }
  if (history.state?.inApp) history.back();
  else location.replace(`#/${ui.page}`);
}

async function discardEdits() {
  if (!ui.dirty) return true;
  const answer = await ask({ title: 'Discard changes?', body: 'Your edits have not been saved.', buttons: [{ label: 'Keep editing', value: '' }, { label: 'Discard', value: 'ok', cls: 'danger-fill' }] });
  if (answer === 'ok') ui.dirty = false;
  return answer === 'ok';
}

async function cancelEdit() {
  if (!(await discardEdits())) return;
  if (ui.goalId === 'new') closeSheet();
  else { ui.editing = false; render(); }
}

function moveGoal(goalId, step) {
  const visible = activeGoals();
  const i = visible.findIndex((g) => g.id === goalId);
  const other = visible[i + step];
  if (!other) return;
  commit(() => {
    const goals = profile().goals;
    const a = goals.findIndex((g) => g.id === goalId);
    const b = goals.findIndex((g) => g.id === other.id);
    [goals[a], goals[b]] = [goals[b], goals[a]];
  });
  render();
  $('#announce').textContent = `Moved to position ${i + step + 1}`;
  const same = $(`[data-act="${step < 0 ? 'moveUp' : 'moveDown'}"][data-id="${CSS.escape(goalId)}"]`, view);
  (same && !same.disabled ? same : $(`[data-act="${step < 0 ? 'moveDown' : 'moveUp'}"][data-id="${CSS.escape(goalId)}"]`, view))?.focus();
}

function changeStep(goalId, stepId, mutate, message) {
  change(goalId, (g, owner) => {
    const i = g.milestones.findIndex((m) => m.id === stepId);
    if (i >= 0) mutate(g.milestones, i, g, owner);
  }, message);
}
function moveStep(el, by) {
  changeStep(el.dataset.id, el.dataset.arg, (steps, i) => { if (steps[i + by]) [steps[i], steps[i + by]] = [steps[i + by], steps[i]]; });
}

/* While signed in the device shows the signed-in person's profile only. */
function lockProfile() {
  const who = Sync.person();
  if (!who || !state || state.activeProfileId === who) return;
  if (!commit((s) => { s.activeProfileId = who; })) return;
  Object.assign(ui, { search: '', status: 'all', difficulty: 'all', category: 'all', reorder: false, showAllToday: false, reviewMonth: null });
}

function refreshStatus() {
  document.querySelectorAll('[data-sync]').forEach((el) => { el.textContent = Sync.status(); });
}

/* Sync brought something new. Never redraw under someone's fingers. */
function syncChanged() {
  if (blocked) return;
  lockProfile();
  const typing = document.activeElement?.matches?.('textarea, input:not([type="checkbox"]):not([type="search"])');
  if (typing && !ui.authBusy) {
    refreshStatus();
    document.activeElement.addEventListener('blur', () => setTimeout(render, 200), { once: true });
  } else render();
}

async function busy(task) {
  if (ui.authBusy) return;
  ui.authBusy = true;
  ui.authError = '';
  document.activeElement?.blur?.();
  render();
  try {
    ui.authError = await task();
  } finally {
    ui.authBusy = false;
    render();
  }
}

function switchProfile(profileId) {
  if (Sync.person() && profileId !== Sync.person()) return;
  if (profileId !== state.activeProfileId) {
    if (!commit((s) => { s.activeProfileId = profileId; })) return;
    Object.assign(ui, { search: '', status: 'all', difficulty: 'all', category: 'all', reorder: false, showAllToday: false, reviewMonth: null });
    toast(`Viewing ${profile().name}`);
  }
  document.querySelectorAll('details.menu[open]').forEach((d) => d.removeAttribute('open'));
  render();
}

const ACTIONS = {
  quick: () => { ui.quick = { goalId: null }; render(); if (!matchMedia('(pointer: coarse)').matches) $('#quick-search')?.focus(); },
  quickPick: (el) => { ui.quick.goalId = el.dataset.id; ui.calMonth = null; ui.entryId = null; render(); },
  quickBack: () => { ui.quick.goalId = null; ui.entryId = null; render(); },
  close: closeSheet,
  cancelEdit,
  profile: (el) => switchProfile(el.dataset.arg),
  clearOverride: (el) => setOverride(profile(), el.dataset.id, null, false),
  setup: (el) => { switchProfile(el.dataset.arg); location.hash = '#/goals'; },
  checkin: (el) => toggleCheckin(el.dataset.id, today()),
  calDay: (el) => toggleCheckin(el.dataset.id, el.dataset.arg),
  calPrev: () => { ui.calMonth = monthKey(Number(ui.calMonth.slice(5)) - 2); render(); },
  calNext: () => { ui.calMonth = monthKey(Number(ui.calMonth.slice(5))); render(); },
  step: (el) => {
    const goal = findGoal(el.dataset.id);
    const value = Math.max(0, (P27.currentEntry(goal)?.value || 0) + Number(el.dataset.arg));
    const title = P27.templateOf(goal) === 'books' && Number(el.dataset.arg) > 0 ? $('[name="bookTitle"]', sheet) : null;
    const note = title?.value.trim();
    if (title) title.value = '';
    logValue(goal.id, value, { note: note || undefined });
  },
  setStatus: (el) => setStatus(el.dataset.id, el.dataset.arg),
  complete: (el) => setStatus(el.dataset.id, 'completed'),
  reopen: (el) => setStatus(el.dataset.id, 'in_progress'),
  pin: (el) => { const pinned = !findGoal(el.dataset.id).pinned; change(el.dataset.id, (g) => { g.pinned = pinned; }, pinned ? 'Pinned' : 'Unpinned'); },
  edit: async (el) => {
    ui.dirty = false;
    ui.editing = true;
    if (ui.quick) { ui.quick = null; ui.goalId = null; location.hash = `#/goal/${el.dataset.id}`; ui.pendingEdit = true; return; }
    render();
  },
  archive: (el) => {
    change(el.dataset.id, (g) => { g.archived = true; }, 'Archived. It no longer counts toward goals or points.');
    closeSheet();
  },
  restore: (el) => change(el.dataset.id, (g) => { g.archived = false; }, 'Restored'),
  deleteGoal: async (el) => {
    const goal = findGoal(el.dataset.id);
    const answer = await ask({ title: 'Delete permanently?', body: `"${goal.title}" and its history will be removed. This cannot be undone.`, buttons: [{ label: 'Cancel', value: '' }, { label: 'Delete', value: 'ok', cls: 'danger-fill' }] });
    if (answer !== 'ok') return;
    commit(() => {
      const owner = profile();
      owner.goals = owner.goals.filter((g) => g.id !== goal.id);
      owner.activity = owner.activity.filter((a) => a.goalId !== goal.id);
    });
    render();
    report('Goal deleted');
  },
  toggleStep: (el) => {
    changeStep(el.dataset.id, el.dataset.arg, (steps, i, goal, owner) => {
      const step = steps[i];
      step.done = !step.done;
      step.doneDate = step.done ? today() : null;
      if (step.done) { started(goal); record(owner, goal, 'progress', `Step done: ${step.title}`, step.id); }
      else forget(owner, goal.id, step.id);
    }, 'Milestone updated');
  },
  deleteStep: (el) => changeStep(el.dataset.id, el.dataset.arg, (steps, i, goal, owner) => { forget(owner, goal.id, steps[i].id); steps.splice(i, 1); }, 'Step deleted'),
  stepUp: (el) => moveStep(el, -1),
  stepDown: (el) => moveStep(el, 1),
  editEntry: (el) => { ui.entryId = el.dataset.arg; render(); $('.primary-control input, .primary-control select', sheet)?.focus(); },
  cancelEntry: () => { ui.entryId = null; render(); },
  deleteEntry: (el) => { const [list, entryId] = el.dataset.arg.split(':'); ui.entryId = null; removeEntry(el.dataset.id, list, entryId); },
  status: (el) => { ui.status = el.dataset.arg; ui.reorder = false; render(); },
  clearSearch: () => { ui.search = ''; render(); $('#search').focus(); },
  clearFilters: () => { Object.assign(ui, { search: '', status: 'all', difficulty: 'all', category: 'all' }); render(); },
  goalsView: (el) => { commit((s) => { s.settings.goalsView = el.dataset.arg; }); render(); },
  reorder: () => { ui.reorder = !ui.reorder; render(); },
  moveUp: (el) => moveGoal(el.dataset.id, -1),
  moveDown: (el) => moveGoal(el.dataset.id, 1),
  toggleArchived: () => { ui.showArchived = !ui.showArchived; render(); },
  showAllToday: () => { ui.showAllToday = !ui.showAllToday; render(); },
  tab: (el) => { ui.tab = el.dataset.arg; render(); },
  timeline: (el) => { ui.timeline = el.dataset.arg; ui.limit = 30; render(); },
  more: () => { ui.limit += 30; render(); },
  deleteNote: (el) => change(null, (_, owner) => { owner.activity = owner.activity.filter((a) => a.id !== el.dataset.id); }, 'Note deleted'),
  openReview: (el) => { ui.reviewMonth = el.dataset.arg; render(); window.scrollTo(0, 0); },
  resetPoints: (el) => {
    const form = el.closest('form');
    if (!form.elements.agree.checked) return fieldError(form, 'agree', 'Tick this box first. Point values need both of you.');
    if (commit((s) => { s.settings.points = { ...P27.DEFAULT_POINTS }; })) report(`Points reset to ${defaultPointsText}`);
    form.reset();
    render();
  },
  takeOver: () => busy(Sync.takeOver),
  viewOnly: () => { ui.authError = ''; Sync.viewOnly(); },
  syncNow: async () => { await Sync.now(); render(); toast(Sync.status()); },
  signOut: async () => {
    const answer = await ask({ title: 'Sign out?', body: 'Everything stays on this device. It stops syncing until you sign in again.', buttons: [{ label: 'Cancel', value: '' }, { label: 'Sign out', value: 'ok', cls: 'primary' }] });
    if (answer !== 'ok') return;
    ui.authError = '';
    await Sync.signOut();
  },
  acceptPoints: async (el) => { const message = await Sync.respond(el.dataset.id, true); toast(message || 'Point values updated'); },
  declinePoints: async (el) => { const message = await Sync.respond(el.dataset.id, false); toast(message || 'Proposal removed'); },
  exportOne: (el) => exportOne(el.dataset.arg),
  exportTakeover: () => saveFile(`project2027-before-sync-${today()}.json`, Store.latestBackup('takeover')),
  export: exportData,
  import: () => $('#import-file').click(),
  exportRaw: () => saveFile(`project2027-raw-${today()}.json`, blocked.raw),
  reloadPage: () => location.reload(),
  reset: async () => {
    for (;;) {
      const online = Sync.person() ? ' You will be signed out. The synced copy stays online.' : '';
      const answer = await ask({ title: 'Reset all data?', body: `Both profiles, all progress and notes on this device will be erased. This cannot be undone.${online}`, requireText: 'RESET', buttons: [{ label: 'Export first', value: 'export' }, { label: 'Cancel', value: '' }, { label: 'Reset all data', value: 'ok', cls: 'danger-fill', needsText: true }] });
      if (answer === 'export') { await exportData(); continue; }
      if (answer !== 'ok') return;
      await Sync.forget(); // first, so the empty data is never uploaded
      if (commit(() => { state = P27.freshState(); })) {
        render();
        if (persisted && !Store.removeBackups()) toast('Data reset, but old backup copies could not be removed.');
        else report('Data reset');
      }
      return;
    }
  },
};

const CHANGES = {
  difficulty: (el) => { ui.difficulty = el.value; ui.reorder = false; render(); },
  category: (el) => { ui.category = el.value; ui.reorder = false; render(); },
  goalsView: (el) => { commit((s) => { s.settings.goalsView = el.value; }); render(); },
  reviewMonth: (el) => { ui.reviewMonth = el.value; render(); },
  importFile,
  editType: syncEditFields,
  renameStep: (el) => {
    const title = el.value.replace(/\s+/g, ' ').trim();
    if (!title) { el.value = findGoal(el.dataset.id).milestones.find((m) => m.id === el.dataset.arg).title; return; }
    // Saved without re-rendering, so a button tapped right after typing still works.
    commit(() => { const g = findGoal(el.dataset.id); g.milestones.find((m) => m.id === el.dataset.arg).title = title; g.updatedAt = now(); });
  },
  notes: (el) => {
    const goal = findGoal(el.dataset.id);
    if (!goal) return;
    let value = el.value;
    // If another tab edited these notes, keep both versions.
    if (goal.notes !== el.dataset.original && goal.notes !== value) value = `${goal.notes}\n\n${value}`.slice(0, 20000);
    const kept = commit(() => {
      const g = findGoal(el.dataset.id);
      g.notes = value;
      g.updatedAt = now();
      if (value.trim()) record(profile(), g, 'note', value.trim().slice(0, 200), `notes:${today()}`);
      else forget(profile(), g.id, `notes:${today()}`);
    });
    if (kept) {
      el.value = el.dataset.original = value;
      $('#notes-status').textContent = persisted ? 'Saved' : 'Not saved';
    }
  },
};

/* Forms return false when a field is invalid. */
const FORMS = {
  value: (form, goal) => {
    const value = readNumber(form, 'value', { required: true });
    if (value === undefined) return false;
    const template = P27.templateOf(goal);
    const options = { entryId: ui.entryId || undefined };
    const editing = goal.log.find((e) => e.id === ui.entryId);
    if (template === 'coaches') {
      const students = readNumber(form, 'students', { whole: true });
      if (students === undefined) return false;
      options.students = students ?? P27.currentEntry(goal)?.students ?? 0;
    }
    if (form.elements.month) {
      const month = form.elements.month.value;
      if (!P27.isMonth(month) || month > today().slice(0, 7)) return fieldError(form, 'month', 'Choose this month or an earlier one.');
      options.month = month;
    }
    if (form.elements.date) {
      options.date = readDay(form, 'date');
      if (!options.date) return false;
    } else if (editing) options.date = editing.date;
    ui.entryId = null;
    logValue(goal.id, value, options);
  },
  earnings: (form, goal) => {
    const total = readNumber(form, 'total');
    if (total === undefined) return false;
    change(goal.id, (g, owner) => {
      setEarnings(g, total);
      started(g);
      record(owner, g, 'progress', total === null ? 'Earnings total cleared' : `Earnings total ${P27.money(total)}`, `earn:${today()}`);
    }, 'Earnings saved');
  },
  income: (form, goal) => {
    const amount = readNumber(form, 'amount', { required: true });
    if (amount === undefined) return false;
    const date = readDay(form, 'date', P27.YEAR_START, [today(), P27.YEAR_END].sort()[0]);
    if (!date) return false;
    const entry = { id: ui.entryId || P27.newId('i'), date, at: now(), amount, source: form.elements.source.value.trim() };
    const save = () => {
      ui.entryId = null;
      change(goal.id, (g, owner) => {
        g.income = g.income.filter((e) => e.id !== entry.id).concat(entry);
        if (g.money.manual !== null) setEarnings(g, null);
        started(g);
        record(owner, g, 'progress', `Income ${P27.money(amount)}${entry.source ? ` from ${entry.source}` : ''}`, entry.id, date);
      }, 'Income saved');
    };
    if (!goal.income.length && goal.money.manual > 0) {
      ask({ title: 'Switch to income entries?', body: `Your total of ${P27.money(goal.money.manual)} will be replaced by the sum of your entries.`, buttons: [{ label: 'Cancel', value: '' }, { label: 'Use entries', value: 'ok', cls: 'primary' }] })
        .then((answer) => { if (answer === 'ok') { save(); if (ui.quick) closeSheet(); } });
      return false;
    }
    save();
  },
  override: (form, goal) => {
    const pct = readNumber(form, 'pct', { required: true, max: 100 });
    if (pct === undefined) return false;
    setOverride(profile(), goal.id, Math.round(pct * 100) / 100, false);
    return false;
  },
  agree: (form) => {
    const owner = state.profiles.find((p) => p.id === form.dataset.profile);
    const goal = findGoal(form.elements.goal.value, owner);
    // Checked again here: only a goal the other person may see can be reviewed.
    if (!goal || goal.isPrivate || goal.archived || goal.status === 'completed' || !P27.MANUAL_TYPES.includes(goal.type)) return fieldError(form, 'goal', 'This goal can no longer be reviewed.');
    const pct = readNumber(form, 'pct', { required: true, max: 100 });
    if (pct === undefined) return false;
    setOverride(owner, goal.id, Math.round(pct * 100) / 100, true);
  },
  loanStart: (form, goal) => {
    const start = readNumber(form, 'start');
    if (start === undefined) return false;
    change(goal.id, (g, owner) => {
      g.config.baseline = start;
      record(owner, g, 'progress', start === null ? 'Starting balance cleared' : `Starting balance ${P27.money(start)}`, `start:${today()}`);
    }, 'Starting balance saved');
    return false;
  },
  networth: (form, goal) => {
    const netStart = readNumber(form, 'netStart', { min: -1e12 });
    if (netStart === undefined) return false;
    const netCurrent = readNumber(form, 'netCurrent', { min: -1e12 });
    if (netCurrent === undefined) return false;
    change(goal.id, (g, owner) => {
      Object.assign(g.money, { netStart, netCurrent });
      record(owner, g, 'progress', 'Net worth updated', `net:${today()}`);
    }, 'Net worth saved');
  },
  round: (form, goal) => {
    const score = readNumber(form, 'score', { required: true, min: 30, max: 200, whole: true });
    if (score === undefined) return false;
    const date = readDay(form, 'date', P27.YEAR_START, [today(), P27.YEAR_END].sort()[0]);
    if (!date) return false;
    const entry = { id: ui.entryId || P27.newId('r'), date, at: now(), score, tournament: form.elements.tournament.value.trim(), course: form.elements.course.value.trim() };
    ui.entryId = null;
    change(goal.id, (g, owner) => {
      g.rounds = g.rounds.filter((e) => e.id !== entry.id).concat(entry);
      started(g);
      record(owner, g, 'progress', `Round ${score}${entry.tournament ? ` · ${entry.tournament}` : ''}`, entry.id, date);
    }, 'Round saved');
  },
  measure: (form, goal) => {
    const value = readNumber(form, 'value', { required: true });
    if (value === undefined) return false;
    const date = readDay(form, 'date');
    if (!date) return false;
    const metric = form.elements.metric?.value || 'main';
    const entry = { id: ui.entryId || P27.newId('m'), date, at: now(), value, metric };
    const unit = metric === 'weight' ? ' lb' : metric === 'fat' ? '% body fat' : goal.config.unit === '%' ? '%' : goal.config.unit ? ` ${goal.config.unit}` : '';
    ui.entryId = null;
    change(goal.id, (g, owner) => {
      g.measurements = g.measurements.filter((e) => e.id !== entry.id).concat(entry);
      started(g);
      record(owner, g, 'progress', `Logged ${P27.num(value)}${unit}`, entry.id, date);
    }, 'Entry saved');
  },
  step: (form, goal) => {
    const title = form.elements.step.value.trim();
    if (!title) return fieldError(form, 'step', 'Describe the step.');
    form.elements.step.value = '';
    change(goal.id, (g) => { g.milestones.push({ id: P27.newId('s'), title, done: false, doneDate: null }); });
    $('[data-form="step"] input', sheet)?.focus();
    return false; // keep the quick sheet open for the next step
  },
  note: (form) => {
    const text = form.elements.note.value.trim();
    if (!text) return fieldError(form, 'note', 'Write something first.');
    change(null, (_, owner) => record(owner, null, 'note', text, ''), 'Note added');
  },
  review: (form) => {
    if (saveReview(form)) report('Review saved');
    render();
  },
  rename: (form) => {
    const name = form.elements.name.value.trim();
    if (!name) return fieldError(form, 'name', 'Enter a name.');
    if (commit(() => { profile().name = name; })) report('Profile renamed');
    render();
  },
  points: (form) => {
    if (!form.elements.agree.checked) return fieldError(form, 'agree', 'Tick this box first. Point values need both of you.');
    const next = {};
    for (const d of P27.DIFFICULTIES) {
      next[d] = readNumber(form, d, { required: true, max: P27.MAX_POINTS, whole: true });
      if (next[d] === undefined) return false;
    }
    if (commit((s) => { s.settings.points = next; })) report('Points saved');
    form.reset();
    render();
  },
  edit: (form) => saveGoal(form),
  signin: (form) => {
    const email = form.elements.email.value.trim();
    const password = form.elements.password.value;
    if (!email) return fieldError(form, 'email', 'Enter your email.');
    if (!password) return fieldError(form, 'password', 'Enter your password.');
    busy(() => Sync.signIn(email, password));
    return false;
  },
  password: (form) => {
    const { current, next, again } = form.elements;
    if (!current.value) return fieldError(form, 'current', 'Enter your current password.');
    if (next.value.length < 8) return fieldError(form, 'next', 'Use at least 8 characters.');
    if (next.value !== again.value) return fieldError(form, 'again', 'The two new passwords do not match.');
    const button = form.querySelector('button');
    button.disabled = true;
    Sync.changePassword(current.value, next.value).then((message) => {
      ui.passwordOpen = true;
      ui.passwordNote = message || 'Password changed.';
      if (!message) view.querySelector('form[data-form="password"]')?.reset();
      render();
      toast(ui.passwordNote);
    });
    return false;
  },
  propose: (form) => {
    const next = {};
    for (const d of P27.DIFFICULTIES) {
      next[d] = readNumber(form, d, { required: true, max: P27.MAX_POINTS, whole: true });
      if (next[d] === undefined) return false;
    }
    Sync.propose(next).then((message) => { form.reset(); render(); toast(message || 'Proposal sent'); });
    return false;
  },
};

function saveReview(form) {
  const month = form.elements.month.value;
  const entry = Object.fromEntries(REVIEW_FIELDS.map(([key]) => [key, form.elements[key].value.trim()]));
  return commit(() => {
    if (Object.values(entry).some(Boolean)) profile().reviews[month] = { ...entry, savedAt: now() };
    else delete profile().reviews[month];
  });
}

function saveGoal(form) {
  const f = form.elements;
  const id = form.dataset.id;
  const existing = id ? findGoal(id) : null;
  const title = f.title.value.trim();
  if (!title) return fieldError(form, 'title', 'A title is required.');
  if (existing && (existing.updatedAt || '') !== form.dataset.updated) {
    form.dataset.updated = existing.updatedAt || '';
    return fieldError(form, 'title', 'This goal changed elsewhere. Press Save again to apply your edits on top.');
  }
  const type = f.type.value;
  const template = P27.templateOf({ template: form.dataset.template, type });
  const config = clone(existing ? existing.config : P27.newGoal().config);
  let problem = false;
  const read = (name, options) => {
    if (problem) return null;
    const value = readNumber(form, name, options);
    if (value === undefined) problem = true;
    return value ?? null;
  };
  if (template === 'loan') {
    config.baseline = read('loanStart');
  } else if (type === 'numerical') {
    config.target = read('target');
    config.unit = f.unit.value.trim();
    if (template === 'books' || template === 'coaches') config.target2 = read('target2');
  } else if (type === 'habit' || template === 'practice') {
    config.frequency = f.frequency.value;
    config.perWeek = read('perWeek', { required: true, min: 1, max: 7, whole: true }) || 1;
    config.definition = f.definition.value.trim();
  } else if (template === 'golf') {
    config.target = read('golfTarget');
    config.baseline = read('golfBaseline');
  } else if (template === 'body') {
    for (const key of ['weight', 'fat']) config[key] = { target: read(`${key}Target`), tolerance: read(`${key}Tolerance`), baseline: read(`${key}Baseline`) };
  } else if (type === 'performance') {
    Object.assign(config, { direction: f.direction.value, unit: f.perfUnit.value.trim(), target: read('perfTarget'), tolerance: read('tolerance'), min: read('min'), max: read('max'), baseline: read('baseline') });
    if (!problem && config.direction === 'range' && config.min !== null && config.max !== null && config.min > config.max) return fieldError(form, 'max', 'The maximum must be at least the minimum.');
  }
  if (problem) return false;
  for (const name of ['startDate', 'deadline']) {
    if (f[name].value && !P27.isDay(f[name].value)) return fieldError(form, name, 'Choose a valid date.');
  }
  let completedAt = existing?.completedAt ?? null;
  if (f.completedAt) {
    completedAt = readDay(form, 'completedAt');
    if (!completedAt) return false;
  }
  const fields = {
    title, description: f.description.value.trim(), difficulty: f.difficulty.value, category: f.category.value.trim(), type, config,
    startDate: f.startDate.value, deadline: f.deadline.value, health: f.health.checked,
    // An untouched box keeps the goal's current setting, which may have changed since the form opened.
    isPrivate: existing && f.isPrivate.checked === f.isPrivate.defaultChecked ? existing.isPrivate : f.isPrivate.checked,
  };
  if (existing) {
    const dateChanged = completedAt !== existing.completedAt;
    const kept = change(id, (g, owner) => {
      Object.assign(g, fields, { completedAt });
      if (dateChanged) record(owner, g, 'completion', 'Completed', 'done', completedAt);
    }, 'Goal saved');
    if (!kept) return false;
    ui.dirty = false;
    ui.editing = false;
    render();
  } else {
    const goal = P27.newGoal(fields);
    goal.updatedAt = now();
    if (!commit(() => { profile().goals.push(goal); })) return false;
    ui.dirty = false;
    location.replace(`#/goal/${goal.id}`);
    report('Goal added');
  }
  return false;
}

/* ---------- Events ---------- */

document.addEventListener('click', (event) => {
  document.querySelectorAll('details.menu[open]').forEach((menu) => { if (!menu.contains(event.target)) menu.removeAttribute('open'); });
  const el = event.target.closest('[data-act]');
  if (el && !el.disabled) {
    if (!sheet.contains(el)) opener = focusKey(el);
    ACTIONS[el.dataset.act](el);
    return;
  }
  const link = event.target.closest('a[href^="#/goal/"]');
  if (link) opener = `a[href="${CSS.escape(link.getAttribute('href'))}"]`;
  if (event.target.closest('.menu-list a')) event.target.closest('details').removeAttribute('open');
  if (event.target === sheet && outside(event, sheet)) { // a press on the dimmed backdrop
    if (ui.editing || ui.goalId === 'new') cancelEdit();
    else closeSheet();
  }
});

document.addEventListener('change', (event) => {
  const name = event.target.dataset.change;
  if (name) CHANGES[name](event.target);
});

document.addEventListener('input', (event) => {
  const el = event.target;
  if (el.closest('form[data-form="edit"]')) ui.dirty = true;
  // Saved on every keystroke, so leaving the screen, changing month or closing the app loses nothing.
  if (el.tagName === 'TEXTAREA' && el.closest('form[data-form="review"]')) saveReview(el.form);
  if (el.id === 'search') { // re-render only the list, so the keyboard stays up
    ui.search = el.value;
    ui.reorder = false;
    $('#goal-list').innerHTML = goalList();
    $('[data-act="reorder"]').disabled = filtering() || activeGoals().length < 2;
    $('[data-act="reorder"]').setAttribute('aria-pressed', 'false');
    $('[data-act="reorder"]').textContent = 'Reorder';
    $('#reorder-note').hidden = !filtering();
  }
  if (el.id === 'quick-search') {
    ui.quick.search = el.value;
    $('#quick-list').innerHTML = quickList();
  }
});

document.addEventListener('toggle', (event) => { // remember the open panel across re-renders
  if (event.target.classList?.contains('review-together')) ui.reviewOpen = event.target.open;
  if (event.target.classList?.contains('password')) ui.passwordOpen = event.target.open;
}, true);

document.addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.target;
  const name = form.dataset.form;
  const goal = form.dataset.id ? findGoal(form.dataset.id) : null;
  form.querySelectorAll('.error-text').forEach((el) => el.remove());
  form.querySelectorAll('[aria-invalid]').forEach((el) => el.removeAttribute('aria-invalid'));
  submitted = form;
  const result = FORMS[name](form, goal);
  submitted = null;
  if (result !== false && ui.quick) closeSheet();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && event.target.dataset?.change === 'renameStep') { event.preventDefault(); event.target.blur(); }
  if (event.key === 'Escape') {
    const menu = $('details.menu[open]');
    if (menu) {
      event.preventDefault();
      menu.removeAttribute('open');
      $('summary', menu).focus();
    } else if (sheet.open && !confirmDialog.open) {
      event.preventDefault();
      if (ui.editing || ui.goalId === 'new') cancelEdit();
      else closeSheet();
    }
  }
  if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'z' && !event.target.matches('input, textarea, select') && offeredUndo) {
    event.preventDefault();
    const run = offeredUndo;
    hideToast();
    run();
  }
});
sheet.addEventListener('cancel', (event) => { // e.g. a system back gesture
  event.preventDefault();
  if (ui.editing || ui.goalId === 'new') cancelEdit();
  else closeSheet();
});

/* ---------- Routing and boot ---------- */

const PAGES = ['overview', 'goals', 'activity', 'settings', 'compete'];
let currentHash = null;

async function route() {
  if (blocked) return;
  const hash = location.hash;
  if (hash === currentHash) return;
  if (ui.dirty && currentHash !== null) { // leaving a form with unsaved edits
    const previous = currentHash;
    history.pushState({ inApp: true }, '', previous);
    if (!(await discardEdits())) return;
    currentHash = null;
    history.back();
    return;
  }
  const first = currentHash === null;
  currentHash = hash;
  const [, page, goalId] = hash.split('/');
  const wasPage = ui.page;
  ui.quick = null;
  ui.entryId = null;
  ui.calMonth = null;
  ui.dirty = false;
  ui.editing = !!ui.pendingEdit;
  ui.pendingEdit = false;
  if (page === 'goal' && goalId) {
    ui.goalId = goalId;
    if (goalId !== 'new' && !findGoal(goalId)) { location.replace(`#/${ui.page}`); return; }
    if (!first) history.replaceState({ inApp: true }, '');
  } else {
    ui.goalId = null;
    ui.page = PAGES.includes(page) ? page : 'overview';
    ui.reorder = false;
    ui.importError = '';
    ui.authError = '';
    ui.passwordNote = '';
  }
  render();
  if (!ui.goalId && ui.page !== wasPage) {
    window.scrollTo(0, 0);
    $('h1', view)?.focus({ preventScroll: true });
  }
}

function boot() {
  const requested = new URLSearchParams(location.search).get('today');
  if (['localhost', '127.0.0.1'].includes(location.hostname) && P27.isDay(requested)) {
    todayOverride = requested;
    $('#test-date').textContent = `Test date ${requested}`;
    $('#test-date').hidden = false;
  }
  const loaded = Store.load();
  if (loaded.status !== 'ok') {
    blocked = loaded;
    render();
    return;
  }
  state = loaded.state;
  if (loaded.fresh && Store.save(state) !== 'ok') $('#banner').hidden = false;
  Sync.init({
    state: () => (blocked ? null : state),
    today,
    commit,
    refresh: () => { if (Store.stale()) reload(); },
    changed: syncChanged,
    refreshStatus,
    lockProfile,
    notify: toast,
  });
  lockProfile();
  navigator.storage?.persist?.().catch(() => {});

  window.addEventListener('hashchange', route);
  window.addEventListener('popstate', route);
  window.addEventListener('storage', (event) => {
    if (event.key !== Store.KEY && event.key !== null) return;
    reload();
    if (!blocked && !offeredUndo) toast('Updated from another tab'); // never push an Undo off screen
  });
  // Refresh when the app is reopened on a new day.
  let shownDay = today();
  const newDay = () => { if (!document.hidden && today() !== shownDay) { shownDay = today(); ui.calMonth = null; render(); } };
  document.addEventListener('visibilitychange', newDay);
  setInterval(newDay, 60000);
  route();
  registerServiceWorker();
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !reloading) { reloading = true; location.reload(); }
  });
  navigator.serviceWorker.register('service-worker.js').then((registration) => {
    const offer = (worker) => toast('Update ready', () => worker.postMessage('skipWaiting'), 'Reload');
    if (registration.waiting && hadController) offer(registration.waiting);
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) offer(worker);
      });
    });
  }).catch((error) => console.warn('Offline support unavailable:', error.message));
}

$('#banner-export').addEventListener('click', exportData);
window.addEventListener('scroll', watchQuickButton, { passive: true });
$('#fab').addEventListener('click', () => { opener = '#fab'; ACTIONS.quick(); });
$('#sidebar-quick').addEventListener('click', () => { opener = '#sidebar-quick'; ACTIONS.quick(); });
$('.skip').addEventListener('click', (event) => { event.preventDefault(); view.focus(); });
boot();
