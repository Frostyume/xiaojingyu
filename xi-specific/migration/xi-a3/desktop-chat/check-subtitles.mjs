import assert from 'node:assert/strict';
import {createBiliRead} from './bili-reading.mjs';
import {createPlatformReading} from './platform-reading.mjs';
const id='BV1btH36uEru', url='https://www.bilibili.com/video/'+id+'/?p=2';
const base={status:'ready',verified_identity:true,bvid:id,page:2,subtitle_read:true,subtitle:[{from:3,to:4,text:'subtitle-only'}],subtitle_offset:0,has_more:false};
for(const delta of [{},{verified_identity:false},{bvid:'BV1Dcxy66E7Q'},{page:1},{subtitle_offset:40},{has_more:true,next_subtitle_offset:1}]){
 const requests=[]; const readBili=createBiliRead(async(name,args)=>{
   requests.push(name);
   if(name==='bilibili_read')return {status:'ok',bvid:id,page:2,title:'metadata',content:{}};
   if(name==='bilibili_comments')return {status:'ok',comments:[{id:'c',text:'comment-only'}]};
   return {...base,...delta};
 });
 const service=createPlatformReading({readBili,discuss:({passage})=>passage});
 const first=await service.answer('a','initial','看看 '+url);
 assert.equal(first.subtitle.length,0);
 const next=await service.answer('a','follow','刚才字幕里说什么？');
 assert.equal(next.subtitle.length,Object.keys(delta).length?0:1);
 assert.equal(next.comments[0].text,'comment-only');
 assert.equal(next.whole_video_watched,false); assert.equal(next.audio_understood,false);
 assert.equal(requests.filter(x=>x==='bilibili_account_read').length,1);
 assert.equal(await service.answer('b','follow','刚才字幕里说什么？'),null);service.close();
}
console.log('PASS metadata follow-up, account identity, BV and part binding, cursor integrity and session separation');

const calls = [];
const reader = createBiliRead(async (name, args) => {
  if (name === 'bilibili_read') return {status:'ok', bvid:id, page:2, content:{}};
  if (name === 'bilibili_comments') return {status:'ok', comments:[]};
  const offset = args.subtitle_offset ?? 0;
  calls.push(offset);
  const length = offset === 0 ? 100 : 12;
  const subtitle = Array.from({length}, (_, i) => ({
    from:offset+i, to:offset+i+1, text:String(offset+i)
  }));
  return {...base, subtitle, subtitle_offset:offset, subtitle_snapshot:'fixture',
    has_more:offset===0, next_subtitle_offset:offset===0 ? length : null};
});
const router = createPlatformReading({readBili:reader, discuss:({passage})=>passage});
try {
  for (const [index, [text, start, count]] of [
    ['看看字幕 '+url, 0, 80], ['下一页', 80, 20], ['下一页', 100, 12],
    ['下一页', null, 0], ['上一页', 80, 20], ['上一页', 0, 80]
  ].entries()) {
    const page = await router.answer('paging', String(index), text);
    if (count) {
      assert.equal(page.subtitle.length, count);
      assert.equal(page.subtitle[0].from, start);
    } else {
      assert.equal(page, '字幕已经读完啦。');
    }
  }
  assert.deepEqual(calls, [0, 100, 0]);
} finally {
  router.close();
}
console.log('PASS forward, end and reverse across source pages');
