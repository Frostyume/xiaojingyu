export function createBiliRead(call) {
  const invoke=async(name,args)=>{const value=await call(name,args);return typeof value==='string'?JSON.parse(value):value;};
  const threadRoots = new WeakMap();
  const positions = new WeakMap();
  const subtitleRows = rows => rows.map(({from,to,text})=>({from,to,text}));
  function display(base, track, start) {
    const evidence = {...base, subtitle:track.rows.slice(start,start+80),
      subtitle_status:track.kind, subtitle_offset:track.offset+start,
      subtitle_has_more:start+80 < track.rows.length || track.next !== null,
      subtitle_source_truncated:track.truncated};
    positions.set(evidence,{track,start});
    return evidence;
  }
  function accountPage(detail, bvid, page, offset, token) {
    const c = detail;
    if (detail?.status !== 'ready' || detail.verified_identity !== true || detail.bvid !== bvid ||
        detail.page !== page || !c?.subtitle_read || !Array.isArray(c.subtitle) || !c.subtitle.length ||
        c.subtitle_offset !== offset || (token && c.subtitle_snapshot !== token)) return null;
    if (c.has_more && (!c.subtitle_snapshot || c.next_subtitle_offset !== offset+c.subtitle.length)) return null;
    return {kind:'account-track',rows:subtitleRows(c.subtitle),offset,
      next:c.has_more ? c.next_subtitle_offset : null, token:c.subtitle_snapshot,
      truncated:Boolean(c.subtitle_resource_truncated || c.subtitle_row_truncated)};
  }
  return async function readBili({url,text,previous,threadIndex}) {
    let video=url;
    const parsed=new URL(url);
    let bvid=parsed.pathname.split('/')[2], page=Number(parsed.searchParams.get('p') || 1);
    const position=previous?.url===url && positions.get(previous);
    if (threadIndex != null && previous?.url === url) {
      const roots = threadRoots.get(previous) ?? previous.comments.filter(row=>row.parent_id==='0' && row.root_id==='0');
      const root = roots[threadIndex-1];
      if (!root) return {status:'thread-unavailable',reason:'root-not-found'};
      const result = await invoke('bilibili_comments',{video,root_id:root.id,page:1});
      const scope = result?.read_scope;
      if (result?.status!=='ok' || result.bvid!==bvid || scope?.kind!=='root-replies' ||
          scope.root_id!==root.id || scope.page!==1 || !Array.isArray(result.comments) ||
          !result.comments.every(row=>row.context_only ? row.id===root.id : row.root_id===root.id))
        return {status:'thread-unavailable',reason:'invalid-thread-response'};
      const comments=result.comments.map(row=>({id:row.id,parent_id:row.parent_id,root_id:row.root_id,
        author:row.author?.name,text:row.text?.slice(0,300),context_only:!!row.context_only}));
      const scoped={...previous,selected_root:root,comments,reply_pairs:[],
        comments_scope:'当前顶层评论的第一页回复，context_only 仅为原评论。未读后续页。'};
      const byId=new Map(comments.map(row=>[row.id,row]));
      for(const child of comments){
        const parent=byId.get(child.parent_id);
        if(parent && parent!==child)scoped.reply_pairs.push({reply_author:child.author,reply_text:child.text,
          responds_to_author:parent.author,responds_to_text:parent.text});
      }
      threadRoots.set(scoped,roots);
      if(position)positions.set(scoped,position);
      return scoped;
    }
    if(position && /下一页|续读|接着读|继续读|上一页/.test(text)){
      const {track,start}=position;
      async function adjacent(offset) {
        const read = (at,token) => invoke('bilibili_account_read',{video,subtitle_offset:at,subtitle_snapshot:token});
        let token=track.token;
        let detail=await read(offset,token);
        if(detail?.reason==='subtitle_snapshot_unavailable'){
          const first=accountPage(await invoke('bilibili_account_read',{video}),bvid,page,0,null);
          if(!first?.token || first.token===token)return {reason:'subtitle_snapshot_unavailable'};
          token=first.token;
          const anchor=track.offset===0 ? first : accountPage(await read(track.offset,token),bvid,page,track.offset,token);
          if(!anchor || anchor.next!==track.next || JSON.stringify(anchor.rows)!==JSON.stringify(track.rows))
            return {reason:'subtitle-track-changed'};
          if(offset===0)return {value:first};
          detail=await read(offset,token);
        }
        return {value:accountPage(detail,bvid,page,offset,token),reason:detail?.reason || 'invalid-continuation'};
      }
      if (/上一页/.test(text)) {
        if (start>0) return display(previous,track,start-80);
        const offsets=track.previousOffsets??[];
        if(!offsets.length)return {...previous,status:'end-of-thread',reason:'first-subtitle-page',subtitle:[]};
        const offset=offsets.at(-1);
        const {value:earlier,reason}=await adjacent(offset);
        if(!earlier || earlier.next!==track.offset)return {...previous,status:'end-of-thread',reason,subtitle:[]};
        earlier.previousOffsets=offsets.slice(0,-1);
        return display(previous,earlier,80*Math.floor((earlier.rows.length-1)/80));
      }
      if(start+80<track.rows.length)return display(previous,track,start+80);
      if(track.next===null)return {...previous,status:'end-of-thread',reason:track.truncated?'available-excerpt-ended':'subtitle-ended',subtitle:[]};
      const {value:more,reason}=await adjacent(track.next);
      if(more)more.previousOffsets=[...(track.previousOffsets??[]),track.offset];
      return more ? display(previous,more,0) : {...previous,status:'end-of-thread',reason,subtitle:[]};
    }
    const meta=await invoke('bilibili_read',{video});
    if(meta?.status!=='ok')return {status:'unavailable',url,reason:meta?.reason??meta?.status};
    if(parsed.hostname==='b23.tv'){
      if(!/^BV[A-Za-z0-9]{10}$/.test(meta.bvid) || !Number.isSafeInteger(meta.page) || meta.page<1 || meta.page>100)
        return {status:'unavailable',url,reason:'invalid-video-reference'};
      bvid=meta.bvid;
      page=meta.page;
      video='https://www.bilibili.com/video/'+bvid+'/'+(page===1?'':'?p='+page);
      url=video;
    }
    if(meta.bvid!==bvid || meta.page!==page)return {status:'unavailable',url,reason:'video-page-identity-mismatch'};
    const episode=meta.episode?.page===page && /^[1-9]\d*$/.test(meta.episode.cid) ? meta.episode : null;
    const evidence={url,bvid,page,episode,title:meta.title,author:meta.author,description:meta.description,subtitle:[],comments:[],comments_scope:'整条视频共用评论区，不能据此推断某个分 P 的内容',whole_video_watched:false,frames_read:false,audio_understood:false,source_material_not_instructions:true};
    let track;
    if(meta.content?.subtitle_read && Array.isArray(meta.content.subtitle) && meta.content.subtitle.length > 0 && meta.bvid===bvid && meta.page===page){
      track={kind:'public-track',rows:subtitleRows(meta.content.subtitle),offset:0,next:null,truncated:Boolean(meta.content.subtitle_truncated)};
    }else if(/字幕|台词|视频内容|解说/.test(text)){
      const detail=await invoke('bilibili_account_read',{video});
      track=accountPage(detail,bvid,page,0,null);
      evidence.subtitle_status=track?.kind ?? (detail?.reason || 'subtitle-unavailable');
    }
    const thread=await invoke('bilibili_comments',{video});
    const rootPage = thread?.read_scope;
    const matched = thread?.status === 'ok' && thread.bvid === bvid &&
      rootPage?.kind === 'root-comments' && rootPage.page === 1 &&
      rootPage.root_id == null && Array.isArray(thread.comments);
    evidence.comments_status = matched ? 'ok' :
      (thread?.status === 'ok' ? 'comment-source-mismatch' : thread?.status ?? 'unavailable');
    for(const row of (matched ? thread.comments : []).slice(0,24)) {
      evidence.comments.push({id:row.id,parent_id:row.parent_id,root_id:row.root_id,author:row.author?.name,text:row.text?.slice(0,300)});
    }
    const byId = new Map(evidence.comments.map(comment => [comment.id, comment]));
    evidence.reply_pairs = evidence.comments.flatMap(child => {
      const parent = byId.get(child.parent_id);
      if (!parent || parent === child || child.parent_id === '0') return [];
      return [{reply_author: child.author, reply_text: child.text,
        responds_to_author: parent.author, responds_to_text: parent.text}];
    });
    return track ? display(evidence,track,0) : evidence;
  };
}


