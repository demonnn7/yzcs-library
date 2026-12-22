/**
 * Pages Function：接收浏览器上传的图片，写进 R2
 * 路由：POST /api/upload
 *
 * 依赖两个环境配置（在 Pages 项目 Settings → Bindings 里加）：
 *   MEDIA        R2 bucket 绑定名 → 指向你的桶（如 cp-media）
 *   PUBLIC_BASE  图片公开访问前缀，如 https://img.example.com（末尾不要带 /）
 *
 * 返回：{ key, url, size }
 */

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

    // 3. 限制大小与类型（8MB / 仅图片）
    const MAX = 8 * 1024 * 1024;
    if (file.size > MAX) {
      return json({ error: '文件超过 8MB，请压缩后再传' }, 413);
    }
    if (!/^image\//i.test(file.type || '')) {
      return json({ error: '只允许上传图片' }, 415);
    }

    // 4. 生成存储路径：events/2026-12-22/xxxx.webp
    const ext = ((file.name || '').split('.').pop() || 'jpg')
      .toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
    const day = new Date().toISOString().slice(0, 10);
    const key = `events/${day}/${crypto.randomUUID()}.${ext}`;

    // 5. 写入 R2
    await env.MEDIA.put(key, file.stream(), {
      httpMetadata: {
        contentType: file.type || 'image/jpeg',
        cacheControl: 'public, max-age=31536000, immutable'
      }
    });

    // 6. 拼公开地址
    const base = (env.PUBLIC_BASE || '').replace(/\/+$/, '');
    const url = base ? `${base}/${key}` : `https://${new URL(request.url).host}/${key}`;

    return json({ key, url, size: file.size }, 200);
  } catch (err) {
    return json({ error: '上传失败：' + (err && err.message ? err.message : String(err)) }, 500);
  }
}

// 非 POST 请求给个明确提示
export async function onRequestGet() {
  return json({ error: '请用 POST 上传' }, 405);
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });
}
