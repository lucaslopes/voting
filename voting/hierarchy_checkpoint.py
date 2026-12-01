"""Durable closing views from a custodian's authenticated laboratory replica.

Intake accepts only voter-owned envelopes and organizer-owned evidence. The
adapter must get both identities from the authenticated SyftBox paths, never
from an HTTP body. Evidence binds the receipt to the envelope hash and its proof
context. Finalization derives the current set from the locally recorded history
and compares its exact count and hash with the organizer's pinned manifest.

A seal establishes completeness relative to that history and manifest. A relay
or organizer can omit an event from both. Receipt times are the organizer's
attestation, derived from its receipt clock. Real operation needs an independently
verifiable complete cut, consistent clock policy and protection against rollback.
A laboratory operator pins and seals after checking the replica has caught up.
Pending, mismatched or conflicting evidence makes the observer unavailable.
"""

import hashlib
import os
import sqlite3
import stat
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from pydantic import field_validator, model_validator

from .hierarchy import (
    MAX_VOTERS, BudgetDefinition, HierarchyContract, SchemaVersion,
    _contract_digest, definition_revision, instant,
)
from .hierarchy_binding import ballot_binding, request_binding
from .hierarchy_finalization import ClosingView, ObservedBallot
from .hierarchy_ledger import (
    BallotEnvelope, CloseManifest, LedgerReceipt, ballot_digest, manifest_digest, parse_ballot,
)
from .mailbox import valid_email
from .models import Revision


_COUNTABLE = {"accepted", "superseded", "included"}
_SCHEMA = (
    """CREATE TABLE state (
           election TEXT, revision TEXT, organizer TEXT, context_digest TEXT,
           manifest TEXT, seal TEXT, conflicted INTEGER NOT NULL DEFAULT 0
       )""",
    """CREATE TABLE ballots (
           sender TEXT, request TEXT, sequence INTEGER NOT NULL, digest TEXT NOT NULL, envelope TEXT NOT NULL,
           PRIMARY KEY(sender, request)
       )""",
    """CREATE TABLE receipts (
           sender TEXT, request TEXT, evidence TEXT NOT NULL,
           PRIMARY KEY(sender, request)
       )""",
)


class WitnessIncomplete(ValueError):
    """This replica cannot establish the required closing view yet."""


class WitnessConflict(ValueError):
    """An authenticated observation conflicts with previously recorded evidence."""


class ReceiptEvidence(HierarchyContract):
    """An organizer-attested receipt for this exact voter and envelope."""

    schema_version: SchemaVersion = 1
    voter: str
    context_digest: Revision
    envelope_digest: Revision
    binding: Revision
    receipt: LedgerReceipt

    @field_validator("voter")
    @classmethod
    def canonical_voter(cls, value):
        if not valid_email(value):
            raise ValueError("Receipt evidence requires a canonical voter identity")
        return value

    @model_validator(mode="after")
    def binding_matches_receipt(self):
        row = self.receipt
        if self.binding != request_binding(
            self.context_digest, row.election_id, row.revision, row.request_id, self.voter, row.sequence,
        ):
            raise ValueError("Receipt evidence is bound to a different request")
        return self


def receipt_evidence(envelope: BallotEnvelope, voter: str, receipt: LedgerReceipt) -> ReceiptEvidence:
    """Construct evidence from the organizer's verified ledger row and envelope."""
    if (receipt.election_id, receipt.request_id, receipt.revision, receipt.sequence) != (
        envelope.election_id, envelope.request_id, envelope.revision, envelope.sequence,
    ):
        raise ValueError("Receipt metadata does not match the envelope")
    return ReceiptEvidence(voter=voter, context_digest=envelope.context_digest,
                           envelope_digest=ballot_digest(envelope), binding=ballot_binding(envelope, voter),
                           receipt=receipt)


@dataclass(frozen=True, slots=True)
class _Selection:
    manifest: CloseManifest
    checkpoint: str
    requests: tuple[tuple[str, str], ...]


def _next_receipt(previous: ReceiptEvidence, incoming: ReceiptEvidence) -> ReceiptEvidence:
    old, new = previous.receipt, incoming.receipt
    if (old.received_at != new.received_at or previous.envelope_digest != incoming.envelope_digest
        or previous.binding != incoming.binding):
        raise WitnessConflict("Authenticated receipts disagree about the same request")
    if old.status == new.status:
        if old.reason != new.reason:
            raise WitnessConflict("Authenticated receipts disagree about the request outcome")
        return previous
    # Sync can temporarily deliver an earlier version after the terminal one.
    if new.status == "received" or (old.status in {"included", "superseded"} and new.status == "accepted"):
        return previous
    if old.status == "received" or (old.status == "accepted" and new.status in {"included", "superseded"}):
        return incoming
    raise WitnessConflict("Authenticated receipts make incompatible claims about the same request")


class WitnessIntake:
    """A per-election observer with an explicit, durable manifest and seal."""

    def __init__(self, directory: Path, definition: BudgetDefinition, context_digest: str, *, provision: bool = False,
                 clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc)):
        if (type(context_digest) is not str or len(context_digest) != 64
            or any(character not in "0123456789abcdef" for character in context_digest)):
            raise ValueError("Invalid witness context digest")
        self._definition = definition
        self._revision = definition_revision(definition)
        self._context_digest = context_digest
        self._clock = clock
        directory = Path(directory).absolute()
        if provision:
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Witness requires an owner-only directory")
        self._path = directory / "hierarchy-witness.sqlite3"
        flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
        if provision:
            flags |= os.O_CREAT | os.O_EXCL
        fd = os.open(self._path, flags, 0o600)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_mode & 0o077:
                raise ValueError("Witness requires an owner-only database file")
        finally:
            os.close(fd)
        identity = (definition.id, self._revision, definition.organizer, context_digest)
        with self._connect(write=provision) as db:
            if provision:
                for statement in _SCHEMA:
                    db.execute(statement)
                db.execute("INSERT INTO state (election, revision, organizer, context_digest) VALUES (?, ?, ?, ?)", identity)
            if [tuple(row) for row in db.execute("SELECT election, revision, organizer, context_digest FROM state")] != [identity]:
                raise ValueError("Witness database belongs to a different election context")

    @contextmanager
    def _connect(self, *, write=False):
        with closing(sqlite3.connect(self._path.as_uri() + "?mode=rw", uri=True, timeout=15)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA synchronous=FULL")
            db.execute("PRAGMA fullfsync=ON")
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db

    def _identity_matches(self, election, revision, context_digest):
        return (election, revision, context_digest) == (self._definition.id, self._revision, self._context_digest)

    def _check_organizer(self, authenticated_organizer: str):
        if authenticated_organizer != self._definition.organizer:
            raise PermissionError("Witness evidence must originate from the authenticated organizer")

    def observe_ballot(self, payload: bytes, *, authenticated_sender: str) -> None:
        if not valid_email(authenticated_sender):
            raise PermissionError("Witness ballot requires an authenticated voter origin")
        envelope = parse_ballot(payload)
        if not self._identity_matches(envelope.election_id, envelope.revision, envelope.context_digest):
            raise ValueError("Ballot evidence does not match the pinned election context")
        key = authenticated_sender, envelope.request_id
        digest = ballot_digest(envelope)
        conflict = False
        with self._connect(write=True) as db:
            previous = db.execute("SELECT digest FROM ballots WHERE sender=? AND request=?", key).fetchone()
            if previous is None:
                db.execute("INSERT INTO ballots VALUES (?, ?, ?, ?, ?)",
                           (*key, envelope.sequence, digest, envelope.model_dump_json()))
            elif previous["digest"] != digest:
                conflict = True
                db.execute("UPDATE state SET conflicted=1")
        if conflict:
            raise WitnessConflict("Authenticated voter changed an observed ballot request")

    def observe_receipt(self, evidence: ReceiptEvidence, *, authenticated_organizer: str) -> None:
        self._check_organizer(authenticated_organizer)
        row = evidence.receipt
        if not self._identity_matches(row.election_id, row.revision, evidence.context_digest):
            raise ValueError("Receipt evidence does not match the pinned election context")
        key = evidence.voter, row.request_id
        conflict = None
        with self._connect(write=True) as db:
            previous = db.execute("SELECT evidence FROM receipts WHERE sender=? AND request=?", key).fetchone()
            if previous is None:
                db.execute("INSERT INTO receipts VALUES (?, ?, ?)", (*key, evidence.model_dump_json()))
            else:
                previous_evidence = ReceiptEvidence.model_validate_json(previous["evidence"])
                try:
                    update = _next_receipt(previous_evidence, evidence)
                except WitnessConflict as error:
                    conflict = error
                    db.execute("UPDATE state SET conflicted=1")
                else:
                    if update != previous_evidence:
                        db.execute("UPDATE receipts SET evidence=? WHERE sender=? AND request=?", (update.model_dump_json(), *key))
        if conflict is not None:
            raise conflict

    def pin_manifest(self, manifest: CloseManifest, *, authenticated_organizer: str) -> None:
        self._check_organizer(authenticated_organizer)
        if (not self._identity_matches(manifest.election_id, manifest.revision, manifest.context_digest)
            or manifest.quorum != self._definition.quorum):
            raise ValueError("Close manifest does not match the pinned election context")
        now = self._clock()
        if now.tzinfo is None or now.utcoffset() is None:
            raise ValueError("Witness clock must be timezone-aware")
        if not instant(self._definition.closes_at) <= instant(manifest.closed_at) <= now:
            raise ValueError("Close manifest is outside the witness finalization window")
        conflict = False
        with self._connect(write=True) as db:
            previous = db.execute("SELECT manifest FROM state").fetchone()[0]
            if previous is None:
                db.execute("UPDATE state SET manifest=?", (manifest.model_dump_json(),))
            elif CloseManifest.model_validate_json(previous) != manifest:
                conflict = True
                db.execute("UPDATE state SET conflicted=1")
        if conflict:
            raise WitnessConflict("Organizer presented a different close manifest")

    def _selection(self, db) -> _Selection:
        state = db.execute("SELECT manifest, conflicted FROM state").fetchone()
        if state["conflicted"]:
            raise WitnessConflict("The witness has recorded conflicting authenticated evidence")
        if state["manifest"] is None:
            raise WitnessIncomplete("An authenticated close manifest has not been pinned")
        manifest = CloseManifest.model_validate_json(state["manifest"])
        if not manifest.quorum_met:
            raise WitnessIncomplete("No aggregate is authorized below the election quorum")
        if db.execute("""SELECT 1 FROM receipts LEFT JOIN ballots USING(sender, request)
                         WHERE ballots.request IS NULL LIMIT 1""").fetchone():
            raise WitnessIncomplete("An authenticated receipt has no observed envelope")

        checkpoint = hashlib.sha256(b"syftbox-voting:budget-witness-checkpoint:v1\n")
        checkpoint.update(bytes.fromhex(manifest_digest(manifest)))
        selected = []
        seen = set()
        winner_sender = None
        winner_sequence = None
        rows = db.execute("""SELECT sender, request, sequence, digest, evidence FROM ballots
                             LEFT JOIN receipts USING(sender, request) ORDER BY sender, sequence DESC, request""")
        for observed in rows:
            sender, request, sequence, digest, evidence_json = observed
            if evidence_json is None:
                raise WitnessIncomplete("An observed envelope has no authenticated receipt")
            evidence = ReceiptEvidence.model_validate_json(evidence_json)
            receipt = evidence.receipt
            if (evidence.voter, receipt.request_id, receipt.sequence, evidence.envelope_digest) != (sender, request, sequence, digest):
                raise WitnessConflict("A receipt does not bind its observed envelope")
            if receipt.status == "received":
                raise WitnessIncomplete("An observed envelope still has a pending receipt")
            if receipt.status not in _COUNTABLE:
                continue
            if not self._definition.allows_received_at(instant(receipt.received_at)):
                raise WitnessConflict("A countable receipt is outside the submission window")
            if sender == winner_sender:
                if sequence == winner_sequence or receipt.status == "included":
                    raise WitnessConflict("Observed receipts disagree about the current submission")
                continue
            if receipt.status == "superseded":
                raise WitnessIncomplete("A superseded acceptance has no newer observed acceptance")
            if digest in seen:
                raise WitnessConflict("The closing view includes an envelope from more than one voter")
            if len(selected) == MAX_VOTERS:
                raise WitnessConflict("The closing view exceeds the election capacity")
            winner_sender, winner_sequence = sender, sequence
            seen.add(digest)
            selected.append((sender, request))
            # Inclusion is the final state of the same acceptance. Different
            # observation orders must not change the approved checkpoint.
            leaf = evidence.model_copy(update={"receipt": receipt.model_copy(update={"status": "accepted"})})
            checkpoint.update(bytes.fromhex(_contract_digest("budget-witness-leaf", leaf)))

        accepted = hashlib.sha256(b"syftbox-voting:budget-accepted-set:v1\n")
        for digest in sorted(seen):
            accepted.update(bytes.fromhex(digest))
        if (len(selected), accepted.hexdigest()) != (manifest.vote_count, manifest.accepted_set_digest):
            raise WitnessIncomplete("Observed current acceptances do not match the frozen manifest")
        return _Selection(manifest, checkpoint.hexdigest(), tuple(selected))

    def seal(self) -> str:
        """Pin the replica commitment after its operator confirms the catch-up cut."""
        with self._connect(write=True) as db:
            selection = self._selection(db)
            previous = db.execute("SELECT seal FROM state").fetchone()[0]
            if previous is not None and previous != selection.checkpoint:
                raise WitnessConflict("The witness selection changed after sealing")
            if previous is None:
                db.execute("UPDATE state SET seal=?", (selection.checkpoint,))
        return selection.checkpoint

    def closing_view(self, definition: BudgetDefinition) -> ClosingView:
        """Read a sealed local view. No caller-supplied set can reach the signer."""
        if definition_revision(definition) != self._revision:
            raise ValueError("Witness is configured for a different election definition")
        with self._connect() as db:
            selection = self._selection(db)
            self._check_seal(db, selection.checkpoint)
        return ClosingView(selection.checkpoint, selection.manifest.closed_at, self._ballots(selection))

    @staticmethod
    def _check_seal(db, checkpoint: str) -> None:
        if db.execute("SELECT seal FROM state").fetchone()[0] != checkpoint:
            raise WitnessIncomplete("The witness has not sealed this exact replica checkpoint")

    def _ballots(self, selection: _Selection) -> Iterator[ObservedBallot]:
        with self._connect() as db:
            before = self._selection(db)
            if before != selection:
                raise WitnessIncomplete("The witness replica changed before the selected ballots were read")
            self._check_seal(db, before.checkpoint)
            for sender, request in before.requests:
                row = db.execute("""SELECT digest, envelope, evidence FROM ballots JOIN receipts USING(sender, request)
                                    WHERE sender=? AND request=?""", (sender, request)).fetchone()
                envelope = parse_ballot(row["envelope"].encode("utf-8"))
                evidence = ReceiptEvidence.model_validate_json(row["evidence"])
                if ballot_digest(envelope) != row["digest"] or ballot_binding(envelope, sender) != evidence.binding:
                    raise WitnessConflict("Stored envelope fails its authenticated receipt commitment")
                yield ObservedBallot(sender=sender, received_at=evidence.receipt.received_at, envelope=envelope)
        # A new authenticated event may have waited for the read transaction.
        # Recheck before the verifier finishes consuming the observation stream.
        with self._connect() as db:
            after = self._selection(db)
            if after != selection:
                raise WitnessIncomplete("The witness replica changed while the selected ballots were read")
