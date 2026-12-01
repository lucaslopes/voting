"""Local experiment for comparing organizer claims with a retained envelope.

There is no transport, ACL verification, signature, endpoint, or authentication
here. ``claimed_origin`` is merely a simulated input, not proof of origin.
Even an ``included`` receipt is only the organizer's claim, not an inclusion
proof. Use synthetic ballots only: the journal contains sensitive metadata and
has no rollback protection. It never stores ciphertext, proofs, or salts.
SQLite serializes cooperating instances, but this prototype assumes an honest
local operator: it does not detect replacement of the database, identity row,
schema, or triggers, and does not resist local manipulation or rollback.
"""

import os
import sqlite3
import stat
from contextlib import closing, contextmanager
from pathlib import Path

from .hierarchy_checkpoint import ReceiptEvidence, WitnessConflict, _next_receipt, receipt_evidence
from .hierarchy_ledger import BallotEnvelope, parse_ballot
from .mailbox import valid_email


class LabReceiptObserver:
    """Pin one synthetic envelope and monotonically retain its receipt claims."""

    def __init__(self, directory: Path, envelope: BallotEnvelope, *, voter: str, organizer: str,
                 provision: bool = False):
        if not valid_email(voter) or not valid_email(organizer):
            raise ValueError("The experiment requires canonical identities")
        self._envelope = parse_ballot(envelope.model_dump_json().encode("utf-8"))
        self._voter, self._organizer = voter, organizer
        directory = Path(directory).absolute()
        if provision:
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("The experiment requires an owner-only directory")
        self._path = directory / "receipt-observer-lab.sqlite3"
        flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
        if provision:
            flags |= os.O_CREAT | os.O_EXCL
        fd = os.open(self._path, flags, 0o600)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_mode & 0o077:
                raise ValueError("The experiment requires an owner-only database")
        finally:
            os.close(fd)
        # Pin metadata and digest only; never serialize the envelope.
        from .hierarchy_ledger import ballot_digest
        identity = (organizer, voter, self._envelope.election_id, self._envelope.revision,
                    self._envelope.context_digest, self._envelope.request_id,
                    self._envelope.sequence, ballot_digest(self._envelope))
        with self._connect(write=provision) as db:
            if provision:
                db.execute("""CREATE TABLE state (organizer TEXT, voter TEXT, election TEXT, revision TEXT,
                           context TEXT, request TEXT, sequence INTEGER, digest TEXT,
                           evidence TEXT, conflicted INTEGER NOT NULL DEFAULT 0)""")
                db.execute("INSERT INTO state (organizer,voter,election,revision,context,request,sequence,digest) "
                           "VALUES (?,?,?,?,?,?,?,?)", identity)
            rows = db.execute("SELECT organizer,voter,election,revision,context,request,sequence,digest FROM state").fetchall()
            if rows != [identity]:
                raise ValueError("The experiment belongs to a different envelope or identity")

    @contextmanager
    def _connect(self, *, write=False):
        with closing(sqlite3.connect(self._path.as_uri() + "?mode=rw", uri=True, timeout=15)) as db, db:
            db.execute("PRAGMA synchronous=FULL")
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db

    def observe(self, evidence: ReceiptEvidence, *, claimed_origin: str) -> None:
        """Compare a simulated claim. The caller must not treat origin as verified."""
        if claimed_origin != self._organizer:
            raise PermissionError("The claim names a different organizer")
        evidence = ReceiptEvidence.model_validate_json(evidence.model_dump_json())
        if evidence.receipt.request_id != self._envelope.request_id:
            raise ValueError("The claim names a different request")
        conflict = False
        with self._connect(write=True) as db:
            previous, conflicted = db.execute("SELECT evidence,conflicted FROM state").fetchone()
            if conflicted:
                conflict = True
            else:
                try:
                    expected = receipt_evidence(self._envelope, self._voter, evidence.receipt)
                    if evidence != expected:
                        raise WitnessConflict("The claim does not match the retained envelope")
                    selected = evidence if previous is None else _next_receipt(
                        ReceiptEvidence.model_validate_json(previous), evidence)
                except (ValueError, WitnessConflict):
                    db.execute("UPDATE state SET conflicted=1")
                    conflict = True
                else:
                    db.execute("UPDATE state SET evidence=?", (selected.model_dump_json(),))
        if conflict:
            raise WitnessConflict("The receipt claims conflict; inspection is required")

    def current(self) -> ReceiptEvidence | None:
        """Return the latest claim, or fail closed after any recorded conflict."""
        with self._connect() as db:
            evidence, conflicted = db.execute("SELECT evidence,conflicted FROM state").fetchone()
            if conflicted:
                raise WitnessConflict("The receipt claims conflict; inspection is required")
            return None if evidence is None else ReceiptEvidence.model_validate_json(evidence)
