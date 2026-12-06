import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {page} from '../worker/page.js';
import {enhancePage} from '../worker/loading.js';
function harness(){
  const script=enhancePage(page).match(/<script>\n([\s\S]*?)<\/script>/)[1],state=script.slice(script.indexOf('const quarterCache='),script.indexOf('async function api(')),load=script.split('\n').find(s=>s.startsWith('async function load('));
  const pending=[],renders=[],pets=[],elements=new Map(),element=id=>{if(!elements.has(id))elements.set(id,{innerHTML:'',disabled:false,classList:{add(){},remove(){},toggle(){}},setAttribute(){},removeAttribute(){},querySelectorAll(){return[]}});return elements.get(id)};
  const context=vm.createContext({AbortController,Date,document:{querySelectorAll:()=>[]},element,pending,renders,pets});
  vm.runInContext(`let data=null,requestNumber=0,selected=null;const $=element,esc=s=>String(s);function setBusy(){}function showApp(){}function showPetLoading(){pets.push(1)}function showLogin(){cancelDataRequests();data=null}function notice(){}function render(){renders.push(data.period)}function api(path,body,options){return new Promise((resolve,reject)=>pending.push({path,body,signal:options?.signal,resolve,reject}))}${state}\n${load}\nglobalThis.testApi={load,rememberQuarter,cancelDataRequests,quarterCache,yearDefaults,get data(){return data},set data(value){data=value}};`,context);
  return{api:context.testApi,pending,renders,pets};
}
const dashboard=(year,period)=>({year,period,subjects:[],years:[],yearsLoading:false});
test('returning to a cached quarter renders immediately before the school response',async()=>{
  const h=harness(),cached=dashboard('y0','p1');h.api.rememberQuarter(cached);
  const promise=h.api.load({year:'y0',period:'p1'});
  assert.equal(h.renders[0],'p1');assert.equal(h.api.data,cached);assert.equal(h.pending[0].body.summary,true);
  const fresh=dashboard('y0','p1');h.pending[0].resolve(fresh);await promise;assert.equal(h.api.data,fresh);
});
test('an old network response cannot replace the selected quarter',async()=>{
  const h=harness(),first=h.api.load({year:'y0',period:'p1'}),second=h.api.load({year:'y0',period:'p2'});
  assert.equal(h.pending[0].signal.aborted,true);
  h.pending[1].resolve(dashboard('y0','p2'));await second;h.pending[0].resolve(dashboard('y0','p1'));await first;
  assert.equal(h.api.data.period,'p2');assert.deepEqual(h.renders,['p2']);
});
test('forced refresh bypasses browser cache and logout clears all personal data',async()=>{
  const h=harness();h.api.rememberQuarter(dashboard('y0','p1'));const promise=h.api.load({year:'y0',period:'p1',refresh:true});
  assert.equal(h.renders.length,0);assert.equal(h.pending[0].body.refresh,true);
  h.pending[0].resolve(dashboard('y0','p1'));await promise;h.api.cancelDataRequests();assert.equal(h.api.quarterCache.size,0);assert.equal(h.api.yearDefaults.size,0);
});
test('year-only selection never flashes a cached quarter from a different year',async()=>{
  const h=harness();h.api.data=dashboard('y0','p1');h.api.rememberQuarter(h.api.data);h.api.yearDefaults.set('y0','p1');
  const promise=h.api.load({year:'y1'});assert.equal(h.renders.length,0);assert.equal(h.pets.length,1,'the pet shows while another year loads');h.pending[0].resolve(dashboard('y1','p4'));await promise;
  assert.equal(h.api.yearDefaults.get('y1'),'p4');assert.equal(h.api.data.year,'y1');
});
