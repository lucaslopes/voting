"""Incremental catalogue intake from the authenticated SyftBox replica.

The installed client supplies paths it can read through authenticated sync.
The intake verifies the claimed owner and scope against that path and requires
an independently enrolled policy. Only records for the one configured network
and viewer can be cached here. No relay enumeration, publication or API route
is provided. Invitation revocation is only as fresh as the authorized replica.
Rediscovery after restoring a stale cache still needs trusted enrollment and
the durable generation floor from the operator.
"""

import os
import re
import sqlite3
import stat
from collections.abc import Callable
from contextlib import closing, contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from pathlib import Path
from typing import Literal

from pydantic import Field, field_validator, model_validator

from .hierarchy import (
    BudgetDefinition, BudgetDescriptor, BudgetLimits, BudgetResult, HierarchyContract, SchemaVersion,
    _contract_digest, instant, validate_child,
)
from .hierarchy_public_result import CertifiedBudgetResult
from .mailbox import read_synced_object, valid_email
from .models import Identifier, Revision


NAMESPACE = "syftbox-voting-hierarchy"
Scope = Literal["public", "invite"]
_ID = re.compile(r"[0-9a-f]{32}")
_DOMAIN = re.compile(r"[0-9a-f]{64}")
_STATES = {"scheduled": 0, "open": 1, "closing": 2, "closed": 3, "published": 4, "withheld": 4, "cancelled": 4}
_TERMINAL = {"published", "withheld", "cancelled"}
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
_WORKSPACE_VISIBLE = """n.descriptor IS NOT NULL
    AND (n.state NOT IN ('scheduled', 'open') OR n.deadline_us > :now)
    AND (n.state != 'open' OR n.opens_us <= :now)
    AND (n.state != 'closing' OR n.deadline_us <= :now)"""
_SCHEMA = (
    "CREATE TABLE IF NOT EXISTS identity (viewer TEXT, network_domain TEXT)",
    """CREATE TABLE IF NOT EXISTS notices (
           owner TEXT NOT NULL, election_id TEXT NOT NULL, scope TEXT NOT NULL,
           generation INTEGER NOT NULL, revision TEXT NOT NULL, digest TEXT NOT NULL,
           observed_at TEXT NOT NULL, state TEXT, descriptor TEXT,
           parent_id TEXT, parent_option_id TEXT, depth INTEGER, root_id TEXT, option_count INTEGER,
           opens_us INTEGER, deadline_us INTEGER,
           PRIMARY KEY(owner, election_id)
       )""",
    "CREATE INDEX IF NOT EXISTS notices_scope ON notices(scope, owner, election_id) WHERE descriptor IS NOT NULL",
    """CREATE UNIQUE INDEX IF NOT EXISTS notices_parent_option ON notices(owner, parent_id, parent_option_id)
       WHERE parent_id IS NOT NULL""",
    "CREATE INDEX IF NOT EXISTS notices_root ON notices(owner, root_id)",
    """CREATE TABLE IF NOT EXISTS workspace (
           route_id TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, election_id TEXT NOT NULL,
           locale TEXT NOT NULL, region TEXT NOT NULL, topic TEXT NOT NULL, search TEXT NOT NULL,
           UNIQUE(owner, election_id)
       )""",
    """CREATE VIRTUAL TABLE IF NOT EXISTS workspace_search USING fts5(
           search, content='workspace', tokenize='unicode61 remove_diacritics 2', prefix='2 3'
       )""",
    """CREATE TRIGGER IF NOT EXISTS workspace_insert AFTER INSERT ON workspace BEGIN
           INSERT INTO workspace_search(rowid, search) VALUES(new.rowid, new.search);
       END""",
    """CREATE TRIGGER IF NOT EXISTS workspace_delete AFTER DELETE ON workspace BEGIN
           INSERT INTO workspace_search(workspace_search, rowid, search) VALUES('delete', old.rowid, old.search);
       END""",
)


class FederationConflict(ValueError):
    """An authenticated revision, generation or hierarchy contradicts the cache."""


class FederatedRecord(HierarchyContract):
    """Strict owner-authored notice. Private recipients never enter projections."""

    schema_version: SchemaVersion = 1
    network_domain: Revision
    owner: str
    election_id: Identifier
    revision: Revision
    generation: int = Field(ge=1, le=2**53 - 1)
    scope: Scope
    recipient: str | None = None
    kind: Literal["descriptor", "tombstone"]
    descriptor: BudgetDescriptor | None = None
    certified_result: CertifiedBudgetResult | None = None

    @field_validator("owner", "recipient")
    @classmethod
    def canonical_identity(cls, actor):
        if actor is not None and not valid_email(actor):
            raise ValueError("Federated notice references an invalid identity")
        return actor

    @model_validator(mode="after")
    def complete_notice(self):
        if (self.recipient is not None) != (self.scope == "invite"):
            raise ValueError("Federated scope and recipient do not agree")
        descriptor = self.descriptor
        if self.kind == "tombstone":
            if descriptor is not None or self.certified_result is not None:
                raise ValueError("A tombstone cannot carry a descriptor or a result")
            return self
        if descriptor is None or descriptor.state not in _STATES:
            raise ValueError("A published federation notice requires a nondraft descriptor")
        definition = descriptor.definition
        expected_scope = "invite" if definition.eligibility.mode == "invite" else "public"
        if (definition.id, definition.organizer, descriptor.revision, expected_scope) != (
            self.election_id, self.owner, self.revision, self.scope,
        ):
            raise ValueError("Federated notice is bound to a different definition")
        if (self.certified_result is not None) != (descriptor.state == "published"):
            raise ValueError("A published result requires a certificate in the same notice")
        if self.certified_result is not None and self.certified_result.result != descriptor.result:
            raise ValueError("Federated result differs from the advertised descriptor")
        return self


@dataclass(frozen=True, slots=True)
class FederatedEntry:
    """Safe projection for an indexed consumer, without recipient or evidence."""

    descriptor: BudgetDescriptor
    scope: Scope
    generation: int
    observed_at: str
    depth: int


@dataclass(frozen=True, slots=True)
class FederationPage:
    entries: tuple[FederatedEntry, ...]
    next_cursor: tuple[str, str] | None


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _microseconds(value: datetime) -> int:
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("Catalogue clock must be timezone-aware")
    delta = value - _EPOCH
    return 1_000_000 * (delta.days * 86_400 + delta.seconds) + delta.microseconds


def _notice_digest(notice: FederatedRecord) -> str:
    return _contract_digest("budget-federated-notice", notice)


def _validate_key(owner: str, election_id: str, scope: Scope) -> None:
    if not valid_email(owner) or type(election_id) is not str or not _ID.fullmatch(election_id):
        raise ValueError("Invalid federated election locator")
    if scope not in {"public", "invite"}:
        raise ValueError("Invalid federated catalogue scope")


class FederatedCatalogue:
    """Verified projection of one local account's incremental discovery events.

    The caller supplies trust independently of the incoming notice. Enrollment
    covers the fixed owner, network, election revision, audience and authority
    to tombstone a record. The result verifier must confirm the exact aggregate
    cryptographically. Neither callback may accept credentials from the notice.
    """

    def __init__(self, private: Path, datasites: Path, viewer: str, network_domain: str, *,
                 verify_enrollment: Callable[[FederatedRecord], bool],
                 verify_result: Callable[[CertifiedBudgetResult, BudgetDefinition], BudgetResult],
                 trust_stamp: Callable[[str, str, str, Scope], str | None] | None = None,
                 clock: Callable[[], datetime] = _now, limits: BudgetLimits | None = None):
        if not valid_email(viewer) or type(network_domain) is not str or not _DOMAIN.fullmatch(network_domain):
            raise ValueError("Federated cache requires a canonical viewer and network domain")
        if not callable(verify_enrollment) or not callable(verify_result):
            raise ValueError("Federated catalogue requires enrolled policy and result verification")
        self.viewer = viewer
        self.network_domain = network_domain
        self._clock = clock
        self._limits = limits or BudgetLimits()
        self._verify_enrollment = verify_enrollment
        self._verify_result = verify_result
        self._trust_stamp = trust_stamp
        self._root = Path(datasites).absolute()
        private = Path(private).absolute()
        if private.resolve().is_relative_to(self._root.resolve()):
            raise ValueError("Federated cache must be outside synchronized data")
        private.mkdir(mode=0o700, parents=True, exist_ok=True)
        metadata = private.lstat()
        if not stat.S_ISDIR(metadata.st_mode) or metadata.st_uid != os.getuid() or metadata.st_mode & 0o077:
            raise ValueError("Federated cache requires an owner-only directory")
        self._path = private / "hierarchy-federated.sqlite3"
        with os.fdopen(os.open(self._path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600), "rb") as stream:
            metadata = os.fstat(stream.fileno())
            if (not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid()
                or metadata.st_nlink != 1 or metadata.st_mode & 0o077):
                raise ValueError("Federated cache requires an owner-only database file")
        identity = viewer, network_domain
        with self._connect(write=True) as db:
            for statement in _SCHEMA:
                db.execute(statement)
            existing = [tuple(row) for row in db.execute("SELECT viewer, network_domain FROM identity")]
            if not existing:
                db.execute("INSERT INTO identity VALUES (?, ?)", identity)
            elif existing != [identity]:
                raise ValueError("Federated cache belongs to a different viewer or network")
            if db.execute("PRAGMA user_version").fetchone()[0] == 0:
                for row in db.execute("SELECT descriptor FROM notices WHERE descriptor IS NOT NULL"):
                    self._index_workspace(db, BudgetDescriptor.model_validate_json(row["descriptor"]).definition)
                db.execute("PRAGMA user_version=1")
            if "trust_stamp" not in {column["name"] for column in db.execute("PRAGMA table_info(notices)")}:
                db.execute("ALTER TABLE notices ADD COLUMN trust_stamp TEXT")

    @contextmanager
    def _connect(self, *, write=False):
        with closing(sqlite3.connect(self._path.as_uri() + "?mode=rw", uri=True, timeout=15)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA synchronous=FULL")
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db

    def _read(self, owner: str, election_id: str, scope: Scope) -> FederatedRecord:
        parts = ((owner, "public", NAMESPACE, "catalogue") if scope == "public"
                 else (owner, "private", NAMESPACE, "invitations", self.viewer))
        record = read_synced_object(self._root, parts, election_id + ".json")
        if record is None:
            raise LookupError("No federation notice at the addressed path")
        notice = FederatedRecord.model_validate(record)
        recipient = self.viewer if scope == "invite" else None
        if (notice.network_domain, notice.owner, notice.election_id, notice.scope, notice.recipient) != (
            self.network_domain, owner, election_id, scope, recipient,
        ):
            raise ValueError("Federation notice does not match its authenticated path")
        return notice

    def route_id(self, owner: str, election_id: str) -> str:
        """Stable local URL key for the full network, owner and election locator."""
        scoped = f"syftbox-voting:budget-workspace:v1\n{self.network_domain}\n{owner}\n{election_id}"
        return sha256(scoped.encode("ascii")).hexdigest()[:32]

    def _index_workspace(self, db, definition):
        db.execute("INSERT INTO workspace VALUES (?, ?, ?, ?, ?, ?, ?)", (
            self.route_id(definition.organizer, definition.id), definition.organizer, definition.id,
            definition.locale.casefold(), definition.region.casefold(), definition.topic.casefold(),
            "\n".join((definition.title, definition.context, definition.region, definition.topic)).casefold(),
        ))

    @staticmethod
    def _prior(db, owner, election_id):
        return db.execute("SELECT * FROM notices WHERE owner=? AND election_id=?", (owner, election_id)).fetchone()

    @staticmethod
    def _unchanged(row, notice, digest):
        if row is None:
            return None
        if (notice.revision, notice.scope) != (row["revision"], row["scope"]):
            raise FederationConflict("An enrolled election cannot change revision or audience")
        if notice.generation < row["generation"]:
            return "stale"
        if notice.generation == row["generation"]:
            if digest != row["digest"]:
                raise FederationConflict("Conflicting federation notices at the same generation")
            return "unchanged"
        if row["descriptor"] is None:
            raise FederationConflict("A federation tombstone is final")
        if notice.descriptor is None:
            return None
        current, proposed = row["state"], notice.descriptor.state
        if current in _TERMINAL or _STATES[proposed] < _STATES[current]:
            raise FederationConflict("Federation notice regressed or replaced a final election state")
        return None

    def _retain(self, db, previous, notice, digest, observed_at, stamp):
        descriptor = notice.descriptor
        parent_id = parent_option = depth = root_id = option_count = opens_at = deadline = None
        if previous is not None:
            parent_id, parent_option, depth, root_id, option_count = (
                previous["parent_id"], previous["parent_option_id"], previous["depth"],
                previous["root_id"], previous["option_count"],
            )
        if descriptor is not None:
            definition = descriptor.definition
            option_count = len(definition.options)
            depth, root_id = 1, definition.id
            opens_at = _microseconds(instant(definition.opens_at))
            deadline = _microseconds(instant(definition.closes_at))
            if definition.parent is not None:
                parent_id, parent_option = definition.parent.election_id, definition.parent.option_id
                parent_row = self._prior(db, notice.owner, parent_id)
                if (parent_row is None or parent_row["scope"] != notice.scope
                    or parent_row["state"] != "published" or parent_row["descriptor"] is None):
                    raise LookupError("Certified parent is not visible in this federation scope")
                validate_child(BudgetDescriptor.model_validate_json(parent_row["descriptor"]), definition)
                depth, root_id = parent_row["depth"] + 1, parent_row["root_id"]
            options_elsewhere = db.execute("""SELECT COALESCE(SUM(option_count), 0) FROM notices
                WHERE owner=? AND root_id=? AND election_id!=?""", (notice.owner, root_id, notice.election_id)).fetchone()[0]
            if (depth > self._limits.max_depth or option_count > self._limits.max_options
                or 1 + option_count + options_elsewhere > self._limits.max_nodes):
                raise ValueError("Federated hierarchy exceeds the configured limits")
        if previous is not None:
            db.execute("DELETE FROM notices WHERE owner=? AND election_id=?", (notice.owner, notice.election_id))
            db.execute("DELETE FROM workspace WHERE owner=? AND election_id=?", (notice.owner, notice.election_id))
        try:
            db.execute("INSERT INTO notices VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", (
                notice.owner, notice.election_id, notice.scope, notice.generation, notice.revision, digest, observed_at,
                descriptor.state if descriptor else None, descriptor.model_dump_json() if descriptor else None,
                parent_id, parent_option, depth, root_id, option_count, opens_at, deadline, stamp,
            ))
            if descriptor is not None:
                self._index_workspace(db, descriptor.definition)
        except sqlite3.IntegrityError:
            raise FederationConflict("A parent allocation already has an enrolled child") from None

    def ingest(self, owner: str, election_id: str, *, scope: Scope = "public") -> str:
        """Read and index one changed replica record or its explicit tombstone."""
        _validate_key(owner, election_id, scope)
        notice = self._read(owner, election_id, scope)
        stamp = self._trust_stamp(owner, election_id, notice.revision, scope) if self._trust_stamp else None
        if self._verify_enrollment(notice) is not True or (self._trust_stamp is not None and stamp is None):
            raise PermissionError("Federation notice has no verified enrollment")
        digest = _notice_digest(notice)
        with self._connect() as db:
            previous = self._prior(db, owner, election_id)
            unchanged = self._unchanged(previous, notice, digest)
        if unchanged is not None and (unchanged == "stale" or previous["trust_stamp"] == stamp):
            return unchanged

        observed_at = self._clock()
        _microseconds(observed_at)
        if notice.descriptor is not None:
            if notice.descriptor.closed_at and instant(notice.descriptor.closed_at) > observed_at:
                raise ValueError("Federation notice closes in the future")
            artifact = notice.certified_result
            if artifact is not None:
                result = self._verify_result(artifact, notice.descriptor.definition)
                if type(result) is not BudgetResult or result != notice.descriptor.result:
                    raise ValueError("Federated result did not pass aggregate verification")

        with self._connect(write=True) as db:
            previous = self._prior(db, owner, election_id)
            unchanged = self._unchanged(previous, notice, digest)
            if unchanged == "stale":
                return unchanged
            if unchanged == "unchanged":
                if previous["trust_stamp"] != stamp:
                    db.execute("UPDATE notices SET trust_stamp=? WHERE owner=? AND election_id=?", (stamp, owner, election_id))
                return unchanged
            self._retain(db, previous, notice, digest, observed_at.astimezone(timezone.utc).isoformat(), stamp)
        return "tombstoned" if notice.descriptor is None else "indexed"

    def _invite_current(self, row):
        # An ACL revocation or a newly synchronized update must hide the cached
        # invitation until the locally addressed record is verified again.
        try:
            notice = self._read(row["owner"], row["election_id"], "invite")
            return _notice_digest(notice) == row["digest"] and self._verify_enrollment(notice) is True
        except (LookupError, PermissionError, ValueError):
            return False

    def _visible(self, db, row, scope, now_us):
        if row is None or row["scope"] != scope or row["descriptor"] is None:
            return False
        if row["state"] in {"scheduled", "open"} and row["deadline_us"] <= now_us:
            return False
        if row["state"] == "open" and row["opens_us"] > now_us:
            return False
        if row["state"] == "closing" and row["deadline_us"] > now_us:
            return False
        for _ in range(self._limits.max_depth):
            if self._trust_stamp is not None:
                stamp = self._trust_stamp(row["owner"], row["election_id"], row["revision"], scope)
                if stamp is None or row["trust_stamp"] != stamp:
                    return False
            if scope == "invite" and not self._invite_current(row):
                return False
            if row["parent_id"] is None:
                return True
            row = self._prior(db, row["owner"], row["parent_id"])
            if row is None or row["scope"] != scope or row["state"] != "published" or row["descriptor"] is None:
                return False
        return False

    @staticmethod
    def _entry(row):
        return FederatedEntry(BudgetDescriptor.model_validate_json(row["descriptor"]), row["scope"],
                              row["generation"], row["observed_at"], row["depth"])

    def get(self, owner: str, election_id: str, *, scope: Scope = "public") -> FederatedEntry:
        _validate_key(owner, election_id, scope)
        now_us = _microseconds(self._clock())
        with self._connect() as db:
            row = self._prior(db, owner, election_id)
            if not self._visible(db, row, scope, now_us):
                raise LookupError("No visible federated election")
            return self._entry(row)

    def page(self, *, scope: Scope = "public", after: tuple[str, str] | None = None, limit: int = 24) -> FederationPage:
        if scope not in {"public", "invite"} or type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError("Invalid federation page request")
        if after is not None:
            _validate_key(*after, scope)
        now_us = _microseconds(self._clock())
        cursor = None
        entries = []
        with self._connect() as db:
            rows = db.execute("""SELECT * FROM notices WHERE scope=? AND descriptor IS NOT NULL
                                 AND (state NOT IN ('scheduled', 'open') OR deadline_us > ?)
                                 AND (state != 'open' OR opens_us <= ?)
                                 AND (state != 'closing' OR deadline_us <= ?)
                                 AND (owner, election_id) > (?, ?) ORDER BY owner, election_id""",
                              (scope, now_us, now_us, now_us, *(after or ("", ""))))
            for row in rows:
                if not self._visible(db, row, scope, now_us):
                    continue
                if len(entries) == limit:
                    return FederationPage(tuple(entries), cursor)
                entries.append(self._entry(row))
                cursor = row["owner"], row["election_id"]
        return FederationPage(tuple(entries), None)

    def workspace_page(self, *, after="", limit=24, q="", status="", locale="", region="", topic="", deadline=""):
        """Page both visible lanes by the installed app's local URL key."""
        instant_now = self._clock()
        now = _microseconds(instant_now)
        filters = [_WORKSPACE_VISIBLE, "w.route_id > :after"]
        args = {"now": now, "after": after}
        if q.strip():
            terms = re.findall(r"[^\W_]+", q.casefold())
            if not terms:
                return ()
            filters.append("w.rowid IN (SELECT rowid FROM workspace_search WHERE workspace_search MATCH :q)")
            args["q"] = " AND ".join(f'"{term}"*' for term in terms)
        if deadline:
            filters.append("n.deadline_us BETWEEN :now AND :deadline")
            args["deadline"] = _microseconds(instant_now + timedelta(days=7 if deadline == "week" else 30))
        for field, value in (("n.state", status), ("w.locale", locale), ("w.region", region), ("w.topic", topic)):
            if value.strip():
                parameter = field.partition(".")[2]
                filters.append(f"{field} = :{parameter}")
                args[parameter] = value.strip().casefold()
        entries = []
        with self._connect() as db:
            rows = db.execute(f"""SELECT n.* FROM workspace w JOIN notices n USING(owner, election_id)
                                  WHERE {' AND '.join(filters)} ORDER BY w.route_id""", args)
            for row in rows:
                if self._visible(db, row, row["scope"], now):
                    entries.append(self._entry(row))
                    if len(entries) == limit:
                        break
        return tuple(entries)

    def workspace_detail(self, route_id):
        """Resolve one visible entry and its visible relatives in the same read snapshot."""
        now = _microseconds(self._clock())
        with self._connect() as db:
            row = db.execute("""SELECT n.* FROM workspace w JOIN notices n USING(owner, election_id)
                                WHERE w.route_id=?""", (route_id,)).fetchone()
            if row is None or not self._visible(db, row, row["scope"], now):
                raise LookupError("No visible federated election")
            owner, scope = row["owner"], row["scope"]
            children = tuple(self._entry(child) for child in db.execute(
                "SELECT * FROM notices WHERE owner=? AND parent_id=? AND scope=?",
                (owner, row["election_id"], scope),
            ) if self._visible(db, child, scope, now))
            ancestors = []
            parent_id = row["parent_id"]
            while parent_id is not None:
                parent = self._prior(db, owner, parent_id)
                ancestors.append(self._entry(parent))
                parent_id = parent["parent_id"]
            return self._entry(row), children, tuple(reversed(ancestors))

    def workspace_tree_size(self, route_id):
        """Count reserved options in a visible election's authenticated tree."""
        now = _microseconds(self._clock())
        with self._connect() as db:
            row = db.execute("""SELECT n.* FROM workspace w JOIN notices n USING(owner, election_id)
                                WHERE w.route_id=?""", (route_id,)).fetchone()
            if row is None or not self._visible(db, row, row["scope"], now):
                raise LookupError("No visible federated election")
            return db.execute("SELECT 1 + COALESCE(SUM(option_count), 0) FROM notices WHERE owner=? AND root_id=?",
                              (row["owner"], row["root_id"])).fetchone()[0]
