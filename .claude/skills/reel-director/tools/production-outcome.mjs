// Translate evidence from the closed native child, never from mutable prior reports.
export function classifyOutcome({operation, project, code, signal, expired, report, activeLock, elapsedMs}) {
  const base={code:Number.isInteger(code)?code:null,signal:signal??null,elapsedMs};
  const unknown=reason=>({...base,state:'UNKNOWN',reason});
  if(expired)return unknown('TIMEOUT_WITH_UNCONFIRMED_TERMINATION');
  if(signal||base.code===null||activeLock)return unknown('NATIVE_TERMINATION_UNCONFIRMED');
  const result=report?.results?.[operation], native=report?.report;
  if(native?.contract!=='reel.productionreport/v1'||native.project!==project||!Array.isArray(native.stages))return unknown('NATIVE_RESULT_UNAVAILABLE');
  if(code===0&&report.ok===true&&result?.ok===true&&(operation==='prepare'||native.complete===true)){
    return {...base,state:'SUCCEEDED',reason:'NATIVE_SUCCESS'};
  }
  if(code!==0&&report.ok===false&&result?.ok===false){
    const failed=native.stages.find(s=>result.failed?.includes(s.id)&&s.status==='failed'&&typeof s.error?.code==='string');
    if(failed){
      const cancelled=['CANCELLED','CANCELED','ABORTED'].includes(failed.error.code);
      return {...base,state:cancelled?'CANCELLED':'FAILED',reason:`${failed.id}: ${failed.error.code}: ${String(failed.error.message??'').slice(0,2048)}`};
    }
  }
  return unknown('NATIVE_OUTCOME_AMBIGUOUS');
}
