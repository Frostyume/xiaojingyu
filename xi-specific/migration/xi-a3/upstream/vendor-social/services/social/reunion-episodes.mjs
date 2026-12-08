/** Supply the upstream reunion planner with episodes attributable to the returning speaker. */
export function reunionEpisodes(social, {key,userId,anchor,now}) {
  if (!/^(group|private):[1-9]\d*$/.test(key) || !/^[1-9]\d*$/.test(userId) ||
      !Number.isSafeInteger(anchor) || anchor<=0 || anchor>now ||
      (key.startsWith('private:') && key!=='private:'+userId)) return [];
  if (!social.graph || !social.episodes) return [];
  const personId=social.graph.resolveAccount({accountId:userId})?.personId;
  if (!personId) return [];
  const list=social.episodes.list({groupKey:key,personId,until:anchor,viewer:social.viewerForKey(key),now,limit:50});
  return list.filter(e=>e.participants.some(p=>p.personId===personId && ['speaker','target'].includes(p.role)));
}
