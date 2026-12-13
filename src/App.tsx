import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Ambulance, Briefcase, CloudRain, Hospital as HospitalIcon, Layers, LocateFixed, MapPinCheck, Mic, Siren } from 'lucide-react'
import { AnimatedCircularProgressBar } from '@/components/ui/animated-circular-progress-bar'
import { AnimatedShinyText } from '@/components/ui/animated-shiny-text'
import { Badge } from '@/components/ui/badge'
import { buttonVariants } from '@/components/ui/button'
import { Drawer, DrawerHeader, DrawerPanel, DrawerPopup, DrawerTitle } from '@/components/ui/drawer'
import { DynamicContainer, DynamicIsland, DynamicIslandProvider, useDynamicIslandSize } from '@/components/ui/dynamic-island'
import { FloatingPanelBody, FloatingPanelContent, FloatingPanelRoot, FloatingPanelTrigger } from '@/components/ui/floating-panel'
import { Switch } from '@/components/ui/switch'
import { toastManager } from '@/components/ui/toast'
import CountUp from '@/components/CountUp'
import HoldButton from '@/components/kokonutui/hold-button'
import {
  getForecast, getHospital, getHospitals, getTraining, getWeather, HttpError, planRoute, recheckRoute, trainDemo,
  type Forecast, type Hospital, type HospitalLabels, type RouteResponse, type TrainStatus, type Trip, type Weather,
} from './api'
import { HospitalList, HospitalPanel } from './Hospitals'
import { Patient } from './Patient'
import { MapView } from './MapView'
import { TripSheet } from './TripSheet'
import { acceptFix, addMileage, bearingDeg, compass, distanceM, type Fix, type Mileage } from './track'

const today = () => new Date().toLocaleDateString('en-CA')
const stored = <T,>(key: string, fallback: T): T => {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? 'null') as T) ?? fallback
  } catch {
    return fallback
  }
}
const HAS_GPS = typeof navigator !== 'undefined' && 'geolocation' in navigator
// left by the signed-in version: a dead session token, dispatcher status and message read-marks
for (const k of Object.keys(localStorage)) if (k === 'gp_session' || k === 'gp_status' || k.startsWith('gp_seen_')) localStorage.removeItem(k)
/** A stored trip, or null if missing or not shaped like one (e.g. written by another version). */
const storedTrip = (): Trip | null => {
  const t = stored<Partial<Trip> | null>('gp_trip', null)
  const d = t?.destination
  return Array.isArray(d) && d.length === 2 && d.every(Number.isFinite) && typeof t?.created_at === 'string'
    ? { destination: d, label: typeof t.label === 'string' ? t.label : 'Dropped pin', started: t.started === true, created_at: t.created_at,
        ...(typeof t.hospital_id === 'string' && { hospital_id: t.hospital_id }) }
    : null
}
const ARRIVED_M = 75 // within this of the pin, nudge the crew to finish the trip
const HOSPITALS_REFRESH_M = 1000 // re-sort hospitals by travel time after moving this far

export default function App() {
  return (
    <DynamicIslandProvider initialSize="long">
      <Vehicle />
    </DynamicIslandProvider>
  )
}

/** Runs `fn` now and every `ms`; restarts when `deps` change. */
function usePoll(fn: () => Promise<void>, ms: number, deps: unknown[]) {
  const ref = useRef(fn)
  useEffect(() => {
    ref.current = fn
  })
  useEffect(() => {
    const run = () => void ref.current().catch(() => {})
    run()
    const t = setInterval(run, ms)
    return () => clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms, ...deps])
}

type Tone = 'green' | 'amber' | 'red'
const DOT: Record<Tone, string> = { green: 'bg-emerald-400', amber: 'bg-amber-400', red: 'bg-red-500' }

function Island({ tone, text }: { tone: Tone; text: string }) {
  const { setSize } = useDynamicIslandSize()
  useEffect(() => setSize('long'), [setSize])
  return (
    <div className="h-24" role="status" aria-live="polite">
      <DynamicIsland id="tracking">
        <DynamicContainer className="flex size-full items-center gap-3 px-4 text-left text-white">
          <span className={`size-3 shrink-0 rounded-full ${DOT[tone]} ${tone === 'green' ? 'animate-pulse' : ''}`} aria-hidden />
          {tone === 'green'
            ? <AnimatedShinyText className="truncate text-sm text-emerald-300">{text}</AnimatedShinyText>
            : <span className="truncate text-sm">{text}</span>}
        </DynamicContainer>
      </DynamicIsland>
    </div>
  )
}

function RailButton({ label, count, onClick, children }: { label: string; count?: number; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} className="flex flex-col items-center gap-1 text-[10px] text-zinc-600" aria-label={count ? `${label}, ${count} new` : label}>
      <span className="relative grid size-10 place-items-center rounded-full bg-blue-50 text-blue-600">
        {children}
        {!!count && <Badge variant="error" className="absolute -top-1 -right-1 h-4 min-w-4 px-1 text-[10px]">{count}</Badge>}
      </span>
      {label}
    </button>
  )
}

/** Demo: learn bus speeds on the drives from here to the 5 nearest hospitals, for 30 minutes. */
function DemoTrain({ at }: { at: [number, number] | null }) {
  const [st, setSt] = useState<TrainStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  usePoll(async () => setSt(await getTraining()), 30_000, [])
  const training = st?.state === 'training'
  const start = () => {
    if (!at) return
    setError(null)
    trainDemo(at, 30).then(setSt, (e) => setError(e instanceof HttpError ? e.message : 'Could not start training'))
  }
  return (
    <div className="space-y-1 border-t pt-3">
      <button type="button" disabled={!at || training} onClick={start} className={buttonVariants({ variant: 'outline', size: 'sm', className: 'h-auto w-full py-1.5 whitespace-normal' })}>
        {training ? `Training… ${st.minutes_left} min left` : 'Train routes from here (30 min)'}
      </button>
      {!at && <p className="text-xs text-zinc-500">Needs a GPS position</p>}
      {st && st.state !== 'idle' && <p className="text-xs text-zinc-500">{st.segments_learned} roads learned from {st.samples} bus readings</p>}
      {st?.hospitals?.map((h) => (
        <p key={h.id} className="truncate text-xs text-zinc-500">{h.name}: {h.segments_with_bus_data} measured, {h.segments_estimated} estimated of {h.road_segments} roads</p>
      ))}
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
    </div>
  )
}

function Vehicle() {
  const [fix, setFix] = useState<Fix | null>(null)
  const [gpsError, setGpsError] = useState<string | null>(HAS_GPS ? null : 'This browser cannot share location')
  const [mileage, setMileage] = useState<Mileage>(() => stored('gp_mileage', { day: today(), m: 0 }))
  const [trip, setTripState] = useState<Trip | null>(storedTrip)
  const [route, setRoute] = useState<RouteResponse | null>(null)
  const [routeError, setRouteError] = useState<string | null>(null)
  const [routeVersion, setRouteVersion] = useState(0)
  const [weather, setWeather] = useState<Weather | null>(null)
  const [forecast, setForecast] = useState<Forecast | null>(null)
  const [follow, setFollow] = useState(true)
  const [showTraffic, setShowTraffic] = useState(false)
  const [showBuses, setShowBuses] = useState(false)
  const [showAlt, setShowAlt] = useState(true)
  const [open, setOpen] = useState<'trip' | 'weather' | 'hospitals' | 'patient' | null>(null)
  const [needs, setNeeds] = useState<string[]>(() => stored('gp_needs', ['emergency']))
  const [labels, setLabels] = useState<HospitalLabels | null>(null)
  const [hospitals, setHospitals] = useState<Hospital[] | null>(null)
  const [hospitalError, setHospitalError] = useState<string | null>(null)
  const [hospitalsOffline, setHospitalsOffline] = useState(false)
  const [online, setOnline] = useState(() => navigator.onLine)
  const [selected, setSelected] = useState<Hospital | null>(null)
  const [patient, setPatient] = useState<string | null>(null) // recorded conditions, memory only: never stored or sent
  const [patientKey, setPatientKey] = useState(0)
  const [startOnPick, setStartOnPick] = useState(false) // Hold to start on a pin asked for the patient: the hospital chosen starts the trip
  const [anchor, setAnchor] = useState<Fix | null>(null) // GPS position the hospital list was measured from
  const anchorRef = useRef<Fix | null>(null)
  const [viewAnchor, setViewAnchor] = useState<{ lat: number; lon: number } | null>(null) // map centre, when GPS can't be used
  const [gpsOutside, setGpsOutside] = useState(false) // GPS works but is outside the mapped city

  const lastAccepted = useRef<Fix | null>(null)
  const fixRef = useRef<Fix | null>(null) // newest fix, set in the GPS callback

  const setTrip = useCallback((t: Trip | null) => {
    setTripState(t)
    if (t) localStorage.setItem('gp_trip', JSON.stringify(t))
    else localStorage.removeItem('gp_trip')
  }, [])

  // --- GPS ------------------------------------------------------------------
  useEffect(() => {
    if (!HAS_GPS) return
    const id = navigator.geolocation.watchPosition(
      (p) => {
        setGpsError(null)
        const { latitude, longitude, accuracy, heading, speed } = p.coords
        const f: Fix = {
          lat: latitude, lon: longitude, accuracy_m: accuracy ?? null, t: p.timestamp,
          heading: heading != null && heading >= 0 && heading < 360 ? heading : null,
          speed_kph: speed != null && speed >= 0 ? Math.min(speed * 3.6, 300) : null,
        }
        if (fixRef.current && f.t <= fixRef.current.t) return // stale or duplicate
        // a vague fix (e.g. a laptop's Wi-Fi location) still places the vehicle and plans the route; only mileage needs good fixes
        fixRef.current = f
        setFix(f)
        if (!anchorRef.current || distanceM(anchorRef.current, f) > HOSPITALS_REFRESH_M) {
          anchorRef.current = f
          setAnchor(f)
          setGpsOutside(false)
        }
        const prev = lastAccepted.current
        if (!acceptFix(prev, f)) return
        lastAccepted.current = f
        setMileage((m) => addMileage(m, prev, f, today()))
      },
      (e) => setGpsError(e.code === e.PERMISSION_DENIED ? 'Location permission denied' : 'No GPS signal'),
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 },
    )
    return () => navigator.geolocation.clearWatch(id)
  }, [])

  // keep the screen (and so GPS) on during a trip; idle on the dashboard it would only drain the battery
  const onTrip = trip != null
  useEffect(() => {
    if (!onTrip || !('wakeLock' in navigator)) return
    let lock: WakeLockSentinel | null = null
    let alive = true
    const get = () => {
      if (document.visibilityState !== 'visible') return
      navigator.wakeLock.request('screen').then((l) => {
        if (alive) lock = l
        else void l.release()
      }, () => {})
    }
    get()
    document.addEventListener('visibilitychange', get)
    return () => {
      alive = false
      document.removeEventListener('visibilitychange', get)
      void lock?.release()
    }
  }, [onTrip])

  useEffect(() => localStorage.setItem('gp_mileage', JSON.stringify(mileage)), [mileage])

  // --- weather ----------------------------------------------------------------
  usePoll(async () => {
    setWeather(await getWeather())
    setForecast(await getForecast())
  }, 600_000, [])

  // --- route: plan from where we are, then re-check every 30 s (CONTRACTS §3) ---
  const hasFix = fix != null
  const tripId = trip?.created_at ?? null
  useEffect(() => {
    if (!trip) return
    let alive = true
    let rid: string | null = null
    const run = async () => {
      const f = fixRef.current
      if (!f) return setRouteError('Waiting for GPS to plan the route')
      const from: [number, number] = [f.lat, f.lon]
      try {
        let r: RouteResponse
        try {
          r = rid ? await recheckRoute(rid, from) : await planRoute(from, trip.destination)
        } catch (e) {
          if (!(rid && e instanceof HttpError && e.status === 404)) throw e
          r = await planRoute(from, trip.destination) // prediction service restarted
        }
        if (!alive) return
        rid = r.route_request_id
        setRoute(r)
        setRouteError(null)
        if (r.changed) {
          setRouteVersion((v) => v + 1)
          toastManager.add({ title: 'Route changed', description: 'A faster way was found', type: 'info' })
        }
      } catch (e) {
        if (!alive) return
        // 4xx: this destination can't be routed, retrying won't help
        const f = fixRef.current
        if (!navigator.onLine && f) { // no signal: the server can't route, but direction and distance still help
          const to = { lat: trip.destination[0], lon: trip.destination[1] }
          setRouteError(`No signal: no live route. Destination ${(distanceM(f, to) / 1000).toFixed(1)} km ${compass(bearingDeg(f, to))} in a straight line.`)
        } else setRouteError(e instanceof HttpError && e.status < 500 ? e.message : 'Route unavailable, retrying…')
      }
    }
    void run()
    const t = setInterval(run, 30_000)
    return () => {
      alive = false
      clearInterval(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tripId, hasFix])

  useEffect(() => {
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', off)
    }
  }, [])

  // --- hospitals: nearest by predicted time, re-measured after 1 km or 5 min --------------------------------
  useEffect(() => localStorage.setItem('gp_needs', JSON.stringify(needs)), [needs])
  // no usable GPS (none yet, denied, or outside the city): measure from the map centre instead, and say so
  const fromMap = !anchor || gpsOutside
  const origin = fromMap ? viewAnchor : anchor
  useEffect(() => {
    if (!origin) return
    let alive = true
    const load = () => getHospitals([origin.lat, origin.lon], needs).then(
      (r) => {
        if (!alive) return
        setLabels({ facilities: r.facilities, schemes: r.schemes })
        setHospitals(r.hospitals)
        setHospitalsOffline(!!r.offline)
        setHospitalError(null)
      },
      (e) => {
        if (!alive) return
        if (!fromMap && e instanceof HttpError && e.status === 422) return setGpsOutside(true) // GPS outside the city: use the map
        setHospitalError(e instanceof HttpError && e.status < 500 ? `${e.message}. Move the map to Bengaluru.` : 'Hospitals unavailable, retrying…')
      },
    )
    void load()
    const t = setInterval(load, 300_000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [origin, needs, fromMap])

  function showHospital(id: string) {
    getHospital(id, origin && [origin.lat, origin.lon]).then((r) => {
      setLabels({ facilities: r.facilities, schemes: r.schemes })
      setSelected(r.hospital)
    }, () => toastManager.add({ title: 'Hospital details unavailable', description: 'Try again in a moment', type: 'error' }))
  }

  function routeTo(h: Hospital) {
    if (trip?.started) {
      toastManager.add({ title: 'Trip in progress', description: 'Cancel it before choosing a new destination', type: 'warning' })
      return
    }
    setSelected(null)
    setOpen(null)
    setRoute(null)
    setRouteError(null)
    setFollow(startOnPick)
    setStartOnPick(false)
    setTrip({ destination: h.destination, label: h.name, hospital_id: h.id, started: startOnPick, created_at: new Date().toISOString() })
  }

  function clearTrip() {
    setStartOnPick(false)
    setTrip(null)
    setRoute(null)
    setRouteError(null)
    setOpen(null)
  }

  function pick(at: [number, number]) {
    if (trip?.started) {
      toastManager.add({ title: 'Trip in progress', description: 'Cancel it before choosing a new destination', type: 'warning' })
      return
    }
    setStartOnPick(false)
    setRoute(null)
    setRouteError(null)
    setFollow(false) // let the preview show the whole route
    setTrip({ destination: at, label: 'Dropped pin', started: false, created_at: new Date().toISOString() })
  }

  // --- derived --------------------------------------------------------------
  const rainy = !!weather && (weather.rain_mm_h > 0 || !!forecast?.hours.some((h) => (h.precip_probability ?? 0) >= 50))
  const atDestination = !!trip?.started && !!fix && distanceM(fix, { lat: trip.destination[0], lon: trip.destination[1] }) < ARRIVED_M
  const [tone, text]: [Tone, string] =
    gpsError ? ['red', gpsError]
      : atDestination ? ['green', 'At the destination · hold the green button']
      : !online ? ['amber', 'No signal · map and hospitals from last time']
      : !fix ? ['amber', 'Finding GPS…']
        : (fix.accuracy_m ?? 0) > 50 ? ['amber', `Weak GPS · ±${Math.round(fix.accuracy_m!)} m`]
          : ['green', `GPS locked · ±${Math.round(fix.accuracy_m ?? 0)} m`]

  const action = !trip ? null
    : trip.started
      ? { key: 'arrive', label: 'Hold on arrival', done: 'Arrived', variant: 'green' as const, icon: MapPinCheck, run: () => {
          clearTrip()
          toastManager.add({ title: 'Arrived', description: 'Trip finished', type: 'success' })
          setPatient(null) // handed over: the next trip starts with a blank record
          setPatientKey((k) => k + 1)
        } }
      : !trip.hospital_id
        ? { key: 'start', label: 'Hold to start', done: 'Choose hospital', variant: 'red' as const, icon: Siren, run: () => {
            setStartOnPick(true) // the patient decides the hospital before any driving starts
            setOpen('patient')
          } }
        : { key: 'start', label: 'Hold to start', done: 'En route', variant: 'red' as const, icon: Siren, run: () => {
            setTrip({ ...trip, started: true })
            setFollow(true)
          } }

  const speed = Math.round(fix?.speed_kph ?? 0)

  return (
    <main className="relative h-dvh overflow-hidden bg-zinc-100">
      <MapView
        fix={fix}
        follow={follow}
        onUserMove={() => setFollow(false)}
        route={route}
        destination={trip?.destination ?? null}
        showTraffic={showTraffic}
        showBuses={showBuses}
        showAlternatives={showAlt}
        onPick={pick}
        hospitals={hospitals ?? []}
        onHospital={showHospital}
        onView={(c) => setViewAnchor((a) => (!a || distanceM(a, c) > HOSPITALS_REFRESH_M ? c : a))}
      />

      <header className="pointer-events-none absolute inset-x-0 top-0 flex items-start p-3">
        <div className="pointer-events-auto flex items-center gap-2 rounded-full bg-white/95 py-1.5 pr-4 pl-1.5 shadow-md">
          <span className="grid size-9 place-items-center rounded-full bg-red-500 text-white"><Ambulance className="size-5" aria-hidden /></span>
          <div className="leading-tight">
            <p className="text-sm font-semibold">GoldenPath</p>
            <p className="text-xs text-zinc-500">Emergency routing</p>
          </div>
        </div>
      </header>

      <nav className="absolute top-24 left-3 flex flex-col gap-3 rounded-full bg-white/95 px-1.5 py-3 shadow-md" aria-label="Quick actions">
        {trip && <RailButton label="Trip" onClick={() => setOpen('trip')}><Briefcase className="size-5" aria-hidden /></RailButton>}
        <RailButton label="Patient" onClick={() => setOpen('patient')}><Mic className="size-5" aria-hidden /></RailButton>
        <RailButton label="Hospitals" onClick={() => setOpen('hospitals')}><HospitalIcon className="size-5" aria-hidden /></RailButton>
        <RailButton label="Weather" count={rainy ? 1 : 0} onClick={() => setOpen('weather')}><CloudRain className="size-5" aria-hidden /></RailButton>
      </nav>

      <div className="absolute top-28 right-3 flex flex-col gap-1 rounded-full bg-white/95 p-1.5 shadow-md">
        <FloatingPanelRoot>
          <FloatingPanelTrigger title="Map layers" className="size-10 justify-center rounded-full border-0 px-0">
            <Layers className="size-5" aria-label="Map layers" />
          </FloatingPanelTrigger>
          <FloatingPanelContent className="w-64">
            <FloatingPanelBody className="space-y-3">
              <label className="flex items-center justify-between text-sm">Live traffic<Switch checked={showTraffic} onCheckedChange={setShowTraffic} /></label>
              {showTraffic && (
                <p className="flex items-center gap-1.5 text-xs text-zinc-500">
                  {['bg-green-500', 'bg-yellow-500', 'bg-orange-500', 'bg-red-500'].map((c) => <span key={c} className={`h-1.5 w-4 rounded-full ${c}`} aria-hidden />)}
                  free → jammed · no-data roads hidden
                </p>
              )}
              <label className="flex items-center justify-between text-sm">Live BMTC buses<Switch checked={showBuses} onCheckedChange={setShowBuses} /></label>
              <label className="flex items-center justify-between text-sm">Alternative routes<Switch checked={showAlt} onCheckedChange={setShowAlt} /></label>
              <DemoTrain at={fix && [fix.lat, fix.lon]} />
            </FloatingPanelBody>
          </FloatingPanelContent>
        </FloatingPanelRoot>
        <button
          type="button"
          onClick={() => setFollow(true)}
          className={`grid size-10 place-items-center rounded-full ${follow ? 'text-blue-600' : 'text-zinc-700'}`}
          aria-label="Recenter on my vehicle"
          aria-pressed={follow}
        >
          <LocateFixed className="size-5" aria-hidden />
        </button>
      </div>

      <section className="absolute inset-x-0 bottom-0 mx-auto max-w-md space-y-2 p-3">
        <Island tone={tone} text={text} />
        <TripSheet
          trip={trip}
          route={route}
          routeError={routeError}
          routeVersion={routeVersion}
          fix={fix}
          open={open === 'trip'}
          onOpenChange={(o) => setOpen(o ? 'trip' : null)}
          onCancel={clearTrip}
          onHospitalInfo={trip?.hospital_id ? () => showHospital(trip.hospital_id!) : undefined}
          patient={trip?.hospital_id ? patient : null}
        />
        <div className="flex items-center justify-between gap-2 rounded-3xl bg-white p-3 shadow-lg">
          <div className="w-20 text-center">
            <p className="text-lg font-semibold tabular-nums"><CountUp to={mileage.m / 1000} decimals={1} duration={0.6} /></p>
            <p className="text-xs text-zinc-500">km today</p>
          </div>
          {action ? (
            <HoldButton
              key={action.key}
              variant={action.variant}
              icon={action.icon}
              completeLabel={action.done}
              onHoldComplete={action.run}
              className="h-14 flex-1 rounded-full text-base"
            >
              {action.label}
            </HoldButton>
          ) : (
            <p className="flex-1 text-center text-sm text-zinc-500">Tap the map to set a destination</p>
          )}
          <div className="w-20" aria-label={`Speed ${speed} kilometres per hour`}>
            <AnimatedCircularProgressBar
              value={Math.min(speed, 120)}
              max={120}
              gaugePrimaryColor="#2563eb"
              gaugeSecondaryColor="#e4e4e7"
              className="mx-auto size-14 text-sm font-semibold"
              label={speed}
            />
            <p className="text-center text-xs text-zinc-500">km/h</p>
          </div>
        </div>
      </section>

      <HospitalList
        open={open === 'hospitals'}
        onOpenChange={(o) => setOpen(o ? 'hospitals' : null)}
        labels={labels}
        hospitals={hospitals}
        error={hospitalError}
        fromMap={fromMap}
        offline={hospitalsOffline}
        needs={needs}
        onNeeds={(n) => {
          setNeeds(n)
          setHospitals(null)
        }}
        onSelect={(h) => setSelected(h)}
      />
      <Patient
        key={patientKey}
        open={open === 'patient'}
        onOpenChange={(o) => setOpen(o ? 'patient' : null)}
        at={origin && [origin.lat, origin.lon]}
        fromMap={fromMap}
        labels={labels}
        onOpenHospital={setSelected}
        onRoute={routeTo}
        onRecord={setPatient}
      />
      <HospitalPanel hospital={selected} labels={labels} fromMap={fromMap} onOpenChange={(o) => !o && setSelected(null)} onRoute={routeTo} />

      <Drawer open={open === 'weather'} onOpenChange={(o) => setOpen(o ? 'weather' : null)}>
        <DrawerPopup showBar>
          <DrawerHeader><DrawerTitle>Weather</DrawerTitle></DrawerHeader>
          <DrawerPanel className="space-y-3">
            {weather ? (
              <>
                <p className="text-sm">
                  Now: <strong>{weather.rain_mm_h > 0 ? `${weather.rain_mm_h.toFixed(1)} mm/h rain` : 'dry'}</strong>
                  {weather.temperature_c != null && ` · ${Math.round(weather.temperature_c)} °C`}
                  {weather.offline && <Badge variant="warning" className="ml-2">Saved, no signal</Badge>}
                </p>
                {rainy && <p className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">Rain expected. Routes avoid flood-prone roads while it rains.</p>}
                <ul className="divide-y text-sm">
                  {forecast?.hours.map((h) => (
                    <li key={h.timestamp} className="flex justify-between py-2">
                      <span>{new Date(h.timestamp).toLocaleTimeString(undefined, { hour: 'numeric' })}</span>
                      <span className="tabular-nums">{h.rain_mm_h.toFixed(1)} mm/h · {h.precip_probability ?? '–'}%</span>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="text-sm text-zinc-500">Weather unavailable</p>
            )}
          </DrawerPanel>
        </DrawerPopup>
      </Drawer>
    </main>
  )
}
