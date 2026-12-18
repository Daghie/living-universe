# set-belt-keep-all.py <install dir> [--dry-run] [--force]
# Port 261126.2 install step (owner decision 29 Nov, Q-BELTS: keep visited belts visible): the new schema default of livingUniverse.asteroidBeltBootKeep is
# "all", but a new default never reaches a key that already exists in an installed world's config/xeve.json. This sets ONLY that key to "all", editing just its
# own line so the rest of the file stays byte-identical, after a backup copy (kept for undo).
#   - value "off" (the old default)            -> set to "all"
#   - value "all"                              -> already set: file untouched, no backup (idempotent, says so)
#   - any other value ("duty", unknown, ...)   -> an explicit owner choice: kept, the reason is printed; --force sets "all" anyway
#   - key absent                               -> the schema default ("all") applies on its own: file untouched
# Refuses (exit 2, file untouched) if the key appears more than once / an evejs.config.x-eve*.json pins it to something other than "all" (that file wins over
# xeve.json) / the result is not valid JSON with only that change. --dry-run prints the change and touches nothing. Files only; never touches any DB.
# One result line: RESULT: ... Exit 0 = done or nothing to do, 2 = refused. Run with python3 -I.
import json, os, re, shutil, sys, time

KEY = "asteroidBeltBootKeep"
TARGET = "all"

def die(msg):
    print("REFUSED:", msg); sys.exit(2)

def find(o, k):
    out = []
    if isinstance(o, dict):
        for a, b in o.items():
            if a == k: out.append(b)
            out += find(b, k)
    elif isinstance(o, list):
        for b in o: out += find(b, k)
    return out

def setall(o, k, v):
    if isinstance(o, dict):
        for a in list(o):
            if a == k: o[a] = v
            else: setall(o[a], k, v)
    elif isinstance(o, list):
        for b in o: setall(b, k, v)

args = sys.argv[1:]
if not args or args[0].startswith("--"):
    die("usage: set-belt-keep-all.py <install dir> [--dry-run] [--force]")
inst = args[0]; dry = "--dry-run" in args[1:]; force = "--force" in args[1:]
path = os.path.join(inst, "config", "xeve.json")
raw = open(path, "rb").read()
text = raw.decode("utf-8")
old = json.loads(text)
for f in sorted(os.listdir(inst)):
    if f.startswith("evejs.config.x-eve") and f.endswith(".json"):
        for v in find(json.load(open(os.path.join(inst, f), encoding="utf-8")), KEY):
            if v != TARGET: die("%s pins %s = %r (wins over xeve.json)" % (f, KEY, v))
pat = re.compile(r'("%s"\s*:\s*)"([^"\\]*)"' % re.escape(KEY))
hits = pat.findall(text)
in_json = find(old, KEY)
if len(hits) == 0 and len(in_json) == 0:
    print("RESULT: %s absent from config/xeve.json: the schema default (%s) applies; file untouched" % (KEY, TARGET)); sys.exit(0)
if len(hits) != 1 or len(in_json) != 1:
    die("%s found %d times as a string line, %d in JSON (need exactly 1)" % (KEY, len(hits), len(in_json)))
current = hits[0][1]
if current == TARGET:
    print("RESULT: %s already %s; file untouched, no backup needed" % (KEY, TARGET)); sys.exit(0)
if current != "off" and not force:
    print("RESULT: %s is %r (an explicit choice, not the old default 'off'); kept, file untouched (--force sets %s)" % (KEY, current, TARGET)); sys.exit(0)
new_text = pat.sub(lambda m: m.group(1) + '"' + TARGET + '"', text, count=1)
exp = json.loads(text); setall(exp, KEY, TARGET)
if json.loads(new_text) != exp: die("parsed result differs from expected (only the key may change)")
if dry:
    print("RESULT: DRY RUN, file untouched (would set %s %r -> %s)" % (KEY, current, TARGET)); sys.exit(0)
bak = path + ".pre-beltkeep-" + time.strftime("%Y%m%d-%H%M%S")
if os.path.exists(bak): die("backup name exists: " + bak)
shutil.copy2(path, bak)
if open(bak, "rb").read() != raw: die("backup copy does not match original")
tmp = path + ".beltkeep-tmp"
with open(tmp, "wb") as fh: fh.write(new_text.encode("utf-8")); fh.flush(); os.fsync(fh.fileno())
shutil.copymode(path, tmp); os.replace(tmp, path)
if json.loads(open(path, encoding="utf-8").read()) != exp: die("written file does not read back as expected (backup at %s)" % bak)
print("BACKUP (keep for undo): %s" % bak)
print("RESULT: %s %r -> %s" % (KEY, current, TARGET))
