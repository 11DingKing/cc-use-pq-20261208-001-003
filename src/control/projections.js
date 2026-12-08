import { installedConfig, write } from '../storage.js';
import { readProjection } from '../wire/projection.js';
import { fingerprint, verifySigned } from '../wire/signing.js';
import { requireThat, utc } from '../wire/values.js';
import { findStation } from './directory.js';

function citedEntries(projection) {
  const lists = [projection.closures, projection.guides, projection.withheld, projection.screen];
  if (projection.adoptedGuide) {
    lists.push([projection.adoptedGuide]);
  }
  const seen = new Set();
  const entries = [];
  for (const list of lists) {
    for (const entry of list) {
      const key = `${entry.topic}/${entry.sequence}/${entry.digest}`;
      if (!seen.has(key)) {
        seen.add(key);
        entries.push(entry);
      }
    }
  }
  return entries;
}

// 归账屏端签名投影报告：独立验签（站点公钥来自名册）、核对片区边界、
// 并把报告引用的每个前沿摘要绑定到本台站真实投递过的签名包。
export function importProjectionReport(db, input, now) {
  utc(now, 'now');
  const report = readProjection(input);
  const { body } = report;
  const directory = installedConfig(db);
  const station = findStation(directory, body.station);
  requireThat(body.segment === station.segment, 'wrong_segment',
    'Projection report segment does not match the registered station segment');
  verifySigned('projection', report, station.publicKey);
  requireThat(body.observedAt <= now, 'future_report',
    'Projection observation time is later than the center ingestion time');
  for (const entry of citedEntries(body.projection)) {
    const row = db.prepare(`
      SELECT 1 AS found FROM deliveries
      WHERE station = ? AND topic = ? AND sequence = ? AND envelope_digest = ?
    `).get(body.station, entry.topic, entry.sequence, entry.digest);
    requireThat(row, 'unknown_delivery',
      `Projection cites ${entry.topic}#${entry.sequence} ${entry.digest} without a matching delivery`);
  }
  const digest = fingerprint(report);
  return write(db, () => {
    const old = db.prepare('SELECT received_at FROM projection_reports WHERE digest = ?').get(digest);
    if (old) {
      return {
        digest, station: body.station, observedAt: body.observedAt,
        receivedAt: old.received_at, replayed: true,
        withheld: body.projection.withheld.length, screen: body.projection.screen.length
      };
    }
    db.prepare(`
      INSERT INTO projection_reports(digest, station, observed_at, received_at, document)
      VALUES (?, ?, ?, ?, ?)
    `).run(digest, body.station, body.observedAt, now, JSON.stringify(report));
    return {
      digest, station: body.station, observedAt: body.observedAt,
      receivedAt: now, replayed: false,
      withheld: body.projection.withheld.length,
      screen: body.projection.screen.length
    };
  });
}

export function latestProjectionReport(db, station) {
  return db.prepare(`
    SELECT digest, station, observed_at AS observedAt, received_at AS receivedAt, document
    FROM projection_reports WHERE station = ? ORDER BY rowid DESC LIMIT 1
  `).get(station) ?? null;
}
