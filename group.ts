// Riding group: shares live positions + one shared route through a free Firebase Realtime Database.
// Plain HTTPS requests, polled every few seconds (no SDK, no sockets, easy to read).
import type { Profile, Segment, Waypoint } from './routing'

export interface Member { name: string; color: string; lng: number; lat: number; hd: number | null; t: number }
export interface Meta { ver: number; by: string; byId: string }
export interface SharedRoute { profile: Profile; wps: Waypoint[]; segs: Segment[] }
export interface Invite { url: string; room: string }

const COLORS = ['#ff375f', '#ff9f0a', '#30d158', '#bf5af2', '#64d2ff', '#ac8e68', '#ffd60a', '#5e5ce6']
export const colorFor = (id: string) => COLORS[[...id].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length]

/** Accepts https://NAME-default-rtdb.firebaseio.com (or a *.firebasedatabase.app address). Returns it cleaned, or null. */
export function normalizeUrl(u: string): string | null {
  const t = u.trim().replace(/\/+$/, '')
  return /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.(firebaseio\.com|firebasedatabase\.app)$/i.test(t) ? t : null
}
export function newRoom(): string {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789', b = new Uint8Array(10)
  crypto.getRandomValues(b)
  return [...b].map(x => abc[x % abc.length]).join('')
}

const b64e = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const b64d = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)))
export const makeCode = (i: Invite) => 'bp1:' + b64e(JSON.stringify({ u: i.url, r: i.room }))
export const makeLink = (i: Invite, base: string) => `${base}?g=${makeCode(i).slice(4)}`

/** Understands a pasted link, a "bp1:..." code, or (when a server is already set) just a room code. */
export function parseInvite(text: string, defaultUrl: string): Invite | null {
  const t = text.trim()
  const tok = t.match(/[?&]g=([A-Za-z0-9_-]+)/)?.[1] ?? t.match(/bp1:([A-Za-z0-9_-]+)/)?.[1] ?? (/^[A-Za-z0-9_-]{30,}$/.test(t) ? t : null)
  try {
    if (tok) {
      const j = JSON.parse(b64d(tok)), url = normalizeUrl(String(j.u)), room = String(j.r)
      return url && /^[a-z0-9]{6,20}$/.test(room) ? { url, room } : null
    }
  } catch { return null }
  const url = normalizeUrl(defaultUrl)
  return url && /^[a-z0-9]{6,20}$/.test(t) ? { url, room: t } : null
}

function why(status: number): string {
  if (status === 401 || status === 403) return 'The group server refused access. In Firebase, open Realtime Database > Rules, paste the rules from the instructions, and press Publish.'
  if (status === 404) return 'The group server address does not look right (Firebase said "not found"). Copy it again from the Data tab.'
  return `The group server returned an error (HTTP ${status}).`
}
const NET = 'Could not reach the group server. Check your internet connection and the server address in Settings.'

async function call(method: 'GET' | 'PUT', url: string, body?: string): Promise<any> {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 9000)
  try {
    let r: Response
    try { r = await fetch(url, { method, body, signal: ctl.signal }) }
    catch (e) {
      // Some browsers refuse PUT across sites; Firebase accepts POST with a method override instead.
      if (method === 'PUT' && e instanceof TypeError) r = await fetch(url + (url.includes('?') ? '&' : '?') + 'x-http-method-override=PUT', { method: 'POST', body, signal: ctl.signal })
      else throw e
    }
    if (!r.ok) throw new Error(why(r.status))
    return method === 'GET' ? await r.json() : null
  } catch (e: any) {
    if (e instanceof Error && !(e instanceof TypeError) && e.name !== 'AbortError') throw e
    throw new Error(NET)
  } finally { clearTimeout(timer) }
}

const roomUrl = (i: Invite, path = '') => `${i.url}/rooms/${i.room}${path}.json`
export const pushMember = (i: Invite, id: string, m: Member) => call('PUT', roomUrl(i, `/members/${id}`), JSON.stringify(m))
export const removeMember = (i: Invite, id: string) => call('PUT', roomUrl(i, `/members/${id}`), 'null')

export async function pullRoom(i: Invite): Promise<{ members: Record<string, Member>; meta: Meta | null }> {
  const j = (await call('GET', roomUrl(i))) ?? {}
  const members: Record<string, Member> = {}
  for (const [id, m] of Object.entries<any>(j.members ?? {})) {
    if (m && typeof m.lng === 'number' && typeof m.lat === 'number' && typeof m.t === 'number')
      members[id] = { name: String(m.name ?? '?').slice(0, 24), color: /^#[0-9a-f]{6}$/i.test(m.color) ? m.color : '#888888', lng: m.lng, lat: m.lat, hd: typeof m.hd === 'number' ? m.hd : null, t: m.t }
  }
  const mt = j.meta
  return { members, meta: mt && typeof mt.ver === 'number' ? { ver: mt.ver, by: String(mt.by ?? '?').slice(0, 24), byId: String(mt.byId ?? '') } : null }
}

// The route is stored as ONE text value so empty lists (a "straight line" leg) survive the round trip.
export async function pushRoute(i: Invite, r: SharedRoute, meta: Meta) {
  await call('PUT', `${i.url}/routes/${i.room}.json`, JSON.stringify({ json: JSON.stringify(r) }))
  await call('PUT', roomUrl(i, '/meta'), JSON.stringify(meta))
}
export async function pullRoute(i: Invite): Promise<SharedRoute | null> {
  const j = await call('GET', `${i.url}/routes/${i.room}.json`)
  if (!j || typeof j.json !== 'string') return null
  const r = JSON.parse(j.json)
  return Array.isArray(r?.wps) && Array.isArray(r?.segs) ? r : null
}

/** Writes and reads a tiny test value, and says in plain English what happened. */
export async function testServer(url: string): Promise<string> {
  const i: Invite = { url, room: 'testroom' }
  try {
    const stamp = Date.now()
    await call('PUT', roomUrl(i, '/ping'), String(stamp))
    const back = await call('GET', roomUrl(i, '/ping'))
    if (back !== stamp) return '✗ The server answered but did not save the test value. Check the rules.'
    return '✓ Group server works (write and read both succeeded).'
  } catch (e: any) { return '✗ ' + String(e.message ?? e) }
}
