const limits=['Offline JSON only. AABB overlap is a broad-phase signal, not triangle-level collision proof. Measurements cannot establish unsampled behavior or historical or artistic quality. Units assume metres and frames.'];
const vec=v=>Array.isArray(v)&&v.length===3&&v.every(Number.isFinite);
const delta=(a,b)=>Math.hypot(...a.map((v,i)=>v-b[i]));
const bounds=b=>vec(b?.min)&&vec(b?.max)&&b.min.every((v,i)=>v<b.max[i]);
export function auditGeometry({fixture}={}) {
  const findings=[],measurements=[];const add=(code,severity,description)=>findings.push({code,severity,description});const m=(name,value,unit)=>measurements.push({name,value,unit});
  const samples=fixture?.samples;let inspected=0,total=0;
  const report=()=>({status:findings.some(f=>f.severity==='error')?'FAIL':!inspected||findings.some(f=>f.severity==='warning')?'NOT_RUN':'PASS',findings,measurements,coverage:{inspected,total,method:'sampled AABB pairs, signed contact distances and per-frame pose deltas',limitations:limits}});
  if(!Array.isArray(samples)||samples.length<1||samples.length>1000||samples.some((s,i)=>!Number.isSafeInteger(s?.frame)||s.frame<0||i&&s.frame<=samples[i-1].frame)){
    add('GEOMETRY_EVIDENCE_MISSING','warning','Provide 1–1000 ordered unique offline frames.');return report();
  }
  const pairs=fixture.checkedPairs??[],contacts=fixture.expectedContacts??[],tracked=fixture.trackedObjects??[];
  if(![pairs,contacts,tracked].every(v=>Array.isArray(v)&&v.length<=128)||pairs.some(p=>!Array.isArray(p)||p.length!==2||p[0]===p[1]||!p.every(s=>typeof s==='string'))||tracked.some(s=>typeof s!=='string')||contacts.some(c=>typeof c?.object!=='string'||typeof c?.surface!=='string')){
    add('GEOMETRY_EVIDENCE_INVALID','warning','Invalid pair, contact or trajectory declarations.');return report();
  }
  const tolerance=fixture.contactToleranceM??.025,objectStep=fixture.objectStepMPerFrame??.60,cameraStep=fixture.cameraStepMPerFrame??.12;
  if(![tolerance,objectStep,cameraStep].every(n=>Number.isFinite(n)&&n>0)){add('GEOMETRY_THRESHOLD_INVALID','warning','Thresholds must be finite and positive.');return report();}
  m('contact_tolerance',tolerance,'metres');m('object_speed_limit',objectStep,'metres/frame');m('camera_speed_limit',cameraStep,'metres/frame');
  for(const s of samples){
    for(const [left,right] of pairs){
      total++;const a=s.objects?.[left],b=s.objects?.[right];
      if(!bounds(a)||!bounds(b)){add('PAIR_NOT_RUN','warning',`Missing valid bounds for ${left}/${right} at frame ${s.frame}.`);continue;}
      inspected++;const overlap=a.min.every((v,i)=>v<b.max[i]&&a.max[i]>b.min[i]);
      if(overlap)add('BOUNDS_INTERSECTION','error',`Positive-volume bounds overlap for ${left}/${right} at frame ${s.frame}.`);
    }
    for(const {object,surface} of contacts){
      total++;const measured=Array.isArray(s.contacts)?s.contacts.find(c=>c?.object===object&&c.surface===surface):undefined;
      if(!Number.isFinite(measured?.clearance)){add('CONTACT_NOT_RUN','warning',`Missing ${object}/${surface} distance at frame ${s.frame}.`);continue;}
      inspected++;m(`clearance_${object}_${s.frame}`,measured.clearance,'metres');
      if(measured.clearance>tolerance)add('FLOATING_CONTACT','error',`${object} floats above ${surface} at frame ${s.frame}.`);
      if(measured.clearance< -tolerance)add('SURFACE_PENETRATION','error',`${object} penetrates ${surface} at frame ${s.frame}.`);
    }
  }
  function steps(get,name,limit,isCamera=false){
    if(samples.length<2){add('POSE_NOT_RUN','warning',`No sampled transition for ${name}.`);return;}
    for(let i=1;i<samples.length;i++){
      const a=samples[i-1],b=samples[i],pa=get(a),pb=get(b);total++;
      if(!vec(pa)||!vec(pb)){add('POSE_NOT_RUN','warning',`Missing ${name} pose at ${a.frame}–${b.frame}.`);continue;}
      inspected++;const step=delta(pa,pb)/(b.frame-a.frame);m(`${name}_step_${b.frame}`,step,'metres/frame');
      if(step>limit)add(isCamera?'CAMERA_STEP':'TRAJECTORY_STEP','error',`${name} exceeds the sampled pose delta limit at frame ${b.frame}.`);
      if(isCamera&&(a.camera.id!==b.camera.id||a.camera.cut===true||b.camera.cut===true))add('CAMERA_CUT','error',`Camera cut declared at frame ${b.frame}.`);
    }
  }
  for(const id of tracked)steps(s=>s.objects?.[id]?.position,id,objectStep);
  if(fixture.checkCamera===true)steps(s=>s.camera?.position,'camera',cameraStep,true);
  if(!total)add('GEOMETRY_CHECKS_NOT_RUN','warning','No measurable comparisons were declared.');
  return report();
}
