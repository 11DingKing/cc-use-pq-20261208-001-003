import { installedConfig } from '../storage.js';
import { projectScreen, normalizeRole } from '../traffic.js';
import { utc } from '../wire/values.js';
import { findStation } from './directory.js';

const DELIVERY_SQL = `
  SELECT d.topic AS topic, d.sequence AS sequence, d.envelope_digest AS digest,
    d.envelope AS envelope, t.issuer AS issuer, t.audience_kind AS audience_kind,
    t.audience_id AS audience_id, r.issued_at AS issued_at, r.expires_at AS expires_at,
    r.action AS action, a.outcome AS receipt_outcome, a.observed_at AS observed_at,
    a.received_at AS received_at
  FROM deliveries d
  JOIN releases r ON r.topic = d.topic AND r.sequence = d.sequence
  JOIN topics t ON t.topic = d.topic
  LEFT JOIN receipts a ON a.delivery = d.ordinal
  WHERE d.station = ?
  ORDER BY d.topic, d.sequence, d.ordinal
`;

function deliveryState(row, now) {
  if (row.received_at && row.received_at <= now) {
    return row.receipt_outcome;
  }
  return row.expires_at <= now ? 'expired' : 'pending';
}

// 中心侧事实视图：投递/签收事实来自控制库，当前前沿按已归账的 applied
// 收据重建（与 station-status 的确认口径一致），再用同一套纯投影规则
// 计算通行闸门，使值班台在没有屏端投影回传时也能核对边界。
export function stationTraffic(db, station, now) {
  utc(now, 'now');
  const directory = installedConfig(db);
  const entry = findStation(directory, station);
  const issuers = directory.issuers.filter(issuer => issuer.segments.includes(entry.segment));
  const rows = db.prepare(DELIVERY_SQL).all(station).map(row => ({
    ...row,
    body: JSON.parse(row.envelope).body,
    state: deliveryState(row, now)
  }));

  const byTopic = new Map();
  for (const row of rows) {
    if (!byTopic.has(row.topic)) {
      byTopic.set(row.topic, {
        topic: row.topic,
        issuer: row.issuer,
        audience: { kind: row.audience_kind, id: row.audience_id },
        releases: [],
        desired: null,
        confirmed: null
      });
    }
    const topic = byTopic.get(row.topic);
    topic.releases.push({
      sequence: row.sequence,
      digest: row.digest,
      action: row.action,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      state: row.state,
      receiptOutcome: row.receipt_outcome ?? null,
      observedAt: row.observed_at ?? null,
      receivedAt: row.received_at ?? null
    });
    if (!topic.desired || row.sequence > topic.desired.sequence) {
      topic.desired = {
        sequence: row.sequence, digest: row.digest, action: row.action,
        issuedAt: row.issued_at, expiresAt: row.expires_at, state: row.state
      };
    }
    if (row.receipt_outcome === 'applied' && row.received_at && row.received_at <= now) {
      if (!topic.confirmed || row.sequence > topic.confirmed.sequence) {
        topic.confirmed = {
          sequence: row.sequence,
          digest: row.digest,
          observedAt: row.observed_at,
          receivedAt: row.received_at,
          body: row.body
        };
      }
    }
  }

  const topicFacts = [...byTopic.values()].map(topic => ({
    ...topic,
    arrival: topic.desired.state,
    confirmedSequence: topic.confirmed?.sequence ?? null,
    confirmedDigest: topic.confirmed?.digest ?? null
  }));

  const heads = topicFacts
    .filter(topic => topic.confirmed)
    .map(topic => ({ ...topic.confirmed.body, digest: topic.confirmed.digest }));
  const projection = projectScreen({ station, segment: entry.segment, now, issuers, heads });

  const parties = issuers.map(issuer => {
    const mine = rows.filter(row => row.issuer === issuer.id);
    const counts = { total: mine.length, pending: 0, expired: 0, applied: 0, superseded: 0 };
    for (const row of mine) {
      counts[row.state] += 1;
    }
    return {
      issuer: issuer.id,
      role: normalizeRole(issuer.role, issuer.id),
      segments: [...issuer.segments],
      topics: [...new Set(mine.map(row => row.topic))].sort(),
      counts,
      receiptsImported: counts.applied + counts.superseded,
      reachedScreen: counts.applied + counts.superseded > 0
    };
  });

  return { directory, entry, issuers, rows, topicFacts, parties, projection };
}
