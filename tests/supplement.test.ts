import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { acceptArrival, arrival, partialReturn, plan, probe, request, returned, sampleKey,
  setup, supplement } from '../examples/scenario.js';
import { verifyReceipt } from '../src/custody/receipt.js';
import { createDeskServer } from '../src/desk/server.js';
import { decodeEnvelope, encodeEnvelope } from '../src/protocol/format.js';
import { decodeSurvey, encodeSurvey } from '../src/protocol/survey.js';

function fixture(t: TestContext) {
  const desk = setup();
  t.after(() => desk.close());
  return desk;
}

const openGap = { zone: 'BASE', metric: 'width', closedBy: null };

test('a partial return is accepted and the unmeasured zone is reported as unknown, not unchanged', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  const result = desk.intake.accept(encodeSurvey(partialReturn()));
  assert.equal(result.repeated, false);
  const assessment = result.assessment;
  assert.ok(assessment);
  assert.equal(assessment.state, 'incomplete');
  assert.equal(assessment.mismatches, 0);
  assert.deepEqual(assessment.comparisons.map(row => [row.zone, row.metric, row.delta]),
    [['RIM', 'moisture', 0], ['RIM', 'width', 5]]);
  assert.deepEqual(assessment.gaps, [openGap]);
  assert.ok(!assessment.comparisons.some(row => row.zone === 'BASE'));
  const view = desk.lookup(plan.id);
  assert.equal(view.assessment?.state, 'incomplete');
  assert.deepEqual(view.assessment?.gaps, [openGap]);
  assert.equal(view.loan.status, 'held');
});

test('handoff waits for the supplement and the review of the still-open degradation', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(partialReturn({
    readings: [
      { zone: 'RIM', metric: 'width', value: 173 },
      { zone: 'RIM', metric: 'moisture', value: 120 },
    ],
  })));
  assert.throws(() => desk.custody.issue(request), /gaps block handoff/);
  assert.throws(() => desk.conservation.recordClearance(returned.id, {
    reviewer: 'CURATOR', institution: 'OWNER', evidence: '提前处置不被接受', decidedAt: 410,
  }), /latest held survey/);
  const closed = desk.intake.accept(encodeSurvey(supplement())).assessment;
  assert.ok(closed);
  assert.equal(closed.state, 'hold');
  assert.equal(closed.mismatches, 1);
  assert.deepEqual(closed.gaps, [{ ...openGap, closedBy: 'SUP-1' }]);
  assert.throws(() => desk.custody.issue(request), /review blocks/);
  assert.throws(() => desk.conservation.recordClearance(returned.id, {
    reviewer: 'CURATOR', institution: 'OWNER', evidence: '处置时间早于补测证据', decidedAt: 425,
  }), /eligible time/);
  const reviewed = desk.conservation.recordClearance(returned.id, {
    reviewer: 'CURATOR', institution: 'OWNER', evidence: '补测后现场复核，量差可接受', decidedAt: 440,
  });
  assert.equal(reviewed.state, 'reviewed');
  assert.throws(() => desk.custody.issue({ ...request, issuedAt: 439 }), /authorized time/);
  const issued = desk.custody.issue({ ...request, issuedAt: 440 });
  const receipt = verifyReceipt(issued.receipt, sampleKey);
  assert.equal(receipt.clearedBy, 'CURATOR');
  assert.equal(receipt.entries.length, 3);
  assert.equal(desk.lookup(plan.id).loan.status, 'returned');
});

test('a supplement only closes gaps matching the original reason, object, zone and metric', t => {
  const desk = fixture(t);
  desk.catalogue.addLoan({ ...plan, id: 'DRUM-18', dueAt: 900 });
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(partialReturn()));
  desk.intake.accept(encodeSurvey({ ...arrival, id: 'ARR-2', objectId: 'DRUM-18' }));
  desk.intake.accept(encodeSurvey(partialReturn({ id: 'RET-2', objectId: 'DRUM-18' })));
  assert.throws(() => desk.intake.accept(encodeSurvey(supplement({ supplements: 'UNKNOWN' }))),
    /not on record/);
  assert.throws(() => desk.intake.accept(encodeSurvey(supplement({ supplements: arrival.id }))),
    /primary return/);
  assert.throws(() => desk.intake.accept(encodeSurvey(supplement({
    readings: [{ zone: 'RIM', metric: 'moisture', value: 121 }],
  }))), /does not match an open gap/);
  assert.throws(() => desk.intake.accept(encodeSurvey(supplement({
    readings: [{ zone: 'WRONG', metric: 'width', value: 20 }],
  }))), /outside the loan plan/);
  assert.throws(() => desk.intake.accept(encodeSurvey(supplement({ observedAt: 400 }))),
    /must follow the original/);
  assert.throws(() => desk.intake.accept(encodeSurvey(supplement({
    id: 'SUP-9', objectId: 'DRUM-18', observedAt: 431,
  }))), /different object/);
  assert.throws(() => desk.intake.accept(encodeSurvey(supplement({
    readings: [{ zone: 'BASE', metric: 'width', value: 1001 }],
  }))), /calibration range/);
  const view = desk.lookup(plan.id);
  assert.equal(view.assessment?.state, 'incomplete');
  assert.deepEqual(view.assessment?.gaps, [openGap]);
  assert.equal(view.assessment?.comparisons.length, 2);
  const accepted = desk.intake.accept(encodeSurvey(supplement()));
  assert.equal(accepted.assessment?.state, 'clear');
  assert.throws(() => desk.intake.accept(encodeSurvey(supplement({
    id: 'SUP-2', observedAt: 435, supplements: 'SUP-1',
  }))), /primary return/);
  assert.throws(() => desk.intake.accept(encodeSurvey(supplement({ id: 'SUP-3', observedAt: 436 }))),
    /no open gaps/);
});

test('resending the original file or the same supplement is absorbed without duplicating evidence', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  const partial = encodeSurvey(partialReturn());
  const first = desk.intake.accept(partial);
  const again = desk.intake.accept(partial);
  assert.equal(again.repeated, true);
  assert.deepEqual(again.assessment, first.assessment);
  const packet = encodeSurvey(supplement());
  const closed = desk.intake.accept(packet);
  assert.equal(closed.assessment?.state, 'clear');
  const repeated = desk.intake.accept(packet);
  assert.equal(repeated.repeated, true);
  assert.deepEqual(repeated.assessment, closed.assessment);
  assert.throws(() => desk.intake.accept(encodeSurvey(supplement({
    readings: [{ zone: 'BASE', metric: 'width', value: 24 }],
  }))), /different packet/);
  assert.equal(desk.conservation.get(returned.id).comparisons.length, 3);
  const actions = desk.history(plan.id, 0, 50).map(row => row.action);
  assert.deepEqual(actions, ['loan-opened', 'arrival-recorded', 'return-measured', 'supplement-recorded']);
});

test('a truncated or damaged supplement leaves every accepted reading reviewable', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  const partial = encodeSurvey(partialReturn());
  desk.intake.accept(partial);
  const good = encodeSurvey(supplement());
  const damaged = Buffer.from(good);
  damaged[30] ^= 1;
  for (const bad of [good.subarray(0, -1), good.subarray(0, 40), damaged]) {
    assert.throws(() => desk.intake.accept(bad));
  }
  assert.deepEqual(desk.intake.packet(returned.id), partial);
  assert.throws(() => desk.intake.packet('SUP-1'), /not found/);
  const view = desk.lookup(plan.id);
  assert.equal(view.assessment?.state, 'incomplete');
  assert.deepEqual(view.assessment?.gaps, [openGap]);
  assert.equal(view.assessment?.comparisons.length, 2);
  assert.equal(desk.intake.accept(good).assessment?.state, 'clear');
});

test('complete packets from calibrated instruments keep following the original process', t => {
  const desk = fixture(t);
  desk.catalogue.addLoan({ ...plan, id: 'DRUM-18', dueAt: 900 });
  acceptArrival(desk);
  const complete = desk.intake.accept(encodeSurvey(returned));
  assert.equal(complete.assessment?.state, 'clear');
  assert.deepEqual(complete.assessment?.gaps, []);
  desk.intake.accept(encodeSurvey({ ...arrival, id: 'ARR-2', objectId: 'DRUM-18', instrument: probe.id }));
  const other = desk.intake.accept(encodeSurvey({
    ...returned, id: 'RET-2', objectId: 'DRUM-18', instrument: probe.id,
  }));
  assert.equal(other.assessment?.state, 'clear');
  assert.deepEqual(other.assessment?.gaps, []);
  assert.equal(desk.intake.accept(encodeSurvey(returned)).repeated, true);
});

test('several supplements close a multi-zone gap one at a time', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(partialReturn({
    readings: [{ zone: 'RIM', metric: 'width', value: 162 }],
  })));
  const opened = desk.lookup(plan.id).assessment;
  assert.deepEqual(opened?.gaps, [
    openGap,
    { zone: 'RIM', metric: 'moisture', closedBy: null },
  ]);
  const first = desk.intake.accept(encodeSurvey(supplement({ observedAt: 420 }))).assessment;
  assert.equal(first?.state, 'incomplete');
  assert.deepEqual(first?.gaps, [
    { ...openGap, closedBy: 'SUP-1' },
    { zone: 'RIM', metric: 'moisture', closedBy: null },
  ]);
  assert.throws(() => desk.custody.issue(request), /gaps block handoff/);
  const second = desk.intake.accept(encodeSurvey(supplement({
    id: 'SUP-2', observedAt: 425,
    readings: [{ zone: 'RIM', metric: 'moisture', value: 128 }],
  }))).assessment;
  assert.equal(second?.state, 'clear');
  assert.ok(second?.gaps.every(gap => gap.closedBy !== null));
  assert.throws(() => desk.custody.issue({ ...request, issuedAt: 424 }), /authorized time/);
  assert.equal(desk.custody.issue({ ...request, issuedAt: 500 }).repeated, false);
});

test('supplements appear on the timeline while the loan view tracks the primary survey', t => {
  const desk = fixture(t);
  acceptArrival(desk);
  desk.intake.accept(encodeSurvey(partialReturn()));
  desk.intake.accept(encodeSurvey(supplement()));
  const view = desk.lookup(plan.id);
  assert.deepEqual(view.surveys.map(row => [row.id, row.supplements]),
    [['ARR-1', null], ['RET-1', null], ['SUP-1', 'RET-1']]);
  assert.equal(view.assessment?.surveyId, returned.id);
  assert.equal(view.assessment?.state, 'clear');
  assert.throws(() => desk.custody.issue({ ...request, surveyId: 'SUP-1' }), /latest return survey/);
});

test('supplement packets round-trip and misplaced references are rejected', () => {
  const good = encodeSurvey(supplement());
  const decoded = decodeSurvey(good);
  assert.equal(decoded.supplements, returned.id);
  assert.equal(decoded.instrument, probe.id);
  assert.throws(() => encodeSurvey({ ...arrival, supplements: returned.id }), /only return surveys/);
  const { records } = decodeEnvelope(good, 'survey');
  const [head, reference, ...readings] = records.map(reader => reader.take(reader.remaining));
  const arrivalRecords = decodeEnvelope(encodeSurvey(arrival), 'survey')
    .records.map(reader => reader.take(reader.remaining));
  const lateReference = encodeEnvelope('survey', [head, ...readings, reference]);
  assert.throws(() => decodeSurvey(lateReference), /unexpected record/);
  const doubleReference = encodeEnvelope('survey', [head, reference, reference, ...readings]);
  assert.throws(() => decodeSurvey(doubleReference), /unexpected record/);
  const arrivalWithReference = encodeEnvelope('survey', [arrivalRecords[0], reference, ...arrivalRecords.slice(1)]);
  assert.throws(() => decodeSurvey(arrivalWithReference), /only return surveys/);
});

test('HTTP accepts the partial return, reports the unknown zone and completes after the supplement', async t => {
  const desk = setup();
  const server = createDeskServer(desk);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    desk.close();
  });
  const base = `http://127.0.0.1:${port}`;
  const upload = (data: Buffer) => fetch(base + '/surveys', {
    method: 'POST', body: new Uint8Array(data), headers: { 'content-type': 'application/octet-stream' },
  });
  const post = (path: string, data: unknown) => fetch(base + path, {
    method: 'POST', body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
  });
  assert.equal((await upload(encodeSurvey(arrival))).status, 201);
  const partial = await upload(encodeSurvey(partialReturn()));
  assert.equal(partial.status, 201);
  const first = await partial.json();
  assert.equal(first.assessment.state, 'incomplete');
  assert.deepEqual(first.assessment.gaps, [openGap]);
  const view = await (await fetch(base + '/loans/DRUM-17')).json();
  assert.deepEqual(view.assessment.gaps, [openGap]);
  const blocked = await post('/handoffs', request);
  assert.equal(blocked.status, 409);
  assert.match((await blocked.json()).error, /gaps block handoff/);
  const truncated = await upload(encodeSurvey(supplement()).subarray(0, -1));
  assert.equal(truncated.status, 400);
  const supplemented = await upload(encodeSurvey(supplement()));
  assert.equal(supplemented.status, 201);
  assert.equal((await supplemented.json()).assessment.state, 'clear');
  const replay = await upload(encodeSurvey(supplement()));
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).repeated, true);
  const outgoing = await post('/handoffs', request);
  assert.equal(outgoing.status, 201);
  const receipt = verifyReceipt(Buffer.from(await outgoing.arrayBuffer()), sampleKey);
  assert.equal(receipt.entries.length, 3);
});
