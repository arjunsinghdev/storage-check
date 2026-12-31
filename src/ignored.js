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
const MAX_PER_FILE = 5000; // keeps the comparison quick when a test hammers one file

export function findIgnoredConditions(entries) {
  const found = [];
  for (const changes of changesByFile(entries).values()) {
    changes.sort((a, b) => a.begin - b.begin);
    // Past the limit we can't see everything that happened, so don't judge anything there.
    const limit = changes[MAX_PER_FILE]?.begin ?? Infinity;
    const seen = changes.slice(0, MAX_PER_FILE);
    for (const change of seen) {
      if (!change.worked || change.end >= limit) continue;
      if (change.onlyIfNew && fileWasThere(change, seen)) found.push({ kind: 'only-if-new', ...change });
      if (change.onlyIfVersion && fileHadChanged(change, seen)) found.push({ kind: 'only-if-unchanged', ...change });
    }
  }
  return found.sort((a, b) => a.begin - b.begin);
}

// Everything that wrote or may have removed each file, as { begin, end, worked, removes, etag, ... }.
function changesByFile(entries) {
  const files = new Map();
  const wholeBucket = [];
  for (const entry of entries) {
    const name = operation(entry);
    const { bucket, key } = locate(entry);
    const refused = entry.status >= 400 && entry.status < 500;
    const change = {
      operation: name, bucket, key, begin: entry.begin,
      end: entry.end ?? Infinity, // no answer: the server may still act on it later
      worked: entry.end !== undefined && entry.status >= 200 && entry.status < 300 && !entry.code,
      etag: bare(entry.etag),
      onlyIfNew: entry['if-none-match']?.trim() === '*',
      onlyIfVersion: entry['if-match']?.trim() === '*' ? undefined : bare(entry['if-match']),
    };
    // A read that finds nothing also counts as a removal: the file was gone at that moment.
    const missing = entry.status === 404 && ['GetObject', 'HeadObject'].includes(name);
    if (refused && !missing) continue;

    if (WRITES.includes(name) || name === 'DeleteObject' || missing) {
      change.removes = !WRITES.includes(name);
      const file = `${bucket}/${key}`;
      if (!files.has(file)) files.set(file, []);
      files.get(file).push(change);
    } else if (['DeleteObjects', 'DeleteBucket', 'PutBucketLifecycleConfiguration'].includes(name)) {
      change.removes = true;
      // Once it has a lifecycle rule, the server may delete files by itself at any time.
      if (name === 'PutBucketLifecycleConfiguration') change.end = Infinity;
      wholeBucket.push(change);
    }
  }
  for (const [file, changes] of files) {
    if (!changes.some((change) => change.onlyIfNew || change.onlyIfVersion)) files.delete(file); // nothing to judge
    else changes.push(...wholeBucket.filter((removal) => removal.bucket === changes[0].bucket));
  }
  return files;
}

const bare = (etag) => etag?.trim().replace(/^W\//, '').replaceAll('"', '') || undefined;
const before = (a, b) => a.end < b.begin;

// Could `other` have taken effect after `first` started and before `last` finished?
const between = (other, first, last) => other !== first && other !== last && other.end > first.begin && other.begin < Math.max(first.end, last.end);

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
  const previous = all.findLast((other) => other !== change && other.worked && !other.removes && before(other, change));
  if (previous?.etag && previous.etag !== wanted && !all.some((other) => between(other, previous, change))) return true;

  // Two requests can't both replace the same version, unless something put that version back in between.
  if (!change.removes && (!change.etag || change.etag === wanted)) return false;
  return all.some((other) => {
    if (other === change || !other.worked || other.onlyIfVersion !== wanted || other.begin > change.begin) return false;
    if (!other.removes && (!other.etag || other.etag === wanted)) return false;
    return !all.some((third) => !third.removes && (!third.etag || third.etag === wanted) && between(third, other, change));
  });
}
