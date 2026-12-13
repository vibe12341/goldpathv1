// Live BMTC bus positions from the unofficial Namma BMTC 2.0 (Chalo) API, described in namma-bmtc-20-openapi.json:
// routes that run along each corridor, then a Socket.IO snapshot of their vehicles every 30 s (the only way the API
// lists running buses). A few buses on a corridor are also looked up on /vasudha/location each poll, which gives the
// bus's own GPS speed, heading and halt state; every other bus gets a speed from two of its fixes. BMTC_MODE=mock turns the
// feed off (traffic stays simulated).
import { haversineM, type RoadGraph } from './graph.ts'

const API = 'https://production.zophop.com'
const POLL_MS = 30_000
const WINDOW_MS = 15 * 60_000 // speeds older than this no longer count as live traffic
const MAX_FIX_AGE_MS = 5 * 60_000 // the feed also returns the last fix of buses that went quiet months ago
const FULL_SCAN_MS = 10 * 60_000 // between full scans, polls ask only for routes that had buses (an API we don't own)
const CORRIDOR_M = 300
// CloudFront blocks /vasudha/location (403) after ~250 lookups in 5 minutes; 5 per poll is 50 per 5 minutes
const MAX_DETAILS = 5
const DETAILS_PAUSE_MS = 30 * 60_000 // after a 403/429, leave /vasudha/location alone this long
const DWELL_M = 100 // a halted bus this close to a stop is boarding; farther away it is stuck in traffic
// shortcut: the road graph is a ~1 km synthetic grid, so a bus maps to the nearest grid edge within about half a cell;
// tighten to ~50 m once the graph is built from real OpenStreetMap roads.
const MATCH_M = 600
const M_PER_DEG = 111_195

export interface Corridor { corridor_id: string; polyline: number[][] }
export interface BusFix { id: string; lat: number; lon: number; t: number; halted: boolean; route?: string }
export interface SpeedSample { segment_id: string; corridor_id: string | null; kph: number; t: number; bus: string }
/** One /vasudha/location record. pSp and the halt block are not in the spec; pSp matched speeds derived from
 * positions to a median 3.4 km/h when checked against 40 moving buses, so it is km/h. */
export interface BusDetail { lat: number; lon: number; t: number; kph: number; bearing: number; halted: boolean; terminal: boolean }
type Vasudha = {
  lP?: { lt?: number; ln?: number; tS?: number; pSp?: number }
  bearing?: number
  hS?: { hS?: string; hInf?: { atT?: boolean; atD?: boolean } }
}

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) })
  if (!r.ok) throw new Error(`BMTC HTTP ${r.status}`)
  return (await r.json()) as T
}

/** Distance (m) from point p to segment a-b, all [lat, lon]; also the dot product of b-a with dir, to compare headings. */
function toSegment(p: number[], a: number[], b: number[], dir: number[] = [0, 0]) {
  const kx = Math.cos((p[0] * Math.PI) / 180)
  const ex = (b[1] - a[1]) * kx, ey = b[0] - a[0]
  const px = (p[1] - a[1]) * kx, py = p[0] - a[0]
  const t = Math.max(0, Math.min(1, (px * ex + py * ey) / (ex * ex + ey * ey || 1)))
  return { m: Math.hypot(px - t * ex, py - t * ey) * M_PER_DEG, dot: ex * dir[1] * kx + ey * dir[0] }
}

export function corridorOf(corridors: Corridor[], lat: number, lon: number): string | null {
  for (const c of corridors) {
    for (let i = 1; i < c.polyline.length; i++) {
      if (toSegment([lat, lon], c.polyline[i - 1], c.polyline[i]).m <= CORRIDOR_M) return c.corridor_id
    }
  }
  return null
}

/** The graph edge nearest to `at` that points the way the bus went (`dir` as [dlat, dlon]). */
function matchSegment(G: RoadGraph, at: number[], dir: number[]): string | null {
  let best: string | null = null
  let bestM = MATCH_M
  for (const e of G.edges) {
    const { m, dot } = toSegment(at, e.coords[0], e.coords[e.coords.length - 1], dir)
    if (dot >= 0 && m < bestM) { // dot < 0: the bus drove this edge's opposite twin
      bestM = m
      best = e.segment_id
    }
  }
  return best
}

/** New speed samples from a snapshot; `last` keeps each bus's previous fix between snapshots. */
export function ingest(G: RoadGraph, corridors: Corridor[], last: Map<string, BusFix>, fixes: BusFix[], now: number): SpeedSample[] {
  const out: SpeedSample[] = []
  for (const f of fixes) {
    if (now - f.t > MAX_FIX_AGE_MS) continue
    const p = last.get(f.id)
    if (p && f.t <= p.t) continue // same fix again (a bus shows up under several routes)
    last.set(f.id, f)
    if (!p) continue
    const dt = (f.t - p.t) / 1000
    if (dt < 10 || dt > 300 || f.halted || p.halted) continue
    const kph = (haversineM(p.lat, p.lon, f.lat, f.lon) / dt) * 3.6
    if (kph > 80) continue // GPS jump
    const seg = matchSegment(G, [(p.lat + f.lat) / 2, (p.lon + f.lon) / 2], [f.lat - p.lat, f.lon - p.lon])
    if (seg) out.push({ segment_id: seg, corridor_id: corridorOf(corridors, (p.lat + f.lat) / 2, (p.lon + f.lon) / 2), kph, t: f.t, bus: f.id })
  }
  return out
}

/** A speed sample from one /vasudha/location record: the bus's GPS speed where it is, on the edge it is heading along.
 * Drop halted buses boarding at a stop before calling this. */
export function sampleFromDetail(G: RoadGraph, corridors: Corridor[], last: Map<string, BusFix>, id: string, d: BusDetail, now: number): SpeedSample | null {
  if (d.terminal || now - d.t > MAX_FIX_AGE_MS || !(d.kph >= 0 && d.kph <= 100)) return null
  const p = last.get(id)
  if (p && d.t <= p.t) return null // fix hasn't moved on since the last poll
  last.set(id, { id, lat: d.lat, lon: d.lon, t: d.t, halted: d.halted, route: p?.route })
  const rad = (d.bearing * Math.PI) / 180
  const dir = Number.isFinite(rad) ? [Math.cos(rad), Math.sin(rad) / Math.cos((d.lat * Math.PI) / 180)] : [0, 0]
  const seg = matchSegment(G, [d.lat, d.lon], dir)
  return seg ? { segment_id: seg, corridor_id: corridorOf(corridors, d.lat, d.lon), kph: d.kph, t: d.t, bus: id } : null
}

/** /vasudha/location for each bus; a bus whose lookup fails is left out. `blocked`: the server refused (403/429). */
async function fetchDetails(ids: string[]): Promise<{ details: Map<string, BusDetail>; blocked: boolean }> {
  const out = new Map<string, BusDetail>()
  let blocked = false
  await Promise.all(ids.map(async (id) => {
    try {
      const r = await getJson<Vasudha | null>(`${API}/vasudha/location/bengaluru/BMTC/bus/${encodeURIComponent(id)}`)
      const p = r?.lP
      if (!r || !p || !Number.isFinite(p.lt) || !Number.isFinite(p.ln) || !Number.isFinite(p.tS) || !Number.isFinite(p.pSp)) return
      out.set(id, {
        lat: p.lt!, lon: p.ln!, t: p.tS!, kph: p.pSp!, bearing: r.bearing ?? NaN,
        halted: r.hS?.hS === 'HALT' || r.hS?.hS === 'SOFT_HALT',
        terminal: r.hS?.hInf?.atT === true || r.hS?.hInf?.atD === true,
      })
    } catch (e) {
      if (e instanceof Error && /HTTP (403|429)/.test(e.message)) blocked = true
      // this bus falls back to the speed from two of its fixes
    }
  }))
  return { details: out, blocked }
}

/** Route ids of buses that run along each corridor: routes between the stops at consecutive waypoints, both ways
 * (few routes run a whole corridor end to end). */
async function discoverRoutes(corridors: Corridor[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>() // route id -> route name, e.g. 500-D
  const stop = async ([lat, lon]: number[]) =>
    (await getJson<{ stop_id: string }[]>(`${API}/scheduler_v4/v4/bengaluru/nearby/stops?lat=${lat}&lon=${lon}&transitMode=bus`))[0]?.stop_id
  for (const c of corridors) {
    try {
      const stops = await Promise.all(c.polyline.map(stop))
      for (let i = 1; i < stops.length; i++) {
        const [a, b] = [stops[i - 1], stops[i]]
        if (!a || !b) continue
        for (const [from, to] of [[a, b], [b, a]]) {
          const rs = await getJson<{ routeId: string; routeName?: string }[]>(`${API}/scheduler_v4/v5/bengaluru/routesbetweenstops?fromStopId=${from}&toStopId=${to}&mTicketEnabled=true`)
          for (const r of rs) ids.set(r.routeId, r.routeName ?? r.routeId)
        }
      }
    } catch {
      // one corridor failing still leaves the others; an empty result is retried next poll
    }
  }
  if (!ids.size) throw new Error('No BMTC routes found along the corridors')
  return ids
}

/** One Socket.IO (Engine.IO 3) snapshot of every vehicle on the given routes, and which routes had a fresh fix. */
async function snapshot(routeIds: string[]): Promise<{ fixes: BusFix[]; active: string[] }> {
  const cfg = await getJson<{ connection: { baseUrl: string; path: string } }>(
    `${API}/configuration/crts/live/v2/cities/bengaluru?meta=${encodeURIComponent('{"appVer":1340}')}`)
  const url = `${cfg.connection.baseUrl.replace(/^http/, 'ws')}${cfg.connection.path}/?EIO=3&transport=websocket`
  return new Promise((resolve, reject) => {
    const fixes: BusFix[] = []
    const active = new Set<string>()
    let replies = 0
    const ws = new WebSocket(url)
    const done = (err?: Error) => {
      clearTimeout(timer)
      ws.close()
      if (err && !replies) reject(err)
      else resolve({ fixes, active: [...active] }) // a timeout after some replies still keeps what arrived
    }
    const timer = setTimeout(() => done(new Error('BMTC live socket timed out')), 15_000)
    ws.onerror = () => done(new Error('BMTC live socket failed'))
    ws.onmessage = (e) => {
      const m = String(e.data)
      if (m === '40') {
        routeIds.forEach((r, i) => ws.send('42' + JSON.stringify(['once', JSON.stringify({ requestId: String(i), ref: `routes:${r}` })])))
        return
      }
      if (!m.startsWith('42')) return
      try {
        const [event, body] = JSON.parse(m.slice(2))
        if (event !== 'message') return
        const msg = JSON.parse(body) as { ref?: string; res?: Record<string, unknown> }
        for (const raw of Object.values(msg.res ?? {})) {
          const v = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Record<string, unknown>
          if (typeof v?.vNo === 'string' && Number.isFinite(v._latitude) && Number.isFinite(v._longitude) && Number.isFinite(v.tS)) {
            fixes.push({ id: v.vNo, lat: v._latitude as number, lon: v._longitude as number, t: v.tS as number, halted: v._isHalted === true, route: msg.ref?.slice('routes:'.length) })
            if (Date.now() - (v.tS as number) <= MAX_FIX_AGE_MS && msg.ref) active.add(msg.ref.slice('routes:'.length))
          }
        }
      } catch {
        return // a malformed frame from an API we don't control must not crash the server
      }
      if (++replies === routeIds.length) done()
    }
  })
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}

export class BmtcFeed {
  status = {
    last_success: null as string | null,
    last_attempt: null as string | null,
    last_error: null as string | null,
    records_last_run: 0,
    gps_speed_buses: 0, // of those, buses whose speed came from /vasudha/location
    gps_speed_paused_until: null as string | null, // set while /vasudha/location is refusing us
    mode: (process.env.BMTC_MODE === 'mock' ? 'mock' : 'live') as 'live' | 'mock',
  }
  private samples: SpeedSample[] = []
  /** Samples the last poll added (the trainer reads them). */
  lastNew: SpeedSample[] = []
  private readonly last = new Map<string, BusFix>()
  private detailsPausedUntil = 0
  private readonly stopNear = new Map<string, boolean>() // ~100 m cell -> a stop within DWELL_M; stops don't move
  private routeIds: string[] = []
  private routeNames = new Map<string, string>()
  private active: string[] = []
  private lastFullScan = 0
  private busy = false
  private readonly G: RoadGraph
  private corridors: Corridor[]

  constructor(G: RoadGraph, corridors: Corridor[]) {
    this.G = G
    this.corridors = [...corridors]
  }

  /** Follow buses along more corridors (same id replaces); routes are looked up again on the next poll. */
  addCorridors(cs: Corridor[]) {
    const ids = new Set(cs.map((c) => c.corridor_id))
    this.corridors = [...this.corridors.filter((c) => !ids.has(c.corridor_id)), ...cs]
    this.routeIds = []
    this.active = []
  }

  start(onData: () => void) {
    if (this.status.mode === 'mock') return
    const run = () => void this.poll().then(onData, () => {})
    run()
    setInterval(run, POLL_MS).unref()
  }

  async poll() {
    if (this.busy) return
    this.busy = true
    this.status.last_attempt = new Date().toISOString()
    try {
      if (!this.routeIds.length) {
        this.routeNames = await discoverRoutes(this.corridors)
        this.routeIds = [...this.routeNames.keys()]
      }
      const full = !this.active.length || Date.now() - this.lastFullScan > FULL_SCAN_MS
      const { fixes, active } = await snapshot(full ? this.routeIds : this.active)
      if (full) {
        this.active = active
        this.lastFullScan = Date.now()
      }
      const now = Date.now()
      const onCorridor = [...new Set(fixes.filter((f) => now - f.t <= MAX_FIX_AGE_MS && corridorOf(this.corridors, f.lat, f.lon)).map((f) => f.id))]
      // a random few each poll, so over time every corridor bus gets a GPS-speed reading
      const pick = onCorridor.sort(() => Math.random() - 0.5).slice(0, MAX_DETAILS)
      const { details, blocked } = now < this.detailsPausedUntil ? { details: new Map<string, BusDetail>(), blocked: false } : await fetchDetails(pick)
      if (blocked) this.detailsPausedUntil = now + DETAILS_PAUSE_MS
      this.status.gps_speed_paused_until = now < this.detailsPausedUntil ? new Date(this.detailsPausedUntil).toISOString() : null
      const measured: SpeedSample[] = []
      for (const [id, d] of details) {
        if (d.halted && await this.atStop(d.lat, d.lon)) continue // boarding, not traffic
        const s = sampleFromDetail(this.G, this.corridors, this.last, id, d, now)
        if (s) measured.push(s)
      }
      const rest = fixes.filter((f) => !details.has(f.id))
      this.lastNew = [...measured, ...ingest(this.G, this.corridors, this.last, rest, now)]
      this.samples = [...this.fresh(now), ...this.lastNew]
      this.status.gps_speed_buses = details.size
      for (const [id, f] of this.last) if (now - f.t > WINDOW_MS) this.last.delete(id)
      this.status.records_last_run = fixes.filter((f) => now - f.t <= MAX_FIX_AGE_MS).length
      this.status.last_success = new Date(now).toISOString()
      this.status.last_error = null
    } catch (e) {
      this.status.last_error = e instanceof Error ? e.message : String(e)
      throw e
    } finally {
      this.busy = false
    }
  }

  private async atStop(lat: number, lon: number): Promise<boolean> {
    const key = `${lat.toFixed(3)},${lon.toFixed(3)}`
    let near = this.stopNear.get(key)
    if (near === undefined) {
      try {
        const stops = await getJson<{ distance?: number }[]>(`${API}/scheduler_v4/v4/bengaluru/nearby/stops?lat=${lat}&lon=${lon}&transitMode=bus`)
        near = (stops[0]?.distance ?? Infinity) <= DWELL_M
        this.stopNear.set(key, near)
      } catch {
        return true // unknown: leave the halt out rather than report a jam that may be a stop
      }
    }
    return near
  }

  /** Buses with a fix from the last 5 minutes: number, position, halt flag and latest measured speed. */
  buses(now = Date.now()) {
    const kph = new Map(this.fresh(now).map((s) => [s.bus, s.kph])) // samples are in time order: the last one wins
    return [...this.last.values()].filter((f) => now - f.t <= MAX_FIX_AGE_MS).map((f) => ({
      bus_no: f.id, route_name: f.route ? this.routeNames.get(f.route) ?? null : null,
      lat: f.lat, lon: f.lon, timestamp: new Date(f.t).toISOString(), halted: f.halted,
      speed_kph: kph.has(f.id) ? Number(kph.get(f.id)!.toFixed(1)) : null,
    }))
  }

  /** Samples from the last 15 minutes. */
  fresh(now = Date.now()) {
    return this.samples.filter((s) => now - s.t < WINDOW_MS)
  }

  /** Median live speed per road segment. */
  speeds(): Map<string, { kph: number; n: number }> {
    const by = new Map<string, number[]>()
    for (const s of this.fresh()) by.set(s.segment_id, [...(by.get(s.segment_id) ?? []), s.kph])
    return new Map([...by].map(([sid, v]) => [sid, { kph: median(v), n: v.length }]))
  }

  /** Median live speed, sample count and distinct buses per corridor, for corridors with live samples. */
  corridorSpeeds(): Map<string, { kph: number; n: number; buses: number }> {
    const by = new Map<string, SpeedSample[]>()
    for (const s of this.fresh()) if (s.corridor_id) by.set(s.corridor_id, [...(by.get(s.corridor_id) ?? []), s])
    return new Map([...by].map(([cid, v]) => [cid, { kph: median(v.map((s) => s.kph)), n: v.length, buses: new Set(v.map((s) => s.bus)).size }]))
  }
}
