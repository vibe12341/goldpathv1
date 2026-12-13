import express from 'express'
import type { BmtcFeed } from './bmtc.ts'
import { CITY_LAT, CITY_LON, haversineM, type RoadGraph, type SegmentPrediction } from './graph.ts'

const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/forecast'
const WEATHER_TTL_MS = 10 * 60_000

export interface WeatherCurrent {
  timestamp: string
  rain_mm_h: number
  temperature_c: number | null
  source: string
}

export interface WeatherForecast {
  source: string
  fetched_at: string
  hours: {
    timestamp: string
    rain_mm_h: number
    precip_probability: number | null
    temperature_c: number | null
  }[]
}

export const CORRIDORS = [
  {
    corridor_id: 'orr-sb-kr',
    name: 'Outer Ring Road (Silk Board - KR Puram)',
    polyline: [
      [12.9177, 77.6238],
      [12.926, 77.676],
      [12.956, 77.701],
      [13.001, 77.696],
    ],
  },
  {
    corridor_id: 'hosur',
    name: 'Hosur Road (Dairy Circle - Electronic City)',
    polyline: [
      [12.9387, 77.6],
      [12.9226, 77.619],
      [12.9177, 77.6238],
      [12.9055, 77.6247],
      [12.8456, 77.6603],
    ],
  },
  {
    corridor_id: 'bellary',
    name: 'Bellary Road (Mekhri Circle - Yelahanka)',
    polyline: [
      [13.0147, 77.58],
      [13.0358, 77.597],
      [13.07, 77.595],
      [13.1007, 77.5963],
    ],
  },
  {
    corridor_id: 'mysore',
    name: 'Mysore Road (Majestic - Kengeri)',
    polyline: [
      [12.977, 77.572],
      [12.956, 77.547],
      [12.942, 77.529],
      [12.917, 77.483],
    ],
  },
  {
    corridor_id: 'old-airport',
    name: 'Old Airport Road (Trinity - Marathahalli)',
    polyline: [
      [12.9733, 77.62],
      [12.9606, 77.638],
      [12.958, 77.665],
      [12.956, 77.701],
    ],
  },
  {
    corridor_id: 'tumkur',
    name: 'Tumkur Road (Yeshwanthpur - Nelamangala)',
    polyline: [
      [13.023, 77.55],
      [13.042, 77.519],
      [13.051, 77.511],
      [13.099, 77.44],
    ],
  },
  {
    corridor_id: 'bannerghatta',
    name: 'Bannerghatta Road (Dairy Circle - Gottigere)',
    polyline: [
      [12.9387, 77.6],
      [12.9178, 77.5995],
      [12.896, 77.599],
      [12.857, 77.578],
    ],
  },
]

function utcIso(s: string): string {
  if (s.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(s)) return new Date(s).toISOString()
  return new Date(`${s}Z`).toISOString()
}

function mockWeather(now = new Date()): { current: WeatherCurrent; forecast: WeatherForecast } {
  const hourFloor = new Date(now)
  hourFloor.setUTCMinutes(0, 0, 0)
  const rain = Number(process.env.MOCK_RAIN_MM_H ?? '0') || 0
  const prob = rain > 0 ? 100 : 0
  const fetchedAt = now.toISOString()
  return {
    current: {
      timestamp: hourFloor.toISOString(),
      rain_mm_h: rain,
      temperature_c: 24.0,
      source: 'mock',
    },
    forecast: {
      source: 'mock',
      fetched_at: fetchedAt,
      hours: Array.from({ length: 12 }, (_, i) => ({
        timestamp: new Date(hourFloor.getTime() + i * 3600_000).toISOString(),
        rain_mm_h: rain,
        precip_probability: prob,
        temperature_c: 24.0,
      })),
    },
  }
}

export class WeatherStore {
  private current: WeatherCurrent
  private forecast: WeatherForecast
  private lastFetchMs = 0
  private lastAttemptIso: string | null = null
  private lastError: string | null = null
  private inflight: Promise<void> | null = null

  constructor() {
    const initial = mockWeather()
    this.current = initial.current
    this.forecast = initial.forecast
  }

  async ensureFresh(): Promise<void> {
    if (process.env.WEATHER_MODE === 'mock') {
      const m = mockWeather()
      this.current = m.current
      this.forecast = m.forecast
      this.lastFetchMs = Date.now()
      return
    }
    if (Date.now() - this.lastFetchMs < WEATHER_TTL_MS && this.lastFetchMs > 0) return
    if (this.inflight) return this.inflight

    this.inflight = this.refresh().finally(() => {
      this.inflight = null
    })
    return this.inflight
  }

  getRainMmH(): number {
    return this.current.rain_mm_h ?? 0
  }

  getStatus() {
    const fresh = this.lastFetchMs > 0 && Date.now() - this.lastFetchMs < 3 * WEATHER_TTL_MS
    return {
      last_success: this.lastFetchMs ? new Date(this.lastFetchMs).toISOString() : null,
      last_attempt: this.lastAttemptIso,
      last_error: this.lastError,
      records_last_run: 1 + this.forecast.hours.length,
      mode: this.current.source === 'open-meteo' ? 'live' : 'mock',
      fresh,
    }
  }

  getCurrent(): WeatherCurrent {
    return this.current
  }

  getForecast(hours = 6): WeatherForecast {
    return {
      ...this.forecast,
      hours: this.forecast.hours.slice(0, hours),
    }
  }

  private async refresh(): Promise<void> {
    this.lastAttemptIso = new Date().toISOString()
    try {
      const url = new URL(OPEN_METEO_URL)
      url.searchParams.set('latitude', String(CITY_LAT))
      url.searchParams.set('longitude', String(CITY_LON))
      url.searchParams.set('current', 'precipitation,rain,temperature_2m')
      url.searchParams.set('hourly', 'precipitation,precipitation_probability,temperature_2m')
      url.searchParams.set('forecast_hours', '12')
      url.searchParams.set('timezone', 'UTC')

      const res = await fetch(url, { signal: AbortSignal.timeout(8000) })
      if (!res.ok) throw new Error(`Open-Meteo HTTP ${res.status}`)
      const payload = (await res.json()) as {
        current: { time: string; precipitation: number; interval?: number; temperature_2m?: number | null }
        hourly: {
          time: string[]
          precipitation: (number | null)[]
          precipitation_probability: (number | null)[]
          temperature_2m: (number | null)[]
        }
      }

      const interval = payload.current.interval || 900
      this.current = {
        timestamp: utcIso(payload.current.time),
        rain_mm_h: Number(((payload.current.precipitation ?? 0) * 3600) / interval),
        temperature_c: payload.current.temperature_2m ?? null,
        source: 'open-meteo',
      }
      const hours: WeatherForecast['hours'] = []
      for (let i = 0; i < payload.hourly.time.length; i++) {
        const p = payload.hourly.precipitation[i]
        if (p == null) continue
        hours.push({
          timestamp: utcIso(payload.hourly.time[i]),
          rain_mm_h: Number(p),
          precip_probability: payload.hourly.precipitation_probability[i] ?? null,
          temperature_c: payload.hourly.temperature_2m[i] ?? null,
        })
      }
      this.forecast = {
        source: 'open-meteo',
        fetched_at: new Date().toISOString(),
        hours,
      }
      this.lastFetchMs = Date.now()
      this.lastError = null
    } catch (e) {
      const m = mockWeather()
      this.current = m.current
      this.forecast = m.forecast
      this.lastFetchMs = Date.now()
      this.lastError = e instanceof Error ? e.message : String(e)
    }
  }
}

export function createBackendRouter(
  weather: WeatherStore,
  getGraph: () => RoadGraph,
  getPredictions: () => Map<string, SegmentPrediction>,
  getBmtc: () => BmtcFeed,
) {
  const router = express.Router()
  const watched = new Map<string, { coords: [number, number][]; expiresAt: number }>()

  router.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', db: 'ok' })
  })

  router.get('/api/status', (_req, res) => {
    const now = new Date().toISOString()
    const bmtc = getBmtc()
    const live = bmtc.speeds()
    res.json({
      generated_at: now,
      sources: {
        bmtc: { ...bmtc.status, fresh: !!bmtc.status.last_success && Date.now() - Date.parse(bmtc.status.last_success) < 120_000 },
        weather: weather.getStatus(),
        traffic_processing: {
          last_success: now,
          last_attempt: now,
          last_error: null,
          records_last_run: live.size || getGraph().edges.length,
          mode: live.size ? 'live' : 'mock',
          fresh: true,
        },
      },
    })
  })

  router.get('/api/weather/current', async (_req, res) => {
    await weather.ensureFresh()
    res.json(weather.getCurrent())
  })

  router.get('/api/weather/forecast', async (req, res) => {
    const raw = Number(req.query.hours ?? 6)
    const hours = Number.isFinite(raw) ? Math.min(12, Math.max(1, Math.round(raw))) : 6
    await weather.ensureFresh()
    res.json(weather.getForecast(hours))
  })

  router.get('/api/traffic/observations', (req, res) => {
    const sinceParam = typeof req.query.since === 'string' ? req.query.since : null
    if (!sinceParam || Number.isNaN(Date.parse(sinceParam))) {
      res.status(422).json({ detail: 'since query parameter must be an ISO timestamp' })
      return
    }
    const now = new Date().toISOString()
    const live = getBmtc().fresh().filter((s) => s.t >= Date.parse(sinceParam))
    if (live.length) {
      res.json({
        generated_at: now,
        source: 'live',
        observations: live.map((s) => ({ segment_id: s.segment_id, timestamp: new Date(s.t).toISOString(), speed_kph: Number(s.kph.toFixed(1)), n_samples: 1 })),
      })
      return
    }
    const preds = getPredictions()
    const observations = [...preds.values()].slice(0, 250).map((p) => ({
      segment_id: p.segment_id,
      timestamp: now,
      speed_kph: p.speed_kph,
      n_samples: 3,
    }))
    res.json({ generated_at: now, source: 'mock', observations })
  })

  router.get('/api/traffic/corridors', (_req, res) => {
    const now = new Date().toISOString()
    const G = getGraph()
    const preds = getPredictions()
    const live = getBmtc().corridorSpeeds()
    const corridors = CORRIDORS.map((c) => {
      const l = live.get(c.corridor_id)
      if (l) {
        return { corridor_id: c.corridor_id, name: c.name, speed_kph: Number(l.kph.toFixed(1)), n_samples: l.n, n_buses: l.buses, updated_at: now, source: 'live' }
      }
      const mid = c.polyline[Math.floor(c.polyline.length / 2)]
      const matched = G.edges.filter((e) => {
        const [lat, lon] = e.coords[0]
        return haversineM(lat, lon, mid[0], mid[1]) < 4500
      })
      const avg =
        matched.length > 0
          ? matched.reduce((sum, e) => sum + (preds.get(e.segment_id)?.speed_kph ?? e.free_flow_kph), 0) /
            matched.length
          : null
      return {
        corridor_id: c.corridor_id,
        name: c.name,
        speed_kph: avg != null ? Number(avg.toFixed(1)) : null,
        n_samples: matched.length * 3,
        n_buses: matched.length ? Math.max(2, Math.round(matched.length / 4)) : 0,
        updated_at: now,
        source: 'mock',
      }
    })
    res.json({ generated_at: now, corridors })
  })

  // live BMTC buses (corridor routes only), for the map's bus layer
  router.get('/api/buses', (_req, res) => {
    const bmtc = getBmtc()
    res.json({ generated_at: new Date().toISOString(), mode: bmtc.status.mode, buses: bmtc.buses() })
  })

  router.post('/api/traffic/watch', (req, res) => {
    const body = req.body as { route_id?: string; coords?: [number, number][] }
    if (!body?.route_id || !Array.isArray(body.coords) || body.coords.length < 2) {
      res.status(422).json({ detail: 'route_id and at least 2 coords required' })
      return
    }
    if (body.coords.some(([la, lo]) => Math.abs(la - CITY_LAT) > 0.5 || Math.abs(lo - CITY_LON) > 0.5)) {
      res.status(422).json({ detail: 'coords must be in Bengaluru' })
      return
    }
    const exp = Date.now() + 10 * 60_000
    watched.set(body.route_id, { coords: body.coords, expiresAt: exp })
    res.json({ ok: true, points: Math.min(body.coords.length, 20), expires_at: new Date(exp).toISOString() })
  })

  return router
}
