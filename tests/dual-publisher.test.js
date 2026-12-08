import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { acceptReceiptBatch } from '../src/control/reconcile.js';
import { importProjectionReport } from '../src/control/projections.js';
import { stationCheck } from '../src/control/check.js';
import { stationView } from '../src/control/station-view.js';
import { pendingDeliveries } from '../src/control/delivery.js';
import { publishRelease } from '../src/control/release.js';
import { auditControl } from '../src/control/audit.js';
import { currentDisplay } from '../src/panel/display.js';
import { receiveEnvelope } from '../src/panel/inbox.js';
import { buildProjectionReport } from '../src/panel/projection.js';
import { panelObservation } from '../src/panel/history.js';
import { fingerprint } from '../src/wire/signing.js';
import { at, code, setup, signed } from './support.js';

// 以 14:00 为起点的分钟时间轴，避免 at() 只支持 0..59 分的限制。
const tm = minute => new Date(Date.UTC(2026, 11, 8, 14, minute)).toISOString();

function roadClosure(overrides = {}) {
  return {
    requestId: 'road-closure-1',
    issuer: 'desk',
    audience: { kind: 'segment', id: 'hill' },
    topic: 'road-status',
    issuedAt: tm(0),
    expiresAt: tm(60),
    action: 'show',
    notice: {
      heading: '北路道路封闭',
      message: '北门接驳入口道路封闭。',
      severity: 'closure',
      routes: [{ id: 'north-road', segment: 'hill', label: '北门路段' }]
    },
    ...overrides
  };
}

function roadReopen(overrides = {}) {
  return roadClosure({
    requestId: 'road-reopen-1',
    issuedAt: tm(30),
    expiresAt: tm(90),
    notice: {
      heading: '北路恢复通行',
      message: '北门接驳入口恢复通行。',
      severity: 'information'
    },
    ...overrides
  });
}

function guide(routeId, overrides = {}) {
  return {
    requestId: 'guide-via-' + routeId,
    issuer: 'tour-desk',
    audience: { kind: 'segment', id: 'hill' },
    topic: 'fair-guide',
    issuedAt: tm(1),
    expiresAt: tm(60),
    action: 'show',
    notice: {
      heading: '山脊秋日活动导览',
      message: `请经 ${routeId} 前往活动现场。`,
      severity: 'information',
      routes: [{ id: routeId, segment: 'hill' }]
    },
    ...overrides
  };
}

function guideClear(overrides = {}) {
  return {
    requestId: 'guide-withdraw-1',
    issuer: 'tour-desk',
    audience: { kind: 'segment', id: 'hill' },
    topic: 'fair-guide',
    issuedAt: tm(20),
    expiresAt: tm(60),
    action: 'clear',
    notice: null,
    ...overrides
  };
}

function publish(ctx, entry, now) {
  const pair = ctx.keys[entry.issuer] ?? ctx.keys[entry.issuer.replace(/-desk$/u, '')];
  return publishRelease(ctx.control, entry, pair.privateKey, now ?? entry.issuedAt);
}

function envelopesFor(ctx, station, now) {
  const page = pendingDeliveries(ctx.control, station, now, { limit: 256 });
  return page.items.map(item => item.envelope);
}

function envelopeMap(envelopes) {
  const map = new Map();
  for (const envelope of envelopes) {
    map.set(`${envelope.body.topic}#${envelope.body.sequence}`, envelope);
  }
  return map;
}

test('封闭生效时合法导览照收但拦截涉封闭路线，改走合法入口后恢复，撤回不复活', t => {
  const ctx = setup(t);
  const panel = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;

  publish(ctx, roadClosure(), tm(0));
  publish(ctx, guide('north-road', { requestId: 'guide-v1', issuedAt: tm(1) }), tm(1));

  const env = envelopeMap(envelopesFor(ctx, 'alpha', tm(2)));
  const closure = env.get('road-status#1');
  const guideV1 = env.get('fair-guide#1');
  assert.ok(closure && guideV1);

  // 导览先到、封闭包尚未到屏：此时没有生效封闭，导览正常展示。
  const firstGuide = receiveEnvelope(panel, guideV1, key, tm(2));
  assert.equal(firstGuide.receipt.body.outcome, 'applied');
  let view = currentDisplay(panel, tm(2));
  assert.equal(view.screen.map(item => item.kind).join(','), 'guide');
  assert.equal(view.adoptedGuide.digest, firstGuide.receipt.body.envelopeDigest);

  // 封闭包迟到并生效：导览主题前沿不变、收据仍为 applied，但投影拦下它。
  const closureReceipt = receiveEnvelope(panel, closure, key, tm(3));
  assert.equal(closureReceipt.receipt.body.outcome, 'applied');
  view = currentDisplay(panel, tm(3));
  const guideTopic = view.topics.find(topic => topic.topic === 'fair-guide');
  assert.equal(guideTopic.state, 'visible'); // 主题前沿仍是有效 show
  assert.equal(guideTopic.displayState, 'withheld');
  assert.equal(guideTopic.traffic.gate, 'blocked');
  assert.equal(guideTopic.blocked, true);
  assert.equal(view.withheld.length, 1);
  assert.equal(view.withheld[0].digest, fingerprint(guideV1));
  assert.equal(view.withheld[0].blockedRoutes[0].id, 'north-road');
  assert.deepEqual(view.withheld[0].blockedBy.map(source => source.topic), ['road-status']);
  assert.equal(view.withheld[0].blockedBy[0].digest, fingerprint(closure));
  assert.equal(view.screen.map(item => item.kind).join(','), 'closure');
  assert.equal(view.adoptedGuide, null);
  assert.equal(view.traffic.closedRoutes[0].sources[0].sequence, 1);

  // 文旅改发另一合法入口（同主题新版本）：新前沿不与封闭求交，内容恢复。
  publish(ctx, guide('south-road', {
    requestId: 'guide-v2', issuedAt: tm(10),
    notice: {
      heading: '山脊秋日活动导览（村口入口）',
      message: '请经村口入口前往活动现场。', severity: 'information',
      routes: [{ id: 'south-road', segment: 'hill', label: '村口入口' }]
    }
  }), tm(10));
  const afterReroute = envelopeMap(envelopesFor(ctx, 'alpha', tm(11)));
  const guideV2 = afterReroute.get('fair-guide#2');
  const rerouteReceipt = receiveEnvelope(panel, guideV2, key, tm(11));
  assert.equal(rerouteReceipt.receipt.body.outcome, 'applied');
  view = currentDisplay(panel, tm(11));
  assert.equal(view.withheld.length, 0);
  assert.equal(view.adoptedGuide.sequence, 2);
  assert.equal(view.adoptedGuide.routes[0].id, 'south-road');
  assert.deepEqual(view.screen.map(item => [item.kind, item.sequence]), [['closure', 1], ['guide', 2]]);

  // 文旅自行撤回导览（clear 是该主题自己的前沿）。
  publish(ctx, guideClear(), tm(20));
  const cleared = envelopeMap(envelopesFor(ctx, 'alpha', tm(21))).get('fair-guide#3');
  const clearReceipt = receiveEnvelope(panel, cleared, key, tm(21));
  assert.equal(clearReceipt.receipt.body.outcome, 'applied');
  view = currentDisplay(panel, tm(21));
  assert.equal(view.topics.find(topic => topic.topic === 'fair-guide').state, 'cleared');
  assert.equal(view.adoptedGuide, null);
  assert.equal(view.withheld.length, 0);
  assert.deepEqual(view.screen.map(item => item.topic), ['road-status']);

  // 收据归账 + 屏端签名投影回传 + 中心核对（此时封闭仍生效、导览已撤回）。
  const batch = acceptReceiptBatch(ctx.control, {
    station: 'alpha',
    items: [firstGuide.receipt, closureReceipt.receipt, rerouteReceipt.receipt, clearReceipt.receipt]
  }, tm(22));
  assert.deepEqual(batch.rejected, []);
  const { report } = buildProjectionReport(panel, key, tm(22));
  const imported = importProjectionReport(ctx.control, report, tm(22));
  assert.equal(imported.replayed, false);
  const check = stationCheck(ctx.control, 'alpha', tm(22));
  const roadParty = check.parties.find(party => party.issuer === 'desk');
  const tourParty = check.parties.find(party => party.issuer === 'tour-desk');
  assert.equal(roadParty.role, 'road');
  assert.equal(tourParty.role, 'tourism');
  assert.equal(roadParty.counts.total, 1); // 道路主题在本测试只有封闭 1 版
  assert.equal(tourParty.counts.total, 3);
  assert.equal(tourParty.reachedScreen, true);
  assert.equal(check.panelReport.consistent, true, JSON.stringify(check.panelReport.differences));
  assert.deepEqual(check.panelReport.differences, []);
  // tm(22) 时道路封闭仍生效、导览已撤回：中心投影与屏端报告一致。
  assert.equal(check.adoptedGuide, null);
  assert.deepEqual(check.withheld.map(item => item.topic), []);
  assert.deepEqual(check.screen.map(item => item.topic), ['road-status']);
  // 既有 station-status 视图也附带同一套中心投影与两方权责计数。
  const status = stationView(ctx.control, 'alpha', tm(22));
  assert.equal(status.parties.length, 3);
  assert.equal(status.parties.find(party => party.issuer === 'tour-desk').role, 'tourism');
  assert.equal(status.adoptedGuide, null);
  assert.deepEqual(status.screen.map(item => item.topic), ['road-status']);
  const audit = auditControl(ctx.control);
  assert.equal(audit.ok, true, JSON.stringify(audit.issues));
  assert.equal(audit.releases, 4);
  assert.equal(audit.deliveries, 8); // 两个 hill 站点各一份扇出

  // 封闭到期结束（左闭右开）：撤回的导览不得被带回来。
  view = currentDisplay(panel, tm(60));
  assert.equal(view.topics.find(topic => topic.topic === 'road-status').state, 'expired');
  assert.equal(view.topics.find(topic => topic.topic === 'fair-guide').state, 'cleared');
  assert.equal(view.topics.find(topic => topic.topic === 'fair-guide').notice, null);
  assert.deepEqual(view.screen, []);
});

test('封闭先到与导览先到两种迟到顺序，闸门都在屏端成立', t => {
  const ctx = setup(t);
  publish(ctx, roadClosure({ expiresAt: tm(70) }), tm(0));
  publish(ctx, guide('north-road', { requestId: 'g1', issuedAt: tm(1), expiresAt: tm(70) }), tm(1));
  publish(ctx, guide('south-road', { requestId: 'g2', issuedAt: tm(10), expiresAt: tm(70) }), tm(10));

  // Alpha：封闭先到，随后到达的涉封闭导览在应用为前沿的同时被拦下。
  const alpha = ctx.panel('alpha');
  const alphaKey = ctx.keys.alpha.privateKey;
  const alphaEnv = envelopeMap(envelopesFor(ctx, 'alpha', tm(11)));
  receiveEnvelope(alpha, alphaEnv.get('road-status#1'), alphaKey, tm(2));
  receiveEnvelope(alpha, alphaEnv.get('fair-guide#1'), alphaKey, tm(3));
  let view = currentDisplay(alpha, tm(3));
  assert.equal(view.withheld[0].digest, fingerprint(alphaEnv.get('fair-guide#1')));
  assert.equal(view.screen.length, 1);
  receiveEnvelope(alpha, alphaEnv.get('fair-guide#2'), alphaKey, tm(11));
  view = currentDisplay(alpha, tm(12));
  assert.equal(view.adoptedGuide.sequence, 2);
  assert.equal(view.withheld.length, 0);

  // Beta：导览先展示，封闭迟到后投影重算并立刻拦下旧导览。
  const beta = ctx.panel('beta');
  const betaKey = ctx.keys.beta.privateKey;
  const betaEnv = envelopeMap(envelopesFor(ctx, 'beta', tm(11)));
  receiveEnvelope(beta, betaEnv.get('fair-guide#1'), betaKey, tm(2));
  view = currentDisplay(beta, tm(2));
  assert.equal(view.adoptedGuide.topic, 'fair-guide');
  receiveEnvelope(beta, betaEnv.get('road-status#1'), betaKey, tm(3));
  view = currentDisplay(beta, tm(3));
  assert.equal(view.withheld.length, 1);
  assert.equal(view.withheld[0].digest, fingerprint(betaEnv.get('fair-guide#1')));
  assert.equal(view.screen.map(item => item.kind).join(','), 'closure');
  // 被拦导览的签名包与收据仍可独立取回。
  const observation = panelObservation(beta, view.withheld[0].digest);
  assert.equal(observation.envelope.body.topic, 'fair-guide');
});

test('断网屏按乱序收到两方迟到包：撤回与封闭结束都不会让旧内容复活', t => {
  const ctx = setup(t);
  publish(ctx, roadClosure({ expiresAt: tm(50) }), tm(0));
  publish(ctx, guide('north-road', { requestId: 'g1', issuedAt: tm(1), expiresAt: tm(55) }), tm(1));
  publish(ctx, guide('south-road', { requestId: 'g2', issuedAt: tm(10), expiresAt: tm(55) }), tm(10));
  publish(ctx, guideClear({ issuedAt: tm(20), expiresAt: tm(55) }), tm(20));
  publish(ctx, roadReopen({ issuedAt: tm(30), expiresAt: tm(90) }), tm(30));

  const panel = ctx.panel('beta');
  const key = ctx.keys.beta.privateKey;
  const env = envelopeMap(envelopesFor(ctx, 'beta', tm(40), { limit: 256 }));
  assert.equal(env.size, 5);

  // 完全乱序：撤回 -> 道路恢复 -> 新导览(旧序) -> 旧封闭 -> 旧导览。
  const clearReceipt = receiveEnvelope(panel, env.get('fair-guide#3'), key, tm(41));
  assert.equal(clearReceipt.receipt.body.outcome, 'applied');
  const reopenReceipt = receiveEnvelope(panel, env.get('road-status#2'), key, tm(42));
  assert.equal(reopenReceipt.receipt.body.outcome, 'applied');
  const lateGuide2 = receiveEnvelope(panel, env.get('fair-guide#2'), key, tm(43));
  assert.equal(lateGuide2.receipt.body.outcome, 'superseded');
  assert.equal(lateGuide2.receipt.body.headSequence, 3);
  const lateClosure = receiveEnvelope(panel, env.get('road-status#1'), key, tm(44));
  assert.equal(lateClosure.receipt.body.outcome, 'superseded');
  assert.equal(lateClosure.receipt.body.headSequence, 2);
  const lateGuide1 = receiveEnvelope(panel, env.get('fair-guide#1'), key, tm(45));
  assert.equal(lateGuide1.receipt.body.outcome, 'superseded');
  assert.equal(lateGuide1.receipt.body.headSequence, 3);

  const view = currentDisplay(panel, tm(46));
  assert.equal(view.topics.find(t => t.topic === 'fair-guide').state, 'cleared');
  const roadHead = view.topics.find(t => t.topic === 'road-status');
  assert.equal(roadHead.kind, 'notice');
  assert.equal(roadHead.notice.heading, '北路恢复通行');
  // 屏上只剩道路恢复通告；撤回的文旅导览不得出现。
  assert.deepEqual(view.screen.map(item => [item.topic, item.kind]), [['road-status', 'notice']]);
  assert.equal(view.withheld.length, 0);
  assert.equal(view.adoptedGuide, null);

  // 重收原包恢复同一份收据（含过期后重放）。
  const replay = receiveEnvelope(panel, env.get('fair-guide#1'), key, tm(47));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.receipt, lateGuide1.receipt);
});

test('两类发布方权责可核验：跨主题清屏、跨片区发布和未钉住签发方均被拒绝', t => {
  const ctx = setup(t);
  const panel = ctx.panel('alpha');
  const key = ctx.keys.alpha.privateKey;

  publish(ctx, roadClosure(), tm(0));
  publish(ctx, guide('north-road'), tm(1));

  // 文旅方不能改绑/清空道路封闭主题。
  assert.throws(
    () => publish(ctx, guide('south-road', { requestId: 'tour-hijack-road', topic: 'road-status' }), tm(2)),
    code('topic_scope_conflict')
  );
  // 养护方也不能清空文旅导览主题。
  assert.throws(
    () => publish(ctx, { ...guideClear({ requestId: 'road-clear-guide', issuedAt: tm(2) }), issuer: 'desk' }, tm(2)),
    code('topic_scope_conflict')
  );
  // 文旅方只被授权 hill 片区，不能向 town 发布。
  assert.throws(
    () => publish(ctx, guide('north-road', {
      requestId: 'tour-town', audience: { kind: 'segment', id: 'town' }
    }), tm(2)),
    code('outside_scope')
  );
  // 清一个从未发布的主题仍然拒绝。
  assert.throws(
    () => publish(ctx, guideClear({ requestId: 'ghost-clear', topic: 'ghost-guide', issuedAt: tm(2) }), tm(2)),
    code('unknown_topic')
  );

  // town 屏只钉住 other；文旅签名的 town 包是未信任签发方，片区边界不变。
  const gamma = ctx.panel('gamma');
  const alphaGuide = envelopeMap(envelopesFor(ctx, 'alpha', tm(2))).get('fair-guide#1');
  const townEnvelope = signed('notice', {
    ...alphaGuide.body,
    issuer: 'tour-desk',
    audience: { kind: 'segment', id: 'town' },
    station: 'gamma',
    segment: 'town'
  }, ctx.keys.tour);
  assert.throws(() => receiveEnvelope(gamma, townEnvelope, ctx.keys.gamma.privateKey, tm(3)),
    code('untrusted_issuer'));

  // 发给 alpha 的包送到 gamma 仍按错收件人拒绝。
  const alphaEnv = envelopeMap(envelopesFor(ctx, 'alpha', tm(2))).get('road-status#1');
  assert.throws(() => receiveEnvelope(gamma, alphaEnv, ctx.keys.gamma.privateKey, tm(3)),
    code('wrong_recipient'));

  // alpha 屏独立验签与投影仍然正常：两个角色的前沿都在，涉封闭导览被拦。
  receiveEnvelope(panel, alphaGuide, key, tm(3));
  receiveEnvelope(panel, alphaEnv, key, tm(3));
  const alphaView = currentDisplay(panel, tm(3));
  assert.equal(alphaView.topics.length, 2);
  assert.equal(alphaView.withheld.length, 1);
  assert.equal(ctx.directory.issuers.find(i => i.id === 'tour-desk').role, 'tourism');
});

test('投影报告被篡改或用其他站点密钥签名时中心拒绝归账', t => {
  const ctx = setup(t);
  const panel = ctx.panel('alpha');
  publish(ctx, roadClosure({ expiresAt: tm(60) }), tm(0));
  publish(ctx, guide('north-road', { expiresAt: tm(60) }), tm(1));
  const env = envelopeMap(envelopesFor(ctx, 'alpha', tm(2)));
  receiveEnvelope(panel, env.get('road-status#1'), ctx.keys.alpha.privateKey, tm(2));
  receiveEnvelope(panel, env.get('fair-guide#1'), ctx.keys.alpha.privateKey, tm(3));
  const { report } = buildProjectionReport(panel, ctx.keys.alpha.privateKey, tm(4));

  const tampered = structuredClone(report);
  tampered.body.projection.withheld[0].notice.heading = '被篡改的投影';
  assert.throws(() => importProjectionReport(ctx.control, tampered, tm(5)), code('invalid_signature'));

  const forged = signed('projection', report.body, ctx.keys.beta);
  assert.throws(() => importProjectionReport(ctx.control, forged, tm(5)), code('invalid_signature'));

  // 合法报告可归账且审计通过。
  assert.equal(importProjectionReport(ctx.control, report, tm(5)).replayed, false);
  assert.equal(auditControl(ctx.control).ok, true);
});

test('CLI 贯通双发布方流程：panel-projection / projection-import / station-check', t => {
  const ctx = setup(t, { durable: true });
  ctx.panel('alpha'); // 以公开配置初始化 durable 的 alpha 屏库
  const cli = new URL('../src/cli.js', import.meta.url).pathname;
  const runCli = args => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  const write = (name, value) => {
    const path = join(ctx.root, name);
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
    return path;
  };
  write('road.pkcs8', ctx.keys.desk.privateKey, { mode: 0o600 });
  write('tour.pkcs8', ctx.keys.tour.privateKey, { mode: 0o600 });
  write('alpha.pkcs8', ctx.keys.alpha.privateKey, { mode: 0o600 });

  const roadInput = write('road.json', roadClosure({ expiresAt: tm(60) }));
  const tourInput = write('guide.json', guide('north-road', { expiresAt: tm(60) }));
  let result = runCli(['notice-publish', '--db', ctx.controlPath, '--input', roadInput,
    '--key', join(ctx.root, 'road.pkcs8'), '--now', tm(0)]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).sequence, 1);
  result = runCli(['notice-publish', '--db', ctx.controlPath, '--input', tourInput,
    '--key', join(ctx.root, 'tour.pkcs8'), '--now', tm(1)]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).sequence, 1);

  result = runCli(['station-pending', '--db', ctx.controlPath, '--station', 'alpha', '--now', tm(2)]);
  assert.equal(result.status, 0, result.stderr);
  const pagePath = write('page.json', JSON.parse(result.stdout));
  const panelDb = join(ctx.root, 'alpha.sqlite');
  // setup() 已用同一 durable 路径初始化 alpha 屏并安装含双角色的配置。
  result = runCli(['panel-page', '--db', panelDb, '--input', pagePath,
    '--key', join(ctx.root, 'alpha.pkcs8'), '--now', tm(3)]);
  assert.equal(result.status, 0, result.stderr);
  const pageResult = JSON.parse(result.stdout);
  assert.equal(pageResult.rejected.length, 0, JSON.stringify(pageResult.rejected));
  assert.equal(pageResult.receipts.items.length, 2);

  result = runCli(['panel-display', '--db', panelDb, '--now', tm(3)]);
  assert.equal(result.status, 0, result.stderr);
  const display = JSON.parse(result.stdout);
  assert.equal(display.withheld.length, 1);
  assert.equal(display.withheld[0].topic, 'fair-guide');
  assert.deepEqual(display.screen.map(item => item.kind), ['closure']);

  result = runCli(['panel-projection', '--db', panelDb, '--key', join(ctx.root, 'alpha.pkcs8'),
    '--now', tm(4)]);
  assert.equal(result.status, 0, result.stderr);
  const reportPath = write('projection-report.json', result.stdout);
  result = runCli(['projection-import', '--db', ctx.controlPath, '--input', reportPath, '--now', tm(5)]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).replayed, false);

  const receiptsPath = write('receipts-batch.json', pageResult.receipts);
  result = runCli(['receipts-import', '--db', ctx.controlPath, '--input', receiptsPath, '--now', tm(5)]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).rejected.length, 0);

  result = runCli(['station-check', '--db', ctx.controlPath, '--station', 'alpha', '--now', tm(5)]);
  assert.equal(result.status, 0, result.stderr);
  const check = JSON.parse(result.stdout);
  assert.equal(check.panelReport.consistent, true, JSON.stringify(check.panelReport?.differences));
  assert.deepEqual(check.panelReport.differences, []);
  assert.equal(check.parties.find(p => p.issuer === 'tour-desk').role, 'tourism');
  assert.equal(check.withheld.length, 1);
  assert.equal(check.adoptedGuide, null);
  assert.deepEqual(check.screen.map(item => item.topic), ['road-status']);

  result = runCli(['control-audit', '--db', ctx.controlPath]);
  assert.equal(result.status, 0, result.stderr);
  const audit = JSON.parse(result.stdout);
  assert.equal(audit.ok, true, JSON.stringify(audit.issues));
  assert.equal(audit.releases, 2);
  assert.equal(audit.deliveries, 4);
});
