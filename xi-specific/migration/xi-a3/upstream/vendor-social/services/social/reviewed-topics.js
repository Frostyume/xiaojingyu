import {createHash} from 'node:crypto';
import {canView, shareWith} from './memory-policy.js';

const group = /^group:\d+$/;
const normalize = text => String(text ?? '').normalize('NFKC').trim().toLowerCase();

function fingerprint(row) {
  return createHash('sha256').update(JSON.stringify([row.id,row.group_key,row.topic,row.summary,row.source_event_id,row.visibility])).digest('hex');
}

// Called only by a trusted local reviewer, independently of chat input.
// This grants access to the approved excerpt only, never the underlying episode.
function invalidateOnDateCorrection(db) {
  db.exec(`CREATE TRIGGER IF NOT EXISTS invalidate_reviewed_topic_on_date_correction
    AFTER UPDATE OF occurred_at ON episodes WHEN OLD.occurred_at IS NOT NEW.occurred_at
    BEGIN DELETE FROM reviewed_topic_cards WHERE episode=OLD.id; END`);
}

export function upgradeExistingTopicCards(db) {
  if (db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reviewed_topic_cards'")) {
    invalidateOnDateCorrection(db);
  }
}

export function reviewTopic(db, episodeId, review, now) {
  if (review?.reviewedNonSensitive !== true || !group.test(review.destination) ||
      typeof review.excerpt !== 'string' || !review.excerpt.trim() || review.excerpt.length > 180 ||
      !Array.isArray(review.topics) || !review.topics.length || review.topics.length > 10 ||
      !review.topics.every(t => typeof t === 'string' && normalize(t).length >= 2 && normalize(t).length <= 40)) throw Error('Invalid review');
  db.transaction(() => {
    const row = db.get('SELECT * FROM episodes WHERE id=?', episodeId);
    if (!row || !group.test(row.group_key) || row.visibility !== 'group' || !row.source_event_id ||
        (!Number.isFinite(row.occurred_at) || row.occurred_at > now) || (row.expires_at !== null && row.expires_at <= now)) throw Error('Ineligible source');
    db.exec('CREATE TABLE IF NOT EXISTS reviewed_topic_cards (episode TEXT, destination TEXT, topic TEXT, excerpt TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY(destination,topic,episode))');
    invalidateOnDateCorrection(db);
    db.exec(`CREATE TRIGGER IF NOT EXISTS invalidate_reviewed_topic_on_edit
      AFTER UPDATE OF id,group_key,topic,summary,source_event_id,visibility,expires_at ON episodes
      WHEN OLD.id IS NOT NEW.id OR OLD.group_key IS NOT NEW.group_key OR OLD.topic IS NOT NEW.topic
        OR OLD.summary IS NOT NEW.summary OR OLD.source_event_id IS NOT NEW.source_event_id
        OR OLD.visibility IS NOT NEW.visibility OR OLD.expires_at IS NOT NEW.expires_at
      BEGIN DELETE FROM reviewed_topic_cards WHERE episode=OLD.id; END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS invalidate_reviewed_topic_on_delete AFTER DELETE ON episodes
      BEGIN DELETE FROM reviewed_topic_cards WHERE episode=OLD.id; END`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS invalidate_reviewed_topic_on_insert AFTER INSERT ON episodes
      BEGIN DELETE FROM reviewed_topic_cards WHERE episode=NEW.id; END`);
    db.run('DELETE FROM reviewed_topic_cards WHERE episode=? AND destination=?', episodeId, review.destination);
    for (const topic of new Set(review.topics.map(normalize))) {
      db.run('INSERT INTO reviewed_topic_cards VALUES(?,?,?,?,?)',episodeId,review.destination,topic,review.excerpt.trim(),fingerprint(row));
    }
  });
}

function visible(row, viewer, now) {
  return row && row.visibility === 'group' && group.test(row.group_key) && row.source_event_id &&
    Number.isFinite(row.occurred_at) && row.occurred_at <= now && (row.expires_at === null || row.expires_at > now) && fingerprint(row) === row.fingerprint &&
    canView({source_session:row.group_key, visibility:shareWith(row.destination)}, viewer);
}

export function recallContext(db, viewer, message, now) {
  const match = /^(?:你?还记得|你?记得|回忆一下|回忆)[：:\s]*[“「]?(.+?)[”」]?(?:那件事|的事)?(?:吗|么)?[？?。！!]*$/u.exec(String(message ?? '').trim());
  if (!match || !group.test(viewer.sessionKey)) return '';
  const clarify = '往事检索未能唯一定位，请对方补充活动名称或更具体的话题。';
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='reviewed_topic_cards'")) return clarify;
  const sql = 'SELECT e.*, c.destination,c.excerpt,c.fingerprint FROM reviewed_topic_cards c JOIN episodes e ON e.id=c.episode WHERE c.destination=? AND c.topic=?';
  const input = String(message).trim().replace(/^(?:你?还记得|你?记得|回忆一下|回忆)[：:\s]*/u, '');
  const quoted = /^(?:「([^」]+)」|“([^”]+)”)(?:那件事|的事)?(?:吗|么)?[？?。！!]*$/u.exec(input);
  const names = quoted ? [normalize(quoted[1] ?? quoted[2])] : [
    normalize(input.replace(/(?:吗|么)?[？?。！!]*$/u, '')), normalize(match[1])
  ];
  const distinct = new Map();
  for (const name of new Set(names)) {
    for (const row of db.all(sql,viewer.sessionKey,name)) {
      if (visible(row,viewer,now)) distinct.set(row.id,{row,name});
    }
  }
  const matches = [...distinct.values()];
  if (matches.length !== 1) return clarify;
  const row = db.get(sql+' AND e.id=?',viewer.sessionKey,matches[0].name,matches[0].row.id);
  return visible(row,viewer,now) ? '往事来源 '+row.group_key+'，已批准转述的摘要 '+JSON.stringify(row.excerpt) : clarify;
}
