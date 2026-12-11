import fs from 'node:fs';
import path from 'node:path';
import {createPublicKey,verify} from 'node:crypto';

const DOMAIN=Buffer.from('reel-director/human-decision/v1\0','utf8');
const KEY_PATH='/etc/reel-director/approver.pem';

function canonical(value){
  if(Array.isArray(value))return value.map(canonical);
  if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
  return value;
}

export function decisionBytes(payload){
  return Buffer.concat([DOMAIN,Buffer.from(JSON.stringify(canonical(payload)),'utf8')]);
}

export function verifyDecision(expected,envelope,publicKey){
  if(!envelope||typeof envelope!=='object'||Array.isArray(envelope)||Object.keys(envelope).sort().join(',')!=='payload,signature')
    throw new Error('INVALID_DECISION_ENVELOPE');
  if(!decisionBytes(expected).equals(decisionBytes(envelope.payload)))throw new Error('DECISION_MISMATCH');
  const encoded=envelope.signature;
  if(typeof encoded!=='string'||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded))
    throw new Error('INVALID_DECISION_SIGNATURE');
  const signature=Buffer.from(encoded,'base64');
  if(signature.length!==64||signature.toString('base64')!==encoded)throw new Error('INVALID_DECISION_SIGNATURE');
  let valid=false;
  try {
    const key=publicKey?.type==='public'?publicKey:createPublicKey(publicKey);
    valid=key.asymmetricKeyType==='ed25519'&&verify(null,decisionBytes(expected),key,signature);
  }
  catch { valid=false; }
  if(!valid)throw new Error('INVALID_DECISION_SIGNATURE');
  return {payload:JSON.parse(JSON.stringify(expected)),signature:encoded};
}

export function trustedApprover(){
  const resolved=fs.realpathSync('/etc');
  const keyPath=path.join(resolved,'reel-director','approver.pem');
  let current=path.parse(keyPath).root;
  for(const part of keyPath.slice(current.length).split(path.sep).slice(0,-1)){
    current=path.join(current,part);
    const stat=fs.lstatSync(current);
    if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==0||(stat.mode&0o022)!==0)
      throw new Error('UNTRUSTED_APPROVER_PATH');
  }
  const stat=fs.lstatSync(keyPath);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.uid!==0||(stat.mode&0o022)!==0)
    throw new Error('UNTRUSTED_APPROVER_KEY');
  return createPublicKey(fs.readFileSync(keyPath));
}
