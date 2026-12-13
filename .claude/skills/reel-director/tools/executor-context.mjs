import {createHash} from 'node:crypto';

const contract = 'director.executor-context/v3';
const requiredRoles = Object.freeze([
  'reelExecutable', 'nodeBinary', 'loadedCodeClosure', 'nodeDependencies',
  'catalogTemplateInventory', 'schemas', 'directorValidators',
]);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const fail = message => { throw new Error(`Executor context NOT_RUN: ${message}`); };
const hex = x => typeof x==='string' && /^[a-f0-9]{64}$/.test(x);
const logical = x => typeof x==='string' && x.length<=1024 && !/[\\:\u0000-\u001f]/.test(x) && x.split('/').every(p=>p&&p!=='.'&&p!=='..');
const pathOK = x => logical(x) && /^[A-Za-z0-9_.\/-]{1,240}$/.test(x);
const versionOK = x => typeof x==='string' && /^v?\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(x);
const slug = x => typeof x==='string' && /^[a-z][a-z0-9-]{0,63}$/.test(x);
const configTypes = {configVersion:Number.isSafeInteger,preferCanvas2d:v=>typeof v==='boolean',templateRoot:pathOK,themeRoot:pathOK};
const compare = (a,b) => a<b?-1:a>b?1:0;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value==='object') return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
  return value;
}
const contextHash = body => sha256(`${contract}\0`+JSON.stringify(canonical(body)));

function parameters(values) {
  if(!values||typeof values!=='object'||Array.isArray(values)||Object.keys(values).length>128||Object.entries(values).some(([k,v])=>!(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/).test(k)||!(typeof v==='boolean'||Number.isFinite(v)))) fail('validator parameters must be named booleans or finite numbers');
  return canonical(values);
}

/**
 * The broker supplies the parsed selected profile and hashes of verified copied
 * inputs. Only the CLI supplies the observed Node runtime identity.
 * Records and digests are diagnostic, not signatures or execution attestations.
 */
export function inspectContext({profile,selectedProfilePath,capturedInputs,runtime,identificationTools=[]}={}) {
  if(!profile||typeof profile!=='object'||!profile.roles||typeof profile.roles!=='object'||!slug(profile.id)) fail('identified profile with explicit role paths is required');
  if(!Array.isArray(capturedInputs)||capturedInputs.length>5000) fail('capturedInputs must be a bounded captured artifact array');
  const byPath=new Map();
  for(const item of capturedInputs){
    if(!item||!logical(item.path)||!hex(item.sha256)||byPath.has(item.path)) fail('captured artifact identity is missing, invalid, or duplicated');
    byPath.set(item.path,item);
  }
  const ref=path=>{
    if(!pathOK(path)||!byPath.has(path)) fail('declared logical path has no captured identity');
    return {path,sha256:byPath.get(path).sha256};
  };
  const selectedProfile={id:profile.id,...ref(selectedProfilePath)};
  if(Object.keys(profile.roles).some(role=>!requiredRoles.includes(role))) fail('unknown artifact role');
  const roles={};
  for(const role of requiredRoles){
    const paths=profile.roles[role];
    const list=typeof paths==='string'?[paths]:paths;
    if(!Array.isArray(list)||!list.length||list.length>5000||new Set(list).size!==list.length||!list.every(pathOK)) fail(`required role ${role} is missing, malformed or duplicated`);
    if(['reelExecutable','nodeBinary'].includes(role)&&list.length!==1)fail(`exactly one artifact expected for ${role}`);
    roles[role]=[...list].sort(compare).map(ref);
  }
  if(!versionOK(profile.nodeVersion)||!versionOK(profile.reelVersion))fail('pinned Node and Reel versions are required');
  const declaredValidators=profile.validators, validatorPaths=new Set(roles.directorValidators.map(r=>r.path)), ids=new Set();
  if(!Array.isArray(declaredValidators)||!declaredValidators.length||declaredValidators.length>128)fail('identified validators are required');
  const validators=declaredValidators.map(v=>{
    if(!v||!slug(v.id)||ids.has(v.id)||!versionOK(v.version)||!validatorPaths.has(v.path))fail('validator must bind a unique ID, version and captured role');
    ids.add(v.id);
    return {id:v.id,version:v.version,artifact:ref(v.path),parameters:parameters(v.parameters)};
  }).sort((a,b)=>compare(a.id,b.id));
  if(new Set(validators.map(v=>v.artifact.path)).size!==validatorPaths.size)fail('a declared validator file has no identified validator');
  const keys=profile.effectiveConfigKeys;
  if(!Array.isArray(keys)||keys.length!==Object.keys(configTypes).length||new Set(keys).size!==keys.length||!keys.every(k=>Object.hasOwn(configTypes,k)))fail('all fixed effective configuration keys are required');
  const declaredProjection=ref(profile.effectiveConfigPath), value=byPath.get(declaredProjection.path).bytes;
  if(value===undefined)fail('captured effective configuration bytes are unavailable');
  const bytes=Buffer.isBuffer(value)?value:Buffer.from(String(value));
  if(sha256(bytes)!==declaredProjection.sha256)fail('effective configuration bytes do not match captured hash');
  let parsed;
  try { parsed=JSON.parse(bytes.toString('utf8')); }
  catch { fail('captured effective configuration is not valid JSON'); }
  if(!parsed||Object.keys(parsed).length!==keys.length||!keys.every(k=>Object.hasOwn(parsed,k)&&configTypes[k](parsed[k])))fail('invalid effective configuration projection');
  const effectiveConfig=canonical(parsed);
  const sourceSpec=profile.configurationSources;
  if(!sourceSpec||!pathOK(sourceSpec.base)||!(sourceSpec.local===null||pathOK(sourceSpec.local)))fail('verified configuration source paths are required');
  const sourceConfig=rel=>{
    const item=byPath.get(rel);
    if(!item||item.bytes===undefined)fail('verified configuration source bytes are unavailable');
    const raw=Buffer.isBuffer(item.bytes)?item.bytes:Buffer.from(String(item.bytes));
    if(sha256(raw)!==item.sha256)fail('verified configuration source bytes do not match captured hash');
    try{return JSON.parse(raw.toString('utf8'));}catch{fail('captured configuration source is invalid');}
  };
  const subset=(value,label)=>{
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!Object.hasOwn(configTypes,k))||Object.entries(value).some(([k,v])=>!configTypes[k](v)))fail(`invalid ${label} configuration subset`);
    return value;
  };
  const platform=process.platform;
  const platforms=['darwin','linux','win32'];
  if(!platforms.includes(platform))fail('supported configuration platform is required');
  const layer=rel=>{
    if(!rel.endsWith('.validation-config.json'))fail('sanitized configuration source required');
    const parsed=sourceConfig(rel);
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))fail('invalid configuration layer');
    const {platformOverrides={},sensitivePresent=false,...common}=parsed;
    if(typeof sensitivePresent!=='boolean'||!platformOverrides||typeof platformOverrides!=='object'||Array.isArray(platformOverrides)||Object.keys(platformOverrides).some(k=>!platforms.includes(k)))fail('invalid source metadata');
    for(const fields of Object.values(platformOverrides))subset(fields,'platform');
    return {common:subset(common,'common'),override:platformOverrides[platform],sensitivePresent};
  };
  const base=layer(sourceSpec.base), local=sourceSpec.local===null?null:layer(sourceSpec.local);
  const calculated={...base.common,...base.override,...local?.common,...local?.override};
  if(Object.keys(calculated).length!==keys.length||keys.some(k=>!Object.hasOwn(calculated,k))||JSON.stringify(canonical(calculated))!==JSON.stringify(effectiveConfig))fail('declared effective projection differs from verified source bytes');
  if(!Array.isArray(identificationTools)||identificationTools.length>16||identificationTools.some(t=>!t||!pathOK(t.path)||!hex(t.sha256))||new Set(identificationTools.map(t=>t.path)).size!==identificationTools.length)fail('invalid installed identification inventory');
  const tools=identificationTools.map(({path,sha256})=>({path,sha256})).sort((a,b)=>compare(a.path,b.path));
  const identificationUsed=[{operation:'selected-profile',...ref(selectedProfilePath)},{operation:'compare-config-projection',...declaredProjection}];
  const baseRef=ref(sourceSpec.base),localRef=local?ref(sourceSpec.local):null;
  const projectionSources=[{kind:'base-config',artifact:baseRef,platform,platformApplied:base.override!==undefined,sensitivePresent:base.sensitivePresent},
    {kind:'local-config',artifact:localRef,platform,platformApplied:local?.override!==undefined,sensitivePresent:local?.sensitivePresent??false},
    {kind:'environment-overrides',names:[]}];
  identificationUsed.push({operation:'base-config',...baseRef},...(localRef?[{operation:'local-config',...localRef}]:[]));
  if(runtime!==undefined){
    if(runtime.version?.replace(/^v/,'')!==profile.nodeVersion.replace(/^v/,'')||runtime.sha256!==roles.nodeBinary[0].sha256)fail('Node runtime differs from the pin');
    identificationUsed.push({operation:'local-node-runtime',...roles.nodeBinary[0]});
  }
  const resolved=[];
  for(const root of [effectiveConfig.templateRoot,effectiveConfig.themeRoot])if(!roles.catalogTemplateInventory.some(r=>r.path.startsWith(root+'/')))fail('catalog root absent from declared captured inventory');
  const body={contract,contextBasis:'SEALED_VALIDATION_PROJECTION',selectedProfile,
    versions:{node:profile.nodeVersion,reel:profile.reelVersion,nodeBasis:runtime?'MATCHED_LOCAL_BINARY':'DECLARED',reelBasis:'DECLARED'},effectiveConfig,declaredProjection,projectionSources,validators,
    inventory:{declared:roles,captured:[...byPath.values()].map(({path,sha256})=>({path,sha256})).sort((a,b)=>compare(a.path,b.path)),resolved,identificationUsed,evaluationUsed:[],identificationTools:tools},
    executionVerified:false,executionStatus:'NOT_RUN',closureStatus:'NOT_RUN'};
  return {...body,contextDigest:contextHash(body)};
}

export function evaluationDigest({revisionDigest,context}={}) {
  if(!hex(revisionDigest)||!context||context.contract!==contract||context.executionStatus!=='NOT_RUN'||context.executionVerified!==false)fail('revision and canonical v3 context are required');
  const {contextDigest,...body}=context;
  if(!hex(contextDigest)||contextHash(body)!==contextDigest)fail('context body does not match its v3 digest');
  return sha256('director.evaluation/v3\0'+JSON.stringify(canonical({revisionDigest,contextDigest})));
}
