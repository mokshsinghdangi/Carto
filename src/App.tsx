import { framer } from "framer-plugin"
import { useState, useCallback } from "react"
import "./App.css"

// ─── Plugin Window Configuration ────────────────────────────────────
framer.showUI({
    position: "top right",
    width: 300,
    height: 660,
})

// ─── Constants ──────────────────────────────────────────────────────
const NOMINATIM_BASE = "https://nominatim.openstreetmap.org/search"
const OVERPASS_BASE = "https://overpass-api.de/api/interpreter"
const KM_PER_DEGREE = 111.32

// ─── Size Presets ───────────────────────────────────────────────────
const SIZE_PRESETS: Record<string, { w: number; h: number; label: string }> = {
    "desktop-hero":    { w: 1440, h: 800,  label: "Desktop Hero (1440 × 800)" },
    "square-card":     { w: 800,  h: 800,  label: "Square Card (800 × 800)" },
    "mobile-portrait": { w: 1080, h: 1920, label: "Mobile Portrait (1080 × 1920)" },
    "custom":          { w: 0,    h: 0,    label: "Custom Size" },
}

// ─── Types ──────────────────────────────────────────────────────────
interface NominatimResult {
    lat: string
    lon: string
    display_name: string
}

interface OverpassNode {
    type: "node"
    id: number
    lat: number
    lon: number
}

interface OverpassWay {
    type: "way"
    id: number
    nodes: number[]
}

type OverpassElement = OverpassNode | OverpassWay

interface OverpassResponse {
    elements: OverpassElement[]
}

interface Point {
    x: number
    y: number
}

interface BBox {
    south: number
    north: number
    west: number
    east: number
}

type Status = "idle" | "loading" | "error" | "done"
type InputMode = "search" | "coordinates"

// ─── User-Friendly Error Messages ───────────────────────────────────
function friendlyFetchError(source: string, status: number): string {
    switch (status) {
        case 429:
            return `${source} is rate-limiting requests. Please wait 30 seconds and try again.`
        case 504:
            return `${source} timed out. Try a smaller radius or wait a moment.`
        case 503:
            return `${source} is temporarily unavailable. Please try again in a minute.`
        case 400:
            return `${source} rejected the request. Check your input and try again.`
        default:
            return `${source} returned an error (HTTP ${status}). Please try again.`
    }
}

// ─── Nominatim Search ───────────────────────────────────────────────
async function searchNominatim(query: string): Promise<NominatimResult[]> {
    const url = `${NOMINATIM_BASE}?q=${encodeURIComponent(query)}&format=json&limit=5`

    let res: Response
    try {
        res = await fetch(url, {
            headers: { "User-Agent": "CartoFramerPlugin/1.0" },
        })
    } catch {
        throw new Error("Network error: could not reach the geocoding service. Check your internet connection.")
    }

    if (!res.ok) {
        throw new Error(friendlyFetchError("Geocoding service", res.status))
    }

    return res.json()
}

// ─── Radius-Based Bounding Box ──────────────────────────────────────
// Builds a bounding box centred on the geocoded point whose real-world
// extent matches the user's chosen radius (km). The box is adjusted so
// its geographic proportions match the requested pixel dimensions —
// guaranteeing the fetched road data fills the entire canvas.
//
// Math:
//   1 degree latitude  ≈ 111.32 km  (constant)
//   1 degree longitude ≈ 111.32 km × cos(latitude)
//
//   The larger pixel dimension keeps the full radius; the smaller
//   dimension is scaled down proportionally.
//
function calculateBBox(
    centerLat: number,
    centerLon: number,
    pxWidth: number,
    pxHeight: number,
    radiusKm: number
): BBox {
    const cosLat = Math.cos((centerLat * Math.PI) / 180)
    const maxDim = Math.max(pxWidth, pxHeight)

    const baseHalfLat = radiusKm / KM_PER_DEGREE
    const baseHalfLon = radiusKm / (KM_PER_DEGREE * cosLat)

    const halfLat = baseHalfLat * (pxHeight / maxDim)
    const halfLon = baseHalfLon * (pxWidth / maxDim)

    return {
        south: centerLat - halfLat,
        north: centerLat + halfLat,
        west: centerLon - halfLon,
        east: centerLon + halfLon,
    }
}

// ─── Overpass API ───────────────────────────────────────────────────
async function fetchRoads(bbox: BBox): Promise<{
    nodes: Map<number, { lat: number; lon: number }>
    ways: number[][]
}> {
    const query = `
        [out:json][timeout:90];
        way["highway"](${bbox.south},${bbox.west},${bbox.north},${bbox.east});
        (._;>;);
        out body;
    `

    let res: Response
    try {
        res = await fetch(OVERPASS_BASE, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: `data=${encodeURIComponent(query)}`,
        })
    } catch {
        throw new Error("Network error: could not reach the map data service. Check your internet connection.")
    }

    if (!res.ok) {
        throw new Error(friendlyFetchError("Map data service (Overpass)", res.status))
    }

    const json: OverpassResponse = await res.json()

    const nodeMap = new Map<number, { lat: number; lon: number }>()
    const ways: number[][] = []

    for (const el of json.elements) {
        if (el.type === "node") {
            nodeMap.set(el.id, { lat: el.lat, lon: el.lon })
        } else if (el.type === "way") {
            ways.push(el.nodes)
        }
    }

    return { nodes: nodeMap, ways }
}

// ─── Projection ─────────────────────────────────────────────────────
// Equirectangular projection with cos(centerLat) longitude correction.
// Scaled uniformly to fit inside the pixel dimensions; the limiting
// dimension is chosen so nothing overflows, and the other axis is centred.
function buildProjectedWays(
    nodes: Map<number, { lat: number; lon: number }>,
    ways: number[][],
    pxWidth: number,
    pxHeight: number
): Point[][] {
    let latSum = 0
    let count = 0
    for (const { lat } of nodes.values()) {
        latSum += lat
        count++
    }
    const centerLat = latSum / count
    const cosCenter = Math.cos((centerLat * Math.PI) / 180)

    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity

    const projectedNodes = new Map<number, Point>()

    for (const [id, { lat, lon }] of nodes) {
        const x = lon * cosCenter
        const y = -lat
        projectedNodes.set(id, { x, y })
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
    }

    const dataWidth = maxX - minX
    const dataHeight = maxY - minY
    if (dataWidth === 0 || dataHeight === 0) return []

    const padding = 20
    const usableW = pxWidth - padding * 2
    const usableH = pxHeight - padding * 2

    const scale = Math.min(usableW / dataWidth, usableH / dataHeight)
    const offsetX = padding + (usableW - dataWidth * scale) / 2
    const offsetY = padding + (usableH - dataHeight * scale) / 2

    const result: Point[][] = []
    for (const nodeIds of ways) {
        const pts: Point[] = []
        for (const id of nodeIds) {
            const p = projectedNodes.get(id)
            if (!p) continue
            const sx = (p.x - minX) * scale + offsetX
            const sy = (p.y - minY) * scale + offsetY
            pts.push({
                x: Math.round(sx * 100) / 100,
                y: Math.round(sy * 100) / 100,
            })
        }
        if (pts.length >= 2) result.push(pts)
    }

    return result
}

// ─── SVG String Assembly ────────────────────────────────────────────
function generateSVG(
    ways: Point[][],
    pxWidth: number,
    pxHeight: number,
    bgColor: string,
    roadColor: string,
    strokeWidth: number
): string {
    const paths: string[] = []

    for (const pts of ways) {
        let d = `M${pts[0].x} ${pts[0].y}`
        for (let i = 1; i < pts.length; i++) {
            d += ` L${pts[i].x} ${pts[i].y}`
        }
        paths.push(
            `  <path d="${d}" fill="none" stroke="${roadColor}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" vector-effect="non-scaling-stroke" />`
        )
    }

    return [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${pxWidth}" height="${pxHeight}" viewBox="0 0 ${pxWidth} ${pxHeight}">`,
        `  <rect width="100%" height="100%" fill="${bgColor}" />`,
        ...paths,
        `</svg>`,
    ].join("\n")
}

// ─── Canvas Insertion ───────────────────────────────────────────────
// Try SVG first; if Framer's internal size limit rejects it, fall back
// to a high-resolution PNG rasterisation.
async function insertOnCanvas(
    svgString: string,
    locationName: string,
    pxWidth: number,
    pxHeight: number
): Promise<void> {
    try {
        await framer.addSVG({
            svg: svgString,
            name: `Carto – ${locationName}`,
        })
    } catch {
        const pngBytes = await rasterizeSVG(svgString, pxWidth, pxHeight)
        await framer.addImage({
            image: { bytes: pngBytes as Uint8Array<ArrayBuffer>, mimeType: "image/png" },
            name: `Carto – ${locationName}`,
        })
    }
}

// Renders an SVG string onto a <canvas> and exports as PNG Uint8Array.
async function rasterizeSVG(
    svgString: string,
    pxWidth: number,
    pxHeight: number
): Promise<Uint8Array> {
    const svgBlob = new Blob([svgString], { type: "image/svg+xml;charset=utf-8" })
    const url = URL.createObjectURL(svgBlob)

    // 2× for retina-quality output
    const scale = 2
    const width = Math.round(pxWidth * scale)
    const height = Math.round(pxHeight * scale)

    return new Promise<Uint8Array>((resolve, reject) => {
        const img = new Image()
        img.onload = () => {
            const canvas = document.createElement("canvas")
            canvas.width = width
            canvas.height = height
            const ctx = canvas.getContext("2d")
            if (!ctx) {
                URL.revokeObjectURL(url)
                reject(new Error("Could not get canvas context"))
                return
            }
            ctx.drawImage(img, 0, 0, width, height)
            URL.revokeObjectURL(url)

            canvas.toBlob(
                (blob) => {
                    if (!blob) {
                        reject(new Error("PNG export failed"))
                        return
                    }
                    blob.arrayBuffer().then((buf) => {
                        resolve(new Uint8Array(buf as ArrayBuffer))
                    }).catch(reject)
                },
                "image/png"
            )
        }
        img.onerror = () => {
            URL.revokeObjectURL(url)
            reject(new Error("Failed to load SVG for rasterisation"))
        }
        img.src = url
    })
}

// ─── App Component ──────────────────────────────────────────────────
export function App() {
    // Location input
    const [inputMode, setInputMode] = useState<InputMode>("search")
    const [searchQuery, setSearchQuery] = useState("")
    const [searchResults, setSearchResults] = useState<NominatimResult[]>([])
    const [selectedResult, setSelectedResult] = useState<{ lat: number; lon: number; name: string } | null>(null)
    const [isSearching, setIsSearching] = useState(false)
    const [manualLat, setManualLat] = useState("")
    const [manualLon, setManualLon] = useState("")

    // Sizing
    const [sizePreset, setSizePreset] = useState("square-card")
    const [pxWidth, setPxWidth] = useState(800)
    const [pxHeight, setPxHeight] = useState(800)

    // Style
    const [bgColor, setBgColor] = useState("#f8f3eb")
    const [roadColor, setRoadColor] = useState("#1c1c1c")
    const [lineThickness, setLineThickness] = useState(1)
    const [mapRadius, setMapRadius] = useState(5)

    // Status
    const [status, setStatus] = useState<Status>("idle")
    const [statusMessage, setStatusMessage] = useState("")

    const isLoading = status === "loading"

    // ── Derived: is the "Generate" button enabled? ──────────────────
    const hasValidLocation =
        inputMode === "coordinates"
            ? manualLat !== "" && manualLon !== "" && !isNaN(Number(manualLat)) && !isNaN(Number(manualLon))
            : selectedResult !== null

    const canGenerate = hasValidLocation && !isLoading && pxWidth > 0 && pxHeight > 0

    // ── Handlers ────────────────────────────────────────────────────
    const handlePresetChange = useCallback((key: string) => {
        setSizePreset(key)
        const preset = SIZE_PRESETS[key]
        if (preset && key !== "custom") {
            setPxWidth(preset.w)
            setPxHeight(preset.h)
        }
    }, [])

    const handleWidthChange = useCallback((val: number) => {
        setPxWidth(val)
        setSizePreset("custom")
    }, [])

    const handleHeightChange = useCallback((val: number) => {
        setPxHeight(val)
        setSizePreset("custom")
    }, [])

    const handleSearch = useCallback(async () => {
        const q = searchQuery.trim()
        if (!q) return

        setIsSearching(true)
        setSelectedResult(null)
        setSearchResults([])
        try {
            const results = await searchNominatim(q)
            if (results.length === 0) {
                setStatus("error")
                setStatusMessage(`No results found for "${q}".`)
            } else {
                setSearchResults(results)
                setStatus("idle")
                setStatusMessage("")
            }
        } catch (err) {
            setStatus("error")
            setStatusMessage(err instanceof Error ? err.message : "Search failed. Please try again.")
        } finally {
            setIsSearching(false)
        }
    }, [searchQuery])

    const handleSelectResult = useCallback((index: number) => {
        const r = searchResults[index]
        if (!r) return
        setSelectedResult({ lat: Number(r.lat), lon: Number(r.lon), name: r.display_name })
        setStatus("idle")
        setStatusMessage("")
    }, [searchResults])

    const handleGenerate = useCallback(async () => {
        // Resolve centre coordinates
        let lat: number
        let lon: number
        let locationName: string

        if (inputMode === "coordinates") {
            lat = Number(manualLat)
            lon = Number(manualLon)
            if (isNaN(lat) || isNaN(lon)) {
                setStatus("error")
                setStatusMessage("Please enter valid latitude and longitude.")
                return
            }
            locationName = `${lat.toFixed(4)}, ${lon.toFixed(4)}`
        } else {
            if (!selectedResult) {
                setStatus("error")
                setStatusMessage("Please search and select a location first.")
                return
            }
            lat = selectedResult.lat
            lon = selectedResult.lon
            locationName = selectedResult.name.split(",")[0] || "Location"
        }

        if (pxWidth <= 0 || pxHeight <= 0) {
            setStatus("error")
            setStatusMessage("Width and Height must be greater than 0.")
            return
        }

        try {
            setStatus("loading")
            setStatusMessage("Calculating map area…")

            const bbox = calculateBBox(lat, lon, pxWidth, pxHeight, mapRadius)

            setStatusMessage("Fetching road data… this might take a moment.")
            const { nodes, ways } = await fetchRoads(bbox)

            if (ways.length === 0) {
                setStatus("error")
                setStatusMessage("No road data found for this area.")
                return
            }

            setStatusMessage(`Processing ${ways.length.toLocaleString()} roads…`)
            const projected = buildProjectedWays(nodes, ways, pxWidth, pxHeight)

            setStatusMessage("Generating map…")
            const svg = generateSVG(projected, pxWidth, pxHeight, bgColor, roadColor, lineThickness)

            setStatusMessage("Inserting onto canvas…")
            await insertOnCanvas(svg, locationName, pxWidth, pxHeight)

            setStatus("done")
            setStatusMessage(`Done! Inserted ${pxWidth}×${pxHeight} map of ${locationName}.`)
        } catch (err) {
            setStatus("error")
            setStatusMessage(err instanceof Error ? err.message : "An unknown error occurred.")
        }
    }, [inputMode, manualLat, manualLon, selectedResult, pxWidth, pxHeight, mapRadius, bgColor, roadColor, lineThickness])

    // ── Render ──────────────────────────────────────────────────────
    return (
        <main>
            {/* ── Scrollable Body ── */}
            <div className="app-body">
                {/* ── Input Mode Toggle ── */}
                <div className="segmented-control">
                    <button
                        className={inputMode === "search" ? "seg-btn active" : "seg-btn"}
                        onClick={() => setInputMode("search")}
                        disabled={isLoading}
                    >
                        Search by Name
                    </button>
                    <button
                        className={inputMode === "coordinates" ? "seg-btn active" : "seg-btn"}
                        onClick={() => setInputMode("coordinates")}
                        disabled={isLoading}
                    >
                        Enter Coordinates
                    </button>
                </div>

                {/* ── Search Mode ── */}
                {inputMode === "search" && (
                    <>
                        <div className="field-row">
                            <label>Location or Address</label>
                            <div className="search-row">
                                <input
                                    type="text"
                                    placeholder="e.g. Times Square, New York"
                                    value={searchQuery}
                                    onChange={(e) => {
                                        setSearchQuery(e.target.value)
                                        setSelectedResult(null)
                                    }}
                                    onKeyDown={(e) => {
                                        if (e.key === "Enter" && !isSearching) handleSearch()
                                    }}
                                    disabled={isLoading}
                                />
                                <button
                                    className="search-btn"
                                    onClick={handleSearch}
                                    disabled={isLoading || isSearching || !searchQuery.trim()}
                                >
                                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <circle cx="11" cy="11" r="8" />
                                        <line x1="21" y1="21" x2="16.65" y2="16.65" />
                                    </svg>
                                </button>
                            </div>
                        </div>

                        {searchResults.length > 0 && (
                            <div className="field-row">
                                <label>Select a Result</label>
                                <select
                                    value={selectedResult ? String(searchResults.findIndex(
                                        r => Number(r.lat) === selectedResult.lat && Number(r.lon) === selectedResult.lon
                                    )) : ""}
                                    onChange={(e) => handleSelectResult(Number(e.target.value))}
                                    disabled={isLoading}
                                >
                                    <option value="" disabled>
                                        — Pick a location —
                                    </option>
                                    {searchResults.map((r, i) => (
                                        <option key={i} value={i}>
                                            {r.display_name}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        )}

                        {selectedResult && (
                            <div className="selected-location">
                                ✓ {selectedResult.name.length > 60
                                    ? selectedResult.name.slice(0, 60) + "…"
                                    : selectedResult.name}
                            </div>
                        )}
                    </>
                )}

                {/* ── Coordinates Mode ── */}
                {inputMode === "coordinates" && (
                    <div className="field-row">
                        <label>Latitude & Longitude</label>
                        <div className="coord-row">
                            <input
                                type="number"
                                placeholder="Lat"
                                value={manualLat}
                                onChange={(e) => setManualLat(e.target.value)}
                                disabled={isLoading}
                                step="any"
                            />
                            <input
                                type="number"
                                placeholder="Lon"
                                value={manualLon}
                                onChange={(e) => setManualLon(e.target.value)}
                                disabled={isLoading}
                                step="any"
                            />
                        </div>
                    </div>
                )}

                {/* ── Size Preset ── */}
                <div className="field-row">
                    <label htmlFor="size-preset">Size Preset</label>
                    <select
                        id="size-preset"
                        value={sizePreset}
                        onChange={(e) => handlePresetChange(e.target.value)}
                        disabled={isLoading}
                    >
                        {Object.entries(SIZE_PRESETS).map(([key, { label }]) => (
                            <option key={key} value={key}>
                                {label}
                            </option>
                        ))}
                    </select>
                </div>

                {/* ── Width × Height ── */}
                <div className="field-row">
                    <label>Dimensions (px)</label>
                    <div className="coord-row">
                        <input
                            type="number"
                            placeholder="Width"
                            value={pxWidth}
                            onChange={(e) => handleWidthChange(Number(e.target.value))}
                            disabled={isLoading}
                            min={1}
                        />
                        <span className="dim-separator">×</span>
                        <input
                            type="number"
                            placeholder="Height"
                            value={pxHeight}
                            onChange={(e) => handleHeightChange(Number(e.target.value))}
                            disabled={isLoading}
                            min={1}
                        />
                    </div>
                </div>

                {/* ── Map Radius ── */}
                <div className="field-row">
                    <label htmlFor="map-radius">
                        Map Radius (km) <span className="slider-value">{mapRadius}</span>
                    </label>
                    <input
                        id="map-radius"
                        type="range"
                        min="0.5"
                        max="30"
                        step="0.5"
                        value={mapRadius}
                        onChange={(e) => setMapRadius(parseFloat(e.target.value))}
                        disabled={isLoading}
                    />
                </div>

                {/* ── Background Color ── */}
                <div className="color-row">
                    <label>Background</label>
                    <div className="color-picker-wrapper">
                        <span className="color-hex">{bgColor}</span>
                        <input
                            type="color"
                            value={bgColor}
                            onChange={(e) => setBgColor(e.target.value)}
                            disabled={isLoading}
                        />
                    </div>
                </div>

                {/* ── Road Color ── */}
                <div className="color-row">
                    <label>Road Color</label>
                    <div className="color-picker-wrapper">
                        <span className="color-hex">{roadColor}</span>
                        <input
                            type="color"
                            value={roadColor}
                            onChange={(e) => setRoadColor(e.target.value)}
                            disabled={isLoading}
                        />
                    </div>
                </div>

                {/* ── Line Thickness ── */}
                <div className="field-row">
                    <label htmlFor="line-thickness">
                        Line Thickness <span className="slider-value">{lineThickness}</span>
                    </label>
                    <input
                        id="line-thickness"
                        type="range"
                        min="0.1"
                        max="5"
                        step="0.1"
                        value={lineThickness}
                        onChange={(e) => setLineThickness(parseFloat(e.target.value))}
                        disabled={isLoading}
                    />
                </div>
            </div>

            {/* ── Sticky Footer ── */}
            <div className="app-footer">
                {statusMessage && (
                    <div
                        className={`status ${status === "error" ? "error" : ""} ${status === "done" ? "success" : ""}`}
                    >
                        {isLoading && "⏳ "}
                        {status === "error" && "⚠ "}
                        {status === "done" && "✓ "}
                        {statusMessage}
                    </div>
                )}
                <button
                    className="framer-button-primary"
                    onClick={handleGenerate}
                    disabled={!canGenerate}
                >
                    {isLoading ? "Generating…" : "Generate Map"}
                </button>
            </div>
        </main>
    )
}
