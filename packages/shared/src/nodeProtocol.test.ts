import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CURRENT_NODE_PROTOCOL_RANGE,
  LEGACY_NODE_PROTOCOL_RANGE,
  describeNodeProtocolCompatibility,
  negotiateNodeProtocol,
} from './nodeProtocol';

test('protocol negotiation covers rolling current and legacy combinations while rejecting disjoint ranges', () => {
  assert.equal(negotiateNodeProtocol(CURRENT_NODE_PROTOCOL_RANGE, CURRENT_NODE_PROTOCOL_RANGE).negotiated, 3);
  assert.equal(negotiateNodeProtocol({ min: 1, max: 2 }, CURRENT_NODE_PROTOCOL_RANGE).negotiated, 2);
  assert.deepEqual(negotiateNodeProtocol(CURRENT_NODE_PROTOCOL_RANGE, LEGACY_NODE_PROTOCOL_RANGE), {
    status: 'compatible', client: CURRENT_NODE_PROTOCOL_RANGE, master: LEGACY_NODE_PROTOCOL_RANGE, legacyClient: false, negotiated: 1,
  });
  assert.deepEqual(negotiateNodeProtocol(LEGACY_NODE_PROTOCOL_RANGE, CURRENT_NODE_PROTOCOL_RANGE, true), {
    status: 'compatible', client: LEGACY_NODE_PROTOCOL_RANGE, master: CURRENT_NODE_PROTOCOL_RANGE, legacyClient: true, negotiated: 1,
  });
  assert.deepEqual(negotiateNodeProtocol({ min: 2, max: 4 }, { min: 3, max: 5 }), {
    status: 'compatible', client: { min: 2, max: 4 }, master: { min: 3, max: 5 }, legacyClient: false, negotiated: 4,
  });
  const incompatible = negotiateNodeProtocol({ min: 4, max: 4 }, CURRENT_NODE_PROTOCOL_RANGE);
  assert.equal(incompatible.status, 'upgrade-required');
  assert.match(describeNodeProtocolCompatibility(incompatible), /client 4-4.*Master requires 1-3.*Update and restart/i);
});
