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
