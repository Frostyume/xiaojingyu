export function privateDiscussionSource(value) {
  let url; try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const platform = url.hostname === 'www.bilibili.com' ? 'bilibili' : url.hostname === 'tieba.baidu.com' ? 'tieba' : null;
  const id = platform === 'bilibili' ? /^\/video\/(BV[0-9A-Za-z]{10})\/?$/.exec(url.pathname)?.[1] :
    platform === 'tieba' ? /^\/p\/([1-9][0-9]{0,19})\/?$/.exec(url.pathname)?.[1] : null;
  if (!id) return null;
  const pages = url.searchParams.getAll(platform === 'bilibili' ? 'p' : 'pn');
  if (pages.length > 1 || (pages.length && !/^[1-9]\d{0,3}$/.test(pages[0]))) return null;
  const page = Number(pages[0] || 1);
  if (page > 1) return platform === 'tieba' ? {platform,id,page} : null;
  return {platform,id};
}

export function discussionEvidence(target, result) {
  if (!target || !Array.isArray(result?.comments)) return null;
  const bili = target.platform === 'bilibili';
  const page = target.page ?? 1;
  const actual = bili ? null : privateDiscussionSource(result.final_url);
  if (bili ? result.status !== 'ok' || result.bvid !== target.id || result.read_scope?.page !== 1 || result.read_scope?.kind !== 'root-comments' :
    result.status !== 'page-read' || actual?.platform !== 'tieba' || actual.id !== target.id ||
    (actual.page ?? 1) !== page || result.page !== page || result.page_clamped) return null;
  const byId = new Map(), conflicting = new Set();
  const authorName = v => typeof v === 'string' ? v.trim().slice(0,64) : '';
  for (const c of result.comments) {
    const id = bili ? c?.id : c?.floor, author = authorName(bili ? c?.author?.name : c?.author), body = bili ? c?.text : c?.content;
    if (!author || typeof body !== 'string' || !body.trim()) continue;
    if (bili && (typeof id !== 'string' || !/^[1-9]\d{0,19}$/.test(id) || typeof c.parent_id !== 'string' || !/^\d{1,20}$/.test(c.parent_id))) continue;
    if (!bili && (!Number.isSafeInteger(id) || id < 1)) continue;
    const row = {...bili ? {id,parent_id:c.parent_id} : {floor:id}, author, text:body.trim().slice(0,150)};
    const previous = byId.get(id);
    if (!previous) byId.set(id,row);
    else if (previous.author !== row.author || previous.text !== row.text || previous.parent_id !== row.parent_id) conflicting.add(id);
  }
  const rows = [];
  for (const [id,row] of byId) {
    if (!conflicting.has(id)) rows.push(row);
    if (rows.length === 4) break;
  }
  if (!rows.length) return null;
  return {platform:target.platform,id:target.id,page,scope:bili?'评论区首屏摘录，未读画面或音频；父评论未在摘录中时不推测其作者':`帖子第${page}页可见楼层摘录，未核实楼主身份或回复对象`,rows};
}

export function groundedPrivateReaction(detail, note) {
  const rows = detail?.rows || [];
  const thought = typeof note?.reaction === 'string' ? note.reaction.trim() : '';
  let row = rows.find((item, i) => note?.sourceRow === "R" + (i + 1) || String(item.id ?? item.floor) === String(note?.sourceRow));
  let quote = typeof note?.quote === 'string' ? note.quote.trim() : '';
  if (note?.sourceRow == null && note?.quote == null) {
    const excerpts = [...thought.matchAll(/[“「‘]([^”」’]{2,36})[”」’]/gu)];
    if (excerpts.length !== 1) return null;
    quote = excerpts[0][1];
    const matches = rows.filter(item => item.text.includes(quote));
    if (matches.length !== 1) return null;
    row = matches[0];
  }
  if (!row || quote.length < 2 || quote.length > 36 || !row.text.includes(quote)) return null;
  if (/[\r\n「」]/u.test(quote + row.author)) return null;
  if (!thought || thought.length > 90 || /[\r\n]/u.test(thought)) return null;
  // Media claims can omit the subject entirely (e.g. 正看得起劲就没了).
  // Render quoted speech separately before inspecting the bot's own reaction.
  const mediaClaim = /(?:看|听)(?:得|到|见|完|着|了|起来|起劲)|(?:正|刚|亲眼|亲耳|亲自|一直)(?:在)?(?:看|听)|画面|镜头|片头|片尾|配乐|音轨|解说|背景音|(?:视频|片子).{0,5}(?:短|长|好看|好听)|(?:还没|没来得及)(?:看|听)|一闪而过/u;
  const lead = /^[“「‘]([^”」’]{2,36})[”」’][，、。…\s]*/u.exec(thought);
  const ownThought = lead?.[1] === quote ? thought.slice(lead[0].length) : thought;
  const playbackCheck = ownThought
    .replace(/(?:看见|看到|看了)(?:这|那)(?:条|句|段|个|则)?(?:评论|留言|回帖|楼层|吐槽|说法|比喻|话)/gu, '读到文字')
    .replace(/听起来(?:倒|挺|更|很|蛮)?像(?:是)?(?:一)?(?:个|句|种)?(?:冷笑话|玩笑|反问|双关|谐音梗|比喻|调侃)/gu, '文字联想');
  // A named author's exact comment fragment is a witnessed text attribution.
  const quoteChecked = playbackCheck.split(row.author+'说').map((part,index)=>{
    if (!index) return part;
    const fragment=/^[^，。！？；、\n]{2,36}/u.exec(part)?.[0];
    return fragment && row.text.includes(fragment) ? '转述评论'+part.slice(fragment.length) : part;
  }).join('');
  const remaining = quoteChecked
    .replace(/(?:画面|视频)(?:和声音|和音频)?(?:都)?(?:没有|没)(?:看到|看过|看|听到)/gu,'未看')
    .replace(/(?:没有|没)(?:看过|看到|看)视频(?:画面)?/gu,'未看')
    .replace(/(?:没看到|看不到|没有看到)(?:画面|镜头)|(?:没听到|听不到|没有听到)(?:声音|音频|解说)/gu,'未接触');
  const playbackCompletion = /(?:视频|短片|片子|整段).{0,5}(?:刷完|播完|重刷|重播)|(?:刷完|重刷|重播).{0,5}(?:视频|短片|片子)/u;
  const vocalPerformance = /(?:主播|主持人|配音员|配音演员|歌手|UP主|up主).{0,5}(?:一嗓子|喊声|唱腔|颤音|声线|吼声)/u;
  if (!ownThought || mediaClaim.test(remaining) || playbackCompletion.test(remaining) || vocalPerformance.test(remaining)) return null;
  const byline = detail.platform === 'tieba' ? `${row.floor}楼的${row.author}` : row.author;
  return {reaction:`${byline}写了「${quote}」。${ownThought}`, source:{row:String(row.id ?? row.floor),author:row.author,quote}};
}
