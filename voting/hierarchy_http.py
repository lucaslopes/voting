"""Local HTTP API for the installed multi-level budget interface."""

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response
from pydantic import BaseModel, ConfigDict, Field

from .hierarchy import BudgetState
from .hierarchy_catalogue import Deadline, DraftConflict, HierarchyCatalogue, HierarchyDraft, Id, Scope
from .hierarchy_sequence import SequenceBusy
from .models import Revision


class DraftCreationAttempt(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    schema_version: int = Field(ge=1, le=1)
    attempt: Id


class DraftCreationRequest(DraftCreationAttempt):
    draft: HierarchyDraft


def hierarchy_routes(catalogue: HierarchyCatalogue, local_mutation):
    def private_response(response: Response):
        response.headers["Cache-Control"] = "no-store"

    router = APIRouter(prefix="/api/hierarchy", dependencies=[Depends(local_mutation), Depends(private_response)])

    def catalogue_read(method, *args, **kwargs):
        try:
            return method(*args, **kwargs)
        except SequenceBusy:
            raise HTTPException(503, "A private receipt is busy. Retry shortly.", headers={"Retry-After": "1"}) from None
        except OSError:
            raise HTTPException(503, "A private receipt could not be read or synchronized. Retry shortly.") from None

    @router.get("/capabilities")
    def capabilities():
        return catalogue.capabilities()

    @router.get("/elections")
    def elections(
        cursor: Annotated[Id | None, Query()] = None,
        limit: Annotated[int, Query(ge=1, le=100)] = 24,
        q: Annotated[str, Query(max_length=200)] = "",
        scope: Scope = "all",
        status: BudgetState | Literal[""] = "",
        locale: Annotated[str, Query(max_length=35)] = "",
        region: Annotated[str, Query(max_length=120)] = "",
        topic: Annotated[str, Query(max_length=100)] = "",
        deadline: Deadline = "",
    ):
        return catalogue_read(catalogue.list, cursor=cursor, limit=limit, q=q, scope=scope, status=status, locale=locale,
                              region=region, topic=topic, deadline=deadline)

    @router.get("/elections/{election_id}")
    def detail(election_id: Id):
        return catalogue_read(catalogue.detail, election_id)

    @router.get("/participations")
    def participations():
        return catalogue_read(catalogue.participations)

    @router.post("/drafts", status_code=201)
    def create_draft(draft: HierarchyDraft):
        try:
            return catalogue.save(draft)
        except DraftConflict as error:
            raise HTTPException(status_code=409, detail=str(error)) from None

    @router.post("/drafts/create-v1")
    def create_draft_once(data: DraftCreationRequest,
                          x_voting_network_scope: Annotated[Revision | None, Header()] = None):
        try:
            return catalogue.create_draft_idempotent(data.draft, attempt=data.attempt, scope=x_voting_network_scope)
        except DraftConflict as error:
            raise HTTPException(status_code=409, detail=str(error)) from None

    @router.post("/drafts/resolve-v1")
    def resolve_draft_once(data: DraftCreationAttempt,
                           x_voting_network_scope: Annotated[Revision | None, Header()] = None):
        try:
            return catalogue.resolve_draft_creation(attempt=data.attempt, scope=x_voting_network_scope)
        except DraftConflict as error:
            raise HTTPException(status_code=409, detail=str(error)) from None

    @router.put("/drafts/{election_id}")
    def update_draft(election_id: Id, draft: HierarchyDraft, if_match: Annotated[Revision | None, Header()] = None):
        if if_match is None:
            raise HTTPException(status_code=428, detail="Open the latest draft before editing it.")
        try:
            return catalogue.save(draft, election_id, if_match)
        except DraftConflict as error:
            raise HTTPException(status_code=409, detail=str(error)) from None

    @router.post("/drafts/{election_id}/publish-lab")
    def publish_lab(election_id: Id, if_match: Annotated[Revision | None, Header()] = None):
        if if_match is None:
            raise HTTPException(status_code=428, detail="Open the latest draft before publishing it.")
        try:
            return catalogue.publish_lab(election_id, if_match)
        except DraftConflict as error:
            raise HTTPException(status_code=409, detail=str(error)) from None
        except OSError:
            raise HTTPException(status_code=503, detail="The synthetic draft could not be published. Retry the same draft.") from None

    return router
