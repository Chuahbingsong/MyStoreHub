import { supabase } from '@/lib/supabase'
import { apiUrl } from '@/lib/apiBase'

// Every call on the Discounts and Vouchers pages goes through the one
// promotions action (the Vercel Hobby plan has no room for a new function).
export async function postPromotions(body) {
  const {
    data: { session },
  } = await supabase.auth.getSession()
  if (!session) {
    const err = new Error('login')
    err.loginRequired = true
    throw err
  }
  const res = await fetch(apiUrl('/api/tiktok?action=promotions'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.access_token}`,
    },
    body: JSON.stringify(body),
  })
  const data = await res.json()
  if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`)
  return data
}
