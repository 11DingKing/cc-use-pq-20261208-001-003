import { installedConfig, write } from '../storage.js';
import { id, utc } from '../wire/values.js';
import { advanceClock } from './clock.js';
import { projectScreen } from '../traffic.js';

// 在设备事务内推进时钟并按持久化前沿计算当前投影。
// 通行联动是纯派生状态：任何时刻重新查询都会依据最新 heads 重算，
// 因此不同发布方的迟到包到达顺序不会破坏封闭/撤回边界。
// 投影始终基于全部主题计算（跨主题闸门需要看到封闭方前沿）；
// topic 参数只过滤返回的 topics 列表，不改变实际屏幕投影。
export function loadPanelProjection(db, now, topic) {
  utc(now, 'now');
  const config = installedConfig(db);
  const { station, issuers } = config;
  if (topic !== undefined) {
    id(topic, 'topic');
  }
  return write(db, () => {
    advanceClock(db, now);
    const rows = db.prepare('SELECT * FROM heads ORDER BY topic').all();
    const heads = rows.map(row => ({
      topic: row.topic,
      sequence: row.sequence,
      issuer: row.issuer,
      digest: row.digest,
      audienceKind: row.audience_kind,
      audienceId: row.audience_id,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      action: row.action,
      notice: row.notice === null || row.notice === undefined ? null : JSON.parse(row.notice)
    }));
    const projection = projectScreen({
      station: station.id,
      segment: station.segment,
      now,
      issuers,
      heads
    });
    return { station, projection, topic: topic ?? null };
  });
}

export function currentDisplay(db, now, topic) {
  const { station, projection, topic: filter } = loadPanelProjection(db, now, topic);
  return {
    station: station.id,
    segment: station.segment,
    at: now,
    // topics 保留每主题前沿的生命周期视图（state 语义与旧版一致），
    // 并附加角色、路线引用与通行闸门判定。
    topics: filter === null ? projection.entries : projection.entries.filter(entry => entry.topic === filter),
    closures: projection.closures,
    guides: projection.guides,
    traffic: { closedRoutes: projection.closedRoutes },
    // 因生效封闭而暂不展示的合法导览（内容已到屏、前沿已更新）。
    withheld: projection.withheld,
    blocked: projection.withheld,
    hidden: projection.withheld,
    // 屏上实际形成的指示：生效封闭 + 不指向封闭路段的导览。
    screen: projection.screen,
    shown: projection.screen,
    display: projection.screen,
    instructions: projection.screen,
    adoptedGuide: projection.adoptedGuide,
    effectiveGuide: projection.effectiveGuide,
    adoptedGuides: projection.adoptedGuides
  };
}
