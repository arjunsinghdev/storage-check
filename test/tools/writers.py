"""Several programs save to one Icechunk repository or one SlateDB database at the same time.
Everything that was reported as saved should still be there. An honest "no" is fine.
Usage: writers.py icechunk|slatedb BUCKET"""
import asyncio
import os
import sys
from concurrent.futures import ProcessPoolExecutor
from importlib.metadata import version
from multiprocessing import get_context

KIND, BUCKET = sys.argv[1], sys.argv[2]
WRITERS, ROUNDS = 4, 10


def icechunk_repository(action):
    import icechunk
    storage = icechunk.s3_storage(
        bucket=BUCKET, prefix="icechunk", region=os.environ["AWS_REGION"], endpoint_url=os.environ["AWS_ENDPOINT_URL"],
        access_key_id=os.environ["AWS_ACCESS_KEY_ID"], secret_access_key=os.environ["AWS_SECRET_ACCESS_KEY"],
        allow_http=True, force_path_style=True)
    return getattr(icechunk.Repository, action)(storage)


def icechunk_writer(which):
    """Each program fills its own places in one array, so they never disagree about the data."""
    import icechunk
    import zarr
    repository, saved, refused = icechunk_repository("open"), [], []
    for i in range(ROUNDS):
        place = which * ROUNDS + i
        session = repository.writable_session("main")
        zarr.open_array(session.store, path="numbers", mode="r+")[place] = place + 1
        try:
            session.commit(f"save {place}", rebase_with=icechunk.ConflictDetector())
            saved.append(place)
        except Exception as error:
            refused.append(f"{type(error).__name__}: {str(error)[:200]}")
    return saved, refused


def icechunk_test():
    import zarr
    repository = icechunk_repository("create")
    session = repository.writable_session("main")
    zarr.create_array(session.store, name="numbers", shape=(WRITERS * ROUNDS,), chunks=(1,), dtype="i4", fill_value=0)
    session.commit("an empty array")
    with ProcessPoolExecutor(WRITERS, mp_context=get_context("spawn")) as pool:
        results = list(pool.map(icechunk_writer, range(WRITERS)))
    numbers = zarr.open_array(icechunk_repository("open").readonly_session("main").store, path="numbers", mode="r")[:]
    saved = [place for good, _ in results for place in good]
    return saved, [error for _, bad in results for error in bad], [place for place in saved if numbers[place] != place + 1]


async def slatedb_test():
    """Only one program may write to a SlateDB database. A second one should shut the first one out."""
    from slatedb.uniffi import DbBuilder, ObjectStore
    os.environ.update(AWS_ENDPOINT=os.environ["AWS_ENDPOINT_URL"], AWS_ALLOW_HTTP="true")

    async def open_database():
        return await DbBuilder("slatedb", ObjectStore.resolve(f"s3://{BUCKET}")).build()

    saved, refused = [], []
    writers = [await open_database()]
    for i in range(ROUNDS * 2):
        if i == ROUNDS // 2:
            writers.append(await open_database())
        for which, database in enumerate(writers):
            name = f"{which}-{i}"
            try:
                await (await database.put(name.encode(), b"saved")).await_durable()
                saved.append(name)
            except Exception as error:
                refused.append(f"writer {which + 1}: {type(error).__name__}: {str(error)[:200]}")
    for database in writers:
        try:
            await database.shutdown()
        except Exception as error:
            print("while closing:", type(error).__name__, str(error)[:200])
    reader = await open_database()
    return saved, refused, [name for name in saved if await reader.get(name.encode()) != b"saved"]


if __name__ == "__main__":
    print(KIND, version(KIND))
    saved, refused, lost = icechunk_test() if KIND == "icechunk" else asyncio.run(slatedb_test())
    for error in sorted(set(refused))[:5]:
        print("refused:", error)
    print(f"RESULT {KIND}: {len(saved)} reported as saved, {len(refused)} refused, {len(lost)} lost {lost[:10]}", flush=True)
    os._exit(0)
