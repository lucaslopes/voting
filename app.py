"""FastSyftBox transport; voting rules live in voting/."""
import asyncio
import logging
import os
import secrets
from contextlib import asynccontextmanager
from pathlib import Path
from threading import Lock
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from fastsyftbox import FastSyftBox
from pydantic import ValidationError
from starlette.middleware.trustedhost import TrustedHostMiddleware
from syft_core import SyftClientConfig

from voting.models import ElectionDraft, Identifier, Vote
from voting.imports import import_bundle, import_definition
from voting.service import DeliveryUnavailable, VotingService
from voting.storage import Store
from voting.budget import BudgetLayout, ResultLayout, layout, result_layout
from voting.agora import Agora, NewAgora, NextRound
from voting.jev import api_key
from voting.hierarchy_catalogue import HierarchyCatalogue, network_scope_id
from voting.hierarchy import BudgetLimits
from voting.hierarchy_http import hierarchy_routes
from voting.hierarchy_ledger import LedgerBusy
from voting.sqlite_retry import normalize_sqlite_contention

ROOT = Path(__file__).resolve().parent
# Keep the SyftBox namespace stable when the checkout directory is renamed or
# installed from a worktree.  ``voting`` remains a read-only compatibility alias
# for files produced by the original application.
APP_NAME = os.environ.get("VOTING_APP_NAME", "syftbox-voting")
LEGACY_APP_NAMES = ("voting", "syftbox-voting")
LOG = logging.getLogger(__name__)
MAX_REQUEST_BYTES = 1_000_000


class _LocalWorkerScanHealth:
    """Aggregate observed scan outcomes without retaining identities or errors."""

    def __init__(self, count):
        self._lock = Lock()
        self._slots = [{"completed": False, "consecutive_failures": 0} for _ in range(count)]

    def record(self, index, *, complete):
        with self._lock:
            slot = self._slots[index]
            if complete:
                slot["completed"] = True
                slot["consecutive_failures"] = 0
            else:
                slot["consecutive_failures"] = min(2, slot["consecutive_failures"] + 1)

    def state(self):
        with self._lock:
            if any(slot["consecutive_failures"] >= 2 for slot in self._slots):
                return "degraded"
            if any(not slot["completed"] for slot in self._slots):
                return "unknown"
            return "no_stopped_worker_observed"


def _hierarchy_api_scope(scope):
    path = scope.get("path", "")
    root = scope.get("root_path", "").rstrip("/")
    # Mounted ASGI apps may receive a path containing their root_path; some
    # servers instead pass an already-relative path. Match a whole prefix only.
    if root and (path == root or path.startswith(root + "/")):
        path = path[len(root):]
    return path == "/api/hierarchy" or path.startswith("/api/hierarchy/")


class HierarchyNoStore:
    """Prevent caching hierarchy responses, including handled errors."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not _hierarchy_api_scope(scope):
            await self.app(scope, receive, send)
            return

        async def send_private(message):
            if message["type"] == "http.response.start":
                # Retain multiple Set-Cookie headers and all other response
                # metadata; replace only Cache-Control, even if repeated.
                headers = [(name, value) for name, value in message.get("headers", [])
                           if name.lower() != b"cache-control"]
                message = {**message, "headers": [*headers, (b"cache-control", b"no-store")]}
            await send(message)

        await self.app(scope, receive, send_private)


class VotingRequestLimit:
    """Bound JSON mutations before FastAPI parses their body."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope["method"] not in {"POST", "PUT"}:
            await self.app(scope, receive, send)
            return

        body = bytearray()
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            part = message.get("body", b"")
            if len(body) + len(part) > MAX_REQUEST_BYTES:
                response = JSONResponse({"detail": "JSON request exceeds 1 MB."}, status_code=413)
                await response(scope, receive, send)
                return
            body.extend(part)
            if not message.get("more_body", False):
                break

        delivered = False

        async def replay():
            nonlocal delivered
            if delivered:
                return await receive()
            delivered = True
            return {"type": "http.request", "body": bytes(body), "more_body": False}

        await self.app(scope, replay, send)


@asynccontextmanager
async def voting_lifespan(app):
    service = app.state.voting
    await asyncio.to_thread(service.recover)
    hierarchy_lab = getattr(app.state, "hierarchy_lab", None)
    hierarchy_lab_registry = getattr(app.state, "hierarchy_lab_registry", None)
    if hierarchy_lab is not None:
        await asyncio.to_thread(hierarchy_lab.start)
    if hierarchy_lab_registry is not None:
        try:
            await asyncio.to_thread(hierarchy_lab_registry.start)
        except BaseException:
            await asyncio.to_thread(hierarchy_lab_registry.close)
            raise
    stopped = asyncio.Event()
    # This is local operational state, not a public statement about sync or
    # the availability of any individual election.
    app.state.mailbox_workers_failed = 0

    async def process_mailbox(index, receive_pending):
        def scan():
            with normalize_sqlite_contention():
                return receive_pending()

        while not stopped.is_set():
            try:
                # Only the registry explicitly reports a partially completed
                # scan as False. Legacy workers return None on success.
                complete = await asyncio.to_thread(scan) is not False
            except (OSError, ValueError, LedgerBusy):
                complete = False
                LOG.warning("A voting mailbox scan could not finish")
            app.state.mailbox_scan_health.record(index, complete=complete)
            try:
                await asyncio.wait_for(stopped.wait(), timeout=0.5)
            except TimeoutError:
                pass

    scans = [service.receive_pending]
    if hierarchy_lab is not None and (hierarchy_lab.ledger is not None or hierarchy_lab.witness is not None):
        scans.append(hierarchy_lab.receive_pending)
    if hierarchy_lab_registry is not None:
        scans.append(hierarchy_lab_registry.receive_pending)
    federation_discovery = getattr(app.state, "hierarchy_federation", None)
    if federation_discovery is not None:
        scans.append(federation_discovery.refresh)
    app.state.mailbox_scan_health = _LocalWorkerScanHealth(len(scans))
    workers = [asyncio.create_task(process_mailbox(index, scan)) for index, scan in enumerate(scans)]

    def report_stopped_worker(worker):
        if not worker.cancelled() and worker.exception() is not None:
            app.state.mailbox_workers_failed += 1
            # Exception details can contain identities, private paths or data.
            # Log only the failure of the worker; do not silently retry a
            # possibly corrupt database as if it were temporary contention.
            LOG.error("A voting background worker stopped unexpectedly")

    for worker in workers:
        worker.add_done_callback(report_stopped_worker)
    try:
        yield
    finally:
        stopped.set()
        await asyncio.gather(*workers, return_exceptions=True)
        if hierarchy_lab_registry is not None:
            await asyncio.to_thread(hierarchy_lab_registry.close)
        if federation_discovery is not None:
            await asyncio.to_thread(federation_discovery.close)


def create_app(config=None, private_dir=None, key_bits=2048):
    demo = os.environ.get("VOTING_DEMO") == "1"
    hierarchy_demo = config is None and demo
    if hierarchy_demo:
        config = SyftClientConfig(email="demo@example.org", data_dir=ROOT / ".local/demo",
                                  path=ROOT / ".local/demo/config.json")
    app = FastSyftBox(app_name=APP_NAME, syftbox_config=config,
                      lifespan=voting_lifespan,
                      syftbox_endpoint_tags=["syftbox"], include_syft_openapi=True)
    client = app.syftbox_client
    default_private = ROOT / ".local/private" if demo else ROOT / ".local/private" / str(client.email)
    private = Path(private_dir or os.environ.get("VOTING_PRIVATE_DIR", default_private))
    if private.resolve().is_relative_to(client.datasites.resolve()):
        raise ValueError("VOTING_PRIVATE_DIR must be outside synchronized datasites")
    aliases = tuple(name for name in LEGACY_APP_NAMES if name != APP_NAME)
    service = VotingService(Store(private, client.datasites, str(client.email), APP_NAME, aliases), key_bits)
    app.state.voting = service
    agora = Agora(private / 'agora')
    token = secrets.token_urlsafe(32)
    app.add_middleware(VotingRequestLimit)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1", "[::1]", "testserver"])
    app.add_middleware(HierarchyNoStore)

    def local_mutation(request: Request):
        if not secrets.compare_digest(request.headers.get("x-voting-token", ""), token):
            raise HTTPException(403, "Open this app locally to perform this action")
        origin = request.headers.get("origin")
        if origin and origin != str(request.base_url).rstrip("/"):
            raise HTTPException(403, "Cross-origin writes are not allowed")

    server = urlsplit(str(client.config.server_url))
    network = "Demo" if hierarchy_demo else server.hostname or "SyftBox"
    default_port = 443 if server.scheme == "https" else 80
    if not hierarchy_demo and server.port and server.port != default_port:
        host = f"[{network}]" if ":" in network else network
        network = f"{host}:{server.port}"
    hierarchy_limits = BudgetLimits(**{
        field: int(os.environ[variable])
        for field, variable in {
            "max_depth": "VOTING_HIERARCHY_MAX_DEPTH",
            "max_nodes": "VOTING_HIERARCHY_MAX_NODES",
            "max_options": "VOTING_HIERARCHY_MAX_OPTIONS",
        }.items()
        if variable in os.environ
    })
    lab = None
    lab_registry = None
    lab_config = os.environ.get("VOTING_HIERARCHY_LAB_CONFIG")
    registry_config = os.environ.get("VOTING_HIERARCHY_LAB_REGISTRY")
    publication_dir = os.environ.get("VOTING_HIERARCHY_LAB_PUBLICATION_DIR")
    if lab_config and registry_config:
        raise ValueError("Choose a single hierarchy laboratory configuration.")
    if publication_dir and (not registry_config or hierarchy_demo):
        raise ValueError("Draft publication approvals require an installed scoped laboratory.")
    if lab_config:
        from voting.hierarchy_network import HierarchyNetworkLab, hierarchy_lab_routes

        lab = HierarchyNetworkLab(service.store, Path(lab_config), str(client.config.server_url))
        app.state.hierarchy_lab = lab
        app.include_router(hierarchy_lab_routes(lab, local_mutation))
    if registry_config:
        from voting.hierarchy_lab_registry import HierarchyLabRegistry
        from voting.hierarchy_network import hierarchy_lab_routes

        lab_registry = HierarchyLabRegistry(service.store, Path(registry_config), str(client.config.server_url),
                                             limits=hierarchy_limits, approvals=Path(publication_dir) if publication_dir else None)
        app.state.hierarchy_lab_registry = lab_registry
        app.include_router(hierarchy_lab_routes(lab_registry, local_mutation))
    federation = None
    if federation_config := os.environ.get("VOTING_HIERARCHY_FEDERATION_CONFIG"):
        from voting.hierarchy_enrollment import FederationTrust
        from voting.hierarchy_federated import FederatedCatalogue
        from voting.hierarchy_federation_runtime import FederationDiscovery

        if hierarchy_demo:
            raise ValueError("The demo cannot read a federated catalogue.")
        trust = FederationTrust.load(Path(federation_config), client.datasites, str(client.email), str(client.config.server_url))
        federation = FederatedCatalogue(private / "hierarchy-federation", client.datasites, trust.viewer, trust.network_domain,
                                         verify_enrollment=trust.permits, verify_result=trust.verify, trust_stamp=trust.stamp,
                                         limits=hierarchy_limits)
        app.state.hierarchy_federation = FederationDiscovery(federation, client.datasites, trust.owners)
    lab_assets = ROOT / "assets" / "hierarchy-lab"
    hierarchy = HierarchyCatalogue(private, str(client.email), network, demo=hierarchy_demo, limits=hierarchy_limits,
                                   lab=lab, lab_registry=lab_registry, federation=federation,
                                   network_scope=network_scope_id(str(client.config.server_url), demo=hierarchy_demo),
                                   lab_assets_available=all((lab_assets / name).is_file() for name in (
                                       "budget_crypto.js", "budget_crypto_bg.wasm",
                                   )))
    app.include_router(hierarchy_routes(hierarchy, local_mutation))

    @app.get("/api/hierarchy/local-worker-status", dependencies=[Depends(local_mutation)])
    def local_worker_status():
        # This is a local, deliberately coarse indication of a worker that
        # stopped unexpectedly. A zero count is not evidence that transport,
        # every election, or the remote network is healthy.
        failed = getattr(app.state, "mailbox_workers_failed", None)
        if type(failed) is not int or failed < 0:
            state = "unknown"
        elif failed:
            state = "failed"
        else:
            health = getattr(app.state, "mailbox_scan_health", None)
            state = health.state() if isinstance(health, _LocalWorkerScanHealth) else "unknown"
        return {"state": state}

    @app.exception_handler(ValueError)
    async def invalid(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=400)

    @app.exception_handler(RequestValidationError)
    @app.exception_handler(ValidationError)
    async def invalid_contract(request, exc):
        return JSONResponse({"detail": "The submitted data does not match this operation."}, status_code=422)

    @app.exception_handler(LookupError)
    async def missing(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=404)

    @app.exception_handler(PermissionError)
    async def forbidden(request, exc):
        return JSONResponse({"detail": str(exc)}, status_code=403)

    @app.exception_handler(DeliveryUnavailable)
    async def delivery_failed(request, exc):
        return JSONResponse({"detail": "The ballot could not be queued for delivery. Try submitting it again."},
                            status_code=503)

    @app.exception_handler(Exception)
    async def internal_error(request, exc):
        # Starlette's server-error handler is outside user middleware. Match
        # its default generic response while protecting unhandled hierarchy
        # errors too; the exception is still re-raised for server logging.
        headers = {"Cache-Control": "no-store"} if _hierarchy_api_scope(request.scope) else None
        return PlainTextResponse("Internal Server Error", status_code=500, headers=headers)

    @app.get("/", include_in_schema=False)
    def root():
        return FileResponse(ROOT / "assets/index.html", headers={"Cache-Control": "no-store"})

    @app.get("/hierarchy", include_in_schema=False)
    @app.get("/assets/hierarchy.html", include_in_schema=False)
    def hierarchy_page():
        policy = "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
        if lab is not None or lab_registry is not None:
            policy += "; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'"
        return FileResponse(ROOT / "assets/hierarchy.html", headers={
            "Cache-Control": "no-store",
            "Content-Security-Policy": policy,
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
        })

    @app.get("/api/session")
    def session():
        return JSONResponse({"email": str(client.email), "token": token, "demo": demo,
                             "minimum_votes": 3, "app_name": APP_NAME,
                             "sync": service.sync_status()}, headers={"Cache-Control": "no-store"})

    @app.get("/api/health")
    def api_health():
        return service.health()

    @app.get("/health", tags=["syftbox"])
    def syftbox_health():
        return service.health()

    @app.get("/api/elections", dependencies=[Depends(local_mutation)])
    def elections():
        return service.catalogue()

    @app.get("/api/elections/{election_id}/public")
    def public_election(election_id: Identifier):
        return service.find(election_id)

    @app.get("/catalogue", tags=["syftbox"])
    def public_catalogue():
        return service.catalogue(local=False)

    @app.get("/outcomes", tags=["syftbox"])
    def public_outcomes():
        """Compatibility endpoint for clients of the original voting app."""
        return {item["id"]: item for item in service.catalogue(local=False)}

    @app.post("/api/elections", dependencies=[Depends(local_mutation)], status_code=201)
    def create(draft: ElectionDraft):
        return service.create(draft)

    @app.post("/api/import", dependencies=[Depends(local_mutation)])
    def import_draft(data: dict):
        return import_definition(data)

    @app.post("/api/import/preview", dependencies=[Depends(local_mutation)])
    def import_preview(data: dict):
        return import_bundle(data)

    @app.post("/api/budget/layout", dependencies=[Depends(local_mutation)])
    def budget_layout(request: BudgetLayout):
        return layout(request)

    @app.post('/api/budget/results', dependencies=[Depends(local_mutation)])
    def budget_results(request: ResultLayout):
        return result_layout(request)

    @app.get('/api/agora/status')
    def agora_status():
        return {'jev_configured':bool(api_key()),'endpoint':'https://api.typesafe.ai/v1/systemone',
                'modes':['synthetic','jev'],'confidence_review_threshold':.35,
                'max_rounds':12,'requests_per_round':5,'max_live_requests':60}

    @app.post('/api/agora', dependencies=[Depends(local_mutation)])
    def new_agora(request: NewAgora):
        return agora.create(request)

    @app.get('/api/agora/{session_id}', dependencies=[Depends(local_mutation)])
    def get_agora(session_id: Identifier):
        return agora.view(agora.load(session_id))

    @app.post('/api/agora/{session_id}/next', dependencies=[Depends(local_mutation)])
    def next_agora(session_id: Identifier, request: NextRound):
        return agora.next(session_id,request)

    @app.post('/api/agora/{session_id}/approve', dependencies=[Depends(local_mutation)])
    def approve_agora(session_id: Identifier):
        return agora.approve(session_id)

    @app.put("/api/elections/{election_id}", dependencies=[Depends(local_mutation)])
    def edit(election_id: Identifier, draft: ElectionDraft):
        return service.edit(election_id, draft)

    @app.post("/api/elections/{election_id}/vote", dependencies=[Depends(local_mutation)])
    def vote(election_id: Identifier, ballot: Vote):
        return service.vote(election_id, ballot)

    @app.post("/api/elections/{election_id}/close", dependencies=[Depends(local_mutation)])
    def close(election_id: Identifier):
        return service.close(election_id)

    @app.get("/api/elections/{election_id}/backup", dependencies=[Depends(local_mutation)])
    def backup(election_id: Identifier):
        return JSONResponse(service.backup(election_id), headers={"Content-Disposition": f'attachment; filename="election-backup-{election_id}.json"'})

    @app.post("/api/restore", dependencies=[Depends(local_mutation)])
    def restore(data: dict):
        return service.restore(data)

    app.mount("/assets", StaticFiles(directory=ROOT / "assets"), name="assets")
    # FastSyftBox's generated RPC debug page renders untrusted RPC errors as
    # HTML in the same origin as this app. Do not register or publish it.
    # RPC handlers are registered independently of that optional helper.
    app.debug = False
    return app


app = create_app()
