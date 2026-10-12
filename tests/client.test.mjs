import test from 'node:test';
import assert from 'node:assert/strict';
import {page} from '../worker/page.js';
const script=page.match(/<script>\n([\s\S]*?)<\/script>/)[1];
const fn=name=>script.split('\n').find(line=>line.startsWith('function '+name+'('));
test('multipart SOCH slider conserves every selected point including max minus one',()=>{
  const rows=[{key:'a',max:13},{key:'b',max:17},{key:'c',max:10}];
  const allocate=new Function('value','rows','const overrides={};const sochRows=()=>rows;'+fn('withSoch')+';return withSoch(value);');
  for(let value=0;value<=40;value++){const result=allocate(value,rows);assert.equal(Object.values(result).reduce((a,r)=>a+r.score,0),value);for(const row of rows)assert(result[row.key].score<=row.max)}
});
test('client calculator handles a future SOR and minimum threshold consistently',()=>{
  const calc=new Function('subject','changes',fn('projected')+';return projected(subject,changes);');
  const subject={groups:[{kind:'sor',weight:50,formula:0,rows:[{key:'a',score:18,max:20},{key:'b',score:16,max:20}]},{kind:'soch',weight:50,formula:0,rows:[{key:'c',score:null,max:40}]}]};
  assert.equal(calc(subject,{c:{score:34}}),85);assert.equal(calc(subject,{c:{score:33}}),83.75);assert.equal(calc(subject,{a:{score:0},c:{score:40}}),70);
});

const sortSubjects=new Function('subjects','mode',fn('orderedSubjects')+';return orderedSubjects(subjects,mode);');
test('unused zero-weight SOCH does not create controls or consume forecast points',()=>{
  const getRows=new Function('selected',fn('sochRows')+';return sochRows();');
  const unused={groups:[{kind:'soch',weight:0,rows:[{key:'unused',max:40}]}]};
  assert.deepEqual(getRows(unused),[]);
  unused.groups.push({kind:'soch',weight:50,rows:[{key:'active',max:20}]});
  assert.deepEqual(getRows(unused).map(r=>r.key),['active']);
});
const sortFixture=[
  {name:'Биология',score:0,hasData:true},
  {name:'Математика',score:85,hasData:true},
  {name:'Химия',score:42.5,hasData:true},
  {name:'Английский',score:null,hasData:false},
  {name:'История',score:100,hasData:false}
];
test('percentage sorting works in both directions and keeps absent results last',()=>{
  assert.deepEqual(sortSubjects(sortFixture,'percent-desc').map(s=>s.name),['Математика','Химия','Биология','Английский','История']);
  assert.deepEqual(sortSubjects(sortFixture,'percent-asc').map(s=>s.name),['Биология','Химия','Математика','Английский','История']);
});
test('sorting has stable name ties, natural numbering, and preserves original data',()=>{
  const original=structuredClone(sortFixture);
  sortSubjects(sortFixture,'percent-desc');
  assert.deepEqual(sortFixture,original);
  const tied=[{name:'Химия 10',score:65,hasData:true},{name:'Химия 2',score:65,hasData:true}];
  assert.deepEqual(sortSubjects(tied,'percent-desc').map(s=>s.name),['Химия 2','Химия 10']);
  assert.deepEqual(sortSubjects(sortFixture,'name').map(s=>s.name),['Английский','Биология','История','Математика','Химия']);
});
test('direct score input and step controls respect bounds and preserve multipart forecast',()=>{
  const subject={groups:[
    {kind:'sor',weight:50,formula:0,rows:[{key:'a',score:18,max:20},{key:'b',score:16,max:20}]},
    {kind:'soch',weight:50,formula:0,rows:[{key:'c',score:null,max:13},{key:'d',score:null,max:17},{key:'e',score:null,max:10}]}
  ]};
  const simulate=new Function('selected','actions','const overrides={};let sochValue=0;const syncPointControls=()=>{},updateForecast=()=>{};'+['pointState','sochRows','withSoch','projected','changePoint'].map(fn).join('\n')+';for(const [key,value]of actions)changePoint(key,value);return{overrides,sochValue,forecast:projected(selected,withSoch(sochValue))};');
  assert.equal(simulate(subject,[['@soch','34']]).forecast,85);
  const zero=simulate(subject,[['a','-100'],['@soch','34']]);
  assert.equal(zero.overrides.a.score,0);
  assert.equal(zero.forecast,62.5);
  const capped=simulate(subject,[['a','99'],['@soch','999']]);
  assert.equal(capped.overrides.a.score,20);
  assert.equal(capped.sochValue,40);
  assert.equal(capped.forecast,95);
});
