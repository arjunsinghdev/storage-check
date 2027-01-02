# Storage check

**Find out when your S3-style storage says "yes" and does something else.**

Many programs build locks and "create once" steps from one S3 request: *save this file only if it doesn't exist yet*. Amazon refuses if the file is there. Some other servers answer `200 OK` and overwrite it. Your tests pass, and your lock doesn't work.

This GitHub Action watches the requests your own tests send. It reports when the server ignored a condition, and what the server refused.

## What it has found

Six well-known tools, each with two or more writers on the same data, on five servers. [See the run](https://github.com/arjunsinghdev/storage-check/actions/runs/53031104222), or [the tests](test/tools).

| Tool | Garage 2.6.0 | SeaweedFS, RustFS, Versity Gateway, MinIO |
|---|---|---|
| Terraform 1.17.3 and OpenTofu 1.13.14, with `use_lockfile` | The lock didn't hold. Two people changed one project at once, and the second save replaced the first. The first person's change is missing from the saved state, and all they saw was an error about releasing the lock | Safe: the second was refused |
| Delta Lake 1.8.0 (Python) | 16 of 41 saved rows were lost, without an error | Safe: nothing lost |
| Lance 15.0.0 (Python) | 9 of 41 saved rows were lost, without an error | Safe: nothing lost |
| Icechunk 2.6.1 (Python) | 18 of 40 commits were lost, without an error | Safe: nothing lost |
| SlateDB 0.19.0 (Python) | A writer that should have been shut out kept writing for a while. 4 of its rows were lost, though it was told they were saved | Safe: it was shut out at once |

In each case the report named the cause and the file. Garage says openly that it [doesn't support these conditions](https://garagehq.deuxfleurs.fr/documentation/reference-manual/known-issues/). The trouble is that nothing tells you when a tool depends on them. The number of lost rows changes from run to run.

**Could the recorder be the cause?** No. The same tools lose the same way [straight against Garage](test/direct), without the recorder, in every one of 3 to 5 rounds, and nothing on the other four servers. When [a small guard](test/direct/guard.js) in front of Garage refuses what Garage should have refused, nothing is lost there either. (Terraform and Lance weren't part of this second test.)

## Check a server you already run

Add one step after your server has started. Your tests then talk to port 9100, and everything is passed on.

```yaml
on: [push, pull_request]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    env: # what your tests use to sign in, as before
      AWS_ACCESS_KEY_ID: test-key
      AWS_SECRET_ACCESS_KEY: test-secret
      AWS_REGION: us-east-1
    services:
      storage:
        image: rustfs/rustfs:1.1.0
        ports: ['9000:9000']
        env:
          RUSTFS_ACCESS_KEY: test-key
          RUSTFS_SECRET_KEY: test-secret
    steps:
      - uses: actions/checkout@v5
      - uses: arjunsinghdev/storage-check@v0
        with:
          target: http://localhost:9000
      - run: npm test   # or whatever runs your storage tests
```

The action sets `AWS_ENDPOINT_URL` for the steps after it, and most AWS libraries read that by themselves. If your tests get their address another way, such as in code or from `AWS_ENDPOINT_URL_S3`, change it to `http://127.0.0.1:9100`. Requests that go straight to the server aren't seen.

## Or let it start the server

This runs your tests on five real servers, one job each.

```yaml
on: [push, pull_request]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        server: [garage, seaweedfs, rustfs, versitygw, minio]
    steps:
      - uses: actions/checkout@v5
      - uses: arjunsinghdev/storage-check@v0
        with:
          server: ${{ matrix.server }}
          buckets: my-test-bucket
      - run: npm test
```

It sets the address, keys and region that most AWS libraries read by themselves (`AWS_ENDPOINT_URL`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` and `AWS_DEFAULT_REGION`). If your tests use their own settings, use the [outputs](#outputs).

Turn on **path-style addresses** in your client, such as `forcePathStyle: true` in JavaScript. With `target`, addresses with the bucket in the host name work too if your server takes them.

## The report

It's on the summary page of the run. This is what the AWS command line gets on Garage when it creates the same lock twice:

> **Ignored without an error**
>
> The server said yes to these, but didn't do what was asked. Your tests may still have passed.
>
> - **"Only if the file doesn't exist" was ignored 1 time.** Example: `second/lock`. The file was already there. So the PutObject with `If-None-Match: *` should have been refused, but the server said yes and saved the file.
>
> Anything built on this, such as a lock or a "create once" step, isn't safe on this server. Garage lists this as a [known limit](https://garagehq.deuxfleurs.fr/documentation/reference-manual/known-issues/) that its design rules out.

It also lists what the server refused and which S3 features your tests used. Everyday answers such as "not found" are only counted. If your tests never reached the server, or never tried a condition, it says so.

## Servers

| `server` | Version | Note |
|---|---|---|
| `garage` | 2.6.0 | Needs keys in its own format, so leave the key inputs out |
| `seaweedfs` | 4.40 | |
| `rustfs` | 1.1.0 | |
| `versitygw` | 1.12.0 | Versity Gateway, storing files in a folder |
| `minio` | 2026-08-04 | A [community build](https://hub.docker.com/r/pgsty/minio), because MinIO stopped publishing free images |

## Inputs

Give either `target` or `server`.

| Name | Default | What it does |
|---|---|---|
| `target` | | Address of a server the job already runs, such as `http://localhost:9000` |
| `server` | | One of the servers above |
| `port` | `9100` with `target`, `9000` with `server` | Port your tests connect to |
| `set-env` | `true` | Set the `AWS_...` variables for the next steps. With `target`, that's only `AWS_ENDPOINT_URL`. Use `false` if the job also talks to real AWS |
| `fail-on-ignored` | `false` | Fail the job when a condition was ignored, or when nothing could be checked: your tests never reached the server, or some traffic couldn't be read |

These only work with `server`:

| Name | Default | What it does |
|---|---|---|
| `buckets` | | Buckets to create first, separated by spaces or commas |
| `access-key`, `secret-key` | random | Set these if your tests have fixed keys |
| `region` | `us-east-1` | |
| `image` | the version above | Another Docker image, such as `dxflrs/garage:v2.5.0` |

To use two servers in one job, give each its own `port` and use the outputs, because the `AWS_...` variables keep only the last one. Don't set `AWS_PROFILE`: some libraries prefer it to the keys from this action.

## Outputs

`endpoint`, and with `server` also `access-key`, `secret-key` and `region`.

## Is it safe to add?

- It needs no token and no permissions, and sends nothing outside the runner. Docker downloads the server's image if you use `server`.
- It never writes down file contents, secret keys or signatures. File names and the server's error messages can appear in the report.
- With `server`, the job log also shows the last 100 lines of the server's own log. A random secret key is hidden in the logs. One you choose yourself isn't, so don't use a real one.
- `v0` moves when there's a new version. To stay on one you've read, use its full commit instead: `arjunsinghdev/storage-check@<commit>`.

## How it works

```
your tests  ->  recorder  ->  storage server
                   |
                   v
        one line per request  ->  report at the end of the job
```

1. [start.js](src/start.js) gets the server ready. If it starts the server itself, it waits until it can really save a file.
2. [proxy.js](src/proxy.js) copies every byte straight through. [conversation.js](src/conversation.js) reads a copy and notes what was asked and answered.
3. [ignored.js](src/ignored.js) looks for conditions the server didn't apply. It doesn't guess from the server's name. It reports a case only if the recorded requests prove it: the file was there, and nothing could have removed it in between. If two requests overlapped and either order was possible, it stays quiet.
4. [report.js](src/report.js) and [finish.js](src/finish.js) write the report and remove the server.

It's plain JavaScript with no dependencies.

## Limits

- It proves ignored `If-None-Match: *` and `If-Match` conditions on requests that save, copy or delete a file. Conditions on reads, `If-Match: *` and requests with a `versionId` aren't checked. Other silent differences aren't detected yet.
- It only sees what your tests send. "Nothing found" doesn't prove the server is safe.
- It must see all changes. If something else changes or deletes a file behind its back, a report can be wrong, unless your tests read that file before they save to it.
- If a test changes one file more than 1000 times, only the first 1000 changes are judged.
- Files under a lifecycle or replication rule aren't judged after the rule is set, because the server may then change them by itself.
- Plain HTTP only, on Linux runners. `server` also needs Docker and doesn't work inside a job that uses `container:`.
- Testing hosted services such as Backblaze B2 or Cloudflare R2 isn't possible yet.
- The recorder can be reached from the runner's network, the same as a server under `services:`. That matters on your own runners, not on GitHub's.

## Working on it

Run the unit tests with `npm test`. Nothing needs installing. [One of them](test/random.test.js) makes up 40,000 busy moments on a server that follows the rules, and fails if storage check accuses it even once. Every pull request also runs [a test with the AWS command line](test/real-server.sh) on all five servers.

## License

[MIT](LICENSE)
