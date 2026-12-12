import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const source = await readFile(new URL('../js-pages-a.html', import.meta.url), 'utf8');

test('check-in selfie upload disables the bar and passes no QR text', () => {
  assert.ok(
    source.includes('processSelfie(modalSelfie.rawDataUri, currentCoords, null, { burnBar: false })'),
    'check-in must reprocess the clean image without a burned bar or QR',
  );
  assert.ok(
    !source.includes('processSelfie(modalSelfie.rawDataUri, currentCoords, res.attendanceId)'),
    'attendanceId must not be used as QR text',
  );
});

test('check-out sends the raw selfie while the preview keeps its burned version', () => {
  assert.ok(
    source.includes('service(currentCoords.lat, currentCoords.lng, modalSelfie.rawDataUri, note)'),
    'check-out must send the unburned rawDataUri',
  );
  assert.ok(
    source.includes('modalSelfie = { dataUri: out.dataUri, rawDataUri: cleanOut.dataUri };'),
    'preview must keep the burned dataUri',
  );
});
