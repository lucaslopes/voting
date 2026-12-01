"""Classify SQLite lock contention without suppressing other failures."""

import sqlite3
from contextlib import contextmanager

from .hierarchy_ledger import LedgerBusy


@contextmanager
def normalize_sqlite_contention():
    """Raise the common retryable error for SQLite BUSY/LOCKED results only.

    SQLite extended result codes retain the primary code in the low byte.
    Do not infer retryability from error text: I/O errors and corruption must
    remain visible to the caller instead of being silently retried forever.
    """
    try:
        yield
    except sqlite3.OperationalError as error:
        code = getattr(error, "sqlite_errorcode", None)
        if type(code) is int and (code & 0xFF) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            raise LedgerBusy("SQLite operation can be retried") from None
        raise
