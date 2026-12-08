import { readSigned } from './signing.js';
import { choice, count, digestText, id, record, requireThat, utc } from './values.js';

// 屏端当前投影报告：由站点私钥签名，用途前缀为 projection，
// 与公告（notice）和收据（receipt）的签名用途相互隔离。
export const PROJECTION_VERSION = 1;

const entryOptional = [
  'kind', 'issuerRole', 'role', 'action', 'state', 'displayState',
  'issuedAt', 'expiresAt', 'notice', 'routes', 'closedRoutes', 'traffic',
  'blocked', 'blockedRoutes', 'blockedBy', 'active', 'heading', 'key', 'label'
];

function reportEntry(value, label) {
  record(value, ['topic', 'sequence', 'issuer', 'digest'], label, entryOptional);
  id(value.topic, `${label}.topic`);
  count(value.sequence, `${label}.sequence`, 1);
  id(value.issuer, `${label}.issuer`);
  digestText(value.digest, `${label}.digest`);
  if (value.state !== undefined) {
    choice(value.state, ['visible', 'cleared', 'expired', 'withheld'], `${label}.state`);
  }
  if (value.displayState !== undefined) {
    choice(value.displayState, ['visible', 'cleared', 'expired', 'withheld'], `${label}.displayState`);
  }
  return value;
}

export function parseProjectionBody(value) {
  record(value, ['version', 'station', 'segment', 'observedAt', 'projection'], 'projection report');
  choice(value.version, [PROJECTION_VERSION], 'projection version');
  id(value.station, 'station');
  id(value.segment, 'segment');
  utc(value.observedAt, 'observedAt');
  record(value.projection, ['closures', 'guides', 'withheld', 'screen', 'adoptedGuide'], 'projection');
  const lists = [
    ['closures', 64],
    ['guides', 128],
    ['withheld', 128],
    ['screen', 256]
  ];
  for (const [field, maximum] of lists) {
    const list = value.projection[field];
    requireThat(Array.isArray(list) && list.length <= maximum,
      'invalid_input', `projection.${field} 必须是不超过 ${maximum} 项的数组`);
    list.forEach((item, index) => reportEntry(item, `projection.${field}[${index}]`));
  }
  requireThat(value.projection.adoptedGuide === null
    || (typeof value.projection.adoptedGuide === 'object' && !Array.isArray(value.projection.adoptedGuide)),
  'invalid_input', 'projection.adoptedGuide 必须是条目或 null');
  if (value.projection.adoptedGuide !== null) {
    reportEntry(value.projection.adoptedGuide, 'projection.adoptedGuide');
  }
  return value;
}

export function readProjection(value) {
  return readSigned(value, parseProjectionBody);
}
