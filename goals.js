/* PROJECT 2027: data model, dates, calculations and validation.
   Pure functions only: no DOM and no storage in this file. */
'use strict';

const P27 = (() => {
  const SCHEMA_VERSION = 7;
  const APP_ID = 'project-2027';
  const YEAR_START = '2027-01-01';
  const YEAR_END = '2027-12-31';
  const DIFFICULTIES = ['easy', 'medium', 'hard'];
  const TYPES = ['completion', 'numerical', 'habit', 'milestone', 'performance'];
  const STATUSES = ['not_started', 'in_progress', 'completed'];
  const DIRECTIONS = ['lower', 'higher', 'atmost', 'exact', 'range'];
  const DEFAULT_POINTS = { easy: 30, medium: 50, hard: 100 };
  /* A "now and then" habit has no number to reach. Each day done adds `perDay` percent, up to `cap`
     while the year is running; from Dec 31, `fullDays` or more days make it 100. */
  const NOW_AND_THEN = { perDay: 10, cap: 90, fullDays: 3 };
  // The people in the competition, in order. The database uses the same ids.
  const PEOPLE = [{ id: 'p1', name: 'Parker' }, { id: 'p2', name: 'Chloe' }, { id: 'p3', name: 'Mom' }, { id: 'p4', name: 'Dad' }];
  const PERSON_IDS = PEOPLE.map((p) => p.id);
  const defaultName = (id) => PEOPLE.find((p) => p.id === id)?.name || '';
  // Bonus goals are ordinary easy goals whose id says so. Each person may have this many live.
  const BONUS_PREFIX = 'bonus_';
  const MAX_BONUS = 5;
  const REGULAR_LIMIT = 30; // with this many live regular goals, a new goal is a bonus goal
  const isBonus = (goal) => String(goal.id).startsWith(BONUS_PREFIX);
  // Types whose completion percentage may be set by hand (or agreed in a group review).
  const MANUAL_TYPES = ['completion', 'milestone', 'habit'];
  const MAX_POINTS = 1000; // highest value Settings accepts for one goal
  // A template adds special tracking, and only applies while the goal keeps its matching type.
  const TEMPLATE_TYPE = { books: 'numerical', coaches: 'numerical', golfers: 'numerical', money: 'numerical', golf: 'performance', body: 'performance', loan: 'numerical', practice: 'milestone' };

  /* ---------- Dates: calendar days as 'YYYY-MM-DD' strings, local time ---------- */

  const pad = (n) => String(n).padStart(2, '0');
  const localDay = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  // Day arithmetic runs on a UTC day count, so daylight saving cannot add or drop a day.
  const dayNum = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };
  const fromNum = (n) => new Date(n * 86400000).toISOString().slice(0, 10); // safe: n is a UTC day count, not a local time
  const addDays = (s, n) => fromNum(dayNum(s) + n);
  const weekday = (s) => (((dayNum(s) + 3) % 7) + 7) % 7; // Monday = 0
  const weekStart = (s) => addDays(s, -weekday(s));
  const isDay = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && s >= '2000-01-01' && s <= '2100-12-31' && fromNum(dayNum(s)) === s;
  const isMonth = (s) => typeof s === 'string' && /^\d{4}-\d{2}$/.test(s) && isDay(`${s}-01`);
  const formatDay = (s, options = { month: 'short', day: 'numeric', year: 'numeric' }) =>
    new Date(dayNum(s) * 86400000).toLocaleDateString('en-US', { ...options, timeZone: 'UTC' });

  function yearInfo(today) {
    const before = today < YEAR_START;
    const after = today > YEAR_END;
    const dayOfYear = before ? 0 : after ? 365 : dayNum(today) - dayNum(YEAR_START) + 1;
    return {
      before,
      after,
      elapsed: (dayOfYear / 365) * 100,
      daysLeft: Math.max(0, dayNum(YEAR_END) - dayNum(today)),
      startsIn: before ? dayNum(YEAR_START) - dayNum(today) : 0,
    };
  }

  /* ---------- Factories ----------
     No starter goals live here: they are in private-setup/, which is never uploaded. */

  let idCounter = 0;
  const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${(idCounter++).toString(36)}${Math.random().toString(36).slice(2, 7)}`;

  const DEFAULT_PER_YEAR = 6; // a "few times this year" habit

  const metricConfig = (target = null, tolerance = null) => ({ target, tolerance, baseline: null });

  function newGoal(fields = {}) {
    const { config, ...rest } = fields;
    return {
      id: newId('g'), title: '', description: '', difficulty: 'easy', category: '', type: 'completion', template: '',
      status: 'not_started', completedAt: null, startDate: '', deadline: '',
      pinned: false, isPrivate: false, archived: false, health: false, notes: '',
      createdAt: new Date().toISOString(), updatedAt: null,
      config: {
        unit: '', target: null, target2: null, direction: 'higher', baseline: null, tolerance: null, min: null, max: null,
        frequency: 'daily', perWeek: 1, perYear: DEFAULT_PER_YEAR, definition: '', weight: metricConfig(), fat: metricConfig(), ...config,
      },
      log: [], checkins: [], measurements: [], rounds: [], income: [],
      money: { manual: null, netStart: null, netCurrent: null, history: [] },
      milestones: [],
      overrides: [], // dated manual percentages: {date, at, pct|null, agreed}
      ...rest,
    };
  }

  const noSteps = () => ({ day: '', items: [], goals: [], ideas: [] });
  const newProfile = (id, name, goals) => ({ id, name, goals, activity: [], reviews: {}, steps: noSteps(), corrected: [] });
  /* For a goal from an older source (server starters), which lacks newer settings. */
  /* Starter goals the owner gave a new kind, by person and id: the type and frequency each started as.
     The first person's E04 became 24 times a year; the others here became "now and then". */
  const STARTED_AS = {
    [PERSON_IDS[0]]: { E04: ['habit', 'weekly'], M10: ['habit', 'weekly'], M07: ['milestone', 'daily'] },
    [PERSON_IDS[1]]: { C_E02: ['habit', 'weekly'], C_E03: ['habit', 'daily'], C_M08: ['habit', 'weekly'], C_M03: ['milestone', 'daily'] },
    [PERSON_IDS[2]]: { MOM_E04: ['habit', 'daily'], MOM_E08: ['habit', 'weekly'], MOM_E10: ['habit', 'weekly'], MOM_M10: ['milestone', 'daily'], MOM_M04: ['milestone', 'daily'] },
    [PERSON_IDS[3]]: { DAD_E05: ['habit', 'daily'], DAD_E03: ['milestone', 'daily'], DAD_E09: ['milestone', 'daily'], DAD_E10: ['habit', 'daily'] },
  };
  /* Applied only while a goal is still the kind it started as, and only to older data or a server
     starter, so a later change stays. A project is left alone once it holds steps, a percentage or a
     completion (on this device, or in the synced row a takeover brings). */
  function retune(personId, goal, row) {
    const goals = Object.hasOwn(STARTED_AS, personId) ? STARTED_AS[personId] : {};
    if (!Object.hasOwn(goals, goal.id)) return;
    const [type, frequency] = goals[goal.id];
    const c = goal.config;
    if (goal.type !== type || goal.template !== '' || c.frequency !== frequency || c.perWeek !== 1) return;
    if (goal.id === 'E04') {
      c.frequency = 'yearly';
      c.perYear = 24;
      return;
    }
    if (type === 'milestone') {
      if (goal.status === 'completed' || goal.milestones?.length || (latest(goal.overrides || [])?.pct ?? null) !== null) return;
      if (row && (row.status === 'completed' || Number(row.pct) > 0)) return;
      goal.type = 'habit';
    }
    c.frequency = 'occasional';
  }
  /* For a goal from an older source (server starters), which lacks newer settings. `personId` is given
     only for a starter. */
  const upgradeGoal = (goal, personId, row) => {
    const next = { ...goal, config: { perYear: DEFAULT_PER_YEAR, ...goal.config } };
    retune(personId, next, row);
    return next;
  };

  const freshState = () => ({
    app: APP_ID,
    schemaVersion: SCHEMA_VERSION,
    activeProfileId: PERSON_IDS[0],
    profiles: PEOPLE.map(({ id, name }) => newProfile(id, name, [])),
    settings: { points: { ...DEFAULT_POINTS }, goalsView: 'list', lastExport: null },
  });

  /* ---------- Calculations ---------- */

  const templateOf = (goal) => (TEMPLATE_TYPE[goal.template] === goal.type ? goal.template : '');
  const latestFirst = (a, b) => b.date.localeCompare(a.date) || b.at.localeCompare(a.at);
  const latest = (entries) => [...entries].sort(latestFirst)[0] || null;
  const clamp = (n) => Math.max(0, Math.min(100, n));
  const num = (n, digits = 2) => n.toLocaleString('en-US', { maximumFractionDigits: digits });
  const money = (n) => `${n < 0 ? '-' : ''}$${num(Math.abs(n))}`;

  // Golfer counts are per month, so the latest month wins there; other counts go by date.
  function currentEntry(goal) {
    if (templateOf(goal) !== 'golfers') return latest(goal.log);
    return latest(goal.log.map((e) => ({ ...e, date: e.month || e.date.slice(0, 7), entryDate: e.date })));
  }

  const earnings = (goal) => (goal.income.length
    ? goal.income.reduce((sum, e) => sum + Math.round(e.amount * 100), 0) / 100
    : goal.money.manual);

  const roundsIn2027 = (goal) => goal.rounds.filter((r) => r.date >= YEAR_START && r.date <= YEAR_END);
  function scoringAverage(goal) {
    const rounds = roundsIn2027(goal);
    return rounds.length ? rounds.reduce((sum, r) => sum + r.score, 0) / rounds.length : null;
  }

  // One decimal, unless that would hide which side of the target the true value is on (71.96 shows as 71.96, not 72.0).
  function formatAverage(value, target) {
    const short = value.toFixed(1);
    if (target === null || value === target || Number(short) !== target) return short;
    // The tiny nudge absorbs floating-point noise (71.96 * 100 is 7195.999...).
    return ((value < target ? Math.floor(value * 100 + 1e-7) : Math.ceil(value * 100 - 1e-7)) / 100).toFixed(2);
  }

  /* How far a value is from the target. 0 means on target.
     `strict` means the value has to beat the target, not just equal it. */
  function distance(value, rule, strict) {
    const { direction, target, tolerance, min, max } = rule;
    if (direction === 'range') {
      if (min === null || max === null) return null;
      return Math.max(min - value, value - max, 0);
    }
    if (target === null) return null;
    if (direction === 'exact') return Math.max(Math.abs(value - target) - (tolerance || 0), 0);
    const gap = direction === 'higher' ? target - value : value - target;
    if (direction !== 'atmost' && strict && gap === 0) return Number.MIN_VALUE;
    return Math.max(gap, 0);
  }

  /* Progress toward a performance target: {pct|null, reached, inTargetFromStart} */
  function measure(current, baseline, rule, strict = false) {
    const now = current === null ? null : distance(current, rule, strict);
    const reached = now === 0;
    if (now === null || baseline === null) return { pct: null, reached, baselineInTarget: false };
    const start = distance(baseline, rule, strict);
    if (start === 0) return { pct: null, reached, baselineInTarget: true };
    const linear = rule.direction === 'lower' || rule.direction === 'higher';
    if (linear && baseline === rule.target) return { pct: null, reached, baselineInTarget: false }; // nothing to measure from
    let pct;
    if (linear) pct = ((baseline - current) / (baseline - rule.target)) * 100;
    else pct = (1 - now / start) * 100;
    if (!reached) pct = Math.min(pct, 99.99);
    return { pct: clamp(pct), reached, baselineInTarget: false };
  }

  function targetText(rule, unit = '') {
    const u = unit ? (unit === '%' ? '%' : ` ${unit}`) : '';
    const { direction, target, tolerance, min, max } = rule;
    if (direction === 'range') return min === null || max === null ? 'Not set' : `${num(min)} to ${num(max)}${u}`;
    if (target === null) return 'Not set';
    if (direction === 'exact') return `${num(target)}${tolerance ? ` ± ${num(tolerance)}` : ''}${u}`;
    return `${{ lower: 'Lower is better: ', higher: 'Higher is better: ', atmost: 'At most ' }[direction]}${num(target)}${u}`;
  }

  const bodyMetrics = (goal) => ['weight', 'fat'].map((key) => {
    const config = goal.config[key];
    const entry = latest(goal.measurements.filter((m) => m.metric === key));
    const current = entry ? entry.value : null;
    const rule = { direction: 'exact', target: config.target, tolerance: config.tolerance };
    return {
      key, current, baseline: config.baseline, rule,
      label: key === 'weight' ? 'Weight' : 'Body fat',
      unit: key === 'weight' ? 'lb' : '%',
      ...measure(current, config.baseline, rule),
    };
  });

  const hasCheckins = (goal) => goal.type === 'habit' || templateOf(goal) === 'practice';
  const isDollars = (goal) => goal.type === 'numerical' && (['money', 'loan'].includes(templateOf(goal)) || goal.config.unit === 'dollars');

  /* Habit periods are days (daily) or Monday-to-Sunday weeks (weekly), counted from
     Jan 1 2027 (or a later start date) through today. An unfinished day or week is
     only counted once it is met, so it never breaks a streak. A yearly habit ("a few
     times this year") has no periods: only its count of days checked off. */
  function habitStats(goal, today) {
    const start = goal.startDate > YEAR_START ? goal.startDate : YEAR_START;
    const end = today > YEAR_END ? YEAR_END : today;
    const done = new Set(goal.checkins);
    const isWeekly = goal.config.frequency === 'weekly';
    const stats = { current: 0, longest: 0, consistency: null, met: 0, periods: 0, weekly: isWeekly, weekCount: 0, weekNeed: goal.config.perWeek };

    // Count this week's check-ins inside 2027; a partial first or last week needs no more days than it has.
    const week = (monday) => {
      let count = 0;
      let available = 0;
      for (let i = 0; i < 7; i++) {
        const day = addDays(monday, i);
        if (day < start || day > YEAR_END) continue;
        available++;
        if (done.has(day)) count++;
      }
      return { count, need: Math.min(goal.config.perWeek, available || goal.config.perWeek) };
    };
    const thisWeek = week(weekStart(today));
    stats.weekCount = thisWeek.count;
    stats.weekNeed = thisWeek.need;

    const { frequency } = goal.config;
    if (frequency === 'yearly' || frequency === 'occasional') {
      const count = [...done].filter((d) => d >= start && d <= end).length;
      return frequency === 'yearly' ? { ...stats, yearly: true, yearCount: count, yearNeed: goal.config.perYear }
        : { ...stats, occasional: true, dayCount: count };
    }
    if (end < start) return stats;
    let run = 0;
    const add = (met, unfinished) => {
      if (unfinished && !met) return;
      stats.periods++;
      if (met) { stats.met++; run++; } else run = 0;
      stats.longest = Math.max(stats.longest, run);
      stats.current = run;
    };
    if (isWeekly) {
      for (let monday = weekStart(start); monday <= end; monday = addDays(monday, 7)) {
        const { count, need } = week(monday);
        const lastDay = addDays(monday, 6) > YEAR_END ? YEAR_END : addDays(monday, 6);
        add(count >= need, lastDay >= today);
      }
    } else {
      for (let day = start; day <= end; day = addDays(day, 1)) add(done.has(day), day === today);
    }
    stats.consistency = stats.periods ? (stats.met / stats.periods) * 100 : null;
    return stats;
  }

  /* ---------- Scoring ----------
     completion() is the one place that decides how complete a goal is (0 to 100).
     Points, totals, the competition page and the monthly comparison all come from it.
     It depends on the date (a "now and then" goal fills at the year's end), so every function on the way
     takes the day asked about. There is no clock here, and a missing day is an error, never a guess. */

  const needDay = (day) => { if (!isDay(day)) throw new Error(`A date is needed to score a goal, not ${day}`); return day; };
  const isNowAndThen = (goal) => goal.type === 'habit' && goal.config.frequency === 'occasional';

  /* Share of ALL habit periods in the year that were met, so an early perfect run stays small. */
  function habitShare(goal, day) {
    needDay(day);
    const start = goal.startDate > YEAR_START ? goal.startDate : YEAR_START;
    if (start > YEAR_END) return 0;
    const done = new Set(goal.checkins.filter((d) => d >= start && d <= YEAR_END));
    if (goal.config.frequency === 'occasional') {
      const { perDay, cap, fullDays } = NOW_AND_THEN;
      return day >= YEAR_END && done.size >= fullDays ? 100 : Math.min(cap, done.size * perDay);
    }
    if (goal.config.frequency === 'yearly') return Math.min(100, (done.size / goal.config.perYear) * 100);
    if (goal.config.frequency !== 'weekly') return (done.size / (dayNum(YEAR_END) - dayNum(start) + 1)) * 100;
    let met = 0;
    let periods = 0;
    for (let monday = weekStart(start); monday <= YEAR_END; monday = addDays(monday, 7)) {
      let count = 0;
      let available = 0;
      for (let i = 0; i < 7; i++) {
        const day = addDays(monday, i);
        if (day < start || day > YEAR_END) continue;
        available++;
        if (done.has(day)) count++;
      }
      periods++;
      if (count >= Math.min(goal.config.perWeek, available)) met++;
    }
    return (met / periods) * 100;
  }

  /* A goal as it stood at the end of `day`, rebuilt from its dated records. Nothing is stored. */
  function asOf(goal, day) {
    const upTo = (list) => list.filter((e) => e.date <= day);
    const done = goal.status === 'completed' && goal.completedAt <= day;
    const total = latest(upTo(goal.money.history));
    const golfers = templateOf(goal) === 'golfers';
    return {
      ...goal,
      status: done || goal.status !== 'completed' ? goal.status : 'in_progress',
      completedAt: done ? goal.completedAt : null,
      log: goal.log.filter((e) => (golfers ? (e.month || e.date.slice(0, 7)) <= day.slice(0, 7) : e.date <= day)),
      checkins: goal.checkins.filter((d) => d <= day),
      measurements: upTo(goal.measurements),
      rounds: upTo(goal.rounds),
      income: upTo(goal.income),
      money: { ...goal.money, manual: total ? total.value : null },
      milestones: goal.milestones.map((m) => ({ ...m, done: m.done && m.doneDate !== null && m.doneDate <= day })),
      overrides: upTo(goal.overrides),
    };
  }

  /* The percentage worked out from the goal's own records, ignoring manual values and completion. */
  function calculated(goal, day) {
    const template = templateOf(goal);
    const none = (note = '') => ({ pct: 0, note });
    // Below the target, rounding must never produce 100.
    const share = (pct, full) => ({ pct: full ? 100 : Math.min(clamp(pct), 99.99), note: '' });
    if (goal.type === 'completion') return none();
    if (goal.type === 'milestone') {
      // Steps count from two up: one tick on a single step must not give everything. Ticks never reach 100.
      const count = goal.milestones.filter((m) => m.done).length;
      return count && goal.milestones.length > 1 ? share((count / goal.milestones.length) * 100, false) : none();
    }
    if (goal.type === 'habit') {
      const pct = habitShare(goal, day);
      return share(pct, pct >= 100);
    }
    if (goal.type === 'numerical') {
      const entry = currentEntry(goal);
      if (template === 'loan') {
        const start = goal.config.baseline;
        if (!(start > 0)) return none('Add the starting balance to earn points.');
        return entry ? share(((start - entry.value) / start) * 100, entry.value === 0) : none();
      }
      const target = goal.config.target;
      const value = template === 'money' ? earnings(goal) : entry ? entry.value : null;
      return value !== null && target > 0 ? share((value / target) * 100, value >= target) : none();
    }
    // performance
    if (template === 'body') {
      const metrics = bodyMetrics(goal);
      // A metric that started in target is left out while it stays there; anything missing counts 0.
      const counted = metrics.filter((m) => !(m.baselineInTarget && m.reached));
      if (!counted.length) return none('Both starting values are already in target, so this stays at 0% until you log them and mark it complete.');
      const sum = counted.reduce((total, m) => total + (m.pct ?? 0), 0);
      const notes = metrics.map((m) => {
        if (m.baseline === null || m.current === null) return `${m.label}: counts as 0% until it has a starting value and an entry.`;
        if (!m.baselineInTarget) return '';
        return m.reached ? `${m.label}: started in target, so it is left out of the average while it stays there.` : `${m.label}: started in target and has left it, so it counts as 0%.`;
      }).filter(Boolean);
      return { ...share(sum / counted.length, counted.every((m) => m.pct === 100)), note: notes.join(' ') };
    }
    const result = trackedPerformance(goal);
    // Judged on the starting value alone, so the explanation shows before anything is logged.
    const start = goal.config.baseline;
    if (start !== null && measure(start, start, goal.config, template === 'golf').baselineInTarget) return none('Your starting value is already in target, so this stays at 0% until you log a number and mark it complete.');
    if (start === null) return none('Add a starting value to earn points.');
    if (result.value === null) return none('Log an entry to earn points.');
    return result.pct === null ? none('The starting value leaves nothing to measure progress from.') : share(result.pct, result.pct >= 100);
  }

  /* A count or measurement that has a target its records do not meet. False with no target to judge by. */
  function shortOfTarget(goal) {
    const template = templateOf(goal);
    const c = goal.config;
    if (goal.type === 'numerical') {
      const entry = currentEntry(goal);
      // A loan's target is a zero balance; with no starting balance, only a balance still owed counts against it.
      if (template === 'loan') return c.baseline > 0 ? !(entry && entry.value === 0) : !!entry && entry.value > 0;
      const value = template === 'money' ? earnings(goal) : entry ? entry.value : null;
      return c.target > 0 && (value === null || value < c.target);
    }
    if (goal.type !== 'performance') return false;
    if (template === 'body') return bodyMetrics(goal).some((m) => m.rule.target !== null && !m.reached);
    if (template === 'golf') return c.target !== null && !measure(scoringAverage(goal), null, c, true).reached;
    const hasTarget = c.direction === 'range' ? c.min !== null && c.max !== null : c.target !== null;
    const entry = latest(goal.measurements.filter((m) => m.metric === 'main'));
    return hasTarget && !measure(entry ? entry.value : null, null, c).reached;
  }

  /* May this goal be marked complete on `day`? Never for unfinished counting, measuring or check-offs. */
  function finishable(goal, day) {
    needDay(day);
    const template = templateOf(goal);
    if (goal.type === 'habit') return habitShare(goal, day) >= 100;
    if (goal.type === 'numerical') {
      if (template === 'loan') return goal.config.baseline > 0 && currentEntry(goal)?.value === 0;
      return goal.config.target > 0 && !shortOfTarget(goal);
    }
    if (goal.type !== 'performance') return true;
    if (template === 'body') return bodyMetrics(goal).every((m) => m.reached);
    if (template === 'golf') return goal.config.target !== null && !shortOfTarget(goal);
    const c = goal.config;
    return (c.direction === 'range' ? c.min !== null && c.max !== null : c.target !== null) && !shortOfTarget(goal);
  }

  /* A completed count or measurement stands if its target is met now or was met on the day it was marked
     complete, so a later, worse entry takes nothing away. */
  const onCompletionDay = (goal) => asOf(goal, goal.completedAt);
  // A loan with no starting balance cannot be newly completed, but a zero balance still counts as paid.
  const metTarget = (goal, day) => (templateOf(goal) === 'loan' ? currentEntry(goal)?.value === 0 : finishable(goal, day));
  function stands(goal, day) {
    needDay(day);
    if (goal.type !== 'numerical' && goal.type !== 'performance') return finishable(goal, day);
    return metTarget(goal, day) || metTarget(onCompletionDay(goal), goal.completedAt);
  }
  /* Has a target, and missed it both now and on the completion day. A loan must show a zero balance by
     that day: with no starting balance, having no entry yet proves nothing. */
  const missedTarget = (goal) => shortOfTarget(goal)
    && (templateOf(goal) === 'loan' ? !metTarget(onCompletionDay(goal), goal.completedAt) : shortOfTarget(onCompletionDay(goal)));

  /* {pct 0..100, source: 'complete'|'manual'|'agreed'|'calculated', date, note} */
  function completion(goal, day) {
    needDay(day);
    const habit = goal.type === 'habit';
    if (goal.status === 'completed') {
      // A habit is only as complete as its check-offs, whatever its status says.
      if (!habit || habitShare(goal, day) >= 100) return { pct: 100, source: 'complete', date: goal.completedAt, note: '' };
      return { ...calculated(goal, day), source: 'calculated', date: null };
    }
    // A value carried over from another device applies to every tracking type; hand-set ones only to some.
    const manual = latest(goal.overrides);
    if (manual && manual.pct !== null && (manual.carried || (MANUAL_TYPES.includes(goal.type) && !(habit && manual.pct >= 100)))) {
      return { pct: manual.pct, source: manual.carried ? 'carried' : manual.agreed ? 'agreed' : 'manual', date: manual.date, note: '' };
    }
    return { ...calculated(goal, day), source: 'calculated', date: null };
  }

  /* A "now and then" goal whose own check-offs make it full on `day` (only from Dec 31). Such a goal
     is marked completed without being asked; a hand-set or carried value is never promoted. */
  function fullAtYearEnd(goal, day) {
    needDay(day);
    if (!isNowAndThen(goal) || day < YEAR_END) return false;
    const c = completion({ ...goal, status: 'in_progress' }, day);
    return c.source === 'calculated' && c.pct >= 100;
  }

  /* Never rounds up to 100. */
  const pctText = (pct) => (pct >= 100 ? '100%' : pct > 0 && pct < 1 ? '<1%' : `${Math.floor(pct + 1e-9)}%`);
  const pts = (n) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  /* Points are worked in cents so that displayed goal points always add up to displayed totals. */
  function goalCents(goal, points, day) {
    const worth = points[goal.difficulty];
    const { pct } = completion(goal, day);
    if (pct >= 100) return worth * 100;
    return Math.max(0, Math.min(Math.round(worth * pct), worth * 100 - 1));
  }
  const goalPoints = (goal, points, day) => goalCents(goal, points, day) / 100;

  /* Points are derived, never stored. Archived goals are left out of everything.
     Totals, completion and the difficulty buckets cover regular goals. Bonus goals are counted
     apart, and their points are added to `earned`, so a bonus never lowers a percentage. */
  function score(profile, points, day) {
    needDay(day);
    const goals = profile.goals.filter((g) => !g.archived);
    const blank = () => ({ total: 0, completed: 0, cents: 0, possible: 0, sum: 0 });
    const all = blank();
    const by = Object.fromEntries(DIFFICULTIES.map((d) => [d, blank()]));
    const bonus = { total: 0, completed: 0, cents: 0 };
    let inProgress = 0;
    for (const goal of goals) {
      const { pct } = completion(goal, day);
      const cents = goalCents(goal, points, day);
      const done = goal.status === 'completed';
      if (isBonus(goal)) {
        bonus.total++;
        bonus.cents += cents;
        if (done) bonus.completed++;
        continue;
      }
      if (!done && (goal.status === 'in_progress' || pct > 0)) inProgress++;
      for (const bucket of [all, by[goal.difficulty]]) {
        bucket.total++;
        bucket.possible += points[goal.difficulty];
        bucket.cents += cents;
        bucket.sum += pct;
        if (done) bucket.completed++;
      }
    }
    // pointsPct is a percentage of the regular points possible, never above 100.
    const close = ({ cents, sum, ...bucket }, extra = 0) => ({
      ...bucket,
      earned: (cents + extra) / 100,
      completion: bucket.total ? sum / bucket.total : 0, // plain average of goal percentages
      pointsPct: bucket.possible ? Math.min(100, (cents + extra) / bucket.possible) : 0,
    });
    return {
      ...close(all, bonus.cents), inProgress,
      by: Object.fromEntries(DIFFICULTIES.map((d) => [d, close(by[d])])),
      bonus: { total: bonus.total, completed: bonus.completed, earned: bonus.cents / 100 },
    };
  }

  /* What "Add goal" makes next: 'regular', 'bonus', or 'full' when both limits are reached. */
  function addKind(profile) {
    const live = profile.goals.filter((g) => !g.archived);
    if (live.filter((g) => !isBonus(g)).length < REGULAR_LIMIT) return 'regular';
    return live.filter(isBonus).length < MAX_BONUS ? 'bonus' : 'full';
  }
  const liveBonus = (goals) => goals.filter((g) => isBonus(g) && !g.archived);

  /* Leaderboard order. Ranked: anyone synced who has goals, most points first, compared in whole
     cents. Equal points share a place and the next one is skipped (1, 1, 3); ties keep the list's
     order. Everyone else is unranked, with no place. */
  function standings(people) {
    const counts = (s) => !s.waiting && s.total + s.bonus.total > 0;
    const ranked = people.filter(counts).map((s) => ({ ...s, cents: Math.round(s.earned * 100) })).sort((a, b) => b.cents - a.cents);
    for (const s of ranked) s.place = 1 + ranked.filter((o) => o.cents > s.cents).length;
    return { ranked, unranked: people.filter((s) => !counts(s)) };
  }

  const monthsSoFar = (today) => (today < YEAR_START ? 0 : today > YEAR_END ? 12 : Number(today.slice(5, 7)));
  const monthEnd = (i) => (i >= 11 ? YEAR_END : addDays(`2027-${pad(i + 2)}-01`, -1));

  /* Score at the end of each month of 2027, from dated records. Months not yet reached are null.
     The current month is everything recorded so far, so it matches the live total. */
  function monthly(profile, points, today) {
    return Array.from({ length: 12 }, (_, i) => {
      if (i >= monthsSoFar(today)) return null;
      const end = monthEnd(i);
      // A past month is scored as of its own last day, so year-end credit shows from December only.
      return end >= today ? score(profile, points, today) : score({ ...profile, goals: profile.goals.map((g) => asOf(g, end)) }, points, end);
    });
  }

  /* Everything the competition page may show about one profile, and nothing else.
     Private goals contribute numbers only: no title, value, measurement or note leaves this function.
     A future sync service would share exactly this object. */
  function summary(profile, points, today) {
    const live = profile.goals.filter((g) => !g.archived);
    const done = live.filter((g) => g.status === 'completed').sort((a, b) => b.completedAt.localeCompare(a.completedAt));
    return {
      id: profile.id,
      name: profile.name,
      ...score(profile, points, today),
      monthly: monthly(profile, points, today).map((m) => (m ? m.earned : null)),
      recent: done.slice(0, 5).map((g) => ({ title: g.isPrivate ? null : g.title, date: g.completedAt })),
      reviewable: live.filter((g) => !g.isPrivate && MANUAL_TYPES.includes(g.type) && g.status !== 'completed').map((g) => {
        const { pct, source, date } = completion(g, today);
        return { id: g.id, title: g.title, pct, source, date };
      }),
    };
  }

  /* ---------- Sync: what leaves the device, and what comes back ----------
     Every field sent is named here. Nothing is copied and then deleted, so a new
     data field stays on the device until someone adds it on purpose. */

  const totalsOf = (s) => ({ total: s.total, completed: s.completed, earned: s.earned, possible: s.possible, completion: s.completion, pointsPct: s.pointsPct });

  function syncPayload(profile, points, today) {
    const shared = summary(profile, points, today);
    return {
      name: shared.name,
      points: { easy: points.easy, medium: points.medium, hard: points.hard },
      totals: {
        ...totalsOf(shared),
        inProgress: shared.inProgress,
        bonus: { total: shared.bonus.total, completed: shared.bonus.completed, earned: shared.bonus.earned },
        by: Object.fromEntries(DIFFICULTIES.map((d) => [d, totalsOf(shared.by[d])])),
        monthly: shared.monthly,
      },
      goals: profile.goals.map((g, position) => ({
        id: g.id,
        difficulty: g.difficulty,
        private: g.isPrivate,
        archived: g.archived,
        position,
        status: g.status,
        completedOn: g.completedAt,
        pct: completion(g, today).pct,
        points: goalPoints(g, points, today),
        ...(g.isPrivate ? {} : { title: g.title }),
      })),
    };
  }

  /* Never used: nothing has been added to this profile. */
  const untouched = (profile) => !profile.goals.length && !profile.activity.length && !Object.keys(profile.reviews).length;

  /* Anything recorded that a copy from the server must not replace. Being "In progress" alone
     is not a record: a small win or an undone tick leaves that, with no percentage behind it. */
  const hasProgress = (g) => g.status === 'completed'
    || [g.log, g.checkins, g.measurements, g.rounds, g.income, g.money.history].some((list) => list.length > 0)
    || g.milestones.some((m) => m.done)
    || g.money.manual !== null || g.money.netCurrent !== null
    || (latest(g.overrides)?.pct ?? null) !== null; // a value set and later cleared is not a record

  const share = (v) => (Number.isFinite(Number(v)) ? clamp(Number(v)) : 0);

  const UNKNOWN = 'Private goal'; // stands in for a title this device has never seen

  /* Combine this device's profile with the synced rows, for a device taking over.
     Goals with recorded progress stay as they are. Others take the synced status,
     with the percentage carried as a dated value; "In progress" here is never turned
     back into "Not started". Missing goals are added.
     Either way, a goal private on either side stays private. */
  function mergeSynced(profile, rows, starters, day) {
    const local = new Map(profile.goals.map((g) => [g.id, g]));
    const starter = new Map(starters.map((g) => [g.id, g]));
    const at = new Date().toISOString();
    const synced = [...rows].sort((a, b) => a.position - b.position).map((row) => {
      const mine = local.get(row.id);
      if (mine && hasProgress(mine)) return row.private && !mine.isPrivate ? { ...mine, isPrivate: true } : mine;
      const known = starter.get(row.id);
      const goal = upgradeGoal(JSON.parse(JSON.stringify(mine || known || newGoal({ id: row.id }))), mine ? undefined : profile.id, row);
      // A title typed here for a private goal is kept, even if the synced copy still shows an older one.
      const ownTitle = mine?.isPrivate && mine.title !== UNKNOWN;
      const title = !ownTitle && !row.private && row.title ? row.title : goal.title || UNKNOWN;
      let done = row.status === 'completed' && isDay(row.completedOn);
      let pct = share(row.pct);
      let started = row.status === 'in_progress' || mine?.status === 'in_progress';
      // A habit's check-offs stay on the old phone, so it never arrives as completed. A full value
      // from before 2027 cannot be real; a later one is carried, with the warning that says so.
      if (goal.type === 'habit' && (done || pct >= 100)) {
        pct = (done ? row.completedOn : day) < YEAR_START ? 0 : 100;
        done = false;
        started = true;
      }
      Object.assign(goal, {
        title,
        difficulty: isBonus(goal) ? 'easy' : DIFFICULTIES.includes(row.difficulty) ? row.difficulty : goal.difficulty,
        isPrivate: !!row.private || !!mine?.isPrivate,
        archived: !!row.archived,
        status: done ? 'completed' : started ? 'in_progress' : 'not_started',
        completedAt: done ? row.completedOn : null,
      });
      goal.overrides = !done && pct > 0 ? [{ date: day, at, pct, agreed: false, carried: true }] : [];
      return goal;
    });
    const sent = new Set(rows.map((r) => r.id));
    return { ...profile, goals: capBonus(synced.concat(profile.goals.filter((g) => !sent.has(g.id)))) };
  }

  /* When joining two copies would leave more live bonus goals than allowed, the extra ones are
     archived, never deleted: completed ones are kept first, then ones with progress. */
  function capBonus(goals) {
    const live = liveBonus(goals);
    if (live.length <= MAX_BONUS) return goals;
    const rank = (g) => (g.status === 'completed' ? 0 : hasProgress(g) ? 1 : 2);
    const keep = new Set([...live].sort((a, b) => rank(a) - rank(b)).slice(0, MAX_BONUS));
    return goals.map((g) => (isBonus(g) && !g.archived && !keep.has(g) ? { ...g, archived: true } : g));
  }

  /* For import: a goal already private on this device or in the synced copy stays private.
     Only the owner's own switch makes a goal public. */
  function keepPrivate(incoming, current, rows) {
    const mine = new Map(current.goals.map((g) => [g.id, g]));
    const hidden = new Set(rows.filter((r) => r.private).map((r) => r.id));
    let kept = 0;
    const goals = incoming.goals.map((g) => {
      const old = mine.get(g.id);
      if (!old?.isPrivate && !hidden.has(g.id)) return g;
      if (!g.isPrivate) kept++;
      const title = old?.isPrivate && g.title === UNKNOWN ? old.title : g.title;
      return { ...g, title, isPrivate: true };
    });
    return { profile: { ...incoming, goals }, kept };
  }

  /* Another person's goals as anyone may see them: built field by field, the name only when the goal
     is not private. From this device's copy while signed out, from the synced rows while signed in. */
  const publicGoals = (profile, points, day) => profile.goals.filter((g) => !g.archived).map((g) => ({
    id: g.id, title: g.isPrivate ? null : g.title, difficulty: g.difficulty, bonus: isBonus(g), status: g.status,
    completedOn: g.completedAt, pct: completion(g, day).pct, points: goalPoints(g, points, day),
  }));
  const publicRows = (rows) => rows.filter((r) => !r.archived).sort((a, b) => a.position - b.position).map((r) => ({
    id: String(r.id), title: r.private || !r.title ? null : String(r.title),
    difficulty: DIFFICULTIES.includes(r.difficulty) ? r.difficulty : 'easy', bonus: isBonus(r),
    status: STATUSES.includes(r.status) ? r.status : 'not_started',
    completedOn: isDay(r.completedOn) ? r.completedOn : null, pct: share(r.pct),
    points: Number.isFinite(Number(r.points)) ? Number(r.points) : 0,
  }));

  /* The comparison column for another person, built only from what the server let us read.
     Every value is forced to the expected kind before it reaches the screen. */
  function remoteSide(id, row, goals) {
    const t = row.totals || {};
    const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const bucket = (b = {}) => ({ total: n(b.total), completed: n(b.completed), earned: n(b.earned), possible: n(b.possible), completion: share(b.completion), pointsPct: share(b.pointsPct) });
    return {
      id,
      name: String(row.name || defaultName(id)).slice(0, 30),
      ...bucket(t),
      inProgress: n(t.inProgress),
      bonus: { total: n(t.bonus?.total), completed: n(t.bonus?.completed), earned: n(t.bonus?.earned) },
      by: Object.fromEntries(DIFFICULTIES.map((d) => [d, bucket(t.by?.[d])])),
      monthly: Array.from({ length: 12 }, (_, i) => (t.monthly?.[i] === null || t.monthly?.[i] === undefined ? null : n(t.monthly[i]))),
      recent: goals.filter((g) => g.status === 'completed' && !g.archived && isDay(g.completedOn))
        .sort((a, b) => b.completedOn.localeCompare(a.completedOn)).slice(0, 5)
        .map((g) => ({ title: g.private || !g.title ? null : String(g.title), date: g.completedOn })),
      reviewable: [],
    };
  }

  /* One summary per goal for rows, cards and banners: {pct|null, metric, reached} */
  function progress(goal, today) {
    const tracked = trackedProgress(goal, today);
    const { pct, source } = completion(goal, today);
    // A completion goal has no bar until something sets a percentage.
    return { ...tracked, pct: goal.type === 'completion' && source === 'calculated' ? null : pct, reached: tracked.reached || pct >= 100 };
  }

  function trackedPerformance(goal) {
    const rule = goal.config;
    if (templateOf(goal) === 'golf') {
      const average = scoringAverage(goal);
      const m = measure(average, rule.baseline, rule, true);
      return { pct: m.pct, reached: m.reached, baselineInTarget: m.baselineInTarget, value: average, metric: average === null ? '—' : `${formatAverage(average, rule.target)} avg` };
    }
    const entry = latest(goal.measurements.filter((x) => x.metric === 'main'));
    const value = entry ? entry.value : null;
    const m = measure(value, rule.baseline, rule);
    const unit = rule.unit ? (rule.unit === '%' ? '%' : ` ${rule.unit}`) : '';
    return { pct: m.pct, reached: m.reached, baselineInTarget: m.baselineInTarget, value, metric: value === null ? '—' : `${num(value)}${unit}` };
  }

  function trackedProgress(goal, today) {
    const template = templateOf(goal);
    const statusText = { not_started: 'Not started', in_progress: 'In progress', completed: 'Completed' }[goal.status];
    if (goal.type === 'completion') return { metric: statusText, reached: false };
    if (goal.type === 'milestone') {
      const total = goal.milestones.length;
      const count = goal.milestones.filter((m) => m.done).length;
      return { metric: total ? `${count} / ${total} steps` : 'No steps yet', reached: total > 0 && count === total };
    }
    if (goal.type === 'habit') {
      const s = habitStats(goal, today);
      return { metric: s.weekly ? `${s.weekCount} of ${s.weekNeed} this week` : `${s.current}-day streak`, reached: false };
    }
    if (goal.type === 'numerical') {
      const entry = currentEntry(goal);
      const value = template === 'money' ? earnings(goal) : entry ? entry.value : null;
      const show = (n) => (n === null ? '—' : isDollars(goal) ? money(n) : num(n));
      if (template === 'loan') return { value, metric: value === null ? '—' : `${money(value)} left`, reached: goal.config.baseline > 0 && value === 0 };
      const target = goal.config.target;
      return {
        metric: `${show(value)}${target === null ? '' : ` / ${show(target)}`}`,
        value,
        reached: value !== null && target !== null && value >= target,
      };
    }
    if (template === 'body') {
      const metrics = bodyMetrics(goal);
      return {
        metric: metrics.every((m) => m.current === null) ? '—' : metrics.map((m) => (m.current === null ? '—' : `${num(m.current)}${m.unit === '%' ? '%' : ' lb'}`)).join(' · '),
        reached: metrics.every((m) => m.reached),
      };
    }
    return trackedPerformance(goal);
  }

  /* ---------- Now and then: what to suggest today ----------
     Worked out from the date and check-offs before today, so nothing is stored or synced and ticking
     one does not reshuffle the day. Goals not done this week come first; the start moves on two places
     a day, so each gets a turn. */
  const SUGGESTIONS_A_DAY = 2;
  function suggestNowAndThen(profile, day) {
    if (needDay(day) < YEAR_START || day > YEAR_END) return [];
    const monday = weekStart(day);
    // One completed by today's check-off (Dec 31) stays where it was.
    const list = profile.goals.filter((g) => isNowAndThen(g) && !g.archived && g.startDate <= day
      && (g.status !== 'completed' || (g.completedAt === day && g.checkins.includes(day))));
    if (!list.length) return [];
    const from = ((dayNum(day) - dayNum(YEAR_START)) * SUGGESTIONS_A_DAY) % list.length;
    const doneThisWeek = (g) => Number(g.checkins.some((d) => d >= monday && d < day));
    return list.slice(from).concat(list.slice(0, from)).sort((a, b) => doneThisWeek(a) - doneThisWeek(b)).slice(0, SUGGESTIONS_A_DAY);
  }

  /* ---------- Steps for today ----------
     Kept on this device only: never in summary(), syncPayload(), Activity or points.
     profile.steps = { day, items, goals: when each was last suggested, ideas: when shown and whether ticked } */

  const MAX_STEPS = 5;
  const DAILY_PICKS = 3;
  const MAX_IDEA_HISTORY = 4000;

  const mix = (value) => { // a stable shuffle: the same text always gives the same number
    let h = 2166136261;
    for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 16777619);
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    return (h ^ (h >>> 13)) >>> 0;
  };
  const goalAlive = (goal) => !!goal && !goal.archived && goal.status !== 'completed';
  // Daily check-in habits are already in the Today list once 2027 starts.
  const canSuggest = (goal, day) => goalAlive(goal)
    && (!hasCheckins(goal) || day < YEAR_START || (goal.type === 'habit' && goal.config.frequency !== 'daily'));

  /* Today's list. A goal that is done, archived or deleted takes its unticked steps with it. */
  function todaysSteps(profile, day) {
    if (profile.steps.day !== day) return [];
    return profile.steps.items.filter((item) => item.kind === 'own' || item.done || goalAlive(profile.goals.find((g) => g.id === item.goalId)));
  }

  const ideaRecord = (steps, goalId, ideaId) => steps.ideas.find((r) => r.goalId === goalId && r.ideaId === ideaId);
  const suggestedOn = (steps, goalId) => steps.goals.find((r) => r.id === goalId)?.day || '';

  function markShown(steps, goalId, ideaId, day) {
    const goal = steps.goals.find((r) => r.id === goalId);
    if (goal) goal.day = day; else steps.goals.push({ id: goalId, day });
    const idea = ideaRecord(steps, goalId, ideaId);
    if (idea) idea.day = day; else steps.ideas.push({ goalId, ideaId, day, done: false });
  }

  function shownToday(profile, day) {
    const ids = new Set();
    const texts = new Set(profile.steps.day === day ? profile.steps.items.map((i) => i.text) : []);
    for (const record of profile.steps.ideas) {
      if (record.day !== day) continue;
      ids.add(record.ideaId);
      const goal = profile.goals.find((g) => g.id === record.goalId);
      const idea = goal && P27Ideas.forGoal(goal).find((i) => i.id === record.ideaId);
      if (idea) texts.add(idea.text);
    }
    return { ids, texts };
  }

  /* The goal's idea shown longest ago (never shown first). A ticked one-time idea never returns. */
  function nextIdea(steps, goal, shown) {
    const last = (idea) => ideaRecord(steps, goal.id, idea.id)?.day || '';
    return P27Ideas.forGoal(goal)
      .filter((i) => !(ideaRecord(steps, goal.id, i.id)?.done && !i.repeat) && !shown.ids.has(i.id) && !shown.texts.has(i.text))
      .sort((a, b) => last(a).localeCompare(last(b)))[0];
  }

  /* Waiting longest first; goals waiting equally long are shuffled by person and day. */
  const suggestOrder = (profile, day) => profile.goals.filter((g) => canSuggest(g, day))
    .sort((a, b) => suggestedOn(profile.steps, a.id).localeCompare(suggestedOn(profile.steps, b.id))
      || mix(`${a.id} ${profile.id} ${day}`) - mix(`${b.id} ${profile.id} ${day}`));

  const stepFrom = (goal, idea, kind) => ({ id: newId('s'), goalId: goal.id, ideaId: idea.id, text: idea.text, kind, done: false });

  /* New picks are due on a new day, or when a restore or takeover replaced every goal they came from. */
  function needsPicks(profile, day) {
    const { steps, goals } = profile;
    return steps.day !== day || (steps.items.length > 0 && steps.items.every((i) => i.goalId !== null && !goals.some((g) => g.id === i.goalId)));
  }

  /* Today's suggestions: different goals and topics, the goals waiting longest first; difficulty only
     breaks ties between equal waits. One pinned goal may lead the list, but not one whose topic a pin
     had on the previous list. Returns the new step data, or null if there is nothing. */
  function pickSteps(profile, day) {
    const known = new Set(profile.goals.map((g) => g.id));
    const next = {
      day, items: [],
      goals: profile.steps.goals.filter((r) => known.has(r.id)).map((r) => ({ ...r })),
      ideas: profile.steps.ideas.filter((r) => known.has(r.goalId)).map((r) => ({ ...r })),
    };
    const view = { ...profile, steps: next };
    const order = suggestOrder(view, day);
    const lastList = next.goals.reduce((latest, r) => (r.day < day && r.day > latest ? r.day : latest), '');
    const resting = new Set(profile.goals.filter((g) => g.pinned && lastList && suggestedOn(next, g.id) === lastList)
      .map((g) => P27Ideas.topicFor(g)));
    const picked = [];
    while (next.items.length < DAILY_PICKS) {
      const shown = shownToday(view, day);
      const fits = order
        .filter((g) => !picked.some((p) => p === g || (p.pinned && g.pinned) || P27Ideas.topicFor(p) === P27Ideas.topicFor(g)))
        .map((goal) => ({ goal, waited: suggestedOn(view.steps, goal.id), idea: nextIdea(next, goal, shown) }))
        .filter((f) => f.idea);
      if (!fits.length) break;
      const others = fits.filter((f) => !f.goal.pinned);
      // A resting pin is used only when nothing else can fill the place.
      const choice = fits.find((f) => f.goal.pinned && !resting.has(P27Ideas.topicFor(f.goal)))
        || others.find((f) => f.waited === others[0].waited && !picked.some((p) => p.difficulty === f.goal.difficulty))
        || others[0] || fits[0];
      picked.push(choice.goal);
      next.items.push(stepFrom(choice.goal, choice.idea, 'app'));
      markShown(next, choice.goal.id, choice.idea.id, day);
    }
    // Keep the history bounded: the oldest ideas that were never ticked go first.
    if (next.ideas.length > MAX_IDEA_HISTORY) {
      next.ideas = next.ideas.sort((a, b) => Number(b.done) - Number(a.done) || b.day.localeCompare(a.day)).slice(0, MAX_IDEA_HISTORY);
    }
    return next.items.length ? next : null;
  }

  /* What Swap would put in this step's place, or null. */
  function swapFor(profile, itemId, day) {
    const items = todaysSteps(profile, day);
    const item = items.find((i) => i.id === itemId);
    if (!item || item.done || item.kind === 'own') return null;
    const others = items.filter((i) => i !== item).map((i) => profile.goals.find((g) => g.id === i.goalId)).filter(Boolean);
    const shown = shownToday(profile, day);
    // Lower is better: a goal not on the list, then not this goal, a new topic, no second pinned goal.
    const rank = (g) => [others.includes(g), g.id === item.goalId, others.some((o) => P27Ideas.topicFor(o) === P27Ideas.topicFor(g)), g.pinned && others.some((o) => o.pinned)]
      .reduce((n, worse) => n * 2 + Number(worse), 0);
    return suggestOrder(profile, day)
      .sort((a, b) => rank(a) - rank(b))
      .map((goal) => ({ goal, idea: nextIdea(profile.steps, goal, shown) }))
      .find((f) => f.idea) || null;
  }

  /* Up to five ideas for one goal's screen. `item` is set for those already on today's list. */
  function ideasFor(profile, goal, day) {
    const listed = todaysSteps(profile, day).filter((i) => i.goalId === goal.id);
    return P27Ideas.forGoal(goal)
      .map((idea) => ({ ...idea, item: listed.find((i) => i.ideaId === idea.id) || null, ticked: !!ideaRecord(profile.steps, goal.id, idea.id)?.done }))
      .filter((i) => i.item || i.repeat || !i.ticked)
      .sort((a, b) => Number(!a.item && a.ticked) - Number(!b.item && b.ticked))
      .slice(0, 5);
  }

  /* The changes below alter `profile` and return what undoStep needs, or null if nothing was done. */
  function openDay(profile, day) {
    profile.steps.items = todaysSteps(profile, day);
    profile.steps.day = day;
    return profile.steps;
  }

  /* An own step or a chosen idea takes the lowest unticked suggestion's place, else goes last. */
  function placeStep(profile, day, added) {
    const steps = openDay(profile, day);
    if (steps.items.length >= MAX_STEPS) return null;
    let at = steps.items.map((i) => i.kind === 'app' && !i.done).lastIndexOf(true);
    const removed = at < 0 ? null : steps.items[at];
    if (at < 0) at = steps.items.length;
    steps.items.splice(at, removed ? 1 : 0, added);
    return { type: 'replace', day, added, removed, at };
  }

  const addOwnStep = (profile, day, words) => placeStep(profile, day, { id: newId('s'), goalId: null, ideaId: '', text: words, kind: 'own', done: false });

  function addIdeaStep(profile, day, goalId, ideaId) {
    const goal = profile.goals.find((g) => g.id === goalId);
    const idea = goalAlive(goal) && ideasFor(profile, goal, day).find((i) => i.id === ideaId && !i.item);
    const result = idea ? placeStep(profile, day, stepFrom(goal, idea, 'goal')) : null;
    if (result) markShown(profile.steps, goalId, ideaId, day);
    return result;
  }

  function swapStep(profile, day, itemId) {
    const fit = swapFor(profile, itemId, day);
    if (!fit) return null;
    const steps = openDay(profile, day);
    const at = steps.items.findIndex((i) => i.id === itemId);
    const removed = steps.items[at];
    const added = stepFrom(fit.goal, fit.idea, 'app');
    steps.items[at] = added;
    markShown(steps, fit.goal.id, fit.idea.id, day);
    return { type: 'replace', day, added, removed, at };
  }

  function setStepDone(steps, item, done) {
    item.done = done;
    if (item.goalId === null) return;
    const record = ideaRecord(steps, item.goalId, item.ideaId);
    if (record) record.done = done;
    else steps.ideas.push({ goalId: item.goalId, ideaId: item.ideaId, day: steps.day, done });
  }

  function tickStep(profile, day, itemId) {
    const steps = openDay(profile, day);
    const item = steps.items.find((i) => i.id === itemId);
    if (!item) return null;
    setStepDone(steps, item, !item.done);
    return { type: 'tick', day, id: itemId, done: item.done };
  }

  function dropStep(profile, day, itemId) {
    const steps = openDay(profile, day);
    const at = steps.items.findIndex((i) => i.id === itemId && i.kind === 'own');
    return at < 0 ? null : { type: 'drop', day, removed: steps.items.splice(at, 1)[0], at };
  }

  /* Reverses one change and nothing else. False when later changes make that impossible. */
  function undoStep(profile, day, change) {
    const { steps } = profile;
    if (change.day !== day || steps.day !== day) return false;
    if (change.type === 'tick') {
      const item = steps.items.find((i) => i.id === change.id);
      if (!item || item.done !== change.done) return false;
      setStepDone(steps, item, !change.done);
    } else if (change.type === 'replace') {
      const at = steps.items.findIndex((i) => i.id === change.added.id);
      if (at < 0 || steps.items[at].done) return false;
      if (change.removed && !steps.items.some((i) => i.id === change.removed.id)) steps.items[at] = change.removed;
      else steps.items.splice(at, 1);
    } else {
      if (steps.items.length >= MAX_STEPS || steps.items.some((i) => i.id === change.removed.id)) return false;
      steps.items.splice(change.at, 0, change.removed);
    }
    return true;
  }

  /* ---------- Validation ----------
     Each checker throws with the path of the first problem. Unknown keys are rejected,
     so nothing unexpected is ever stored. Used on load, on every save and on import. */

  const bad = (path, what) => { throw new Error(`${path || 'file'}: ${what}`); };
  const text = (max) => (v, p) => { if (typeof v !== 'string' || v.length > max) bad(p, `expected text up to ${max} characters`); };
  const number = (min, max) => (v, p) => { if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) bad(p, `expected a number from ${num(min)} to ${num(max)}`); };
  const integer = (min, max) => (v, p) => { number(min, max)(v, p); if (!Number.isInteger(v)) bad(p, 'expected a whole number'); };
  const bool = (v, p) => { if (typeof v !== 'boolean') bad(p, 'expected true or false'); };
  const oneOf = (...options) => (v, p) => { if (!options.includes(v)) bad(p, `expected one of ${options.map((o) => o || '(empty)').join(', ')}`); };
  const day = (v, p) => { if (!isDay(v)) bad(p, 'expected a date like 2027-03-01'); };
  const month = (v, p) => { if (!isMonth(v)) bad(p, 'expected a month like 2027-03'); };
  const optionalDay = (v, p) => { if (v !== '') day(v, p); };
  const stamp = (v, p) => { if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v) || Number.isNaN(Date.parse(v))) bad(p, 'expected a timestamp'); };
  const id = (v, p) => { if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(v) || v === 'new') bad(p, 'expected an ID'); };
  const nullable = (check) => (v, p) => { if (v !== null) check(v, p); };
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const object = (shape, optional = {}) => (v, p) => {
    if (!isObject(v)) bad(p, 'expected an object');
    for (const key of Object.keys(v)) if (!Object.hasOwn(shape, key) && !Object.hasOwn(optional, key)) bad(`${p}.${key}`, 'unknown field');
    for (const [key, check] of Object.entries(shape)) {
      if (!Object.hasOwn(v, key)) bad(`${p}.${key}`, 'is missing');
      check(v[key], `${p}.${key}`);
    }
    for (const [key, check] of Object.entries(optional)) if (Object.hasOwn(v, key)) check(v[key], `${p}.${key}`);
  };
  const list = (check, max, key = (item) => item.id) => (v, p) => {
    if (!Array.isArray(v) || v.length > max) bad(p, `expected a list of up to ${max} items`);
    const seen = new Set();
    v.forEach((item, i) => {
      check(item, `${p}[${i}]`);
      if (seen.has(key(item))) bad(`${p}[${i}]`, 'is a duplicate');
      seen.add(key(item));
    });
  };

  const BIG = 1e12;
  const amount = number(0, BIG);
  const signed = number(-BIG, BIG);
  const metric = object({ target: nullable(amount), tolerance: nullable(amount), baseline: nullable(amount) });
  const config = object({
    unit: text(30), target: nullable(amount), target2: nullable(amount), direction: oneOf(...DIRECTIONS),
    baseline: nullable(amount), tolerance: nullable(amount), min: nullable(amount), max: nullable(amount),
    frequency: oneOf('daily', 'weekly', 'yearly', 'occasional'), perWeek: integer(1, 7), perYear: integer(1, 365), definition: text(1000), weight: metric, fat: metric,
  });
  const goalShape = object({
    id, title: text(200), description: text(4000), difficulty: oneOf(...DIFFICULTIES), category: text(40),
    type: oneOf(...TYPES), template: oneOf('', ...Object.keys(TEMPLATE_TYPE)), status: oneOf(...STATUSES),
    completedAt: nullable(day), startDate: optionalDay, deadline: optionalDay,
    pinned: bool, isPrivate: bool, archived: bool, health: bool, notes: text(20000),
    createdAt: stamp, updatedAt: nullable(stamp), config,
    log: list(object({ id, date: day, at: stamp, value: amount }, { students: amount, month, note: text(200) }), 20000),
    checkins: list(day, 800, (d) => d),
    measurements: list(object({ id, date: day, at: stamp, value: amount, metric: oneOf('main', 'weight', 'fat') }), 20000),
    rounds: list(object({ id, date: day, at: stamp, tournament: text(120), course: text(120), score: integer(30, 200) }), 2000),
    income: list(object({ id, date: day, at: stamp, amount, source: text(120) }), 20000),
    money: object({
      manual: nullable(amount), netStart: nullable(signed), netCurrent: nullable(signed),
      history: list(object({ date: day, at: stamp, value: nullable(amount) }), 800, (e) => e.date),
    }),
    milestones: list(object({ id, title: text(200), done: bool, doneDate: nullable(day) }), 200),
    overrides: list(object({ date: day, at: stamp, pct: nullable(number(0, 100)), agreed: bool }, { carried: bool }), 2000, (e) => e.date),
  });
  const goal = (v, p) => {
    goalShape(v, p);
    if (!v.title.trim()) bad(`${p}.title`, 'is empty');
    if ((v.status === 'completed') !== (v.completedAt !== null)) bad(`${p}.completedAt`, 'does not match the status');
  };
  const activity = object({ id, at: stamp, day, goalId: nullable(id), kind: oneOf('completion', 'progress', 'note'), text: text(4000), ref: text(80) });
  const review = object({ well: text(5000), accomplished: text(5000), struggled: text(5000), priorities: text(5000), savedAt: stamp });
  const reviews = (v, p) => {
    if (!isObject(v)) bad(p, 'expected an object');
    for (const [key, value] of Object.entries(v)) {
      month(key, `${p}.${key}`);
      review(value, `${p}.${key}`);
    }
  };
  const stepShape = object({ id, goalId: nullable(id), ideaId: text(40), text: text(200), kind: oneOf('app', 'goal', 'own'), done: bool });
  const stepItem = (v, p) => {
    stepShape(v, p);
    if (!v.text.trim()) bad(`${p}.text`, 'is empty');
    if ((v.kind === 'own') !== (v.goalId === null)) bad(`${p}.goalId`, 'does not match the kind of step');
    if (v.kind === 'own' && v.text.length > 80) bad(`${p}.text`, 'expected text up to 80 characters');
  };
  const steps = object({
    day: optionalDay,
    items: list(stepItem, MAX_STEPS),
    goals: list(object({ id, day }), 500),
    ideas: list(object({ goalId: id, ideaId: text(40), day, done: bool }), MAX_IDEA_HISTORY, (e) => `${e.goalId} ${e.ideaId}`),
  });
  const profileShape = object({ id: oneOf(...PERSON_IDS), name: text(30), goals: list(goal, 500), activity: list(activity, 100000), reviews, steps, corrected: list(id, 500, (x) => x) });
  const profile = (v, p) => {
    profileShape(v, p);
    if (v.goals.some((g) => isBonus(g) && g.difficulty !== 'easy')) bad(`${p}.goals`, 'a bonus goal must be easy');
    if (liveBonus(v.goals).length > MAX_BONUS) bad(`${p}.goals`, `more than ${MAX_BONUS} live bonus goals`);
  };
  const points = integer(0, MAX_POINTS);
  const stateShape = object({
    app: oneOf(APP_ID),
    schemaVersion: oneOf(SCHEMA_VERSION),
    activeProfileId: oneOf(...PERSON_IDS),
    profiles: list(profile, PEOPLE.length),
    settings: object({ points: object({ easy: points, medium: points, hard: points }), goalsView: oneOf('list', 'cards'), lastExport: nullable(day) }),
  });

  /* Returns null when valid, otherwise a description of the first problem. */
  function validate(state) {
    try {
      stateShape(state, '');
      if (state.profiles.map((p) => p.id).join() !== PERSON_IDS.join()) bad('.profiles', 'expected the four profiles in order');
      return null;
    } catch (error) {
      return error.message.replace(/^\./, '');
    }
  }

  /* Upgrades from older schema versions. MIGRATIONS[n] turns version n into n + 1.
     Add one here (and bump SCHEMA_VERSION) whenever the data shape changes. */
  const MIGRATIONS = {
    // 1 to 2: new default points and second profile name. Anything the user changed is left alone.
    1: (data) => {
      const points = data.settings?.points;
      if (points?.easy === 1 && points.medium === 3 && points.hard === 5) Object.assign(points, DEFAULT_POINTS);
      const second = Array.isArray(data.profiles) ? data.profiles.find((p) => p?.id === 'p2') : null;
      if (second?.name === 'Sister') second.name = 'Chloe';
      data.schemaVersion = 2;
      return data;
    },
    // 2 to 3: dated manual percentages and earnings totals.
    2: (data) => {
      const profiles = Array.isArray(data.profiles) ? data.profiles : [];
      for (const owner of profiles) {
        for (const goal of Array.isArray(owner?.goals) ? owner.goals : []) {
          if (!goal) continue;
          goal.overrides ??= [];
          if (!goal.money || goal.money.history) continue;
          goal.money.history = [];
          if (typeof goal.money.manual !== 'number') continue;
          // Date the existing total by the last time it was recorded.
          const recorded = (Array.isArray(owner.activity) ? owner.activity : [])
            .filter((a) => a?.goalId === goal.id && String(a.ref).startsWith('earn:') && isDay(a.day))
            .map((a) => a.day).sort().pop();
          const at = [goal.updatedAt, goal.createdAt].find((v) => typeof v === 'string' && !Number.isNaN(Date.parse(v))) || new Date().toISOString();
          goal.money.history.push({ date: recorded || localDay(new Date(at)), at, value: goal.money.manual });
        }
      }
      data.schemaVersion = 3;
      return data;
    },
    // 3 to 4: a manual percentage may be marked as carried over by sync. Existing data is unchanged.
    3: (data) => {
      data.schemaVersion = 4;
      return data;
    },
    // 4 to 5: each profile gets an empty list of steps for today. Nothing else changes.
    4: (data) => {
      for (const owner of Array.isArray(data.profiles) ? data.profiles : []) if (owner) owner.steps ??= noSteps();
      data.schemaVersion = 5;
      return data;
    },
    // 5 to 6: empty profiles for the third and fourth person. Nothing else changes.
    5: (data) => {
      if (Array.isArray(data.profiles)) {
        for (const { id, name } of PEOPLE.slice(2)) if (!data.profiles.some((p) => p?.id === id)) data.profiles.push(newProfile(id, name, []));
        // Only when every profile is known; anything else is left for the validator to report.
        if (data.profiles.every((p) => PERSON_IDS.includes(p?.id))) data.profiles.sort((a, b) => PERSON_IDS.indexOf(a.id) - PERSON_IDS.indexOf(b.id));
      }
      data.schemaVersion = 6;
      return data;
    },
    // 6 to 7: the yearly number, and goals marked complete without the records to show it go back to
    // In progress. Nothing is removed; `corrected` drives a one-time note.
    6: (data) => {
      for (const owner of Array.isArray(data.profiles) ? data.profiles : []) {
        if (!owner) continue;
        owner.corrected = [];
        for (const goal of Array.isArray(owner.goals) ? owner.goals : []) {
          if (!goal?.config) continue;
          goal.config.perYear ??= DEFAULT_PER_YEAR;
          retune(owner.id, goal);
          if (goal.status !== 'completed') continue;
          let short = false;
          // A habit is judged on the day it was marked complete.
          try { short = goal.type === 'habit' ? habitShare(goal, goal.completedAt) < 100 : missedTarget(goal); } catch { /* left for the validator */ }
          if (!short) continue;
          goal.status = 'in_progress';
          goal.completedAt = null;
          // Activity no longer says it was completed.
          if (Array.isArray(owner.activity)) owner.activity = owner.activity.filter((a) => !(a?.goalId === goal.id && a.ref === 'done'));
          owner.corrected.push(goal.id);
        }
      }
      data.schemaVersion = 7;
      return data;
    },
  };
  function migrate(data) {
    let result = data;
    while (result.schemaVersion < SCHEMA_VERSION) {
      const step = MIGRATIONS[result.schemaVersion];
      if (!step) throw new Error(`No upgrade path from data version ${result.schemaVersion}`);
      result = step(result);
    }
    return result;
  }

  return {
    SCHEMA_VERSION, APP_ID, YEAR_START, YEAR_END, DIFFICULTIES, TYPES, STATUSES, DEFAULT_POINTS, MAX_POINTS, TEMPLATE_TYPE, MANUAL_TYPES, MIGRATIONS,
    PEOPLE, PERSON_IDS, defaultName, NOW_AND_THEN, isNowAndThen, fullAtYearEnd, suggestNowAndThen, MAX_BONUS, REGULAR_LIMIT, BONUS_PREFIX, isBonus, standings, addKind, liveBonus, capBonus, publicGoals, publicRows,
    hasCheckins, isDollars, habitShare, asOf, completion, finishable, shortOfTarget, stands, missedTarget, upgradeGoal, pctText, pts, goalPoints, monthsSoFar, monthly, summary,
    localDay, dayNum, addDays, weekday, weekStart, isDay, isMonth, formatDay, yearInfo,
    newId, newGoal, freshState,
    templateOf, latestFirst, latest, currentEntry, earnings, roundsIn2027, scoringAverage, formatAverage,
    measure, targetText, bodyMetrics, habitStats, progress, score, validate, migrate, num, money,
    syncPayload, mergeSynced, keepPrivate, remoteSide, untouched, hasProgress,
    MAX_STEPS, todaysSteps, needsPicks, pickSteps, swapFor, ideasFor, addOwnStep, addIdeaStep, swapStep, tickStep, dropStep, undoStep,
  };
})();
