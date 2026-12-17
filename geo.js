// Turns a restaurant's address into map coordinates so the public homepage
// can sort restaurants by distance from the visitor. Uses OpenStreetMap's
// Nominatim (free, no key). Its usage policy asks for an identifying
// User-Agent and at most one request per second; we only call it when a
// restaurant's address is saved, so volume is tiny.
//
// Indian street addresses often don't match exactly, so we try progressively
// coarser queries: full address → pincode → city. A pincode hit is accurate to
// a few km, which is plenty for "restaurants near me".

const ENDPOINT = 'https://nominatim.openstreetmap.org/search'
const USER_AGENT = 'OrderNow/1.0 (+https://nexussoftlab.com/OrderNow)'
const TIMEOUT_MS = 8000

let lastCall = 0
async function throttle() {
  const wait = lastCall + 1100 - Date.now()
  if (wait > 0) await new Promise((r) => setTimeout(r, wait))
  lastCall = Date.now()
}

async function search(q) {
  await throttle()
  const url = `${ENDPOINT}?${new URLSearchParams({ q, format: 'jsonv2', limit: '1', countrycodes: 'in' })}`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: ctrl.signal })
    if (!res.ok) return null
    const [hit] = await res.json()
    if (!hit) return null
    const latitude = Number(hit.lat)
    const longitude = Number(hit.lon)
    return Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : null
  } finally {
    clearTimeout(timer)
  }
}

// Returns { latitude, longitude, precision: 'address'|'pincode'|'city' } or
// null when nothing matched or the service is unreachable. Never throws.
async function geocodeAddress({ address = '', city = '', state = '', pincode = '' } = {}) {
  const join = (...parts) => [...parts.filter(Boolean), 'India'].join(', ')
  const attempts = []
  if (address) attempts.push(['address', join(address, city, state, pincode)])
  if (pincode) attempts.push(['pincode', join(pincode, state)])
  if (city) attempts.push(['city', join(city, state)])
  for (const [precision, q] of attempts) {
    try {
      const hit = await search(q)
      if (hit) return { ...hit, precision }
    } catch {
      return null // network error / timeout — don't keep hammering
    }
  }
  return null
}

// City name for a visitor's position, shown on the homepage ("near Noida").
// The browser sends coordinates rounded to 2 decimals (~1 km); we round again
// here so the cache key and the outgoing request never carry more precision,
// keep nothing but the city/state answer, and log nothing. Answers are cached
// per ~1 km cell, which also keeps us well inside Nominatim's rate limit.
const cityCache = new Map()
const CITY_CACHE_MAX = 5000
async function reverseCity(lat, lng) {
  const la = Math.round(Number(lat) * 100) / 100
  const lo = Math.round(Number(lng) * 100) / 100
  if (!Number.isFinite(la) || !Number.isFinite(lo) || Math.abs(la) > 90 || Math.abs(lo) > 180) return null
  const key = `${la},${lo}`
  if (cityCache.has(key)) return cityCache.get(key)
  await throttle()
  const url = `https://nominatim.openstreetmap.org/reverse?${new URLSearchParams({ lat: String(la), lon: String(lo), format: 'jsonv2', zoom: '10', addressdetails: '1' })}`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: ctrl.signal })
    if (!res.ok) return null
    const a = (await res.json())?.address || {}
    const city = a.city || a.town || a.village || a.municipality || a.state_district || a.county || ''
    const out = city || a.state ? { city, state: a.state || '' } : null
    if (cityCache.size >= CITY_CACHE_MAX) cityCache.delete(cityCache.keys().next().value)
    cityCache.set(key, out)
    return out
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

// Validates a latitude/longitude pair from a request body. Returns
// { latitude, longitude } (both null to clear) or throws a 400-shaped error.
function parseCoords(lat, lng, httpError) {
  if ((lat === null || lat === '') && (lng === null || lng === '')) return { latitude: null, longitude: null }
  const latitude = Number(lat)
  const longitude = Number(lng)
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
      !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
    throw httpError(400, 'Latitude must be between -90 and 90 and longitude between -180 and 180')
  }
  return { latitude, longitude }
}

module.exports = { geocodeAddress, reverseCity, parseCoords }
