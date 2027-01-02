// A pretend server gets thousands of random requests for one file, many at the same time.
// When it keeps the rules, it must never be accused. That's the one promise this project can't break.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findIgnoredConditions } from '../src/ignored.js';

const TAGS = ['a', 'b', 'c', 'd'];

// The same seed always gives the same numbers, so a failure can be repeated.
function numbers(seed) {
  let state = seed * 2654435761;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function history(seed, keepsRules) {
  const random = numbers(seed);
  const chance = (part) => random() < part;
  const pick = (list) => list[Math.floor(random() * list.length)];

  // Up to three programs, each sending one request after another. "at" is the moment the server carries it out.
  const free = Array(pick([1, 2, 3])).fill(0);
  const plan = Array.from({ length: pick([2, 3, 4, 5, 6, 7]) }, () => {
    const program = Math.floor(random() * free.length);
    const begin = free[program] + random() * 3;
    const end = begin + 0.1 + random() * (chance(0.3) ? 8 : 2);
    free[program] = end;
    return { begin, end, at: begin + random() * (end - begin) };
  }).sort((a, b) => a.at - b.at);

  const keepsVersions = chance(0.4);
  let versions = chance(0.3) ? [{ tag: 'a', time: -1 }] : []; // oldest first. One without a tag says "deleted"
  let changed = -1;
  const uploads = [];
  let quietSince = 0; // when everything so far had been answered

  return plan.map(({ begin, end, at }) => {
    const entry = { method: 'PUT', host: 'h', path: '/b/file', query: [], options: [], begin, end, status: 200 };
    const now = versions.at(-1)?.tag;
    let seenNews = false;
    const change = (tag, time = at) => {
      if (keepsVersions) versions = [...versions, { tag, time }].sort((a, b) => a.time - b.time);
      else if (time >= changed || time === at) versions = tag ? [{ tag, time }] : [];
      changed = at;
    };
    const wanted = now && chance(0.5) ? now : pick(TAGS);
    // Adds a condition, and says if the server lets the request through.
    const ask = (...conditions) => {
      const condition = pick(conditions);
      if (condition === 'new') entry['if-none-match'] = '*';
      if (condition === 'same') entry['if-match'] = `"${wanted}"`;
      if (!keepsRules && chance(0.7)) return true;
      return condition === 'new' ? !now : condition === 'same' ? now === wanted || (entry.method === 'DELETE' && !now) : true;
    };
    const save = (tag, time) => () => {
      entry.etag = `"${tag}"`;
      return () => change(tag, time);
    };

    // Each kind fills in the request and its answer, and returns what it does to the file.
    const kinds = {
      save: () => (ask('', 'new', 'new', 'same', 'same') ? save(pick(TAGS))() : void (entry.status = 412)),
      delete: () => {
        Object.assign(entry, { method: 'DELETE', status: 204 });
        return ask('', 'same') ? () => change() : void (entry.status = 412);
      },
      deleteVersion: () => {
        Object.assign(entry, { method: 'DELETE', status: 204, query: ['versionId'] });
        return () => versions.splice(Math.floor(random() * versions.length), 1);
      },
      deleteMany: () => {
        Object.assign(entry, { method: 'POST', path: '/b', query: ['delete'] });
        return () => chance(0.7) && change();
      },
      read: (tag = now) => void Object.assign(entry, { method: 'GET' }, tag ? { etag: `"${tag}"` } : { status: 404 }),
      // Another program changed the file without going through the recorder, and then this read shows it.
      readNews: () => {
        if (uploads.length || begin < quietSince) return kinds.read();
        change(pick([...TAGS, undefined]));
        seenNews = true;
        kinds.read(versions.at(-1)?.tag ?? null);
      },
      readOldVersion: () => void Object.assign(entry, { method: 'GET', query: ['versionId'], status: 404 }),
      startUpload: () => {
        const upload = { id: `u${uploads.length}`, at, ready: end, tag: pick(TAGS) };
        Object.assign(entry, { method: 'POST', query: ['uploads'], upload: upload.id });
        uploads.push(upload);
      },
      finishUpload: () => {
        const upload = pick(uploads.filter(({ ready }) => ready < begin));
        if (!upload) return kinds.read();
        Object.assign(entry, { method: 'POST', query: ['uploadId'], upload: upload.id });
        const allowed = ask('', 'new', 'new', 'same', 'same');
        if (upload.done) return void (entry.etag = `"${upload.tag}"`); // the same answer again, whatever is asked now
        if (!allowed) return void (entry.status = 412);
        const act = save(upload.tag, chance(0.5) ? upload.at : at)(); // Amazon may treat it as old as its start
        return () => {
          upload.done = true;
          act();
        };
      },
    };
    const act = pick([kinds.save, kinds.save, kinds.save, kinds.delete, kinds.read, kinds.readNews, kinds.readOldVersion, kinds.startUpload, kinds.finishUpload, kinds.finishUpload, kinds.deleteMany, ...(keepsVersions ? [kinds.deleteVersion] : [])])();

    // Some answers get lost or are errors. The server may have done the work all the same.
    const trouble = entry.query[0] !== 'uploads' && !seenNews && chance(0.12);
    if (!trouble || chance(0.5)) act?.();
    if (trouble) Object.assign(entry, chance(0.5) ? { status: 0, end: undefined, code: 'ClientLeft' } : { status: 500, code: 'InternalError' }, { etag: undefined });
    quietSince = Math.max(quietSince, end);
    return entry;
  });
}

test('never accuses a server that keeps the rules', () => {
  for (let seed = 0; seed < 40_000; seed++) {
    const entries = history(seed, true);
    assert.deepEqual(findIgnoredConditions(entries).map(({ kind, begin }) => ({ kind, begin })), [], `seed ${seed}: ${JSON.stringify(entries)}`);
  }
});

test('and the same requests do catch a server that breaks them', () => {
  let caught = 0;
  for (let seed = 0; seed < 5000; seed++) caught += findIgnoredConditions(history(seed, false)).length > 0;
  assert.ok(caught > 500, `caught ${caught} of 5000`);
});
