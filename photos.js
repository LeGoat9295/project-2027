/* PROJECT 2027: goal photos and collages.
   Pictures live in IndexedDB on this device. While signed in, photos of goals that are not
   private are shared through Sync.photos; a private goal's photos never leave the device.
   This file has no screens: app.js draws those. */
'use strict';

const Photos = (() => {
  const DB = 'project2027-photos';
  const SIZE = 1280; // longest side kept, in pixels
  const MAX_BYTES = 950000;
  const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif';

  let hooks = null;
  let database = null;
  /* Everything except the pictures: {id, owner, goalId, day, w, h, out, at, up, gone}.
     up: the server has it. gone: deleted here, and the server still has to be told. */
  let list = [];
  let problem = ''; // '', 'setup' or a message
  let running = null;
  let again = false;
  let era = 0; // moves on when everything is erased, so late replies are ignored

  /* ---------- Storage on this device ---------- */

  const wait = (request) => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  function open() {
    database ||= new Promise((resolve, reject) => {
      const request = indexedDB.open(DB, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('info', { keyPath: 'id' });
        request.result.createObjectStore('files');
      };
      request.onsuccess = () => {
        request.result.onclose = () => { database = null; };
        resolve(request.result);
      };
      request.onerror = () => { database = null; reject(request.error); };
    });
    return database;
  }

  /* One all-or-nothing change to both stores. */
  async function write(change) {
    const db = await open();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['info', 'files'], 'readwrite');
      tx.oncomplete = resolve;
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('Not saved'));
      change(tx.objectStore('info'), tx.objectStore('files'));
    });
  }

  const reload = async () => { list = await wait((await open()).transaction('info').objectStore('info').getAll()); };
  const file = async (id) => {
    const bytes = await wait((await open()).transaction('files').objectStore('files').get(id));
    return bytes ? new Blob([bytes], { type: 'image/jpeg' }) : null;
  };
  const get = (id) => list.find((p) => p.id === id);

  async function put(info, bytes) {
    await write((infos, files) => { infos.put(info); if (bytes) files.put(bytes, info.id); });
    list = [...list.filter((p) => p.id !== info.id), info];
  }
  /* Merged into what is stored at that moment, so two changes at once both count. */
  async function update(ids, changes) {
    await write((infos) => ids.forEach((id) => {
      const request = infos.get(id);
      request.onsuccess = () => { if (request.result) infos.put({ ...request.result, ...changes }); };
    }));
    list = list.map((p) => (ids.includes(p.id) ? { ...p, ...changes } : p));
  }
  async function drop(ids) {
    if (!ids.length) return;
    await write((infos, files) => ids.forEach((id) => { infos.delete(id); files.delete(id); }));
    list = list.filter((p) => !ids.includes(p.id));
    ids.forEach(release);
  }

  /* ---------- Showing pictures ---------- */

  const urls = new Map();
  function release(id) {
    if (!urls.has(id)) return;
    URL.revokeObjectURL(urls.get(id));
    urls.delete(id);
  }
  async function url(id) {
    if (urls.has(id)) return urls.get(id);
    const blob = await file(id);
    if (!blob || !get(id)) return '';
    if (!urls.has(id)) urls.set(id, URL.createObjectURL(blob));
    for (const old of [...urls.keys()].slice(0, Math.max(0, urls.size - 150))) {
      if (!document.querySelector(`img[data-photo="${old}"]`)) release(old);
    }
    return urls.get(id);
  }
  /* Fill in the pictures of <img data-photo="id"> after a screen is drawn. */
  function fill(root) {
    root.querySelectorAll('img[data-photo]:not([src])').forEach((img) => {
      const id = img.dataset.photo;
      if (urls.has(id)) img.src = urls.get(id);
      else url(id).then((src) => { if (src) img.src = src; }).catch(() => {});
    });
  }

  /* ---------- Adding and changing ---------- */

  async function picture(source) {
    const src = URL.createObjectURL(source);
    try {
      const img = new Image();
      img.src = src;
      await img.decode();
      return img;
    } finally {
      URL.revokeObjectURL(src);
    }
  }

  /* A smaller copy, redrawn, which also leaves out the location and camera details. */
  async function shrink(source) {
    const img = await picture(source);
    const scale = Math.min(1, SIZE / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(img, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.8, 0.65, 0.5, 0.35]) {
      const blob = await new Promise((resolve) => { canvas.toBlob(resolve, 'image/jpeg', quality); });
      if (blob?.type === 'image/jpeg' && blob.size <= MAX_BYTES) return { bytes: await blob.arrayBuffer(), w: canvas.width, h: canvas.height };
    }
    throw new Error('Too large');
  }

  /* Returns {added: [ids], failed: n, full: true when the device refused to store more}. */
  async function add(owner, goalId, day, files) {
    const added = [];
    let failed = 0;
    let full = false;
    for (const source of files) {
      let small;
      try { small = await shrink(source); } catch { failed++; continue; }
      const id = `ph_${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
      try {
        await put({ id, owner, goalId, day, w: small.w, h: small.h, out: false, at: Date.now(), up: false, gone: false }, small.bytes);
        added.push(id);
      } catch { full = true; failed++; }
    }
    sync();
    return { added, failed, full };
  }

  async function change(id, changes) {
    await update([id], changes);
    sync();
  }

  /* Hidden at once. The picture itself goes when the server has been told, or now if it never had it. */
  async function remove(ids) {
    const known = ids.map(get).filter(Boolean);
    // While something is being sent, the server may be about to have it.
    const tell = known.filter((p) => p.up || running).map((p) => p.id);
    if (tell.length) await update(tell, { gone: true });
    await drop(known.map((p) => p.id).filter((id) => !tell.includes(id)));
    sync();
  }

  async function clear() {
    era++;
    await write((infos, files) => { infos.clear(); files.clear(); });
    list = [];
    [...urls.keys()].forEach(release);
    collages.forEach((c) => URL.revokeObjectURL(c.url));
    collages.clear();
  }

  /* ---------- Who may see what ---------- */

  const newest = (a, b) => b.day.localeCompare(a.day) || b.at - a.at;
  /* Can the other person see this one? */
  const sharing = (owner) => {
    const me = Sync.person();
    if (me && owner !== me) return (p) => p.up;
    const goals = hooks.goals(owner);
    return (p) => { const goal = goals.get(p.goalId); return !!goal && !goal.isPrivate; };
  };
  const shared = (p) => sharing(p.owner)(p);
  /* Photos to list for a person. Someone else's private ones are never listed. */
  const of = (owner) => list.filter((p) => p.owner === owner && !p.gone).filter(owner === hooks.me() ? () => true : sharing(owner)).sort(newest);
  const waiting = () => (Sync.person() ? of(Sync.person()).filter((p) => !p.up).filter(sharing(Sync.person())).length : 0);

  /* ---------- Sharing ---------- */

  function sync() {
    if (running) { again = true; return running; }
    running = (async () => {
      let changed = false;
      do {
        again = false;
        try {
          changed = (await exchange()) || changed;
        } catch (error) {
          const next = /Could not find the function|p27_photo_list/.test(error.message) ? 'setup'
            : error.kind === 'offline' ? problem : error.message;
          changed = changed || next !== problem;
          problem = next;
          if (error.kind !== 'offline') console.warn('Photos:', error.message);
          break;
        }
      } while (again);
      running = null;
      if (changed) hooks.changed();
    })();
    return running;
  }

  async function exchange() {
    const me = Sync.person();
    const m = me && Sync.meta();
    if (!me || !navigator.onLine || m.expired || m.mode === 'choosing') return false;
    const started = era;
    const current = () => era === started && Sync.person() === me;
    const remote = await Sync.photos.list();
    if (!current()) return false;
    await reload();
    let changed = false;
    let trouble = '';
    const each = async (items, task) => {
      for (const item of items) {
        if (!current()) return;
        try { changed = (await task(item)) || changed; } catch (error) {
          if (error.kind === 'offline' || error.kind === 'expired') throw error;
          // Its goal is not on the server yet, or has just changed: the next round settles it.
          if (!/p27_photo_private|p27_other_device/.test(error.message)) trouble = /p27_photo_limit/.test(error.message) ? 'You have reached 1,500 shared photos.' : error.message;
        }
      }
    };
    const rows = new Map(remote.map((r) => [r.id, r]));
    const path = (id, person = me) => `${person}/${id}.jpg`;

    // Shared photos the other person has since hidden or deleted.
    const lost = list.filter((p) => p.up && (p.owner === me ? rows.get(p.id)?.removed : !rows.has(p.id))).map((p) => p.id);
    if (lost.length) { await drop(lost); changed = true; }

    await each(remote.filter((r) => !r.removed), async (r) => {
      const mine = get(r.id);
      if (!mine) {
        const bytes = await Sync.photos.download(path(r.id, r.person));
        if (!bytes || !current()) return false; // still being sent by the other device
        await put({ id: r.id, owner: r.person, goalId: r.goalId, day: r.day, w: r.w, h: r.h, out: r.out, at: Date.now(), up: true, gone: false }, bytes);
        return true;
      }
      if (r.person === me && Sync.meta().mode === 'tracking') return false; // this device decides, below
      if (mine.day === r.day && mine.out === r.out) return false;
      await update([r.id], { day: r.day, out: r.out });
      return true;
    });

    if (current() && Sync.meta().mode === 'tracking' && !Sync.meta().needsMerge) {
      const device = Sync.photos.device();
      const canShare = sharing(me);
      await each(list.filter((p) => p.owner === me).map((p) => p.id), async (id) => {
        const p = get(id);
        const row = rows.get(id);
        if (!p) return false;
        if (p.gone || !canShare(p)) {
          if (row || p.up) {
            await Sync.photos.erase(path(id));
            await Sync.photos.remove(device, id, p.gone);
          }
          if (p.gone) { await drop([id]); return false; }
          if (p.up) await update([id], { up: false });
          return !!p.up;
        }
        const missing = !row || !p.up;
        if (!missing && row.day === p.day && row.out === p.out) return false;
        await Sync.photos.save(device, p);
        if (!missing) return false;
        const blob = await file(id);
        if (!blob) return false;
        await Sync.photos.upload(path(id), blob);
        if (current()) await update([id], { up: true });
        return true;
      });
    }
    if (problem !== trouble) { problem = trouble; changed = true; }
    return changed;
  }

  /* After signing out, the other person's pictures do not stay behind. */
  const signedOut = (me) => { era++; return drop(list.filter((p) => p.owner !== me && p.up).map((p) => p.id)); };

  /* ---------- Collages ---------- */

  const W = 1080;
  const PAD = 40;
  const GAP = 10;
  const ROWS = [[], [1], [1, 1], [1, 2], [2, 2], [2, 3], [3, 3], [2, 3, 2], [3, 2, 3], [3, 3, 3]];
  const collages = new Map(); // key -> {url, blob}, the last few

  const inCollage = (owner, month) => of(owner).filter((p) => p.day.startsWith(month) && !p.out).filter(sharing(owner));

  /* A mix: one photo from each goal in turn, newest first, shown in date order. */
  function pick(owner, month, count) {
    const goals = new Map();
    inCollage(owner, month).forEach((p) => goals.set(p.goalId, [...(goals.get(p.goalId) || []), p]));
    const queues = [...goals.values()];
    const chosen = [];
    for (let round = 0; chosen.length < count && queues.some((q) => q[round]); round++) {
      for (const q of queues) if (q[round] && chosen.length < count) chosen.push(q[round]);
    }
    return chosen.sort((a, b) => newest(b, a));
  }

  function fit(g, text, width) {
    if (g.measureText(text).width <= width) return text;
    let end = text.length;
    while (end && g.measureText(`${text.slice(0, end).trimEnd()}…`).width > width) end--;
    return `${text.slice(0, end).trimEnd()}…`;
  }

  async function mosaic(g, photos, x, y, width, height, gap, radius) {
    const rows = ROWS[photos.length];
    const h = (height - gap * (rows.length - 1)) / rows.length;
    let next = 0;
    for (const [r, columns] of rows.entries()) {
      const w = (width - gap * (columns - 1)) / columns;
      for (let c = 0; c < columns; c++) {
        const blob = await file(photos[next++].id);
        const left = x + c * (w + gap);
        const top = y + r * (h + gap);
        g.save();
        g.beginPath();
        if (g.roundRect) g.roundRect(left, top, w, h, radius); else g.rect(left, top, w, h);
        g.clip();
        g.fillStyle = '#202020';
        g.fillRect(left, top, w, h);
        if (blob) {
          const img = await picture(blob);
          const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
          const sw = w / scale;
          const sh = h / scale;
          // Faces are usually above the middle of a tall picture.
          g.drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) * 0.4, sw, sh, left, top, w, h);
        }
        g.restore();
      }
    }
  }

  /* what: {owner, month ('2027-03', or '2027' for the year), title, name, line, done: [titles]} */
  async function collage(what) {
    const year = what.month.length === 4;
    const parts = year ? Array.from({ length: 12 }, (_, i) => pick(what.owner, `2027-${String(i + 1).padStart(2, '0')}`, 4)) : [pick(what.owner, what.month, 9)];
    if (!parts.some((p) => p.length)) return null;
    const key = JSON.stringify([what, parts.map((p) => p.map((x) => x.id))]);
    if (collages.has(key)) return collages.get(key);

    const columns = year ? 2 : 1;
    const limit = year ? 30 : 6;
    const step = year ? 44 : 50;
    const size = year ? 28 : 32;
    const names = what.done.length > limit ? [...what.done.slice(0, limit - 1), `and ${what.done.length - limit + 1} more`] : what.done;
    const lines = Math.ceil(names.length / columns);
    const head = 168;
    const tile = (W - PAD * 2 - 20 * 2) / 3;
    const middle = year ? 4 * (tile + 56) : W - PAD * 2;
    const foot = names.length ? 92 + lines * step : 0;
    const canvas = document.createElement('canvas');
    canvas.width = W;
    canvas.height = Math.round(head + middle + foot + PAD);
    const g = canvas.getContext('2d');
    const text = (value, x, y, font, color, align = 'left') => { g.font = `${font} ${FONT}`; g.fillStyle = color; g.textAlign = align; g.fillText(value, x, y); };
    g.fillStyle = '#101010';
    g.fillRect(0, 0, W, canvas.height);
    g.font = `500 34px ${FONT}`;
    const name = fit(g, what.name, 380);
    text(name, W - PAD, 88, '500 34px', '#A0A0A0', 'right');
    text(what.title, PAD, 92, '700 60px', '#F5F5F5');
    text(what.line, PAD, 138, '500 30px', '#B8F24A');

    if (year) {
      for (const [i, photos] of parts.entries()) {
        const x = PAD + (i % 3) * (tile + 20);
        const y = head + Math.floor(i / 3) * (tile + 56);
        g.fillStyle = '#181818';
        g.fillRect(x, y, tile, tile);
        if (photos.length) await mosaic(g, photos, x, y, tile, tile, 6, 8);
        text(new Date(2027, i, 1).toLocaleDateString('en-US', { month: 'long' }), x, y + tile + 34, '500 26px', photos.length ? '#F5F5F5' : '#6B6B6B');
      }
    } else await mosaic(g, parts[0], PAD, head, W - PAD * 2, middle, GAP, 16);

    if (names.length) {
      const top = head + middle + (year ? 44 : 56);
      text('GOALS DONE', PAD, top, '600 24px', '#A0A0A0');
      const width = (W - PAD * 2 - (columns - 1) * 30) / columns;
      names.forEach((value, i) => {
        const x = PAD + Math.floor(i / lines) * (width + 30);
        const y = top + 50 + (i % lines) * step;
        g.font = `500 ${size}px ${FONT}`;
        const label = fit(g, value, width - 46);
        if (i < limit - 1 || names === what.done) text('✓', x, y, `700 ${size}px`, '#B8F24A');
        text(label, x + 46, y, `500 ${size}px`, '#F5F5F5');
      });
    }
    const blob = await new Promise((resolve) => { canvas.toBlob(resolve, 'image/jpeg', 0.9); });
    if (!blob) return null;
    const made = { blob, url: URL.createObjectURL(blob) };
    collages.set(key, made);
    for (const old of [...collages.keys()].slice(0, Math.max(0, collages.size - 4))) {
      const { url: stale } = collages.get(old);
      collages.delete(old);
      setTimeout(() => URL.revokeObjectURL(stale), 60000);
    }
    return made;
  }

  async function init(appHooks) {
    hooks = appHooks;
    try {
      await reload();
      if (list.length) hooks.changed();
      sync();
    } catch (error) { console.warn('Photos unavailable:', error.message); }
  }

  return {
    init, sync, of, get, add, change, remove, clear, signedOut, fill, file, shared, waiting, inCollage, collage,
    problem: () => problem,
  };
})();
