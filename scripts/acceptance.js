import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scenario = JSON.parse(readFileSync(new URL('../fixtures/scenario.json', import.meta.url), 'utf8'));
const cli = new URL('../src/cli.js', import.meta.url);
const root = mkdtempSync(join(tmpdir(), 'corridor-acceptance-'));
const time = minute => `2026-12-08T09:${String(minute).padStart(2, '0')}:00.000Z`;

function run(command, ...arguments_) {
  const result = spawnSync(process.execPath, [cli.pathname, command, ...arguments_], { encoding: 'utf8' });
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function file(name, content) {
  const path = join(root, name + '.json');
  writeFileSync(path, JSON.stringify(content));
  return path;
}

function identity(id) {
  const paths = run('key-create', '--directory', join(root, id));
  const { publicKey } = JSON.parse(readFileSync(paths.publicPath, 'utf8'));
  return { id, publicKey, secret: paths.privatePath };
}

// 原有演练：单发布方（道路值守台）的分页领取、乱序、篡改隔离、清屏与收据复验。
function runOriginalDrill() {
  const stationKeys = new Map();
  const segments = scenario.segments.map(segment => ({
    id: segment.id,
    stations: segment.stations.map(id => {
      const station = identity(id);
      stationKeys.set(id, station.secret);
      return { id, publicKey: station.publicKey };
    })
  }));
  const source = identity(scenario.issuer.id);
  const controlDb = ['--db', join(root, 'control.sqlite')];
  const directory = file('directory', {
    segments,
    issuers: [{ ...scenario.issuer, publicKey: source.publicKey }]
  });
  run('control-init', ...controlDb, '--input', directory);
  const panelDb = {};
  for (const station of segments[0].stations) {
    const profile = run('panel-profile', ...controlDb, '--station', station.id);
    panelDb[station.id] = ['--db', join(root, station.id + '.sqlite')];
    run('panel-init', ...panelDb[station.id], '--input', file(station.id + '-profile', profile));
  }

  const topic = 'ridge-detour';
  const target = ['--topic', topic];
  const at = minute => ['--now', time(minute)];
  const command = {
    issuer: source.id,
    audience: { kind: 'segment', id: 'ridge' },
    topic,
    expiresAt: time(55)
  };
  function publish(requestId, minute, action, notice) {
    return run('notice-publish', ...controlDb, '--key', source.secret, ...at(minute),
      '--input', file(requestId, { ...command, requestId, issuedAt: time(minute), action, notice }));
  }
  function pending(station, minute) {
    return run('station-pending', ...controlDb, '--station', station, ...at(minute));
  }
  function receive(station, page, minute) {
    return run('panel-page', ...panelDb[station], ...at(minute), '--key', stationKeys.get(station),
      '--input', file(station + '-page', page));
  }
  function upload(receipts, minute) {
    return run('receipts-import', ...controlDb, ...at(minute), '--input', file('receipts', receipts));
  }

  const first = publish('first-release', 0, 'show', scenario.firstNotice);
  const update = publish('updated-release', 5, 'show', scenario.updatedNotice);
  assert.deepEqual([first.recipients, update.sequence], [2, 2]);
  assert.deepEqual(pending('visitor-centre', 6).items, []);
  const offline = 'north-gate';
  const live = 'village-square';
  const bridge = pending(offline, 6);
  assert.equal(bridge.items.length, 2);
  const readNewest = receive(offline, { ...bridge, items: [bridge.items[1]] }, 8);
  assert.equal(readNewest.receipts.items[0].body.outcome, 'applied');
  const late = receive(offline, { ...bridge, items: [bridge.items[0]] }, 9);
  assert.equal(late.receipts.items[0].body.outcome, 'superseded');
  assert.equal(upload(late.receipts, 10).accepted.length, 1);
  assert.deepEqual(receive(offline, { ...bridge, items: [bridge.items[1]] }, 11).receipts, readNewest.receipts);

  const view = run('panel-display', ...panelDb[offline], ...at(12));
  assert.equal(view.topics[0].notice.severity, 'closure');
  const evidence = run('evidence-export', ...controlDb, ...target, '--sequence', '1', '--station', offline);
  const proof = run('evidence-verify', '--directory', directory, '--input', file('evidence', evidence));
  assert.deepEqual([proof.state, proof.headSequence], ['superseded', 2]);
  assert.equal(upload(readNewest.receipts, 13).accepted[0].replayed, false);

  const clear = publish('clear-release', 15, 'clear', null);
  const onlinePage = pending(live, 16);
  const tampered = structuredClone(onlinePage);
  tampered.items[0].envelope.body.notice.heading = '未经签发的内容';
  const onlineResult = receive(live, tampered, 17);
  assert.deepEqual(onlineResult.rejected.map(item => item.code), ['invalid_signature']);
  assert.equal(onlineResult.receipts.items.length, 2);
  const uploadResult = upload(onlineResult.receipts, 18);
  assert.equal(uploadResult.accepted.length, 2);
  assert.equal(upload(onlineResult.receipts, 19).accepted.every(item => item.replayed), true);
  const status = run('notice-status', ...controlDb, ...target, '--sequence', String(clear.sequence), ...at(20));
  assert.deepEqual(status.counts, { pending: 1, expired: 0, applied: 1, superseded: 0 });
  const liveDisplay = run('panel-display', ...panelDb[live], ...at(20));
  assert.equal(liveDisplay.topics[0].state, 'cleared');
  const offlineStatus = run('station-status', ...controlDb, '--station', offline, ...at(20)).topics[0];
  assert.deepEqual([offlineStatus.desiredSequence, offlineStatus.confirmedSequence], [3, 2]);
  const audit = run('control-audit', ...controlDb);
  assert.deepEqual(audit, { ok: true, releases: 3, deliveries: 6, issues: [] });
  return { topic, clearCounts: status.counts, deliveryEvidence: proof.state,
    affectedDisplay: liveDisplay.topics[0].state, audit };
}

// 第003题演练：道路养护（road-desk，role=road）与文旅服务（tourism-desk，role=tourism）
// 共用 ridge 片区接驳站屏。封闭闸门、改入口恢复、撤回不复活、离线乱序与中心核对。
function runDualDrill() {
  const d = scenario.dual;
  const T = {
    pairReceived: '2026-12-08T10:03:00.000Z',
    blockedView: '2026-12-08T10:04:00.000Z',
    receipts1: '2026-12-08T10:05:00.000Z',
    rerouteReceived: '2026-12-08T10:11:00.000Z',
    rerouteView: '2026-12-08T10:12:00.000Z',
    receipts2: '2026-12-08T10:12:30.000Z',
    clearReceived: '2026-12-08T10:21:00.000Z',
    clearView: '2026-12-08T10:22:00.000Z',
    receipts3: '2026-12-08T10:22:30.000Z',
    reopenReceived: '2026-12-08T10:31:00.000Z',
    reopenView: '2026-12-08T10:32:00.000Z',
    receipts4: '2026-12-08T10:32:30.000Z',
    checkNorth: '2026-12-08T10:33:00.000Z',
    villageFetch: '2026-12-08T10:40:00.000Z',
    villageFinal: '2026-12-08T10:46:00.000Z',
    villageImport: '2026-12-08T10:47:00.000Z'
  };

  const north = identity('dual-north-station');
  const village = identity('dual-village-station');
  const road = identity('dual-road-key');
  const tour = identity('dual-tour-key');
  const dualControl = ['--db', join(root, 'dual-control.sqlite')];
  const dualDirectory = file('dual-directory', {
    segments: [{
      id: 'ridge',
      stations: [
        { id: 'dual-north', publicKey: north.publicKey },
        { id: 'dual-village', publicKey: village.publicKey }
      ]
    }],
    issuers: [
      { id: 'road-desk', publicKey: road.publicKey, segments: ['ridge'], role: 'road' },
      { id: 'tourism-desk', publicKey: tour.publicKey, segments: ['ridge'], role: 'tourism' }
    ]
  });
  run('control-init', ...dualControl, '--input', dualDirectory);
  const northDb = ['--db', join(root, 'dual-north.sqlite')];
  const villageDb = ['--db', join(root, 'dual-village.sqlite')];
  run('panel-init', ...northDb, '--input', file('dual-north-profile', run('panel-profile', ...dualControl, '--station', 'dual-north')));
  run('panel-init', ...villageDb, '--input', file('dual-village-profile', run('panel-profile', ...dualControl, '--station', 'dual-village')));

  const publishDual = (spec, keyPath, now) => run('notice-publish', ...dualControl, '--key', keyPath,
    '--now', now ?? spec.issuedAt, '--input', file('dual-pub-' + spec.requestId, spec));
  const importBatch = (batch, now, name) => run('receipts-import', ...dualControl, '--now', now,
    '--input', file(name, batch));

  // 1) 道路封闭 + 文旅导览（推荐北门封闭入口）同时发布。
  const closurePub = publishDual(d.closure, road.secret);
  const guide1Pub = publishDual(d.guideViaClosed, tour.secret);
  assert.deepEqual([closurePub.sequence, guide1Pub.sequence], [1, 1]);

  // 2) 接驳站一次领取整页（两方各一包），验签后都成为各自主题前沿。
  const pairPage = run('station-pending', ...dualControl, '--station', 'dual-north', '--now', T.pairReceived);
  assert.equal(pairPage.items.length, 2);
  const pairReceive = run('panel-page', ...northDb, '--now', T.pairReceived, '--key', north.secret,
    '--input', file('dual-north-pair-page', pairPage));
  assert.deepEqual(pairReceive.rejected, []);
  assert.equal(pairReceive.receipts.items.length, 2);
  importBatch(pairReceive.receipts, T.receipts1, 'dual-north-receipts-1');

  // 3) 封闭生效：导览合法已收下，但因引用 north-entrance 被投影拦下。
  const blockedView = run('panel-display', ...northDb, '--now', T.blockedView);
  assert.equal(blockedView.withheld.length, 1);
  assert.equal(blockedView.withheld[0].topic, d.guideTopic);
  assert.equal(blockedView.withheld[0].blockedRoutes[0].id, d.closedRoute.id);
  assert.equal(blockedView.withheld[0].blockedBy[0].topic, d.roadTopic);
  assert.deepEqual(blockedView.screen.map(item => [item.kind, item.topic]), [['closure', d.roadTopic]]);
  assert.equal(blockedView.adoptedGuide, null);

  // 4) 文旅改发到另一合法入口（村口），同主题新版本，内容恢复展示。
  publishDual(d.guideViaOpen, tour.secret);
  const reroutePage = run('station-pending', ...dualControl, '--station', 'dual-north', '--now', T.rerouteReceived);
  assert.equal(reroutePage.items.length, 1);
  assert.equal(reroutePage.items[0].envelope.body.sequence, 2);
  const rerouteReceive = run('panel-page', ...northDb, '--now', T.rerouteReceived, '--key', north.secret,
    '--input', file('dual-north-reroute-page', reroutePage));
  assert.deepEqual(rerouteReceive.rejected, []);
  importBatch(rerouteReceive.receipts, T.receipts2, 'dual-north-receipts-2');
  const rerouteView = run('panel-display', ...northDb, '--now', T.rerouteView);
  assert.equal(rerouteView.withheld.length, 0);
  assert.equal(rerouteView.adoptedGuide.sequence, 2);
  assert.equal(rerouteView.adoptedGuide.routes[0].id, d.openRoute.id);
  assert.deepEqual(rerouteView.screen.map(item => [item.kind, item.sequence]),
    [['closure', 1], ['guide', 2]]);

  // 5) 文旅撤回自己的导览；清的是文旅主题，碰不到道路封闭。
  publishDual(d.guideWithdraw, tour.secret);
  const clearPage = run('station-pending', ...dualControl, '--station', 'dual-north', '--now', T.clearReceived);
  assert.equal(clearPage.items.length, 1);
  const clearReceive = run('panel-receive', ...northDb, '--now', T.clearReceived, '--key', north.secret,
    '--input', file('dual-north-clear', clearPage.items[0].envelope));
  assert.equal(clearReceive.receipt.body.outcome, 'applied');
  importBatch({ station: 'dual-north', items: [clearReceive.receipt] }, T.receipts3, 'dual-north-receipts-3');
  const clearedView = run('panel-display', ...northDb, '--now', T.clearView);
  assert.equal(clearedView.topics.find(t => t.topic === d.guideTopic).state, 'cleared');
  assert.equal(clearedView.adoptedGuide, null);
  assert.deepEqual(clearedView.screen.map(item => item.topic), [d.roadTopic]);

  // 6) 养护方发布恢复通行（结束封闭）：撤回的导览不得复活。
  publishDual(d.reopen, road.secret);
  const reopenPage = run('station-pending', ...dualControl, '--station', 'dual-north', '--now', T.reopenReceived);
  assert.equal(reopenPage.items.length, 1);
  const reopenReceive = run('panel-receive', ...northDb, '--now', T.reopenReceived, '--key', north.secret,
    '--input', file('dual-north-reopen', reopenPage.items[0].envelope));
  assert.equal(reopenReceive.receipt.body.outcome, 'applied');
  importBatch({ station: 'dual-north', items: [reopenReceive.receipt] }, T.receipts4, 'dual-north-receipts-4');
  const reopenedView = run('panel-display', ...northDb, '--now', T.reopenView);
  assert.equal(reopenedView.topics.find(t => t.topic === d.guideTopic).state, 'cleared');
  assert.deepEqual(reopenedView.screen.map(item => [item.topic, item.kind, item.sequence]),
    [[d.roadTopic, 'notice', 2]]);

  // 7) 屏端签发当前投影报告带回中心，中心独立验签并与归账收据重建的投影核对。
  const northReport = run('panel-projection', ...northDb, '--key', north.secret, '--now', T.checkNorth);
  const northReportPath = file('dual-north-projection', northReport);
  const importReport = run('projection-import', ...dualControl, '--input', northReportPath, '--now', T.checkNorth);
  assert.equal(importReport.replayed, false);
  const northCheck = run('station-check', ...dualControl, '--station', 'dual-north', '--now', T.checkNorth);
  assert.equal(northCheck.panelReport.consistent, true, JSON.stringify(northCheck.panelReport.differences));
  assert.deepEqual(northCheck.panelReport.differences, []);
  assert.equal(northCheck.parties.find(p => p.issuer === 'road-desk').role, 'road');
  assert.equal(northCheck.parties.find(p => p.issuer === 'tourism-desk').role, 'tourism');
  assert.equal(northCheck.parties.find(p => p.issuer === 'tourism-desk').counts.total, 3);
  assert.deepEqual(northCheck.withheld.map(i => i.topic), []);
  assert.equal(northCheck.adoptedGuide, null);
  assert.deepEqual(northCheck.screen.map(i => i.topic), [d.roadTopic]);

  // 8) 断网屏 dual-village 一直未连：恢复连接后按乱序单包接收两方迟到包。
  const villagePage = run('station-pending', ...dualControl, '--station', 'dual-village',
    '--now', T.villageFetch);
  assert.equal(villagePage.items.length, 5);
  const byTopic = new Map(villagePage.items.map(item =>
    [`${item.envelope.body.topic}#${item.envelope.body.sequence}`, item.envelope]));
  const villageReceipts = [];
  const receiveVillage = (key, envelope, now) => {
    const result = run('panel-receive', ...villageDb, '--now', now, '--key', village.secret,
      '--input', file('dual-v-env-' + key, envelope));
    villageReceipts.push(result.receipt);
    return result;
  };
  const rClear = receiveVillage('guide-clear', byTopic.get(`${d.guideTopic}#3`), '2026-12-08T10:41:00.000Z');
  assert.equal(rClear.receipt.body.outcome, 'applied');
  const rReopen = receiveVillage('road-reopen', byTopic.get(`${d.roadTopic}#2`), '2026-12-08T10:42:00.000Z');
  assert.equal(rReopen.receipt.body.outcome, 'applied');
  const rGuide2 = receiveVillage('guide2', byTopic.get(`${d.guideTopic}#2`), '2026-12-08T10:43:00.000Z');
  assert.equal(rGuide2.receipt.body.outcome, 'superseded');
  const rClosure1 = receiveVillage('closure1', byTopic.get(`${d.roadTopic}#1`), '2026-12-08T10:44:00.000Z');
  assert.equal(rClosure1.receipt.body.outcome, 'superseded');
  const rGuide1 = receiveVillage('guide1', byTopic.get(`${d.guideTopic}#1`), '2026-12-08T10:45:00.000Z');
  assert.equal(rGuide1.receipt.body.outcome, 'superseded');
  const villageView = run('panel-display', ...villageDb, '--now', T.villageFinal);
  assert.equal(villageView.topics.find(t => t.topic === d.guideTopic).state, 'cleared');
  assert.deepEqual(villageView.screen.map(item => [item.topic, item.sequence]), [[d.roadTopic, 2]]);
  assert.equal(villageView.withheld.length, 0);
  assert.equal(villageView.adoptedGuide, null);

  importBatch({ station: 'dual-village', items: villageReceipts }, T.villageImport, 'dual-village-receipts');
  const villageReport = run('panel-projection', ...villageDb, '--key', village.secret, '--now', T.villageImport);
  run('projection-import', ...dualControl, '--input', file('dual-village-projection', villageReport),
    '--now', T.villageImport);
  const villageCheck = run('station-check', ...dualControl, '--station', 'dual-village', '--now', T.villageImport);
  assert.equal(villageCheck.panelReport.consistent, true,
    JSON.stringify(villageCheck.panelReport?.differences));
  assert.deepEqual(villageCheck.screen.map(i => i.topic), [d.roadTopic]);

  const audit = run('control-audit', ...dualControl);
  assert.deepEqual(audit, { ok: true, releases: 5, deliveries: 10, issues: [] });
  return {
    northBlocked: blockedView.withheld.map(i => ({ topic: i.topic, route: i.blockedRoutes[0].id })),
    northAdoptedAfterReroute: rerouteView.adoptedGuide?.topic + '#' + rerouteView.adoptedGuide?.sequence,
    northAfterWithdraw: clearedView.screen.map(i => i.topic),
    northAfterReopen: reopenedView.screen.map(i => [i.topic, i.sequence]),
    northCenterConsistent: northCheck.panelReport.consistent,
    villageLateOutcomes: [rClear, rReopen, rGuide2, rClosure1, rGuide1].map(r => r.receipt.body.outcome),
    villageCenterConsistent: villageCheck.panelReport.consistent,
    audit
  };
}

try {
  const original = runOriginalDrill();
  // 双发布方演练依赖 fixtures/scenario.json 中的 dual 场景块；
  // 基线名册（只有单发布方）下仍完整执行原有演练。
  const dual = scenario.dual ? runDualDrill() : null;
  process.stdout.write(JSON.stringify(dual ? { original, dual } : original) + '\n');
} finally {
  rmSync(root, { recursive: true, force: true });
}
