"use client"

import React, { useEffect, useState, useCallback, useRef, useMemo } from "react"
import type { PolygonEdit } from "@/lib/side-remap"
import { haversineM } from "@/lib/mission-geo"
import type { Zone, DetectionEvent, LiveDetection, MapOverlay } from "@/lib/types"
import { cn } from "@/lib/utils"
import { ChevronDown, Flame, Grid3X3 } from "lucide-react"
import type { VisualConfig } from "@/hooks/use-visual-config"
import { VISUAL_DEFAULTS } from "@/hooks/use-visual-config"
import HeatmapCanvas from "./heatmap-canvas"
import OccupancyCanvas from "./occupancy-canvas"
import ImageOverlayLayer from "./image-overlay-layer"
import { extendGrid, type IncrementalGrid, type SensorReading } from "@/lib/occupancy-grid"
import { groupSidesByBearing } from "@/lib/facade-utils"
import { updateTracks, visibleTracks, trackSpeed, trackHeading, type Track, type Observation } from "@/lib/tracking"
import { fuseGroup, gateForExtent, circleIntersections, type RawDetection, type Prior } from "@/lib/detection-fusion"

/** Build an arc polygon for FOV visualization (pure function, no hooks) */
function buildFovArc(
  sensorPos: [number, number],
  normalBearingDeg: number,
  fovDeg: number,
  maxRangeM: number
): [number, number][] {
  const halfFov = fovDeg / 2
  const arcPoints: [number, number][] = [sensorPos]
  const STEPS = 24
  for (let s = 0; s <= STEPS; s++) {
    const angleDeg = normalBearingDeg - halfFov + (fovDeg * s / STEPS)
    const angleRad = angleDeg * Math.PI / 180
    const dEast = Math.sin(angleRad) * maxRangeM
    const dNorth = Math.cos(angleRad) * maxRangeM
    const dLat = dNorth / 111320
    const dLon = dEast / (111320 * Math.cos(sensorPos[0] * Math.PI / 180))
    arcPoints.push([sensorPos[0] + dLat, sensorPos[1] + dLon])
  }
  arcPoints.push(sensorPos)
  return arcPoints
}

// LiveDetection is imported from @/lib/types

interface SensorPlacement {
  device_id: string
  device_name: string
  zone_id: string
  side: string
  sensor_position: number // 0..1 along the side
  device_type?: string // e.g. "microwave_tx", "c4001", "gravity_mw"
  orientation?: "inward" | "outward" // detection direction; default "inward"
}

/** Sensor hardware specs for FOV cone visualization */
const SENSOR_SPECS: Record<string, { fovDeg: number; maxRangeM: number; label: string; presenceOnly?: boolean }> = {
  microwave_tx:  { fovDeg: 120, maxRangeM: 6,  label: "LD2450" },
  tx_microwave:  { fovDeg: 120, maxRangeM: 6,  label: "LD2450" },
  ld2450:        { fovDeg: 120, maxRangeM: 6,  label: "LD2450" },
  c4001:         { fovDeg: 100, maxRangeM: 8,  label: "C4001" },
  gravity_mw:    { fovDeg: 72,  maxRangeM: 12, label: "Gravity MW V2", presenceOnly: true },  // 72deg H, 2-16m adjustable
  xaver:         { fovDeg: 120, maxRangeM: 8,  label: "XAVER 400" },  // Through-wall radar, 120deg FOV, 8m range
  }
const DEFAULT_SENSOR_SPECS = { fovDeg: 90, maxRangeM: 6, label: "Unknown", presenceOnly: false }

/** Two readings this far apart still describe the same instant, for fusion purposes. */
const SIMULTANEOUS_WINDOW_MS = 3000

interface SensorPlaceMode {
  zoneId: string
  side: string
  deviceId: string
  deviceName: string
}

interface MapInnerProps {
  centerLat: number
  centerLon: number
  zoom: number
  zones?: Zone[]
  events?: DetectionEvent[]
  liveDetections?: Record<string, LiveDetection>
  liveByDevice?: Record<string, LiveDetection>
  sensorPlacements?: SensorPlacement[]
  heatmapMode?: boolean
  overlays?: MapOverlay[]
  overlayImageUrl?: (overlay: MapOverlay) => string
  editingOverlayId?: string | null
  onOverlayCornersChange?: (id: string, corners: [number, number][]) => void
  estimatePosition?: boolean  // Triangulate position from multiple simultaneous detections
  className?: string
  drawingMode?: boolean
  onPolygonDrawn?: (polygon: [number, number][]) => void
  onZoneClick?: (zoneId: string) => void
  sensorPlaceMode?: SensorPlaceMode | null
  onSensorPlace?: (zoneId: string, side: string, position: number) => void
  onMapMove?: (lat: number, lon: number, zoom: number) => void
  editingZoneId?: string | null
  editingPolygon?: [number, number][] | null
  onZonePolygonUpdate?: (zoneId: string, polygon: [number, number][], edit?: PolygonEdit) => void
  onStopEditing?: () => void
  showFov?: boolean
  showGrid?: boolean  // Show alphanumeric grid overlay on zones (A-Q horizontal, 1-12 vertical)
  replayMode?: boolean
  /** Visual configuration (colors, opacities) from per-mission settings */
  visualConfig?: VisualConfig | null
}

// ── Geodesic measurement helpers ──────────────────────────────

/** Format distance: < 1m show cm, else show m with 1 decimal */
function fmtDist(meters: number): string {
  if (meters < 1) return `${Math.round(meters * 100)}cm`
  if (meters < 10) return `${meters.toFixed(2)}m`
  return `${meters.toFixed(1)}m`
}

/** Polygon area using Shoelace formula on projected coords (approximate m2) */
function polygonAreaM2(polygon: [number, number][]): number {
  if (polygon.length < 3) return 0
  // Project to meters relative to centroid
  const cLat = polygon.reduce((s, p) => s + p[0], 0) / polygon.length
  const cosLat = Math.cos(cLat * Math.PI / 180)
  const pts = polygon.map(([lat, lon]) => [
    (lat - cLat) * 111320,          // meters north
    (lon - polygon[0][1]) * 111320 * cosLat, // meters east
  ])
  let area = 0
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length
    area += pts[i][0] * pts[j][1]
    area -= pts[j][0] * pts[i][1]
  }
  return Math.abs(area) / 2
}

/** Perimeter of polygon in meters */
function polygonPerimeterM(polygon: [number, number][]): number {
  let total = 0
  for (let i = 0; i < polygon.length; i++) {
    const j = (i + 1) % polygon.length
    total += haversineM(polygon[i][0], polygon[i][1], polygon[j][0], polygon[j][1])
  }
  return total
}

/** Grid columns (A-C) and rows (1-3) for zone overlay - follows polygon orientation */
const GRID_COLS = "ABC".split("")
const GRID_ROWS = [1, 2, 3]

/** Interpolate between two points */
function lerp2D(p1: [number, number], p2: [number, number], t: number): [number, number] {
  return [p1[0] + (p2[0] - p1[0]) * t, p1[1] + (p2[1] - p1[1]) * t]
}

/** Generate grid that follows polygon shape (assumes quadrilateral polygon drawn in order) */
function generateZoneGrid(polygon: [number, number][]): {
  gridLines: [number, number][][]
  cellLabels: { label: string; lat: number; lon: number }[]
} {
  if (polygon.length < 4) return { gridLines: [], cellLabels: [] }
  
  // Use the 4 corners directly from the polygon points
  // Polygon is typically drawn as: p0 -> p1 -> p2 -> p3 (forming a quadrilateral)
  // We need to identify which edge is "bottom" and which is "left"
  const p0 = polygon[0]
  const p1 = polygon[1]
  const p2 = polygon[2]
  const p3 = polygon[3]
  
  // Find the centroid
  const centroidLat = (p0[0] + p1[0] + p2[0] + p3[0]) / 4
  const centroidLon = (p0[1] + p1[1] + p2[1] + p3[1]) / 4
  
  // Calculate angle from centroid for each point to sort them in clockwise order
  const withAngles = [p0, p1, p2, p3].map(p => ({
    point: p,
    angle: Math.atan2(p[1] - centroidLon, p[0] - centroidLat)
  }))
  withAngles.sort((a, b) => a.angle - b.angle)
  
  // Points are now sorted by angle (starting from most negative angle)
  // Identify corners: we want bottom-left, bottom-right, top-right, top-left
  // The "bottom" points have lower latitude, "left" points have lower longitude
  const sorted = withAngles.map(w => w.point)
  
  // Find the point with minimum latitude (most south) - this is one of the bottom corners
  let minLatIdx = 0
  for (let i = 1; i < 4; i++) {
    if (sorted[i][0] < sorted[minLatIdx][0]) minLatIdx = i
  }
  
  // Reorder so bottom-left is first (going counterclockwise: BL, TL, TR, BR)
  // or clockwise: BL, BR, TR, TL depending on drawing order
  const reordered = []
  for (let i = 0; i < 4; i++) {
    reordered.push(sorted[(minLatIdx + i) % 4])
  }
  
  // Determine if it's clockwise or counterclockwise by checking the next point
  const nextPoint = reordered[1]
  const prevPoint = reordered[3]
  
  let bl: [number, number], br: [number, number], tr: [number, number], tl: [number, number]
  
  // If next point has higher longitude, we're going clockwise (BL -> BR -> TR -> TL)
  if (nextPoint[1] > reordered[0][1]) {
    bl = reordered[0]
    br = reordered[1]
    tr = reordered[2]
    tl = reordered[3]
  } else {
    // Counterclockwise (BL -> TL -> TR -> BR)
    bl = reordered[0]
    tl = reordered[1]
    tr = reordered[2]
    br = reordered[3]
  }
  
  const numRows = GRID_ROWS.length
  const numCols = GRID_COLS.length
  
  const gridLines: [number, number][][] = []
  const cellLabels: { label: string; lat: number; lon: number }[] = []
  
  // Generate horizontal lines (from left edge to right edge)
  for (let i = 0; i <= numRows; i++) {
    const t = i / numRows
    const leftPt = lerp2D(bl, tl, t)
    const rightPt = lerp2D(br, tr, t)
    gridLines.push([leftPt, rightPt])
  }
  
  // Generate vertical lines (from bottom edge to top edge)
  for (let i = 0; i <= numCols; i++) {
    const t = i / numCols
    const bottomPt = lerp2D(bl, br, t)
    const topPt = lerp2D(tl, tr, t)
    gridLines.push([bottomPt, topPt])
  }
  
  // Generate cell labels at center of each cell
  for (let row = 0; row < numRows; row++) {
    for (let col = 0; col < numCols; col++) {
      const rowT1 = row / numRows
      const rowT2 = (row + 1) / numRows
      const colT1 = col / numCols
      const colT2 = (col + 1) / numCols
      
      // Cell corners using bilinear interpolation
      const cellBL = lerp2D(lerp2D(bl, tl, rowT1), lerp2D(br, tr, rowT1), colT1)
      const cellBR = lerp2D(lerp2D(bl, tl, rowT1), lerp2D(br, tr, rowT1), colT2)
      const cellTL = lerp2D(lerp2D(bl, tl, rowT2), lerp2D(br, tr, rowT2), colT1)
      const cellTR = lerp2D(lerp2D(bl, tl, rowT2), lerp2D(br, tr, rowT2), colT2)
      
      // Center of cell
      const centerLat = (cellBL[0] + cellBR[0] + cellTL[0] + cellTR[0]) / 4
      const centerLon = (cellBL[1] + cellBR[1] + cellTL[1] + cellTR[1]) / 4
      
      cellLabels.push({
        label: `${GRID_COLS[col]}${GRID_ROWS[row]}`,
        lat: centerLat,
        lon: centerLon,
      })
    }
  }
  
  return { gridLines, cellLabels }
}

// ── Base layers ──────────────────────────────────────────────
//
// Names double as localStorage values, so renaming one silently resets that preference.
const BASEMAP_OSM = "Plan (OSM)"
const BASEMAP_ESRI = "Satellite (Esri)"
const BASEMAP_IGN = "Satellite (IGN)"
// The cadastre and the IGN photo share one georeferencing; Esri imagery and OSM buildings are
// offset from both by a few metres (checked on the Forcene area 2026-09-28: cadastre outlines
// sit on the roofs of the IGN photo, beside them on Esri). The label says which to read it on.
const OVERLAY_CADASTRE = "Cadastre (IGN) · à lire sur Satellite IGN"
const BASEMAPS = [BASEMAP_OSM, BASEMAP_ESRI, BASEMAP_IGN]
const BASEMAP_PREF = "theia.map.basemap"
const CADASTRE_PREF = "theia.map.cadastre"

/**
 * IGN Geoplateforme WMTS, free and keyless under the Etalab open licence. Checked 2026-09-28
 * on the Forcene mission (Haute-Corse): both layers answer up to zoom 19 and 404 beyond, so
 * they get the same maxNativeZoom as OSM and Esri and Leaflet upscales past it.
 */
const IGN_WMTS =
  "https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&STYLE=normal" +
  "&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}"
const IGN_ORTHO_URL = `${IGN_WMTS}&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&FORMAT=image/jpeg`
const IGN_CADASTRE_URL = `${IGN_WMTS}&LAYER=CADASTRALPARCELS.PARCELLAIRE_EXPRESS&FORMAT=image/png`
const IGN_ATTRIBUTION = '&copy; <a href="https://geoservices.ign.fr/">IGN</a> - Geoplateforme'

/** localStorage can be absent or throw (private mode, blocked site data): never let it break the map. */
function readPref(key: string): string | null {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}
function writePref(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    /* preference is a convenience; losing it is fine */
  }
}

export default function MapInner({
  centerLat: rawLat,
  centerLon: rawLon,
  zoom: rawZoom,
  zones = [],
  events = [],
  liveDetections = {},
  liveByDevice = {},
  sensorPlacements = [],
  heatmapMode = false,
  overlays = [],
  overlayImageUrl,
  editingOverlayId = null,
  onOverlayCornersChange,
  estimatePosition = false,
  className,
  drawingMode = false,
  onPolygonDrawn,
  onZoneClick,
  sensorPlaceMode = null,
  onSensorPlace,
  onMapMove,
  editingZoneId = null,
  editingPolygon = null,
  onZonePolygonUpdate,
  onStopEditing,
  showFov = false,
  showGrid = false,
  replayMode = false,
  visualConfig,
}: MapInnerProps) {
  const centerLat = Number.isFinite(rawLat) ? rawLat : 48.8566
  const centerLon = Number.isFinite(rawLon) ? rawLon : 2.3522
  const zoom = Number.isFinite(rawZoom) ? rawZoom : 19

  // Use provided visual config or fall back to defaults
  const vc: VisualConfig = visualConfig ?? {
    zone_fill_color: VISUAL_DEFAULTS.zone_fill_color,
    zone_fill_opacity: parseFloat(VISUAL_DEFAULTS.zone_fill_opacity),
    zone_stroke_opacity: parseFloat(VISUAL_DEFAULTS.zone_stroke_opacity),
    detection_dot_live: VISUAL_DEFAULTS.detection_dot_live,
    detection_dot_hold: VISUAL_DEFAULTS.detection_dot_hold,
    detection_line_color: VISUAL_DEFAULTS.detection_line_color,
    fov_overlay_color: VISUAL_DEFAULTS.fov_overlay_color,
    fov_fill_opacity: parseFloat(VISUAL_DEFAULTS.fov_fill_opacity),
    fov_default_visible: VISUAL_DEFAULTS.fov_default_visible === "true",
    sensor_dot_idle: VISUAL_DEFAULTS.sensor_dot_idle,
    estimated_pos_color: VISUAL_DEFAULTS.estimated_pos_color,
  }

  const [mounted, setMounted] = useState(false)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [RL, setRL] = useState<Record<string, any> | null>(null)
  const [leafletL, setLeafletL] = useState<any>(null)
  const [drawPoints, setDrawPoints] = useState<[number, number][]>([])
  const mapRef = useRef<unknown>(null)
  const dragSuppressRef = useRef(false)
  // Edit polygon mode: "move" = drag vertices, "add" = tap edge midpoints, "delete" = tap vertex to remove
  const [editTool, setEditTool] = useState<"move" | "add" | "delete">("move")
  // LOCAL polygon copy for editing -- only this state changes during edit, not the parent's
  const [localPoly, setLocalPoly] = useState<[number, number][] | null>(null)
  const localPolyRef = useRef<[number, number][] | null>(null)
  // Heatmap radius control (1.0 to 5.0 meters)
  const [heatmapRadius, setHeatmapRadius] = useState(2.0)
  // Heatmap time filter: "all" | "1h" | "10m"
  const [heatmapTimeFilter, setHeatmapTimeFilter] = useState<"all" | "1h" | "10m">("all")
  // Which overlay the heatmap button shows: the historical density map, or the Bayesian
  // occupancy grid (which also renders what sensors have actively cleared).
  const [overlayMode, setOverlayMode] = useState<"heatmap" | "occupancy">("heatmap")
  /*
   * The overlay panel used to sit open at 384px wide, which on a phone covers most of the map
   * it is describing. It starts collapsed below sm and open above -- declared here, with the
   * other hooks, so it stays ahead of the early return further down.
   */
  /*
   * The occupancy grid, kept between renders rather than rebuilt from the whole history each
   * time. A ref and not state on purpose: extendGrid mutates the grid in place and returns
   * it, so storing it in state would either need a copy on every tick -- the cost this
   * removes -- or lie to React about having changed.
   */
  const occupancyRef = useRef<IncrementalGrid | null>(null)
  const [legendOpen, setLegendOpen] = useState(true)
  useEffect(() => {
    if (typeof window !== "undefined") setLegendOpen(window.innerWidth >= 640)
  }, [])
  // Keep ref in sync for use in native Leaflet callbacks
  useEffect(() => { localPolyRef.current = localPoly }, [localPoly])

  // Reset tool and sync local polygon when entering/exiting edit mode
  useEffect(() => {
    setEditTool("move")
    if (editingZoneId) {
      const zone = (zones ?? []).find(z => z.id === editingZoneId)
      if (zone) {
        setLocalPoly([...zone.polygon])
      }
    } else {
      setLocalPoly(null)
    }
  }, [editingZoneId]) // eslint-disable-line react-hooks/exhaustive-deps
  // Also sync if editingPolygon changes from parent (initial load)
  useEffect(() => {
    if (editingPolygon && editingZoneId) {
      setLocalPoly([...editingPolygon])
    }
  }, [editingPolygon, editingZoneId])

  // Refs for edit tool (to use in native Leaflet callbacks without stale closures)
  const editToolRef = useRef<"move" | "add" | "delete">("move")
  useEffect(() => { editToolRef.current = editTool }, [editTool])

  // ── Native Leaflet markers for polygon editing ──
  // This bypasses react-leaflet completely for reliable drag/click handling
  const editMarkersRef = useRef<unknown[]>([])
  const editOutlineRef = useRef<unknown>(null)
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const map = mapRef.current as any
    const L = leafletL
    if (!map || !L) return

    // Cleanup previous markers
    const cleanup = () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      editMarkersRef.current.forEach((m: any) => { try { map.removeLayer(m) } catch {} })
      editMarkersRef.current = []
      if (editOutlineRef.current) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        try { map.removeLayer(editOutlineRef.current as any) } catch {}
        editOutlineRef.current = null
      }
    }

    cleanup()

    if (!editingZoneId || !localPoly || localPoly.length < 3) return

    const zone = (zones ?? []).find(z => z.id === editingZoneId)
    if (!zone) return

    // Draw dashed outline
    const outline = L.polyline([...localPoly, localPoly[0]], {
      color: "#f59e0b", weight: 2, dashArray: "6 4", interactive: false,
    }).addTo(map)
    editOutlineRef.current = outline

    // Create vertex markers
    localPoly.forEach((pt, i) => {
      const isDelete = editToolRef.current === "delete"
      const isMove = editToolRef.current === "move"
      const bg = isDelete ? "#ef4444" : "#f59e0b"
      const cursor = isMove ? "grab" : "pointer"

      // The grab target is the 44px box; the dot stays small so the shape stays readable.
      // Before, the target WAS the 24px dot -- about 12px of aim, with a gloved finger.
      const icon = L.divIcon({
        className: "theia-vertex",
        html: `<div class="theia-vertex-hit" style="cursor:${cursor}"><span class="theia-vertex-dot" style="background:${bg}">${i + 1}</span></div>`,
        iconSize: [44, 44],
        iconAnchor: [22, 22],
      })

      const marker = L.marker(pt, {
        icon,
        draggable: isMove,
        zIndexOffset: 1000,
      }).addTo(map)

      marker.on("dragend", () => {
        const pos = marker.getLatLng()
        setLocalPoly(prev => {
          if (!prev) return prev
          const np = [...prev] as [number, number][]
          np[i] = [pos.lat, pos.lng]
          onZonePolygonUpdate?.(zone.id, np)
          return np
        })
      })

      marker.on("click", () => {
        if (editToolRef.current === "delete") {
          setLocalPoly(prev => {
            if (!prev || prev.length <= 3) return prev
            const np = prev.filter((_, idx) => idx !== i)
            // Tell the parent WHICH vertex went, so sensors can follow their wall.
            onZonePolygonUpdate?.(zone.id, np, { type: "delete", vertexIndex: i })
            return np
          })
        }
      })

      editMarkersRef.current.push(marker)
    })

    // Create midpoint "add" markers (only in add mode)
    if (editToolRef.current === "add") {
      localPoly.forEach((pt, i) => {
        const next = localPoly[(i + 1) % localPoly.length]
        const midLat = (pt[0] + next[0]) / 2
        const midLon = (pt[1] + next[1]) / 2

        const addIcon = L.divIcon({
          className: "theia-vertex",
          html: `<div class="theia-vertex-hit" style="cursor:pointer"><span class="theia-vertex-dot" style="background:#22c55e">+</span></div>`,
          iconSize: [44, 44],
          iconAnchor: [22, 22],
        })

        const midMarker = L.marker([midLat, midLon], {
          icon: addIcon,
          zIndexOffset: 900,
        }).addTo(map)

        midMarker.on("click", () => {
          setLocalPoly(prev => {
            if (!prev) return prev
            const np: [number, number][] = [...prev]
            np.splice(i + 1, 0, [midLat, midLon])
            onZonePolygonUpdate?.(zone.id, np, { type: "insert", edgeIndex: i, point: [midLat, midLon] })
            return np
          })
        })

        editMarkersRef.current.push(midMarker)
      })
    }

    // Side distance labels with grouped facade letter
    const { segmentToGroup: editSeg2group } = groupSidesByBearing(localPoly)
    localPoly.forEach((pt, i) => {
      const next = localPoly[(i + 1) % localPoly.length]
      // Side label at the START vertex of this edge (corner), not midpoint
      const startLat = pt[0]
      const startLon = pt[1]
      const dist = haversineM(pt[0], pt[1], next[0], next[1])
      const facadeLetter = editSeg2group[i] ?? String.fromCharCode(65 + i)
      const labelIcon = L.divIcon({
        className: "",
        html: `<div style="font-size:18px;font-weight:700;color:#ef4444;text-shadow:1px 1px 2px rgba(0,0,0,0.3);transform:translate(-50%,-50%);pointer-events:none">${facadeLetter}</div>`,
        iconSize: [0, 0],
        iconAnchor: [0, 0],
      })
      const labelMarker = L.marker([startLat, startLon], {
        icon: labelIcon,
        interactive: false,
        zIndexOffset: 800,
      }).addTo(map)
      editMarkersRef.current.push(labelMarker)
      
      // Also add side distance label at midpoint
      const mLat = (pt[0] + next[0]) / 2
      const mLon = (pt[1] + next[1]) / 2
      const distLabelIcon = L.divIcon({
        className: "",
        html: `<div style="font-size:9px;font-weight:700;background:rgba(0,0,0,0.7);padding:1px 5px;border-radius:3px;color:#fbbf24;white-space:nowrap;transform:translate(-50%,-50%);pointer-events:none">${facadeLetter} (${fmtDist(dist)})</div>`,
        iconSize: [0, 0],
        iconAnchor: [0, 0],
      })
      const distMarker = L.marker([mLat, mLon], {
        icon: distLabelIcon,
        interactive: false,
        zIndexOffset: 800,
      }).addTo(map)
      editMarkersRef.current.push(distMarker)
    })

    return cleanup
  // Re-run when polygon, tool, or editing zone changes
  }, [localPoly, editTool, editingZoneId, leafletL]) // eslint-disable-line react-hooks/exhaustive-deps

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [mapInstance, setMapInstance] = useState<any>(null)
  // Read once: LayersControl only honours `checked` on mount, the control owns it afterwards.
  const [initialBasemap] = useState(() => {
    const saved = readPref(BASEMAP_PREF)
    return saved && BASEMAPS.includes(saved) ? saved : BASEMAP_OSM
  })
  const [initialCadastre] = useState(() => readPref(CADASTRE_PREF) === "1")
  useEffect(() => {
    if (!mapInstance) return
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const onBase = (e: any) => { if (BASEMAPS.includes(e.name)) writePref(BASEMAP_PREF, e.name) }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const onAdd = (e: any) => { if (e.name === OVERLAY_CADASTRE) writePref(CADASTRE_PREF, "1") }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const onRemove = (e: any) => { if (e.name === OVERLAY_CADASTRE) writePref(CADASTRE_PREF, "0") }
    mapInstance.on("baselayerchange", onBase)
    mapInstance.on("overlayadd", onAdd)
    mapInstance.on("overlayremove", onRemove)
    return () => {
      mapInstance.off("baselayerchange", onBase)
      mapInstance.off("overlayadd", onAdd)
      mapInstance.off("overlayremove", onRemove)
    }
  }, [mapInstance])
  const mapInstanceSet = useRef(false)
  const containerDivRef = useRef<HTMLDivElement>(null)
  const [mapKey, setMapKey] = useState(0)

  // ── Detection state management with fade-out ──
  // green = actively receiving presence events
  // yellow "hold" = no new presence event for STALE_MS, show last known position
  // yellow "fading" = fading out before disappearing
  // gone = fully expired
  const STALE_MS = 5000  // 5s without a new presence event = stale
  const HOLD_MS = 4000   // hold stale position for 4s
  const FADE_MS = 3000   // then fade for 3s

  // Store the last GOOD detection per zone (with distance > 0, presence true)
  const lastGoodRef = useRef<Record<string, LiveDetection>>({})
  // Timestamp of the last RECEIVED event (any event, even presence:false) per zone
  const lastEventTsRef = useRef<Record<string, number>>({})
  // Timestamp of the last GOOD event per zone (presence true + distance > 0)
  const lastPresenceTsRef = useRef<Record<string, number>>({})

  // Same refs but keyed by device_id (for multi-TX per zone)
  const lastGoodByDevRef = useRef<Record<string, LiveDetection>>({})
  const lastEventTsByDevRef = useRef<Record<string, number>>({})
  const lastPresenceTsByDevRef = useRef<Record<string, number>>({})

  // Serialized version counter to force re-render from the interval timer
  const [tick, setTick] = useState(0)

  // Track incoming events -- update refs SYNCHRONOUSLY during render
  // (not in useEffect which runs AFTER render, causing race conditions)
  const prevLiveRef = useRef<Record<string, LiveDetection>>({})
  if (liveDetections !== prevLiveRef.current) {
    const now = Date.now()
    for (const [zoneId, det] of Object.entries(liveDetections)) {
      lastEventTsRef.current[zoneId] = now
      // For presence-only sensors, distance=0 is valid when presence=true
      if (det.presence) {
        lastGoodRef.current[zoneId] = det
        lastPresenceTsRef.current[zoneId] = now
      }
    }
    prevLiveRef.current = liveDetections
  }

  // Track per-device detections
  const prevLiveByDevRef = useRef<Record<string, LiveDetection>>({})
  if (liveByDevice !== prevLiveByDevRef.current) {
    const now = Date.now()
    for (const [devId, det] of Object.entries(liveByDevice)) {
      lastEventTsByDevRef.current[devId] = now
      // For presence-only sensors, distance=0 is valid when presence=true
      if (det.presence) {
        lastGoodByDevRef.current[devId] = det
        lastPresenceTsByDevRef.current[devId] = now
      }
    }
    prevLiveByDevRef.current = liveByDevice
  }

  // Re-render every 500ms while a detection is live / holding / fading (stale -> hold -> fade
  // transitions are time based). With nothing to animate the whole map used to re-render 2x per
  // second for nothing: idle, tick every 30s (enough to slide the heatmap time-filter window).
  useEffect(() => {
    const ACTIVE_HORIZON_MS = STALE_MS + HOLD_MS + FADE_MS + 1000
    const hasActive = (tsByKey: Record<string, number>, nowTs: number) =>
      Object.values(tsByKey).some(ts => ts > 0 && nowTs - ts < ACTIVE_HORIZON_MS)
    let idleTicks = 0
    const interval = setInterval(() => {
      const nowTs = Date.now()
      const busy = hasActive(lastPresenceTsRef.current, nowTs) || hasActive(lastPresenceTsByDevRef.current, nowTs)
      if (busy || ++idleTicks >= 60) {
        idleTicks = 0
        setTick(t => t + 1)
      }
    }, 500)
    return () => clearInterval(interval)
  }, [])

  // Build effective detections
  type DetState = "live" | "hold" | "fading"
  const now = Date.now()
  const effectiveDetections: Record<string, LiveDetection & { _state: DetState }> = {}

  if (replayMode) {
    // In replay mode, keys are "zoneId::deviceId" composites
    // Extract zone_id and trust the data directly (no stale/hold/fade)
    for (const [compositeKey, det] of Object.entries(liveDetections)) {
      // Accept presence-only sensors (distance=0) as well as distance-based
      if (det.presence || det.distance > 0) {
        // Extract zone_id from composite key or from det.zone_id
        const zoneId = compositeKey.includes("::") ? compositeKey.split("::")[0] : (det.zone_id || compositeKey)
        // Use zone_id as key (last device per zone wins for zone highlighting)
        effectiveDetections[zoneId] = { ...det, _state: "live" }
      }
    }
  } else {
    // 1) Current live detections from SSE -- if SSE says presence:true, it's live NOW
    // For presence-only sensors (gravity_mw), distance=0 but presence=true is valid
    for (const [zoneId, det] of Object.entries(liveDetections)) {
      if (det.presence && (det.distance > 0 || det.distance === 0)) {
        effectiveDetections[zoneId] = { ...det, _state: "live" }
      }
    }

    // 2) Stale / hold / fade for zones that WERE live but no longer
    for (const [zoneId, lastPresenceTs] of Object.entries(lastPresenceTsRef.current)) {
      if (effectiveDetections[zoneId]) continue // already live from step 1
      if (lastPresenceTs <= 0) continue
      const lastGood = lastGoodRef.current[zoneId]
      if (!lastGood) continue

      const sinceLast = now - lastPresenceTs

      // If SSE is still active but says presence:false, skip "live" fallback
      const currentDet = liveDetections[zoneId]
      const sseStillActive = currentDet && (now - (lastEventTsRef.current[zoneId] ?? 0)) < 3000
      const explicitlyGone = sseStillActive && !currentDet.presence

      if (sinceLast < STALE_MS && !explicitlyGone) {
        // Brief gap in SSE -- keep showing as live
        effectiveDetections[zoneId] = { ...lastGood, _state: "live" }
      } else if (sinceLast < STALE_MS + HOLD_MS) {
        // Hold at last known position (yellow)
        effectiveDetections[zoneId] = { ...lastGood, _state: "hold" }
      } else if (sinceLast < STALE_MS + HOLD_MS + FADE_MS) {
        // Fading out
        effectiveDetections[zoneId] = { ...lastGood, _state: "fading" }
      }
      // else: fully expired, remove
    }
  }

  // Clean up stale refs for devices no longer in sensorPlacements
  // This ensures muted/removed devices don't linger as hold/fading markers
  const placedDeviceIds = new Set(sensorPlacements.map(sp => sp.device_id))
  for (const devId of Object.keys(lastGoodByDevRef.current)) {
    if (!placedDeviceIds.has(devId) && !(devId in liveByDevice)) {
      delete lastGoodByDevRef.current[devId]
      delete lastPresenceTsByDevRef.current[devId]
      delete lastEventTsByDevRef.current[devId]
    }
  }

  // Build effective detections by device_id (same hold/fade logic)
  const effectiveByDevice: Record<string, LiveDetection & { _state: DetState }> = {}

  if (replayMode) {
    // In replay mode, keys are "zoneId::deviceId" composites
    // Extract device_id from each detection
    for (const [, det] of Object.entries(liveDetections)) {
      const devId = det.device_id || det.device_name
      // Accept presence-only sensors (distance=0)
      if (devId && (det.presence || det.distance > 0)) {
        effectiveByDevice[devId] = { ...det, _state: "live" }
      }
    }
  } else {
    for (const [devId, det] of Object.entries(liveByDevice)) {
      // Accept presence-only sensors (distance=0)
      if (det.presence) {
        effectiveByDevice[devId] = { ...det, _state: "live" }
      }
    }
    for (const [devId, lastPresenceTs] of Object.entries(lastPresenceTsByDevRef.current)) {
      if (effectiveByDevice[devId]) continue
      if (lastPresenceTs <= 0) continue
      const lastGood = lastGoodByDevRef.current[devId]
      if (!lastGood) continue
      const sinceLast = now - lastPresenceTs
      const currentDet = liveByDevice[devId]
      const sseStillActive = currentDet && (now - (lastEventTsByDevRef.current[devId] ?? 0)) < 3000
      const explicitlyGone = sseStillActive && !currentDet.presence
      if (sinceLast < STALE_MS && !explicitlyGone) {
        effectiveByDevice[devId] = { ...lastGood, _state: "live" }
      } else if (sinceLast < STALE_MS + HOLD_MS) {
        effectiveByDevice[devId] = { ...lastGood, _state: "hold" }
      } else if (sinceLast < STALE_MS + HOLD_MS + FADE_MS) {
        effectiveByDevice[devId] = { ...lastGood, _state: "fading" }
      }
    }
  }

  // Suppress unused tick warning (it drives re-renders for stale transitions)
  void tick

  useEffect(() => {
    setMounted(true)
    if (!document.querySelector('link[href*="leaflet"]')) {
      const link = document.createElement("link")
      link.rel = "stylesheet"
      link.href = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"
      link.crossOrigin = ""
      document.head.appendChild(link)
    }
    import("react-leaflet").then((mod) => setRL(mod)).catch(() => {})
    import("leaflet").then((mod) => setLeafletL(mod.default || mod)).catch(() => {})
    return () => {
      // Cleanup Leaflet map instance on unmount to prevent "already initialized" error
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const map = mapRef.current as any
      if (map) {
        try {
          if (typeof map.remove === "function") map.remove()
        } catch { /* ignore */ }
      }
      mapRef.current = null
      mapInstanceSet.current = false
      setMapInstance(null)
      // Clean _leaflet_id from the container AND all child elements
      const div = containerDivRef.current
      if (div) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        delete (div as any)._leaflet_id
        div.querySelectorAll("*").forEach((el) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          if ((el as any)._leaflet_id) delete (el as any)._leaflet_id
        })
        // Remove all Leaflet-injected children so the div is fully clean
        div.innerHTML = ""
      }
      setMapKey((k) => k + 1)
    }
  }, [])

  // Set map view ONCE on mount -- after that the user controls the position.
  // We use a ref to track whether the initial view has been set.
  const initialViewSet = useRef(false)
  useEffect(() => {
    // Only set view if we haven't done it yet AND coords are not the Paris default
    const isParis = Math.abs(centerLat - 48.8566) < 0.0001 && Math.abs(centerLon - 2.3522) < 0.0001
    if (initialViewSet.current && isParis) return // skip Paris re-centers
    const doSetView = () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const map = mapRef.current as any
      if (map && typeof map.setView === "function") {
        map.setView([centerLat, centerLon], zoom)
        initialViewSet.current = true
      }
    }
    doSetView()
    const timer = setTimeout(doSetView, 300)
    return () => clearTimeout(timer)
  }, [centerLat, centerLon, zoom])

  /*
   * Only draw mode locks the map. Edit mode used to lock it too, which meant a vertex that
   * sat off-screen simply could not be reached: no panning, and the handle is not on the map
   * you can see. Leaflet stops marker drags from reaching the map, so panning and dragging a
   * handle do not fight each other.
   */
  const shouldLockMap = drawingMode
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const map = mapRef.current as any
    if (!map || typeof map.on !== "function") {
      if (shouldLockMap) {
        const t = setTimeout(() => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const m = mapRef.current as any
          if (m) {
            m.dragging?.disable()
            if (drawingMode) m.touchZoom?.disable()
            m.doubleClickZoom?.disable()
          }
        }, 500)
        return () => clearTimeout(t)
      }
      return
    }
    if (shouldLockMap) {
      map.dragging?.disable()
      // Only disable touchZoom in draw mode (need it for edit mode vertex dragging)
      if (drawingMode) map.touchZoom?.disable()
      map.doubleClickZoom?.disable()
    } else {
      map.dragging?.enable()
      map.touchZoom?.enable()
      map.doubleClickZoom?.enable()
    }
    if (!drawingMode) return
    const handler = (e: { latlng: { lat: number; lng: number } }) => {
      // Skip click if it was triggered right after a vertex drag
      if (dragSuppressRef.current) { dragSuppressRef.current = false; return }
      setDrawPoints((prev) => [...prev, [e.latlng.lat, e.latlng.lng]])
    }
    map.on("click", handler)
    return () => {
      map.off("click", handler)
      map.dragging?.enable()
      map.touchZoom?.enable()
      map.doubleClickZoom?.enable()
    }
  }, [shouldLockMap, drawingMode, mapInstance])

  useEffect(() => { if (drawingMode) setDrawPoints([]) }, [drawingMode])

  // ── Persist map center/zoom on pan/zoom ──
  useEffect(() => {
    if (!onMapMove) return
    const handler = () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const map = mapRef.current as any
      if (!map || typeof map.getCenter !== "function") return
      const c = map.getCenter()
      const z = map.getZoom()
      onMapMove(c.lat, c.lng, z)
    }
    const attach = () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const map = mapRef.current as any
      if (map && typeof map.on === "function") {
        map.on("moveend", handler)
        map.on("zoomend", handler)
        return true
      }
      return false
    }
    if (!attach()) {
      const t = setTimeout(attach, 500)
      return () => clearTimeout(t)
    }
    return () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const map = mapRef.current as any
      if (map && typeof map.off === "function") {
        map.off("moveend", handler)
        map.off("zoomend", handler)
      }
    }
  }, [onMapMove])

  // Sensor placement is now handled directly by Polyline eventHandlers in the JSX
  // This ensures consistency with the displayed facade labels (using groupSidesByBearing)

  const finishDrawing = useCallback(() => {
  if (drawPoints.length >= 3 && onPolygonDrawn) onPolygonDrawn(drawPoints)
  setDrawPoints([])
  }, [drawPoints, onPolygonDrawn])

  const cancelDrawing = useCallback(() => setDrawPoints([]), [])
  const undoLastPoint = useCallback(() => setDrawPoints((p) => p.slice(0, -1)), [])

  // Moved above the mounted/RL loading-state early return: heatPoints below is a useMemo
  // (a hook) and hooks must run unconditionally on every render, in the same order --
  // this can't sit after a conditional `return` or React throws a hook-count mismatch
  // the first time `mounted`/`RL` flips true. Nothing here reads RL/mounted/MapContainer.

  // Compute zone centroids
  const zoneCentroids: Record<string, [number, number]> = {}
  for (const zone of zones) {
    if (zone.polygon?.length) {
      const lat = zone.polygon.reduce((s, p) => s + p[0], 0) / zone.polygon.length
      const lon = zone.polygon.reduce((s, p) => s + p[1], 0) / zone.polygon.length
      zoneCentroids[zone.id] = [lat, lon]
    }
  }

  // ── Geometry: sensor placement & detection projection ──
  // All math is done in a local meter-space then converted back to lat/lon.
  // 1 degree latitude  ≈ 111320 m
  // 1 degree longitude ≈ 111320 * cos(lat) m

  const refLat = centerLat
  const M_PER_DEG_LAT = 111320
  const M_PER_DEG_LON = 111320 * Math.cos(refLat * Math.PI / 180)

  /** Convert [lat,lon] to local [x_m, y_m] (east, north) */
  function toMeters(p: [number, number]): [number, number] {
    return [(p[1] - centerLon) * M_PER_DEG_LON, (p[0] - centerLat) * M_PER_DEG_LAT]
  }
  /** Convert local [x_m, y_m] back to [lat,lon] */
  function toLatLon(m: [number, number]): [number, number] {
    return [centerLat + m[1] / M_PER_DEG_LAT, centerLon + m[0] / M_PER_DEG_LON]
  }

  function getSideEdge(zone: Zone, sideKey: string): [[number, number], [number, number]] | null {
    // First try: direct segment index mapping (A=0, B=1, C=2, etc.)
    // This is the primary method when sideKey is a segment index
    const directIdx = sideKey.charCodeAt(0) - 65
    if (directIdx >= 0 && directIdx < zone.polygon.length) {
      const nextIdx = (directIdx + 1) % zone.polygon.length
      return [zone.polygon[directIdx], zone.polygon[nextIdx]]
    }
    // Fallback: try as facade group letter (for backward compatibility)
    const { segmentToGroup: seg2group } = zone.polygon.length >= 3 ? groupSidesByBearing(zone.polygon) : { segmentToGroup: [] as string[] }
    const segIdx = seg2group.indexOf(sideKey)
    if (segIdx >= 0) {
      const nextIdx = (segIdx + 1) % zone.polygon.length
      return [zone.polygon[segIdx], zone.polygon[nextIdx]]
    }
    return null
  }

  function pointAlongSide(p1: [number, number], p2: [number, number], t: number): [number, number] {
    return [p1[0] + (p2[0] - p1[0]) * t, p1[1] + (p2[1] - p1[1]) * t]
  }

  /**
   * Compute the inward-pointing unit normal of a polygon side, in meters.
   * Returns [nx, ny] in meter-space (east, north), length = 1.
   */
  function inwardNormalM(p1: [number, number], p2: [number, number], centroid: [number, number]): [number, number] {
    const a = toMeters(p1)
    const b = toMeters(p2)
    const c = toMeters(centroid)
    // Side direction vector in meters
    const ex = b[0] - a[0]  // east component
    const ey = b[1] - a[1]  // north component
    // Perpendicular (rotate 90 degrees): (-ey, ex) or (ey, -ex)
    let nx = -ey
    let ny = ex
    const len = Math.sqrt(nx * nx + ny * ny)
    if (len === 0) return [0, 0]
    nx /= len
    ny /= len
    // Check if it points toward centroid
    const mx = (a[0] + b[0]) / 2
    const my = (a[1] + b[1]) / 2
    const dot = nx * (c[0] - mx) + ny * (c[1] - my)
    if (dot < 0) { nx = -nx; ny = -ny }
    return [nx, ny]
  }

  // Build sensor markers and detection projections
  type SensorMarkerData = {
  id: string
  sensorPos: [number, number]
  detectionPos: [number, number] | null
  deviceName: string
  side: string
  detection: LiveDetection | null
  zoneColor: string
  // FOV cone data
  normalBearingDeg: number // bearing of inward normal (degrees from north, clockwise)
  fovDeg: number
  maxRangeM: number
  sensorLabel: string
  // Presence-only sensors (no distance info, just presence flag)
  presenceOnly?: boolean
  hasPresenceDetection?: boolean
  }

  // ── Heatmap: project each detection event to a lat/lon point ──
  // LD2450 sensors have x,y (mm) giving exact 2D position relative to sensor.
  // Depth-only sensors have only distance: we use the inward normal for projection.
  // For triangulation with multiple depth-only sensors, we intersect circles.
  type HeatPoint = { lat: number; lon: number; weight: number }
  // Memoized: this walks every event in the mission (grouped into 1s buckets, cross-matched
  // pairwise for triangulation) on every call. Recomputing it on each render -- as this used
  // to be a plain IIFE, not useMemo -- was cheap for a short callout but became real, visible
  // lag on a multi-hour standoff with thousands of accumulated events and the heatmap left on,
  // since MapInner re-renders on every live detection and periodically otherwise (see the
  // detection tick effect above). getSideEdge/pointAlongSide/inwardNormalM/toMeters/toLatLon
  // are pure functions of their arguments (redefined each render, but always agree for the
  // same input), so they're deliberately left out of the dependency array.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const heatPoints: HeatPoint[] = useMemo(() => {
    try {
    if (!heatmapMode || !zones.length || events.length === 0) return []

    // Apply time filter to events
    const now = Date.now()
    const filteredEvents = events.filter(evt => {
      if (heatmapTimeFilter === "all") return true
      const eTime = new Date(evt.timestamp).getTime()
      const ageSec = (now - eTime) / 1000
      if (heatmapTimeFilter === "1h") return ageSec <= 3600
      if (heatmapTimeFilter === "10m") return ageSec <= 600
      return true
    })
    if (filteredEvents.length === 0) return []

    // Build lookups: device_id -> SensorGeo AND zone_id -> SensorGeo[] (fallback)
    // Also index by tx_id for events that only have tx_id (e.g. XAVER01)
    type SensorGeo = {
      sensorM: [number, number]
      sensorLL: [number, number]
      normalM: [number, number]
      leftM: [number, number]
      // Gravity MW custom config (from placement)
      effective_range?: number
      effective_fov?: number
    }
    const sensorByDevice: Record<string, SensorGeo> = {}
    const sensorByTxId: Record<string, SensorGeo> = {}
    const sensorByZone: Record<string, SensorGeo[]> = {}
    for (const sp of sensorPlacements) {
      const zone = zones.find(z => z.id === sp.zone_id)
      if (!zone) continue
      const edge = getSideEdge(zone, sp.side)
      if (!edge) continue
      const centroid = zoneCentroids[zone.id]
      if (!centroid) continue
      const sLL = pointAlongSide(edge[0], edge[1], sp.sensor_position)
      const rawNM = inwardNormalM(edge[0], edge[1], centroid)
      // Flip normal when sensor faces outward
      const nM: [number, number] = sp.orientation === "outward" ? [-rawNM[0], -rawNM[1]] : rawNM
      const lM: [number, number] = [-nM[1], nM[0]]
      const sM = toMeters(sLL)
      const geo: SensorGeo = { 
        sensorM: sM, 
        sensorLL: sLL, 
        normalM: nM, 
        leftM: lM,
        // Include gravity_mw custom config if present
        effective_range: (sp as { effective_range?: number }).effective_range,
        effective_fov: (sp as { effective_fov?: number }).effective_fov,
      }
      sensorByDevice[sp.device_id] = geo
      // Also index by device_name for tx_id matching (e.g. "TX-XAVER01")
      const devName = (sp as { device_name?: string }).device_name
      if (devName) {
        sensorByTxId[devName] = geo
        // Also index without TX- prefix for flexibility
        if (devName.startsWith("TX-")) {
          sensorByTxId[devName.slice(3)] = geo
        }
      }
      if (!sensorByZone[sp.zone_id]) sensorByZone[sp.zone_id] = []
      sensorByZone[sp.zone_id].push(geo)
    }

    const pts: HeatPoint[] = []
    const gridCounts: Record<string, number> = {}

    // PHASE 1: Build temporal index of distance-based detections for triangulation
    // Group events by timestamp (within 1 second window) to find simultaneous detections
    type DistanceEvent = {
      ptM: [number, number]; zoneId: string; deviceId: string; ts: number
      sensorM: [number, number]; distM: number; isDepthOnly: boolean
    }
    const distanceEventsByTime: Record<string, DistanceEvent[]> = {}
    const TIME_WINDOW_MS = 1000 // 1 second correlation window for precision

    for (const evt of filteredEvents) {
      const p = evt.payload ?? {}
      const dist = Number(p.distance ?? 0)
      const sensorType = String(p.sensor_type ?? "ld2450")
      if (sensorType === "gravity_mw" || dist <= 0) continue // Skip presence-only for index

      // Match event to sensor: by device_id, then tx_id from payload, then zone fallback
      const txId = String(p.tx_id ?? "")
      const sg = (evt.device_id ? sensorByDevice[evt.device_id] : null)
        ?? (txId ? sensorByTxId[`TX-${txId}`] ?? sensorByTxId[txId] : null)
        ?? sensorByZone[evt.zone_id ?? ""]?.[0]
      if (!sg) continue

      const rM: [number, number] = [-sg.leftM[0], -sg.leftM[1]]
      const x_cm = Number(p.x ?? 0)
      const y_cm = Number(p.y ?? 0)
      const dm = dist / 100
      const isDepthOnly = sensorType === "c4001" || sensorType === "depth_only"

      let ptM: [number, number]
      if (x_cm !== 0 || y_cm !== 0) {
        const xm = x_cm / 100
        const ym = y_cm / 100
        ptM = [sg.sensorM[0] + ym * sg.normalM[0] + xm * rM[0], sg.sensorM[1] + ym * sg.normalM[1] + xm * rM[1]]
      } else {
        ptM = [sg.sensorM[0] + dm * sg.normalM[0], sg.sensorM[1] + dm * sg.normalM[1]]
      }

      // Index by rounded timestamp (1s buckets)
      const ts = new Date(evt.timestamp).getTime()
      const bucket = Math.floor(ts / TIME_WINDOW_MS) * TIME_WINDOW_MS
      if (!distanceEventsByTime[bucket]) distanceEventsByTime[bucket] = []
      distanceEventsByTime[bucket].push({
        ptM, zoneId: evt.zone_id ?? "", deviceId: evt.device_id ?? "", ts,
        sensorM: sg.sensorM, distM: dm, isDepthOnly,
      })
    }

    // PHASE 2: Process all events
    for (const evt of filteredEvents) {
      const p = evt.payload ?? {}
      const dist = Number(p.distance ?? 0)
      const sensorType = String(p.sensor_type ?? "ld2450")
      const isPresenceOnly = sensorType === "gravity_mw"
      const isDepthOnly = sensorType === "c4001" || sensorType === "depth_only"
      
      // Skip non-presence events for presence-only sensors, skip zero-distance for others
      if (isPresenceOnly) {
        // Presence-only: accept if presence=true (d=1), skip if d=0
        if (dist !== 1) continue
      } else {
        if (dist <= 0) continue
      }

      const zId = evt.zone_id
      // Allow events without zone_id if we can match by device_id or tx_id
      const txId = String(p.tx_id ?? "")

      // Match event to correct sensor: by device_id, then tx_id from payload, then zone fallback
      const sg = (evt.device_id ? sensorByDevice[evt.device_id] : null)
        ?? (txId ? sensorByTxId[`TX-${txId}`] ?? sensorByTxId[txId] : null)
        ?? (zId ? sensorByZone[zId]?.[0] : null)
      if (!sg) continue

      // rightM = -leftM: points right when facing the inward normal direction
      const rM: [number, number] = [-sg.leftM[0], -sg.leftM[1]]

      // For presence-only sensors, use triangulation if distance-based detection exists nearby in time
      if (isPresenceOnly) {
        const specs = SENSOR_SPECS[sensorType] ?? DEFAULT_SENSOR_SPECS
        // Use custom effective_range/effective_fov from placement if available
        const effectiveRange = (sg as { effective_range?: number }).effective_range ?? specs.maxRangeM
        const effectiveFov = (sg as { effective_fov?: number }).effective_fov ?? specs.fovDeg
        const fovRad = (effectiveFov / 2) * Math.PI / 180
        const maxR = effectiveRange
        
        // Check for simultaneous distance-based detections (triangulation)
        const ts = new Date(evt.timestamp).getTime()
        const bucket = Math.floor(ts / TIME_WINDOW_MS) * TIME_WINDOW_MS
        const nearbyDistanceEvents = [
          ...(distanceEventsByTime[bucket] ?? []),
          ...(distanceEventsByTime[bucket - TIME_WINDOW_MS] ?? []),
          ...(distanceEventsByTime[bucket + TIME_WINDOW_MS] ?? [])
        ].filter(de => de.deviceId !== evt.device_id) // Exclude same device

        let triangulatedCount = 0
        if (nearbyDistanceEvents.length > 0) {
          // TRIANGULATION: Concentrate points around distance-based detections that are within FOV
          for (const de of nearbyDistanceEvents) {
            // Check if distance event point is within this sensor's FOV
            const dx = de.ptM[0] - sg.sensorM[0]
            const dy = de.ptM[1] - sg.sensorM[1]
            const distToPoint = Math.sqrt(dx * dx + dy * dy)
            
            if (distToPoint <= maxR) {
              // Check angle is within FOV
              const angleToPoint = Math.atan2(
                dx * rM[0] + dy * rM[1],  // lateral component
                dx * sg.normalM[0] + dy * sg.normalM[1]  // forward component
              )
              if (Math.abs(angleToPoint) <= fovRad) {
                // Point is within FOV - add heavily weighted point at this location
                const ll = toLatLon(de.ptM)
                // Weight based on temporal proximity (closer = higher weight)
                const timeDiff = Math.abs(ts - de.ts)
                const timeWeight = 1 - (timeDiff / (TIME_WINDOW_MS * 2)) // 0.5 to 1.0
                pts.push({ lat: ll[0], lon: ll[1], weight: 2.5 * timeWeight }) // Higher weight for corroborated detection
                triangulatedCount++
              }
            }
          }
        }
        
        // Also add scattered points across FOV (but with much lower weight if triangulated)
        // If triangulated, almost ignore scattered points to focus on precise location
        const baseWeight = triangulatedCount > 0 ? 0.02 : 0.12
        const spreadAngles = [-0.4, -0.2, 0, 0.2, 0.4]
        const spreadDists = [0.3, 0.5, 0.7]
        for (const angleFrac of spreadAngles) {
          for (const distFrac of spreadDists) {
            const angle = angleFrac * fovRad
            const distM = distFrac * maxR
            const cosA = Math.cos(angle)
            const sinA = Math.sin(angle)
            const dirX = cosA * sg.normalM[0] + sinA * rM[0]
            const dirY = cosA * sg.normalM[1] + sinA * rM[1]
            const ptM: [number, number] = [
              sg.sensorM[0] + distM * dirX,
              sg.sensorM[1] + distM * dirY,
            ]
            const ll = toLatLon(ptM)
            pts.push({ lat: ll[0], lon: ll[1], weight: baseWeight })
          }
        }
        continue
      }

      const dm = dist / 100 // cm to meters

      const x_cm = Number(p.x ?? 0)
      const y_cm = Number(p.y ?? 0)
      // LD2450 has real lateral (x) data; C4001 sends x=0 always
      const hasRealXY = !isDepthOnly && (x_cm !== 0 || y_cm !== 0)
      const evtAngle = Number(p.angle ?? 0)
      const hasAngle = !isDepthOnly && evtAngle !== 0

      // Check for triangulation opportunity with simultaneous distance-based detections
      const ts = new Date(evt.timestamp).getTime()
      const bucket = Math.floor(ts / TIME_WINDOW_MS) * TIME_WINDOW_MS
      const simultaneousEvents = [
        ...(distanceEventsByTime[bucket] ?? []),
        ...(distanceEventsByTime[bucket - TIME_WINDOW_MS] ?? []),
        ...(distanceEventsByTime[bucket + TIME_WINDOW_MS] ?? [])
      ].filter(de => de.deviceId !== evt.device_id)

      let ptM: [number, number]

      if (hasRealXY) {
        // LD2450 x,y in cm: x = lateral (+ = right), y = depth (always positive)
        const xm = x_cm / 100   // cm to meters
        const ym = y_cm / 100   // cm to meters
        // Project: forward by y along normal, sideways by x along rightM
        ptM = [
          sg.sensorM[0] + ym * sg.normalM[0] + xm * rM[0],
          sg.sensorM[1] + ym * sg.normalM[1] + xm * rM[1],
        ]
      } else if (hasAngle) {
        // Angle from atan2(x,y): positive = right, negative = left
        const rad = evtAngle * Math.PI / 180
        const cosA = Math.cos(rad)
        const sinA = Math.sin(rad)
        const dirX = cosA * sg.normalM[0] + sinA * rM[0]
        const dirY = cosA * sg.normalM[1] + sinA * rM[1]
        ptM = [
          sg.sensorM[0] + dm * dirX,
          sg.sensorM[1] + dm * dirY,
        ]
      } else {
        // Depth-only (C4001, or no x/y): project along inward normal
        ptM = [
          sg.sensorM[0] + dm * sg.normalM[0],
          sg.sensorM[1] + dm * sg.normalM[1],
        ]
      }

      // True trilateration: two depth-only sensors (no bearing, each only knows its own
      // range) that fired at the same moment pin the target exactly via circle intersection,
      // instead of averaging two straight-ahead guesses that are each only correct when the
      // target happens to sit on that sensor's axis. Only applies to depth-only pairs: an
      // LD2450's own x/y is already a real fix and doesn't need this.
      let triangulatedPtM: [number, number] | null = null
      if (isDepthOnly) {
        const specs = SENSOR_SPECS[sensorType] ?? DEFAULT_SENSOR_SPECS
        const effectiveFov = (sg as { effective_fov?: number }).effective_fov ?? specs.fovDeg
        const fovRad = (effectiveFov / 2) * Math.PI / 180
        for (const de of simultaneousEvents) {
          if (!de.isDepthOnly) continue
          const candidates = circleIntersections(sg.sensorM, dm, de.sensorM, de.distM)
          if (candidates.length === 0) continue
          // Keep candidates within this sensor's own FOV cone when possible; otherwise fall
          // back to the raw candidate set rather than discard a valid fix outright.
          const inFov = candidates.filter((c) => {
            const cdx = c[0] - sg.sensorM[0]
            const cdy = c[1] - sg.sensorM[1]
            const ang = Math.atan2(cdx * rM[0] + cdy * rM[1], cdx * sg.normalM[0] + cdy * sg.normalM[1])
            return Math.abs(ang) <= fovRad
          })
          const pool = inFov.length > 0 ? inFov : candidates
          // Tie-break by proximity to this sensor's own naive guess: not itself trustworthy
          // off-axis, but a reasonable prior for which of the two mirror solutions is real.
          pool.sort((a, b) =>
            ((a[0] - ptM[0]) ** 2 + (a[1] - ptM[1]) ** 2) - ((b[0] - ptM[0]) ** 2 + (b[1] - ptM[1]) ** 2)
          )
          triangulatedPtM = pool[0]
          break
        }
      }
      if (triangulatedPtM) ptM = triangulatedPtM

      // Snap to a small grid to accumulate weight at the same location
      const gx = Math.round(ptM[0] * 20) / 20  // 5cm grid
      const gy = Math.round(ptM[1] * 20) / 20
      const gk = `${gx},${gy}`
      gridCounts[gk] = (gridCounts[gk] ?? 0) + 1

      // TRIANGULATION: If other sensors detected simultaneously, add weighted centroid point.
      // Skipped when a true trilateration fix was already found above -- averaging in the old
      // naive projections at this point would only pull the exact fix back toward them.
      let triangulationBoost = triangulatedPtM ? 2.5 : 1.0
      if (!triangulatedPtM && simultaneousEvents.length > 0) {
        // Calculate average position of all simultaneous detections (including this one)
        let sumX = ptM[0], sumY = ptM[1], count = 1
        for (const de of simultaneousEvents) {
          // Check if detection is reasonably close (within 10m)
          const dx = de.ptM[0] - ptM[0]
          const dy = de.ptM[1] - ptM[1]
          const dist = Math.sqrt(dx * dx + dy * dy)
          if (dist < 10) { // 10 meters max distance for triangulation
            sumX += de.ptM[0]
            sumY += de.ptM[1]
            count++
          }
        }
        
        if (count > 1) {
          // Multiple sensors agree! Add heavily weighted centroid point
          const centroidM: [number, number] = [sumX / count, sumY / count]
          const centroidLL = toLatLon(centroidM)
          // Weight based on number of corroborating sensors
          const triangWeight = count * 2.0
          pts.push({ lat: centroidLL[0], lon: centroidLL[1], weight: triangWeight })
          
          // Also boost the original point weight
          triangulationBoost = 1.5
          
          // Snap centroid to grid too
          const cgx = Math.round(centroidM[0] * 20) / 20
          const cgy = Math.round(centroidM[1] * 20) / 20
          const cgk = `${cgx},${cgy}`
          gridCounts[cgk] = (gridCounts[cgk] ?? 0) + count
        }
      }

      const ll = toLatLon(ptM)
      pts.push({ lat: ll[0], lon: ll[1], weight: triangulationBoost })
    }

    // Assign accumulated weight: points at the same grid cell get the cell count as weight
    for (const pt of pts) {
      const ptM = toMeters([pt.lat, pt.lon])
      const gx = Math.round(ptM[0] * 20) / 20
      const gy = Math.round(ptM[1] * 20) / 20
      const gk = `${gx},${gy}`
      pt.weight = gridCounts[gk] ?? 1
    }

    return pts
    } catch (e) { console.warn("[THEIA] heatPoints error:", e); return [] }
  }, [heatmapMode, zones, events, heatmapTimeFilter, sensorPlacements])

  // ── Target tracking ──
  // Turns the per-frame detection points into persistent tracks (identity, smoothed position,
  // heading, trail). Presence-only sensors are excluded on purpose: with no distance and no
  // bearing they carry no position to track, and feeding their cone centre in would invent a
  // target where the hardware only says "something, somewhere in here".
  const rawDetections = useMemo<RawDetection[]>(() => {
    const out: RawDetection[] = []
    try {
      for (const sp of sensorPlacements) {
        const det = liveByDevice[sp.device_id]
        if (!det?.presence) continue
        const sensorType = String(det.sensor_type ?? sp.device_type ?? "")
        const specs = SENSOR_SPECS[sp.device_type ?? ""] ?? DEFAULT_SENSOR_SPECS
        if (specs.presenceOnly || sensorType === "gravity_mw") continue
        const dist = Number(det.distance ?? 0)
        if (!(dist > 0)) continue

        const zone = zones.find((z) => z.id === sp.zone_id)
        if (!zone) continue
        const edge = getSideEdge(zone, sp.side)
        const centroid = zoneCentroids[zone.id]
        if (!edge || !centroid) continue

        const sLL = pointAlongSide(edge[0], edge[1], sp.sensor_position)
        const rawNM = inwardNormalM(edge[0], edge[1], centroid)
        const nM: [number, number] = sp.orientation === "outward" ? [-rawNM[0], -rawNM[1]] : rawNM
        const rM: [number, number] = [nM[1], -nM[0]]
        const sM = toMeters(sLL)

        const xCm = Number(det.x ?? 0)
        const yCm = Number(det.y ?? 0)
        const hasBearing = xCm !== 0 || yCm !== 0
        const pt: [number, number] = hasBearing
          ? [sM[0] + (yCm / 100) * nM[0] + (xCm / 100) * rM[0], sM[1] + (yCm / 100) * nM[1] + (xCm / 100) * rM[1]]
          : [sM[0] + (dist / 100) * nM[0], sM[1] + (dist / 100) * nM[1]]

        // Arrival time on this browser when known: tracks are aged against Date.now(), so a
        // hub clock a few seconds off the phone's pruned every live track (or kept dead ones).
        const ts = typeof det.received_at === "number"
          ? det.received_at
          : det.timestamp ? new Date(det.timestamp).getTime() : Date.now()
        out.push({
          deviceId: sp.device_id,
          t: Number.isFinite(ts) ? ts : Date.now(),
          sensorM: sM,
          normalM: nM,
          distM: dist / 100,
          hasBearing,
          pointM: pt,
        })
      }
    } catch (e) {
      console.warn("[THEIA] tracking projection error:", e)
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveByDevice, sensorPlacements, zones])

  // Association gate scaled to the space actually being watched: a fixed 3m covers two thirds
  // of a small room, which would merge two people standing apart.
  const trackerGateM = useMemo(() => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const z of zones) {
      for (const p of z.polygon ?? []) {
        const [mx, my] = toMeters(p as [number, number])
        if (mx < minX) minX = mx
        if (mx > maxX) maxX = mx
        if (my < minY) minY = my
        if (my > maxY) maxY = my
      }
    }
    if (!Number.isFinite(minX) || maxX <= minX) return gateForExtent(NaN)
    return gateForExtent(Math.hypot(maxX - minX, maxY - minY))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zones])

  const [tracks, setTracks] = useState<Track[]>([])
  // Last fused position, so a lone depth-only reading has a better starting point than its own
  // axis. Sensors do not report in step, so this is the common case, not an edge case.
  const fusionPriorRef = useRef<Prior | null>(null)

  useEffect(() => {
    if (rawDetections.length === 0) return
    // liveByDevice keeps each sensor's LAST reading, however old. Fusing a fresh position with
    // one from ten seconds ago produces a point where nobody is, so only genuinely simultaneous
    // readings are combined; a stale sensor is simply left out of this fix.
    const newest = Math.max(...rawDetections.map((d) => d.t))
    const simultaneous = rawDetections.filter((d) => newest - d.t <= SIMULTANEOUS_WINDOW_MS)
    const fused = fuseGroup(simultaneous, fusionPriorRef.current)
    if (!fused) return
    fusionPriorRef.current = { x: fused.x, y: fused.y, t: fused.t }
    const obs: Observation[] = [{ x: fused.x, y: fused.y, t: fused.t, deviceId: fused.deviceIds.join("+") }]
    setTracks((prev) => updateTracks(prev, obs, Date.now(), { gateM: trackerGateM }))
  }, [rawDetections, trackerGateM])

  // Expiry pass: without this a track would sit on the map forever once detections stop, since
  // the update above only runs when there IS something to feed it.
  useEffect(() => {
    const id = setInterval(() => {
      setTracks((prev) => (prev.length ? updateTracks(prev, [], Date.now()) : prev))
    }, 1000)
    return () => clearInterval(id)
  }, [])

  const shownTracks = useMemo(() => visibleTracks(tracks), [tracks])

  // ── Occupancy grid ──
  // Same events the heatmap uses, but read as evidence rather than as dots: each reading also
  // clears the space the sensor saw through, and a sensor reporting nothing clears its whole
  // cone. That is what lets the map distinguish "swept, empty" from "never looked at".
  const occupancyGrid = useMemo(() => {
    if (!heatmapMode || overlayMode !== "occupancy" || !zones.length) return null
    try {
      const now = Date.now()
      const readings: SensorReading[] = []
      type SensorSpec = { fovDeg: number; maxRangeM: number; label: string; presenceOnly?: boolean }
      const geoByDevice: Record<string, { sM: [number, number]; nM: [number, number]; rM: [number, number]; specs: SensorSpec }> = {}

      for (const sp of sensorPlacements) {
        const zone = zones.find((z) => z.id === sp.zone_id)
        if (!zone) continue
        const edge = getSideEdge(zone, sp.side)
        const centroid = zoneCentroids[zone.id]
        if (!edge || !centroid) continue
        const sLL = pointAlongSide(edge[0], edge[1], sp.sensor_position)
        const rawNM = inwardNormalM(edge[0], edge[1], centroid)
        const nM: [number, number] = sp.orientation === "outward" ? [-rawNM[0], -rawNM[1]] : rawNM
        geoByDevice[sp.device_id] = {
          sM: toMeters(sLL),
          nM,
          rM: [nM[1], -nM[0]],
          specs: SENSOR_SPECS[sp.device_type ?? ""] ?? DEFAULT_SENSOR_SPECS,
        }
      }

      for (const evt of events) {
        const p = evt.payload ?? {}
        const geo = evt.device_id ? geoByDevice[evt.device_id] : null
        if (!geo) continue
        const eTime = new Date(evt.timestamp).getTime()
        const ageSec = (now - eTime) / 1000
        if (heatmapTimeFilter === "1h" && ageSec > 3600) continue
        if (heatmapTimeFilter === "10m" && ageSec > 600) continue

        const sensorType = String(p.sensor_type ?? "")
        const presenceOnly = geo.specs.presenceOnly || sensorType === "gravity_mw"
        const dist = Number(p.distance ?? 0)
        const presence = presenceOnly ? dist === 1 || Boolean(p.presence) : dist > 0
        const effectiveFov = (geo.specs.fovDeg / 2) * Math.PI / 180

        readings.push({
          sx: geo.sM[0], sy: geo.sM[1],
          nx: geo.nM[0], ny: geo.nM[1],
          rx: geo.rM[0], ry: geo.rM[1],
          halfFovRad: effectiveFov,
          maxRangeM: geo.specs.maxRangeM,
          presence,
          presenceOnly,
          distM: presenceOnly ? 0 : dist / 100,
          targetX: Number(p.x ?? 0) / 100,
          targetY: Number(p.y ?? 0) / 100,
          // Identity of the reading, so the grid can fold in only what is new instead of
          // replaying the whole history on every tick.
          key: String(evt.id),
        })
      }

      if (readings.length === 0) {
        occupancyRef.current = null
        return null
      }
      // Log-odds are additive, so keeping the grid and integrating the new readings gives
      // the same cells as a rebuild -- verified cell for cell -- for a fraction of the work.
      // extendGrid rebuilds by itself when it cannot accumulate honestly: a reading outside
      // the bounds it was sized around, or one that has disappeared after a purge.
      occupancyRef.current = extendGrid(occupancyRef.current, readings, 0.5)
      return occupancyRef.current?.grid ?? null
    } catch (e) {
      console.warn("[THEIA] occupancy grid error:", e)
      return null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [heatmapMode, overlayMode, zones, events, heatmapTimeFilter, sensorPlacements])

  if (!mounted || !RL) {
    return (
      <div className={cn("relative rounded-lg overflow-hidden border border-border/50 bg-muted/20", className)}>
        <div className="flex h-full w-full items-center justify-center" style={{ minHeight: "300px" }}>
          <span className="text-xs text-muted-foreground font-mono animate-pulse">Loading map...</span>
        </div>
      </div>
    )
  }

  const { MapContainer, TileLayer, Polygon, Polyline, CircleMarker, Tooltip, LayersControl } = RL


  const sensorMarkers: SensorMarkerData[] = sensorPlacements.map((sp) => {
    const zone = zones.find((z) => z.id === sp.zone_id)
    if (!zone || !sp.side) return null
    const edge = getSideEdge(zone, sp.side)
    if (!edge) return null
    const centroid = zoneCentroids[zone.id]
    if (!centroid) return null
    // Convert segment index to facade group letter for display
    const { segmentToGroup: seg2group } = zone.polygon.length >= 3 ? groupSidesByBearing(zone.polygon) : { segmentToGroup: [] }
    const segIdx = sp.side.charCodeAt(0) - 65
    const facadeGroup = (segIdx >= 0 && segIdx < seg2group.length) ? seg2group[segIdx] : sp.side
    const sensorLatLon = pointAlongSide(edge[0], edge[1], sp.sensor_position)
    const rawNormalM = inwardNormalM(edge[0], edge[1], centroid)
    // Flip normal direction when sensor faces outward (exterior detection)
    const normalM: [number, number] = sp.orientation === "outward"
      ? [-rawNormalM[0], -rawNormalM[1]]
      : rawNormalM

    // Compute lateral (tangent) direction along the side in meter-space.
    // "Left" of someone facing inward = cross(inward, up) = rotate normal -90 deg.
    // Side tangent from edge[0] to edge[1]:
    const edgeA = toMeters(edge[0])
    const edgeB = toMeters(edge[1])
    const tx = edgeB[0] - edgeA[0]
    const ty = edgeB[1] - edgeA[1]
    const tLen = Math.sqrt(tx * tx + ty * ty)
    // Unit tangent along the side (A -> B direction)
    const tangentM: [number, number] = tLen > 0 ? [tx / tLen, ty / tLen] : [0, 0]
    // Determine which direction "Gauche" is relative to inward-facing.
    // The LD2450 sensor faces inward (normalM direction). Standing behind the sensor
    // looking toward the zone interior:
    // - "Gauche" (left) is to the left of that view
    // - "Droite" (right) is to the right
    // Cross product of (inward normal) x (up) gives the "right" direction in 2D:
    //   right = (normalM[1], -normalM[0]) in (east, north) space
    // So left = (-normalM[1], normalM[0])
    const leftM: [number, number] = [-normalM[1], normalM[0]]

    // Per-device detection ONLY -- no zone fallback to prevent TX02 copying TX01
    const det = effectiveByDevice[sp.device_id] || null
    let detectionLatLon: [number, number] | null = null
    // Get sensor specs early (needed for presence-only check)
    // Check both placement type and detection sensor_type (for replay where det has sensor_type)
    const specs = SENSOR_SPECS[sp.device_type ?? ""] ?? DEFAULT_SENSOR_SPECS
    const detSensorType = det?.sensor_type ?? ""
    const isPresenceOnly = specs.presenceOnly || detSensorType === "gravity_mw"
    // For gravity_mw: distance=1 means presence, distance=0 means absence
    // For other sensors: distance > 0 means valid detection
    const hasPresenceDetection = det?.presence && (
      isPresenceOnly 
        ? (det.distance === 1 || det.distance > 0)  // gravity_mw: d=1 is presence
        : det.distance > 0
    )
    
    if (isPresenceOnly && det?.presence) {
      // Presence-only sensors: NO point projection, FOV illumination only
      // Set detectionLatLon to null - the FOV will be highlighted instead
      detectionLatLon = null
  } else if (det?.presence && det.distance > 0) {
    // Distance-based sensors: project detection point
    const distM = det.distance / 100 // cm -> meters
    const sensorM = toMeters(sensorLatLon)
    const rightM: [number, number] = [normalM[1], -normalM[0]] // rightM = -leftM

    const xCm = det.x ?? 0
    const yCm = det.y ?? 0

    let detM: [number, number]
    if (xCm !== 0 || yCm !== 0) {
      // XAVER / exact coords: x = lateral (cm), y = forward (cm)
      const xm = xCm / 100
      const ym = yCm / 100
      detM = [
        sensorM[0] + ym * normalM[0] + xm * rightM[0],
        sensorM[1] + ym * normalM[1] + xm * rightM[1],
      ]
    } else {
      // LD2450 fallback: direction G/D/C with fixed lateral offset
      let lateralM = 0
      if (det.direction === "G" || det.direction === "Gauche") {
        lateralM = distM * 0.5 // shift left
      } else if (det.direction === "D" || det.direction === "Droite") {
        lateralM = -distM * 0.5 // shift right
      }
      // Centre: lateralM stays 0
      detM = [
        sensorM[0] + normalM[0] * distM + leftM[0] * lateralM,
        sensorM[1] + normalM[1] * distM + leftM[1] * lateralM,
      ]
    }
    detectionLatLon = toLatLon(detM)
  }
    // Compute inward normal bearing (degrees from north, clockwise)
    // normalM is [east, north] unit vector -> bearing = atan2(east, north)
    const normalBearingDeg = ((Math.atan2(normalM[0], normalM[1]) * 180 / Math.PI) + 360) % 360

    // Use custom effective_range/effective_fov from placement if available (for gravity_mw)
    const effectiveFov = (sp as { effective_fov?: number }).effective_fov ?? specs.fovDeg
    const effectiveRange = (sp as { effective_range?: number }).effective_range ?? specs.maxRangeM
    
    return {
      id: sp.device_id,
      sensorPos: sensorLatLon,
      detectionPos: detectionLatLon,
      deviceName: sp.device_name,
      side: facadeGroup,
      detection: det ?? null,
      zoneColor: zone.color,
      normalBearingDeg,
      fovDeg: effectiveFov,
      maxRangeM: effectiveRange,
      sensorLabel: specs.label,
      presenceOnly: isPresenceOnly,
      hasPresenceDetection,
    }
  }).filter(Boolean) as SensorMarkerData[]

  // ── Position estimation: weighted average from all simultaneous detections ──
  let estimatedPosition: { lat: number; lon: number; count: number; avgDist: number } | null = null
  if (estimatePosition) {
    const activeMarkers = sensorMarkers.filter(m => m.detectionPos)
    if (activeMarkers.length >= 1) {
      // Weighted by 1/distance (closer sensors have more weight)
      let sumLat = 0, sumLon = 0, sumW = 0, sumDist = 0
      for (const m of activeMarkers) {
        if (!m.detectionPos || !m.detection) continue
        const dist = m.detection.distance || 100
        const w = 1 / Math.max(10, dist)  // cm -> weight (inverse distance)
        sumLat += m.detectionPos[0] * w
        sumLon += m.detectionPos[1] * w
        sumW += w
        sumDist += dist
      }
      if (sumW > 0) {
        estimatedPosition = {
          lat: sumLat / sumW,
          lon: sumLon / sumW,
          count: activeMarkers.length,
          avgDist: Math.round(sumDist / activeMarkers.length),
        }
      }
    }
  }

  // Clean stale Leaflet state from container before each render
  // This prevents "already initialized" on HMR / ErrorBoundary retry
  if (containerDivRef.current) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const el = containerDivRef.current as any
    if (el._leaflet_id && !mapRef.current) {
      delete el._leaflet_id
      el.innerHTML = ""
    }
  }

  return (
    <div key={mapKey} ref={containerDivRef} className={cn("relative rounded-lg overflow-hidden border border-border/50", className)}>
      <MapContainer
        ref={(instance: L.Map | null) => {
          mapRef.current = instance
          if (instance && !mapInstanceSet.current) {
            mapInstanceSet.current = true
            setMapInstance(instance)
            // Create a custom pane for detection elements well above tooltips (z=650)
            if (!instance.getPane("detection-pane")) {
              const pane = instance.createPane("detection-pane")
              pane.style.zIndex = "700"
            }
            // Create a lower pane for zone side labels (below detection lines)
            if (!instance.getPane("label-pane")) {
              const labelPane = instance.createPane("label-pane")
              labelPane.style.zIndex = "640"
            }
            // Lower the built-in tooltipPane so side label permanent tooltips sit below detection arcs
            // Detection points use detection-pane (z=700) which renders above this
            const tooltipPane = instance.getPane("tooltipPane")
            if (tooltipPane) tooltipPane.style.zIndex = "650"
            // Create a separate pane for detection tooltips (above detection lines)
            if (!instance.getPane("detection-tooltip-pane")) {
              const dtPane = instance.createPane("detection-tooltip-pane")
              dtPane.style.zIndex = "710"
            }
          }
        }}
        center={[centerLat, centerLon]}
        zoom={zoom}
        maxZoom={22}
        scrollWheelZoom={true}
        className="h-full w-full"
        style={{ minHeight: "300px" }}
      >
        {/* Base layer switcher: OSM building outlines are crowd-sourced and can lag behind a
            real extension/renovation for years. Esri and IGN are actual photos, each with its
            own capture date -- neither is reliably newer, so both are offered to compare. The
            cadastre overlay draws declared parcels and buildings; undeclared outbuildings are
            missing from it (seen on the Forcene house), so it complements a photo rather than
            replacing one. Selection persists per-browser (localStorage), not per-mission. */}
        <LayersControl position="topright">
          <LayersControl.BaseLayer checked={initialBasemap === BASEMAP_OSM} name={BASEMAP_OSM}>
            <TileLayer
              attribution={'&copy; <a href="https://www.openstreetmap.org/copyright">OSM</a>'}
              url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
              maxZoom={22}
              maxNativeZoom={19}
            />
          </LayersControl.BaseLayer>
          <LayersControl.BaseLayer checked={initialBasemap === BASEMAP_ESRI} name={BASEMAP_ESRI}>
            <TileLayer
              attribution={'Tiles &copy; Esri &mdash; Esri, Maxar, Earthstar Geographics, and the GIS User Community'}
              url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"
              maxZoom={22}
              maxNativeZoom={19}
            />
          </LayersControl.BaseLayer>
          <LayersControl.BaseLayer checked={initialBasemap === BASEMAP_IGN} name={BASEMAP_IGN}>
            <TileLayer
              attribution={IGN_ATTRIBUTION}
              url={IGN_ORTHO_URL}
              maxZoom={22}
              maxNativeZoom={19}
            />
          </LayersControl.BaseLayer>
          <LayersControl.Overlay checked={initialCadastre} name={OVERLAY_CADASTRE}>
            <TileLayer
              attribution={IGN_ATTRIBUTION}
              url={IGN_CADASTRE_URL}
              maxZoom={22}
              maxNativeZoom={19}
              opacity={0.85}
            />
          </LayersControl.Overlay>
        </LayersControl>

        {/* ── Saved zones ── */}
        {(zones ?? []).map((zone) => {
          const det = effectiveDetections[zone.id]
          const hasPresence = det?._state === "live"
          const isBeingEdited = editingZoneId === zone.id
          const isCustomZoneColor = vc.zone_fill_color !== "#3b82f6"
          const zc = isCustomZoneColor ? vc.zone_fill_color : zone.color
          return (
            <Polygon
              key={zone.id}
              positions={isBeingEdited ? (localPoly ?? zone.polygon) : zone.polygon}
              interactive={!isBeingEdited}
              pathOptions={{
                color: isBeingEdited ? "#f59e0b" : zc,
                fillColor: isBeingEdited ? "#f59e0b" : (heatmapMode ? "transparent" : zc),
                fillOpacity: isBeingEdited ? 0.05 : (heatmapMode ? 0 : (hasPresence ? vc.zone_fill_opacity : vc.zone_fill_opacity + 0.04)),
                // In heatmap mode the overlay canvas redraws the walls on top of its cells
                // (lib/zone-outline.ts); this stroke is what shows when no canvas is drawn.
                // It used to be a 1px 50% grey dash, which vanished on satellite imagery.
                opacity: isBeingEdited ? 1 : (heatmapMode ? 0.9 : vc.zone_stroke_opacity),
                weight: isBeingEdited ? 0 : (heatmapMode ? 2 : (hasPresence ? 2 : 1.5)),
              }}
              eventHandlers={onZoneClick && !isBeingEdited ? { click: () => onZoneClick(zone.id) } : undefined}
            >
              {!heatmapMode && (
                <Tooltip permanent direction="center" className="zone-label-tip">
                  <span style={{ fontSize: 11, fontWeight: 600, color: zc }}>
                    {zone.label}
                  </span>
                </Tooltip>
              )}
            </Polygon>
          )
        })}

        {/* ���─ FOV detection cones for regular sensors (only when showFov enabled) ── */}
        {showFov && sensorMarkers.filter(sm => !sm.presenceOnly).map((sm) => {
          const arcPositions = buildFovArc(sm.sensorPos, sm.normalBearingDeg, sm.fovDeg, sm.maxRangeM)
          return (
            <Polygon
              key={`fov-${sm.id}`}
              positions={arcPositions}
              pathOptions={{
                color: vc.fov_overlay_color,
                fillColor: vc.fov_overlay_color,
                weight: 1.5,
                opacity: vc.fov_fill_opacity + 0.25,
                fillOpacity: vc.fov_fill_opacity,
                dashArray: "4 3",
              }}
            />
          )
        })}

        {/* ── Presence-only sensors: ALWAYS show FOV when detecting (even if showFov is off) ── */}
        {/* These sensors have no distance info, so FOV illumination is the only way to show detection */}
        {sensorMarkers.filter(sm => sm.presenceOnly).map((sm) => {
          const arcPositions = buildFovArc(sm.sensorPos, sm.normalBearingDeg, sm.fovDeg, sm.maxRangeM)
          const isDetecting = sm.hasPresenceDetection
          const detState = (sm.detection as LiveDetection & { _state?: string })?._state ?? "live"
          
          // If not detecting, only show FOV outline if showFov is enabled
          if (!isDetecting && !showFov) return null
          
          const fovColor = isDetecting 
            ? (detState === "live" ? vc.detection_dot_live : vc.detection_dot_hold)
            : vc.fov_overlay_color
          const fovFillOpacity = isDetecting ? 0.35 : vc.fov_fill_opacity
          const fovStrokeOpacity = isDetecting ? 0.8 : vc.fov_fill_opacity + 0.25
          
          return (
            <Polygon
              key={`fov-presence-${sm.id}`}
              positions={arcPositions}
              pathOptions={{
                color: fovColor,
                fillColor: fovColor,
                weight: isDetecting ? 3 : 1.5,
                opacity: fovStrokeOpacity,
                fillOpacity: fovFillOpacity,
                dashArray: isDetecting ? undefined : "4 3",
                className: isDetecting && detState === "live" ? "detection-pulse" : "",
              }}
            />
          )
        })}

        {/* ── Grid overlay on zones (A-C columns, 1-3 rows) - follows polygon shape ── */}
        {showGrid && (zones ?? []).map((zone) => {
          if (!zone.polygon?.length || zone.polygon.length < 4) return null
          const { gridLines, cellLabels } = generateZoneGrid(zone.polygon as [number, number][])
          const gridColor = "#475569" // slate-600
          return (
            <React.Fragment key={`grid-${zone.id}`}>
              {/* Grid lines (follow polygon orientation) */}
              {gridLines.map((line, i) => (
                <Polyline
                  key={`gridline-${zone.id}-${i}`}
                  positions={line}
                  pathOptions={{ color: gridColor, weight: 1.5, opacity: 0.6 }}
                />
              ))}
              {/* Cell labels (A1, B1, etc.) at center of each cell */}
              {cellLabels.map((cell) => RL && leafletL ? (
                <RL.Marker
                  key={`cell-${zone.id}-${cell.label}`}
                  position={[cell.lat, cell.lon]}
                  icon={leafletL.divIcon({
                    className: "",
                    html: `<div style="font-size:10px;font-weight:600;color:#374151;background:rgba(255,255,255,0.85);padding:1px 3px;border-radius:2px;box-shadow:0 1px 2px rgba(0,0,0,0.15);pointer-events:none">${cell.label}</div>`,
                    iconSize: [20, 14],
                    iconAnchor: [10, 7],
                  })}
                />
              ) : null)}
            </React.Fragment>
          )
        })}

        {/* Zone editing overlay is now handled by native Leaflet markers in useEffect above */}

        {/* ── Canvas heatmap overlay (rendered outside React tree into Leaflet pane) ── */}

        {/* ── Highlighted edges for sensor placement mode (only matching facade clickable) ── */}
        {sensorPlaceMode && onSensorPlace && zones.map((zone) => {
          if (!zone.polygon?.length || zone.polygon.length < 3) return null
          // Use groupSidesByBearing for consistency with the displayed labels
          const { segmentToGroup: seg2group } = groupSidesByBearing(zone.polygon as [number, number][])
          const selectedSide = sensorPlaceMode.side // Capture in variable
          return zone.polygon.map((pt: [number, number], idx: number) => {
            const nextPt = zone.polygon[(idx + 1) % zone.polygon.length]
            const facadeLetter = seg2group[idx] ?? String.fromCharCode(65 + idx)
            // Use segment index (A, B, C...) as side identifier for precise positioning
            const segmentKey = String.fromCharCode(65 + idx)
            
            // Only render clickable edges matching the selected facade
            const isMatchingFacade = !selectedSide || facadeLetter === selectedSide
            
            // Non-matching facades: show dimmed, non-clickable
            if (!isMatchingFacade) {
              return (
                <Polyline
                  key={`place-edge-dim-${zone.id}-${idx}`}
                  positions={[pt, nextPt]}
                  pathOptions={{
                    color: vc.fov_overlay_color,
                    weight: 2,
                    opacity: 0.2,
                    dashArray: "4 4",
                  }}
                />
              )
            }
            
            // Matching facades: highlighted and clickable
            return (
              <Polyline
                key={`place-edge-${zone.id}-${idx}`}
                positions={[pt, nextPt]}
                pathOptions={{
                  color: "#22d3ee",
                  weight: 8,
                  opacity: 0.9,
                  className: "sensor-place-side cursor-pointer",
                }}
                eventHandlers={{
                  click: (e: L.LeafletMouseEvent) => {
                    e.originalEvent?.stopPropagation?.()
                    // Calculate position along this specific segment (t parameter 0-1)
                    const clickLat = e.latlng.lat
                    const clickLng = e.latlng.lng
                    const dx = nextPt[1] - pt[1]
                    const dy = nextPt[0] - pt[0]
                    const len2 = dx * dx + dy * dy
                    if (len2 === 0) return
                    let t = ((clickLng - pt[1]) * dx + (clickLat - pt[0]) * dy) / len2
                    t = Math.max(0.02, Math.min(0.98, t))
                    // Pass segment key (A, B, C...) for precise positioning on this specific segment
                    onSensorPlace(zone.id, segmentKey, t)
                  }
                }}
              />
            )
          })
        })}

        {/* ── Side labels with distance on saved zones - rotated parallel to edge ── */}
        {(zones ?? []).map((zone) => {
          // Compute bearing-based grouping so colinear segments share the same facade letter
          const { segmentToGroup: seg2group } = zone.polygon?.length >= 3 ? groupSidesByBearing(zone.polygon) : { segmentToGroup: [] }
          return zone.polygon?.length >= 2 && RL && leafletL
            ? zone.polygon.map((pt, idx) => {
                const nextIdx = (idx + 1) % zone.polygon.length
                const next = zone.polygon[nextIdx]
                const mLat = (pt[0] + next[0]) / 2
                const mLon = (pt[1] + next[1]) / 2
                // Use grouped facade letter (e.g. two colinear segments both get "D")
                const groupKey = seg2group[idx] ?? String.fromCharCode(65 + idx)
                const segKey = String.fromCharCode(65 + idx)
                const sideLabel = zone.sides?.[segKey] ?? groupKey
                const displayLabel = sideLabel || groupKey
                const dist = haversineM(pt[0], pt[1], next[0], next[1])
                // Compute screen-space angle of the edge for CSS rotation
                // Geographic bearing: 0=north(up), 90=east(right), 180=south(down)
                // CSS rotate: 0=horizontal(right), 90=down, -90=up
                // Conversion: cssAngle = geoBearing - 90
                const dLon = (next[1] - pt[1]) * Math.PI / 180
                const y = Math.sin(dLon) * Math.cos(next[0] * Math.PI / 180)
                const x = Math.cos(pt[0] * Math.PI / 180) * Math.sin(next[0] * Math.PI / 180) -
                          Math.sin(pt[0] * Math.PI / 180) * Math.cos(next[0] * Math.PI / 180) * Math.cos(dLon)
                const geoBearing = Math.atan2(y, x) * 180 / Math.PI
                let angleDeg = geoBearing - 90
                // Keep text readable (not upside down): normalize to -90..+90
                if (angleDeg > 90) angleDeg -= 180
                if (angleDeg < -90) angleDeg += 180
                const text = `${displayLabel} (${fmtDist(dist)})`
                const SideMarker = RL.Marker
                const icon = leafletL.divIcon({
                  className: "",
                  html: `<div style="
                    transform: translate(-50%, -50%) rotate(${angleDeg.toFixed(1)}deg);
                    white-space: nowrap;
                    font-size: 9px;
                    font-weight: 700;
                    color: ${zone.color};
                    background: rgba(255,255,255,0.92);
                    padding: 1px 5px;
                    border-radius: 3px;
                    border: 1px solid ${zone.color};
                    text-align: center;
                    pointer-events: none;
                    width: fit-content;
                  ">${text}</div>`,
                  iconSize: [0, 0],
                  iconAnchor: [0, 0],
                })
                return (
                  <SideMarker
                    key={`side-${zone.id}-${idx}`}
                    position={[mLat, mLon]}
                    icon={icon}
                    pane="label-pane"
                    interactive={false}
                  />
                )
              })
            : null
        })}

        {/* ── Zone area label (always visible) ── */}
        {(zones ?? []).map((zone) => {
          if (!zone.polygon || zone.polygon.length < 3) return null
          const centroid = zoneCentroids[zone.id]
          if (!centroid) return null
          const area = polygonAreaM2(zone.polygon)
          return (
            <CircleMarker
              key={`area-${zone.id}`}
              center={centroid}
              radius={0}
              pane="label-pane"
              pathOptions={{ opacity: 0, fillOpacity: 0 }}
            >
              <Tooltip permanent direction="bottom" offset={[0, 12]} >
                <span style={{
                  fontSize: 8, fontWeight: 600, color: "#666",
                  background: "rgba(255,255,255,0.88)", padding: "1px 4px",
                  borderRadius: 2,
                }}>
                  {area < 1 ? `${Math.round(area * 10000)}cm2` : `${area.toFixed(1)}m2`}
                </span>
              </Tooltip>
            </CircleMarker>
          )
        })}

        {/* ─��� Sensor position markers (triangles on the side) ── */}
        {sensorMarkers.map((sm) => (
          <CircleMarker
            key={`sensor-${sm.id}`}
            center={sm.sensorPos}
            radius={5}
            pane="label-pane"
            pathOptions={{
              color: sm.zoneColor,
              fillColor: sm.zoneColor,
              fillOpacity: 1,
              weight: 2,
            }}
          >
            <Tooltip permanent direction="bottom" offset={[0, 8]} >
              <span style={{
                fontSize: 9, fontWeight: 700, color: sm.zoneColor,
                background: "rgba(255,255,255,0.92)", padding: "1px 4px",
                borderRadius: 3, border: `1px solid ${sm.zoneColor}`,
              }}>
                TX [{sm.side}]
              </span>
            </Tooltip>
          </CircleMarker>
        ))}

        {/* ── Detection projection lines + points ── */}
        {/* When estimatePosition is on, show dashed lines to individual sensors but use a single averaged marker */}
        {sensorMarkers.filter(sm => sm.detectionPos).map((sm) => {
          const state = (sm.detection as LiveDetection & { _state?: string })?._state ?? "live"
          const color = state === "live" ? vc.detection_dot_live : vc.detection_dot_hold
          const opacity = state === "fading" ? 0.25 : state === "hold" ? 0.6 : 0.8
          return (
            <Polyline
              key={`det-line-${sm.id}`}
              pane="detection-pane"
              positions={estimatePosition && estimatedPosition
                ? [sm.sensorPos, [estimatedPosition.lat, estimatedPosition.lon]]
                : [sm.sensorPos, sm.detectionPos!]}
              pathOptions={{
                color: estimatePosition ? vc.estimated_pos_color : color,
                weight: 2,
                dashArray: "4 3",
                opacity: estimatePosition ? 0.5 : opacity,
              }}
            />
          )
        })}

        {/* Estimated position mode: single averaged marker */}
        {estimatePosition && estimatedPosition && (
          <CircleMarker
            key="estimated-pos"
            pane="detection-pane"
            center={[estimatedPosition.lat, estimatedPosition.lon]}
            radius={10}
            pathOptions={{
              color: vc.estimated_pos_color,
              fillColor: vc.estimated_pos_color,
              fillOpacity: 0.7,
              weight: 3,
              opacity: 0.9,
              className: "detection-pulse",
            }}
          >
            <Tooltip permanent direction="top" offset={[0, -12]}>
              <span style={{
                fontSize: 10, fontWeight: 700, color: vc.estimated_pos_color,
                background: "rgba(255,255,255,0.95)", padding: "2px 6px",
                borderRadius: 3, border: `1px solid ${vc.estimated_pos_color}55`,
              }}>
                {`~${estimatedPosition.avgDist}cm (${estimatedPosition.count} TX)`}
              </span>
            </Tooltip>
          </CircleMarker>
        )}

        {/* Individual sensor detection points (hidden when estimatePosition is on) */}
        {!estimatePosition && sensorMarkers.filter(sm => sm.detectionPos).map((sm) => {
          const state = (sm.detection as LiveDetection & { _state?: string })?._state ?? "live"
          const isLive = state === "live"
          const isFading = state === "fading"
          const color = isLive ? vc.detection_dot_live : vc.detection_dot_hold
          return (
            <CircleMarker
              key={`det-pt-${sm.id}`}
              pane="detection-pane"
              center={sm.detectionPos!}
              radius={isLive ? 8 : 6}
              pathOptions={{
                color,
                fillColor: color,
                fillOpacity: isFading ? 0.15 : isLive ? 0.7 : 0.4,
                weight: 2,
                opacity: isFading ? 0.25 : 0.8,
                className: isLive ? "detection-pulse" : "",
              }}
            >
              <Tooltip permanent direction="top" offset={[0, -10]}>
                <span style={{
                  fontSize: 10, fontWeight: 700, color,
                  opacity: isFading ? 0.35 : 1,
                  background: "rgba(255,255,255,0.92)", padding: "1px 5px",
                  borderRadius: 3, border: `1px solid ${color}55`,
                }}>
                  {sm.presenceOnly 
                    ? `Presence${!isLive ? " (last)" : ""}`
                    : `${sm.detection!.distance}cm ${sm.detection!.direction === "G" ? "G" : sm.detection!.direction === "D" ? "D" : "C"}${!isLive ? " (last)" : ""}`
                  }
                </span>
              </Tooltip>
            </CircleMarker>
          )
        })}

        {/* ── Fallback: zone-level detection pulse if no sensor is placed ── */}
        {Object.entries(effectiveDetections).map(([zoneId, det]) => {
          // Skip if sensor markers already cover this zone
          if (sensorMarkers.some(sm => sm.detection && zones.find(z => z.id === zoneId)?.devices.includes(sm.id))) return null
          const centroid = zoneCentroids[zoneId]
          if (!centroid || !det) return null
          const fbColor = det._state === "live" ? vc.detection_dot_live : vc.detection_dot_hold
          const fbFading = det._state === "fading"
          return (
            <CircleMarker
              key={`det-fallback-${zoneId}`}
              center={centroid}
              radius={8}
              pathOptions={{
                color: fbColor, fillColor: fbColor,
                fillOpacity: fbFading ? 0.15 : 0.5, weight: 2,
                opacity: fbFading ? 0.3 : 0.8,
                className: det._state === "live" ? "detection-pulse" : "",
              }}
            />
          )
        })}

        {/* ── Drawing polyline with measurements ��─ */}
        {drawPoints.length > 0 && (
          <>
            <Polyline
              positions={drawPoints.length >= 3 ? [...drawPoints, drawPoints[0]] : drawPoints}
              pathOptions={{ color: "#0891b2", weight: 2, dashArray: "6 4" }}
            />
            {drawPoints.map((pt, i) => {
              const nextIdx = (i + 1) % drawPoints.length
              if (i === drawPoints.length - 1 && drawPoints.length < 3) return null
              const next = drawPoints[nextIdx]
              const mLat = (pt[0] + next[0]) / 2
              const mLon = (pt[1] + next[1]) / 2
              const dist = haversineM(pt[0], pt[1], next[0], next[1])
              return (
                <CircleMarker key={`side-label-${i}`} center={[mLat, mLon]} radius={0} pathOptions={{ opacity: 0, fillOpacity: 0 }}>
                  <Tooltip permanent direction="center">
                    <span style={{
                      fontSize: 10, fontWeight: 700, color: "#0891b2",
                      background: "rgba(255,255,255,0.95)", padding: "1px 6px",
                      borderRadius: 3, border: "1px solid #0891b2",
                    }}>
                      {String.fromCharCode(65 + i)}: {fmtDist(dist)}
                    </span>
                  </Tooltip>
                </CircleMarker>
              )
            })}
            {/* Total area during drawing */}
            {drawPoints.length >= 3 && (() => {
              const area = polygonAreaM2(drawPoints)
              const perim = polygonPerimeterM(drawPoints)
              const cLat = drawPoints.reduce((s, p) => s + p[0], 0) / drawPoints.length
              const cLon = drawPoints.reduce((s, p) => s + p[1], 0) / drawPoints.length
              return (
                <CircleMarker center={[cLat, cLon]} radius={0} pathOptions={{ opacity: 0, fillOpacity: 0 }}>
                  <Tooltip permanent direction="center">
                    <span style={{
                      fontSize: 10, fontWeight: 700, color: "#0891b2",
                      background: "rgba(255,255,255,0.95)", padding: "2px 6px",
                      borderRadius: 3, border: "1px solid #0891b2",
                    }}>
                      {area < 1 ? `${Math.round(area * 10000)}cm2` : `${area.toFixed(1)}m2`} | P: {fmtDist(perim)}
                    </span>
                  </Tooltip>
                </CircleMarker>
              )
            })()}
          </>
        )}

        {/* Drawing vertices - draggable */}
        {drawPoints.map((pt, i) => {
          if (!RL || !leafletL) return null
          const DragMarker = RL.Marker
          const drawVertexIcon = leafletL.divIcon({
            className: "",
            html: `<div style="width:18px;height:18px;background:#0891b2;border:2px solid white;border-radius:50%;cursor:grab;box-shadow:0 1px 4px rgba(0,0,0,0.3);display:flex;align-items:center;justify-content:center;color:white;font-size:8px;font-weight:700">${i + 1}</div>`,
            iconSize: [18, 18],
            iconAnchor: [9, 9],
          })
          return (
            <DragMarker
              key={`vertex-${i}`}
              position={pt}
              icon={drawVertexIcon}
              draggable={true}
              eventHandlers={{
                dragend: (e: { target: { getLatLng: () => { lat: number; lng: number } } }) => {
                  dragSuppressRef.current = true
                  const pos = e.target.getLatLng()
                  setDrawPoints((prev) => {
                    const next = [...prev]
                    next[i] = [pos.lat, pos.lng]
                    return next
                  })
                  // Reset suppress after a short delay in case click never fires
                  setTimeout(() => { dragSuppressRef.current = false }, 300)
                },
              }}
            >
              <Tooltip permanent direction="top" offset={[0, -12]}>
                <span style={{ fontSize: 9, fontWeight: 600, color: "#0891b2" }}>P{i + 1}</span>
              </Tooltip>
            </DragMarker>
          )
        })}

        {/* ── Target tracks ──
            The trail is the tactical payload here: a single dot tells you something is there,
            a trail tells you where it came from and where it is heading. */}
        {shownTracks.map((tr) => {
          const posLL = toLatLon([tr.x, tr.y])
          const trailLL = tr.trail.map((p) => toLatLon([p.x, p.y]))
          const speed = trackSpeed(tr)
          const heading = trackHeading(tr)
          const stale = Date.now() - tr.lastUpdate > 2000
          const color = stale ? vc.detection_dot_hold : vc.detection_dot_live
          return (
            <React.Fragment key={`track-${tr.id}`}>
              {trailLL.length > 1 && (
                <Polyline
                  positions={trailLL}
                  pathOptions={{ color, weight: 2, opacity: stale ? 0.35 : 0.65, dashArray: "4 3" }}
                />
              )}
              <CircleMarker
                center={posLL}
                radius={7}
                pathOptions={{ color, fillColor: color, fillOpacity: stale ? 0.3 : 0.7, weight: 2 }}
              >
                <Tooltip permanent direction="top" offset={[0, -8]}>
                  <span style={{ fontSize: 9, fontWeight: 700, color }}>
                    {tr.id}
                    {speed >= 0.15 ? ` ${speed.toFixed(1)}m/s` : " immobile"}
                    {heading !== null ? ` ${Math.round(heading)}deg` : ""}
                  </span>
                </Tooltip>
              </CircleMarker>
            </React.Fragment>
          )
        })}
      </MapContainer>

      {/* Canvas-based Gaussian heatmap overlay */}
      <HeatmapCanvas
        map={mapInstance}
        points={heatPoints}
        radiusMeters={heatmapRadius}
        opacity={0.85}
        enabled={heatmapMode && overlayMode === "heatmap" && heatPoints.length > 0}
        zonePolygons={zones.map(z => z.polygon)}
      />

      {/* Pinned images: hand-drawn plans, between the basemap and the vectors */}
      {overlayImageUrl && overlays.length > 0 && (
        <ImageOverlayLayer
          map={mapInstance}
          L={leafletL}
          overlays={overlays}
          imageUrl={overlayImageUrl}
          editingId={editingOverlayId}
          onCornersChange={onOverlayCornersChange}
        />
      )}
      {overlays.some((o) => o.kind === "sketch") && (
        <div className="absolute bottom-10 left-2 z-[500] rounded bg-card/90 backdrop-blur px-2 py-1 shadow-sm pointer-events-none">
          <span className="text-2xs text-warning">Croquis affiche -- non a l&apos;echelle</span>
        </div>
      )}

      {/* Bayesian occupancy grid overlay (alternative to the heatmap) */}
      <OccupancyCanvas
        map={mapInstance}
        grid={occupancyGrid}
        toLatLon={toLatLon}
        enabled={heatmapMode && overlayMode === "occupancy"}
        zonePolygons={zones.map(z => z.polygon)}
      />

      {/* Coords overlay */}
      <div className="absolute bottom-2 left-2 z-[500] rounded bg-card/90 backdrop-blur px-2 py-1 shadow-sm">
        <span className="font-mono text-xs text-foreground/70">
          {centerLat.toFixed(5)}, {centerLon.toFixed(5)} z{zoom}
        </span>
      </div>

      {/* Edit polygon toolbar - bottom center, above coords */}
      {editingZoneId && !drawingMode && localPoly && (() => {
        const area = polygonAreaM2(localPoly)
        const tools: { id: "move" | "add" | "delete"; label: string; icon: string; color: string }[] = [
          { id: "move", label: "Deplacer", icon: "M7 10l5-5 5 5M7 14l5 5 5-5", color: "#f59e0b" },
          { id: "add", label: "Ajouter", icon: "M12 5v14M5 12h14", color: "#22c55e" },
          { id: "delete", label: "Supprimer", icon: "M18 6L6 18M6 6l12 12", color: "#ef4444" },
        ]
        return (
          <div className="absolute bottom-10 left-1/2 -translate-x-1/2 z-[500] flex flex-col items-center gap-1.5">
            <div className="rounded-xl bg-card/95 backdrop-blur border border-amber-500/30 shadow-lg px-1.5 py-1 flex items-center gap-0.5">
              {tools.map((t) => (
                <button
                  key={t.id}
                  onClick={() => setEditTool(t.id)}
                  aria-pressed={editTool === t.id}
                  className={cn(
                    "flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all min-h-[44px]",
                    editTool === t.id
                      ? "text-white shadow-sm"
                      : "text-muted-foreground hover:text-foreground bg-transparent"
                  )}
                  style={editTool === t.id ? { background: t.color } : {}}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
                    stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <path d={t.icon} />
                  </svg>
                  {t.label}
                </button>
              ))}
              <div className="w-px h-5 bg-border/50 mx-0.5" />
              {/* Finishing an edit meant finding the pencil again in the side panel, with no
                  sign that the change was still unsaved. It belongs where the editing is. */}
              <button
                onClick={() => onStopEditing?.()}
                className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold min-h-[44px] bg-primary text-primary-foreground"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 6L9 17l-5-5" />
                </svg>
                Terminer
              </button>
              <span className="text-2xs font-mono text-amber-500/80 px-1">{localPoly.length}pts {area.toFixed(1)}m2</span>
            </div>
            <span className="rounded bg-card/90 px-2 py-0.5 text-2xs text-muted-foreground">
              {editTool === "move" ? "Glissez un point pour le deplacer"
                : editTool === "add" ? "Touchez un + sur une arete"
                : "Touchez un point pour le supprimer"}
            </span>
          </div>
        )
      })()}

      {/* Drawing toolbar */}
      {drawingMode && (
        <div className="absolute top-2 left-2 right-2 z-[500] flex flex-col gap-2">
          <div className="rounded-lg bg-card/95 backdrop-blur px-3 py-2 border border-cyan-600/40 shadow-lg">
            <span className="text-xs font-mono text-cyan-700 font-semibold">
              DRAW {drawPoints.length > 0 ? `-- ${drawPoints.length} pts` : "-- touchez pour placer les points"}
              {drawPoints.length >= 2 && (() => {
                let total = 0
                for (let i = 0; i < drawPoints.length - 1; i++) {
                  total += haversineM(drawPoints[i][0], drawPoints[i][1], drawPoints[i+1][0], drawPoints[i+1][1])
                }
                if (drawPoints.length >= 3) {
                  total += haversineM(drawPoints[drawPoints.length-1][0], drawPoints[drawPoints.length-1][1], drawPoints[0][0], drawPoints[0][1])
                }
                return ` | P: ${fmtDist(total)}`
              })()}
              {drawPoints.length >= 3 && (() => {
                const area = polygonAreaM2(drawPoints)
                return ` | ${area < 1 ? `${Math.round(area * 10000)}cm2` : `${area.toFixed(1)}m2`}`
              })()}
            </span>
          </div>
          {drawPoints.length > 0 && (
            <div className="flex items-center gap-2">
              <button onClick={undoLastPoint}
                className="rounded-lg bg-card/95 backdrop-blur px-4 py-2.5 text-xs font-medium text-foreground active:bg-muted border border-border shadow-sm transition-colors min-h-[44px]">
                Undo
              </button>
              <button onClick={cancelDrawing}
                className="rounded-lg bg-card/95 backdrop-blur px-4 py-2.5 text-xs font-medium text-destructive active:bg-destructive/10 border border-border shadow-sm transition-colors min-h-[44px]">
                Cancel
              </button>
              {drawPoints.length >= 3 && (
                <button onClick={finishDrawing}
                  className="rounded-lg bg-cyan-600 px-5 py-2.5 text-xs font-semibold text-white active:bg-cyan-500 shadow-lg transition-colors min-h-[44px] flex-1">
                  Validate ({drawPoints.length} pts)
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Sensor placement mode overlay */}
      {sensorPlaceMode && (
        <div className="absolute top-2 left-2 z-[500] rounded bg-cyan-950/90 backdrop-blur px-3 py-2 border border-cyan-500/40 shadow-lg max-w-xs">
          <p className="text-xs font-semibold text-cyan-300 font-mono">
            PLACE {sensorPlaceMode.deviceName}
          </p>
          <p className="text-xs text-cyan-200/70 mt-0.5">
            Click on side [{sensorPlaceMode.side}] to position the sensor.
          </p>
        </div>
      )}

      {/* Live detection count overlay */}
      {Object.keys(effectiveDetections).length > 0 && (() => {
        const liveCount = Object.values(effectiveDetections).filter(d => d._state === "live").length
        const staleCount = Object.values(effectiveDetections).filter(d => d._state !== "live").length
        return (
          <div className="absolute top-2 right-2 z-[500] flex gap-1.5">
            {liveCount > 0 && (
              <div className="rounded bg-green-600/90 backdrop-blur px-2.5 py-1.5 shadow-lg">
                <span className="text-xs font-mono font-bold text-white">
                  {liveCount} ACTIVE
                </span>
              </div>
            )}
            {staleCount > 0 && (
              <div className="rounded bg-amber-500/80 backdrop-blur px-2.5 py-1.5 shadow-lg">
                <span className="text-xs font-mono font-bold text-white">
                  {staleCount} LAST
                </span>
              </div>
            )}
          </div>
        )
      })()}

      {/* Heatmap controls and legend */}
      {heatmapMode && (
        <div className="absolute bottom-4 right-4 left-4 sm:left-auto z-[500] flex flex-col gap-2 rounded-lg bg-card/95 backdrop-blur px-3 py-2 border border-border shadow-lg sm:max-w-sm">
          {/* Collapsed, this is one line saying what is on screen. The panel describes the map;
              it should not be the thing covering it. */}
          <button
            onClick={() => setLegendOpen((v) => !v)}
            aria-expanded={legendOpen}
            className="flex items-center justify-between gap-2 min-h-[36px] text-xs font-semibold text-foreground"
          >
            <span className="flex items-center gap-1.5">
              {overlayMode === "heatmap" ? <Flame className="h-3.5 w-3.5 text-warning" /> : <Grid3X3 className="h-3.5 w-3.5 text-info" />}
              {overlayMode === "heatmap" ? "Heatmap" : "Grille d'occupation"}
              <span className="font-normal text-muted-foreground">
                {heatmapTimeFilter === "all" ? "tout" : heatmapTimeFilter}
              </span>
            </span>
            <ChevronDown className={cn("h-4 w-4 shrink-0 transition-transform", legendOpen && "rotate-180")} />
          </button>

          {legendOpen && (
          <>
          {/* Overlay picker: density of past detections vs probability of presence now */}
          <div className="flex flex-col gap-1.5">
            <p className="text-xs font-semibold text-foreground">Affichage</p>
            <div className="flex gap-1">
              <button
                onClick={() => setOverlayMode("heatmap")}
                className={cn(
                  "flex-1 rounded px-2 py-1 text-xs font-medium transition-colors",
                  overlayMode === "heatmap" ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground hover:bg-muted/70",
                )}
              >
                Heatmap
              </button>
              <button
                onClick={() => setOverlayMode("occupancy")}
                className={cn(
                  "flex-1 rounded px-2 py-1 text-xs font-medium transition-colors",
                  overlayMode === "occupancy" ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground hover:bg-muted/70",
                )}
              >
                Grille d&apos;occupation
              </button>
            </div>
            {overlayMode === "occupancy" && (
              <div className="flex flex-col gap-1 pt-1">
                <div className="flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-4 rounded-sm" style={{ background: "rgba(255,10,40,0.8)" }} />
                  <span className="text-xs text-muted-foreground">Presence probable</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-4 rounded-sm" style={{ background: "rgba(40,180,255,0.4)" }} />
                  <span className="text-xs text-muted-foreground">Zone balayee, vide</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="inline-block h-2.5 w-4 rounded-sm border border-border" style={{ background: "transparent" }} />
                  <span className="text-xs text-muted-foreground">Jamais observe</span>
                </div>
              </div>
            )}
          </div>

          {/* Radius slider */}
          {overlayMode === "heatmap" && (
          <div className="flex flex-col gap-1.5">
            <label className="text-xs font-semibold text-foreground">
              Blur Radius: {heatmapRadius.toFixed(1)}m
            </label>
            <input
              type="range"
              min="0.5"
              max="5"
              step="0.5"
              value={heatmapRadius}
              onChange={(e) => setHeatmapRadius(parseFloat(e.target.value))}
              className="w-full h-2 bg-muted rounded-lg appearance-none cursor-pointer accent-cyan-600"
            />
            <div className="text-xs text-muted-foreground flex justify-between">
              <span>0.5m</span>
              <span>5m</span>
            </div>
          </div>
          )}

          {/* Color legend (heatmap only -- the grid has its own three-state legend above) */}
          {overlayMode === "heatmap" && (
          <div className="flex flex-col gap-1">
            <p className="text-xs font-semibold text-foreground">Intensite</p>
            <div
              className="h-6 rounded-sm border border-border"
              style={{
                background: "linear-gradient(to right, #0369a1, #0d9488, #16a34a, #ca8a04, #dc2626)",
              }}
            />
            <div className="text-xs text-muted-foreground flex justify-between">
              <span>Faible</span>
              <span>Forte</span>
            </div>
          </div>
          )}

          {/* Time filter */}
          <div className="flex flex-col gap-1.5">
            <label className="text-xs font-semibold text-foreground">Periode</label>
            <div className="flex gap-1">
              <button
                onClick={() => setHeatmapTimeFilter("10m")}
                className={`text-xs px-2 py-1 rounded border transition-colors ${heatmapTimeFilter === "10m" ? "bg-cyan-600 text-white border-cyan-600" : "bg-muted border-border hover:bg-muted-foreground/20"}`}
              >
                10m
              </button>
              <button
                onClick={() => setHeatmapTimeFilter("1h")}
                className={`text-xs px-2 py-1 rounded border transition-colors ${heatmapTimeFilter === "1h" ? "bg-cyan-600 text-white border-cyan-600" : "bg-muted border-border hover:bg-muted-foreground/20"}`}
              >
                1h
              </button>
              <button
                onClick={() => setHeatmapTimeFilter("all")}
                className={`text-xs px-2 py-1 rounded border transition-colors ${heatmapTimeFilter === "all" ? "bg-cyan-600 text-white border-cyan-600" : "bg-muted border-border hover:bg-muted-foreground/20"}`}
              >
                Tout
              </button>
            </div>
          </div>
          </>
          )}
        </div>
      )}
    </div>
  )
}
