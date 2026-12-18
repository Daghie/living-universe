# set-corp-ops-on.py <install dir> [--add-missing] [--dry-run]
# PRE-START MODE (--add-missing): run it BEFORE the first start with the new build, so the owner world never boots with Operations
# off (a boot with the switch off turns every scheduled op that comes due into a draft). A MISSING key is ADDED as
# "luCorpOpsEnabled": true inside the "luCorpUi" section (the section is created when absent); nothing else changes, and the server's
# boot-fill then finds the key and leaves it. A key already present is flipped to true exactly as below. Without --add-missing a
# missing key is refused (use that after the first start).
# Public build (owner decision 18 Dec 2026): luCorpOpsEnabled ships false, and the server writes that key into config/xeve.json on its
# first start (a new schema default never reaches a key that exists, and a missing key is filled false). This sets ONLY that key to true,
# editing just its own line so the rest of the file stays byte-identical, after a backup copy (kept for undo). Without --add-missing run it AFTER the first
# start with the new build (the key must exist), then restart the server; with --add-missing run it BEFORE the first start. luCommandWindowEnabled needs no flip on the owner install: the owner's
# xeve.json already holds true.
# Refuses (exit 2, file untouched) if the key is missing / appears more than once / an evejs.config.x-eve*.json pins it to something
# else (that file wins over xeve.json) / the result is not valid JSON with only that change. Files only; never touches any DB.
# Run with python3 -I.
import json, os, re, shutil, sys, time

KEY = "luCorpOpsEnabled"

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

inst = sys.argv[1]; dry = "--dry-run" in sys.argv[2:]; add_missing = "--add-missing" in sys.argv[2:]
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
SECTION = "luCorpUi"
if add_missing and len(hits) == 0 and len(find(old, KEY)) == 0:
    # Add the key where the server's boot-fill looks for it (config path luCorpUi.luCorpOpsEnabled), editing only that spot.
    section_pat = re.compile(r'("%s"\s*:\s*\{)' % SECTION)
    if isinstance(old.get(SECTION), dict):
        if len(section_pat.findall(text)) != 1: die('"%s" section found %d times as text (need exactly 1)' % (SECTION, len(section_pat.findall(text))))
        m = section_pat.search(text)
        rest = text[m.end():]
        nxt = re.match(r'\s*(\}|")', rest)
        if not nxt: die("cannot place the key (unexpected section layout)")
        indent_m = re.match(r'(\s*)"', rest)
        indent = indent_m.group(1) if indent_m else "\n    "
        if not indent.startswith("\n"): indent = "\n    "
        comma = "," if nxt.group(1) == '"' else ""
        new_text = text[:m.end()] + indent + '"%s": true%s' % (KEY, comma) + rest
        if nxt.group(1) == "}": new_text = text[:m.end()] + indent + '"%s": true' % KEY + "\n  " + rest.lstrip()
    elif SECTION in old:
        die('"%s" exists but is not an object' % SECTION)
    else:
        end = text.rstrip().rfind("}")
        body = text[:end].rstrip()
        comma = "" if body.endswith("{") else ","
        new_text = body + comma + '\n  "%s": {\n    "%s": true\n  }\n}' % (SECTION, KEY) + text[end + 1:]
    exp = json.loads(text); exp.setdefault(SECTION, {})[KEY] = True
    if json.loads(new_text) != exp: die("parsed result differs from expected (only the added key may change)")
else:
    if len(hits) != 1 or len(find(old, KEY)) != 1: die("%s found %d times as a line, %d in JSON (need exactly 1; --add-missing before the first start adds it)" % (KEY, len(hits), len(find(old, KEY))))
    if hits[0][1] == "true":
        print("RESULT: %s already true; file untouched, no backup needed" % KEY); sys.exit(0)
    new_text = pat.sub(lambda m: m.group(1) + "true", text, count=1)
    exp = json.loads(text); setall(exp, KEY, True)
    if json.loads(new_text) != exp: die("parsed result differs from expected (only the flip key may change)")
if dry:
    print("RESULT: DRY RUN, file untouched (would set %s true)" % KEY); sys.exit(0)
bak = path + ".pre-corp-ops-" + time.strftime("%Y%m%d-%H%M%S")
if os.path.exists(bak): die("backup name exists: " + bak)
shutil.copy2(path, bak)
if open(bak, "rb").read() != raw: die("backup copy does not match original")
tmp = path + ".corp-ops-tmp"
with open(tmp, "wb") as fh: fh.write(new_text.encode("utf-8")); fh.flush(); os.fsync(fh.fileno())
shutil.copymode(path, tmp); os.replace(tmp, path)
if json.loads(open(path, encoding="utf-8").read()) != exp: die("written file does not read back as expected (backup at %s)" % bak)
print("BACKUP (keep for undo): %s" % bak)
print("RESULT: %s %s -> true" % (KEY, "added" if add_missing and len(hits) == 0 and len(find(old, KEY)) == 0 else "false"))
