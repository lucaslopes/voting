"""Election lifecycle and private directed voting over SyftBox."""

import hashlib
import json
import math
from datetime import datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
from threading import RLock
from uuid import uuid4

from phe import paillier

from .mailbox import Mailbox
from .models import (
    BallotReceipt, BallotRequest, ElectionBackup, ElectionDraft,
    PublishedElection, PublishedResult, Vote, allocation_vector,
)
from .storage import Store, read_json, write_json

SCALE = 1_000_000
MINIMUM_VOTES = 3
PUBLIC_FIELDS = frozenset(PublishedElection.model_fields) - {"result_status"}


class DeliveryUnavailable(Exception):
    """The local instance could not queue a ballot for SyftBox delivery."""


def now():
    return datetime.now(timezone.utc).isoformat()


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def optional_json(path):
    try:
        value = read_json(path)
        return value if isinstance(value, dict) else None
    except (OSError, ValueError):
        return None


def put_json(path, value, *, private=False):
    if optional_json(path) != value:
        write_json(path, value, private=private)


def distribute_units(weights, total):
    """Round proportional shares to integer units, preserving their sum."""
    exact_weights = {name: Decimal(str(weight)) for name, weight in weights.items()}
    weight_total = sum(exact_weights.values())
    shares = {name: value * total / weight_total for name, value in exact_weights.items()}
    units = {name: int(value) for name, value in shares.items()}
    remainder = total - sum(units.values())
    order = sorted(shares, key=lambda name: (units[name] - shares[name], name))
    for name in order[:remainder]:
        units[name] += 1
    return units


def expected_fields(node):
    if not node.children:
        return {node.id}
    return set().union(*(expected_fields(child) for child in node.children))


class VotingService:
    def __init__(self, store: Store, key_bits=2048):
        self.store = store
        self.key_bits = key_bits
        self.lock = RLock()
        self.mailbox = Mailbox(store)
        public_rules = [
            {"pattern": pattern, "access": {
                "read": ["*"], "write": [store.email], "admin": [store.email]
            }}
            for pattern in ("elections/*.json", "results/*.json", "election_outcomes.json")
        ]
        put_json(store.public() / "syft.pub.yaml", {"terminal": True, "rules": public_rules})

    def publish(self, record):
        public = {key: record[key] for key in PUBLIC_FIELDS}
        if record["status"] == "closed":
            public["result_status"] = "published" if record["result"] is not None else "withheld"
            if record["result"] is not None:
                result = PublishedResult.model_validate({
                    key: record[key] for key in PublishedResult.model_fields
                }).model_dump(mode="json")
                put_json(self.store.public() / "results" / f"{record['id']}.json", result)
        if public["result"] is None:
            public["votes_counted"] = 0
        definition = {**public, "result": None, "votes_counted": 0}
        put_json(self.store.public() / "elections" / f"{record['id']}.json", definition)

        # Preserve the compatibility index as a public projection.
        index_path = self.store.public() / "election_outcomes.json"
        outcomes = optional_json(index_path) or {}
        outcomes[record["id"]] = public
        put_json(index_path, outcomes)
        return public

    def save(self, record):
        put_json(self.store.local_election(record["id"]), record, private=True)
        return self.publish(record)

    def create(self, draft: ElectionDraft):
        public, private = paillier.generate_paillier_keypair(n_length=self.key_bits)
        definition = draft.model_dump()
        record = {"id": uuid4().hex, "creator": self.store.email,
                  "definition": definition, "revision": fingerprint(definition),
                  "created_at": now(), "closed_at": None, "status": "open",
                  "public_key": str(public.n), "private_key": {"p": str(private.p), "q": str(private.q)},
                  "result": None, "votes_counted": 0}
        with self.lock:
            return self.save(record)

    def _public_elections(self):
        for root, record in self.store.published_entries():
            try:
                election = PublishedElection.model_validate(record)
                if fingerprint(record["definition"]) != election.revision:
                    continue
                record = {key: record[key] for key in PUBLIC_FIELDS}
                record["result_status"] = election.result_status
                if election.result_status == "published" and election.result is None:
                    data = optional_json(root / "results" / f"{election.id}.json")
                    if data is not None:
                        try:
                            result = PublishedResult.model_validate(data)
                            if (result.id == election.id and result.creator == election.creator
                                    and result.revision == election.revision and result.closed_at == election.closed_at):
                                combined = {**record, "result": data["result"], "votes_counted": result.votes_counted}
                                PublishedElection.model_validate(combined)
                                record = combined
                        except ValueError:
                            pass
                if record["result"] is None:
                    record["votes_counted"] = 0
                yield record
            except (ValueError, KeyError, TypeError):
                continue

    def find(self, election_id):
        matches = [record for record in self._public_elections() if record["id"] == election_id]
        private = optional_json(self.store.local_election(election_id))
        if private is not None:
            matches = [item for item in matches if item["creator"] == self.store.email]
        if len(matches) > 1:
            raise ValueError("This election ID is ambiguous")
        if not matches:
            raise LookupError("Election not found; SyftBox may still be syncing")
        return matches[0]

    def owned(self, election_id):
        record = optional_json(self.store.local_election(election_id))
        if record is not None and record.get("creator") == self.store.email:
            if record["status"] == "open" and self._publicly_closed(election_id):
                raise ValueError("Restore a closed backup to recover this election")
            return record
        self.find(election_id)
        raise PermissionError("Only the creator can change this election")

    def _publicly_closed(self, election_id):
        path = self.store.public() / "elections" / f"{election_id}.json"
        record = optional_json(path)
        return (record is not None and record.get("id") == election_id
                and record.get("creator") == self.store.email and record.get("status") == "closed")

    def _ballots(self, record):
        directory = self.store.private / "ballots" / record["id"]
        for path in sorted(directory.glob("*.json")):
            ballot = optional_json(path)
            if ballot and ballot.get("revision") == record["revision"]:
                yield ballot

    def _ciphertexts(self, record, request):
        n = int(record["public_key"])
        if not 512 <= n.bit_length() <= 4096 or n % 2 == 0:
            raise ValueError("Invalid election encryption key")
        key = paillier.PaillierPublicKey(n)
        budget = record["definition"]["budget"]
        expected = expected_fields(ElectionDraft.model_validate(record["definition"]).budget) if budget else {"score"}
        if set(request.ciphertexts) != expected:
            raise ValueError("Invalid ballot fields")
        encrypted = {}
        for name, text in request.ciphertexts.items():
            value = int(text)
            if not 0 < value < key.nsquare or math.gcd(value, n) != 1:
                raise ValueError("Invalid ballot ciphertext")
            encrypted[name] = paillier.EncryptedNumber(key, value)
        return encrypted

    def _make_request(self, record, vote, sequence):
        definition = ElectionDraft.model_validate(record["definition"])
        n = int(record["public_key"])
        if not 512 <= n.bit_length() <= 4096 or n % 2 == 0:
            raise ValueError("Invalid election encryption key")
        key = paillier.PaillierPublicKey(n)
        if definition.kind == "rating":
            if vote.score is None or vote.allocations is not None:
                raise ValueError("A rating ballot needs only a score")
            values = {"score": vote.score}
        else:
            if vote.allocations is None or vote.score is not None:
                raise ValueError("A budget ballot needs only project allocations")
            leaves = allocation_vector(definition.budget, vote.allocations)
            values = distribute_units(leaves, 100 * SCALE)

        return BallotRequest(
            election_id=record["id"], revision=record["revision"], public_key=str(n),
            request_id=uuid4().hex, sequence=sequence,
            ciphertexts={name: str(key.encrypt(value).ciphertext()) for name, value in values.items()},
        )

    def _receipt(self, voter, request, status, reason=None):
        receipt = BallotReceipt(
            request_id=request.request_id, election_id=request.election_id, revision=request.revision,
            sequence=request.sequence, status=status, reason=reason,
        ).model_dump(mode="json", exclude_none=True)
        put_json(self.store.vote_decision(voter, request.request_id), receipt, private=True)
        if voter != self.store.email:
            self.mailbox.reply(voter, request.request_id, receipt)
        return receipt

    def _receive(self, voter, request):
        decision = optional_json(self.store.vote_decision(voter, request.request_id))
        if decision is not None:
            if voter != self.store.email:
                self.mailbox.reply(voter, request.request_id, decision)
            return decision

        record = optional_json(self.store.local_election(request.election_id))
        if record is None:
            return self._receipt(voter, request, "rejected", "missing_election")
        location = self.store.local_ballot(request.election_id, voter)
        prior = optional_json(location)
        if prior is not None and prior["request_id"] == request.request_id:
            if record["status"] == "closed":
                return self._closed_receipt(record, voter, request)
            return self._receipt(voter, request, "received")
        if record["status"] != "open" or self._publicly_closed(request.election_id):
            return self._receipt(voter, request, "rejected", "closed")
        if request.revision != record["revision"] or request.public_key != record["public_key"]:
            return self._receipt(voter, request, "rejected", "stale_revision")
        if prior is not None:
            if request.sequence < prior["sequence"]:
                return self._receipt(voter, request, "superseded", "superseded")
            if request.sequence == prior["sequence"]:
                return self._receipt(voter, request, "rejected", "conflict")
        try:
            self._ciphertexts(record, request)
        except ValueError:
            return self._receipt(voter, request, "rejected", "invalid_ballot")

        put_json(location, {**request.model_dump(mode="json"), "voter": voter}, private=True)
        if prior is not None:
            del prior["voter"]
            self._receipt(voter, BallotRequest.model_validate(prior), "superseded", "superseded")
        return self._receipt(voter, request, "received")

    def _reconcile_receipt(self, voter, decision):
        receipt = BallotReceipt.model_validate(decision)
        if receipt.status == "received":
            latest = optional_json(self.store.local_ballot(receipt.election_id, voter))
            if latest and latest["sequence"] > receipt.sequence:
                return self._receipt(voter, receipt, "superseded", "superseded")
        return decision

    def receive_pending(self):
        with self.lock:
            for voter, request_id, _ in self.mailbox.requests():
                decision = optional_json(self.store.vote_decision(voter, request_id))
                if decision is not None:
                    decision = self._reconcile_receipt(voter, decision)
                    if decision != self.mailbox.sent_receipt(voter, request_id):
                        self.mailbox.reply(voter, request_id, decision)
                    continue
                try:
                    request = BallotRequest.model_validate(self.mailbox.read_request(voter, request_id))
                except ValueError:
                    continue
                if request.request_id == request_id:
                    self._receive(voter, request)

    def _deliver(self, destination, request):
        if destination == self.store.email:
            return self._receive(destination, request)
        self.mailbox.send(destination, request.request_id, request.model_dump(mode="json"))
        return {"request_id": request.request_id, "status": "queued"}

    def vote(self, election_id, vote: Vote):
        with self.lock:
            record = self.find(election_id)
            if record["status"] != "open":
                raise ValueError("This election is closed")
            location = self.store.outgoing_vote(election_id)
            prior = optional_json(location)
            sequence = prior["request"]["sequence"] + 1 if prior else 1
            request = self._make_request(record, vote, sequence)
            outgoing = {"destination": record["creator"], "request": request.model_dump(mode="json")}
            put_json(location, outgoing, private=True)
            try:
                return self._deliver(record["creator"], request)
            except (OSError, ValueError):
                put_json(location, {**outgoing, "failed": True}, private=True)
                raise DeliveryUnavailable from None

    def edit(self, election_id, draft: ElectionDraft):
        with self.lock:
            self.receive_pending()
            record = self.owned(election_id)
            if record["status"] != "open" or any(self._ballots(record)):
                raise ValueError("Election definitions are locked after the first received ballot")
            record["definition"] = draft.model_dump()
            record["revision"] = fingerprint(record["definition"])
            return self.save(record)

    def _closed_receipt(self, record, voter, request):
        if record["result"] is None:
            return self._receipt(voter, request, "not_counted", "below_threshold")
        return self._receipt(voter, request, "counted")

    def _finalize_receipts(self, record):
        for ballot in self._ballots(record):
            voter = ballot.pop("voter")
            self._closed_receipt(record, voter, BallotRequest.model_validate(ballot))

    def close(self, election_id):
        with self.lock:
            self.receive_pending()
            record = self.owned(election_id)
            if record["status"] == "closed":
                self._finalize_receipts(record)
                return {**self.publish(record), "votes_counted": record["votes_counted"]}
            key = paillier.PaillierPublicKey(int(record["public_key"]))
            private = paillier.PaillierPrivateKey(key, int(record["private_key"]["p"]), int(record["private_key"]["q"]))
            totals = {}
            count = 0
            for ballot in self._ballots(record):
                ballot.pop("voter")
                encrypted = self._ciphertexts(record, BallotRequest.model_validate(ballot))
                for name, value in encrypted.items():
                    totals[name] = totals.get(name, 0) + value
                count += 1
            result = None
            if count >= MINIMUM_VOTES:
                try:
                    summed = {name: private.decrypt(value) for name, value in totals.items()}
                except (OverflowError, ValueError):
                    raise ValueError("Invalid aggregate; election remains open") from None
                if record["definition"]["kind"] == "rating":
                    if not 0 <= summed["score"] <= 100 * count:
                        raise ValueError("Invalid aggregate; election remains open")
                    result = {"average": summed["score"] / count}
                else:
                    scale = SCALE * count
                    if sum(summed.values()) != 100 * scale or any(not 0 <= value <= 100 * scale for value in summed.values()):
                        raise ValueError("Invalid aggregate; election remains open")
                    budget_cents = int((Decimal(str(record["definition"]["total_budget"])) * 100).quantize(Decimal(1), rounding=ROUND_HALF_UP))
                    money = distribute_units(summed, budget_cents)
                    result = {"percentages": {name: value / scale for name, value in summed.items()},
                              "amounts": {name: value / 100 for name, value in money.items()}}
            record.update(status="closed", closed_at=now(), result=result, votes_counted=count)
            public = self.save(record)
            self._finalize_receipts(record)
            return {**public, "votes_counted": count}

    def recover(self):
        """Repair projections or deferred deliveries after an interrupted write."""
        with self.lock:
            for path in (self.store.private / "elections").glob("*.json"):
                record = optional_json(path)
                if record is None or record.get("creator") != self.store.email:
                    continue
                ElectionBackup.model_validate(record)
                if record["status"] == "open" and self._publicly_closed(record["id"]):
                    continue
                self.publish(record)
                for ballot in self._ballots(record):
                    voter = ballot["voter"]
                    decisions = self.store.vote_decision(voter, ballot["request_id"]).parent
                    for decision_path in decisions.glob("*.json"):
                        decision = optional_json(decision_path)
                        if decision is not None and decision.get("election_id") == record["id"]:
                            self._reconcile_receipt(voter, decision)
                if record["status"] == "closed":
                    self._finalize_receipts(record)
            for path in (self.store.private / "outgoing").glob("*.json"):
                outgoing = optional_json(path)
                if outgoing is None:
                    continue
                request = BallotRequest.model_validate(outgoing["request"])
                if self._vote_status(request.election_id)["status"] == "queued":
                    self._deliver(outgoing["destination"], request)

    def _vote_status(self, election_id):
        outgoing = optional_json(self.store.outgoing_vote(election_id))
        if outgoing is None:
            return None
        request = BallotRequest.model_validate(outgoing["request"])
        destination = outgoing["destination"]
        if destination == self.store.email:
            receipt = optional_json(self.store.vote_decision(destination, request.request_id))
        else:
            receipt = self.mailbox.receipt(destination, request.request_id)
        if receipt is not None:
            try:
                verified = BallotReceipt.model_validate(receipt)
                if (verified.request_id == request.request_id and verified.election_id == request.election_id
                        and verified.revision == request.revision and verified.sequence == request.sequence):
                    return verified.model_dump(mode="json", exclude_none=True)
            except ValueError:
                pass
        status = "delivery_failed" if outgoing.get("failed") else "queued"
        return {"request_id": request.request_id, "status": status}

    def catalogue(self, *, local=True):
        if local:
            self.receive_pending()
        records = list(self._public_elections())
        if local:
            with self.lock:
                for record in records:
                    identifier = record["id"]
                    owner = record["creator"] == self.store.email
                    private = optional_json(self.store.local_election(identifier)) if owner else None
                    if private and private["status"] == "open" and record["status"] == "closed":
                        private = None
                    my_vote = self._vote_status(identifier)
                    record.update(is_owner=private is not None, has_voted=my_vote is not None, my_vote=my_vote)
                    if private is not None:
                        record["votes_counted"] = (sum(1 for _ in self._ballots(private))
                                                   if private["status"] == "open" else private["votes_counted"])
        return sorted(records, key=lambda record: record["created_at"], reverse=True)

    def sync_status(self):
        return self.store.sync_status()

    def health(self):
        return {"status": "ok", "app_name": self.store.app_name,
                "email": self.store.email, "sync": self.sync_status()}

    def backup(self, election_id):
        """Return an owner-only recovery envelope; never publish this object."""
        record = self.owned(election_id)
        return {"version": 1, "record": ElectionBackup.model_validate(record).model_dump(mode="json")}

    def restore(self, payload):
        """Restore the owner's key without reopening a closed public election."""
        if not isinstance(payload, dict) or payload.get("version") != 1:
            raise ValueError("Unsupported election backup version")
        backup = ElectionBackup.model_validate(payload.get("record"))
        if backup.creator != self.store.email:
            raise PermissionError("Only the election creator can restore this backup")
        key = paillier.PaillierPublicKey(int(backup.public_key))
        private = paillier.PaillierPrivateKey(key, int(backup.private_key["p"]), int(backup.private_key["q"]))
        if private.public_key.n != key.n:
            raise ValueError("Backup private key does not match its public key")
        record = backup.model_dump(mode="json")
        if record["revision"] != fingerprint(record["definition"]):
            supplied = payload["record"]["definition"]
            # Older elections hashed the default budget as an int. Backup
            # serialization converted it to float, which preserves the value
            # but changes the bytes hashed in the revision.
            legacy = {**record["definition"], "total_budget": 100000}
            if fingerprint(supplied) == record["revision"]:
                record["definition"] = supplied
            elif record["definition"]["total_budget"] == 100000 and fingerprint(legacy) == record["revision"]:
                record["definition"] = legacy
            else:
                raise ValueError("Backup definition does not match its revision")
        with self.lock:
            existing = optional_json(self.store.local_election(record["id"]))
            if existing and existing["status"] == "open" and self._publicly_closed(record["id"]):
                existing = None
            if existing is not None:
                if existing.get("revision") == record["revision"] and existing.get("private_key") == record["private_key"]:
                    return self.publish(existing)
                raise ValueError("An election with this ID already exists and differs from the backup")
            published = [item for item in self._public_elections()
                         if item["id"] == record["id"] and item["creator"] == self.store.email]
            for item in published:
                if item["status"] == "closed":
                    if (record["status"] != "closed" or record["revision"] != item["revision"]
                            or record["result"] != item["result"]
                            or record["public_key"] != item["public_key"]
                            or not item["closed_at"] or backup.closed_at != datetime.fromisoformat(item["closed_at"])
                            or (item["result"] is not None and record["votes_counted"] != item["votes_counted"])):
                        raise ValueError("The public election is already closed with a different snapshot")
            return self.save(record)
