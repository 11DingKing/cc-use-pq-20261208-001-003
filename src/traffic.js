import { DispatchError } from './wire/values.js';

// 两类发布方的权责角色。名册中的 issuer 可显式声明 role；
// 未声明时按签发方标识推断，保证旧名册与既有测试继续可用。
export const ROLE_ROAD = 'road'; // 道路养护：发布道路封闭与恢复
export const ROLE_TOURISM = 'tourism'; // 文旅服务：发布、更改、撤回活动导览
export const ROLE_GENERAL = 'general';

const ROLE_ALIASES = new Map(Object.entries({
  road: ROLE_ROAD,
  'road-maintenance': ROLE_ROAD,
  maintenance: ROLE_ROAD,
  'road-works': ROLE_ROAD,
  traffic: ROLE_ROAD,
  transport: ROLE_ROAD,
  highway: ROLE_ROAD,
  'road-desk': ROLE_ROAD,
  道路养护: ROLE_ROAD,
  养护: ROLE_ROAD,
  道路: ROLE_ROAD,
  tourism: ROLE_TOURISM,
  'culture-tourism': ROLE_TOURISM,
  'cultural-tourism': ROLE_TOURISM,
  culture: ROLE_TOURISM,
  cultural: ROLE_TOURISM,
  tour: ROLE_TOURISM,
  tours: ROLE_TOURISM,
  travel: ROLE_TOURISM,
  visitor: ROLE_TOURISM,
  visitors: ROLE_TOURISM,
  event: ROLE_TOURISM,
  guide: ROLE_TOURISM,
  文旅: ROLE_TOURISM,
  文旅服务: ROLE_TOURISM,
  文化旅游: ROLE_TOURISM,
  旅游: ROLE_TOURISM,
  文旅局: ROLE_TOURISM,
  general: ROLE_GENERAL,
  common: ROLE_GENERAL,
  default: ROLE_GENERAL
}));

export function normalizeRole(role, issuerId = '') {
  if (role !== undefined && role !== null && String(role).trim() !== '') {
    const raw = String(role).trim();
    const canonical = ROLE_ALIASES.get(raw) ?? ROLE_ALIASES.get(raw.toLowerCase());
    if (canonical) {
      return canonical;
    }
  }
  return inferRole(issuerId);
}

export function inferRole(issuerId = '') {
  const id = String(issuerId ?? '').toLowerCase();
  if (/(road|maintenance|maintain|traffic|highway|pavement|closure|^desk$|道路|养护)/u.test(id)) {
    return ROLE_ROAD;
  }
  if (/(tour|tourism|culture|cultural|visit|visitor|travel|trip|fair|festival|event|guide|activity|文旅|旅游|文化|活动)/u.test(id)) {
    return ROLE_TOURISM;
  }
  return ROLE_GENERAL;
}

// 导览推荐路线/入口可能使用的字段名。结构化引用全部位于已签名 notice 内，
// 屏端与中心按同一套归一化逻辑求交，不依赖自由文本解析。
const GUIDE_ROUTE_FIELDS = [
  'routes', 'route', 'via', 'paths', 'path', 'access',
  'entrances', 'entrance', 'entryPoints', 'entries', 'gateways'
];
const CLOSURE_ROUTE_FIELDS = [
  'closedRoutes', 'closedSegments', 'blockedRoutes', 'closedEntrances',
  'closures', 'closed', 'blocked'
];

export function routeKey(ref) {
  return `${String(ref.segment ?? '').trim().toLowerCase()}/${String(ref.id ?? '').trim().toLowerCase()}`;
}

function asRefs(value, fallbackSegment, field) {
  if (value === undefined || value === null || typeof value === 'boolean') {
    return [];
  }
  const items = Array.isArray(value) ? value : [value];
  requireRange(items.length <= 16, 'invalid_input', `${field} 最多列出 16 个路线或入口`);
  const refs = [];
  for (const item of items) {
    let id;
    let segment;
    let label = null;
    if (typeof item === 'string') {
      id = item;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      id = item.id ?? item.route ?? item.routeId ?? item.entrance ?? item.entranceId
        ?? item.entry ?? item.entryId ?? item.gate ?? item.segment;
      segment = item.segment ?? item.segmentId ?? item.area;
      label = item.label ?? item.name ?? item.title;
    } else {
      throw new DispatchError('invalid_input', `${field} 的条目必须是标识字符串或路线对象`);
    }
    requireRange(typeof id === 'string' && id.trim().length > 0 && id.length <= 64,
      'invalid_input', `${field} 的路线标识必须是 1..64 字符的文本`);
    if (segment !== undefined && segment !== null) {
      segment = String(segment).trim();
      requireRange(segment.length > 0 && segment.length <= 48, 'invalid_input', `${field} 的片区标识非法`);
    } else {
      segment = fallbackSegment;
    }
    if (label !== null && label !== undefined) {
      label = String(label).slice(0, 80);
    } else {
      label = null;
    }
    refs.push({ id: id.trim(), segment, label });
  }
  const seen = new Set();
  const unique = [];
  for (const ref of refs) {
    const key = routeKey(ref);
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(ref);
    }
  }
  return unique;
}

function requireRange(condition, code, message) {
  if (!condition) {
    throw new DispatchError(code, message);
  }
}

export function noticeRouteRefs(notice, fallbackSegment) {
  if (!notice || typeof notice !== 'object') {
    return [];
  }
  for (const field of GUIDE_ROUTE_FIELDS) {
    if (notice[field] !== undefined && notice[field] !== null) {
      return asRefs(notice[field], fallbackSegment, field);
    }
  }
  return [];
}

export function closureDeclarationRefs(notice, fallbackSegment) {
  if (!notice || typeof notice !== 'object') {
    return [];
  }
  for (const field of CLOSURE_ROUTE_FIELDS) {
    if (notice[field] !== undefined && notice[field] !== null) {
      return asRefs(notice[field], fallbackSegment, field);
    }
  }
  return [];
}

export function isClosureNotice(head) {
  const notice = head?.notice;
  if (head.action !== 'show' || !notice || typeof notice !== 'object') {
    return false;
  }
  if (notice.severity === 'closure' || notice.kind === 'closure' || notice.category === 'closure') {
    return true;
  }
  return CLOSURE_ROUTE_FIELDS.some(field => notice[field] !== undefined && notice[field] !== null);
}

// 一条封闭通告实际封闭的路线键：显式封闭引用优先；
// 只有 severity=closure 的文本通告时，按“整个片区道路封闭”处理。
export function closedRouteRefs(head, fallbackSegment) {
  const explicit = closureDeclarationRefs(head.notice, fallbackSegment);
  if (explicit.length > 0) {
    return explicit;
  }
  if (isClosureNotice(head)) {
    const described = noticeRouteRefs(head.notice, fallbackSegment);
    if (described.length > 0) {
      return described;
    }
    return [{ id: fallbackSegment, segment: fallbackSegment, label: null }];
  }
  return [];
}

export function isGuideHead(head, role) {
  if (head.action !== 'show' || !head.notice || typeof head.notice !== 'object') {
    return false;
  }
  if (role === ROLE_TOURISM) {
    return true;
  }
  const kind = head.notice.kind ?? head.notice.category;
  return kind === 'guide' || kind === 'activity' || kind === 'event';
}

export function timestampMillis(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return Date.parse(String(value));
}

export function withinWindow(head, now) {
  const at = timestampMillis(now);
  const issued = timestampMillis(head.issuedAt);
  const expires = timestampMillis(head.expiresAt);
  return Number.isFinite(at) && Number.isFinite(issued) && Number.isFinite(expires)
    && issued <= at && at < expires;
}

function frontierStateOf(head, now) {
  if (head.action === 'clear') {
    return 'cleared';
  }
  if (timestampMillis(head.expiresAt) <= timestampMillis(now)) {
    return 'expired';
  }
  return 'visible';
}

function compareItems(left, right) {
  const rank = item => (item.kind === 'closure' ? 0 : item.kind === 'guide' ? 1 : 2);
  if (rank(left) !== rank(right)) {
    return rank(left) - rank(right);
  }
  if (left.topic < right.topic) {
    return -1;
  }
  if (left.topic > right.topic) {
    return 1;
  }
  return right.sequence - left.sequence;
}

function renderItem(entry) {
  return {
    kind: entry.kind === 'closure' || entry.kind === 'guide' ? entry.kind : 'notice',
    topic: entry.topic,
    sequence: entry.sequence,
    issuer: entry.issuer,
    issuerRole: entry.issuerRole,
    digest: entry.digest,
    heading: entry.notice?.heading ?? null,
    notice: entry.notice,
    routes: entry.routes
  };
}

// 纯投影：输入某台屏已持久化的主题前沿（heads）与钉住的签发方名册，
// 输出当前真正应当上屏的指示。封闭状态来自道路方主题，导览是否放行
// 取决于其签名引用的路线是否与生效封闭相交；撤回（clear）是主题前沿，
// 不会因封闭结束而被任何投影逻辑“复活”。
export function projectScreen(input) {
  const { station = null, segment, now, issuers = [], heads = [] } = input;
  const roleById = new Map(issuers.map(issuer => [issuer.id, normalizeRole(issuer.role, issuer.id)]));

  const entries = heads.map(head => {
    const issuerRole = roleById.get(head.issuer) ?? normalizeRole(undefined, head.issuer);
    const frontierState = frontierStateOf(head, now);
    const active = withinWindow(head, now);
    const closure = isClosureNotice(head);
    // 文旅方的主题按其权责归为导览主题（含其 clear 撤回前沿）；
    // 其他签发方只有在通告本身带导览标记时才按导览处理。
    const guide = issuerRole === ROLE_TOURISM || (head.action === 'show' && isGuideHead(head, issuerRole));
    let kind = closure ? 'closure' : guide ? 'guide' : 'notice';
    if (head.action === 'clear' && issuerRole === ROLE_ROAD) {
      kind = 'closure';
    }
    const routes = guide && head.action === 'show' ? noticeRouteRefs(head.notice, segment) : [];
    const closedRoutes = closure && active ? closedRouteRefs(head, segment) : [];
    const entry = {
      topic: head.topic,
      sequence: head.sequence,
      issuer: head.issuer,
      issuerRole,
      digest: head.digest,
      action: head.action,
      issuedAt: head.issuedAt,
      expiresAt: head.expiresAt,
      state: frontierState,
      displayState: frontierState,
      kind,
      // 与旧版 panel-display 契约一致：非可见前沿不回传正文。
      notice: frontierState === 'visible' ? (head.notice ?? null) : null,
      active,
      routes,
      closedRoutes,
      blocked: false,
      blockedRoutes: [],
      blockedBy: [],
      traffic: null
    };
    if (kind === 'guide' && frontierState === 'visible') {
      entry.traffic = { gate: 'open', reason: null, blockedRoutes: [], blockedBy: [] };
    }
    return entry;
  });

  // 汇总当前生效封闭所覆盖的路线键及其凭证来源。
  const closedIndex = new Map();
  for (const entry of entries) {
    if (entry.kind !== 'closure' || entry.state !== 'visible') {
      continue;
    }
    for (const ref of entry.closedRoutes) {
      const key = routeKey(ref);
      if (!closedIndex.has(key)) {
        closedIndex.set(key, { key, ref, sources: [] });
      }
      closedIndex.get(key).sources.push({
        topic: entry.topic,
        sequence: entry.sequence,
        digest: entry.digest,
        issuer: entry.issuer
      });
    }
  }

  const withheld = [];
  for (const entry of entries) {
    if (entry.kind !== 'guide' || entry.state !== 'visible' || !entry.traffic) {
      continue;
    }
    const hits = [];
    for (const ref of entry.routes) {
      const hit = closedIndex.get(routeKey(ref));
      if (hit) {
        hits.push({ ref, ...hit });
      }
    }
    if (hits.length > 0) {
      const blockedRoutes = hits.map(hit => hit.ref);
      const blockedBy = [];
      for (const hit of hits) {
        for (const source of hit.sources) {
          if (!blockedBy.some(item => item.digest === source.digest)) {
            blockedBy.push(source);
          }
        }
      }
      entry.blocked = true;
      entry.displayState = 'withheld';
      entry.blockedRoutes = blockedRoutes;
      entry.blockedBy = blockedBy;
      entry.traffic = { gate: 'blocked', reason: 'route_closed', blockedRoutes, blockedBy };
      withheld.push(entry);
    }
  }

  const closures = entries.filter(entry => entry.kind === 'closure' && entry.state === 'visible');
  const guides = entries.filter(entry => entry.kind === 'guide');
  // 实际上屏集合：所有仍在有效期的 show 前沿；唯一被剔除的是
  // 与生效封闭路线相交的文旅导览（记入 withheld）。
  const screen = entries
    .filter(entry => entry.state === 'visible' && !entry.blocked)
    .map(renderItem)
    .sort(compareItems);
  const adoptedGuides = screen.filter(item => item.kind === 'guide');

  return {
    station,
    segment,
    at: now,
    entries,
    closures,
    guides,
    withheld,
    blocked: withheld,
    closedRoutes: [...closedIndex.values()].map(item => ({
      segment: item.ref.segment,
      id: item.ref.id,
      label: item.ref.label,
      key: item.key,
      sources: item.sources
    })),
    screen,
    instructions: screen,
    adoptedGuides,
    adoptedGuide: adoptedGuides[0] ?? null,
    effectiveGuide: adoptedGuides[0] ?? null
  };
}
