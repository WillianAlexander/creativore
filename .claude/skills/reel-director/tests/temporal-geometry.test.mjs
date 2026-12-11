import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { auditTemporal } from '../tools/temporal.mjs';
import { auditGeometry } from '../tools/geometry.mjs';
const fixture = async name => JSON.parse(await readFile(new URL(`./fixtures/${name}`, import.meta.url)));
test('Orbit rejects exact frame-duration mismatch despite green native QC', async () => {
  const input = await fixture('orbit-temporal.json');
  const result = auditTemporal(input);
  assert.equal(result.status, 'FAIL');
  assert.ok(result.findings.some(f => f.code === 'DURATION_MISMATCH' && f.severity === 'error'));
  assert.ok(result.measurements.some(m => m.name === 'actual_video_duration' && m.value === '65/6'));
  assert.ok(result.measurements.some(m => m.name === 'audio_duration' && m.value === '217/20'));
  assert.ok(result.findings.some(f => f.code === 'NATIVE_QC_NOT_DURATION_PROOF'));
});
test('missing temporal evidence is NOT_RUN', () => assert.equal(auditTemporal({ target: {}, probe: null }).status, 'NOT_RUN'));
test('integer plan FPS passes exact ticks, but matching decimals alone do not pass',()=>{
  const target={fps:24,frames:240};const track={codec_type:'video',duration_ts:'240',time_base:'1/24',nb_frames:'240',avg_frame_rate:'24/1'};
  assert.equal(auditTemporal({target,probe:{streams:[track]}}).status,'PASS');
  assert.equal(auditTemporal({target,probe:{streams:[{...track,duration_ts:undefined}],format:{duration:'10.000'}}}).status,'NOT_RUN');
});
test('offline geometry reports overlap and contacts while naming bounds limitation', async () => {
  const result = auditGeometry({ fixture: await fixture('collision-3d.json') });
  assert.equal(result.status, 'FAIL');
  assert.ok(result.findings.some(f => f.code === 'BOUNDS_INTERSECTION'));
  assert.match(result.coverage.limitations.join(' '), /triangle/i);
});
test('missing geometry evidence is NOT_RUN', () => assert.equal(auditGeometry({ fixture: null }).status, 'NOT_RUN'));
