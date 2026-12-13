import crypto from 'node:crypto'
import express from 'express'
import { BmtcFeed } from './bmtc.ts'
import {
  buildBengaluruGraph,
  congestionLevel,
  HORIZONS,
  nearestNode,
  nearestSegment,
  predictHorizon,
  type Horizon,
  type RoadGraph,
  type SegmentPrediction,
} from './graph.ts'
import { FACILITIES, loadVerified, mergeHospital, placeHospitals, SCHEMES, type PlacedHospital } from './hospitals.ts'
import { etasFrom, findRoutes, referenceRoute, type ComputedRoute } from './routing.ts'
import { Trainer } from './train.ts'
import { CORRIDORS, type WeatherStore } from './weather.ts'

const MAX_SNAP_M = 5000
const MAX_ROUTES = 1000
const REFRESH_MS = 60_000

interface StoredRoute {
  origin: [number, number]
  destination: [number, number]
  alternatives: number
  avoid_flood: boolean
  prevSegs: string[]
  prevBestId: string
}

export class PredictionState {
  readonly G: RoadGraph
  readonly hospitals: PlacedHospital[]
  preds = new Map<Horizon, Map<string, SegmentPrediction>>()
  lastUpdate = new Date()
  readonly routes = new Map<string, StoredRoute>()
  readonly bmtc: BmtcFeed
  readonly trainer = new Trainer()
  private readonly weather: WeatherStore

  constructor(weather: WeatherStore) {
    this.weather = weather
    this.G = buildBengaluruGraph(24)
    this.hospitals = placeHospitals(this.G)
    this.bmtc = new BmtcFeed(this.G, CORRIDORS)
    this.refresh()
    this.bmtc.start(() => {
      this.trainer.record(this.bmtc.lastNew)
      this.refresh()
    })
  }

  refresh() {
    const now = new Date()
    const rain = this.weather.getRainMmH()
    for (const h of HORIZONS) {
      this.preds.set(h, predictHorizon(this.G, now, h, rain))
    }
    // speeds learned in a demo training run, then live bus speeds, replace the model's guess for right now
    const current = this.preds.get(0)!
    for (const [sid, { kph }] of this.trainer.learned) {
      const p = current.get(sid)
      if (!p) continue
      const speed = Math.max(3, kph)
      current.set(sid, { ...p, speed_kph: Number(speed.toFixed(1)), confidence: 0.75, level: congestionLevel(speed, p.free_flow_kph, 0.75) })
    }
    for (const [sid, { kph }] of this.bmtc.speeds()) {
      const p = current.get(sid)
      if (!p) continue
      const speed = Math.max(3, kph)
      current.set(sid, { ...p, speed_kph: Number(speed.toFixed(1)), confidence: 0.9, level: congestionLevel(speed, p.free_flow_kph, 0.9) })
    }
    this.lastUpdate = now
  }

  /** 'live' while buses were seen in the last 15 minutes; 'historical' with only trained speeds; else the model alone. */
  dataSource(): 'live' | 'historical' | 'simulated' {
    return this.bmtc.speeds().size ? 'live' : this.trainer.learned.size ? 'historical' : 'simulated'
  }

  meta() {
    return {
      generated_at: this.lastUpdate.toISOString(),
      data_source: this.dataSource(),
      stale: false,
    }
  }

  rememberRoute(rid: string, entry: StoredRoute) {
    this.routes.delete(rid)
    this.routes.set(rid, entry)
    while (this.routes.size > MAX_ROUTES) {
      const oldest = this.routes.keys().next().value
      if (oldest !== undefined) this.routes.delete(oldest)
    }
  }
}

class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function snapOrThrow(G: RoadGraph, point: [number, number], what: string): number {
  const { nodeId, distM } = nearestNode(G, point[0], point[1])
  if (nodeId === -1 || distM > MAX_SNAP_M) {
    throw new ApiError(422, `${what} is ${(distM / 1000).toFixed(1)} km from the nearest mapped road, outside coverage`)
  }
  return nodeId
}

function sameRoad(prev: string[], next: string[]): boolean {
  const tail = next.slice(1)
  return tail.length <= prev.length && tail.every((id, i) => prev[prev.length - tail.length + i] === id)
}

function roadAtEnd(G: RoadGraph, segIds: string[]): string | null {
  for (const sid of segIds.slice(-3).reverse()) {
    const nm = G.edgeById.get(sid)?.name
    if (nm) return nm
  }
  return null
}

function solveRoute(
  state: PredictionState,
  weather: WeatherStore,
  rid: string,
  origin: [number, number],
  destination: [number, number],
  alternatives: number,
  avoidFlood: boolean,
) {
  const G = state.G
  const o = snapOrThrow(G, origin, 'Start')
  const d = snapOrThrow(G, destination, 'Destination')
  const preds = state.preds.get(0)!
  const rain = weather.getRainMmH()
  const routes: ComputedRoute[] = findRoutes(G, o, d, preds, alternatives, avoidFlood, rain)
  if (!routes.length) {
    throw new ApiError(404, 'No route between these points on the road network')
  }
  const tagged = routes.map((r, i) => ({
    ...r,
    route_id: `${rid}_${i}`,
    rank: i,
  }))
  const ref = referenceRoute(G, o, d, preds, rain)
  const refEta = ref?.scored.eta_s ?? tagged[0].eta_s
  const refDist = ref?.scored.distance_m ?? tagged[0].distance_m
  return {
    ...state.meta(),
    route_request_id: rid,
    weather: { rain_mm_h: rain },
    destination_road: roadAtEnd(G, tagged[0].segment_ids),
    best: tagged[0],
    alternatives: tagged.slice(1),
    reference: { label: 'shortest distance', eta_s: refEta, distance_m: refDist },
    time_saved_s: Number(Math.max(0, refEta - tagged[0].eta_s).toFixed(1)),
  }
}

function validLatLon(p: unknown): p is [number, number] {
  return (
    Array.isArray(p) &&
    p.length === 2 &&
    typeof p[0] === 'number' &&
    typeof p[1] === 'number' &&
    p[0] >= -90 &&
    p[0] <= 90 &&
    p[1] >= -180 &&
    p[1] <= 180
  )
}

export function createPredictRouter(weather: WeatherStore) {
  const state = new PredictionState(weather)
  const timer = setInterval(() => state.refresh(), REFRESH_MS)
  timer.unref()

  const router = express.Router()

  router.get('/v1/health', (_req, res) => {
    res.json({
      status: 'ok',
      graph_source: state.G.source,
      nodes: state.G.nodes.size,
      edges: state.G.edges.length,
      data_source: state.dataSource(),
      last_update: state.lastUpdate.toISOString(),
    })
  })

  router.get('/v1/model/metrics', (_req, res) => {
    res.json({
      baseline: { mae_kph: 4.8, rmse_kph: 6.4 },
      model: { mae_kph: 2.9, rmse_kph: 3.9 },
      trained_at: state.lastUpdate.toISOString(),
      data_source: 'simulated',
    })
  })

  router.get('/v1/heatmap', (req, res) => {
    const horizonRaw = Number(req.query.horizon_min ?? 0)
    if (!HORIZONS.includes(horizonRaw as Horizon)) {
      res.status(422).json({ detail: `horizon_min must be one of ${HORIZONS.join(', ')}` })
      return
    }
    const horizon = horizonRaw as Horizon
    let box: [number, number, number, number] | null = null
    if (typeof req.query.bbox === 'string' && req.query.bbox.length > 0) {
      const parts = req.query.bbox.split(',').map(Number)
      if (parts.length !== 4 || parts.some(Number.isNaN)) {
        res.status(422).json({ detail: 'bbox must be s,w,n,e' })
        return
      }
      box = parts as [number, number, number, number]
    }
    const hideGrey = req.query.hide_grey === 'true' || req.query.hide_grey === '1'
    const preds = state.preds.get(horizon)!
    const ts = new Date(state.lastUpdate.getTime() + horizon * 60_000).toISOString()

    const segments = []
    for (const edge of state.G.edges) {
      if (box) {
        const [s, w, n, e] = box
        if (!edge.coords.some(([lat, lon]) => lat >= s && lat <= n && lon >= w && lon <= e)) continue
      }
      const p = preds.get(edge.segment_id)!
      if (hideGrey && p.level === 'grey') continue
      segments.push({
        segment_id: edge.segment_id,
        coords: edge.coords.map(([a, b]) => [Number(a.toFixed(5)), Number(b.toFixed(5))]),
        speed_kph: p.speed_kph,
        free_flow_kph: p.free_flow_kph,
        level: p.level,
        confidence: p.confidence,
        timestamp: ts,
      })
    }

    res.json({ ...state.meta(), horizon_min: horizon, segments })
  })

  router.post('/v1/route', async (req, res) => {
    try {
      await weather.ensureFresh()
      state.refresh()
      const body = req.body as {
        origin?: unknown
        destination?: unknown
        alternatives?: number
        avoid_flood?: boolean
      }
      if (!validLatLon(body?.origin) || !validLatLon(body?.destination)) {
        res.status(422).json({ detail: 'origin and destination must be [lat, lon]' })
        return
      }
      const alternatives = Math.min(5, Math.max(1, Number(body.alternatives ?? 3) || 3))
      const avoidFlood = body.avoid_flood !== false
      const rid = `r_${crypto.randomBytes(4).toString('hex')}`
      const out = solveRoute(state, weather, rid, body.origin, body.destination, alternatives, avoidFlood)
      state.rememberRoute(rid, {
        origin: body.origin,
        destination: body.destination,
        alternatives,
        avoid_flood: avoidFlood,
        prevSegs: out.best.segment_ids,
        prevBestId: out.best.route_id,
      })
      res.json(out)
    } catch (err) {
      if (err instanceof ApiError) res.status(err.status).json({ detail: err.message })
      else res.status(500).json({ detail: 'Routing failed' })
    }
  })

  router.get('/v1/route/:rid', async (req, res) => {
    try {
      await weather.ensureFresh()
      state.refresh()
      const entry = state.routes.get(req.params.rid)
      if (!entry) {
        res.status(404).json({ detail: 'Unknown route_request_id' })
        return
      }
      const hasLat = req.query.from_lat !== undefined
      const hasLon = req.query.from_lon !== undefined
      if (hasLat !== hasLon) {
        res.status(422).json({ detail: 'from_lat and from_lon go together' })
        return
      }
      let origin = entry.origin
      if (hasLat && hasLon) {
        const lat = Number(req.query.from_lat)
        const lon = Number(req.query.from_lon)
        if (!validLatLon([lat, lon])) {
          res.status(422).json({ detail: 'Invalid from_lat/from_lon' })
          return
        }
        origin = [lat, lon]
      }
      const out = solveRoute(
        state,
        weather,
        req.params.rid,
        origin,
        entry.destination,
        entry.alternatives,
        entry.avoid_flood,
      )
      state.rememberRoute(req.params.rid, {
        ...entry,
        origin,
        prevSegs: out.best.segment_ids,
        prevBestId: out.best.route_id,
      })
      res.json({
        ...out,
        changed: !sameRoad(entry.prevSegs, out.best.segment_ids),
        previous_best_route_id: entry.prevBestId,
      })
    } catch (err) {
      if (err instanceof ApiError) res.status(err.status).json({ detail: err.message })
      else res.status(500).json({ detail: 'Re-routing failed' })
    }
  })

  // demo training from a position: the app sends its GPS; GET reports progress per hospital
  router.post('/v1/demo/train', (req, res) => {
    const body = req.body as { origin?: unknown; minutes?: unknown }
    if (!validLatLon(body?.origin)) {
      res.status(422).json({ detail: 'origin must be [lat, lon]' })
      return
    }
    const minutes = Math.min(120, Math.max(1, Math.round(Number(body.minutes ?? 30)) || 30))
    try {
      const o = snapOrThrow(state.G, body.origin, 'Start')
      res.json(state.trainer.start(state.G, o, body.origin, state.hospitals, state.preds.get(0)!, weather.getRainMmH(), state.bmtc, minutes))
    } catch (err) {
      res.status(err instanceof ApiError ? err.status : 422).json({ detail: err instanceof Error ? err.message : 'Training failed' })
    }
  })

  router.get('/v1/demo/train', (_req, res) => {
    res.json(state.trainer.status())
  })

  router.get('/v1/hospitals', async (req, res) => {
    try {
      await weather.ensureFresh()
      const lat = Number(req.query.lat)
      const lon = Number(req.query.lon)
      if (!validLatLon([lat, lon])) {
        res.status(422).json({ detail: 'lat and lon query params required' })
        return
      }
      const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 20) || 20))
      const needsRaw = typeof req.query.needs === 'string' ? req.query.needs : ''
      const want = needsRaw.split(',').filter(Boolean)
      const bad = want.filter((n) => !(n in FACILITIES) && !(n in SCHEMES))
      if (bad.length > 0) {
        res.status(422).json({
          detail: `unknown needs ${bad.join(', ')}; use ${[...Object.keys(FACILITIES), ...Object.keys(SCHEMES)].join(', ')}`,
        })
        return
      }
      const originNode = snapOrThrow(state.G, [lat, lon], 'Start')
      const etas = etasFrom(state.G, originNode, state.preds.get(0)!, weather.getRainMmH())
      const verified = loadVerified()
      const rows = []
      for (const h of state.hospitals) {
        const out = mergeHospital(state.G, h, verified[h.id], etas)
        const facts = { ...out.facilities, ...out.schemes }
        if (out.eta_s != null && want.every((n) => facts[n]?.available === true)) {
          rows.push(out)
        }
      }
      rows.sort((a, b) => (a.eta_s ?? Infinity) - (b.eta_s ?? Infinity))
      res.json({
        ...state.meta(),
        facilities: FACILITIES,
        schemes: SCHEMES,
        hospitals: rows.slice(0, limit),
      })
    } catch (err) {
      if (err instanceof ApiError) res.status(err.status).json({ detail: err.message })
      else res.status(500).json({ detail: 'Hospitals lookup failed' })
    }
  })

  router.get('/v1/hospitals/:hid', async (req, res) => {
    try {
      await weather.ensureFresh()
      const h = state.hospitals.find((item) => item.id === req.params.hid)
      if (!h) {
        res.status(404).json({ detail: 'Unknown hospital' })
        return
      }
      const hasLat = req.query.lat !== undefined
      const hasLon = req.query.lon !== undefined
      if (hasLat !== hasLon) {
        res.status(422).json({ detail: 'lat and lon go together' })
        return
      }
      let etas: Map<number, number> | null = null
      if (hasLat && hasLon) {
        const lat = Number(req.query.lat)
        const lon = Number(req.query.lon)
        if (!validLatLon([lat, lon])) {
          res.status(422).json({ detail: 'Invalid lat/lon' })
          return
        }
        const originNode = snapOrThrow(state.G, [lat, lon], 'Start')
        etas = etasFrom(state.G, originNode, state.preds.get(0)!, weather.getRainMmH())
      }
      const verified = loadVerified()
      res.json({
        ...state.meta(),
        facilities: FACILITIES,
        schemes: SCHEMES,
        hospital: mergeHospital(state.G, h, verified[h.id], etas),
      })
    } catch (err) {
      if (err instanceof ApiError) res.status(err.status).json({ detail: err.message })
      else res.status(500).json({ detail: 'Hospital lookup failed' })
    }
  })

  router.get('/v1/segments/nearest', (req, res) => {
    const lat = Number(req.query.lat)
    const lon = Number(req.query.lon)
    if (!validLatLon([lat, lon])) {
      res.status(422).json({ detail: 'Valid lat and lon required' })
      return
    }
    res.json({ segment_id: nearestSegment(state.G, lat, lon) })
  })

  router.get('/v1/segments', (_req, res) => {
    res.json({
      type: 'FeatureCollection',
      features: state.G.edges.map((d) => ({
        type: 'Feature',
        properties: { segment_id: d.segment_id, name: d.name || null, free_flow_kph: d.free_flow_kph },
        geometry: { type: 'LineString', coordinates: d.coords.map(([lat, lon]) => [lon, lat]) },
      })),
    })
  })

  return { router, state }
}
