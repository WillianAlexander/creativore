const report=(status,findings,measurements,inspected,total,limitations)=>({status,findings,measurements,coverage:{inspected,total,method:'exact integer/rational stream timing and frame counts',limitations}});
const integer=x=>{if(typeof x==='number'&&!Number.isSafeInteger(x)||!/^\d{1,40}$/.test(String(x)))throw Error('invalid nonnegative integer');return BigInt(x);};
const rational=value=>{const m=/^(\d{1,40})\/(\d{1,40})$/.exec(String(value));if(!m||BigInt(m[2])===0n||BigInt(m[1])===0n)throw Error('invalid positive rational');return [BigInt(m[1]),BigInt(m[2])];};
const gcd=(a,b)=>b===0n?a:gcd(b,a%b);
const fmt=([n,d])=>{const g=gcd(n,d);return `${n/g}/${d/g}`;};
const equal=([a,b],[c,d])=>a*d===b*c;
export function auditTemporal({target,probe,nativeQc}={}) {
  const findings=[],measurements=[];
  const limitations=['FFprobe duration_ts and time_base are exact in stream ticks. Decimal container duration is informational only. Average FPS does not certify constant frame spacing; packet timestamps are not inspected. A green native QC is not acceptance against the Director plan.'];
  const add=(code,severity,description)=>findings.push({code,severity,description});
  const measure=(name,value,unit)=>measurements.push({name,value,unit});
  const streams=Array.isArray(probe?.streams)?probe.streams:[];
  const selected=streams.filter(s=>s?.codec_type==='video'||s?.codec_type==='audio');let inspected=0;
  try {
    const [fn,fd]=typeof target?.fps==='object'?rational(`${target.fps.num}/${target.fps.den}`):typeof target?.fps==='number'?rational(`${target.fps}/1`):rational(target?.fps);
    const count=integer(target.frames);if(!count)throw Error('target frame count must be positive');
    const expected=[count*fd,fn];measure('target_duration',fmt(expected),'seconds');
    const video=selected.find(s=>s.codec_type==='video');
    if(!video||selected.filter(s=>s.codec_type==='video').length!==1)throw Error('one video stream required');
    for(const track of selected){
      const audio=track.codec_type==='audio';
      if(track.duration_ts==null||!track.time_base){add('EXACT_DURATION_NOT_RUN','warning',`No exact ${track.codec_type} stream ticks and time base.`);continue;}
      const [tn,td]=rational(track.time_base), actual=[integer(track.duration_ts)*tn,td];
      measure(audio?'audio_duration':'actual_video_duration',fmt(actual),'seconds');inspected++;
      if(!equal(actual,expected))add('DURATION_MISMATCH','error',`${track.codec_type} duration ${fmt(actual)} s differs from target ${fmt(expected)} s.`);
    }
    const observed=video.nb_read_frames??video.nb_frames, avg=video.avg_frame_rate;
    if(observed==null||observed==='N/A')add('FRAME_COUNT_NOT_RUN','warning','No observed video frame count.');
    else {const n=integer(observed);measure('actual_frames',String(n),'frames');if(n!==count)add('FRAME_COUNT_MISMATCH','error',`${n} frames differ from target ${count}.`);}
    if(avg&&avg!=='0/0'){const rate=rational(avg);measure('average_fps',fmt(rate),'frames/second');if(!equal(rate,[fn,fd]))add('FPS_MISMATCH','error','Observed average video FPS differs from the plan.');}
    else if(observed==null||observed==='N/A')add('FPS_NOT_RUN','warning','No observed average FPS and no count from which to infer it.');
    if(probe.format?.duration!=null)measure('reported_container_duration',String(probe.format.duration),'seconds (reported decimal)');
    if(nativeQc?.ok===true||nativeQc?.status==='PASS')add('NATIVE_QC_NOT_DURATION_PROOF','info','Native QC passed but does not establish the target duration.');
  }catch(e){add('TEMPORAL_EVIDENCE_INVALID','warning',e.message);}
  return report(findings.some(f=>f.severity==='error')?'FAIL':findings.some(f=>f.severity==='warning')?'NOT_RUN':'PASS',findings,measurements,inspected,Math.max(1,selected.length),limitations);
}
