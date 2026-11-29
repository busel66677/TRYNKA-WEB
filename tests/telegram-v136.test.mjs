import test from 'node:test';
import assert from 'node:assert/strict';
import {createGameApi} from '../telegram/game.mjs';
function setup(){
 const seats=new Map([['1',{table:1,seat:1,name:'A'}],['2',{table:1,seat:2,name:'B'}],['3',{table:1,seat:3,name:'C'}]]);
 const api=createGameApi({seats,stakes:[5],validate:v=>({id:Number(v)}),readPayload:async r=>r.body,json:(r,status,body)=>Object.assign(r,{status,body})});
 return {api,seats,act:async(id,action,extra={})=>{const r={};await api({body:{initData:String(id),table:1,action,...extra}},r);return r}};
}
test('raise reopens previous turns; contributions and payouts reconcile',async()=>{
 const {act}=setup();
 let r=(await act(1,'start')).body;
 assert.equal(r.pot,15);assert.equal(r.toCall,5);
 const old={roundId:r.roundId,turnVersion:r.turnVersion};
 r=(await act(1,'call',old)).body;assert.equal(r.pot,20);
 r=(await act(2,'raise')).body;assert.equal(r.target,15);assert.equal(r.pot,30);
 assert.equal((await act(3,'reveal')).status,409);
 r=(await act(3,'call')).body;assert.equal(r.turnSeat,1);
 assert.equal((await act(1,'call',old)).status,409);
 r=(await act(1,'call')).body;assert.equal(r.status,'finished');assert.equal(r.pot,45);
 assert.ok(r.players.every(p=>p.contributed===15));
 assert.equal(r.payouts.reduce((s,p)=>s+p.amount,0),45);
});
test('server tick advances unattended ready countdown and timeout',async()=>{
 const {api,act}=setup();const old=Date.now;let now=1000000;Date.now=()=>now;
 try{await act(1,'ready');await act(2,'ready');now+=5000;api.tick();let r=(await act(1,'state')).body;assert.equal(r.status,'playing');now+=30001;api.tick();r=(await act(2,'state')).body;assert.equal(r.status,'finished');assert.deepEqual(r.winners,[2]);assert.equal(r.players[0].cards,null);}finally{Date.now=old}
});