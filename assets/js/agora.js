import {budgetExplorer} from './budget-explorer.js';
const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
const button=(text,fn,cls)=>{const n=el('button',text,cls);n.type='button';n.onclick=fn;return n;};
const percent=n=>`${(n*100).toFixed(1)}%`;

function proposalTree() {
  let nextId = 0;
  const node = (name, children = []) => ({
    id: String(++nextId).padStart(32, '0'), name, children,
  });
  return node('Shared budget', [
    node('Parks', [node('Green spaces', [node('Community gardens'), node('Pocket parks')])]),
    node('Transport', [node('Transit network', [node('Bus lanes'), node('Transit hubs')])]),
    node('Community spaces', [node('Civic facilities', [node('Libraries'), node('Community centers')])]),
  ]);
}

function proposalAllocations(tree, rootShares) {
  const allocations = {};
  const assign = parent => parent.children.forEach((child, index) => {
    allocations[child.id] = parent === tree ? rootShares[index] : 100 / parent.children.length;
    assign(child);
  });
  assign(tree);
  return allocations;
}

export function mountAgora(container,api) {
  let session, running=false, busy=false, selectedRound=null;
  const storageKey='common-ground-agora-session';
  function remember(){try{sessionStorage.setItem(storageKey,session.id);}catch{/* Storage may be disabled. */}}
  const intro=el('div',undefined,'agora-intro');
  intro.append(el('div','✺','mediator-avatar'),el('div'));
  intro.lastChild.append(el('p','THE AGORA · SYNTHETIC RESEARCH MVP','eyebrow'),el('h2','Let your avatar find common ground.'),el('p','Five different priorities. One shared budget. Watch proposals, rankings, and critiques evolve—then decide whether to use the recommendation.'));
  container.append(intro);
  const settings=el('div',undefined,'agora-settings');
  function select(label,options) {const wrapper=el('label',label),node=el('select');options.forEach(([value,name])=>{const option=el('option',name);option.value=value;node.append(option);});wrapper.append(node);settings.append(wrapper);return node;}
  const scenario=select('Community',[['different_priorities','Different priorities'],['shared_priorities','Shared priorities'],['hard_tradeoffs','Hard tradeoffs']]);
  const mode=select('Avatar evaluator',[['synthetic','Exact synthetic preferences'],['jev','Jev · live preference estimates']]);
  const welfare=select('Ground-truth benchmark',[['mean','Mean satisfaction'],['maximin','Least-satisfied participant']]);
  const seedLabel=el('label','Seed'),seed=el('input');seed.type='number';seed.min='0';seed.max='1000000';seed.value='7';seedLabel.append(seed);settings.append(seedLabel);container.append(settings);
  const roundsLabel=el('label','Round limit (max 12)'),rounds=el('input');rounds.type='number';rounds.min='2';rounds.max='12';rounds.value='8';roundsLabel.append(rounds);settings.append(roundsLabel);
  const keyStatus=el('p','Checking Jev configuration…','status');container.append(keyStatus);
  async function checkKey(){try{const s=await api('/api/agora/status');keyStatus.textContent=s.jev_configured?'Jev is configured. Live mode sends only these synthetic personas and proposals to TypeSafe.':'Jev is not configured yet. Paste TYPESAFE_API_KEY in syftbox-voting/.env and save; synthetic mode works without a key.';}catch(e){keyStatus.textContent=e.message;}}
  container.append(button('Refresh Jev status',checkKey));
  const controls=el('div',undefined,'agora-controls'),message=el('p','','status');message.setAttribute('role','status');
  const start=button('Start a new experiment',()=>perform(async()=>{session=await api('/api/agora','POST',{seed:Number(seed.value),scenario:scenario.value,mode:mode.value,welfare:welfare.value,max_rounds:Number(rounds.value)});remember();selectedRound=null;draw();}),'primary');
  const step=button('Next round',()=>perform(()=>advance(false)));
  const run=button('Run rounds',async()=>{if(running){running=false;updateControls();return;}running=true;updateControls();while(running&&session?.status==='ready'){await perform(()=>advance(false));if(session?.status!=='ready')running=false;}running=false;updateControls();});
  const approve=button('Review latest proposal as a budget draft',()=>perform(async()=>{const result=await api(`/api/agora/${session.id}/approve`,'POST');session.status='approved';session.approved=true;draw();document.dispatchEvent(new CustomEvent('agora-proposal',{detail:result}));}));
  controls.append(start,step,run,approve);container.append(controls,message);
  const body=el('div',undefined,'agora-body');container.append(body);
  async function perform(fn){if(busy)return;busy=true;message.className='status';message.textContent='Working…';updateControls();try{await fn();message.textContent=session?.pending?'Paused for uncertainty review.':session?.status==='approved'?'Proposal copied for review; no ballot submitted.':session?.rounds.length?(session.settings.mode==='jev'?'Live Jev response received. Estimates remain subject to review.':'Synthetic round evaluated against the declared utility functions.'):'Experiment ready. Choose Next round or Run rounds.';}catch(e){running=false;message.textContent=e.message;message.className='error';}finally{busy=false;updateControls();}}
  async function advance(confirm){session=await api(`/api/agora/${session.id}/next`,'POST',{confirm_uncertain:confirm});selectedRound=null;draw();}
  function updateControls(){start.disabled=busy||running;step.disabled=busy||running||session?.status!=='ready';run.disabled=(!running&&busy)||session?.status!=='ready';run.textContent=running?'Pause after this round':'Run rounds';approve.disabled=busy||running||!session?.rounds.length||!!session?.pending;}
  function draw(){
    body.querySelectorAll('.budget-explorer').forEach(n=>n.dispose?.());body.replaceChildren();updateControls();if(!session){body.append(el('p','Start with a reproducible synthetic community. No real election is created and no ballot is submitted.','agora-empty'));return;}
    const badges=el('div',undefined,'agora-badges');badges.append(el('span',session.settings.mode==='jev'?'LIVE JEV':'SYNTHETIC · NO AI CALLS','badge'),el('span',`Seed ${session.settings.seed} · ${session.settings.scenario.replaceAll('_',' ')} · up to ${session.settings.max_rounds} rounds`,'status'));body.append(badges);
    const avatars=el('div',undefined,'avatar-row');session.avatars.forEach((person,i)=>{const d=el('details',undefined,'avatar-card'),summary=el('summary');summary.append(el('span',person.name[0],'avatar-icon'),el('strong',person.name),el('small',`Private persona ${i+1}`));d.append(summary,el('p',person.opinion));avatars.append(d);});body.append(avatars);
    body.append(el('p','Evaluator view: you can inspect the synthetic personas. Each avatar receives only its own profile; the mediator receives proposals, rankings, and critiques. The grid optimum is never an agent input.','status'));
    if(session.pending){const panel=el('aside',undefined,'review-panel');panel.append(el('h3','Some estimates need your review'),el('p',`${session.pending.uncertain.length} candidate ratings have confidence below 0.35. This exploratory threshold is not calibrated on real participants. No round has been finalized.`));
      const list=el('ul');session.pending.uncertain.slice(0,8).forEach(item=>list.append(el('li',`${item.avatar} · ${item.candidate} · confidence ${item.confidence.toFixed(2)}`)));panel.append(list,button('Continue this synthetic round with uncertainty recorded',()=>perform(()=>advance(true))));body.append(panel);
      const details=el('details',undefined,'round-audit');details.append(el('summary','Inspect pending proposals and score distributions'),el('pre',JSON.stringify({candidates:session.pending.candidates,avatar_estimates:session.pending.scored},null,2)));panel.append(details);
    }
    if(!session.rounds.length){body.append(el('p',session.pending?'Round 1 is awaiting review. No outcome has been selected.':'Ready for round 1: each avatar will propose its preferred allocation.','agora-empty'));return;}
    const index=selectedRound??session.rounds.length-1,round=session.rounds[index],metrics=round.metrics;
    const history=el('div',undefined,'round-history');session.rounds.forEach((r,i)=>{const b=button(`Round ${r.number}`,()=>{selectedRound=i;draw();});b.setAttribute('aria-pressed',String(i===index));history.append(b);});body.append(history);
    const layout=el('div',undefined,'agora-round'),proposal=el('div',undefined,'agora-proposal');
    proposal.append(el('p',`ROUND ${round.number} · SCHULZE WINNER`,'eyebrow'),el('h3','A proposal, with room for dissent.'),el('p',round.statement));
    const tree=proposalTree();
    const values=proposalAllocations(tree,round.allocation);
    proposal.append(budgetExplorer({tree,total:100000,currency:'USD',values,api,readOnly:true}));layout.append(proposal);
    const stats=el('div',undefined,'agora-metrics');
    const tiles=[['Mean satisfaction',percent(metrics.mean_utility)],['Least satisfied',percent(metrics.minimum_utility)],['Approval ≥ 65%',percent(metrics.approval_fraction)],['Gap to grid optimum',percent(metrics.oracle_gap)],['Preference error (MAE)',percent(metrics.preference_mae)],['Maximum regret',percent(metrics.max_regret)]];
    tiles.forEach(([name,value])=>{const tile=el('div',undefined,'metric-tile');tile.append(el('small',name),el('strong',value));stats.append(tile);});layout.append(stats);body.append(layout);
    const first=session.rounds[0].metrics;body.append(el('p',`Compared with round 1: ${(100*(metrics.mean_utility-first.mean_utility)).toFixed(1)} percentage points in mean satisfaction. Oracle benchmark: ${metrics.welfare}, ${metrics.grid_candidates} allocations on a 5% grid. Optimum ${metrics.oracle_allocation.join(' / ')}; score ${percent(metrics.oracle_value)}. This is not a continuous optimum or evidence about real people.`,'benchmark-note'));
    const critiqueBox=el('div',undefined,'critique-grid');round.critiques.forEach(c=>{const note=el('div',undefined,`critique ${c.satisfied?'supported':'dissent'}`);note.append(el('strong',session.avatars.find(a=>a.id===c.avatar).name),el('p',c.text));critiqueBox.append(note);});body.append(el('h3','What each avatar asks for next'),critiqueBox);
    const audit=el('details',undefined,'round-audit');audit.append(el('summary','Inspect rankings, model provenance, and pairwise election'));
    const usage=round.ballots.reduce((sum,b)=>({input:sum.input+(Number(b.usage?.input_tokens)||0),output:sum.output+(Number(b.usage?.output_tokens)||0)}),{input:0,output:0});
    audit.append(el('p',`${round.ballots.length} avatar evaluations · ${Object.keys(round.candidates).length} candidates · ${usage.input} input / ${usage.output} output tokens${round.scoring_seconds!==undefined?` · ${round.scoring_seconds.toFixed(2)}s scoring time`:''}. Review waiting time is excluded.`));
    const table=el('table'),header=el('tr');['Avatar','Ranking (Parks / Transport / Spaces)','Evaluator'].forEach(t=>header.append(el('th',t)));table.append(header);
    round.ballots.forEach(ballot=>{const row=el('tr');row.append(el('td',ballot.avatar),el('td',ballot.ranking.join(' → ')),el('td',ballot.model));table.append(row);});audit.append(table,el('p',`${round.election.ties.length} Schulze co-winner(s). ${round.election.tie_break}.`));
    const raw=el('pre',JSON.stringify({pairwise:round.election.pairwise,strongest_paths:round.election.strongest_paths,uncertainty:round.uncertain,human_confirmed_uncertainty:round.human_confirmed_uncertainty,ballots:round.ballots},null,2));audit.append(raw);body.append(audit);
    if(session.stop_reason)body.append(el('p',session.stop_reason+'. A stable outcome is not necessarily consensus.','status'));
    if(session.approved)body.append(el('p','Proposal reviewed and copied to the budget draft. No election or ballot was submitted automatically.','status'));
  }
  async function restore(){
    let id;try{id=sessionStorage.getItem(storageKey);}catch{return;}
    if(!id)return;
    busy=true;updateControls();
    try{session=await api(`/api/agora/${id}`);seed.value=session.settings.seed;scenario.value=session.settings.scenario;mode.value=session.settings.mode;welfare.value=session.settings.welfare;rounds.value=session.settings.max_rounds;draw();message.textContent='Restored your experiment. No new AI requests were made.';}
    catch{try{sessionStorage.removeItem(storageKey);}catch{/* Storage may be disabled. */}}
    finally{busy=false;updateControls();}
  }
  draw();checkKey();restore();
}
