import test from 'node:test';
import assert from 'node:assert/strict';
import {createGameApi} from '../telegram/game.mjs';

const card=(rank,suit)=>({rank,suit});
const first=[card('A','♥'),card('K','♥'),card('Q','♥'),card('A','♣'),card('K','♣'),card('Q','♣'),card('7','♦'),card('8','♠'),card('9','♦')];
const second=[card('6','♥'),card('6','♦'),card('6','♣'),card('K','♥'),card('Q','♥'),card('10','♥'),card('7','♦'),card('8','♠'),card('9','♦')];
function setup(){
 const seats=new Map([['1',{table:1,seat:1,name:'A'}],['2',{table:1,seat:2,name:'B'}],['3',{table:1,seat:3,name:'C'}]]);
 let dealt=0;
 const api=createGameApi({seats,stakes:[5],training:true,dealDeck:()=>[...(dealt++?second:first)].reverse(),validate:v=>({id:Number(v)}),readPayload:async r=>r.body,json:(r,status,body)=>Object.assign(r,{status,body})});
 const act=async(id,action,extra={})=>{const r={};await api({body:{initData:String(id),table:1,action,...extra}},r);return r;};
 return {api,seats,act};
}
test('tie reentry, redeal, restoration and exactly-once point settlement',async()=>{
 const {api,act}=setup();const clock=Date.now;let t=1700000000000;Date.now=()=>t;
 try{
  let v=(await act(1,'start')).body;assert.equal(v.trainingBalance,9995);
  await act(1,'call');await act(2,'call');v=(await act(3,'fold')).body;
  assert.equal(v.status,'tie');assert.equal(v.pot,25);assert.equal(v.tieFee,13);assert.deepEqual(v.tieSeats,[1,2]);assert.equal(v.canTieJoin,true);
  assert.equal(v.players[0].cards,null);
  const turn={roundId:v.roundId,turnVersion:v.turnVersion};
  v=(await act(3,'tie_join',turn)).body;assert.equal(v.pot,38);
  assert.equal((await act(3,'tie_join',turn)).status,409);
  api.restore(JSON.parse(JSON.stringify(api.snapshot())));
  t+=5000;api.tick();
  v=(await act(1,'state')).body;assert.equal(v.status,'playing');assert.equal(v.dealNo,2);assert.equal(v.players[1].cards,null);
  await act(1,'call');await act(2,'call');v=(await act(3,'call')).body;
  assert.equal(v.status,'finished');assert.equal(v.pot,53);assert.deepEqual(v.winners,[1]);
  api.restore(JSON.parse(JSON.stringify(api.snapshot())));
  const a=(await act(1,'account')).body,b=(await act(2,'account')).body,c=(await act(3,'account')).body;
  assert.equal(a.balance,10038);assert.equal(b.balance,9985);assert.equal(c.balance,9977);assert.equal(a.balance+b.balance+c.balance,30000);
  assert.equal(a.history.length,1);assert.equal(a.history[0].won,53);
  await act(1,'state');api.tick();assert.equal((await act(1,'account')).body.balance,10038);
 }finally{Date.now=clock}
});
test('all departed: contributions refunded and persisted history',async()=>{
 const {api,seats,act}=setup();await act(1,'start');await act(1,'call');seats.clear();api.tick();
 for(const id of [1,2,3]){const a=(await act(id,'account')).body;assert.equal(a.balance,10000);assert.equal(a.history.length,1);assert.equal(a.history[0].result,'Скасовано');}
});
test('training balance cannot be overdrawn; bot rounds do not change points',async()=>{
 const {api,seats,act}=setup();let snap=JSON.parse(JSON.stringify(api.snapshot()));snap.accounts=[['1',{balance:5,history:[]}]];api.restore(snap);
 assert.equal((await act(1,'start')).status,403);
 seats.delete('2');seats.delete('3');seats.set('bot',{table:1,seat:2,name:'Bot',isBot:true,ownerId:'1'});
 const v=(await act(1,'start')).body;assert.equal(v.practice,true);assert.equal(v.trainingBalance,5);
 await act(1,'fold');assert.equal((await act(1,'account')).body.balance,5);
});

import {readFileSync} from 'node:fs';
import {Script} from 'node:vm';
test('inline Telegram app JavaScript compiles',()=>{
 const html=readFileSync(new URL('../telegram/standalone.html',import.meta.url),'utf8');
 for(const match of html.matchAll(/<script>([\s\S]*?)<\/script>/g))assert.doesNotThrow(()=>new Script(match[1]));
});
