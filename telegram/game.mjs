import { randomInt } from 'node:crypto';

// Server-owned free training points and round state; persisted atomically by server.mjs.
// No deposits, cash conversion, withdrawals, or existing profile balance mutations.
const SUITS = ['♠','♥','♦','♣'];
const RANKS = ['6','7','8','9','10','J','Q','K','A'];
const TURN_MS = 30000;
const RESTART_MS = 25000; // preserve the visible showdown instead of hiding results after 7s
const RESULT_HOLD_MS = 5000; // player may start another round after results have been shown
const READY_DELAY_MS = 5000;
const MAX_PLAYERS = 4;
const BOT_THINK_MS = 1100;
const BOT_NAME = '🤖 Тест-бот';

function makeDeck() {
  const cards = [];
  for (const suit of SUITS) for (const rank of RANKS) cards.push({ rank, suit });
  for (let i = cards.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
}

function scoreWithoutJoker(hand) {
  const ranks = hand.map(c => c.rank);
  const triple = ranks.every(rank => rank === ranks[0]);
  const tr = ranks[0];
  const special = triple ? ({'6':[1000,'666'], 'A':[990,'Три тузи'], 'K':[980,'Три королі'], 'Q':[970,'Три дами'], 'J':[960,'Три валети']}[tr]) : null;
  if (special) return { value: special[0], label: special[1] };
  const points = rank => rank === 'A' ? 11 : ['10','J','Q','K'].includes(rank) ? 10 : Number(rank);
  const totals = SUITS.map(suit => hand.filter(c => c.suit === suit).reduce((sum, c) => sum + points(c.rank), 0));
  const acePair = ranks.filter(rank => rank === 'A').length >= 2 ? 22 : 0;
  const value = Math.max(acePair, ...totals);
  return { value, label: value + ' очок' };
}

// Валет піки — єдиний джокер. Підстановка визначається лише на сервері.
export function scoreHand(hand) {
  if (!Array.isArray(hand) || hand.length !== 3) throw Error('Invalid hand');
  const jokerIndex = hand.findIndex(card => card.rank === 'J' && card.suit === '♠');
  if (jokerIndex < 0) return scoreWithoutJoker(hand);
  let best = null;
  for (const suit of SUITS) for (const rank of RANKS) {
    const replacement = hand.map((card, i) => i === jokerIndex ? {rank, suit} : card);
    const score = scoreWithoutJoker(replacement);
    if (!best || score.value > best.value) best = score;
  }
  return {value: best.value, label: best.label + ' · джокер J♠'};
}

export function createGameApi({ seats, stakes, validate, readPayload, json, adminId, training=false, dealDeck=makeDeck }) {
  const rounds = new Map();
  const readyByTable = new Map();
  let sequence = 0;
  const accounts=new Map();
  function account(id){if(!accounts.has(id))accounts.set(id,{balance:10000,history:[]});return accounts.get(id);}
  function available(round,p){return !round.training||p.isBot?Number.MAX_SAFE_INTEGER:account(p.id).balance;}
  function eligible(table,entries){const practice=entries.some(([,p])=>p.isBot);return !training||practice?entries:entries.filter(([id])=>account(id).balance>=stakes[table-1]*2);}
  function debit(round,p,amount){if(!Number.isSafeInteger(amount)||amount<0||available(round,p)<amount)throw Error('Invalid training contribution');if(round.training&&!p.isBot)account(p.id).balance-=amount;}
  function history(round){if(!training)return;for(const p of round.players){if(p.isBot)continue;const a=account(p.id);a.history.unshift({key:round.table+':'+round.id,table:round.table,at:round.finishedAt,result:round.cancelled?'Скасовано':round.winners.includes(p.id)?'Перемога':p.folded?'Впав':'Програш',score:scoreHand(p.cards).label,bank:round.pot,won:round.payouts.find(w=>w.seat===p.seat)?.amount||0,spent:p.contributed,practice:!round.training,ties:round.tieCount||0});a.history=a.history.slice(0,30);}}
  function snapshot(){return {sequence,seats:[...seats],rounds:[...rounds],ready:[...readyByTable].map(([k,v])=>[k,{ids:[...v.ids],endsAt:v.endsAt}]),accounts:[...accounts]};}
  function restore(v={}){sequence=v.sequence||0;seats.clear();rounds.clear();readyByTable.clear();accounts.clear();for(const [k,x] of v.seats||[])seats.set(k,x);for(const [k,x] of v.rounds||[])rounds.set(k,x);for(const [k,x] of v.ready||[])readyByTable.set(k,{ids:new Set(x.ids),endsAt:x.endsAt});for(const [k,x] of v.accounts||[])accounts.set(k,x);}

  function readyState(table) {
    let state = readyByTable.get(table);
    if (!state) {state = {ids: new Set(), endsAt: null};readyByTable.set(table, state);}
    for (const id of state.ids) if (seats.get(id)?.table !== table) state.ids.delete(id);
    // Testing bots auto-ready every round; a real player still presses "Готово".
    for (const [id, p] of seats) {
      if (p.table === table && p.isBot === true) state.ids.add(id);
    }
    if (state.ids.size < 2) state.endsAt = null;
    return state;
  }
  function ownedBotEntries(table, ownerId) {
    return [...seats.entries()].filter(([,p]) => p.table === table && p.isBot === true && p.ownerId === ownerId);
  }
  function testBotCount(table, ownerId) {
    return ownedBotEntries(table, ownerId).length;
  }
  function waitingView(table, userId) {
    const state = readyState(table);
    return {
      table, status: 'waiting',
      seated: [...seats.values()].filter(p => p.table === table).length,
      maxPlayers: MAX_PLAYERS, readyCount: state.ids.size,
      readySeats: [...state.ids].map(id => seats.get(id)?.seat).filter(Boolean),
      myReady: state.ids.has(userId), readyEndsAt: state.endsAt,
      testBotCount: testBotCount(table, userId), trainingBalance:training?account(userId).balance:null
    };
  }
  function startRound(table, entries) {
    const deck = dealDeck();
    const players = entries.slice(0, MAX_PLAYERS).map(([uid,p]) => ({
      id: uid, seat: p.seat, name: p.name, isBot: p.isBot === true,
      cards: [deck.pop(), deck.pop(), deck.pop()], folded: false, acted: false,
      contributed: stakes[table - 1], street:stakes[table-1], lastAction: 'ante'
    }));
    const round = {
      id: ++sequence, table, status: 'playing', dealStartedAt: Date.now(), training:training&&!players.some(p=>p.isBot), dealNo:1,tieCount:0,
      stake: stakes[table - 1], pot: stakes[table - 1] * players.length,
      target: stakes[table - 1]*2, turnVersion: 1, maxTarget: stakes[table - 1]*100,
      players, turn: 0, turnEndsAt: Date.now() + TURN_MS,
      turnStartedAt: Date.now(),
      winners: [], payouts: [], actionLog: [], reason: null, finishedAt: null
    };
    for(const p of players)debit(round,p,p.contributed);
    readyByTable.delete(table);
    rounds.set(table, round);
    return round;
  }
  function maybeStartReady(table) {
    const state = readyState(table);
    if (state.endsAt === null || Date.now() < state.endsAt) return null;
    const entries = eligible(table,[...seats.entries()].filter(([id,p]) => p.table === table && state.ids.has(id))
      .sort((a,b) => a[1].seat - b[1].seat).slice(0, MAX_PLAYERS));
    if (entries.length < 2) {state.ids=new Set(entries.map(([id])=>id));state.endsAt = null;return null;}
    return startRound(table, entries);
  }

  function isPresent(player, table) {
    const current = seats.get(player.id);
    return current && current.table === table;
  }
  function surviving(round) { return round.players.filter(p => !p.folded); }

  function finish(round, why) {
    if (round.status !== 'playing') return;
    const active=surviving(round);
    const scores=active.map(p=>({id:p.id,score:scoreHand(p.cards).value}));
    const best=Math.max(...scores.map(x=>x.score));
    const winners=scores.filter(x=>x.score===best).map(x=>x.id);
    if(training&&winners.length>1&&round.tieCount<5){
      round.status='tie';round.tieCount++;round.tieIds=winners;round.tieJoinIds=[];round.tieFee=Math.ceil(round.pot/2);round.tieEndsAt=Date.now()+5000;round.turn=-1;round.turnVersion++;round.reason='Сварка: однакова сила карт';return;
    }
    round.status='finished';round.finishedAt=Date.now();round.turn=-1;round.reason=why;round.winners=winners;
    if(!active.length){round.cancelled=true;round.reason='Усі вийшли — внески повернуто';round.payouts=round.players.map(p=>({seat:p.seat,name:p.name,amount:p.contributed}));}
    else{
      const ordered=round.players.filter(p=>winners.includes(p.id)).sort((a,b)=>a.seat-b.seat);
      const base=Math.floor(round.pot/ordered.length),extra=round.pot%ordered.length;
      round.payouts=ordered.map((p,i)=>({seat:p.seat,name:p.name,amount:base+(i<extra?1:0)}));
    }
    if(round.training)for(const p of round.players){const amount=round.payouts.find(x=>x.seat===p.seat)?.amount||0;if(amount)account(p.id).balance+=amount;}
    history(round);
  }
  function resumeTie(round){
    if(Date.now()<round.tieEndsAt)return;
    const selected=new Set([...round.tieIds,...round.tieJoinIds]);
    const active=round.players.filter(p=>selected.has(p.id)&&isPresent(p,round.table));
    const deck=dealDeck();
    for(const p of round.players){p.folded=!active.includes(p);p.acted=false;p.street=0;if(!p.folded){p.cards=[deck.pop(),deck.pop(),deck.pop()];p.lastAction='redeal';}}
    round.status='playing';round.dealNo++;round.target=round.stake;round.turnVersion++;round.dealStartedAt=Date.now();
    round.turn=round.players.findIndex(p=>!p.folded);round.turnStartedAt=Date.now();round.turnEndsAt=Date.now()+TURN_MS;
    if(active.length<=1)finish(round,'Сварка завершена');
  }
  function recordAction(round, player, type, amount=0) {
    player.lastAction = type;
    const event = {seat:player.seat, name:player.name, type, amount, at:Date.now()};
    round.actionLog.push(event);
    if(round.actionLog.length>16)round.actionLog.shift();
  }
  function addContribution(round,player,amount) {
    debit(round,player,amount);
    round.pot += amount;
    player.contributed += amount;
    player.street=(player.street??0)+amount;
  }
  function due(round,p) { return Math.max(0,round.target-(p.street??p.contributed)); }
  function canRaise(round,p) { return round.target+round.stake<=round.maxTarget&&(!p||available(round,p)>=due(round,p)+round.stake); }
  function canReveal(round,p) { return surviving(round).every(other=>other===p||(other.street??other.contributed)>=round.target); }
  function perform(round,p,action) {
    p.acted=true;
    if(action==='fold'){p.folded=true;recordAction(round,p,'fold');}
    if(action==='call'||action==='reveal'){const amount=due(round,p);addContribution(round,p,amount);recordAction(round,p,action,amount);}
    if(action==='raise'){
      round.target+=round.stake;
      const amount=due(round,p);addContribution(round,p,amount);
      for(const other of surviving(round)) if(other!==p)other.acted=false;
      recordAction(round,p,'raise',amount);
    }
    if(action==='reveal')finish(round,'Вскриття за вимогою гравця');else advance(round);
  }
  function advance(round) {
    if (surviving(round).length <= 1) { finish(round, 'Залишився один гравець'); return; }
    for (let n = 1; n <= round.players.length; n++) {
      const next = (round.turn + n) % round.players.length;
      const p = round.players[next];
      if (!p.folded && !p.acted) {
        round.turn = next;
        round.turnVersion++;
        round.turnStartedAt = Date.now();
        round.turnEndsAt = Date.now() + TURN_MS;
        return;
      }
    }
    finish(round, 'Вскриття карт');
  }
  function tick(round) {
    if(!round)return;
    if(round.status==='tie'){resumeTie(round);return;}
    if(round.status!=='playing')return;
    for (const p of round.players) {
      if (!isPresent(p, round.table) && !p.folded) { p.folded = true; p.acted = true; recordAction(round,p,'disconnect',0); }
    }
    if (surviving(round).length <= 1) { finish(round, 'Гравці вийшли зі столу'); return; }
    // One server-controlled bot action after a short thinking delay.
    // The same turn state as human play is used; never give the bot a bypass.
    const p = round.players[round.turn];
    if (!p || p.folded || p.acted) { advance(round); return; }
    if (Date.now() >= round.turnEndsAt) {
      p.folded = true;
      p.acted = true;
      recordAction(round,p,'timeout',0);
      advance(round);
      return;
    }
    if (p.isBot && Date.now() - round.turnStartedAt >= BOT_THINK_MS) {
      if(available(round,p)<due(round,p)){perform(round,p,'fold');return;}
      const strength=scoreHand(p.cards).value;
      const roll=randomInt(100);
      perform(round,p,strength<16&&roll<12&&surviving(round).length>2?'fold':strength>=25&&roll<24&&canRaise(round,p)?'raise':'call');
    }
  }
  function view(round, userId, table) {
    if (!round) return waitingView(table, userId);
    const finished = round.status === 'finished';
    const tie=round.status==='tie';const own=round.players.find(p=>p.id===userId);
    const player = round.players[round.turn];
    return {
      table, status: round.status, roundId: round.id,
      pot: round.pot, stake: round.stake, target:round.target, turnVersion:round.turnVersion, dealNo:round.dealNo, trainingBalance:training?account(userId).balance:null, practice:!round.training, cancelled:!!round.cancelled,
      tieCount:round.tieCount,tieEndsAt:tie?round.tieEndsAt:null,tieFee:tie?round.tieFee:null,tieSeats:tie?round.players.filter(p=>round.tieIds.includes(p.id)||round.tieJoinIds.includes(p.id)).map(p=>p.seat):[],
      canTieJoin:tie&&!!own&&!round.tieIds.includes(userId)&&!round.tieJoinIds.includes(userId)&&isPresent(own,table)&&available(round,own)>=round.tieFee,
      toCall: !finished&&player?.id===userId?due(round,player):null,
      toRaise: !finished&&player?.id===userId&&canRaise(round,player)?due(round,player)+round.stake:null,
      canReveal: !finished&&player?.id===userId&&available(round,player)>=due(round,player)&&canReveal(round,player), canCall:!finished&&player?.id===userId&&available(round,player)>=due(round,player), turnEndsAt: round.turnEndsAt,
      dealStartedAt: round.dealStartedAt, finishedAt: round.finishedAt,
      nextRoundAt: finished ? round.finishedAt + RESULT_HOLD_MS : null,
      reason: finished ? round.reason : null,
      myTurn: round.status === 'playing' && player?.id === userId,
      turnSeat: round.status === 'playing' ? player?.seat : null,
      winners: finished ? round.players.filter(p => round.winners.includes(p.id)).map(p => p.seat) : [],
      maxPlayers: MAX_PLAYERS,
      testBotCount: testBotCount(table, userId),
      lastAction:round.actionLog.at(-1)||null,
      actionLog:round.actionLog.slice(-6),
      payouts:finished?round.payouts:[],
      // Only surviving hands are shown to EVERYONE after the result.
      // A folded hand stays private (the owner can still view their own cards).
      revealMode:finished?(surviving(round).length===1?'last-standing':'showdown'):null,
      lastPlayerSeat:finished&&surviving(round).length===1?surviving(round)[0].seat:null,
      revealedSeats:finished?surviving(round).map(p=>p.seat):[],
      // Never send another player's cards or score while the round is active.
      myScore:!finished&&round.players.some(p=>p.id===userId)
        ?scoreHand(round.players.find(p=>p.id===userId).cards).label:null,
      players: round.players.map(p => ({
        seat: p.seat, name: p.name, isBot: p.isBot, isMe:p.id===userId, folded: p.folded, acted: p.acted,
        contributed:p.contributed, lastAction:p.lastAction,
        won:finished?(round.payouts.find(w=>w.seat===p.seat)?.amount||0):0,
        cards: (p.id === userId || (finished && !p.folded)) ? p.cards : null,
        result: (p.id === userId || (finished && !p.folded)) ? scoreHand(p.cards).label : null,
        revealed:finished && !p.folded,
        winner: finished && round.winners.includes(p.id)
      }))
    };
  }

  function advanceAll(){
    for(const [table,round] of rounds){tick(round);if(round.status==='finished'&&Date.now()>=round.finishedAt+RESTART_MS)rounds.delete(table);}
    for(const table of readyByTable.keys())if(!rounds.has(table))maybeStartReady(table);
  }
  async function gameApi(req, res) {
    let data, user;
    try {
      data = await readPayload(req);
      user = validate(data.initData, process.env.TELEGRAM_BOT_TOKEN || '');
    } catch {
      return json(res, 401, { error: 'Telegram-сесія недійсна. Відкрийте гру заново.' });
    }
    if(training&&data.action==='account'){const a=account(String(user.id));return json(res,200,{balance:a.balance,history:a.history});}
    const table = Number(data.table);
    if (!Number.isInteger(table) || table < 1 || table > stakes.length) {
      return json(res, 400, { error: 'Невірний номер столу' });
    }
    const id = String(user.id);
    const seat = seats.get(id);
    if (!seat || seat.table !== table) return json(res, 409, { error: 'Спершу займіть місце за столом' });
    let round = rounds.get(table);
    tick(round);
    if (round?.status === 'finished' && Date.now() >= round.finishedAt + RESTART_MS) {
      rounds.delete(table);
      round = null;
    }
    if (!round) round = maybeStartReady(table);
    const action = data.action;
    if (action === 'test_bot_add' || action === 'test_bot_remove') {
      // Test-only controls must never be available to regular players.
      if (user.id !== adminId) return json(res, 403, {error:'Тестові боти доступні лише адміністратору'});
      if (round&&round.status!=='finished') return json(res, 409, {error:'Змінювати ботів можна лише між роздачами'});
      if (action === 'test_bot_add') {
        const humans = [...seats.entries()].filter(([,p]) => p.table === table && p.isBot !== true);
        if (humans.length !== 1 || humans[0][0] !== id) {
          return json(res, 409, {error:'Бота можна додати лише за столом без інших реальних гравців'});
        }
        if (testBotCount(table, id) >= 1) return json(res, 409, {error:'Тест-бот уже за цим столом'});
        const used = new Set([...seats.values()].filter(p => p.table === table).map(p => p.seat));
        const freeSeat = Array.from({length:11},(_,i)=>i+1).find(n=>!used.has(n));
        if (!freeSeat) return json(res, 409, {error:'Немає вільного місця'});
        const botId = 'test-bot:'+id+':'+table;
        seats.set(botId, {table, seat:freeSeat, name:BOT_NAME, photo:null,
          lastSeen:Date.now(), isBot:true, ownerId:id});
        const waiting = readyState(table);
        if (waiting.ids.size >= 2 && waiting.endsAt === null) waiting.endsAt = Date.now()+READY_DELAY_MS;
      } else {
        for (const [botId] of ownedBotEntries(table, id)) seats.delete(botId);
        readyState(table);
      }
      return json(res, 200, {ok:true, testBotCount:testBotCount(table,id),
        game:view(round,id,table)});
    }
    if (action === 'state') return json(res, 200, view(round, id, table));
    if(action==='tie_join'){
      if(round?.status!=='tie'||Date.now()>=round.tieEndsAt||data.roundId!==round.id||data.turnVersion!==round.turnVersion)return json(res,409,{error:'Сварка вже змінилася'});
      const p=round.players.find(p=>p.id===id);
      if(!p||round.tieIds.includes(id)||round.tieJoinIds.includes(id)||available(round,p)<round.tieFee)return json(res,409,{error:'Вступ недоступний або недостатньо очок'});
      addContribution(round,p,round.tieFee);round.tieJoinIds.push(id);recordAction(round,p,'tie_join',round.tieFee);return json(res,200,view(round,id,table));
    }
    if (action === 'ready') {
      if (round) return json(res, 409, {error:'Дочекайся наступної роздачі'});
      const state = readyState(table);
      if (state.ids.has(id)) {
        state.ids.delete(id);
        if (state.ids.size < 2) state.endsAt = null;
      } else {
        if (state.ids.size >= MAX_PLAYERS) return json(res,409,{error:'На цю роздачу вже готові четверо'});
        state.ids.add(id);
        if (state.ids.size >= 2 && state.endsAt === null) state.endsAt = Date.now() + READY_DELAY_MS;
      }
      return json(res, 200, waitingView(table, id));
    }
    if (action === 'start') {
      if (round&&round.status!=='finished') return json(res,409,{error:'Роздача вже триває'});
      if (round?.status === 'finished') {
        if (Date.now() < round.finishedAt + RESULT_HOLD_MS) {
          return json(res,409,{error:'Спочатку переглянь карти та результат попередньої роздачі'});
        }
        rounds.delete(table);
        round = null;
      }
      const entries = eligible(table,[...seats.entries()].filter(([,p]) => p.table === table)
        .sort((a,b) => a[1].seat - b[1].seat).slice(0,MAX_PLAYERS));
      if (entries.length < 2) return json(res,409,{error:'Для гри потрібно щонайменше двоє'});
      if (!entries.some(([uid])=>uid===id)) return json(res,403,{error:'Ця роздача доступна першим чотирьом гравцям'});
      round = startRound(table, entries);
      return json(res,200,view(round,id,table));
    }
    if (!['call', 'raise', 'fold', 'reveal'].includes(action)) return json(res, 400, { error: 'Невідома дія' });
    if (!round || round.status !== 'playing') return json(res, 409, { error: 'Наразі немає активної роздачі' });
    const me = round.players[round.turn];
    if (!me || me.id !== id) return json(res, 403, { error: 'Зараз не ваш хід' });
    if (me.folded || me.acted) return json(res, 409, { error: 'Хід уже зроблено' });
    if ((data.roundId!=null&&data.roundId!==round.id)||(data.turnVersion!=null&&data.turnVersion!==round.turnVersion))return json(res,409,{error:'Хід змінився. Оновлюємо стіл.'});
    if(action==='raise'&&!canRaise(round,me))return json(res,409,{error:'Досягнуто ліміт підняття'});
    if((action==='call'||action==='reveal')&&available(round,me)<due(round,me))return json(res,409,{error:'Недостатньо ігрових очок'});
    if(action==='reveal'&&!canReveal(round,me))return json(res,409,{error:'Спочатку інші гравці мають зрівняти ставку'});
    perform(round,me,action);
    return json(res,200,view(round,id,table));
  }
  gameApi.tick=advanceAll;gameApi.snapshot=snapshot;gameApi.restore=restore;
  return gameApi;
}
