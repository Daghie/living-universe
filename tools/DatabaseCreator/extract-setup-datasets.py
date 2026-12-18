"""Export only the stock-client datasets consumed during database setup."""

import argparse
import hashlib
import json
from pathlib import Path
import zipfile
import zlib

from client_cache import check_build, digest, native_tasks, read_resources, run_client_python
from client_records import NATIVE_RECORDS, client_rows, write_records
from client_scanning import SCANNING_MODULES, NATIVE_SCANNING
from client_cosmetics import COSMETIC_MODULES, NATIVE_COSMETICS


DATASETS = frozenset(json.loads(Path(__file__).with_name("client-record-datasets.json").read_text(encoding="utf-8")))


FIGHTER_BINDINGS = r"""
import marshal

fighter = type(sys)('fighterConst')
exec marshal.loads(fighter_code[8:]) in fighter.__dict__

class Symbols(object):
    def __getattr__(self, name):
        return name

dogma = type(sys)('dogma')
dogma.const = Symbols()
parent = type(sys)('eve.common.script.mgt')
parent.fighterConst = fighter

def import_symbol(name, *args):
    if name == 'dogma.const':
        return dogma
    if name == 'eve.common.script.mgt':
        return parent
    raise ImportError(name)

builtins = dict(__builtins__) if isinstance(__builtins__, dict) else dict(__builtins__.__dict__)
builtins['__import__'] = import_symbol
scope = dict(__builtins__=builtins)
exec marshal.loads(attributes_code[8:]) in scope
with open(binding_output, 'wb') as stream:
    stream.write(record_json(dict((str(key), value) for key, value in scope['dogmaEffectByAbilityID'].items())))
"""


def extract(client, build, output):
    check_build(client, build)
    resources = read_resources(client, DATASETS)
    binary = (client / "tq/bin64").resolve(strict=True)
    tasks = native_tasks(binary, resources)
    tasks["dungeons"]["mapping_keys"] = {"rooms": "roomID", "objects": "objectID", "entities": "entityID"}
    code = client / "tq/code.ccp"
    with zipfile.ZipFile(code) as archive:
        fighter = zlib.decompress(archive.read("eve/common/script/mgt/fighterConst.pyj"))
        attributes = zlib.decompress(archive.read("fighters/abilityAttributes.pyj"))
        scanning_codes = {name: zlib.decompress(archive.read(path)) for name, path in SCANNING_MODULES.items()}
        cosmetic_codes = {name: zlib.decompress(archive.read(path)) for name, path in COSMETIC_MODULES.items()}

    output.mkdir()
    run_client_python(binary, NATIVE_RECORDS + (
        f"\nfighter_code = {fighter!r}\nattributes_code = {attributes!r}\n"
        f"scanning_code_bytes = {scanning_codes!r}\n"
        f"cosmetic_code_bytes = {cosmetic_codes!r}\n"
    ) + FIGHTER_BINDINGS + NATIVE_SCANNING + NATIVE_COSMETICS, {
        "tasks": tasks, "binary": str(binary), "output": str(output), "binding_output": str(output / "fighter-bindings.json")
    })
    evidence = {}
    for name, resource in sorted(resources.items()):
        evidence[name] = resource.evidence()
        if name in tasks:
            loader = tasks[name]["loader"]
            evidence[name].update(loader=loader, loaderSha256=digest(binary / (loader + ".pyd")))
        else:
            write_records(output / f"{name}.jsonl", client_rows(resource))
        if not (output / f"{name}.jsonl").stat().st_size:
            raise ValueError(f"Empty {name} client dataset")
    (output / "_sde.jsonl").write_text(json.dumps({"clientBuild": build}) + "\n", encoding="utf-8")
    (output / "resources.json").write_text(json.dumps(evidence), encoding="utf-8")
    code_hash = digest(code)
    (output / "code.sha256").write_text(code_hash, encoding="utf-8")
    contracts_file = output / "probe-contracts.json"
    contracts = json.loads(contracts_file.read_text(encoding="utf-8"))
    contracts["source"] = {"build": build, "codeSha256": code_hash,
        "modules": {SCANNING_MODULES[name]: hashlib.sha256(data).hexdigest() for name, data in scanning_codes.items()},
        "geometryLibrary": "_geo2.dll", "geometrySha256": digest(binary / "_geo2.dll")}
    contracts_file.write_text(json.dumps(contracts, allow_nan=False, separators=(",", ":")), encoding="utf-8")
    cosmetic_file = output / "skinr-contracts.json"
    cosmetic = json.loads(cosmetic_file.read_text(encoding="utf-8"))
    cosmetic["source"] = {"build": build, "codeSha256": code_hash,
        "modules": {COSMETIC_MODULES[name]: hashlib.sha256(data).hexdigest() for name, data in cosmetic_codes.items()}}
    cosmetic_file.write_text(json.dumps(cosmetic, allow_nan=False, separators=(",", ":")), encoding="utf-8")
    files = {
        file.name: {"size": file.stat().st_size, "sha256": digest(file)}
        for file in sorted(output.iterdir())
    }
    (output / "records.json").write_text(json.dumps({
        "version": 1, "build": build, "files": files,
    }) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--client-root", type=Path, required=True)
    parser.add_argument("--build", type=int, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    extract(args.client_root.resolve(strict=True), args.build, args.output.resolve())



if __name__ == "__main__":
    main()
