"""Prototype of private inclusion proofs anchored to an existing certified close.

The v1 accepted-set hash commits to every sorted envelope digest. Revealing
its complete preimage would let a verifier test any other known envelope for
membership. This module deliberately offers no such opening. It proposes an
independently certified salted Merkle commitment alongside the unchanged v1
manifest. Tree shape and leaf/node separation follow RFC 9162 section 2.1.

A future deployment must bind a commitment to each voter-generated CSPRNG salt
to the exact authenticated request before closing. Format and uniqueness checks
cannot establish entropy. Custodians need independently authenticated bindings
and the salts encrypted for their enrolled roles. Each custodian recomputes this
root over the exact frozen set and journals the root once per close before
releasing a signature.
No salt directory, signer service, endpoint or public envelope lookup is
installed here.
Use `inclusion_approval_message` only after that local recomputation.

The recipient retains its envelope and salt. The private proof reveals only
the randomized leaf position and sibling hashes, alongside the signed count
already present in the close. A party that learns another envelope *and* its
salt may recognize a sibling leaf. The protocol does not hide participation
from authorized witnesses, the relay's traffic metadata, or a recipient that
shares its envelope, salt and proof with a delegate. It supplies no anonymity,
receipt-freeness or protection from colluding decryption custodians.
"""

from collections.abc import Iterable
from hashlib import sha256
from hmac import compare_digest

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from pydantic import Field, model_validator

from .hierarchy import MAX_VOTERS, BudgetDefinition, HierarchyContract, SchemaVersion, _contract_digest
from .hierarchy_finalization import (
    Approval, CloseAuthorization, CloseCertificate, CloseConflict, ClosingVerifier, CustodianJournal,
    CustodianPolicy, _authorization_digest, _approval_message, authorized_aggregate, verify_certificate,
)
from .hierarchy_ledger import BallotEnvelope, ballot_digest, parse_ballot
from .models import Revision


_LEAF = b"\x00syftbox-voting:budget-inclusion-leaf:v1\n"
_NODE = b"\x01"
_APPROVAL = b"syftbox-voting:budget-inclusion-approval:v1\n"
_FLAT_SET = b"syftbox-voting:budget-accepted-set:v1\n"
_MAX_PATH = (MAX_VOTERS - 1).bit_length()


class InclusionMaterial(HierarchyContract):
    """One privately provisioned binding for custody-side construction only."""

    ballot_digest: Revision
    salt: Revision


class InclusionCommitment(HierarchyContract):
    schema_version: SchemaVersion = 1
    close_authorization_digest: Revision
    leaf_count: int = Field(ge=3, le=MAX_VOTERS)
    root: Revision


class InclusionCertificate(HierarchyContract):
    schema_version: SchemaVersion = 1
    commitment: InclusionCommitment
    approvals: tuple[Approval, ...] = Field(strict=False, min_length=4, max_length=5)

    @model_validator(mode="after")
    def distinct_roles(self):
        _require_roles(self.approvals)
        return self


class PrivateInclusionProof(HierarchyContract):
    """Opening delivered only to the voter. It carries no envelope or salt."""

    schema_version: SchemaVersion = 1
    commitment_digest: Revision
    index: int = Field(ge=0, lt=MAX_VOTERS)
    siblings: tuple[Revision, ...] = Field(strict=False, min_length=1, max_length=_MAX_PATH)


def _require_roles(approvals: tuple[Approval, ...]) -> None:
    roles = tuple(approval.role for approval in approvals)
    if not 4 <= len(roles) <= 5 or tuple(sorted(set(roles))) != roles or any(type(role) is not int or not 1 <= role <= 5 for role in roles):
        raise ValueError("An inclusion certificate requires four distinct ordered custodian roles")


def _salt_bytes(value: str) -> bytes:
    if type(value) is not str or len(value) != 64 or any(c not in "0123456789abcdef" for c in value):
        raise ValueError("Inclusion requires a canonical 256-bit secret salt")
    salt = bytes.fromhex(value)
    if not any(salt):
        raise ValueError("Inclusion requires a fresh secret salt")
    return salt


def _leaf(authorization_digest: str, digest: str, salt: str) -> bytes:
    return sha256(_LEAF + bytes.fromhex(authorization_digest) + bytes.fromhex(digest) + _salt_bytes(salt)).digest()


def _node(left: bytes, right: bytes) -> bytes:
    return sha256(_NODE + left + right).digest()


def inclusion_commitment_digest(commitment: InclusionCommitment) -> str:
    return _contract_digest("budget-inclusion-commitment", commitment)


def inclusion_approval_message(commitment: InclusionCommitment, role: int) -> bytes:
    """Bytes for a custodian to sign after verifying and pinning its own root."""
    if type(role) is not int or not 1 <= role <= 5:
        raise ValueError("Invalid inclusion approval role")
    return _APPROVAL + bytes([role]) + bytes.fromhex(inclusion_commitment_digest(commitment))


def _check_ballot(ballot: BallotEnvelope, close: CloseAuthorization) -> BallotEnvelope:
    envelope = parse_ballot(ballot.model_dump_json().encode("utf-8"))
    manifest = close.manifest
    if (envelope.election_id, envelope.revision, envelope.context_digest) != (
        manifest.election_id, manifest.revision, manifest.context_digest,
    ):
        raise ValueError("Ballot does not belong to the authorized close")
    return envelope


class InclusionTree:
    """Reproduce the opening tree using private material from the frozen set."""

    def __init__(self, close: CloseAuthorization, material: Iterable[InclusionMaterial]):
        manifest = close.manifest
        if not manifest.quorum_met:
            raise ValueError("No certified inclusion is available below the publication quorum")
        self._close = close
        authorization_digest = _authorization_digest(close)
        pairs = []
        seen_envelopes = set()
        seen_salts = set()
        for item in material:
            digest, salt = item.ballot_digest, item.salt
            if (len(pairs) >= manifest.vote_count or digest in seen_envelopes or salt in seen_salts):
                raise ValueError("Inclusion material repeats a ballot or salt, or exceeds the frozen count")
            pairs.append((_leaf(authorization_digest, digest, salt), digest))
            seen_envelopes.add(digest)
            seen_salts.add(salt)
        accepted = sha256(_FLAT_SET)
        for digest in sorted(seen_envelopes):
            accepted.update(bytes.fromhex(digest))
        if len(pairs) != manifest.vote_count or not compare_digest(accepted.hexdigest(), manifest.accepted_set_digest):
            raise ValueError("Inclusion material does not match the exact frozen set")

        # Sorting blinded leaves reveals no ordering of the original envelopes.
        pairs.sort()
        self._indices = {digest: index for index, (_, digest) in enumerate(pairs)}
        levels = [tuple(leaf for leaf, _ in pairs)]
        if len(set(levels[0])) != len(levels[0]):
            raise ValueError("Inclusion leaves did not produce distinct commitments")
        while len(levels[-1]) > 1:
            level = levels[-1]
            parents = tuple(_node(level[index], level[index + 1]) for index in range(0, len(level) - 1, 2))
            levels.append(parents + level[-1:] if len(level) % 2 else parents)
        self._levels = tuple(levels)
        self._commitment = InclusionCommitment(close_authorization_digest=authorization_digest,
                                               leaf_count=manifest.vote_count, root=levels[-1][0].hex())

    @property
    def commitment(self) -> InclusionCommitment:
        return self._commitment

    def prove(self, ballot: BallotEnvelope, secret_salt: str) -> PrivateInclusionProof:
        """Build an opening for the exact private request and its own salt."""
        digest = ballot_digest(_check_ballot(ballot, self._close))
        own_leaf = _leaf(self.commitment.close_authorization_digest, digest, secret_salt)
        index = self._indices.get(digest)
        if index is None or not compare_digest(self._levels[0][index], own_leaf):
            raise LookupError("No matching inclusion opening")
        siblings = []
        position = index
        for level in self._levels[:-1]:
            neighbor = position ^ 1
            if neighbor < len(level):
                siblings.append(level[neighbor].hex())
            position //= 2
        return PrivateInclusionProof(commitment_digest=inclusion_commitment_digest(self.commitment),
                                     index=index, siblings=siblings)


def verify_inclusion_certificate(certificate: InclusionCertificate, close: CloseCertificate,
                                 definition: BudgetDefinition, policy: CustodianPolicy) -> None:
    """Require both a valid v1 close and the enrolled roles' additive root signatures."""
    verify_certificate(close, definition, policy)
    commitment = certificate.commitment
    if (commitment.close_authorization_digest != _authorization_digest(close.authorization)
        or commitment.leaf_count != close.authorization.manifest.vote_count):
        raise ValueError("The inclusion root belongs to another authorized close")
    _require_roles(certificate.approvals)
    for approval in certificate.approvals:
        public = Ed25519PublicKey.from_public_bytes(bytes.fromhex(policy.custodians[approval.role - 1].signing_key))
        try:
            public.verify(bytes.fromhex(approval.signature), inclusion_approval_message(commitment, approval.role))
        except InvalidSignature:
            raise ValueError("Invalid custodian inclusion signature") from None


def verify_private_inclusion(ballot: BallotEnvelope, secret_salt: str, proof: PrivateInclusionProof,
                             certificate: InclusionCertificate, close: CloseCertificate,
                             definition: BudgetDefinition, policy: CustodianPolicy) -> None:
    """Verify membership of the locally retained envelope, without loading other voters' data."""
    verify_inclusion_certificate(certificate, close, definition, policy)
    commitment = certificate.commitment
    if proof.commitment_digest != inclusion_commitment_digest(commitment) or not 0 <= proof.index < commitment.leaf_count:
        raise ValueError("The proof refers to a different inclusion commitment or leaf position")
    envelope = _check_ballot(ballot, close.authorization)
    computed = _leaf(commitment.close_authorization_digest, ballot_digest(envelope), secret_salt)
    pos, count = proof.index, commitment.leaf_count
    path = iter(proof.siblings)
    while count > 1:
        if (pos ^ 1) < count:
            sibling = next(path, None)
            if sibling is None:
                raise ValueError("The inclusion path is too short")
            hashed = bytes.fromhex(sibling)
            computed = _node(hashed, computed) if pos % 2 else _node(computed, hashed)
        pos //= 2
        count = (count + 1) // 2
    if next(path, None) is not None or not compare_digest(computed.hex(), commitment.root):
        raise ValueError("The private opening does not match the certified inclusion root")


class LabInclusionJournal(CustodianJournal):
    """Synthetic-only, durable one-root journal, using the existing role identity.

    This does not authenticate or deliver salts. ``material`` is a synthetic
    fixture, never proof that a voter supplied a salt. The trusted caller must
    supply a verifier built over a sealed WitnessIntake; no organizer ledger
    is accepted as the closing-view source. The witness database has no
    authenticated role identity, and its selection by the caller does not
    establish an independent operator. Neither a local seal nor this journal
    protects against restoring an older state. There is no API or network
    integration here.
    """

    @staticmethod
    def _check_inclusion_schema(db) -> None:
        # SQLite reports notnull=0 for a rowid-table TEXT PRIMARY KEY unless
        # NOT NULL was separately declared. Preserve the exact provisioned
        # contract and reject look-alike tables with weakened constraints.
        expected = [
            (0, "election", "TEXT", 0, None, 1),
            (1, "close_digest", "TEXT", 1, None, 0),
            (2, "commitment_digest", "TEXT", 1, None, 0),
            (3, "signature", "TEXT", 1, None, 0),
        ]
        if db.execute("PRAGMA table_info(inclusion_approvals)").fetchall() != expected:
            raise ValueError("Inclusion journal is missing or has an incompatible schema")

    def __init__(self, directory, *, network_domain, role, key, provision=False):
        super().__init__(directory, network_domain=network_domain, role=role, key=key, provision=provision)
        with self._connect() as db, db:
            if provision:
                db.execute("BEGIN IMMEDIATE")
                db.execute("CREATE TABLE inclusion_approvals ("
                           "election TEXT PRIMARY KEY, close_digest TEXT NOT NULL, "
                           "commitment_digest TEXT NOT NULL, signature TEXT NOT NULL)")
            self._check_inclusion_schema(db)

    def authorize_lab_inclusion(self, proposed: InclusionCommitment, certificate: CloseCertificate,
                                definition: BudgetDefinition, policy: CustodianPolicy, witness,
                                verifier: ClosingVerifier, material: Iterable[InclusionMaterial]) -> Approval:
        # Import locally to avoid the checkpoint -> finalization import cycle.
        from .hierarchy_checkpoint import WitnessIntake

        if type(witness) is not WitnessIntake or type(verifier) is not ClosingVerifier:
            raise ValueError("A sealed role-local witness and its verifier are required")
        loader = verifier._load_view
        if getattr(loader, "__self__", None) is not witness or getattr(loader, "__func__", None) is not WitnessIntake.closing_view:
            raise ValueError("The closing verifier must read this sealed witness directly")
        if (policy.network_domain != self._domain or policy.custodians[self._role - 1].signing_key != self._public):
            raise ValueError("Signing key is not enrolled for this role and network")

        # Reconstruct and verify the complete certified closure from this role's
        # sealed witness, not from a set or aggregate supplied by the organizer.
        authorized_aggregate(certificate, definition, policy, verifier)
        tree = InclusionTree(certificate.authorization, material)
        if proposed != tree.commitment:
            raise ValueError("Proposed inclusion root differs from the local reconstruction")
        authorization_digest = _authorization_digest(certificate.authorization)
        digest = inclusion_commitment_digest(tree.commitment)

        with self._connect() as db, db:
            db.execute("BEGIN IMMEDIATE")
            self._check_journal_schema(db)
            self._check_identity(db)
            self._check_inclusion_schema(db)
            close = db.execute("SELECT digest, signature FROM approvals WHERE election = ?", (definition.id,)).fetchone()
            if close is None or close[0] != authorization_digest:
                raise ValueError("This role has not journaled the certified close")
            try:
                self._key.public_key().verify(bytes.fromhex(close[1]), _approval_message(close[0], self._role))
            except (InvalidSignature, ValueError):
                raise ValueError("Stored close approval failed verification") from None

            # The witness and journal are separate databases, so this is a
            # recheck, not an atomic cut against a concurrent witness update.
            view = witness.closing_view(definition)
            if (view.checkpoint_digest, view.closed_at) != (
                certificate.authorization.checkpoint_digest, certificate.authorization.manifest.closed_at,
            ):
                raise ValueError("The sealed witness changed before inclusion approval")
            tuple(view.ballots)  # Force the witness's post-read seal recheck.
            previous = db.execute("SELECT close_digest, commitment_digest, signature FROM inclusion_approvals "
                                  "WHERE election = ?", (definition.id,)).fetchone()
            if previous and previous[:2] != (authorization_digest, digest):
                raise CloseConflict("This custodian already approved a different inclusion root")
            if previous:
                signature = previous[2]
                try:
                    self._key.public_key().verify(bytes.fromhex(signature), inclusion_approval_message(tree.commitment, self._role))
                except (InvalidSignature, ValueError):
                    raise ValueError("Stored inclusion approval failed verification") from None
            else:
                signature = self._key.sign(inclusion_approval_message(tree.commitment, self._role)).hex()
                inserted = db.execute("INSERT INTO inclusion_approvals VALUES (?, ?, ?, ?)",
                                      (definition.id, authorization_digest, digest, signature))
                if (inserted.rowcount != 1 or db.execute(
                        "SELECT close_digest, commitment_digest, signature FROM inclusion_approvals WHERE election = ?",
                        (definition.id,),
                ).fetchone() != (authorization_digest, digest, signature)):
                    raise ValueError("Inclusion approval was not durably recorded")
        return Approval(role=self._role, signature=signature)
