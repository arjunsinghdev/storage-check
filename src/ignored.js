// Finds conditions the server accepted but did not apply.
//
// A test can ask "save this only if no file has this name" (If-None-Match: *) or "only if the file
// is still the version I read" (If-Match: <ETag>). A server that can't do this should refuse. Some
// answer 200 and overwrite the file, so a lock built on it silently stops working.
//
// Nothing here is guessed from the server's name. A case is reported only when the recorded requests
// prove it: the file must have been there, or changed, at that moment. When requests overlapped and
// either order was possible, it stays quiet.
import { locate, operation, place } from './operations.js';

const WRITES = ['PutObject', 'CopyObject', 'CompleteMultipartUpload'];
const MAX_PER_FILE = 1000; // keeps the comparison quick when a test hammers one file

export function findIgnoredConditions(entries) {
  const found = [];
  const { files, wide } = sortChanges(entries);
  for (const changes of files.values()) {
    if (changes.length < 2 || !changes.some((change) => change.onlyIfNew || change.onlyIfVersion)) continue; // nothing to compare
    const own = firstPart(changes);
    const all = [...own, ...relevant(wide, own)];
    for (const change of own) {
      if (!change.worked) continue;
      if (change.onlyIfNew && fileWasThere(change, all)) found.push({ kind: 'only-if-new', ...change });
      if (change.onlyIfVersion && fileHadChanged(change, all)) found.push({ kind: 'only-if-unchanged', ...change });
    }
  }
  return found.sort((a, b) => a.begin - b.begin);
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
  const moments = own.flatMap(({ since, begin, end }) => [since ?? begin, begin, end]).sort((a, b) => a - b);
  const [first, last] = [moments[0], moments.at(-1)];
  const different = new Map();
  for (const change of wide) {
    if (change.end <= first || change.begin >= last || !change.touches(own[0])) continue;
    different.set(`${countBefore(moments, change.begin)} ${countBefore(moments, change.end)}`, change);
  }
  return different.values();
}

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
function sortChanges(entries) {
  const files = new Map();
  const wide = [];
  const uploads = new Map(); // when the first multipart upload of each file started
  const severalPlaces = new Set(entries.map(place)).size > 1;
  for (const entry of entries) {
    const name = operation(entry);
    const { bucket, key } = locate(entry);
    const where = place(entry);
    const file = `${where} ${bucket}/${key}`;
    if (name === 'CreateMultipartUpload') uploads.set(file, Math.min(entry.begin, uploads.get(file) ?? Infinity));

    // A read that finds nothing also counts: the file was gone at that moment.
    const missing = entry.status === 404 && ['GetObject', 'HeadObject'].includes(name);
    const refused = entry.status >= 400 && entry.status < 500;
    if (!missing && (refused || harmless(entry.method, name, where))) continue;

    const end = entry.end ?? Infinity; // no answer: the server may still act on it later
    const oneFile = WRITES.includes(name) || missing || (name === 'DeleteObject' && !entry.options.includes('x-minio-force-delete'));
    if (!oneFile) {
      const inBucket = (other) => !ONE_BUCKET.includes(name) || other.bucket === bucket;
      // Once a bucket has such a rule, the server may change files by itself at any time.
      const lasts = entry.query.includes('lifecycle') || entry.query.includes('replication');
      wide.push({ begin: entry.begin, end: lasts ? Infinity : end, removes: true, restores: true, touches: (other) => other.place !== where || inBucket(other) });
      continue;
    }
    // Sent to another host name, it may be about any file here: see place().
    if (severalPlaces && !missing) wide.push({ begin: entry.begin, end, removes: true, restores: true, touches: (other) => other.place !== where });

    const writes = WRITES.includes(name);
    const oneVersion = entry.query.includes('versionId');
    if (!files.has(file)) files.set(file, []);
    files.get(file).push({
      operation: name, place: where, bucket, key, begin: entry.begin, end, missing,
      worked: entry.end !== undefined && entry.status >= 200 && entry.status < 300 && !entry.code,
      removes: !writes,
      restores: !writes && !missing && oneVersion, // may bring an older version back
      etag: bare(entry.etag),
      onlyIfNew: entry['if-none-match']?.trim() === '*',
      // "*" and lists fit more than one version, and with a versionId servers don't agree on what to compare.
      onlyIfVersion: /[*,]/.test(entry['if-match']) || oneVersion ? undefined : bare(entry['if-match']),
    });
  }
  // Amazon may treat a multipart upload as old as its start, so a delete or save after that can win from it.
  for (const [file, changes] of files) {
    for (const change of changes) if (change.operation === 'CompleteMultipartUpload') change.since = uploads.get(file) ?? 0;
  }
  return { files, wide };
}

// The other wide operations, and all unknown ones, may reach every bucket.
const ONE_BUCKET = ['DeleteObjects', 'DeleteObject', 'DeleteBucket', 'PostObject', 'CreateBucket', 'PutBucketLifecycleConfiguration'];

// Can't change what is in a file. Anything we don't know may have changed every file, such as a call that resets a test server.
function harmless(method, name, where) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return true;
  if (name === 'CreateBucket') return !where; // on "bucket.example.com" this may have been a file
  if (['CreateMultipartUpload', 'UploadPart', 'UploadPartCopy', 'AbortMultipartUpload'].includes(name)) return true;
  if (['PutBucketLifecycleConfiguration', 'PutBucketReplication'].includes(name)) return false;
  return /^(Put|Delete)(Bucket|Object)[A-Z]/.test(name); // settings, such as PutObjectTagging
}

const bare = (etag) => etag?.trim().replace(/^W\//, '').replaceAll('"', '') || undefined;
const before = (a, b) => a.end < b.begin;

// Could `other` have taken effect after `first` did and before `last` did?
function between(other, first, last) {
  if (other === first || other === last) return false;
  // "Not found" while neither was finished: the file just wasn't there yet.
  if (other.missing && other.begin < Math.min(first.end, last.end)) return false;
  return other.end > (first.since ?? first.begin) && other.begin < Math.max(first.end, last.end);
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

// True if the file certainly wasn't the version `change` asked for.
function fileHadChanged(change, all) {
  const wanted = change.onlyIfVersion;
  const previous = all.findLast((other) => other !== change && other.worked && !other.restores && before(other, change));
  // After a delete, only something that brings the file back matters.
  const matters = (other) => !previous.removes || !other.removes || other.restores;
  if (previous && !all.some((other) => matters(other) && between(other, previous, change))) {
    // Deleting a file that is already gone is fine: Amazon says yes to that, whatever version was asked for.
    if (previous.removes ? !change.removes : previous.etag && previous.etag !== wanted) return true;
  }

  // Two requests can't both replace the same version, unless something put that version back in between.
  if (!change.removes && (!change.etag || change.etag === wanted)) return false;
  return all.some((other) => {
    if (other === change || !other.worked || other.onlyIfVersion !== wanted || other.begin > change.begin) return false;
    if (!other.removes && (!other.etag || other.etag === wanted)) return false;
    if (other.removes && change.removes) return false; // the second one found nothing to delete
    const deletes = other.removes || change.removes;
    const excuses = (third) => (third.removes ? third.restores || deletes : !third.etag || third.etag === wanted);
    return !all.some((third) => excuses(third) && between(third, other, change));
  });
}
