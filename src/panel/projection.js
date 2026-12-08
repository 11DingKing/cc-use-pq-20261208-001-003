import { installedConfig } from '../storage.js';
import { signBody, signer } from '../wire/signing.js';
import { utc } from '../wire/values.js';
import { PROJECTION_VERSION } from '../wire/projection.js';
import { loadPanelProjection } from './display.js';

// 生成由站点私钥签名的当前投影报告。报告把“哪条导览被通行状态拦下、
// 实际采用哪条引导”固化为可带回中心核验的设备凭证；签名用途与
// notice/receipt 隔离，控制端按名册中的站点公钥独立验签。
export function buildProjectionReport(db, privateKey, now) {
  utc(now, 'now');
  const config = installedConfig(db);
  const key = signer(privateKey, config.station.publicKey);
  const { projection } = loadPanelProjection(db, now);
  const body = {
    version: PROJECTION_VERSION,
    station: config.station.id,
    segment: config.station.segment,
    observedAt: now,
    projection: {
      closures: projection.closures,
      guides: projection.guides,
      withheld: projection.withheld,
      screen: projection.screen,
      adoptedGuide: projection.adoptedGuide
    }
  };
  const report = signBody('projection', body, key);
  return { report, body, projection };
}
