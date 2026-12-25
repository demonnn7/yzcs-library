// 按链接取封面（放在仓库里 functions/api/cover.js，和 index.html 一起部署）
//
// 前端：GET /api/cover?url=<链接>            → { cover: "https://…" }
//      GET /api/cover?url=<链接>&debug=1    → 多带 platform / tried / 抓到的页面长度，用来查为什么没取到
//
// 为什么必须放在这里：浏览器有跨域限制，微博 / 小红书 / B站 都不允许前端直接读他们的页面；
// 边缘函数是服务端抓取，没有跨域问题，也不依赖第三方截图服务。
// 拿到的一定是「视频封面」或「原帖第一张图」，不是整页截图。

const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const UA_PC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0 Safari/537.36';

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

// 抓一段文本：超时 + 限长（网页动辄几百 KB，够找 meta 就行）
async function grab(url, ms, cookie, ua) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms || 6000);
  try {
    const r = await fetch(url, {
      signal: ac.signal,
      redirect: 'follow',
      headers: {
        'user-agent': ua || UA,
        accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9',
        ...(cookie ? { cookie } : {}),
      },
    });
    if (!r.ok) return '';
    const t = await r.text();
    return t.length > 400000 ? t.slice(0, 400000) : t;
  } catch (e) {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

// 从 HTML 里找封面：og:image（两种属性顺序）→ twitter:image → image_src → itemprop=image
function pickCover(html) {
  if (!html) return '';
  const pats = [
    /<meta[^>]+(?:property|name)=["']og:image(?::url|:secure_url)?["'][^>]*content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']og:image(?::url|:secure_url)?["']/i,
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

// 页面里以 JSON 内嵌的图片列表（小红书/微博这类前端渲染的页面得从这里挖）
function pickFromState(html) {
  if (!html) return '';
  const pats = [
    // 小红书：imageList:[{url:"https://sns-img…"}] / 单图 note
    /"imageList"\s*:\s*\[\s*\{[^}]*?"url"\s*:\s*"([^"]+)"/i,
    /"image_list"\s*:\s*\[\s*\{[^}]*?"url"\s*:\s*"([^"]+)"/i,
    // 微博：pics:[{"pid":"…","url":"https://wx…"}]
    /"pics"\s*:\s*\[\s*\{[^}]*?"url"\s*:\s*"([^"]+)"/i,
    /"page_pic"\s*:\s*\{[^}]*?"url"\s*:\s*"([^"]+)"/i,
    // 通用兜底：第一张看起来像内容图的绝对地址
    /"(https?:\/\/[^"]*(?:sns-img|wx\d\.sinaimg|mmbiz\.qpic|doubanio)[^"]*)"/i,
  ];
  for (let i = 0; i < pats.length; i++) {
    const m = pats[i].exec(html);
    if (m && m[1]) return String(m[1]).replace(/\\\//g, '/');
  }
  return '';
}

// 微博图床降质：large / orj1080 这类原图换成 360 宽，当封面够用还省流量
function lowPic(u) {
  return String(u || '').replace(
    /\/(large|orj1080|mw2000|big|bmiddle|thumb3000|mw690|mw1024)\//,
    '/orj360/'
  );
}

function abs(u, base) {
  u = String(u || '').trim();
  if (!u) return '';
  if (u.startsWith('//')) u = 'https:' + u;
  if (u.startsWith('/')) {
    try {
      u = new URL(u, base).href;
    } catch (e) {}
  }
  return u;
}

// 微博的 visitor cookie：不种这个 cookie，m.weibo.cn 会 302 到验证页
async function visitorCookie() {
  try {
    const r = await fetch('https://passport.weibo.cn/visitor/visitor/a/genvisitor?cb=cb', {
      redirect: 'manual',
      headers: { 'user-agent': UA },
    });
    let sc = '';
    try {
      sc = r.headers.get('set-cookie') || '';
    } catch (e) {}
    let m = /SUB=([^;]+)/.exec(sc);
    if (m) return 'SUB=' + m[1];
    const body = await r.text();
    const tid = /"tid"\s*:\s*"([^"]+)"/.exec(body);
    if (!tid) return '';
    const r2 = await fetch(
      'https://passport.weibo.cn/visitor/visitor/a/genvisitor?cb=cb&tid=' + encodeURIComponent(tid[1]),
      { redirect: 'manual', headers: { 'user-agent': UA } }
    );
    try {
      sc = r2.headers.get('set-cookie') || '';
    } catch (e) {}
    m = /SUB=([^;]+)/.exec(sc);
    return m ? 'SUB=' + m[1] : '';
  } catch (e) {
    return '';
  }
}

function weiboFromJson(t) {
  if (!t) return '';
  try {
    const d = JSON.parse(t).data;
    if (!d) return '';
    const pi = d.page_info && d.page_info.page_pic && d.page_info.page_pic.url;
    const pics = (d.pics && d.pics.length ? d.pics : (d.retweeted_status && d.retweeted_status.pics) || []) || [];
    const p0 = pics[0];
    const p0u = p0 && ((p0.large && p0.large.url) || p0.url);
    return pi || p0u || '';
  } catch (e) {
    return '';
  }
}

export async function onRequest(context) {
  const { request } = context;
  const u = new URL(request.url);
  const target = (u.searchParams.get('url') || '').trim();
  const debug = u.searchParams.get('debug') === '1';

  if (!/^https?:\/\//i.test(target)) return json({ cover: '', err: 'bad url' }, 400);
  if (!/^https?:/i.test(u.protocol)) return json({ cover: '', err: 'bad origin' }, 400);

  const cacheKey = new Request(u.origin + '/api/cover?url=' + encodeURIComponent(target), {
    method: 'GET',
  });
  if (!debug) {
    try {
      const hit = await caches.default.match(cacheKey);
      if (hit) return hit;
    } catch (e) {}
  }

  let cover = '';
  let platform = 'generic';
  const tried = [];
  const mark = (s) => {
    tried.push(s);
  };

  const host = (() => {
    try {
      return new URL(target).hostname;
    } catch (e) {
      return '';
    }
  })();

  // ---------- 1) 微博：先走单条接口（拿原帖第一张图），不行再解析页面 ----------
  if (/weibo\.(com|cn)$/i.test(host) || /weibo\.cn$/i.test(host)) {
    platform = 'weibo';
    const mid =
      /(?:weibo\.com\/\d+\/|weibo\.cn\/detail\/|weibo\.cn\/status\/|weibo\.com\/detail\/)([0-9A-Za-z]{6,})/.exec(
        target
      );
    if (mid) {
      let t = await grab('https://m.weibo.cn/statuses/show?id=' + mid[1], 6000);
      cover = weiboFromJson(t);
      mark('api:' + (cover ? 'ok' : 'empty'));
      if (!cover) {
        const jar = await visitorCookie();
        mark('visitor:' + (jar ? 'ok' : 'no'));
        if (jar) {
          t = await grab('https://m.weibo.cn/statuses/show?id=' + mid[1], 6000, jar);
          cover = weiboFromJson(t);
          mark('api+cookie:' + (cover ? 'ok' : 'empty'));
          if (!cover) {
            const h = await grab('https://m.weibo.cn/detail/' + mid[1], 7000, jar);
            cover = pickCover(h) || pickFromState(h);
            mark('detail:' + (cover ? 'ok' : 'empty(' + (h ? h.length : 0) + ')'));
          }
        }
      }
    }
  }

  // ---------- 2) 豆瓣：PC 页有反爬，走移动站（og:image 就是海报/首图） ----------
  if (!cover && /douban\.com$/i.test(host)) {
    platform = 'douban';
    const sub = /douban\.com\/(?:movie\/)?subject\/(\d+)/.exec(target);
    const note = /douban\.com\/note\/(\d+)/.exec(target);
    const urls = [];
    if (sub) urls.push('https://m.douban.com/movie/subject/' + sub[1] + '/', 'https://movie.douban.com/subject/' + sub[1] + '/');
    else if (note) urls.push('https://m.douban.com/note/' + note[1] + '/');
    else urls.push(target);
    for (const it of urls) {
      const h = await grab(it, 7000, '', UA);
      cover = pickCover(h) || pickFromState(h);
      mark('page:' + (cover ? 'ok' : 'empty'));
      if (cover) break;
    }
  }

  // ---------- 3) 小红书：笔记页会把图片列表塞在页面状态里 ----------
  if (!cover && /xiaohongshu\.com$/i.test(host)) {
    platform = 'xhs';
    const idm = /(?:explore|discovery\/item|item)\/([0-9a-f]{16,})/i.exec(target);
    const urls = idm
      ? [
          'https://www.xiaohongshu.com/explore/' + idm[1],
          'https://www.xiaohongshu.com/discovery/item/' + idm[1],
        ]
      : [target];
    for (const it of urls) {
      const h = await grab(it, 7000, '', UA);
      cover = pickCover(h) || pickFromState(h);
      mark('page:' + (cover ? 'ok' : 'empty(' + (h ? h.length : 0) + ')'));
      if (cover) break;
    }
  }

  // ---------- 4) B站：接口直接给封面 ----------
  if (!cover && /bilibili\.com$/i.test(host)) {
    platform = 'bilibili';
    const bv = /\/video\/(BV[0-9A-Za-z]{10})/.exec(target);
    if (bv) {
      const t = await grab('https://api.bilibili.com/x/web-interface/view?bvid=' + bv[1], 6000);
      try {
        const j = JSON.parse(t);
        cover = (j && j.data && j.data.pic) || '';
      } catch (e) {}
      mark('api:' + (cover ? 'ok' : 'empty'));
    }
  }

  // ---------- 5) 抖音：分享页的 og:image 就是视频封面 ----------
  if (!cover) {
    const dy = /(?:douyin\.com\/(?:video|note)\/|iesdouyin\.com\/share\/(?:video|note)\/)(\d{6,})/.exec(
      target
    );
    if (dy) {
      platform = 'douyin';
      const h = await grab('https://www.iesdouyin.com/share/video/' + dy[1] + '/', 7000);
      cover = pickCover(h);
      mark('share:' + (cover ? 'ok' : 'empty(' + (h ? h.length : 0) + ')'));
    }
  }

  // ---------- 6) 其余 / 前面都没拿到：抓页面里的 og:image ----------
  if (!cover) {
    const h = await grab(target, 7000, '', host === 'mp.weixin.qq.com' ? UA_PC : UA);
    cover = pickCover(h) || pickFromState(h);
    mark('generic:' + (cover ? 'ok' : 'empty(' + (h ? h.length : 0) + ')'));
  }

  cover = abs(cover, target);
  // 微博图床的缩略参数不能丢（丢了反而 404），只在路径里替换尺寸
  if (platform === 'weibo') cover = lowPic(cover);

  const body = { cover: cover || '', platform };
  if (debug) body.tried = tried;
  const res = json(body, 200, 86400);
  if (!debug && cover) {
    try {
      context.waitUntil(caches.default.put(cacheKey, res.clone()));
    } catch (e) {}
  }
  return res;
}
