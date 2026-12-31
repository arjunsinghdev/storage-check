"""Four programs add rows to one table at the same time. Every row that was reported as saved should be there.
Usage: tables.py delta|lance BUCKET"""
import os
import sys
from concurrent.futures import ProcessPoolExecutor
from multiprocessing import get_context

import pyarrow as pa

KIND, BUCKET = sys.argv[1], sys.argv[2]
ADDRESS = f"s3://{BUCKET}/{KIND}"
OPTIONS = {
    "aws_endpoint": os.environ["AWS_ENDPOINT_URL"], "aws_region": os.environ["AWS_REGION"], "allow_http": "true",
    "aws_access_key_id": os.environ["AWS_ACCESS_KEY_ID"], "aws_secret_access_key": os.environ["AWS_SECRET_ACCESS_KEY"],
    "aws_virtual_hosted_style_request": "false",
}
WRITERS, ROWS = 4, 10


def add(number, mode="append"):
    row = pa.table({"number": pa.array([number], pa.int64())})
    if KIND == "delta":
        import deltalake
        deltalake.write_deltalake(ADDRESS, row, mode=mode, storage_options=OPTIONS)
    else:
        import lance
        lance.write_dataset(row, ADDRESS, mode="create" if mode == "error" else mode, storage_options=OPTIONS)


def writer(which):
    saved, errors = [], []
    for i in range(ROWS):
        number = which * 100 + i
        try:
            add(number)
            saved.append(number)
        except Exception as error:  # an honest "no" is fine, a lost row isn't
            errors.append(f"{type(error).__name__}: {str(error)[:200]}")
    return saved, errors


def read():
    if KIND == "delta":
        import deltalake
        table = deltalake.DeltaTable(ADDRESS, storage_options=OPTIONS)
        print(f"the table is at version {table.version()}; every save makes a new version")
        return table.to_pyarrow_table(engine="datafusion")["number"].to_pylist()
    import lance
    return lance.dataset(ADDRESS, storage_options=OPTIONS).to_table()["number"].to_pylist()


if __name__ == "__main__":
    package = __import__("deltalake" if KIND == "delta" else "lance")
    print(KIND, package.__version__)
    add(-1, "error")
    with ProcessPoolExecutor(WRITERS, mp_context=get_context("spawn")) as pool:
        results = list(pool.map(writer, range(1, WRITERS + 1)))
    saved = {-1, *(number for good, _ in results for number in good)}
    errors = [error for _, bad in results for error in bad]
    lost = saved - set(read())
    for error in sorted(set(errors))[:5]:
        print("refused:", error)
    print(f"RESULT {KIND}: {len(saved)} rows reported as saved, {len(errors)} refused, {len(lost)} lost", flush=True)
    os._exit(0)  # deltalake sometimes crashes while Python shuts down, after all the work is done
