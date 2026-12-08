import {DatabaseSync} from 'node:sqlite';
import {existsSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {Db} from '../runtime/kernel/db.js';
import {reviewTopic} from '../vendor-social/services/social/reviewed-topics.js';

function main() {
  const {values:v, positionals} = parseArgs({allowPositionals:true, options:{
    db:{type:'string'}, episode:{type:'string'}, destination:{type:'string'},
    topic:{type:'string',multiple:true}, excerpt:{type:'string'}, 'reviewed-non-sensitive':{type:'boolean'}
  }});
  const [command='list'] = positionals;
  if (positionals.length>1 || !['list','approve','revoke'].includes(command) || !v.db || !existsSync(v.db))
    throw Error('Use an existing --db FILE with list, approve or revoke');
  const db = new Db(new DatabaseSync(v.db,{readOnly:command==='list'}));
  try {
    if (command==='list') {
      const cards = db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reviewed_topic_cards'");
      const counts = cards ? '(SELECT count(DISTINCT destination) FROM reviewed_topic_cards WHERE episode=e.id)' : '0';
      console.log(JSON.stringify(db.all('SELECT id,group_key,occurred_at,expires_at,'+counts+" AS reviewed_destinations FROM episodes e WHERE visibility='group' AND group_key LIKE 'group:%' AND source_event_id IS NOT NULL ORDER BY occurred_at DESC")));
      return;
    }
    if (!v.episode || !/^group:\d+$/.test(v.destination ?? '')) throw Error('Explicit --episode ID and --destination group:ID required');
    if (command==='approve') {
      reviewTopic(db,v.episode,{destination:v.destination,topics:v.topic,excerpt:v.excerpt,reviewedNonSensitive:v['reviewed-non-sensitive']},Date.now());
      console.log('approved');
    } else {
      const exists = db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reviewed_topic_cards'");
      const removed = exists ? db.run('DELETE FROM reviewed_topic_cards WHERE episode=? AND destination=?',v.episode,v.destination).changes : 0;
      console.log(JSON.stringify({removed}));
    }
  } finally {db.close();}
}
try {main();} catch(error) {console.error(error.message); process.exitCode=1;}
