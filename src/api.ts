// Typed client for the backend's public weather API (CONTRACTS §1) and the prediction service (§2). No sign-in.

const BACKEND = (import.meta.env.VITE_BACKEND_URL ?? '').replace(/\/$/, '')
const PREDICT = (import.meta.env.VITE_PREDICTION_URL ?? '').replace(/\/$/, '')

/** Where this vehicle is going. Chosen by the crew on the map, kept in localStorage. */
export type Trip = { destination: [number, number]; label: string; started: boolean; created_at: string; hospital_id?: string }
export type Weather = { timestamp: string; rain_mm_h: number; temperature_c: number | null; source: string; offline?: boolean }
export type Forecast = { source: string; hours: { timestamp: string; rain_mm_h: number; precip_probability: number | null }[] }
export type Route = {
  route_id: string; eta_s: number; distance_m: number; extra_time_s: number
  segment_ids: string[]; coords: [number, number][]; reasons: string[]
  signals: number; level_crossings: number
}
export type RouteResponse = {
  route_request_id: string; generated_at: string; data_source: 'live' | 'historical' | 'simulated'; stale: boolean
  best: Route; alternatives: Route[]; time_saved_s: number; changed?: boolean
  destination_road: string | null
}
export type HeatSegment = { segment_id: string; coords: [number, number][]; level: string; speed_kph: number }

export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function req<T>(url: string, init: RequestInit = {}): Promise<T> {
  const r = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json' } })
  if (!r.ok) {
    const detail = await r.json().then((b) => b?.detail, () => null)
    throw new HttpError(r.status, typeof detail === 'string' ? detail : `HTTP ${r.status}`)
  }
  const body = await r.json()
  // the service worker answered from its cache (no signal): say so on screen
  if (r.headers.get('x-gp-offline') && body && typeof body === 'object') body.offline = true
  return body as T
}

export const getWeather = () => req<Weather>(`${BACKEND}/api/weather/current`)
export const getForecast = () => req<Forecast>(`${BACKEND}/api/weather/forecast?hours=6`)

export const planRoute = (origin: [number, number], destination: [number, number]) =>
  req<RouteResponse>(`${PREDICT}/v1/route`, {
    method: 'POST',
    body: JSON.stringify({ origin, destination, alternatives: 2, avoid_flood: true }),
  })

export const recheckRoute = (rid: string, from: [number, number]) =>
  req<RouteResponse>(`${PREDICT}/v1/route/${rid}?from_lat=${from[0]}&from_lon=${from[1]}`)

/** verified = a person checked it (source + date); unverified = an OpenStreetMap tag; unknown = nobody knows. */
export type FactStatus = 'verified' | 'unverified' | 'unknown'
export type Fact = { available: boolean | null; status: FactStatus; source: string | null; checked_on: string | null; checked_by: string | null }
export type Hospital = {
  id: string; name: string; lat: number; lon: number; address: string | null; website: string | null
  operator_type: string | null; beds_total: string | null; osm_specialities: string[]
  facilities: Record<string, Fact>; schemes: Record<string, Fact>
  entrance: { lat: number; lon: number; status: FactStatus; source: string; checked_on: string | null } | null
  phone: { number: string; status: FactStatus; source: string; checked_on: string | null } | null
  destination: [number, number]; eta_s?: number | null; verified_count: number
}
export type HospitalLabels = { facilities: Record<string, string>; schemes: Record<string, string> }

export const getHospitals = (at: [number, number], needs: string[], limit = 30) =>
  req<HospitalLabels & { data_source: string; stale: boolean; hospitals: Hospital[]; offline?: boolean }>(
    `${PREDICT}/v1/hospitals?lat=${at[0]}&lon=${at[1]}&limit=${limit}&needs=${needs.join(',')}`)

export const getHospital = (id: string, at: [number, number] | null) =>
  req<HospitalLabels & { hospital: Hospital }>(`${PREDICT}/v1/hospitals/${encodeURIComponent(id)}${at ? `?lat=${at[0]}&lon=${at[1]}` : ''}`)

/** bbox = [south, west, north, east]. Grey (not enough data) roads are left out: drawn, they cover every road and hide real congestion. */
export type Bus = { bus_no: string; route_name: string | null; lat: number; lon: number; timestamp: string; halted: boolean; speed_kph: number | null }
export const getBuses = () => req<{ generated_at: string; mode: string; buses: Bus[] }>(`${BACKEND}/api/buses`)
export type TrainStatus = {
  state: 'idle' | 'training' | 'done' | 'trained'; trained_at: string | null; segments_learned: number; samples: number; minutes_left?: number
  hospitals?: { id: string; name: string; eta_min: number; road_segments: number; segments_with_bus_data: number; segments_estimated: number }[]
}
export const getTraining = () => req<TrainStatus>(`${PREDICT}/v1/demo/train`)
export const trainDemo = (origin: [number, number], minutes: number) =>
  req<TrainStatus>(`${PREDICT}/v1/demo/train`, { method: 'POST', body: JSON.stringify({ origin, minutes }) })
export const getHeatmap = (bbox: [number, number, number, number]) =>
  req<{ data_source: string; stale: boolean; segments: HeatSegment[] }>(`${PREDICT}/v1/heatmap?horizon_min=0&hide_grey=true&bbox=${bbox.join(',')}`)
