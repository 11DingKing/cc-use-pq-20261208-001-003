import { installedConfig } from '../storage.js';
import { utc } from '../wire/values.js';
import { findStation } from './directory.js';
import { stationTraffic } from './traffic.js';

function describeTopic(row, now) {
  const state = {
    topic: row.topic,
    desiredSequence: row.desired_sequence,
    desiredAction: row.desired_action,
    desiredExpiresAt: row.desired_expires,
    confirmedSequence: row.confirmed_sequence ?? null,
    confirmedAction: row.confirmed_action ?? null,
    confirmedObservedAt: row.observed_at ?? null
  };
  if (row.confirmed_sequence === row.desired_sequence) {
    const inactive = row.confirmed_action === 'clear' || now >= row.confirmed_expires;
    return { ...state, disposition: inactive ? 'confirmed_inactive' : 'confirmed_visible' };
  }
  return {
    ...state,
    disposition: now >= row.desired_expires ? 'expired_unconfirmed' : 'awaiting_confirmation'
  };
}

export function stationView(db, station, now) {
  utc(now, 'now');
  const entry = findStation(installedConfig(db), station);
  const rows = db.prepare(`
    WITH eligible AS (
      SELECT d.topic, d.sequence, r.action, r.expires_at,
        a.outcome, a.observed_at, a.received_at
      FROM deliveries d
      JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
      LEFT JOIN receipts a ON a.delivery = d.ordinal
      WHERE d.station = ? AND r.issued_at <= ?
    ),
    desired AS (
      SELECT e.*, row_number() OVER (PARTITION BY topic ORDER BY sequence DESC) AS rank
      FROM eligible e
    ),
    confirmed AS (
      SELECT e.*, row_number() OVER (PARTITION BY topic ORDER BY sequence DESC) AS rank
      FROM eligible e WHERE e.outcome = 'applied' AND e.received_at <= ?
    )
    SELECT d.topic, d.sequence AS desired_sequence, d.action AS desired_action,
      d.expires_at AS desired_expires, c.sequence AS confirmed_sequence,
      c.action AS confirmed_action, c.expires_at AS confirmed_expires, c.observed_at
    FROM desired d
    LEFT JOIN confirmed c ON c.topic = d.topic AND c.rank = 1
    WHERE d.rank = 1 ORDER BY d.topic
  `).all(station, now, now);
  const traffic = stationTraffic(db, station, now);
  return {
    station,
    segment: entry.segment,
    topics: rows.map(row => describeTopic(row, now)),
    // 跨发布方通行联动的中心侧投影（按已归账的 applied 收据重建前沿）。
    parties: traffic.parties,
    traffic: {
      activeClosures: traffic.projection.closures.map(item => ({
        topic: item.topic, sequence: item.sequence, issuer: item.issuer,
        digest: item.digest, expiresAt: item.expiresAt, closedRoutes: item.closedRoutes
      })),
      closedRoutes: traffic.projection.closedRoutes
    },
    withheld: traffic.projection.withheld,
    blocked: traffic.projection.withheld,
    hidden: traffic.projection.withheld,
    screen: traffic.projection.screen,
    shown: traffic.projection.screen,
    display: traffic.projection.screen,
    adoptedGuide: traffic.projection.adoptedGuide,
    effectiveGuide: traffic.projection.effectiveGuide
  };
}
