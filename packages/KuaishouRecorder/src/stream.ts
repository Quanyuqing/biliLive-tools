import axios from "axios";

import type { AxiosResponse } from "axios";

export const KUAISHOU_ORIGIN = "https://live.kuaishou.com";
export const KUAISHOU_HOST = "live.kuaishou.com";
const KUAISHOU_PAGE_PATH_PREFIX = "/u/";

// 与本机 Chrome 对齐的桌面 Windows 画像
export const KUAISHOU_MEDIA_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

const SESSION_LIFETIME_MS = 30 * 60 * 1000;
const DETAIL_CACHE_TTL_MS = 8 * 1000;
const REQUEST_TIMEOUT_MS = 15 * 1000;
// 快手对匿名页面请求有较严格的频率限制（errorType 2），全局串行限速并留出间隔
const MIN_PAGE_REQUEST_GAP_MS = 2000;
const PAGE_REQUEST_JITTER_MS = 1000;
// 触发“请求过快”后的全局冷却：60s 起步，连续触发翻倍，最多 10 分钟
const RATE_LIMIT_BASE_COOLDOWN_MS = 60 * 1000;
const RATE_LIMIT_MAX_COOLDOWN_MS = 10 * 60 * 1000;
// 触发滑块验证（errorType 400002）后的全局冷却：5 分钟起步，最多 30 分钟
const CAPTCHA_BASE_COOLDOWN_MS = 5 * 60 * 1000;
const CAPTCHA_MAX_COOLDOWN_MS = 30 * 60 * 1000;
// 用户 Cookie 触发滑块后，临时降级为匿名会话的时长
const COOKIE_SUSPEND_TTL_MS = 10 * 60 * 1000;
const ACCEPT_PAGE =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3";

const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent": KUAISHOU_MEDIA_UA,
  "Accept-Language": "zh-CN,zh;q=0.9",
  "sec-ch-ua": '"Chromium";v="159", "Not_A Brand";v="24", "Google Chrome";v="159"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Windows"',
};

const WEB_HEADERS: Record<string, string> = {
  ...BROWSER_HEADERS,
  Accept: ACCEPT_PAGE,
  "Cache-Control": "max-age=0",
  "Upgrade-Insecure-Requests": "1",
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  "sec-fetch-user": "?1",
};

const DEVICE_REPORT_URL =
  "https://log-sdk.ksapisrv.com/rest/wd/common/log/collect/misc2?v=3.9.49&kpn=KS_GAME_LIVE_PC";

export type KuaishouErrorKind =
  | "risk"
  | "captcha"
  | "notfound"
  | "changed"
  | "network"
  | "empty"
  | "rate";

export class KuaishouError extends Error {
  readonly kind: KuaishouErrorKind;

  constructor(kind: KuaishouErrorKind, message: string) {
    super(message);
    this.name = "KuaishouError";
    this.kind = kind;
  }
}

export interface KuaishouTierLine {
  url: string;
  codec?: string;
}

export interface KuaishouTier {
  key: string;
  name: string;
  sort: number;
  hevcOnly: boolean;
  lines: KuaishouTierLine[];
}

export interface KuaishouRoomDetail {
  roomId: string;
  living: boolean;
  owner: string;
  title: string;
  avatar: string;
  cover: string;
  area: string;
  description: string;
  liveId: string;
  issuedAt: number;
  cookieUsed: string;
  tiers: KuaishouTier[];
}

interface KuaishouSession {
  cookies: Record<string, string>;
  since: number;
}

interface InternalTier {
  baseName: string;
  key: string;
  name: string;
  sort: number;
  hevcOnly: boolean;
  lines: KuaishouTierLine[];
}

let session: KuaishouSession | null = null;
let bootstrapTask: { url: string; promise: Promise<AxiosResponse> } | null = null;
let reportTask: Promise<void> = Promise.resolve();

// 快手页面请求的全局节流与风控冷却状态（所有房间共享）
let pageRequestChain: Promise<void> = Promise.resolve();
let nextPageRequestAt = 0;
let blockedUntil = 0;
let blockedKind: "rate" | "captcha" | null = null;
let rateLimitStrike = 0;
let captchaStrike = 0;
// 用户 Cookie 被滑块拦截时，短时间优先降级匿名会话
let suspendedCookie: string | null = null;
let suspendedCookieUntil = 0;

const detailCache = new Map<string, { detail: KuaishouRoomDetail; at: number }>();

const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/g;
const CAPTCHA_REGEX = /captcha|验证码|安全验证|人机验证|滑块/i;
const STATE_MARKER = /window\.__INITIAL_STATE__\s*=\s*/;
const ROOM_ID_REGEX = /^[A-Za-z0-9_-]+$/;
const IMAGE_EXT_REGEX = /\.[a-z0-9]{2,5}$/i;

function asObject(value: unknown): Record<string, any> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : null;
}

function asString(value: unknown): string {
  return value === undefined || value === null ? "" : String(value);
}

function truthy(value: unknown): boolean {
  return value === true || value === 1 || (typeof value === "string" && value.trim().toLowerCase() === "true");
}

function cleanHeaderValue(value: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, val] of Object.entries({ ...WEB_HEADERS, ...(value ? { cookie: value } : {}) })) {
    if (val === undefined || val === null) continue;
    headers[key] = String(val).replace(/[\r\n]/g, "");
  }
  return headers;
}

function pageRequestHeaders(cookie?: string): Record<string, string> {
  return cleanHeaderValue(cookie);
}

function mediaBaseHeaders(): Record<string, string> {
  return { ...BROWSER_HEADERS };
}

function normalizeImageUrl(value: unknown): string {
  let url = asString(value).trim();
  if (!url) return "";
  if (url.startsWith("//")) url = `https:${url}`;
  return url;
}

function normalizeCover(value: unknown): string {
  let url = normalizeImageUrl(value);
  if (!url) return "";
  try {
    const uri = new URL(url);
    if (!uri.search) {
      const name = uri.pathname.split("/").filter(Boolean).pop() || "";
      if (!IMAGE_EXT_REGEX.test(name)) url = `${url}.jpg`;
    }
  } catch {
    // 保留原始地址
  }
  return url;
}

function getFinalUrl(response: AxiosResponse): string {
  const request = response.request as any;
  return (
    request?.res?.responseUrl ||
    request?.responseURL ||
    (response as any).config?.url ||
    ""
  );
}

function parseSetCookieHeaders(rawHeaders: unknown): Record<string, string> {
  const cookies: Record<string, string> = {};
  const list = Array.isArray(rawHeaders) ? rawHeaders : rawHeaders ? [String(rawHeaders)] : [];
  for (const header of list) {
    const parts = String(header).split(";");
    const first = parts[0] ?? "";
    const separator = first.indexOf("=");
    if (separator <= 0) continue;
    const name = first.slice(0, separator).trim();
    const value = first.slice(separator + 1).trim();
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) continue;
    if (!value || /[\u0000- \u007F;,]/.test(value)) continue;
    const expired = parts.slice(1).some((attribute) => {
      const match = attribute.match(/^\s*max-age\s*=\s*(-?\d+)\s*$/i);
      return match ? Number(match[1]) <= 0 : false;
    });
    if (expired) {
      delete cookies[name];
    } else {
      cookies[name] = value;
    }
  }
  return cookies;
}

function sessionCookieHeader(): string | null {
  if (!session) return null;
  if (Date.now() - session.since >= SESSION_LIFETIME_MS) {
    session = null;
    return null;
  }
  return Object.entries(session.cookies)
    .map(([key, value]) => `${key}=${value}`)
    .join("; ");
}

function normalizeCookie(cookie?: string): string {
  return (cookie ?? "").replace(CONTROL_CHARACTERS, "").trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatDuration(ms: number): string {
  if (ms >= 60 * 1000) return `${Math.ceil(ms / 60000)} 分钟`;
  return `${Math.ceil(ms / 1000)} 秒`;
}

function pageBlockedError(): KuaishouError {
  const remainingMs = Math.max(0, blockedUntil - Date.now());
  if (blockedKind === "captcha") {
    return new KuaishouError(
      "captcha",
      `快手触发滑块验证，已自动暂停请求，约 ${formatDuration(remainingMs)}后恢复；请在浏览器打开 live.kuaishou.com 完成滑块验证，或更换 Cookie`,
    );
  }
  return new KuaishouError(
    "rate",
    `快手请求过快，已自动暂停请求，约 ${formatDuration(remainingMs)}后恢复检查`,
  );
}

function applyPageBlock(kind: "rate" | "captcha", until: number): void {
  if (until >= blockedUntil) {
    blockedUntil = until;
    blockedKind = kind;
  }
  nextPageRequestAt = Math.max(nextPageRequestAt, blockedUntil);
}

/**
 * 记录一次“请求过快/限额”：进入全局冷却并逐次加倍（60s → 120s → 240s → 480s → 10min）。
 * 返回本次冷却毫秒数。
 */
function noteRateLimit(): number {
  rateLimitStrike = Math.min(rateLimitStrike + 1, 5);
  const base = Math.min(
    RATE_LIMIT_BASE_COOLDOWN_MS * Math.pow(2, rateLimitStrike - 1),
    RATE_LIMIT_MAX_COOLDOWN_MS,
  );
  const jitter = Math.floor(base * 0.1 * Math.random());
  applyPageBlock("rate", Date.now() + base + jitter);
  return blockedUntil - Date.now();
}

/**
 * 记录一次滑块验证（errorType 400002）：进入更长全局冷却（5min 起，逐次翻倍，最多 30min）。
 */
function noteCaptcha(): number {
  captchaStrike = Math.min(captchaStrike + 1, 4);
  const base = Math.min(
    CAPTCHA_BASE_COOLDOWN_MS * Math.pow(2, captchaStrike - 1),
    CAPTCHA_MAX_COOLDOWN_MS,
  );
  const jitter = Math.floor(base * 0.1 * Math.random());
  applyPageBlock("captcha", Date.now() + base + jitter);
  return blockedUntil - Date.now();
}

function notePageSuccess(): void {
  rateLimitStrike = 0;
  captchaStrike = 0;
  blockedUntil = 0;
  blockedKind = null;
}

function isCookieSuspended(cookie: string): boolean {
  return suspendedCookie === cookie && Date.now() < suspendedCookieUntil;
}

function suspendCookie(cookie: string): void {
  suspendedCookie = cookie;
  suspendedCookieUntil = Date.now() + COOKIE_SUSPEND_TTL_MS;
}

export function getKuaishouRateLimitStatus(): {
  cooling: boolean;
  remainingMs: number;
  kind: "rate" | "captcha" | null;
} {
  const remainingMs = Math.max(0, blockedUntil - Date.now());
  return { cooling: remainingMs > 0, remainingMs, kind: remainingMs > 0 ? blockedKind : null };
}

/**
 * 全局串行 + 最小间隔 + 冷却检查：
 * 同一时刻只发出一个快手页面请求，相邻请求间隔至少 MIN_PAGE_REQUEST_GAP_MS（再加随机抖动），
 * 冷却期间直接快速失败，不再发出任何网络请求。
 */
async function acquirePageRequestSlot(): Promise<void> {
  const previous = pageRequestChain;
  let release!: () => void;
  pageRequestChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    if (Date.now() < blockedUntil) throw pageBlockedError();
    const wait = nextPageRequestAt - Date.now();
    if (wait > 0) await sleep(wait + Math.floor(Math.random() * PAGE_REQUEST_JITTER_MS));
    if (Date.now() < blockedUntil) throw pageBlockedError();
    nextPageRequestAt = Date.now() + MIN_PAGE_REQUEST_GAP_MS;
  } finally {
    release();
  }
}

async function httpGet(url: string, headers: Record<string, string>): Promise<AxiosResponse> {
  await acquirePageRequestSlot();
  try {
    return await axios.get(url, {
      headers,
      timeout: REQUEST_TIMEOUT_MS,
      validateStatus: () => true,
      responseType: "text",
      maxRedirects: 5,
      decompress: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new KuaishouError("network", `快手网络请求失败：${message}`);
  }
}

function buildDevicePayload(did: string, timestamp: number, incrementId: number) {
  const sessionId = "1eb20f88-51ac-4ecf-8dc3-ace5aefcae4f";
  return {
    common: {
      identity_package: { device_id: did, global_id: "" },
      app_package: { language: "zh-CN", platform: 10, container: "WEB", product_name: "KS_GAME_LIVE_PC" },
      device_package: {
        os_version: "NT 6.1",
        model: "Windows",
        ua: "Mozilla/5.0 (Windows NT 6.1; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/86.0.4240.198 Safari/537.36",
      },
      need_encrypt: "false",
      network_package: { type: 3 },
      h5_extra_attr:
        '{"sdk_name":"webLogger","sdk_version":"3.9.49","sdk_bundle":"log.common.js","app_version_name":"",' +
        '"host_product":"","resolution":"1600x900","screen_with":1600,"screen_height":900,' +
        '"device_pixel_ratio":1,"domain":"https://live.kuaishou.com"}',
      global_attr: "{}",
    },
    logs: [
      {
        client_timestamp: timestamp,
        client_increment_id: incrementId,
        session_id: sessionId,
        time_zone: "GMT+08:00",
        event_package: {
          task_event: {
            type: 1,
            status: 0,
            operation_type: 1,
            operation_direction: 0,
            session_id: sessionId,
            url_package: {
              page: "GAME_DETAL_PAGE",
              identity: "5316c78e-f0b6-4be2-a076-c8f9d11ebc0a",
              page_type: 2,
              params: '{"game_id":1001,"game_name":"王者荣耀"}',
            },
            element_package: {},
          },
        },
      },
    ],
  };
}

async function reportDevice(did: string): Promise<void> {
  try {
    await axios.post(
      DEVICE_REPORT_URL,
      buildDevicePayload(did, Date.now(), Math.floor(Math.random() * 8999) + 1000),
      {
        headers: {
          ...mediaBaseHeaders(),
          "Content-Type": "application/json",
          Origin: KUAISHOU_ORIGIN,
          Referer: `${KUAISHOU_ORIGIN}/`,
        },
        timeout: 8000,
        validateStatus: () => true,
      },
    );
  } catch {
    // 设备上报为尽力而为，失败不影响房间页读取
  }
}

/**
 * 建立匿名会话：裸 GET 一次房间页，收集 Set-Cookie（did / clientid / client_key / kpn 等），
 * 并异步上报设备。同一时刻只进行一次引导，并发调用共享结果。
 */
async function ensureSession(url: string): Promise<AxiosResponse | null> {
  if (sessionCookieHeader() !== null) return null;
  if (!bootstrapTask) {
    const task = {
      url,
      promise: null as unknown as Promise<AxiosResponse>,
    };
    task.promise = (async () => {
      try {
        const response = await httpGet(url, pageRequestHeaders());
        const cookies = parseSetCookieHeaders((response.headers as any)?.["set-cookie"]);
        if (Object.keys(cookies).length > 0) {
          session = { cookies, since: Date.now() };
          const did = cookies["did"];
          if (did) reportTask = reportDevice(did).catch(() => undefined);
        }
        return response;
      } finally {
        if (bootstrapTask === task) bootstrapTask = null;
      }
    })();
    bootstrapTask = task;
  }
  const task = bootstrapTask;
  const response = await task.promise;
  return task.url === url ? response : null;
}

export function extractKuaishouRoomId(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host !== KUAISHOU_HOST && host !== "live.kuaishou.cn") return null;
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length < 2 || segments[0].toLowerCase() !== "u") return null;
  const id = decodeURIComponent(segments[1]).trim();
  return ROOM_ID_REGEX.test(id) ? id : null;
}

export function roomPageUrl(roomId: string): string {
  return `${KUAISHOU_ORIGIN}${KUAISHOU_PAGE_PATH_PREFIX}${encodeURIComponent(roomId.trim())}`;
}

/**
 * 从 live.kuaishou.com/u/{id} 页面中提取 window.__INITIAL_STATE__ JSON 对象。
 * 参考 pure_live：按 JSON/JS 结构截取，字符串内的分号/括号不会截断；
 * 仅在字符串外把裸的 undefined 替换为 null。
 */
function extractInitialState(html: string): Record<string, any> {
  const marker = STATE_MARKER.exec(html);
  if (!marker) {
    if (CAPTCHA_REGEX.test(html)) {
      throw new KuaishouError("captcha", "快手直播间页面触发了滑块/安全验证");
    }
    throw new KuaishouError("changed", "快手直播间页面中未找到 __INITIAL_STATE__，页面结构可能已变化");
  }
  let index = marker.index + marker[0].length;
  while (index < html.length && html.charCodeAt(index) <= 0x20) index++;
  if (html[index] !== "{") {
    throw new KuaishouError("changed", "快手页面 __INITIAL_STATE__ 不是完整对象");
  }
  const out: string[] = [];
  let depth = 0;
  let inString = false;
  for (; index < html.length; index++) {
    const char = html[index];
    if (inString) {
      out.push(char);
      if (char === "\\" && index + 1 < html.length) {
        out.push(html[++index]);
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      out.push(char);
      continue;
    }
    if (char === "{" || char === "[") {
      depth++;
      out.push(char);
      continue;
    }
    if (char === "}" || char === "]") {
      depth--;
      out.push(char);
      if (depth === 0) break;
      continue;
    }
    if (html.startsWith("undefined", index)) {
      const before = index > 0 && /[A-Za-z0-9_$]/.test(html[index - 1]);
      const after = /[A-Za-z0-9_$]/.test(html[index + 9] ?? "");
      if (!before && !after) {
        out.push("null");
        index += 8;
        continue;
      }
    }
    out.push(char);
  }
  if (depth !== 0) {
    throw new KuaishouError("changed", "快手页面 __INITIAL_STATE__ 不是完整对象");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(out.join(""));
  } catch {
    throw new KuaishouError("changed", "快手页面 __INITIAL_STATE__ 不是合法 JSON");
  }
  const state = asObject(parsed);
  if (!state) {
    throw new KuaishouError("changed", "快手页面 __INITIAL_STATE__ 不是 JSON 对象");
  }
  return state;
}

function isRiskOrChanged(error: unknown): boolean {
  return error instanceof KuaishouError && (error.kind === "risk" || error.kind === "changed");
}

function checkStatus(status: number, isUserCookie: boolean, what: string): void {
  if (status >= 200 && status < 300) return;
  if (status === 429) {
    throw new KuaishouError("rate", `${what}：HTTP 429 请求过快`);
  }
  if (status >= 500) throw new KuaishouError("network", `${what}：HTTP ${status}`);
  if (status === 401 || status === 403) {
    throw new KuaishouError(
      "risk",
      `${what}：HTTP ${status}${isUserCookie ? "（当前 Cookie 可能已失效或触发风控）" : ""}`,
    );
  }
  throw new KuaishouError("changed", `${what}：HTTP ${status}`);
}

function representationsOf(descriptor: unknown): any[] {
  const map = asObject(descriptor);
  if (!map) return [];
  const set = asObject(map.adaptationSet);
  const raw = set ? set.representation : map.representation;
  return Array.isArray(raw) ? raw : [];
}

function codecFromUrl(url: string): string | undefined {
  try {
    const uri = new URL(url);
    const file = uri.pathname.split("/").filter(Boolean).pop() || "";
    const segment = file.split("_").pop() || "";
    const match = segment.match(/^[A-Za-z]*?(Avc|Hevc|H264|H265)/);
    if (!match) return undefined;
    return match[1] === "Avc" || match[1] === "H264" ? "avc" : "hevc";
  } catch {
    return undefined;
  }
}

function addTiers(
  tiers: Map<string, InternalTier>,
  representations: any[],
  codec: string | undefined,
  hevcOnly: boolean,
): void {
  for (const value of representations) {
    const item = asObject(value);
    if (!item) continue;
    const url = asString(item.url).trim();
    if (!/^https?:\/\//i.test(url)) continue;
    try {
      new URL(url);
    } catch {
      continue;
    }
    const sort = Number.isFinite(Number(item.level))
      ? Number(item.level)
      : Number.isFinite(Number(item.bitrate))
        ? Number(item.bitrate)
        : 0;
    const baseName =
      asString(item.name) ||
      asString(item.shortName) ||
      asString(item.qualityType) ||
      `清晰度 ${sort}`;
    const name = hevcOnly ? `${baseName} · H.265` : baseName;
    const key = `${name}\u0000${sort}`;
    const tier = tiers.get(key) ?? {
      baseName,
      key,
      name,
      sort,
      hevcOnly,
      lines: [],
    };
    if (!tier.lines.some((line) => line.url === url)) {
      tier.lines.push({ url, codec: codec ?? codecFromUrl(url) });
    }
    tiers.set(key, tier);
  }
}

/**
 * 解析 playUrls：
 * - 优先 H.264，H.265 仅作为 H.264 缺失的补充画质（名称追加 “ · H.265”）
 * - 相同（名称、清晰度等级）合并为同一档，多个 URL 作为 CDN 线路
 * - 按清晰度等级从高到低排序，H.264 档位优先于纯 H.265 档位
 */
export function parsePlayUrls(playUrls: unknown): KuaishouTier[] {
  const descriptors = Array.isArray(playUrls) ? playUrls : [playUrls];
  const merged = new Map<string, InternalTier>();
  const hevcRepresentations: any[] = [];

  for (const raw of descriptors) {
    const descriptor = asObject(raw);
    if (!descriptor) continue;
    let chosen: unknown = descriptor;
    let keyCodec: string | undefined;
    const codecCandidates: Array<[string, string]> = [
      ["h264", "avc"],
      ["avc", "avc"],
      ["hevc", "hevc"],
      ["h265", "hevc"],
    ];
    for (const [key, codec] of codecCandidates) {
      if (representationsOf(descriptor[key]).length > 0) {
        chosen = descriptor[key];
        keyCodec = codec;
        break;
      }
    }
    addTiers(merged, representationsOf(chosen), keyCodec, false);
    if (keyCodec === "avc") {
      const hevcSource = representationsOf(descriptor.hevc).length
        ? descriptor.hevc
        : descriptor.h265;
      hevcRepresentations.push(...representationsOf(hevcSource));
    }
  }

  const extra = new Map<string, InternalTier>();
  addTiers(extra, hevcRepresentations, "hevc", true);
  for (const [key, tier] of extra) {
    if (merged.has(`${tier.baseName}\u0000${tier.sort}`)) {
      extra.delete(key);
    }
  }

  const ordered = [...merged.values(), ...extra.values()].map((tier, index) => ({ tier, index }));
  ordered.sort((a, b) => {
    if (a.tier.hevcOnly !== b.tier.hevcOnly) return a.tier.hevcOnly ? 1 : -1;
    const bySort = b.tier.sort - a.tier.sort;
    return bySort !== 0 ? bySort : a.index - b.index;
  });
  return ordered.map(({ tier }) => ({
    key: tier.key,
    name: tier.name,
    sort: tier.sort,
    hevcOnly: tier.hevcOnly,
    lines: tier.lines,
  }));
}

function parseRoomDetail(
  html: string,
  requestedId: string,
  options: {
    status: number;
    url?: string;
    cookieUsed: string;
    isUserCookie: boolean;
    issuedAt: number;
  },
): KuaishouRoomDetail {
  checkStatus(options.status, options.isUserCookie, "快手直播间页面");
  if (options.url && /captcha/i.test(options.url)) {
    throw new KuaishouError(
      "captcha",
      `快手页面跳转到滑块验证页${options.isUserCookie ? "（当前 Cookie 可能触发风控）" : ""}`,
    );
  }
  const state = extractInitialState(html);
  const liveroom = asObject(state.liveroom);
  const playList = Array.isArray(liveroom?.playList) ? liveroom.playList : [];
  const room = asObject(playList[0]);
  if (!room) {
    throw new KuaishouError("changed", "快手页面结构变化：未找到 liveroom.playList[0]");
  }

  const rawError = room.errorType;
  if (rawError !== undefined && rawError !== null) {
    const errorObject = asObject(rawError);
    const type = Number(errorObject?.type ?? rawError);
    const title = asString(errorObject?.title);
    if (type === 22) {
      throw new KuaishouError("notfound", `快手直播间不存在${title ? `（${title}）` : ""}`);
    }
    if (type === 2) {
      // errorType 2 = 请求过快：不要立即重试（重试只会让限流更久），进入全局冷却
      throw new KuaishouError(
        "rate",
        `快手页面返回错误 errorType 2${title ? ` ${title}` : ""}`,
      );
    }
    if (type === 400002 || CAPTCHA_REGEX.test(title)) {
      // errorType 400002 = 需要完成滑块验证，进入更长的全局冷却，不重试
      throw new KuaishouError(
        "captcha",
        `快手页面触发滑块验证（errorType ${Number.isFinite(type) ? type : 400002}${title ? `：${title}` : ""}）`,
      );
    }
    throw new KuaishouError(
      "risk",
      `快手页面返回错误${Number.isFinite(type) ? ` errorType ${type}` : ""}${title ? ` ${title}` : ""}`,
    );
  }

  const author = asObject(room.author) ?? {};
  const stream = asObject(room.liveStream) ?? {};
  const game = asObject(room.gameInfo) ?? {};
  const living = truthy(room.isLiving);
  const description = asString(author.description);
  const area = asString(game.name);
  const firstLine = description
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  const title = area || firstLine || "";

  // 成功拿到有效房间页（无论是否开播）即视为限流已解除
  notePageSuccess();

  return {
    roomId: requestedId.trim(),
    living,
    owner: asString(author.name),
    title,
    avatar: normalizeImageUrl(author.avatar),
    cover: normalizeCover(stream.poster),
    area,
    description,
    liveId: asString(stream.id),
    issuedAt: options.issuedAt,
    cookieUsed: options.cookieUsed,
    tiers: parsePlayUrls(stream.playUrls),
  };
}

function finalizeKuaishouError(error: unknown): never {
  if (error instanceof KuaishouError) {
    if (error.kind === "rate" || error.kind === "captcha") {
      // 已经处于冷却中（请求入口直接拦截）时，不重复延长冷却
      if (Date.now() < blockedUntil) throw error;
      if (error.kind === "rate") {
        const cooldownMs = noteRateLimit();
        throw new KuaishouError(
          "rate",
          `${error.message}，已自动暂停请求 ${formatDuration(cooldownMs)}`,
        );
      }
      const cooldownMs = noteCaptcha();
      throw new KuaishouError(
        "captcha",
        `${error.message}，已自动暂停请求 ${formatDuration(cooldownMs)}；请在浏览器打开 live.kuaishou.com 完成滑块验证，或更换 Cookie`,
      );
    }
  }
  throw error;
}

/**
 * 读取房间页（参考 pure_live）：
 * - 用户 Cookie 单独使用；若被滑块/风控拦截，临时降级为匿名会话再试一次
 * - 匿名时优先复用 30 分钟会话；首次进入时用裸 GET 房间页建立会话并尽量直接复用这次响应
 * - 仅在风控/结构异常时丢弃会话重建重试一次；限流(2)、滑块(400002) 不重试，直接进入全局冷却
 */
async function fetchRoomDetail(
  roomId: string,
  opts: { cookie?: string; ensureSession?: boolean } = {},
): Promise<KuaishouRoomDetail> {
  const id = roomId.trim();
  if (!id) throw new KuaishouError("notfound", "快手直播间 ID 为空");
  if (!ROOM_ID_REGEX.test(id)) {
    throw new KuaishouError("notfound", `快手直播间 ID 格式不正确：${id}`);
  }
  const url = roomPageUrl(id);
  const login = normalizeCookie(opts.cookie);

  const parse = (response: AxiosResponse, cookieUsed: string, isUserCookie: boolean) =>
    parseRoomDetail(String(response.data ?? ""), id, {
      status: response.status,
      url: getFinalUrl(response) || url,
      cookieUsed,
      isUserCookie,
      issuedAt: Date.now(),
    });

  const anonymousFlow = async (): Promise<KuaishouRoomDetail> => {
    let visit: AxiosResponse | null =
      opts.ensureSession === false
        ? null
        : await ensureSession(url).catch((error) => finalizeKuaishouError(error));
    let lastError: unknown;

    for (let attempt = 0; attempt <= 1; attempt++) {
      if (visit) {
        const cookieUsed = sessionCookieHeader() ?? "";
        try {
          return parse(visit, cookieUsed, false);
        } catch (error) {
          if (!isRiskOrChanged(error)) finalizeKuaishouError(error);
          // 与 pure_live 一致：会话引导页解析失败时，再携带会话请求一次由正式请求决定
        }
      }

      await reportTask;
      const cookie = sessionCookieHeader();
      const response = await httpGet(url, pageRequestHeaders(cookie ?? undefined)).catch((error) =>
        finalizeKuaishouError(error),
      );
      try {
        return parse(response, cookie ?? "", false);
      } catch (error) {
        if (attempt > 0 || !isRiskOrChanged(error)) finalizeKuaishouError(error);
        lastError = error;
      }

      session = null;
      visit = await ensureSession(url).catch((error) => finalizeKuaishouError(error));
    }

    throw lastError ?? new KuaishouError("risk", "快手直播间页面读取失败，请稍后重试");
  };

  if (login && !isCookieSuspended(login)) {
    try {
      const response = await httpGet(url, pageRequestHeaders(login));
      const detail = parse(response, login, true);
      if (suspendedCookie === login) {
        suspendedCookie = null;
        suspendedCookieUntil = 0;
      }
      return detail;
    } catch (error) {
      const recoverable =
        error instanceof KuaishouError && (error.kind === "risk" || error.kind === "captcha");
      if (!recoverable) finalizeKuaishouError(error);
      // 已处于全局冷却中时直接失败，不额外发请求
      if (Date.now() < blockedUntil) finalizeKuaishouError(error);
      // 用户 Cookie 被滑块/风控拦截：短时间内降级匿名会话
      suspendCookie(login);
    }
  }

  return anonymousFlow();
}

async function getRoomDetail(
  roomId: string,
  opts: { cookie?: string; ensureSession?: boolean } = {},
): Promise<KuaishouRoomDetail> {
  const id = roomId.trim();
  const cacheKey = `${id}\u0000${normalizeCookie(opts.cookie)}`;
  const cached = detailCache.get(cacheKey);
  if (cached && Date.now() - cached.at < DETAIL_CACHE_TTL_MS) {
    return cached.detail;
  }
  const detail = await fetchRoomDetail(id, opts);
  detailCache.set(cacheKey, { detail, at: Date.now() });
  if (detailCache.size > 100) {
    const firstKey = detailCache.keys().next().value;
    if (firstKey) detailCache.delete(firstKey);
  }
  return detail;
}

export function clearKuaishouCache(): void {
  detailCache.clear();
  session = null;
  bootstrapTask = null;
  nextPageRequestAt = 0;
  blockedUntil = 0;
  blockedKind = null;
  rateLimitStrike = 0;
  captchaStrike = 0;
  suspendedCookie = null;
  suspendedCookieUntil = 0;
}

function pickTier(
  tiers: KuaishouTier[],
  quality: string | number | undefined,
  streamPriorities?: string[],
): KuaishouTier {
  if (tiers.length === 0) {
    throw new KuaishouError("empty", "没有可用的快手直播流（可能是受限直播或暂无可播放清晰度）");
  }
  if (streamPriorities?.length) {
    for (const priority of streamPriorities) {
      const matched = tiers.find((tier) => tier.name === priority || tier.key === priority);
      if (matched) return matched;
    }
  }
  const last = tiers.length - 1;
  const indexByQuality: Record<string, number> = {
    highest: 0,
    high: Math.min(1, last),
    medium: Math.floor(last / 2),
    low: Math.max(0, last - 1),
    lowest: last,
  };
  const index = indexByQuality[String(quality ?? "highest")] ?? 0;
  return tiers[Math.min(Math.max(index, 0), last)];
}

function lineNames(tier: KuaishouTier): Array<{ name: string; host: string; url: string }> {
  const counts = new Map<string, number>();
  return tier.lines.map((line) => {
    let host = "";
    try {
      host = new URL(line.url).host;
    } catch {
      host = "cdn";
    }
    const count = (counts.get(host) ?? 0) + 1;
    counts.set(host, count);
    return { name: count === 1 ? host : `${host}#${count}`, host, url: line.url };
  });
}

export async function getInfo(
  channelId: string,
  opts: { cookie?: string } = {},
): Promise<{
  living: boolean;
  owner: string;
  title: string;
  roomId: string;
  avatar: string;
  cover: string;
  liveStartTime: Date;
  liveId: string;
  recordStartTime: Date;
  area: string;
}> {
  const detail = await getRoomDetail(channelId, { cookie: opts.cookie, ensureSession: true });
  const now = new Date(detail.issuedAt || Date.now());
  return {
    living: detail.living,
    owner: detail.owner,
    title: detail.title,
    roomId: detail.roomId,
    avatar: detail.avatar,
    cover: detail.cover,
    liveStartTime: now,
    liveId: detail.liveId,
    recordStartTime: now,
    area: detail.area,
  };
}

export async function getStream(opts: {
  channelId: string;
  quality?: string | number;
  cookie?: string;
  streamPriorities?: string[];
  sourcePriorities?: string[];
  strictQuality?: boolean;
}): Promise<{
  living: true;
  api: "web";
  sources: { name: string; host: string }[];
  streams: { desc: string }[];
  currentStream: {
    source: string;
    name: string;
    url: string;
    ua: string;
    cookie?: string;
    referer: string;
  };
}> {
  const channelId = opts.channelId.trim();
  const login = normalizeCookie(opts.cookie);
  const detail = await getRoomDetail(channelId, { cookie: login, ensureSession: true });
  if (!detail.living) {
    throw new KuaishouError("empty", "快手直播间未开播");
  }
  const tier = pickTier(detail.tiers, opts.quality, opts.streamPriorities);
  const lines = lineNames(tier);
  if (lines.length === 0) {
    throw new KuaishouError("empty", "快手直播流地址为空");
  }
  let current = lines[0];
  if (opts.sourcePriorities?.length) {
    for (const priority of opts.sourcePriorities) {
      const matched = lines.find(
        (line) =>
          line.name.toLowerCase() === priority.toLowerCase() ||
          line.host.toLowerCase() === priority.toLowerCase(),
      );
      if (matched) {
        current = matched;
        break;
      }
    }
  }
  return {
    living: true,
    api: "web",
    sources: lines.map((line) => ({ name: line.name, host: line.host })),
    streams: detail.tiers.map((item) => ({ desc: item.name })),
    currentStream: {
      source: current.name,
      name: tier.name,
      url: current.url,
      ua: KUAISHOU_MEDIA_UA,
      cookie: login || undefined,
      referer: roomPageUrl(channelId),
    },
  };
}

export function buildMediaHeaders(opts: {
  roomId: string;
  ua?: string;
  cookie?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": opts.ua || KUAISHOU_MEDIA_UA,
    Origin: KUAISHOU_ORIGIN,
    Referer: roomPageUrl(opts.roomId),
  };
  const cookie = normalizeCookie(opts.cookie);
  if (cookie) headers.Cookie = cookie;
  return headers;
}
