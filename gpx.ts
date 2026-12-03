import type { LngLat, Segment, Waypoint } from './routing'
import { uid } from './routing'

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Waypoints are <wpt>; the full line is a <trk> so other apps can draw it. Hand-drawn points ride in <extensions>. */
export function toGPX(name: string, wps: Waypoint[], segs: Segment[]): string {
  const w = wps.map((p, i) => {
    const ext = p.manualToNext ? `<extensions><bp_manual>${p.manualToNext.map(c => `${c[1]},${c[0]}`).join(' ')}</bp_manual></extensions>` : ''
    return `<wpt lat="${p.lngLat[1]}" lon="${p.lngLat[0]}"><name>${esc(p.name ?? `Waypoint ${i + 1}`)}</name>${ext}</wpt>`
  }).join('')
  const pts = segs.flatMap(s => s.coords).map(c => `<trkpt lat="${c[1]}" lon="${c[0]}"></trkpt>`).join('')
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Bike Route Planner" xmlns="http://www.topografix.com/GPX/1/1"><metadata><name>${esc(name)}</name></metadata>${w}<trk><name>${esc(name)}</name><trkseg>${pts}</trkseg></trk></gpx>`
}

export function fromGPX(text: string): { name: string; wps: Waypoint[] } {
  const doc = new DOMParser().parseFromString(text, 'application/xml')
  if (doc.querySelector('parsererror')) throw new Error('That file is not valid GPX.')
  const pt = (e: Element): LngLat => [Number(e.getAttribute('lon')), Number(e.getAttribute('lat'))]
  const name = doc.querySelector('metadata > name, trk > name, rte > name')?.textContent?.trim() || 'Imported route'
  let pts = [...doc.querySelectorAll('wpt')]
  if (pts.length < 2) pts = [...doc.querySelectorAll('rtept')]
  if (pts.length >= 2) {
    const wps = pts.map(e => {
      const raw = e.querySelector('bp_manual')?.textContent?.trim()
      const manual = raw === undefined ? undefined
        : raw === '' ? []
        : raw.split(/\s+/).map(s => { const [la, lo] = s.split(',').map(Number); return [lo, la] as LngLat })
      return { id: uid(), lngLat: pt(e), name: e.querySelector('name')?.textContent || undefined, manualToNext: manual }
    })
    delete wps[wps.length - 1].manualToNext
    return { name, wps }
  }
  // Track-only file (e.g. from another app): keep its exact line as one hand-drawn segment.
  const trk = [...doc.querySelectorAll('trkpt')].map(pt)
  if (trk.length < 2) throw new Error('No route found in that GPX file.')
  const inner = trk.slice(1, -1)
  const step = Math.max(1, Math.ceil(inner.length / 1500))
  const thin = inner.filter((_, i) => i % step === 0)
  return { name, wps: [
    { id: uid(), lngLat: trk[0], name: 'Start', manualToNext: thin },
    { id: uid(), lngLat: trk[trk.length - 1], name: 'End' },
  ] }
}
