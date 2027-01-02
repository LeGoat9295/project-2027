/* PROJECT 2027: optional sign-in and sync (Supabase).
   With a blank config.js nothing here runs and nothing is sent. App data is still read and
   written only through Store; this file decides what to send, and when.
   What is sent is built by P27.syncPayload (goals.js). */
'use strict';

const Sync = (() => {
  const AUTH_KEY = 'project2027.auth';
  const DEBOUNCE = 1500;

  /* ---------- Configuration ---------- */

  function readConfig() {
    const raw = window.P27_CONFIG || {};
    const url = String(raw.url || '').trim().replace(/\/+$/, '');
    const key = String(raw.publishableKey || '').trim();
    if (!url && !key) return { on: false };
    const bad = (error) => ({ on: false, error });
    let role = '';
    try { role = JSON.parse(atob(key.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).role || ''; } catch { /* not a JWT */ }
    if (key.startsWith('sb_secret_') || role === 'service_role') {
      return bad('config.js holds a SECRET key, so sync is switched off. Remove it, use the publishable key, and replace the secret key in the Supabase dashboard.');
    }
    if (!url || !key) return bad('config.js needs both the project URL and the publishable key.');
    const local = ['localhost', '127.0.0.1'].includes(location.hostname) && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(url);
    if (!local && !/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url)) return bad('The project URL in config.js should look like https://yourproject.supabase.co');
    return { on: true, url, key };
  }

  const config = readConfig();
  let hooks = null;
  let client = null;
  let loading = null;
  let generation = 0; // moves on every sign-in and sign-out, so late replies are ignored
  let chain = Promise.resolve();
  let timer = null;

  const meta = () => Store.loadMeta();
  const setMeta = (changes) => Store.saveMeta({ ...meta(), ...changes });
  const person = () => (config.on && meta().person) || null;

  function deviceId() {
    let id = meta().deviceId;
    if (!id) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      id = `d_${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
      if (!setMeta({ deviceId: id })) throw new Error('This device cannot save, so it cannot sync.');
    }
    return id;
  }

  /* One operation at a time, in order. */
  const queue = (task) => {
    const run = chain.then(task);
    chain = run.catch((error) => console.warn('Sync:', error.message));
    return run;
  };

  /* ---------- Connection ---------- */

  function loadLibrary() {
    if (window.supabase) return Promise.resolve();
    loading ||= new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'vendor/supabase.js';
      script.onload = resolve;
      script.onerror = () => { loading = null; script.remove(); reject(new Error('Sync could not be loaded.')); };
      document.head.append(script);
    });
    return loading;
  }

  async function connect() {
    await loadLibrary();
    client ||= window.supabase.createClient(config.url, config.key, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: AUTH_KEY, storage: Store.authStorage },
    });
    return client;
  }

  const offlineError = (error, status) => !navigator.onLine || status === 0 || error?.name === 'AuthRetryableFetchError' || /fetch|network/i.test(error?.message || '');

  /* A failed request as an Error with a kind: offline, expired, moved (another device) or problem. */
  function failure(error, status) {
    const out = new Error(/p27_bonus_limit/.test(error.message) ? `The server allows ${P27.MAX_BONUS} bonus goals each. Archive one, then sync again.` : error.message || 'Request failed');
    out.kind = /p27_other_device/.test(out.message) ? 'moved'
      : offlineError(error, status) ? 'offline'
        : status === 401 || /JWT/i.test(out.message) ? 'expired' : 'problem';
    return out;
  }

  async function rpc(name, args) {
    const c = await connect();
    let reply = await c.rpc(name, args);
    // A rejected token is renewed once before anyone is asked to sign in again.
    if (reply.status === 401 && !(await c.auth.refreshSession()).error) reply = await c.rpc(name, args);
    if (reply.error) throw failure(reply.error, reply.status);
    return reply.data;
  }

  async function session() {
    const c = await connect();
    const { data, error } = await c.auth.getSession();
    if (data.session) return data.session;
    const out = new Error('No session');
    out.kind = error && offlineError(error) ? 'offline' : 'expired';
    throw out;
  }

  /* ---------- State of this device ---------- */

  const profileOf = (id) => hooks.state().profiles.find((p) => p.id === id);
  const payload = () => P27.syncPayload(profileOf(person()), hooks.state().settings.points, hooks.today());

  function hash(value) {
    const text = JSON.stringify(value);
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    return `${text.length}.${(h >>> 0).toString(36)}`;
  }

  const pending = () => meta().mode === 'tracking' && hash(payload()) !== meta().sentHash;

  function ago(ms) {
    const minutes = Math.floor((Date.now() - ms) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    return minutes < 1440 ? `${Math.floor(minutes / 60)} h ago` : `${Math.floor(minutes / 1440)} d ago`;
  }

  /* The short line shown on every screen while signed in. */
  function status() {
    if (!person() || !hooks.state()) return '';
    const m = meta();
    if (m.expired) return 'Sign in again to sync';
    if (m.mode === 'choosing') return 'Choose how this device syncs';
    if (m.problem) return 'Sync problem';
    if (m.mode === 'viewing') return 'View only: not uploading';
    if (pending() || !m.syncedAt) return 'Waiting to sync';
    return `Synced ${ago(m.syncedAt)}`;
  }

  /* Remember what went wrong, without ever touching the app data. */
  function fail(error) {
    if (!person()) return;
    if (error.kind === 'expired') setMeta({ expired: true });
    else if (error.kind === 'moved') setMeta({ mode: 'viewing', lost: true, problem: null });
    else if (error.kind !== 'offline') setMeta({ problem: error.message.slice(0, 200) });
    hooks.changed();
  }

  /* Point values are shared while signed in. */
  function adoptPoints(points) {
    if (!points) return;
    const mine = hooks.state().settings.points;
    if (P27.DIFFICULTIES.every((d) => mine[d] === points[d])) return;
    hooks.commit((s) => { s.settings.points = { easy: points.easy, medium: points.medium, hard: points.hard }; });
  }

  async function fetchRemote(gen) {
    const data = await rpc('p27_state');
    if (gen !== generation) return null;
    if (data.me !== person()) throw failure({ message: 'This account is no longer linked to this profile.' }, 403);
    const remote = { people: data.people, goals: data.goals, settings: data.settings, proposal: data.proposal };
    setMeta({ remote });
    return remote;
  }

  /* ---------- Down and up ---------- */

  async function pull() {
    const gen = generation;
    if (!person() || meta().expired || !navigator.onLine) return;
    await session();
    const before = JSON.stringify([meta().remote, meta().mode, meta().problem]);
    const remote = await fetchRemote(gen);
    if (!remote) return;
    const mine = remote.people[person()];
    if (meta().mode === 'tracking' && mine.device_id !== deviceId()) setMeta({ mode: 'viewing', lost: true });
    setMeta({ problem: null });
    // A copy sent before the database was set up for four has no bonus totals: send it once more.
    if (remote.people[P27.PERSON_IDS[2]] && mine.totals && !mine.totals.bonus) setMeta({ sentHash: null });
    adoptPoints(remote.settings);
    if (meta().mode === 'viewing' || (meta().mode === 'tracking' && !pending())) setMeta({ syncedAt: Date.now() });
    if (JSON.stringify([meta().remote, meta().mode, meta().problem]) !== before) hooks.changed();
  }

  async function publish() {
    const gen = generation;
    const who = person();
    if (!who || meta().expired || meta().mode !== 'tracking') return;
    hooks.refresh(); // pick up anything another tab saved first
    if (!hooks.state() || !pending() || !navigator.onLine) return;
    await session();
    const snapshot = payload();
    const sent = hash(snapshot);
    await rpc('p27_publish', { p_person: who, p_device: deviceId(), p_snapshot: snapshot });
    if (gen !== generation) return;
    setMeta({ sentHash: sent, syncedAt: Date.now(), problem: null });
    await fetchRemote(gen);
  }

  async function cycle(task) {
    try { await task(); } catch (error) { if (error.kind) fail(error); else fail(Object.assign(error, { kind: 'problem' })); }
    hooks.refreshStatus();
    Photos.sync(); // after the goals, because the server checks each photo's goal
  }

  /* Check the server, then send anything waiting. */
  const now = () => (person() ? queue(() => cycle(async () => { await pull(); await publish(); })) : Promise.resolve());

  /* Called after every save. Never blocks and never fails the save. */
  function changed() {
    if (!person() || meta().mode !== 'tracking') return;
    clearTimeout(timer);
    timer = setTimeout(() => queue(() => cycle(publish)), DEBOUNCE);
    hooks.refreshStatus();
  }

  /* ---------- Taking over ---------- */

  /* Make this the tracking device, bringing in what the server already has. */
  async function track(gen) {
    const who = person();
    const before = (await fetchRemote(gen)).people[who];
    // Remembered until the merge is saved, so an interrupted takeover cannot upload over the server's copy.
    if (before.device_id !== deviceId()) setMeta({ needsMerge: who });
    await rpc('p27_claim', { p_person: who, p_device: deviceId() }); // from here the old device cannot upload
    const remote = await fetchRemote(gen);
    const starters = await rpc('p27_starter');
    if (gen !== generation || !remote) return;
    adoptPoints(remote.settings);
    const local = profileOf(who);
    const blank = P27.untouched(local);
    const saved = remote.people[who];
    let next = null;
    let keptPrivate = null; // goals where the two sides disagreed about private
    let extraBonus = 0; // bonus goals the join had to archive to stay within the limit
    if (saved.published_at && (blank || meta().needsMerge === who)) {
      if (!blank && !Store.backup('takeover')) throw new Error('A backup copy could not be saved, so nothing was changed. Free some space and try again.');
      const rows = remote.goals.filter((g) => g.person === who);
      const day = [P27.localDay(new Date(saved.published_at)), hooks.today()].sort()[0];
      next = P27.mergeSynced(local, rows, starters, day);
      const wasArchived = new Set([...local.goals, ...rows].filter((g) => g.archived).map((g) => g.id));
      extraBonus = next.goals.filter((g) => P27.isBonus(g) && g.archived && !wasArchived.has(g.id)).length;
      const wasPrivate = new Map(local.goals.map((g) => [g.id, g.isPrivate]));
      keptPrivate = rows.filter((r) => wasPrivate.has(r.id) && wasPrivate.get(r.id) !== !!r.private).map((r) => r.id);
      if (blank && saved.name) next.name = saved.name;
    } else if (!saved.published_at && blank && starters.length) {
      next = { ...local, goals: starters.map((g) => P27.upgradeGoal(g, who)) };
    }
    if (next && !hooks.commit((s) => { s.profiles[s.profiles.findIndex((p) => p.id === who)] = next; })) {
      throw new Error('The synced goals could not be saved on this device, so nothing was changed.');
    }
    setMeta({ mode: 'tracking', lost: false, problem: null, sentHash: null, needsMerge: null, keptPrivate: keptPrivate?.length ? keptPrivate : null });
    const notes = [
      extraBonus ? `${extraBonus === 1 ? '1 bonus goal was' : `${extraBonus} bonus goals were`} archived: ${P27.MAX_BONUS} is the most.` : '',
      keptPrivate?.length ? `${keptPrivate.length === 1 ? '1 goal was' : `${keptPrivate.length} goals were`} kept private. See Settings.` : '',
    ].filter(Boolean);
    if (notes.length) hooks.notify(notes.join(' '));
    await publish();
  }

  /* Returns '' or a message to show. */
  const takeOver = () => queue(async () => {
    try {
      await session();
      await track(generation);
      return '';
    } catch (error) {
      fail(Object.assign(error, { kind: error.kind || 'problem' }));
      return error.kind === 'offline' ? 'No connection. Try again when you are online.' : error.message;
    } finally {
      hooks.changed();
    }
  });

  function viewOnly() {
    setMeta({ mode: 'viewing', lost: false, syncedAt: Date.now() });
    hooks.changed();
  }

  /* ---------- Account ---------- */

  async function dropSession() {
    if (client) {
      try { await client.auth.signOut({ scope: 'local' }); } catch { /* offline: removed below */ }
    }
    Store.authStorage.removeItem(AUTH_KEY);
  }

  async function signIn(email, password) {
    generation++;
    let remote;
    try {
      const c = await connect();
      const { error, data } = await c.auth.signInWithPassword({ email, password });
      if (error) {
        if (offlineError(error, error.status)) return 'Cannot reach the server. Check your connection and try again.';
        return error.code === 'invalid_credentials' || error.status === 400 ? 'Wrong email or password.' : error.message;
      }
      if (!data.session) return 'Sign-in did not finish. Try again.';
      remote = await rpc('p27_state');
    } catch (error) {
      await dropSession();
      return error.kind === 'offline' ? 'Cannot reach the server. Check your connection and try again.'
        : `Signed in, but the database did not answer correctly. Check that setup.sql was run. (${error.message})`;
    }
    // Also the answer of a database that has not had the family setup run, for a new person.
    if (!P27.PERSON_IDS.includes(remote.me) || !remote.people?.[remote.me]) {
      await dropSession();
      return 'This account is not linked to anyone yet. Check the email addresses used in setup.sql.';
    }
    const previous = meta();
    const same = previous.person === remote.me;
    Store.saveMeta({
      deviceId: previous.deviceId, needsMerge: previous.needsMerge, person: remote.me, mode: 'choosing',
      sentHash: same ? previous.sentHash : null, syncedAt: same ? previous.syncedAt : null,
      remote: { people: remote.people, goals: remote.goals, settings: remote.settings, proposal: remote.proposal },
    });
    hooks.lockProfile(remote.me);
    adoptPoints(remote.settings);
    const device = remote.people[remote.me].device_id;
    if (!device || device === deviceId()) return takeOver();
    hooks.changed();
    return '';
  }

  /* Keeps all data on this device. */
  async function signOut() {
    generation++;
    clearTimeout(timer);
    const { deviceId: id, needsMerge, person: who } = meta();
    Store.saveMeta({ deviceId: id, needsMerge });
    Photos.signedOut(who).catch(() => {});
    await dropSession();
    hooks.changed();
  }

  /* For "Reset all data": forget everything about sync, immediately, before data is erased. */
  async function forget() {
    generation++;
    clearTimeout(timer);
    Store.clearMeta();
    await dropSession();
  }

  async function changePassword(current, next) {
    try {
      const { user } = await session();
      const c = await connect();
      const check = await c.auth.signInWithPassword({ email: user.email, password: current });
      if (check.error) return offlineError(check.error, check.error.status) ? 'No connection. Try again when you are online.' : 'The current password is wrong.';
      const { error } = await c.auth.updateUser({ password: next });
      return error ? error.message : '';
    } catch (error) {
      return error.kind === 'offline' ? 'No connection. Try again when you are online.' : 'Sign in again first.';
    }
  }

  const call = (name, args) => queue(async () => {
    let message = '';
    try {
      await session();
      await rpc(name, args);
    } catch (error) {
      message = /p27_pending/.test(error.message) ? 'There is already a proposal waiting for your answer.'
        : /p27_gone/.test(error.message) ? 'That proposal was changed or withdrawn.'
          : error.kind === 'offline' ? 'No connection. Try again when you are online.' : error.message;
    }
    await cycle(async () => { await pull(); await publish(); });
    hooks.changed();
    return message;
  });

  /* ---------- Photos: the calls photos.js uses. Files live at <person>/<photo id>.jpg ---------- */

  const BUCKET = 'p27-photos';
  async function storage(task) {
    await session();
    const { data, error } = await task((await connect()).storage.from(BUCKET));
    if (error) throw Object.assign(failure(error), { status: Number(error.statusCode || error.status) || 0 });
    return data;
  }
  const photos = {
    device: deviceId,
    list: async () => { await session(); return rpc('p27_photo_list'); },
    save: (device, p) => rpc('p27_photo_save', { p_device: device, p_photo: p.id, p_goal: p.goalId, p_day: p.day, p_width: p.w, p_height: p.h, p_out: p.out }),
    remove: (device, id, forever) => rpc('p27_photo_remove', { p_device: device, p_photo: id, p_forever: forever }),
    upload: (path, blob) => storage((s) => s.upload(path, blob, { contentType: 'image/jpeg', cacheControl: '0' }))
      .catch((error) => { if (error.status !== 409 && !/already exists/i.test(error.message)) throw error; }),
    erase: (path) => storage((s) => s.remove([path])),
    /* null when the picture is not there (yet). */
    download: async (path) => {
      try { return await (await storage((s) => s.download(path))).arrayBuffer(); } catch (error) {
        if (error.kind === 'problem') return null;
        throw error;
      }
    },
  };

  const propose = (points) => call('p27_propose', { p_easy: points.easy, p_medium: points.medium, p_hard: points.hard });
  const respond = (id, accept) => call('p27_respond', { p_id: id, p_accept: accept });

  /* ---------- Comparison ---------- */

  /* Everyone, in order, while signed in: this device's own summary, and the server's copy of each
     other person. `goals` holds only what anyone may see. Someone with nothing on the server (not
     joined, not synced, or a database without them) is `waiting`; this device's copy of another
     person is never used. */
  function sides() {
    const state = hooks.state();
    const me = person();
    const { people = {}, goals = [] } = meta().remote || {};
    return P27.PERSON_IDS.map((id) => {
      const row = people[id];
      if (row?.published_at && (id !== me || meta().mode === 'viewing')) {
        const rows = goals.filter((g) => g.person === id);
        return { ...P27.remoteSide(id, row, rows), goals: P27.publicRows(rows), at: row.published_at, stalePoints: !!row.points_used && P27.DIFFICULTIES.some((d) => row.points_used[d] !== state.settings.points[d]) };
      }
      const profile = profileOf(id);
      if (id === me) return { ...P27.summary(profile, state.settings.points, hooks.today()), goals: P27.publicGoals(profile, state.settings.points, hooks.today()), reviewable: [] };
      const blank = P27.summary({ id, name: row?.name || profile.name, goals: [] }, state.settings.points, hooks.today());
      return { ...blank, goals: [], monthly: blank.monthly.map(() => null), waiting: true };
    });
  }

  function init(appHooks) {
    hooks = appHooks;
    if (!config.on) return;
    window.addEventListener('online', now);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) now(); });
    setInterval(() => { if (!document.hidden) now(); hooks.refreshStatus(); }, 30000);
    connect().then(now).catch((error) => { console.warn('Sync:', error.message); if (person()) fail(Object.assign(error, { kind: 'problem' })); });
  }

  return {
    on: config.on, error: config.error || '', init, person, meta, status, changed, now, signIn, signOut, forget,
    takeOver, viewOnly, changePassword, propose, respond, sides, photos,
  };
})();
