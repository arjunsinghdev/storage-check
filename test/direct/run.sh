#!/usr/bin/env bash
# Runs one tool straight against one storage server, several times. The recorder isn't used here, so it can't be the cause.
# With "garage-guarded", guard.js stands in front of Garage and refuses what Garage should have refused.
# If the losses stop then, the ignored conditions were the cause.
# Usage: run.sh SERVER TOOL TIMES, on Linux with Docker. It removes the server again at the end. See README.md here.
set -euo pipefail
server="$1" tool="$2" times="$3"
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)" name="storage-check-direct-$$" guard=
trap '[ -z "$guard" ] || kill "$guard" 2> /dev/null || true; docker rm -f "$name" > /dev/null 2>&1 || true' EXIT
export AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1 AWS_ACCESS_KEY_ID=test-key AWS_SECRET_ACCESS_KEY=test-secret
buckets=(); for i in $(seq "$times"); do buckets+=("work$i"); done

case "$server" in
  garage*) # as in https://garagehq.deuxfleurs.fr/documentation/quick-start/
    port=3900
    cat > "$work/garage.toml" <<TOML
metadata_dir = "/var/lib/garage/meta"
data_dir = "/var/lib/garage/data"
db_engine = "sqlite"
replication_factor = 1
rpc_bind_addr = "[::]:3901"
rpc_public_addr = "127.0.0.1:3901"
rpc_secret = "$(openssl rand -hex 32)"
[s3_api]
s3_region = "us-east-1"
api_bind_addr = "[::]:3900"
TOML
    docker run -d --rm --name "$name" -p 3900:3900 -v "$work/garage.toml:/etc/garage.toml:ro" --tmpfs /var/lib/garage dxflrs/garage:v2.6.0
    garage() { docker exec "$name" /garage "$@" 2>/dev/null; }
    until garage status > /dev/null; do sleep 1; done
    garage layout assign -z dc1 -c 1G "$(garage node id -q | cut -d@ -f1)"
    garage layout apply --version 1 > /dev/null
    garage key create test > "$work/key.txt"
    AWS_ACCESS_KEY_ID="$(grep -oE 'GK[0-9a-f]{24}' "$work/key.txt" | head -1)"
    AWS_SECRET_ACCESS_KEY="$(grep -oE '\b[0-9a-f]{64}\b' "$work/key.txt" | head -1)"
    for bucket in "${buckets[@]}"; do
      garage bucket create "$bucket" > /dev/null
      garage bucket allow --read --write --owner "$bucket" --key test > /dev/null
    done ;;
  seaweedfs) port=8333; docker run -d --rm --name "$name" -p 8333:8333 -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY chrislusf/seaweedfs:4.40 mini -dir=/data ;;
  rustfs) port=9000; docker run -d --rm --name "$name" -p 9000:9000 -e RUSTFS_ACCESS_KEY="$AWS_ACCESS_KEY_ID" -e RUSTFS_SECRET_KEY="$AWS_SECRET_ACCESS_KEY" rustfs/rustfs:1.1.0 ;;
  versitygw) port=7070; docker run -d --rm --name "$name" -p 7070:7070 --tmpfs /data -e ROOT_ACCESS_KEY="$AWS_ACCESS_KEY_ID" -e ROOT_SECRET_KEY="$AWS_SECRET_ACCESS_KEY" versity/versitygw:v1.12.0 posix /data ;;
  minio) port=9000; docker run -d --rm --name "$name" -p 9000:9000 -e MINIO_ROOT_USER="$AWS_ACCESS_KEY_ID" -e MINIO_ROOT_PASSWORD="$AWS_SECRET_ACCESS_KEY" pgsty/minio:RELEASE.2026-08-04T00-00-00Z server /data ;;
esac
export AWS_ENDPOINT_URL="http://127.0.0.1:$port"
if [[ "$server" != garage* ]]; then
  for bucket in "${buckets[@]}"; do until aws s3 mb "s3://$bucket" > /dev/null 2>&1 || aws s3 ls "s3://$bucket" > /dev/null 2>&1; do sleep 1; done; done
fi
if [ "$server" = garage-guarded ]; then
  node "$here/guard.js" 9200 "$port" > "$work/guard.txt" &
  guard=$!
  export AWS_ENDPOINT_URL=http://127.0.0.1:9200
  until curl -s -o /dev/null "$AWS_ENDPOINT_URL"; do sleep 0.2; done
fi
echo "Ready: $server at $AWS_ENDPOINT_URL"

python() { [ -x "$work/python/bin/python" ] || { python3 -m venv "$work/python"; "$work/python/bin/pip" install --quiet "${@:1:1}" pyarrow; }; "$work/python/bin/python" "${@:2}"; }
for bucket in "${buckets[@]}"; do
  echo "--- round ${bucket#work}"
  case "$tool" in
    curl) # nothing but curl: the same file twice with "only if new", then "only if unchanged" with an old ETag
      put() { curl -s -o "$work/answer.txt" -D "$work/headers.txt" -w '%{http_code}' --aws-sigv4 aws:amz:us-east-1:s3 --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" -H 'x-amz-content-sha256: UNSIGNED-PAYLOAD' "$@"; }
      url="$AWS_ENDPOINT_URL/$bucket/lock"
      new="$(put -X PUT -H 'If-None-Match: *' --data-binary first "$url")"
      etag="$(tr -d '\r' < "$work/headers.txt" | sed -n 's/^etag: //Ip')"
      again="$(put -X PUT -H 'If-None-Match: *' --data-binary second "$url")"
      put "$url" > /dev/null; now="$(cat "$work/answer.txt")"
      put -X PUT --data-binary third "$url" > /dev/null
      stale="$(put -X PUT -H "If-Match: $etag" --data-binary fourth "$url")"
      put "$url" > /dev/null
      echo "RESULT curl: create $new, create again $again (file says '$now'), save with an old ETag $stale (file says '$(cat "$work/answer.txt")')" ;;
    tofu) bash "$here/../tools/terraform.sh" tofu "$bucket" ;;
    tofu-new-project) NEW_PROJECT=1 bash "$here/../tools/terraform.sh" tofu "$bucket" ;;
    pyn) # Pyn's own storage tests, built by real-projects.yml
      chmod +x pyn-s3-tests
      PYN_S3_TEST_ENDPOINT="$AWS_ENDPOINT_URL" PYN_S3_TEST_BUCKET="$bucket" PYN_S3_TEST_REGION=us-east-1 PYN_S3_TEST_PATH_STYLE=true \
        PYN_S3_TEST_ACCESS_KEY_ID="$AWS_ACCESS_KEY_ID" PYN_S3_TEST_SECRET_ACCESS_KEY="$AWS_SECRET_ACCESS_KEY" ./pyn-s3-tests --ignored real_endpoint:: ;;
    deltalake==*) python "$tool" "$here/../tools/tables.py" delta "$bucket" ;;
    icechunk==* | slatedb==*) python "$tool" "$here/../tools/writers.py" "${tool%%==*}" "$bucket" ;;
  esac
done
[ "$server" != garage-guarded ] || { echo "The guard refused:"; sort "$work/guard.txt" | uniq -c; }
