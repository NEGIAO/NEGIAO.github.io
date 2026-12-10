// Bare /cesium-vfx -> /cesium-vfx/ (the proxied demo lives under the slash).
export async function onRequest() {
  return Response.redirect("/cesium-vfx/", 301);
}
