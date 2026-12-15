import test from 'node:test';
import assert from 'node:assert/strict';
import { isSessionTurnIncomplete, type ContinuationMessage } from './sessionContinuation';

type Call = { id: string; name: string; args: Record<string, unknown> };

// One model batch of calls followed by one tool row with each call's receipt.
function batch(calls: Call[], responses: Record<string, unknown>[]): ContinuationMessage[] {
  return [
    { role: 'user', parts: [{ text: 'go' }] },
    { role: 'model', parts: calls.map(call => ({ functionCall: call })) },
    {
      role: 'tool',
      parts: calls.map((call, index) => ({
        functionResponse: { tool_use_id: call.id, name: call.name, response: responses[index] },
      })),
    },
  ];
}

const completeTask = (turnAction?: string): Call => ({
  id: 'complete',
  name: 'task',
  args: { action: 'complete', taskId: 't', ...(turnAction ? { currentSessionTurnAction: turnAction } : {}) },
});

const report: Call = {
  id: 'report',
  name: 'send_to_session',
  args: { sessionId: 'p', message: 'done', currentSessionTurnAction: 'end_turn' },
};

test('task complete with end_turn ends the turn; without it the turn is incomplete', () => {
  assert.equal(isSessionTurnIncomplete(batch([completeTask('end_turn')], [{ taskId: 't' }])), false);
  assert.equal(isSessionTurnIncomplete(batch([completeTask()], [{ taskId: 't' }])), true);
  assert.equal(isSessionTurnIncomplete(batch([completeTask('continue')], [{ taskId: 't' }])), true);
});

test('a canceled terminal call does not end the turn', () => {
  for (const call of [completeTask('end_turn'), report]) {
    assert.equal(isSessionTurnIncomplete(batch([call], [{ canceled: true }])), true, call.name);
  }
  // A canceled terminal candidate beside one that ran still ends the turn.
  assert.equal(
    isSessionTurnIncomplete(batch([completeTask('end_turn'), report], [{ canceled: true }, { output: 'sent' }])),
    false,
  );
});

test('a sibling error keeps a terminal task batch incomplete', () => {
  const read: Call = { id: 'read', name: 'read', args: { filePath: 'x' } };
  assert.equal(
    isSessionTurnIncomplete(batch([completeTask('end_turn'), read], [{ taskId: 't' }, { error: 'missing' }])),
    true,
  );
});
