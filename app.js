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
  search: '', show: 'todo', status: 'all', difficulty: 'all', category: 'all', reorder: false, showArchived: false, reviewOpen: false,
  more: {}, closed: {}, allWins: false, breakUp: null, pendingMore: null, focus: null, timeline: 'all', limit: 10, reviewMonth: null, showAllToday: false, importError: '',
  photo: null, photosOf: null, photosPage: null, collageOpen: false, addingStep: false, person: null, boardFrom: null, kind: null,
  authError: '', authBusy: false, passwordOpen: false, passwordNote: '',
};

const today = () => todayOverride || P27.localDay(new Date());
const now = () => new Date().toISOString();
const profile = () => state.profiles.find((p) => p.id === state.activeProfileId);
const findGoal = (goalId, from = profile()) => from.goals.find((g) => g.id === goalId);
const activeGoals = () => profile().goals.filter((g) => !g.archived);
const points = () => state.settings.points;
const BONUS_FULL = `You already have ${P27.MAX_BONUS} bonus goals.`;
const defaultPointsText = P27.DIFFICULTIES.map((d) => P27.DEFAULT_POINTS[d]).join('/');
const clone = (value) => JSON.parse(JSON.stringify(value));

/* Apply a change and save it. Returns false if the change was not kept.
   `publish` is false for what never leaves this device, so sync is not woken. */
function commit(change, publish = true) {
  const before = JSON.stringify(state);
  change(state);
  const result = Store.save(state);
  if (result === 'invalid') {
    const problem = P27.validate(state);
    state = JSON.parse(before);
    toast(problem.includes('live bonus goals') ? BONUS_FULL : `Not saved. ${problem}`);
    return false;
  }
  if (result === 'conflict') {
    reload();
    toast('Another tab changed your data, so that change was not applied. Please try again.');
    return false;
  }
  persisted = result === 'ok';
  $('#banner').hidden = result !== 'failed';
  if (publish) Sync.changed();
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
   A change without a message leaves any offered Undo in place. `undone` runs after that Undo.
   The message ends with what the change earned or lost, unless `earned` is false. */
function change(goalId, mutate, message, owner = profile(), undone, { earned = true } = {}) {
  const slice = () => {
    const current = state.profiles.find((p) => p.id === owner.id);
    return clone({ goal: findGoal(goalId, current) || null, activity: current.activity.filter((a) => a.goalId === goalId) });
  };
  const before = slice();
  let demoted = false;
  let gained = 0;
  const kept = commit(() => {
    const current = state.profiles.find((p) => p.id === owner.id);
    const goal = findGoal(goalId, current);
    const was = goal && clone(goal);
    mutate(goal, current);
    if (!goal) return;
    demoted = demote(was, goal, current);
    goal.updatedAt = now();
    gained = Math.round((P27.goalPoints(goal, points(), today()) - P27.goalPoints(was, points(), today())) * 100) / 100;
  });
  if (kept && (message || demoted)) {
    const step = { profileId: owner.id, goalId, before, after: slice() };
    const said = demoted ? (message ? `${message} · back in progress` : 'Back in progress') : message;
    const worth = earned && gained ? ` · ${gained > 0 ? '+' : '−'}${P27.pts(Math.abs(gained))} points` : '';
    report(`${said}${worth}`, () => { undo(step); undone?.(); });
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

/* A completed goal that an edit has made unfinished goes back to In progress. True if it did. */
function demote(was, goal, owner) {
  if (was?.status !== 'completed' || goal.status !== 'completed' || P27.stands(goal, today())) return false;
  // Completed with nothing to judge by (no target) stays, until the edit gives it a target it misses.
  // A goal changed into a habit has only its check-offs to go by, so it never stays done without them.
  const nowHabit = goal.type === 'habit' && was.type !== 'habit';
  if (!nowHabit && !P27.stands(was, today()) && !(P27.missedTarget(goal) && !P27.missedTarget(was))) return false;
  goal.status = 'in_progress';
  goal.completedAt = null;
  forget(owner, goal.id, 'done');
  return true;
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
  const logged = (g, events) => g.log.length + g.checkins.length + g.measurements.length + g.rounds.length + g.income.length + g.milestones.filter((m) => m.done).length
    + events.filter(isWin).length + (P27.latest(g.overrides)?.pct > 0 ? 1 : 0);
  if (nextGoal && goal.status === 'in_progress' && nextGoal.status === 'not_started' && logged(nextGoal, nextActivity) > logged(before.goal, before.activity)) nextGoal.status = 'in_progress';
  // The year-end completion that followed from the action goes with it (a hand-set or carried value is back).
  if (nextGoal?.status === 'completed' && nextGoal.completedAt === P27.YEAR_END && before.goal && after.goal && before.goal.status !== 'completed'
    && P27.fullAtYearEnd(after.goal, today()) && !P27.fullAtYearEnd(nextGoal, today())) {
    nextGoal.status = 'in_progress';
    nextGoal.completedAt = null;
    nextActivity = nextActivity.filter((a) => a.ref !== 'done');
  }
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
    if (goal) demote(goal, nextGoal, owner);
  });
  if (kept) report('Undone');
  render();
}

/* ---------- Steps for today: never in Activity, points or sync ---------- */

const viewing = () => !!Sync.person() && Sync.meta().mode === 'viewing';
/* A phone that only looks has no steps of its own. */
const stepsOff = () => P27.yearInfo(today()).after || viewing();

const keepSteps = (owner, steps) => commit((s) => { s.profiles.find((p) => p.id === owner).steps = steps; }, false);

/* The first screen of a day picks its suggestions, which are then saved and stay put. */
function ensureSteps() {
  if (stepsOff() || Store.stale() || !P27.needsPicks(profile(), today())) return; // a stale tab reloads first
  const picked = P27.pickSteps(profile(), today());
  if (picked) keepSteps(state.activeProfileId, picked);
}

/* Make one change to today's list and offer Undo. Returns what was done, or null. */
function editSteps(message, mutate) {
  if (Store.stale()) reload();
  if (blocked) return null;
  ensureSteps(); // the day may have changed under an open screen
  const owner = state.activeProfileId;
  const day = today();
  const draft = clone(profile());
  const done = mutate(draft, day);
  if (!done || !keepSteps(owner, draft.steps)) { render(); return null; }
  report(typeof message === 'function' ? message(done) : message, () => undoSteps(owner, done));
  render();
  return done;
}

function undoSteps(owner, done) {
  if (Store.stale()) reload();
  if (blocked) return;
  const draft = clone(state.profiles.find((p) => p.id === owner));
  if (!P27.undoStep(draft, today(), done)) { toast("Couldn't undo: this has changed since. Nothing was changed."); return; }
  if (keepSteps(owner, draft.steps)) report('Undone');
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
  if (status === 'completed' && !P27.finishable(goal, today())) { toast(finishNote(goal)); return; }
  // Reopening one of these would be undone at once, so say why instead.
  if (status !== 'completed' && goal.status === 'completed' && P27.fullAtYearEnd(goal, today())) { toast(`It stays done: checked off on ${P27.NOW_AND_THEN.fullDays} or more days.`); return; }
  const wasDone = goal.status === 'completed';
  const gained = P27.goalPoints({ ...goal, status, completedAt: status === 'completed' ? today() : null }, points(), today()) - P27.goalPoints(goal, points(), today());
  const message = status === 'completed' ? `Goal completed${gained > 0 ? ` · +${P27.pts(gained)} points` : ''}`
    : wasDone ? `Reopened${gained < 0 ? ` · ${P27.pts(-gained)} points removed` : ''}` : 'Status updated';
  change(goalId, (g, owner) => {
    g.status = status;
    g.completedAt = status === 'completed' ? today() : null;
    if (status === 'completed') record(owner, g, 'completion', 'Completed', 'done');
    else {
      forget(owner, g.id, 'done');
      if (!wasDone && status === 'in_progress') record(owner, g, 'progress', 'Started', 'started');
    }
  }, message, undefined, undefined, { earned: false });
}

function toggleCheckin(goalId, day) {
  const goal = findGoal(goalId);
  if (!goal || day < P27.YEAR_START || day > P27.YEAR_END || day > today()) return;
  const has = goal.checkins.includes(day);
  let week = '';
  if (goal.type === 'habit' && goal.config.frequency === 'weekly' && P27.weekStart(day) === P27.weekStart(today())) {
    const s = P27.habitStats({ ...goal, checkins: has ? goal.checkins.filter((d) => d !== day) : goal.checkins.concat(day) }, today());
    if (s.weekCount < s.weekNeed) week = ` · ${s.weekCount} of ${s.weekNeed} this week`;
  }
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
  }, `${has ? 'Check-in removed' : 'Checked in'}${week}`);
}

/* From Dec 31 a "now and then" goal done on enough days is marked completed by itself, dated Dec 31.
   Only for goals this device records: every profile while signed out, your own on the tracking phone.
   Removing check-offs takes it back (demote). */
function settleYearEnd() {
  const day = today();
  const me = Sync.person();
  if (day < P27.YEAR_END || Store.stale() || (me && Sync.meta().mode !== 'tracking')) return;
  const due = (p) => p.goals.filter((g) => !g.archived && g.status !== 'completed' && P27.fullAtYearEnd(g, day));
  const owners = state.profiles.filter((p) => (!me || p.id === me) && due(p).length).map((p) => p.id);
  if (!owners.length) return;
  commit((s) => {
    for (const owner of s.profiles.filter((p) => owners.includes(p.id))) {
      for (const goal of due(owner)) {
        goal.status = 'completed';
        goal.completedAt = P27.YEAR_END;
        record(owner, goal, 'completion', 'Completed', 'done', P27.YEAR_END);
      }
    }
  });
}

/* A dated manual percentage (null clears it). The latest one wins; one is kept per day. */
function writeOverride(owner, goal, pct, agreed, text) {
  goal.overrides = goal.overrides.filter((e) => e.date !== today()).concat({ date: today(), at: now(), pct, agreed });
  if (pct > 0) started(goal);
  record(owner, goal, 'progress', text, `pct:${today()}`);
}
function setOverride(owner, goalId, pct, agreed, text) {
  const label = agreed ? 'Agreed percentage' : 'Manual percentage';
  return change(goalId, (g, current) => writeOverride(current, g, pct, agreed, text || (pct === null ? 'Manual percentage cleared' : `${label} ${P27.num(pct)}%`)),
    pct === null ? 'Using the calculated percentage' : text ? 'How far along saved' : `${label} saved`, owner);
}

/* ---------- Small wins: Activity records on this device. They never change points and never sync ---------- */

const isWin = (a) => a.ref.startsWith('win:');
/* A goal's wins, newest first. */
const winsOf = (goalId) => profile().activity.filter((a) => a.goalId === goalId && isWin(a))
  .sort((a, b) => b.day.localeCompare(a.day) || b.at.localeCompare(a.at));
const DOUBLE_MS = 600;
let lastWin = { goalId: null, at: 0 };
const logsWins = (goal) => goal.type === 'completion' || (goal.type === 'milestone' && P27.templateOf(goal) !== 'practice');

/* "How far along?": your own guess, saved as the percentage set by hand. */
const LEVELS = [[10, 'Just started'], [25, 'A quarter'], [50, 'Halfway'], [75, 'Most of the way']];
const levelName = (pct) => LEVELS.find(([v]) => v === pct)?.[1] ?? `${P27.num(pct)}%`;
/* The percentage that was set rather than counted, or null. */
function handSet(goal) {
  const c = P27.completion(goal, today());
  return ['manual', 'agreed', 'carried'].includes(c.source) ? c.pct : null;
}

/* The manual earnings total, kept with the date it was recorded. */
function setEarnings(goal, value) {
  goal.money.manual = value;
  goal.money.history = goal.money.history.filter((e) => e.date !== today()).concat({ date: today(), at: now(), value });
}

function saveTotal(goal, total) {
  change(goal.id, (g, owner) => {
    setEarnings(g, total);
    started(g);
    record(owner, g, 'progress', total === null ? 'Earnings total cleared' : `Earnings total ${P27.money(total)}`, `earn:${today()}`);
  }, 'Earnings saved');
}

const unitLabel = (goal) => {
  const unit = P27.templateOf(goal) === 'golfers' ? 'golfers' : goal.config.unit;
  return unit ? unit[0].toUpperCase() + unit.slice(1) : 'Value';
};

/* Numerical goals keep a dated log of totals. Golfer goals keep one total per month. */
function logValue(goalId, value, { entryId, date = entryDay(), month, students, note, start = null } = {}) {
  const goal = findGoal(goalId);
  const template = P27.templateOf(goal);
  const previous = P27.currentEntry(goal);
  change(goalId, (g, owner) => {
    setStart(owner, g, start);
    const useMonth = template === 'golfers' ? month || date.slice(0, 7) : null;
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

/* A starting value typed beside the first entry. A loan's is also noted in the timeline, as when saved on its own. */
function setStart(owner, goal, start) {
  if (start === null) return;
  goal.config.baseline = start;
  if (P27.templateOf(goal) === 'loan') record(owner, goal, 'progress', `Starting balance ${P27.money(start)}`, `start:${today()}`);
}

function addMeasurement(owner, goal, entry) {
  const { id, date, value, metric } = entry;
  const unit = metric === 'weight' ? ' lb' : metric === 'fat' ? '% body fat' : goal.config.unit === '%' ? '%' : goal.config.unit ? ` ${goal.config.unit}` : '';
  goal.measurements = goal.measurements.filter((e) => e.id !== id).concat(entry);
  started(goal);
  record(owner, goal, 'progress', `Logged ${P27.num(value)}${unit}`, id, date);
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
  camera: '<path d="M4 8h4l1.5-3h5L16 8h4v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  lock: '<path d="M6 11h12v9H6zM9 11V8a3 3 0 0 1 6 0v3"/>',
  trophy: '<path d="M8 4h8v6a4 4 0 0 1-8 0zM8 6H4v2a4 4 0 0 0 4 4M16 6h4v2a4 4 0 0 1-4 4M12 14v6M8 20h8"/>',
  note: '<path d="M6 3h9l4 4v14H6zM9 11h7M9 15h7"/>',
  activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  alert: '<path d="M12 4l9 16H3zM12 10v4M12 17h.01"/>',
  dots: '<path d="M5 12h.01M12 12h.01M19 12h.01"/>',
  swap: '<path d="M4 8h15l-4-4M20 16H5l4 4"/>',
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
function selectField(label, name, value, options, attributes = {}) {
  const { id: fieldId = `f-${name}-${fieldCounter++}`, ...extra } = attributes;
  const items = options.map(([v, text]) => `<option value="${esc(v)}"${v === value ? ' selected' : ''}>${esc(text)}</option>`).join('');
  return `<div class="field"><label for="${fieldId}">${label}</label><select id="${fieldId}" name="${name}"${attrs(extra)}>${items}</select></div>`;
}

function fieldError(form, name, message) {
  form.querySelectorAll('.error-text').forEach((el) => el.remove());
  form.querySelectorAll('[aria-invalid]').forEach((el) => { el.removeAttribute('aria-invalid'); el.removeAttribute('aria-describedby'); });
  const input = form.elements[name];
  openAround(input);
  input.setAttribute('aria-invalid', 'true');
  input.setAttribute('aria-describedby', 'field-error');
  (input.type === 'checkbox' ? input.closest('label') : input).insertAdjacentHTML('afterend', `<p class="error-text" id="field-error">${icon('alert')} ${esc(message)}</p>`);
  input.focus();
  return false;
}

/* Open any "More" that hides an element, so it can be seen and focused. */
function openAround(el) {
  for (let box = el.closest('details'); box; box = box.parentElement.closest('details')) {
    box.open = true;
    if (box.dataset.more) ui.more[box.dataset.more] = true;
  }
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

const bar = (pct, cls = '', label = 'Progress') => (!(pct > 0) ? '' : `<span class="bar ${cls}" role="img" aria-label="${esc(label)} ${P27.pctText(pct)}"><span style="width:${pct}%"></span></span>`);

/* A goal's bar. Small whole-number counts get one segment each, so a short count never looks full. */
function meter(goal, cls = '') {
  const { pct } = P27.progress(goal, today());
  let total = 0;
  let filled = 0;
  if (goal.status !== 'completed' && handSet(goal) === null) {
    if (goal.type === 'milestone') {
      total = goal.milestones.length > 1 ? goal.milestones.length : 0; // one step is not a count
      filled = stepCount(goal);
    } else if (goal.type === 'numerical' && !P27.isDollars(goal) && !isBest(goal)) {
      total = goal.config.target;
      filled = P27.currentEntry(goal)?.value ?? 0;
    }
  }
  if (!(Number.isInteger(total) && total >= 1 && total <= 12 && Number.isInteger(filled))) return bar(pct, cls);
  return `<span class="seg" role="img" aria-label="Progress ${P27.pctText(pct)}">${Array.from({ length: total }, (_, i) => `<i${i < filled ? ' class="on"' : ''}></i>`).join('')}</span>`;
}

/* One spine per book, up to the stretch target. */
function spines(goal) {
  const { target, target2 } = goal.config;
  const total = Math.max(target ?? 0, target2 ?? 0);
  if (!(total > 0 && total <= 12)) return '';
  const value = P27.currentEntry(goal)?.value ?? 0;
  const label = `${P27.num(value)}${target === null ? '' : ` of ${P27.num(target)}`} books${target2 > target ? `, stretch ${P27.num(target2)}` : ''}`;
  return `<div class="books" role="img" aria-label="${label}">${Array.from({ length: total }, (_, i) => `<i class="${i < Math.floor(value) ? 'on' : target !== null && i >= target ? 'extra' : ''}"></i>`).join('')}</div>`;
}

/* A weekly habit's Monday-to-Sunday, during 2027. */
function weekDots(goal) {
  const day = today();
  if (goal.type !== 'habit' || goal.config.frequency !== 'weekly' || goal.status === 'completed' || day < P27.YEAR_START || day > P27.YEAR_END) return '';
  const days = Array.from({ length: 7 }, (_, i) => P27.addDays(P27.weekStart(day), i));
  const count = days.filter((d) => goal.checkins.includes(d)).length;
  return `<div class="week" role="img" aria-label="This week: ${plural(count, 'day')} done">${days.map((d) => `<span class="${d === day ? 'now' : ''}">${P27.formatDay(d, { weekday: 'narrow' })}<i class="${goal.checkins.includes(d) ? 'on' : ''}"></i></span>`).join('')}</div>`;
}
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

const hbars = (rows) => `<ul class="hbars">${rows.map((r) => `<li><span class="hbar-name">${esc(r.name)}</span><span class="hbar-value">${esc(r.value)}</span>${bar(r.pct ?? 0, '', r.name)}</li>`).join('')}</ul>`;

/* ---------- Screens ---------- */

/* Main screens drop a trailing ".00"; nothing is ever rounded away. */
const shortPts = (n) => P27.pts(n).replace(/\.00$/, '');
/* Everyone in order, each with their totals and the goals anyone may see (`goals`). */
const everyone = () => (Sync.person() ? Sync.sides()
  : state.profiles.map((p) => ({ ...P27.summary(p, points(), today()), goals: P27.publicGoals(p, points(), today()) })));
const doneText = (s) => `${s.completed} of ${s.total} done${s.bonus.completed ? ` · ${s.bonus.completed} bonus` : ''}`;
const ordinal = (n) => `${n}${['th', 'st', 'nd', 'rd'][n] || 'th'}`;
const bonusTag = (goal) => (P27.isBonus(goal) ? '<span class="row-sub bonus-tag">Bonus</span>' : '');
const bonusFlag = (goal) => (P27.isBonus(goal) ? `<p class="flag">Bonus goal · ${shortPts(points().easy)} points</p>` : '');
const daysLine = (year) => (year.before ? `Starts in ${plural(year.startsIn, 'day')}` : year.after ? '2027 is over' : `${plural(year.daysLeft, 'day')} left`);
/* Today, or the last day of 2027 once the year is over: the date a main-screen save uses. */
const entryDay = () => [today(), P27.YEAR_END].sort()[0];
/* Stored activity text starts a loan with "— → $x"; the dash is not shown. */
const activityText = (text) => text.replace('— → ', '');

/* A "More" disclosure. Which ones are open survives re-renders in ui.more. */
const more = (key, body, label = 'More') => `<details class="more" data-more="${key}"${ui.more[key] ? ' open' : ''}><summary id="more-${key}"><span>${label}</span>${icon('down')}</summary><div class="more-body">${body}</div></details>`;
const group = (title, body) => (body ? `<div class="group"><h3 class="label">${title}</h3>${body}</div>` : '');

function profileMenu() {
  // While signed in this device is one person's, so there is nothing to switch.
  const items = Sync.person()
    ? '<a class="btn ghost" href="#/settings">Account</a>'
    : state.profiles.map((p) => btn('profile', esc(p.name), { arg: p.id, cls: 'ghost', extra: p.id === state.activeProfileId ? 'aria-current="true"' : '' })).join('');
  return `<details class="menu profile-menu"><summary class="btn secondary" aria-label="Profile: ${esc(profile().name)}"><span>${esc(profile().name)}</span> ${icon('down')}</summary>
    <div class="menu-list">${items}<a class="btn ghost" href="#/compete">Leaderboard</a></div></details>`;
}

/* The header shows sync only when something is wrong. */
const syncFine = (status) => status.startsWith('Synced') || (status === 'Waiting to sync' && navigator.onLine);
const syncLine = () => (Sync.person() ? `<a class="sync-state" data-sync data-sync-line href="#/settings"${syncFine(Sync.status()) ? ' hidden' : ''}>${esc(Sync.status())}</a>` : '');
const pageHead = (title, { back = '', action = '' } = {}) => `<header class="page-head">${back}<div class="page-title"><h1 tabindex="-1">${title}</h1>${syncLine()}</div>${action}${profileMenu()}</header>`;

/* The round check-in button. There is none while check-ins are closed. */
function checkButton(goal) {
  const day = today();
  if (day < P27.YEAR_START || day > P27.YEAR_END) return '';
  const done = goal.checkins.includes(day);
  return btn('checkin', icon('check'), { id: goal.id, cls: `check${done ? ' on' : ''}`, aria: `${done ? 'Undo check-in' : 'Check in'}: ${goal.title}`, extra: `aria-pressed="${done}"` });
}

const stepCount = (goal) => goal.milestones.filter((m) => m.done).length;
const stepsText = (goal) => `${stepCount(goal)} of ${plural(goal.milestones.length, 'step')}`;
/* Days checked off in 2027, from the goal's start date: what the percentage counts. */
const daysDone = (goal) => goal.checkins.filter((d) => d >= (goal.startDate > P27.YEAR_START ? goal.startDate : P27.YEAR_START) && d <= entryDay()).length;
/* A lift or a distance is a best result, not a running count. Judged by the unit alone. */
/* +1 is for small counts. A percentage is typed as a total instead. */
const countsByOne = (goal) => goal.config.target !== null && goal.config.target <= 50 && !/^percent/i.test(goal.config.unit.trim());
const isBest = (goal) => goal.type === 'numerical' && !P27.templateOf(goal) && /^(lbs?|pounds?|miles?|mi)$/i.test(goal.config.unit.trim());
const canAddOne = (goal) => goal.type === 'numerical' && !P27.isDollars(goal) && !isBest(goal);
const weekText = (s) => (s.weekCount >= s.weekNeed ? 'Done this week' : `${s.weekCount} of ${s.weekNeed} this week`);

/* The few characters shown beside a goal's title. Empty when there is nothing to say. */
function shortValue(goal) {
  const template = P27.templateOf(goal);
  if (goal.type === 'milestone' && goal.milestones.length && (goal.milestones.length > 1 || !logsWins(goal))) return stepsText(goal);
  if (logsWins(goal)) {
    const level = handSet(goal);
    const count = winsOf(goal.id).length;
    const text = [level > 0 ? levelName(level) : '', count ? plural(count, 'small win') : ''].filter(Boolean).join(' · ');
    return text || (goal.type !== 'completion' ? '' : goal.status === 'in_progress' ? 'Started' : 'Not yet');
  }
  if (goal.type === 'milestone') return '';
  if (goal.type === 'habit') {
    const s = P27.habitStats(goal, today());
    const done = daysDone(goal);
    if (s.yearly) return `${s.yearCount} of ${s.yearNeed}`;
    return s.weekly ? weekText(s) : done ? plural(done, 'day') : '';
  }
  if (goal.type === 'numerical') {
    const value = template === 'money' ? P27.earnings(goal) : P27.currentEntry(goal)?.value ?? null;
    if (value === null) return '';
    if (template === 'loan') return `${P27.money(value)} left`;
    if (P27.isDollars(goal)) return P27.money(value);
    return goal.config.target === null ? P27.num(value) : `${P27.num(value)} of ${P27.num(goal.config.target)}`;
  }
  if (template === 'golf') {
    const average = P27.scoringAverage(goal);
    return average === null ? '' : P27.formatAverage(average, goal.config.target);
  }
  if (template === 'body') return bodyNow(goal);
  const entry = P27.latest(goal.measurements.filter((m) => m.metric === 'main'));
  return entry ? withUnit(entry.value, goal.config.unit) : '';
}

const withUnit = (value, unit) => `${P27.num(value)}${unit ? (unit === '%' ? '%' : ` ${unit}`) : ''}`;
const bodyNow = (goal) => P27.bodyMetrics(goal).filter((m) => m.current !== null).map((m) => withUnit(m.current, m.unit)).join(' · ');

const doneMark = (goal) => `${icon('check')} ${short(goal.completedAt)}`;

function goalRow(goal, { plusOne = false, reorder = null, grouped = false, thick = false } = {}) {
  const done = goal.status === 'completed';
  let side = '';
  if (reorder) {
    side = `${btn('moveUp', icon('up'), { id: goal.id, cls: 'icon-btn', aria: `Move up: ${goal.title}`, disabled: reorder.first })}${btn('moveDown', icon('down'), { id: goal.id, cls: 'icon-btn', aria: `Move down: ${goal.title}`, disabled: reorder.last })}`;
  } else if (P27.hasCheckins(goal) && !done) side = checkButton(goal);
  else if (plusOne && canAddOne(goal) && !done) side = plusButton(goal);
  const value = done ? doneMark(goal) : esc(shortValue(goal));
  const under = grouped && goal.type === 'milestone' && !done; // a project's words sit under its bar
  return `<li class="row"><a class="row-main" href="#/goal/${esc(goal.id)}">
      <span class="row-text"><span class="row-title">${esc(goal.title)}</span>${bonusTag(goal)}</span>
      <span class="row-metric">${under ? '' : value}</span>
      ${done ? '' : meter(goal, thick || (grouped && goal.type !== 'habit') ? 'thick' : '')}
      ${under && value ? `<span class="row-sub under">${value}</span>` : ''}
    </a>${side}</li>`;
}
const plusButton = (goal) => btn('step', '+1', { id: goal.id, arg: 1, cls: 'secondary', aria: `Add 1: ${goal.title}` });
const rows = (goals, options, cls = '') => `<ul class="rows ${cls}">${goals.map((g) => goalRow(g, options)).join('')}</ul>`;

/* The Goals list, grouped by how a goal is logged. A group can be folded for this visit. */
const GROUPS = [['habits', 'Habits', ['habit']], ['numbers', 'Numbers', ['numerical', 'performance']], ['projects', 'Projects', ['milestone']], ['once', 'One-time', ['completion']]];
const groupedRows = (goals) => `<div class="goal-groups">${GROUPS.map(([key, name, types]) => {
  const inside = goals.filter((g) => types.includes(g.type));
  if (!inside.length) return '';
  const open = !ui.closed[key];
  const bonus = inside.filter(P27.isBonus).length;
  return `<section class="goal-group"><h2>${btn('toggleGroup', `<span>${name} <b>${inside.length - bonus}${bonus ? ` · ${bonus} bonus` : ''}</b></span>${icon(open ? 'up' : 'down')}`, { arg: key, cls: 'group-head', extra: `aria-expanded="${open}"` })}</h2>
    ${open ? rows(inside, { grouped: true }) : ''}</section>`;
}).join('')}</div>`;

function ring(pct) {
  const length = 2 * Math.PI * 76;
  return `<div class="ring"><svg viewBox="0 0 168 168" role="img" aria-label="Overall completion ${P27.pctText(pct)}">
      <circle class="ring-track" cx="84" cy="84" r="76"/>
      ${pct ? `<circle class="ring-fill" cx="84" cy="84" r="76" stroke-dasharray="${(pct / 100) * length} ${length}" transform="rotate(-90 84 84)"/>` : ''}
    </svg><div class="ring-text"><strong>${P27.pctText(pct)}</strong></div></div>`;
}

/* Overview */

/* Optional things to fill in before the year starts. Each row names the one box it opens on. */
function setupLinks() {
  const links = [];
  const add = (g, text, name) => links.push(`<li><a href="#/goal/${esc(g.id)}" data-act="setupField" data-id="${esc(g.id)}" data-arg="${name}">${text}: ${esc(g.title)}</a></li>`);
  for (const g of activeGoals()) {
    const template = P27.templateOf(g);
    if (g.status === 'completed') continue;
    if (template === 'body') {
      if (g.config.weight.baseline === null) add(g, 'Add your starting weight', 'weightBaseline');
      if (g.config.fat.baseline === null) add(g, 'Add your starting body fat', 'fatBaseline');
    } else if (template === 'money') { // its optional start is the net worth, not the earnings
      if (g.money.netStart === null) add(g, 'Add your starting net worth', 'netStart');
    } else if ((g.type === 'performance' || template === 'loan') && g.config.baseline === null) {
      add(g, 'Add your start', template === 'loan' ? 'loanStart' : template === 'golf' ? 'golfBaseline' : 'baseline');
    }
  }
  const habit = activeGoals().find((g) => g.type === 'habit' && !g.config.definition);
  if (habit) add(habit, 'Add what counts', 'definition');
  return links;
}

function stepRow(item) {
  const goal = item.goalId ? findGoal(item.goalId) : null;
  const text = `<span class="row-text"><span class="row-title">${esc(item.text)}</span>${goal ? `<span class="row-sub">${esc(goal.title)}</span>` : ''}</span>`;
  let tool = '';
  if (!item.done && item.kind === 'own') tool = btn('dropStep', icon('x'), { id: item.id, cls: 'ghost icon-btn', aria: `Delete step: ${item.text}` });
  else if (!item.done && P27.swapFor(profile(), item.id, today())) tool = btn('swapStep', icon('swap'), { id: item.id, cls: 'ghost icon-btn', aria: `Swap step: ${item.text}` });
  return `<li class="row step${item.done ? ' done' : ''}">${goal ? `<a class="row-main" href="#/goal/${esc(goal.id)}">${text}</a>` : `<div class="row-main">${text}</div>`}
    ${tool || '<span class="step-space"></span>'}${btn('tickStep', icon('check'), { id: item.id, cls: `check${item.done ? ' on' : ''}`, aria: `Done: ${item.text}`, extra: `aria-pressed="${item.done}"` })}</li>`;
}

/* "Add a step", or its one field once tapped. */
function addStepControl(count) {
  if (count >= P27.MAX_STEPS) return '';
  if (!ui.addingStep) return btn('addStep', `${icon('plus')} Add a step`, { cls: 'ghost', extra: 'id="add-step"' });
  return `<form data-form="ownStep" class="inline-form" novalidate>${field('Your step', 'own', '', { maxlength: 80, autocomplete: 'off', enterkeyhint: 'done' })}<button class="btn secondary">Add</button></form>`;
}

/* A habit as one big button: tapping it checks today off, tapping again undoes it. */
function habitTile(goal, day) {
  const s = P27.habitStats(goal, day);
  const done = goal.checkins.includes(day);
  const week = s.weekly ? weekText(s) : s.yearly ? `${s.yearCount} of ${s.yearNeed} this year` : s.occasional ? `${plural(s.dayCount, 'day')} done` : '';
  return `<li>${btn('checkin', `<span class="circle" aria-hidden="true">${icon('check')}</span><span class="tile-text"><span class="tile-title">${esc(goal.title)}</span>${week ? `<small>${week}</small>` : ''}</span>`,
    { id: goal.id, cls: 'tile', extra: `aria-pressed="${done}" aria-label="${esc(week ? `${goal.title}, ${week}` : goal.title)}"` })}</li>`;
}

/* The top of Overview: "Update a goal", today's habits and the optional steps. */
function todaySection() {
  const day = today();
  const year = P27.yearInfo(day);
  const editable = !stepsOff();
  const steps = editable ? P27.todaysSteps(profile(), day) : [];
  const habits = year.after ? [] : activeGoals().filter((g) => P27.hasCheckins(g) && g.status !== 'completed');
  const due = year.before ? [] : habits.filter((g) => {
    const s = P27.habitStats(g, day);
    if (s.occasional) return false; // only ever a suggestion
    return g.checkins.includes(day) || !(s.yearly || (s.weekly && s.weekCount >= s.weekNeed)); // yearly is never "due"
  });
  const suggested = year.after ? [] : P27.suggestNowAndThen(profile(), day);
  const links = year.before ? setupLinks() : [];
  const shown = ui.showAllToday ? due : due.slice(0, 8);
  const ticked = due.filter((g) => g.checkins.includes(day)).length;
  const allDone = (steps.length > 0 || (!year.before && habits.some((g) => !['yearly', 'occasional'].includes(g.config.frequency)))) && steps.every((i) => i.done) && ticked === due.length;
  const stepList = steps.length ? `<ul class="rows">${steps.map(stepRow).join('')}</ul>` : '';
  return {
    html: `<section class="section today">
      <div class="sec-head"><h2 class="label">${due.length ? `Today's habits · ${ticked} of ${due.length}` : 'Today'}</h2>${btn('quick', `${icon('plus')} Update a goal`, { cls: 'primary', extra: 'id="quick-main"' })}</div>
      ${allDone ? '<p class="muted">All done today.</p>' : ''}
      ${shown.length ? `<ul class="tiles">${shown.map((g) => habitTile(g, day)).join('')}</ul>` : ''}
      ${due.length > 8 ? btn('showAllToday', ui.showAllToday ? 'Show fewer' : `Show all (${due.length})`, { cls: 'ghost' }) : ''}
      ${year.before && habits.length ? '<p class="muted">Habits start Jan 1.</p>' : ''}
      ${suggested.length ? `<div class="now-and-then"><h3 class="label">Now and then · if you like</h3><ul class="tiles">${suggested.map((g) => habitTile(g, day)).join('')}</ul></div>` : ''}
      ${editable ? `<div class="card steps-card"><h3 class="label">Steps for today · optional</h3>${stepList}${addStepControl(steps.length)}</div>` : ''}
      ${links.length ? more('setup', `<ul class="links">${links.join('')}</ul>`, `Optional setup (${links.length})`) : ''}
    </section>`,
    listed: shown.concat(suggested).map((g) => g.id),
  };
}

/* A goal's own ideas, on its screen. */
function ideasBlock(goal) {
  if (stepsOff() || goal.archived || goal.status === 'completed') return '';
  const ideas = P27.ideasFor(profile(), goal, today());
  if (!ideas.length) return '';
  const full = P27.todaysSteps(profile(), today()).length >= P27.MAX_STEPS;
  const list = ideas.map((i) => `<li><span>${esc(i.text)}</span>${i.item ? '<span class="muted added">Added</span>'
    : btn('addIdea', 'Add to today', { id: goal.id, arg: i.id, aria: `Add to today: ${i.text}`, disabled: full })}</li>`).join('');
  return more('ideas', `${full && ideas.some((i) => !i.item) ? '<p class="muted">Today is full.</p>' : ''}<ul class="ideas">${list}</ul>`, 'Ideas for today');
}

/* Where I stand, in one row on the Overview. */
function versusRow() {
  const me = state.activeProfileId;
  const all = everyone();
  const { ranked, unranked } = P27.standings(all);
  const link = (href, text, line2 = '') => `<a class="link-row" href="${href}"><span>${text}${line2 ? `<small class="muted row-line2">${line2}</small>` : ''}</span>${href === '#/compete' ? '<small class="muted">Leaderboard</small>' : ''}${icon('right')}</a>`;
  if (!Sync.person() && !state.profiles.some((p) => p.id !== me && p.goals.length)) {
    return Sync.on ? link('#/settings', 'Sign in to see everyone') : link('#/compete', "Set up everyone's goals");
  }
  const mine = ranked.find((s) => s.id === me);
  const others = ranked.filter((s) => s.id !== me);
  if (!others.length) return link('#/compete', Sync.person() ? 'Nobody else has synced yet' : 'Leaderboard');
  const missing = unranked.filter((s) => s.id !== me);
  const line2 = !missing.length ? ''
    : Sync.person() ? (missing.length === 1 ? `${esc(missing[0].name)} not synced yet` : `${missing.length} not synced yet`)
      : (missing.length === 1 ? `${esc(missing[0].name)} has no goals yet` : `${missing.length} have no goals yet`);
  let text;
  if (!mine) text = 'See the leaderboard';
  else if (ranked.every((s) => !s.cents)) text = 'No points yet';
  else {
    const leaders = ranked.filter((s) => s.place === 1);
    const tied = others.filter((s) => s.place === mine.place);
    const gap = (to) => shortPts((to.cents - mine.cents) / 100);
    if (mine.place === 1) {
      text = !tied.length ? `You lead by ${shortPts((mine.cents - others[0].cents) / 100)}`
        : tied.length === 1 ? `Tied for 1st with ${esc(tied[0].name)}` : `Tied for 1st with ${tied.length} others`;
    } else {
      text = `${tied.length ? 'Tied for' : "You're"} ${ordinal(mine.place)} of ${ranked.length} · ${gap(leaders[0])} behind ${leaders.length === 1 ? esc(leaders[0].name) : '1st'}`;
    }
  }
  return link('#/compete', text, line2);
}

/* Shown once after an update or restore put wrongly completed goals back. Names are under a tap. */
function correctedNotice() {
  if (viewing()) return '';
  const goals = profile().corrected.map((id) => findGoal(id)).filter((g) => g && !g.archived && g.status !== 'completed');
  if (!goals.length) return '';
  return `<div class="card notice corrected"><p>${goals.length === 1 ? '1 goal is' : `${goals.length} goals are`} back in progress. Points now follow what you log.</p>
    ${more('corrected', `<ul class="public">${goals.map((g) => `<li>${esc(g.title)}</li>`).join('')}</ul>`, 'Which ones')}
    <div class="buttons">${btn('dismissCorrected', 'OK')}</div></div>`;
}

function renderOverview() {
  const year = P27.yearInfo(today());
  const goals = activeGoals();
  const head = `${pageHead('PROJECT 2027')}${syncNotice()}${correctedNotice()}`;
  if (!goals.length) return `${head}<div class="single">${noGoals()}<p class="muted center">${daysLine(year)}</p></div>`;
  const s = P27.score(profile(), points(), today());
  const { html: todayHtml, listed } = todaySection();
  const pinned = goals.filter((g) => g.pinned && !listed.includes(g.id));
  const hero = `<div class="hero card"><div class="summary">${ring(s.completion)}
      <div class="hero-stats">
        <p><strong>${shortPts(s.earned)}</strong> points</p>
        <p class="muted">${doneText(s)} · ${daysLine(year)}</p>
      </div></div>${versusRow()}</div>`;
  return `${head}<div class="columns"><div>${hero}${collageReady()}</div><div>${todayHtml}
    ${pinned.length ? section('Pinned', rows(pinned, { plusOne: true, thick: true }, 'pins')) : ''}</div></div>`;
}

/* A signed-in phone that only looks, and has nothing of its own: adding goals here is not the point. */
const viewOnlyEmpty = () => !!Sync.person() && Sync.meta().mode === 'viewing' && !activeGoals().length;
const noGoals = () => (viewOnlyEmpty() ? empty('This phone is view only.', '<a class="btn primary" href="#/settings">Open Settings</a>') : empty('No goals yet.',
  `<a class="btn primary" href="#/goal/new">Add goal</a> <a class="btn secondary" href="#/settings">${Sync.on && !Sync.person() ? 'Sign in or restore a backup' : 'Restore a backup'}</a>`));

/* Goals */

const filtering = () => ui.search.trim() !== '' || ui.status !== 'all' || ui.difficulty !== 'all' || ui.category !== 'all';

function goalList() {
  const all = activeGoals();
  if (!all.length) return noGoals();
  const search = ui.search.trim().toLowerCase();
  const shown = all.filter((g) => (ui.show === 'all' || (ui.show === 'done') === (g.status === 'completed'))
    && (ui.status === 'all' || g.status === ui.status)
    && (ui.difficulty === 'all' || (ui.difficulty === 'bonus' ? P27.isBonus(g) : !P27.isBonus(g) && g.difficulty === ui.difficulty))
    && (ui.category === 'all' || g.category === ui.category)
    && (!search || `${g.title} ${g.description} ${g.category}`.toLowerCase().includes(search)));
  const filtered = filtering() && !ui.more.goals
    ? `<div class="list-meta"><span class="muted">Filtered: ${plural(shown.length, 'goal')}</span>${btn('clearFilters', 'Clear', { cls: 'ghost', aria: 'Clear filters' })}</div>` : '';
  if (!shown.length) return filtered + empty(filtering() ? 'No goals match.' : ui.show === 'todo' ? 'All done.' : 'Nothing done yet.');
  if (ui.reorder) return `<ul class="rows">${shown.map((g, i) => goalRow(g, { reorder: { first: i === 0, last: i === shown.length - 1 } })).join('')}</ul>`;
  if (state.settings.goalsView === 'list') return filtered + groupedRows(shown);
  return `${filtered}<ul class="cards">${shown.map((g) => {
    const done = g.status === 'completed';
    const value = done ? doneMark(g) : esc(shortValue(g));
    return `<li class="card goal-card"><a href="#/goal/${esc(g.id)}">
      ${g.pinned || g.isPrivate ? `<span class="card-icons">${g.pinned ? `<span role="img" aria-label="Pinned">${icon('pin')}</span>` : ''}${g.isPrivate ? `<span role="img" aria-label="Private">${icon('lock')}</span>` : ''}</span>` : ''}
      <span class="row-title">${esc(g.title)}</span>${bonusTag(g)}
      ${value ? `<span class="card-metric">${value}</span>` : ''}
      ${done ? '' : meter(g)}
    </a>${P27.hasCheckins(g) && !done ? checkButton(g) : ''}</li>`;
  }).join('')}</ul>`;
}

function goalFilters(all, archived) {
  const categories = [...new Set(all.map((g) => g.category).filter(Boolean))].sort();
  if (ui.category !== 'all' && !categories.includes(ui.category)) ui.category = 'all';
  const options = (name, label, list) => selectField(label, name, ui[name], list, { 'data-change': name, id: `${name}-filter` });
  const layout = state.settings.goalsView;
  return `<div class="search"><label class="sr-only" for="search">Search goals</label>
      <input id="search" type="search" placeholder="Search goals" value="${esc(ui.search)}" autocomplete="off">
      ${btn('clearSearch', icon('x'), { cls: 'icon-btn', aria: 'Clear search' })}</div>
    <div class="filters">
      ${options('status', 'Status', [['all', 'Any'], ['not_started', 'Not started'], ['in_progress', 'In progress']])}
      ${options('difficulty', 'Difficulty', [['all', 'Any'], ...P27.DIFFICULTIES.map((d) => [d, cap(d)]), ['bonus', 'Bonus']])}
      ${options('category', 'Category', [['all', 'Any'], ...categories.map((c) => [c, c])])}
    </div>
    <div class="buttons" role="group" aria-label="View">
      ${btn('goalsView', `${icon('list')} List`, { arg: 'list', cls: 'toggle', extra: `aria-pressed="${layout === 'list'}"` })}
      ${btn('goalsView', `${icon('cards')} Cards`, { arg: 'cards', cls: 'toggle', extra: `aria-pressed="${layout === 'cards'}"` })}
    </div>
    <div class="buttons">${btn('reorder', 'Reorder', { disabled: all.length < 2 })}
      ${archived.length ? btn('toggleArchived', `Archived (${archived.length}) ${icon(ui.showArchived ? 'up' : 'down')}`, { cls: 'ghost', extra: `aria-expanded="${ui.showArchived}"` }) : ''}</div>
    ${ui.showArchived && archived.length ? `<ul class="rows">${archived.map((g) => `<li class="row archived"><span class="row-main static"><span class="row-title">${esc(g.title)}</span></span>${btn('restore', 'Restore', { id: g.id, aria: `Restore: ${g.title}` })}${btn('deleteGoal', 'Delete', { id: g.id, cls: 'destructive', aria: `Delete: ${g.title}` })}</li>`).join('')}</ul>` : ''}`;
}

function renderGoals() {
  const all = activeGoals();
  const open = !!ui.more.goals;
  const chips = [['todo', 'To do'], ['done', 'Done'], ['all', 'All']]
    .map(([value, label]) => btn('show', label, { arg: value, cls: 'chip', extra: `aria-pressed="${ui.show === value}"` })).join('');
  const bar_ = ui.reorder ? `<div class="chips">${btn('reorder', 'Done', { cls: 'primary' })}</div>`
    : `<div class="chips" role="group" aria-label="Show">${chips}${btn('goalsMore', `More ${icon(open ? 'up' : 'down')}`, { cls: 'ghost more-toggle', extra: `id="more-goals" aria-expanded="${open}" aria-controls="goals-more"` })}</div>`;
  return `${pageHead('Goals', { action: viewOnlyEmpty() ? '' : `<a class="btn primary" href="#/goal/new">${icon('plus')} Add goal</a>` })}
    ${bar_}
    <div id="goals-more" class="more-panel"${open ? '' : ' hidden'}>${open ? goalFilters(all, profile().goals.filter((g) => g.archived)) : ''}</div>
    <div id="goal-list">${goalList()}</div>`;
}

/* Activity */

const KINDS = { completions: 'completion', progress: 'progress', notes: 'note' };

function timeline() {
  const owner = profile();
  const all = owner.activity.filter((a) => ui.timeline === 'all' || a.kind === KINDS[ui.timeline])
    .sort((a, b) => b.day.localeCompare(a.day) || b.at.localeCompare(a.at));
  let day = '';
  const items = all.slice(0, ui.limit).map((a) => {
    const goal = a.goalId ? findGoal(a.goalId) : null;
    const heading = a.day !== day ? `<li class="day-head"><h2>${P27.formatDay((day = a.day), { weekday: 'short', month: 'short', day: 'numeric' })}</h2></li>` : '';
    const inner = `<span class="row-text"><span class="row-title">${goal ? esc(goal.title) : 'Reflection'}</span><span class="row-sub">${esc(activityText(a.text))}</span></span>`;
    return `${heading}<li class="row">${goal ? `<a class="row-main" href="#/goal/${esc(goal.id)}">${inner}</a>` : `<span class="row-main static">${inner}</span>${btn('deleteNote', icon('x'), { id: a.id, cls: 'icon-btn', aria: 'Delete note' })}`}</li>`;
  }).join('');
  const filtered = ui.timeline === 'all' ? '' : `<div class="list-meta"><span class="muted">Showing ${ui.timeline}</span>${btn('timeline', 'Clear', { arg: 'all', cls: 'ghost', aria: 'Show all activity' })}</div>`;
  return `${filtered}${all.length ? `<ul class="rows timeline">${items}</ul>` : empty('Nothing yet.')}
    ${all.length > ui.limit ? btn('more', 'Show more', { cls: 'secondary wide' }) : ''}`;
}

const chartCard = (title, body, cls = '') => `<section class="card ${cls}"><h2 class="label">${title}</h2>${body}</section>`;

function progressChart() {
  const byMonth = P27.monthly(profile(), points(), today()).slice(0, monthsSoFar());
  const overall = byMonth.map((m, i) => ({ x: i, y: m.completion, label: MONTHS[i] }));
  return chartCard('Progress', overall.length ? lineChart('Completion percentage by month', overall, { slots: 12, max: 100, xLabels: MONTHS.map((m, i) => [i, m]), format: P27.pctText }) : '<p class="muted">Starts Jan 1.</p>', 'progress-card');
}

function dueDates() {
  const day = today();
  return activeGoals().filter((g) => g.deadline && g.status !== 'completed').sort((a, b) => a.deadline.localeCompare(b.deadline))
    .map((g) => ({ goal: g, late: g.deadline < day }));
}

function activityMore(due) {
  const goals = activeGoals();
  const done = goals.filter((g) => g.status === 'completed').sort((a, b) => b.completedAt.localeCompare(a.completedAt));
  const months = monthsSoFar();
  const byMonth = P27.monthly(profile(), points(), today()).slice(0, months);
  // Net change: progress can go down, so a month can be negative.
  const net = byMonth.map((m, i) => Math.round((m.earned - (i ? byMonth[i - 1].earned : 0)) * 100) / 100);
  const widest = Math.max(...net.map(Math.abs), 1);
  const signedPts = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${P27.pts(Math.abs(v))}`;
  const perMonth = MONTHS.map((_, i) => done.filter((g) => g.completedAt.startsWith(monthKey(i))));
  const slice = perMonth.slice(0, months);
  const inYear = slice.some((m) => m.length);
  const habits = goals.filter(P27.hasCheckins).map((g) => ({ name: g.title, pct: P27.habitStats(g, today()).consistency })).filter((h) => h.pct !== null);
  const categories = [...new Set(goals.map((g) => g.category || 'Uncategorized'))].sort();
  const chips = [['all', 'All'], ['completions', 'Completions'], ['progress', 'Progress'], ['notes', 'Notes']]
    .map(([v, t]) => btn('timeline', t, { arg: v, cls: 'chip', extra: `aria-pressed="${ui.timeline === v}"` })).join('');
  const charts = [
    done.length ? chartCard('Goals completed per month', `${inYear ? monthChart('Goals completed by month', slice.map((m) => m.length)) : ''}
      <ul class="history">${done.map((g) => `<li><a href="#/goal/${esc(g.id)}">${esc(g.title)}</a><span class="muted">${P27.formatDay(g.completedAt)}</span></li>`).join('')}</ul>`) : '',
    net.some(Boolean) ? chartCard('Points per month (net change)', `<ul class="hbars net">${net.map((v, i) => `<li><span class="hbar-name">${MONTHS[i]}</span><span class="hbar-value">${signedPts(v)}</span>${v ? `<span class="bar${v < 0 ? ' down' : ''}" aria-hidden="true"><span style="width:${(Math.abs(v) / widest) * 100}%"></span></span>` : ''}</li>`).join('')}</ul>`) : '',
    habits.length ? chartCard('Habit consistency', hbars(habits.map((h) => ({ ...h, value: P27.pctText(h.pct) })))) : '',
    goals.length ? chartCard('By category', hbars(categories.map((c) => { const inCategory = goals.filter((g) => (g.category || 'Uncategorized') === c); const n = inCategory.filter((g) => g.status === 'completed').length; return { name: c, pct: (n / inCategory.length) * 100, value: `${n}/${inCategory.length}` }; }))) : '',
  ].join('');
  return `<form data-form="note" novalidate>${field('Add a note', 'note', '', { type: 'textarea', maxlength: 4000 })}<button class="btn secondary">Add note</button></form>
    ${group('Show', `<div class="chips" role="group" aria-label="Filter">${chips}</div>`)}
    ${group('Due dates', due.length ? `<ul class="rows">${due.map(({ goal, late }) => `<li class="row"><a class="row-main" href="#/goal/${esc(goal.id)}"><span class="row-text"><span class="row-title">${esc(goal.title)}</span><span class="row-sub">${late ? '<span class="overdue">Late</span> · ' : ''}${P27.formatDay(goal.deadline)}</span></span></a></li>`).join('')}</ul>` : '')}
    ${group('Monthly review', review())}
    ${charts ? `<div class="insights">${charts}</div>` : ''}`;
}

const REVIEW_FIELDS = [['well', 'What went well'], ['accomplished', 'What I accomplished'], ['struggled', 'What I struggled with'], ['priorities', 'Priorities for next month']];

function review() {
  ui.reviewMonth ||= monthKey(Math.max(monthsSoFar(), 1) - 1);
  const saved = profile().reviews;
  const current = saved[ui.reviewMonth] || {};
  const monthName = (m) => P27.formatDay(`${m}-01`, { month: 'long', year: 'numeric' });
  const months = Object.keys(saved).sort().reverse();
  return `<form data-form="review" data-slot="${ui.reviewMonth}" novalidate>
      ${selectField('Month', 'month', ui.reviewMonth, MONTHS.map((_, i) => [monthKey(i), monthName(monthKey(i))]), { 'data-change': 'reviewMonth' })}
      ${REVIEW_FIELDS.map(([key, label]) => field(label, key, current[key] || '', { type: 'textarea', maxlength: 5000 })).join('')}
      <button class="btn secondary">Save review</button></form>
    ${months.length ? `<h4 class="label">Saved reviews</h4><ul class="rows">${months.map((m) => `<li class="row">${btn('openReview', `${monthName(m)} ${icon('right')}`, { arg: m, cls: 'ghost wide' })}</li>`).join('')}</ul>` : ''}`;
}

function renderActivity() {
  const due = dueDates();
  const late = due.filter((d) => d.late).length;
  return `${pageHead('Activity')}${photosCard()}${timeline()}${progressChart()}${more('activity', activityMore(due), late ? `More · ${late} late` : 'More')}`;
}

/* Settings */

/* ---------- Sync screens ---------- */

const nameOf = (id) => (id === Sync.person() ? profile().name : Sync.meta().remote?.people?.[id]?.name || state.profiles.find((p) => p.id === id).name);
const valuesText = (v) => P27.DIFFICULTIES.map((d) => `${cap(d)} ${P27.num(v[d])}`).join(' · ');

const takeOverButton = () => btn('takeOver', ui.authBusy ? 'Working…' : 'Track here', { cls: 'primary', disabled: ui.authBusy });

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
  if (q && q.from_person !== Sync.person()) return card(`${esc(nameOf(q.from_person))} proposes new point values.`, btn('reviewPoints', 'Review'));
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
    return `<p>Sign in to sync and see everyone.</p>${signInForm()}
      <p class="hint">No sign-up here. Forgot it? Ask the owner.</p>`;
  }
  const m = Sync.meta();
  const out = btn('signOut', 'Sign out', { cls: 'ghost' });
  const problem = ui.authError && !m.expired ? `<p class="error-text" role="alert">${icon('alert')} ${esc(ui.authError)}</p>` : '';
  const head = `<p><strong>${esc(profile().name)}</strong> · <span data-sync>${esc(Sync.status())}</span></p>`;
  if (m.expired) return `${head}<p>Your sign-in expired. Sign in again; nothing on this device is lost.</p>${signInForm()}${out}`;
  if (m.mode === 'choosing') {
    return `${head}<p class="hint"><strong>Track here</strong>: gets your synced goals and stops the other phone uploading. Progress on this phone is kept; a backup is saved first. <strong>View only</strong>: changes nothing.</p>
      ${problem}<div class="buttons">${takeOverButton()}${btn('viewOnly', 'View only', { disabled: ui.authBusy })}${out}</div>`;
  }
  if (m.mode === 'viewing') {
    return `${head}<p>${m.lost ? 'Another device took over tracking. This one has stopped uploading, and everything on it is kept.' : 'View only. This phone uploads nothing.'}</p>
      ${problem}<div class="buttons">${takeOverButton()}${out}</div>`;
  }
  const kept = (m.keptPrivate || []).map((id) => findGoal(id)).filter((g) => g?.isPrivate);
  const keptNote = kept.length ? `<p role="status">Kept private because this device and your synced copy disagreed: ${kept.map((g) => esc(g.title)).join(', ')}. To share one, edit it and untick “Hide this goal's name from others”.</p>` : '';
  return `${head}${keptNote}<p class="hint">Everyone else sees your scores, and the names and photos of goals you haven't hidden. Your notes and numbers stay on this phone.</p>
    ${m.problem ? `<p class="error-text" role="alert">${icon('alert')} Sync problem: ${esc(m.problem)}. Your changes are saved here and will be sent later.</p>` : ''}
    <div class="buttons">${m.problem ? btn('syncNow', 'Sync now') : ''}${out}</div>`;
}

/* Change password and Sync now, kept out of the way while signed in. */
function accountTools() {
  const m = Sync.meta();
  if (!Sync.person() || m.expired || m.mode === 'choosing') return '';
  const password = `<details class="password"${ui.passwordOpen ? ' open' : ''}><summary class="btn secondary">Change password</summary>
    <form data-form="password" class="auth" novalidate>
      ${field('Current password', 'current', '', { type: 'password', autocomplete: 'current-password' })}
      ${field('New password (at least 8 characters)', 'next', '', { type: 'password', autocomplete: 'new-password' })}
      ${field('New password again', 'again', '', { type: 'password', autocomplete: 'new-password' })}
      ${ui.passwordNote ? `<p class="hint" role="status">${esc(ui.passwordNote)}</p>` : ''}
      <button class="btn secondary">Save new password</button></form></details>`;
  const sync = m.mode === 'tracking' && !m.problem ? `<div class="buttons">${btn('syncNow', 'Sync now')}</div>` : '';
  return password + sync;
}

function pointsGroup() {
  const p = points();
  const inputs = `<div class="trio">${P27.DIFFICULTIES.map((d) => numberField(cap(d), d, p[d], { inputmode: 'numeric' })).join('')}</div>`;
  const compare = `<a class="btn secondary" href="#/compete">${icon('trophy')} Open leaderboard</a>`;
  const bonusHint = '<p class="hint">Bonus goals are worth the Easy value.</p>';
  if (!Sync.person()) {
    return `<form data-form="points" novalidate>${inputs}
      <label class="checkbox"><input type="checkbox" name="agree"> We all agree to these values</label>
      <div class="buttons"><button class="btn secondary">Save points</button>${btn('resetPoints', `Reset to ${defaultPointsText}`, { cls: 'ghost' })}</div></form>${bonusHint}${compare}`;
  }
  const q = Sync.meta().remote?.proposal;
  const mine = q?.from_person === Sync.person();
  const waiting = !q ? ''
    : `<div id="proposal" tabindex="-1">${mine ? `<p>You proposed ${valuesText(q)}. Waiting for one person to accept.</p><div class="buttons">${btn('declinePoints', 'Withdraw', { id: q.id })}</div>`
      : `<p><strong>${esc(nameOf(q.from_person))}</strong> proposes ${valuesText(q)}.</p><div class="buttons">${btn('acceptPoints', 'Accept', { id: q.id, cls: 'primary' })}${btn('declinePoints', 'Decline', { id: q.id })}</div><p class="hint">One answer settles it for everyone.</p>`}</div>`;
  return `<p class="muted">Shared by all four: ${valuesText(p)}</p>${waiting}
    ${q && !mine ? '' : `<form data-form="propose" novalidate>${inputs}<button class="btn secondary">Propose new values</button></form>
    <p class="hint">Nothing changes until one other person accepts.</p>`}${bonusHint}${compare}`;
}

function advanced() {
  const who = Sync.person();
  const singles = (who ? [profile()] : state.profiles).map((x) => btn('exportOne', `Save only ${esc(x.name)}'s backup`, { arg: x.id })).join('');
  return `${group('Points', pointsGroup())}
    ${who ? '' : group('Switch profile', `<div class="duo">${state.profiles.map((x) => btn('profile', esc(x.name), { arg: x.id, cls: 'toggle', extra: `aria-pressed="${x.id === state.activeProfileId}"` })).join('')}</div>`)}
    ${group('Account', accountTools())}
    ${group('One person', `<div class="buttons">${singles}</div><p class="hint">Use this file to share with one person.</p>
      ${Store.latestBackup('takeover') ? `<div class="buttons">${btn('exportTakeover', 'Save the copy from before syncing', { cls: 'ghost' })}</div>` : ''}`)}
    ${group('Install on iPhone', `<ol><li>Open this app's https web address in Safari.</li><li>Tap the Share button.</li><li>Tap "Add to Home Screen", then "Add".</li><li>Open it from the home screen and enter your data there.</li></ol>`)}
    <p class="hint">PROJECT 2027 · version 1.7 · data format ${P27.SCHEMA_VERSION}</p>
    <div class="card danger"><p>Erases everything on this phone.${who ? ' The online copy stays.' : ''}</p>${btn('reset', 'Reset all data', { cls: 'destructive' })}</div>`;
}

function renderSettings() {
  const { lastExport } = state.settings;
  const who = Sync.person();
  const card = (title, body) => section(title, `<div class="card">${body}</div>`);
  const several = state.profiles.filter((p) => p.goals.length).length > 1;
  return `${pageHead('Settings')}
    ${Sync.on || Sync.error ? card('Account', accountBody()) : ''}
    ${card('Backup', `<p class="muted">${lastExport ? `Last backup: ${short(lastExport)}` : 'No backup yet.'}</p>
      <div class="buttons">${btn('export', 'Save backup')}${btn('import', 'Restore backup', { extra: 'id="import-btn"' })}</div>
      <p class="hint">Backups include private notes, health and money. Keep them safe. Photos are not included.${several ? ' Includes everyone on this phone.' : ''}${who ? ' Restore replaces your goals only.' : ''}</p>
      <input type="file" id="import-file" accept=".json,application/json" data-change="importFile" hidden>
      ${ui.importError ? `<p class="error-text" role="alert">${icon('alert')} ${esc(ui.importError)}</p>` : ''}`)}
    ${card('Your name', `<form data-form="rename" novalidate class="inline-form">${field('Your name', 'name', profile().name, { maxlength: 30 })}<button class="btn secondary">Save</button></form>
      ${who ? '' : '<p class="hint">Anyone using this phone can see all four profiles.</p>'}`)}
    ${more('advanced', advanced(), 'Advanced')}`;
}

/* ---------- Photos ---------- */

/* A person's goals by id: {title, isPrivate, completedAt}. The other person's come from the synced copy. */
function goalsOf(id) {
  const remote = Sync.person() ? Sync.meta().remote?.goals || [] : [];
  const map = new Map(remote.filter((g) => g.person === id).map((g) => [g.id, { title: g.title || '', isPrivate: !!g.private, archived: !!g.archived, completedAt: g.completedOn }]));
  if (!Sync.person() || id === Sync.person()) {
    state.profiles.find((p) => p.id === id).goals.forEach((g) => map.set(g.id, { title: g.title, isPrivate: g.isPrivate, archived: g.archived, completedAt: g.completedAt }));
  }
  return map;
}
const personName = (id) => (Sync.person() ? nameOf(id) : state.profiles.find((p) => p.id === id).name);
const canAddPhotos = () => !Sync.person() || Sync.meta().mode === 'tracking';
const monthTitle = (key) => (key === '2027' ? '2027' : key === 'before' ? 'Before 2027' : P27.formatDay(`${key}-01`, { month: 'long', year: 'numeric' }));
const photoTitle = (p) => goalsOf(p.owner).get(p.goalId)?.title || 'Goal photo';
const thumb = (p) => btn('photo', `<img data-photo="${esc(p.id)}" alt="">`, { arg: p.id, cls: 'thumb', aria: `Photo: ${photoTitle(p)}, ${short(p.day)}` });

/* On a goal: add a photo, and the ones it already has. */
function photoStrip(goal) {
  const own = Photos.of(state.activeProfileId).filter((p) => p.goalId === goal.id);
  const can = canAddPhotos() && !goal.archived;
  if (!can && !own.length) return '';
  const who = goal.isPrivate ? 'Private goal: photos stay on this phone.' : Sync.person() ? 'Everyone can see these.' : '';
  return `<div class="photos">${can ? `${btn('addPhoto', ui.addingPhoto ? 'Adding…' : `${icon('camera')} Add photo`, { id: goal.id, cls: 'secondary wide', disabled: ui.addingPhoto })}` : ''}
    ${own.length ? `<div class="thumbs strip">${own.map(thumb).join('')}</div>` : ''}
    ${who ? `<p class="hint">${who}</p>` : ''}</div>`;
}

/* The way in from Activity and the Leaderboard: the newest photos of everyone. */
function photosCard() {
  const recent = state.profiles.flatMap((p) => Photos.of(p.id)).sort((a, b) => b.day.localeCompare(a.day) || b.at - a.at).slice(0, 4);
  return `<a class="card photos-card" href="#/photos"><span class="link-row"><span>Photos</span><small class="muted">${recent.length ? 'Everyone' : 'None yet'}</small>${icon('right')}</span>
    ${recent.length ? `<span class="thumbs">${recent.map((p) => `<span class="thumb"><img data-photo="${esc(p.id)}" alt=""></span>`).join('')}</span>` : ''}</a>`;
}

/* For the first week of a month (all of January 2028 for the year): last month's collage. */
function collageReady() {
  const day = today();
  const year = day > P27.YEAR_END;
  if (day < `${monthKey(1)}-01` || day > '2028-01-31' || (!year && Number(day.slice(8)) > 7)) return '';
  const key = year ? '2027' : monthKey(Number(day.slice(5, 7)) - 2);
  const mine = Photos.inCollage(state.activeProfileId, key).length;
  const others = state.profiles.filter((p) => p.id !== state.activeProfileId && Photos.inCollage(p.id, key).length);
  if (!mine && !others.length) return '';
  const name = year ? '2027' : P27.formatDay(`${key}-01`, { month: 'long' });
  return `<a class="card link-row ready" href="#/photos" data-act="openCollage" data-arg="${key}">${icon('camera')}<span>${mine ? `Your ${name} collage is ready` : others.length === 1 ? `${esc(personName(others[0].id))}'s ${name} collage is ready` : `${name} collages are ready`}</span>${icon('right')}</a>`;
}

let shownCollage = null; // {name, blob}: what "Save or share" sends
let openPhoto = null; // the same for a single photo

function collageOf(owner, key) {
  const year = key === '2027';
  const goals = [...goalsOf(owner).values()].filter((g) => !g.isPrivate && !g.archived && g.title && g.completedAt?.startsWith(key)).sort((a, b) => a.completedAt.localeCompare(b.completedAt));
  const count = Photos.inCollage(owner, key).length;
  const facts = [plural(count, 'photo')];
  if (goals.length) facts.push(`${plural(goals.length, 'goal')} done`);
  if (year) {
    const side = everyone().find((s) => s.id === owner);
    facts.push(`${shortPts(side.earned)} points`);
  }
  return { owner, month: key, title: monthTitle(key), name: personName(owner), line: facts.join(' · '), done: goals.map((g) => g.title) };
}

/* Which months can be opened, and the one on show. */
function photoPages(owner) {
  const all = Photos.of(owner);
  const pages = [];
  if (today() < P27.YEAR_START || all.some((p) => p.day < P27.YEAR_START)) pages.push('before');
  for (let i = 0; i < monthsSoFar(); i++) pages.push(monthKey(i));
  const latest = pages[pages.length - 1];
  if (monthsSoFar()) pages.push('2027');
  const key = pages.includes(ui.photosPage) ? ui.photosPage : today() > P27.YEAR_END ? '2027' : latest;
  return { pages, key, photos: all.filter((p) => (key === 'before' ? p.day < P27.YEAR_START : p.day.startsWith(key))) };
}

/* A finished month (or year) shows its collage; an unfinished one offers a look at it so far. */
function collageShown(key) {
  if (key === 'before') return false;
  const finished = key === '2027' ? today() > P27.YEAR_END : today().slice(0, 7) > key;
  return finished || key === '2027' || ui.collageOpen;
}

function renderPhotos() {
  const me = state.activeProfileId;
  const owner = ui.photosOf || me;
  const people = state.profiles.map((p) => btn('photosOf', esc(personName(p.id)), { arg: p.id, cls: 'segment', extra: `aria-pressed="${p.id === owner}"` })).join('');
  const { pages, key, photos } = photoPages(owner);
  const at = pages.indexOf(key);
  const step = (to, name, label) => btn('photosPage', icon(name), { arg: pages[to] || '', cls: 'icon-btn', aria: label, disabled: !pages[to] });
  const usable = key === 'before' ? 0 : Photos.inCollage(owner, key).length;
  const open = usable && collageShown(key);
  const finished = key !== 'before' && (key === '2027' ? today() > P27.YEAR_END : today().slice(0, 7) > key);
  const note = Photos.problem() === 'setup' ? 'Photo sharing is not set up yet. Photos stay on this phone until then.'
    : Photos.problem() ? `Some photos could not be shared: ${esc(Photos.problem())}`
      : owner === me && Photos.waiting() ? `${plural(Photos.waiting(), 'photo')} waiting to share.` : '';
  const left = owner === me ? photos.filter((p) => !Photos.shared(p)).length : 0;
  return `${pageHead('Photos', { back: `<a class="btn ghost back" href="#/activity" aria-label="Back to Activity">${icon('left')}</a>` })}
    <div class="segmented people" role="group" aria-label="Whose photos">${people}</div>
    <div class="pager">${step(at - 1, 'left', 'Earlier')}<h2>${monthTitle(key)}</h2>${step(at + 1, 'right', 'Later')}</div>
    ${note && Sync.person() ? `<p class="hint" role="status">${note}</p>` : ''}
    ${usable && !finished && key !== '2027' ? btn('collageOpen', open ? 'Hide collage' : 'See collage so far', { cls: 'secondary wide' }) : ''}
    ${open ? `<div class="collage" id="collage" data-owner="${owner}" data-key="${key}"><p class="muted">Making the collage…</p></div>
      ${btn('saveCollage', 'Save or share', { cls: 'primary wide', extra: 'id="collage-save"', disabled: true })}` : ''}
    ${key === '2027' ? (open ? '' : empty('Photos you add in 2027 show up here.'))
    : photos.length ? `<div class="thumbs grid">${photos.map(thumb).join('')}</div>`
      : empty(owner === me ? 'No photos yet.' : `${esc(personName(owner))} has no photos here yet.`, owner === me ? '<p class="hint">Open a goal and tap Add photo.</p><a class="btn secondary" href="#/goals">Open goals</a>' : '')}
    ${left && key !== '2027' && key !== 'before' ? '<p class="hint">Photos of private goals stay on this phone and are left out of collages.</p>' : ''}`;
}

/* Draw the collage into the page once the screen is up. */
async function showCollage() {
  const box = $('#collage', view);
  shownCollage = null;
  if (!box) return;
  const { owner, key } = box.dataset;
  let made = null;
  try { made = await Photos.collage(collageOf(owner, key)); } catch (error) { console.warn('Collage:', error.message); }
  if (!box.isConnected) return;
  if (!made) { box.innerHTML = '<p class="muted">The collage could not be made. Try again.</p>'; return; }
  const name = personName(owner);
  box.innerHTML = `<img src="${made.url}" alt="${esc(`${name}'s ${monthTitle(key)} collage`)}">`;
  shownCollage = { blob: made.blob, name: `2027-collage-${name.replace(/[^A-Za-z0-9]+/g, '-') || owner}-${key}.jpg` };
  $('#collage-save').disabled = false;
}

/* One photo, in the sheet. */
function photoView() {
  const p = Photos.get(ui.photo);
  if (!p || p.gone) { ui.photo = null; return ''; }
  if (openPhoto?.id !== p.id) {
    openPhoto = null;
    Photos.file(p.id).then((blob) => { if (blob && ui.photo === p.id) openPhoto = { id: p.id, blob }; }).catch(() => {});
  }
  const mine = p.owner === state.activeProfileId && canAddPhotos();
  const seen = Photos.shared(p);
  return `<header class="sheet-head"><div class="sheet-tools">${btn('close', icon('x'), { cls: 'icon-btn', aria: 'Close' })}</div>
      <h2 id="sheet-title" tabindex="-1">${esc(photoTitle(p))}</h2><p class="flag">${esc(personName(p.owner))} · ${P27.formatDay(p.day)}</p></header>
    <div class="sheet-body"><img class="photo-full" data-photo="${esc(p.id)}" width="${p.w}" height="${p.h}" alt="${esc(photoTitle(p))}">
      <div class="buttons">${btn('savePhoto', 'Save or share', { arg: p.id })}${mine && seen ? btn('leaveOut', p.out ? 'Put back in collages' : 'Leave out of collages', { arg: p.id }) : ''}</div>
      ${mine ? `${field('Date', 'photoDay', p.day, { type: 'date', max: entryDay(), 'data-change': 'photoDay', 'data-arg': p.id })}
      ${btn('deletePhoto', 'Delete photo', { arg: p.id, cls: 'destructive' })}` : ''}</div>`;
}

/* Competition: built only from everyone(): P27.summary plus the public goal list, or what the
   server let us read. Never from another person's raw goals. */

const percentSource = (source, date) => ({ complete: 'Marked complete', carried: `Carried over from your other device, ${date && short(date)}`, calculated: 'Calculated', manual: `Manual, set ${date && short(date)}`, agreed: `Agreed ${date && short(date)}` })[source];

function reviewForm(s) {
  const agreed = s.reviewable.filter((g) => g.source === 'agreed');
  return `<form data-form="agree" data-profile="${s.id}" novalidate>
      <h3>${esc(s.name)}</h3>
      ${s.reviewable.length ? `${selectField('Goal', 'goal', s.reviewable[0].id, s.reviewable.map((g) => [g.id, `${g.title} (${P27.pctText(g.pct)})`]))}
      ${numberField('Agreed percentage (below 100)', 'pct', '')}
      <button class="btn secondary">Save agreed percentage</button>` : '<p class="muted">No goals available to review.</p>'}
      ${agreed.length ? `<ul class="public">${agreed.map((g) => `<li>${esc(g.title)} <span class="muted">${P27.num(g.pct)}% · Agreed ${short(g.date)}</span></li>`).join('')}</ul>` : ''}
    </form>`;
}

const updatedLine = (at) => (at ? `<p class="hint">Updated ${esc(new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))}</p>` : '');
const backTo = (href, label) => `<a class="btn ghost back" href="${href}" aria-label="Back to ${label}">${icon('left')}</a>`;

function headline(ranked) {
  if (ranked.length < 2) return Sync.person() ? 'Waiting for others to sync' : 'No goals to compare yet';
  if (!ranked[0].cents) return 'No points yet';
  const leaders = ranked.filter((s) => s.place === 1);
  if (leaders.length === 1) {
    const gap = shortPts((ranked[0].cents - ranked[1].cents) / 100);
    return ranked[0].id === state.activeProfileId ? `You lead by ${gap}` : `${esc(ranked[0].name)} leads by ${gap}`;
  }
  if (leaders.length === 2) return `${esc(leaders[0].name)} and ${esc(leaders[1].name)} are tied for the lead`;
  return leaders.length === P27.PEOPLE.length ? 'Everyone is tied' : `${leaders.length}-way tie for the lead`;
}

/* One row of the leaderboard. `scored` is false while nobody has any points, so no places show. */
function boardRow(s, ranked, scored) {
  const me = s.id === state.activeProfileId;
  const you = me ? '<span class="you">You</span>' : '';
  const stale = s.stalePoints ? `<span class="board-meta">Old point values until ${esc(s.name)} opens the app.</span>` : '';
  const cls = me ? ' class="me"' : '';
  if (s.place === undefined) {
    const note = s.waiting ? 'Not synced yet' : 'No goals yet';
    const setup = s.waiting || Sync.person() ? '' : btn('setup', 'Set up', { arg: s.id, aria: `Set up ${s.name}'s goals` });
    return `<li${cls}><div class="board-row"><span class="board-place"></span><span class="board-who"><span class="board-name">${esc(s.name)}${you}</span><span class="board-meta">${note}</span></span>${setup}</div></li>`;
  }
  const pct = P27.pctText(s.completion);
  const tied = ranked.filter((x) => x.place === s.place).length > 1;
  const label = [scored ? `${tied ? 'Tied ' : ''}${ordinal(s.place)}` : '', s.name, me ? 'you' : '', `${shortPts(s.earned)} points`,
    `${s.completed} of ${s.total} done`, `${pct.replace('<', 'under ').replace('%', ' percent')}`, s.bonus.completed ? `${s.bonus.completed} bonus` : ''].filter(Boolean).join(', ');
  return `<li${cls}><a class="board-row" href="${me ? '#/goals' : `#/compete/${s.id}`}" aria-label="${esc(label)}">
      <span class="board-place">${scored ? s.place : ''}</span>
      <span class="board-who"><span class="board-name">${esc(s.name)}${you}</span><span class="board-meta">${s.completed} of ${s.total} done · ${pct}${s.bonus.completed ? ` · ${s.bonus.completed} bonus` : ''}</span>${bar(s.completion, 'thick')}${stale}</span>
      <span class="board-points${scored && s.place === 1 ? ' leading' : ''}"><strong>${shortPts(s.earned)}</strong><small>pts</small></span></a></li>`;
}

/* Each person has the same line style on every phone: colour, dash and marker. */
const LINES = [
  { color: 'var(--accent)', dash: '', marker: (x, y) => `<circle cx="${x}" cy="${y}" r="3.5"/>` },
  { color: 'var(--text)', dash: '7 4', marker: (x, y) => `<rect x="${x - 3.5}" y="${y - 3.5}" width="7" height="7"/>` },
  { color: 'var(--medium)', dash: '2 3', marker: (x, y) => `<path d="M${x} ${y - 4}l4 7.5h-8z"/>` },
  { color: 'var(--text-muted)', dash: '9 3 2 3', marker: (x, y) => `<path d="M${x} ${y - 4.5}l4.5 4.5-4.5 4.5-4.5-4.5z"/>` },
];
const lineStyle = (id) => LINES[P27.PERSON_IDS.indexOf(id)];

function peopleChart(title, series) {
  const high = Math.max(...series.flatMap((s) => s.monthly.map((v) => v ?? 0)), 1);
  const x = (i) => 40 + i * 21;
  const y = (v) => 140 - (v / high) * 124;
  const grid = [0, high / 2, high].map((v) => `<line class="grid" x1="36" x2="276" y1="${y(v)}" y2="${y(v)}"/><text x="32" y="${y(v) + 4}" text-anchor="end">${esc(barLabel(Math.round(v)))}</text>`).join('');
  const lines = series.map((s) => {
    const style = lineStyle(s.id);
    const at = s.monthly.map((v, i) => (v === null ? null : [x(i), y(v)])).filter(Boolean);
    return `<g style="color:${style.color}"><polyline class="person-line" points="${at.join(' ')}" stroke-dasharray="${style.dash}" vector-effect="non-scaling-stroke"/>${at.map(([px, py]) => style.marker(px, py)).join('')}</g>`;
  }).join('');
  const show = (v) => (v === null ? '' : shortPts(v));
  const spoken = series.map((s) => `${s.name}: ${s.monthly.map((v, i) => (v === null ? '' : `${MONTHS[i]} ${show(v)}`)).filter(Boolean).join(', ')}`).join('. ');
  const legend = series.map((s) => {
    const style = lineStyle(s.id);
    return `<li><svg width="28" height="10" viewBox="0 0 28 10" aria-hidden="true" style="color:${style.color}"><line class="person-line" x1="0" x2="28" y1="5" y2="5" stroke-dasharray="${style.dash}"/>${style.marker(14, 5)}</svg><span>${esc(s.name)}</span></li>`;
  }).join('');
  return `<figure class="chart people-chart"><ul class="people-legend">${legend}</ul>
    <svg viewBox="0 0 280 170" role="img" aria-label="${esc(`${title}. ${spoken}`)}">${grid}${lines}${[0, 3, 6, 9].map((i) => `<text x="${x(i)}" y="162" text-anchor="middle">${MONTHS[i]}</text>`).join('')}</svg>
    <details class="data"><summary>View data</summary><table class="people-data"><thead><tr><th scope="col">Month</th>${series.map((s) => `<th scope="col">${esc(s.name)}</th>`).join('')}</tr></thead>
    <tbody>${MONTHS.map((m, i) => `<tr><th scope="row">${m}</th>${series.map((s) => `<td>${show(s.monthly[i])}</td>`).join('')}</tr>`).join('')}</tbody></table></details></figure>`;
}

/* One person's figures by difficulty, with bonus goals on their own line. */
function byDifficulty(s) {
  const row = (label, done, total, pct, earned) => `<tr><th scope="row">${label}</th><td>${done}/${total}</td><td>${pct}</td><td>${shortPts(earned)}</td></tr>`;
  return `<div class="by-person"><h3>${esc(s.name)}</h3><table class="compare-table"><thead><tr><td></td><th scope="col">Done</th><th scope="col">%</th><th scope="col">Points</th></tr></thead><tbody>
    ${P27.DIFFICULTIES.map((d) => row(difficultyTag(d), s.by[d].completed, s.by[d].total, P27.pctText(s.by[d].completion), s.by[d].earned)).join('')}
    ${s.bonus.total ? row('Bonus', s.bonus.completed, s.bonus.total, '', s.bonus.earned) : ''}</tbody></table><p class="muted">${s.inProgress} in progress</p></div>`;
}

function renderLeaderboard() {
  const year = P27.yearInfo(today());
  const synced = !!Sync.person();
  const all = everyone();
  const { ranked, unranked } = P27.standings(all);
  const scored = ranked.some((s) => s.cents > 0);
  const done = all.flatMap((s) => s.goals.filter((g) => g.status === 'completed' && g.completedOn).map((g) => ({ ...g, name: s.name })))
    .sort((a, b) => b.completedOn.localeCompare(a.completedOn)).slice(0, 8);
  const recent = done.length ? `<ul class="public">${done.map((g) => `<li>${g.title === null ? `<span class="muted">${icon('lock')} Private goal</span>` : esc(g.title)} <span class="muted">${esc(g.name)} · ${short(g.completedOn)}</span></li>`).join('')}</ul>` : '<p class="muted">Nothing yet.</p>';
  const details = `${ranked.length ? group('By difficulty', ranked.map(byDifficulty).join('')) : ''}
    ${monthsSoFar() && ranked.length ? chartCard('Points at month end', peopleChart('Points at each month end', ranked.slice().sort((a, b) => P27.PERSON_IDS.indexOf(a.id) - P27.PERSON_IDS.indexOf(b.id)))) : ''}
    <p class="hint">Year: ${Math.floor(year.elapsed)}% gone</p>
    ${updatedLine(all.map((s) => s.at).filter(Boolean).sort()[0])}
    ${synced ? '' : `<details class="card review-together"${ui.reviewOpen ? ' open' : ''}><summary>Review together</summary>
      <p class="hint">Optional. Do this together, on this device. It is not remote voting. An agreed percentage replaces the calculated one until the owner changes it. Private goals are not listed.</p>
      ${all.map(reviewForm).join('')}</details>`}`;
  return `${pageHead('Leaderboard', { back: backTo('#/overview', 'Overview') })}
    <section class="card leader"><p class="leader-name">${headline(ranked)}</p><p class="muted">${daysLine(year)}</p></section>
    <section class="card board-card"><ol class="board">${[...ranked, ...unranked].map((s) => boardRow(s, ranked, scored)).join('')}</ol></section>
    ${Sync.on && !synced ? '<p class="hint"><a href="#/settings">Sign in</a> to see everyone\'s phones.</p>' : ''}
    <section class="card"><h2 class="label">Recently done</h2>${recent}</section>
    ${photosCard()}
    ${more('compete', details)}`;
}

/* Another person's goals, read only: only what everyone() says anyone may see. */
function renderPerson(s) {
  const head = pageHead(esc(s.name), { back: backTo('#/compete', 'Leaderboard') });
  if (s.waiting) return `${head}${empty(`${esc(s.name)} hasn't synced yet.`, '<p class="hint">Their goals show up here once they open the app and sign in.</p>')}`;
  if (!s.total && !s.bonus.total) return `${head}${empty(`${esc(s.name)} has no goals yet.`)}`;
  const goalItem = (g) => {
    const finished = g.status === 'completed';
    const value = finished ? `${icon('check')} Done${g.completedOn ? ` ${short(g.completedOn)}` : ''}`
      : g.status === 'in_progress' || g.pct > 0 ? `In progress${g.pct > 0 ? ` · ${P27.pctText(g.pct)}` : ''}` : 'Not started';
    return `<li class="${finished ? 'done' : ''}"><span class="person-title">${esc(g.title)}</span>
      <span class="person-value">${value}${g.points > 0 ? `<small>${P27.pts(g.points)} pts</small>` : ''}</span>
      ${!finished && g.pct > 0 && g.pct < 100 ? bar(g.pct, 'thick') : ''}</li>`;
  };
  const groups = [...P27.DIFFICULTIES.map((d) => [d, cap(d), (g) => !g.bonus && g.difficulty === d]), ['bonus', 'Bonus', (g) => g.bonus]];
  // The server never sends another person's private goals, so how many there are comes from the totals.
  const cards = groups.map(([key, name, match]) => {
    const totals = key === 'bonus' ? s.bonus : s.by[key];
    if (!totals.total) return '';
    const open = !ui.closed[`person-${key}`];
    const shown = s.goals.filter((g) => match(g) && g.title !== null);
    const hidden = Math.max(0, totals.total - shown.length);
    return `<section class="card person-group"><h2>${btn('toggleGroup', `<span>${name} · ${totals.completed} of ${totals.total} done</span>${icon(open ? 'up' : 'down')}`, { arg: `person-${key}`, cls: 'group-head', extra: `aria-expanded="${open}"` })}</h2>
      ${open ? `${shown.length ? `<ul class="person-goals">${shown.map(goalItem).join('')}</ul>` : ''}${hidden ? `<p class="hint">${icon('lock')} ${plural(hidden, 'private goal')}</p>` : ''}` : ''}</section>`;
  }).join('');
  const photos = Photos.of(s.id).slice(0, 4);
  return `${head}<section class="card person-summary"><p><strong class="person-points">${shortPts(s.earned)}</strong> points</p>
      <p class="muted">${doneText(s)}</p>${bar(s.completion, 'thick')}<p class="muted">${P27.pctText(s.completion)} complete</p>${updatedLine(s.at)}</section>
    ${cards}
    ${photos.length ? `<section class="section"><h2 class="label">Photos</h2><div class="thumbs">${photos.map(thumb).join('')}</div>${btn('photosFor', 'All photos', { arg: s.id, cls: 'secondary wide' })}</section>` : ''}`;
}

function renderCompete() {
  const person = ui.person && ui.person !== state.activeProfileId ? everyone().find((s) => s.id === ui.person) : null;
  return person ? renderPerson(person) : renderLeaderboard();
}

/* ---------- Goal sheet: update control, detail, edit form and quick update ---------- */

/* The one line that says where a goal stands. Empty when there is nothing to report. */
function progressLine(goal) {
  const template = P27.templateOf(goal);
  if (goal.type === 'completion') return goal.status === 'completed' ? '' : goal.status === 'in_progress' ? 'In progress' : 'Not started';
  if (goal.type === 'milestone') return goal.milestones.length ? stepsText(goal) : '';
  if (goal.type === 'habit') {
    const s = P27.habitStats(goal, today());
    const done = daysDone(goal);
    if (s.yearly) return `${s.yearCount} of ${plural(s.yearNeed, 'time')} this year`;
    if (s.occasional) return `${plural(done, 'day')} done`;
    return s.weekly ? weekText(s) : done ? `${plural(done, 'day')} done` : '';
  }
  if (goal.type === 'numerical') {
    const entry = P27.currentEntry(goal);
    if (template === 'loan') return entry ? `${P27.money(entry.value)} left` : '';
    const value = (template === 'money' ? P27.earnings(goal) : entry?.value) ?? 0;
    const { target, target2, unit } = goal.config;
    if (P27.isDollars(goal)) return `${P27.money(value)}${target === null ? '' : ` of ${P27.money(target)}`}`;
    const word = template === 'books' ? 'books' : template === 'coaches' ? 'coaches' : template === 'golfers' ? 'golfers' : unit;
    if (template === 'books' && target !== null && value >= target && target2 !== null) return `${P27.num(value)} books · stretch ${P27.num(target2)}`;
    return `${P27.num(value)}${target === null ? '' : ` of ${P27.num(target)}`}${word ? ` ${word}` : ''}`;
  }
  if (template === 'golf') {
    const average = P27.scoringAverage(goal);
    const { target } = goal.config;
    const goalText = target === null ? '' : `goal under ${P27.num(target)}`;
    return average === null ? cap(goalText || '') : [`${P27.formatAverage(average, target)} average`, goalText].filter(Boolean).join(' · ');
  }
  if (template === 'body') {
    const targets = P27.bodyMetrics(goal).filter((m) => m.rule.target !== null).map((m) => withUnit(m.rule.target, m.unit)).join(', ');
    const line = [bodyNow(goal), targets && `goal ${targets}`].filter(Boolean).join(' · ');
    return line && cap(line);
  }
  const { direction, target, tolerance, min, max, unit } = goal.config;
  const entry = P27.latest(goal.measurements.filter((m) => m.metric === 'main'));
  let rule = '';
  if (direction === 'range') rule = min === null || max === null ? '' : `${P27.num(min)} to ${P27.num(max)}`;
  else if (target !== null) rule = `${direction === 'atmost' ? 'at most ' : ''}${P27.num(target)}${direction === 'exact' && tolerance ? ` ± ${P27.num(tolerance)}` : ''}`;
  if (!entry) return rule && `Goal ${withUnitText(rule, unit)}`;
  return [withUnit(entry.value, unit), rule && `goal ${rule}`].filter(Boolean).join(' · ');
}
const withUnitText = (text, unit) => `${text}${unit ? (unit === '%' ? '%' : ` ${unit}`) : ''}`;

/* Says so when a hand-set or synced percentage is hiding updates. */
function warning(goal) {
  if (goal.status === 'completed') return '';
  const { source, pct } = P27.completion(goal, today());
  const tracked = (goal.type === 'milestone' && goal.milestones.length > 1) || (goal.type === 'habit' && goal.checkins.length);
  const text = source === 'carried' ? `Using ${P27.num(pct)}% from your other device, so updates don't count.`
    : !tracked ? '' : source === 'manual' ? `You set ${P27.num(pct)}% by hand, so updates don't count.`
      : source === 'agreed' ? `Agreed: ${P27.num(pct)}%, so updates don't count.` : '';
  return text ? `<div class="override-note"><p>${text}</p>${btn('clearOverride', 'Count my updates', { id: goal.id })}</div>` : '';
}

/* Starting values that points depend on: the edit form's field name, and whether anything is logged yet. */
function missingStarts(goal) {
  const template = P27.templateOf(goal);
  if (goal.status === 'completed') return [];
  if (template === 'loan') return goal.config.baseline === null ? [{ field: 'loanStart', logged: goal.log.length }] : [];
  if (goal.type !== 'performance') return [];
  if (template === 'golf') return goal.config.baseline === null ? [{ field: 'golfBaseline', logged: goal.rounds.length }] : [];
  const logged = (metric) => goal.measurements.filter((m) => m.metric === metric).length;
  if (template === 'body') return ['weight', 'fat'].filter((k) => goal.config[k].baseline === null).map((k) => ({ field: `${k}Baseline`, metric: k, logged: logged(k) }));
  return goal.config.baseline === null ? [{ field: 'baseline', logged: logged('main') }] : [];
}

function missingTarget(goal) {
  if (goal.type !== 'performance' || goal.status === 'completed') return '';
  const template = P27.templateOf(goal);
  const c = goal.config;
  if (template === 'body') return ['weight', 'fat'].map((k) => (c[k].target === null ? `${k}Target` : '')).find(Boolean) || '';
  if (template === 'golf') return c.target === null ? 'golfTarget' : '';
  if (c.direction === 'range') return c.min === null || c.max === null ? 'min' : '';
  return c.target === null ? 'perfTarget' : '';
}

function startsOnTarget(goal) {
  if (goal.type !== 'performance' || goal.status === 'completed') return false;
  const template = P27.templateOf(goal);
  if (template === 'body') return P27.bodyMetrics(goal).every((m) => m.baselineInTarget);
  return goal.config.baseline !== null && P27.measure(goal.config.baseline, goal.config.baseline, goal.config, template === 'golf').baselineInTarget;
}

/* A form for the main screen: saves a new entry dated today. */
const mainForm = (form, goal, body, cls = '') => `<form data-form="${form}" data-id="${esc(goal.id)}" class="update-form ${cls}" novalidate>${body}</form>`;
const saveButton = (label = 'Save') => `<button class="btn primary">${label}</button>`;
const startField = (label, name) => `<div class="start-field">${numberField(label, name, '', { hint: 'Optional. Needed for points.' })}</div>`;
const bigButton = (act, label, goal, options = {}) => btn(act, label, { id: goal.id, cls: 'primary wide big', ...options });
const locked = (text) => `<p class="muted">${text}</p>`;

/* The one control that updates a goal. `asked` lists the starting values it asks for. */
function primaryControl(goal) {
  const template = P27.templateOf(goal);
  const day = today();
  const before = day < P27.YEAR_START;
  const entry = P27.currentEntry(goal);
  const closed = before ? locked('Opens Jan 1.') : day > P27.YEAR_END ? locked('2027 is over.') : '';
  const starts = missingStarts(goal).filter((s) => !s.logged);
  const asks = (name, label) => (starts.some((s) => s.field === name) ? startField(label, name === 'weightBaseline' || name === 'fatBaseline' ? name : 'start') : '');

  if (goal.type === 'completion') return ui.quick && goal.status !== 'completed' ? bigButton('complete', 'Mark complete', goal) : '';
  if (goal.type === 'habit') {
    const done = goal.checkins.includes(day);
    return closed || btn('checkin', done ? `Done ${icon('check')}` : 'Done today', { id: goal.id, cls: `big-check wide ${done ? 'primary' : 'secondary'}`, extra: `aria-pressed="${done}"` });
  }
  if (goal.type === 'milestone') {
    const practice = template === 'practice';
    const done = goal.checkins.includes(day);
    const toggle = !practice ? '' : closed || btn('checkin', done ? `Practiced today ${icon('check')}` : 'Practiced today', { id: goal.id, cls: `big-check wide ${done ? 'primary' : 'secondary'}`, extra: `aria-pressed="${done}"` });
    if (!goal.milestones.length) {
      if (viewing()) return toggle;
      if (!practice && ui.breakUp !== goal.id) return btn('breakUp', 'Break it into steps', { id: goal.id, cls: 'secondary wide big' });
      return `${toggle}<form data-form="step" data-id="${esc(goal.id)}" data-slot="first" class="update-form" novalidate>${field('First step', 'step', '', { maxlength: 200, autocomplete: 'off' })}${saveButton('Add')}</form>`;
    }
    const next = goal.milestones.filter((m) => !m.done).slice(0, practice ? 1 : 3);
    if (!next.length && goal.status !== 'completed' && !viewing()) {
      return `${toggle}<form data-form="step" data-id="${esc(goal.id)}" data-slot="next" class="update-form" novalidate>${field('Next step', 'step', '', { maxlength: 200, autocomplete: 'off' })}${saveButton('Add')}</form>`;
    }
    return toggle + next.map((m) => btn('toggleStep', `<span class="box" aria-hidden="true"></span><span>${practice ? 'Next step: ' : ''}${esc(m.title)}</span>`, { id: goal.id, arg: m.id, cls: 'secondary wide next-step', extra: 'aria-pressed="false"' })).join('');
  }
  if (template === 'money') {
    if (before) return closed;
    return goal.income.length
      ? mainForm('income', goal, `${numberField('Add money ($)', 'amount', '')}${saveButton()}`)
      : mainForm('earnings', goal, `${numberField('Earned so far ($)', 'total', '')}${saveButton()}`);
  }
  // A starting value is asked directly under the main field, so Save stays last.
  const withStart = (form, fields, start, label, cls = '') => mainForm(form, goal, `${fields}${start}${saveButton(label)}`, `${cls}${start ? ' asking' : ''}`);
  if (template === 'golf') {
    return before ? closed : withStart('round', numberField('Round score', 'score', ''), asks('golfBaseline', 'Your average before 2027?'), 'Save round');
  }
  if (goal.type === 'numerical') {
    if (template === 'loan') return withStart('value', numberField('Balance now ($)', 'value', ''), asks('loanStart', 'How much did you owe at the start? ($)'));
    if (template === 'books') return bigButton('step', '+1 book', goal, { arg: 1 });
    if (template === 'coaches') return bigButton('step', '+1 coach', goal, { arg: 1 });
    if (template === 'golfers') return `${mainForm('value', goal, `${numberField('Golfers now', 'value', '')}${saveButton()}`)}<p class="hint">Don't count coach students.</p>`;
    if (P27.isDollars(goal)) return mainForm('value', goal, `${numberField('Total now ($)', 'value', '')}${saveButton()}`);
    if (isBest(goal)) {
      return `${mainForm('value', goal, `${numberField(`Your best so far (${esc(goal.config.unit)})`, 'value', '')}${saveButton()}`)}<p class="hint">A lower number lowers your bar.</p>`;
    }
    if (countsByOne(goal)) return bigButton('step', '+1', goal, { arg: 1, aria: `Add 1: ${goal.title}` });
    return mainForm('value', goal, `${numberField('Total now', 'value', '')}${saveButton()}`);
  }
  if (template === 'body') {
    let start = `${asks('weightBaseline', 'Starting weight (lb)')}${asks('fatBaseline', 'Starting body fat (%)')}`;
    // Before the first entry the two current values stand alone; the starting ones are one tap away.
    if (start && !goal.measurements.length) {
      start = `<details class="starts" data-more="starts"${ui.more.starts ? ' open' : ''}><summary id="more-starts">Add starting numbers (optional)</summary><div>${start}</div></details>`;
    }
    return withStart('body', `${numberField('Weight (lb)', 'weight', '')}${numberField('Body fat (%)', 'fat', '')}`, start, 'Save', 'pair');
  }
  const unit = goal.config.unit;
  const label = !unit ? 'Latest number' : goal.config.direction === 'atmost' ? `${esc(cap(unit))} so far` : `Latest (${esc(unit)})`;
  return withStart('measure', numberField(label, 'value', ''), asks('baseline', `Where did you start?${unit ? ` (${esc(unit)})` : ''}`));
}

/* A dot per small win in each month of 2027 so far; more than five become one numbered dot. */
function winTrail(wins) {
  const months = monthsSoFar();
  if (!months || !wins.some((a) => a.day.startsWith('2027-'))) return '';
  const counts = MONTHS.slice(0, months).map((_, i) => wins.filter((a) => a.day.startsWith(monthKey(i))).length);
  const spoken = counts.map((n, i) => `${P27.formatDay(`${monthKey(i)}-01`, { month: 'long' })} ${n}`).join(', ');
  return `<div class="trail" role="img" aria-label="Small wins by month: ${spoken}">${counts.map((n, i) => `<div aria-hidden="true">${n > 5 ? `<b>${n}</b><i></i>` : '<i></i>'.repeat(n)}<span>${MONTHS[i]}</span></div>`).join('')}</div>`;
}

/* Count, month trail, the log field and the newest wins. */
function winsBlock(goal, primary, after = '', canLog = true) {
  const wins = winsOf(goal.id);
  const done = goal.status === 'completed';
  if (done && !wins.length) return '';
  let last = '';
  if (wins.length) {
    const { day } = wins[0];
    const ago = P27.dayNum(today()) - P27.dayNum(day);
    last = ago === 0 ? 'last today' : ago > 0 && ago < 7 ? `last on ${P27.formatDay(day, { weekday: 'long' })}` : `last on ${short(day)}`;
  }
  const shown = ui.allWins ? wins : wins.slice(0, 3);
  const item = (a) => `<li><span>${short(a.day)} · ${esc(a.text)}</span>${viewing() ? '' : btn('deleteWin', icon('x'), { id: goal.id, arg: a.id, cls: 'ghost icon-btn', aria: `Delete small win from ${short(a.day)}: ${a.text}` })}</li>`;
  return `<div class="wins">
    <p class="${wins.length ? 'progress-line' : 'muted'}">${wins.length ? `${plural(wins.length, 'small win')}${done ? ' along the way' : ''} <span class="muted">${last}</span>` : 'No small wins yet'}</p>
    ${ui.quick ? '' : winTrail(wins)}
    ${!canLog || done || viewing() ? '' : `<form data-form="win" data-id="${esc(goal.id)}" novalidate>${field('What did you do? (optional)', 'win', '', { maxlength: 120, autocomplete: 'off', enterkeyhint: 'done' })}<button class="btn ${primary ? 'primary' : 'secondary'} wide big">Log a small win</button></form>`}
    ${after}
    ${shown.length ? `<ul>${shown.map(item).join('')}</ul>` : ''}
    ${wins.length > 3 ? btn('allWins', ui.allWins ? 'Show fewer' : `Show all (${wins.length})`, { cls: 'ghost' }) : ''}</div>`;
}

/* A project with fewer than two steps has nothing to count. */
const uncounted = (goal) => goal.type === 'milestone' && goal.milestones.length < 2;

/* Your own judgment, for a goal with nothing to count. A project shows the choices; a one-time goal folds them. */
function levelBlock(goal) {
  if (goal.status === 'completed' || goal.archived || viewing() || (goal.type !== 'completion' && !uncounted(goal))) return '';
  const current = handSet(goal);
  const choices = [[null, 'Not set'], ...LEVELS.map(([v, name]) => [v, `${name} ${v}%`])];
  const buttons = `<div class="levels" role="group" aria-label="How far along">${choices.map(([v, text]) => btn('level', text, { id: goal.id, arg: v ?? '', cls: 'toggle', extra: `aria-pressed="${current === v}"` })).join('')}</div>`;
  const title = `How far along? <em>${current === null ? 'Not set' : levelName(current)}</em>`;
  if (goal.type === 'milestone') return `<div class="how-far"><h3 class="label">${title}</h3>${buttons}</div>`;
  return more('level', `${buttons}
    <p class="hint">Optional. Your own judgment. It moves your bar and your points.</p>`, title);
}

/* One muted line under the bar: how far the goal is and what that is worth now. Nothing where
   0% would mislead. A percentage already on screen is not repeated. */
function scoreLine(goal, picker) {
  if (goal.status === 'completed' || goal.archived) return '';
  const { pct, source } = P27.completion(goal, today());
  if (!(pct > 0)) {
    if (goal.type === 'habit' && today() < P27.YEAR_START) return '';
    const noTarget = goal.type === 'numerical' && P27.templateOf(goal) !== 'loan' && !(goal.config.target > 0);
    if (source === 'calculated' && (noTarget || missingStarts(goal).length || missingTarget(goal) || startsOnTarget(goal))) return '';
  }
  // A warning states the percentage, and so does the picker's heading when the value is not one of its choices.
  const set = handSet(goal);
  const said = warning(goal) || (picker && set !== null && !LEVELS.some(([v]) => v === set));
  const worth = `${shortPts(P27.goalPoints(goal, points(), today()))} of ${P27.num(points()[goal.difficulty])} points`;
  return `<p class="score">${said ? worth : `${P27.pctText(pct)} · ${worth}`}</p>`;
}

/* A weekly habit's bar is the share of the year's weeks already met, from habitShare itself. */
function weeksLine(goal) {
  if (goal.type !== 'habit' || goal.config.frequency !== 'weekly' || goal.status === 'completed' || P27.completion(goal, today()).source !== 'calculated') return '';
  const start = goal.startDate > P27.YEAR_START ? goal.startDate : P27.YEAR_START;
  const share = P27.habitShare(goal, today());
  if (start > P27.YEAR_END || (today() < P27.YEAR_START && !share)) return '';
  let weeks = 0;
  for (let monday = P27.weekStart(start); monday <= P27.YEAR_END; monday = P27.addDays(monday, 7)) weeks++;
  return `<p class="score">The bar counts finished weeks: ${Math.round((share * weeks) / 100)} of ${weeks}</p>`;
}

/* The one plain line under a "now and then" goal: how it fills. */
const nowAndThenLine = (goal) => (!P27.isNowAndThen(goal) || goal.status === 'completed' ? ''
  : `<p class="muted how-it-fills">Each day adds ${P27.NOW_AND_THEN.perDay}%. Done on ${P27.NOW_AND_THEN.fullDays} or more days, it is full on Dec 31.</p>`);

/* Progress line, bar, warnings, links and the control: shared by the goal screen and Quick update. */
function updateArea(goal) {
  const done = goal.status === 'completed';
  const wins = logsWins(goal);
  const open = wins && (goal.type === 'completion' || uncounted(goal)); // no steps that count
  const line = open ? '' : progressLine(goal);
  const { pct } = P27.progress(goal, today());
  const books = P27.templateOf(goal) === 'books' && !done ? spines(goal) : '';
  // A start is asked beside the control while nothing is logged; otherwise it is a link.
  const askable = !(P27.templateOf(goal) === 'golf' && today() < P27.YEAR_START);
  const later = missingStarts(goal).find((s) => s.logged || !askable);
  const target = missingTarget(goal);
  const editLink = (label, name) => btn('edit', label, { id: goal.id, arg: name, cls: 'ghost link' });
  const control = done ? '' : primaryControl(goal);
  const picker = levelBlock(goal);
  const beside = goal.type === 'milestone'; // a project's choices sit right by the log field
  const score = scoreLine(goal, !!picker);
  const action = control && `<div class="primary-control">${control}</div>`;
  return `${line ? `<p class="progress-line">${esc(line)}</p>` : ''}
    ${weekDots(goal)}
    ${open ? '' : `${books ? `${books}${handSet(goal) === null ? '' : bar(pct, 'thick')}` : meter(goal, 'thick')}${score}`}
    ${later ? editLink('Add your start for points', later.field) : ''}
    ${target ? editLink('Set a target', target) : ''}
    ${startsOnTarget(goal) ? `<p class="muted">Already on target. ${P27.finishable(goal, today()) ? 'Use Mark complete.' : 'Log one number, then Mark complete.'}</p>` : ''}
    ${warning(goal)}
    ${open ? `${winsBlock(goal, true, beside ? picker : '')}${beside ? '' : picker}${bar(pct, 'thick')}${score}${action}` : `${action}${wins ? winsBlock(goal, false) : ''}${picker}`}
    ${weeksLine(goal)}
    ${nowAndThenLine(goal)}
    ${P27.isNowAndThen(goal) && winsOf(goal.id).length ? winsBlock(goal, false, '', false) : ''}
    ${photoStrip(goal)}`;
}

function stepsBlock(goal) {
  const list = goal.milestones.map((m, i) => `<li class="milestone">
      ${btn('toggleStep', icon('check'), { id: goal.id, arg: m.id, cls: `check${m.done ? ' on' : ''}`, aria: `${m.done ? 'Mark not done' : 'Mark done'}: ${m.title}`, extra: `aria-pressed="${m.done}" data-slot="list"` })}
      <textarea id="step-${esc(m.id)}" rows="${Math.ceil(m.title.length / 30) || 1}" maxlength="200" aria-label="Step ${i + 1}" data-change="renameStep" data-id="${esc(goal.id)}" data-arg="${esc(m.id)}">${esc(m.title)}</textarea>
      <span class="step-tools">${btn('stepUp', icon('up'), { id: goal.id, arg: m.id, cls: 'icon-btn', aria: `Move step up: ${m.title}`, disabled: i === 0 })}${btn('stepDown', icon('down'), { id: goal.id, arg: m.id, cls: 'icon-btn', aria: `Move step down: ${m.title}`, disabled: i === goal.milestones.length - 1 })}${btn('deleteStep', icon('x'), { id: goal.id, arg: m.id, cls: 'icon-btn', aria: `Delete step: ${m.title}` })}</span></li>`).join('');
  return `${goal.milestones.length ? `<ul class="milestones">${list}</ul>` : ''}
    <form data-form="step" data-id="${esc(goal.id)}" data-slot="list" class="inline-form" novalidate>${field('New step', 'step', '', { maxlength: 200, autocomplete: 'off' })}<button class="btn secondary">Add step</button></form>`;
}

/* A form inside More: with an entry id it corrects that entry, otherwise it adds one. */
function moreForm(form, goal, body, { slot = 'more', entry = null, label = 'Save' } = {}) {
  return `<form data-form="${form}" data-id="${esc(goal.id)}" data-slot="${entry ? `edit-${esc(entry.id)}` : slot}"${entry ? ` data-entry="${esc(entry.id)}"` : ''} novalidate>${body}
    <div class="buttons"><button class="btn secondary">${entry ? 'Save changes' : label}</button>${entry ? btn('cancelEntry', 'Cancel', { cls: 'ghost' }) : ''}</div></form>`;
}
const dayField = (value, min = P27.YEAR_START) => field('Date', 'date', value, { type: 'date', min, max: [today(), P27.YEAR_END].sort()[0] });
const oldDayField = (value) => field('Date', 'date', value, { type: 'date', max: today() });

/* The correction form for one history entry. */
function entryForm(goal, list, e) {
  if (list === 'income') return moreForm('income', goal, `<div class="duo">${numberField('Amount', 'amount', e.amount)}${dayField(e.date)}</div>${field('Source', 'source', e.source, { maxlength: 120 })}`, { entry: e });
  if (list === 'rounds') return moreForm('round', goal, `<div class="duo">${numberField('Score', 'score', e.score, { inputmode: 'numeric' })}${dayField(e.date)}</div>${field('Tournament', 'tournament', e.tournament, { maxlength: 120 })}${field('Course', 'course', e.course, { maxlength: 120 })}`, { entry: e });
  if (list === 'measurements') {
    const metric = e.metric === 'main' ? '' : selectField('Measurement', 'metric', e.metric, [['weight', 'Weight (lb)'], ['fat', 'Body fat (%)']]);
    return moreForm('measure', goal, `${metric}<div class="duo">${numberField('Value', 'value', e.value)}${oldDayField(e.date)}</div>`, { entry: e });
  }
  const template = P27.templateOf(goal);
  if (template === 'golfers') return moreForm('value', goal, `<div class="duo">${field('Month', 'month', e.month || e.date.slice(0, 7), { type: 'month', max: today().slice(0, 7) })}${numberField('Total golfers', 'value', e.value)}</div>`, { entry: e });
  if (template === 'coaches') return moreForm('value', goal, `<div class="duo">${numberField('Coaches', 'value', e.value)}${numberField('Students', 'students', e.students)}</div>${oldDayField(e.date)}`, { entry: e });
  return moreForm('value', goal, `<div class="duo">${numberField(template === 'loan' ? 'Remaining balance' : P27.isDollars(goal) ? 'Amount' : 'Value', 'value', e.value)}${oldDayField(e.date)}</div>`, { entry: e });
}

/* Not started, In progress or Completed, for every type. */
function statusControl(goal) {
  if (goal.archived || viewing() || (goal.status === 'completed' && P27.fullAtYearEnd(goal, today()))) return '';
  const logged = P27.hasProgress({ ...goal, status: 'not_started' });
  const choices = [['not_started', 'Not started'], ['in_progress', 'In progress'], ['completed', 'Completed']]
    .filter(([v]) => v !== 'completed' || goal.status === v || P27.finishable(goal, today()));
  return `<div class="segmented" role="group" aria-label="Status">${choices
    .map(([v, t]) => btn('setStatus', t, { id: goal.id, arg: v, cls: 'segment', extra: `aria-pressed="${goal.status === v}"` })).join('')}</div>
    ${logged ? '<p class="hint">Changing status keeps what you logged.</p>' : ''}`;
}

/* Everything a goal type offers beyond its one main control. */
function typeExtras(goal) {
  const template = P27.templateOf(goal);
  const day = today();
  const before = day < P27.YEAR_START;
  const entry = P27.currentEntry(goal);
  const value = entry ? entry.value : 0;
  const done = goal.status === 'completed';
  // A finished goal keeps its control here, out of the way.
  const main = done ? primaryControl(goal) : '';
  const stepButton = (by, label, extra = '') => btn('step', label, { id: goal.id, arg: by, aria: by < 0 ? 'Subtract 1' : 'Add 1', disabled: by < 0 && value < 1, extra });
  const setTotal = () => moreForm('value', goal, numberField('Set total', 'value', ''), { slot: 'total' });
  let body = '';
  if (goal.type === 'habit' || template === 'practice') {
    body = habitExtras(goal);
  } else if (template === 'money') {
    const { netStart, netCurrent, manual } = goal.money;
    const netChange = netStart === null || netCurrent === null ? null : netCurrent - netStart;
    const clear = !goal.income.length && manual !== null && !before ? `<div class="buttons">${btn('clearTotal', 'Clear total', { id: goal.id })}</div>` : '';
    const income = before ? '' : moreForm('income', goal, `<div class="duo">${numberField('Amount', 'amount', '')}${dayField(entryDay())}</div>${field('Source', 'source', '', { maxlength: 120 })}`, { label: 'Add income' });
    body = `${clear}${income}<h4 class="label">Net worth</h4>
      <form data-form="networth" data-id="${esc(goal.id)}" novalidate><div class="duo">${field('Start', 'netStart', netStart ?? '', { inputmode: 'text', autocomplete: 'off' })}${field('Now', 'netCurrent', netCurrent ?? '', { inputmode: 'text', autocomplete: 'off' })}</div>
      ${netChange === null ? '' : `<p>Change: <strong>${netChange > 0 ? '+' : ''}${P27.money(netChange)}</strong></p>`}
      <button class="btn secondary">Save net worth</button></form>`;
  } else if (template === 'golf') {
    body = before ? '' : moreForm('round', goal, `<div class="duo">${numberField('Score', 'score', '', { inputmode: 'numeric' })}${dayField(entryDay())}</div>${field('Tournament', 'tournament', '', { maxlength: 120 })}${field('Course', 'course', '', { maxlength: 120 })}`, { label: 'Add round' });
  } else if (goal.type === 'performance') {
    const details = template !== 'body' ? '' : P27.bodyMetrics(goal).map((m) => `<div><h4 class="label">${m.label}</h4>
      <p class="muted">${[`Target ${esc(P27.targetText(m.rule, m.unit))}`, m.baseline === null ? '' : `Start ${P27.num(m.baseline)}`].filter(Boolean).join(' · ')}</p>${bar(m.pct, '', m.label)}${standing(m, m.current, m.rule)}</div>`).join('');
    const p = P27.progress(goal, day);
    const metric = template === 'body' ? selectField('Measurement', 'metric', 'weight', [['weight', 'Weight (lb)'], ['fat', 'Body fat (%)']]) : '';
    body = `${details}${template === 'body' ? '' : standing(p, p.value, goal.config)}
      ${moreForm('measure', goal, `${metric}<div class="duo">${numberField('Value', 'value', '')}${oldDayField(entryDay())}</div>`, { label: 'Add with date' })}`;
  } else if (template === 'loan') {
    const start = goal.config.baseline;
    body = `<form data-form="loanStart" data-id="${esc(goal.id)}" class="inline-form" novalidate>${numberField('Start balance', 'start', start)}<button class="btn secondary">Save</button></form>
      ${moreForm('value', goal, `<div class="duo">${numberField('Remaining balance', 'value', '')}${oldDayField(entryDay())}</div>`, { label: 'Add with date' })}
      ${start > 0 && entry ? `<p>Paid off: <strong>${P27.money(Math.max(0, start - entry.value))} of ${P27.money(start)}</strong></p>` : ''}`;
  } else if (template === 'books') {
    const { target, target2 } = goal.config;
    body = `<div class="inline-form">${field('Title', 'bookTitle', '', { maxlength: 200, autocomplete: 'off' })}${stepButton(1, '+1 book', 'data-title="1"')}</div>
      <div class="buttons">${stepButton(-1, '−1')}</div>${setTotal()}
      <div class="books-bar">${bar(Math.min(100, (value / (target2 || 10)) * 100), '', 'Books toward stretch target')}${target2 > target ? `<span class="tick" style="left:${(target / target2) * 100}%"></span>` : ''}</div>
      ${target2 !== null && value >= target2 ? '<p class="note-ok">Stretch target reached.</p>' : ''}`;
  } else if (template === 'coaches') {
    const students = entry?.students ?? null;
    const goalStudents = goal.config.target2;
    body = `<div class="buttons">${stepButton(-1, '−1')}</div>
      ${moreForm('value', goal, `<div class="duo">${numberField('Coaches', 'value', entry?.value)}${numberField('Students', 'students', students)}</div>`)}
      ${students === null ? '' : `<p class="muted">${P27.num(students)}${goalStudents === null ? '' : ` of ${P27.num(goalStudents)}`} students</p>${bar(goalStudents ? Math.min(100, (students / goalStudents) * 100) : 0, '', 'Students')}`}
      ${entry && entry.value > 0 ? `<p>Average students per coach: <strong>${P27.num((students || 0) / entry.value, 1)}</strong></p>` : ''}`;
  } else if (template === 'golfers') {
    body = `<div class="buttons">${stepButton(-1, '−1')}${stepButton(1, '+1')}</div>
      ${moreForm('value', goal, `<div class="duo">${field('Month', 'month', today().slice(0, 7), { type: 'month', max: today().slice(0, 7) })}${numberField('Total golfers', 'value', '')}</div>`, { label: 'Log month' })}`;
  } else if (goal.type === 'numerical' && !P27.isDollars(goal)) {
    const small = countsByOne(goal);
    body = small ? `<div class="buttons">${stepButton(-1, '−1')}</div>${setTotal()}` : `<div class="buttons">${stepButton(-1, '−1')}${stepButton(1, '+1')}</div>`;
  }
  return main + body;
}

function habitExtras(goal) {
  const day = today();
  const practice = goal.type !== 'habit';
  const s = P27.habitStats(goal, day);
  ui.calMonth ||= monthKey(Math.max(monthsSoFar(), 1) - 1);
  const first = `${ui.calMonth}-01`;
  const month = Number(ui.calMonth.slice(5));
  let cells = '<span></span>'.repeat(P27.weekday(first));
  for (let d = first; d.startsWith(ui.calMonth); d = P27.addDays(d, 1)) {
    const checked = goal.checkins.includes(d);
    const closed = d > day || d > P27.YEAR_END || d < P27.YEAR_START;
    cells += btn('calDay', `${Number(d.slice(8))}${checked ? icon('check') : ''}`, { id: goal.id, arg: d, cls: `cal-day${checked ? ' on' : ''}${d === day ? ' today' : ''}`, disabled: closed, aria: `${short(d)}, ${checked ? 'done' : 'not done'}`, extra: `aria-pressed="${checked}"` });
  }
  const unit = s.weekly ? 'week' : 'day';
  const stats = s.occasional ? `<p><strong>${s.dayCount}</strong><span>${s.dayCount === 1 ? 'day' : 'days'} done</span></p>` : s.yearly ? `<p><strong>${s.yearCount}</strong><span>of ${s.yearNeed} this year</span></p>`
    : `<p><strong>${s.current}</strong><span>${unit} streak</span></p><p><strong>${s.longest}</strong><span>longest</span></p>${s.consistency === null ? '' : `<p><strong>${P27.pctText(s.consistency)}</strong><span>consistency</span></p>`}`;
  return `${practice ? '<p class="hint">Practice adds no points.</p>' : ''}
    <div class="stats">${stats}</div>
    <p class="muted">${s.occasional ? 'Now and then' : s.yearly ? `${plural(s.yearNeed, 'time')} this year` : s.weekly ? `${goal.config.perWeek} per week` : 'Every day'}</p>
    ${goal.config.definition ? `<p><span class="label">What counts</span><br>${esc(goal.config.definition)}</p>` : btn('edit', 'Add what counts', { id: goal.id, arg: 'definition', cls: 'ghost' })}
    <div class="calendar"><div class="cal-head">${btn('calPrev', icon('left'), { cls: 'icon-btn', aria: 'Previous month', disabled: month === 1 })}<strong>${P27.formatDay(first, { month: 'long', year: 'numeric' })}</strong>${btn('calNext', icon('right'), { cls: 'icon-btn', aria: 'Next month', disabled: month === 12 })}</div>
      <div class="cal-grid">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((n) => `<span class="cal-name" aria-hidden="true">${n}</span>`).join('')}${cells}</div></div>`;
}

/* Neutral wording about where a measurement sits. */
function standing(result, current, rule) {
  if (current === null || current === undefined) return '';
  if (result.baselineInTarget && result.reached) return '<p class="muted">In target</p>';
  if (result.reached) return '<p class="muted">Within target</p>';
  if (rule.direction === 'range') return rule.min === null || rule.max === null ? '' : `<p class="muted">Outside target range (${P27.num(current < rule.min ? rule.min - current : current - rule.max)} from it)</p>`;
  return rule.target === null ? '' : `<p class="muted">${P27.num(Math.abs(current - rule.target))} from target</p>`;
}

function historyBlock(goal) {
  const template = P27.templateOf(goal);
  const item = (listName, e, text) => {
    const when = template === 'golfers' ? P27.formatDay(e.date, { month: 'short', year: 'numeric' }) : P27.formatDay(e.date);
    const editing = e.id === ui.entryId;
    return `<li class="${editing ? 'editing' : ''}"><span class="history-text"><span>${text}</span><span class="muted">${when}</span></span>
    ${btn('editEntry', icon('edit'), { id: goal.id, arg: e.id, cls: 'icon-btn', aria: `Edit entry from ${when}` })}${btn('deleteEntry', icon('x'), { id: goal.id, arg: `${listName}:${e.id}`, cls: 'icon-btn', aria: `Delete entry from ${when}` })}
    ${editing ? entryForm(goal, listName, goal[listName].find((x) => x.id === e.id)) : ''}</li>`;
  };
  const sorted = (list) => [...list].sort(P27.latestFirst);
  const chart = (title, list, options) => {
    if (list.length < 2) return '';
    const ordered = sorted(list).reverse();
    const series = ordered.map((e, i) => ({ x: i, y: e.value, label: template === 'golfers' ? P27.formatDay(e.date, { month: 'short' }) : short(e.date) }));
    return lineChart(title, series, { slots: series.length, xLabels: [[0, series[0].label], [series.length - 1, series[series.length - 1].label]], ...options });
  };
  const list = (items) => (items ? `<ul class="history">${items}</ul>` : '');
  if (goal.type === 'numerical' && template === 'money') return list(sorted(goal.income).map((e) => item('income', e, `<strong>${P27.money(e.amount)}</strong> ${esc(e.source)}`)).join(''));
  if (goal.type === 'numerical') {
    if (!goal.log.length) return '';
    const monthly = template === 'golfers';
    const log = monthly ? goal.log.map((e) => ({ ...e, date: `${e.month || e.date.slice(0, 7)}-01` })) : goal.log;
    const text = (e) => `<strong>${P27.isDollars(goal) ? P27.money(e.value) : P27.num(e.value)}</strong> ${template === 'loan' ? 'remaining ' : ''}${e.students !== undefined ? `coaches, ${P27.num(e.students)} students` : ''}${e.note ? esc(e.note) : ''}`;
    return chart(monthly ? 'Golfers by month' : template === 'loan' ? 'Remaining balance' : 'Progress', log, P27.isDollars(goal) ? { format: barLabel } : {}) + list(sorted(log).map((e) => item('log', e, text(e))).join(''));
  }
  if (goal.type === 'performance' && template === 'golf') {
    const scores = goal.rounds.map((r) => ({ ...r, value: r.score }));
    return chart('Round scores', scores, { target: goal.config.target, format: (v) => P27.num(v, 0) }) + list(sorted(goal.rounds).map((e) => item('rounds', e, `<strong>${e.score}</strong> ${esc([e.tournament, e.course].filter(Boolean).join(' · '))}`)).join(''));
  }
  if (goal.type === 'performance') {
    const metrics = template === 'body' ? [['weight', 'Weight', 'lb', goal.config.weight], ['fat', 'Body fat', '%', goal.config.fat]] : [['main', '', goal.config.unit, goal.config]];
    return metrics.map(([key, label, unit, rule]) => {
      const entries = goal.measurements.filter((m) => m.metric === key);
      if (!entries.length) return '';
      return `${label ? `<h4 class="label">${label}</h4>` : ''}${chart(label || 'History', entries, { target: rule.target ?? null })}${list(sorted(entries).map((e) => item('measurements', e, `<strong>${P27.num(e.value)}</strong> ${esc(unit)}`)).join(''))}`;
    }).join('');
  }
  const events = profile().activity.filter((a) => a.goalId === goal.id && a.kind !== 'note').sort((a, b) => b.day.localeCompare(a.day) || b.at.localeCompare(a.at)).slice(0, 20);
  return list(events.map((a) => `<li><span class="history-text">${esc(activityText(a.text))}<span class="muted">${P27.formatDay(a.day)}</span></span></li>`).join(''));
}

function detailsList(goal) {
  const template = P27.templateOf(goal);
  const c = goal.config;
  let target = '';
  if (template === 'loan') target = 'Paid off';
  else if (goal.type === 'numerical' && c.target !== null) target = P27.isDollars(goal) ? P27.money(c.target) : template === 'coaches' ? `${c.target} coaches${c.target2 === null ? '' : `, about ${c.target2} students`}` : `${P27.num(c.target)} ${c.unit}`;
  else if (goal.type === 'habit') target = c.frequency === 'occasional' ? 'Now and then' : c.frequency === 'yearly' ? `${plural(c.perYear, 'time')} this year` : c.frequency === 'daily' ? 'Every day' : `${c.perWeek} per week`;
  else if (goal.type === 'milestone') target = goal.milestones.length ? `All ${goal.milestones.length} steps` : '';
  else if (template === 'body') target = P27.bodyMetrics(goal).filter((m) => m.rule.target !== null).map((m) => P27.targetText(m.rule, m.unit)).join(' and ');
  else if (template === 'golf') target = c.target === null ? '' : `Average below ${c.target}`;
  else if (goal.type === 'performance') { const text = P27.targetText(c, c.unit); target = text === 'Not set' ? '' : text; }
  const facts = [['Target', target], ['Tracking', TRACKING[goal.type]], ['Start date', goal.startDate && P27.formatDay(goal.startDate)], ['Deadline', goal.deadline && P27.formatDay(goal.deadline)],
    ['Completed', goal.status === 'completed' && P27.formatDay(goal.completedAt)], ['Category', goal.category], ['Difficulty', P27.isBonus(goal) ? '' : cap(goal.difficulty)]].filter(([, v]) => v);
  return `<dl class="facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>${goal.description ? `<p class="description">${esc(goal.description)}</p>` : ''}`;
}

/* What the goal is worth right now and which percentage is in use. */
function pointsBlock(goal) {
  const c = P27.completion(goal, today());
  const manual = c.source === 'manual' || c.source === 'agreed' || c.source === 'carried';
  const byHand = P27.MANUAL_TYPES.includes(goal.type) && goal.status !== 'completed';
  return `<p class="status-line"><span>Completion <strong>${manual ? `${P27.num(c.pct)}%` : P27.pctText(c.pct)}</strong></span><span><strong>${P27.pts(P27.goalPoints(goal, points(), today()))}</strong> of ${P27.num(points()[goal.difficulty])} pts</span></p>
    <p class="hint source">${percentSource(c.source, c.date)}${goal.archived ? ' · Archived. No longer counts.' : ''}</p>
    ${c.note ? `<p class="hint">${esc(c.note)}</p>` : ''}
    ${goal.type === 'habit' && !P27.isNowAndThen(goal) && c.source === 'calculated' ? '<p class="hint">Points count the whole year.</p>' : ''}
    ${byHand ? `<form data-form="override" data-id="${esc(goal.id)}" class="inline-form" novalidate>${numberField('Set % by hand', 'pct', '')}<button class="btn secondary">Set</button></form>` : ''}
    ${byHand && manual && !warning(goal) ? btn('clearOverride', 'Count my updates', { id: goal.id }) : ''}`;
}

function detailView(goal) {
  const done = goal.status === 'completed';
  const late = !done && goal.deadline && goal.deadline < today();
  const flags = [bonusFlag(goal), goal.isPrivate ? `<p class="flag">${icon('lock')} Private</p>` : '', late ? `<p class="flag overdue">Late: due ${short(goal.deadline)}</p>` : '', goal.health ? '<p class="flag">Not medical advice.</p>' : ''].join('');
  const steps = goal.type === 'milestone' && !goal.milestones.length ? '' : stepsBlock(goal);
  const body = `${group('Status', statusControl(goal))}
    ${group('Update', typeExtras(goal))}
    ${group('Steps', steps)}
    ${group('History', historyBlock(goal))}
    ${group('Notes', `<label class="sr-only" for="notes">Personal notes</label><textarea id="notes" rows="4" maxlength="20000" data-change="notes" data-id="${esc(goal.id)}" data-original="${esc(goal.notes)}" placeholder="Personal notes">${esc(goal.notes)}</textarea><p class="hint" id="notes-status" role="status"></p>`)}
    ${group('Details', detailsList(goal))}
    ${group('Points', pointsBlock(goal))}
    <div class="buttons actions">${btn('pin', `${icon('pin')} ${goal.pinned ? 'Unpin' : 'Pin'}`, { id: goal.id, extra: `aria-pressed="${goal.pinned}"` })}${btn('edit', `${icon('edit')} Edit goal`, { id: goal.id })}${goal.archived ? '' : btn('archive', `${icon('archive')} Archive`, { id: goal.id })}</div>`;
  return `<header class="sheet-head">
      <div class="sheet-tools">${btn('close', icon('x'), { cls: 'icon-btn', aria: 'Close' })}</div>
      <h2 id="sheet-title" tabindex="-1">${esc(goal.title)}</h2>
      ${flags}
    </header>
    <div class="sheet-body">
      ${kindBlock(goal)}
      ${updateArea(goal)}
      ${ideasBlock(goal)}
      ${more('goal', body)}
    </div>
    <footer class="sheet-foot">${done ? `<span class="done-on">${icon('check')} Done ${short(goal.completedAt)}</span>${P27.fullAtYearEnd(goal, today()) ? '' : btn('reopen', 'Reopen', { id: goal.id })}`
    : completeControl(goal)}</footer>`;
}

/* One short line on what still finishes a goal. */
function finishNote(goal) {
  const template = P27.templateOf(goal);
  const c = goal.config;
  if (goal.type === 'habit') {
    if (today() < P27.YEAR_START) return 'Check-offs start Jan 1.';
    if (c.frequency === 'occasional') return `Full ${today() < P27.YEAR_END ? 'on Dec 31 ' : ''}once done on ${P27.NOW_AND_THEN.fullDays} or more days.`;
    return c.frequency === 'yearly' ? `Check off ${plural(c.perYear, 'time')} to finish` : 'Fills up as you check off days';
  }
  if (goal.type === 'numerical') {
    if (template === 'loan') return c.baseline > 0 ? 'Pay the balance to $0 to finish' : 'Add the starting balance to finish';
    if (!(c.target > 0)) return 'Set a target to finish';
    const word = ['books', 'coaches', 'golfers'].includes(template) ? template : c.unit;
    return `Reach ${P27.isDollars(goal) ? P27.money(c.target) : `${P27.num(c.target)}${word ? ` ${word}` : ''}`} to finish`;
  }
  if (template === 'body') return c.weight.target === null || c.fat.target === null ? 'Set both targets to finish' : 'Reach both targets to finish';
  if (missingTarget(goal)) return 'Set a target to finish';
  if (template === 'golf') return `Average below ${P27.num(c.target)} to finish`;
  if (c.direction === 'range') return `Log ${withUnitText(`${P27.num(c.min)} to ${P27.num(c.max)}`, c.unit)} to finish`;
  const way = { higher: ' or more', lower: ' or less', atmost: ' or less', exact: '' }[c.direction];
  return `Log ${withUnitText(P27.num(c.target), c.unit)}${way} to finish`;
}

/* Mark complete appears only when the records allow it. */
function completeControl(goal) {
  // A habit says this before the year even if something would otherwise finish it.
  if (!P27.finishable(goal, today())) return `<p class="muted finish-note">${esc(finishNote(goal))}</p>`;
  const allSteps = goal.type === 'milestone' && goal.milestones.length > 0 && stepCount(goal) === goal.milestones.length;
  const reached = goal.type === 'habit' || P27.progress(goal, today()).reached;
  const note = allSteps ? 'All steps done. Add the next one, or mark complete.' : reached ? 'Target reached.' : '';
  return `${note ? `<p class="note-ok">${note}</p>` : ''}${btn('complete', 'Mark complete', { id: goal.id, cls: `${reached ? 'primary' : 'secondary'} wide` })}`;
}

/* ---------- How a goal counts, and changing it in a couple of taps ---------- */

const KINDS_OF_GOAL = [['daily', 'Every day'], ['weekly', 'Some days a week'], ['yearly', 'A few times this year'], ['occasional', 'Now and then'], ['count', 'Count up'], ['measure', 'Measure'], ['once', 'One-time'], ['project', 'Project']];
const KIND_TYPE = { daily: 'habit', weekly: 'habit', yearly: 'habit', occasional: 'habit', count: 'numerical', measure: 'performance', once: 'completion', project: 'milestone' };
const kindOf = (goal) => (goal.type === 'habit' ? goal.config.frequency : Object.keys(KIND_TYPE).find((k) => KIND_TYPE[k] === goal.type));
function kindText(kind, n, goal) {
  if (kind === 'weekly') return `${plural(n, 'day')} a week`;
  if (kind === 'yearly') return `${plural(n, 'time')} this year`;
  if (kind === 'count' && goal && P27.templateOf(goal) === 'loan') return 'Paid down to $0';
  if (kind === 'count' && n !== null && n !== undefined) return `Count up to ${goal && P27.isDollars(goal) ? P27.money(n) : P27.num(n)}`;
  return KINDS_OF_GOAL.find(([k]) => k === kind)[1];
}
/* The number that goes with a kind, or undefined when that kind has none here. */
function kindNumber(goal, kind) {
  const template = P27.templateOf(goal);
  if (kind === 'weekly') return goal.config.perWeek;
  if (kind === 'yearly') return goal.config.perYear;
  if (kind === 'count') return template === 'loan' ? undefined : goal.config.target;
  if (kind === 'measure') return template === 'body' || goal.config.direction === 'range' ? undefined : goal.config.target;
  return undefined;
}

/* Starter goals whose kind fits poorly, by id only: [kind now, days a week now, better kind, its number]. */
const SUGGESTED = {
  E08: ['measure', null, 'once'],
  // Projects the upgrade left alone because they already held something.
  M07: ['project', null, 'occasional'], C_M03: ['project', null, 'occasional'], MOM_M04: ['project', null, 'occasional'],
  MOM_M10: ['project', null, 'occasional'], DAD_E03: ['project', null, 'occasional'], DAD_E09: ['project', null, 'occasional'],
};
/* Never applied by itself, and never offered on a completed goal. "Now and then" is offered whatever the project holds; the rest only while
   the goal is as it started and nothing is logged. */
function suggestion(goal) {
  if (!Object.hasOwn(SUGGESTED, goal.id) || goal.status === 'completed') return null;
  const [from, perWeek, kind, n] = SUGGESTED[goal.id];
  if (kindOf(goal) !== from || (from === 'weekly' && goal.config.perWeek !== perWeek)) return null;
  if (kind !== 'occasional' && (P27.hasProgress({ ...goal, status: 'not_started' }) || winsOf(goal.id).length)) return null;
  return { kind, n };
}

function kindBlock(goal) {
  if (goal.archived || viewing()) return '';
  if (ui.kind?.id !== goal.id) {
    const tip = suggestion(goal);
    return `<div class="kind-line"><span>${esc(kindText(kindOf(goal), kindNumber(goal, kindOf(goal)), goal))}</span>${btn('kindOpen', 'Change', { id: goal.id, cls: 'ghost link', aria: 'Change how this counts' })}</div>
      ${tip ? `<div class="kind-line suggested"><span>Suggested: ${esc(kindText(tip.kind, tip.n, goal))}</span>${btn('kindUse', 'Use', { id: goal.id, aria: `Use: ${kindText(tip.kind, tip.n, goal)}` })}</div>` : ''}`;
  }
  const { kind } = ui.kind;
  const n = kindNumber(goal, kind);
  const label = { weekly: 'Days a week', yearly: 'Times this year' }[kind] || 'Target';
  const step = (by, name, aria) => btn('kindStep', icon(name), { arg: by, cls: 'secondary icon-btn', aria });
  return `<form data-form="kind" data-id="${esc(goal.id)}" class="kind-panel card" novalidate>
    <div class="levels" role="group" aria-label="How this counts">${KINDS_OF_GOAL.map(([k, text]) => btn('kindPick', text, { arg: k, cls: 'toggle', extra: `aria-pressed="${k === kind}"` })).join('')}</div>
    ${n === undefined ? '' : `<div class="stepper">${step(-1, 'minus', 'One less')}${numberField(label, `n-${kind}`, n, { inputmode: kind === 'weekly' || kind === 'yearly' ? 'numeric' : 'decimal' })}${step(1, 'plus', 'One more')}</div>`}
    <div class="buttons"><button class="btn primary">Save</button>${btn('kindClose', 'Cancel', { cls: 'ghost' })}</div></form>`;
}

/* A 100% typed while the goal was something else must not turn into full points on a one-time goal or project. */
function retype(goal, type) {
  const open = (t) => t === 'completion' || t === 'milestone';
  const manual = P27.latest(goal.overrides);
  if (open(type) && !open(goal.type) && manual && !manual.carried && manual.pct >= 100) {
    goal.overrides = goal.overrides.filter((e) => e.date !== today()).concat({ date: today(), at: now(), pct: null, agreed: false });
  }
}

/* Change how a goal counts. Everything logged is kept. */
function applyKind(goalId, kind, n) {
  ui.kind = null;
  change(goalId, (g) => {
    const type = KIND_TYPE[kind];
    retype(g, type);
    g.type = type;
    if (type === 'habit') {
      g.config.frequency = kind;
      if (kind === 'weekly') g.config.perWeek = n;
      if (kind === 'yearly') g.config.perYear = n;
    } else if (n !== undefined) g.config.target = n;
  }, 'Goal saved');
}

const TRACKING = { completion: 'Done or not', numerical: 'Counting', habit: 'Habit', milestone: 'Steps', performance: 'Measuring' };

function editView(goal) {
  const isNew = !goal;
  const g = goal || P27.newGoal();
  const c = g.config;
  const kind = isNew ? P27.addKind(profile()) : P27.isBonus(g) ? 'bonus' : 'regular';
  if (kind === 'full') {
    return `<header class="sheet-head"><h2 id="sheet-title" tabindex="-1">No room for more</h2><div class="sheet-tools">${btn('close', icon('x'), { cls: 'icon-btn', aria: 'Close' })}</div></header>
      <div class="sheet-body"><p>You have ${P27.REGULAR_LIMIT} goals and all ${P27.MAX_BONUS} bonus goals. Archive one to add another.</p>${btn('close', 'Close', { cls: 'secondary wide' })}</div>`;
  }
  const bonus = kind === 'bonus';
  const show = (when, body) => `<div data-show="${when}">${body}</div>`;
  const categories = [...new Set(profile().goals.map((x) => x.category).filter(Boolean))].sort();
  const check = (label, name, on) => `<label class="checkbox"><input type="checkbox" name="${name}"${on ? ' checked' : ''}> ${label}</label>`;
  const target = (key, label) => numberField(`${label} target`, `${key}Target`, c[key].target);
  const rest = (key, label) => `<fieldset><legend>${label}</legend><div class="duo">${numberField('Tolerance ±', `${key}Tolerance`, c[key].tolerance)}${numberField('Starting value', `${key}Baseline`, c[key].baseline)}</div></fieldset>`;
  const extra = `${field('Description', 'description', g.description, { type: 'textarea', maxlength: 4000 })}
      ${field('Category', 'category', g.category, { maxlength: 40, list: 'categories', autocomplete: 'off' })}
      <datalist id="categories">${categories.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>
      ${show('plain:numerical', field('Unit', 'unit', g.type === 'numerical' ? c.unit : '', { maxlength: 30 }))}
      ${show('tpl:books tpl:coaches', numberField(g.template === 'coaches' ? 'Student target (approximate)' : 'Stretch target', 'target2', c.target2))}
      ${show('habit tpl:practice', field('What counts', 'definition', c.definition, { type: 'textarea', maxlength: 1000 }))}
      ${show('tpl:golf', numberField('Starting average', 'golfBaseline', c.baseline))}
      ${show('tpl:body', rest('weight', 'Weight (lb)') + rest('fat', 'Body fat (%)'))}
      ${show('tpl:none-performance', `${field('Unit', 'perfUnit', g.type === 'performance' ? c.unit : '', { maxlength: 30 })}
        ${numberField('Tolerance ± (exact)', 'tolerance', c.tolerance)}
        ${numberField('Starting value', 'baseline', c.baseline)}`)}
      <div class="duo">${field('Start date', 'startDate', g.startDate, { type: 'date' })}${field('Deadline', 'deadline', g.deadline, { type: 'date' })}</div>
      ${g.status === 'completed' ? field('Completion date', 'completedAt', g.completedAt, { type: 'date', max: today() }) : ''}
      ${check('Health goal', 'health', g.health)}`;
  return `<header class="sheet-head"><h2 id="sheet-title" tabindex="-1">${!isNew ? 'Edit goal' : bonus ? 'New bonus goal' : 'New goal'}</h2><div class="sheet-tools">${btn('cancelEdit', icon('x'), { cls: 'icon-btn', aria: 'Close' })}</div></header>
    <form data-form="edit" data-id="${isNew ? '' : esc(g.id)}" data-template="${esc(g.template)}" data-updated="${esc(g.updatedAt || '')}" class="sheet-form" novalidate>
    <div class="sheet-body">
      ${bonus && isNew ? `<p class="hint">Worth ${shortPts(points().easy)} points. Doesn't change your percentage. ${P27.liveBonus(profile().goals).length} of ${P27.MAX_BONUS} used.</p>` : ''}
      ${field('Goal name', 'title', g.title, { maxlength: 200, required: true })}
      ${bonus ? '<input type="hidden" name="difficulty" value="easy">' : selectField('Difficulty', 'difficulty', g.difficulty, P27.DIFFICULTIES.map((d) => [d, cap(d)]))}
      ${selectField('Track it by', 'type', g.type, Object.entries(TRACKING), { 'data-change': 'editType' })}
      ${isNew ? '' : '<p class="hint">Your history is kept.</p>'}
      ${show('tpl:loan', numberField('Starting balance', 'loanStart', c.baseline))}
      ${show('plain:numerical', numberField(g.template === 'books' ? 'Minimum target' : 'Target', 'target', g.type === 'numerical' ? c.target : null))}
      ${show('habit tpl:practice', `<div class="duo">${selectField('How often', 'frequency', c.frequency, [['daily', 'Daily'], ['weekly', 'Weekly'], ['yearly', 'A few times a year'], ['occasional', 'Now and then']], { 'data-change': 'editType' })}<div data-weekly>${numberField('Times per week', 'perWeek', c.perWeek, { inputmode: 'numeric' })}</div><div data-yearly>${numberField('Times this year', 'perYear', c.perYear, { inputmode: 'numeric' })}</div></div>`)}
      ${show('tpl:golf', numberField('Average must be below', 'golfTarget', c.target))}
      ${show('tpl:body', `<div class="duo">${target('weight', 'Weight (lb)')}${target('fat', 'Body fat (%)')}</div>`)}
      ${show('tpl:none-performance', `<div class="duo">${selectField('Direction', 'direction', c.direction, [['higher', 'Higher is better'], ['lower', 'Lower is better'], ['atmost', 'At most'], ['exact', 'Exact value'], ['range', 'Target range']], { 'data-change': 'editType' })}<div data-range="no">${numberField('Target', 'perfTarget', g.type === 'performance' ? c.target : null)}</div></div>
        <div class="duo" data-range="yes">${numberField('Range minimum', 'min', c.min)}${numberField('Range maximum', 'max', c.max)}</div>`)}
      ${check("Hide this goal's name from others", 'isPrivate', g.isPrivate)}
      ${more('edit', extra)}
    </div>
    <footer class="sheet-foot">${btn('cancelEdit', 'Cancel', { cls: 'ghost' })}<button class="btn primary">${!isNew ? 'Save' : bonus ? 'Add bonus goal' : 'Add goal'}</button></footer></form>`;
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
  $('[data-weekly]', form).hidden = form.elements.frequency.value !== 'weekly';
  $('[data-yearly]', form).hidden = form.elements.frequency.value !== 'yearly';
  const range = form.elements.direction.value === 'range';
  form.querySelectorAll('[data-range]').forEach((el) => { el.hidden = (el.dataset.range === 'yes') !== range; });
}

/* One list: pinned, then recently updated, then the rest. The order holds while the sheet is open. */
function quickList() {
  const search = (ui.quick.search || '').trim().toLowerCase();
  const all = activeGoals().filter((g) => g.status !== 'completed');
  if (!ui.quick.order) {
    const pinned = all.filter((g) => g.pinned);
    const recent = all.filter((g) => g.updatedAt && !g.pinned).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 4);
    ui.quick.order = [...new Set([...pinned, ...recent, ...all].map((g) => g.id))];
  }
  const match = ui.quick.order.map((id) => all.find((g) => g.id === id)).filter((g) => g && (!search || g.title.toLowerCase().includes(search)));
  if (!match.length) return empty(all.length ? 'No goals match.' : 'No open goals to update.');
  const row = (g) => `<li class="row">${btn('quickPick', `<span class="row-text"><span class="row-title">${esc(g.title)}</span></span><span class="row-metric">${esc(shortValue(g))}</span>`, { id: g.id, cls: 'row-main' })}${P27.hasCheckins(g) ? checkButton(g) : canAddOne(g) ? plusButton(g) : ''}</li>`;
  return `<ul class="rows">${match.map(row).join('')}</ul>`;
}

function quickView() {
  const goal = ui.quick.goalId && findGoal(ui.quick.goalId);
  const close = btn('close', icon('x'), { cls: 'icon-btn', aria: 'Close' });
  if (goal) {
    const done = goal.status === 'completed';
    return `<header class="sheet-head"><div class="sheet-tags">${btn('quickBack', `${icon('left')} Back`, { cls: 'ghost' })}</div><div class="sheet-tools">${close}</div><h2 id="sheet-title" tabindex="-1">${esc(goal.title)}</h2>${bonusFlag(goal)}${goal.health ? '<p class="flag">Not medical advice.</p>' : ''}</header>
      <div class="sheet-body">${updateArea(goal)}${done ? `<p>${icon('check')} Done ${short(goal.completedAt)}</p>` : ''}</div>
      <footer class="sheet-foot"><a class="btn secondary wide" href="#/goal/${esc(goal.id)}">Open goal</a></footer>`;
  }
  return `<header class="sheet-head"><h2 id="sheet-title" tabindex="-1">Update a goal</h2><div class="sheet-tools">${close}</div></header>
    <div class="sheet-body"><label class="sr-only" for="quick-search">Search goals</label><input id="quick-search" type="search" placeholder="Search goals" value="${esc(ui.quick.search || '')}" autocomplete="off"><div id="quick-list">${quickList()}</div></div>`;
}

/* ---------- Rendering ---------- */

/* Forms that share a name (two reviewers, a main and a More form) are told apart by profile or slot. */
const formKey = (form) => `form[data-form="${form.dataset.form}"]${form.dataset.profile ? `[data-profile="${form.dataset.profile}"]` : ''}${form.dataset.slot ? `[data-slot="${form.dataset.slot}"]` : ':not([data-slot])'}`;

/* A selector that finds the same control again after a re-render. */
function focusKey(el) {
  if (!el || el === document.body) return null;
  if (el.id && !el.id.startsWith('f-')) return `#${CSS.escape(el.id)}`;
  if (el.dataset?.act) return ['act', 'id', 'arg', 'slot', 'title'].filter((k) => el.dataset[k] !== undefined).map((k) => `[data-${k}="${CSS.escape(el.dataset[k])}"]`).join('');
  if (el.name && el.form?.dataset.form) return `${formKey(el.form)} [name="${el.name}"]`;
  return null;
}
let opener = null;
let sheetKey = null;
let viewKey = null;
let submitted = null; // the form being submitted, whose fields should come back fresh

/* Remember typed or chosen but unsaved values, and return a function that puts them back after a re-render.
   Controls with data-change are drawn from the app's own state, so they are left alone. */
function keepDrafts(root) {
  const ticks = (el) => el.type === 'checkbox' || el.type === 'radio';
  const changed = (el) => {
    if (ticks(el)) return el.checked !== el.defaultChecked;
    if (el.tagName !== 'SELECT') return el.value !== el.defaultValue;
    return el.value !== ([...el.options].find((o) => o.defaultSelected) ?? el.options[0])?.value;
  };
  const fields = [...root.querySelectorAll('textarea, select:not([data-change]), input:not([type="file"]):not([type="hidden"]):not([type="search"])')]
    .filter((el) => changed(el) && el.form !== (submitted || undefined))
    .map((el) => {
      const name = `[name="${el.name}"]${el.type === 'radio' ? `[value="${CSS.escape(el.value)}"]` : ''}`;
      const key = el.form?.dataset.form ? `${formKey(el.form)} ${name}`
        : el.id && !el.id.startsWith('f-') ? `#${CSS.escape(el.id)}` : name;
      return { key, value: el.value, checked: el.checked, original: el.dataset.original };
    });
  return () => fields.forEach(({ key, value, checked, original }) => {
    const el = $(key, root);
    if (!el) return;
    if (ticks(el)) el.checked = checked;
    else if (el.tagName !== 'SELECT' || [...el.options].some((o) => o.value === value)) el.value = value;
    if (original !== undefined) el.dataset.original = original; // so an edit from another tab is still detected
  });
}

function render() {
  if (blocked) return renderBlocked();
  ensureSteps();
  if (!blocked) settleYearEnd();
  if (blocked) return renderBlocked();
  const key = focusKey(document.activeElement);
  const inSheet = sheet.contains(document.activeElement);
  const screen = { overview: renderOverview, goals: renderGoals, activity: renderActivity, settings: renderSettings, compete: renderCompete, photos: renderPhotos }[ui.page];
  const screenKey = [ui.page, ui.person, state.activeProfileId, Sync.person(), Sync.on && Sync.meta().mode].join('|');
  const restore = screenKey === viewKey ? keepDrafts(view) : null;
  view.innerHTML = screen();
  restore?.();
  Photos.fill(view);
  showCollage();
  viewKey = screenKey;
  view.dataset.page = ui.page;
  document.querySelectorAll('[data-nav]').forEach((a) => {
    if (a.dataset.nav === ({ compete: 'overview', photos: 'activity' }[ui.page] || ui.page)) a.setAttribute('aria-current', 'page');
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
  if (ui.photo) {
    key = `photo:${ui.photo}`;
    html = photoView();
  } else if (ui.quick) {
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
    sheetKey = null;
    return;
  }
  const same = key === sheetKey;
  if (same && key.startsWith('edit:')) return; // never wipe a form someone is typing in
  const scroll = same ? $('.sheet-body', sheet)?.scrollTop : 0;
  const keep = toastBox.parentElement === sheet;
  const restore = same ? keepDrafts(sheet) : null;
  sheet.innerHTML = html;
  restore?.();
  Photos.fill(sheet);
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
async function saveFile(name, contents, type = 'application/json') {
  const file = new File([contents], name, { type });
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
  if (only !== undefined && !P27.PERSON_IDS.includes(only)) throw new Error('This backup names a profile that does not exist.');
  // Who the file actually holds, noted before an older two-person file is upgraded to four.
  const had = Array.isArray(rest.profiles) ? rest.profiles.map((p) => p?.id) : [];
  const upgraded = P27.migrate(rest);
  const problem = P27.validate(upgraded);
  if (problem) throw new Error(`Invalid backup. ${problem}`);
  return { data: upgraded, had, only: only || null, exportedAt: typeof exportedAt === 'string' && !Number.isNaN(Date.parse(exportedAt)) ? new Date(exportedAt) : null };
}

/* The profiles a backup may replace. A whole backup replaces only the people it holds. An empty profile
   (an older file, or someone else's device) never takes the place of goals, and while signed in it
   replaces nothing, because the change would sync. */
function restorable(backup) {
  const me = Sync.person();
  const target = me || backup.only;
  const found = backup.data.profiles.filter((p) => (target ? p.id === target : true) && backup.had.includes(p.id)
    && (p.goals.length > 0 || (!me && !state.profiles.find((x) => x.id === p.id).goals.length)));
  // A file with no goals to give is not restored over a device that has some.
  return found.some((p) => p.goals.length) || !state.profiles.some((p) => p.goals.length) ? found : [];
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
    if (!restorable(backup).length) {
      const id = Sync.person() || backup.only;
      throw new Error(id ? `This file has no goals for ${state.profiles.find((p) => p.id === id).name}.` : 'This file has no goals to restore.');
    }
    ui.importError = '';
  } catch (error) {
    ui.importError = `${error.message} Your data was not changed.`;
    render();
    return;
  }
  render();
  // Signed in, or a one-person file: replace that profile only.
  const target = Sync.person() || backup.only;
  const incoming = restorable(backup);
  const stay = target ? [] : state.profiles.filter((p) => p.goals.length && !incoming.some((x) => x.id === p.id)).map((p) => p.name);
  const replaced = target ? [] : state.profiles.filter((p) => incoming.some((x) => x.id === p.id)).map((p) => p.name);
  const staying = stay.length ? ` ${stay.join(', ')}: not in this file, so nothing of theirs changes.` : '';
  const goals = incoming.reduce((n, p) => n + p.goals.length, 0);
  const when = backup.exportedAt ? `, exported ${P27.formatDay(P27.localDay(backup.exportedAt))}` : '';
  const owner = target && state.profiles.find((p) => p.id === target).name;
  for (;;) {
    const answer = await ask({
      title: target ? `Replace ${owner}'s profile?` : stay.length ? `Replace data for ${replaced.join(', ')}?` : 'Replace all data?',
      body: target
        ? `${plural(goals, 'goal')}${when}. This replaces ${owner}'s profile only.${Sync.person() ? ' The synced copy changes to match.' : ''}`
        : `${plural(incoming.length, 'profile')}, ${plural(goals, 'goal')}${when}. ${stay.length ? `This replaces the data for ${replaced.join(', ')}.` : 'This replaces current data.'}${staying}`,
      buttons: [{ label: 'Export current first', value: 'export' }, { label: 'Cancel', value: '' }, { label: 'Replace data', value: 'ok', cls: 'danger-fill' }],
    });
    if (answer === 'export') { await exportData(); continue; }
    let kept = 0;
    const safe = (p) => {
      const rows = p.id === Sync.person() ? (Sync.meta().remote?.goals || []).filter((g) => g.person === p.id) : [];
      const current = state.profiles.find((x) => x.id === p.id);
      const result = P27.keepPrivate(p, current, rows);
      kept += result.kept;
      // Today's picks hold through a restore.
      return current.steps.day === today() ? { ...result.profile, steps: current.steps } : result.profile;
    };
    const next = !target
      ? { ...backup.data, profiles: state.profiles.map((p) => { const found = incoming.find((x) => x.id === p.id); return found ? safe(found) : p; }) }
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
  if (ui.photo) { ui.photo = null; render(); return; }
  ui.kind = null;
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
  resetViews();
}

/* Filters and view state belong to one person. */
function resetViews() {
  Object.assign(ui, { addingStep: false, search: '', show: 'todo', status: 'all', difficulty: 'all', category: 'all', reorder: false, showAllToday: false, closed: {}, reviewMonth: null });
}

function refreshStatus() {
  const status = Sync.status();
  document.querySelectorAll('[data-sync]').forEach((el) => {
    el.textContent = status;
    if (el.hasAttribute('data-sync-line')) el.hidden = syncFine(status);
  });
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
    resetViews();
    toast(`Viewing ${profile().name}`);
  }
  document.querySelectorAll('details.menu[open]').forEach((d) => d.removeAttribute('open'));
  render();
}

const ACTIONS = {
  quick: () => { ui.quick = { goalId: null }; render(); if (!matchMedia('(pointer: coarse)').matches) $('#quick-search')?.focus(); },
  kindOpen: (el) => { const goal = findGoal(el.dataset.id); ui.kind = { id: goal.id, kind: kindOf(goal) }; render(); $('.kind-panel [aria-pressed="true"]', sheet)?.focus(); },
  kindClose: () => { ui.kind = null; render(); },
  kindPick: (el) => { ui.kind.kind = el.dataset.arg; render(); },
  kindStep: (el) => {
    const input = $('input', el.closest('.stepper'));
    const max = { weekly: 7, yearly: 365 }[ui.kind.kind] ?? 1e12;
    const min = max === 1e12 ? 0 : 1;
    input.value = Math.min(max, Math.max(min, (Number(input.value.replace(/[$,\s]/g, '')) || 0) + Number(el.dataset.arg)));
  },
  kindUse: (el) => { const tip = suggestion(findGoal(el.dataset.id)); if (tip) applyKind(el.dataset.id, tip.kind, tip.n); },
  dismissCorrected: () => { commit(() => { profile().corrected = []; }, false); render(); },
  quickPick: (el) => { ui.quick.goalId = el.dataset.id; ui.more.starts = ui.more.level = false; ui.allWins = false; ui.breakUp = null; ui.kind = null; ui.calMonth = null; ui.entryId = null; render(); },
  quickBack: () => { ui.quick.goalId = null; ui.entryId = null; render(); },
  close: closeSheet,
  cancelEdit,
  // Opens Edit goal (net worth: the goal's More) on the row's box. Routed here, inside the tap, so iPhone shows the keyboard.
  setupField: (el, event) => {
    event.preventDefault();
    const name = el.dataset.arg;
    ui.pendingEdit = name !== 'netStart';
    ui.focus = `form[data-form="${ui.pendingEdit ? 'edit' : 'networth'}"] [name="${name}"]`;
    history.pushState(null, '', el.getAttribute('href'));
    route();
  },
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
    const title = el.dataset.title ? $('[name="bookTitle"]', sheet) : null; // only More's "+1 book" takes the title
    const note = title?.value.trim();
    if (title) title.value = '';
    logValue(goal.id, value, { note: note || undefined });
  },
  setStatus: (el) => setStatus(el.dataset.id, el.dataset.arg),
  complete: (el) => setStatus(el.dataset.id, 'completed'),
  reopen: (el) => setStatus(el.dataset.id, 'in_progress'),
  pin: (el) => { const pinned = !findGoal(el.dataset.id).pinned; change(el.dataset.id, (g) => { g.pinned = pinned; }, pinned ? 'Pinned' : 'Unpinned'); },
  edit: (el) => {
    ui.dirty = false;
    ui.editing = true;
    ui.more.edit = false;
    ui.focus = el.dataset.arg ? `form[data-form="edit"] [name="${el.dataset.arg}"]` : null;
    if (ui.quick) { ui.quick = null; ui.goalId = null; location.hash = `#/goal/${el.dataset.id}`; ui.pendingEdit = true; return; }
    render();
    showFocus();
  },
  clearTotal: (el) => saveTotal(findGoal(el.dataset.id), null),
  reviewPoints: () => { ui.pendingMore = 'advanced'; ui.focus = '#proposal'; location.hash = '#/settings'; },
  archive: (el) => {
    change(el.dataset.id, (g) => { g.archived = true; }, 'Archived. It no longer counts toward goals or points.');
    closeSheet();
  },
  restore: (el) => {
    if (P27.isBonus(findGoal(el.dataset.id)) && P27.liveBonus(profile().goals).length >= P27.MAX_BONUS) toast(BONUS_FULL);
    else change(el.dataset.id, (g) => { g.archived = false; }, 'Restored');
  },
  deleteGoal: async (el) => {
    const goal = findGoal(el.dataset.id);
    const answer = await ask({ title: 'Delete permanently?', body: `"${goal.title}" and its history and photos will be removed. This cannot be undone.`, buttons: [{ label: 'Cancel', value: '' }, { label: 'Delete', value: 'ok', cls: 'danger-fill' }] });
    if (answer !== 'ok') return;
    commit(() => {
      const owner = profile();
      owner.goals = owner.goals.filter((g) => g.id !== goal.id);
      owner.activity = owner.activity.filter((a) => a.goalId !== goal.id);
    });
    Photos.remove(Photos.of(state.activeProfileId).filter((p) => p.goalId === goal.id).map((p) => p.id)).catch(() => {});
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
  editEntry: (el) => { ui.entryId = el.dataset.arg; ui.focus = 'form[data-entry] input, form[data-entry] select'; render(); showFocus(); },
  cancelEntry: () => { ui.entryId = null; render(); },
  deleteEntry: (el) => { const [list, entryId] = el.dataset.arg.split(':'); ui.entryId = null; removeEntry(el.dataset.id, list, entryId); },
  show: (el) => { ui.show = el.dataset.arg; render(); },
  toggleGroup: (el) => { ui.closed[el.dataset.arg] = !ui.closed[el.dataset.arg]; render(); },
  allWins: () => { ui.allWins = !ui.allWins; render(); },
  breakUp: (el) => {
    ui.breakUp = el.dataset.id;
    render();
    $('form[data-slot="first"] input', sheet)?.focus();
  },
  level: async (el) => {
    const goal = findGoal(el.dataset.id);
    const pct = el.dataset.arg === '' ? null : Number(el.dataset.arg);
    if (handSet(goal) === pct) return;
    const c = P27.completion(goal, today());
    if (c.source === 'agreed') {
      const answer = await ask({ title: 'Replace the agreed percentage?', body: `Agreed: ${P27.num(c.pct)}%. This puts your own choice in its place.`, buttons: [{ label: 'Cancel', value: '' }, { label: 'Replace it', value: 'ok', cls: 'primary' }] });
      if (answer !== 'ok') return;
    }
    setOverride(profile(), goal.id, pct, false, pct === null ? 'How far along: Not set' : `How far along: ${levelName(pct)} (${pct}%)`);
  },
  // Deleting a win changes no percentage, points or status.
  deleteWin: (el) => {
    const winId = el.dataset.arg;
    const restored = () => $(`[data-act="deleteWin"][data-arg="${CSS.escape(winId)}"]`, sheet)?.focus();
    if (change(el.dataset.id, (g, owner) => { owner.activity = owner.activity.filter((a) => a.id !== winId); }, 'Small win deleted', undefined, restored)) $('button', toastBox)?.focus();
  },
  goalsMore: () => { ui.more.goals = !ui.more.goals; render(); },
  clearSearch: () => { ui.search = ''; render(); $('#search').focus(); },
  clearFilters: () => { Object.assign(ui, { search: '', status: 'all', difficulty: 'all', category: 'all' }); render(); },
  goalsView: (el) => { commit((s) => { s.settings.goalsView = el.dataset.arg; }); render(); },
  reorder: () => {
    if (ui.reorder) ui.reorder = false;
    else { // every goal, in its stored order
      Object.assign(ui, { reorder: true, show: 'all', search: '', status: 'all', difficulty: 'all', category: 'all' });
      ui.more.goals = false;
    }
    render();
  },
  moveUp: (el) => moveGoal(el.dataset.id, -1),
  moveDown: (el) => moveGoal(el.dataset.id, 1),
  toggleArchived: () => { ui.showArchived = !ui.showArchived; render(); },
  showAllToday: () => { ui.showAllToday = !ui.showAllToday; render(); },
  tickStep: (el) => editSteps((done) => (done.done ? 'Step done' : 'Step not done'), (p, day) => P27.tickStep(p, day, el.dataset.id)),
  swapStep: (el) => {
    const done = editSteps('Step swapped', (p, day) => P27.swapStep(p, day, el.dataset.id));
    if (done) focusStep(done.added.id, 'swapStep');
  },
  dropStep: (el) => {
    const rows = [...el.closest('ul').children];
    const at = rows.indexOf(el.closest('li'));
    if (!editSteps('Step deleted', (p, day) => P27.dropStep(p, day, el.dataset.id))) return;
    const left = [...view.querySelectorAll('.today .rows > li')];
    (left[at]?.querySelector('.check') || left[at - 1]?.querySelector('.check') || $('#add-step'))?.focus();
  },
  addStep: () => { ui.addingStep = true; render(); $('form[data-form="ownStep"] input', view)?.focus(); },
  addIdea: (el) => {
    const buttons = [...sheet.querySelectorAll('[data-act="addIdea"]')];
    const following = buttons.slice(buttons.indexOf(el) + 1).map((b) => b.dataset.arg);
    if (!editSteps('Added to today', (p, day) => P27.addIdeaStep(p, day, el.dataset.id, el.dataset.arg))) return;
    const next = following.map((arg) => $(`[data-act="addIdea"][data-arg="${CSS.escape(arg)}"]:not([disabled])`, sheet)).find(Boolean);
    (next || $('#more-ideas', sheet))?.focus();
  },
  timeline: (el) => { ui.timeline = el.dataset.arg; ui.limit = 10; render(); },
  more: () => { ui.limit += 30; render(); },
  deleteNote: (el) => change(null, (_, owner) => { owner.activity = owner.activity.filter((a) => a.id !== el.dataset.id); }, 'Note deleted'),
  openReview: (el) => { ui.reviewMonth = el.dataset.arg; render(); $('form[data-form="review"]', view).scrollIntoView(); },
  resetPoints: (el) => {
    const form = el.closest('form');
    if (!form.elements.agree.checked) return fieldError(form, 'agree', 'Tick this box first. Point values need everyone.');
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
  addPhoto: (el) => { const input = $('#photo-file'); input.dataset.id = el.dataset.id; input.click(); },
  photo: (el) => { ui.photo = el.dataset.arg; render(); },
  photosOf: (el) => { ui.photosOf = el.dataset.arg; ui.collageOpen = false; render(); },
  photosPage: (el) => { ui.photosPage = el.dataset.arg; ui.collageOpen = false; render(); },
  openCollage: (el, event) => { event.preventDefault(); ui.photosPage = el.dataset.arg; location.hash = '#/photos'; },
  photosFor: (el) => { ui.photosOf = el.dataset.arg; ui.photosPage = null; location.hash = '#/photos'; },
  collageOpen: () => { ui.collageOpen = !ui.collageOpen; render(); },
  saveCollage: () => { if (shownCollage) saveFile(shownCollage.name, shownCollage.blob, 'image/jpeg'); },
  savePhoto: (el) => { if (openPhoto?.id === el.dataset.arg) saveFile(`2027-photo-${Photos.get(openPhoto.id).day}.jpg`, openPhoto.blob, 'image/jpeg'); },
  leaveOut: async (el) => {
    const out = !Photos.get(el.dataset.arg).out;
    await Photos.change(el.dataset.arg, { out });
    render();
    toast(out ? 'Left out of collages' : 'Back in collages');
  },
  deletePhoto: async (el) => {
    const answer = await ask({ title: 'Delete this photo?', body: `It will be removed from the app${Sync.person() ? ' for everyone' : ''}. This cannot be undone.`, buttons: [{ label: 'Cancel', value: '' }, { label: 'Delete', value: 'ok', cls: 'danger-fill' }] });
    if (answer !== 'ok') return;
    await Photos.remove([el.dataset.arg]);
    ui.photo = null;
    render();
    toast('Photo deleted');
  },
  exportOne: (el) => exportOne(el.dataset.arg),
  exportTakeover: () => saveFile(`project2027-before-sync-${today()}.json`, Store.latestBackup('takeover')),
  export: exportData,
  import: () => $('#import-file').click(),
  exportRaw: () => saveFile(`project2027-raw-${today()}.json`, blocked.raw),
  reloadPage: () => location.reload(),
  reset: async () => {
    for (;;) {
      const online = Sync.person() ? ' You will be signed out. The synced copy stays online.' : '';
      const answer = await ask({ title: 'Reset all data?', body: `All profiles, all progress, notes and photos on this device will be erased. This cannot be undone.${online}`, requireText: 'RESET', buttons: [{ label: 'Export first', value: 'export' }, { label: 'Cancel', value: '' }, { label: 'Reset all data', value: 'ok', cls: 'danger-fill', needsText: true }] });
      if (answer === 'export') { await exportData(); continue; }
      if (answer !== 'ok') return;
      await Sync.forget(); // first, so the empty data is never uploaded
      await Photos.clear().catch(() => {});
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
  photoFile: async (el) => {
    const files = [...el.files];
    const goalId = el.dataset.id;
    el.value = '';
    if (!files.length || ui.addingPhoto) return;
    ui.addingPhoto = true;
    render();
    const { added, failed, full } = await Photos.add(state.activeProfileId, goalId, entryDay(), files);
    ui.addingPhoto = false;
    render();
    if (failed) toast(full ? 'This phone could not save the photo. It may be out of space.' : `${failed === 1 ? 'One photo' : `${failed} photos`} could not be read.`);
    else toast(added.length === 1 ? 'Photo added' : `${added.length} photos added`, () => Photos.remove(added).then(render));
  },
  photoDay: async (el) => {
    if (!P27.isDay(el.value) || el.value > entryDay() || el.value < '2000-01-01') { toast('Choose a day up to today.'); el.value = Photos.get(el.dataset.arg).day; return; }
    await Photos.change(el.dataset.arg, { day: el.value });
    toast('Date changed');
  },
  status: (el) => { ui.status = el.value; ui.reorder = false; ui.closed = {}; render(); },
  difficulty: (el) => { ui.difficulty = el.value; ui.reorder = false; ui.closed = {}; render(); },
  category: (el) => { ui.category = el.value; ui.reorder = false; ui.closed = {}; render(); },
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

const isBlank = (form, name) => !form.elements[name] || form.elements[name].value.replace(/[$,\s]/g, '') === '';

/* Only the start typed beside an entry box: save it on its own. */
function saveStartOnly(form, goal) {
  const start = readNumber(form, 'start');
  if (start === undefined) return false;
  change(goal.id, (g, owner) => setStart(owner, g, start), 'Starting value saved');
}

/* A typed percentage. 100 is never typed: it takes Mark complete, or for a habit the check-offs. */
function readPartial(form, goal) {
  const pct = readNumber(form, 'pct', { required: true, max: 100 });
  if (pct === undefined) return undefined;
  const value = Math.round(pct * 100) / 100;
  if (value < 100) return value;
  fieldError(form, 'pct', goal.type === 'habit' ? '100% comes from check-offs.' : 'Use Mark complete for 100%.');
  return undefined;
}

/* Forms return false when a field is invalid. */
const FORMS = {
  ownStep: (form) => {
    const words = form.elements.own.value.trim();
    if (!words) return fieldError(form, 'own', 'Type a step.');
    ui.addingStep = false;
    const done = editSteps('Step added', (p, day) => P27.addOwnStep(p, day, words));
    if (done) ($('#add-step') || $(`[data-act="tickStep"][data-id="${done.added.id}"]`, view))?.focus();
    return false;
  },
  value: (form, goal) => {
    if (isBlank(form, 'value') && !isBlank(form, 'start')) return saveStartOnly(form, goal);
    const value = readNumber(form, 'value', { required: true });
    if (value === undefined) return false;
    const template = P27.templateOf(goal);
    const options = { entryId: form.dataset.entry };
    const editing = goal.log.find((e) => e.id === form.dataset.entry);
    if (form.elements.students) {
      const students = readNumber(form, 'students', { whole: true });
      if (students === undefined) return false;
      options.students = students ?? P27.currentEntry(goal)?.students ?? 0;
    }
    if (form.elements.start) {
      options.start = readNumber(form, 'start');
      if (options.start === undefined) return false;
    }
    if (form.elements.date) {
      options.date = readDay(form, 'date');
      if (!options.date) return false;
    } else options.date = editing ? editing.date : entryDay();
    if (form.elements.month) {
      const month = form.elements.month.value;
      if (!P27.isMonth(month) || month > today().slice(0, 7)) return fieldError(form, 'month', 'Choose this month or an earlier one.');
      options.month = month;
    } else if (template === 'golfers') options.month = options.date.slice(0, 7);
    ui.entryId = null;
    logValue(goal.id, value, options);
  },
  earnings: (form, goal) => {
    const total = readNumber(form, 'total', { required: true });
    if (total === undefined) return false;
    saveTotal(goal, total);
  },
  income: (form, goal) => {
    const amount = readNumber(form, 'amount', { required: true });
    if (amount === undefined) return false;
    const date = form.elements.date ? readDay(form, 'date', P27.YEAR_START, entryDay()) : entryDay();
    if (!date) return false;
    const entry = { id: form.dataset.entry || P27.newId('i'), date, at: now(), amount, source: form.elements.source?.value.trim() ?? '' };
    const save = () => {
      ui.entryId = null;
      return change(goal.id, (g, owner) => {
        g.income = g.income.filter((e) => e.id !== entry.id).concat(entry);
        if (g.money.manual !== null) setEarnings(g, null);
        started(g);
        record(owner, g, 'progress', `Income ${P27.money(amount)}${entry.source ? ` from ${entry.source}` : ''}`, entry.id, date);
      }, 'Income saved');
    };
    if (!goal.income.length && goal.money.manual > 0) {
      ask({ title: 'Switch to income entries?', body: `Your total of ${P27.money(goal.money.manual)} will be replaced by the sum of your entries.`, buttons: [{ label: 'Cancel', value: '' }, { label: 'Use entries', value: 'ok', cls: 'primary' }] })
        .then((answer) => {
          if (answer !== 'ok' || !save()) return;
          $(formKey(form), sheet)?.reset(); // the redraw kept the typed amount, which invites a second entry
          if (ui.quick) closeSheet();
        });
      return false;
    }
    save();
  },
  kind: (form, goal) => {
    const { kind } = ui.kind;
    const name = `n-${kind}`;
    let n;
    if (form.elements[name]) {
      const whole = kind === 'weekly' || kind === 'yearly';
      n = readNumber(form, name, whole ? { required: true, min: 1, max: kind === 'weekly' ? 7 : 365, whole } : {});
      if (n === undefined) return false;
    }
    applyKind(goal.id, kind, n);
    return false;
  },
  override: (form, goal) => {
    const pct = readPartial(form, goal);
    if (pct === undefined) return false;
    setOverride(profile(), goal.id, pct, false);
    return false;
  },
  agree: (form) => {
    const owner = state.profiles.find((p) => p.id === form.dataset.profile);
    const goal = findGoal(form.elements.goal.value, owner);
    // Checked again here: only a goal the other person may see can be reviewed.
    if (!goal || goal.isPrivate || goal.archived || goal.status === 'completed' || !P27.MANUAL_TYPES.includes(goal.type)) return fieldError(form, 'goal', 'This goal can no longer be reviewed.');
    const pct = readPartial(form, goal);
    if (pct === undefined) return false;
    setOverride(owner, goal.id, pct, true);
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
    if (isBlank(form, 'score') && !isBlank(form, 'start')) return saveStartOnly(form, goal);
    const score = readNumber(form, 'score', { required: true, min: 30, max: 200, whole: true });
    if (score === undefined) return false;
    const date = form.elements.date ? readDay(form, 'date', P27.YEAR_START, entryDay()) : entryDay();
    if (!date) return false;
    const start = form.elements.start ? readNumber(form, 'start') : null;
    if (start === undefined) return false;
    const entry = { id: form.dataset.entry || P27.newId('r'), date, at: now(), score, tournament: form.elements.tournament?.value.trim() ?? '', course: form.elements.course?.value.trim() ?? '' };
    ui.entryId = null;
    change(goal.id, (g, owner) => {
      setStart(owner, g, start);
      g.rounds = g.rounds.filter((e) => e.id !== entry.id).concat(entry);
      started(g);
      record(owner, g, 'progress', `Round ${score}${entry.tournament ? ` · ${entry.tournament}` : ''}`, entry.id, date);
    }, 'Round saved');
  },
  measure: (form, goal) => {
    if (isBlank(form, 'value') && !isBlank(form, 'start')) return saveStartOnly(form, goal);
    const value = readNumber(form, 'value', { required: true });
    if (value === undefined) return false;
    const date = form.elements.date ? readDay(form, 'date') : entryDay();
    if (!date) return false;
    const start = form.elements.start ? readNumber(form, 'start') : null;
    if (start === undefined) return false;
    const entry = { id: form.dataset.entry || P27.newId('m'), date, at: now(), value, metric: form.elements.metric?.value || 'main' };
    ui.entryId = null;
    change(goal.id, (g, owner) => {
      setStart(owner, g, start);
      addMeasurement(owner, g, entry);
    }, 'Entry saved');
  },
  body: (form, goal) => {
    const read = (name) => (form.elements[name] ? readNumber(form, name) : null);
    const found = {};
    for (const name of ['weight', 'fat', 'weightBaseline', 'fatBaseline']) {
      found[name] = read(name);
      if (found[name] === undefined) return false;
    }
    if (Object.values(found).every((v) => v === null)) return fieldError(form, 'weight', 'Enter a number.');
    const startsOnly = found.weight === null && found.fat === null;
    ui.entryId = null;
    change(goal.id, (g, owner) => {
      for (const metric of ['weight', 'fat']) {
        if (found[`${metric}Baseline`] !== null) g.config[metric].baseline = found[`${metric}Baseline`];
        if (found[metric] !== null) addMeasurement(owner, g, { id: P27.newId('m'), date: entryDay(), at: now(), value: found[metric], metric });
      }
    }, startsOnly ? 'Starting value saved' : 'Entry saved');
  },
  step: (form, goal) => {
    const title = form.elements.step.value.trim();
    if (!title) return fieldError(form, 'step', 'Describe the step.');
    // A second step starts counting steps, which would drop a percentage that was set rather than counted.
    const second = goal.type === 'milestone' && goal.milestones.length === 1 && goal.status !== 'completed';
    const level = second ? handSet(goal) : null;
    const counted = stepCount(goal) * 50; // of the two steps there will be
    const add = () => {
      const box = $(`${formKey(form)} input`, sheet);
      if (box) box.value = '';
      // The first step comes from the main control, so it is confirmed and can be undone.
      const stepId = P27.newId('s');
      const saved = change(goal.id, (g, owner) => {
        g.milestones.push({ id: stepId, title, done: false, doneDate: null });
        if (level !== null) writeOverride(owner, g, null, false, 'Counting steps instead');
      }, form.dataset.slot !== 'list' || level !== null ? 'Step added' : undefined);
      // The first-step and next-step forms are gone once saved, so focus moves to the new step's box.
      (saved && form.dataset.slot !== 'list' ? $(`[data-act="toggleStep"][data-arg="${stepId}"]`, sheet) : $(`${formKey(form)} input`, sheet))?.focus();
    };
    if (!level) add(); // nothing set, or 0%: counting steps takes nothing away
    else {
      const worth = P27.goalPoints(goal, points(), today());
      const { source } = P27.completion(goal, today());
      const whose = source === 'agreed' ? `Agreed: ${P27.num(level)}%. Counting steps replaces it. `
        : source === 'carried' ? `${P27.num(level)}% came from your other phone. Counting steps replaces it. ` : '';
      ask({ title: 'Count steps instead?', body: `${whose}Your bar will go from ${P27.num(level)}% (${shortPts(worth)} points) to ${counted}%, then grow as you tick steps. Your small wins stay.`,
        buttons: [{ label: `Keep ${levelName(level).toLowerCase()}`, value: '' }, { label: 'Add step and count steps', value: 'ok', cls: 'primary' }] })
        .then((answer) => { if (answer === 'ok') add(); });
    }
    return false; // keep the quick sheet open for the next step
  },
  win: (form, goal) => {
    if (goal.status === 'completed' || viewing()) return false;
    const typed = form.elements.win.value.replace(/\s+/g, ' ').trim();
    // A second Enter or tap straight after a save finds the field empty. It is not another win.
    if (!typed && lastWin.goalId === goal.id && performance.now() - lastWin.at < DOUBLE_MS) return false;
    lastWin = { goalId: goal.id, at: performance.now() };
    const text = typed || 'Small win';
    change(goal.id, (g, owner) => {
      started(g);
      record(owner, g, 'progress', text, `win:${P27.newId('w')}`);
    }, uncounted(goal) ? 'Small win saved. How far along?' : 'Small win saved');
    if (!sheet.querySelector('form[data-form="win"]')?.contains(document.activeElement)) sheet.querySelector('form[data-form="win"] button')?.focus({ preventScroll: true });
    return false;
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
    if (!form.elements.agree.checked) return fieldError(form, 'agree', 'Tick this box first. Point values need everyone.');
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
      ui.more.advanced = true;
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
    Sync.propose(next).then((message) => {
      // The screen may have been redrawn while sending, so reset the form that is there now.
      if (!message) view.querySelector('form[data-form="propose"]')?.reset();
      render();
      toast(message || 'Proposal sent');
    });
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
    if (config.frequency === 'yearly') config.perYear = read('perYear', { required: true, min: 1, max: 365, whole: true }) || config.perYear;
    config.definition = f.definition.value.trim();
  } else if (template === 'golf') {
    config.target = read('golfTarget');
    config.baseline = read('golfBaseline');
  } else if (template === 'body') {
    for (const key of ['weight', 'fat']) config[key] = { target: read(`${key}Target`), tolerance: read(`${key}Tolerance`), baseline: read(`${key}Baseline`) };
  } else if (type === 'performance') {
    // A hidden box keeps the value the goal already has.
    const range = f.direction.value === 'range';
    Object.assign(config, { direction: f.direction.value, unit: f.perfUnit.value.trim(), tolerance: read('tolerance'), baseline: read('baseline'), ...(range ? { min: read('min'), max: read('max') } : { target: read('perfTarget') }) });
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
    title, description: f.description.value.trim(), difficulty: existing && P27.isBonus(existing) ? 'easy' : f.difficulty.value, category: f.category.value.trim(), type, config,
    startDate: f.startDate.value, deadline: f.deadline.value, health: f.health.checked,
    // An untouched box keeps the goal's current setting, which may have changed since the form opened.
    isPrivate: existing && f.isPrivate.checked === f.isPrivate.defaultChecked ? existing.isPrivate : f.isPrivate.checked,
  };
  if (existing) {
    const dateChanged = completedAt !== existing.completedAt;
    const kept = change(id, (g, owner) => {
      retype(g, type);
      Object.assign(g, fields, { completedAt });
      if (dateChanged) record(owner, g, 'completion', 'Completed', 'done', completedAt);
    }, 'Goal saved');
    if (!kept) return false;
    ui.dirty = false;
    ui.editing = false;
    render();
  } else {
    const kind = P27.addKind(profile()); // checked again now: another tab may have added one
    if (kind === 'full') return fieldError(form, 'title', `${BONUS_FULL} Archive one first.`);
    const goal = P27.newGoal(kind === 'bonus' ? { ...fields, id: P27.newId('bonus'), difficulty: 'easy' } : fields);
    goal.updatedAt = now();
    if (!commit(() => { profile().goals.push(goal); })) return false;
    ui.dirty = false;
    location.replace(`#/goal/${goal.id}`);
    report(kind === 'bonus' ? 'Bonus goal added' : 'Goal added');
  }
  return false;
}

/* After a swap: the new step's own swap button, else its circle. */
const focusStep = (itemId, act) => ($(`[data-act="${act}"][data-id="${itemId}"]`, view) || $(`[data-act="tickStep"][data-id="${itemId}"]`, view))?.focus();

/* Leaving "Your step" empty closes it. */
function closeStepField(focusButton) {
  ui.addingStep = false;
  render();
  if (focusButton) $('#add-step')?.focus();
}
document.addEventListener('mousedown', (event) => { // keep the field focused while "Add" is pressed
  if (event.target.closest('form[data-form="ownStep"] button')) event.preventDefault();
});
document.addEventListener('focusout', (event) => {
  const form = event.target.closest?.('form[data-form="ownStep"]');
  if (!form) return;
  const input = form.elements.own;
  // Waits out the tap that moved focus, and ignores a redraw or a switch to another app.
  setTimeout(() => { if (input.isConnected && ui.addingStep && !input.value.trim() && !form.contains(document.activeElement)) closeStepField(false); }, 200);
});

/* ---------- Events ---------- */

document.addEventListener('click', (event) => {
  document.querySelectorAll('details.menu[open]').forEach((menu) => { if (!menu.contains(event.target)) menu.removeAttribute('open'); });
  const el = event.target.closest('[data-act]');
  if (el && !el.disabled) {
    if (!sheet.contains(el)) opener = focusKey(el);
    ACTIONS[el.dataset.act](el, event);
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
    ui.closed = {}; // a match must not hide in a folded group
    $('#goal-list').innerHTML = goalList();
  }
  if (el.id === 'quick-search') {
    ui.quick.search = el.value;
    $('#quick-list').innerHTML = quickList();
  }
});

document.addEventListener('toggle', (event) => { // remember the open panel across re-renders
  if (event.target.classList?.contains('review-together')) ui.reviewOpen = event.target.open;
  if (event.target.classList?.contains('password')) ui.passwordOpen = event.target.open;
  if (event.target.dataset?.more) ui.more[event.target.dataset.more] = event.target.open;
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
  if (event.key === 'Enter' && event.repeat && event.target.closest?.('form[data-form="win"]')) event.preventDefault(); // a held key logs once
  if (event.key === 'Escape' && event.target.closest?.('form[data-form="ownStep"]')) {
    event.preventDefault();
    closeStepField(true);
  } else if (event.key === 'Escape') {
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

const PAGES = ['overview', 'goals', 'activity', 'settings', 'compete', 'photos'];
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
  const wasPerson = ui.person;
  ui.quick = null;
  ui.photo = null;
  ui.entryId = null;
  ui.calMonth = null;
  ui.dirty = false;
  ui.editing = !!ui.pendingEdit;
  ui.pendingEdit = false;
  if (page === 'goal' && goalId) {
    if (goalId !== ui.goalId) {
      ui.more.goal = ui.more.ideas = ui.more.edit = ui.more.starts = ui.more.level = false;
      ui.allWins = false;
      ui.breakUp = null;
      ui.kind = null;
    }
    ui.goalId = goalId;
    if (goalId !== 'new' && !findGoal(goalId)) { location.replace(`#/${ui.page}`); return; }
    if (!first) history.replaceState({ inApp: true }, '');
  } else {
    ui.goalId = null;
    ui.page = PAGES.includes(page) ? page : 'overview';
    ui.person = null;
    if (ui.page === 'compete' && goalId) {
      // My own goals live on Goals; an unknown id is just the leaderboard.
      if (goalId === state.activeProfileId) { location.replace('#/goals'); return; }
      if (!P27.PERSON_IDS.includes(goalId)) { location.replace('#/compete'); return; }
      ui.person = goalId;
      if (goalId !== wasPerson) Object.keys(ui.closed).filter((k) => k.startsWith('person-')).forEach((k) => delete ui.closed[k]);
      if (!wasPerson && wasPage === 'compete') ui.boardFrom = { id: goalId, scroll: window.scrollY };
    }
    ui.more.goal = ui.more.ideas = ui.more.edit = ui.more.starts = ui.more.level = false;
    ui.allWins = false;
    ui.breakUp = null;
    ui.kind = null;
    if (ui.page !== wasPage) {
      ui.more = {};
      ui.limit = 10;
      if (ui.page !== 'photos') Object.assign(ui, { photosOf: null, photosPage: null, collageOpen: false });
    }
    if (ui.pendingMore) ui.more[ui.pendingMore] = true;
    ui.pendingMore = null;
    ui.addingStep = false;
    ui.reorder = false;
    ui.importError = '';
    ui.authError = '';
    ui.passwordNote = '';
  }
  render();
  if (!ui.goalId && (ui.page !== wasPage || ui.person !== wasPerson)) {
    // Coming back from a person, return to the row that opened them.
    const from = ui.page === 'compete' && !ui.person && wasPerson && ui.boardFrom?.id === wasPerson ? ui.boardFrom : null;
    window.scrollTo(0, from ? from.scroll : 0);
    ((from && $(`a[href="#/compete/${from.id}"]`, view)) || $('h1', view))?.focus({ preventScroll: true });
  }
  showFocus();
}

/* Focus what an action asked for, opening any "More" around it. */
function showFocus() {
  const el = ui.focus && $(ui.focus, sheet.open ? sheet : view);
  ui.focus = null;
  if (!el) return;
  openAround(el);
  el.focus();
  el.scrollIntoView({ block: 'center' });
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
  Photos.init({
    me: () => state.activeProfileId,
    goals: goalsOf,
    changed: () => { if (ui.photo && !Photos.get(ui.photo)) ui.photo = null; syncChanged(); },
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
