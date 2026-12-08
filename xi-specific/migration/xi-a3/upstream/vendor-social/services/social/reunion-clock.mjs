const day = 86400000;
const retryWindow = 3600000;

/** The same sender's next message can retry a recently rejected reunion hint. */
export function recordReunionArrival(db,{key,userId,messageId,at}) {
  if (!db || !messageId || !Number.isSafeInteger(at) || at<=0 ||
      !/^(group|private):[1-9]\d*$/.test(key) || !/^[1-9]\d*$/.test(userId) ||
      (key.startsWith('private:') && key!=='private:'+userId)) return null;
  db.exec('CREATE TABLE IF NOT EXISTS reunion_contact_clock (room TEXT NOT NULL, account TEXT NOT NULL, last_at INTEGER NOT NULL, last_message TEXT NOT NULL, pending_anchor INTEGER, pending_until INTEGER, PRIMARY KEY(room,account))');
  return db.transaction(()=>{
    const row=db.get('SELECT * FROM reunion_contact_clock WHERE room=? AND account=?',key,userId);
    if(row && (row.last_message===String(messageId) || at<row.last_at))return null;
    const returning=row && at-row.last_at>=7*day;
    const anchor=returning ? row.last_at : row?.pending_until>=at ? row.pending_anchor : null;
    const until=returning ? at+retryWindow : anchor ? row.pending_until : null;
    db.run('INSERT INTO reunion_contact_clock(room,account,last_at,last_message,pending_anchor,pending_until) VALUES(?,?,?,?,?,?) ON CONFLICT(room,account) DO UPDATE SET last_at=excluded.last_at,last_message=excluded.last_message,pending_anchor=excluded.pending_anchor,pending_until=excluded.pending_until',key,userId,at,String(messageId),anchor,until);
    return anchor;
  });
}

export function reunionPending(db,key,userId,anchor,now) {
  return !!db.get('SELECT 1 AS found FROM reunion_contact_clock WHERE room=? AND account=? AND pending_anchor=? AND pending_until>=?',key,userId,anchor,now);
}

export function confirmReunion(db,key,userId,anchor) {
  db.run('UPDATE reunion_contact_clock SET pending_anchor=NULL,pending_until=NULL WHERE room=? AND account=? AND pending_anchor=?',key,userId,anchor);
}
