/**
 * 服务端版本号 — 单点定义，对齐原版 Python src/version.py（含 #156 语义）。
 *
 * #156：版本上报以**构建期烘焙**为准，运行期 env 不得参与上报 ——
 * 上游读镜像内 /app/VERSION 文件（env 改不到镜像层），Workers 等价物是
 * 编译进 bundle 的常量 APP_VERSION。厂商/编排把 APP_VERSION env 钉在旧版本
 * 时不再污染上报（上游 issue #152：新容器报旧版本导致 App 被拦截）。
 *
 * MIN_APP_VERSION / RECOMMENDED_APP_VERSION 是**代码写死的产品决策常量**，
 * 不读任何 env：它们决定"多旧的 App 会被拒绝同步"，必须与服务端代码语义
 * 绑定，任何 env 钉值都必须被忽略（与上游 #156 完全一致）。
 *
 * 发版时改此处 APP_VERSION（原版由 CI --build-arg VERSION 注入 tag 版本）。
 */
const FALLBACK_VERSION = '1.0.0';

export const APP_VERSION = '1.12.0';

export const APP_NAME = 'BeeCount Cloud';

/** App 兼容版本门槛（产品决策，写死；调整门槛时改这里）。 */
export const MIN_APP_VERSION = '4.0.0';
export const RECOMMENDED_APP_VERSION = '4.2.0';

/** App 端上报自身版本的请求头（对齐上游 APP_VERSION_HEADER）。 */
export const APP_VERSION_HEADER = 'X-BeeCount-App-Version';

export type VersionPolicy = {
  version: string;
  minAppVersion: string;
  recommendedAppVersion: string;
};

type VersionEnv = {
  /** 保留参数以兼容调用方；#156 起 env 不参与上报（对齐上游"env 不参与"）。 */
  APP_VERSION?: string;
  MIN_APP_VERSION?: string;
  RECOMMENDED_APP_VERSION?: string;
};

/**
 * 版本策略（对齐上游 resolve_app_version + 写死门槛）：
 * - version：构建期常量（env 忽略）；
 * - min/recommended：写死常量（env 忽略）。
 */
export function resolveVersionPolicy(_env?: VersionEnv): VersionPolicy {
  return {
    version: APP_VERSION || FALLBACK_VERSION,
    minAppVersion: MIN_APP_VERSION,
    recommendedAppVersion: RECOMMENDED_APP_VERSION,
  };
}

/** 解析 '4.1.0' / 'v4.1.0+123' / '4.1.0 (123)' / '4.1.0-beta.2' 的前导 X.Y.Z。 */
export function parseSemver(raw: string | null | undefined): [number, number, number] | null {
  if (!raw || typeof raw !== 'string') return null;
  const match = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:$|[+\-\s(])/i.exec(raw);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * 仅当两侧都能解析、current 是正式版本（major > 0，跳过 0.0.1 本地开发包）、
 * 且 current < required 时返回 true（对齐上游 is_version_below）。
 */
export function isVersionBelow(
  current: string | null | undefined,
  required: string | null | undefined,
): boolean {
  const cur = parseSemver(current);
  const req = parseSemver(required);
  if (cur === null || req === null || cur[0] === 0) return false;
  if (cur[0] !== req[0]) return cur[0] < req[0];
  if (cur[1] !== req[1]) return cur[1] < req[1];
  return cur[2] < req[2];
}

/** 读取 X-BeeCount-App-Version 头，trim 并截断到 Device.app_version 长度（64）。 */
export function extractClientAppVersion(
  getHeader: (name: string) => string | undefined | null,
): string | null {
  const value = getHeader(APP_VERSION_HEADER) ?? getHeader(APP_VERSION_HEADER.toLowerCase());
  if (!value) return null;
  const cleaned = value.trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 64);
}
