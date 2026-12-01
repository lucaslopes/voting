"""Allocate laboratory request sequences across cooperating local processes.

Existing app versions that do not use this lock must be stopped before the
first migration. External rollback and a writer controlling this directory are
outside this counter's guarantees.
"""

from __future__ import annotations

import fcntl
import errno
import json
import os
import re
import stat
import time
from contextlib import closing, contextmanager
from pathlib import Path
from uuid import uuid4

from .storage import unique_json_fields


MAX_SEQUENCE = (1 << 53) - 1
LOCK_WAIT_SECONDS = 2.0
LOCK_POLL_SECONDS = 0.05
MAX_LOCK_WAIT_SECONDS = 30.0
_REQUEST = re.compile(r"[0-9a-f]{32}\.json")
_COUNTER = "sequence.json"
_LOCK = ".sequence.lock"
_MARKER = ".sequence-serialized-v1"
_READ_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


class SequenceBusy(TimeoutError):
    """The local reservation or counter is temporarily in use."""


def _acquire_lock(fd, *, timeout=None, cancel=None):
    """Acquire the existing inode without an unbounded blocking flock."""
    timeout = LOCK_WAIT_SECONDS if timeout is None else timeout
    if (isinstance(timeout, bool) or not isinstance(timeout, (int, float))
            or not 0 <= timeout <= MAX_LOCK_WAIT_SECONDS):
        raise ValueError("Invalid sequence lock timeout")
    deadline = time.monotonic() + timeout
    while True:
        if cancel is not None and cancel.is_set():
            raise SequenceBusy("The local reservation is temporarily busy; retry shortly.")
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if cancel is not None and cancel.is_set():
                fcntl.flock(fd, fcntl.LOCK_UN)
                raise SequenceBusy("The local reservation is temporarily busy; retry shortly.")
            return
        except OSError as error:
            if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EWOULDBLOCK):
                raise
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise SequenceBusy("The local reservation is temporarily busy; retry shortly.") from None
            delay = min(LOCK_POLL_SECONDS, remaining)
            if cancel is not None:
                if cancel.wait(delay):
                    raise SequenceBusy("The local reservation is temporarily busy; retry shortly.") from None
            else:
                time.sleep(delay)


def _sync_file(fd):
    os.fsync(fd)
    if hasattr(fcntl, "F_FULLFSYNC"):
        fcntl.fcntl(fd, fcntl.F_FULLFSYNC)


def _private_file(fd):
    info = os.fstat(fd)
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1
            or info.st_mode & 0o077):
        raise ValueError("Sequence state must be an owner-only regular file")


def _read(dirfd, name, *, missing=False):
    try:
        fd = os.open(name, _READ_FLAGS, dir_fd=dirfd)
    except FileNotFoundError:
        if missing:
            return None
        raise
    with os.fdopen(fd, "rb") as stream:
        _private_file(stream.fileno())
        value = stream.read(1_000_001)
    if len(value) > 1_000_000:
        raise ValueError("Sequence state exceeds the read limit")
    return value


def _directory_fd(directory: Path):
    """Open an owner-only private directory without following its final link."""
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Sequence directory must be owner-only")
    except BaseException:
        os.close(fd)
        raise
    return fd


def _request_name(request_id: str, prefix: str = "") -> str:
    if not isinstance(request_id, str) or not re.fullmatch(r"[0-9a-f]{32}", request_id):
        raise ValueError("Invalid reservation identifier")
    return f"{prefix}{request_id}.json"


def _private_json(directory: Path, name: str, *, missing=False, synchronize=False):
    dirfd = _directory_fd(directory)
    try:
        # O_NONBLOCK and fstat reject FIFOs and other special files without
        # waiting for a writer; O_NOFOLLOW refuses a final symbolic link.
        raw = _read(dirfd, name, missing=missing)
        if raw is None:
            return None
        if synchronize:
            fd = os.open(name, _READ_FLAGS, dir_fd=dirfd)
            try:
                _private_file(fd)
                _sync_file(fd)
            finally:
                os.close(fd)
            os.fsync(dirfd)
        try:
            return json.loads(raw, object_pairs_hook=unique_json_fields)
        except (ValueError, RecursionError):
            raise ValueError("Private record is not valid JSON") from None
    finally:
        os.close(dirfd)


def read_reservation(directory: Path, request_id: str):
    return _private_json(directory, _request_name(request_id))


def reservation_names(directory: Path) -> tuple[str, ...]:
    """Enumerate reservations only from an available owner-only directory."""
    dirfd = _directory_fd(directory)
    try:
        info = os.fstat(dirfd)
        if info.st_mode & (stat.S_IRUSR | stat.S_IXUSR) != (stat.S_IRUSR | stat.S_IXUSR):
            raise ValueError("Sequence directory must be readable by its owner")
        # A pathname glob silently treats an inaccessible or missing directory
        # as empty. Scan through the checked descriptor and propagate errors.
        with os.scandir(dirfd) as entries:
            return tuple(entry.name for entry in entries if _REQUEST.fullmatch(entry.name))
    finally:
        os.close(dirfd)


def read_receipt_observation(directory: Path, request_id: str):
    # Re-synchronize a record left by a process that failed after replace but
    # before acknowledgement, before treating it as previously observed.
    return _private_json(directory, _request_name(request_id, ".receipt-observation-"),
                         missing=True, synchronize=True)


def write_receipt_observation(directory: Path, request_id: str, value):
    name = _request_name(request_id, ".receipt-observation-")
    try:
        data = json.dumps(value, ensure_ascii=True, separators=(",", ":"), allow_nan=False).encode("ascii")
    except (TypeError, ValueError, RecursionError):
        raise ValueError("Invalid private receipt observation") from None
    if len(data) > 1_000_000:
        raise ValueError("Private receipt observation exceeds the read limit")
    dirfd = _directory_fd(directory)
    try:
        _replace(dirfd, name, data)
    finally:
        os.close(dirfd)


def _number(raw):
    try:
        value = json.loads(raw, object_pairs_hook=unique_json_fields)
    except (TypeError, ValueError, RecursionError):
        raise ValueError("Sequence state is not valid JSON") from None
    if type(value) is not int or not 0 <= value <= MAX_SEQUENCE:
        raise ValueError("Sequence state is not a safe nonnegative integer")
    return value


def _replace(dirfd, name, data):
    temporary = f".sequence-{uuid4().hex}.tmp"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    fd = os.open(temporary, flags, 0o600, dir_fd=dirfd)
    try:
        with os.fdopen(fd, "wb") as stream:
            _private_file(stream.fileno())
            stream.write(data)
            stream.flush()
            _sync_file(stream.fileno())
        os.replace(temporary, name, src_dir_fd=dirfd, dst_dir_fd=dirfd)
        os.fsync(dirfd)
    finally:
        try:
            os.unlink(temporary, dir_fd=dirfd)
        except FileNotFoundError:
            pass


def _existing_floor(dirfd):
    highest = 0
    seen = set()
    for name in os.listdir(dirfd):
        if not _REQUEST.fullmatch(name):
            continue
        raw = _read(dirfd, name)
        try:
            record = json.loads(raw, object_pairs_hook=unique_json_fields)
        except (TypeError, ValueError, RecursionError):
            raise ValueError("Existing reservation is not valid JSON") from None
        if not isinstance(record, dict) or type(record.get("sequence")) is not int:
            raise ValueError("Existing reservation has an ambiguous sequence")
        sequence = record["sequence"]
        if not 1 <= sequence <= MAX_SEQUENCE:
            raise ValueError("Existing reservation has an invalid sequence")
        if sequence in seen:
            raise ValueError("Existing reservations share an ambiguous sequence")
        seen.add(sequence)
        highest = max(highest, sequence)
    return highest


def sync_reservation(directory: Path, request_id: str) -> None:
    """Synchronize a written reservation and its directory before acknowledgement."""
    if not isinstance(request_id, str) or not re.fullmatch(r"[0-9a-f]{32}", request_id):
        raise ValueError("Invalid reservation identifier")
    dirfd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(dirfd)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Sequence directory must be owner-only")
        fd = os.open(f"{request_id}.json", _READ_FLAGS, dir_fd=dirfd)
        try:
            _private_file(fd)
            _sync_file(fd)
        finally:
            os.close(fd)
        os.fsync(dirfd)
    finally:
        os.close(dirfd)


@contextmanager
def reservation_lock(directory: Path, request_id: str, *, timeout=None, cancel=None):
    """Serialize updates to a request across cooperating local processes.

    Lock files are persistent: deleting one while another process holds it
    could create a second lock inode and permit concurrent writers.
    """
    if not isinstance(request_id, str) or not re.fullmatch(r"[0-9a-f]{32}", request_id):
        raise ValueError("Invalid reservation identifier")
    dirfd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(dirfd)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Sequence directory must be owner-only")
        name = f".reservation-{request_id}.lock"
        flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
        try:
            fd = os.open(name, flags | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=dirfd)
            created = True
        except FileExistsError:
            fd = os.open(name, flags, dir_fd=dirfd)
            created = False
        with closing(os.fdopen(fd, "r+b", buffering=0)) as lock:
            _private_file(lock.fileno())
            if created:
                _sync_file(lock.fileno())
                os.fsync(dirfd)
            _acquire_lock(lock.fileno(), timeout=timeout, cancel=cancel)
            try:
                yield
            finally:
                fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
    finally:
        os.close(dirfd)


def next_sequence(directory: Path, *, timeout=None, cancel=None) -> int:
    """Durably advance the legacy integer counter before returning its value."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    dirfd = os.open(directory, flags)
    try:
        info = os.fstat(dirfd)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Sequence directory must be owner-only")
        lock_flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
        try:
            lockfd = os.open(_LOCK, lock_flags | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=dirfd)
            created = True
        except FileExistsError:
            lockfd = os.open(_LOCK, lock_flags, dir_fd=dirfd)
            created = False
        with closing(os.fdopen(lockfd, "r+b", buffering=0)) as lock:
            _private_file(lock.fileno())
            if created:
                _sync_file(lock.fileno())
                os.fsync(dirfd)
            _acquire_lock(lock.fileno(), timeout=timeout, cancel=cancel)
            try:
                marker = _read(dirfd, _MARKER, missing=True)
                raw_counter = _read(dirfd, _COUNTER, missing=True)
                if marker is not None and marker != b"1\n":
                    raise ValueError("Invalid sequence migration marker")
                if marker is not None and raw_counter is None:
                    raise ValueError("Migrated sequence counter is missing")
                current = _number(raw_counter) if raw_counter is not None else 0
                if marker is None:
                    current = max(current, _existing_floor(dirfd))
                    _replace(dirfd, _COUNTER, str(current).encode("ascii"))
                    _replace(dirfd, _MARKER, b"1\n")
                if current >= MAX_SEQUENCE:
                    raise ValueError("Sequence counter is exhausted")
                current += 1
                _replace(dirfd, _COUNTER, str(current).encode("ascii"))
                return current
            finally:
                fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
    finally:
        os.close(dirfd)
