"""Canonical binding for an encrypted hierarchy contribution."""

from hashlib import sha256

from .hierarchy_ledger import BallotEnvelope
from .mailbox import valid_email


def ballot_binding(envelope: BallotEnvelope, authenticated_sender: str) -> str:
    return request_binding(envelope.context_digest, envelope.election_id, envelope.revision,
                           envelope.request_id, authenticated_sender, envelope.sequence)


def request_binding(context_digest, election_id, revision, request_id, authenticated_sender, sequence) -> str:
    if not valid_email(authenticated_sender):
        raise ValueError("Authenticated SyftBox identity required")
    fields = (
        "syftbox-voting:budget-ballot-binding:v1",
        context_digest,
        election_id,
        revision,
        request_id,
        authenticated_sender,
        str(sequence),
    )
    # Envelope IDs, digests, sequence and canonical mailbox email cannot
    # contain a line separator. The proof fields are bound by the proof itself.
    return sha256("\n".join(fields).encode("ascii")).hexdigest()
