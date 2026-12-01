"""Reproducible private utility maps; evaluator has an isolated grid oracle.

These are explicit synthetic agents, not fitted human preference models or MARL.
The 5% budget simplex is finite: its optimum is exact on that grid only.
"""
import math
import random

PROJECTS = ["Parks", "Transport", "Community spaces"]
GRID = [(a,b,100-a-b) for a in range(0,101,5) for b in range(0,101-a,5)]


def proposal_id(point):
    return "-".join(f"{int(x):03d}" for x in point)


def point_from_id(key):
    return tuple(int(x) for x in key.split('-'))


def nearest(point):
    return min(GRID, key=lambda x: (sum((a-b)**2 for a,b in zip(x,point)), x))


def profiles(seed, scenario):
    rng = random.Random(seed)
    ideals = [(70,20,10),(65,25,10),(15,70,15),(20,65,15),(20,20,60)]
    if scenario == "shared_priorities":
        ideals = [(45,35,20),(40,40,20),(35,45,20),(40,30,30),(30,40,30)]
    output = []
    for i, ideal in enumerate(ideals):
        ideal = nearest([v+rng.choice([-5,0,5]) for v in ideal])
        compromise = nearest([v+rng.choice([-5,0,5]) for v in (35,35,30)])
        amplitude = .85 if scenario != "hard_tradeoffs" else .35
        person = {"id": f"avatar-{i+1}", "name": ["Ada","Bruno","Cleo","Davi","Emi"][i],
                  "ideal": list(ideal), "compromise": list(compromise), "compromise_weight": amplitude,
                  "width": 15, "compromise_width": 24,
                  "floor_project": i%3, "floor": 15 if scenario != "hard_tradeoffs" else 30}
        person["opinion"] = (
            f"My preferred allocation is {describe(ideal)}. I can also support {describe(compromise)} "
            f"as a {'strong' if amplitude>.5 else 'reluctant'} compromise. "
            f"I object strongly when {PROJECTS[person['floor_project']]} receives less than {person['floor']}%. "
            "Small deviations are acceptable; large deviations lose my support.")
        output.append(person)
    return output


def describe(point):
    return ', '.join(f"{name} {amount}%" for name,amount in zip(PROJECTS,point))


def utility(profile, point):
    def bump(center, width):
        return math.exp(-sum((a-b)**2 for a,b in zip(point,center))/(2*width**2))
    value = max(bump(profile['ideal'],profile['width']),
                profile['compromise_weight']*bump(profile['compromise'],profile['compromise_width']))
    # A nonlinear aversion, rather than distance alone, makes minority constraints visible.
    if point[profile['floor_project']] < profile['floor']:
        value *= .25
    return value


def avatar_proposal(profile, previous, round_index):
    if previous is None:
        return max(GRID, key=lambda p: (utility(profile,p), tuple(-v for v in p)))
    # Each avatar sees only its own profile and the previous public outcome.
    weight = min(.8,.12*round_index)
    return max(GRID, key=lambda p: (utility(profile,p)-weight*sum(abs(a-b) for a,b in zip(p,previous))/100,
                                   tuple(-v for v in p)))


def candidate_pool(proposals, previous, critiques, round_index):
    """Mediator sees only submitted proposals, prior outcome and structured critiques."""
    pool = set(tuple(p) for p in proposals)
    if previous is not None:
        pool.add(tuple(previous))
        pool.add(nearest([sum(p[i] for p in proposals)/len(proposals) for i in range(3)]))
        for p in proposals:
            pool.add(nearest([(a+b)/2 for a,b in zip(p,previous)]))
        # Address each public critique with one bounded transfer, keeping dissent visible.
        for critique in critiques:
            if critique['satisfied']:
                continue
            index=critique['project_index']; candidate=list(previous)
            donor=max((j for j in range(3) if j!=index),key=lambda j:candidate[j])
            move=min(10,candidate[donor]);candidate[index]+=move;candidate[donor]-=move
            pool.add(nearest(candidate))
    return {proposal_id(p):list(p) for p in sorted(pool)}


def critique(profile, point):
    preferred = max(GRID, key=lambda p: utility(profile,p))
    index=max(range(3),key=lambda i:preferred[i]-point[i])
    satisfied=utility(profile,point)>=.65
    return {"avatar":profile['id'],"project_index":index,"satisfied":satisfied,
            "text": ("I can support this allocation." if satisfied else
                     f"Please consider more funding for {PROJECTS[index]}; my current support is limited.")}


def evaluate(profiles_, point, welfare):
    # This is evaluation-only. It never supplies proposals, critiques, or ballots.
    def welfare_at(p):
        values=[utility(profile,p) for profile in profiles_]
        return sum(values)/len(values) if welfare=='mean' else min(values)
    optimum=max(GRID,key=lambda p:(welfare_at(p),tuple(-v for v in p)))
    values=[utility(profile,point) for profile in profiles_]
    best=welfare_at(optimum);achieved=welfare_at(point)
    regrets=[max(utility(profile,p) for p in GRID)-u for profile,u in zip(profiles_,values)]
    return {"utilities":dict(zip((p['id'] for p in profiles_),values)),
            "mean_utility":sum(values)/len(values),"minimum_utility":min(values),
            "approval_fraction":sum(v>=.65 for v in values)/len(values),
            "max_regret":max(regrets),"welfare":welfare,"achieved":achieved,
            "oracle_value":best,"oracle_allocation":list(optimum),"oracle_gap":max(0,best-achieved),
            "grid_candidates":len(GRID)}
