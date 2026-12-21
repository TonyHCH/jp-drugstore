import { createClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

/*
 * 每日喚醒資料庫：Supabase 免費方案一星期內查詢太少會自動暫停。
 * Vercel 每日按 vercel.json 的排程呼叫一次，只讀一筆產品編號，不寫入任何資料。
 * 讀取的是店面本身已公開的資料，所以不需另設密碼。
 */
export const dynamic = 'force-dynamic';

export async function GET() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return NextResponse.json({ ok: false, reason: 'not-configured' }, { status: 503 });
  const db = createClient(url, key, { auth: { persistSession: false } });
  const { error } = await db.from('products').select('id').limit(1);
  if (error) return NextResponse.json({ ok: false, reason: 'db-error' }, { status: 502 });
  return NextResponse.json({ ok: true, at: new Date().toISOString() }, { headers: { 'cache-control': 'no-store' } });
}
