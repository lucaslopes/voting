"""Custodian authorization of a frozen aggregate, separate from decryption.

Four of five approvals intersect any other four in at least three roles. With
at most two corrupt roles, conflicting certificates require an honest signer to
lose its journal or use a different election policy. A separate threshold may
open the authorized aggregate after a certificate exists. If only three roles
can approve a close, finalization waits even if three decryption shares would
otherwise suffice. Quorum intersection gives a safety rule, not consensus or
availability during a partition.

This module has no network, private key distribution or decryption interface.
Each operator must supply its own authenticated, complete closing view and its
own signing key. An organizer's ledger alone cannot establish that view. Pin
one roster, network domain and cryptographic context before intake. Reusing a
role's key with a second journal or restoring earlier state breaks the rule.
"""

import hashlib
import os
import sqlite3
import stat
from collections.abc import Callable, Iterable
from contextlib import closing, contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Annotated

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from pydantic import Field, StringConstraints, field_validator, model_validator

from .hierarchy import (
    MAX_VOTERS, BudgetDefinition, HierarchyContract, SchemaVersion, UtcInstant, _contract_digest,
    canonical_instant, definition_revision, instant,
)
from .hierarchy_ledger import (
    BallotEnvelope, BallotVerificationContext, BallotVerifier, CloseManifest, ballot_digest, parse_ballot,
)
from .mailbox import valid_email
from .models import Identifier, Revision


Role = Annotated[int, Field(ge=1, le=5)]
Signature = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{128}$")]
MAX_OPTION_CIPHERTEXT_BYTES = 65_536


class CloseConflict(ValueError):
    """This custodian has already authorized a different close for the election."""


class Custodian(HierarchyContract):
    role: Role
    signing_key: Revision  # Raw Ed25519 public key, encoded as lowercase hex.


class CustodianPolicy(HierarchyContract):
    schema_version: SchemaVersion = 1
    network_domain: Revision
    election_id: Identifier
    revision: Revision
    context_digest: Revision
    custodians: tuple[Custodian, ...] = Field(strict=False, min_length=5, max_length=5)

    @model_validator(mode="after")
    def distinct_ordered_custodians(self):
        if tuple(member.role for member in self.custodians) != (1, 2, 3, 4, 5):
            raise ValueError("Policy requires each custodian role exactly once in ascending order")
        if len({member.signing_key for member in self.custodians}) != 5:
            raise ValueError("Each custodian must have a distinct signing key")
        return self


class CloseAuthorization(HierarchyContract):
    schema_version: SchemaVersion = 1
    policy_digest: Revision
    checkpoint_digest: Revision
    manifest: CloseManifest
    aggregate_digest: Revision


class Approval(HierarchyContract):
    role: Role
    signature: Signature


class CloseCertificate(HierarchyContract):
    schema_version: SchemaVersion = 1
    authorization: CloseAuthorization
    approvals: tuple[Approval, ...] = Field(strict=False, min_length=4, max_length=5)

    @model_validator(mode="after")
    def ordered_quorum(self):
        roles = tuple(item.role for item in self.approvals)
        if roles != tuple(sorted(set(roles))):
            raise ValueError("Approvals must have distinct roles in ascending order")
        return self


class ObservedBallot(HierarchyContract):
    """One current ballot selected by independently authenticated intake."""

    sender: str
    received_at: UtcInstant
    envelope: BallotEnvelope

    @field_validator("sender")
    @classmethod
    def canonical_sender(cls, value):
        if not valid_email(value):
            raise ValueError("Closing view requires canonical authenticated senders")
        return value

    @field_validator("received_at")
    @classmethod
    def normalized_time(cls, value):
        return canonical_instant(value)


@dataclass(frozen=True, slots=True)
class ClosingView:
    """A trusted source's complete view of one current ballot per elector.

    The source must resolve replacement from its authenticated intake history,
    establish its own final checkpoint, and refuse incomplete data. It does not
    receive the proposed manifest or the requested aggregate from the caller.
    """

    checkpoint_digest: str
    closed_at: str
    ballots: Iterable[ObservedBallot]


@dataclass(frozen=True, slots=True)
class VerifiedClosure:
    authorization: CloseAuthorization
    ciphertexts: tuple[bytes, ...]  # Canonical encoding of one aggregate per definition option.


def _check_policy(policy: CustodianPolicy, definition: BudgetDefinition) -> None:
    if (policy.election_id, policy.revision) != (definition.id, definition_revision(definition)):
        raise ValueError("Custody policy does not match the fixed election definition")


def _authorization_digest(authorization: CloseAuthorization) -> str:
    return _contract_digest("budget-close-authorization", authorization)


def _approval_message(digest: str, role: int) -> bytes:
    return b"syftbox-voting:budget-close-approval:v1\n" + bytes([role]) + bytes.fromhex(digest)


def _aggregate_digest(definition: BudgetDefinition, ciphertexts: tuple[bytes, ...]) -> str:
    if type(ciphertexts) is not tuple or len(ciphertexts) != len(definition.option_ids):
        raise ValueError("Aggregate must include one ciphertext in canonical option order")
    digest = hashlib.sha256(b"syftbox-voting:budget-close-aggregate:v1\n")
    for option, ciphertext in zip(definition.option_ids, ciphertexts, strict=True):
        if type(ciphertext) is not bytes or not 0 < len(ciphertext) <= MAX_OPTION_CIPHERTEXT_BYTES:
            raise ValueError("Invalid canonical aggregate ciphertext encoding")
        digest.update(bytes.fromhex(option))
        digest.update(len(ciphertext).to_bytes(4, "big"))
        digest.update(ciphertext)
    return digest.hexdigest()


class ClosingVerifier:
    """Recheck the independently observed ballots and compute the aggregate locally."""

    def __init__(self, *, load_view: Callable[[BudgetDefinition], ClosingView],
                 is_eligible: Callable[[BudgetDefinition, str], bool], verify_ballot: BallotVerifier,
                 aggregate_verified: Callable[[BudgetDefinition, Iterable[BallotEnvelope]], tuple[bytes, ...]],
                 clock: Callable[[], datetime] = lambda: datetime.now(timezone.utc)):
        self._load_view = load_view
        self._is_eligible = is_eligible
        self._verify_ballot = verify_ballot
        self._aggregate_verified = aggregate_verified
        self._clock = clock

    def reconstruct(self, definition: BudgetDefinition, policy: CustodianPolicy) -> VerifiedClosure:
        _check_policy(policy, definition)
        view = self._load_view(definition)
        close_time = instant(view.closed_at)
        now = self._clock()
        if now.tzinfo is None or now.utcoffset() is None:
            raise ValueError("Custodian clock must be timezone-aware")
        if not instant(definition.closes_at) <= close_time <= now:
            raise ValueError("Independently observed close is outside the finalization window")

        seen_senders: set[str] = set()
        seen_envelopes: set[str] = set()
        checked_all_ballots = False

        def verified_ballots():
            nonlocal checked_all_ballots
            for ballot in view.ballots:
                if len(seen_senders) == MAX_VOTERS:
                    raise ValueError("Closing view exceeds the election capacity")
                envelope = parse_ballot(ballot.envelope.model_dump_json().encode("utf-8"))
                envelope_digest = ballot_digest(envelope)
                if (envelope.election_id, envelope.revision, envelope.context_digest) != (
                    definition.id, policy.revision, policy.context_digest,
                ):
                    raise ValueError("Closing view contains a ballot from a different election context")
                if ballot.sender in seen_senders or envelope_digest in seen_envelopes:
                    raise ValueError("Closing view contains a repeated sender or ballot")
                if not definition.allows_received_at(instant(ballot.received_at)):
                    raise ValueError("Closing view contains a ballot outside the receipt window")
                if self._is_eligible(definition, ballot.sender) is not True:
                    raise ValueError("Closing view contains an ineligible sender")
                if self._verify_ballot(BallotVerificationContext(definition, ballot.sender, envelope)) is not True:
                    raise ValueError("Closing view contains a ballot whose proof is invalid")
                seen_senders.add(ballot.sender)
                seen_envelopes.add(envelope_digest)
                yield envelope
            checked_all_ballots = True

        ciphertexts = self._aggregate_verified(definition, verified_ballots())
        if not checked_all_ballots:
            raise ValueError("Aggregation did not consume the complete closing view")
        accepted = hashlib.sha256(b"syftbox-voting:budget-accepted-set:v1\n")
        for envelope_hash in sorted(seen_envelopes):
            accepted.update(bytes.fromhex(envelope_hash))
        manifest = CloseManifest(election_id=definition.id, revision=policy.revision, context_digest=policy.context_digest,
                                 closed_at=view.closed_at, vote_count=len(seen_senders), quorum=definition.quorum,
                                 accepted_set_digest=accepted.hexdigest())
        if not manifest.quorum_met:
            raise ValueError("The finalization quorum of eligible voters was not met")
        return VerifiedClosure(CloseAuthorization(
            policy_digest=_contract_digest("budget-custodian-policy", policy), checkpoint_digest=view.checkpoint_digest,
            manifest=manifest, aggregate_digest=_aggregate_digest(definition, ciphertexts),
        ), ciphertexts)


def verify_certificate(certificate: CloseCertificate, definition: BudgetDefinition, policy: CustodianPolicy) -> None:
    """Verify a certificate against trusted local policy, without accepting ciphertexts."""
    _check_policy(policy, definition)
    authorization = certificate.authorization
    manifest = authorization.manifest
    if (authorization.policy_digest != _contract_digest("budget-custodian-policy", policy)
        or manifest.election_id != definition.id or manifest.revision != policy.revision
        or manifest.context_digest != policy.context_digest or manifest.quorum != definition.quorum
        or not manifest.quorum_met or instant(manifest.closed_at) < instant(definition.closes_at)):
        raise ValueError("Certificate does not authorize this election under its fixed policy")
    roles = tuple(approval.role for approval in certificate.approvals)
    if not 4 <= len(roles) <= 5 or tuple(sorted(set(roles))) != roles or any(not 1 <= role <= 5 for role in roles):
        raise ValueError("Certificate does not contain four distinct custodian roles")
    digest = _authorization_digest(authorization)
    for approval in certificate.approvals:
        key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(policy.custodians[approval.role - 1].signing_key))
        try:
            key.verify(bytes.fromhex(approval.signature), _approval_message(digest, approval.role))
        except InvalidSignature:
            raise ValueError("Invalid custodian signature") from None


def authorized_aggregate(certificate: CloseCertificate, definition: BudgetDefinition,
                         policy: CustodianPolicy, verifier: ClosingVerifier) -> tuple[bytes, ...]:
    """Return only a local reconstruction matching the authorized manifest."""
    verify_certificate(certificate, definition, policy)
    local = verifier.reconstruct(definition, policy)
    if local.authorization != certificate.authorization:
        raise ValueError("Independent reconstruction does not match the authorized aggregate")
    return local.ciphertexts


class CustodianJournal:
    """Persist approvals before exporting them. Reopen requires the original DB.

    Initialize only at custodian provisioning. Missing journals fail closed. A
    SQLite transaction protects ordinary crashes and restart, but cannot detect
    restoration of a consistent earlier backup. Never restore an earlier journal
    with the same key without external anti-rollback evidence.
    """

    def __init__(self, directory: Path, *, network_domain: str, role: int, key: Ed25519PrivateKey,
                 provision: bool = False):
        self._domain = network_domain
        self._role = role
        self._key = key
        self._public = key.public_key().public_bytes_raw().hex()
        # Validate local identity with the same wire types as the public policy.
        Custodian(role=role, signing_key=self._public)
        if (type(network_domain) is not str or len(network_domain) != 64
            or any(char not in "0123456789abcdef" for char in network_domain)):
            raise ValueError("Invalid custodian network domain")
        directory = Path(directory).absolute()
        if provision:
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Custodian journal requires a private owner-only directory")
        self._path = directory / "hierarchy-custodian.sqlite3"
        flags = os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK
        if provision:
            flags |= os.O_CREAT | os.O_EXCL
        descriptor = os.open(self._path, flags, 0o600)
        try:
            info = os.fstat(descriptor)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_mode & 0o077:
                raise ValueError("Custodian journal requires a private owner-only file")
        finally:
            os.close(descriptor)
        with self._connect() as db, db:
            if provision:
                db.execute("BEGIN IMMEDIATE")
                db.execute("CREATE TABLE identity (domain TEXT, role INTEGER, signing_key TEXT)")
                db.execute("CREATE TABLE approvals (election TEXT PRIMARY KEY, digest TEXT NOT NULL, signature TEXT NOT NULL)")
                db.execute("INSERT INTO identity VALUES (?, ?, ?)", (network_domain, role, self._public))
            self._check_journal_schema(db)
            self._check_identity(db)

    @staticmethod
    def _check_journal_schema(db) -> None:
        """Reject schema changes that could bypass durable approval recording."""
        expected = {
            "identity": [(0, "domain", "TEXT", 0, None, 0), (1, "role", "INTEGER", 0, None, 0),
                         (2, "signing_key", "TEXT", 0, None, 0)],
            "approvals": [(0, "election", "TEXT", 0, None, 1), (1, "digest", "TEXT", 1, None, 0),
                          (2, "signature", "TEXT", 1, None, 0)],
        }
        for name, columns in expected.items():
            if (db.execute("SELECT type FROM sqlite_master WHERE name = ?", (name,)).fetchone() != ("table",)
                    or db.execute(f"PRAGMA table_info({name})").fetchall() != columns):
                raise ValueError("Custodian journal has an incompatible schema")
        if db.execute("SELECT 1 FROM sqlite_master WHERE type = 'trigger' LIMIT 1").fetchone():
            raise ValueError("Custodian journal contains an unexpected trigger")

    def _check_identity(self, db) -> None:
        if db.execute("SELECT domain, role, signing_key FROM identity").fetchall() != [
            (self._domain, self._role, self._public)
        ]:
            raise ValueError("Custodian journal belongs to a different key, role or network")

    @contextmanager
    def _connect(self):
        with closing(sqlite3.connect(self._path.as_uri() + "?mode=rw", uri=True, timeout=15)) as db:
            db.execute("PRAGMA synchronous=FULL")
            db.execute("PRAGMA fullfsync=ON")
            yield db

    def authorize(self, proposed: CloseAuthorization, definition: BudgetDefinition,
                  policy: CustodianPolicy, verifier: ClosingVerifier) -> Approval:
        if (policy.network_domain != self._domain or
            policy.custodians[self._role - 1].signing_key != self._public):
            raise ValueError("Signing key is not enrolled for this role and network")
        local = verifier.reconstruct(definition, policy)
        if proposed != local.authorization:
            raise ValueError("Proposed close differs from the independently reconstructed close")
        digest = _authorization_digest(local.authorization)
        with self._connect() as db, db:
            db.execute("BEGIN IMMEDIATE")
            self._check_journal_schema(db)
            self._check_identity(db)
            existing = db.execute("SELECT digest, signature FROM approvals WHERE election = ?", (definition.id,)).fetchone()
            if existing and existing[0] != digest:
                raise CloseConflict("This custodian has already authorized a different close for this election")
            if existing:
                signature = existing[1]
                try:
                    self._key.public_key().verify(bytes.fromhex(signature), _approval_message(digest, self._role))
                except (InvalidSignature, ValueError):
                    raise ValueError("Stored custodian signature failed verification") from None
            else:
                signature = self._key.sign(_approval_message(digest, self._role)).hex()
                inserted = db.execute("INSERT INTO approvals VALUES (?, ?, ?)", (definition.id, digest, signature))
                if (inserted.rowcount != 1 or db.execute(
                        "SELECT digest, signature FROM approvals WHERE election = ?", (definition.id,)
                ).fetchone() != (digest, signature)):
                    raise ValueError("Custodian approval was not durably recorded")
        return Approval(role=self._role, signature=signature)
