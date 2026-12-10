// Proxy www.negiao.cn/cesium-vfx/* to the cesium-vfx GitHub Pages deployment
// (negiao.github.io/cesium-vfx/), so the demo keeps its negiao.cn address.
// The GitHub Pages user-site CNAME that redirected this origin back to
// www.negiao.cn has been removed, so the origin serves the artifact directly.
export async function onRequest(context) {
  const url = new URL(context.request.url);
  const rest = url.pathname.replace(/^\/cesium-vfx\/?/, "");
  const target = `https://negiao.github.io/cesium-vfx/${rest}${url.search}`;
  const res = await fetch(target, {
    method: context.request.method,
    headers: context.request.headers,
    redirect: "manual",
    cf: { cacheEverything: true, cacheTtl: 3600 },
  });
  // Do not follow an upstream redirect back to ourselves (would loop while
  // GitHub is still dropping the old custom-domain redirect).
  if (res.status >= 300 && res.status < 400) {
    return new Response(`Upstream redirect: ${res.headers.get("location") || target}`, { status: 502 });
  }
  return new Response(res.body, { status: res.status, headers: res.headers });
}
