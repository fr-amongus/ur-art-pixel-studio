import { createFileRoute } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import { Download, Eraser, Trash2, Undo2, Redo2, MousePointer2, Globe2, LogIn, RefreshCw, PaintBucket, Replace, Pipette, Palette as PaletteIcon, X, Grid2X2, Plus } from 'lucide-react'
import { blink } from '@/blink/client'
import { BlinkClientBoundary } from '@/components/BlinkClientBoundary'
import type { PublicDrawingsRow } from '@/lib/db-types'

const palette = [
  '#f7f3ff', '#17151e', '#b8b3c8', '#726b83', '#f04f7a', '#ff7b54',
  '#ffc857', '#d6e84f', '#58d68d', '#42c6d6', '#5c8df6', '#a66cff',
]
const brushSizes = [1, 2, 4, 8]
const canvasPresets = [
  { label: '2 × 2', width: 2, height: 2 },
  { label: '256 × 256', width: 256, height: 256 },
  { label: '512 × 512', width: 512, height: 512 },
  { label: '1152 × 1000', width: 1152, height: 1000 },
]

type Point = { x: number; y: number }
type DrawPoint = Point & { pressure: number; breakBefore?: boolean }
type Stroke = { points: DrawPoint[]; color: string; size: number; erase: boolean }
type CanvasAction = { points: DrawPoint[]; color: string; size: number; erase: boolean } | { kind: 'fill'; x: number; y: number; color: string; tolerance: number } | { kind: 'replace'; from: string; to: string | null; tolerance: number }
const HISTORY_LIMIT = 50

function drawPixelSegment(ctx: CanvasRenderingContext2D, from: DrawPoint, to: DrawPoint, stroke: Stroke) {
  ctx.save()
  ctx.globalCompositeOperation = stroke.erase ? 'destination-out' : 'source-over'
  ctx.fillStyle = stroke.color
  const diameter = Math.max(1, Math.round(stroke.size * ((from.pressure + to.pressure) / 2)))
  const dx = to.x - from.x
  const dy = to.y - from.y
  const steps = Math.max(Math.abs(dx), Math.abs(dy), 1)
  ctx.beginPath()
  for (let step = 0; step <= steps; step++) {
    ctx.rect(Math.round(from.x + dx * step / steps), Math.round(from.y + dy * step / steps), diameter, diameter)
  }
  ctx.fill()
  ctx.restore()
}

function scaleActions(actions: CanvasAction[], scaleX: number, scaleY: number, width: number, height: number, maxBrushSize: number) {
  return actions.map((action) => {
    if ('kind' in action) {
      return action.kind === 'fill'
        ? { ...action, x: Math.max(0, Math.min(width - 1, Math.floor(action.x * scaleX))), y: Math.max(0, Math.min(height - 1, Math.floor(action.y * scaleY))) }
        : action
    }
    return {
      ...action,
      size: Math.min(maxBrushSize, Math.max(1, action.size * Math.min(scaleX, scaleY))),
      points: action.points.map((point) => ({
        x: Math.max(0, Math.min(width - 1, Math.round(point.x * scaleX))),
        y: Math.max(0, Math.min(height - 1, Math.round(point.y * scaleY))),
        pressure: point.pressure ?? 0.5,
        breakBefore: point.breakBefore,
      })),
    }
  })
}

function parseHex(value: string): [number, number, number] | null {
  const raw = value.trim().replace(/^#/, '')
  const full = raw.length === 3 ? [...raw].map((part) => part + part).join('') : raw
  if (!/^[a-fA-F0-9]{6}$/.test(full)) return null
  return [Number.parseInt(full.slice(0, 2), 16), Number.parseInt(full.slice(2, 4), 16), Number.parseInt(full.slice(4, 6), 16)]
}

function colorChannels(value: string): [number, number, number] {
  return parseHex(value) ?? [0, 0, 0]
}

function toHex(channels: number[]) {
  return `#${channels.map((channel) => Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, '0')).join('')}`
}

function matchesColor(data: Uint8ClampedArray, offset: number, target: number[], tolerance: number) {
  return Math.abs(data[offset] - target[0]) <= tolerance && Math.abs(data[offset + 1] - target[1]) <= tolerance && Math.abs(data[offset + 2] - target[2]) <= tolerance && Math.abs(data[offset + 3] - target[3]) <= tolerance
}

function applyFill(ctx: CanvasRenderingContext2D, x: number, y: number, color: string, tolerance: number) {
  const { width, height } = ctx.canvas
  const total = width * height
  if (total > 8_000_000) return -1
  const image = ctx.getImageData(0, 0, width, height)
  const data = image.data
  const startX = Math.max(0, Math.min(width - 1, Math.floor(x)))
  const startY = Math.max(0, Math.min(height - 1, Math.floor(y)))
  const start = (startY * width + startX) * 4
  const target = [data[start], data[start + 1], data[start + 2], data[start + 3]]
  const rgb = parseHex(color)
  if (!rgb) return 0
  const replacement = [...rgb, 255]
  if (target.every((channel, index) => channel === replacement[index])) return 0
  const visited = new Uint8Array(Math.ceil(total / 8))
  const queue = new Uint32Array(total)
  const isVisited = (pixel: number) => (visited[pixel >> 3] & (1 << (pixel & 7))) !== 0
  const visit = (pixel: number) => { visited[pixel >> 3] |= 1 << (pixel & 7) }
  let head = 0
  let tail = 0
  const enqueue = (pixel: number) => {
    const offset = pixel * 4
    if (isVisited(pixel) || !matchesColor(data, offset, target, tolerance)) return
    visit(pixel)
    data[offset] = replacement[0]; data[offset + 1] = replacement[1]; data[offset + 2] = replacement[2]; data[offset + 3] = 255
    queue[tail++] = pixel
  }
  enqueue(startY * width + startX)
  while (head < tail) {
    const pixel = queue[head++]
    const px = pixel % width
    if (px > 0) enqueue(pixel - 1)
    if (px + 1 < width) enqueue(pixel + 1)
    if (pixel >= width) enqueue(pixel - width)
    if (pixel + width < total) enqueue(pixel + width)
  }
  ctx.putImageData(image, 0, 0)
  return tail
}

function applyReplacement(ctx: CanvasRenderingContext2D, from: string, to: string | null, tolerance: number) {
  if (ctx.canvas.width * ctx.canvas.height > 8_000_000) return -1
  const targetRgb = parseHex(from)
  const replacementRgb = to ? parseHex(to) : null
  if (!targetRgb || (to && !replacementRgb)) return 0
  const image = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height)
  const data = image.data
  const target = [...targetRgb, 255]
  let count = 0
  for (let offset = 0; offset < data.length; offset += 4) {
    if (!matchesColor(data, offset, target, tolerance)) continue
    if (replacementRgb) {
      data[offset] = replacementRgb[0]; data[offset + 1] = replacementRgb[1]; data[offset + 2] = replacementRgb[2]; data[offset + 3] = 255
    } else {
      data[offset] = 0; data[offset + 1] = 0; data[offset + 2] = 0; data[offset + 3] = 0
    }
    count++
  }
  ctx.putImageData(image, 0, 0)
  return count
}

export const Route = createFileRoute('/')({
  head: () => ({
    meta: [
      { title: 'Ur Art · Pixel Studio' },
      { name: 'description', content: 'A tactile pixel-art studio for quick sketches, notes, and tiny worlds.' },
    ],
  }),
  component: () => <BlinkClientBoundary fallback={<div className="min-h-dvh bg-background" />}><UrArtStudio /></BlinkClientBoundary>,
})

function UrArtStudio() {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const boardRef = useRef<HTMLDivElement>(null)
  const [color, setColor] = useState('#17151e')
  const [size, setSize] = useState(4)
  const [canvasWidth, setCanvasWidth] = useState(1152)
  const [canvasHeight, setCanvasHeight] = useState(1000)
  const [draftWidth, setDraftWidth] = useState('1152')
  const [draftHeight, setDraftHeight] = useState('1000')
  const [tool, setTool] = useState<'draw' | 'erase' | 'fill' | 'eyedropper'>('draw')
  const [showPixelGrid, setShowPixelGrid] = useState(false)
  const [fromColor, setFromColor] = useState('#5c8df6')
  const [toColor, setToColor] = useState('#58d68d')
  const [replaceMask, setReplaceMask] = useState(false)
  const [tolerance, setTolerance] = useState(0)
  const [strokes, setStrokes] = useState<CanvasAction[]>([])
  const [history, setHistory] = useState<CanvasAction[][]>([])
  const [redoStack, setRedoStack] = useState<CanvasAction[][]>([])
  const [savedColors, setSavedColors] = useState<string[]>(() => {
    try {
      const stored = JSON.parse(window.localStorage.getItem('ur-art-saved-palette') ?? '[]')
      return Array.isArray(stored) ? stored.filter((value): value is string => typeof value === 'string' && parseHex(value) !== null).slice(0, 48) : []
    } catch { return [] }
  })
  const historyRef = useRef<CanvasAction[][]>([])
  const redoStackRef = useRef<CanvasAction[][]>([])
  const drawingRef = useRef(false)
  const activeStrokeRef = useRef<Stroke | null>(null)
  const activePointsRef = useRef<DrawPoint[]>([])
  const lastPointRef = useRef<DrawPoint | null>(null)
  const strokesRef = useRef<CanvasAction[]>([])
  const [status, setStatus] = useState('Canvas ready')
  const [exportName, setExportName] = useState('ur-art')
  const [exportFormat, setExportFormat] = useState<'png' | 'jpeg' | 'webp'>('png')
  const [user, setUser] = useState<{ id: string } | null>(null)
  const [authLoading, setAuthLoading] = useState(true)
  const [gallery, setGallery] = useState<PublicDrawingsRow[]>([])
  const [galleryLoading, setGalleryLoading] = useState(true)
  const [publishing, setPublishing] = useState(false)

  useEffect(() => {
    const unsubscribe = blink.auth.onAuthStateChanged((state) => {
      setUser(state.user ? { id: state.user.id } : null)
      if (!state.isLoading) setAuthLoading(false)
    })
    return unsubscribe
  }, [])

  const drawingsTable = useMemo(() => blink.db.table<PublicDrawingsRow>('public_drawings'), [])

  const loadGallery = useCallback(async () => {
    try {
      const rows = await drawingsTable.list({
        where: { isPublic: '1' },
        orderBy: { createdAt: 'desc' },
        limit: 24,
      })
      setGallery(rows.filter((drawing) => drawing.isPublic === true || Number(drawing.isPublic) > 0))
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to load gallery')
    } finally {
      setGalleryLoading(false)
    }
  }, [drawingsTable])

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadGallery() }, 0)
    return () => window.clearTimeout(timer)
  }, [loadGallery])

  useEffect(() => { strokesRef.current = strokes }, [strokes])

  useEffect(() => {
    try { window.localStorage.setItem('ur-art-saved-palette', JSON.stringify(savedColors)) } catch { /* Palette remains available for this session. */ }
  }, [savedColors])

  const refreshSavedColors = () => {
    const ctx = canvasRef.current?.getContext('2d', { willReadFrequently: true })
    if (!ctx || ctx.canvas.width * ctx.canvas.height > 8_000_000) return
    const { data } = ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height)
    const colors = new Set<string>()
    for (let index = 0; index < data.length && colors.size < 48; index += 4) {
      if (data[index + 3] === 0) continue
      colors.add(toHex([data[index], data[index + 1], data[index + 2]]))
    }
    setSavedColors([...colors])
  }

  const commitAction = (action: CanvasAction) => {
    const current = strokesRef.current
    const nextHistory = [...historyRef.current, current].slice(-HISTORY_LIMIT)
    const nextStrokes = [...current, action]
    historyRef.current = nextHistory
    redoStackRef.current = []
    strokesRef.current = nextStrokes
    setHistory(nextHistory)
    setRedoStack([])
    setStrokes(nextStrokes)
  }

  const getPoint = (event: PointerEvent | ReactPointerEvent<HTMLCanvasElement>, rect = canvasRef.current!.getBoundingClientRect()): DrawPoint => {
    const canvas = canvasRef.current!
    return {
      x: Math.max(0, Math.min(canvas.width - 1, Math.floor((event.clientX - rect.left) * (canvas.width / rect.width)))),
      y: Math.max(0, Math.min(canvas.height - 1, Math.floor((event.clientY - rect.top) * (canvas.height / rect.height)))),
      pressure: event.pointerType === 'mouse' ? 0.5 : Math.max(0.1, event.pressure || 0.5),
    }
  }

  const redraw = (nextStrokes: CanvasAction[]) => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.imageSmoothingEnabled = false
    for (const action of nextStrokes) {
      if ('kind' in action) {
        if (action.kind === 'fill') applyFill(ctx, action.x, action.y, action.color, action.tolerance)
        else applyReplacement(ctx, action.from, action.to, action.tolerance)
        continue
      }
      if (!action.points.length) continue
      const first = action.points[0]
      drawPixelSegment(ctx, first, first, action)
      for (let index = 1; index < action.points.length; index++) {
        const point = action.points[index]
        if (point.breakBefore) drawPixelSegment(ctx, point, point, action)
        else drawPixelSegment(ctx, action.points[index - 1], point, action)
      }
    }
  }

  const startDrawing = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (event.button !== 0 || drawingRef.current) return
    const point = getPoint(event)
    if (tool === 'fill') {
      const ctx = canvasRef.current?.getContext('2d')
      if (!ctx) return
      const count = applyFill(ctx, point.x, point.y, color, tolerance)
      if (count < 0) { setStatus('Bucket fill is limited to canvases below 8 million pixels'); return }
      if (!count) { setStatus('No connected pixels to fill'); return }
      commitAction({ kind: 'fill', x: point.x, y: point.y, color, tolerance })
      refreshSavedColors()
      setStatus(`Filled ${count.toLocaleString()} connected pixels`)
      return
    }
    if (tool === 'eyedropper') {
      const ctx = event.currentTarget.getContext('2d', { willReadFrequently: true })
      if (!ctx) return
      const sample = ctx.getImageData(point.x, point.y, 1, 1).data
      if (!sample[3]) { setStatus('That pixel is transparent'); return }
      const picked = toHex([sample[0], sample[1], sample[2]])
      setColor(picked)
      setTool('draw')
      setStatus(`Picked ${picked}`)
      return
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    const first = getPoint(event)
    const nextStroke: Stroke = { points: [first], color, size, erase: tool === 'erase' }
    activeStrokeRef.current = nextStroke
    const ctx = event.currentTarget.getContext('2d')
    if (ctx) drawPixelSegment(ctx, first, first, nextStroke)
    activePointsRef.current = [first]
    lastPointRef.current = first
    drawingRef.current = true
    const nextHistory = [...historyRef.current, strokesRef.current].slice(-HISTORY_LIMIT)
    const nextStrokes = [...strokesRef.current, nextStroke]
    historyRef.current = nextHistory
    redoStackRef.current = []
    strokesRef.current = nextStrokes
    setHistory(nextHistory)
    setRedoStack([])
    setStrokes(nextStrokes)
  }

  const draw = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return
    const nativeEvent = event.nativeEvent
    const samples = typeof nativeEvent.getCoalescedEvents === 'function' ? nativeEvent.getCoalescedEvents() : [nativeEvent]
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!ctx) return
    const currentStroke = activeStrokeRef.current
    if (!currentStroke) return
    const rect = canvas!.getBoundingClientRect()
    for (const sample of samples) {
      if (sample.clientX < rect.left || sample.clientX > rect.right || sample.clientY < rect.top || sample.clientY > rect.bottom) {
        lastPointRef.current = null
        continue
      }
      const nextPoint = getPoint(sample, rect)
      const previous = lastPointRef.current
      if (!previous) {
        const resumedPoint = { ...nextPoint, breakBefore: activePointsRef.current.length > 0 }
        drawPixelSegment(ctx, resumedPoint, resumedPoint, currentStroke)
        activePointsRef.current.push(resumedPoint)
        lastPointRef.current = resumedPoint
        continue
      }
      drawPixelSegment(ctx, previous, nextPoint, currentStroke)
      activePointsRef.current.push(nextPoint)
      lastPointRef.current = nextPoint
    }
  }

  const finishDrawing = (event?: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return
    const completedStroke = activeStrokeRef.current
    if (event?.type === 'pointercancel' || event?.type === 'lostpointercapture') {
      const previous = historyRef.current[historyRef.current.length - 1] ?? []
      historyRef.current = historyRef.current.slice(0, -1)
      strokesRef.current = previous
      setHistory(historyRef.current)
      setStrokes(previous)
      redraw(previous)
      drawingRef.current = false
      activeStrokeRef.current = null
      activePointsRef.current = []
      lastPointRef.current = null
      setStatus('Touch cancelled; incomplete mark removed')
      return
    }
    const canvas = canvasRef.current
    const rect = canvas?.getBoundingClientRect()
    if (event?.type === 'pointerup' && lastPointRef.current && rect && event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom) {
      const finalPoint = getPoint(event, rect)
      const ctx = canvasRef.current?.getContext('2d')
      if (ctx && completedStroke) drawPixelSegment(ctx, lastPointRef.current, finalPoint, completedStroke)
      activePointsRef.current.push(finalPoint)
    }
    drawingRef.current = false
    const points = activePointsRef.current
    if (completedStroke) {
      const nextStrokes = [...strokesRef.current.slice(0, -1), { ...completedStroke, points }]
      strokesRef.current = nextStrokes
      setStrokes(nextStrokes)
    }
    activeStrokeRef.current = null
    activePointsRef.current = []
    lastPointRef.current = null
    if (completedStroke) setStatus(completedStroke.erase ? 'Erased a mark' : 'Added a mark')
    if (completedStroke) refreshSavedColors()
  }

  const replaceColors = () => {
    if (!parseHex(fromColor) || (!replaceMask && !parseHex(toColor))) { setStatus('Enter a valid hex value, for example #000000'); return }
    const ctx = canvasRef.current?.getContext('2d')
    if (!ctx) return
    const to = replaceMask ? null : toColor
    const count = applyReplacement(ctx, fromColor, to, tolerance)
    if (count < 0) { setStatus('Color replacement is limited to canvases below 8 million pixels'); return }
    if (!count) { setStatus(`No pixels match ${fromColor}`); return }
    commitAction({ kind: 'replace', from: fromColor, to, tolerance })
    refreshSavedColors()
    setStatus(`Replaced ${count.toLocaleString()} pixels`)
  }

  const updateColorChannel = (index: number, value: number) => {
    const channels = colorChannels(color)
    channels[index] = value
    setColor(toHex(channels))
    setTool('draw')
  }

  const undo = useCallback(() => {
    const currentHistory = historyRef.current
    if (!currentHistory.length) return
    const previous = currentHistory[currentHistory.length - 1]
    const nextRedo = [...redoStackRef.current, strokesRef.current].slice(-HISTORY_LIMIT)
    historyRef.current = currentHistory.slice(0, -1)
    redoStackRef.current = nextRedo
    setRedoStack(nextRedo)
    setHistory(historyRef.current)
    setStrokes(previous)
    strokesRef.current = previous
    redraw(previous)
    refreshSavedColors()
    setStatus('Undid last mark')
  }, [])

  const redo = useCallback(() => {
    const currentRedo = redoStackRef.current
    if (!currentRedo.length) return
    const next = currentRedo[currentRedo.length - 1]
    const nextHistory = [...historyRef.current, strokesRef.current].slice(-HISTORY_LIMIT)
    historyRef.current = nextHistory
    redoStackRef.current = currentRedo.slice(0, -1)
    setHistory(nextHistory)
    setRedoStack(redoStackRef.current)
    setStrokes(next)
    strokesRef.current = next
    redraw(next)
    refreshSavedColors()
    setStatus('Redid last mark')
  }, [])

  const clearCanvas = () => {
    const current = strokesRef.current
    if (!current.length) return
    const nextHistory = [...historyRef.current, current].slice(-HISTORY_LIMIT)
    historyRef.current = nextHistory
    setHistory(nextHistory)
    redoStackRef.current = []
    setRedoStack([])
    setStrokes([])
    strokesRef.current = []
    redraw([])
    setStatus('Canvas cleared; saved palette kept')
  }

  const download = () => {
    const canvas = canvasRef.current
    if (!canvas) return
    const safeName = exportName.trim().replace(/[^a-zA-Z0-9-_]/g, '-') || 'ur-art'
    const mimeType = `image/${exportFormat}`
    try {
      const exportCanvas = document.createElement('canvas')
      exportCanvas.width = canvas.width
      exportCanvas.height = canvas.height
      const exportContext = exportCanvas.getContext('2d')
      if (!exportContext) throw new Error('Could not prepare the image for export')
      if (exportFormat === 'jpeg') {
        exportContext.fillStyle = '#f7f3ff'
        exportContext.fillRect(0, 0, exportCanvas.width, exportCanvas.height)
      }
      exportContext.drawImage(canvas, 0, 0)
      const dataUrl = exportCanvas.toDataURL(mimeType, 0.95)
      const actualFormat = dataUrl.match(/^data:image\/([^;]+);/)?.[1] ?? exportFormat
      const extension = actualFormat === 'jpeg' ? 'jpg' : actualFormat
      const link = document.createElement('a')
      link.download = `${safeName}.${extension}`
      link.href = dataUrl
      link.click()
      setStatus(actualFormat === exportFormat ? `${link.download} downloaded` : `Format unavailable; downloaded as ${link.download}`)
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to export this canvas')
    }
  }

  const publishDrawing = async () => {
    if (authLoading) return
    if (!user) {
      blink.auth.login(window.location.href)
      return
    }
    if (!strokesRef.current.length) {
      setStatus('Draw something before publishing')
      return
    }
    setPublishing(true)
    try {
      const now = new Date().toISOString()
      await drawingsTable.create({
        userId: user.id,
        title: exportName.trim() || 'Untitled drawing',
        canvasData: JSON.stringify(strokesRef.current),
        width: canvasWidth,
        height: canvasHeight,
        isPublic: true,
        createdAt: now,
        updatedAt: now,
      })
      await loadGallery()
      setStatus('Published to the public gallery')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Unable to publish drawing')
    } finally {
      setPublishing(false)
    }
  }

  const resizeCanvas = (nextWidth: number, nextHeight: number) => {
    const width = Math.max(2, Math.min(4096, Math.round(nextWidth)))
    const height = Math.max(2, Math.min(4096, Math.round(nextHeight)))
    if (width === canvasWidth && height === canvasHeight) return
    const hasFullCanvasActions = (actions: CanvasAction[]) => actions.some((action) => 'kind' in action)
    if (width * height > 8_000_000 && (hasFullCanvasActions(strokesRef.current) || historyRef.current.some(hasFullCanvasActions) || redoStackRef.current.some(hasFullCanvasActions))) {
      setStatus('Resize below 8 million pixels to preserve fill and replacement history')
      return
    }
    if (drawingRef.current) finishDrawing()
    const scaleX = width / canvasWidth
    const scaleY = height / canvasHeight
    const maxBrushSize = Math.max(1, Math.min(8, width, height))
    const nextSize = Math.min(size, maxBrushSize)
    const nextStrokes = scaleActions(strokesRef.current, scaleX, scaleY, width, height, maxBrushSize)
    historyRef.current = historyRef.current.map((snapshot) => scaleActions(snapshot, scaleX, scaleY, width, height, maxBrushSize))
    redoStackRef.current = redoStackRef.current.map((snapshot) => scaleActions(snapshot, scaleX, scaleY, width, height, maxBrushSize))
    const canvas = canvasRef.current
    if (canvas) {
      canvas.width = width
      canvas.height = height
    }
    setCanvasWidth(width)
    setCanvasHeight(height)
    setDraftWidth(String(width))
    setDraftHeight(String(height))
    setSize(nextSize)
    setStrokes(nextStrokes)
    strokesRef.current = nextStrokes
    setHistory(historyRef.current)
    setRedoStack(redoStackRef.current)
    redraw(nextStrokes)
    refreshSavedColors()
    setStatus(`Canvas resized to ${width} × ${height} px`)
  }

  const commitCanvasDimension = (dimension: 'width' | 'height') => {
    const draft = dimension === 'width' ? draftWidth : draftHeight
    const value = Number(draft)
    if (!draft.trim() || !Number.isFinite(value)) {
      setDraftWidth(String(canvasWidth))
      setDraftHeight(String(canvasHeight))
      setStatus('Canvas dimensions must be between 2 and 4096 pixels')
      return
    }
    if (value < 2 || value > 4096) {
      setDraftWidth(String(canvasWidth))
      setDraftHeight(String(canvasHeight))
      setStatus('Canvas dimensions must be between 2 and 4096 pixels')
      return
    }
    if (dimension === 'width') resizeCanvas(value, canvasHeight)
    else resizeCanvas(canvasWidth, value)
  }

  const saveActiveColor = () => {
    if (!parseHex(color)) { setStatus('Choose a valid color before saving it'); return }
    const saved = toHex(colorChannels(color))
    setSavedColors((current) => current.some((entry) => entry.toLowerCase() === saved.toLowerCase()) ? current : [...current, saved].slice(-48))
    setStatus(`${saved} saved to your palette`)
  }

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      const target = event.target
      if (target instanceof HTMLElement && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(target.tagName))) return
      const key = event.key.toLowerCase()
      if ((event.ctrlKey || event.metaKey) && key === 'z') {
        event.preventDefault()
        if (event.shiftKey) redo()
        else undo()
        return
      }
      if ((event.ctrlKey || event.metaKey) && key === 'y') { event.preventDefault(); redo(); return }
      if (event.ctrlKey || event.metaKey || event.altKey) return
      if (key === 'b') setTool('draw')
      else if (key === 'e') setTool('erase')
      else if (key === 'g') setTool('fill')
      else if (key === 'i') setTool('eyedropper')
    }
    window.addEventListener('keydown', handleShortcut)
    return () => window.removeEventListener('keydown', handleShortcut)
  }, [redo, undo])

  return (
    <main className="min-h-dvh bg-background text-foreground selection:bg-primary/30">
      <header className="border-b border-border/70 bg-background/80 backdrop-blur-xl">
        <div className="mx-auto flex max-w-[1440px] items-center justify-between px-5 py-4 lg:px-10">
          <div className="flex items-center gap-3">
            <div className="grid size-9 place-items-center rounded-xl bg-primary text-primary-foreground shadow-[0_0_24px_color-mix(in_oklch,var(--primary)_35%,transparent)]">
              <span className="font-serif text-xl font-bold leading-none">u</span>
            </div>
            <div>
              <h1 className="font-serif text-xl font-semibold tracking-tight">Ur Art</h1>
              <p className="font-mono text-[10px] uppercase tracking-[0.22em] text-muted-foreground">pixel studio / 01</p>
            </div>
          </div>
          <div className="hidden items-center gap-2 text-xs text-muted-foreground sm:flex">
            <span className="size-2 rounded-full bg-accent shadow-[0_0_12px_var(--accent)]" />
            <span>{status}</span>
          </div>
          <button onClick={publishDrawing} disabled={publishing || authLoading} className="group inline-flex items-center gap-2 rounded-xl border border-accent/50 bg-accent/10 px-3.5 py-2 text-sm font-medium text-accent transition-all hover:bg-accent hover:text-accent-foreground active:scale-95 disabled:cursor-not-allowed disabled:opacity-50">
            {user ? <Globe2 className="size-4" /> : <LogIn className="size-4" />}
            <span className="hidden sm:inline">{publishing ? 'Publishing…' : user ? 'Publish' : 'Sign in to publish'}</span>
          </button>
          <button onClick={download} className="group inline-flex items-center gap-2 rounded-xl border border-primary/40 bg-primary/10 px-3.5 py-2 text-sm font-medium text-primary transition-all hover:bg-primary hover:text-primary-foreground active:scale-95">
            <Download className="size-4 transition-transform group-hover:-translate-y-0.5" />
            <span className="hidden sm:inline">Save image</span>
            <span className="sm:hidden">Save</span>
          </button>
        </div>
      </header>

      <div className="mx-auto grid max-w-[1440px] gap-6 px-5 py-6 lg:grid-cols-[240px_minmax(0,1fr)_240px] lg:px-10 lg:py-8">
        <aside className="order-2 space-y-4 lg:order-1">
          <ToolPanel title="Tools" eyebrow="01 / mark">
            <button onClick={() => setTool('draw')} className={`tool-button ${tool === 'draw' ? 'tool-button-active' : ''}`}><MousePointer2 className="size-4" /><span>Draw</span><kbd>B</kbd></button>
            <button onClick={() => setTool('erase')} className={`tool-button ${tool === 'erase' ? 'tool-button-active' : ''}`}><Eraser className="size-4" /><span>Eraser</span><kbd>E</kbd></button>
            <button onClick={() => setTool('fill')} className={`tool-button ${tool === 'fill' ? 'tool-button-active' : ''}`}><PaintBucket className="size-4" /><span>Bucket fill</span><kbd>G</kbd></button>
            <button onClick={() => setTool('eyedropper')} className={`tool-button ${tool === 'eyedropper' ? 'tool-button-active' : ''}`}><Pipette className="size-4" /><span>Pick color</span><kbd>I</kbd></button>
          </ToolPanel>
          <ToolPanel title="Pixel size" eyebrow="02 / resolution">
            <div className="grid grid-cols-4 gap-2">
              {brushSizes.map((brush) => (
                <button key={brush} onClick={() => setSize(brush)} aria-label={`${brush} pixel brush`} className={`grid aspect-square place-items-center rounded-lg border text-xs font-medium transition-all hover:border-primary/70 hover:bg-primary/10 active:scale-95 ${size === brush ? 'border-primary bg-primary text-primary-foreground shadow-[0_0_18px_color-mix(in_oklch,var(--primary)_30%,transparent)]' : 'border-border bg-secondary/50 text-muted-foreground'}`}>
                  <span className="rounded-full bg-current" style={{ width: Math.max(4, brush * 2), height: Math.max(4, brush * 2) }} />
                </button>
              ))}
            </div>
            <div className="mt-3 flex justify-between font-mono text-[10px] uppercase tracking-wider text-muted-foreground"><span>1px</span><span>pixel size: {size}px</span><span>8px</span></div>
          </ToolPanel>
          <ToolPanel title="Canvas size" eyebrow="03 / dimensions">
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1"><span className="font-mono text-[9px] uppercase tracking-wider text-muted-foreground">Width</span><input type="number" min={2} max={4096} value={draftWidth} onChange={(event) => setDraftWidth(event.target.value)} onBlur={() => commitCanvasDimension('width')} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }} className="w-full rounded-lg border border-border bg-secondary/60 px-2.5 py-2 text-sm text-foreground outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/20" /></label>
              <label className="space-y-1"><span className="font-mono text-[9px] uppercase tracking-wider text-muted-foreground">Height</span><input type="number" min={2} max={4096} value={draftHeight} onChange={(event) => setDraftHeight(event.target.value)} onBlur={() => commitCanvasDimension('height')} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur() }} className="w-full rounded-lg border border-border bg-secondary/60 px-2.5 py-2 text-sm text-foreground outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/20" /></label>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-1.5">
              {canvasPresets.map((preset) => <button key={preset.label} onClick={() => resizeCanvas(preset.width, preset.height)} className={`rounded-md border px-1.5 py-1.5 font-mono text-[9px] transition hover:border-primary/60 hover:bg-primary/10 ${canvasWidth === preset.width && canvasHeight === preset.height ? 'border-primary/70 bg-primary/10 text-primary' : 'border-border text-muted-foreground'}`}>{preset.label}</button>)}
            </div>
            <p className="mt-2 font-mono text-[9px] leading-relaxed text-muted-foreground">Minimum 2 × 2 px · maximum 4096 × 4096 px</p>
          </ToolPanel>
          <ToolPanel title="Actions" eyebrow="04 / history">
            <div className="grid grid-cols-2 gap-2">
              <button onClick={undo} disabled={!history.length} className="action-button"><Undo2 className="size-4" />Undo</button>
              <button onClick={redo} disabled={!redoStack.length} className="action-button"><Redo2 className="size-4" />Redo</button>
            </div>
            <button onClick={clearCanvas} className="mt-2 flex w-full items-center justify-center gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-xs font-medium text-destructive transition hover:bg-destructive hover:text-destructive-foreground active:scale-[.98]"><Trash2 className="size-4" />Clear all</button>
          </ToolPanel>
        </aside>

        <section className="order-1 min-w-0 lg:order-2">
          <div ref={boardRef} className="relative overflow-hidden rounded-2xl border border-border bg-card p-2 shadow-lg sm:p-3">
            <div className="mb-2 flex items-center gap-1 overflow-x-auto border-b border-border/70 pb-2 sm:mb-3 sm:gap-2">
              <button type="button" onClick={() => setTool('draw')} aria-label="Draw (B)" aria-pressed={tool === 'draw'} className={`grid size-11 shrink-0 place-items-center rounded-lg border transition ${tool === 'draw' ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-secondary/50 text-muted-foreground hover:text-foreground'}`}><MousePointer2 className="size-4" /></button>
              <button type="button" onClick={() => setTool('erase')} aria-label="Eraser (E)" aria-pressed={tool === 'erase'} className={`grid size-11 shrink-0 place-items-center rounded-lg border transition ${tool === 'erase' ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-secondary/50 text-muted-foreground hover:text-foreground'}`}><Eraser className="size-4" /></button>
              <button type="button" onClick={() => setTool('fill')} aria-label="Bucket fill (G)" aria-pressed={tool === 'fill'} className={`grid size-11 shrink-0 place-items-center rounded-lg border transition ${tool === 'fill' ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-secondary/50 text-muted-foreground hover:text-foreground'}`}><PaintBucket className="size-4" /></button>
              <button type="button" onClick={() => setTool('eyedropper')} aria-label="Pick color (I)" aria-pressed={tool === 'eyedropper'} className={`grid size-11 shrink-0 place-items-center rounded-lg border transition ${tool === 'eyedropper' ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-secondary/50 text-muted-foreground hover:text-foreground'}`}><Pipette className="size-4" /></button>
              <span className="mx-1 h-7 w-px shrink-0 bg-border" />
              <button type="button" onClick={undo} disabled={!history.length} aria-label="Undo (Ctrl+Z)" className="grid size-11 shrink-0 place-items-center rounded-lg border border-border bg-secondary/50 text-muted-foreground disabled:opacity-40"><Undo2 className="size-4" /></button>
              <button type="button" onClick={redo} disabled={!redoStack.length} aria-label="Redo (Ctrl+Shift+Z)" className="grid size-11 shrink-0 place-items-center rounded-lg border border-border bg-secondary/50 text-muted-foreground disabled:opacity-40"><Redo2 className="size-4" /></button>
              <button type="button" onClick={() => setShowPixelGrid((visible) => !visible)} aria-pressed={showPixelGrid} aria-label="Toggle pixel grid" className={`ml-auto grid size-11 shrink-0 place-items-center rounded-lg border transition ${showPixelGrid ? 'border-primary bg-primary/15 text-primary' : 'border-border bg-secondary/50 text-muted-foreground'}`}><Grid2X2 className="size-4" /></button>
              <span className="hidden whitespace-nowrap text-[11px] text-muted-foreground sm:inline">B draw · E erase · G fill · I pick · Ctrl+Z undo</span>
            </div>
            <div className="pointer-events-none absolute left-6 top-5 z-10 flex items-center gap-2 rounded-full border border-border/70 bg-background/75 px-3 py-1.5 font-mono text-[10px] uppercase tracking-widest text-muted-foreground backdrop-blur-md">
              <span className="size-1.5 rounded-full bg-primary" /> untitled canvas
            </div>
            <div className={`canvas-frame relative flex w-full justify-center overflow-auto rounded-xl border border-border/80 bg-[#f7f3ff] ${showPixelGrid ? 'pixel-grid-visible' : ''}`}>
              <canvas ref={canvasRef} width={canvasWidth} height={canvasHeight} className="block h-auto w-full max-w-full touch-none cursor-crosshair" onPointerDown={startDrawing} onPointerMove={draw} onPointerUp={finishDrawing} onPointerCancel={finishDrawing} onLostPointerCapture={finishDrawing} />
            </div>
            <div className="flex items-center justify-between gap-2 px-2 pt-3 font-mono text-[10px] uppercase tracking-wider text-muted-foreground"><span>{canvasWidth} × {canvasHeight} px</span><span className="truncate">{size}px brush · {tool} mode</span></div>
          </div>
        </section>

        <aside className="order-3 space-y-4">
          <ToolPanel title="Palette" eyebrow="05 / color">
            <div className="grid grid-cols-6 gap-2">
              {palette.map((swatch) => <button key={swatch} aria-label={`Choose ${swatch}`} onClick={() => { setColor(swatch); setTool('draw') }} className={`palette-swatch ${color === swatch && tool === 'draw' ? 'palette-swatch-active' : ''}`} style={{ backgroundColor: swatch }} />)}
            </div>
            <div className="mt-4 flex items-center gap-3 rounded-lg border border-border bg-secondary/50 px-3 py-2"><span className="size-7 rounded-md border border-border" style={{ backgroundColor: color }} /><div className="min-w-0"><p className="text-xs font-medium">Active color</p><p className="font-mono text-[10px] uppercase text-muted-foreground">{color}</p></div></div>
            <label className="mt-3 block space-y-1 text-[10px] font-mono uppercase tracking-wider text-muted-foreground">Hex color<input aria-label="Active color hex" value={color} onChange={(event) => setColor(event.target.value)} onBlur={() => { if (parseHex(color)) setColor(toHex(colorChannels(color))); else setStatus('Use #RGB or #RRGGBB') }} className="w-full rounded-lg border border-border bg-secondary/60 px-2.5 py-2 text-sm font-sans normal-case text-foreground outline-none focus:border-primary" /></label>
            {(['Red', 'Green', 'Blue'] as const).map((name, index) => <label key={name} className="mt-2 grid grid-cols-[32px_1fr_34px] items-center gap-2 text-[10px] text-muted-foreground"><span>{name}</span><input aria-label={`${name} intensity`} type="range" min="0" max="255" value={colorChannels(color)[index]} onChange={(event) => updateColorChannel(index, Number(event.target.value))} className="accent-primary" /><span className="font-mono">{colorChannels(color)[index]}</span></label>)}
            <div className="mt-4 border-t border-border pt-3">
              <div className="mb-2 flex items-center justify-between"><h3 className="flex items-center gap-1.5 text-xs font-medium"><PaletteIcon className="size-3.5 text-primary" />Saved colors</h3><div className="flex items-center gap-1"><button type="button" onClick={saveActiveColor} aria-label="Save active color to palette" title="Save active color" className="rounded p-1 text-muted-foreground transition hover:bg-secondary hover:text-foreground"><Plus className="size-3.5" /></button><button type="button" onClick={() => setSavedColors([])} disabled={!savedColors.length} aria-label="Clear saved palette" className="rounded p-1 text-muted-foreground transition hover:bg-secondary hover:text-foreground disabled:opacity-40"><X className="size-3.5" /></button></div></div>
              {savedColors.length ? <div className="grid grid-cols-8 gap-2">{savedColors.map((swatch) => <button key={swatch} type="button" title={`${swatch} · select color`} aria-label={`Use saved color ${swatch}`} onClick={() => { setColor(swatch); setTool('draw'); setStatus(`Selected ${swatch}`) }} className={`aspect-square rounded-md border border-border/70 shadow-sm transition hover:scale-110 ${color.toLowerCase() === swatch.toLowerCase() ? 'ring-2 ring-primary ring-offset-2 ring-offset-card' : ''}`} style={{ backgroundColor: swatch }} />)}</div> : <p className="text-[11px] leading-relaxed text-muted-foreground">Colors used in your drawing will be saved here automatically.</p>}
              <p className="mt-2 text-[10px] text-muted-foreground">Saved on this device · tap a square to reuse</p>
            </div>
          </ToolPanel>
          <ToolPanel title="Replace color" eyebrow="06 / recolor">
            <div className="grid grid-cols-2 gap-2"><label className="space-y-1 text-[10px] font-mono uppercase text-muted-foreground">From<input value={fromColor} onChange={(event) => setFromColor(event.target.value)} onBlur={() => { if (parseHex(fromColor)) setFromColor(toHex(colorChannels(fromColor))) }} className="w-full rounded-lg border border-border bg-secondary/60 px-2 py-2 text-sm font-sans text-foreground" /></label><label className="space-y-1 text-[10px] font-mono uppercase text-muted-foreground">To<input value={toColor} disabled={replaceMask} onChange={(event) => setToColor(event.target.value)} onBlur={() => { if (parseHex(toColor)) setToColor(toHex(colorChannels(toColor))) }} className="w-full rounded-lg border border-border bg-secondary/60 px-2 py-2 text-sm font-sans text-foreground disabled:opacity-40" /></label></div>
            <div className="mt-2 grid grid-cols-2 gap-2"><label className="flex items-center gap-2 text-xs normal-case tracking-normal"><input type="color" value={parseHex(fromColor) ? toHex(colorChannels(fromColor)) : '#000000'} onChange={(event) => setFromColor(event.target.value)} className="size-8 rounded border border-border bg-transparent p-0.5" />From RGB</label><label className="flex items-center gap-2 text-xs normal-case tracking-normal"><input type="color" value={parseHex(toColor) ? toHex(colorChannels(toColor)) : '#ffffff'} disabled={replaceMask} onChange={(event) => setToColor(event.target.value)} className="size-8 rounded border border-border bg-transparent p-0.5 disabled:opacity-40" />To RGB</label></div>
            <label className="mt-3 flex items-center gap-2 text-xs normal-case tracking-normal"><input type="checkbox" checked={replaceMask} onChange={(event) => setReplaceMask(event.target.checked)} />Mask (replace with transparency)</label>
            <label className="mt-3 grid grid-cols-[1fr_auto] items-center gap-2 text-[10px] font-mono uppercase text-muted-foreground">Tolerance <span>{tolerance} / 200</span><input className="col-span-2 accent-primary" type="range" min="0" max="200" value={tolerance} onChange={(event) => setTolerance(Number(event.target.value))} /></label>
            <button onClick={replaceColors} className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-3 py-2.5 text-xs font-medium text-primary-foreground transition hover:brightness-110 active:scale-[.98]"><Replace className="size-4" />Replace matching pixels</button>
          </ToolPanel>
          <ToolPanel title="Export" eyebrow="06 / save">
            <label className="mb-2 block font-mono text-[10px] uppercase tracking-wider text-muted-foreground" htmlFor="export-name">File name</label>
            <input id="export-name" value={exportName} onChange={(event) => setExportName(event.target.value)} className="w-full rounded-lg border border-border bg-secondary/60 px-3 py-2 text-sm text-foreground outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/20" placeholder="my-drawing" />
            <div className="mt-2 grid grid-cols-[1fr_auto] gap-2">
              <select aria-label="Image format" value={exportFormat} onChange={(event) => setExportFormat(event.target.value as 'png' | 'jpeg' | 'webp')} className="min-w-0 rounded-lg border border-border bg-secondary/60 px-3 py-2 text-xs font-medium text-foreground outline-none transition focus:border-primary">
                <option value="png">PNG · transparent-ready</option>
                <option value="jpeg">JPG · lightweight</option>
                <option value="webp">WEBP · modern</option>
              </select>
              <button onClick={download} aria-label="Save drawing" className="grid size-10 place-items-center rounded-lg bg-primary text-primary-foreground transition hover:brightness-110 active:scale-95"><Download className="size-4" /></button>
            </div>
          </ToolPanel>
          <div className="rounded-2xl border border-primary/20 bg-primary/10 p-4"><p className="font-mono text-[10px] uppercase tracking-[0.18em] text-primary">small worlds, big mood</p><p className="mt-2 font-serif text-lg leading-snug text-foreground">Make something tiny that feels like yours.</p><p className="mt-3 text-xs leading-relaxed text-muted-foreground">Draw with a mouse, finger, or stylus. Every mark stays intentionally pixel-sharp.</p></div>
          <div className="hidden items-center justify-between px-1 font-mono text-[10px] uppercase tracking-widest text-muted-foreground lg:flex"><span>ur-art / local</span><span>v1.0</span></div>
        </aside>
      </div>

      <section className="mx-auto max-w-[1440px] px-5 pb-10 lg:px-10">
        <div className="mb-4 flex items-end justify-between gap-4">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-[0.2em] text-primary">public wall / 07</p>
            <h2 className="mt-1 font-serif text-2xl font-semibold">Community gallery</h2>
            <p className="mt-1 text-sm text-muted-foreground">Drawings published by the Ur Art community.</p>
          </div>
          <button onClick={() => void loadGallery()} disabled={galleryLoading} aria-label="Refresh gallery" className="action-button"><RefreshCw className={`size-4 ${galleryLoading ? 'animate-spin' : ''}`} />Refresh</button>
        </div>
        {galleryLoading ? (
          <div className="rounded-2xl border border-border bg-card/70 p-8 text-center text-sm text-muted-foreground">Loading the gallery…</div>
        ) : gallery.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border bg-card/50 p-10 text-center"><Globe2 className="mx-auto size-7 text-primary" /><p className="mt-3 font-serif text-lg">The wall is waiting for its first drawing.</p><p className="mt-1 text-sm text-muted-foreground">Create a mark, then publish it for everyone to see.</p></div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {gallery.map((drawing) => (
              <article key={drawing.id} className="overflow-hidden rounded-2xl border border-border bg-card shadow-md transition hover:-translate-y-1 hover:border-primary/50">
                <div className="canvas-frame flex aspect-square items-center justify-center overflow-hidden bg-[#f7f3ff] p-3"><GalleryPreview drawing={drawing} /></div>
                <div className="flex items-center justify-between gap-3 p-3"><div className="min-w-0"><h3 className="truncate text-sm font-medium">{drawing.title}</h3><p className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">{drawing.width} × {drawing.height} px</p></div><Globe2 className="size-4 shrink-0 text-primary" /></div>
              </article>
            ))}
          </div>
        )}
      </section>
      <p className="sr-only" aria-live="polite">{status}</p>
    </main>
  )
}

function ToolPanel({ title, eyebrow, children }: { title: string; eyebrow: string; children: ReactNode }) {
  return (
    <section className="rounded-2xl border border-border bg-card/80 p-4 shadow-sm">
      <div className="mb-3 flex items-end justify-between gap-3">
        <h2 className="font-serif text-base font-semibold">{title}</h2>
        <span className="font-mono text-[9px] uppercase tracking-[0.16em] text-muted-foreground">{eyebrow}</span>
      </div>
      {children}
    </section>
  )
}

function GalleryPreview({ drawing }: { drawing: PublicDrawingsRow }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    canvas.width = Number(drawing.width)
    canvas.height = Number(drawing.height)
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    try {
      const strokes = JSON.parse(drawing.canvasData) as CanvasAction[]
      ctx.imageSmoothingEnabled = false
      for (const action of strokes) {
        if ('kind' in action) {
          if (action.kind === 'fill') applyFill(ctx, action.x, action.y, action.color, action.tolerance)
          else applyReplacement(ctx, action.from, action.to, action.tolerance)
          continue
        }
        if (!action.points.length) continue
        const first = action.points[0]
        drawPixelSegment(ctx, first, first, action)
        for (let index = 1; index < action.points.length; index++) {
          const point = action.points[index]
          if (point.breakBefore) drawPixelSegment(ctx, point, point, action)
          else drawPixelSegment(ctx, action.points[index - 1], point, action)
        }
      }
    } catch {
      ctx.fillStyle = '#726b83'
      ctx.font = '16px sans-serif'
      ctx.fillText('Preview unavailable', 20, 30)
    }
  }, [drawing])
  return <canvas ref={canvasRef} className="block max-h-full max-w-full object-contain" aria-label={`Preview of ${drawing.title}`} />
}
