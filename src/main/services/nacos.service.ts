import type { ConnectionConfig, NacosConfigDetail, NacosConfigItem, NacosConfigPage, NacosConfigSpec, NacosHistoryDetail, NacosHistoryItem, NacosHistoryPage, NacosInstanceInfo, NacosInstanceSpec, NacosNamespace, NacosPermissionItem, NacosPermissionPage, NacosRoleItem, NacosRolePage, NacosServiceDetail, NacosServiceItem, NacosServicePage, NacosUserItem, NacosUserPage } from '@shared/types';
import { getConnection } from './connection-store';

/**
 * Nacos 客户端（多连接方案 · fetch）。
 *
 * 连接方案（ConnectionConfig.apiVersion）：
 * - 'nacos2'：Nacos 1.x / 2.x，Open API v1（/v1/console/* + /v1/cs/*），默认；
 * - 'nacos3'：Nacos 3.x，新版控制台 API（/v3/console/*），统一响应体 { code, message, data }；
 * - 'rnacos'：r-nacos，兼容 v1 接口（与 nacos2 同路径，测试连通性策略更宽松）。
 *
 * 认证：配置了用户名/口令时登录取 accessToken（v1 → /v1/auth/users/login，
 * v3 → /v3/auth/user/login），按连接缓存（优先用服务端 tokenTtl），过期或 403 时自动重登一次；
 * 未配置则匿名访问。v1 鉴权携带方式（query / accessToken 头 / Bearer / Cookie）自动探测
 * 并按连接记忆；v3 固定 query + accessToken 头。
 *
 * 权限：命名空间列表按服务端返回为准；登录后对每个命名空间做一次配置列表探活
 * （pageSize=1），非 2xx 一律视为无读权限、不展示（对齐官方控制台「只显示有权限的
 * 命名空间」）。v1 方案下若 /v1/cs/* 被企业网关整体拦截，自动降级尝试 v2 REST API
 * （/v2/cs/config/*）并按连接记忆可用版本（404 = 不存在，不会误记）。
 *
 * @since 0.2.2
 */

type ApiVer = 'v1' | 'v3';

/** cs 配置 API 版本记忆（按连接）：v1 被网关拦截时降级 v2 */
const csFlavor = new Map<string, 'v1' | 'v2'>();

/** 登录令牌缓存（按连接 ID） */
const tokens = new Map<string, { token: string; expireAt: number }>();

/** 令牌兜底有效期（ms）：服务端未返回 tokenTtl 时取保守值 */
const TOKEN_TTL = 4 * 60 * 60 * 1000;

/** Nacos 服务地址（http://host:port/contextPath） */
function baseUrl(cfg: ConnectionConfig): string {
  const ctx = cfg.contextPath?.trim() || '/nacos';
  return `http://${cfg.host}:${cfg.port}${ctx.startsWith('/') ? ctx : `/${ctx}`}`;
}

/** 连接方案 → API 版本 */
function apiVerOf(cfg: ConnectionConfig): ApiVer {
  return cfg.apiVersion === 'nacos3' ? 'v3' : 'v1';
}

/** 按连接取解密后的配置（渲染端只传 connectionId） */
function cfgOf(connectionId: string): ConnectionConfig {
  const cfg = getConnection(connectionId);
  if (!cfg) throw new Error(`连接不存在: ${connectionId}`);
  return cfg;
}

/** 表单编码 POST body */
function form(data: Record<string, string>): string {
  return new URLSearchParams(data).toString();
}

/** 模糊搜索通配符包裹：对齐官方控制台，把裸词 pdpi 包成 *pdpi*（Nacos 服务端 * → %）。
 *  入参已含 * 则原样返回避免重复包裹；空串返回空（= 不限）。 */
function likeWrap(v: string | undefined): string {
  const s = (v ?? '').trim();
  if (!s) return '';
  return s.includes('*') ? s : `*${s}*`;
}

/** 解码 JWT payload（仅诊断用；不含签名，无敏感信息） */
function jwtClaims(token: string): Record<string, unknown> | null {
  try {
    const seg = token.split('.');
    if (seg.length < 2) return null;
    const b64 = seg[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 登录并缓存令牌（兼容 v1 { accessToken } 与 v3 { code, data: { accessToken } } 两种响应） */
async function login(connectionId: string, cfg: ConnectionConfig): Promise<string> {
  const ver = apiVerOf(cfg);
  const path = ver === 'v3' ? '/v3/auth/user/login' : '/v1/auth/users/login';
  const res = await fetch(`${baseUrl(cfg)}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({ username: cfg.username ?? '', password: cfg.password ?? '' }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Nacos 登录失败（HTTP ${res.status}）`);
  const body = (await res.json()) as {
    accessToken?: string;
    tokenTtl?: number;
    code?: number;
    message?: string;
    data?: { accessToken?: string } | null;
  };
  const token = body.accessToken ?? body.data?.accessToken;
  if (!token) throw new Error(`Nacos 登录失败：${body.message ?? '用户名或口令错误'}`);
  // 服务端返回 tokenTtl（秒）时提前 5 分钟过期，避免边界失效
  const ttlMs = typeof body.tokenTtl === 'number' && body.tokenTtl > 0 ? body.tokenTtl * 1000 : TOKEN_TTL;
  tokens.set(connectionId, { token, expireAt: Date.now() + Math.max(ttlMs - 5 * 60 * 1000, 60 * 1000) });
  console.log(`[DataRoost][nacos] login ok user=${cfg.username} tokenLen=${token.length} ttl=${body.tokenTtl ?? '?'}s ver=${ver}`);
  const claims = jwtClaims(token);
  console.log(`[DataRoost][nacos] token claims: ${claims ? JSON.stringify(claims) : '（非 JWT 或解码失败）'}`);
  return token;
}

/** 取可用令牌（缓存优先；无凭据返回空串 = 匿名） */
async function tokenOf(connectionId: string, cfg: ConnectionConfig): Promise<string> {
  if (!cfg.username) return '';
  const hit = tokens.get(connectionId);
  if (hit && hit.expireAt > Date.now()) return hit.token;
  return login(connectionId, cfg);
}

/** 让令牌失效（403 时重登） */
function invalidateToken(connectionId: string): void {
  tokens.delete(connectionId);
}

/** 403 时的可读报错（区分未配置凭据 / 无命名空间权限两种场景） */
function forbiddenMsg(cfg: ConnectionConfig, what: string, detail: string): Error {
  if (!cfg.username) {
    return new Error(`${what}被拒绝（HTTP 403）：服务端已开启鉴权，请编辑连接填写用户名/密码后重试。${detail}`);
  }
  return new Error(`${what}被拒绝（HTTP 403）：当前账号可能没有该命名空间的读权限（对齐官方控制台：无权限的空间不展示）。${detail}`);
}

/** 带 token 查询串的 URL */
function withToken(url: string, token: string): string {
  return token ? `${url}${url.includes('?') ? '&' : '?'}accessToken=${encodeURIComponent(token)}` : url;
}

/** 脱敏 URL（隐藏 accessToken 明文，仅供诊断日志） */
function redactToken(url: string): string {
  return url.replace(/(accessToken=)[^&]+/gi, '$1***');
}

/**
 * Nacos 官方控制台外链（系统默认浏览器打开用）。
 * 尽力携带登录 token（?accessToken=&username=）：官方 2.2.x 控制台只认 localStorage，
 * URL 参数仅对支持该特性的版本/定制网关生效；拿不到 token（未配置凭据/登录失败）时
 * 返回控制台首页，由用户手动登录（浏览器会记住登录态）。
 */
export async function nacosConsoleUrl(connectionId: string): Promise<string> {
  const cfg = cfgOf(connectionId);
  const base = `${baseUrl(cfg)}/nacos/index.html`;
  try {
    const token = await tokenOf(connectionId, cfg);
    if (token) {
      const claims = jwtClaims(token);
      const user = typeof claims?.sub === 'string' ? claims.sub : cfg.username;
      return `${base}?accessToken=${encodeURIComponent(token)}&username=${encodeURIComponent(String(user ?? ''))}`;
    }
  } catch {
    /* 登录失败不阻塞打开控制台，退化为首页 */
  }
  return base;
}

/**
 * v1 鉴权携带方式（按连接自动探测并记忆）：
 * 官方 v1 控制台只用 query 参数，但企业定制网关可能只认 accessToken 头 /
 * Authorization Bearer / Cookie 中的一种——403 时按顺序换方式重试，
 * 哪种能通就按连接记忆，后续请求直接用该方式。
 */
type AuthVariant = 'query' | 'header' | 'bearer' | 'cookie';
const AUTH_VARIANTS: AuthVariant[] = ['query', 'header', 'bearer', 'cookie'];
const v1Auth = new Map<string, AuthVariant>();
/** 鉴权方式已全部穷尽（按连接）：后续请求只发最后一次尝试的那种，避免 403 × 变体数的风暴 */
const v1AuthDead = new Set<string>();

function authVariantsOf(connectionId: string): AuthVariant[] {
  const hit = v1Auth.get(connectionId);
  if (v1AuthDead.has(connectionId)) return [hit ?? 'query'];
  return hit ? [hit, ...AUTH_VARIANTS.filter((v) => v !== hit)] : [...AUTH_VARIANTS];
}

/**
 * 统一请求（GET / POST / DELETE 表单）：
 * - 403 时先重登重试一次，仍 403 则换下一个鉴权携带方式（v1）再试；
 * - 任一方式拿到非 403 响应即定型（按连接记忆），全失败返回最后一次 403；
 * - v3 固定 query + accessToken 头（官方推荐方式）。
 */
async function rawRequest(
  connectionId: string,
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' = 'GET',
  data?: Record<string, string>,
): Promise<{ status: number; text: string }> {
  const cfg = cfgOf(connectionId);
  const ver = apiVerOf(cfg);
  const send = async (tk: string, variant: AuthVariant): Promise<Response> => {
    const headers: Record<string, string> = {};
    let url = `${baseUrl(cfg)}${path}`;
    if (tk) {
      if (ver === 'v3') {
        url = withToken(url, tk);
        headers.accessToken = tk;
      } else {
        switch (variant) {
          case 'query':
            url = withToken(url, tk);
            break;
          case 'header':
            headers.accessToken = tk;
            break;
          case 'bearer':
            headers.Authorization = `Bearer ${tk}`;
            break;
          case 'cookie':
            headers.Cookie = `accessToken=${tk}`;
            break;
        }
      }
    }
    if (method !== 'GET') headers['Content-Type'] = 'application/x-www-form-urlencoded';
    console.log(`[DataRoost][nacos] → ${method} ${redactToken(url)}`);
    return fetch(url, {
      method,
      headers,
      body: method === 'GET' ? undefined : form(data ?? {}),
      signal: AbortSignal.timeout(15000),
    });
  };
  const variants: AuthVariant[] = ver === 'v3' ? ['query'] : authVariantsOf(connectionId);
  let last = { status: 0, text: '' };
  for (const variant of variants) {
    const token = await tokenOf(connectionId, cfg);
    let res = await send(token, variant);
    if (res.status === 403) {
      const body = await res.text();
      // authorization failed = token 有效、身份解析成功，但账号无该资源权限（NacosRoleServiceImpl.hasPermission=false）。
      // 这是真实结果，直接返回——绝不能换携带方式重试（换方式反而会产生误导性的 "user not found!"）。
      if (body.includes('authorization failed')) {
        if (ver === 'v1') {
          v1Auth.set(connectionId, variant);
          v1AuthDead.add(connectionId);
        }
        console.log(`[DataRoost][nacos] ${method} ${path} → 403 authorization failed（token 有效，账号无该资源权限）`);
        return { status: 403, text: body };
      }
      // user not found! / token invalid! = 身份未被解析（token 缺失或无效）：重登后重试，仍失败换下一种方式
      invalidateToken(connectionId);
      const fresh = await tokenOf(connectionId, cfg);
      res = await send(fresh, variant);
      if (res.status === 403) {
        last = { status: 403, text: await res.text() };
        console.log(`[DataRoost][nacos] ${method} ${path} → 403（auth=${variant}），换下一种携带方式…`);
        continue;
      }
    }
    if (ver === 'v1') v1Auth.set(connectionId, variant);
    return { status: res.status, text: await res.text() };
  }
  // 全部携带方式都被 403：
  // 标准 Spring 403（响应体不含 authorization failed，如网关拦截 /v1/cs/*）换携带方式本来就没用，
  // 但也不能把「最后一个失败方式」定型为永久方式——那会让后续请求（包括换 API 版本的请求）
  // 都卡在错误方式上。保留 query 默认并清除穷尽标记，让后续 cs 版本探测仍有机会成功。
  if (ver === 'v1') {
    if (last.text.includes('authorization failed')) {
      // 身份有效但无权限：定型最后方式 + 穷尽，避免无意义重试风暴
      v1Auth.set(connectionId, variants[variants.length - 1] ?? 'query');
      v1AuthDead.add(connectionId);
    } else {
      // 身份/网关问题：不定型，下次请求重新遍历所有方式
      v1Auth.delete(connectionId);
      v1AuthDead.delete(connectionId);
    }
  }
  return last;
}

/** 统一 GET 文本 */
async function getText(connectionId: string, path: string): Promise<{ status: number; text: string }> {
  return rawRequest(connectionId, path, 'GET');
}

/** 统一 POST/PUT/DELETE 表单请求（非 2xx 抛错） */
async function sendForm(connectionId: string, path: string, method: 'POST' | 'PUT' | 'DELETE', data: Record<string, string>): Promise<string> {
  const cfg = cfgOf(connectionId);
  const { status, text } = await rawRequest(connectionId, path, method, data);
  if (status < 200 || status >= 300) {
    if (status === 403) throw forbiddenMsg(cfg, '请求', text.slice(0, 160));
    throw new Error(`Nacos 请求失败（HTTP ${status}）：${text.slice(0, 200)}`);
  }
  return text;
}

/** v3 统一响应体拆包：{ code, message, data }，code 非 0/200 视为失败 */
function unwrapV3<T>(raw: string, what: string): T {
  const body = JSON.parse(raw) as { code?: number; message?: string; data?: T; error?: string };
  if (body.code != null && body.code !== 0 && body.code !== 200) {
    throw new Error(`${what}失败：${body.message || body.error || `code=${body.code}`}`);
  }
  return body.data as T;
}

/** v1 分页响应兼容拆包：官方直接返回 { totalCount, pageItems }，个别版本包在 { data: {...} } 里 */
function parseV1Page<T>(raw: string, what: string, map: (it: Record<string, unknown>) => T): { totalCount: number; items: T[] } {
  let body: {
    totalCount?: number;
    pageItems?: Array<Record<string, unknown>>;
    data?: { totalCount?: number; pageItems?: Array<Record<string, unknown>> } | null;
  };
  try {
    body = JSON.parse(raw);
  } catch {
    throw new Error(`${what}失败：响应不是 JSON：${raw.slice(0, 120)}`);
  }
  const page = body.pageItems ? body : body.data;
  return { totalCount: page?.totalCount ?? 0, items: (page?.pageItems ?? []).map(map) };
}

/** 测试连通性：有凭据先登录；再校验 Nacos 服务可用（按方案选择探测接口） */
export async function nacosTest(cfg: ConnectionConfig): Promise<void> {
  const ver = apiVerOf(cfg);
  if (cfg.username) await login(cfg.id ?? '', cfg);
  if (ver === 'v3') {
    // v3：/v3/admin/core/state 为公开接口，返回统一响应体（data.version）
    const res = await fetch(`${baseUrl(cfg)}/v3/admin/core/state`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = unwrapV3<{ version?: string }>(await res.text(), '连接测试');
    if (!data || typeof data !== 'object') throw new Error('响应不是 Nacos server state');
    return;
  }
  const res = await fetch(`${baseUrl(cfg)}/v1/console/server/state`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) {
    // r-nacos 可能未实现 state 接口：退而用配置列表探活（200 即视为可用）
    if (cfg.apiVersion === 'rnacos') {
      const probe = await fetch(`${baseUrl(cfg)}/v1/cs/configs?pageNo=1&pageSize=1`, { signal: AbortSignal.timeout(10000) });
      if (probe.ok) return;
      throw new Error(`HTTP ${probe.status}`);
    }
    throw new Error(`HTTP ${res.status}`);
  }
  const state = (await res.json()) as { version?: string };
  if (!state || typeof state !== 'object') throw new Error('响应不是 Nacos server state');
}

/** v2 统一响应体拆包：{ code, message, data }，code 0 = 成功（Nacos 2.x v2 Result 规范） */
function unwrapV2<T>(raw: string, what: string): T {
  const body = JSON.parse(raw) as { code?: number; message?: string; data?: T };
  if (body.code != null && body.code !== 0) {
    const msg = body.message || `code=${body.code}`;
    throw new Error(msg.includes('not exist') ? `${what}失败：配置不存在` : `${what}失败：${msg}`);
  }
  return body.data as T;
}

/**
 * 指定 cs API 版本的配置列表探活（判断当前账号对某命名空间是否有读权限）。
 * - 2xx → 'ok'（有读权限）；
 * - 403 → 'forbidden'（无读权限）；
 * - 其余（404 = 该版本 API 不存在、5xx、网络异常）→ 'unknown'（不能证明有权限）。
 */
async function csProbe(connectionId: string, tenant: string, flavor: 'v1' | 'v2'): Promise<'ok' | 'forbidden' | 'unknown'> {
  try {
    // Nacos 的 public 命名空间用「不传 tenant/namespaceId」表示；传空字符串（tenant=）会被
    // 当成名为空的非法空间而 403，导致有权限的 public 被误判为 forbidden。
    const q: Record<string, string> = { search: 'blur', dataId: '', group: '', app: '', pageNo: '1', pageSize: '1' };
    if (tenant) q.tenant = tenant;
    const q2: Record<string, string> = { search: 'blur', dataId: '', groupName: '', appName: '', pageNo: '1', pageSize: '1' };
    if (tenant) q2.namespaceId = tenant;
    const path =
      flavor === 'v1'
        ? `/v1/cs/configs?${new URLSearchParams(q).toString()}`
        : `/v2/cs/config/list?${new URLSearchParams(q2).toString()}`;
    const { status, text } = await getText(connectionId, path);
    if (status !== 200) {
      console.log(`[DataRoost][nacos] probe ${flavor} tenant="${tenant}" → HTTP ${status} :: ${text.slice(0, 120)}`);
    }
    if (status >= 200 && status < 300) return 'ok';
    // authorization failed = token 有效但账号无该空间权限 → forbidden；其余 403（身份问题）→ unknown
    if (status === 403) return text.includes('authorization failed') ? 'forbidden' : 'unknown';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/** 已判定无读权限的命名空间（按连接缓存，避免每次刷新重复探活风暴） */
const forbiddenTenants = new Map<string, Set<string>>();

function rememberForbidden(connectionId: string, tenant: string): void {
  let set = forbiddenTenants.get(connectionId);
  if (!set) {
    set = new Set();
    forbiddenTenants.set(connectionId, set);
  }
  set.add(tenant);
}

/** 每次加载命名空间列表时清空该连接的 forbidden 缓存：避免误判后永久隐藏、点「重试」也没用 */
function resetForbidden(connectionId: string): void {
  forbiddenTenants.delete(connectionId);
}

/**
 * 配置列表探活（自动定型 cs API 版本 + 鉴权携带方式）：
 * v1 探活 403 时再用 v2 试一次——部分企业网关拦 /v1/cs/* 但放行 /v2/*；
 * 只有探活明确 2xx 的版本才按连接记忆（404/异常不算，防止把不存在的 API 当可用）。
 */
async function csCanRead(connectionId: string, tenant: string): Promise<'ok' | 'forbidden' | 'unknown'> {
  if (forbiddenTenants.get(connectionId)?.has(tenant)) return 'forbidden';
  const cached = csFlavor.get(connectionId);
  if (cached) {
    const r = await csProbe(connectionId, tenant, cached);
    if (r === 'forbidden') rememberForbidden(connectionId, tenant);
    return r;
  }
  const r1 = await csProbe(connectionId, tenant, 'v1');
  if (r1 === 'ok') {
    csFlavor.set(connectionId, 'v1');
    return 'ok';
  }
  // r1 无论 forbidden 还是 unknown 都要试 v2：企业网关常拦 /v1/cs/* 放行 /v2/*；
  // 标准 Spring 403（不含 authorization failed）也是 unknown —— 之前这里直接 return 导致
  // 整个连接卡在 v1，所有空间探活 unknown、配置列表全 403。
  const r2 = await csProbe(connectionId, tenant, 'v2');
  if (r2 === 'ok') {
    csFlavor.set(connectionId, 'v2');
    return 'ok';
  }
  // v2 不可用（404=该版本 API 不存在 / 5xx）时不能覆盖 v1 的明确判定。
  // 否则企业 Nacos 未开放 /v2/cs/* 时，v1 的 403 forbidden 会被 v2 的 404 unknown
  // 冲掉，导致所有无权限空间被当成 unknown 保留下来（日志表现：57 forbidden 变 57 unknown）。
  const final = r2 === 'forbidden' ? 'forbidden' : (r1 === 'unknown' ? r2 : r1);
  if (final === 'forbidden') rememberForbidden(connectionId, tenant);
  return final;
}

/**
 * 当前连接应使用的 cs API 版本（未定型时先探活一次定型）
 */
async function csFlavorOf(connectionId: string, tenant: string): Promise<'v1' | 'v2'> {
  if (csFlavor.has(connectionId)) return csFlavor.get(connectionId)!;
  await csCanRead(connectionId, tenant);
  return csFlavor.get(connectionId) ?? 'v1';
}

/** 服务端版本诊断日志（每连接一次，便于排查企业定制版差异） */
const versionLogged = new Set<string>();

async function logServerVersion(connectionId: string): Promise<void> {
  if (versionLogged.has(connectionId)) return;
  versionLogged.add(connectionId);
  try {
    const { status, text } = await getText(connectionId, '/v1/console/server/state');
    console.log(`[DataRoost][nacos] server state (${status}): ${text.slice(0, 300)}`);
  } catch {
    // 诊断信息，失败忽略
  }
}

/** 列出命名空间（只保留有读权限的空间；对齐官方控制台行为） */
export async function nacosNamespaces(connectionId: string): Promise<NacosNamespace[]> {
  resetForbidden(connectionId); // 重试时重新探活，不用旧的误判结果
  const cfg = cfgOf(connectionId);
  const ver = apiVerOf(cfg);
  let list: NacosNamespace[];
  if (ver === 'v3') {
    // v3 控制台：命名空间列表任意有效身份可访问，服务端按可见性/权限过滤
    const { status, text } = await getText(connectionId, '/v3/console/core/namespace/list');
    if (status === 403) throw forbiddenMsg(cfg, '获取命名空间', text.slice(0, 160));
    if (status !== 200) throw new Error(`获取命名空间失败（HTTP ${status}）：${text.slice(0, 200)}`);
    const arr = unwrapV3<Array<Record<string, unknown>>>(text, '获取命名空间');
    list = (arr ?? []).map((n) => ({
      namespaceId: String(n.namespace ?? n.namespaceId ?? ''),
      namespaceShowName: String(n.namespaceShowName ?? ''),
      configCount: typeof n.configCount === 'number' ? n.configCount : 0,
      type: typeof n.type === 'number' ? n.type : undefined,
    }));
  } else {
    await logServerVersion(connectionId);
    const { status, text } = await getText(connectionId, '/v1/console/namespaces');
    if (status === 403) throw forbiddenMsg(cfg, '获取命名空间', text.slice(0, 160));
    if (status !== 200) throw new Error(`获取命名空间失败（HTTP ${status}）：${text.slice(0, 200)}`);
    const body = JSON.parse(text) as { code?: number; message?: string; data?: Array<Record<string, unknown>> };
    if (body.code != null && body.code !== 200) throw new Error(body.message || `code=${body.code}`);
    // v1 console 接口的字段名是 `namespace`（v3 才叫 namespaceId），必须映射，否则探活全打到 public
    list = (body.data ?? []).map((n) => ({
      namespaceId: String(n.namespace ?? n.namespaceId ?? ''),
      namespaceShowName: String(n.namespaceShowName ?? ''),
      configCount: typeof n.configCount === 'number' ? n.configCount : 0,
      type: typeof n.type === 'number' ? n.type : undefined,
    }));
    console.log(`[DataRoost][nacos] 命名空间列表：${list.length} 个（样例：${list.slice(0, 4).map((n) => `${n.namespaceId || 'public'}(${n.namespaceShowName})`).join(', ')}）`);
    if (cfg.username && list.length > 0) {
      // v1 console 接口对所有登录用户返回全量命名空间：逐个探活，只保留有读权限的空间
      // （对齐官方控制台「连上之后只显示有权限的命名空间」；鉴权方式与 cs 版本在首个空间定型，
      //  之后每个空间只发一次探活请求，避免请求数 × 变体数的风暴）。
      await csCanRead(connectionId, list[0].namespaceId ?? '');
      const probes = await Promise.all(list.map((ns) => csCanRead(connectionId, ns.namespaceId ?? '')));
      const okCount = probes.filter((r) => r === 'ok').length;
      const unknownCount = probes.filter((r) => r === 'unknown').length;
      const forbiddenCount = probes.filter((r) => r === 'forbidden').length;
      console.log(`[DataRoost][nacos] 权限探活完成：${okCount} ok / ${forbiddenCount} forbidden / ${unknownCount} unknown（共 ${probes.length}）鉴权方式=${v1Auth.get(connectionId) ?? '?'}，cs版本=${csFlavor.get(connectionId) ?? '?'}`);
      // 输出各判定空间名（调试用：定位「明明有权限却没显示」时看它落在哪个桶）
      if (unknownCount > 0) {
        console.log(`[DataRoost][nacos] 探活 unknown 的空间（已保留）：${list.filter((_, i) => probes[i] === 'unknown').map((n) => `${n.namespaceId}(${n.namespaceShowName})`).slice(0, 20).join(', ')}`);
      }
      // 只有「全部明确 forbidden」才能断定账号无权限。unknown 只是探活失败（404/5xx/网关拦截/超时），
      // 不代表无权限——曾导致 lcdp-prod 等有权限空间被误杀，用户看到「没有任何可读命名空间」。
      if (okCount === 0 && forbiddenCount === probes.length) {
        throw new Error(
          `登录成功，但账号 ${cfg.username} 在该 Nacos 服务器上没有可读的命名空间（所有空间的配置读取均被服务端以 403 authorization failed 拒绝，即账号没有任何角色权限）。` +
          `请让 Nacos 管理员在控制台「权限控制」中为该账号的角色添加对应命名空间的读权限；` +
          `如果参考工具能看到配置，请核对其登录的账号/服务器是否与本连接完全一致。`,
        );
      }
      // 只保留有读权限（ok）或探活无法判定（unknown）的空间；明确 403（forbidden）一律隐藏。
      // 对齐官方控制台「只显示有权限的命名空间」——用户要求点开即可用，不要列出点了就报 403 的空间。
      // 注意：不能因服务端报告 configCount>0 就放行——v1 console/namespaces 返回的是全量空间的
      // 配置数（与当前账号权限无关），曾导致 57 个无权限空间全部漏出。
      // unknown（404/5xx/网关拦截/超时）仍保留：它只是探活失败，不代表无权限，避免误杀有权限空间。
      list = list.filter((_, i) => probes[i] !== 'forbidden');
    }
  }
  return list;
}

/** v2 REST API 配置列表（Nacos 2.x 自带；企业网关拦截 /v1/cs/* 时的降级通道） */
async function v2ListConfigs(
  connectionId: string,
  tenant: string,
  opts: { dataId?: string; group?: string; appName?: string; pageNo?: number; pageSize?: number },
  pageNo: number,
  pageSize: number,
): Promise<NacosConfigPage> {
  const cfg = cfgOf(connectionId);
  const q = new URLSearchParams({
    search: 'blur',
    dataId: likeWrap(opts.dataId),
    groupName: likeWrap(opts.group),
    appName: likeWrap(opts.appName),
    pageNo: String(pageNo),
    pageSize: String(pageSize),
    namespaceId: tenant,
  });
  const { status, text } = await getText(connectionId, `/v2/cs/config/list?${q.toString()}`);
  if (status === 403) throw forbiddenMsg(cfg, '获取配置列表', text.slice(0, 160));
  if (status !== 200) throw new Error(`获取配置列表失败（HTTP ${status}）：${text.slice(0, 200)}`);
  const page = unwrapV2<{ totalCount?: number; pagesAvailable?: number; pageItems?: Array<Record<string, unknown>> }>(text, '获取配置列表');
  const items: NacosConfigItem[] = (page.pageItems ?? []).map((it) => ({
    dataId: String(it.dataId ?? ''),
    group: String(it.groupName ?? it.group ?? ''),
    type: it.type ? String(it.type) : undefined,
    appName: it.appName ? String(it.appName) : undefined,
    md5: it.md5 ? String(it.md5) : undefined,
    tenant,
  }));
  return { totalCount: page.totalCount ?? 0, pageNo, pageSize, items };
}

/**
 * 模糊搜索配置列表（dataId/group/appName 可为空 = 全部）。
 * @param tenant 命名空间 ID（public 传空串；v3 传 'public'）
 */
export async function nacosListConfigs(
  connectionId: string,
  tenant: string,
  opts: { dataId?: string; group?: string; appName?: string; pageNo?: number; pageSize?: number } = {},
): Promise<NacosConfigPage> {
  const cfg = cfgOf(connectionId);
  const ver = apiVerOf(cfg);
  const pageNo = opts.pageNo ?? 1;
  const pageSize = opts.pageSize ?? 100;

  if (ver === 'v3') {
    const ns = tenant === '' ? 'public' : tenant;
    const q = new URLSearchParams({
      search: 'blur',
      dataId: likeWrap(opts.dataId),
      groupName: likeWrap(opts.group),
      appName: likeWrap(opts.appName),
      pageNo: String(pageNo),
      pageSize: String(pageSize),
      namespaceId: ns,
    });
    const { status, text } = await getText(connectionId, `/v3/console/cs/config/list?${q.toString()}`);
    if (status === 403) throw forbiddenMsg(cfg, '获取配置列表', text.slice(0, 160));
    if (status !== 200) throw new Error(`获取配置列表失败（HTTP ${status}）：${text.slice(0, 200)}`);
    const page = unwrapV3<{ totalCount?: number; pagesAvailable?: number; pageItems?: Array<Record<string, unknown>> }>(text, '获取配置列表');
    const items: NacosConfigItem[] = (page.pageItems ?? []).map((it) => ({
      dataId: String(it.dataId ?? ''),
      group: String(it.groupName ?? it.group ?? ''),
      type: it.type ? String(it.type) : undefined,
      appName: it.appName ? String(it.appName) : undefined,
      md5: it.md5 ? String(it.md5) : undefined,
      tenant: ns,
    }));
    return { totalCount: page.totalCount ?? 0, pageNo, pageSize, items };
  }

  // v1 方案：按连接记忆的 cs 版本走（v1 被网关拦截时自动降级 v2）
  if (await csFlavorOf(connectionId, tenant) === 'v2') {
    return v2ListConfigs(connectionId, tenant, opts, pageNo, pageSize);
  }

  const q = new URLSearchParams({
    search: 'blur',
    dataId: likeWrap(opts.dataId),
    group: likeWrap(opts.group),
    appName: likeWrap(opts.appName),
    pageNo: String(pageNo),
    pageSize: String(pageSize),
    tenant,
  });
  const { status, text } = await getText(connectionId, `/v1/cs/configs?${q.toString()}`);
  if (status === 403) throw forbiddenMsg(cfg, '获取配置列表', text.slice(0, 160));
  if (status !== 200) throw new Error(`获取配置列表失败（HTTP ${status}）：${text.slice(0, 200)}`);
  const body = JSON.parse(text) as { totalCount?: number; pagesAvailable?: number; pageItems?: NacosConfigItem[] };
  return { totalCount: body.totalCount ?? 0, pageNo, pageSize, items: body.pageItems ?? [] };
}

/** 读取配置内容（原始 body；404 = 配置不存在） */
export async function nacosGetConfig(connectionId: string, tenant: string, dataId: string, group: string): Promise<NacosConfigDetail> {
  const cfg = cfgOf(connectionId);
  const ver = apiVerOf(cfg);

  if (ver === 'v3') {
    const ns = tenant === '' ? 'public' : tenant;
    const q = new URLSearchParams({ dataId, groupName: group, namespaceId: ns });
    const { status, text } = await getText(connectionId, `/v3/console/cs/config?${q.toString()}`);
    if (status === 404) throw new Error(`配置不存在：${group}::${dataId}`);
    if (status === 403) throw forbiddenMsg(cfg, '读取配置', text.slice(0, 160));
    if (status !== 200) throw new Error(`读取配置失败（HTTP ${status}）：${text.slice(0, 200)}`);
    const d = unwrapV3<Record<string, unknown>>(text, '读取配置');
    return { dataId, group, tenant: ns, type: d.type ? String(d.type) : '', content: String(d.content ?? '') };
  }

  // v2 降级：{ code:0, data: ConfigVo } 响应
  if (await csFlavorOf(connectionId, tenant) === 'v2') {
    const q = new URLSearchParams({ dataId, groupName: group, namespaceId: tenant });
    const { status, text } = await getText(connectionId, `/v2/cs/config?${q.toString()}`);
    if (status === 404) throw new Error(`配置不存在：${group}::${dataId}`);
    if (status === 403) throw forbiddenMsg(cfg, '读取配置', text.slice(0, 160));
    if (status !== 200) throw new Error(`读取配置失败（HTTP ${status}）：${text.slice(0, 200)}`);
    const d = unwrapV2<Record<string, unknown>>(text, '读取配置');
    return { dataId, group, tenant, type: d.type ? String(d.type) : '', content: String(d.content ?? '') };
  }

  const q = new URLSearchParams({ dataId, group, tenant });
  const { status, text } = await getText(connectionId, `/v1/cs/configs?${q.toString()}`);
  if (status === 404) throw new Error(`配置不存在：${group}::${dataId}`);
  if (status === 403) throw forbiddenMsg(cfg, '读取配置', text.slice(0, 160));
  if (status !== 200) throw new Error(`读取配置失败（HTTP ${status}）：${text.slice(0, 200)}`);
  // 列表行带上 type/appName 的信息在详情里拿不到，这里从列表接口元数据补齐由调用方传入即可；
  // type 推断交给前端按 dataId 后缀/内容判断
  return { dataId, group, tenant, type: '', content: text };
}

/** 发布配置（存在则更新；返回 'true'/code=0 视为成功） */
export async function nacosPublishConfig(connectionId: string, spec: NacosConfigSpec): Promise<void> {
  const cfg = cfgOf(connectionId);
  const ver = apiVerOf(cfg);

  if (ver === 'v3') {
    const ns = (spec.tenant ?? '') === '' ? 'public' : spec.tenant ?? '';
    const data: Record<string, string> = {
      dataId: spec.dataId,
      groupName: spec.group,
      namespaceId: ns,
      content: spec.content,
      type: spec.type || 'text',
    };
    const text = await sendForm(connectionId, '/v3/console/cs/config', 'POST', data);
    unwrapV3<unknown>(text, '发布配置');
    return;
  }

  const tenant = spec.tenant ?? '';
  if (await csFlavorOf(connectionId, tenant) === 'v2') {
    const data: Record<string, string> = {
      dataId: spec.dataId,
      groupName: spec.group,
      namespaceId: tenant,
      content: spec.content,
      type: spec.type || 'text',
    };
    const text = await sendForm(connectionId, '/v2/cs/config', 'POST', data);
    unwrapV2<unknown>(text, '发布配置');
    return;
  }

  const data: Record<string, string> = {
    dataId: spec.dataId,
    group: spec.group,
    tenant,
    content: spec.content,
    type: spec.type || 'text',
  };
  const text = await sendForm(connectionId, '/v1/cs/configs', 'POST', data);
  if (text.trim() !== 'true') throw new Error(`发布失败：${text.slice(0, 200)}`);
}

/** 删除配置 */
export async function nacosDeleteConfig(connectionId: string, tenant: string, dataId: string, group: string): Promise<void> {
  const cfg = cfgOf(connectionId);
  const ver = apiVerOf(cfg);

  if (ver === 'v3') {
    const ns = tenant === '' ? 'public' : tenant;
    const q = new URLSearchParams({ dataId, groupName: group, namespaceId: ns });
    const text = await sendForm(connectionId, `/v3/console/cs/config?${q.toString()}`, 'DELETE', {});
    unwrapV3<unknown>(text, '删除配置');
    return;
  }

  if (await csFlavorOf(connectionId, tenant) === 'v2') {
    const q2 = new URLSearchParams({ dataId, groupName: group, namespaceId: tenant });
    const text = await sendForm(connectionId, `/v2/cs/config?${q2.toString()}`, 'DELETE', {});
    unwrapV2<unknown>(text, '删除配置');
    return;
  }

  const q = new URLSearchParams({ dataId, group, tenant });
  const text = await sendForm(connectionId, `/v1/cs/configs?${q.toString()}`, 'DELETE', {});
  if (text.trim() !== 'true') throw new Error(`删除失败：${text.slice(0, 200)}`);
}

/* ————————————————— 配置历史（历史版本列表 / 单版本详情） ————————————————— */

/**
 * 配置历史列表（按 dataId+group 精确查询，分页）。
 * - v3：/v3/console/cs/history/list（字段 groupName / id）；
 * - v2：/v2/cs/history?search=accurate（nid）；
 * - v1：/v1/cs/history?search=accurate（nid）。
 */
export async function nacosHistoryList(
  connectionId: string,
  tenant: string,
  dataId: string,
  group: string,
  opts: { pageNo?: number; pageSize?: number } = {},
): Promise<NacosHistoryPage> {
  const cfg = cfgOf(connectionId);
  const ver = apiVerOf(cfg);
  const pageNo = opts.pageNo ?? 1;
  const pageSize = opts.pageSize ?? 20;
  const mapRow = (it: Record<string, unknown>): NacosHistoryItem => ({
    id: String(it.id ?? it.nid ?? ''),
    dataId: String(it.dataId ?? ''),
    group: String(it.groupName ?? it.group ?? ''),
    appName: it.appName ? String(it.appName) : undefined,
    opType: String(it.opType ?? ''),
    srcUser: it.srcUser ? String(it.srcUser) : undefined,
    srcIp: it.srcIp ? String(it.srcIp) : undefined,
    createdTime: it.createdTime ? String(it.createdTime) : it.lastModifiedTime ? String(it.lastModifiedTime) : undefined,
    md5: it.md5 ? String(it.md5) : undefined,
  });

  if (ver === 'v3') {
    const ns = tenant === '' ? 'public' : tenant;
    const q = new URLSearchParams({ dataId, groupName: group, namespaceId: ns, pageNo: String(pageNo), pageSize: String(pageSize), search: 'accurate' });
    const { status, text } = await getText(connectionId, `/v3/console/cs/history/list?${q.toString()}`);
    if (status === 403) throw forbiddenMsg(cfg, '获取配置历史', text.slice(0, 160));
    if (status !== 200) throw new Error(`获取配置历史失败（HTTP ${status}）：${text.slice(0, 200)}`);
    const page = unwrapV3<{ totalCount?: number; pageItems?: Array<Record<string, unknown>> }>(text, '获取配置历史');
    return { totalCount: page.totalCount ?? 0, pageNo, pageSize, items: (page.pageItems ?? []).map(mapRow) };
  }

  if (await csFlavorOf(connectionId, tenant) === 'v2') {
    const q = new URLSearchParams({ search: 'accurate', dataId, groupName: group, namespaceId: tenant, pageNo: String(pageNo), pageSize: String(pageSize) });
    const { status, text } = await getText(connectionId, `/v2/cs/history?${q.toString()}`);
    if (status === 403) throw forbiddenMsg(cfg, '获取配置历史', text.slice(0, 160));
    if (status !== 200) throw new Error(`获取配置历史失败（HTTP ${status}）：${text.slice(0, 200)}`);
    const page = unwrapV2<{ totalCount?: number; pageItems?: Array<Record<string, unknown>> }>(text, '获取配置历史');
    return { totalCount: page.totalCount ?? 0, pageNo, pageSize, items: (page.pageItems ?? []).map(mapRow) };
  }

  const q = new URLSearchParams({ search: 'accurate', dataId, group, tenant, pageNo: String(pageNo), pageSize: String(pageSize) });
  const { status, text } = await getText(connectionId, `/v1/cs/history?${q.toString()}`);
  if (status === 403) throw forbiddenMsg(cfg, '获取配置历史', text.slice(0, 160));
  if (status !== 200) throw new Error(`获取配置历史失败（HTTP ${status}）：${text.slice(0, 200)}`);
  const body = JSON.parse(text) as { totalCount?: number; pageItems?: Array<Record<string, unknown>> };
  return { totalCount: body.totalCount ?? 0, pageNo, pageSize, items: (body.pageItems ?? []).map(mapRow) };
}

/**
 * 配置历史单版本详情（含当次变更的完整 content）。
 * - v3：/v3/console/cs/history?nid=；v2：/v2/cs/history?nid=；v1：/v1/cs/history?nid=。
 */
export async function nacosHistoryDetail(connectionId: string, tenant: string, dataId: string, group: string, nid: string): Promise<NacosHistoryDetail> {
  const cfg = cfgOf(connectionId);
  const ver = apiVerOf(cfg);

  const fromObj = (d: Record<string, unknown>): NacosHistoryDetail => ({
    id: nid,
    dataId: String(d.dataId ?? dataId),
    group: String(d.groupName ?? d.group ?? group),
    tenant: d.namespaceId != null ? String(d.namespaceId) : tenant,
    type: d.type ? String(d.type) : '',
    content: String(d.content ?? ''),
    appName: d.appName ? String(d.appName) : undefined,
    opType: d.opType ? String(d.opType) : undefined,
    srcUser: d.srcUser ? String(d.srcUser) : undefined,
    createdTime: d.createdTime ? String(d.createdTime) : d.lastModifiedTime ? String(d.lastModifiedTime) : undefined,
  });

  if (ver === 'v3') {
    const ns = tenant === '' ? 'public' : tenant;
    const q = new URLSearchParams({ dataId, groupName: group, namespaceId: ns, nid });
    const { status, text } = await getText(connectionId, `/v3/console/cs/history?${q.toString()}`);
    if (status === 404) throw new Error(`历史版本不存在：${nid}`);
    if (status === 403) throw forbiddenMsg(cfg, '读取历史版本', text.slice(0, 160));
    if (status !== 200) throw new Error(`读取历史版本失败（HTTP ${status}）：${text.slice(0, 200)}`);
    return fromObj(unwrapV3<Record<string, unknown>>(text, '读取历史版本'));
  }

  if (await csFlavorOf(connectionId, tenant) === 'v2') {
    const q = new URLSearchParams({ dataId, groupName: group, namespaceId: tenant, nid });
    const { status, text } = await getText(connectionId, `/v2/cs/history?${q.toString()}`);
    if (status === 404) throw new Error(`历史版本不存在：${nid}`);
    if (status === 403) throw forbiddenMsg(cfg, '读取历史版本', text.slice(0, 160));
    if (status !== 200) throw new Error(`读取历史版本失败（HTTP ${status}）：${text.slice(0, 200)}`);
    return fromObj(unwrapV2<Record<string, unknown>>(text, '读取历史版本'));
  }

  const q = new URLSearchParams({ dataId, group, tenant, nid });
  const { status, text } = await getText(connectionId, `/v1/cs/history?${q.toString()}`);
  if (status === 404) throw new Error(`历史版本不存在：${nid}`);
  if (status === 403) throw forbiddenMsg(cfg, '读取历史版本', text.slice(0, 160));
  if (status !== 200) throw new Error(`读取历史版本失败（HTTP ${status}）：${text.slice(0, 200)}`);
  return fromObj(JSON.parse(text) as Record<string, unknown>);
}

/* ————————————————— 服务发现（服务列表 / 服务详情 / 实例列表） ————————————————— */

/**
 * 服务列表（v1 控制台目录 API /v1/ns/catalog/services：自带集群数/实例数/健康数）。
 * catalog 被网关拦截或不存在（404/405）时降级 /v1/ns/service/list（仅服务名，统计置 0）。
 */
export async function nacosServiceList(
  connectionId: string,
  tenant: string,
  opts: { group?: string; serviceName?: string; pageNo?: number; pageSize?: number } = {},
): Promise<NacosServicePage> {
  const cfg = cfgOf(connectionId);
  const ver = apiVerOf(cfg);
  const pageNo = opts.pageNo ?? 1;
  const pageSize = opts.pageSize ?? 20;
  const group = opts.group || 'DEFAULT_GROUP';

  if (ver === 'v3') {
    const ns = tenant === '' ? 'public' : tenant;
    const q = new URLSearchParams({
      pageNo: String(pageNo),
      pageSize: String(pageSize),
      namespaceId: ns,
      groupName: group,
      serviceNameParam: opts.serviceName || '',
    });
    const { status, text } = await getText(connectionId, `/v3/console/ns/service/list?${q.toString()}`);
    if (status === 403) throw forbiddenMsg(cfg, '获取服务列表', text.slice(0, 160));
    if (status !== 200) throw new Error(`获取服务列表失败（HTTP ${status}）：${text.slice(0, 200)}`);
    const page = unwrapV3<{ count?: number; serviceList?: Array<Record<string, unknown>> }>(text, '获取服务列表');
    const items: NacosServiceItem[] = (page.serviceList ?? []).map((it) => ({
      name: String(it.name ?? it.serviceName ?? ''),
      group: String(it.groupName ?? group),
      clusterCount: typeof it.clusterCount === 'number' ? it.clusterCount : 0,
      ipCount: typeof it.ipCount === 'number' ? it.ipCount : 0,
      healthyCount: typeof it.healthyInstanceCount === 'number' ? it.healthyInstanceCount : 0,
    }));
    return { totalCount: page.count ?? items.length, pageNo, pageSize, items };
  }

  // v1：优先 catalog 目录接口（含统计）；404/405/400 降级 service/list
  const catalogQ = new URLSearchParams({
    pageNo: String(pageNo),
    pageSize: String(pageSize),
    groupName: group,
    namespaceId: tenant,
    serviceNameParam: opts.serviceName || '',
  });
  const cat = await getText(connectionId, `/v1/ns/catalog/services?${catalogQ.toString()}`);
  if (cat.status >= 200 && cat.status < 300) {
    try {
      const body = JSON.parse(cat.text) as { count?: number; serviceList?: Array<Record<string, unknown>> };
      const items: NacosServiceItem[] = (body.serviceList ?? []).map((it) => ({
        name: String(it.name ?? ''),
        group: String(it.groupName ?? group),
        clusterCount: typeof it.clusterCount === 'number' ? it.clusterCount : 0,
        ipCount: typeof it.ipCount === 'number' ? it.ipCount : 0,
        healthyCount: typeof it.healthyInstanceCount === 'number' ? it.healthyInstanceCount : 0,
      }));
      return { totalCount: body.count ?? items.length, pageNo, pageSize, items };
    } catch {
      // 落入下方降级
    }
  } else {
    console.log(`[DataRoost][nacos] catalog/services → HTTP ${cat.status}，降级 /v1/ns/service/list`);
  }

  const q = new URLSearchParams({
    pageNo: String(pageNo),
    pageSize: String(pageSize),
    groupName: group,
    namespaceId: tenant,
  });
  if (opts.serviceName) q.set('serviceNameParam', opts.serviceName);
  const { status, text } = await getText(connectionId, `/v1/ns/service/list?${q.toString()}`);
  if (status === 403) throw forbiddenMsg(cfg, '获取服务列表', text.slice(0, 160));
  if (status !== 200) throw new Error(`获取服务列表失败（HTTP ${status}）：${text.slice(0, 200)}`);
  const body = JSON.parse(text) as { count?: number; doms?: string[] };
  const items: NacosServiceItem[] = (body.doms ?? []).map((name) => ({
    name,
    group,
    clusterCount: 0,
    ipCount: 0,
    healthyCount: 0,
  }));
  return { totalCount: body.count ?? items.length, pageNo, pageSize, items };
}

/**
 * 新建服务（注册一个空服务）。
 * - v3 控制台：POST /v3/console/ns/service；
 * - v1/v2：POST /v1/ns/service（2.x 保留 v1 OpenAPI；响应体为 'ok'）。
 * metadata 为可选键值对（JSON 序列化后随表单提交）。
 */
export async function nacosCreateService(
  connectionId: string,
  tenant: string,
  spec: { name: string; group: string; protectThreshold?: number; metadata?: Record<string, string> },
): Promise<void> {
  const name = (spec.name || '').trim();
  if (!name) throw new Error('服务名不能为空');
  const group = (spec.group || 'DEFAULT_GROUP').trim() || 'DEFAULT_GROUP';
  const cfg = cfgOf(connectionId);
  const ver = apiVerOf(cfg);
  const ns = tenant === '' && ver === 'v3' ? 'public' : tenant;
  const data: Record<string, string> = {
    serviceName: name,
    groupName: group,
    namespaceId: ns,
    protectThreshold: String(Number.isFinite(spec.protectThreshold) ? spec.protectThreshold : 0),
    metadata: JSON.stringify(spec.metadata ?? {}),
  };
  if (ver === 'v3') {
    const text = await sendForm(connectionId, '/v3/console/ns/service', 'POST', data);
    unwrapV3<unknown>(text, '新建服务');
    return;
  }
  const text = await sendForm(connectionId, '/v1/ns/service', 'POST', data);
  if (text.trim() !== 'ok') throw new Error(`新建服务失败：${text.slice(0, 200)}`);
}

/** 服务详情（保护阈值 + 集群名列表；catalog 失败降级 /v1/ns/service 的 clusterMap） */
export async function nacosServiceDetail(connectionId: string, tenant: string, serviceName: string, group: string): Promise<NacosServiceDetail> {
  const cfg = cfgOf(connectionId);
  const ver = apiVerOf(cfg);
  const ns = tenant === '' && ver === 'v3' ? 'public' : tenant;

  const q = new URLSearchParams({ serviceName, groupName: group, namespaceId: ns });
  const cat = await getText(connectionId, `/v1/ns/catalog/service?${q.toString()}`);
  if (cat.status >= 200 && cat.status < 300) {
    try {
      const body = JSON.parse(cat.text) as {
        service?: { name?: string; groupName?: string; protectThreshold?: number };
        clusters?: Array<{ name?: string }>;
      };
      if (body.service || body.clusters) {
        return {
          name: body.service?.name ?? serviceName,
          group: body.service?.groupName ?? group,
          protectThreshold: typeof body.service?.protectThreshold === 'number' ? body.service.protectThreshold : 0,
          clusters: (body.clusters ?? []).map((c) => String(c.name ?? '')).filter(Boolean),
        };
      }
    } catch {
      // 落入降级
    }
  }

  const { status, text } = await getText(connectionId, `/v1/ns/service?${q.toString()}`);
  if (status === 403) throw forbiddenMsg(cfg, '获取服务详情', text.slice(0, 160));
  if (status !== 200) throw new Error(`获取服务详情失败（HTTP ${status}）：${text.slice(0, 200)}`);
  const body = JSON.parse(text) as { name?: string; groupName?: string; protectThreshold?: number; clusterMap?: Record<string, unknown> };
  return {
    name: body.name ?? serviceName,
    group: body.groupName ?? group,
    protectThreshold: typeof body.protectThreshold === 'number' ? body.protectThreshold : 0,
    clusters: Object.keys(body.clusterMap ?? {}),
  };
}

/** 实例列表（v1 /v1/ns/instance/list 的 hosts 数组；hosts 为 null = 无实例） */
export async function nacosInstanceList(connectionId: string, tenant: string, serviceName: string, group: string): Promise<NacosInstanceInfo[]> {
  const cfg = cfgOf(connectionId);
  const q = new URLSearchParams({ serviceName, groupName: group, namespaceId: tenant });
  const { status, text } = await getText(connectionId, `/v1/ns/instance/list?${q.toString()}`);
  if (status === 403) throw forbiddenMsg(cfg, '获取实例列表', text.slice(0, 160));
  if (status !== 200) throw new Error(`获取实例列表失败（HTTP ${status}）：${text.slice(0, 200)}`);
  const body = JSON.parse(text) as { hosts?: Array<Record<string, unknown>> | null };
  return (body.hosts ?? []).map((h) => ({
    instanceId: String(h.instanceId ?? `${h.ip}:${h.port}`),
    ip: String(h.ip ?? ''),
    port: typeof h.port === 'number' ? h.port : Number(h.port ?? 0),
    weight: typeof h.weight === 'number' ? h.weight : 1,
    healthy: h.healthy === true,
    enabled: h.enabled !== false,
    ephemeral: h.ephemeral !== false,
    clusterName: String(h.clusterName ?? 'DEFAULT'),
    metadata: (h.metadata as Record<string, string>) ?? {},
  }));
}

/* ————————————————— 服务 / 实例写操作（v1 Open API） ————————————————— */

/** 删除服务：DELETE /v1/ns/service */
export async function nacosDeleteService(connectionId: string, tenant: string, serviceName: string, group: string): Promise<void> {
  const ns = tenant === '' && apiVerOf(cfgOf(connectionId)) === 'v3' ? 'public' : tenant;
  const q = new URLSearchParams({ serviceName, groupName: group, namespaceId: ns });
  const text = await sendForm(connectionId, `/v1/ns/service?${q.toString()}`, 'DELETE', {});
  if (text.trim() && !text.trim().startsWith('ok')) throw new Error(`删除服务失败：${text.slice(0, 200)}`);
}

/** 更新服务配置（保护阈值 / 元数据）：PUT /v1/ns/service */
export async function nacosUpdateService(
  connectionId: string,
  tenant: string,
  spec: { name: string; group: string; protectThreshold?: number; metadata?: Record<string, string> },
): Promise<void> {
  const name = (spec.name || '').trim();
  if (!name) throw new Error('服务名不能为空');
  const group = (spec.group || 'DEFAULT_GROUP').trim() || 'DEFAULT_GROUP';
  const ns = tenant === '' && apiVerOf(cfgOf(connectionId)) === 'v3' ? 'public' : tenant;
  const data: Record<string, string> = {
    serviceName: name,
    groupName: group,
    namespaceId: ns,
    protectThreshold: String(Number.isFinite(spec.protectThreshold) ? spec.protectThreshold : 0),
    metadata: JSON.stringify(spec.metadata ?? {}),
  };
  const text = await sendForm(connectionId, '/v1/ns/service', 'PUT', data);
  if (text.trim() && !text.trim().startsWith('ok')) throw new Error(`更新服务失败：${text.slice(0, 200)}`);
}

function instanceForm(tenant: string, s: NacosInstanceSpec): Record<string, string> {
  // 实例写操作统一走 v1 Open API，namespaceId 直接传 tenant（空串=public 由服务端处理）
  const data: Record<string, string> = {
    serviceName: s.serviceName,
    groupName: s.group || 'DEFAULT_GROUP',
    namespaceId: tenant,
    ip: s.ip,
    port: String(s.port),
    clusterName: s.cluster || 'DEFAULT',
    weight: String(Number.isFinite(s.weight) ? s.weight : 1),
    metadata: JSON.stringify(s.metadata ?? {}),
  };
  if (s.enabled !== undefined) data.enabled = String(s.enabled);
  // healthy 由服务端判定，注册时不强制；仅显式传入时带上（用于标记不健康）
  if (s.healthy !== undefined) data.healthy = String(s.healthy);
  if (s.ephemeral !== undefined) data.ephemeral = String(s.ephemeral);
  return data;
}

/** 注册实例：POST /v1/ns/instance */
export async function nacosRegisterInstance(connectionId: string, tenant: string, spec: NacosInstanceSpec): Promise<void> {
  const text = await sendForm(connectionId, '/v1/ns/instance', 'POST', instanceForm(tenant, spec));
  if (text.trim() && !text.trim().startsWith('ok')) throw new Error(`注册实例失败：${text.slice(0, 200)}`);
}

/** 更新实例（权重 / 上下线 / 健康 / 元数据）：PUT /v1/ns/instance */
export async function nacosUpdateInstance(connectionId: string, tenant: string, spec: NacosInstanceSpec): Promise<void> {
  const text = await sendForm(connectionId, '/v1/ns/instance', 'PUT', instanceForm(tenant, spec));
  if (text.trim() && !text.trim().startsWith('ok')) throw new Error(`更新实例失败：${text.slice(0, 200)}`);
}

/** 注销实例：DELETE /v1/ns/instance */
export async function nacosDeleteInstance(connectionId: string, tenant: string, spec: NacosInstanceSpec): Promise<void> {
  const data = instanceForm(tenant, spec);
  const q = new URLSearchParams(data);
  const text = await sendForm(connectionId, `/v1/ns/instance?${q.toString()}`, 'DELETE', {});
  if (text.trim() && !text.trim().startsWith('ok')) throw new Error(`注销实例失败：${text.slice(0, 200)}`);
}

/* ————————————————— 访问控制（用户 / 角色 / 权限，v1 控制台 + v3 控制台） ————————————————— */

/** 用户列表（搜索 username 模糊；页大小传大值一次取全） */
export async function nacosUserList(connectionId: string, opts: { username?: string; pageNo?: number; pageSize?: number } = {}): Promise<NacosUserPage> {
  const cfg = cfgOf(connectionId);
  const ver = apiVerOf(cfg);
  const pageNo = opts.pageNo ?? 1;
  const pageSize = opts.pageSize ?? 100;
  const mapUser = (it: Record<string, unknown>): NacosUserItem => ({ username: String(it.username ?? '') });

  if (ver === 'v3') {
    const q = new URLSearchParams({ pageNo: String(pageNo), pageSize: String(pageSize), username: opts.username ?? '', search: 'blur' });
    const { status, text } = await getText(connectionId, `/v3/console/auth/user/list?${q.toString()}`);
    if (status === 403) throw forbiddenMsg(cfg, '获取用户列表', text.slice(0, 160));
    if (status !== 200) throw new Error(`获取用户列表失败（HTTP ${status}）：${text.slice(0, 200)}`);
    const page = unwrapV3<{ totalCount?: number; pageItems?: Array<Record<string, unknown>> }>(text, '获取用户列表');
    return { totalCount: page.totalCount ?? 0, pageNo, pageSize, items: (page.pageItems ?? []).map(mapUser) };
  }

  const q = new URLSearchParams({ pageNo: String(pageNo), pageSize: String(pageSize), username: opts.username ?? '', search: 'blur' });
  // 2.x 列表在 /v1/auth/users/list 子路径；1.x 没有该子路径（404），列表在根路径 /v1/auth/users 上
  let res = await getText(connectionId, `/v1/auth/users/list?${q.toString()}`);
  if (res.status === 404) {
    console.log('[DataRoost][nacos] /v1/auth/users/list 404 → 降级 1.x 根路径 /v1/auth/users');
    res = await getText(connectionId, `/v1/auth/users?${q.toString()}`);
  }
  const { status, text } = res;
  if (status === 403) throw forbiddenMsg(cfg, '获取用户列表', text.slice(0, 160));
  if (status !== 200) throw new Error(`获取用户列表失败（HTTP ${status}）：${text.slice(0, 200)}`);
  const page = parseV1Page(text, '获取用户列表', mapUser);
  return { totalCount: page.totalCount, pageNo, pageSize, items: page.items };
}

/** 新建用户（用户名 + 密码） */
export async function nacosUserCreate(connectionId: string, username: string, password: string): Promise<void> {
  const cfg = cfgOf(connectionId);
  if (apiVerOf(cfg) === 'v3') {
    const text = await sendForm(connectionId, '/v3/console/auth/user', 'POST', { username, password });
    unwrapV3<unknown>(text, '新建用户');
    return;
  }
  const text = await sendForm(connectionId, '/v1/auth/users', 'POST', { username, password });
  if (text.trim() !== 'true' && !text.includes('"code":0')) throw new Error(`新建用户失败：${text.slice(0, 200)}`);
}

/** 删除用户 */
export async function nacosUserDelete(connectionId: string, username: string): Promise<void> {
  const cfg = cfgOf(connectionId);
  if (apiVerOf(cfg) === 'v3') {
    const text = await sendForm(connectionId, `/v3/console/auth/user?username=${encodeURIComponent(username)}`, 'DELETE', {});
    unwrapV3<unknown>(text, '删除用户');
    return;
  }
  const text = await sendForm(connectionId, `/v1/auth/users?username=${encodeURIComponent(username)}`, 'DELETE', {});
  if (text.trim() !== 'true' && !text.includes('"code":0')) throw new Error(`删除用户失败：${text.slice(0, 200)}`);
}

/** 重置用户密码 */
export async function nacosUserResetPassword(connectionId: string, username: string, newPassword: string): Promise<void> {
  const cfg = cfgOf(connectionId);
  if (apiVerOf(cfg) === 'v3') {
    const text = await sendForm(connectionId, '/v3/console/auth/user', 'PUT', { username, newPassword });
    unwrapV3<unknown>(text, '重置密码');
    return;
  }
  const text = await sendForm(connectionId, '/v1/auth/users', 'PUT', { username, newPassword });
  if (text.trim() !== 'true' && !text.includes('"code":0')) throw new Error(`重置密码失败：${text.slice(0, 200)}`);
}

/** 角色绑定列表（可按 username 过滤；页大小传大值一次取全） */
export async function nacosRoleList(connectionId: string, opts: { username?: string; pageNo?: number; pageSize?: number } = {}): Promise<NacosRolePage> {
  const cfg = cfgOf(connectionId);
  const ver = apiVerOf(cfg);
  const pageNo = opts.pageNo ?? 1;
  const pageSize = opts.pageSize ?? 500;
  const mapRole = (it: Record<string, unknown>): NacosRoleItem => ({ role: String(it.role ?? ''), username: String(it.username ?? '') });

  if (ver === 'v3') {
    const q = new URLSearchParams({ pageNo: String(pageNo), pageSize: String(pageSize), username: opts.username ?? '' });
    const { status, text } = await getText(connectionId, `/v3/console/auth/role/list?${q.toString()}`);
    if (status === 403) throw forbiddenMsg(cfg, '获取角色列表', text.slice(0, 160));
    if (status !== 200) throw new Error(`获取角色列表失败（HTTP ${status}）：${text.slice(0, 200)}`);
    const page = unwrapV3<{ totalCount?: number; pageItems?: Array<Record<string, unknown>> }>(text, '获取角色列表');
    return { totalCount: page.totalCount ?? 0, pageNo, pageSize, items: (page.pageItems ?? []).map(mapRole) };
  }

  const q = new URLSearchParams({ pageNo: String(pageNo), pageSize: String(pageSize), username: opts.username ?? '', search: 'blur' });
  // 1.x/2.2.x 列表在根路径 /v1/auth/roles（映射要求必带 search=blur）；部分版本只有 /list 子路径，404 时互换探测
  let res = await getText(connectionId, `/v1/auth/roles?${q.toString()}`);
  if (res.status === 404) {
    console.log('[DataRoost][nacos] /v1/auth/roles 404 → 降级 /v1/auth/roles/list');
    res = await getText(connectionId, `/v1/auth/roles/list?${q.toString()}`);
  }
  const { status, text } = res;
  if (status === 403) throw forbiddenMsg(cfg, '获取角色列表', text.slice(0, 160));
  if (status !== 200) throw new Error(`获取角色列表失败（HTTP ${status}）：${text.slice(0, 200)}`);
  const page = parseV1Page(text, '获取角色列表', mapRole);
  return { totalCount: page.totalCount, pageNo, pageSize, items: page.items };
}

/** 绑定角色到用户（role 不存在时服务端自动创建） */
export async function nacosRoleCreate(connectionId: string, role: string, username: string): Promise<void> {
  const cfg = cfgOf(connectionId);
  if (apiVerOf(cfg) === 'v3') {
    const text = await sendForm(connectionId, '/v3/console/auth/role', 'POST', { role, username });
    unwrapV3<unknown>(text, '绑定角色');
    return;
  }
  const text = await sendForm(connectionId, '/v1/auth/roles', 'POST', { role, username });
  if (text.trim() !== 'true' && !text.includes('"code":0')) throw new Error(`绑定角色失败：${text.slice(0, 200)}`);
}

/** 解绑角色（role + username 定位一行；username 省略 = 按角色删除全部绑定） */
export async function nacosRoleDelete(connectionId: string, role: string, username?: string): Promise<void> {
  const cfg = cfgOf(connectionId);
  const q = new URLSearchParams({ role, ...(username ? { username } : {}) });
  if (apiVerOf(cfg) === 'v3') {
    const text = await sendForm(connectionId, `/v3/console/auth/role?${q.toString()}`, 'DELETE', {});
    unwrapV3<unknown>(text, '解绑角色');
    return;
  }
  const text = await sendForm(connectionId, `/v1/auth/roles?${q.toString()}`, 'DELETE', {});
  if (text.trim() !== 'true' && !text.includes('"code":0')) throw new Error(`解绑角色失败：${text.slice(0, 200)}`);
}

/** 权限列表（可按 role 过滤；页大小传大值一次取全） */
export async function nacosPermissionList(connectionId: string, opts: { role?: string; pageNo?: number; pageSize?: number } = {}): Promise<NacosPermissionPage> {
  const cfg = cfgOf(connectionId);
  const ver = apiVerOf(cfg);
  const pageNo = opts.pageNo ?? 1;
  const pageSize = opts.pageSize ?? 500;
  const mapPerm = (it: Record<string, unknown>): NacosPermissionItem => ({
    role: String(it.role ?? ''),
    resource: String(it.resource ?? ''),
    action: String(it.action ?? ''),
  });

  if (ver === 'v3') {
    const q = new URLSearchParams({ pageNo: String(pageNo), pageSize: String(pageSize), role: opts.role ?? '' });
    const { status, text } = await getText(connectionId, `/v3/console/auth/permission/list?${q.toString()}`);
    if (status === 403) throw forbiddenMsg(cfg, '获取权限列表', text.slice(0, 160));
    if (status !== 200) throw new Error(`获取权限列表失败（HTTP ${status}）：${text.slice(0, 200)}`);
    const page = unwrapV3<{ totalCount?: number; pageItems?: Array<Record<string, unknown>> }>(text, '获取权限列表');
    return { totalCount: page.totalCount ?? 0, pageNo, pageSize, items: (page.pageItems ?? []).map(mapPerm) };
  }

  const q = new URLSearchParams({ pageNo: String(pageNo), pageSize: String(pageSize), role: opts.role ?? '', search: 'blur' });
  // 1.x/2.2.x 列表在根路径 /v1/auth/permissions（同角色接口，search 多传不报错）；404 时探 /list 子路径
  let res = await getText(connectionId, `/v1/auth/permissions?${q.toString()}`);
  if (res.status === 404) {
    console.log('[DataRoost][nacos] /v1/auth/permissions 404 → 降级 /v1/auth/permissions/list');
    res = await getText(connectionId, `/v1/auth/permissions/list?${q.toString()}`);
  }
  const { status, text } = res;
  if (status === 403) throw forbiddenMsg(cfg, '获取权限列表', text.slice(0, 160));
  if (status !== 200) throw new Error(`获取权限列表失败（HTTP ${status}）：${text.slice(0, 200)}`);
  const page = parseV1Page(text, '获取权限列表', mapPerm);
  return { totalCount: page.totalCount, pageNo, pageSize, items: page.items };
}

/** 新增权限（role 对 resource 授予 action） */
export async function nacosPermissionCreate(connectionId: string, role: string, resource: string, action: string): Promise<void> {
  const cfg = cfgOf(connectionId);
  if (apiVerOf(cfg) === 'v3') {
    const text = await sendForm(connectionId, '/v3/console/auth/permission', 'POST', { role, resource, action });
    unwrapV3<unknown>(text, '新增权限');
    return;
  }
  const text = await sendForm(connectionId, '/v1/auth/permissions', 'POST', { role, resource, action });
  if (text.trim() !== 'true' && !text.includes('"code":0')) throw new Error(`新增权限失败：${text.slice(0, 200)}`);
}

/** 删除权限（role + resource + action 定位一行） */
export async function nacosPermissionDelete(connectionId: string, role: string, resource: string, action: string): Promise<void> {
  const cfg = cfgOf(connectionId);
  const q = new URLSearchParams({ role, resource, action });
  if (apiVerOf(cfg) === 'v3') {
    const text = await sendForm(connectionId, `/v3/console/auth/permission?${q.toString()}`, 'DELETE', {});
    unwrapV3<unknown>(text, '删除权限');
    return;
  }
  const text = await sendForm(connectionId, `/v1/auth/permissions?${q.toString()}`, 'DELETE', {});
  if (text.trim() !== 'true' && !text.includes('"code":0')) throw new Error(`删除权限失败：${text.slice(0, 200)}`);
}
