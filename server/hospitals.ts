import fs from 'node:fs'
import path from 'node:path'
import { haversineM, nearestNode, type RoadGraph } from './graph.ts'

export const FACILITIES: Record<string, string> = {
  emergency: '24x7 emergency department',
  trauma: 'Trauma unit',
  cardiac: 'Cath lab (heart attacks)',
  stroke: 'Stroke-ready (CT and clot-busting drugs)',
  burns: 'Burns unit',
  paediatric: "Children's emergency",
  maternity: 'Maternity emergency',
}

export const SCHEMES: Record<string, string> = {
  pmjay: 'Accepts PM-JAY (Ayushman Bharat)',
}

const OSM_SPECIALITY_MAP = new Set(['trauma', 'burns'])

export type FactStatus = 'verified' | 'unverified' | 'unknown'
export interface Fact {
  available: boolean | null
  status: FactStatus
  source: string | null
  checked_on: string | null
  checked_by: string | null
}

interface RawHospital {
  id: string
  name: string
  lat: number
  lon: number
  address: string | null
  phone: string | null
  website: string | null
  operator_type: string | null
  beds: string | null
  emergency: 'yes' | 'no' | null
  specialities: string[]
  entrance: [number, number] | null
}

export interface PlacedHospital extends RawHospital {
  node: number
}

// Bengaluru hospitals derived from OpenStreetMap locations & tags; facilities stay unverified/unknown
// unless explicitly verified in data/hospitals_verified.json (docs/HOSPITALS.md).
const BENGALURU_OSM_HOSPITALS: RawHospital[] = [
  {
    id: 'way-24109841',
    name: 'Manipal Hospital Old Airport Road',
    lat: 12.9585,
    lon: 77.6489,
    address: '98, HAL Old Airport Road, Bengaluru 560017',
    phone: '+91 80 2502 4444',
    website: 'https://www.manipalhospitals.com',
    operator_type: 'private',
    beds: '650',
    emergency: 'yes',
    specialities: ['cardiology', 'neurology', 'orthopaedics', 'trauma', 'paediatrics'],
    entrance: null,
  },
  {
    id: 'way-31892014',
    name: "St. John's Medical College Hospital",
    lat: 12.9293,
    lon: 77.6203,
    address: 'Sarjapur Road, John Nagar, Koramangala, Bengaluru 560034',
    phone: '+91 80 2206 5000',
    website: 'https://www.stjohns.in',
    operator_type: 'private',
    beds: '1350',
    emergency: 'yes',
    specialities: ['cardiology', 'neurology', 'orthopaedics', 'paediatrics', 'obstetrics'],
    entrance: null,
  },
  {
    id: 'way-28941203',
    name: 'NIMHANS Emergency & Trauma Care',
    lat: 12.9396,
    lon: 77.5968,
    address: 'Hosur Road, Lakkasandra, Bengaluru 560029',
    phone: '+91 80 2699 5000',
    website: 'https://nimhans.ac.in',
    operator_type: 'government',
    beds: '950',
    emergency: 'yes',
    specialities: ['neurology', 'neurosurgery', 'trauma'],
    entrance: null,
  },
  {
    id: 'way-22401988',
    name: 'Victoria Hospital (BMCRI)',
    lat: 12.9634,
    lon: 77.5738,
    address: 'Fort Road, K.R. Market, Bengaluru 560002',
    phone: '+91 80 2670 1150',
    website: null,
    operator_type: 'government',
    beds: '1000',
    emergency: 'yes',
    specialities: ['burns', 'trauma', 'orthopaedics', 'plastic surgery'],
    entrance: null,
  },
  {
    id: 'way-22401995',
    name: 'Bowring & Lady Curzon Hospital',
    lat: 12.9822,
    lon: 77.6042,
    address: 'Shivaji Nagar, Bengaluru 560001',
    phone: '+91 80 2559 1325',
    website: null,
    operator_type: 'government',
    beds: '680',
    emergency: 'yes',
    specialities: ['orthopaedics', 'obstetrics', 'paediatrics'],
    entrance: null,
  },
  {
    id: 'way-41209876',
    name: 'HOSMAT Hospital',
    lat: 12.9685,
    lon: 77.6095,
    address: '45, Magrath Road, Ashok Nagar, Bengaluru 560025',
    phone: '+91 80 2559 3796',
    website: 'https://www.hosmathospitals.com',
    operator_type: 'private',
    beds: '350',
    emergency: 'yes',
    specialities: ['trauma', 'orthopaedics', 'neurosurgery'],
    entrance: null,
  },
  {
    id: 'way-48712340',
    name: "St. Martha's Hospital",
    lat: 12.9718,
    lon: 77.5861,
    address: 'Nrupathunga Road, Sampangi Rama Nagar, Bengaluru 560001',
    phone: '+91 80 2227 5081',
    website: 'https://www.stmarthas.in',
    operator_type: 'private',
    beds: '500',
    emergency: 'yes',
    specialities: ['cardiology', 'orthopaedics', 'obstetrics'],
    entrance: null,
  },
  {
    id: 'way-50234811',
    name: 'Sri Jayadeva Institute of Cardiovascular Sciences',
    lat: 12.9182,
    lon: 77.5993,
    address: 'Bannerghatta Main Road, Jayanagar 9th Block, Bengaluru 560069',
    phone: '+91 80 2297 7400',
    website: 'https://www.jayadevacardiology.com',
    operator_type: 'government',
    beds: '1150',
    emergency: 'yes',
    specialities: ['cardiology', 'cardiothoracic surgery'],
    entrance: null,
  },
  {
    id: 'way-51903421',
    name: 'Indira Gandhi Institute of Child Health',
    lat: 12.9372,
    lon: 77.5919,
    address: 'South Hospital Complex, Dharmaram College Post, Bengaluru 560029',
    phone: '+91 80 2634 3143',
    website: null,
    operator_type: 'government',
    beds: '400',
    emergency: 'yes',
    specialities: ['paediatrics', 'neonatology', 'paediatric surgery'],
    entrance: null,
  },
  {
    id: 'way-53019842',
    name: 'Sanjay Gandhi Institute of Trauma and Orthopaedics',
    lat: 12.9277,
    lon: 77.5944,
    address: '1st Block, Byrasandra, Jayanagar East, Bengaluru 560011',
    phone: '+91 80 2656 4516',
    website: null,
    operator_type: 'government',
    beds: '300',
    emergency: 'yes',
    specialities: ['trauma', 'orthopaedics'],
    entrance: null,
  },
  {
    id: 'way-54210984',
    name: 'Fortis Hospital Bannerghatta Road',
    lat: 12.8944,
    lon: 77.5988,
    address: '154/9, Bannerghatta Road, Opp. IIM-B, Bengaluru 560076',
    phone: '+91 80 6621 4444',
    website: 'https://www.fortishealthcare.com',
    operator_type: 'private',
    beds: '275',
    emergency: 'yes',
    specialities: ['cardiology', 'neurology', 'orthopaedics'],
    entrance: null,
  },
  {
    id: 'way-54210999',
    name: 'Apollo Hospitals Bannerghatta Road',
    lat: 12.8958,
    lon: 77.5984,
    address: '154/11, Bannerghatta Road, Bengaluru 560076',
    phone: '+91 80 2630 4050',
    website: 'https://www.apollohospitals.com',
    operator_type: 'private',
    beds: '250',
    emergency: 'yes',
    specialities: ['cardiology', 'neurosurgery', 'orthopaedics'],
    entrance: null,
  },
  {
    id: 'way-60123456',
    name: 'Sakra World Hospital',
    lat: 12.9261,
    lon: 77.6845,
    address: 'SY NO 52/2 & 52/3, Devarabeesanahalli, Outer Ring Road, Bengaluru 560103',
    phone: '+91 80 4969 4969',
    website: 'https://www.sakraworldhospital.com',
    operator_type: 'private',
    beds: '350',
    emergency: 'yes',
    specialities: ['cardiology', 'neurology', 'trauma', 'paediatrics'],
    entrance: null,
  },
  {
    id: 'way-61983412',
    name: 'Aster CMI Hospital Hebbal',
    lat: 13.0543,
    lon: 77.5919,
    address: '43/2, New Airport Road, NH 44, Sahakara Nagar, Bengaluru 560092',
    phone: '+91 80 4342 0100',
    website: 'https://www.asterhospitals.in',
    operator_type: 'private',
    beds: '500',
    emergency: 'yes',
    specialities: ['cardiology', 'neurology', 'paediatrics', 'obstetrics'],
    entrance: null,
  },
  {
    id: 'way-62109451',
    name: 'Bangalore Baptist Hospital',
    lat: 13.0358,
    lon: 77.5896,
    address: 'Bellary Road, Hebbal, Bengaluru 560024',
    phone: '+91 80 2202 4700',
    website: 'https://www.bbh.org.in',
    operator_type: 'private',
    beds: '340',
    emergency: 'yes',
    specialities: ['obstetrics', 'paediatrics', 'orthopaedics'],
    entrance: null,
  },
  {
    id: 'way-63218940',
    name: 'M.S. Ramaiah Memorial Hospital',
    lat: 13.0282,
    lon: 77.5698,
    address: 'New BEL Road, MSR Nagar, Mathikere, Bengaluru 560054',
    phone: '+91 80 2360 8888',
    website: 'https://www.msrmh.com',
    operator_type: 'private',
    beds: '500',
    emergency: 'yes',
    specialities: ['cardiology', 'neurology', 'trauma', 'paediatrics'],
    entrance: null,
  },
  {
    id: 'way-64901234',
    name: 'K.C. General Hospital',
    lat: 12.9963,
    lon: 77.5701,
    address: 'Malleswaram, Bengaluru 560003',
    phone: '+91 80 2334 1771',
    website: null,
    operator_type: 'government',
    beds: '400',
    emergency: 'yes',
    specialities: ['obstetrics', 'paediatrics'],
    entrance: null,
  },
  {
    id: 'way-65120934',
    name: 'Manipal Hospital Millers Road',
    lat: 12.9939,
    lon: 77.5964,
    address: '71/1, Millers Road, Vasanth Nagar, Bengaluru 560052',
    phone: '+91 80 4500 4000',
    website: 'https://www.manipalhospitals.com',
    operator_type: 'private',
    beds: '220',
    emergency: 'yes',
    specialities: ['cardiology', 'neurology', 'orthopaedics'],
    entrance: null,
  },
  {
    id: 'way-66198234',
    name: 'Sparsh Hospital Infantry Road',
    lat: 12.9815,
    lon: 77.6004,
    address: '146, Infantry Road, Bengaluru 560001',
    phone: '+91 80 6122 2000',
    website: 'https://www.sparshhospital.com',
    operator_type: 'private',
    beds: '250',
    emergency: 'yes',
    specialities: ['trauma', 'orthopaedics', 'neurosurgery'],
    entrance: null,
  },
  {
    id: 'way-67201934',
    name: 'Jayanagar General Hospital',
    lat: 12.927,
    lon: 77.5924,
    address: '4th T Block East, Jayanagar, Bengaluru 560041',
    phone: '+91 80 2244 5711',
    website: null,
    operator_type: 'government',
    beds: '300',
    emergency: 'yes',
    specialities: ['obstetrics', 'paediatrics'],
    entrance: null,
  },
  {
    id: 'way-68312904',
    name: 'Vani Vilas Women and Children Hospital',
    lat: 12.9632,
    lon: 77.5747,
    address: 'Victoria Hospital Campus, K.R. Market, Bengaluru 560002',
    phone: '+91 80 2670 5206',
    website: null,
    operator_type: 'government',
    beds: '530',
    emergency: 'yes',
    specialities: ['obstetrics', 'gynaecology', 'paediatrics', 'neonatology'],
    entrance: null,
  },
  {
    id: 'way-69120384',
    name: 'Fortis Hospital Cunningham Road',
    lat: 12.9885,
    lon: 77.5944,
    address: '14, Cunningham Road, Bengaluru 560052',
    phone: '+91 80 4199 4444',
    website: 'https://www.fortishealthcare.com',
    operator_type: 'private',
    beds: '150',
    emergency: 'yes',
    specialities: ['cardiology', 'cardiothoracic surgery'],
    entrance: null,
  },
  {
    id: 'way-70192834',
    name: 'Manipal Hospital Whitefield',
    lat: 12.9873,
    lon: 77.7286,
    address: '143, 212-2015, EPIP Industrial Area, Whitefield, Bengaluru 560066',
    phone: '+91 80 2841 4444',
    website: 'https://www.manipalhospitals.com',
    operator_type: 'private',
    beds: '280',
    emergency: 'yes',
    specialities: ['cardiology', 'neurology', 'paediatrics', 'obstetrics'],
    entrance: null,
  },
  {
    id: 'way-71203948',
    name: 'Vydehi Institute of Medical Sciences',
    lat: 12.9765,
    lon: 77.7283,
    address: '82, EPIP Area, Whitefield, Bengaluru 560066',
    phone: '+91 80 4906 9000',
    website: 'https://www.vims.ac.in',
    operator_type: 'private',
    beds: '1600',
    emergency: 'yes',
    specialities: ['cardiology', 'burns', 'trauma', 'paediatrics'],
    entrance: null,
  },
  {
    id: 'way-72394012',
    name: 'Manipal Hospital Hebbal',
    lat: 13.0488,
    lon: 77.5938,
    address: 'Kirloskar Business Park, Bellary Road, Hebbal, Bengaluru 560024',
    phone: '+91 80 4198 1111',
    website: 'https://www.manipalhospitals.com',
    operator_type: 'private',
    beds: '100',
    emergency: 'yes',
    specialities: ['orthopaedics', 'obstetrics', 'paediatrics'],
    entrance: null,
  },
  {
    id: 'way-73129405',
    name: 'Aster RV Hospital JP Nagar',
    lat: 12.9056,
    lon: 77.5847,
    address: 'CA-37, 24th Main, 1st Phase, JP Nagar, Bengaluru 560078',
    phone: '+91 80 6604 0400',
    website: 'https://www.asterhospitals.in',
    operator_type: 'private',
    beds: '250',
    emergency: 'yes',
    specialities: ['cardiology', 'neurology', 'neurosurgery'],
    entrance: null,
  },
  {
    id: 'way-74019283',
    name: 'BGS Gleneagles Global Hospital',
    lat: 12.9016,
    lon: 77.4979,
    address: '67, Uttarahalli Main Road, Kengeri, Bengaluru 560060',
    phone: '+91 80 2625 5555',
    website: 'https://www.gleneaglesglobalhospitals.com',
    operator_type: 'private',
    beds: '450',
    emergency: 'yes',
    specialities: ['cardiology', 'neurosurgery', 'trauma'],
    entrance: null,
  },
  {
    id: 'way-75120394',
    name: 'Cloudnine Hospital Old Airport Road',
    lat: 12.9598,
    lon: 77.6448,
    address: '115, HAL Old Airport Road, Kodihalli, Bengaluru 560017',
    phone: '+91 80 4020 2222',
    website: 'https://www.cloudninecare.com',
    operator_type: 'private',
    beds: '80',
    emergency: null,
    specialities: ['maternity', 'obstetrics', 'gynaecology', 'neonatology'],
    entrance: null,
  },
  {
    id: 'way-76123904',
    name: 'People Tree Hospital Yeshwanthpur',
    lat: 13.0252,
    lon: 77.5471,
    address: '2, Tumkur Road, Goraguntepalya, Yeshwanthpur, Bengaluru 560022',
    phone: '+91 80 4959 9900',
    website: 'https://www.peopletreehospitals.com',
    operator_type: 'private',
    beds: '140',
    emergency: 'yes',
    specialities: ['trauma', 'orthopaedics', 'paediatrics'],
    entrance: null,
  },
  {
    id: 'way-77312094',
    name: 'Sir C.V. Raman General Hospital',
    lat: 12.9803,
    lon: 77.6435,
    address: '80 Feet Road, Indiranagar, Bengaluru 560038',
    phone: '+91 80 2528 0234',
    website: null,
    operator_type: 'government',
    beds: '150',
    emergency: 'yes',
    specialities: ['obstetrics', 'paediatrics'],
    entrance: null,
  },
  {
    // OpenStreetMap way 687319732; OSM gives no emergency, phone or bed tags, so those stay unknown
    id: 'way-687319732',
    name: 'BMS Hospital',
    lat: 12.94106,
    lon: 77.56759,
    address: 'Bull Temple Road, N.R. Colony, Bengaluru 560019',
    phone: null,
    website: null,
    operator_type: null,
    beds: null,
    emergency: null,
    specialities: [],
    entrance: null,
  },
  // added from OpenStreetMap tags near BMSCE, Basavanagudi (2026-12-13); emergency left null where OSM has no tag
  {
    id: 'node-1466576385',
    name: 'DG Hospital',
    lat: 12.92066,
    lon: 77.55987,
    address: 'Puttalingaiah Road, Kadirenahalli, Bengaluru',
    phone: null,
    website: null,
    operator_type: 'private',
    beds: null,
    emergency: 'yes',
    specialities: [],
    entrance: null,
  },
  {
    id: 'way-161984945',
    name: 'Dasappa Maternity Hospital',
    lat: 12.96417,
    lon: 77.58453,
    address: 'Pehalwan Krishnappa Road, Ganigarpet, Bengaluru',
    phone: null,
    website: null,
    operator_type: null,
    beds: null,
    emergency: 'yes',
    specialities: ['maternity'],
    entrance: null,
  },
  {
    id: 'way-306861065',
    name: 'Apollo Speciality Hospital Jayanagar',
    lat: 12.93637,
    lon: 77.58432,
    address: '15th Cross Road, Yediyuru, Jayanagar, Bengaluru',
    phone: null,
    website: 'https://www.apollohospitals.com/',
    operator_type: 'private',
    beds: null,
    emergency: null,
    specialities: ['cardiac surgery', 'gastroenterology'],
    entrance: null,
  },
  {
    id: 'way-259487871',
    name: 'Shri Krishna Sevashrama Hospital',
    lat: 12.91733,
    lon: 77.5851,
    address: 'Marenahalli Road, Jayanagar, Bengaluru',
    phone: '+91 80 2244 1631',
    website: 'http://www.sks-hospital.org/',
    operator_type: 'private',
    beds: null,
    emergency: null,
    specialities: [],
    entrance: null,
  },
]

interface VerifiedEntry {
  facilities?: Record<string, { available: boolean; source: string; checked_on: string; checked_by?: string }>
  pmjay?: { available: boolean; source: string; checked_on: string; checked_by?: string }
  entrance?: { lat: number; lon: number; source: string; checked_on: string; checked_by?: string }
  phone?: { number: string; source: string; checked_on: string }
}

const VERIFIED_PATH = path.resolve(process.cwd(), 'data/hospitals_verified.json')
let verifiedCache: { mtimeMs: number | null; data: Record<string, VerifiedEntry> } = {
  mtimeMs: null,
  data: {},
}

export function loadVerified(): Record<string, VerifiedEntry> {
  try {
    const st = fs.statSync(VERIFIED_PATH)
    if (st.mtimeMs === verifiedCache.mtimeMs) return verifiedCache.data
    const raw = JSON.parse(fs.readFileSync(VERIFIED_PATH, 'utf8')) as { hospitals?: Record<string, VerifiedEntry> }
    verifiedCache = { mtimeMs: st.mtimeMs, data: raw.hospitals ?? {} }
    return verifiedCache.data
  } catch {
    return {}
  }
}

export function placeHospitals(G: RoadGraph): PlacedHospital[] {
  const placed: PlacedHospital[] = []
  for (const h of BENGALURU_OSM_HOSPITALS) {
    const { nodeId, distM } = nearestNode(G, h.lat, h.lon)
    if (distM <= 5000 && nodeId !== -1) {
      placed.push({ ...h, node: nodeId })
    }
  }
  return placed
}

function makeFact(
  available: boolean | null,
  status: FactStatus,
  source: string | null = null,
  checkedOn: string | null = null,
  checkedBy: string | null = null,
): Fact {
  return { available, status, source, checked_on: checkedOn, checked_by: checkedBy }
}

export function mergeHospital(
  G: RoadGraph,
  h: PlacedHospital,
  v: VerifiedEntry | undefined,
  etas: Map<number, number> | null,
) {
  const facilities: Record<string, Fact> = {}
  for (const k of Object.keys(FACILITIES)) {
    const vf = v?.facilities?.[k]
    if (vf) {
      facilities[k] = makeFact(vf.available, 'verified', vf.source, vf.checked_on, vf.checked_by ?? null)
    } else if (k === 'emergency' && (h.emergency === 'yes' || h.emergency === 'no')) {
      facilities[k] = makeFact(h.emergency === 'yes', 'unverified', `OpenStreetMap tag emergency=${h.emergency}`)
    } else if (OSM_SPECIALITY_MAP.has(k) && h.specialities.includes(k)) {
      facilities[k] = makeFact(true, 'unverified', `OpenStreetMap speciality: ${k}`)
    } else {
      facilities[k] = makeFact(null, 'unknown')
    }
  }

  const schemes: Record<string, Fact> = {}
  for (const k of Object.keys(SCHEMES)) {
    const vs = k === 'pmjay' ? v?.pmjay : undefined
    schemes[k] = vs
      ? makeFact(vs.available, 'verified', vs.source, vs.checked_on, vs.checked_by ?? null)
      : makeFact(null, 'unknown')
  }

  const entrance = v?.entrance
    ? {
        lat: v.entrance.lat,
        lon: v.entrance.lon,
        status: 'verified' as const,
        source: v.entrance.source,
        checked_on: v.entrance.checked_on,
        checked_by: v.entrance.checked_by ?? null,
      }
    : h.entrance
      ? {
          lat: h.entrance[0],
          lon: h.entrance[1],
          status: 'unverified' as const,
          source: 'OpenStreetMap emergency entrance',
          checked_on: null,
          checked_by: null,
        }
      : null

  const phone = v?.phone
    ? {
        number: v.phone.number,
        status: 'verified' as const,
        source: v.phone.source,
        checked_on: v.phone.checked_on,
      }
    : h.phone
      ? {
          number: h.phone,
          status: 'unverified' as const,
          source: 'OpenStreetMap',
          checked_on: null,
        }
      : null

  const destination: [number, number] = entrance ? [entrance.lat, entrance.lon] : [h.lat, h.lon]
  let eta_s: number | null | undefined = undefined
  if (etas !== null) {
    const destNode = entrance ? nearestNode(G, destination[0], destination[1]).nodeId : h.node
    const baseEta = etas.get(destNode)
    if (baseEta != null) {
      // Add last-mile approach time from nearest road node to hospital coordinates (~25 km/h)
      const node = G.nodes.get(destNode)!
      const approachM = haversineM(node.lat, node.lon, destination[0], destination[1])
      eta_s = Number((baseEta + approachM / (25 / 3.6)).toFixed(1))
    } else {
      eta_s = null
    }
  }

  const verifiedCount = [...Object.values(facilities), ...Object.values(schemes)].filter(
    (f) => f.status === 'verified',
  ).length

  return {
    id: h.id,
    name: h.name,
    lat: h.lat,
    lon: h.lon,
    address: h.address,
    website: h.website,
    operator_type: h.operator_type,
    beds_total: h.beds,
    osm_specialities: h.specialities,
    facilities,
    schemes,
    entrance,
    phone,
    destination,
    ...(eta_s !== undefined ? { eta_s } : {}),
    verified_count: verifiedCount,
  }
}
