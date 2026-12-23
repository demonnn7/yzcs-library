/**
 * Pages Function：接收浏览器上传的图片 / 音频，写进 R2
 * 路由：POST /api/upload
 *
 * 依赖两个环境配置（在 Pages 项目 Settings → Bindings 里加）：
 *   MEDIA        R2 bucket 绑定名 → 指向你的桶（如 cp-media）
 *   PUBLIC_BASE  公开访问前缀，如 https://pub-xxxx.r2.dev（末尾不要带 /）
 *
 * 图片：≤ 8MB，png/jpg/webp/gif/avif → events/YYYY-MM-DD/xxx.ext
 * 音频：≤ 12MB，mp3/m4a/ogg/wav/aac/flac → bgm/xxx.ext
 *
 * 返回：{ key, url, size, kind }
 */

const IMG_MAX = 8 * 1024 * 1024;
const AUD_MAX = 12 * 1024 * 1024;
const IMG_EXT = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg'];
const AUD_EXT = ['mp3', 'm4a', 'mp4a', 'ogg', 'oga', 'wav', 'aac', 'flac', 'opus'];

export async function onRequestPost(context) {
  const { request, env } = context;

  try {
    // 1. 检查绑定是否配好
    if (!env.MEDIA) {
      return json({ error: 'R2 未绑定：请在 Pages 项目 Settings → Bindings 添加 R2 bucket，变量名 MEDIA' }, 500);
    }

    // 2. 读取上传的文件
    const form = await request.formData();
    const file = form.get('file');
    if (!file || typeof file === 'string') {
      return json({ error: '没有收到文件字段 file' }, 400);
    }

    // 3. 判断是图片还是音频（类型拿不到时按扩展名兜底）
    const type = (file.type || '').toLowerCase();
    const ext = ((file.name || '').split('.').pop() || '')
      .toLowerCase().replace(/[^a-z0-9]/g, '');

    let kind = '';
    if (/^image\//.test(type) || (!type && IMG_EXT.includes(ext))) kind = 'image';
    else if (/^audio\//.test(type) || (!/^(image|video)\//.test(type) && AUD_EXT.includes(ext))) kind = 'audio';
    if (!kind) {
      return json({ error: '只允许上传图片或音频（mp3 / m4a / ogg / wav）' }, 415);
    }

    // 4. 限制大小
    const MAX = kind === 'audio' ? AUD_MAX : IMG_MAX;
    if (file.size > MAX) {
      return json({ error: `文件超过 ${Math.round(MAX / 1048576)}MB，请压缩或剪短后再传` }, 413);
    }

    // 5. 生成存储路径
    const safeExt = ext || (kind === 'audio' ? 'mp3' : 'jpg');
    const day = new Date().toISOString().slice(0, 10);
    const key = kind === 'audio'
      ? `bgm/${crypto.randomUUID()}.${safeExt}`
      : `events/${day}/${crypto.randomUUID()}.${safeExt}`;

    // 6. 写入 R2
    await env.MEDIA.put(key, file.stream(), {
      httpMetadata: {
        contentType: file.type || (kind === 'audio' ? 'audio/mpeg' : 'image/jpeg'),
        cacheControl: 'public, max-age=31536000, immutable'
      }
    });

    // 7. 拼公开地址
    const base = (env.PUBLIC_BASE || '').replace(/\/+$/, '');
    const url = base ? `${base}/${key}` : `https://${new URL(request.url).host}/${key}`;

    return json({ key, url, size: file.size, kind }, 200);
  } catch (err) {
    return json({ error: '上传失败：' + (err && err.message ? err.message : String(err)) }, 500);
  }
}

// 非 POST 请求给个明确提示
export async function onRequestGet() {
  return json({ error: '请用 POST 上传' }, 405);
}

// 预检请求（从别的域名调用时会先来一发 OPTIONS，比如本地双击打开页面填了完整接口地址）
export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: corsHeaders() });
}

function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '86400'
  };
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...corsHeaders() }
  });
}
