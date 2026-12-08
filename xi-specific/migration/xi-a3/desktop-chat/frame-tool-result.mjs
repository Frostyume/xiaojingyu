import {createHash} from 'node:crypto';

export function frameToolResult(passage, sample) {
  if (!sample) return JSON.stringify(passage);
  const url = new URL(passage.url);
  const expectedPage = Number(url.searchParams.get('p') ?? 1);
  if (sample.status !== 'ok' || sample.evidence_level !== 'sampled-video-frames' ||
      sample.bvid !== passage.bvid || url.pathname.split('/')[2] !== sample.bvid ||
      sample.page !== expectedPage || !Array.isArray(sample.frames) ||
      !sample.frames.length || sample.frames.length > 2 ||
      sample.image_content?.length !== sample.frames.length) throw Error('Invalid frame source');
  const blocks = [];
  for (const [i, frame] of sample.frames.entries()) {
    const image = sample.image_content[i];
    if (image?.type !== 'image' || typeof image.data !== 'string' || image.data.length > 333336 ||
        !Number.isFinite(frame.time) || frame.time < 0 || frame.mimeType !== image.mimeType)
      throw Error('Invalid frame');
    const bytes = Buffer.from(image.data,'base64');
    const signature = frame.mimeType === 'image/jpeg' ? 'ffd8ff' :
      frame.mimeType === 'image/png' ? '89504e470d0a1a0a' : null;
    if (!signature || bytes.length > 250000 || !bytes.subarray(0,signature.length/2).equals(Buffer.from(signature,'hex')) ||
        bytes.toString('base64') !== image.data || createHash('sha256').update(bytes).digest('hex') !== frame.sha256)
      throw Error('Invalid frame bytes');
    blocks.push({type:'text',text:'取样时间 '+frame.time+' 秒'},
      {type:'image',source:{type:'base64',media_type:frame.mimeType,data:image.data}});
  }
  return [{type:'text',text:JSON.stringify({...passage,frames_read:true,whole_video_watched:false,audio_understood:false})}, ...blocks];
}
