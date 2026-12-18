"""Read-only access to a game store's SQLite file.

Two functions, shared by every reader in this tool. ``mode=ro`` in the URI
means read-only is enforced by SQLite's pager rather than by this tool's good
manners, and WAL means a running server neither blocks these reads nor is
blocked by them.
"""

import sqlite3


def open_readonly(db_path):
    """Open ``db_path`` read-only. Raises sqlite3.Error if it cannot."""
    uri = "file:{}?mode=ro".format(db_path.replace("?", "%3f").replace("#", "%23"))
    connection = sqlite3.connect(uri, uri=True, timeout=5.0)
    connection.row_factory = sqlite3.Row
    return connection


def table_exists(connection, table):
    """True when ``table`` is present. An absent table is a normal answer here:
    it is what a stock EveJS tree, or a switched-off module, looks like."""
    row = connection.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1",
        (table,),
    ).fetchone()
    return row is not None
