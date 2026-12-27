// Developer helper: run the real transitous.js parser over a saved API
// response and report what the map would show.
// Usage: node tools/verify-parse.mjs [sample.json]
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const codeDir = join(root, "contents", "code")

function load(name, imports = {}) {
  const source = readFileSync(join(codeDir, name), "utf8")
    .replace(/^\.pragma library\s*$/m, "")
    .replace(/^\.import .*$/gm, "")
  const exported = [...source.matchAll(/^function (\w+)\(/gm)].map(m => m[1])
  const aliases = Object.keys(imports)
  const factory = new Function(...aliases, `${source}\nreturn { ${exported.join(", ")} };`)
  return factory(...aliases.map(a => imports[a]))
}

const Geo = load("geo.js")
const Transitous = load("transitous.js", { Geo })

const file = process.argv[2] || "sample-live.json"
const raw = JSON.parse(readFileSync(join(root, file), "utf8"))
const entries = Array.isArray(raw) ? raw : raw.trips

const deps = entries.map(e => Date.parse(e.departure)).filter(n => !isNaN(n)).sort((a, b) => a - b)
const now = deps[Math.floor(deps.length / 2)]
console.log("sample covers", new Date(deps[0]).toISOString(), "→", new Date(deps[deps.length - 1]).toISOString())
console.log("parsing at", new Date(now).toISOString())

const bounds = { minLat: 48.10, minLon: 11.50, maxLat: 48.20, maxLon: 11.65 }
const result = Transitous.parseResponse(entries, now, bounds)
console.log("vehicles:", result.vehicles.length, "| routeData:", Object.keys(result.routeData).length)

const imposs = result.vehicles.filter(v => Math.abs(v.latitude) > 90 || Math.abs(v.longitude) > 180)
console.log("impossible coords:", imposs.length)

const modes = {}
for (const v of result.vehicles) modes[v.type] = (modes[v.type] || 0) + 1
console.log("modes:", JSON.stringify(modes))

// Distance of each vehicle from its own hop track (nearest vertex).
let worst = 0
for (const v of result.vehicles) {
  const rd = result.routeData[v.id]
  if (!rd || !rd.polyline) continue
  let best = Infinity
  for (const p of rd.polyline) {
    const dLat = p[0] - v.latitude
    const dLon = (p[1] - v.longitude) * Math.cos(v.latitude * Math.PI / 180)
    best = Math.min(best, Math.sqrt(dLat * dLat + dLon * dLon) * 111320)
  }
  worst = Math.max(worst, best)
}
console.log("worst gap from own track:", Math.round(worst), "m")

for (const v of result.vehicles.slice(0, 6)) {
  console.log(" ", v.type.padEnd(7), String(v.line).padEnd(18), "→",
    String(v.destination).slice(0, 22).padEnd(23),
    v.latitude.toFixed(5), v.longitude.toFixed(5),
    "| hop pts", result.routeData[v.id].polyline.length)
}

// Full stitched route for a busy trip.
const busiest = result.vehicles
  .map(v => ({ v, route: Transitous.tripRoute(v.tripId) }))
  .filter(x => x.route)
  .sort((a, b) => b.route.stops.length - a.route.stops.length)[0]
if (busiest) {
  const { v, route } = busiest
  console.log("\nstitched route for", v.line, "(trip", v.tripId + ")")
  console.log("  terminus:", route.destination, "| stops:", route.stops.length,
    "| track points:", route.polyline.length)
  const names = route.stops.map(s => s.name)
  console.log("  stops:", names.slice(0, 8).join(" → "), names.length > 8 ? "→ …" : "")
  const times = route.stops.map(s => {
    const t = isNaN(s.departureMs) ? s.arrivalMs : s.departureMs
    return isNaN(t) ? "??:??" : new Date(t).toISOString().slice(11, 16)
  })
  console.log("  times:", times.slice(0, 8).join("  "))
  console.log("  track starts", route.polyline[0].map(n => +n.toFixed(5)),
    "ends", route.polyline[route.polyline.length - 1].map(n => +n.toFixed(5)))
}

// A tight zoom-14 viewport around Marienplatz.
const small = { minLat: 48.128, minLon: 11.563, maxLat: 48.146, maxLon: 11.588 }
const zoomed = Transitous.parseResponse(entries, now, small)
console.log("\nzoom-14 viewport around Marienplatz ->", zoomed.vehicles.length, "vehicles")
console.log(Transitous.debugInfo())

// The same response, advanced locally: no request, positions must still move.
for (const minutes of [2, 5, 10]) {
  const advanced = Transitous.refreshPositions(now + minutes * 60000)
  let moved = 0
  for (const before of zoomed.vehicles) {
    const after = advanced.vehicles.find(v => v.id === before.id)
    if (!after) continue
    const dLat = after.latitude - before.latitude
    const dLon = (after.longitude - before.longitude) * Math.cos(before.latitude * Math.PI / 180)
    if (Math.sqrt(dLat * dLat + dLon * dLon) * 111320 > 20) moved++
  }
  console.log(`+${minutes} min locally:`, advanced.vehicles.length,
    "vehicles,", moved, "moved more than 20 m")
}

// How expensive one local recompute is, since the board runs it every second.
const runs = 100
const t0 = Date.now()
for (let i = 0; i < runs; i++)
  Transitous.refreshPositions(now + i * 1000)
console.log("refreshPositions:", ((Date.now() - t0) / runs).toFixed(2), "ms per call")
