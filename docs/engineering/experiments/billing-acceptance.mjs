import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { Actor } from 'apify';

assert.equal(process.env.APIFY_IS_AT_HOME, undefined);
assert.equal(Actor.isAtHome(), false);
assert.equal(process.env.APIFY_TOKEN, undefined);
assert.equal(process.env.ACTOR_TEST_PAY_PER_EVENT, '1');
assert.ok(process.env.APIFY_LOCAL_STORAGE_DIR, 'Use run-local.sh to provide isolated storage');
const statePath=process.env.PPE_FIXTURE_STATE;
assert.ok(statePath, 'Use run-local.sh to provide the fixture ledger path');
await Actor.init();
const ds=await Actor.openDataset();
const ledger={
  async get(){try{return JSON.parse(await readFile(statePath,'utf8'));}catch(e){if(e.code==='ENOENT')return {};throw e;}},
  async save(data){const tmp=statePath+'.'+randomUUID();await writeFile(tmp,JSON.stringify(data),{flag:'wx',mode:0o600});await rename(tmp,statePath);},
};
const stableKey=(run,id)=>createHash('sha256').update(JSON.stringify([run,id,'static-page-read'])).digest('hex');
const fixtureRun='local-ppe-acceptance-4';
function engine({charge,publish,lookup}){
  return async function process(id,{budget,stage='start'}={}){
    const data=await ledger.get();
    const r=data[id]??{key:stableKey(fixtureRun,id),state:'new'};
    const update=async state=>{r.state=state;data[id]=r;await ledger.save(data);return state;};
    if(r.state==='published')return r.state;
    if(r.state==='charging'||r.state==='uncertain'){
      if(stage!=='reconcile'||await lookup(r.key)!=='confirmed')return update('uncertain');
      await update('charged');
    }
    if(r.state==='new'||r.state==='skipped-budget'){
      if(!Number.isSafeInteger(budget)||budget<1)return update('skipped-budget');
      const reserved=Object.values(data).filter(x=>['charging','uncertain','charged','published'].includes(x.state)).length;
      if(reserved>=budget)return update('skipped-budget');
      await update('charging');
      try{
        if(await charge(r.key)!==1)return update('uncertain');
      }catch{return update('uncertain');}
      await update('charged');
    }
    if(r.state==='charged'){
      // The real dataset API lacks a unique key. This harness scans before insert and
      // assumes a single writer so it can isolate replay behavior, not distributed safety.
      try{await publish(id);}catch{return r.state;}
      return update('published');
    }
    throw Error('invalid fixture state');
  };
}
const charges=new Map(), publishCalls=new Map();
const charge=async key=>{
  charges.set(key,(charges.get(key)??0)+1);
  const r=await Actor.charge({eventName:'static-page-read',count:1,idempotencyKey:key});
  return r.chargedCount;
};
const log=async()=> (await (await Actor.openDataset('charging-log')).getData()).items.filter(x=>x.eventName==='static-page-read');
const lookup=async key=>(await log()).some(x=>x.idempotencyKey===key)?'confirmed':'unknown';
const publish=async id=>{
  publishCalls.set(id,(publishCalls.get(id)??0)+1);
  if(!(await ds.getData()).items.some(x=>x.id===id))await ds.pushData({id});
};
const normal=engine({charge,publish,lookup});
const results={};
results.zero=await normal('zero',{budget:0});
assert.equal(results.zero,'skipped-budget');
assert.equal(charges.size,0);
let failures=0;
const outputFailed=engine({charge,publish:async id=>{if(failures++===0)throw Error('synthetic write error before commit');return publish(id);},lookup});
results.chargedWriteFailed=await outputFailed('retry-output',{budget:5});
assert.equal(results.chargedWriteFailed,'charged');
results.resumeAfterReload=await normal('retry-output',{budget:0});
assert.equal(results.resumeAfterReload,'published');
let lost=false;
const uncertain=engine({charge:async key=>{
  const n=await charge(key);
  if(!lost){lost=true;throw Error('synthetic missing provider acknowledgment');}
  return n;
},publish,lookup});
results.uncertain=await uncertain('unknown-charge',{budget:5});
results.ordinaryRetry=await normal('unknown-charge',{budget:5});
assert.equal(results.uncertain,'uncertain');
assert.equal(results.ordinaryRetry,'uncertain');
assert.equal(publishCalls.has('unknown-charge'),false);
results.reconciled=await normal('unknown-charge',{budget:5,stage:'reconcile'});
assert.equal(results.reconciled,'published');

const failBeforeCharge=engine({charge:async()=>{throw Error('synthetic disconnected before charge');},publish,lookup});
results.unresolved=await failBeforeCharge('missing-confirmation',{budget:5});
results.unresolvedReplay=await normal('missing-confirmation',{budget:5,stage:'reconcile'});
assert.equal(results.unresolvedReplay,'uncertain');
assert.equal(charges.has(stableKey(fixtureRun,'missing-confirmation')),false);

const lostWriteAck=engine({charge,publish:async id=>{await publish(id);throw Error('synthetic missing dataset acknowledgment');},lookup});
results.outputAckLost=await lostWriteAck('lost-output-ack',{budget:5});
results.outputMerged=await normal('lost-output-ack',{budget:5});
assert.equal(results.outputAckLost,'charged');
assert.equal(results.outputMerged,'published');
results.publishedReplay=await normal('lost-output-ack',{budget:5});
assert.equal(results.publishedReplay,'published');
results.limitWithPending=await normal('no-budget-left',{budget:4});
assert.equal(results.limitWithPending,'skipped-budget');

const rows=(await ds.getData()).items;
assert.deepEqual(rows.map(x=>x.id),['retry-output','unknown-charge','lost-output-ack']);
assert.equal(charges.size,3);
assert.ok([...charges.values()].every(n=>n===1));
assert.equal((await log()).length,3);
assert.equal(Object.keys(await ledger.get()).length,6);
console.log(JSON.stringify({runtime:process.version,sdk:'4.0.0',results,actualChargeInvocations:[...charges.values()].reduce((a,b)=>a+b),simulatedChargeRows:(await log()).length,datasetRows:rows.map(r=>r.id),writerModel:'single process/sequential; ledger reloaded from disk on each operation'},null,2));
await Actor.exit();
