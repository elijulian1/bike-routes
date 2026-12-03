import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import maplibregl from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import { fetchSegment, geocode, hasCached, manualSeg, primeCache, testKey, uid } from './routing'
import type { LngLat, Place, Profile, Segment, Waypoint } from './routing'
import { fromGPX, toGPX } from './gpx'
import { colorFor, makeCode, makeLink, newRoom, normalizeUrl, parseInvite, pullRoom, pullRoute, pushMember, pushRoute, removeMember, testServer } from './group'
import type { Invite, Member } from './group'
import { advance, bearing, buildNavRoute, compass, derive, hav, initialState, pointAt } from './nav'
import type { Cue, Fix, NavRoute, NavState } from './nav'

const MAP_STYLE = 'https://tiles.openfreemap.org/styles/liberty'
// USGS public-domain aerial imagery (US only). Unverified from my sandbox: test the Sat button.
const SAT_TILES = 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}'
const MI = 1609.344
const load = (k: string, d: string) => { try { return localStorage.getItem(k) ?? d } catch { return d } }
const save = (k: string, v: string) => { try { localStorage.setItem(k, v) } catch { /* ignore */ } }
const fmtTime = (h: number) => { const m = Math.round(h * 60); return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min` }
const EMPTY: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] }

type Hist = { cur: Waypoint[]; past: Waypoint[][]; future: Waypoint[][] }
interface Saved { id: string; name: string; savedAt: number; profile: Profile; speed: number; wps: Waypoint[]; segs: Segment[] }
const readSaved = (): Saved[] => { try { return JSON.parse(load('routes', '[]')) } catch { return [] } }

// A hand-drawn path only stays valid while its two end waypoints stay neighbours.
const sanitize = (old: Waypoint[], nw: Waypoint[]) => nw.map((w, i) => {
  if (!w.manualToNext) return w
  const oi = old.findIndex(x => x.id === w.id)
  const keep = oi >= 0 && old[oi + 1] !== undefined && old[oi + 1].id === nw[i + 1]?.id
  return keep ? w : { ...w, manualToNext: undefined }
})

const SIM = 5 // practice ride speed-up
const arrowFor = (t: number) => ({ 0: '←', 1: '→', 2: '↰', 3: '↱', 4: '↖', 5: '↗', 6: '↑', 7: '⟳', 8: '↗', 9: '↶', 10: '⚑', 11: '↑', 12: '↖', 13: '↗', [-1]: '●' } as Record<number, string>)[t] ?? '↑'
const fmtDist = (m: number) => m < 160 ? `${Math.max(0, Math.round(m * 3.281 / 10) * 10)} ft` : `${(m / MI).toFixed(m < MI ? 2 : 1)} mi`
const spokenDist = (m: number) => m * 3.281 < 1000 ? `${Math.max(50, Math.round(m * 3.281 / 50) * 50)} feet` : `${(m / MI).toFixed(1)} miles`
const speechFor = (c: Cue) => c.genuine ? c.text : `${c.text}, estimated`
const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
interface NavUi { hasFix: boolean; speedMph: number; traveledM: number; remainingM: number; etaMs: number; cue: Cue | null; cueDist: number
  wpN: number | null; wpDist: number; off: boolean; offDist: number; arrived: boolean }
const BLANK: NavUi = { hasFix: false, speedMph: 0, traveledM: 0, remainingM: 0, etaMs: 0, cue: null, cueDist: 0, wpN: null, wpDist: 0, off: false, offDist: 0, arrived: false }
interface Back { coords: LngLat[]; meters: number; straight: boolean }

export default function App() {
  const mapEl = useRef<HTMLDivElement>(null)
  const map = useRef<maplibregl.Map | null>(null)
  const markers = useRef<maplibregl.Marker[]>([])
  const me = useRef<maplibregl.Marker | null>(null)
  const watch = useRef<number | null>(null)
  const lastPos = useRef<LngLat | null>(null)
  const fitted = useRef(false)
  const fileEl = useRef<HTMLInputElement>(null)
  const navRef = useRef<{ route: NavRoute; st: NavState } | null>(null)
  const followRef = useRef(true)
  const voiceRef = useRef(false)
  const spoken = useRef(new Set<string>())
  const simRef = useRef<number | null>(null)
  const wakeLock = useRef<any>(null)
  const firstFly = useRef(false)
  const lastFix = useRef<Fix | null>(null)
  const onFixRef = useRef<(f: Fix) => void>(() => {})

  const [ready, setReady] = useState(false)
  const [h, setH] = useState<Hist>(() => {
    try { const d = JSON.parse(load('draft', 'null')); if (Array.isArray(d?.wps)) return { cur: d.wps, past: [], future: [] } } catch { /* ignore */ }
    return { cur: [], past: [], future: [] }
  })
  const wps = h.cur
  const [segs, setSegs] = useState<Segment[]>([])
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [key, setKey] = useState(load('ors_key', ''))
  const [keyDraft, setKeyDraft] = useState(load('ors_key', ''))
  const [speed, setSpeed] = useState(Number(load('speed', '12')) || 12)
  const [profile, setProfile] = useState<Profile>(load('profile', 'cycling-regular') as Profile)
  const [tapAdd, setTapAdd] = useState(true)
  const tapRef = useRef(true)
  tapRef.current = tapAdd
  const [drawIdx, setDrawIdx] = useState<number | null>(null)
  const drawRef = useRef<number | null>(null)
  drawRef.current = drawIdx
  const [sat, setSat] = useState(false)
  const [open, setOpen] = useState(false)
  const inviteParam = new URLSearchParams(location.search).get('g')
  const [showSettings, setShowSettings] = useState(!load('ors_key', '') && !inviteParam)
  const [showRoutes, setShowRoutes] = useState(false)
  const [theme, setTheme] = useState(load('theme', 'auto'))
  const [q, setQ] = useState('')
  const [results, setResults] = useState<Place[]>([])
  const [testMsg, setTestMsg] = useState('')
  const [saved, setSaved] = useState<Saved[]>(readSaved)
  const [routeName, setRouteName] = useState('My route')
  const [navOn, setNavOn] = useState(false)
  const [isSim, setIsSim] = useState(false)
  const [navUi, setNavUi] = useState<NavUi>(BLANK)
  const [follow, setFollow] = useState(true)
  const [voice, setVoice] = useState(false)
  const [back, setBack] = useState<Back | null>(null)
  const [showSearch, setShowSearch] = useState(false)
  // ---- riding group
  interface Grp { inv: Invite; name: string; id: string }
  const [myId] = useState(() => { let v = load('group_id', ''); if (!v) { v = uid() + uid(); save('group_id', v) } return v })
  const [dbUrl, setDbUrl] = useState(load('group_db', ''))
  const [dbDraft, setDbDraft] = useState(load('group_db', ''))
  const [gTest, setGTest] = useState('')
  const [grp, setGrp] = useState<Grp | null>(() => { try { const g = JSON.parse(load('group', 'null')); return g?.inv?.room && g?.inv?.url ? g : null } catch { return null } })
  const [myName, setMyName] = useState(load('group_name', ''))
  const [showGroup, setShowGroup] = useState(!!inviteParam)
  const [joinText, setJoinText] = useState(inviteParam ?? '')
  const [others, setOthers] = useState<Record<string, Member>>({})
  const [incoming, setIncoming] = useState<{ ver: number; by: string } | null>(null)
  const [gMsg, setGMsg] = useState('')
  const [linkErr, setLinkErr] = useState('')
  const seenVer = useRef(0)
  const buddyMk = useRef(new Map<string, maplibregl.Marker>())
  const [menuIdx, setMenuIdx] = useState<number | null>(null)
  // bottom sheet: swipe the handle up/down (the map never moves because the sheet sits above it)
  const sheetRef = useRef<HTMLDivElement>(null)
  const headRef = useRef<HTMLDivElement>(null)
  const [peek, setPeek] = useState(170)
  const [dragY, setDragY] = useState<number | null>(null)
  const dragInfo = useRef<{ y0: number; base: number; max: number; moved: boolean } | null>(null)
  // waypoint list: drag a row by its grip to reorder
  const ROW_H = 58
  const [rd, setRd] = useState<{ from: number; dy: number } | null>(null)
  const rdStart = useRef<{ y0: number; from: number } | null>(null)

  const edit = useCallback((fn: (w: Waypoint[]) => Waypoint[]) => {
    if (navRef.current) return                       // route is locked during navigation
    setH(s => ({ cur: sanitize(s.cur, fn(s.cur)), past: [...s.past, s.cur], future: [] }))
  }, [])
  const undo = () => setH(s => s.past.length ? { cur: s.past[s.past.length - 1], past: s.past.slice(0, -1), future: [s.cur, ...s.future] } : s)
  const redo = () => setH(s => s.future.length ? { cur: s.future[0], past: [...s.past, s.cur], future: s.future.slice(1) } : s)

  useLayoutEffect(() => { const n = headRef.current?.offsetHeight; if (n && Math.abs(n - peek) > 1) setPeek(n) })
  useEffect(() => { document.documentElement.dataset.theme = theme; save('theme', theme) }, [theme])
  useEffect(() => { save('draft', JSON.stringify({ wps })) }, [wps])      // survives refresh / closing
  useEffect(() => { save('profile', profile) }, [profile])
  useEffect(() => { if (drawIdx !== null && drawIdx >= wps.length - 1) setDrawIdx(null) }, [wps, drawIdx])

  // ---- map setup (once)
  useEffect(() => {
    const m = new maplibregl.Map({
      container: mapEl.current!, style: MAP_STYLE, center: [-84.7, 45.0], zoom: 7,
      attributionControl: { compact: true },
    })
    map.current = m
    m.on('load', () => {
      m.addSource('sat', { type: 'raster', tiles: [SAT_TILES], tileSize: 256, maxzoom: 16, attribution: 'USGS' })
      m.addLayer({ id: 'sat', type: 'raster', source: 'sat', layout: { visibility: 'none' } })
      m.addSource('route', { type: 'geojson', data: EMPTY })
      m.addSource('mpts', { type: 'geojson', data: EMPTY })
      const rl = { 'line-cap': 'round', 'line-join': 'round' } as const
      m.addLayer({ id: 'route-casing', type: 'line', source: 'route', layout: rl, paint: { 'line-color': '#ffffff', 'line-width': 9 } })
      m.addLayer({ id: 'route-line', type: 'line', source: 'route', filter: ['==', ['get', 'm'], 0], layout: rl, paint: { 'line-color': '#0a84ff', 'line-width': 6 } })
      m.addLayer({ id: 'manual-line', type: 'line', source: 'route', filter: ['==', ['get', 'm'], 1], layout: { 'line-join': 'round' }, paint: { 'line-color': '#0a84ff', 'line-width': 5, 'line-dasharray': [1.6, 1.2] } })
      m.addSource('back', { type: 'geojson', data: EMPTY })
      m.addLayer({ id: 'back-line', type: 'line', source: 'back', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ff9f0a', 'line-width': 5, 'line-dasharray': [1.2, 1.2] } })
      m.addLayer({ id: 'mpts', type: 'circle', source: 'mpts', paint: { 'circle-radius': 5, 'circle-color': '#fff', 'circle-stroke-color': '#0a84ff', 'circle-stroke-width': 2.5 } })
      setReady(true)
    })
    const stopFollow = (e: any) => { if (navRef.current && e.originalEvent) { followRef.current = false; setFollow(false) } }
    m.on('dragstart', stopFollow); m.on('rotatestart', stopFollow); m.on('zoomstart', stopFollow)
    m.on('click', e => {
      if (navRef.current) return
      if ((e.originalEvent.target as HTMLElement).closest('.wp')) return
      const pt: LngLat = [e.lngLat.lng, e.lngLat.lat]
      const di = drawRef.current
      if (di !== null) { // drawing a manual segment: add a point to the line
        edit(w => w.map((x, i) => i === di ? { ...x, manualToNext: [...(x.manualToNext ?? []), pt] } : x))
        return
      }
      if (!tapRef.current) return
      edit(w => [...w, { id: uid(), lngLat: pt }])
    })
    return () => { setReady(false); m.remove(); map.current = null }
  }, [edit])

  useEffect(() => {
    if (ready) map.current!.setLayoutProperty('sat', 'visibility', sat ? 'visible' : 'none')
  }, [sat, ready])

  // ---- waypoint markers
  useEffect(() => {
    const m = map.current
    if (!m || !ready) return
    markers.current.forEach(x => x.remove())
    markers.current = wps.map((w, i) => {
      const el = document.createElement('div')
      el.className = 'wp' + (i === 0 ? ' start' : i === wps.length - 1 ? ' end' : '')
      el.textContent = String(i + 1)
      const mk = new maplibregl.Marker({ element: el, draggable: !navOn }).setLngLat(w.lngLat).addTo(m)
      mk.on('dragend', () => {
        const p = mk.getLngLat()
        edit(all => all.map(x => x.id === w.id ? { ...x, lngLat: [p.lng, p.lat], name: undefined } : x))
      })
      return mk
    })
  }, [wps, ready, edit, navOn])

  // ---- segments: routed (cycling) unless the user made that leg manual
  useEffect(() => {
    if (wps.length < 2) { setSegs([]); setErr(''); return }
    const needsRouting = wps.slice(0, -1).some((w, i) => !w.manualToNext && !hasCached(profile, w.lngLat, wps[i + 1].lngLat))
    if (needsRouting && !key) { setErr('Add your openrouteservice key: tap the gear button.'); return }
    let cancelled = false
    setBusy(true)
    const t = setTimeout(() => {
      Promise.all(wps.slice(1).map((w, i) => {
        const a = wps[i]
        return a.manualToNext ? Promise.resolve(manualSeg(a.lngLat, w.lngLat, a.manualToNext)) : fetchSegment(a.lngLat, w.lngLat, profile, key)
      }))
        .then(s => { if (!cancelled) { setSegs(s); setErr(''); setBusy(false) } })
        .catch(e => { if (!cancelled) { setErr(String(e.message ?? e)); setBusy(false) } })
    }, 350)
    return () => { cancelled = true; clearTimeout(t) }
  }, [wps, profile, key])

  // ---- draw lines + hand-drawn points
  useEffect(() => {
    if (!ready) return
    const ok = segs.length === Math.max(0, wps.length - 1)
    const feats: GeoJSON.Feature[] = (ok ? segs : []).filter(s => s.coords.length > 1).map(s => ({
      type: 'Feature', properties: { m: s.manual ? 1 : 0 }, geometry: { type: 'LineString', coordinates: s.coords } }))
    ;(map.current!.getSource('route') as maplibregl.GeoJSONSource).setData({ type: 'FeatureCollection', features: feats })
    ;(map.current!.getSource('mpts') as maplibregl.GeoJSONSource).setData({ type: 'FeatureCollection',
      features: wps.flatMap(w => w.manualToNext ?? []).map(c => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: c } })) })
    if (ok && feats.length && !fitted.current) { fitted.current = true; fitRoute() }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [segs, wps, ready])

  useEffect(() => {
    if (!ready) return
    ;(map.current!.getSource('back') as maplibregl.GeoJSONSource).setData(back
      ? { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: back.coords } } : EMPTY)
  }, [back, ready])

  const miles = segs.reduce((a, s) => a + s.meters, 0) / MI
  const hours = miles / speed
  const hasManual = wps.some(w => w.manualToNext)

  function fitRoute() {
    const pts = segs.length ? segs.flatMap(s => s.coords) : wps.map(w => w.lngLat)
    if (!pts.length) return
    const b = new maplibregl.LngLatBounds(pts[0], pts[0])
    pts.forEach(p => b.extend(p))
    map.current?.fitBounds(b, { padding: { top: 90, bottom: 260, left: 40, right: 40 }, duration: 800 })
  }

  function startWatch(): boolean {
    if (!navigator.geolocation) { setErr('This browser has no GPS support.'); return false }
    if (watch.current != null) return true
    watch.current = navigator.geolocation.watchPosition(pos => {
      if (simRef.current != null) return                       // practice ride: ignore the real GPS
      onFixRef.current({ lng: pos.coords.longitude, lat: pos.coords.latitude, acc: pos.coords.accuracy,
        speed: pos.coords.speed, heading: pos.coords.heading, t: pos.timestamp })
    }, e => { setErr('Could not get your location: ' + e.message); watch.current = null },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 })
    return true
  }
  function locate() {
    if (lastPos.current) map.current?.flyTo({ center: lastPos.current, zoom: Math.max(map.current.getZoom(), 14) })
    else firstFly.current = true
    startWatch()
  }

  // ---- navigation
  function say(t: string) {
    if (!voiceRef.current || !('speechSynthesis' in window)) return
    try { const u = new SpeechSynthesisUtterance(t); u.lang = 'en-US'; speechSynthesis.cancel(); speechSynthesis.speak(u) } catch { /* ignore */ }
  }
  function onFix(f: Fix) {
    const p: LngLat = [f.lng, f.lat]
    lastPos.current = p; lastFix.current = f
    if (!me.current) {
      const el = document.createElement('div'); el.className = 'me'
      me.current = new maplibregl.Marker({ element: el }).setLngLat(p).addTo(map.current!)
    } else me.current.setLngLat(p)
    const cur = navRef.current
    if (!cur) {
      if (firstFly.current) { firstFly.current = false; map.current?.flyTo({ center: p, zoom: 14 }) }
      return
    }
    const wasOff = cur.st.off
    const st = advance(cur.st, cur.route, f)
    cur.st = st
    const d = derive(cur.route, st, speed * 0.44704, Date.now())
    setNavUi({ hasFix: true, speedMph: st.speed * 2.23694, traveledM: st.traveled, remainingM: d.remaining, etaMs: d.etaMs,
      cue: d.cue, cueDist: d.cueDist, wpN: d.wpN, wpDist: d.wpDist, off: st.off, offDist: st.offDist, arrived: st.arrived })
    if (followRef.current) {
      map.current?.easeTo({ center: p, bearing: st.heading ?? map.current.getBearing(), zoom: 16.5, duration: 900,
        easing: t => t, padding: { top: 230, bottom: 170, left: 0, right: 0 } })
    }
    if (!st.off) setBack(null)
    // spoken instructions
    if (st.arrived) { if (!spoken.current.has('arr')) { spoken.current.add('arr'); say('You have arrived.') } }
    else if (st.off && !wasOff) say('You are off route.')
    else if (!st.off && wasOff) say('Back on route.')
    else if (!st.off && d.cue) {
      const id = d.cue.id
      if (d.cueDist <= 300 && !spoken.current.has(id + 'a')) { spoken.current.add(id + 'a'); if (d.cueDist > 60) say(`In ${spokenDist(d.cueDist)}, ${speechFor(d.cue)}`) }
      if (d.cueDist <= 60 && !spoken.current.has(id + 'b')) { spoken.current.add(id + 'b'); say(speechFor(d.cue)) }
    }
  }
  onFixRef.current = onFix

  async function lockScreen() {
    try { wakeLock.current = await (navigator as any).wakeLock?.request('screen') } catch { /* not supported / denied */ }
  }
  function releaseLock() { try { wakeLock.current?.release() } catch { /* ignore */ } wakeLock.current = null }
  useEffect(() => {
    const again = () => { if (document.visibilityState === 'visible' && navRef.current) lockScreen() }
    document.addEventListener('visibilitychange', again)
    return () => document.removeEventListener('visibilitychange', again)
  }, [])

  function startNav(sim: boolean) {
    if (wps.length < 2 || segs.length !== wps.length - 1) return
    const route = buildNavRoute(segs)
    navRef.current = { route, st: initialState() }
    spoken.current = new Set(); followRef.current = true
    setFollow(true); setBack(null); setNavUi(BLANK); setIsSim(sim); setNavOn(true)
    setOpen(false); setResults([]); setShowSettings(false); setShowRoutes(false); setDrawIdx(null)
    lockScreen()
    try { if ('speechSynthesis' in window) speechSynthesis.speak(new SpeechSynthesisUtterance('')) } catch { /* unlock speech on iOS */ }
    if (sim) {
      let along = 0
      const mps = speed * 0.44704 * SIM
      simRef.current = window.setInterval(() => {
        along = Math.min(route.total, along + mps)
        const p = pointAt(route, along), q = pointAt(route, Math.min(route.total, along + 5))
        onFixRef.current({ lng: p[0], lat: p[1], acc: 5, speed: mps, heading: bearing(p, q), t: Date.now() })
        if (along >= route.total && simRef.current != null) { clearInterval(simRef.current); simRef.current = -1 }
      }, 1000)
    } else if (startWatch() && lastFix.current) onFix(lastFix.current)
  }
  function endNav() {
    if (simRef.current != null && simRef.current >= 0) clearInterval(simRef.current)
    const wasSim = simRef.current != null
    simRef.current = null; navRef.current = null
    setNavOn(false); setBack(null); setNavUi(BLANK); releaseLock()
    try { speechSynthesis.cancel() } catch { /* ignore */ }
    if (wasSim) { me.current?.remove(); me.current = null; lastPos.current = null; lastFix.current = null }
    map.current?.easeTo({ bearing: 0, pitch: 0, padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: 600 })
    setTimeout(fitRoute, 650)
  }
  function recenter() {
    followRef.current = true; setFollow(true)
    const f = lastFix.current, st = navRef.current?.st
    if (f) map.current?.easeTo({ center: [f.lng, f.lat], bearing: st?.heading ?? 0, zoom: 16.5, duration: 600,
      padding: { top: 230, bottom: 170, left: 0, right: 0 } })
  }
  async function guideBack() {
    const st = navRef.current?.st, pos = lastPos.current
    if (!st?.rejoin || !pos) return
    try {
      if (!key) throw new Error('no key')
      const sg = await fetchSegment(pos, st.rejoin, profile, key)
      setBack({ coords: sg.coords, meters: sg.meters, straight: false })
    } catch { setBack({ coords: [pos, st.rejoin], meters: hav(pos, st.rejoin), straight: true }) }
  }

  function sheetDown(e: React.PointerEvent<HTMLDivElement>) {
    const H = sheetRef.current?.offsetHeight ?? 0, max = Math.max(0, H - peek)
    dragInfo.current = { y0: e.clientY, base: open ? 0 : max, max, moved: false }
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    setDragY(open ? 0 : max)
  }
  function sheetMove(e: React.PointerEvent<HTMLDivElement>) {
    const d = dragInfo.current; if (!d) return
    const dy = e.clientY - d.y0
    if (Math.abs(dy) > 6) d.moved = true
    setDragY(Math.max(0, Math.min(d.max, d.base + dy)))
  }
  function sheetUp(e: React.PointerEvent<HTMLDivElement>) {
    const d = dragInfo.current; if (!d) return
    dragInfo.current = null
    const dy = e.clientY - d.y0
    if (!d.moved) setOpen(o => !o)                                   // a tap still toggles
    else if (Math.abs(dy) >= 25) setOpen(dy < 0)                      // swipe up = open, down = close
    else setOpen(d.base + dy < d.max / 2)
    setDragY(null)
  }
  const reorder = (from: number, to: number) => edit(w => { const n = [...w]; const [x] = n.splice(from, 1); n.splice(to, 0, x); return n })
  const rowTarget = (r: { from: number; dy: number }) => Math.max(0, Math.min(wps.length - 1, r.from + Math.round(r.dy / ROW_H)))
  function gripDown(e: React.PointerEvent<HTMLDivElement>, i: number) {
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
    rdStart.current = { y0: e.clientY, from: i }; setRd({ from: i, dy: 0 })
  }
  function gripMove(e: React.PointerEvent<HTMLDivElement>) { const s0 = rdStart.current; if (s0) setRd({ from: s0.from, dy: e.clientY - s0.y0 }) }
  function gripUp(e: React.PointerEvent<HTMLDivElement>) {
    const s0 = rdStart.current; rdStart.current = null; if (!s0) return
    const to = rowTarget({ from: s0.from, dy: e.clientY - s0.y0 })
    setRd(null); if (to !== s0.from) reorder(s0.from, to)
  }

  // ---- riding group: functions
  function enterGroup(inv: Invite) {
    const name = myName.trim()
    if (!name) { setGMsg('Type your name first, so others can see who you are.'); return }
    save('group_name', name)
    if (!dbUrl) { save('group_db', inv.url); setDbUrl(inv.url); setDbDraft(inv.url) }
    const g = { inv, name, id: myId }
    seenVer.current = 0; setIncoming(null); setLinkErr(''); setGMsg('')
    setGrp(g); save('group', JSON.stringify(g))
    if (inviteParam) history.replaceState(null, '', location.pathname)
  }
  function startGroup() {
    const url = normalizeUrl(dbUrl)
    if (!url) { setGMsg('To start a group, first set up the group server: close this box, open Settings (gear), and follow the steps there.'); return }
    enterGroup({ url, room: newRoom() })
  }
  function joinGroup() {
    const inv = parseInvite(joinText, dbUrl)
    if (!inv) { setGMsg('That invite is not valid. Paste the whole message or link you were sent.'); return }
    enterGroup(inv)
  }
  function leaveGroup() {
    const g = grp; setGrp(null); save('group', 'null'); setOthers({}); setIncoming(null); setLinkErr(''); setGMsg('')
    if (g) removeMember(g.inv, g.id).catch(() => { /* best effort */ })
  }
  async function inviteOthers() {
    if (!grp) return
    const link = makeLink(grp.inv, location.origin + location.pathname)
    const text = `Join my bike group (${grp.name}): ${link}\n\nOr in the Bike Routes app: 👥 > Join, and paste this code:\n${makeCode(grp.inv)}`
    try { if (navigator.share) { await navigator.share({ text }); return } } catch (e: any) { if (e?.name === 'AbortError') return }
    try { await navigator.clipboard.writeText(text); setGMsg('✓ Invite copied. Paste it into a message.') } catch { setGMsg('Could not share or copy automatically.') }
  }
  async function sendRoute() {
    if (!grp) return
    if (wps.length < 2 || segs.length !== wps.length - 1) { setGMsg('Build a complete route first (wait for "Routing…" to finish).'); return }
    try {
      setGMsg('Sending…'); const ver = Date.now()
      await pushRoute(grp.inv, { profile, wps, segs }, { ver, by: grp.name, byId: grp.id })
      seenVer.current = ver; setGMsg('✓ Route sent. The others will be asked to load it.')
    } catch (e: any) { setGMsg('✗ ' + String(e.message ?? e)) }
  }
  async function loadIncoming() {
    if (!grp || !incoming || navRef.current) return
    try {
      const r = await pullRoute(grp.inv)
      if (!r) throw new Error('The shared route could not be read.')
      r.wps.slice(1).forEach((w, i) => { const a = r.wps[i]; if (!a.manualToNext && r.segs[i]?.coords?.length) primeCache(r.profile, a.lngLat, w.lngLat, r.segs[i]) })
      fitted.current = false; setProfile(r.profile); edit(() => r.wps)
      seenVer.current = incoming.ver; setIncoming(null)
    } catch (e: any) { setErr(String(e.message ?? e)) }
  }

  // while in a group: every 5 s send my position and read everyone else's
  useEffect(() => {
    if (!grp) return
    startWatch()
    let stop = false, busy = false
    const tick = async () => {
      if (busy) return
      busy = true
      try {
        const f = lastFix.current
        if (f && simRef.current == null)                          // never share the fake practice-ride position
          await pushMember(grp.inv, grp.id, { name: grp.name, color: colorFor(grp.id), lng: f.lng, lat: f.lat, hd: f.heading != null && isFinite(f.heading) ? f.heading : null, t: Date.now() })
        const r = await pullRoom(grp.inv)
        if (stop) return
        const o = { ...r.members }; delete o[grp.id]
        setOthers(o); setLinkErr('')
        if (r.meta && r.meta.ver !== seenVer.current) {
          if (r.meta.byId === grp.id) seenVer.current = r.meta.ver
          else setIncoming({ ver: r.meta.ver, by: r.meta.by })
        }
      } catch (e: any) { if (!stop) setLinkErr(String(e.message ?? e)) }
      finally { busy = false }
    }
    tick(); const iv = setInterval(tick, 5000)
    return () => { stop = true; clearInterval(iv) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grp])

  // other riders as coloured dots with their name
  useEffect(() => {
    const m = map.current
    if (!m || !ready) return
    const cur = buddyMk.current, seen = new Set<string>(), now = Date.now()
    for (const [id, b] of Object.entries(others)) {
      if (now - b.t > 10 * 60 * 1000) continue                    // gone for 10 minutes: hide
      seen.add(id)
      let mk = cur.get(id)
      if (!mk) {
        const el = document.createElement('div'); el.className = 'buddy'
        el.appendChild(document.createElement('i')); el.appendChild(document.createElement('span'))
        mk = new maplibregl.Marker({ element: el }).setLngLat([b.lng, b.lat]).addTo(m); cur.set(id, mk)
      }
      mk.setLngLat([b.lng, b.lat])
      const el = mk.getElement()
      ;(el.firstChild as HTMLElement).style.background = b.color
      ;(el.lastChild as HTMLElement).textContent = b.name         // textContent: a name can never inject HTML
      el.style.opacity = now - b.t > 90000 ? '.45' : '1'          // faded = no update for 90 s
    }
    for (const [id, mk] of [...cur]) if (!seen.has(id)) { mk.remove(); cur.delete(id) }
  }, [others, ready])

  async function doSearch() {
    if (!q.trim()) return
    if (!key) { setShowSettings(true); return }
    try {
      const c = map.current!.getCenter()
      setResults(await geocode(q, [c.lng, c.lat], key)); setErr('')
    } catch (e: any) { setErr(String(e.message ?? e)) }
  }
  const goTo = (p: Place) => map.current?.flyTo({ center: p.lngLat, zoom: 13 })
  const addPlace = (p: Place) => { edit(w => [...w, { id: uid(), lngLat: p.lngLat, name: p.label }]); goTo(p); setResults([]); setQ(''); setShowSearch(false) }

  const move = (i: number, d: number) => edit(w => {
    const n = [...w]; const j = i + d
    if (j < 0 || j >= n.length) return w;
    [n[i], n[j]] = [n[j], n[i]]; return n
  })

  function setMode(i: number, mode: string) {
    if (mode === 'auto') { edit(w => w.map((x, k) => k === i ? { ...x, manualToNext: undefined } : x)); if (drawIdx === i) setDrawIdx(null) }
    else if (mode === 'straight') { edit(w => w.map((x, k) => k === i ? { ...x, manualToNext: [] } : x)); if (drawIdx === i) setDrawIdx(null) }
    else { edit(w => w.map((x, k) => k === i ? { ...x, manualToNext: x.manualToNext ?? [] } : x)); setDrawIdx(i); setOpen(false) }
  }

  // ---- saving / loading / GPX
  function saveRoute() {
    const name = routeName.trim() || 'My route'
    const rec: Saved = { id: uid(), name, savedAt: Date.now(), profile, speed, wps,
      segs: segs.length === wps.length - 1 ? segs : [] }
    const list = [rec, ...saved.filter(r => r.name !== name)]   // same name = overwrite
    setSaved(list); save('routes', JSON.stringify(list))
  }
  function loadRoute(r: Saved) {
    r.wps.slice(1).forEach((w, i) => { const a = r.wps[i]; if (!a.manualToNext && r.segs[i]?.steps?.length) primeCache(r.profile, a.lngLat, w.lngLat, r.segs[i]) })
    fitted.current = false
    setProfile(r.profile); setSpeed(r.speed); setRouteName(r.name)
    edit(() => r.wps); setShowRoutes(false)
  }
  function deleteRoute(id: string) { const list = saved.filter(r => r.id !== id); setSaved(list); save('routes', JSON.stringify(list)) }
  function exportGPX() {
    const name = routeName.trim() || 'My route'
    const blob = new Blob([toGPX(name, wps, segs.length === wps.length - 1 ? segs : [])], { type: 'application/gpx+xml' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob); a.download = name.replace(/[^\w\- ]+/g, '_') + '.gpx'; a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 2000)
  }
  async function importGPX(f?: File) {
    if (!f) return
    try {
      const r = fromGPX(await f.text())
      fitted.current = false; setRouteName(r.name); edit(() => r.wps); setShowRoutes(false); setErr('')
    } catch (e: any) { setErr(String(e.message ?? e)) }
    if (fileEl.current) fileEl.current.value = ''
  }

  return (
    <div className="app">
      <div ref={mapEl} className="map" />

      {!navOn && <>
      <div className="top">
        <div className="searchrow">
          <button className={'glass round' + (showSearch ? ' on' : '')} title="Search" onClick={() => { setShowSearch(v => !v); setResults([]) }}>🔍</button>
          {showSearch && (
            <div className="search glass">
              <input autoFocus value={q} placeholder="Search for a place" onChange={e => setQ(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && doSearch()} />
              <button className="primary" onClick={doSearch}>Go</button>
            </div>
          )}
        </div>
        {showSearch && results.length > 0 && (
          <div className="results glass">
            {results.map((p, i) => (
              <div key={i} className="row">
                <span className="grow" onClick={() => goTo(p)}>{p.label}</span>
                <button onClick={() => addPlace(p)}>+ Add</button>
              </div>
            ))}
            <button className="link" onClick={() => setResults([])}>Close</button>
          </div>
        )}
      </div>

      <div className="fab">
        <button className="glass round" title="Satellite / map" onClick={() => setSat(s => !s)}>{sat ? '🗺' : '🛰'}</button>
        <button className="glass round" title="My location" onClick={locate}>➤</button>
        <button className={'glass round' + (tapAdd ? ' on' : '')} title="Tap map to add waypoints" onClick={() => setTapAdd(t => !t)}>📍</button>
        <button className={'glass round' + (grp ? ' on' : '')} title="Riding group" onClick={() => setShowGroup(true)}>👥</button>
        <button className="glass round" title="Settings" onClick={() => setShowSettings(true)}>⚙</button>
      </div>

      {drawIdx !== null && (
        <div className="draw glass">
          <b>Drawing leg {drawIdx + 1} → {drawIdx + 2}.</b> Tap the map to add points along the trail or road.
          <div className="tools">
            <button onClick={undo} disabled={!h.past.length}>↶ Undo point</button>
            <button className="primary" onClick={() => setDrawIdx(null)}>Done</button>
          </div>
        </div>
      )}

      </>}
      {err && <div className={'err glass' + (navOn ? ' naverr' : '')} onClick={() => setErr('')}>{err}</div>}

      {!navOn && <div ref={sheetRef} className="sheet glass" style={{
        transform: dragY !== null ? `translateY(${dragY}px)` : open ? 'translateY(0)' : `translateY(calc(100% - ${peek}px))`,
        transition: dragY !== null ? 'none' : 'transform .28s cubic-bezier(.2,.8,.2,1)' }}>
        <div ref={headRef} className="shead">
          <div className="dragzone" onPointerDown={sheetDown} onPointerMove={sheetMove} onPointerUp={sheetUp} onPointerCancel={sheetUp}>
            <div className="grab"><span /></div>
            <div className="summary">
              <div><b>{wps.length < 2 ? '–' : miles.toFixed(1)}</b> <small>miles</small></div>
              <div><b>{wps.length < 2 ? '–' : fmtTime(hours)}</b> <small>at {speed} mph</small></div>
              <div className="small">{busy ? 'Routing…' : `${wps.length} waypoint${wps.length === 1 ? '' : 's'}`}</div>
            </div>
          </div>
          {wps.length >= 2 && segs.length === wps.length - 1 && !busy && !err && (
            <div className="startrow">
              <button className="startbtn" onClick={() => startNav(false)}>▶ Start navigation</button>
              <button className="practice" onClick={() => startNav(true)}>Practice</button>
            </div>
          )}
          {hasManual && <div className="hint">Dashed segments are hand-drawn or straight lines, not routed by the cycling engine.</div>}
          {!open && wps.length === 0 && <div className="hint">Tap the map to drop waypoints. Swipe this panel up for more.</div>}
        </div>
        <div className="body">
          <div className="tools">
            <button onClick={undo} disabled={!h.past.length}>↶ Undo</button>
            <button onClick={redo} disabled={!h.future.length}>↷ Redo</button>
            <button onClick={fitRoute} disabled={!wps.length}>Fit</button>
            <button onClick={() => edit(() => [])} disabled={!wps.length}>Clear</button>
            <button className="primary" onClick={() => setShowRoutes(true)}>Routes / GPX</button>
          </div>
          <label className="field">Cycling speed (mph)
            <input type="number" min="3" max="40" value={speed}
              onChange={e => { const v = Number(e.target.value); setSpeed(v); if (v > 0) save('speed', String(v)) }} />
          </label>
          <label className="field">Route type
            <select value={profile} onChange={e => setProfile(e.target.value as Profile)}>
              <option value="cycling-regular">Regular bike</option>
              <option value="cycling-road">Road bike</option>
              <option value="cycling-mountain">Mountain / gravel</option>
            </select>
          </label>
          {wps.length > 1 && <div className="hint">Drag ≡ to reorder. Tap ⋯ for leg options.</div>}
          <div className="wplist">
            {wps.map((w, i) => {
              const tgt = rd ? rowTarget(rd) : -1
              let ty = 0
              if (rd && i !== rd.from) { if (rd.from < tgt && i > rd.from && i <= tgt) ty = -ROW_H; else if (rd.from > tgt && i < rd.from && i >= tgt) ty = ROW_H }
              const style = rd && i === rd.from ? { transform: `translateY(${rd.dy}px)` } : ty ? { transform: `translateY(${ty}px)` } : undefined
              const mode = w.manualToNext === undefined ? 'cycling route' : w.manualToNext.length ? 'hand-drawn' : 'straight line'
              const seg = segs.length === wps.length - 1 ? segs[i] : undefined
              const sub = i === wps.length - 1 ? 'Destination' : `Leg to ${i + 2}: ${seg ? (seg.meters / MI).toFixed(1) + ' mi · ' : ''}${mode}`
              return (
                <div key={w.id} className={'wprow' + (rd && i === rd.from ? ' drag' : '')} style={style}>
                  <div className="grip" title="Drag to reorder" onPointerDown={e => gripDown(e, i)} onPointerMove={gripMove} onPointerUp={gripUp} onPointerCancel={gripUp}>≡</div>
                  <span className={'badge' + (i === 0 ? ' start' : i === wps.length - 1 ? ' end' : '')}>{i + 1}</span>
                  <div className="grow">
                    <div className="nm">{w.name ?? `${w.lngLat[1].toFixed(4)}, ${w.lngLat[0].toFixed(4)}`}</div>
                    <div className="sub">{sub}</div>
                  </div>
                  <button className="dots" title="Options" onClick={() => setMenuIdx(i)}>⋯</button>
                </div>
              )
            })}
          </div>
        </div>
      </div>}

      {navOn && (<>
        <div className="navbanner glass">
          {isSim && <div className="chip">PRACTICE RIDE · {SIM}× speed, no real GPS</div>}
          {!navUi.hasFix ? <div className="big">Waiting for GPS…</div>
            : navUi.arrived ? <div className="big">You have arrived ⚑</div>
            : navUi.off ? (
              <div>
                <div className="big red">Off route</div>
                <div>You are {fmtDist(navUi.offDist)} from your planned route.</div>
                {back && <div className="small">{back.straight ? 'Straight-line direction back (no cycling route available):' : 'Cycling route back:'} {fmtDist(back.meters)}{lastPos.current && navRef.current?.st.rejoin ? `, head ${compass(bearing(lastPos.current, navRef.current.st.rejoin))}` : ''}</div>}
                <div className="tools"><button className="primary" onClick={guideBack}>Guide me back</button></div>
              </div>
            ) : navUi.cue ? (
              <div className="row nb">
                <div className="arrow">{arrowFor(navUi.cue.type)}</div>
                <div className="grow">
                  <div className="dist">{fmtDist(navUi.cueDist)}</div>
                  <div className="txt">{navUi.cue.text}</div>
                  {!navUi.cue.genuine && <div className="est">≈ Estimated from the route's shape, not a routing instruction</div>}
                </div>
              </div>
            ) : <div className="big">Continue to destination</div>}
          {navUi.hasFix && !navUi.off && !navUi.arrived && navUi.wpN && <div className="small">Waypoint {navUi.wpN} in {fmtDist(navUi.wpDist)}</div>}
        </div>
        <div className="fab">
          {!follow && <button className="glass round on" title="Recenter" onClick={recenter}>◎</button>}
          <button className={'glass round' + (voice ? ' on' : '')} title="Spoken directions" onClick={() => { voiceRef.current = !voice; setVoice(!voice); if (voice) { try { speechSynthesis.cancel() } catch { /* ignore */ } } }}>{voice ? '🔊' : '🔇'}</button>
        </div>
        <div className="navpanel glass">
          <div className="stats">
            <div><b>{navUi.speedMph.toFixed(1)}</b><small>mph</small></div>
            <div><b>{(navUi.remainingM / MI).toFixed(1)}</b><small>mi left</small></div>
            <div><b>{navUi.hasFix ? clock(navUi.etaMs) : '–'}</b><small>ETA</small></div>
            <div><b>{(navUi.traveledM / MI).toFixed(1)}</b><small>mi done</small></div>
          </div>
          <button className="endnav" onClick={endNav}>End navigation</button>
        </div>
      </>)}

      {grp && linkErr && !showGroup && <div className="toast glass" style={{ color: '#ff453a' }} onClick={() => setLinkErr('')}>Group: {linkErr}</div>}
      {grp && incoming && !showGroup && (
        <div className="toast glass">
          <div><b>{incoming.by}</b> shared a route.</div>
          {navOn ? <div className="small">Finish navigation to load it.</div> : (
            <div className="tools">
              <button className="primary" onClick={loadIncoming}>Load it</button>
              <button onClick={() => setIncoming(null)}>Not now</button>
            </div>)}
        </div>
      )}

      {menuIdx !== null && wps[menuIdx] && (() => {
        const i = menuIdx, w = wps[i], last = i === wps.length - 1
        const mode = w.manualToNext === undefined ? 'auto' : (drawIdx === i || w.manualToNext.length > 0) ? 'draw' : 'straight'
        return (
          <div className="modal" onClick={() => setMenuIdx(null)}>
            <div className="card glass menu" onClick={e => e.stopPropagation()}>
              <h3>Waypoint {i + 1}</h3>
              <div className="small">{w.name ?? `${w.lngLat[1].toFixed(4)}, ${w.lngLat[0].toFixed(4)}`}</div>
              {!last && <>
                <div className="small" style={{ marginTop: 12 }}>Leg from {i + 1} to {i + 2}</div>
                <div className="seg3">
                  {([['auto', 'Cycling route'], ['straight', 'Straight line'], ['draw', 'Draw by hand']] as const).map(([k, label]) => (
                    <button key={k} className={mode === k ? 'primary' : ''} onClick={() => { setMode(i, k); setMenuIdx(null) }}>{label}</button>
                  ))}
                </div>
              </>}
              <div className="tools">
                <button onClick={() => { map.current?.flyTo({ center: w.lngLat, zoom: 15 }); setOpen(false); setMenuIdx(null) }}>Show on map</button>
                <button onClick={() => { move(i, -1); setMenuIdx(null) }} disabled={i === 0}>Move up</button>
                <button onClick={() => { move(i, 1); setMenuIdx(null) }} disabled={last}>Move down</button>
              </div>
              <div className="tools"><button className="danger" onClick={() => { edit(all => all.filter(x => x.id !== w.id)); setMenuIdx(null) }}>Delete waypoint</button></div>
              <button className="link" onClick={() => setMenuIdx(null)}>Close</button>
            </div>
          </div>
        )
      })()}

      {showGroup && (
        <div className="modal" onClick={() => setShowGroup(false)}>
          <div className="card glass" onClick={e => e.stopPropagation()}>
            <h3>Riding group</h3>
            {!grp ? <>
              <label className="field">Your name
                <input value={myName} placeholder="e.g. Eli" maxLength={24} onChange={e => setMyName(e.target.value)} />
              </label>
              <div className="tools"><button className="primary" onClick={startGroup}>Start a new group</button></div>
              <label className="field">Or join one: paste the invite you were sent
                <input value={joinText} placeholder="paste link or code" autoCapitalize="off" autoCorrect="off" onChange={e => setJoinText(e.target.value)} />
              </label>
              <div className="tools"><button onClick={joinGroup} disabled={!joinText.trim()}>Join group</button></div>
            </> : <>
              <p className="small">You are in a group as <b>{grp.name}</b>. Your location is shared only while this app is open on your screen. Press Leave group to stop sharing.</p>
              <div className="tools">
                <button className="primary" onClick={inviteOthers}>Invite someone</button>
                <button onClick={sendRoute} disabled={wps.length < 2}>Send my route to group</button>
              </div>
              <div className="list">
                {Object.keys(others).length === 0 && <p className="small">No one else has shown up yet. Share the invite.</p>}
                {Object.entries(others).map(([id, b]) => {
                  const age = Math.max(0, Math.round((Date.now() - b.t) / 1000)), p = lastPos.current
                  return (
                    <div key={id} className="row">
                      <span className="dot" style={{ background: b.color }} />
                      <span className="grow">{b.name}</span>
                      <small>{age < 90 ? 'live' : `${Math.round(age / 60)} min ago`}{p ? ` · ${fmtDist(hav(p, [b.lng, b.lat]))}` : ''}</small>
                    </div>
                  )
                })}
              </div>
              {linkErr && <p className="small" style={{ color: '#ff453a' }}>{linkErr}</p>}
              <div className="tools"><button className="danger" onClick={leaveGroup}>Leave group</button></div>
            </>}
            {gMsg && <p className="small" style={{ color: gMsg.startsWith('✗') ? '#ff453a' : undefined }}>{gMsg}</p>}
            <button className="link" onClick={() => { setShowGroup(false); setGMsg('') }}>Close</button>
          </div>
        </div>
      )}

      {showRoutes && (
        <div className="modal" onClick={() => setShowRoutes(false)}>
          <div className="card glass" onClick={e => e.stopPropagation()}>
            <h3>Routes</h3>
            <label className="field">Route name
              <input value={routeName} onChange={e => setRouteName(e.target.value)} />
            </label>
            <div className="tools">
              <button className="primary" onClick={saveRoute} disabled={wps.length < 2}>Save on this device</button>
              <button onClick={exportGPX} disabled={wps.length < 2}>Export GPX</button>
              <button onClick={() => fileEl.current?.click()}>Import GPX</button>
              <input ref={fileEl} type="file" accept=".gpx,application/gpx+xml,text/xml,application/xml" hidden
                onChange={e => importGPX(e.target.files?.[0])} />
            </div>
            <div className="list">
              {saved.length === 0 && <p className="small">No saved routes yet.</p>}
              {saved.map(r => (
                <div key={r.id} className="row">
                  <span className="grow">{r.name}<br /><small>{r.wps.length} waypoints · {new Date(r.savedAt).toLocaleDateString()}</small></span>
                  <button onClick={() => loadRoute(r)}>Load</button>
                  <button onClick={() => deleteRoute(r.id)}>✕</button>
                </div>
              ))}
            </div>
            <button className="link" onClick={() => setShowRoutes(false)}>Close</button>
          </div>
        </div>
      )}

      {showSettings && (
        <div className="modal" onClick={() => key && setShowSettings(false)}>
          <div className="card glass" onClick={e => e.stopPropagation()}>
            <h3>Settings</h3>
            <label className="field">openrouteservice API key
              <input value={keyDraft} placeholder="paste your key here" autoCapitalize="off" autoCorrect="off"
                onChange={e => setKeyDraft(e.target.value)} />
            </label>
            <p className="small">Free key from openrouteservice.org. It is stored only on this device.</p>
            <p className="small">App version: {__BUILD__}</p>
            {testMsg && <p className="small" style={{ color: testMsg.startsWith('✓') ? '#30d158' : '#ff453a' }}>{testMsg}</p>}
            <label className="field">Group server address (only to START a group)
              <input value={dbDraft} placeholder="https://NAME-default-rtdb.firebaseio.com" autoCapitalize="off" autoCorrect="off" onChange={e => setDbDraft(e.target.value)} />
            </label>
            <p className="small">Friends who join by invite do not need this. Steps are in the instructions I gave you.</p>
            {gTest && <p className="small" style={{ color: gTest.startsWith('✓') ? '#30d158' : '#ff453a' }}>{gTest}</p>}
            <div className="tools"><button onClick={async () => { const n = normalizeUrl(dbDraft); if (!n) { setGTest('✗ The address should look like https://NAME-default-rtdb.firebaseio.com'); return } setGTest('Testing…'); setGTest(await testServer(n)) }}>Test group server</button></div>
            <div className="tools">
              <button onClick={() => setTheme(t => t === 'auto' ? 'light' : t === 'light' ? 'dark' : 'auto')}>Theme: {theme}</button>
              <button onClick={async () => { setTestMsg('Testing…'); setTestMsg(await testKey(keyDraft.trim())) }}>Test key</button>
              <button className="primary" onClick={() => {
                const u = dbDraft.trim(), n = u ? normalizeUrl(u) : ''
                if (u && !n) { setGTest('✗ The group server address should look like https://NAME-default-rtdb.firebaseio.com'); return }
                const k = keyDraft.trim(); save('ors_key', k); setKey(k); save('group_db', n ?? ''); setDbUrl(n ?? ''); setShowSettings(false)
              }}>Save</button>
            </div>
            <button className="link" onClick={() => setShowSettings(false)}>Close</button>
          </div>
        </div>
      )}
    </div>
  )
}
