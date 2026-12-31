# Storage check

Run your own storage tests on real S3-style servers, and see what each one refused **or quietly ignored**.

Many apps say they work with "any S3-compatible storage", but test on one server. The others differ in small ways. The worst kind is silent: you ask to save a file only if it doesn't exist, the server answers `200 OK`, and overwrites it. Your tests may pass, and your lock doesn't work.

This GitHub Action starts a real server, points your tests at it, and explains what happened.

```yaml
jobs:
  storage:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        server: [garage, seaweedfs, rustfs, versitygw, minio]
    steps:
      - uses: actions/checkout@v5
      - uses: ./storage-check
        with:
          server: ${{ matrix.server }}
          buckets: my-test-bucket
      - run: npm test   # or whatever runs your storage tests
```

Most AWS libraries need nothing else, because the action sets `AWS_ENDPOINT_URL`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_REGION`. If your tests use their own settings, use the [outputs](#outputs). Turn on **path-style addresses** in your client (`forcePathStyle: true` in JavaScript).

## The report

It's on the run's summary page. This is what the AWS command line gets on Garage when it creates the same lock twice:

> ## Ignored without an error
> The server said yes to these, but didn't do what was asked. Your tests may still have passed.
>
> - **"Only if the file doesn't exist" was ignored 1 time.** Example: `second/lock`. The file was already there. So the PutObject with `If-None-Match: *` should have been refused with 412, but the server said yes and replaced the file.
>
> Anything built on this, such as a lock or a "create once" step, isn't safe on this server. Garage lists this as a [known limit](https://garagehq.deuxfleurs.fr/documentation/reference-manual/known-issues/) that its design rules out.

It also lists every kind of request the server refused and which S3 features your tests used. If your tests never reached the server, it says so.

## Servers

| `server` | Version | Note |
|---|---|---|
| `garage` | 2.6.0 | Needs keys in its own format, so leave the key inputs out |
| `seaweedfs` | 4.40 | |
| `rustfs` | 1.1.0 | |
| `versitygw` | 1.12.0 | Versity Gateway, storing files in a folder |
| `minio` | 2026-08-04 | A [community build](https://hub.docker.com/r/pgsty/minio), because MinIO stopped publishing free images |

## Inputs

| Name | Default | What it does |
|---|---|---|
| `server` | required | One of the servers above |
| `buckets` | none | Buckets to create first, separated by spaces or commas |
| `port` | `9000` | Port your tests connect to. Use a different one for each server in the same job |
| `access-key`, `secret-key` | random | Set these if your tests have fixed keys |
| `region` | `us-east-1` | |
| `image` | pinned | Another Docker image, such as `dxflrs/garage:v2.5.0` |
| `set-env` | `true` | Set the `AWS_...` variables for the next steps. Use `false` if the job also talks to real AWS |
| `fail-on-ignored` | `false` | Fail the job when a condition was ignored |

## Outputs

`endpoint`, `access-key`, `secret-key` and `region`.

## How it works

```
your tests  ->  recorder (port 9000)  ->  storage server in Docker
                     |
                     v
              one line per request  ->  report at the end of the job
```

1. [start.js](src/start.js) starts the server and waits until it can really save a file.
2. [proxy.js](src/proxy.js) passes every request on unchanged and notes what was asked and answered. It never records file contents, keys or signatures.
3. [ignored.js](src/ignored.js) looks for conditions the server didn't apply. It doesn't guess from the server's name. It reports a case only if the recorded requests prove it: the file was there, and nothing could have removed it in between. If two requests overlapped and either order was possible, it stays quiet.
4. [report.js](src/report.js) and [finish.js](src/finish.js) write the report and remove the server.

It's plain JavaScript with no dependencies.

## Limits

- Linux runners with Docker only, and not inside a job that uses `container:`.
- Plain HTTP only. Code that behaves differently over HTTPS isn't covered.
- It runs servers, not hosted services. Passing here doesn't prove that Backblaze B2 or Cloudflare R2 works.
- It finds ignored `If-None-Match: *` and `If-Match` conditions. Other silent differences aren't detected yet.
- It only sees what your tests send. A feature they never use isn't checked.

## Working on it

Run the unit tests with `npm test`. Nothing needs installing. Each push also runs [a test with the AWS command line](test/real-server.sh) on all five servers.
