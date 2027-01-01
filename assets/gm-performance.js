
/** Fish Tank GM Performance Index v1. Read-only; derived from completed ESPN weeks. */
const finite = x => typeof x === "number" && Number.isFinite(x);
const key = (id,w) => String(id)+":"+Number(w);
const sum = a => a.reduce((s,x)=>s+x,0);
const median = a => {const b=a.slice().sort((x,y)=>x-y);return b.length?(b[(b.length-1)>>1]+b[b.length>>1])/2:null;};
const norm = x=>String(x??"").trim().toLowerCase();
const weights={draft:35,acq:40,lineup:25};
const percentRank=(rows,k,r)=>{const v=r[k],less=rows.filter(x=>x[k]<v-1e-8).length,equal=rows.filter(x=>Math.abs(x[k]-v)<1e-8).length;return rows.length>1?100*(less+(equal-1)/2)/(rows.length-1):50;};
export function calculateGM(live,drafts=live?.drafts||[]) {
 const games=(live?.games||[]).filter(g=>String(g.status).toUpperCase()==="FINAL"&&finite(g.as)&&finite(g.bs));
 const teams=(live?.standings||[]).map(s=>{const g=games.find(g=>g.a===s.ownerId||g.b===s.ownerId);return {...s,id:g?.a===s.ownerId?g.aTeamId:g?.bTeamId};});
 if(teams.length<2||teams.some(t=>t.id==null)||new Set(teams.map(t=>t.id)).size!==teams.length)return {rows:[],weeks:[],reason:"Team mapping unavailable."};
 const picks=(drafts||[]).filter(p=>Number(p.season)===Number(live.season));
 const picksByTeam=new Map(teams.map(t=>[t.id,picks.filter(p=>norm(p.manager)===norm(t.manager))]));
 if(teams.some(t=>!picksByTeam.get(t.id).length)||picks.some(p=>p.playerId==null)||new Set(picks.map(p=>String(p.playerId))).size!==picks.length)return {rows:[],weeks:[],reason:"Verified draft player IDs are unavailable."};
 const rosters=new Map((live?.advanced?.rosters||[]).map(r=>[key(r.teamId,r.week),r]));
 const regrets=new Map((live?.advanced?.lineupRegret||[]).map(r=>[key(r.teamId,r.week),r]));
 const weekGames=new Map();for(const g of games){const w=Number(g.week);if(!weekGames.has(w))weekGames.set(w,[]);weekGames.get(w).push(g);}
 const weeks=[...weekGames.keys()].sort((a,b)=>a-b).filter(w=>teams.every(t=>{
   const r=rosters.get(key(t.id,w)),l=regrets.get(key(t.id,w));
   const g=weekGames.get(w).find(g=>g.aTeamId===t.id||g.bTeamId===t.id);
   return g&&Array.isArray(r?.players)&&r.players.every(p=>finite(p.points))&&l?.available!==false&&finite(l?.actual)&&finite(l?.optimal)&&l.optimal>=l.actual-0.05&&Math.abs(sum(r.players.filter(p=>p.status==="STARTER").map(p=>p.points))-(g.aTeamId===t.id?g.as:g.bs))<0.05;
 }));
 if(!weeks.length)return {rows:[],weeks,reason:"No complete, reconciled league-wide scoring weeks."};
 const playerPoints=new Map(),benchmarks=new Map();
 for(const w of weeks){
   const all=teams.flatMap(t=>rosters.get(key(t.id,w)).players);
   const seen=new Map();for(const p of all){const id=String(p.playerId);if(!seen.has(id))seen.set(id,p.points);}
   for(const [id,pts] of seen)playerPoints.set(id,(playerPoints.get(id)||0)+pts);
   const slots=[...new Set(all.filter(p=>p.status==="STARTER").map(p=>p.lineupSlotId))];
   for(const slot of slots){
      const pool=all.filter(p=>p.status==="BENCH"&&p.eligibleSlots?.includes(slot)).map(p=>p.points);
      const starters=all.filter(p=>p.status==="STARTER"&&p.lineupSlotId===slot).map(p=>p.points).sort((a,b)=>a-b);
      // No eligible bench: lower-quartile starter benchmark, not an invented free agent.
      benchmarks.set(key(slot,w),median(pool)??starters[Math.floor((starters.length-1)*0.25)]);
   }
 }
 const roundPools=new Map();
 for(const p of picks){let pts=playerPoints.get(String(p.playerId))||0;const round=Number(p.round);if(!roundPools.has(round))roundPools.set(round,[]);roundPools.get(round).push(pts);}
 const roundAvg=new Map([...roundPools].map(([r,ps])=>[r,sum(ps)/ps.length]));
 const tx=live?.transactions||{},pickup=tx.pickupLeaderboard||[];
 const rows=teams.map(t=>{
   const own=picksByTeam.get(t.id),ids=new Set(own.map(p=>String(p.playerId)));
   const draftPoints=sum(own.map(p=>playerPoints.get(String(p.playerId))||0));
   const draft=draftPoints-sum(own.map(p=>roundAvg.get(Number(p.round))||0));
   let acquired=0, draftedStarter=0, acq=0, actual=0,optimal=0,assistedWins=0,starts=0;
   for(const w of weeks){
      const r=rosters.get(key(t.id,w)),l=regrets.get(key(t.id,w)),g=weekGames.get(w).find(g=>g.aTeamId===t.id||g.bTeamId===t.id);
      const mine=g.aTeamId===t.id?g.as:g.bs,opp=g.aTeamId===t.id?g.bs:g.as;
      let weekValue=0;
      for(const p of r.players.filter(p=>p.status==="STARTER")){
         if(ids.has(String(p.playerId))){draftedStarter+=p.points;continue;}
         acquired+=p.points;starts++;const base=benchmarks.get(key(p.lineupSlotId,w));
         if(finite(base))weekValue+=p.points-base;
      }
      acq+=weekValue;actual+=l.actual;optimal+=l.optimal;
      if(mine>opp&&mine-weekValue<=opp)assistedWins++;
   }
   const verified=pickup.filter(p=>String(p.teamId)===String(t.id));
   const observed=(k)=>verified.some(p=>finite(p[k]))?sum(verified.filter(p=>finite(p[k])).map(p=>p[k])):null;
   return {id:t.id,team:String(t.team??t.manager).trim(),manager:t.manager,draft,draftPoints,draftedStarter,acq,acquired,starts,lineup:optimal>0?100*actual/optimal:0,actual,optimal,assistedWins,waiverPoints:observed("starterPoints"),faab:observed("faab")};
 });
 for(const r of rows){r.draftRank=percentRank(rows,"draft",r);r.acqRank=percentRank(rows,"acq",r);r.lineupRank=percentRank(rows,"lineup",r);r.score=(weights.draft*r.draftRank+weights.acq*r.acqRank+weights.lineup*r.lineupRank)/100;}
 rows.sort((a,b)=>b.score-a.score||b.acq-a.acq||b.draft-a.draft||a.manager.localeCompare(b.manager));
 return {rows,weeks,coverage:tx.coverage?.status||"unknown",excludedWeeks:[...weekGames.keys()].filter(w=>!weeks.includes(w)),weights};
}
export function GMPerformance({live,drafts,jsx}) {
 const {jsx:h,jsxs,Fragment}=jsx, data=calculateGM(live,drafts),fmt=(v,n=1)=>v==null?"—":v.toLocaleString(undefined,{minimumFractionDigits:n,maximumFractionDigits:n}),signed=v=>(v>0?"+":"")+fmt(v);
 const th=(s)=>h("th",{children:s},s),td=(s)=>h("td",{children:s});
 const section=(title,content)=>jsxs("article",{className:"transactions-panel",children:[h("h3",{children:title}),content]});
 return jsxs("section",{className:"page gm-page",children:[
   h("div",{className:"page-title",children:jsxs("div",{children:[h("p",{className:"eyebrow",children:"FRONT OFFICE RECEIPTS"}),h("h1",{children:"GM Performance Index"}),h("p",{children:"Who drafted well, found value in-season, and set the best lineups?"})]})}),
   !data.rows.length?h("article",{className:"empty",children:data.reason}):jsxs(Fragment,{children:[
    h("p",{className:"coverage-note",children:live.season+" · "+data.weeks.length+" completed, league-wide reconciled weeks ("+data.weeks.join(", ")+"). "+(data.excludedWeeks.length?"Excluded incomplete weeks: "+data.excludedWeeks.join(", ")+". ":"")+"Transactions: "+data.coverage+". Index uses roster evidence instead of incomplete transaction logs."}),
    jsxs("section",{className:"cards live-highlights",children:[
      section("Current GM leader",jsxs("div",{children:[h("h2",{children:data.rows[0].team}),h("p",{children:fmt(data.rows[0].score)+" / 100 · "+data.rows[0].manager})]})),
      section("Best draft",jsxs("div",{children:[h("h2",{children:[...data.rows].sort((a,b)=>b.draft-a.draft)[0].team}),h("p",{children:"Observed draft production above same-round average"})]})),
      section("Best acquisitions",jsxs("div",{children:[h("h2",{children:[...data.rows].sort((a,b)=>b.acq-a.acq)[0].team}),h("p",{children:"Non-original starter points above replacement proxy"})]}))
    ]}),
    h("div",{className:"table-card table-scroll",children:jsxs("table",{children:[
      h("thead",{children:h("tr",{children:["Rank","Team / manager","GM index","Draft value (35%)","Acq. value (40%)","Lineup eff. (25%)","Draft starters","Acquired starters","Waiver pts*","FAAB*","Model wins"].map(th)})}),
      h("tbody",{children:data.rows.map((r,i)=>jsxs("tr",{children:[
         td(i+1),jsxs("td",{children:[h("b",{children:r.team}),h("small",{children:r.manager})]}),td(h("strong",{children:fmt(r.score)})),td(signed(r.draft)),td(signed(r.acq)),td(fmt(r.lineup,1)+"%"),td(fmt(r.draftedStarter)),td(fmt(r.acquired)),td(fmt(r.waiverPoints)),td(r.faab==null?"—":"$"+fmt(r.faab,0)),td(r.assistedWins)
      ]},r.id))})
    ]})}),
    section("How the index works",jsxs("div",{children:[
      h("p",{children:"GM index = 35% draft + 40% acquisitions + 25% lineup. Each component is converted to a league percentile (top = 100, bottom = 0; ties share average rank), then weighted. Scores compare managers within this season, not across seasons."}),
      h("p",{children:"Draft value: observed points from your original draft picks while rostered anywhere in the league, including bench and after trades, minus the average observed points for each pick's round. Unrostered weeks are unobserved, not official season totals."}),
      h("p",{children:"Acquisition value: points from starters you did not originally draft, minus the same week's median eligible league bench score for each slot (lower-quartile starter score when no eligible bench exists). Includes waivers, free agency and trades; no separate trade grade with incomplete records. Reacquired original picks remain classified as drafted."}),
      h("p",{children:"Lineup efficiency: sum of actual points divided by sum of legal optimal points. All components use the same fully reconciled final weeks, excluding live scoring."}),
      h("p",{children:"Model wins: actual wins that would become losses or ties if non-original starters were replaced by the benchmark. A descriptive counterfactual, not guaranteed wins caused by waivers."}),
      h("p",{children:"*Waiver points and FAAB are observed transaction-leaderboard figures only, not ranked components; incomplete data may understate totals. They use the transaction feed's own scoring window. — means unavailable. No true waiver-only wins or trade grades until full transaction coverage."})
    ]}))
   ]})
 ]});
}
