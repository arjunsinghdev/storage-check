#!/usr/bin/env bash
# Uses the real AWS command line against the server the action started, the way a project's tests would.
# Usage: real-server.sh SERVER BUCKET
set -euo pipefail
server="$1" bucket="$2" logic="$(cd "$(dirname "$0")/../src" && pwd)/ignored.js"
cd "$(mktemp -d)"
s3api() { aws s3api "$@" --bucket "$bucket"; }

echo "A small file and a 20 MB one, sent in parts, come back unchanged"
echo "hello" > small; head -c 20000000 /dev/urandom > large
for file in small large; do
  aws s3 cp --only-show-errors "$file" "s3://$bucket/folder/$file with space"
  aws s3 cp --only-show-errors "s3://$bucket/folder/$file with space" "$file.back"
  cmp "$file" "$file.back"
done
test "$(s3api list-objects-v2 --query 'length(Contents)')" = 2

echo "A lock: save the file only if it doesn't exist, twice"
s3api put-object --key lock --body small --if-none-match '*' > /dev/null
if s3api put-object --key lock --body large --if-none-match '*' > /dev/null 2> refused; then second=accepted; else second=refused; grep -q PreconditionFailed refused; fi
echo "The second one was $second"

echo "Tags, which not every server has"
s3api put-object-tagging --key lock --tagging 'TagSet=[{Key=a,Value=b}]' || echo "No tags on $server"

aws s3 rm --recursive --only-show-errors "s3://$bucket"
test "$(s3api list-objects-v2 --query 'length(Contents || `[]`)')" = 0

echo "The report agrees with what we just saw"
node --input-type=module - "$(ls -t "$RUNNER_TEMP"/storage-check-*/requests.jsonl | head -1)" "$second" "$logic" <<'JS'
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [file, second, source] = process.argv.slice(2);
const { findIgnoredConditions } = await import(pathToFileURL(source));
const entries = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const ignored = findIgnoredConditions(entries).map((one) => `${one.kind} ${one.key}`);
const expected = second === 'accepted' ? ['only-if-new lock'] : [];
if (JSON.stringify(ignored) !== JSON.stringify(expected)) throw new Error(`expected ${expected}, found ${ignored}`);
console.log(`${entries.length} requests recorded, ${ignored.length} ignored`);
JS
