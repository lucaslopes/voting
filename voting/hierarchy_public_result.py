"""The public artifact contains only a certified aggregate and its public proof."""

import json
import subprocess
from hashlib import sha256
from typing import Annotated

from pydantic import Field, StringConstraints

from .hierarchy import (
    BASIS_POINTS, MAX_VOTERS, BudgetDefinition, BudgetResult, BudgetTally,
    HierarchyContract, SchemaVersion, _contract_digest, build_result,
)
from .hierarchy_finalization import CloseCertificate, CustodianPolicy, _aggregate_digest, verify_certificate
from .hierarchy_ledger import manifest_digest
from .storage import unique_json_fields


CiphertextHex = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{2048}$")]
ProofScalar = Annotated[str, StringConstraints(pattern=r"^base16:[0-9a-fA-F]{1,64}$")]
MIN_TRANSPORT_OPTIONS = 2
MAX_TRANSPORT_OPTIONS = 46


class PublicDecryptionProof(HierarchyContract):
    challenge: ProofScalar
    response: ProofScalar


class PublicOptionTally(HierarchyContract):
    ciphertext: CiphertextHex
    points: int = Field(ge=0, le=MAX_VOTERS * BASIS_POINTS)
    proof: PublicDecryptionProof


class CertifiedBudgetResult(HierarchyContract):
    schema_version: SchemaVersion = 1
    certificate: CloseCertificate
    proofs: tuple[PublicOptionTally, ...] = Field(strict=False, min_length=MIN_TRANSPORT_OPTIONS, max_length=MAX_TRANSPORT_OPTIONS)
    result: BudgetResult


def verify_public_ceremony(ceremony: dict, definition: BudgetDefinition, policy: CustodianPolicy,
                           public_context: str, verifier: str) -> None:
    """Check a public DKG transcript against the election and independently pinned policy."""
    pin = ceremony.get("pin")
    expected = {
        "schema_version": 1, "network_domain": policy.network_domain, "election_id": definition.id,
        "revision": policy.revision, "closes_at": definition.closes_at, "quorum": definition.quorum,
        "option_ids": list(definition.option_ids),
        "custodians": [member.model_dump(mode="json") for member in policy.custodians],
    }
    if (not isinstance(pin, dict) or {key: value for key, value in pin.items() if key != "ceremony_id"} != expected
            or ceremony.get("context_json") != public_context
            or sha256(public_context.encode("utf-8")).hexdigest() != policy.context_digest):
        raise ValueError("The public ceremony differs from the enrolled election and context.")
    payload = json.dumps(ceremony, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")
    if len(payload) > 65_536:
        raise ValueError("The public ceremony exceeds the verifier size limit.")
    try:
        process = subprocess.run([verifier, "verify-custody-ceremony"], input=payload, timeout=45,
                                 capture_output=True, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise ValueError("The custody ceremony verifier is unavailable.") from None
    if process.returncode or len(process.stdout) > 1024:
        raise ValueError("The public custody ceremony was refused.")
    try:
        verified = json.loads(process.stdout, object_pairs_hook=unique_json_fields)
    except ValueError:
        raise ValueError("The custody ceremony verifier returned invalid output.") from None
    if verified != {"context_digest": policy.context_digest, "policy_digest": _contract_digest("budget-custodian-policy", policy)}:
        raise ValueError("The verified ceremony does not match the pinned custody policy.")


def build_certified_result(definition: BudgetDefinition, certificate: CloseCertificate,
                           proofs: tuple[PublicOptionTally, ...]) -> CertifiedBudgetResult:
    """Construct a candidate for verification. This is not permission to publish."""
    closed = certificate.authorization.manifest
    sums = dict(zip(definition.option_ids, (proof.points for proof in proofs), strict=True))
    result = build_result(definition, BudgetTally(vote_count=closed.vote_count, sums_bp=sums,
                                                 manifest_digest=manifest_digest(closed)), closed_at=closed.closed_at)
    return CertifiedBudgetResult(certificate=certificate, proofs=proofs, result=result)


def verify_public_result(artifact: CertifiedBudgetResult, definition: BudgetDefinition, policy: CustodianPolicy,
                         public_context: str, verifier: str) -> BudgetResult:
    """Verify without opening a private ledger, voter data or a custodian key."""
    certificate = artifact.certificate
    verify_certificate(certificate, definition, policy)
    if sha256(public_context.encode("utf-8")).hexdigest() != policy.context_digest:
        raise ValueError("Public decryption context differs from the enrolled context.")
    encrypted = [proof.ciphertext for proof in artifact.proofs]
    if _aggregate_digest(definition, tuple(bytes.fromhex(value) for value in encrypted)) != certificate.authorization.aggregate_digest:
        raise ValueError("Public proof refers to a different aggregate.")
    expected = build_certified_result(definition, certificate, artifact.proofs).result
    if expected != artifact.result:
        raise ValueError("The budget result differs from the canonical units and verified tally fields.")
    data = {"context": json.loads(public_context, object_pairs_hook=unique_json_fields), "authorized_aggregate": encrypted,
            "proofs": [proof.model_dump() for proof in artifact.proofs], "vote_count": expected.vote_count}
    try:
        process = subprocess.run([verifier, "verify-public-tally"], input=json.dumps(data).encode("utf-8"),
                                 timeout=45, capture_output=True, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise ValueError("The public tally verifier is unavailable.") from None
    if process.returncode != 0 or len(process.stdout) > 4096:
        raise ValueError("The public tally proof was refused.")
    try:
        sums = json.loads(process.stdout)
    except ValueError:
        raise ValueError("The public tally verifier returned invalid output.") from None
    if (not isinstance(sums, list) or any(type(points) is not int for points in sums)
            or sums != [proof.points for proof in artifact.proofs]):
        raise ValueError("The public tally verifier did not confirm these point sums.")
    return expected
