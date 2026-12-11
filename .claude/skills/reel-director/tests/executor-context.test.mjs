import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectContext,evaluationDigest} from '../tools/executor-context.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';

const hash=value=>createHash('sha256').update(value).digest('hex');
const cfg={configVersion:1,preferCanvas2d:true,templateRoot:'templates',themeRoot:'themes'};
const profile=()=>({id:'synthetic-v3',configurationSources:{base:'base.validation-config.json',local:'local.validation-config.json'},nodeVersion:'v22.22.1',reelVersion:'0.0.1',roles:{reelExecutable:'bin/reel',nodeBinary:'bin/node',loadedCodeClosure:['lib/a.js','lib/loader.js','lib/meta.js'],nodeDependencies:['deps/package.json'],catalogTemplateInventory:['themes/standard/theme.json','templates/card/template.json'],schemas:['schemas/project.json'],directorValidators:['validators/check.js']},effectiveConfigPath:'effective.json',effectiveConfigKeys:Object.keys(cfg),validators:[{id:'structure',version:'1.0.0',path:'validators/check.js',parameters:{strict:true,timeoutMs:12000}}]});
const item=(path,value)=>{const bytes=JSON.stringify(value);return {path,bytes,sha256:hash(bytes)};};
const inputs=(p=profile(),config=cfg)=>[...Object.values(p.roles).flat().map(path=>({path,sha256:hash(path)})),{path:'effective.json',bytes:JSON.stringify(config),sha256:hash(JSON.stringify(config))},{path:'profile.json',sha256:hash(JSON.stringify(p))},{path:'other-profile.json',sha256:hash(JSON.stringify(p))},item('base.validation-config.json',config),item('local.validation-config.json',{}),{path:'unused.json',sha256:hash('unrelated')}];
const inspect=(p=profile(),items=inputs(p),options={})=>inspectContext({profile:p,capturedInputs:items,selectedProfilePath:'profile.json',...options});
const rev=hash('sealed revision');
const digest=context=>evaluationDigest({revisionDigest:rev,context});

test('closure inputs, local modules, dependencies, schemas, templates and validators change evaluation identity',()=>{
  const base=digest(inspect());
  for(const path of ['lib/a.js','deps/package.json','schemas/project.json','templates/card/template.json','validators/check.js','bin/reel','bin/node']){
    const revised=inputs().map(x=>x.path===path?{...x,sha256:hash('different bytes')}:x);
    assert.notEqual(digest(inspect(profile(),revised)),base,path);
  }
});

test('selected profile, validator version and effective parameters are bound independently',()=>{
  const p=profile(), items=inputs(p), original=digest(inspect(p,items));
  assert.notEqual(digest(inspect(p,items,{selectedProfilePath:'other-profile.json'})),original);
  for(const validator of [{...p.validators[0],version:'1.0.1'},{...p.validators[0],parameters:{strict:true,timeoutMs:100}}]){
    const variant={...p,validators:[validator]};
    // Keep capture metadata fixed to exercise the canonical fields themselves.
    assert.notEqual(digest(inspect(variant,items)),original);
  }
});

test('projection is layered from verified source bytes, not a mutable filename',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'director-bytes-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const name='local.validation-config.json', target=path.join(dir,name);
  fs.writeFileSync(target,JSON.stringify({platformOverrides:{[process.platform]:{preferCanvas2d:true}},sensitivePresent:true}));
  const bytes=fs.readFileSync(target);
  const p=profile(), items=inputs(p).map(x=>x.path===name?{path:name,bytes,sha256:hash(bytes)}:x);
  fs.writeFileSync(target,JSON.stringify({preferCanvas2d:false}));
  const report=inspect(p,items);
  assert.equal(report.contextBasis,'SEALED_VALIDATION_PROJECTION');
  assert.equal(report.effectiveConfig.preferCanvas2d,true);
  assert.deepEqual(report.projectionSources.map(x=>x.kind),['base-config','local-config','environment-overrides']);
  assert.equal(report.projectionSources[1].platformApplied,true);
  assert.equal(report.projectionSources[1].sensitivePresent,true);
  assert.notEqual(digest(report),digest(inspect()));
  assert.throws(()=>inspect(p,items.map(x=>x.path===name?{...x,bytes:fs.readFileSync(target)}:x)),/NOT_RUN/);
});

test('missing role, selected profile or validator identity does not yield an acceptable result',()=>{
  for(const role of ['nodeDependencies','nodeBinary','schemas']){const p=profile();delete p.roles[role];assert.throws(()=>inspect(p),/NOT_RUN/);}
  assert.throws(()=>inspect(profile(),inputs().filter(x=>x.path!=='profile.json')),/NOT_RUN/);
  const unnamed=profile();unnamed.validators=[];assert.throws(()=>inspect(unnamed),/NOT_RUN/);
  assert.equal(inspect().executionStatus,'NOT_RUN');
});

test('unordered inventories normalize as sets; used is restricted to operations actually observed',()=>{
  const p=profile(),items=inputs(p), shuffled={...p,roles:{...p.roles,catalogTemplateInventory:[...p.roles.catalogTemplateInventory].reverse(),loadedCodeClosure:[...p.roles.loadedCodeClosure].reverse()}};
  const a=inspect(p,items),b=inspect(shuffled,[...items].reverse());
  assert.equal(digest(a),digest(b));
  assert.deepEqual(a.inventory.evaluationUsed,[]);
  assert.ok(a.inventory.captured.some(x=>x.path==='unused.json'));
  const used=a.inventory.identificationUsed.map(x=>x.path);
  assert.ok(used.includes('base.validation-config.json')); assert.ok(!used.includes('lib/loader.js'));
  for(const path of ['templates/card/template.json','deps/package.json','unused.json','validators/check.js'])assert.ok(!used.includes(path));
});

test('legacy or superficially edited evidence does not supply a v3 evaluation digest',()=>{
  assert.throws(()=>evaluationDigest({revisionDigest:rev,contextDigest:hash('legacy')}),/NOT_RUN/);
  const c=inspect();assert.throws(()=>digest({...c,contextBasis:'NATIVE_CONFIG_PROJECTION'}),/NOT_RUN/);
});
