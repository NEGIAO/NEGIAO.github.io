/**
 * NEGIAO 边缘数据接口（Cloudflare Worker · negiao-api）
 *
 * 定位：**第三方数据接口的统一封装层**（对外域名 api.negiao.cn）。
 * 免费、与业务后端完全隔离、天然带边缘缓存；凡上游需要特殊 Header、证书异常、
 * 跨域受限，或返回的是 HTML / JS / XML 等非结构化内容，都在这里解析成 JSON 再对外。
 * 因此新增同类接口一律加在本文件，不塞进 WebGIS-Dev 或主页站点。
 *
 * 路由（均为 GET，公开只读）：
 *   /api/stats  → NEGIAO/WebGIS-Dev 的 { stars, forks, version, ... }（JSON）
 *   /api/51la   → 51.la 访客数据 { schemaVersion, label, message, meta, metrics }
 *                 meta 内含 Worker 回源与封装的时间信息（fetchedAt / generatedAt / durationMs）
 *   /api/chart  → star-history 趋势图 SVG 代理
 *   /api/snake /api/snake-dark → GitHub 贡献贪吃蛇动画 SVG 代理
 *   /api/activity-graph.svg → 贡献活动折线/面积图（Chartist 风格，对齐 github-readme-activity-graph）
 *   /api/district/{tree,geojson,search,point} → 五级行政区划（省市县乡村）数据源代理与清洗
 *   /api/wayback/resolve → ESRI Wayback 瓦片 HEAD 探测（解析 301/302 后的最终 release，白名单防 SSRF）
 *
 * 部署（本目录执行）：
 *   npx wrangler login
 *   npx wrangler deploy
 *   npx wrangler secret put GITHUB_TOKEN   # 推荐，GraphQL 限额 60/h → 5000/h
 *   npx wrangler secret put STAR_HISTORY_SEALED_TOKEN  # 可选
 */

// Worker 名（与 wrangler.toml 的 name 保持一致）：既用于上行 UA，也写进 /api/51la 的 meta，
// 便于在改名迁移期间一眼确认「这份响应到底是新 worker 还是旧 worker 给的」
const WORKER_NAME = 'negiao-api';
const WORKER_UA = `${WORKER_NAME}/1.0`;

const REPO = 'NEGIAO/WebGIS-Dev';
const GITHUB_API_URL = `https://api.github.com/repos/${REPO}`;
const README_RAW_URL = `https://raw.githubusercontent.com/${REPO}/main/README.md`;
// README 唯一版本源：三档解析与前端 LandingView.parseVersionFromReadme 保持一致。
const STATS_CACHE_TTL = 600; // 秒：Stars / Forks / 版本号边缘缓存
const CHART_CACHE_TTL = 6 * 3600; // 秒：趋势图边缘缓存（每日更新足够）
const SNAKE_CACHE_TTL = 6 * 3600; // 秒：贪吃蛇动画边缘缓存（上游每日重新生成）
// 贪吃蛇贡献动画固定上游（NEGIAO 主页画像仓 output 分支）：固定地址，非开放代理
const SNAKE_BASE_URL = 'https://raw.githubusercontent.com/NEGIAO/NEGIAO/output';
// 已在 README 公开的 sealed_token：内置仅为开箱即用，安全等级与公开无异；
// 如需轮换，用 wrangler secret put STAR_HISTORY_SEALED_TOKEN 覆盖，无需改代码。
const DEFAULT_SEALED_TOKEN =
    'B5ReoH7FL9EMbjs7rJJ3APlIoYZwGKo3g2gC_4_0LxIrQ--e5uhUrYXR7UEBcnb3CU48BAX9--IyzI-TxTszy8HrMJ3oVSVvfowMjrMOxY8n477EUd4_Ip6F8EMaHsKX6H5b1JjudmBoRUn3HxJ1R6zxt3lO1CKGidFnlqFb2W_TXYy_sTk3AS3rn8v8';

// 边缘缓存统一 key（fetch / scheduled 共用，保证定时暖缓存能被用户请求命中）
const statsCacheKey = () => new Request('https://negiao-api.internal/api/stats');
const chartCacheKey = () => new Request('https://negiao-api.internal/api/chart');
const snakeCacheKey = (variant) => new Request(`https://negiao-api.internal/api/${variant}`);

function parseVersionFromReadme(markdown) {
    if (!markdown || typeof markdown !== 'string') return '';
    const declared = markdown.match(/当前版本\s*[Vv]?(\d+\.\d+(?:\.\d+)?)/);
    if (declared) return `V${declared[1]}`;
    // 版本演进表按最新在前排序，取首行（避免误命中正文里的历史版本号，如 Docker 镜像旧版本）
    const tableRow = markdown.match(/\|\s*\*\*V(\d+\.\d+\.\d+)\*\*\s*\|/);
    if (tableRow) return `V${tableRow[1]}`;
    const footer = markdown.match(/<sub>V(\d+\.\d+\.\d+)/);
    if (footer) return `V${footer[1]}`;
    return '';
}

function corsHeaders() {
    return {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
    };
}

/** 东八区偏移（毫秒）。Workers 运行时固定 UTC，与使用者所在时区差 8 小时 */
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * 功能：生成**东八区**的 ISO 8601 时间串，如 `2026-10-28T09:11:18.123+08:00`。
 * 参数：date —— Date 或毫秒时间戳，默认当前时刻。
 * 返回：带 +08:00 偏移的 ISO 字符串。
 * 说明：直接 `toISOString()` 得到的是 UTC（Z 结尾），读的人要自己加 8 小时才能对上北京时间。
 * 这里先把时刻平移到东八区再取 ISO，最后把结尾的 Z 换成 +08:00 ——
 * 展示的是北京时间，同时保留显式偏移量，`Date.parse()` / `new Date()` 仍能正确还原为同一瞬间。
 */
function toBeijingIso(date = new Date()) {
    const ms = date instanceof Date ? date.getTime() : Number(date);
    return new Date(ms + BEIJING_OFFSET_MS).toISOString().replace('Z', '+08:00');
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            ...corsHeaders(),
            ...extraHeaders,
        },
    });
}

async function fetchUpstream(url, { token, accept } = {}) {
    const headers = {
        'User-Agent': WORKER_UA,
        Accept: accept || 'application/vnd.github+json',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`upstream ${url} -> HTTP ${res.status}`);
    return res;
}

async function buildStats(env) {
    const [repoRes, readmeRes] = await Promise.all([
        fetchUpstream(GITHUB_API_URL, { token: env.GITHUB_TOKEN }),
        fetchUpstream(README_RAW_URL, { accept: 'text/plain' }),
    ]);
    const repo = await repoRes.json();
    return {
        stars: typeof repo.stargazers_count === 'number' ? repo.stargazers_count : null,
        forks: typeof repo.forks_count === 'number' ? repo.forks_count : null,
        updatedAt: repo.pushed_at || repo.updated_at || '',
        version: parseVersionFromReadme(await readmeRes.text()),
        repo: REPO,
        // 本接口自产的时间统一用东八区；updatedAt 是 GitHub 原样返回的 UTC，保持不动
        fetchedAt: toBeijingIso(),
    };
}

function escapeXml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * GraphQL：拉取近 N 天 contributionCalendar（逻辑对齐 github-readme-activity-graph Fetcher）。
 * 返回 { date: 'DD', count }[]，date 为当月日号（官方 X 轴显示方式）。
 */
async function fetchContributionSeries(username, days, env) {
    const now = Date.now();
    const from = new Date(now - days * 86400000).toISOString();
    const to = new Date(now + 86400000).toISOString();
    const query = `
      query userInfo($LOGIN: String!, $FROM: DateTime!, $TO: DateTime!) {
        user(login: $LOGIN) {
          name
          contributionsCollection(from: $FROM, to: $TO) {
            contributionCalendar {
              weeks {
                contributionDays { contributionCount date }
              }
            }
          }
        }
      }`;
    const headers = {
        'User-Agent': WORKER_UA,
        'Content-Type': 'application/json',
        Accept: 'application/vnd.github+json',
    };
    if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
    const res = await fetch('https://api.github.com/graphql', {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, variables: { LOGIN: username, FROM: from, TO: to } }),
    });
    if (!res.ok) throw new Error(`graphql -> HTTP ${res.status}`);
    const json = await res.json();
    const weeks =
        json?.data?.user?.contributionsCollection?.contributionCalendar?.weeks || [];
    const list = [];
    for (const week of weeks) {
        for (const day of week.contributionDays || []) {
            if (!day?.date) continue;
            const d = new Date(day.date);
            list.push({
                date: String(d.getUTCDate()),
                count: Number(day.contributionCount) || 0,
            });
        }
    }
    // 与官方一致：去掉最后一天为 0 的“今天还没贡献”，再截到 days
    if (list.length && list[list.length - 1].count === 0) list.pop();
    const extra = list.length - days;
    if (extra > 0) list.splice(0, extra);
    return {
        name: json?.data?.user?.name || username,
        contributions: list.length ? list : [{ date: '1', count: 0 }],
    };
}

/** tokyo-night 主题（github-readme-activity-graph styles/themes.ts） */
const TOKYO_NIGHT = {
    areaColor: '70a5fd',
    borderColor: '0000', // hide_border=true
    bgColor: '1a1b27',
    color: '70a5fd',
    titleColor: '70a5fd',
    lineColor: '70a5fd',
    pointColor: 'a9b1d6',
};

/** Chartist CSS（迁移自 graphStyle / graphAnimation，颜色为主题色） */
function chartistCss(colors) {
    return `
    .header {
      font: 600 20px 'Segoe UI', Ubuntu, Sans-Serif;
      text-align: center;
      color: #${colors.titleColor};
      margin-top: 20px;
    }
    svg { font: 600 18px 'Segoe UI', Ubuntu, Sans-Serif; user-select: none; }
    .ct-label {
      fill: #${colors.color};
      color: #${colors.color};
      font-size: .75rem;
      line-height: 1;
    }
    .ct-grid-background, .ct-line { fill: none; }
    .ct-label.ct-horizontal.ct-start {
      align-items: flex-end; justify-content: flex-start;
      text-align: left; text-anchor: start;
    }
    .ct-label.ct-horizontal.ct-end {
      align-items: flex-start; justify-content: flex-start;
      text-align: left; text-anchor: start;
    }
    .ct-label.ct-vertical.ct-start {
      align-items: flex-end; justify-content: flex-end;
      text-align: right; text-anchor: end;
    }
    .ct-label.ct-vertical.ct-end {
      align-items: flex-end; justify-content: flex-start;
      text-align: left; text-anchor: start;
    }
    .ct-grid {
      stroke: #${colors.color};
      stroke-width: 1px;
      stroke-opacity: 0.3;
      stroke-dasharray: 2px;
    }
    .ct-point {
      stroke-width: 10px;
      stroke-linecap: round;
      stroke: #${colors.pointColor};
      animation: blink 1s ease-in-out forwards;
    }
    .ct-line {
      stroke-width: 4px;
      stroke-dasharray: 5000;
      stroke-dashoffset: 5000;
      stroke: #${colors.lineColor};
      animation: dash 5s ease-in-out forwards;
    }
    .ct-area { stroke: none; fill-opacity: 0.1; }
    .ct-series-a .ct-area { fill: #${colors.areaColor}; }
    @keyframes blink {
      from { opacity: 0; transform: translateX(-20px); }
      to { opacity: 1; transform: translateX(0); }
    }
    @keyframes dash {
      to { stroke-dashoffset: 0; }
    }`;
}

/**
 * 迁移 github-readme-activity-graph 绘图逻辑（Card + node-chartist 线图结构）。
 * 1200×420，padding/axis 与官方 GraphCards 一致；CSS 动画同源。
 */
function renderActivityGraphSvg(userDetails, { hideTitle = false, customTitle = '' } = {}) {
    const width = 1200;
    const height = 420;
    const radius = 0;
    const colors = TOKYO_NIGHT;
    const title = hideTitle
        ? ''
        : customTitle ||
          `${userDetails.name || 'user'}'s Contribution Graph`;

    const values = userDetails.contributions.map((d) => d.count);
    const labels = userDetails.contributions.map((d) => d.date);
    const n = values.length;
    const high = Math.max(...values, 1);

    // Chartist 官方 padding / axis（GraphCards.getOptions）
    const padTop = 80;
    const padRight = 50;
    const padBottom = 20;
    const padLeft = 20;
    const axisYOffset = 70;
    const axisXOffset = 50;

    // 绘图区（与 chartist 线图默认布局对齐）
    const x0 = padLeft + axisYOffset;
    const x1 = width - padRight;
    const yTop = padTop;
    const yBot = height - padBottom - axisXOffset;
    const plotW = x1 - x0;
    const plotH = yBot - yTop;

    const xAt = (i) => (n === 1 ? (x0 + x1) / 2 : x0 + (i / (n - 1)) * plotW);
    const yAt = (v) => yBot - (v / high) * plotH;

    // 网格：水平 5 档 + 竖线
    const hGrids = [];
    const yLabels = [];
    for (let g = 0; g <= 4; g++) {
        const t = g / 4;
        const y = yBot - t * plotH;
        const val = Math.round(t * high);
        hGrids.push(
            `<line x1="${x0}" y1="${y}" x2="${x1}" y2="${y}" class="ct-grid"/>`,
        );
        yLabels.push(
            `<text x="${x0 - 10}" y="${y + 5}" class="ct-label ct-vertical ct-start">${val}</text>`,
        );
    }
    const vGrids = [];
    const xLabels = [];
    for (let i = 0; i < n; i++) {
        const x = xAt(i);
        vGrids.push(
            `<line x1="${x}" y1="${yTop}" x2="${x}" y2="${yBot}" class="ct-grid"/>`,
        );
        // 官方 X 轴标签密集，隔点显示更清晰（仍接近 chartist 全量标签观感）
        if (n <= 35 || i % Math.ceil(n / 31) === 0) {
            xLabels.push(
                `<text x="${x}" y="${yBot + 28}" class="ct-label ct-horizontal ct-end">${escapeXml(labels[i])}</text>`,
            );
        }
    }

    const lineD = values
        .map((v, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(2)},${yAt(v).toFixed(2)}`)
        .join(' ');
    const areaD = `${lineD} L${xAt(n - 1).toFixed(2)},${yBot} L${xAt(0).toFixed(2)},${yBot} Z`;

    // Chartist 点：用短 <line class="ct-point">（粗描边圆头）
    const points = values
        .map((v, i) => {
            const x = xAt(i).toFixed(2);
            const y = yAt(v).toFixed(2);
            return `<line x1="${x}" y1="${y}" x2="${x}" y2="${y}" class="ct-point"/>`;
        })
        .join('\n      ');

    const areaEl = `<path d="${areaD}" class="ct-area"/>`;

    return `<svg
    width="${width}"
    height="${height}"
    viewBox="0 0 ${width} ${height}"
    fill="none"
    xmlns="http://www.w3.org/2000/svg">
    <rect xmlns="http://www.w3.org/2000/svg" data-testid="card_bg" id="cardBg"
      x="0" y="0" rx="${radius}" height="100%" width="100%" fill="#${colors.bgColor}"
      fill-opacity="1" stroke-opacity="1"
      style="stroke:#${colors.borderColor}; stroke-width:1;"/>
    <style>
      body { font: 600 18px 'Segoe UI', Ubuntu, Sans-Serif; }
      ${chartistCss(colors)}
    </style>
    <foreignObject x="0" y="0" width="${width}" height="50">
      <h1 xmlns="http://www.w3.org/1999/xhtml" class="header">${escapeXml(title)}</h1>
    </foreignObject>
    <g class="ct-grids">
      ${hGrids.join('\n      ')}
      ${vGrids.join('\n      ')}
    </g>
    <g class="ct-labels">
      <text x="${(x0 + x1) / 2}" y="${height - 8}" text-anchor="middle" class="ct-label">Days</text>
      <text x="${padLeft + 8}" y="${padTop - 12}" class="ct-label">Contributions</text>
      ${yLabels.join('\n      ')}
      ${xLabels.join('\n      ')}
    </g>
    <g class="ct-series ct-series-a">
      ${areaEl}
      <path d="${lineD}" class="ct-line"/>
    </g>
    <g class="ct-series-a">
      ${points}
    </g>
  </svg>`;
}

async function handleActivityGraphSvg(request, env, ctx) {
    const url = new URL(request.url);
    const username = (url.searchParams.get('username') || REPO.split('/')[0]).trim();
    const days = Math.min(90, Math.max(7, Number(url.searchParams.get('days')) || 31));
    const key = new Request(
        `https://negiao-api.internal/api/activity-graph.svg?u=${username}&d=${days}`,
    );
    const hit = await cachedResponse(key, 'HIT');
    if (hit) return hit;
    try {
        const userDetails = await fetchContributionSeries(username, days, env);
        const svg = renderActivityGraphSvg(userDetails, {
            hideTitle: url.searchParams.get('hide_title') === 'true',
            customTitle: url.searchParams.get('custom_title') || '',
        });
        const res = new Response(svg, {
            status: 200,
            headers: {
                'Content-Type': 'image/svg+xml; charset=utf-8',
                'Cache-Control': `public, max-age=${CHART_CACHE_TTL}`,
                ...corsHeaders(),
                'X-Cache-Status': 'MISS',
            },
        });
        putCache(key, res, ctx);
        return res;
    } catch (error) {
        return jsonResponse(
            { error: 'activity graph unavailable', detail: String((error && error.message) || error) },
            502,
            { 'Cache-Control': 'no-store', 'X-Cache-Status': 'ERROR' },
        );
    }
}

async function cachedResponse(cacheKey, cacheStatus) {
    try {
        const cached = await caches.default.match(cacheKey);
        if (!cached) return null;
        const hit = new Response(cached.body, cached);
        hit.headers.set('X-Cache-Status', cacheStatus);
        return hit;
    } catch {
        return null; // 缓存不可用时降级为直接回源，绝不因此 500
    }
}

function putCache(cacheKey, response, ctx) {
    try {
        ctx.waitUntil(caches.default.put(cacheKey, response.clone()).catch(() => {}));
    } catch {
        /* 无 ctx（如极端环境）则跳过缓存 */
    }
}

async function handleStats(_request, env, ctx) {
    const key = statsCacheKey();
    const hit = await cachedResponse(key, 'HIT');
    if (hit) return hit;
    try {
        const stats = await buildStats(env);
        const res = jsonResponse(stats, 200, {
            'Cache-Control': `public, max-age=${STATS_CACHE_TTL}`,
            'X-Cache-Status': 'MISS',
        });
        putCache(key, res, ctx);
        return res;
    } catch (error) {
        return jsonResponse(
            { error: 'upstream unavailable', detail: String((error && error.message) || error) },
            502,
            { 'Cache-Control': 'no-store', 'X-Cache-Status': 'ERROR' },
        );
    }
}

async function handleChart(_request, env, ctx) {
    const sealedToken = env.STAR_HISTORY_SEALED_TOKEN || DEFAULT_SEALED_TOKEN;
    const chartUrl =
        `https://api.star-history.com/chart?repos=${REPO}` +
        `&type=timeline&legend=top-left&sealed_token=${sealedToken}`;
    return fetchImageCached(chartCacheKey(), chartUrl, CHART_CACHE_TTL, 'chart', ctx);
}

async function handleSnake(variant, _request, _env, ctx) {
    const upstreamUrl =
        variant === 'snake-dark' ? `${SNAKE_BASE_URL}/snake-dark.svg` : `${SNAKE_BASE_URL}/snake.svg`;
    return fetchImageCached(snakeCacheKey(variant), upstreamUrl, SNAKE_CACHE_TTL, 'snake', ctx);
}

// 通用图片代理（固定上游 + 边缘缓存）：chart / snake 共用
async function fetchImageCached(cacheKey, upstreamUrl, ttlSeconds, label, ctx) {
    const hit = await cachedResponse(cacheKey, 'HIT');
    if (hit) return hit;
    try {
        const upstream = await fetch(upstreamUrl, {
            headers: { 'User-Agent': WORKER_UA },
        });
        if (!upstream.ok) throw new Error(`${label} upstream -> HTTP ${upstream.status}`);
        const res = new Response(upstream.body, {
            status: 200,
            headers: {
                'Content-Type': upstream.headers.get('Content-Type') || 'image/svg+xml',
                'Cache-Control': `public, max-age=${ttlSeconds}`,
                ...corsHeaders(),
                'X-Cache-Status': 'MISS',
            },
        });
        putCache(cacheKey, res, ctx);
        return res;
    } catch (error) {
        return jsonResponse(
            { error: `${label} upstream unavailable`, detail: String((error && error.message) || error) },
            502,
            { 'Cache-Control': 'no-store', 'X-Cache-Status': 'ERROR' },
        );
    }
}


// ==================== 51.la 访客数据（第三方口径） ====================
// 为什么由 Worker 直连、而不是前端解析或经 vpn.negiao.cn 中转：
//   1. 上游 v6-widget.51.la 的 *.51.la 证书 2026-10-16 到期，浏览器加载 https 会被拦，
//      而 Worker 的 fetch 走 http://（80 端口）不受 TLS 校验影响，无需任何代理；
//   2. 上游返回的是"数据烘进 JS 的 innerHTML 字符串"，解析压缩 JS 只应存在一份实现，
//      统一在这里做完，前端 / README 徽章只消费结构化 JSON；
//   3. 边缘缓存 5 分钟，README 徽章与页面共享同一份数据，不会互相打架。
const LA51_WIDGET_URL = 'http://v6-widget.51.la/v6/3OVJu4iCpXi3wE8k/quote.js?theme=0&f=12';
const LA51_CACHE_TTL = 300; // 秒：今日 PV 分钟级更新，5 分钟足够"看起来实时"
// 上游载荷里 <span>序号</span> 的下标 → 指标键（与脚本内 b/N 两张表的固定顺序一致）
const LA51_ROW_KEYS = [
    'activeRecent',
    'todayUsers',
    'todayPv',
    'yesterdayUsers',
    'yesterdayPv',
    'monthPv',
    'totalPv',
];

const la51CacheKey = () => new Request('https://negiao-api.internal/api/51la');

/** 数字千分位；过亿降级为「x.xx亿」（与 51.la 脚本内 z() 规则一致） */
function formatVisitorNumber(value) {
    if (!Number.isFinite(value)) return '-';
    if (value >= 1e8) return `${(value / 1e8).toFixed(2)}亿`;
    return String(value).replace(/\d{1,3}(?=(\d{3})+$)/g, '$&,');
}

/**
 * 回源并解析成 { schemaVersion, label, message, updatedAt, meta, metrics }。
 *
 * meta 记录这份 JSON 是「什么时候、由谁、花了多久」产出的 —— 因为响应会被边缘缓存
 * 最多 LA51_CACHE_TTL 秒，消费方看到的数字可能不是此刻的，必须能自行判断新鲜度：
 *   fetchedAt   —— 上游脚本取回（含 body 下载完成）的时刻
 *   generatedAt —— 解析 + 封装成 JSON 完成的时刻（= 顶层 updatedAt）
 *   durationMs  —— 上述两步的总耗时，用于判断上游是否变慢
 *   timezone    —— 时间字段所用时区（固定 +08:00）
 * 时间统一用 ISO 8601 且带 +08:00 偏移（北京时间），既可直接阅读，
 * 也能被 `new Date()` 正确解析为同一瞬间，不产生"到底是哪个时区"的歧义。
 */
async function build51laStats() {
    const startedAt = Date.now();
    const res = await fetch(LA51_WIDGET_URL, {
        headers: {
            'User-Agent': WORKER_UA,
            Referer: 'https://webgis.negiao.cn/',
        },
    });
    if (!res.ok) throw new Error(`upstream 51la -> HTTP ${res.status}`);
    const text = await res.text();
    const fetchedAt = toBeijingIso();
    const payload = text.match(/innerHTML="(<p>[\s\S]*?)",/);
    if (!payload) throw new Error('51la payload not found');
    const paragraphs = payload[1].match(/<p>.*?<\/p>/g) || [];
    const metrics = {};
    paragraphs.slice(1).forEach((paragraph) => {
        const nums = [...paragraph.matchAll(/<span>(\d+)<\/span>/g)].map((m) => Number(m[1]));
        if (nums.length === 2 && LA51_ROW_KEYS[nums[0]]) metrics[LA51_ROW_KEYS[nums[0]]] = nums[1];
    });
    if (!Object.keys(metrics).length) throw new Error('51la metrics empty');
    const generatedAt = toBeijingIso();
    return {
        // 顶层三字段直接满足 shields.io endpoint 徽章契约，README 与页面共用同一响应
        schemaVersion: 1,
        label: '总访问量',
        message: formatVisitorNumber(metrics.totalPv || 0),
        // 保持向后兼容：语义等价于 meta.generatedAt
        updatedAt: generatedAt,
        meta: {
            fetchedAt,
            generatedAt,
            durationMs: Date.now() - startedAt,
            cacheTtl: LA51_CACHE_TTL,
            timezone: '+08:00',
            source: 'v6-widget.51.la',
            worker: WORKER_NAME,
        },
        metrics,
    };
}

async function handle51laStats(_request, _env, ctx) {
    const key = la51CacheKey();
    const cached = await cachedResponse(key, 'HIT');
    if (cached) return cached;
    try {
        const data = await build51laStats();
        const response = jsonResponse(data, 200, {
            'Cache-Control': `public, max-age=${LA51_CACHE_TTL}`,
            // Cloudflare 边缘缓存默认按 zone 的 Browser Cache TTL 改写 Cache-Control（实测被改成 4 小时），
            // 必须用 CDN-Cache-Control 显式压回 300s，否则徽章与页面最多滞后 4 小时
            'CDN-Cache-Control': `max-age=${LA51_CACHE_TTL}`,
            'X-Cache-Status': 'MISS',
            // 与 body 的 meta.generatedAt 同值：命中缓存时该头一并返回，无需解析 JSON 即可看新鲜度
            'X-Data-Generated-At': data.meta.generatedAt,
        });
        putCache(key, response, ctx);
        return response;
    } catch (error) {
        // 上游不可用时返回 502 且不缓存，前端会自行降级（见 useVisitorStats 的回退分支）
        return jsonResponse(
            { error: 'upstream unavailable', detail: String((error && error.message) || error) },
            502,
            { 'Cache-Control': 'no-store', 'X-Cache-Status': 'ERROR' },
        );
    }
}

// ── 五级行政区划（省 / 市 / 县 / 乡镇 / 村）──────────────────────────────
// 上游：map.ruiduobao.com（开源 china-divisions-map）。源站无 CORS、矢量按需导出，
// 因此统一由本 Worker 回源并清洗；HF Space 不得放代理（Force_command §11）。
const DISTRICT_UPSTREAM = 'https://map.ruiduobao.com';
const DISTRICT_TREE_TTL = 6 * 3600;
const DISTRICT_GEOJSON_TTL = 24 * 3600;
const DISTRICT_SEARCH_TTL = 3600;
const DISTRICT_POINT_TTL = 6 * 3600;
const DISTRICT_TREE_LEVELS = new Set(['provinces', 'cities', 'counties', 'towns', 'villages']);

/** 生成唯一合成缓存 key：caches.default 不会按 query 区分请求 */
function districtCacheKey(path) {
    return new Request(`https://negiao-api.internal${path}`);
}

/** 统一响应信封：source / fetchedAt / cacheTtl 供消费方判断数据新鲜度 */
function districtEnvelope(data, source, cacheTtl, extra = {}) {
    return {
        ok: true,
        schemaVersion: 1,
        source,
        fetchedAt: toBeijingIso(),
        cacheTtl,
        ...extra,
        data,
    };
}

/** 上游不可用统一 502 且不写缓存 */
function districtFailure(detail) {
    return jsonResponse(
        { ok: false, error: 'district upstream unavailable', detail: String(detail || '') },
        502,
        { 'Cache-Control': 'no-store', 'X-Cache-Status': 'ERROR' },
    );
}

/** 只放行白名单参数，避免把任意 query 透传给上游 */
function districtTreeParams(url) {
    const allowed = ['year', 'province', 'city', 'county', 'town'];
    const params = new URLSearchParams();
    allowed.forEach((key) => {
        const value = url.searchParams.get(key);
        if (value && value.length <= 64 && !/[<>]/.test(value)) params.set(key, value);
    });
    if (!/^\d{4}$/.test(params.get('year') || '')) params.set('year', '2023');
    return params;
}

/**
 * 五级树：按 level 逐级返回规范化节点。
 * @param url 请求 URL（level + 白名单参数）
 * @param ctx Worker ctx
 * @returns JSON 响应
 */
async function handleDistrictTree(url, ctx) {
    const level = String(url.searchParams.get('level') || '');
    if (!DISTRICT_TREE_LEVELS.has(level)) {
        return jsonResponse(
            { ok: false, error: 'invalid level', allowed: [...DISTRICT_TREE_LEVELS] },
            400,
            { 'Cache-Control': 'no-store' },
        );
    }
    const params = districtTreeParams(url);
    const path = `/api/district/tree?level=${level}&${params.toString()}`;
    const key = districtCacheKey(path);
    const hit = await cachedResponse(key, 'HIT');
    if (hit) return hit;
    try {
        const res = await fetch(`${DISTRICT_UPSTREAM}/api/tree/${level}?${params}`, {
            headers: { 'User-Agent': WORKER_UA, Accept: 'application/json' },
        });
        if (!res.ok) throw new Error(`upstream HTTP ${res.status}`);
        const payload = await res.json();
        if (payload?.status !== 'success' || !Array.isArray(payload.data)) {
            throw new Error('unexpected tree payload');
        }
        const data = payload.data
            .map((item) => ({
                name: String(item?.name || ''),
                code: String(item?.code || ''),
                level,
            }))
            .filter((item) => item.code);
        const response = jsonResponse(districtEnvelope(data, 'ruiduobao-tree', DISTRICT_TREE_TTL), 200, {
            'Cache-Control': `public, max-age=${DISTRICT_TREE_TTL}`,
        });
        putCache(key, response, ctx);
        return response;
    } catch (error) {
        return districtFailure(error?.message || error);
    }
}

/**
 * 矢量数据：触发上游按需导出 → 按 filepath 取文件 → 剥离 WKB 冗余字段。
 * @param url 请求 URL（code 6/12 位 + year）
 * @param ctx Worker ctx
 * @returns JSON 响应，data 为标准 GeoJSON FeatureCollection
 */
async function handleDistrictGeoJson(url, ctx) {
    const code = String(url.searchParams.get('code') || '').trim();
    if (!/^\d{6}(\d{6})?$/.test(code)) {
        return jsonResponse(
            { ok: false, error: 'code must be 6 or 12 digits' },
            400,
            { 'Cache-Control': 'no-store' },
        );
    }
    const year = /^\d{4}$/.test(url.searchParams.get('year') || '')
        ? url.searchParams.get('year')
        : '2023';
    const path = `/api/district/geojson?code=${code}&year=${year}`;
    const key = districtCacheKey(path);
    const hit = await cachedResponse(key, 'HIT');
    if (hit) return hit;
    try {
        // 村级可能是点也可能是 Polygon：源码 routes/vector.js 的 loadMode=polygon
        // 优先查面表；不指定时默认 point。对 12 位 code 显式请求 polygon，
        // 若上游无面数据仍会自动回退到点，两种 filepath 形态都能处理。
        const triggerUrl = code.length === 12
            ? `${DISTRICT_UPSTREAM}/getGsonDB?code=${code}&year=${year}&loadMode=polygon`
            : `${DISTRICT_UPSTREAM}/getGsonDB?code=${code}&year=${year}`;
        const trigger = await fetch(triggerUrl, {
            headers: { 'User-Agent': WORKER_UA },
        });
        if (trigger.status === 404) {
            return jsonResponse(
                { ok: false, error: 'district code not found', detail: `export HTTP 404 (${code}, year=${year})` },
                404,
                { 'Cache-Control': 'no-store', 'X-Cache-Status': 'ERROR' },
            );
        }
        if (!trigger.ok) throw new Error(`export HTTP ${trigger.status}`);
        const info = await trigger.json();
        // 上游有两种 filepath（源码 app.js / routes/vector.js）：
        //   1) /vectordata/<code>.gson            静态导出
        //   2) /getGsonFile?code=<code>[_poly]    兼容路由（村级面实测为此形态）
        // 只做白名单形态校验，不做路径拼接，避免 SSRF
        const filepath = String(info?.filepath || '');
        const isStaticPath = /^\/vectordata\/[A-Za-z0-9_\-%]{1,128}\.gson$/.test(filepath);
        const isCompatPath = /^\/getGsonFile\?code=[A-Za-z0-9_\-%]{1,128}$/.test(filepath);
        if (!isStaticPath && !isCompatPath) throw new Error(`invalid filepath: ${filepath}`);

        // 上游首次可能尚未落盘：最多三次有限重试，不对 404 之外的错误重试
        let raw = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const res = await fetch(`${DISTRICT_UPSTREAM}${filepath}`, {
                headers: { 'User-Agent': WORKER_UA },
            });
            if (res.ok) {
                raw = await res.json();
                break;
            }
            if (res.status !== 404) throw new Error(`gson HTTP ${res.status}`);
            await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
        }
        if (!raw || raw.type !== 'FeatureCollection' || !Array.isArray(raw.features)) {
            throw new Error('invalid gson payload');
        }
        // 乡镇/县 feature 含 PostGIS WKB 十六进制 geom，与 geometry 完全重复，必须剥离
        raw.features.forEach((feature) => {
            if (feature?.properties && typeof feature.properties === 'object') {
                delete feature.properties.geom;
            }
        });
        // 同一行政区可能混含点与面（尤其村级），按实际要素统计类型集合，
        // 不能只取第一个 feature 的类型误导消费方
        const geometryTypes = [...new Set(
            raw.features
                .map((feature) => String(feature?.geometry?.type || ''))
                .filter(Boolean),
        )];
        const extra = {
            code,
            year,
            featureCount: raw.features.length,
            geometryType: geometryTypes[0] || '',
            geometryTypes,
        };
        const response = jsonResponse(
            districtEnvelope(raw, 'ruiduobao-gson', DISTRICT_GEOJSON_TTL, extra),
            200,
            { 'Cache-Control': `public, max-age=${DISTRICT_GEOJSON_TTL}` },
        );
        putCache(key, response, ctx);
        return response;
    } catch (error) {
        return districtFailure(error?.message || error);
    }
}

/**
 * 修复上游 /search 对村级（level=cun）返回截断编码（XXXXXX000000）的问题：
 * 按省/市/县/乡去重并发查 /api/tree/villages，匹配出真实 12 位村级编码。
 * 受 CF Worker 单次子请求上限约束，最多查 20 个不同乡镇。
 */
async function resolveBrokenVillageCodes(items, year = '2023') {
    const broken = items.filter(
        (item) =>
            item.level === 'cun' &&
            /^\d{6}000000$/.test(item.code) &&
            item.provinceName &&
            item.townName,
    );
    if (broken.length === 0) return;

    const townKeyOf = (item) =>
        `${item.provinceName}|${item.cityName}|${item.countyName}|${item.townName}`;
    const groups = new Map();
    for (const item of broken) {
        const key = townKeyOf(item);
        if (!groups.has(key)) groups.set(key, item);
        if (groups.size >= 20) break;
    }

    const villageLists = new Map();
    await Promise.all(
        [...groups.entries()].map(async ([groupKey, sample]) => {
            const params = new URLSearchParams({ year });
            if (sample.provinceName) params.set('province', sample.provinceName);
            if (sample.cityName) params.set('city', sample.cityName);
            if (sample.countyName) params.set('county', sample.countyName);
            if (sample.townName) params.set('town', sample.townName);
            try {
                const res = await fetch(`${DISTRICT_UPSTREAM}/api/tree/villages?${params}`, {
                    headers: { 'User-Agent': WORKER_UA },
                });
                if (!res.ok) return;
                const payload = await res.json();
                if (Array.isArray(payload?.data)) {
                    villageLists.set(groupKey, payload.data);
                }
            } catch {
                // 单乡镇回查失败不影响其余搜索结果
            }
        }),
    );

    for (const item of broken) {
        const candidates = villageLists.get(townKeyOf(item));
        if (!candidates || candidates.length === 0) continue;
        const prefix = `${item.provinceName}${item.cityName}${item.countyName}${item.townName}`;
        const bareName = item.name.startsWith(prefix) ? item.name.slice(prefix.length) : item.name;
        const matched =
            candidates.find((v) => v && v.name === bareName) ||
            [...candidates]
                .filter((v) => v && typeof v.name === 'string' && v.name && item.name.endsWith(v.name))
                .sort((a, b) => b.name.length - a.name.length)[0];
        const realCode = String(matched?.code || '').trim();
        if (/^\d{12}$/.test(realCode) && !realCode.endsWith('000000')) {
            item.code = realCode;
        }
    }
}

/**
 * 名称搜索：把上游 SSE 事件流汇聚为普通 JSON 数组。
 * @param url 请求 URL（keyword）
 * @param ctx Worker ctx
 * @returns JSON 响应
 */
async function handleDistrictSearch(url, ctx) {
    const keyword = String(url.searchParams.get('keyword') || '').trim();
    if (!keyword || keyword.length > 50) {
        return jsonResponse(
            { ok: false, error: 'keyword required (<=50 chars)' },
            400,
            { 'Cache-Control': 'no-store' },
        );
    }
    const year = /^\d{4}$/.test(url.searchParams.get('year') || '')
        ? url.searchParams.get('year')
        : '2023';
    // v=2 用于跳过修复前缓存的截断村级编码（XXXXXX000000）
    const path = `/api/district/search?v=2&year=${year}&keyword=${encodeURIComponent(keyword)}`;
    const key = districtCacheKey(path);
    const hit = await cachedResponse(key, 'HIT');
    if (hit) return hit;
    try {
        const res = await fetch(`${DISTRICT_UPSTREAM}/search?keyword=${encodeURIComponent(keyword)}`, {
            headers: { 'User-Agent': WORKER_UA, Accept: 'text/event-stream' },
        });
        if (!res.ok) throw new Error(`upstream HTTP ${res.status}`);
        const text = await res.text();
        const data = [];
        for (const line of text.split(/\r?\n/)) {
            if (!line.startsWith('data:')) continue;
            try {
                const event = JSON.parse(line.slice(5).trim());
                if (event?.type !== 'result' || !event?.data) continue;
                const item = event.data;
                data.push({
                    name: String(item.name || ''),
                    code: String(item.code || ''),
                    level: String(item.level || ''),
                    provinceName: String(item.province_name || item.sheng || ''),
                    cityName: String(item.city_name || item.shi || ''),
                    countyName: String(item.county_name || item.xian || ''),
                    townName: String(item.xiang || ''),
                });
            } catch {
                // 非 JSON 的 SSE 事件行直接忽略
            }
            if (data.length >= 100) break;
        }
        await resolveBrokenVillageCodes(data, year);
        const response = jsonResponse(districtEnvelope(data, 'ruiduobao-search', DISTRICT_SEARCH_TTL), 200, {
            'Cache-Control': `public, max-age=${DISTRICT_SEARCH_TTL}`,
        });
        putCache(key, response, ctx);
        return response;
    } catch (error) {
        return districtFailure(error?.message || error);
    }
}

/**
 * 坐标落区：返回所在行政区 code 与对应矢量 filepath。
 * @param url 请求 URL（lng / lat / year）
 * @param ctx Worker ctx
 * @returns JSON 响应
 */
async function handleDistrictPoint(url, ctx) {
    const lng = Number(url.searchParams.get('lng'));
    const lat = Number(url.searchParams.get('lat'));
    if (!Number.isFinite(lng) || !Number.isFinite(lat) || lng < -180 || lng > 180 || lat < -90 || lat > 90) {
        return jsonResponse(
            { ok: false, error: 'invalid lng/lat' },
            400,
            { 'Cache-Control': 'no-store' },
        );
    }
    const year = /^\d{4}$/.test(url.searchParams.get('year') || '')
        ? url.searchParams.get('year')
        : '2023';
    const path = `/api/district/point?lng=${lng}&lat=${lat}&year=${year}`;
    const key = districtCacheKey(path);
    const hit = await cachedResponse(key, 'HIT');
    if (hit) return hit;
    try {
        const res = await fetch(
            `${DISTRICT_UPSTREAM}/getGsonDB/point-query?lng=${lng}&lat=${lat}&year=${year}`,
            { headers: { 'User-Agent': WORKER_UA, Accept: 'application/json' } },
        );
        if (!res.ok) throw new Error(`upstream HTTP ${res.status}`);
        const payload = await res.json();
        if (payload?.status !== 'success' || !payload?.data) throw new Error('unexpected point payload');
        const response = jsonResponse(
            districtEnvelope(payload.data, 'ruiduobao-point', DISTRICT_POINT_TTL),
            200,
            { 'Cache-Control': `public, max-age=${DISTRICT_POINT_TTL}` },
        );
        putCache(key, response, ctx);
        return response;
    } catch (error) {
        return districtFailure(error?.message || error);
    }
}

// ── ESRI Wayback 瓦片版本探测 ────────────────────────────────────────────
// 浏览器直连 wayback-*.maptiles.arcgis.com 做 HEAD 会被 CORS 拦，且拿不到重定向后的最终
// release；按 Force_command §11，第三方请求统一由本 Worker 封装。固定白名单主机与路径
// 形态，绝不把用户输入当任意 URL 透传（SSRF）。
const WAYBACK_TILE_HOSTS = new Set([
    'wayback.maptiles.arcgis.com',
    'wayback-a.maptiles.arcgis.com',
    'wayback-b.maptiles.arcgis.com',
]);
const WAYBACK_TILE_PATH_RE =
    /^\/arcgis\/rest\/services\/World_Imagery\/WMTS\/1\.0\.0\/default028mm\/MapServer\/tile\/(\d{1,6})\/(\d{1,2})\/(\d{1,8})\/(\d{1,8})$/;
const WAYBACK_RESOLVE_TTL = 300;

/** 仅接受本系统目录生成的 Wayback 瓦片 URL；返回规范化 URL 与请求 release。 */
function parseWaybackTileUrl(raw) {
    let url;
    try {
        url = new URL(String(raw || ''));
    } catch {
        return null;
    }
    if (url.protocol !== 'https:' || !WAYBACK_TILE_HOSTS.has(url.hostname.toLowerCase())) return null;
    if (url.username || url.password || url.port) return null;
    const match = WAYBACK_TILE_PATH_RE.exec(url.pathname);
    if (!match) return null;
    return { url: url.toString(), release: match[1] };
}

/**
 * HEAD 探测瓦片最终跳转：ESRI 对未在快照中更新的瓦片会 301/302 到更早的 release，
 * 跳转目标即该瓦片在本快照中的实际「上线版本」。上游 404 也按 200 JSON 返回，
 * 由消费方展示「无可用瓦片信息」，避免把正常的缺瓦片误判成 Worker 故障。
 */
async function handleWaybackResolve(request, ctx) {
    const url = new URL(request.url);
    const parsed = parseWaybackTileUrl(url.searchParams.get('tile'));
    if (!parsed) {
        return jsonResponse(
            { ok: false, error: 'invalid tile url' },
            400,
            { 'Cache-Control': 'no-store' },
        );
    }
    // caches.default 的固定合成 key 不区分 query，必须把 tile 编进 key
    const key = new Request(
        `https://negiao-api.internal/api/wayback/resolve?tile=${encodeURIComponent(parsed.url)}`,
    );
    const hit = await cachedResponse(key, 'HIT');
    if (hit) return hit;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
        const upstream = await fetch(parsed.url, {
            method: 'HEAD',
            redirect: 'follow',
            headers: { 'User-Agent': WORKER_UA },
            signal: controller.signal,
        });
        const finalUrl = upstream.url || parsed.url;
        const finalMatch = WAYBACK_TILE_PATH_RE.exec(new URL(finalUrl).pathname);
        const data = {
            ok: upstream.ok,
            schemaVersion: 1,
            status: upstream.status,
            requestedRelease: parsed.release,
            finalUrl,
            release: finalMatch ? finalMatch[1] : null,
            fetchedAt: toBeijingIso(),
            cacheTtl: WAYBACK_RESOLVE_TTL,
            source: 'wayback.maptiles.arcgis.com',
            worker: WORKER_NAME,
        };
        const res = jsonResponse(data, 200, {
            'Cache-Control': `public, max-age=${WAYBACK_RESOLVE_TTL}`,
            'CDN-Cache-Control': `max-age=${WAYBACK_RESOLVE_TTL}`,
            'X-Cache-Status': 'MISS',
        });
        putCache(key, res, ctx);
        return res;
    } catch (error) {
        return jsonResponse(
            { ok: false, error: 'wayback probe failed', detail: String((error && error.message) || error) },
            502,
            { 'Cache-Control': 'no-store', 'X-Cache-Status': 'ERROR' },
        );
    } finally {
        clearTimeout(timer);
    }
}

export default {
    async fetch(request, env, ctx) {
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: corsHeaders() });
        }
        const url = new URL(request.url);
        if (request.method === 'GET' && url.pathname === '/api/stats') {
            return handleStats(request, env, ctx);
        }
        if (
            request.method === 'GET' &&
            (url.pathname === '/api/activity-graph.svg' || url.pathname === '/api/activity-graph')
        ) {
            return handleActivityGraphSvg(request, env, ctx);
        }
        if (request.method === 'GET' && (url.pathname === '/api/chart' || url.pathname === '/chart')) {
            return handleChart(request, env, ctx);
        }
        if (request.method === 'GET' && (url.pathname === '/api/51la' || url.pathname === '/api/51la/stats')) {
            return handle51laStats(request, env, ctx);
        }
        if (request.method === 'GET' && (url.pathname === '/api/snake' || url.pathname === '/api/snake-dark')) {
            return handleSnake(url.pathname.slice(5), request, env, ctx); // 'snake' / 'snake-dark'
        }
        if (request.method === 'GET' && url.pathname === '/api/district/tree') {
            return handleDistrictTree(url, ctx);
        }
        if (request.method === 'GET' && url.pathname === '/api/district/geojson') {
            return handleDistrictGeoJson(url, ctx);
        }
        if (request.method === 'GET' && url.pathname === '/api/district/search') {
            return handleDistrictSearch(url, ctx);
        }
        if (request.method === 'GET' && url.pathname === '/api/district/point') {
            return handleDistrictPoint(url, ctx);
        }
        if (request.method === 'GET' && url.pathname === '/api/wayback/resolve') {
            return handleWaybackResolve(request, ctx);
        }
        return jsonResponse(
            {
                error: 'Not found',
                usage: [
                    'GET /api/stats',
                    'GET /api/51la',
                    'GET /api/activity-graph.svg?username=NEGIAO',
                    'GET /api/chart',
                    'GET /api/snake',
                    'GET /api/snake-dark',
                    'GET /api/district/tree?level=provinces&year=2023',
                    'GET /api/district/geojson?code=510104022000',
                    'GET /api/district/search?keyword=锦江区',
                    'GET /api/district/point?lng=104.06&lat=30.67',
                    'GET /api/wayback/resolve?tile=<wayback-tile-url>',
                ],
            },
            404,
            { 'Cache-Control': 'no-store' },
        );
    },

    // 定时暖缓存（wrangler.toml crons = */15）。
    // 注意 cron 间隔（15min）**大于**缓存 TTL（stats 600s / 51la 300s）：
    // 它并不能让缓存"永远热"，只覆盖每个周期开头那 5~10 分钟；
    // 其余时间缓存已过期，由第一个请求同步回源（实测 ~54ms，用户无感）。
    // 也就是说 —— **数据新鲜度由 TTL 决定，与 cron 无关**；
    // 这里保留 cron 的实际价值只有两点：固定频率主动探一次上游是否可用（失败会打日志），
    // 以及让"刚好在 cron 后到访"的用户少等一次回源。
    async scheduled(_event, env, ctx) {
        ctx.waitUntil(
            (async () => {
                try {
                    const stats = await buildStats(env);
                    await caches.default.put(
                        statsCacheKey(),
                        jsonResponse(stats, 200, {
                            'Cache-Control': `public, max-age=${STATS_CACHE_TTL}`,
                            'X-Cache-Status': 'WARMED',
                        }),
                    );
                    // 顺带暖 51.la 访客数据：README 徽章与页面共用，避免冷启动首访慢
                    try {
                        const visitor = await build51laStats();
                        await caches.default.put(
                            la51CacheKey(),
                            jsonResponse(visitor, 200, {
                                'Cache-Control': `public, max-age=${LA51_CACHE_TTL}`,
                                'CDN-Cache-Control': `max-age=${LA51_CACHE_TTL}`,
                                'X-Cache-Status': 'WARMED',
                                'X-Data-Generated-At': visitor.meta.generatedAt,
                            }),
                        );
                    } catch (error) {
                        console.log(`scheduled warm 51la failed: ${(error && error.message) || error}`);
                    }
                } catch (error) {
                    console.log(`scheduled warm failed: ${(error && error.message) || error}`);
                }
            })(),
        );
    },
};
