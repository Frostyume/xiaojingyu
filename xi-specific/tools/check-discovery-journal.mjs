import assert from 'node:assert/strict';
import {choosePrivateDiscovery as choose} from '../migration/xi-a3/upstream/runtime/persona/private-discovery.mjs';

const now = Date.UTC(2026, 0, 2);
const key = 'private:101';
const state = {recentMessages:[{time:now-1000, userId:'101', isSelf:false, plain:'水母怎么休息？'}]};
function reading(title, n) {
  return {event:'observation', feeling:'curious', at:now-n*1000, source:'web',
    url:'https://example.org/article/'+n, title, topics:[title], evidence:title, summary:title};
}
const note=reading('水母', 3);
const preceding=[reading('织布', 1), reading('雕塑', 2)];
const match=(notes, conversation=state)=>choose(key,conversation,null,now,{notes});
const picked=match([...preceding,note]);
assert.equal(picked.url,note.url);
assert.equal(match(preceding),null);
assert.equal(match([...Array(30).fill(preceding[0]), note]),null);
assert.equal(match([note],{...state,privateDiscoverySeen:[picked.id]}),null);
assert.equal(match([note],{recentMessages:[{...state.recentMessages[0],userId:'102'}]}),null);
for(const delta of [{at:now-49*3600000},{at:now+1},{event:'unknown'},{feeling:'unknown'},{evidence:'unrelated'}]){
  assert.equal(match([{...note,...delta}]),null);
}
console.log('PASS journal window, recipient, provenance and prior shares');

{
const now = Date.now();
const note = {title:'深海珊瑚的颜色', topics:['珊瑚'], evidence:'珊瑚', source:'tieba',
  at:now, url:'https://tieba.baidu.com/p/123'};
const ask = '看到关于珊瑚的帖子就发给我';
const cancel = '以后看到关于珊瑚的帖子，别再发给我。';
function pick(lines, notes=[note], extra={}) {
  const recentMessages = lines.map((plain,i) => ({plain, userId:'1', isSelf:false,
    time:now-lines.length+i, ...extra}));
  return choose('private:1', {recentMessages}, {fetchedAt:now,candidates:[note]}, now, notes);
}
assert.equal(pick([ask])?.basis,'requested-reading');
assert.equal(pick([ask,cancel]),null);
assert.equal(pick([ask,cancel,ask])?.basis,'requested-reading');
assert.equal(pick(['我喜欢珊瑚',cancel]),null);
assert.equal(pick([ask],[]),null);
assert.equal(pick([ask.replace('帖子','视频')]),null);
assert.equal(pick(['他说'+ask]),null);
assert.equal(pick([ask+'？']),null);
assert.equal(pick([ask],[note],{userId:'2'}),null);
assert.equal(pick([ask],[note],{quoted:true}),null);
assert.equal(pick([ask],[note],{time:now-8*86400000}),null);
console.log('11 checks passed');
}
