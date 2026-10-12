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
