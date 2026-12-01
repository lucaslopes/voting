"""Separate custodian processes for the synthetic hierarchy lab."""

import argparse
import json
import os
import re
import stat
import subprocess
import sys
from dataclasses import replace
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryFile

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from .hierarchy import BudgetTally, build_result, definition_revision
from .hierarchy_binding import ballot_binding
from .hierarchy_checkpoint import WitnessIncomplete, WitnessIntake
from .hierarchy_finalization import (
    CloseAuthorization, CloseCertificate, ClosingVerifier, CustodianJournal,
    CustodianPolicy, _authorization_digest, authorized_aggregate,
)
from .hierarchy_ledger import ballot_digest, manifest_digest
from .hierarchy_network import LAB_EMAIL, _read_config, lab_domain
from .hierarchy_public_result import PublicOptionTally, build_certified_result, verify_public_result


def _ciphertext_hex(value) -> bool:
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{2048}", value) is not None


def _call_native(binary, command, data, timeout):
    return subprocess.run([binary, command], input=json.dumps(data).encode("ascii"), capture_output=True,
                          timeout=timeout, check=False)


def _native_payload(binary, command, data, timeout):
    output = _call_native(binary, command, data, timeout)
    if output.returncode != 0:
        raise ValueError("The fixture cryptographic operation was refused.")
    return json.loads(output.stdout)


def _wire(envelope, sender):
    return {"binding": ballot_binding(envelope, sender), "ciphertext_b64": envelope.ciphertext_b64,
            "proof_b64": envelope.proof_b64}


class LabReconstruction:
    def __init__(self, config, witness, *, require_lineage=None):
        self.config = config
        self.witness = witness
        self.require_lineage = require_lineage
        if require_lineage is not None:
            require_lineage()
        self.checkpoint = witness.seal()
        complete = witness.closing_view(config.definition)
        self.view = replace(complete, ballots=tuple(complete.ballots))
        self.senders = {ballot_digest(ballot.envelope): ballot.sender for ballot in self.view.ballots}

    def _load_view(self, definition):
        if definition != self.config.definition:
            raise ValueError("The closing view belongs to another election.")
        self.require_current()
        return self.view

    def require_current(self):
        if self.require_lineage is not None:
            self.require_lineage()
        if self.witness.closing_view(self.config.definition).checkpoint_digest != self.checkpoint:
            raise ValueError("The witness checkpoint changed during custody.")

    def _verify(self, context):
        command = "verify-transport-context" if self.config.random_custody else "verify-transport"
        data = _wire(context.envelope, context.authenticated_sender)
        if self.config.random_custody:
            data["context"] = json.loads(self.config.public_context)
            if len(self.config.definition.options) != 3:
                data["option_count"] = len(self.config.definition.options)
        output = _call_native(self.config.verifier, command, data, 45)
        if output.returncode not in (0, 2):
            raise ValueError("The private ballot verifier is unavailable.")
        return output.returncode == 0

    def _aggregate(self, definition, envelopes):
        frames = (_wire(envelope, self.senders[ballot_digest(envelope)]) for envelope in envelopes)
        if self.config.stream_aggregation and self.config.random_custody:
            # ClosingVerifier deliberately supplies a one-shot iterator so it can
            # validate each ballot as the aggregator consumes it. The count is
            # taken from this reconstruction's independently sealed snapshot;
            # the native stream also rejects missing or extra frames.
            values = self._stream_aggregate(definition, frames, len(self.view.ballots))
        else:
            command = "aggregate-transport-context" if self.config.random_custody else "aggregate-transport"
            data = {"ballots": list(frames)}
            if self.config.random_custody:
                data["context"] = json.loads(self.config.public_context)
                if len(definition.options) != 3:
                    data["option_count"] = len(definition.options)
            values = _native_payload(self.config.verifier, command, data, 120)
        if (not isinstance(values, list) or len(values) != len(definition.options)
                or not all(_ciphertext_hex(value) for value in values)):
            raise ValueError("The verifier returned a noncanonical aggregate.")
        if self.require_lineage is not None:
            self.require_current()
        return tuple(bytes.fromhex(value) for value in values)

    def _stream_aggregate(self, definition, frames, count):
        header = {"context": json.loads(self.config.public_context), "option_count": len(definition.options),
                  "expected_ballots": count}
        try:
            with TemporaryFile() as data:
                data.write(json.dumps(header, separators=(",", ":")).encode("ascii") + b"\n")
                for frame in frames:
                    data.write(json.dumps(frame, separators=(",", ":")).encode("ascii") + b"\n")
                data.seek(0)
                output = subprocess.run([self.config.verifier, "aggregate-transport-stream-context"], stdin=data,
                                        capture_output=True, timeout=120, check=False)
        except (OSError, subprocess.TimeoutExpired):
            raise ValueError("The streaming tally verifier is unavailable.") from None
        if output.returncode or len(output.stdout) > 128_000:
            raise ValueError("The streaming tally verifier refused the ciphertext set.")
        report = json.loads(output.stdout)
        if (type(report) is not dict or set(report) != {"ballot_count", "aggregate"}
                or type(report["ballot_count"]) is not int or report["ballot_count"] != count):
            raise ValueError("The streaming tally verifier did not confirm the complete ciphertext set.")
        return report["aggregate"]

    def verifier(self):
        return ClosingVerifier(load_view=self._load_view, verify_ballot=self._verify,
                               is_eligible=lambda _, sender: bool(LAB_EMAIL.fullmatch(sender)) and sender not in self.config.witnesses,
                               aggregate_verified=self._aggregate)

    def proof_inputs(self, certificate, policy):
        aggregate = authorized_aggregate(certificate, self.config.definition, policy, self.verifier())
        self.require_current()
        frames = [_wire(ballot.envelope, ballot.sender) for ballot in self.view.ballots]
        return {"authorization_digest": _authorization_digest(certificate.authorization), "ballots": frames,
                "authorized_aggregate": [value.hex() for value in aggregate]}

    def tally(self, certificate, policy, *, prove=False):
        if self.config.random_custody:
            raise ValueError("Random custody requires the independently held process shares.")
        definition = self.config.definition
        data = self.proof_inputs(certificate, policy)
        del data["authorization_digest"]
        operation = "tally-proof-fixture-transport" if prove else "tally-fixture-transport"
        values = _native_payload(self.config.verifier, operation, data, 240)
        self.require_current()
        if not isinstance(values, list) or len(values) != len(definition.options):
            raise ValueError("The native fixture tally has the wrong option count.")
        if prove:
            proofs = tuple(PublicOptionTally.model_validate(value) for value in values)
            artifact = build_certified_result(definition, certificate, proofs)
            verify_public_result(artifact, definition, policy, self.config.public_context, self.config.verifier)
            return artifact
        if any(type(value) is not int for value in values):
            raise ValueError("The native fixture tally did not return integer sums.")
        closed = certificate.authorization.manifest
        tally = BudgetTally(vote_count=closed.vote_count, sums_bp=dict(zip(definition.option_ids, values, strict=True)),
                            manifest_digest=manifest_digest(closed))
        return build_result(definition, tally, closed_at=closed.closed_at)


def _role_key(directory, *, provision=False):
    if provision:
        directory.mkdir(mode=0o700, parents=True, exist_ok=False)
        key = Ed25519PrivateKey.generate()
        with os.fdopen(os.open(directory / "signing.key", os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as stream:
            stream.write(key.private_bytes_raw())
            stream.flush()
            os.fsync(stream.fileno())
        return key
    metadata = directory.lstat()
    if not stat.S_ISDIR(metadata.st_mode) or metadata.st_uid != os.getuid() or metadata.st_mode & 0o077:
        raise ValueError("The custodian identity requires an owner-only directory.")
    with os.fdopen(os.open(directory / "signing.key", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        metadata = os.fstat(stream.fileno())
        if (not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid() or metadata.st_mode & 0o077
                or metadata.st_size != 32 or metadata.st_nlink != 1):
            raise ValueError("The custodian identity requires an owner-only key.")
        return Ed25519PrivateKey.from_private_bytes(stream.read(32))


def _parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("enroll", "check", "describe", "approve", "tally", "prove", "proof-inputs", "artifact"))
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--relay", required=True)
    parser.add_argument("--email", required=True)
    parser.add_argument("--private", type=Path, required=True)
    parser.add_argument("--policy", type=Path)
    parser.add_argument("--proposal", type=Path)
    parser.add_argument("--certificate", type=Path)
    parser.add_argument("--proofs", type=Path)
    parser.add_argument("--registry", type=Path)
    parser.add_argument("--datasites", type=Path)
    return parser


def _lineage_guard(args, config):
    private = args.private.resolve()
    scoped_state = private.name == config.definition.id and private.parent.name == "hierarchy-network-lab"
    if config.definition.parent is None and not scoped_state and args.registry is None and args.datasites is None:
        return None
    if args.registry is None or args.datasites is None:
        raise ValueError("Scoped custody requires an independently configured registry and replica.")
    from .hierarchy_lab_registry import HierarchyLabRegistry
    from .storage import Store

    if not scoped_state:
        raise ValueError("Scoped custody requires state scoped to its election.")
    replica = Store(private.parent.parent, args.datasites.resolve(strict=True), args.email, "syftbox-voting")
    registry = HierarchyLabRegistry(replica, args.registry, args.relay)
    lab = registry.select(config.definition.id)
    if lab.private.resolve() != private or lab.configuration != config:
        raise ValueError("Custody settings differ from the scope enrolled in this replica.")

    def require_lineage():
        registry.select(config.definition.id)

    return require_lineage


def run(args):
    domain = lab_domain(args.relay)
    config = _read_config(args.config)
    if (len(config.witnesses) != 5 or len(set(config.witnesses)) != 5 or args.email not in config.witnesses
            or config.definition.organizer in config.witnesses or not all(LAB_EMAIL.fullmatch(email) for email in config.witnesses)
            or not LAB_EMAIL.fullmatch(config.definition.organizer) or not config.supports_width()):
        raise ValueError("The custody fixture requires a reserved custodian and a synthetic election.")
    role = config.witnesses.index(args.email) + 1
    context_digest = sha256(config.public_context.encode("utf-8")).hexdigest()
    if args.command == "enroll":
        key = _role_key(args.private / "identity", provision=True)
        CustodianJournal(args.private / "journal", network_domain=domain, role=role, key=key, provision=True)
        return {"role": role, "signing_key": key.public_key().public_bytes_raw().hex()}
    lineage_guard = _lineage_guard(args, config)
    witness = WitnessIntake(args.private / "observer", config.definition, context_digest)
    if args.command == "check":
        return {"checkpoint_digest": witness.seal()}
    if args.policy is None:
        raise ValueError("A pinned custodian policy is required.")
    policy = CustodianPolicy.model_validate_json(args.policy.read_bytes())
    if policy.network_domain != domain or policy.context_digest != context_digest or policy.revision != definition_revision(config.definition):
        raise ValueError("The enrolled policy is scoped to a different election or relay.")
    if config.custodian_policy is not None and policy != config.custodian_policy:
        raise ValueError("The custody operation must use the policy fixed before the election.")
    key = _role_key(args.private / "identity")
    if policy.custodians[role - 1].signing_key != key.public_key().public_bytes_raw().hex():
        raise ValueError("The local identity does not match the pin for this custodian role.")
    local = LabReconstruction(config, witness, require_lineage=lineage_guard)
    if args.command == "describe":
        return local.verifier().reconstruct(config.definition, policy).authorization.model_dump(mode="json")
    if args.command == "approve" and args.proposal is not None:
        proposed = CloseAuthorization.model_validate_json(args.proposal.read_bytes())
        journal = CustodianJournal(args.private / "journal", network_domain=domain, role=role, key=key)
        approval = journal.authorize(proposed, config.definition, policy, local.verifier())
        local.require_current()
        return approval.model_dump(mode="json")
    if args.command == "artifact" and args.certificate is not None and args.proofs is not None:
        certificate = CloseCertificate.model_validate_json(args.certificate.read_bytes())
        if args.proofs.stat().st_size > 128_000 or not config.random_custody:
            raise ValueError("The live custody proof must be a bounded public result.")
        values = json.loads(args.proofs.read_bytes())
        if not isinstance(values, list) or len(values) != len(config.definition.options):
            raise ValueError("The custody proof has the wrong option count.")
        proofs = tuple(PublicOptionTally.model_validate(value) for value in values)
        artifact = build_certified_result(config.definition, certificate, proofs)
        verify_public_result(artifact, config.definition, policy, config.public_context, config.verifier)
        local.require_current()
        return artifact.model_dump(mode="json")
    if args.command in {"tally", "prove", "proof-inputs"} and args.certificate is not None:
        certificate = CloseCertificate.model_validate_json(args.certificate.read_bytes())
        if args.command == "proof-inputs":
            if not config.random_custody or config.custodian_policy is None:
                raise ValueError("Live random custody requires an enrolled public policy.")
            return local.proof_inputs(certificate, policy)
        return local.tally(certificate, policy, prove=args.command == "prove").model_dump(mode="json")
    raise ValueError("The custody command is missing its private input.")


def main():
    args = _parser().parse_args()
    try:
        print(json.dumps(run(args)))
    except WitnessIncomplete:
        print("The custody replica has not observed a complete closed checkpoint.", file=sys.stderr)
        return 3
    except (OSError, ValueError, RuntimeError, subprocess.TimeoutExpired):
        print("The synthetic custody command could not finish.", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
