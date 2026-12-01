"""Operator-managed trust pins for one authenticated replica and viewer."""

import json
import os
import stat
from hashlib import file_digest, sha256
from pathlib import Path

from pydantic import Field, field_validator, model_validator

from .hierarchy import HierarchyContract, SchemaVersion, _contract_digest, definition_revision
from .hierarchy_federated import Scope
from .hierarchy_finalization import CustodianPolicy
from .hierarchy_public_result import verify_public_result
from .mailbox import valid_email
from .models import Identifier, Revision
from .storage import unique_json_fields


class FederationPin(HierarchyContract):
    owner: str
    election_id: Identifier
    revision: Revision
    scope: Scope
    policy: CustodianPolicy | None = None
    public_context: str | None = Field(default=None, min_length=1, max_length=24_000)

    @field_validator("owner")
    @classmethod
    def canonical_owner(cls, owner):
        if not valid_email(owner):
            raise ValueError("Federation enrollment requires a canonical owner")
        return owner

    @model_validator(mode="after")
    def bound_context(self):
        if (self.policy is None) != (self.public_context is None):
            raise ValueError("Federation tally policy and public context must be provisioned together")
        if self.policy is not None and (self.policy.election_id, self.policy.revision, self.policy.context_digest) != (
            self.election_id, self.revision, sha256(self.public_context.encode("utf-8")).hexdigest(),
        ):
            raise ValueError("Federation policy is bound to a different election or public context")
        return self


class FederationEnrollment(HierarchyContract):
    schema_version: SchemaVersion = 1
    relay: str = Field(min_length=1, max_length=4096)
    network_domain: Revision
    viewer: str
    pins: tuple[FederationPin, ...] = Field(strict=False, max_length=10_000)
    verifier: str | None = Field(default=None, min_length=1, max_length=4096)
    verifier_sha256: Revision | None = None

    @model_validator(mode="after")
    def valid_pins(self):
        if not valid_email(self.viewer):
            raise ValueError("Federation enrollment requires a canonical viewer")
        if len({(pin.owner, pin.election_id) for pin in self.pins}) != len(self.pins):
            raise ValueError("Federation enrollment contains conflicting election locators")
        if (self.verifier is None) != (self.verifier_sha256 is None):
            raise ValueError("Federation enrollment requires a digest for the verifier")
        for pin in self.pins:
            if pin.policy is not None and (pin.policy.network_domain != self.network_domain or not self.verifier):
                raise ValueError("Federation enrollment has no verifier or its policy belongs to another network")
        return self


class FederationTrust:
    def __init__(self, config: FederationEnrollment):
        self.network_domain = config.network_domain
        self.viewer = config.viewer
        self.owners = tuple(sorted({pin.owner for pin in config.pins}))
        self._pins = {(pin.owner, pin.election_id, pin.revision, pin.scope): pin for pin in config.pins}
        self._stamps = {
            key: sha256((config.network_domain + _contract_digest("budget-enrollment", pin)
                         + (config.verifier_sha256 or "")).encode("ascii")).hexdigest()
            for key, pin in self._pins.items()
        }
        self._verifier = config.verifier

    @classmethod
    def load(cls, path: Path, datasites: Path, viewer: str, relay: str):
        if not path.is_absolute() or path.resolve().is_relative_to(datasites.resolve()):
            raise ValueError("Federation enrollment must be outside synchronized datasites")
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_nlink != 1:
                raise ValueError("Federation enrollment must be a private regular file")
            payload = stream.read(32_000_001)
        if len(payload) > 32_000_000:
            raise ValueError("Federation enrollment exceeds its size limit")
        config = FederationEnrollment.model_validate(json.loads(payload, object_pairs_hook=unique_json_fields))
        if config.viewer != viewer or config.relay.rstrip("/") != relay.rstrip("/"):
            raise ValueError("Federation enrollment belongs to a different SyftBox identity or relay")
        if config.verifier is not None:
            verifier = Path(config.verifier)
            if (not verifier.is_absolute() or verifier.resolve().is_relative_to(datasites.resolve())
                    or not os.access(verifier, os.X_OK)):
                raise ValueError("Federation enrollment requires an executable local verifier")
            with os.fdopen(os.open(verifier, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
                info = os.fstat(stream.fileno())
                if (not stat.S_ISREG(info.st_mode) or info.st_uid not in {0, os.getuid()} or info.st_mode & 0o022
                        or file_digest(stream, "sha256").hexdigest() != config.verifier_sha256):
                    raise ValueError("Federation verifier differs from its trusted executable digest")
        return cls(config)

    def stamp(self, owner, election_id, revision, scope):
        return self._stamps.get((owner, election_id, revision, scope))

    def permits(self, notice):
        if notice.network_domain != self.network_domain or (notice.scope == "invite" and notice.recipient != self.viewer):
            return False
        return self.stamp(notice.owner, notice.election_id, notice.revision, notice.scope) is not None

    def verify(self, artifact, definition):
        scope = "invite" if definition.eligibility.mode == "invite" else "public"
        pin = self._pins.get((definition.organizer, definition.id, definition_revision(definition), scope))
        if pin is None or pin.policy is None or self._verifier is None:
            raise ValueError("Federated result has no enrolled tally policy")
        return verify_public_result(artifact, definition, pin.policy, pin.public_context, self._verifier)
