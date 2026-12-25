// 按链接取封面（放在仓库里 functions/api/cover.js，和 index.html 一起部署）
//
// 前端：POST /api/cover   body: {"url":"<链接>","ck":"<微博 cookie，可选，只在本机临时覆盖>"}
//      GET  /api/cover?probe=1                 → 云端有没有配微博 cookie（设置页用来显示状态）
//      GET  /api/cover?url=<链接>[&ck=<微博 cookie>][&debug=1]
//      → { cover: "https://…", platform, tried? }
//
// 为什么必须放在这里：浏览器有跨域限制，微博 / 小红书 / B站 都不允许前端直接读他们的页面；
// 边缘函数是服务端抓取，没有跨域问题，也不依赖第三方截图服务。
// 拿到的是「视频封面」或「原帖第一张图」，不是整页截图。

const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const UA_PC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0 Safari/537.36';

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

/* ---------- 借 Supabase 的服务器去抓网页 ----------
   B站和小红书对 Cloudflare 的出口 IP 做了单独处理：
     B站     → 接口直接 {"code":-412,"message":"request was banned"}，换 UA 无效
     小红书  → 只给 10KB 壳页（正常 80KB+，数据在 __INITIAL_STATE__ 里）
   Supabase 的服务器走另一个出口，能拿到正常内容。两条通道，谁通用谁：
     ① Edge Function  cover-get（推荐，同步 fetch，最可靠）
     ② 数据库 RPC     cp_http_get（pg_net；有的项目后台进程不起，只作兜底）
   两条都没部署就返回 null，静默降级成本地直连。 */
const SB_URL = 'https://vwpegvacbvrdfkcldyuh.supabase.co';
const SB_KEY = 'sb_publishable_0UyEOd81rjua16WpqPNmZg_lem9KImh';

async function edgeGet(target, ua) {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 28000);
    let r;
    try {
      r = await fetch(
        SB_URL +
          '/functions/v1/cover-get?url=' +
          encodeURIComponent(target) +
          '&ua=' +
          encodeURIComponent(ua || 'okhttp/4.9.0'),
        {
          signal: ac.signal,
          headers: { apikey: SB_KEY, authorization: 'Bearer ' + SB_KEY },
        }
      );
    } finally {
      clearTimeout(timer);
    }
    if (!r.ok) {
      console.log('[edgeGet] http', r.status);
      return null;
    }
    const j = await r.json();
    if (!j || !j.ok) {
      console.log('[edgeGet] notok', JSON.stringify(j && { ok: j.ok, err: j.err }).slice(0, 200));
      return null;
    }
    return { body: String(j.body || ''), status: j.status || 0 };
  } catch (e) {
    console.log('[edgeGet] throw', String((e && e.message) || e));
    return null;
  }
}

async function rpcGet(target, ua) {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 12000);
    let r;
    try {
      r = await fetch(SB_URL + '/rest/v1/rpc/cp_http_get', {
        method: 'POST',
        signal: ac.signal,
        headers: {
          'content-type': 'application/json',
          apikey: SB_KEY,
          authorization: 'Bearer ' + SB_KEY,
        },
        body: JSON.stringify({ target: target, ua: ua || 'okhttp/4.9.0' }),
      });
    } finally {
      clearTimeout(timer);
    }
    if (!r.ok) return null;
    const j = await r.json();
    if (!j || !j.ok) return null;
    return { body: String(j.body || ''), status: j.status || 0 };
  } catch (e) {
    return null;
  }
}

async function sbGet(target, ua) {
  /* 只走 Edge Function。数据库 pg_net 那条路在当前项目里后台进程不起
     （net.http_request_queue 永远是空的），试它只会白等 8 秒，所以不用。
 */
  return await edgeGet(target, ua);
}

async function grabFull(url, ms, cookie, ua, extra) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms || 6000);
  try {
    const r = await fetch(url, {
      signal: ac.signal,
      redirect: 'follow',
      headers: {
        accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'accept-language': 'zh-CN,zh;q=0.9',
        /* ua 传 null 表示「一个 UA 头都不发」，有些站只按 UA 拦，这样能混过去 */
        ...(ua === null ? {} : { 'user-agent': ua || UA }),
        ...(cookie ? { cookie } : {}),
        ...(extra || {}),
      },
    });
    let sc = [];
    try {
      sc =
        typeof r.headers.getSetCookie === 'function'
          ? r.headers.getSetCookie()
          : r.headers.get('set-cookie')
            ? [r.headers.get('set-cookie')]
            : [];
    } catch (e) {}
    const txt = await r.text();
    const t = txt.length > 400000 ? txt.slice(0, 400000) : txt;
    /* 非 2xx 时 t 留空（调用方按「没拿到」处理），但状态码和开头 300 字留着，方便 debug 查原因 */
    return { t: r.ok ? t : '', sc: sc || [], st: r.status, raw: r.ok ? '' : t.slice(0, 300) };
  } catch (e) {
    return { t: '', sc: [], st: 0, raw: String((e && e.message) || e).slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

async function grab(url, ms, cookie, ua, extra) {
  const r = await grabFull(url, ms, cookie, ua, extra);
  return r.t;
}

/* 云端微博 cookie：优先 KV（会被自动续期覆盖），其次环境变量 WB_COOKIE。
   两者都是服务端私有 —— 所有设备、所有访客共用，不进前端、不进数据库。 */
/* 实测：m.weibo.cn 的详情页只要请求头里带了 SUB=…（哪怕不是真登录态），
   就不会被 visitor 拦截，会直接吐移动版 SSR 页面 —— 公开微博的图都能拿到。
   所以默认就带这个占位 cookie，用户什么都不用配；配了真 cookie 就用真的（能看仅粉丝可见）。 */
const GUEST_CK = 'SUB=_2A25cpsite';

async function getCookie(env) {
  try {
    if (env && env.CP_KV) {
      const v = await env.CP_KV.get('wb_cookie');
      if (v) return String(v);
    }
  } catch (e) {}
  if (env && env.WB_COOKIE) return String(env.WB_COOKIE);
  return '';
}

async function saveCookie(env, c) {
  if (!c) return;
  try {
    if (env && env.CP_KV) await env.CP_KV.put('wb_cookie', c);
  } catch (e) {}
}

/* 微博每次请求都会回一串 set-cookie（SUB 的过期时间在滑动刷新），
   把新的并进去写回 KV —— 只要站点还在被用，cookie 就不会自己到期 */
function cookieMerge(cur, sc) {
  if (!sc || !sc.length) return '';
  const map = {};
  String(cur || '')
    .split(/;\s*/)
    .forEach(function (kv) {
      const i = kv.indexOf('=');
      if (i > 0) map[kv.slice(0, i).trim()] = kv.slice(i + 1).trim();
    });
  let changed = false;
  for (const line of sc) {
    const first = String(line).split(';')[0];
    const i = first.indexOf('=');
    if (i < 1) continue;
    const k = first.slice(0, i).trim();
    const v = first.slice(i + 1).trim();
    if (!k || !v || /^(max-age|expires|path|domain|secure|httponly|samesite)$/i.test(k)) continue;
    if (v.length > 400) continue;
    if (map[k] !== v) {
      map[k] = v;
      changed = true;
    }
  }
  if (!changed) return '';
  return Object.keys(map)
    .map((k) => k + '=' + map[k])
    .join('; ');
}

// 明显不是内容图的（脚本 / 头像 / logo / 图标），别拿来当封面
function junk(u) {
  u = String(u || '');
  if (!u) return true;
  if (/\.js(\?|$)/i.test(u)) return true;
  if (/passport\.sinaimg\.cn\/js/i.test(u)) return true;
  if (/(logo|avatar|icon|sprite|placeholder|blank|qrcode|loading)/i.test(u)) return true;
  if (/\/(js|css|static)\//i.test(u)) return true;
  return false;
}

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
    const g = new RegExp(pats[i].source, 'gi');
    let m;
    while ((m = g.exec(html))) {
      const v = String(m[1] || '').trim();
      if (v && !junk(v)) return v;
    }
  }
  return '';
}

function pickFromState(html) {
  if (!html) return '';
  const pats = [
    /"imageList"\s*:\s*\[\s*\{[^}]*?"url"\s*:\s*"([^"]+)"/i,
    /"image_list"\s*:\s*\[\s*\{[^}]*?"url"\s*:\s*"([^"]+)"/i,
    /"pics"\s*:\s*\[\s*\{[^}]*?"url"\s*:\s*"([^"]+)"/i,
    /"page_pic"\s*:\s*\{[^}]*?"url"\s*:\s*"([^"]+)"/i,
    /"(https?:\/\/[^"]*(?:sns-img|sinaimg|mmbiz\.qpic|doubanio|hdslb)[^"]*)"/i,
  ];
  for (let i = 0; i < pats.length; i++) {
    const g = new RegExp(pats[i].source, 'gi');
    let m;
    while ((m = g.exec(html))) {
      const v = String(m[1] || '').replace(/\\\//g, '/').trim();
      if (v && !junk(v)) return v;
    }
  }
  return '';
}

/* 微博详情页（m.weibo.cn/detail/<mid>）里同时有：正文图 pics、视频封面 page_info.page_pic、
   以及「超话卡片」自带的 page_pic（那是超话头像，取错了就是一张莫名其妙的方图）。
   所以这里按优先级自己挑，不用通用规则。 */
/* 头像 / 超话 logo 的识别：微博详情页里到处都是这类图，
   以前空 pics 数组后面的 300 字里正好有作者头像的 large.url，就被当成封面了 */
function avatarLike(u) {
  u = String(u || '');
  if (!u) return false;
  if (/\/crop\.\d+\.\d+\.\d+\.\d+\.\d+\//i.test(u)) return true;   /* 头像裁剪地址 */
  if (/\/avatar\//i.test(u)) return true;
  if (/timeline_card_small_super|super_default/i.test(u)) return true;
  if (/\/thumb150\/|\/thumbnail\//i.test(u)) return true;
  return false;
}

function weiboHtmlCover(html) {
  if (!html) return '';
  /* 视频微博：封面在 page_info.page_pic，必须排在正文图之前 —— 视频贴的 pics 是空数组，
     直接套 pics 正则会跨到旁边的作者头像上（用户之前看到的「封面变头像」就是这么来的） */
  let m = /"page_info"\s*:\s*\{[\s\S]{0,1500}?"page_pic"\s*:\s*\{[\s\S]{0,240}?"url"\s*:\s*"([^"]+)"/.exec(html);
  if (!m) m = /"type"\s*:\s*"video"[\s\S]{0,1500}?"page_pic"\s*:\s*\{[\s\S]{0,240}?"url"\s*:\s*"([^"]+)"/.exec(html);
  if (m && !avatarLike(m[1]) && !junk(m[1])) return m[1];

  /* 正文图：数组必须真的非空（\[\s*\{），否则会匹配到空数组后面的其他 large.url */
  m = /"pics"\s*:\s*\[\s*\{[\s\S]{0,400}?"large"\s*:\s*\{[\s\S]{0,200}?"url"\s*:\s*"([^"]+)"/.exec(html);
  if (m && !avatarLike(m[1])) return m[1];
  m = /"pics"\s*:\s*\[\s*\{[\s\S]{0,400}?"url"\s*:\s*"([^"]+)"/.exec(html);
  if (m && !avatarLike(m[1])) return m[1];

  /* 最后一步：全页找 sinaimg，但跳过头像 / 超话 logo */
  const re = /(https?:\/\/(?:wx|wx\d|tvax\d?|ww\d)\.sinaimg\.cn\/[^"'\s\\]+?\.(?:jpg|jpeg|png|webp))/g;
  let mm;
  while ((mm = re.exec(html))) {
    const u = mm[1];
    if (junk(u) || avatarLike(u)) continue;
    return u;
  }
  return '';
}

// 微博图床降质：large / orj1080 等原图换 690 宽
// （以前换 orj360，只有 360 宽，时间线大图里放大就糊；mw690 约 120KB，清晰度和流量平衡）
function lowPic(u) {
  u = String(u || '');
  /* 小红书图床默认给的是 w/240 的小预览（15KB，看不清），抬到 720 宽、q/80 约 80KB，
     既能当封面看清，又不吃 R2 空间。H5_DTL 那个 !rnh5jpg 原图地址实测 503，不能用。 */
  if (/rednotecdn|xhscdn\.com|sns-webpic/i.test(u)) {
    if (/imageView2/i.test(u)) return u.replace(/\/w\/\d+/, '/w/720').replace(/\/q\/\d+/, '/q/80');
    return u + (u.indexOf('?') >= 0 ? '&' : '?') + 'imageView2/2/w/720/format/jpg/q/80';
  }
  /* 微博动图：mw690 / large 给的是原始 gif，动辄 10MB（实测 10,691,334 字节），
     既存不进 R2（4MB 上限）也会把卡片拖死。orj360 这条新浪会自动给静态 JPEG
     首帧（实测 19,378 字节、content-type: image/jpeg），当封面正合适。 */
  if (/\.gif(\?|$)/i.test(u)) {
    return u.replace(
      /\/(large|orj1080|orj360|mw2000|mw1024|big|bmiddle|thumb3000|thumbnail|thumb150|small|mw690)\//,
      '/orj360/'
    );
  }
  return u.replace(
    /\/(large|orj1080|orj360|mw2000|mw1024|big|bmiddle|thumb3000|thumbnail|thumb150|small)\//,
    '/mw690/'
  );
}

// B站封面：接口给的是 http://，https 站点里会被当混合内容拦掉 → 必须升 https
// 再加尺寸后缀省流量（hdslb 支持 @480w_270h_1c；页面给的是 @1200w_630h，要先去掉再加）
function biliPic(u) {
  let v = String(u || '').trim();
  if (!v) return '';
  if (v.startsWith('//')) v = 'https:' + v;
  v = v.replace(/^http:\/\//i, 'https://');
  if (/hdslb\.com/i.test(v)) v = v.replace(/@[0-9a-zA-Z_]+$/, '') + '@480w_270h_1c';
  return v;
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
  /* 页面里的图地址常被转义成 &amp;，不还原会当成参数名带上，图就 403 */
  u = u.replace(/&amp;/g, '&').replace(/\\u0026/gi, '&');
  /* 全站是 https：http 图会被浏览器拦，统一升级；真只支持 http 的图前端还会用图床代理兜一次 */
  return u.replace(/^http:\/\//i, 'https://');
}

function weiboFromJson(t) {
  if (!t) return '';
  try {
    const o = JSON.parse(t);
    const d = o.data || o;
    if (!d || typeof d !== 'object') return '';
    const pi = d.page_info && d.page_info.page_pic && d.page_info.page_pic.url;
    const pics =
      (d.pics && d.pics.length ? d.pics : (d.retweeted_status && d.retweeted_status.pics) || []) || [];
    const p0 = pics[0];
    const p0u = p0 && ((p0.large && p0.large.url) || p0.url);
    return pi || p0u || '';
  } catch (e) {
    return '';
  }
}

// B站接口不带 cookie 会被风控挡（HTTP 412，返回一页 412 提示），
// 随便给个 buvid3 + Referer 就能过，不需要登录
function buvid() {
  const h = '0123456789ABCDEF';
  let s = '';
  for (let i = 0; i < 32; i++) s += h[Math.floor(Math.random() * 16)];
  const dash = s.slice(0, 8) + '-' + s.slice(8, 12) + '-4' + s.slice(13, 16) + '-9' +
    s.slice(17, 20) + '-' + s.slice(20, 32);
  return 'buvid3=' + dash + 'infoc';
}

/* 小红书：分享链跟到长链后，页面里是没有 og:image 的（那是站方占位图），
   但 window.__INITIAL_STATE__ 里带着笔记数据 —— "imageList":[{"urlDefault":"http:\u002F\u002Fsns-webpic...}。
   注意：笔记被删 / 链接失效时返回的是「你访问的页面不见了」，那种页面里也有推荐流的 imageList，必须先排掉。 */
/* 小红书还看这几个头（少一个就给你 200 但只有 38KB 的壳页），照着真浏览器的补齐 */
const XHS_H = {
  'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
  'sec-ch-ua-platform': '"macOS"',
  'sec-ch-ua-mobile': '?0',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'sec-fetch-user': '?1',
  referer: 'https://www.xiaohongshu.com/',
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'upgrade-insecure-requests': '1',
};

function xhsCover(html) {
  if (!html) return '';
  const tm = /<title>([^<]*)/.exec(html);
  if (tm && /不见了|出错了|错误/.test(tm[1])) return '';
  const i = html.indexOf('"imageList"');
  if (i < 0) return '';
  const seg = html.slice(Math.max(0, i - 200), i + 9000);
  /* 移动页：infoList 里按 imageScene 分「H5_DTL 大图 / H5_PRV 预览」；PC 页是 urlDefault */
  let m = /"imageScene"\s*:\s*"H5_PRV"[\s\S]{0,220}?"url"\s*:\s*"([^"]+)"/.exec(seg);
  if (!m) m = /"imageScene"\s*:\s*"H5_DTL"[\s\S]{0,220}?"url"\s*:\s*"([^"]+)"/.exec(seg);
  if (!m) m = /"urlDefault"\s*:\s*"([^"]+)"/.exec(seg);
  if (!m) m = /"infoList"\s*:\s*\[\s*\{[\s\S]{0,220}?"url"\s*:\s*"([^"]+)"/.exec(seg);
  return m ? unJsonUrl(m[1]) : '';
}

/* 抖音分享页（iesdouyin.com/share/video/<id>/?from_ssr=1）是服务端渲染的，
   封面在 JSON 里，而且斜杠被转义成 \u002F —— 必须还原才能用 */
function unJsonUrl(u) {
  return String(u || '')
    .replace(/\\u002F/gi, '/')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .replace(/&amp;/g, '&');
}

function douyinCover(html) {
  if (!html) return '';
  let m = /"cover"\s*:\s*\{[^}]*?"url_list"\s*:\s*\[\s*"([^"]+)"/.exec(html);
  if (!m) m = /"url_list"\s*:\s*\[\s*"(https?:[^"]*douyinpic[^"]*)"/.exec(html);
  if (!m) m = /"(https?:[^"]*(?:douyinpic|byteimg)[^"]*)"/.exec(html);
  return m ? unJsonUrl(m[1]) : '';
}

/* 这些图床给的是「带签名的临时地址」（抖音 ~14 天、豆瓣 sa_cv），
   直接存进数据库过一阵就变成裂图 —— 必须落到自己的 R2 换一个永久地址。
   没配 R2（MEDIA / PUBLIC_BASE）时就只能先用原图。 */
function mayExpire(u) {
  return /x-expires|x-signature|sa_cv=|Expires=|ssig=|KID=imgbed|wssecret/i.test(String(u || ''));
}

function extOf(ct) {
  ct = String(ct || '').toLowerCase();
  if (ct.indexOf('webp') >= 0) return 'webp';
  if (ct.indexOf('png') >= 0) return 'png';
  if (ct.indexOf('gif') >= 0) return 'gif';
  return 'jpg';
}

/* 图床普遍校验 referer：带错了直接 403（小红书的图带抖音 referer 就是 403） */
function refFor(u) {
  if (/xhscdn\.com/i.test(u)) return 'https://www.xiaohongshu.com/';
  if (/douyinpic|byteimg/i.test(u)) return 'https://www.douyin.com/';
  if (/doubanio/i.test(u)) return 'https://www.douban.com/';
  /* B站图床反过来：带 referer 就 403，必须不带（实测空 referer 200） */
  if (/hdslb\.com/i.test(u)) return '';
  if (/sinaimg\.cn/i.test(u)) return 'https://weibo.com/';
  try {
    return new URL(u).origin + '/';
  } catch (e) {
    return '';
  }
}

async function sha1hex(str) {
  try {
    const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(str));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch (e) {
    return String(str.length) + '-' + String(Date.now());
  }
}

async function persist(env, u, force) {
  if (!u || (!force && !mayExpire(u))) return u;
  if (!env || !env.MEDIA || !env.PUBLIC_BASE) return u;
  const base = String(u).split('?')[0];
  const key = 'covers/' + (await sha1hex(base)).slice(0, 24);
  const pub = String(env.PUBLIC_BASE).replace(/\/+$/, '');
  try {
    /* 对象名不带扩展名（类型写在 httpMetadata 里），这样 head 才能命中，不必重复下载 */
    const head = await env.MEDIA.head(key).catch(() => null);
    if (head) return pub + '/' + key;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 8000);
    let r;
    try {
      const hh = { 'user-agent': UA_PC };
      const rf = refFor(u);
      if (rf) hh.referer = rf;
      r = await fetch(u, { signal: ac.signal, headers: hh });
    } finally {
      clearTimeout(timer);
    }
    if (!r || !r.ok) return u;
    const buf = await r.arrayBuffer();
    if (!buf || buf.byteLength < 800 || buf.byteLength > 4 * 1024 * 1024) return u;
    const ct = r.headers.get('content-type') || 'image/jpeg';
    if (!/^image\//i.test(ct)) return u;
    await env.MEDIA.put(key, buf, { httpMetadata: { contentType: ct } });
    return pub + '/' + key;
  } catch (e) {
    return u;
  }
}

// b23.tv / bili2233.cn 短链：先跟一次重定向拿到真地址，再从里面取 BV 号
async function expandShort(target) {
  try {
    const r = await fetch(target, { redirect: 'follow', headers: { 'user-agent': UA } });
    return r.url || target;
  } catch (e) {
    return target;
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const u = new URL(request.url);
  let target = (u.searchParams.get('url') || '').trim();
  let ck = (u.searchParams.get('ck') || '').trim();
  let saveT = (u.searchParams.get('save') || '').trim();
  const debug = u.searchParams.get('debug') === '1';

  if (request.method === 'POST') {
    try {
      const b = await request.json();
      if (b && b.url) target = String(b.url).trim();
      if (b && b.ck) ck = String(b.ck).trim();
      if (b && b.save) saveT = String(b.save).trim();
    } catch (e) {}
  }

  /* 前端自己取到的图（B站封面是浏览器用自己的 IP 通过 JSONP 拿的）交回来存 R2，
     换个永久地址 —— B站图床 i*.hdslb.com 带 referer 会 403，存进来才不会裂 */
  if (saveT) {
    if (!/^https?:\/\//i.test(saveT)) return json({ cover: '', err: 'bad save' }, 400);
    const perm = await persist(env, saveT, true);
    return json({ cover: perm || '' }, 200, 86400);
  }
  /* 设置页用它显示「云端微博 cookie 配没配」 */
  if (u.searchParams.get('probe') === '1') {
    let kvCk = '';
    try {
      if (env && env.CP_KV) kvCk = (await env.CP_KV.get('wb_cookie')) || '';
    } catch (e) {}
    const envCk = env && env.WB_COOKIE ? String(env.WB_COOKIE) : '';
    return json(
      {
        probe: true,
        weibo: { configured: !!(kvCk || envCk), hasKV: !!(env && env.CP_KV), fromKV: !!kvCk },
      },
      200,
      0
    );
  }
  /* 诊断用：?raw=<任意地址>&ua=<UA 或 none> —— 直接返回这一步的状态码和响应开头，
     用来分辨「被 UA 拦（412）」还是「网段被拦（0 / 超时）」。平时不会用到。 */
  const rawT = u.searchParams.get('raw');
  if (rawT) {
    if (!/^https?:\/\//i.test(rawT)) return json({ err: 'bad raw' }, 400);
    const uaP = u.searchParams.get('ua');
    const useUa = uaP === 'none' ? null : uaP || 'okhttp/4.9.0';
    const t0 = Date.now();
    const rr = await grabFull(rawT, 10000, '', useUa, { accept: '*/*' });
    return json(
      {
        status: rr.st,
        len: (rr.t || '').length,
        head: (rr.t ? rr.t : rr.raw || '').slice(0, 240),
        ua: useUa === null ? '(none)' : useUa,
        ms: Date.now() - t0,
      },
      200,
      0
    );
  }

  if (!/^https?:\/\//i.test(target)) return json({ cover: '', err: 'bad url' }, 400);

  /* 带 cookie 的结果不进公共缓存（每个人 cookie 不一样）；v= 是缓存版本号，
     改了取图逻辑就 +1，让旧的缓存结果立刻作废，不用等 24 小时自然过期 */
  const cacheKey = new Request(u.origin + '/api/cover?v=4&url=' + encodeURIComponent(target), {
    method: 'GET',
  });
  if (!debug && !ck) {
    try {
      const hit = await caches.default.match(cacheKey);
      if (hit) return hit;
    } catch (e) {}
  }

  let cover = '';
  let platform = 'generic';
  let forceR2 = false;
  const tried = [];
  const raws = [];
  const mark = (s) => tried.push(s);

  let host = '';
  try {
    host = new URL(target).hostname;
  } catch (e) {}

  // ---------- 1) B站（含 b23.tv 短链 / av 号） ----------
  /* 最大的坑：B站是**按 UA 拦**的，跟 IP 关系不大（实测同一台机器、同一 IP：
     Chrome / Safari / Googlebot 的 UA 一律回 HTTP 412 空页，换 okhttp / Dalvik 这类
     非浏览器 UA 立刻 200 并有完整 JSON）。所以这里绝不能带浏览器 UA。 */
  if (/bilibili\.com$|b23\.tv$|bili2233\.cn$/i.test(host)) {
    platform = 'bilibili';
    let real = target;
    if (/b23\.tv$|bili2233\.cn$/i.test(host)) {
      real = await expandShort(target);
      mark('short:' + (real !== target ? 'ok' : 'same'));
    }
    const bv = /(BV[0-9A-Za-z]{10})/.exec(real);
    const av = /\/video\/av(\d+)/i.exec(real);
    const vid = bv ? bv[1] : av ? 'av' + av[1] : '';
    if (vid) {
      const api = bv
        ? 'https://api.bilibili.com/x/web-interface/view?bvid=' + bv[1]
        : 'https://api.bilibili.com/x/web-interface/view?aid=' + av[1];
      const appApi = bv
        ? 'https://app.bilibili.com/x/v2/view?bvid=' + bv[1]
        : 'https://app.bilibili.com/x/v2/view?aid=' + av[1];
      /* Cloudflare 的出口被 B站按网段整段封了（-412 request was banned，换 UA 无效），
         所以先让 Supabase 数据库去取 —— 它出口不同，能拿到，而且只有一次请求，最快。
         数据库那条路不通（没跑 SQL / pg_net 不可用）才回头试边缘直连。 */
      const sr = await sbGet(api, 'okhttp/4.9.0');
      if (sr && sr.body) {
        try {
          const j = JSON.parse(sr.body);
          cover = (j && j.data && j.data.pic) || '';
        } catch (e) {}
      }
      mark('sb:' + (cover ? 'ok' : sr ? 'no' : 'unavail'));

      /* 兜底：边缘直连的四条组合（换 UA、带 buvid3、不发 UA、App 网关）。
         每条都把状态码记下来，debug 里一眼能看出到底是被 UA 拦还是被网段拦。 */
      const plan = [
        ['api1', api, 'okhttp/4.9.0', ''],
        ['api2', api, 'okhttp/4.9.0', buvid()],
        ['api3', api, null, ''],
        ['api4', appApi, 'okhttp/4.9.0', ''],
      ];
      for (const it of plan) {
        if (cover) break;
        const rr = await grabFull(it[1], 7000, it[3], it[2], {
          accept: 'application/json, text/plain, */*',
        });
        try {
          const j = JSON.parse(rr.t);
          cover = (j && j.data && j.data.pic) || '';
        } catch (e) {}
        mark(it[0] + ':' + (cover ? 'ok' : 's' + rr.st + '/' + (rr.t ? rr.t.length : 0)));
        if (!cover && debug && rr.raw) raws.push(it[0] + '|' + rr.st + '|' + rr.raw.slice(0, 90));
      }
      /* 接口实在不行再看一眼移动版页面（这条路上限不高，纯兜底） */
      if (!cover) {
        const mh = await grab('https://m.bilibili.com/video/' + vid, 6000, '', UA, {
          referer: 'https://m.bilibili.com/',
        });
        cover = pickCover(mh) || pickFromState(mh);
        mark('mv:' + (cover ? 'ok' : 'empty(' + (mh ? mh.length : 0) + ')'));
      }
    }
    if (!cover) {
      const out = { cover: '', platform: 'bilibili', need: 'bili_fail' };
      if (vid) out.bvid = vid;   /* 前端拿这个号去调 Supabase 里的 cp_bili_cover 兜底 */
      if (debug) {
        out.tried = tried;
        if (raws.length) out.raws = raws;
      }
      return json(out, 200, 600);
    }
  }

  // ---------- 2) 微博：单条要 cookie 才看得到，有 ck 就用 ----------
  let serverCk = '';
  if (!cover && /weibo\.(com|cn)$/i.test(host)) {
    platform = 'weibo';
    serverCk = await getCookie(env);
    const useCk = ck || serverCk || GUEST_CK;
    const mid = /(?:weibo\.com\/\d+\/|weibo\.cn\/detail\/|weibo\.cn\/status\/|weibo\.com\/detail\/)([0-9A-Za-z]{6,})/.exec(
      target
    );
    if (mid) {
      const apis = [];
      /* 只有拿到真登录态才值得走 JSON 接口；占位 cookie 打接口是白打（只会返回 visitor 页） */
      if (ck || serverCk) {
        apis.push('https://weibo.com/ajax/statuses/show?id=' + mid[1]);
        apis.push('https://m.weibo.cn/statuses/show?id=' + mid[1]);
        apis.push('https://m.weibo.cn/api/statuses/show?id=' + mid[1]);
      }
      for (const a of apis) {
        const r = await grabFull(a, 6000, useCk, '', null);
        cover = weiboFromJson(r.t) || pickFromState(r.t);
        mark('api' + (useCk ? '+ck' : '') + ':' + (cover ? 'ok' : 'empty'));
        /* 只把服务端自己那份 cookie 的续期结果写回去，别把用户本机的临时 cookie 存进 KV */
        if (r.sc && r.sc.length && useCk === serverCk && serverCk) {
          const merged = cookieMerge(serverCk, r.sc);
          if (merged) await saveCookie(env, merged);
        }
        if (cover) break;
      }
      /* 没有 cookie 时别硬试一堆入口（全是 visitor / 登录页，白等好几秒），直接告诉前端要 cookie */
      if (!cover && useCk) {
        const r2 = await grabFull('https://m.weibo.cn/detail/' + mid[1], 7000, useCk, '', null);
        cover = weiboHtmlCover(r2.t) || pickCover(r2.t);
        mark('detail2:' + (cover ? 'ok' : 'empty'));
        mark('detail:' + (cover ? 'ok' : 'empty(' + (r2.t ? r2.t.length : 0) + ')'));
        if (r2.sc && r2.sc.length && useCk === serverCk && serverCk) {
          const merged2 = cookieMerge(serverCk, r2.sc);
          if (merged2) await saveCookie(env, merged2);
        }
      }
    }
  }

  if (!cover && platform === 'xhs') {
    return json({ cover: '', platform: 'xhs', need: 'xhs_login' }, 200, 600);
  }
  if (!cover && platform === 'douyin') {
    return json({ cover: '', platform: 'douyin', need: 'douyin_fail' }, 200, 600);
  }
  if (!cover && platform === 'weibo') {
    if (ck || serverCk)
      return json(
        { cover: '', platform: 'weibo', need: 'weibo_cookie_expired', src: serverCk ? 'server' : 'device' },
        200,
        0
      );
    /* 占位 cookie 也拿不到：多半是仅粉丝可见 / 需要登录的微博 */
    return json({ cover: '', platform: 'weibo', need: 'weibo_login' }, 200, 600);
  }

  // ---------- 3) 豆瓣：PC 有反爬，走移动站 ----------
  if (!cover && /douban\.com$/i.test(host)) {
    platform = 'douban';
    const sub = /douban\.com\/(?:movie\/)?subject\/(\d+)/.exec(target);
    const note = /douban\.com\/note\/(\d+)/.exec(target);
    const urls = [];
    if (sub)
      urls.push(
        'https://m.douban.com/movie/subject/' + sub[1] + '/',
        'https://movie.douban.com/subject/' + sub[1] + '/'
      );
    else if (note) urls.push('https://m.douban.com/note/' + note[1] + '/');
    else urls.push(target);
    for (const it of urls) {
      const h = await grab(it, 7000, '', UA);
      cover = pickCover(h) || pickFromState(h);
      mark('page:' + (cover ? 'ok' : 'empty'));
      if (cover) break;
    }
  }

  // ---------- 4) 小红书：只有带 xsec_token 的地址才给笔记内容 ----------
  if (!cover && /xiaohongshu\.com$|xhslink\.com$/i.test(host)) {
    platform = 'xhs';
    /* 关键：短链必须让 Supabase 那边自己跟随跳转。
       Cloudflare 这边跟随会丢 xsec_token，换来的只是 10KB 空壳页；
       那边跟出来的地址带 token，能拿到 150KB，封面就在 imageList 里。
       2026-12 实测：带 token 的地址 sb:ok，不带 token 的 explore/<id> 只有登录墙。 */
    let real = target;
    const sr0 = await sbGet(real, UA);
    if (sr0 && sr0.body) cover = xhsCover(sr0.body);
    mark('sb:' + (cover ? 'ok' : sr0 ? 'no(' + sr0.body.length + ')' : 'unavail'));

    if (!cover && /^xhslink\.com$/i.test(host)) {
      real = await expandShort(target);
      mark('short:' + (real !== target ? 'ok' : 'same'));
    }
    if (!cover) {
      /* 最后一条：本机直连（手机 UA 才带 __INITIAL_STATE__，PC UA 只有 38KB 壳页） */
      const h = await grab(real, 9000, '', UA, {
        referer: 'https://www.xiaohongshu.com/',
        accept: XHS_H.accept,
        'accept-language': 'zh-CN,zh;q=0.9',
      });
      cover = xhsCover(h);
      if (!cover) {
        const c2 = pickCover(h);
        if (c2 && !/picasso-static|fe-platform|\/404\//i.test(c2)) cover = c2;
      }
      mark('page:' + (cover ? 'ok' : 'empty(' + (h ? h.length : 0) + ')'));
    }
    if (cover) forceR2 = true;
    /* 真拿不到（笔记被删 / 链接失效 / 需要登录）就别再往下白试 */
    if (!cover)
      return json({ cover: '', platform: 'xhs', need: 'xhs_login', ...(debug ? { tried } : {}) }, 200, 600);
  }

  // ---------- 5) 抖音：www.douyin.com 是纯前端壳，必须走 iesdouyin 的 SSR 分享页 ----------
  if (!cover && /douyin\.com$|iesdouyin\.com$/i.test(host)) {
    platform = 'douyin';
    let real = target;
    if (/^v\.douyin\.com$/i.test(host)) {
      real = await expandShort(target);
      mark('short:' + (real !== target ? 'ok' : 'same'));
    }
    const id = /(?:video|note|slides)\/(\d{6,})/.exec(real) || /\/(\d{15,})/.exec(real);
    if (id) {
      const kind = /\/note\//.test(real) ? 'note' : 'video';
      const h = await grab(
        'https://www.iesdouyin.com/share/' + kind + '/' + id[1] + '/?from_ssr=1',
        8000,
        '',
        UA
      );
      cover = douyinCover(h);
      mark('ssr:' + (cover ? 'ok' : 'empty(' + (h ? h.length : 0) + ')'));
      if (!cover && kind === 'video') {
        const h2 = await grab('https://www.iesdouyin.com/share/note/' + id[1] + '/?from_ssr=1', 8000);
        cover = douyinCover(h2);
        mark('ssr2:' + (cover ? 'ok' : 'empty'));
      }
    }
    if (!cover)
      return json({ cover: '', platform: 'douyin', need: 'douyin_fail', ...(debug ? { tried } : {}) }, 200, 600);
  }

  // ---------- 6) 其余 / 前面都没拿到：抓页面 og:image ----------
  if (!cover) {
    const h = await grab(target, 7000, '', host === 'mp.weixin.qq.com' ? UA_PC : UA);
    cover = pickCover(h) || pickFromState(h);
    mark('generic:' + (cover ? 'ok' : 'empty(' + (h ? h.length : 0) + ')'));
  }

  // ---------- 7) 最后兜一次 jina 阅读器（对反爬站点更宽容） ----------
  if (!cover) {
    const t = await grab('https://r.jina.ai/' + target, 9000, '', UA_PC);
    const m = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/.exec(t || '');
    cover = m ? m[1] : '';
    mark('jina:' + (cover ? 'ok' : 'empty'));
  }

  cover = abs(cover, target);
  /* 微博 / B站：图都不在自己的域名上，会被防盗链、也可能被博主删掉 → 一律落 R2 换永久地址 */
  if (platform === 'weibo') {
    cover = lowPic(cover);
    forceR2 = true;
  }
  if (platform === 'bilibili') {
    cover = biliPic(cover);
    forceR2 = true;
  }
  /* 小红书：页面里给的是 http 的 w/240 小预览，换成 https 的 720 宽，再落 R2 */
  if (platform === 'xhs' && cover) {
    cover = lowPic(cover).replace(/^http:\/\//i, 'https://');
    forceR2 = true;
  }
  /* 抖音 / 豆瓣这类签名地址：存进 R2 换成永久地址，否则过两周就裂图 */
  if (cover) cover = await persist(env, cover, forceR2);

  const body = { cover: cover || '', platform };
  if (!body.cover && platform === 'weibo' && !ck) body.need = 'weibo_cookie';
  if (!body.cover && platform === 'bilibili') body.need = 'bili_fail';
  if (debug) body.tried = tried;
  const res = json(body, 200, 86400);
  if (!debug && cover && !ck) {
    try {
      context.waitUntil(caches.default.put(cacheKey, res.clone()));
    } catch (e) {}
  }
  return res;
}
