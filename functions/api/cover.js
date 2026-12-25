// 按链接取封面：只读页面里的 og:image（视频页拿到的就是视频封面，博文页拿到的就是首图），
// 不做「整页截图」那种兜底——那种又慢又不是封面。
// 放在仓库的 functions/api/cover.js（和 index.html 同一次部署上去）
// 前端：GET /api/cover?url=<链接> → { cover: "https://..." }，取不到就是空字符串。
//
// 为什么放在这里而不是浏览器里直接抓：浏览器有跨域限制，微博/抖音/B站都不让前端读他们的页面；
// 放在边缘函数里就没有这个问题，而且速度是本地直连（几百毫秒），不依赖第三方截图服务。

const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

function json(obj, status, maxAge) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {
      'content-type': 'application/json;charset=utf-8',
      'access-control-allow-origin': '*',
      'cache-control': 'public, max-age=' + (maxAge || 86400),
    },
  });
}

// 抓一段文本（超时、限长：网页动辄几百 KB，够找 meta 就行）
async function grab(url, ms) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms || 6000);
  try {
    const r = await fetch(url, {
      signal: ac.signal,
      redirect: 'follow',
      headers: {
        'user-agent': UA,
        accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9',
      },
    });
    if (!r.ok) return '';
    const t = await r.text();
    return t.length > 300000 ? t.slice(0, 300000) : t;
  } catch (e) {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

// 从 HTML 里找封面：og:image（两种属性顺序都算）→ twitter:image → image_src → itemprop=image
function pickCover(html) {
  if (!html) return '';
  const pats = [
    /<meta[^>]+(?:property|name)=["']og:image(?::url)?["'][^>]*content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']og:image(?::url)?["']/i,
    /<meta[^>]+name=["']twitter:image(?::src)?["'][^>]*content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]*name=["']twitter:image(?::src)?["']/i,
    /<link[^>]+rel=["']image_src["'][^>]*href=["']([^"']+)["']/i,
    /<meta[^>]+itemprop=["']image["'][^>]*content=["']([^"']+)["']/i,
  ];
  for (let i = 0; i < pats.length; i++) {
    const m = pats[i].exec(html);
    if (m && m[1]) return m[1].trim();
  }
  return '';
}

// 微博图床降质：large / orj1080 这类原图换成 360 宽，当封面完全够，也省流量
function lowPic(u) {
  return String(u || '').replace(
    /\/(large|orj1080|mw2000|bmiddle|thumb3000|mw690)\//,
    '/orj360/'
  );
}

export async function onRequest(context) {
  const { request } = context;
  const u = new URL(request.url);
  const target = (u.searchParams.get('url') || '').trim();

  if (!/^https?:\/\//i.test(target)) return json({ cover: '', err: 'bad url' }, 400);

  // 同一个链接只真抓一次：边缘缓存一天
  const cacheKey = new Request(u.origin + '/api/cover?url=' + encodeURIComponent(target), {
    method: 'GET',
  });
  try {
    const hit = await caches.default.match(cacheKey);
    if (hit) return hit;
  } catch (e) {
    /* 没有 Cache API 就用不着缓存，不影响正确性 */
  }

  let cover = '';

  // 1) 微博：走它的单条接口，能稳稳拿到首图（比解析页面可靠）
  const wb = /(?:weibo\.com\/\d+\/|weibo\.cn\/detail\/|weibo\.cn\/status\/)([0-9A-Za-z]{6,})/.exec(
    target
  );
  if (wb) {
    const t = await grab('https://m.weibo.cn/statuses/show?id=' + wb[1], 6000);
    if (t) {
      try {
        const d = JSON.parse(t).data;
        if (d) {
          const pi = d.page_info && d.page_info.page_pic && d.page_info.page_pic.url;
          const pics = d.pics || [];
          const p0 = pics[0];
          cover = pi || (p0 && ((p0.large && p0.large.url) || p0.url)) || '';
        }
      } catch (e) {}
    }
  }

  // 2) B站：接口里直接给了封面图
  if (!cover) {
    const bv = /\/video\/(BV[0-9A-Za-z]{10})/.exec(target);
    if (bv) {
      const t = await grab('https://api.bilibili.com/x/web-interface/view?bvid=' + bv[1], 6000);
      try {
        const j = JSON.parse(t);
        cover = (j && j.data && j.data.pic) || '';
      } catch (e) {}
    }
  }

  // 3) 其余（抖音、小红书、公众号、普通网页）：页面里的 og:image 就是视频封面 / 第一张图
  if (!cover) {
    let page = target;
    const dy = /(?:douyin\.com\/(?:video|note)\/|iesdouyin\.com\/share\/(?:video|note)\/)(\d{6,})/.exec(
      target
    );
    if (dy) page = 'https://www.iesdouyin.com/share/video/' + dy[1] + '/';
    const html = await grab(page, 7000);
    cover = pickCover(html);
    if (cover) {
      try {
        cover = new URL(cover, page).href;
      } catch (e) {}
    }
  }

  const res = json({ cover: cover ? lowPic(cover) : '' }, 200, 86400);
  try {
    context.waitUntil(caches.default.put(cacheKey, res.clone()));
  } catch (e) {}
  return res;
}
//（注：内容由AI生成）
