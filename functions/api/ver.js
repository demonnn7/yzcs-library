// 版本探针：给已经打开的页面一个「现在线上是哪个版本」的极短回答
// 放在仓库的 functions/api/ver.js（和 index.html 同一次部署上去）
// 前端每 90 秒（以及切回标签页时）GET /api/ver，只收几十字节。版本没变就什么都不做。
//
// Cloudflare Pages 的 HTML 响应既没有 ETag 也没有 Content-Length（transfer-encoding: chunked），
// 所以不能靠“比对文件头”判断有没有新版，只能由这个函数在服务端算一个短指纹。

async function fingerprint(text) {
  // FNV-1a：够短、够快，只用来判断“变没变”，不需要抗碰撞
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36) + '-' + text.length;
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const origin = url.origin;

  // 边缘缓存 60 秒：这段时间内所有人的探测都命中同一份结果，
  // 部署后最多 60 秒 + 前端一个探测周期就能被发现，函数调用次数也压得很低。
  const cacheKey = new Request(origin + '/api/ver', { method: 'GET' });
  try {
    const hit = await caches.default.match(cacheKey);
    if (hit) return hit;
  } catch (e) { /* 没有 Cache API 就算了，不影响正确性 */ }

  let v = '';
  // 首选：Pages 部署时注入的提交号（有的话一次网络请求都不用发）
  if (env && (env.CF_PAGES_COMMIT_SHA || env.CF_PAGES_BRANCH)) {
    v = String(env.CF_PAGES_COMMIT_SHA || '') + '@' + String(env.CF_PAGES_BRANCH || '');
  }
  if (!v) {
    // 退路：取一次首页原文算指纹（加时间戳绕开内部缓存，确保拿到最新部署）
    try {
      const r = await fetch(origin + '/index.html?_v=' + Date.now(), { cf: { cacheTtl: 0 } });
      const t = await r.text();
      v = await fingerprint(t);
    } catch (e) {
      v = 'err';
    }
  }

  const res = new Response(JSON.stringify({ v }), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=60',
      'access-control-allow-origin': '*'
    }
  });

  try { context.waitUntil(caches.default.put(cacheKey, res.clone())); } catch (e) {}
  return res;
}
//（注：内容由AI生成）
