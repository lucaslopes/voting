"""Private transactional intake and freeze for encrypted budget ballots.

The transport authenticates the sender. A separate PET implementation verifies
each encrypted contribution. This module provides no cryptography verifier or
public endpoint and handles neither allocation plaintext nor decryption keys.
"""

import base64
import binascii
import hashlib
import json
import os
import sqlite3
import stat
from collections.abc import Callable, Iterable, Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from threading import Lock
from typing import Annotated, Literal, Protocol

from pydantic import Field, StringConstraints, field_validator, model_validator

from .hierarchy import (
    MAX_VOTERS,
    BudgetDefinition,
    HierarchyContract,
    SchemaVersion,
    UtcInstant,
    _contract_digest,
    canonical_instant,
    definition_revision,
    instant,
)
from .mailbox import valid_email
from .models import BallotSequence, Identifier, Revision
from .storage import unique_json_fields


MAX_ENVELOPE_BYTES = 1_000_000
OpaquePayload = Annotated[str, StringConstraints(min_length=2, max_length=MAX_ENVELOPE_BYTES,
                                                pattern=r"^[A-Za-z0-9_-]+$")]
ReceiptStatus = Literal["received", "accepted", "superseded", "rejected", "included"]
RejectionReason = Literal[
    "stale_revision", "wrong_context", "outside_window", "closed", "invalid_proof",
    "stale_sequence", "sequence_conflict", "duplicate_envelope", "capacity",
]


class LedgerAccessError(ValueError):
    """The requested election or record is unavailable to this identity."""


class LedgerConflict(ValueError):
    """A write would conflict with the accepted state."""


class VerificationUnavailable(RuntimeError):
    """Verification can be retried. The original receipt remains pending."""


class LedgerBusy(RuntimeError):
    """A contended transaction can be retried with the same request ID."""


class BallotEnvelope(HierarchyContract):
    schema_version: SchemaVersion = 1
    request_id: Identifier
    election_id: Identifier
    revision: Revision
    context_digest: Revision
    sequence: BallotSequence
    ciphertext_b64: OpaquePayload
    proof_b64: OpaquePayload


class LedgerReceipt(HierarchyContract):
    schema_version: SchemaVersion = 1
    request_id: Identifier
    election_id: Identifier
    revision: Revision
    sequence: BallotSequence
    received_at: UtcInstant
    status: ReceiptStatus
    reason: RejectionReason | None = None

    @field_validator("received_at")
    @classmethod
    def normalized_time(cls, value: str) -> str:
        return canonical_instant(value)

    @model_validator(mode="after")
    def rejection_matches_reason(self):
        if (self.reason is not None) != (self.status == "rejected"):
            raise ValueError("A rejection reason must match a rejected receipt")
        return self


@dataclass(frozen=True, slots=True)
class ReceiptCommitment:
    receipt: LedgerReceipt
    envelope_digest: str
    context_digest: str | None


class CloseManifest(HierarchyContract):
    schema_version: SchemaVersion = 1
    election_id: Identifier
    revision: Revision
    context_digest: Revision
    closed_at: UtcInstant
    vote_count: int = Field(ge=0, le=MAX_VOTERS)
    quorum: int = Field(ge=3, le=MAX_VOTERS)
    accepted_set_digest: Revision

    @field_validator("closed_at")
    @classmethod
    def normalized_time(cls, value: str) -> str:
        return canonical_instant(value)

    @property
    def quorum_met(self) -> bool:
        return self.vote_count >= self.quorum


def manifest_digest(manifest: CloseManifest) -> str:
    return _contract_digest("budget-close-manifest", manifest)


def ballot_digest(envelope: BallotEnvelope) -> str:
    return _contract_digest("budget-ballot-envelope", envelope)


@dataclass(frozen=True, slots=True)
class BallotVerificationContext:
    """Inputs the PET backend must bind in its validity and identity check."""

    definition: BudgetDefinition
    authenticated_sender: str
    envelope: BallotEnvelope


class BallotVerifier(Protocol):
    def __call__(self, context: BallotVerificationContext, /) -> bool:
        """Return True for a verified proof and False for a conclusively invalid one.

        Bind the ciphertext, definition/revision, election key context, request
        ID, sequence and authenticated sender. Verify the complete bounded
        allocation without revealing any choice. Raise on transient failure.
        """
        ...


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _canonical_base64(value: str) -> bool:
    encoded = value.encode("ascii")
    try:
        payload = base64.b64decode(encoded + b"=" * (-len(encoded) % 4), altchars=b"-_", validate=True)
    except binascii.Error:
        return False
    return base64.urlsafe_b64encode(payload).rstrip(b"=") == encoded


def parse_ballot(payload: bytes) -> BallotEnvelope:
    """Reject ambiguous or oversized wire messages before writing a receipt."""
    if type(payload) is not bytes or not 0 < len(payload) <= MAX_ENVELOPE_BYTES:
        raise ValueError("Ballot envelope exceeds its byte limit or is empty")
    try:
        record = BallotEnvelope.model_validate(json.loads(payload.decode("utf-8"),
                                                          object_pairs_hook=unique_json_fields))
        if not _canonical_base64(record.ciphertext_b64) or not _canonical_base64(record.proof_b64):
            raise ValueError("Invalid encoding")
        if len(record.model_dump_json().encode("utf-8")) > MAX_ENVELOPE_BYTES:
            raise ValueError("Canonical envelope is too large")
    except (ValueError, RecursionError):
        raise ValueError("Invalid encrypted ballot envelope") from None
    return record


_SCHEMA = """
CREATE TABLE IF NOT EXISTS elections (
    id TEXT PRIMARY KEY,
    organizer TEXT NOT NULL,
    revision TEXT NOT NULL,
    definition TEXT NOT NULL,
    context_digest TEXT NOT NULL,
    current_vote_count INTEGER NOT NULL DEFAULT 0,
    manifest TEXT
);
CREATE TABLE IF NOT EXISTS invitees (
    election_id TEXT NOT NULL REFERENCES elections(id),
    sender TEXT NOT NULL,
    PRIMARY KEY (election_id, sender)
);
CREATE TABLE IF NOT EXISTS receipts (
    election_id TEXT NOT NULL REFERENCES elections(id),
    sender TEXT NOT NULL,
    request_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    received_at TEXT NOT NULL,
    envelope_digest TEXT NOT NULL,
    envelope_context_digest TEXT,
    status TEXT NOT NULL,
    reason TEXT,
    envelope TEXT,
    verified INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (election_id, sender, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_current_vote
    ON receipts(election_id, sender) WHERE status = 'accepted';
CREATE UNIQUE INDEX IF NOT EXISTS one_verified_envelope
    ON receipts(election_id, envelope_digest) WHERE verified = 1;
CREATE INDEX IF NOT EXISTS receipt_status
    ON receipts(election_id, status, envelope_digest);
CREATE INDEX IF NOT EXISTS sender_queue
    ON receipts(election_id, sender) WHERE status = 'received';
CREATE INDEX IF NOT EXISTS pending_schedule
    ON receipts(election_id, status);
"""

# Publication is an at-least-once local outbox, not an acknowledgement by
# SyftBox or the recipient. Triggered updates make state and work atomic even
# for a cooperating older process that writes the receipts table directly.
_PUBLICATION_INSERT_TRIGGER = """CREATE TRIGGER receipt_publication_insert AFTER INSERT ON receipts BEGIN
    INSERT INTO receipt_publications(election_id,sender,request_id,generation,delivered_generation)
    VALUES(NEW.election_id,NEW.sender,NEW.request_id,1,0);
END"""
_PUBLICATION_UPDATE_TRIGGER = """CREATE TRIGGER receipt_publication_update AFTER UPDATE OF status,reason ON receipts
WHEN OLD.status IS NOT NEW.status OR OLD.reason IS NOT NEW.reason BEGIN
    UPDATE receipt_publications SET generation=generation+1
    WHERE election_id=NEW.election_id AND sender=NEW.sender AND request_id=NEW.request_id;
    SELECT CASE WHEN changes() != 1 THEN RAISE(ABORT,'Receipt publication outbox missing') END;
END"""
_PUBLICATION_PENDING_INDEX = "CREATE INDEX receipt_publication_pending ON receipt_publications(election_id) WHERE generation>delivered_generation"
_PUBLICATION_META_TABLE = "CREATE TABLE receipt_publication_meta (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL CHECK(version=1))"
_PUBLICATION_TABLE = """CREATE TABLE receipt_publications (
                election_id TEXT NOT NULL, sender TEXT NOT NULL, request_id TEXT NOT NULL,
                generation INTEGER NOT NULL CHECK(typeof(generation)='integer' AND generation>0),
                delivered_generation INTEGER NOT NULL CHECK(typeof(delivered_generation)='integer' AND delivered_generation>=0 AND delivered_generation<=generation),
                PRIMARY KEY(election_id,sender,request_id),
                FOREIGN KEY(election_id,sender,request_id) REFERENCES receipts(election_id,sender,request_id)
            )"""


class HierarchyLedger:
    def __init__(self, private_directory: Path, *, verifier: BallotVerifier,
                 clock: Callable[[], datetime] = _utcnow, pending_per_sender: int = 16,
                 transition_guard: Callable[[], None] | None = None, publication_outbox: bool = False):
        if not callable(verifier):
            raise ValueError("An encrypted ballot verifier is required")
        if type(publication_outbox) is not bool:
            raise ValueError("Invalid receipt publication mode")
        if type(pending_per_sender) is not int or pending_per_sender < 1:
            raise ValueError("Pending ballot limit must be a positive integer")
        directory = Path(private_directory)
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        metadata = directory.lstat()
        if not stat.S_ISDIR(metadata.st_mode) or metadata.st_uid != os.getuid() or metadata.st_mode & 0o077:
            raise ValueError("Ledger requires an owner-only directory")
        self._path = directory / "hierarchy-ledger.sqlite3"
        flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CREAT
        fd = os.open(self._path, flags, mode=0o600)
        try:
            metadata = os.fstat(fd)
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid() or metadata.st_mode & 0o077:
                raise ValueError("Ledger requires an owner-only database file")
        finally:
            os.close(fd)
        self._verifier = verifier
        self._transition_guard = transition_guard
        self._clock = clock
        self._pending_per_sender = pending_per_sender
        self._publication_outbox = publication_outbox
        self._writer = Lock()
        with self._connect() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript(_SCHEMA)
        with self._write(check_publications=False) as db:
            if "envelope_context_digest" not in {column["name"] for column in db.execute("PRAGMA table_info(receipts)")}:
                db.execute("ALTER TABLE receipts ADD COLUMN envelope_context_digest TEXT")
            if self._publication_outbox:
                self._provision_publications(db)

    @contextmanager
    def _connect(self):
        with closing(sqlite3.connect(self._path, timeout=15)) as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("PRAGMA synchronous=FULL")
            yield db

    @contextmanager
    def _write(self, *, check_publications=True):
        # Hand off a single SQLite write slot among workers in this service.
        # BEGIN IMMEDIATE still protects the ledger across separate processes.
        try:
            with self._writer, self._connect() as db, db:
                db.execute("BEGIN IMMEDIATE")
                if check_publications and self._publication_outbox:
                    self._check_publications(db)
                yield db
        except sqlite3.OperationalError as error:
            if (getattr(error, "sqlite_errorcode", 0) & 0xFF) == sqlite3.SQLITE_BUSY:
                raise LedgerBusy("Ledger transaction can be retried") from None
            raise

    @staticmethod
    def _provision_publications(db):
        names = {row["name"]: row["type"] for row in db.execute(
            "SELECT name,type FROM sqlite_master WHERE name IN (?,?,?,?,?)",
            ("receipt_publication_meta", "receipt_publications", "receipt_publication_insert", "receipt_publication_update", "receipt_publication_pending"),
        )}
        if not names:
            db.execute(_PUBLICATION_META_TABLE)
            db.execute("INSERT INTO receipt_publication_meta VALUES(1,1)")
            db.execute(_PUBLICATION_TABLE)
            db.execute(_PUBLICATION_INSERT_TRIGGER)
            db.execute(_PUBLICATION_UPDATE_TRIGGER)
            db.execute(_PUBLICATION_PENDING_INDEX)
            # Existing local receipts all need at least one reconciliation.
            db.execute("""INSERT INTO receipt_publications
                SELECT election_id,sender,request_id,1,0 FROM receipts""")
        HierarchyLedger._check_publications(db)

    @staticmethod
    def _check_publications(db):
        objects = {row["name"]: (row["type"], row["sql"]) for row in db.execute(
            "SELECT name,type,sql FROM sqlite_master WHERE name IN (?,?,?,?,?)",
            ("receipt_publication_meta", "receipt_publications", "receipt_publication_insert", "receipt_publication_update", "receipt_publication_pending"),
        )}
        if (set(objects) != {"receipt_publication_meta", "receipt_publications", "receipt_publication_insert", "receipt_publication_update", "receipt_publication_pending"}
                or objects["receipt_publication_meta"] != ("table", _PUBLICATION_META_TABLE)
                or objects["receipt_publications"] != ("table", _PUBLICATION_TABLE)
                or objects["receipt_publication_insert"] != ("trigger", _PUBLICATION_INSERT_TRIGGER)
                or objects["receipt_publication_update"] != ("trigger", _PUBLICATION_UPDATE_TRIGGER)
                or objects["receipt_publication_pending"] != ("index", _PUBLICATION_PENDING_INDEX)
                or [tuple(row) for row in db.execute("SELECT id,version FROM receipt_publication_meta")] != [(1, 1)]):
            raise LedgerConflict("Receipt publication outbox is unavailable")

    def _observed_time(self) -> tuple[datetime, str]:
        now = self._clock()
        if now.tzinfo is None or now.utcoffset() is None:
            raise ValueError("Ledger clock must return a timezone-aware time")
        timestamp = now.astimezone(timezone.utc)
        return timestamp, timestamp.isoformat(timespec="microseconds").replace("+00:00", "Z")

    def register(self, definition: BudgetDefinition, *, authenticated_organizer: str,
                 context_digest: str, invitees: Iterable[str] = ()) -> None:
        """Register one immutable election revision and its private eligibility list."""
        if authenticated_organizer != definition.organizer:
            raise LedgerAccessError("Election unavailable")
        if not isinstance(context_digest, str) or len(context_digest) != 64 or any(
            char not in "0123456789abcdef" for char in context_digest
        ):
            raise ValueError("Invalid election cryptography context digest")
        roster = set()
        for sender in invitees:
            if not valid_email(sender) or sender in roster or len(roster) >= MAX_VOTERS:
                raise ValueError("Invalid invitation roster")
            roster.add(sender)
        if bool(roster) != (definition.eligibility.mode == "invite"):
            raise ValueError("Invitation roster must match election eligibility")
        revision = definition_revision(definition)
        with self._write() as db:
            existing = db.execute("SELECT revision, context_digest FROM elections WHERE id=?",
                                  (definition.id,)).fetchone()
            if existing is not None:
                known = {row[0] for row in db.execute("SELECT sender FROM invitees WHERE election_id=?",
                                                      (definition.id,))}
                if (existing["revision"], existing["context_digest"], known) != (revision, context_digest, roster):
                    raise LedgerConflict("Election registration is immutable")
                return
            db.execute("INSERT INTO elections (id, organizer, revision, definition, context_digest) VALUES (?,?,?,?,?)",
                       (definition.id, definition.organizer, revision, definition.model_dump_json(), context_digest))
            db.executemany("INSERT INTO invitees (election_id, sender) VALUES (?, ?)",
                           ((definition.id, sender) for sender in sorted(roster)))

    @staticmethod
    def _election(db, election_id, organizer=None):
        row = db.execute("SELECT * FROM elections WHERE id=?", (election_id,)).fetchone()
        if row is None or (organizer is not None and row["organizer"] != organizer):
            raise LedgerAccessError("Election unavailable")
        definition = BudgetDefinition.model_validate_json(row["definition"])
        if (definition_revision(definition) != row["revision"] or definition.id != election_id
                or definition.organizer != row["organizer"]):
            raise LedgerConflict("Election definition failed its integrity check")
        return row, definition

    @staticmethod
    def _receipt_row(db, election_id, sender, request_id):
        return db.execute("SELECT * FROM receipts WHERE election_id=? AND sender=? AND request_id=?",
                          (election_id, sender, request_id)).fetchone()

    @staticmethod
    def _receipt(row):
        return LedgerReceipt(request_id=row["request_id"], election_id=row["election_id"],
                             revision=row["revision"], sequence=row["sequence"], received_at=row["received_at"],
                             status=row["status"], reason=row["reason"])

    @staticmethod
    def _check_sender(sender):
        if not valid_email(sender):
            raise LedgerAccessError("Authenticated SyftBox identity required")

    def record_arrival(self, payload: bytes, *, authenticated_sender: str) -> LedgerReceipt:
        """Durably acknowledge eligible arrival using the service's observed time."""
        self._check_sender(authenticated_sender)
        envelope = parse_ballot(payload)
        digest = ballot_digest(envelope)
        key = envelope.election_id, authenticated_sender, envelope.request_id
        with self._write() as db:
            election, definition = self._election(db, envelope.election_id)
            if definition.eligibility.mode == "invite" and not db.execute(
                "SELECT 1 FROM invitees WHERE election_id=? AND sender=?", key[:2],
            ).fetchone():
                raise LedgerAccessError("Election unavailable")
            existing = self._receipt_row(db, *key)
            if existing is not None:
                if digest != existing["envelope_digest"]:
                    raise LedgerConflict("A request ID cannot be reused for a different envelope")
                return self._receipt(existing)

            if self._transition_guard is not None:
                self._transition_guard()
            observed, received_at = self._observed_time()
            reason = None
            if election["manifest"] is not None:
                reason = "closed"
            elif envelope.revision != election["revision"]:
                reason = "stale_revision"
            elif envelope.context_digest != election["context_digest"]:
                reason = "wrong_context"
            elif not definition.allows_received_at(observed):
                reason = "outside_window"
            if reason is None:
                queued = db.execute("SELECT count(*) FROM receipts WHERE election_id=? AND sender=? AND status='received'",
                                    key[:2]).fetchone()[0]
                if queued >= self._pending_per_sender:
                    raise LedgerConflict("Sender's verification queue is full")
            status = "received" if reason is None else "rejected"
            db.execute("""INSERT INTO receipts
                           (election_id, sender, request_id, revision, sequence, received_at, envelope_digest,
                            envelope_context_digest, status, reason, envelope) VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                       (*key, envelope.revision, envelope.sequence, received_at, digest, envelope.context_digest, status, reason,
                        envelope.model_dump_json() if reason is None else None))
            return self._receipt(self._receipt_row(db, *key))

    def receipt(self, election_id: str, request_id: str, *, authenticated_sender: str) -> LedgerReceipt:
        self._check_sender(authenticated_sender)
        with self._connect() as db:
            row = self._receipt_row(db, election_id, authenticated_sender, request_id)
        if row is None:
            raise LedgerAccessError("Receipt unavailable")
        return self._receipt(row)

    def receipt_commitment(self, election_id: str, request_id: str, *, authenticated_organizer: str,
                           sender: str, original_payload: bytes | None = None) -> ReceiptCommitment:
        """Return the effective receipt and immutable ballot binding for organizer delivery."""
        self._check_sender(authenticated_organizer)
        self._check_sender(sender)
        with self._connect() as db:
            self._election(db, election_id, authenticated_organizer)
            row = self._receipt_row(db, election_id, sender, request_id)
        if row is None:
            raise LedgerAccessError("Receipt unavailable")
        return self._commitment_from_row(row, original_payload)

    def _commitment_from_row(self, row, original_payload=None):
        context = row["envelope_context_digest"]
        if context is None:
            # Older rows only stored the hash. Recover the context from an
            # exact matching envelope when the row or transport still has it.
            payload = row["envelope"].encode("utf-8") if row["envelope"] is not None else original_payload
            if payload is not None:
                envelope = parse_ballot(payload)
                if ballot_digest(envelope) == row["envelope_digest"]:
                    context = envelope.context_digest
        return ReceiptCommitment(self._receipt(row), row["envelope_digest"], context)

    def publication_snapshot(self, election_id: str, request_id: str, *, authenticated_organizer: str,
                             sender: str, original_payload: bytes | None = None):
        """Bind a local publication attempt to one exact ledger generation."""
        if not self._publication_outbox:
            raise LedgerConflict("Experimental receipt publication outbox is disabled")
        self._check_sender(authenticated_organizer)
        self._check_sender(sender)
        with self._connect() as db, db:
            db.execute("BEGIN")
            self._check_publications(db)
            self._election(db, election_id, authenticated_organizer)
            row = self._receipt_row(db, election_id, sender, request_id)
            generation = db.execute("""SELECT generation FROM receipt_publications
                WHERE election_id=? AND sender=? AND request_id=?""", (election_id, sender, request_id)).fetchone()
            if row is None or generation is None:
                raise LedgerAccessError("Receipt publication unavailable")
            return self._commitment_from_row(row, original_payload), generation[0]

    def publication_done(self, election_id: str, request_id: str, *, authenticated_organizer: str,
                         sender: str, generation: int) -> bool:
        """Acknowledge only the generation written locally, never relay delivery."""
        if not self._publication_outbox:
            raise LedgerConflict("Experimental receipt publication outbox is disabled")
        self._check_sender(authenticated_organizer)
        self._check_sender(sender)
        if type(generation) is not int or not 1 <= generation <= (1 << 63) - 1:
            raise ValueError("Invalid receipt publication generation")
        with self._write() as db:
            self._election(db, election_id, authenticated_organizer)
            changed = db.execute("""UPDATE receipt_publications SET delivered_generation=?
                WHERE election_id=? AND sender=? AND request_id=? AND generation=?
                AND delivered_generation<=?""", (generation, election_id, sender, request_id, generation, generation))
            return changed.rowcount == 1

    def pending_publication_page(self, election_id: str, *, authenticated_organizer: str,
                                 limit: int = 100, after: int = 0, through: int | None = None):
        """List one finite sweep of local publication work without ballot content."""
        if not self._publication_outbox:
            raise LedgerConflict("Experimental receipt publication outbox is disabled")
        self._check_sender(authenticated_organizer)
        if (type(limit) is not int or not 1 <= limit <= 1_000
                or type(after) is not int or not 0 <= after <= (1 << 63) - 1
                or (through is not None and (type(through) is not int or not after <= through <= (1 << 63) - 1))
                or (through is None and after)):
            raise ValueError("Invalid receipt publication cursor")
        with self._connect() as db, db:
            db.execute("BEGIN")
            self._check_publications(db)
            self._election(db, election_id, authenticated_organizer)
            if through is None:
                through = db.execute("""SELECT coalesce(max(rowid),0) FROM receipt_publications
                    WHERE election_id=? AND generation>delivered_generation""", (election_id,)).fetchone()[0]
            rows = db.execute("""SELECT rowid,sender,request_id FROM receipt_publications INDEXED BY receipt_publication_pending
                WHERE election_id=? AND generation>delivered_generation AND rowid>? AND rowid<=?
                ORDER BY rowid LIMIT ?""", (election_id, after, through, limit))
            return through, tuple((row[0], row[1], row[2]) for row in rows)

    def pending_verification(self, election_id: str, *, authenticated_organizer: str,
                             limit: int = 100) -> tuple[tuple[str, str], ...]:
        """Recover pending work as private (sender, request ID) pairs."""
        self._check_sender(authenticated_organizer)
        if type(limit) is not int or not 1 <= limit <= 1_000:
            raise ValueError("Pending verification limit must be between 1 and 1,000")
        with self._connect() as db:
            self._election(db, election_id, authenticated_organizer)
            return tuple((row[0], row[1]) for row in db.execute(
                """SELECT sender, request_id FROM receipts WHERE election_id=? AND status='received'
                   ORDER BY received_at, sender, request_id LIMIT ?""", (election_id, limit),
            ))

    def pending_verification_page(self, election_id: str, *, authenticated_organizer: str,
                                  limit: int = 100, after: int = 0, through: int | None = None
                                  ) -> tuple[int, tuple[tuple[int, str, str], ...]]:
        """Page one finite sweep of pending work in database insertion order.

        The returned upper bound fixes the end of the sweep: arrivals after it
        are considered by the next sweep. Rowids are scheduling state only,
        never evidence of verification. Normal operation never deletes or
        VACUUMs receipt rows; an external writer or rollback is not protected.
        """
        self._check_sender(authenticated_organizer)
        if type(limit) is not int or not 1 <= limit <= 1_000:
            raise ValueError("Pending verification limit must be between 1 and 1,000")
        if (type(after) is not int or not 0 <= after <= (1 << 63) - 1
                or (through is not None and (type(through) is not int or not after <= through <= (1 << 63) - 1))):
            raise ValueError("Invalid pending verification cursor")
        if through is None and after:
            raise ValueError("A pending verification cursor requires its sweep boundary")
        with self._connect() as db, db:
            db.execute("BEGIN")
            self._election(db, election_id, authenticated_organizer)
            if through is None:
                through = db.execute(
                    "SELECT coalesce(max(rowid), 0) FROM receipts WHERE election_id=? AND status='received'",
                    (election_id,),
                ).fetchone()[0]
            rows = db.execute(
                """SELECT rowid, sender, request_id FROM receipts INDEXED BY pending_schedule
                   WHERE election_id=? AND status='received' AND rowid>? AND rowid<=?
                   ORDER BY rowid LIMIT ?""", (election_id, after, through, limit),
            )
            return through, tuple((row[0], row[1], row[2]) for row in rows)

    def verify_arrival(self, election_id: str, request_id: str, *, authenticated_sender: str) -> LedgerReceipt:
        """Run the supplied PET verifier outside the database write transaction."""
        self._check_sender(authenticated_sender)
        key = election_id, authenticated_sender, request_id
        with self._connect() as db:
            row = self._receipt_row(db, *key)
            if row is None:
                raise LedgerAccessError("Receipt unavailable")
            if row["status"] != "received":
                return self._receipt(row)
            _, definition = self._election(db, election_id)
        envelope = parse_ballot(row["envelope"].encode("utf-8"))
        if ballot_digest(envelope) != row["envelope_digest"]:
            raise LedgerConflict("Stored ballot failed its integrity check")
        try:
            verified = self._verifier(BallotVerificationContext(definition, authenticated_sender, envelope))
        except Exception:
            raise VerificationUnavailable("Encrypted ballot verification temporarily unavailable") from None
        if type(verified) is not bool:
            raise VerificationUnavailable("Encrypted ballot verifier returned an invalid decision")
        with self._write() as db:
            row = self._receipt_row(db, *key)
            if row["status"] != "received":
                return self._receipt(row)
            if row["envelope_digest"] != ballot_digest(envelope):
                raise LedgerConflict("Stored ballot changed during verification")
            if not verified:
                self._reject(db, key, "invalid_proof")
            else:
                if self._transition_guard is not None:
                    self._transition_guard()
                self._accept_current(db, row, key)
            return self._receipt(self._receipt_row(db, *key))

    @staticmethod
    def _reject(db, key, reason):
        db.execute("""UPDATE receipts SET status='rejected', reason=?, envelope=NULL
                       WHERE election_id=? AND sender=? AND request_id=?""", (reason, *key))

    def _accept_current(self, db, candidate, key):
        election_id, sender, _ = key
        election = db.execute("SELECT current_vote_count, manifest FROM elections WHERE id=?", (election_id,)).fetchone()
        if election["manifest"] is not None:
            raise LedgerConflict("A closed election cannot accept new ballots")
        if db.execute("SELECT 1 FROM receipts WHERE election_id=? AND envelope_digest=? AND verified=1",
                      (election_id, candidate["envelope_digest"])).fetchone():
            self._reject(db, key, "duplicate_envelope")
            return
        current = db.execute("SELECT sequence FROM receipts WHERE election_id=? AND sender=? AND status='accepted'",
                             (election_id, sender)).fetchone()
        if current is None:
            if election["current_vote_count"] >= MAX_VOTERS:
                self._reject(db, key, "capacity")
                return
            db.execute("UPDATE elections SET current_vote_count=current_vote_count+1 WHERE id=?", (election_id,))
        elif current["sequence"] >= candidate["sequence"]:
            reason = "sequence_conflict" if current["sequence"] == candidate["sequence"] else "stale_sequence"
            self._reject(db, key, reason)
            return
        else:
            db.execute("""UPDATE receipts SET status='superseded', envelope=NULL
                           WHERE election_id=? AND sender=? AND status='accepted'""", (election_id, sender))
        db.execute("""UPDATE receipts SET status='accepted', verified=1
                       WHERE election_id=? AND sender=? AND request_id=?""", key)

    def close(self, election_id: str, *, authenticated_organizer: str,
              local_requests: Callable[[], Iterable[tuple[str, str, str, str]]] | None = None) -> CloseManifest:
        """Freeze after checking pending receipts and any observed local requests.

        The optional inventory is checked in the same write transaction as the
        manifest. It is not an atomic snapshot of the independent synchronizer.
        """
        self._check_sender(authenticated_organizer)
        with self._write() as db:
            election, definition = self._election(db, election_id, authenticated_organizer)
            if election["manifest"] is not None:
                return CloseManifest.model_validate_json(election["manifest"])
            if self._transition_guard is not None:
                self._transition_guard()
            now, closed_at = self._observed_time()
            if now < instant(definition.closes_at):
                raise LedgerConflict("Election cannot close before its deadline")
            if db.execute("SELECT 1 FROM receipts WHERE election_id=? AND status='received' LIMIT 1",
                          (election_id,)).fetchone():
                raise LedgerConflict("Previously received ballots still require verification")
            if local_requests is not None:
                for sender, request_id, observed_election, digest in local_requests():
                    self._check_sender(sender)
                    row = self._receipt_row(db, election_id, sender, request_id)
                    if observed_election != election_id and row is None:
                        continue
                    if row is None or observed_election != election_id or row["envelope_digest"] != digest:
                        raise LedgerConflict("Locally observed ballot requests require reconciliation before closing")
            count, digest = self._accepted_set(db, election_id, "accepted")
            if count != election["current_vote_count"]:
                raise LedgerConflict("Accepted ballot count failed its integrity check")
            manifest = CloseManifest(election_id=election_id, revision=election["revision"],
                                     context_digest=election["context_digest"], closed_at=closed_at,
                                     vote_count=count, quorum=definition.quorum, accepted_set_digest=digest)
            db.execute("UPDATE elections SET manifest=? WHERE id=?", (manifest.model_dump_json(), election_id))
            db.execute("UPDATE receipts SET status='included' WHERE election_id=? AND status='accepted'", (election_id,))
            return manifest

    @staticmethod
    def _accepted_set(db, election_id, status):
        # The fixed-width hashes of canonical envelopes are sorted by digest.
        digest = hashlib.sha256(b"syftbox-voting:budget-accepted-set:v1\n")
        count = 0
        for row in db.execute("""SELECT envelope_digest FROM receipts
                                WHERE election_id=? AND status=? ORDER BY envelope_digest""", (election_id, status)):
            digest.update(bytes.fromhex(row[0]))
            count += 1
        return count, digest.hexdigest()

    def read_manifest(self, election_id: str, *, authenticated_organizer: str) -> CloseManifest | None:
        """Read an existing freeze without triggering a close."""
        self._check_sender(authenticated_organizer)
        with self._connect() as db:
            election, _ = self._election(db, election_id, authenticated_organizer)
            return CloseManifest.model_validate_json(election["manifest"]) if election["manifest"] else None

    def frozen_envelopes(self, election_id: str, digest: str, *, authenticated_organizer: str) -> Iterator[BallotEnvelope]:
        """Stream opaque inputs for independent aggregate verification when quorum permits.

        The PET layer still needs independently checked closing evidence and a
        proof of correct aggregation before any custodian can release a share.
        """
        self._check_sender(authenticated_organizer)
        with self._connect() as db, db:
            db.execute("BEGIN")
            election, _ = self._election(db, election_id, authenticated_organizer)
            if election["manifest"] is None:
                raise LedgerConflict("Election has no frozen ballot set")
            manifest = CloseManifest.model_validate_json(election["manifest"])
            if manifest_digest(manifest) != digest or not manifest.quorum_met:
                raise LedgerConflict("Frozen ballots unavailable for this manifest")
            if self._accepted_set(db, election_id, "included") != (manifest.vote_count, manifest.accepted_set_digest):
                raise LedgerConflict("Frozen ballot set failed its integrity check")
            rows = db.execute("""SELECT envelope, envelope_digest FROM receipts
                                 WHERE election_id=? AND status='included' ORDER BY envelope_digest""", (election_id,))
            for row in rows:
                envelope = parse_ballot(row["envelope"].encode("utf-8"))
                if ballot_digest(envelope) != row["envelope_digest"]:
                    raise LedgerConflict("Frozen ballot failed its integrity check")
                yield envelope
