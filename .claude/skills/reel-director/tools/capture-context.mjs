import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {inspectContext,evaluationDigest} from './executor-context.mjs';

const captureTool=fileURLToPath(new URL('./capture.py',import.meta.url));
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const say=result=>process.stdout.write(JSON.stringify(result,null,2)+'\n');
const blocked={status:'NOT_RUN',executionVerified:false,humanApproval:'REQUIRED'};
const isStartupVariable=name=>/^(NODE_|DYLD_|LD_)/.test(name);

try {
  const args=process.argv.slice(2);
  if(args.length!==2){process.stderr.write('Usage: node capture-context.mjs <seal.json> <captured-profile.json>\n');process.exitCode=2;}
  else if(process.execArgv.length||Object.keys(process.env).some(name=>isStartupVariable(name)&&process.env[name])){
    say({...blocked,reason:'Unexpected Node or dynamic-loader startup options.'});process.exitCode=2;
  } else {
    const result=spawnSync('/usr/bin/python3',['-I','-B',captureTool,'--context-inputs',...args],{encoding:'utf8',env:{},timeout:120000,maxBuffer:16*1024*1024,shell:false});
    if(result.error||result.status!==0)throw new Error('capture broker rejected inputs');
    const data=JSON.parse(result.stdout);
    const nodePath=fs.realpathSync(process.execPath);
    const runtime={version:process.version,sha256:hash(nodePath)};
    const identificationTools=['capture.py','capture-context.mjs','executor-context.mjs'].map(name=>({path:`tools/${name}`,sha256:hash(new URL(`./${name}`,import.meta.url))}));
    const context=inspectContext({...data,selectedProfilePath:args[1],identificationTools,runtime});
    say({...blocked,contextBasis:context.contextBasis,revisionDigest:data.revisionDigest,
      observedRuntime:{nodePath,...runtime,allowedBrokerEnvironment:[],environmentOverrides:[]},
      evaluationDigest:evaluationDigest({revisionDigest:data.revisionDigest,context}),context});
  }
} catch {
  say({...blocked,reason:'Seal or effective context could not be verified; check the pinned local inputs and runtime.'});process.exitCode=2;
}
