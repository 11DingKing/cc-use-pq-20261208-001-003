// 屏端通行联动的纯投影核心（实现位于 src/traffic.js，此处按 panel 领域路径再导出）。
export {
  ROLE_ROAD,
  ROLE_TOURISM,
  ROLE_GENERAL,
  normalizeRole,
  inferRole,
  routeKey,
  noticeRouteRefs,
  closureDeclarationRefs,
  closedRouteRefs,
  isClosureNotice,
  isGuideHead,
  projectScreen
} from '../traffic.js';
export { loadPanelProjection, currentDisplay } from './display.js';
export { buildProjectionReport } from './projection.js';
