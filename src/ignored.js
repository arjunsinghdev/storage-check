// Finds conditions the server accepted but did not apply.
//
// A test can ask "save this only if no file has this name" (If-None-Match: *) or "only if the file
// is still the version I read" (If-Match: <ETag>). A server that can't do this should refuse. Some
// answer 200 and overwrite the file, so a lock built on it silently stops working.
//
// Nothing here is guessed from the server's name. A case is reported only when the recorded requests
// prove it: the file must have been there, or changed, at that moment. When requests overlapped and
// either order was possible, it stays quiet.
import { locate, operation } from './operations.js';

const WRITES = ['PutObject', 'CopyObject', 'CompleteMultipartUpload'];
const MAX_PER_FILE = 1000; // keeps the comparison quick when a test hammers one file

export function findIgnoredConditions(entries) {
  const found = [];
  const { files, bucketWide } = sortChanges(entries);
  for (const own of files.values()) {
    if (own.length < 2 || !own.some((change) => change.onlyIfNew || change.onlyIfVersion)) continue; // nothing to compare
    const all = firstPart([...own, ...bucketWide.filter((change) => change.bucket === own[0].bucket)]);
    for (const change of all) {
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

// Everything that wrote or may have removed each file, and everything that may have touched a whole bucket.
function sortChanges(entries) {
  const files = new Map();
  const bucketWide = [];
  const uploads = new Map(); // when the first multipart upload of each file started
  for (const entry of entries) {
    const name = operation(entry);
    const { bucket, key } = locate(entry);
    const file = `${bucket}/${key}`;
    if (name === 'CreateMultipartUpload') uploads.set(file, Math.min(entry.begin, uploads.get(file) ?? Infinity));

    // A read that finds nothing also counts: the file was gone at that moment.
    const missing = entry.status === 404 && ['GetObject', 'HeadObject'].includes(name);
    const refused = entry.status >= 400 && entry.status < 500;
    if (!missing && (refused || harmless(entry.method, name))) continue;

    const writes = WRITES.includes(name);
    const oneVersion = entry.query.includes('versionId');
    const change = {
      operation: name, bucket, key, begin: entry.begin, missing,
      end: entry.end ?? Infinity, // no answer: the server may still act on it later
      worked: entry.end !== undefined && entry.status >= 200 && entry.status < 300 && !entry.code,
      removes: !writes,
      restores: !writes && !missing && (name !== 'DeleteObject' || oneVersion), // may bring an older version back
      etag: bare(entry.etag),
      onlyIfNew: entry['if-none-match']?.trim() === '*',
      // "*" and lists fit more than one version, and with a versionId servers don't agree on what to compare.
      onlyIfVersion: /[*,]/.test(entry['if-match']) || oneVersion ? undefined : bare(entry['if-match']),
    };
    if (writes || missing || name === 'DeleteObject') {
      if (!files.has(file)) files.set(file, []);
      files.get(file).push(change);
    } else {
      // Once a bucket has a lifecycle rule, the server may delete files by itself at any time.
      if (name === 'PutBucketLifecycleConfiguration') change.end = Infinity;
      bucketWide.push(change);
    }
  }
  // Amazon may treat a multipart upload as old as its start, so a delete or save after that can win from it.
  for (const [file, changes] of files) {
    for (const change of changes) if (change.operation === 'CompleteMultipartUpload') change.since = uploads.get(file) ?? 0;
  }
  return { files, bucketWide };
}

// Can't change what is in a file. Anything we don't know may have changed every file in the bucket.
function harmless(method, name) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return true;
  if (['CreateBucket', 'CreateMultipartUpload', 'UploadPart', 'UploadPartCopy', 'AbortMultipartUpload'].includes(name)) return true;
  return /^(Put|Delete)(Bucket|Object)[A-Z]/.test(name) && name !== 'PutBucketLifecycleConfiguration'; // settings, such as PutObjectTagging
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
