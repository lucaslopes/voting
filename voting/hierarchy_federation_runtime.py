"""Discover and publish federation notices inside an authenticated replica.

These adapters are inert until an application supplies enrollment, aggregate
verification and the SyftBox workspace. Publication of an invitation also
requires confirmation of its effective ACL from the configured relay. A queue
acknowledgment confirms a local write, never remote delivery.
"""

import json
import os
import re
import sqlite3
import stat
from collections import Counter, OrderedDict
from collections.abc import Callable, Iterable
from contextlib import ExitStack, closing, contextmanager
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from threading import Lock
from time import monotonic
from uuid import uuid4

from .hierarchy import BudgetDefinition, BudgetResult
from .hierarchy_federated import NAMESPACE, FederatedCatalogue, FederatedRecord, FederationConflict, _notice_digest
from .hierarchy_public_result import CertifiedBudgetResult
from .mailbox import valid_email
from .storage import unique_json_fields


_FILE_LIMIT = 1_000_000
_JSON_NAME = re.compile(r"([0-9a-f]{32})\.json")
_DOMAIN = re.compile(r"[0-9a-f]{64}")
_DIR_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
_READ_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
_QUEUE_LIMIT = 4_096
_MAX_FINGERPRINTS = 32_768


def _lane(owner, recipient=None):
    if recipient is None:
        return owner, "public", NAMESPACE, "catalogue"
    return owner, "private", NAMESPACE, "invitations", recipient


@contextmanager
def _open_lane(root: Path, parts: tuple[str, ...], *, create=False):
    with ExitStack() as stack:
        descriptor = os.open(root, _DIR_FLAGS)
        stack.callback(os.close, descriptor)
        for index, part in enumerate(parts):
            if create and index:  # The authenticated owner's datasite must already exist.
                try:
                    os.mkdir(part, mode=0o700, dir_fd=descriptor)
                except FileExistsError:
                    pass
            descriptor = os.open(part, _DIR_FLAGS, dir_fd=descriptor)
            stack.callback(os.close, descriptor)
        yield descriptor


def _bounded_limit(limit):
    if type(limit) is not int or not 1 <= limit <= 512:
        raise ValueError("A federation batch must contain 1 through 512 items")


@dataclass(frozen=True, slots=True)
class DiscoveryReport:
    indexed: int = 0
    tombstoned: int = 0
    unchanged: int = 0
    stale: int = 0
    waiting: int = 0
    refused: int = 0


class FederationDiscovery:
    """Discover the configured owners' public and addressed lanes in bounded batches.

    `notify()` is an optional hint from a local watcher. Periodic local scans
    repair missed hints. The verified index retains generation floors across
    restarts, independently of the in-memory scan cursor.
    """

    def __init__(self, catalogue: FederatedCatalogue, datasites: Path, enrolled_owners: Iterable[str], *,
                 rescan_seconds: float = 10, clock: Callable[[], float] = monotonic):
        owners = tuple(enrolled_owners)
        if any(not valid_email(owner) for owner in owners) or len(owners) != len(set(owners)):
            raise ValueError("Discovery requires a distinct set of enrolled owners")
        if not 0 < rescan_seconds <= 3_600:
            raise ValueError("Invalid federation rescan interval")
        self._catalogue = catalogue
        self._root = Path(datasites).absolute()
        self._owners = frozenset(owners)
        self._clock = clock
        self._rescan_seconds = rescan_seconds
        self._next_scan = clock()
        self._scan = None
        self._refresh_lock = Lock()
        self._event_lock = Lock()
        self._pending = OrderedDict()
        self._fingerprints = OrderedDict()
        self._rescan_requested = False

    def notify(self, relative_path: str | PurePosixPath) -> bool:
        """Queue a local replica hint. Untrusted and nonrecipient paths are ignored."""
        parts = PurePosixPath(relative_path).parts
        owner = parts[0] if parts else None
        if owner not in self._owners:
            return False
        match = _JSON_NAME.fullmatch(parts[-1])
        if match is None:
            return False
        if parts[:-1] == _lane(owner):
            locator = owner, match[1], "public"
        elif parts[:-1] == _lane(owner, self._catalogue.viewer):
            locator = owner, match[1], "invite"
        else:
            return False
        with self._event_lock:
            if len(self._pending) >= _QUEUE_LIMIT:
                self._rescan_requested = True
            else:
                self._pending[locator] = None
        return True

    def _walk(self):
        for owner in sorted(self._owners):
            for recipient, scope in ((None, "public"), (self._catalogue.viewer, "invite")):
                try:
                    with _open_lane(self._root, _lane(owner, recipient)) as directory, os.scandir(directory) as entries:
                        for entry in entries:
                            match = _JSON_NAME.fullmatch(entry.name)
                            yield (owner, match[1], scope) if match is not None else None
                except OSError:
                    # Skip absent or unsafely linked lanes without inspecting their contents.
                    yield None

    def _read_change(self, locator, *, hint=False):
        owner, election, scope = locator
        recipient = self._catalogue.viewer if scope == "invite" else None
        try:
            with _open_lane(self._root, _lane(owner, recipient)) as directory:
                info = os.stat(election + ".json", dir_fd=directory, follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode):
                return "refused"
            fingerprint = info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns
            if not hint and self._fingerprints.get(locator) == fingerprint:
                return "unchanged"
            status = self._catalogue.ingest(owner, election, scope=scope)
        except (FileNotFoundError, LookupError):
            return "waiting"
        except sqlite3.OperationalError as error:
            if (getattr(error, "sqlite_errorcode", 0) & 0xFF) in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}:
                return "waiting"
            raise
        except (OSError, ValueError):
            return "refused"
        self._fingerprints[locator] = fingerprint
        self._fingerprints.move_to_end(locator)
        if len(self._fingerprints) > _MAX_FINGERPRINTS:
            self._fingerprints.popitem(last=False)
        return status

    def refresh(self, limit: int = 64) -> DiscoveryReport:
        _bounded_limit(limit)
        outcomes: Counter = Counter()
        with self._refresh_lock:
            hints = []
            with self._event_lock:
                # Reserve at least half a normal batch for recovery scans.
                for _ in range(min(len(self._pending), max(1, limit // 2))):
                    hints.append(self._pending.popitem(last=False)[0])
                if self._rescan_requested:
                    self._next_scan = self._clock()
                    self._rescan_requested = False
            for hint in hints:
                outcomes[self._read_change(hint, hint=True)] += 1
            if self._scan is None and self._clock() >= self._next_scan:
                self._scan = self._walk()
            for _ in range(limit - len(hints)):
                if self._scan is None:
                    break
                try:
                    locator = next(self._scan)
                except StopIteration:
                    self._scan = None
                    self._next_scan = self._clock() + self._rescan_seconds
                    break
                if locator is not None:
                    outcomes[self._read_change(locator)] += 1
        return DiscoveryReport(**outcomes)

    def close(self) -> None:
        """Close an in-progress local scan during lifespan shutdown."""
        with self._refresh_lock:
            if self._scan is not None:
                self._scan.close()
                self._scan = None
                self._next_scan = self._clock()


_PUBLICATIONS = (
    "CREATE TABLE IF NOT EXISTS identity (organizer TEXT NOT NULL, network_domain TEXT NOT NULL)",
    """CREATE TABLE IF NOT EXISTS editions (election TEXT PRIMARY KEY, scope TEXT NOT NULL, revision TEXT NOT NULL)""",
    """CREATE TABLE IF NOT EXISTS outbox (
           election TEXT NOT NULL, recipient TEXT NOT NULL, record TEXT NOT NULL,
           pending INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (election, recipient)
       )""",
    "CREATE INDEX IF NOT EXISTS pending_outbox ON outbox(attempts, election, recipient) WHERE pending=1",
)


@dataclass(frozen=True, slots=True)
class PublicationReport:
    written: int = 0
    unchanged: int = 0
    waiting: int = 0
    refused: int = 0


def _existing_record(directory: int, name: str):
    try:
        fd = os.open(name, _READ_FLAGS, dir_fd=directory)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError("Federated publication destination is not a plain file")
        payload = stream.read(_FILE_LIMIT + 1)
    if len(payload) > _FILE_LIMIT:
        raise ValueError("Federated publication destination exceeds its size limit")
    try:
        record = json.loads(payload, object_pairs_hook=unique_json_fields)
    except (ValueError, RecursionError):
        raise ValueError("Federated publication destination contains invalid data") from None
    if not isinstance(record, dict):
        raise ValueError("Federated publication destination contains invalid data")
    return record


def _write_at(directory: int, name: str, payload: bytes, mode: int) -> None:
    # The observer sees a complete document at rename. The temporary name is
    # ignored by SyftBox and does not match the lane read rule.
    temp = f"{name}.syft.tmp.{uuid4().hex}"
    descriptor = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=directory)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            os.fchmod(stream.fileno(), mode)
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, name, src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    finally:
        try:
            os.unlink(temp, dir_fd=directory)
        except FileNotFoundError:
            pass


def _prior_notice(previous: FederatedRecord | None, proposed: FederatedRecord):
    if previous is None:
        return None
    if (previous.network_domain, previous.owner, previous.election_id, previous.recipient) != (
        proposed.network_domain, proposed.owner, proposed.election_id, proposed.recipient,
    ):
        raise FederationConflict("A persisted notice belongs to another publication lane")
    row = {"revision": previous.revision, "scope": previous.scope, "generation": previous.generation,
           "digest": _notice_digest(previous), "descriptor": previous.descriptor,
           "state": previous.descriptor.state if previous.descriptor else None}
    return FederatedCatalogue._unchanged(row, proposed, _notice_digest(proposed))


class FederationPublisher:
    """Durable owner-side outbox for public descriptors and direct invitations.

    `check_invite_acl` receives organizer, recipient and exact replica-relative
    file path. For `syft.pub.yaml` it must confirm the parent lane denies
    disclosure before any recipient path is created. For the JSON notice it
    must confirm effective read access for only the addressed recipient, other
    than the owner, at the protected relay. A tombstone remains in the original
    lane so the former recipient can synchronize the revocation.
    """

    def __init__(self, private: Path, datasites: Path, organizer: str, network_domain: str, *,
                 verify_enrollment: Callable[[FederatedRecord], bool],
                 verify_result: Callable[[CertifiedBudgetResult, BudgetDefinition], BudgetResult],
                 check_invite_acl: Callable[[str, str, PurePosixPath], bool]):
        if not valid_email(organizer) or type(network_domain) is not str or not _DOMAIN.fullmatch(network_domain):
            raise ValueError("Publication requires a canonical organizer and network domain")
        if not all(callable(adapter) for adapter in (verify_enrollment, verify_result, check_invite_acl)):
            raise ValueError("Publication requires enrolled policy, result verification and effective ACL verification")
        self._organizer = organizer
        self._domain = network_domain
        self._verify_enrollment = verify_enrollment
        self._verify_result = verify_result
        self._check_invite_acl = check_invite_acl
        self._root = Path(datasites).absolute()
        private = Path(private).absolute()
        if private.resolve().is_relative_to(self._root.resolve()):
            raise ValueError("The publication queue must stay outside synchronized data")
        private.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = private.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Publication requires an owner-only directory")
        self._path = private / "hierarchy-publication.sqlite3"
        with os.fdopen(os.open(self._path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600), "rb") as stream:
            info = os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_mode & 0o077):
                raise ValueError("Publication requires an owner-only queue file")
        identity = organizer, network_domain
        with self._write() as db:
            for statement in _PUBLICATIONS:
                db.execute(statement)
            existing = [tuple(row) for row in db.execute("SELECT organizer, network_domain FROM identity")]
            if not existing:
                db.execute("INSERT INTO identity VALUES (?, ?)", identity)
            elif existing != [identity]:
                raise ValueError("Publication queue belongs to a different owner or network")

    @contextmanager
    def _write(self):
        with closing(sqlite3.connect(self._path.as_uri() + "?mode=rw", uri=True, timeout=15)) as db, db:
            db.execute("PRAGMA synchronous=FULL")
            db.execute("BEGIN IMMEDIATE")
            yield db

    def _check_owner(self, notice):
        if (notice.owner, notice.network_domain) != (self._organizer, self._domain):
            raise PermissionError("Notice belongs to another organizer or network")
        if self._verify_enrollment(notice) is not True:
            raise PermissionError("Publication has no verified enrollment")

    def stage(self, proposed: FederatedRecord) -> str:
        """Persist one authorized generation before exposing it to the replica."""
        payload = proposed.model_dump_json(exclude_none=True).encode("utf-8")
        if len(payload) > _FILE_LIMIT:
            raise ValueError("Federated notice exceeds its wire limit")
        notice = FederatedRecord.model_validate_json(payload)
        self._check_owner(notice)
        if notice.certified_result is not None:
            result = self._verify_result(notice.certified_result, notice.descriptor.definition)
            if type(result) is not BudgetResult or result != notice.descriptor.result:
                raise ValueError("Federated result did not pass aggregate verification")
        identity = notice.election_id, notice.recipient or ""
        with self._write() as db:
            edition = db.execute("SELECT scope, revision FROM editions WHERE election=?", (notice.election_id,)).fetchone()
            if edition is None:
                db.execute("INSERT INTO editions VALUES (?, ?, ?)", (notice.election_id, notice.scope, notice.revision))
            elif edition != (notice.scope, notice.revision):
                raise FederationConflict("A staged election cannot change revision or audience")
            existing = db.execute("SELECT record FROM outbox WHERE election=? AND recipient=?", identity).fetchone()
            if existing is not None:
                transition = _prior_notice(FederatedRecord.model_validate_json(existing[0]), notice)
                if transition == "stale":
                    return "stale"
                if transition == "unchanged":
                    db.execute("UPDATE outbox SET pending=1 WHERE election=? AND recipient=?", identity)
                    return "unchanged"
            db.execute("INSERT OR REPLACE INTO outbox VALUES (?, ?, ?, 1, 0)", (*identity, payload.decode("utf-8")))
        return "staged"

    def _publish(self, notice, payload):
        lane = _lane(self._organizer, notice.recipient)
        name = notice.election_id + ".json"
        if notice.recipient and self._check_invite_acl(self._organizer, notice.recipient,
                                                      PurePosixPath(*lane, "syft.pub.yaml")) is not True:
            return "waiting"
        expected_acl = {"terminal": True, "rules": [{"pattern": "*.json", "access": {
            "read": [notice.recipient] if notice.recipient else ["*"], "write": [], "admin": [],
        }}]}
        mode = 0o600 if notice.recipient else 0o644
        with _open_lane(self._root, lane, create=True) as directory:
            acl = _existing_record(directory, "syft.pub.yaml")
            if acl is None:
                _write_at(directory, "syft.pub.yaml", json.dumps(expected_acl).encode("utf-8"), mode)
            elif acl != expected_acl:
                raise PermissionError("An existing federation lane policy differs from the required ACL")
            if notice.recipient and self._check_invite_acl(self._organizer, notice.recipient, PurePosixPath(*lane, name)) is not True:
                return "waiting"
            previous = _existing_record(directory, name)
            if previous is not None:
                transition = _prior_notice(FederatedRecord.model_validate(previous), notice)
                if transition == "unchanged":
                    return transition
                if transition == "stale":
                    raise FederationConflict("The replica already holds a newer generation")
            _write_at(directory, name, payload, mode)
        return "written"

    def flush(self, limit: int = 64) -> PublicationReport:
        """Retry pending writes, including after restart. Never overwrite a newer replica."""
        _bounded_limit(limit)
        with self._write() as db:
            keys = db.execute("SELECT election, recipient FROM outbox WHERE pending=1 ORDER BY attempts, election, recipient LIMIT ?",
                              (limit,)).fetchall()
        outcomes: Counter = Counter()
        for key in keys:
            with self._write() as db:
                row = db.execute("SELECT record FROM outbox WHERE election=? AND recipient=? AND pending=1", key).fetchone()
                if row is None:
                    continue
                try:
                    notice = FederatedRecord.model_validate_json(row[0])
                    self._check_owner(notice)
                    status = self._publish(notice, row[0].encode("utf-8"))
                except (OSError, ValueError):
                    status = "refused"
                outcomes[status] += 1
                if status in {"written", "unchanged"}:
                    db.execute("UPDATE outbox SET pending=0 WHERE election=? AND recipient=?", key)
                else:
                    db.execute("UPDATE outbox SET attempts=attempts+1 WHERE election=? AND recipient=?", key)
        return PublicationReport(**outcomes)
