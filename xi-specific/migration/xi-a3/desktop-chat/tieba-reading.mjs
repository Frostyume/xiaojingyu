const numerals = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
export function tiebaPageRequest(text) {
  return /^(?:请)?(?:看看|看一下|看|读一下|读|翻到|翻至|跳到|回到)?\s*(?:这个帖子的?|这帖的?)?第\s*[0-9一二两三四五六七八九十]+\s*页/u.test(text.trim()) ||
    /下一页|往后翻|接着翻|上一页|往前翻/u.test(text);
}

function requestedPage(text) {
  const value = /第\s*([0-9一二两三四五六七八九十]+)\s*页/u.exec(text)?.[1];
  return value ? readingPageNumber(value) : null;
}

export function readingPageNumber(value) {
  if (value === '一百') return 100;
  if (/^\d+$/.test(value)) return Number(value);
  if (numerals[value]) return numerals[value];
  const tens = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/u.exec(value);
  return tens ? (numerals[tens[1]] || 1) * 10 + (numerals[tens[2]] || 0) : NaN;
}

export function createTiebaReading(call) {
  return async function readTieba({ url, text, previous }) {
    const target = new URL(url);
    const id = /^\/p\/(\d+)\/?$/.exec(target.pathname)?.[1];
    if (target.protocol !== 'https:' || target.hostname !== 'tieba.baidu.com' || !id)
      throw Error('需要普通贴吧帖子链接');
    const prior = previous?.thread_id === id ? previous : null;
    const step=/上一页|往前翻/u.test(text) ? -1 : /下一页|往后翻|接着翻/u.test(text) ? 1 : 0;
    const page = requestedPage(text) ?? (prior ? Math.max(1,prior.page+step) : Number(target.searchParams.get('pn') ?? 1));
    if (!Number.isSafeInteger(page) || page < 1 || page > 9999) throw Error('贴吧页码超出读取范围');
    const result = await call('tieba_public_thread', { thread_id: id, page });
    const evidence = { platform: 'tieba', thread_id: id, url: 'https://tieba.baidu.com/p/' + id + '?pn=' + page,
      page, status: result.status, title: result.title, comments: [] };
    if (result.status !== 'page-read') return evidence;
    const previousLast = prior?.page === page - 1 ? prior.last_floor : null;
    const seen = new Set();
    const rows = (result.comments || []).filter(row => {
      if (!Number.isSafeInteger(row.floor) || row.floor < 1 || seen.has(row.floor) || !row.content) return false;
      seen.add(row.floor);
      return true;
    });
    const last = seen.size ? Math.max(...seen) : null;
    evidence.last_floor = last;
    if (result.page_clamped || (last !== null && (last < page || last <= (previousLast ?? 0)))) {
      return { ...evidence, status: 'end-of-thread', note: '返回楼层与请求页不符或全已读，不能当作新的回复。' };
    }
    evidence.comments = rows.filter(row => row.floor > (previousLast ?? 0))
      .map(({ floor, author, content }) => ({ floor, author, content }));
    const opening = page === 1 ? evidence.comments.find(row => row.floor === 1) : null;
    if (opening?.author) evidence.thread_opener = {author:opening.author, floor:1, page:1};
    else if (page > 1 && prior?.thread_opener) evidence.thread_opener = prior.thread_opener;
    evidence.note = '仅当前页可见楼层。作者是该楼发言人；没有明确引用时不能推断回复对象。';
    return evidence;
  };
}
