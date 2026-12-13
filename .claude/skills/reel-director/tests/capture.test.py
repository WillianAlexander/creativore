import hashlib
import importlib.util
import json
import os
import tempfile
import unittest
from unittest.mock import patch

MODULE = os.path.join(os.path.dirname(__file__), '..', 'tools', 'capture.py')
spec = importlib.util.spec_from_file_location('capture', MODULE)
capture = importlib.util.module_from_spec(spec); spec.loader.exec_module(capture)

class CaptureTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.src = os.path.realpath(os.path.join(self.tmp.name, 'src')); self.dst = os.path.realpath(os.path.join(self.tmp.name, 'dst'))
        os.mkdir(self.src); os.mkdir(self.dst)
        self.data = b'fixture bytes'
        with open(os.path.join(self.src, 'input'), 'wb') as f: f.write(self.data)
        self.req = {'sourceRoot':self.src,'destinationRoot':self.dst,'name':'run','projectId':'p','revision':'r',
                    'entries':[{'path':'input','sha256':hashlib.sha256(self.data).hexdigest()}]}
    def tearDown(self): self.tmp.cleanup()
    def test_seals_verified_capture(self):
        result = capture.capture(self.req)
        self.assertEqual(result['status'], 'SEALED')
        self.assertEqual(result['manifest']['contract'], 'director.capture/v1')
        with open(os.path.join(self.dst, result['manifest']['payload'], 'input'), 'rb') as f:
            self.assertEqual(f.read(), self.data)
        with open(os.path.join(self.dst,'run.json'), encoding='utf-8') as f:
            self.assertEqual(json.load(f),result['manifest'])
    def test_rejects_path_and_hardlink(self):
        for p in ('../input',os.path.join(self.src,'input')):
            req=dict(self.req); req['entries']=[{'path':p,'sha256':'0'*64}]
            with self.assertRaises(capture.CaptureError): capture.capture(req)
        os.link(os.path.join(self.src,'input'),os.path.join(self.src,'alias'))
        req=dict(self.req); req['entries']=[{'path':'alias','sha256':self.req['entries'][0]['sha256']}]
        with self.assertRaises(capture.CaptureError): capture.capture(req)
    def test_limits_and_destination_collision(self):
        req=dict(self.req); req['limits']={'maxFileBytes':2,'maxTotalBytes':10}
        with self.assertRaises(capture.CaptureError): capture.capture(req)
        self.assertFalse(os.path.exists(os.path.join(self.dst,'run.json')))
        capture.capture(self.req)
        with self.assertRaises(FileExistsError): capture.capture(self.req)
    def test_concurrent_append_detected_before_seal(self):
        def append(path, fd):
            with open(os.path.join(self.src,path),'ab') as f: f.write(b'x')
        with self.assertRaises(capture.CaptureError): capture.capture(self.req, append)
        self.assertFalse(os.path.exists(os.path.join(self.dst,'run.json')))
    def test_symlink_rejected(self):
        outside=os.path.join(self.tmp.name,'outside')
        with open(outside,'wb') as f: f.write(self.data)
        os.symlink(outside, os.path.join(self.src,'link'))
        req=dict(self.req); req['entries']=[{'path':'link','sha256':'0'*64}]
        with self.assertRaises(OSError): capture.capture(req)

    def test_nested_capture_and_repeat_digest(self):
        os.mkdir(os.path.join(self.src,'project'))
        with open(os.path.join(self.src,'project','scene.json'),'wb') as f: f.write(b'{}')
        entries=[*self.req['entries'],{'path':'project/scene.json','sha256':hashlib.sha256(b'{}').hexdigest()}]
        first=capture.capture(dict(self.req,entries=entries))['manifest']
        second=capture.capture(dict(self.req,name='another',entries=entries[::-1]))['manifest']
        self.assertEqual(first['revisionDigest'],second['revisionDigest'])
        self.assertNotEqual(first['payload'],second['payload'])
        with open(os.path.join(self.dst,first['payload'],'project','scene.json'),'rb') as f: self.assertEqual(f.read(),b'{}')

    def test_rejects_intermediate_symlink(self):
        outside=os.path.join(self.tmp.name,'outside');os.mkdir(outside)
        with open(os.path.join(outside,'input'),'wb') as f: f.write(self.data)
        os.symlink(outside,os.path.join(self.src,'link'))
        req=dict(self.req,entries=[{'path':'link/input','sha256':self.req['entries'][0]['sha256']}])
        with self.assertRaises(OSError): capture.capture(req)
        self.assertEqual(os.listdir(self.dst),[])

    def test_source_root_replacement_during_capture_is_rejected(self):
        moved=self.src+'.moved'
        def replace(path,fd):
            os.rename(self.src,moved); os.mkdir(self.src)
        with self.assertRaises(capture.CaptureError): capture.capture(self.req,replace)
        self.assertFalse(os.path.exists(os.path.join(self.dst,'run.json')))

    def test_destination_replacement_during_capture_is_rejected(self):
        moved=self.dst+'-moved'
        def replace(*_):
            os.rename(self.dst,moved)
            os.mkdir(self.dst)
        with self.assertRaisesRegex(capture.CaptureError,'destination root moved'):
            capture.capture(self.req,replace)
        self.assertEqual(os.listdir(self.dst),[])
        self.assertEqual(os.listdir(moved),[])

    def test_prior_source_subdirectory_replacement_is_rejected(self):
        os.mkdir(os.path.join(self.src,'nested'))
        path=os.path.join(self.src,'nested','input')
        with open(path,'wb') as f: f.write(self.data)
        self.req['entries']=[{'path':'nested/input','sha256':hashlib.sha256(self.data).hexdigest()}]
        def replace(rel,fd):
            os.rename(os.path.join(self.src,'nested'),os.path.join(self.src,'old-nested'))
            os.mkdir(os.path.join(self.src,'nested'))
        with self.assertRaises(capture.CaptureError): capture.capture(self.req,replace)
        self.assertFalse(os.path.exists(os.path.join(self.dst,'run.json')))

    def test_replacement_by_writer_between_chunks(self):
        def replace(path,fd):
            staged=os.path.join(self.src,'replacement')
            with open(staged,'wb') as f: f.write(self.data)
            os.replace(staged,os.path.join(self.src,path))
        with self.assertRaises(capture.CaptureError): capture.capture(self.req,replace)
        self.assertEqual(os.listdir(self.dst),[])

    def test_total_limit_blocks_later_input(self):
        with open(os.path.join(self.src,'second'),'wb') as f: f.write(self.data)
        entries=[*self.req['entries'],dict(self.req['entries'][0],path='second')]
        with self.assertRaises(capture.CaptureError): capture.capture(dict(self.req,entries=entries,limits={'maxFileBytes':len(self.data),'maxTotalBytes':len(self.data)+1}))
        self.assertEqual(os.listdir(self.dst),[])

    def test_growth_cannot_exceed_effective_read_limit(self):
        def grow(path, fd):
            with open(os.path.join(self.src,path),'ab') as f: f.write(b'x')
        with self.assertRaisesRegex(capture.CaptureError,'limit exceeded during read'):
            capture.capture(dict(self.req,limits={'maxFileBytes':len(self.data)}),grow)
        self.assertEqual(os.listdir(self.dst),[])

    def test_interrupt_before_seal_leaves_no_publication(self):
        def interrupt(*args): raise KeyboardInterrupt
        with self.assertRaises(KeyboardInterrupt): capture.capture(self.req,interrupt)
        self.assertEqual(os.listdir(self.dst),[])

    def profile_capture(self):
        config = b'{"configVersion":1,"preferCanvas2d":true,"templateRoot":"templates","themeRoot":"themes"}'
        profile = b'{"effectiveConfigPath":"effective.json","configurationSources":{"base":"base.validation-config.json","local":null}}'
        for name, data in [('profile.json', profile), ('effective.json', config), ('base.validation-config.json', config)]:
            with open(os.path.join(self.src,name),'wb') as f: f.write(data)
            self.req['entries'].append({'path':name,'sha256':hashlib.sha256(data).hexdigest()})

    def seal_path(self):
        return os.path.join(self.dst,'run.json')

    def test_publish_boundary_link_completed_but_did_not_return(self):
        self.profile_capture()
        link=os.link
        def completed(*args, **kwargs):
            link(*args, **kwargs)
            raise KeyboardInterrupt
        capture.capabilities()
        with patch.object(capture,'capabilities'), patch.object(os,'link',side_effect=completed):
            with self.assertRaises(KeyboardInterrupt): capture.capture(self.req)
        result=capture.context_inputs(self.seal_path(),'profile.json')
        self.assertEqual(len(result['capturedInputs']),4)
        with open(self.seal_path(),'rb') as f: sealed=f.read()
        with self.assertRaises(FileExistsError): capture.capture(self.req)
        with open(self.seal_path(),'rb') as f: self.assertEqual(f.read(),sealed)

    def test_publish_boundary_link_did_not_complete(self):
        capture.capabilities()
        with patch.object(capture,'capabilities'), patch.object(os,'link',side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt): capture.capture(self.req)
        self.assertEqual(os.listdir(self.dst),[])

    def test_interrupt_directly_after_publication_during_destination_sync(self):
        self.profile_capture(); sync=os.fsync
        root=os.stat(self.dst)
        def interrupt(fd):
            st=os.fstat(fd)
            if (st.st_dev,st.st_ino)==(root.st_dev,root.st_ino): raise KeyboardInterrupt
            return sync(fd)
        with patch.object(os,'fsync',side_effect=interrupt):
            with self.assertRaises(KeyboardInterrupt): capture.capture(self.req)
        self.assertEqual(len(capture.context_inputs(self.seal_path(),'profile.json')['capturedInputs']),4)

    def test_interrupted_cleanup_isolates_unpublished_residue(self):
        def stop_copy(*args): raise KeyboardInterrupt
        unlink=os.unlink; interrupted=False
        def stop_cleanup(name,*args,**kwargs):
            nonlocal interrupted
            unlink(name,*args,**kwargs)
            if not interrupted:
                interrupted=True
                raise KeyboardInterrupt
        capture.capabilities()
        with patch.object(capture,'capabilities'),patch.object(os,'unlink',side_effect=stop_cleanup):
            with self.assertRaises(KeyboardInterrupt): capture.capture(self.req,stop_copy)
        self.assertTrue(interrupted)
        residue=os.listdir(self.dst)
        self.assertEqual(len(residue),1)
        self.assertTrue(residue[0].startswith('.capture-'))
        with self.assertRaises(OSError): capture.context_inputs(self.seal_path(),'profile.json')
        self.assertEqual(capture.capture(self.req)['status'],'SEALED')
        self.assertTrue(os.path.isdir(os.path.join(self.dst,residue[0])))

    def test_destination_taken_at_publication_does_not_overwrite(self):
        link=os.link
        def taken(*args,**kwargs):
            with open(self.seal_path(),'xb') as f: f.write(b'other capture')
            return link(*args,**kwargs)
        capture.capabilities()
        with patch.object(capture,'capabilities'),patch.object(os,'link',side_effect=taken):
            with self.assertRaises(FileExistsError): capture.capture(self.req)
        self.assertEqual(os.listdir(self.dst),['run.json'])
        with open(self.seal_path(),'rb') as f: self.assertEqual(f.read(),b'other capture')

    def test_staged_payload_missing_or_altered_before_publication(self):
        sync=os.fsync
        for missing in (True,False):
            with self.subTest(missing=missing):
                def damage(fd):
                    sync(fd)
                    stages=[p for p in os.listdir(self.dst) if p.startswith('.capture-')]
                    if not stages: return
                    stage=os.path.join(self.dst,stages[0]); st=os.stat(stage); opened=os.fstat(fd)
                    if (opened.st_dev,opened.st_ino)!=(st.st_dev,st.st_ino): return
                    payload=os.path.join(stage,'payload','input')
                    if missing: os.unlink(payload)
                    else:
                        os.chmod(payload,0o600)
                        with open(payload,'wb') as f: f.write(b'fixture edit!')
                with patch.object(os,'fsync',side_effect=damage):
                    with self.assertRaises((capture.CaptureError,FileNotFoundError)): capture.capture(self.req)
                self.assertEqual(os.listdir(self.dst),[])

    def test_reader_rejects_post_seal_payload_damage_and_preserves_seal(self):
        self.profile_capture()
        for missing in (True,False):
            with self.subTest(missing=missing):
                req=dict(self.req,name='absent' if missing else 'edited')
                manifest=capture.capture(req)['manifest']; directory=os.path.join(self.dst,manifest['payload']); payload=os.path.join(directory,'input')
                if missing: os.unlink(payload)
                else:
                    os.chmod(payload,0o600)
                    with open(payload,'wb') as f: f.write(b'fixture edit!')
                seal=os.path.join(self.dst,req['name']+'.json')
                with self.assertRaises((capture.CaptureError,FileNotFoundError)): capture.context_inputs(seal,'profile.json')
                self.assertTrue(os.path.isfile(seal))
                with self.assertRaises(FileExistsError): capture.capture(req)

if __name__ == '__main__': unittest.main()
