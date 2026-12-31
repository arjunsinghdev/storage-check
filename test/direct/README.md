# The same tools, straight against each server

Here the recorder isn't used, so it can't be the cause of a loss. Each test ran 3 times (OpenTofu) or 5 times (the others) on 31 December 2026: [the run](https://github.com/arjunsinghdev/storage-check/actions/runs/53031104191). GitHub deletes logs after 90 days, so the results are copied here.

**Garage + guard** is the same Garage with [guard.js](guard.js) in front, which refuses what Garage should have refused. If a loss stops there, the ignored condition was the cause.

| | Garage 2.6.0 | Garage + guard | SeaweedFS 4.40, RustFS 1.1.0, Versity Gateway 1.12.0, MinIO (community build) |
|---|---|---|---|
| curl: create a file twice with `If-None-Match: *` | 200, 200 | 200, 412 | 200, 412 |
| curl: save with an old ETag in `If-Match` | 200 | 412 | 412 |
| OpenTofu 1.13.14, `use_lockfile`: the second apply while the first holds the lock | runs, 3 of 3 | refused | refused |
| deltalake 1.8.0: rows lost of 41 | 16, 18, 17, 14, 15 | 0 | 0 |
| deltalake 1.7.0: rows lost of 41 | 15, 13, 11, 15, 14 | 0 | 0 |
| icechunk 2.6.1: commits lost of 40 | 20, 21, 16, 19, 20 | 0 | 0 |
| slatedb 0.19.0: confirmed writes of the first writer that are lost | 4, 4, 4, 4, 4 | 0 | 0 |

Garage lists this as a [known limit](https://garagehq.deuxfleurs.fr/documentation/reference-manual/known-issues/) that its design rules out. The MinIO image is `pgsty/minio:RELEASE.2026-08-04T00-00-00Z`, not an official one.

## Run it yourself

On Linux with Docker, from the top folder of this repository. It starts the server, runs the test and removes the server again.

```sh
bash test/direct/run.sh garage curl 1
bash test/direct/run.sh garage tofu 1                # needs tofu
bash test/direct/run.sh garage tofu-new-project 1    # needs tofu
bash test/direct/run.sh garage deltalake==1.8.0 1    # these three need Python with venv
bash test/direct/run.sh garage icechunk==2.6.1 1
bash test/direct/run.sh garage slatedb==0.19.0 1
```

Instead of `garage` you can write `garage-guarded` (needs Node), or `seaweedfs`, `rustfs`, `versitygw` or `minio` (these four need the AWS command line).

## What each test does and prints on Garage

**OpenTofu.** The project already has one resource, `base`, in its state. Two people each add one of their own. The second starts 5 seconds after the first, which takes 10 seconds. [The script](../tools/terraform.sh)

```
OpenTofu v1.13.14
on linux_amd64
What the first one was told:
Error: Error releasing the state lock

Error message: lock id "81877de3-0ea2-edd5-a2f0-b8366ca84e78" from s3 does
not match existing lock
What the second one was told:
Apply complete! Resources: 1 added, 0 changed, 0 destroyed.
RESULT tofu: first failed, second worked while the first held the lock. Saved afterwards: terraform_data.base terraform_data.second
```

The first person's resource was created, but it's missing from the state. On a new project without any state it's the other way round: the second person is told "Apply complete", and only `terraform_data.first` is saved.

**Delta Lake.** One row creates the table. Then four processes append 10 rows each, one at a time. [The script](../tools/tables.py)

```
RESULT delta: 41 rows reported as saved, 0 refused, 16 lost
```

**Icechunk.** Four processes make 10 commits each to `main`, each in its own part of one array. [The script](../tools/writers.py)

```
RESULT icechunk: 40 reported as saved, 0 refused, 20 lost [... the first 10 of them]
```

**SlateDB.** One writer saves 5 keys. Then a second writer opens the same database, and both go on for 15 more. [The script](../tools/writers.py)

```
refused: writer 1: Closed: reason=<CloseReason.FENCED: 1>, message='Closed error: detected newer DB client'
RESULT slatedb: 24 reported as saved, 11 refused, 4 lost ['0-5', '0-6', '0-7', '0-8']
```

On the other servers the first writer is refused from its very next write: 20 saved, 15 refused, 0 lost.
