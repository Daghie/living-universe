# set-custody-bounded-on.py <install dir> [--dry-run]
# Port 261126.2 install step (owner order 29 Nov): an existing world's config/xeve.json already holds
# livingUniverseStockCustodyBounded=false, and a new schema default never reaches a key that exists. This sets ONLY that key to true,
# editing just its own line so the rest of the file stays byte-identical, after a backup copy (kept for undo).
# Refuses (exit 2, file untouched) if the key is missing / appears more than once / an evejs.config.x-eve*.json pins it to something
# else (that file wins over xeve.json) / the result is not valid JSON with only that change. Files only; never touches any DB.
# Run with python3 -I.
import json, os, re, shutil, sys, time

KEY = "livingUniverseStockCustodyBounded"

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

inst = sys.argv[1]; dry = "--dry-run" in sys.argv[2:]
path = os.path.join(inst, "config", "xeve.json")
raw = open(path, "rb").read()
text = raw.decode("utf-8")
old = json.loads(text)
for f in sorted(os.listdir(inst)):
    if f.startswith("evejs.config.x-eve") and f.endswith(".json"):
        for v in find(json.load(open(os.path.join(inst, f), encoding="utf-8")), KEY):
            if v is not True: die("%s pins %s = %r (wins over xeve.json)" % (f, KEY, v))
pat = re.compile(r'("%s"\s*:\s*)(true|false)' % re.escape(KEY))
hits = pat.findall(text)
if len(hits) != 1 or len(find(old, KEY)) != 1: die("%s found %d times as a line, %d in JSON (need exactly 1)" % (KEY, len(hits), len(find(old, KEY))))
if hits[0][1] == "true":
    print("RESULT: %s already true; file untouched, no backup needed" % KEY); sys.exit(0)
new_text = pat.sub(lambda m: m.group(1) + "true", text, count=1)
exp = json.loads(text); setall(exp, KEY, True)
if json.loads(new_text) != exp: die("parsed result differs from expected (only the flip key may change)")
if dry:
    print("RESULT: DRY RUN, file untouched (would set %s true)" % KEY); sys.exit(0)
bak = path + ".pre-custody-" + time.strftime("%Y%m%d-%H%M%S")
if os.path.exists(bak): die("backup name exists: " + bak)
shutil.copy2(path, bak)
if open(bak, "rb").read() != raw: die("backup copy does not match original")
tmp = path + ".custody-tmp"
with open(tmp, "wb") as fh: fh.write(new_text.encode("utf-8")); fh.flush(); os.fsync(fh.fileno())
shutil.copymode(path, tmp); os.replace(tmp, path)
if json.loads(open(path, encoding="utf-8").read()) != exp: die("written file does not read back as expected (backup at %s)" % bak)
print("BACKUP (keep for undo): %s" % bak)
print("RESULT: %s false -> true" % KEY)
