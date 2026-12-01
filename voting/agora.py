"""Synthetic avatar deliberation, with Jev as an optional preference evaluator."""
from concurrent.futures import ThreadPoolExecutor
from threading import RLock
from time import perf_counter
from typing import Literal
from uuid import uuid4

from pydantic import Field

from . import jev, synthetic as sim
from .models import Contract, BudgetNode, ElectionDraft
from .social_choice import schulze
from .storage import read_json, write_json


AGORA_BUDGET_BRANCHES = (
    ('Parks', 'Green spaces', ('Community gardens', 'Pocket parks')),
    ('Transport', 'Transit network', ('Bus lanes', 'Transit hubs')),
    ('Community spaces', 'Civic facilities', ('Libraries', 'Community centers')),
)


def proposal_budget(point):
    """Build a reviewable proposal with a sibling-safe, four-level budget tree."""
    children = []
    allocations = {}
    for share, (project, category, leaves) in zip(point, AGORA_BUDGET_BRANCHES):
        leaf_nodes = [BudgetNode(name=name) for name in leaves]
        category_node = BudgetNode(name=category, children=leaf_nodes)
        project_node = BudgetNode(name=project, children=[category_node])
        children.append(project_node)
        allocations[project_node.id] = share
        allocations[category_node.id] = 100
        allocations.update({leaf.id: 100 / len(leaf_nodes) for leaf in leaf_nodes})
    return BudgetNode(name='Community budget', children=children), allocations


class NewAgora(Contract):
    seed: int = Field(default=7, ge=0, le=1000000)
    scenario: Literal['different_priorities','shared_priorities','hard_tradeoffs'] = 'different_priorities'
    mode: Literal['synthetic','jev'] = 'synthetic'
    welfare: Literal['mean','maximin'] = 'mean'
    max_rounds: int = Field(default=8,ge=2,le=12)


class NextRound(Contract):
    confirm_uncertain: bool = False


class Agora:
    def __init__(self, directory, scorer=None):
        self.directory=directory
        self.lock=RLock()
        self.scorer=scorer or jev.score_candidates

    def path(self, id):
        return self.directory/f'{id}.json'

    def save(self, session):
        write_json(self.path(session['id']),session,private=True)

    def load(self,id):
        try:
            return read_json(self.path(id))
        except FileNotFoundError:
            raise LookupError('Agora session not found') from None

    def create(self, request):
        if request.mode=='jev' and not jev.api_key():
            raise ValueError('Configure TYPESAFE_API_KEY in .env to use live Jev. Synthetic mode is available now.')
        session={'id':uuid4().hex,'settings':request.model_dump(),
                 'profiles':sim.profiles(request.seed,request.scenario),'rounds':[],
                 'pending':None,'status':'ready','approved':False}
        self.save(session)
        return self.view(session)

    def view(self, session):
        return {key:value for key,value in session.items() if key!='profiles'} | {
            'avatars':[{'id':p['id'],'name':p['name'],'opinion':p['opinion']} for p in session['profiles']],
            'synthetic':True,'projects':sim.PROJECTS,
            'disclosure':'All personas are synthetic. The mediator sees proposals, rankings and critiques; benchmark metrics are computed separately. Jev mode sends each synthetic opinion to TypeSafe.',
        }

    def next(self,id, request):
        with self.lock:
            session=self.load(id)
            if session['status'] in ('finished','approved'):
                raise ValueError('This session is finished. Start a new session to run another experiment.')
            pending=session['pending']
            if pending:
                if not request.confirm_uncertain:
                    return self.view(session)
                pending['human_confirmed_uncertainty']=True
            else:
                number=len(session['rounds'])
                last=session['rounds'][-1] if number else None
                previous=last['allocation'] if last else None
                proposals=[sim.avatar_proposal(p,previous,number) for p in session['profiles']]
                candidates=sim.candidate_pool(proposals,previous,last['critiques'] if last else [],number)
                def score(profile):
                    if session['settings']['mode']=='synthetic':
                        scores={key:sim.utility(profile,p) for key,p in candidates.items()}
                        return {'scores':scores,'details':{},'model':'exact-synthetic-utility','usage':{}}
                    own_critique=next((c['text'] for c in (last['critiques'] if last else []) if c['avatar']==profile['id']),None)
                    return self.scorer(profile['opinion'],candidates,own_critique)
                # One independent private-persona context per call, not one pooled profile request.
                started = perf_counter()
                with ThreadPoolExecutor(max_workers=5) as executor:
                    scored=list(executor.map(score,session['profiles']))
                scoring_seconds = perf_counter() - started
                uncertain=[{'avatar':p['id'],'candidate':key,'confidence':value['confidence']}
                    for p,result in zip(session['profiles'],scored) for key,value in result['details'].items()
                    if value['confidence']<.35]
                pending={'number':number+1,'candidates':candidates,'scored':scored,
                         'uncertain':uncertain,'human_confirmed_uncertainty':False,
                         'scoring_seconds':scoring_seconds}
                if uncertain:
                    session.update(pending=pending,status='needs_review')
                    self.save(session)
                    return self.view(session)
            # No benchmark oracle is consulted until the public election is complete.
            candidates=pending['candidates'];scored=pending['scored']
            election=schulze(candidates,[r['scores'] for r in scored])
            winner=election['winner'];allocation=candidates[winner]
            critiques=[sim.critique(profile,allocation) for profile in session['profiles']]
            metrics=sim.evaluate(session['profiles'],allocation,session['settings']['welfare'])
            errors=[abs(result['scores'][key]-sim.utility(profile,p)) for profile,result in zip(session['profiles'],scored) for key,p in candidates.items()]
            metrics['preference_mae']=sum(errors)/len(errors)
            ballots=[{'avatar':profile['id'],'scores':result['scores'],'details':result['details'],
                      'ranking':sorted(candidates,key=lambda k:(-result['scores'][k],k)),
                      'model':result['model'],'usage':result['usage']}
                     for profile,result in zip(session['profiles'],scored)]
            round_={**pending,'scored':None,'allocation':allocation,'winner':winner,
                    'election':election,'ballots':ballots,'critiques':critiques,'metrics':metrics,
                    'statement':f"We propose {sim.describe(allocation)}. "
                      + ("All synthetic participants meet the declared support threshold." if metrics['approval_fraction']==1 else
                         "Reservations remain: "+' '.join(f"{c['avatar']}: {c['text']}" for c in critiques if not c['satisfied']))}
            round_.pop('scored')
            session['rounds'].append(round_)
            stable=len(session['rounds'])>=3 and len({r['winner'] for r in session['rounds'][-3:]})==1
            finished=stable or len(session['rounds'])>=session['settings']['max_rounds']
            session.update(pending=None,status='finished' if finished else 'ready',
                           stop_reason='Unchanged outcome for three rounds (not a proof of equilibrium)' if stable else
                           'Round limit reached' if finished else None)
            self.save(session)
            return self.view(session)

    def approve(self,id):
        with self.lock:
            session=self.load(id)
            if not session['rounds'] or session['pending']:
                raise ValueError('Complete a round and resolve uncertainty before reviewing a proposal')
            point=session['rounds'][-1]['allocation']
            tree, allocations = proposal_budget(point)
            draft=ElectionDraft(kind='budget',question='How should we allocate our community budget?',budget=tree,
                description='Draft reviewed from the synthetic Agora experiment. '+sim.describe(point)+'. No votes have been cast.')
            session.update(approved=True,status='approved');self.save(session)
            return {'draft':draft.model_dump(),'allocations':allocations,
                    'message':'Proposal copied to a draft. Review it before creating an election; no ballot was submitted.'}
