import { useEffect, useState } from 'react'
import { Calendar, Clock, Crosshair, MapPin, Route as RouteIcon, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { BlurFade } from '@/components/ui/blur-fade'
import { BorderBeam } from '@/components/ui/border-beam'
import { Drawer, DrawerDescription, DrawerHeader, DrawerPanel, DrawerPopup, DrawerTitle } from '@/components/ui/drawer'
import { NumberTicker } from '@/components/ui/number-ticker'
import Stepper, { Step } from '@/components/Stepper'
import type { RouteResponse, Trip } from './api'
import type { Fix } from './track'

type Props = {
  trip: Trip | null
  route: RouteResponse | null
  routeError: string | null
  routeVersion: number
  fix: Fix | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onCancel: () => void
  onHospitalInfo?: () => void
  patient?: string | null
}

/** Live, stale, or otherwise just "traffic considered" (the crew asked not to see simulated/historical). */
export function DataBadge({ route }: { route: RouteResponse }) {
  if (route.data_source === 'live' && !route.stale) return <Badge variant="success">Live traffic</Badge>
  return route.stale ? <Badge variant="warning">Stale traffic data</Badge> : <Badge variant="info">Traffic considered</Badge>
}

function useNow(everyMs: number) {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), everyMs)
    return () => clearInterval(t)
  }, [everyMs])
  return now
}

export function TripSheet({ trip, route, routeError, routeVersion, fix, open, onOpenChange, onCancel, onHospitalInfo, patient }: Props) {
  const now = useNow(30_000)

  if (!trip) {
    return (
      <section className="rounded-2xl bg-white p-4 shadow-lg" aria-label="Current position">
        <div className="flex items-center gap-3">
          <span className="grid size-9 place-items-center rounded-full bg-blue-50 text-blue-600"><MapPin className="size-5" aria-hidden /></span>
          <div>
            <p className="font-semibold">Tap the map to choose a destination</p>
            <p className="flex items-center gap-3 text-xs text-zinc-500">
              <span className="flex items-center gap-1"><Calendar className="size-3.5" aria-hidden />{now.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' })}</span>
              <span className="flex items-center gap-1"><Clock className="size-3.5" aria-hidden />{now.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</span>
            </p>
          </div>
        </div>
        <p className="mt-3 flex items-center gap-1.5 border-t border-dashed pt-2 text-xs text-zinc-500">
          <Crosshair className="size-3.5" aria-hidden />
          Coordinates: <span className="text-blue-600">{fix ? `${fix.lat.toFixed(5)}, ${fix.lon.toFixed(5)}` : 'waiting for GPS…'}</span>
        </p>
      </section>
    )
  }

  const best = route?.best
  const label = trip.hospital_id ? trip.label : route?.destination_road ? `Near ${route.destination_road}` : trip.label
  return (
    <>
      <BlurFade key={routeVersion} duration={0.3}>
        <div className="relative overflow-hidden rounded-2xl bg-white shadow-lg">
          {trip.started && <BorderBeam size={80} duration={6} colorFrom="#ef4444" colorTo="#3b82f6" />}
          <button
            type="button"
            onClick={() => onOpenChange(true)}
            className="w-full p-4 text-left"
            aria-label={`Trip to ${label}. Open details`}
          >
            <div className="flex items-start justify-between gap-3 pr-8">
              <div className="min-w-0">
                <p className="text-xs font-medium tracking-wide text-red-600 uppercase">{trip.started ? 'En route' : 'Route preview'}</p>
                <p className="truncate font-semibold">{label}</p>
                {patient && <p className="truncate text-xs text-zinc-600">Patient: {patient}</p>}
              </div>
              {route && <DataBadge route={route} />}
            </div>
            <div className="mt-3 flex items-end gap-6">
              <div>
                <p className="text-xs text-zinc-500">ETA</p>
                <p className="text-2xl font-semibold tabular-nums">
                  {best ? <NumberTicker value={Math.max(1, Math.round(best.eta_s / 60))} /> : '–'} <span className="text-sm font-normal text-zinc-500">min</span>
                </p>
              </div>
              <div>
                <p className="text-xs text-zinc-500">Distance</p>
                <p className="text-2xl font-semibold tabular-nums">
                  {best ? <NumberTicker value={best.distance_m / 1000} decimalPlaces={1} /> : '–'} <span className="text-sm font-normal text-zinc-500">km</span>
                </p>
              </div>
            </div>
            {routeError && <p role="alert" className="mt-2 text-xs text-red-600">{routeError}</p>}
          </button>
          <button
            type="button"
            onClick={onCancel}
            className="absolute top-3 right-3 grid size-8 place-items-center rounded-full bg-zinc-100 text-zinc-600"
            aria-label="Cancel trip"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
      </BlurFade>

      <Drawer open={open} onOpenChange={onOpenChange}>
        <DrawerPopup showBar>
          <DrawerHeader>
            <DrawerTitle>{label}</DrawerTitle>
            <DrawerDescription>
              Set {new Date(trip.created_at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })} ·{' '}
              {trip.destination[0].toFixed(5)}, {trip.destination[1].toFixed(5)}
            </DrawerDescription>
          </DrawerHeader>
          <DrawerPanel className="space-y-4">
            <Stepper step={trip.started ? 2 : 1} showFooter={false} disableStepIndicators transition="fade" theme="light" frame={false} width="100%">
              <Step title="Planned" />
              <Step title="En route" />
            </Stepper>
            {onHospitalInfo && (
              <button type="button" onClick={onHospitalInfo} className="w-full rounded-xl border border-zinc-200 py-2 text-sm font-medium">
                Hospital facilities and phone
              </button>
            )}
            {/* the Stepper hides descriptions on narrow screens, so the instruction lives here */}
            <p className="text-sm text-zinc-600">{trip.started ? 'Hold the green button when you arrive.' : 'Hold the red button to start the trip.'}</p>
            {route && best && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <DataBadge route={route} />
                  {route.time_saved_s >= 60 && <Badge variant="info">Saves {Math.round(route.time_saved_s / 60)} min vs shortest road</Badge>}
                  {route.alternatives.length > 0 && <Badge variant="outline">{route.alternatives.length} alternative{route.alternatives.length > 1 ? 's' : ''} on map</Badge>}
                </div>
                <p className={`text-sm ${best.level_crossings ? 'font-medium text-amber-800' : 'text-zinc-600'}`}>
                  {best.signals} traffic signal{best.signals === 1 ? '' : 's'} · {best.level_crossings} railway level crossing{best.level_crossings === 1 ? '' : 's'} on this route
                </p>
                <ul className="space-y-1.5">
                  {best.reasons.map((r) => (
                    <li key={r} className="flex gap-2 text-sm text-zinc-700"><RouteIcon className="mt-0.5 size-4 shrink-0 text-blue-600" aria-hidden />{r}</li>
                  ))}
                </ul>
                <p className="text-xs text-zinc-500">Updated {new Date(route.generated_at).toLocaleTimeString()} · re-checked every 30 s from your position</p>
              </div>
            )}
          </DrawerPanel>
        </DrawerPopup>
      </Drawer>
    </>
  )
}
