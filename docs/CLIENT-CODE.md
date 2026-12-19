# Reading the client's own code

"What colour does the client paint this hull", "which notification does it act on", "what does it
do with `slimItem.corpID`" are all answered exactly once, in the client's own Python.
`$EVEJS_CLIENT_PATH/code.ccp` is a zip of zlib-compressed Python 2.7 bytecode. Read it instead of
theorising.

`EVEJS_CLIENT_PATH` points at the client's `tq` directory and is set per machine by
`tools/ClientSETUP/scripts/EvEJSConfig.bat` (gitignored; copy it from `EvEJSConfig.example.bat`). **Do not edit anything under it** — it is
a 47 GB stock install the server targets by hash, and it has no version control. Read it.
To change what the client draws, send Python at login instead:
[CLIENT-UI-DELIVERY.md](CLIENT-UI-DELIVERY.md).

## Turning one module into source

Grepping `code.ccp` for a symbol (`flagSamePlayerCorp`, `OnPersonalContactsUpdated`) tells you
which module to decompile; three commands turn one module into source:

```bash
pip install uncompyle6
mkdir -p packaging/tmp/client     # generated and gitignored; do not decompile into the tree
python -c "import os,zipfile,zlib; open('packaging/tmp/client/state.pyc','wb').write(zlib.decompress(zipfile.ZipFile(os.path.join(os.environ['EVEJS_CLIENT_PATH'],'code.ccp')).read('eve/client/script/parklife/state.pyj')))"
python -c "from uncompyle6.main import decompile_file; decompile_file('packaging/tmp/client/state.pyc', open('packaging/tmp/client/state.py','w',encoding='utf8'))"
```

**Decompile into the tree's own `packaging/tmp/`, not `/tmp`** — Windows Python resolves `/tmp` to
a drive-root path that does not exist, so the same command fails there and nowhere else.

## Where the usual answers live

- `eve/client/script/parklife/state.pyj` — standings and overview flags.
- `tactical.py` and `overviewWindow.py` — recompute them.
- `addressbook` — contact notifications.
