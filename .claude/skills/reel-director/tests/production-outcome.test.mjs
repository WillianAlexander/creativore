import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyOutcome} from '../tools/production-outcome.mjs';

const base={operation:'run',project:'demo',code:1,signal:null,expired:false,activeLock:false,elapsedMs:42};
const failed=code=>({ok:false,results:{run:{ok:false,failed:['render']}},report:{contract:'reel.productionreport/v1',project:'demo',complete:false,stages:[{id:'render',status:'failed',error:{code,message:'browser not found'}}]}});

test('closed technical failure preserves stage, code and reason; explicit cancellation is distinct',()=>{
  assert.deepEqual(classifyOutcome({...base,report:failed('PROCESS_FAILED')}),{
    state:'FAILED',code:1,signal:null,elapsedMs:42,reason:'render: PROCESS_FAILED: browser not found',
  });
  assert.equal(classifyOutcome({...base,report:failed('CANCELLED')}).state,'CANCELLED');
});

test('missing outcome, wrong project, timeout, active lock and interruption never become failure',()=>{
  for(const patch of [{expired:true},{activeLock:true},{signal:'SIGINT'},{code:null},{report:undefined},{project:'other'}]){
    assert.equal(classifyOutcome({...base,report:failed('PROCESS_FAILED'),...patch}).state,'UNKNOWN');
  }
});

test('run success requires native completion, not exit zero alone',()=>{
  const valid={ok:true,results:{run:{ok:true}},report:{contract:'reel.productionreport/v1',project:'demo',complete:true,stages:[]}};
  assert.equal(classifyOutcome({...base,code:0,report:valid}).state,'SUCCEEDED');
  assert.equal(classifyOutcome({...base,code:0,report:{...valid,report:{...valid.report,complete:false}}}).state,'UNKNOWN');
});
