import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {ENGINE_VERSION} from '../../../../dist/src/shared/meta.js';
import Ajv from 'ajv';

const schema=JSON.parse(fs.readFileSync(new URL('../assets/director.capture.schema.json',import.meta.url),'utf8'));
const validCapture=new Ajv({strict:true}).compile(schema);
const capture=fileURLToPath(new URL('../tools/capture.py',import.meta.url));
const context=fileURLToPath(new URL('../tools/capture-context.mjs',import.meta.url));
const repo=fileURLToPath(new URL('../../../../',import.meta.url));
const sha=b=>createHash('sha256').update(b).digest('hex');
const parse=r=>{assert.equal(r.error,undefined,r.error?.message);assert.equal(r.stderr,'');return JSON.parse(r.stdout);};
function workspace(t){
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'director-context-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const src=path.join(dir,'source'),dst=path.join(dir,'sealed');fs.mkdirSync(src,{mode:0o700});fs.mkdirSync(dst,{mode:0o700});
  const entries=[];
  function put(rel,data){const f=path.join(src,rel);fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,data,{flag:'wx'});entries.push({path:rel,sha256:sha(data)});}
  function captureFixture(name){
    const req=path.join(dir,`${name}-request.json`);fs.writeFileSync(req,JSON.stringify({sourceRoot:src,destinationRoot:dst,name,projectId:'sample',revision:1,entries}));
    return spawnSync('/usr/bin/python3',['-I','-B',capture,req],{encoding:'utf8',env:{},timeout:20000});
  }
  return {dir,src,dst,entries,put,captureFixture};
}

test('context consumes only sealed configuration bytes, fingerprints sources, and never executes evaluation',t=>{
  const {src,dst,put,captureFixture}=workspace(t);
  const projection={configVersion:1,preferCanvas2d:false,templateRoot:'engine/templates',themeRoot:'engine/themes'};
  put('base.validation-config.json',JSON.stringify({...projection,preferCanvas2d:true}));
  put('local.validation-config.json',JSON.stringify({platformOverrides:{[process.platform]:{preferCanvas2d:false}},sensitivePresent:true}));
  for(const [rel,original] of [['engine/bin/reel.js','dist/src/cli/reel.js'],['engine/lib/config.js','dist/src/config/config.js']])put(rel,fs.readFileSync(path.join(repo,original)));
  put('engine/bin/node',fs.readFileSync(process.execPath));
  put('engine/templates/card/template.json','{}');put('engine/themes/neutral/theme.json','{}');
  put('engine/schemas/example.json','{}');put('engine/validators/example.js','// fingerprint only');
  put('engine/deps/package.json','{"name":"captured-package-fixture","version":"1.0.0"}');
  put('effective.json',JSON.stringify(projection));
  put('wrong.effective-config.json',JSON.stringify({...projection,preferCanvas2d:true}));
  const profile={id:'sealed-test',nodeVersion:process.version,reelVersion:ENGINE_VERSION,configurationSources:{base:'base.validation-config.json',local:'local.validation-config.json'},roles:{reelExecutable:'engine/bin/reel.js',nodeBinary:'engine/bin/node',loadedCodeClosure:['engine/lib/config.js'],nodeDependencies:['engine/deps/package.json'],catalogTemplateInventory:['engine/templates/card/template.json','engine/themes/neutral/theme.json'],schemas:['engine/schemas/example.json'],directorValidators:['engine/validators/example.js']},effectiveConfigKeys:Object.keys(projection),effectiveConfigPath:'effective.json',validators:[{id:'structural',version:'1.0.0',path:'engine/validators/example.js',parameters:{strict:true}}]};
  put('profile.json',JSON.stringify(profile));
  put('wrong-profile.json',JSON.stringify({...profile,effectiveConfigPath:'wrong.effective-config.json'}));
  const cap=captureFixture('fixture');assert.equal(cap.status,0,cap.stdout);
  const sealed=parse(cap);assert.ok(validCapture(sealed.manifest),JSON.stringify(validCapture.errors));
  const verify=(profilePath='profile.json',env={},nodeArgs=[],name='fixture')=>spawnSync(process.execPath,[...nodeArgs,context,path.join(dst,name+'.json'),profilePath],{encoding:'utf8',env,timeout:20000});
  const good=verify();assert.equal(good.status,0,good.stdout);const value=parse(good);
  assert.deepEqual(value.context.effectiveConfig,projection);assert.equal(value.status,'NOT_RUN');assert.equal(value.executionVerified,false);assert.equal(value.humanApproval,'REQUIRED');assert.equal(value.context.closureStatus,'NOT_RUN');
  assert.deepEqual(value.context.inventory.evaluationUsed,[]);assert.ok(!value.context.inventory.identificationUsed.some(x=>x.path==='engine/lib/config.js'));
  assert.equal(value.observedRuntime.nodePath,fs.realpathSync(process.execPath));assert.deepEqual(value.observedRuntime.allowedBrokerEnvironment,[]);
  const second=captureFixture('equivalent');assert.equal(second.status,0,second.stdout);
  const equivalent=verify('profile.json',{},[],'equivalent');assert.equal(equivalent.status,0,equivalent.stdout);assert.equal(parse(equivalent).evaluationDigest,value.evaluationDigest);
  const dep=path.join(dst,parse(second).manifest.payload,'engine/deps/package.json');
  fs.chmodSync(dep,0o600);fs.writeFileSync(dep,'{}');
  const changed=verify('profile.json',{},[],'equivalent');assert.equal(changed.status,2,changed.stdout);assert.equal(parse(changed).evaluationDigest,undefined);
  // Source changes after sealing cannot alter the projection or its identity.
  fs.writeFileSync(path.join(src,'local.validation-config.json'),'{}');
  const unchanged=verify();assert.equal(unchanged.status,0,unchanged.stdout);assert.equal(parse(unchanged).evaluationDigest,value.evaluationDigest);
  for(const attempt of [verify('wrong-profile.json'),verify('profile.json',{NODE_PATH:path.join(src,'unexpected-modules')}),verify('profile.json',{},['--conditions=fixture-only'])]){
    assert.equal(attempt.status,2,attempt.stdout);const refused=parse(attempt);assert.equal(refused.status,'NOT_RUN');assert.equal(refused.evaluationDigest,undefined);
  }
  // An unrelated local environment value is never passed to the capture broker or report.
  const ambient=verify('profile.json',{DIRECTOR_FIXTURE_TOKEN:'SYNTHETIC-ENV-SENTINEL'});
  assert.equal(ambient.status,0,ambient.stdout);assert.ok(!ambient.stdout.includes('SYNTHETIC-ENV-SENTINEL'));assert.equal(parse(ambient).evaluationDigest,value.evaluationDigest);
  const sealedOverride=path.join(dst,sealed.manifest.payload,'local.validation-config.json');fs.chmodSync(sealedOverride,0o600);fs.writeFileSync(sealedOverride,'{}');
  const drift=verify();assert.equal(drift.status,2,drift.stdout);assert.equal(parse(drift).evaluationDigest,undefined);
});

test('raw native config and forbidden fields publish neither secret bytes nor their hash',t=>{
  for(const filename of ['engine.local.json','unsafe.validation-config.json']){
    const {dst,put,captureFixture}=workspace(t);const sample=JSON.stringify({apiToken:'SYNTHETIC-CONFIG-SENTINEL'});
    put(filename,sample);const attempt=captureFixture('secret-fixture');
    assert.notEqual(attempt.status,0);assert.equal(parse(attempt).status,'FAIL');
    assert.deepEqual(fs.readdirSync(dst),[]);
    for(const output of [attempt.stdout,attempt.stderr]){
      assert.ok(!output.includes('SYNTHETIC-CONFIG-SENTINEL'));assert.ok(!output.includes(sha(sample)));
    }
  }
});
