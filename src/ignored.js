// Finds conditions the server accepted but did not apply.
//
// A test can ask "save this only if no file has this name" (If-None-Match: *) or "only if the file
// is still the version I read" (If-Match: <ETag>). A server that can't do this should refuse. Some
// answer 200 and overwrite the file, so a lock built on it silently stops working.
//
// Nothing here is guessed from the server's name. A case is reported only when the recorded requests
// prove it: the file must have been there, or changed, at that moment. When requests overlapped and
// either order was possible, it stays quiet.
import { decode, locate, operation, place } from './operations.js';

const WRITES = ['PutObject', 'CopyObject', 'CompleteMultipartUpload'];
const MAX_PER_FILE = 1000; // keeps the comparison quick when a test hammers one file

export function findIgnoredConditions(entries) {
  const found = [];
  const { files, wide, elsewhere, shown } = sortChanges(entries);
  for (const changes of files.values()) {
    if (changes.length < 2 || !changes.some((change) => change.onlyIfNew || change.onlyIfVersion)) continue; // nothing to compare
    const own = firstPart(shorten(changes));
    const all = [...own, ...relevant([...wide, ...nearby(changes[0]).flatMap((name) => elsewhere.get(name) ?? [])], own)];
    for (const change of own) {
      if (!change.worked) continue;
      if (change.onlyIfNew && fileWasThere(change, all)) found.push({ kind: 'only-if-new', ...change });
      if (change.onlyIfVersion && fileHadChanged(change, all, shown.get(version(change, change.onlyIfVersion)) ?? [])) found.push({ kind: 'only-if-unchanged', ...change });
    }
  }
  return found.sort((a, b) => a.begin - b.begin);
}

// A test can ask for a file thousands of times while it waits. Of the "not found" answers between
// the same two changes, one says as much as all of them.
function shorten(changes) {
  const moments = momentsOf(changes.filter((change) => !change.missing));
  const seen = new Set();
  return changes.filter(({ missing, begin, end }) => {
    if (!missing) return true;
    const gap = `${countBefore(moments, begin)} ${countBefore(moments, end)}`;
    return !seen.has(gap) && seen.add(gap);
  });
}

// Oldest first. What happened after the limit is unknown, so a request that was still busy then proves nothing.
function firstPart(changes) {
  changes.sort((a, b) => a.begin - b.begin);
  const limit = changes[MAX_PER_FILE]?.begin;
  if (limit === undefined) return changes;
  return changes.slice(0, MAX_PER_FILE).map((change) => (change.end < limit ? change : { ...change, end: Infinity, worked: false }));
}

// The wide changes that could have touched this file. A test suite can clean up thousands of times between
// two changes of one file, and then one of those says as much as all of them.
function relevant(wide, own) {
  const moments = momentsOf(own);
  const [first, last] = [moments[0], moments.at(-1)];
  const different = new Map();
  for (const change of wide) {
    if (change.end <= first || change.begin >= last || !change.touches(own[0])) continue;
    different.set(`${countBefore(moments, change.begin)} ${countBefore(moments, change.end)}`, change);
  }
  return different.values();
}

const momentsOf = (changes) => changes.flatMap(({ since, begin, end }) => [since ?? begin, begin, end]).sort((a, b) => a - b);

function countBefore(moments, time) {
  let [low, high] = [0, moments.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (moments[middle] < time) low = middle + 1;
    else high = middle;
  }
  return low;
}

// files: everything that wrote or may have removed each file.
// wide: everything that may have changed other files too, with a function that says which.
// elsewhere: changes of one file that may be about another file here, because we can't know what the
// host name stands for: see place(). Kept in small lists, so each file is only compared with a few.
// shown: when a read showed a version of a file.
function sortChanges(entries) {
  const files = new Map();
  const shown = new Map();
  const wide = [];
  const elsewhere = new Map();
  const uploads = new Map(); // when each multipart upload started
  const completed = new Map(); // and the request that finished it
  const severalNames = new Set(entries.map(place)).size > 1 || entries.some((entry) => oneSlash(decode(entry.path)) !== decode(entry.path));
  for (const entry of [...entries].sort((a, b) => a.begin - b.begin)) {
    const name = operation(entry);
    const { bucket, key } = locate(entry);
    const where = place(entry);
    const path = decode(entry.path);
    const file = `${where} ${path}`;
    const upload = `${sameEnding(path)} ${entry.upload}`; // the host name can differ
    if (name === 'CreateMultipartUpload' && !uploads.has(upload)) uploads.set(upload, entry.begin);

    // A read that finds nothing also counts: the file was gone at that moment.
    const read = !entry.query.includes('versionId') && ['GetObject', 'HeadObject', 'GET file or bucket', 'HEAD file or bucket'].includes(name);
    const missing = read && entry.status === 404;
    if (read && entry.etag) add(shown, version({ place: where, path }, bare(entry.etag)), entry.begin);
    const refused = (entry.status >= 400 && entry.status < 500) || entry.status === 501; // 501: the server doesn't have this
    if (!missing && (refused || harmless(entry.method, name))) continue;

    const end = entry.end ?? Infinity; // no answer: the server may still act on it later
    const oneFile = WRITES.includes(name) || missing || (name === 'DeleteObject' && !entry.options.some((option) => option.endsWith('-force-delete')));
    // MinIO and RustFS unpack an archive that is sent with this header into many files.
    if (!oneFile || entry.options.some((option) => option.endsWith('snowball-auto-extract'))) {
      const root = `/${path.split('/')[1]}`; // the bucket, or "/" when the whole host is one
      const inBucket = (other) => !ONE_BUCKET.includes(name) || root === '/' || other.path === root || other.path.startsWith(`${root}/`);
      // Once a bucket has such a rule, the server may change files by itself at any time.
      const lasts = entry.query.includes('lifecycle') || entry.query.includes('replication');
      wide.push({ begin: entry.begin, end: lasts ? Infinity : end, removes: true, restores: true, touches: (other) => other.place !== where || inBucket(other) });
      continue;
    }
    // "/b/a" at one host name and "/a" at another can be one file, and so can "/a" and "/a".
    // SeaweedFS also sees "/b//a" and "/b/a" as one file.
    const sameFile = (other) => {
      const [one, two] = [oneSlash(other.path), oneSlash(path)];
      return other.place === where ? one === two && other.path !== path : one.endsWith(two) || two.endsWith(one);
    };
    if (severalNames && !missing) add(elsewhere, sameEnding(path), { begin: entry.begin, end, removes: true, restores: true, touches: sameFile });
    // At "name.localhost", "/b" or "/b/" can still be a bucket, and then everything in it is gone.
    if (where && name === 'DeleteObject' && /^\/[^/]+\/?$/.test(path)) add(elsewhere, inside(path), { begin: entry.begin, end, removes: true, restores: true, touches: (other) => other.path !== path });

    const writes = WRITES.includes(name);
    const oneVersion = entry.query.includes('versionId');
    const change = {
      operation: name, place: where, path, bucket, key, begin: entry.begin, end, missing,
      worked: entry.end !== undefined && entry.status >= 200 && entry.status < 300 && !entry.code,
      removes: !writes,
      restores: !writes && !missing && oneVersion, // may bring an older version back
      etag: bare(entry.etag),
      onlyIfNew: entry['if-none-match']?.trim() === '*',
      // "*" and lists fit more than one version, and with a versionId servers don't agree on what to compare.
      onlyIfVersion: /[*,]/.test(entry['if-match']) || oneVersion ? undefined : bare(entry['if-match']),
    };
    if (name === 'CompleteMultipartUpload') {
      // Amazon may treat a multipart upload as old as its start, so a delete or save after that can win from it.
      change.since = uploads.get(upload) ?? 0;
      // An upload can be finished only once. Asking again just gets the same answer again.
      const earlier = entry.upload && completed.get(upload);
      if (earlier) {
        const sameCondition = earlier.onlyIfNew === change.onlyIfNew && earlier.onlyIfVersion === change.onlyIfVersion;
        if (earlier.worked && (sameCondition || before(earlier, change))) continue;
        if (!earlier.worked) Object.assign(earlier, { ...change, begin: earlier.begin, end: change.worked ? end : Math.max(end, earlier.end) });
        // Either try may have done it, so the condition of the other may never have mattered.
        if (!sameCondition) Object.assign(earlier, { onlyIfNew: false, onlyIfVersion: undefined });
        continue;
      }
      completed.set(upload, change);
    }
    add(files, file, change);
  }
  return { files, wide, elsewhere, shown };
}

const nearby = ({ path }) => [sameEnding(path), inside(path)];
const oneSlash = (path) => path.replace(/[\\/]+/g, '/');
const inside = (path) => `in /${path.split('/')[1]}/`;
const sameEnding = (path) => oneSlash(path).replace(/.*(?=\/)/s, '');

function add(lists, name, item) {
  if (lists.has(name)) lists.get(name).push(item);
  else lists.set(name, [item]);
}

// The other wide operations, and all unknown ones, may reach every bucket.
const ONE_BUCKET = ['DeleteObjects', 'DeleteObject', 'DeleteBucket', 'PostObject', 'PutBucketLifecycleConfiguration', 'PUT file or bucket', 'DELETE file or bucket'];

// Can't change what is in a file. Anything we don't know may have changed every file, such as a call that resets a test server.
function harmless(method, name) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return true;
  if (['CreateBucket', 'SelectObjectContent', 'CreateMultipartUpload', 'UploadPart', 'UploadPartCopy', 'AbortMultipartUpload'].includes(name)) return true;
  if (['PutBucketLifecycleConfiguration', 'PutBucketReplication'].includes(name)) return false;
  return /^(Put|Delete)(Bucket|Object)[A-Z]/.test(name); // settings, such as PutObjectTagging
}

const version = ({ place, path }, etag) => `${place} ${path} ${etag}`;
const bare = (etag) => etag?.trim().replace(/^W\//, '').replaceAll('"', '') || undefined;
const before = (a, b) => a.end < b.begin;

// Could `other` have taken effect after `first` did and before `last` did?
function between(other, first, last) {
  if (other === first || other === last) return false;
  // "Not found" while neither was finished: the file just wasn't there yet.
  if (other.missing && other.begin < Math.min(first.end, last.end)) return false;
  // When they overlapped, either may have been the first.
  const start = Math.min(first.since ?? first.begin, before(first, last) ? Infinity : (last.since ?? last.begin));
  return other.end > start && other.begin < Math.max(first.end, last.end);
}

// True if the file certainly existed when `change` was told "only if it doesn't exist".
function fileWasThere(change, all) {
  const survived = (write) => !all.some((other) => other.removes && between(other, write, change));
  const writes = all.filter((other) => other !== change && other.worked && !other.removes && other.begin < change.begin);
  const earlier = writes.findLast((write) => before(write, change));
  if (earlier && survived(earlier)) return true;
  // Two overlapping "only if new" writes can't both be first, whichever order they ran in.
  return writes.some((write) => write.onlyIfNew && !before(write, change) && survived(write));
}

// True if the file certainly wasn't the version `change` asked for. reads: when a read showed that version.
function fileHadChanged(change, all, reads) {
  const wanted = change.onlyIfVersion;
  // The file had that version after `first`, so someone changed it without going through the recorder.
  const cameBack = (first, last) => reads[countBefore(reads, last.end) - 1] > first.end;
  const previous = all.findLast((other) => other !== change && other.worked && !other.restores && before(other, change));
  // After a delete, only something that brings the file back matters.
  const matters = (other) => !previous.removes || !other.removes || other.restores;
  if (previous && !cameBack(previous, change) && !all.some((other) => matters(other) && between(other, previous, change))) {
    // Deleting a file that is already gone is fine: Amazon says yes to that, whatever version was asked for.
    if (previous.removes ? !change.removes : previous.etag && previous.etag !== wanted) return true;
  }

  // Two requests can't both replace the same version, unless something put that version back in between.
  if (!change.removes && (!change.etag || change.etag === wanted)) return false;
  return all.some((other) => {
    if (other === change || !other.worked || other.onlyIfVersion !== wanted || other.begin > change.begin) return false;
    if (cameBack(other, change) || cameBack(change, other)) return false; // when they overlapped, either may have been the first
    if (!other.removes && (!other.etag || other.etag === wanted)) return false;
    if (other.removes && change.removes) return false; // the second one found nothing to delete
    const deletes = other.removes || change.removes;
    const excuses = (third) => (third.removes ? third.restores || deletes : !third.etag || third.etag === wanted);
    return !all.some((third) => excuses(third) && between(third, other, change));
  });
}
