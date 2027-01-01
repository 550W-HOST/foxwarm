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

// A Session the user just created as a child, or forked, starts with its opening rows only.
const opening = (event: string) => ({ role: 'user', parts: [{ system: `<foxwarm-system kind="session-boundary" event="${event}" parentSessionId="p" currentSessionId="p_fork" currentNode="master" time="2026-12-19 15:58:42 +0800" seq="3" />` }] });
const note = { role: 'user', parts: [{ system: 'This session was created by the user as a child of session `p`.' }] };
const reply: ContinuationMessage = { role: 'model', parts: [{ text: 'Sure.' }] };

test('a new child or fork with only its opening rows has no unfinished turn', () => {
  assert.equal(isSessionTurnIncomplete([opening('user-child-created'), note]), false);
  assert.equal(isSessionTurnIncomplete([{ role: 'user', parts: [{ text: 'go' }] }, reply, opening('history-inherited'), note]), false);
  assert.equal(isSessionTurnIncomplete([opening('new-child')]), false);
  // A model-created child writes the marker and its note in one string.
  assert.equal(isSessionTurnIncomplete([{ role: 'user', parts: [{ system: `${opening('new-child').parts[0].system}\nYou are a child session (new, empty context).` }] }]), false);
});

test('a fork a tool call created still runs its inherited call', () => {
  const call: ContinuationMessage = { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'create_child_session', args: { fork: true, message: 'Please reply.' } } }] };
  const result: ContinuationMessage = { role: 'tool', parts: [{ functionResponse: { tool_use_id: 'c1', name: 'create_child_session', response: { output: 'You are the forked child.' } } }] };
  assert.equal(isSessionTurnIncomplete([{ role: 'user', parts: [{ text: 'go' }] }, call, result, opening('history-inherited'), note]), true);
});

test('input or an event after the opening rows is still waiting for a reply', () => {
  const input = { role: 'user', parts: [{ system: '<foxwarm-message type="channel" channelType="webui" seq="4">\nhello\n</foxwarm-message>' }] };
  const event = { role: 'user', parts: [{ system: '<foxwarm-system kind="event" type="exec-finished" hint="x" />' }] };
  assert.equal(isSessionTurnIncomplete([opening('user-child-created'), note, input]), true);
  assert.equal(isSessionTurnIncomplete([opening('history-inherited'), note, event]), true);
  assert.equal(isSessionTurnIncomplete([opening('user-child-created'), note, { role: 'user', parts: [{ text: 'go' }] }]), true);
  // Other boundary events are not an opening.
  assert.equal(isSessionTurnIncomplete([{ role: 'user', parts: [{ system: '<foxwarm-system kind="session-boundary" event="compact-started" />' }] }]), true);
});

// `/session fork` leaves a notice in the Session it forked; the command finished, nothing waits.
const forkNotice: ContinuationMessage = { role: 'user', parts: [{ system: '<foxwarm-system kind="session-event" event="manual-fork-created" currentSessionId="main" childSessionId="main/branch" time="2026-12-21 06:41:00 +0800" initialMessage="(none)" seq="9">\nUser manually created fork child session `main/branch` from the current session `main`.\nInitial message: (none)\n</foxwarm-system>' }], __meta: { seq: 9 } };

test('a fork notice after a finished answer leaves the Session complete', () => {
  assert.equal(isSessionTurnIncomplete([{ role: 'user', parts: [{ text: 'go' }] }, reply, forkNotice]), false);
  assert.equal(isSessionTurnIncomplete([{ role: 'user', parts: [{ text: 'go' }] }, reply, forkNotice, forkNotice]), false);
  assert.equal(isSessionTurnIncomplete([forkNotice]), false);
});

test('a recorded quiet end completes the turn, and only that record does', () => {
  const event: ContinuationMessage = { role: 'user', parts: [{ system: '<foxwarm-system kind="event" type="background-process-finished">\nDone\n</foxwarm-system>' }] };
  const reasoning: ContinuationMessage = { role: 'model', parts: [{ thinking: 'Nothing to add.' }], __meta: { quietEnd: true } };
  const empty: ContinuationMessage = { role: 'model', modelVisible: false, parts: [], __meta: { quietEnd: true } };
  for (const row of [reasoning, empty]) {
    assert.equal(isSessionTurnIncomplete([event, row]), false);
    assert.equal(isSessionTurnIncomplete([event, row, event]), true);
    assert.equal(isSessionTurnIncomplete([event, { ...row, __meta: {} }]), true);
  }
});

test('a fork notice does not hide an interrupted turn or later input', () => {
  assert.equal(isSessionTurnIncomplete([{ role: 'user', parts: [{ text: 'go' }] }, forkNotice]), true);
  assert.equal(isSessionTurnIncomplete([{ role: 'user', parts: [{ text: 'go' }] }, reply, forkNotice, { role: 'user', parts: [{ text: 'next' }] }]), true);
  // Authored text that only mentions the notice is ordinary input.
  assert.equal(isSessionTurnIncomplete([reply, { role: 'user', parts: [{ system: forkNotice.parts[0].system, text: 'and this' }] }]), true);
});
