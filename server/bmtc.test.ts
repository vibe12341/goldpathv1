import { describe, expect, it } from 'vitest'
import { ingest, sampleFromDetail, type BusDetail, type BusFix } from './bmtc.ts'
import { buildBengaluruGraph } from './graph.ts'
import { CORRIDORS } from './weather.ts'
import { straight } from './train.ts'

const G = buildBengaluruGraph(24)
const T = 1_800_000_000_000
// grid node 301 is (12.9716, 77.5946); 302 is the next one east
const fix = (lon: number, dt: number, extra: Partial<BusFix> = {}): BusFix => ({ id: 'KA01', lat: 12.9716, lon, t: T + dt * 1000, halted: false, ...extra })
const run = (a: BusFix, b: BusFix, now = b.t) => ingest(G, CORRIDORS, new Map(), [a], now).concat(ingest(G, CORRIDORS, new Map([[a.id, a]]), [b], now))

describe('ingest', () => {
  it('turns two fixes into a speed on the edge driven, in the direction driven', () => {
    const [east] = run(fix(77.5966, 0), fix(77.5996, 60))
    expect(east.segment_id).toBe('301-302-0')
    expect(east.kph).toBeCloseTo(19.5, 0)
    const [west] = run(fix(77.5996, 0), fix(77.5966, 60))
    expect(west.segment_id).toBe('302-301-0')
  })

  it('ignores halted buses, stale fixes, too-close fixes and GPS jumps', () => {
    expect(run(fix(77.5966, 0), fix(77.5996, 60, { halted: true }))).toEqual([])
    expect(run(fix(77.5966, 0), fix(77.5996, 60), T + 60_000 + 10 * 60_000)).toEqual([])
    expect(run(fix(77.5966, 0), fix(77.5967, 5))).toEqual([])
    expect(run(fix(77.5966, 0), fix(77.6500, 30))).toEqual([])
  })
})

describe('sampleFromDetail', () => {
  const d = (bearing: number, extra: Partial<BusDetail> = {}): BusDetail => ({ lat: 12.9716, lon: 77.5981, t: T, kph: 23.5, bearing, halted: false, terminal: false, ...extra })
  it('uses the GPS speed on the edge the bus is heading along', () => {
    expect(sampleFromDetail(G, CORRIDORS, new Map(), 'KA01', d(90), T)).toMatchObject({ segment_id: '301-302-0', kph: 23.5 })
    expect(sampleFromDetail(G, CORRIDORS, new Map(), 'KA01', d(270), T)?.segment_id).toBe('302-301-0')
  })
  it('skips terminals, repeated fixes and impossible speeds', () => {
    expect(sampleFromDetail(G, CORRIDORS, new Map(), 'KA01', d(90, { terminal: true }), T)).toBeNull()
    expect(sampleFromDetail(G, CORRIDORS, new Map([['KA01', { id: 'KA01', lat: 0, lon: 0, t: T, halted: false }]]), 'KA01', d(90), T)).toBeNull()
    expect(sampleFromDetail(G, CORRIDORS, new Map(), 'KA01', d(90, { kph: 140 }), T)).toBeNull()
  })
})

describe('straight', () => {
  it('splits a line into legs of at most 1.5 km, keeping both ends', () => {
    const pts = straight([12.941, 77.5655], [12.9635, 77.5737]) // BMSCE -> Victoria Hospital, ~2.6 km
    expect(pts).toHaveLength(3)
    expect(pts[0]).toEqual([12.941, 77.5655])
    expect(pts[2][0]).toBeCloseTo(12.9635, 6)
  })
})
