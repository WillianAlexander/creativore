import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

const repo=fileURLToPath(new URL('../../../../',import.meta.url));
const cli=fileURLToPath(new URL('../tools/production-control.mjs',import.meta.url));
const root=path.join(repo,'build','director');
const invokeWith=(env,...args)=>spawnSync(process.execPath,[cli,...args],{cwd:repo,env,encoding:'utf8',timeout:6000});
const invoke=(...args)=>invokeWith({...process.env,PLAYWRIGHT_BROWSERS_PATH:''},...args);
function fixture(t){
  fs.mkdirSync(root,{recursive:true});
  const dir=fs.mkdtempSync(path.join(root,'control-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const id=path.basename(dir).toLowerCase();
  for(const name of ['project.json','scenes.json']){
    const data=JSON.parse(fs.readFileSync(path.join(repo,'tests/fixtures/projects/minimal',name),'utf8'));
    if(name==='project.json')data.id=id;else data.project=id;
    fs.writeFileSync(path.join(dir,name),JSON.stringify(data));
  }
  return dir;
}
function rejected(result,code){
  assert.equal(result.status,2,result.stderr);assert.equal(result.stderr,'');
  assert.deepEqual(JSON.parse(result.stdout),{status:'BLOCKED',code});
}

test('missing run approval is rejected before invoking native production',t=>{
  const dir=fixture(t);
  rejected(invoke('apply','run',dir,'10000'),'APPROVAL_REQUIRED');
  assert.deepEqual(fs.readdirSync(dir).sort(),['project.json','scenes.json']);
});

test('explicit Playwright cache is bound without accepting relative cache paths',t=>{
  const dir=fixture(t), cache=fs.realpathSync(dir);
  const args=['request','prepare',dir,'10000'];
  const normal=invoke(...args);
  assert.equal(normal.status,0,normal.stdout||normal.stderr);
  const selected=invokeWith({...process.env,PLAYWRIGHT_BROWSERS_PATH:cache},...args);
  assert.equal(selected.status,0,selected.stdout||selected.stderr);
  const {scope,binding}=JSON.parse(selected.stdout);
  assert.equal(scope.playwrightBrowsersPath,cache);
  assert.notEqual(binding,JSON.parse(normal.stdout).binding);
  rejected(invokeWith({...process.env,PLAYWRIGHT_BROWSERS_PATH:'relative-cache'},...args),'INVALID_BROWSER_CACHE');
  assert.deepEqual(fs.readdirSync(dir).sort(),['project.json','scenes.json']);
});

test('request binds native validation and predictable scope; prepare approval becomes stale after edit',t=>{
  const dir=fixture(t);
  const result=invoke('request','prepare',dir,'10000');assert.equal(result.status,0,result.stderr||result.stdout);
  const request=JSON.parse(result.stdout);assert.equal(request.status,'AUTHORIZATION_REQUIRED');
  assert.equal(request.scope.operation,'prepare');assert.match(request.scope.revision,/^[a-f0-9]{64}$/);
  assert.match(request.scope.validationDigest,/^[a-f0-9]{64}$/);assert.equal(request.scope.budgetMs,10000);
  assert.equal(request.scope.timing.source,'estimate');assert.equal(request.scope.output.width,1920);
  assert.match(request.attempt.id,/^[a-f0-9]{64}$/);assert.equal(request.attempt.previous,null);
  rejected(invoke('apply','prepare',dir,'10000',request.binding),'APPROVAL_REQUIRED');
  fs.appendFileSync(path.join(dir,'scenes.json'),'\n');
  const changed=invoke('request','prepare',dir,'10000');assert.equal(changed.status,0,changed.stdout);
  assert.notEqual(JSON.parse(changed.stdout).attempt.id,request.attempt.id);
  assert.notEqual(JSON.parse(changed.stdout).binding,request.binding);
  assert.deepEqual(fs.readdirSync(dir).sort(),['project.json','scenes.json']);
});
