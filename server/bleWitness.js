import crypto from 'node:crypto';

/**
 * Blind BLE 24-byte Witness Relay parser.
 *
 * 24-byte BLE Advertisement / GATT payload layout:
 *  - Bytes 0..1   (2B): Magic header (0x43 0x48 = "CH")
 *  - Bytes 2..9   (8B): Ephemeral victim token hash / short ID
 *  - Byte  10     (1B): Threat score (0-100)
 *  - Byte  11     (1B): Signal bitmask (0x01=wake_phrase, 0x02=audio_spike, 0x04=motion_jolt)
 *  - Bytes 12..23 (12B): Encrypted vector / IV slice (blindly relayed; witness cannot decrypt)
 */

function decodeSignalMask(mask) {
  const signals = [];
  if (mask & 0x01) signals.push('wake_phrase');
  if (mask & 0x02) signals.push('audio_spike');
  if (mask & 0x04) signals.push('motion_jolt');
  if (signals.length === 0) signals.push('ble_beacon');
  return signals;
}

function buildCanonicalBeacon({ victimTokenHash, threatScore, encryptedVector }) {
  const buf = Buffer.alloc(24);
  buf[0] = 0x43; // 'C'
  buf[1] = 0x48; // 'H'

  const hashBytes = Buffer.from(
    (victimTokenHash || crypto.randomBytes(8).toString('hex')).replace(/[^0-9a-f]/gi, '').padEnd(16, '0').slice(0, 16),
    'hex'
  );
  hashBytes.copy(buf, 2, 0, 8);

  buf[10] = Math.max(0, Math.min(100, Number(threatScore) || 85));
  buf[11] = 0x07; // default fused signals

  const vecSource = encryptedVector
    ? Buffer.from(String(encryptedVector), 'utf8')
    : crypto.randomBytes(12);
  vecSource.copy(buf, 12, 0, Math.min(12, vecSource.length));
  return buf;
}

/**
 * Parses and validates a Blind BLE Witness Relay request body.
 */
export function parseBleWitnessPayload(body = {}) {
  let buffer = null;

  if (typeof body.beaconHex === 'string' && body.beaconHex.trim().length > 0) {
    const cleanHex = body.beaconHex.trim().replace(/^0x/i, '');
    if (!/^[0-9a-f]+$/i.test(cleanHex) || cleanHex.length !== 48) {
      throw new Error('beaconHex must be exactly 24 bytes (48 hex characters)');
    }
    buffer = Buffer.from(cleanHex, 'hex');
  } else if (typeof body.beaconBase64 === 'string' && body.beaconBase64.trim().length > 0) {
    buffer = Buffer.from(body.beaconBase64.trim(), 'base64');
    if (buffer.length !== 24) {
      throw new Error('beaconBase64 must decode to exactly 24 bytes');
    }
  } else {
    buffer = buildCanonicalBeacon({
      victimTokenHash: body.victimTokenHash || body.token,
      threatScore: body.threatScore,
      encryptedVector: body.encryptedVector
    });
  }

  const magic = buffer.subarray(0, 2).toString('hex');
  const victimTokenHash = buffer.subarray(2, 10).toString('hex');
  const parsedThreatScore = Math.min(100, buffer[10]);
  const signalMask = buffer[11];
  const encryptedVectorHex = buffer.subarray(12, 24).toString('hex');

  const witnessGps = body.witnessGps && typeof body.witnessGps === 'object'
    ? {
        lat: Number(body.witnessGps.lat),
        lng: Number(body.witnessGps.lng),
        accuracy: body.witnessGps.accuracy != null ? Number(body.witnessGps.accuracy) : 15
      }
    : null;

  if (witnessGps && (Number.isNaN(witnessGps.lat) || Number.isNaN(witnessGps.lng))) {
    throw new Error('witnessGps.lat and witnessGps.lng must be valid numbers');
  }

  return {
    byteLength: buffer.length,
    beaconHex: buffer.toString('hex'),
    magic,
    victimTokenHash,
    threatScore: body.threatScore != null ? Number(body.threatScore) : parsedThreatScore,
    signals: decodeSignalMask(signalMask),
    encryptedVectorHex,
    encryptedVector: body.encryptedVector || encryptedVectorHex,
    witnessId: body.witnessId || `witness-${crypto.randomBytes(4).toString('hex')}`,
    witnessGps,
    token: body.token || null,
    relayedAt: new Date().toISOString()
  };
}
