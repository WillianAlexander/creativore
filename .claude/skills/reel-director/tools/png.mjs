import { readdir, lstat, readFile, realpath, opendir } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';

const sig=Buffer.from([137,80,78,71,13,10,26,10]);
const result=(findings,measurements=[],coverage={inspected:0,total:0,method:'declared PNG inventory',limitations:[]})=>({status:findings.some(f=>f.severity==='error')?'FAIL':findings.some(f=>f.severity==='warning')?'NOT_RUN':'PASS',findings,measurements,coverage});
const finding=(code,severity,description)=>({code,severity,description});
async function inspect(file) {
 const st=await lstat(file); if(!st.isFile()||st.size>64*1024*1024) throw Error('not a bounded regular file');
 const b=await readFile(file); if(b.length>64*1024*1024||b.length<33||!b.subarray(0,8).equals(sig)) throw Error('invalid PNG signature or size limit');
 let p=8,w,h,depth,color,compressed=[],ended=false;
 while(p+12<=b.length){const n=b.readUInt32BE(p); if(n>64*1024*1024||p+12+n>b.length) throw Error('invalid PNG chunk bounds'); const type=b.toString('ascii',p+4,p+8), data=b.subarray(p+8,p+8+n);
  // CRC-32 validation
  let c=0xffffffff; for(let i=p+4;i<p+8+n;i++){c^=b[i];for(let j=0;j<8;j++)c=(c>>>1)^((c&1)?0xedb88320:0);} if(((c^0xffffffff)>>>0)!==b.readUInt32BE(p+8+n)) throw Error('PNG CRC mismatch');
  if(type==='IHDR'){if(p!==8||n!==13||data[10]||data[11]) throw Error('invalid IHDR'); w=data.readUInt32BE(0);h=data.readUInt32BE(4);depth=data[8];color=data[9]; if(!w||!h||w*h>16_000_000||depth!==8||![2,6].includes(color)||data[12]!==0) throw Error('unsupported PNG format or pixel limit');}
  if(type==='IDAT') compressed.push(data); p+=n+12;if(type==='IEND'){if(n!==0||p!==b.length) throw Error('invalid IEND'); ended=true;break;}
 }
 if(!ended||!w||!compressed.length) throw Error('incomplete PNG'); const channels=color===6?4:3, stride=w*channels;
 const raw=inflateSync(Buffer.concat(compressed),{maxOutputLength:(stride+1)*h}); if(raw.length!==(stride+1)*h) throw Error('invalid PNG image data');
 const pixels=Buffer.alloc(stride*h); let q=0;
 for(let y=0;y<h;y++){const f=raw[q++],row=y*stride;for(let x=0;x<stride;x++){let a=x>=channels?pixels[row+x-channels]:0,up=y?pixels[row-stride+x]:0,ul=y&&x>=channels?pixels[row-stride+x-channels]:0,v=raw[q++]; if(f===1)v+=a;else if(f===2)v+=up;else if(f===3)v+=Math.floor((a+up)/2);else if(f===4){let z=a+up-ul,pa=Math.abs(z-a),pb=Math.abs(z-up),pc=Math.abs(z-ul);v+=pa<=pb&&pa<=pc?a:pb<=pc?up:ul;}else if(f!==0)throw Error('unsupported PNG filter');pixels[row+x]=v&255;}}
 return {b,w,h,pixels,channels};
}
const safeName=f=>typeof f==='string'&&/^[-A-Za-z0-9_.]+\.png$/i.test(f);
const allowed=(rs,a,b)=>Array.isArray(rs)&&rs.some(r=>Number.isInteger(r?.fromFrame)&&Number.isInteger(r?.toFrame)&&typeof r.reason==='string'&&r.reason.trim()&&a>=r.fromFrame&&b<=r.toFrame);
const lim={black:2/255,emptySd:.012,dark:.10,bright:.90,clip:250/255,clippedFraction:.20,edgeMargin:.02,change:.38,nearFreeze:.001};
function pixels(im) {
  const {pixels:p,w,h,channels}=im;const n=w*h;const stride=Math.max(1,Math.floor(Math.sqrt(n/4096))); const grid=[];
  let sum=0,squares=0,min=1,max=0,lo=0,hi=0;
  for(let i=0;i<n;i++){
    const k=i*channels, alpha=channels===4?p[k+3]/255:1;
    const l=alpha*(.2126*p[k]+.7152*p[k+1]+.0722*p[k+2])/255;
    sum+=l;squares+=l*l;min=Math.min(min,l);max=Math.max(max,l);lo+=l<=lim.black;hi+=l>=lim.clip;
    if(i%w%stride===0&&Math.floor(i/w)%stride===0)grid.push(l);
  }
  return {mean:sum/n,sd:Math.sqrt(Math.max(0,squares/n-(sum/n)**2)),min,max,lo:lo/n,hi:hi/n,grid};
}
async function audit({directory,inventory,allowedRepeats=[],subjectBoxes},visual){
  const findings=[],measurements=[];let inspected=0;
  const frames=inventory?.frames;
  const coverage={inspected:0,total:Array.isArray(frames)?frames.length:0,method:visual?'full-frame coded RGB luma; sampled-grid adjacent luma change; supplied normalized subject bounds':'PNG chunks, full bounded inflate, dimensions, SHA-256 and adjacent pixel equality',limitations:['Non-interlaced 8-bit RGB/RGBA only; alpha composited on black.', 'Visual anomalies are technical proxies, not judgments of cinematography or historical accuracy.']};
  const finish=()=>result(findings,measurements,{...coverage,inspected});
  const add=(code,severity,description)=>findings.push(finding(code,severity,description));
  const m=(name,value,unit)=>measurements.push({name,value,unit});
  if(!Array.isArray(frames)||!frames.length||frames.length>5000||![inventory.width,inventory.height,inventory.firstFrame,inventory.lastFrame].every(n=>Number.isSafeInteger(n)&&n>0)||frames.length*inventory.width*inventory.height>300_000_000){add('INVALID_INVENTORY','error','Invalid frame bounds, dimensions, or audit budget (5,000 frames / 300M pixels).');return finish();}
  const names=new Set(); let valid=true;
  for(const [i,f] of frames.entries()){
    if(!f||f.n!==inventory.firstFrame+i){add('FRAME_NUMBERING','error',`Invalid or discontinuous frame number at position ${i}.`);valid=false;}
    if(!safeName(f?.file)||names.has(f.file)){add('UNSAFE_FILENAME','error',`Unsafe or duplicate PNG basename at position ${i}.`);valid=false;}
    else names.add(f.file);
    if(typeof f?.sha256!=='string'||!(/^[a-f0-9]{64}$/).test(f.sha256)){add('INVALID_HASH','error',`Missing or invalid expected SHA-256 at position ${i}.`);valid=false;}
  }
  if(frames.length!==inventory.lastFrame-inventory.firstFrame+1){add('FRAME_RANGE','error','Declared bounds do not match frame count.');valid=false;}
  if(!valid)return finish(); // Do not open a single frame if any path is unsafe.
  try {
    if(path.resolve(directory)!==await realpath(directory))throw Error('symlink directory');
    const dir=await opendir(directory); let entries=0; for await(const e of dir){if(++entries>5000){add('DIRECTORY_LIMIT','error','Directory entry limit exceeded.');return finish();}if(!names.has(e.name))add('EXTRA_FILE','error',`Undeclared entry: ${e.name}.`);}
  }catch(e){add('DIRECTORY_ERROR','error',`Cannot use frame directory: ${e.message}`);return finish();}
  if(visual){for(const [name,v] of Object.entries(lim))m(`threshold_${name}`,v,'ratio');coverage.limitations.push('Motion proxies do not distinguish intentional cuts from unexpected cuts; subject bounds must be supplied for each frame.');}
  let previous, decodedPixels=0, cropMissing=false;
  for(const f of frames){
    try {
      const im=await inspect(path.join(directory,f.file));decodedPixels+=im.w*im.h;
      if(decodedPixels>300_000_000){add('DECODE_LIMIT','error','Decoded pixel budget exceeded.');return finish();}
      if(im.w!==inventory.width||im.h!==inventory.height){add('RESOLUTION_MISMATCH','error',`Frame ${f.n} resolution mismatch.`);previous=undefined;continue;}
      inspected++;
      if(createHash('sha256').update(im.b).digest('hex')!==f.sha256)add('HASH_MISMATCH','error',`Frame ${f.n} hash mismatch.`);
      const equal=previous&&previous.im.pixels.equals(im.pixels);const permit=previous&&allowed(allowedRepeats,previous.n,f.n);
      if(equal)add(permit?'ALLOWED_REPEAT':'FREEZE',permit?'info':'error',`Frames ${previous.n} and ${f.n} have identical decoded pixels${permit?' within a declared repeat interval':''}.`);
      let v;
      if(visual){
        v=pixels(im);const label=`frame_${f.n}`;
        m(`${label}_mean_luma`,v.mean,'normalized luma');m(`${label}_luma_sd`,v.sd,'normalized luma');m(`${label}_shadow_clip`,v.lo,'fraction of pixels');m(`${label}_highlight_clip`,v.hi,'fraction of pixels');
        if(v.max<=lim.black)add('BLACK_FRAME','error',`Frame ${f.n} has no visible luma above 2/255.`);
        else if(v.sd<lim.emptySd)add('NEAR_EMPTY','info',`Frame ${f.n} has nearly uniform luma; inspect it for intentional blank content.`);
        if(v.mean<lim.dark||v.mean>lim.bright)add('EXPOSURE_OUTLIER','info',`Frame ${f.n} mean luma outside the heuristic range.`);
        if(Math.max(v.lo,v.hi)>lim.clippedFraction)add('CLIPPING_OUTLIER','info',`Frame ${f.n} has more than 20% shadow or highlight clipping by proxy.`);
        const box=subjectBoxes?.[String(f.n)];
        if(!Array.isArray(box)||box.length!==4||!box.every(Number.isFinite)||box[0]>=box[2]||box[1]>=box[3])cropMissing=true;
        else {const margin=Math.min(box[0],box[1],1-box[2],1-box[3]);m(`${label}_subject_margin`,margin,'fraction of image');if(margin<0)add('CROP','error',`Declared subject bounds extend beyond frame ${f.n}.`);else if(margin<lim.edgeMargin)add('NEAR_EDGE','info',`Declared subject margin below 2% in frame ${f.n}.`);}
        if(previous?.v){const d=v.grid.reduce((sum,x,i)=>sum+Math.abs(x-previous.v.grid[i]),0)/v.grid.length;m(`${label}_adjacent_change`,d,'normalized luma difference');if(d>lim.change)add('ABRUPT_CHANGE','info',`Large luma change into frame ${f.n}; cuts may be intentional.`);if(!equal&&!permit&&d<=lim.nearFreeze)add('NEAR_FREEZE','info',`Very low sampled luma change into frame ${f.n}; check for intended hold.`);}
      }
      previous={n:f.n,im,v};
    }catch(e){previous=undefined;add(e.code==='ENOENT'?'MISSING_FRAME':'CORRUPT_PNG','error',`Frame ${f.n}: ${e.message}`);}
  }
  if(visual&&cropMissing)add('CROP_NOT_RUN','warning','Crop/framing not measured for every frame: complete, ordered normalized subject bounds were not supplied.');
  return finish();
}
export const auditPng = opts=>audit(opts,false);
export const auditVisual = opts=>audit(opts,true);
