import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';
import { fetchPublicImage } from '@/lib/safe-image-fetch';

/* 管理員貼上相片網址時，由伺服器代為下載，瀏覽器再壓縮及上載；只接受已登入的管理員 */
export async function POST(req: Request) {
  const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return NextResponse.json({ error: '請先登入' }, { status: 401 });
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    auth: { persistSession: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: ok } = await db.rpc('is_admin');
  if (ok !== true) return NextResponse.json({ error: '沒有權限' }, { status: 403 });

  let url: URL;
  try { url = new URL(String((await req.json()).url || '')); } catch { return NextResponse.json({ error: '網址格式不正確' }, { status: 400 }); }

  const controller = new AbortController();
  const abortUpstream = () => controller.abort();
  if (req.signal.aborted) controller.abort();
  else req.signal.addEventListener('abort', abortUpstream, { once: true });
  try {
    const image = await fetchPublicImage(url, { signal: controller.signal });
    return new NextResponse(image.body, { headers: { 'content-type': image.contentType, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' } });
  } catch {
    return NextResponse.json({ error: '未能下載這張相片，請稍後再試或改為直接上載' }, { status: 400 });
  } finally {
    req.signal.removeEventListener('abort', abortUpstream);
  }
}
