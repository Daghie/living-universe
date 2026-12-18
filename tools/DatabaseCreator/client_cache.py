"""Read build-matched resources from an installed EVE cache."""

import csv
import ctypes
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re


@dataclass(frozen=True)
class Resource:
    name: str
    path: Path
    resource: str
    extension: str
    md5: str
    sha256: str
    size: int

    def evidence(self):
        return {"resource": self.resource, "md5": self.md5, "sha256": self.sha256, "size": self.size}


def digest(path, algorithm="sha256"):
    result = hashlib.new(algorithm)
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(chunk)
    return result.hexdigest()


def check_build(client, expected):
    ini = (client / "tq/start.ini").read_text(encoding="utf-8-sig")
    builds = re.findall(r"^\s*build\s*=\s*(\d+)\s*$", ini, re.MULTILINE | re.IGNORECASE)
    if builds != [str(expected)]:
        raise ValueError(f"The client reports build {', '.join(builds) or 'unknown'}, expected {expected}")


def read_resources(client, names):
    """Resolve only requested resources, checking path, length, and index hashes."""
    cache = (client / "ResFiles").resolve(strict=True)
    resources = {}
    with (client / "tq/resfileindex.txt").open(encoding="utf-8-sig", newline="") as stream:
        for row in csv.reader(stream):
            if not row:
                continue
            resource = row[0].lower()
            if not resource.startswith(("res:/staticdata/", "res:/localizationfsd/")):
                continue
            name = Path(resource).stem
            extension = Path(resource).suffix
            if name not in names or extension not in {".fsdbinary", ".static", ".pickle"}:
                continue
            if name in resources or len(row) < 4:
                raise ValueError(f"Invalid or duplicate resource index entry: {resource}")
            file = (cache / row[1]).resolve(strict=True)
            if not file.is_relative_to(cache):
                raise ValueError(f"Indexed resource is outside ResFiles: {resource}")
            size = int(row[3])
            md5 = row[2].lower()
            if file.stat().st_size != size or digest(file, "md5") != md5:
                raise ValueError(f"Resource differs from the installed index: {resource}")
            resources[name] = Resource(name, file, resource, extension, md5, digest(file), size)
    missing = names - resources.keys()
    if missing:
        raise ValueError("Missing indexed client resources: " + ", ".join(sorted(missing)))
    return resources


def native_tasks(binary, resources):
    modules = {file.stem[:-6].lower(): file.stem for file in binary.glob("*Loader.pyd")}
    tasks = {}
    for name, resource in resources.items():
        if resource.extension != ".fsdbinary":
            continue
        loader = modules.get(name)
        if loader is None:
            raise ValueError(f"The installed client has no native loader for {resource.resource}")
        tasks[name] = {"path": str(resource.path), "loader": loader}
    return tasks


def run_client_python(binary, script, variables):
    """Run a bounded extractor with the stock client's 64-bit Python runtime."""
    if os.name != "nt" or ctypes.sizeof(ctypes.c_void_p) != 8:
        raise RuntimeError("Client extraction needs 64-bit Python 3 on Windows")
    payload = json.dumps(variables)
    code = (
        "# coding: utf-8\nimport sys\n"
        f"sys.path[:] = [{str(binary)!r}]\n"
        "import ujson\n"
        f"globals().update(ujson.loads({payload!r}))\n"
        + script
    )
    with os.add_dll_directory(str(binary)):
        python = ctypes.CDLL(str(binary / "python27.dll"))
        ctypes.c_int.in_dll(python, "Py_NoSiteFlag").value = 1
        ctypes.c_int.in_dll(python, "Py_IgnoreEnvironmentFlag").value = 1
        python.PyRun_SimpleString.argtypes = [ctypes.c_char_p]
        python.PyRun_SimpleString.restype = ctypes.c_int
        python.Py_Initialize()
        try:
            if python.PyRun_SimpleString(code.encode("utf-8")) != 0:
                raise RuntimeError("The installed EVE client could not decode the requested resources")
        finally:
            python.Py_Finalize()
