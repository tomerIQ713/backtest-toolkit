#!/bin/bash
# compile -> (if ok) judge -> one-line summary + diag gross. Usage: bash research/agents/run_card.sh <id> [...]
for id in "$@"; do
  c=$(node research/agents/judge.mjs compile $id 2>&1 | tr -d '\n')
  if ! echo "$c" | grep -q '"ok": true'; then echo "$id COMPILE: $c" | cut -c1-600; continue; fi
  node research/agents/judge.mjs judge $id > research/agents/state/report_$id.json 2>&1
  python research/agents/summarize.py $id 2>&1 | cut -c1-420
  node -e "const r=require('./research/agents/state/report_$id.json').discovery;console.log('   meanBp',r.meanBp.toFixed(1),'| baselinePF',r.baselinePF?.toFixed(2),'| nbPF',JSON.stringify(r.nbPF.map(x=>x.pf)))" 2>&1 | cut -c1-300
  node research/agents/judge.mjs diag $id 2>/dev/null | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{try{console.log('   gross',JSON.stringify(JSON.parse(d).gross))}catch(e){}})"
done
