#!/usr/bin/env python3
"""2.1-A local capture: descriptor-relative IO, never validation or production."""
import hashlib
import json
import os
import re
import secrets
import stat
import sys
from contextlib import contextmanager

CONTRACT = 'director.capture/v1'
MAX_FILE, MAX_TOTAL, MAX_ENTRIES, CHUNK = 256 << 20, 4 << 30, 5000, 131072
JSON_LIMIT = 8 << 20
SLUG = re.compile(r'[a-z][a-z0-9-]{0,63}\Z')
DIGEST = re.compile(r'[a-f0-9]{64}\Z')

class CaptureError(Exception):
    pass


def capabilities():
    if not (os.name == 'posix' and hasattr(os,'O_NOFOLLOW') and hasattr(os,'O_DIRECTORY')
            and all(f in os.supports_dir_fd for f in (os.open, os.link, os.stat, os.mkdir, os.rmdir, os.unlink))
            and os.listdir in os.supports_fd):
        raise NotImplementedError('required POSIX descriptor-relative no-follow operations unavailable')


@contextmanager
def owned(fd):
    try:
        yield fd
    finally:
        os.close(fd)


def components(ref):
    if not isinstance(ref,str) or len(ref)>1024 or '\\' in ref or ':' in ref or any(ord(c)<32 for c in ref):
        raise CaptureError('invalid relative reference')
    parts=ref.split('/')
    if len(parts)>16 or any(p in ('','.','..') for p in parts):
        raise CaptureError('reference must be strictly relative without dot components')
    return parts


def descend(root, parts, create=False, identities=None):
    fd=os.dup(root)
    try:
        if identities is not None: identities.append(inode(os.fstat(fd)))
        for part in parts:
            if create:
                try: os.mkdir(part,0o700,dir_fd=fd)
                except FileExistsError: pass
            if create: os.fsync(fd)
            nxt=os.open(part,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=fd)
            os.close(fd);fd=nxt
            if identities is not None: identities.append(inode(os.fstat(fd)))
        return fd
    except BaseException:
        os.close(fd);raise


def directory(root, identities=None):
    if not isinstance(root,str) or not root.startswith('/') or root=='/':
        raise CaptureError('root must be an absolute physical directory other than /')
    with owned(os.open('/',os.O_RDONLY|os.O_DIRECTORY)) as fd:
        return descend(fd,components(root[1:]),identities=identities)


def identity(st):
    return {'device':str(st.st_dev),'inode':str(st.st_ino),'mode':stat.S_IMODE(st.st_mode),
            'size':st.st_size,'mtimeNs':str(st.st_mtime_ns),'ctimeNs':str(st.st_ctime_ns),'links':st.st_nlink}


def write_all(fd, data):
    view=memoryview(data)
    while view:
        n=os.write(fd,view)
        if n<=0: raise CaptureError('destination write did not progress')
        view=view[n:]


def regular(parent, name, links=1):
    fd=os.open(name,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=parent)
    try:
        st=os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink!=links:
            raise CaptureError('input must be a regular file with the expected link count')
        return fd
    except BaseException:
        os.close(fd);raise


def stream(fd, limit, consume, first_chunk=None):
    before=identity(os.fstat(fd)); size=0; digest=hashlib.sha256()
    if before['size']>limit: raise CaptureError('capture size limit exceeded')
    while True:
        b=os.read(fd,min(CHUNK,limit-size+1))
        if not b: break
        size+=len(b)
        if size>limit: raise CaptureError('capture size limit exceeded during read')
        digest.update(b);consume(b)
        if first_chunk is not None: first_chunk();first_chunk=None
    if identity(os.fstat(fd))!=before or size!=before['size']:
        raise CaptureError('input changed during capture')
    return size,digest.hexdigest(),before


def bookend(root,parts,before):
    try:
        with owned(descend(root,parts[:-1])) as parent:
            if identity(os.stat(parts[-1],dir_fd=parent,follow_symlinks=False))!=before:
                raise CaptureError('input name changed during capture')
    except (FileNotFoundError,NotADirectoryError) as exc:
        raise CaptureError('input directory changed during capture') from exc


def purge(parent,name):
    # Best effort only for a stage we created; never follow an unexpected symlink.
    with owned(os.open(name,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW,dir_fd=parent)) as fd:
        for item in os.listdir(fd):
            if stat.S_ISDIR(os.stat(item,dir_fd=fd,follow_symlinks=False).st_mode): purge(fd,item)
            else: os.unlink(item,dir_fd=fd)
    os.rmdir(name,dir_fd=parent)


def inode(st):
    return st.st_dev, st.st_ino


def directory_chain(root, parts):
    ids=[]
    with owned(descend(root,parts,identities=ids)): return ids


def assert_root_path(path, pinned, identities, message):
    current_ids=[]
    try:
        with owned(directory(path,current_ids)) as current:
            if current_ids!=identities or inode(os.fstat(current))!=inode(os.fstat(pinned)):
                raise CaptureError(message)
    except OSError as exc:
        raise CaptureError(message) from exc


def entry_at(parent, name):
    try:
        return os.stat(name,dir_fd=parent,follow_symlinks=False)
    except FileNotFoundError:
        return None


def discard_unpublished(root, stage, stage_id, seal):
    """Discard only a stage proven not to own a publication. Ambiguity is isolated."""
    if stage_id is None:
        return  # Stage creation itself may have been interrupted.
    with owned(descend(root,[stage])) as stagefd:
        if inode(os.fstat(stagefd))!=stage_id:
            return
        held=entry_at(stagefd,'manifest.json')
        visible=entry_at(root,seal)
        if held is None:
            if visible is not None:
                return
        elif not stat.S_ISREG(held.st_mode) or held.st_nlink!=1 or (visible is not None and inode(visible)==inode(held)):
            # Never remove the payload when a seal exists or might already
            # reference this stage, even if the issuing call was interrupted.
            return
        purge(root,stage)


def verify_staged_payload(stagefd, entries):
    """Verify the completed destination copies, not just the source bytes read."""
    with owned(descend(stagefd,['payload'])) as payload:
        for entry in entries:
            parts=components(entry['path'])
            with owned(descend(payload,parts[:-1])) as parent, owned(regular(parent,parts[-1])) as fd:
                size,digest,before=stream(fd,entry['size'],lambda _:None)
                bookend(payload,parts,before)
            if size!=entry['size'] or digest!=entry['sha256']:
                raise CaptureError('staged payload differs from manifest: '+entry['path'])
        return inode(os.fstat(payload))


def jsonbytes(data):
    return json.dumps(data,sort_keys=True,separators=(',',':'),ensure_ascii=True).encode('ascii')


CONFIG_KEYS = {'configVersion', 'preferCanvas2d', 'templateRoot', 'themeRoot'}
PLATFORMS = {'darwin', 'linux', 'win32'}


def config_kind(rel):
    name = rel.rsplit('/', 1)[-1].lower()
    if (name in {'engine.config.json', 'engine.local.json', '.npmrc', '.netrc'}
            or name == '.env' or name.startswith('.env.') or name.endswith(('.pem', '.key', '.p12'))):
        raise CaptureError('raw configuration or credential artifact is not permitted')
    if name == 'effective.json' or name.endswith('.effective-config.json'):
        return 'effective'
    if name.endswith('.validation-config.json'):
        return 'source'
    return None


def parse_config(data, kind):
    def unique(pairs):
        result = dict(pairs)
        if len(result) != len(pairs): raise CaptureError('duplicate configuration field')
        return result

    def subset(fields):
        if not isinstance(fields, dict) or not fields.keys() <= CONFIG_KEYS:
            raise CaptureError('configuration contains a non-allowlisted field')
        for key, value in fields.items():
            if key == 'configVersion': valid = type(value) is int and abs(value) < 2**53
            elif key == 'preferCanvas2d': valid = type(value) is bool
            else:
                valid = isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_./-]{1,240}', value)
                if valid: components(value)
            if not valid: raise CaptureError('invalid allowlisted configuration value')

    value = json.loads(data.decode('utf-8'), object_pairs_hook=unique)
    if not isinstance(value, dict): raise CaptureError('invalid configuration object')
    if kind == 'effective':
        if value.keys() != CONFIG_KEYS: raise CaptureError('invalid effective config projection')
        subset(value)
    else:
        common = {k:v for k,v in value.items() if k not in {'sensitivePresent','platformOverrides'}}
        subset(common)
        if type(value.get('sensitivePresent', False)) is not bool: raise CaptureError('invalid secret presence indicator')
        overrides = value.get('platformOverrides', {})
        if not isinstance(overrides, dict) or not overrides.keys() <= PLATFORMS:
            raise CaptureError('invalid configuration platform map')
        for fields in overrides.values(): subset(fields)


def checked_request(req):
    if not isinstance(req,dict) or not SLUG.fullmatch(str(req.get('name',''))) or not SLUG.fullmatch(str(req.get('projectId',''))):
        raise CaptureError('invalid capture or project identifier')
    if not (type(req.get('revision')) is int and 1<=req['revision']<2**53 or isinstance(req.get('revision'),str) and SLUG.fullmatch(req['revision'])):
        raise CaptureError('invalid revision identity')
    raw=req.get('entries'); entries={}
    if not isinstance(raw,list) or not 1<=len(raw)<=MAX_ENTRIES: raise CaptureError('invalid entry count')
    for entry in raw:
        if not isinstance(entry,dict) or not isinstance(entry.get('sha256'),str) or not DIGEST.fullmatch(entry['sha256']):
            raise CaptureError('each input needs a trusted expected SHA-256')
        parts=components(entry.get('path')); rel='/'.join(parts)
        config_kind(rel)
        if rel in entries: raise CaptureError('duplicate input path')
        entries[rel]=(parts,entry['sha256'])
    lim=req.get('limits',{})
    if not isinstance(lim,dict): raise CaptureError('invalid limits')
    individual=lim.get('maxFileBytes',MAX_FILE);total=lim.get('maxTotalBytes',MAX_TOTAL)
    if type(individual) is not int or not 1<=individual<=MAX_FILE or type(total) is not int or not 1<=total<=MAX_TOTAL:
        raise CaptureError('invalid capture limits')
    return entries,individual,total


def capture(req,hook=None):
    capabilities(); expected,individual,budget=checked_request(req)
    src_ids=[];dst_ids=[]
    with owned(directory(req['sourceRoot'],src_ids)) as src, owned(directory(req['destinationRoot'],dst_ids)) as dst:
        dest_st=os.fstat(dst); seal=req['name']+'.json'
        if dest_st.st_uid!=os.getuid() or stat.S_IMODE(dest_st.st_mode)&0o022:
            raise CaptureError('destination root must be operator-owned and not group/world writable')
        try: os.stat(seal,dir_fd=dst,follow_symlinks=False)
        except FileNotFoundError: pass
        else: raise FileExistsError('capture destination already exists')
        stage='.capture-'+secrets.token_hex(16); stage_id=None
        os.mkdir(stage,0o700,dir_fd=dst)
        try:
            with owned(descend(dst,[stage])) as stagefd:
                stage_id=inode(os.fstat(stagefd))
                os.mkdir('payload',0o700,dir_fd=stagefd)
                entries=[]; total=0; source_chains={}
                with owned(descend(stagefd,['payload'])) as payload:
                    for rel,(parts,want) in sorted(expected.items()):
                        source_chains[rel]=[]
                        with owned(descend(src,parts[:-1],identities=source_chains[rel])) as parent, owned(regular(parent,parts[-1])) as fd, owned(descend(payload,parts[:-1],create=True)) as outdir:
                            out=os.open(parts[-1],os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=outdir)
                            with owned(out):
                                kind=config_kind(rel); chunks=[]
                                limit=min(individual,budget-total,JSON_LIMIT if kind else MAX_FILE)
                                size,actual,initial=stream(fd,limit,chunks.append if kind else lambda b:write_all(out,b),None if hook is None else lambda:hook(rel,fd))
                                if kind:
                                    data=b''.join(chunks);parse_config(data,kind);write_all(out,data)
                                bookend(src,parts,initial)
                                if actual!=want: raise CaptureError('SHA-256 mismatch: '+rel)
                                os.fchmod(out,0o400);os.fsync(out);os.fsync(outdir)
                            total+=size;entries.append({'path':rel,'size':size,'sha256':actual,'identity':initial})
                    # Bookends detect ordinary changes to earlier files, not an atomic live-tree snapshot.
                    for e in entries:
                        parts=expected[e['path']][0]
                        bookend(src,parts,e['identity'])
                        if directory_chain(src,parts[:-1])!=source_chains[e['path']]:
                            raise CaptureError('source directory changed during capture')
                    assert_root_path(req['sourceRoot'],src,src_ids,'source root moved during capture')
                    assert_root_path(req['destinationRoot'],dst,dst_ids,'destination root moved during capture')
                    os.fsync(payload)
                logical={'projectId':req['projectId'],'revision':req['revision'],'entries':[{k:e[k] for k in ('path','size','sha256')} for e in entries]}
                rev=hashlib.sha256(b'director.capture/v1\0'+jsonbytes(logical)).hexdigest()
                manifest={'contract':CONTRACT,'status':'SEALED',**logical,'entries':entries,'payload':stage+'/payload','revisionDigest':rev}
                with owned(os.open('manifest.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=stagefd)) as fd:
                    write_all(fd,jsonbytes(manifest)+b'\n');os.fchmod(fd,0o400);os.fsync(fd)
                os.fsync(stagefd)
                payload_id=verify_staged_payload(stagefd,entries)
                for e in entries:
                    parts=expected[e['path']][0]
                    bookend(src,parts,e['identity'])
                    if directory_chain(src,parts[:-1])!=source_chains[e['path']]:
                        raise CaptureError('source directory moved before publication')
                assert_root_path(req['sourceRoot'],src,src_ids,'source root moved before publication')
                assert_root_path(req['destinationRoot'],dst,dst_ids,'destination root moved before publication')
                if inode(os.stat(stage,dir_fd=dst,follow_symlinks=False))!=stage_id:
                    raise CaptureError('staging directory moved before publication')
                # Publish only the finished record, atomically and without replacement.
                with owned(regular(stagefd,'manifest.json')) as record:
                    os.link('manifest.json',seal,src_dir_fd=stagefd,dst_dir_fd=dst,follow_symlinks=False)
                    with owned(regular(dst,seal,2)) as visible, owned(descend(dst,[stage,'payload'])) as published_payload:
                        if inode(os.fstat(record))!=inode(os.fstat(visible)) or inode(os.fstat(published_payload))!=payload_id:
                            raise CaptureError('publication does not identify the staged record and payload')
                    assert_root_path(req['destinationRoot'],dst,dst_ids,'destination root moved after publication')
                try: os.fsync(dst)
                except OSError: return {'status':'SEALED','manifest':manifest,'durability':'NOT_RUN'}
                return {'status':'SEALED','manifest':manifest}
        finally:
            try: discard_unpublished(dst,stage,stage_id,seal)
            except OSError: pass  # Isolated residual staging, not a cleanup authority.


def context_inputs(seal_path, profile_path):
    """Verify a local seal and stream hashes from descriptor-relative payload copies."""
    capabilities(); profile_parts=components(profile_path)
    parent,name=os.path.split(os.path.abspath(seal_path))
    if not name.endswith('.json') or not SLUG.fullmatch(name[:-5]): raise CaptureError('invalid seal name')
    with owned(directory(parent)) as root, owned(regular(root,name,2)) as seal:
        chunks=[];_,_,seal_id=stream(seal,JSON_LIMIT,chunks.append)
        manifest=json.loads(b''.join(chunks)); payload=manifest.get('payload','')
        if manifest.get('contract')!=CONTRACT or manifest.get('status')!='SEALED' or not re.fullmatch(r'\.capture-[a-f0-9]{32}/payload',payload):
            raise CaptureError('not a local capture seal')
        at=components(payload)
        with owned(descend(root,at[:-1])) as stage, owned(regular(stage,'manifest.json',2)) as counterpart:
            if identity(os.fstat(counterpart))!=seal_id: raise CaptureError('publication is not linked to its staged record')
            raw=manifest.get('entries'); req={**manifest,'name':name[:-5]}
            expected,_,_=checked_request(req)
            if list(expected)!=sorted(expected): raise CaptureError('manifest entries are not canonical')
            logical={k:manifest[k] for k in ('projectId','revision')}
            logical['entries']=[{k:e[k] for k in ('path','size','sha256')} for e in raw]
            if hashlib.sha256(b'director.capture/v1\0'+jsonbytes(logical)).hexdigest()!=manifest.get('revisionDigest'):
                raise CaptureError('capture manifest digest mismatch')
            with owned(descend(stage,['payload'])) as store:
                def read_entry(rel, collect=False, remaining=MAX_FILE):
                    parts,want=expected[rel]; chunks=[]
                    with owned(descend(store,parts[:-1])) as d, owned(regular(d,parts[-1])) as fd:
                        size,got,before=stream(fd,min(remaining,JSON_LIMIT if collect else MAX_FILE),chunks.append if collect else lambda _:None)
                        bookend(store,parts,before)
                    if got!=want: raise CaptureError('sealed payload hash mismatch: '+rel)
                    return size,b''.join(chunks) if collect else None
                profile=json.loads(read_entry('/'.join(profile_parts),True)[1]); cfg=profile.get('effectiveConfigPath');components(cfg)
                if config_kind(cfg)!='effective' or any(k.startswith('native') for k in profile):
                    raise CaptureError('sanitized effective configuration is required')
                sources=profile.get('configurationSources')
                if not isinstance(sources,dict) or sources.keys()!={'base','local'} or sources['base'] is None:
                    raise CaptureError('explicit sanitized configuration sources required')
                configs={cfg}
                for source in sources.values():
                    if source is None: continue
                    components(source)
                    if config_kind(source)!='source' or source not in expected or source in configs:
                        raise CaptureError('invalid sanitized source identity')
                    configs.add(source)
                if not configs <= expected.keys(): raise CaptureError('configuration is absent from capture')
                # Do not pass arbitrary config or environment values to the context process.
                items=[]; total=0
                for e in raw:
                    rel=e['path'];size,data=read_entry(rel,config_kind(rel) is not None,MAX_TOTAL-total);total+=size
                    if size!=e['size']: raise CaptureError('sealed payload size mismatch')
                    item={'path':rel,'sha256':e['sha256']}
                    if data is not None:
                        parse_config(data,config_kind(rel))
                        if rel in configs: item['bytes']=data.decode('utf-8')
                    items.append(item)
            if identity(os.fstat(seal))!=seal_id: raise CaptureError('seal changed while reading context')
    return {'revisionDigest':manifest['revisionDigest'],'profile':profile,'capturedInputs':items,'payloadPath':os.path.join(parent,payload)}


def main():
    try:
        capabilities()
        if len(sys.argv)==4 and sys.argv[1]=='--context-inputs':
            print(json.dumps(context_inputs(*sys.argv[2:]),sort_keys=True));return 0
        if len(sys.argv)!=2: raise CaptureError('usage: capture.py <request.json>')
        parent,name=os.path.split(os.path.abspath(sys.argv[1])); chunks=[]
        with owned(directory(parent)) as root, owned(regular(root,name)) as fd:
            stream(fd,JSON_LIMIT,chunks.append)
        result=capture(json.loads(b''.join(chunks)))
        print(json.dumps(result,sort_keys=True));return 0
    except NotImplementedError as exc:
        print(json.dumps({'status':'NOT_RUN','reason':str(exc)}));return 2
    except (Exception,KeyboardInterrupt) as exc:
        print(json.dumps({'status':'FAIL','reason':'Capture input, integrity or publication check failed.'}));return 1


if __name__=='__main__': sys.exit(main())
