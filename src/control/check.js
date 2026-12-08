import { verifySigned } from '../wire/signing.js';
import { readProjection } from '../wire/projection.js';
import { utc } from '../wire/values.js';
import { stationTraffic } from './traffic.js';
import { latestProjectionReport } from './projections.js';

const digests = items => items.map(item => item.digest);

function sameOrder(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

// 值班台核对视图：
// 1) 两类发布方各自有多少内容投递/签收到达屏端（parties）；
// 2) 每个主题的目标版本与最后确认前沿（topics）；
// 3) 按通行状态应被拦下的导览与实际采用的引导（withheld/adoptedGuide/screen）；
// 4) 若屏端回传了签名投影报告，独立验签并与中心按收据重建的投影逐项比对。
export function stationCheck(db, station, now) {
  utc(now, 'now');
  const { entry, parties, topicFacts, projection } = stationTraffic(db, station, now);

  let panelReport = null;
  const reportRow = latestProjectionReport(db, station);
  if (reportRow) {
    const report = readProjection(JSON.parse(reportRow.document));
    verifySigned('projection', report, entry.publicKey);
    const reported = {
      screen: digests(report.body.projection.screen),
      withheld: digests(report.body.projection.withheld),
      adoptedGuide: report.body.projection.adoptedGuide?.digest ?? null
    };
    const expected = {
      screen: digests(projection.screen),
      withheld: digests(projection.withheld),
      adoptedGuide: projection.adoptedGuide?.digest ?? null
    };
    const differences = [];
    if (!sameOrder(reported.screen, expected.screen)) {
      differences.push('screen_mismatch');
    }
    if (!sameOrder(reported.withheld, expected.withheld)) {
      differences.push('withheld_mismatch');
    }
    if (reported.adoptedGuide !== expected.adoptedGuide) {
      differences.push('adopted_guide_mismatch');
    }
    panelReport = {
      digest: reportRow.digest,
      observedAt: reportRow.observedAt,
      receivedAt: reportRow.receivedAt,
      consistent: differences.length === 0,
      differences,
      reported
    };
  }

  const topics = topicFacts.map(topic => {
    const view = projection.entries.find(item => item.topic === topic.topic);
    return {
      topic: topic.topic,
      issuer: topic.issuer,
      issuerRole: view?.issuerRole ?? null,
      audience: topic.audience,
      desiredSequence: topic.desiredSequence,
      desiredAction: topic.desiredAction,
      desiredDigest: topic.desired.digest,
      desiredState: topic.desired.state,
      confirmedSequence: topic.confirmedSequence,
      confirmedDigest: topic.confirmedDigest,
      arrival: topic.arrival,
      state: view?.state ?? null,
      displayState: view?.displayState ?? null,
      kind: view?.kind ?? null,
      gate: view?.traffic?.gate ?? null,
      reason: view?.traffic?.reason ?? null,
      blocked: view?.blocked ?? false,
      blockedRoutes: view?.blockedRoutes ?? [],
      blockedBy: view?.blockedBy ?? []
    };
  });

  return {
    station,
    segment: entry.segment,
    at: now,
    parties,
    topics,
    traffic: {
      activeClosures: projection.closures.map(item => ({
        topic: item.topic, sequence: item.sequence, issuer: item.issuer,
        digest: item.digest, expiresAt: item.expiresAt, closedRoutes: item.closedRoutes
      })),
      closedRoutes: projection.closedRoutes
    },
    withheld: projection.withheld,
    blocked: projection.withheld,
    hidden: projection.withheld,
    screen: projection.screen,
    shown: projection.screen,
    display: projection.screen,
    instructions: projection.screen,
    adoptedGuide: projection.adoptedGuide,
    effectiveGuide: projection.effectiveGuide,
    adoptedGuides: projection.adoptedGuides,
    panelReport
  };
}
