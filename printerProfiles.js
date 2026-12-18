// Printer profiles: paper and print settings shared by every till in an
// organisation. Admins edit them; every signed-in staff member can read them.
// Per-device choices (which printer is paired, auto-connect, which profile this
// till uses) stay in the browser, because they describe that device.

const PAPER_WIDTHS = [58, 80, 104] // mm, plus 'custom' (40–120 mm)
const FORMATS = ['image', 'modern', 'old']
const PRINTER_TYPES = ['escpos', 'escpos-raster', 'epson']
const ENCODINGS = ['cp437', 'cp850', 'cp858', 'cp1252', 'cp866', 'ascii']

// Print-head width in dots (203 dpi = 8 dots/mm) for a given roll. Rolls have
// unprintable margins: a 58 mm roll prints 48 mm, 80 mm prints 72 mm, and a
// 4" (104 mm) head prints the full 104 mm. Always a multiple of 8 so raster
// rows are whole bytes.
function printableMm(paperMm) {
  if (paperMm === 58) return 48
  if (paperMm === 80) return 72
  if (paperMm === 104) return 104
  return Math.max(32, paperMm - (paperMm <= 60 ? 10 : 8))
}
function dotsFor(paperMm) {
  return Math.floor((printableMm(paperMm) * 8) / 8) * 8
}
// Font A is 12 dots wide, so characters per line = dots / 12.
function defaultCharsPerLine(paperMm) {
  return Math.floor(dotsFor(paperMm) / 12)
}

function defaultSettings(paperMm = 80) {
  return {
    printerType: 'escpos',
    paperWidth: paperMm,
    customWidthMm: null,
    format: 'image',
    charsPerLine: defaultCharsPerLine(paperMm),
    encoding: 'cp437',
    darkness: 3,
    feedLines: 3,
    autoCut: paperMm !== 58, // most 58 mm printers have no cutter
  }
}

const DEFAULT_PROFILES = [
  { key: '2in', name: '2" · 58 mm', paper: 58 },
  { key: '3in', name: '3" · 80 mm', paper: 80, isDefault: true },
  { key: '4in', name: '4" · 104 mm', paper: 104 },
]

function seedRows(orgId) {
  return DEFAULT_PROFILES.map((p, i) => ({
    id: `pp_${orgId}_${p.key}`,
    organizationId: orgId,
    name: p.name,
    settings: JSON.stringify(defaultSettings(p.paper)),
    isDefault: Boolean(p.isDefault),
    sortOrder: i,
  }))
}

class ProfileError extends Error {
  constructor(message, field) {
    super(message)
    this.status = 400
    this.expose = true
    this.field = field
  }
}

const intIn = (v, lo, hi, field, label) => {
  const n = Number(v)
  if (!Number.isInteger(n) || n < lo || n > hi) throw new ProfileError(`${label} must be a whole number from ${lo} to ${hi}`, field)
  return n
}

// Validates a settings object (partial allowed) on top of `base`.
function sanitizeSettings(input, base = defaultSettings()) {
  const s = { ...base }
  const b = input && typeof input === 'object' ? input : {}
  if ('printerType' in b) {
    if (!PRINTER_TYPES.includes(b.printerType)) throw new ProfileError('Unknown printer type', 'printerType')
    s.printerType = b.printerType
  }
  if ('paperWidth' in b) {
    if (b.paperWidth === 'custom') s.paperWidth = 'custom'
    else if (PAPER_WIDTHS.includes(Number(b.paperWidth))) s.paperWidth = Number(b.paperWidth)
    else throw new ProfileError('Paper size must be 58, 80, 104 mm or custom', 'paperWidth')
  }
  if ('customWidthMm' in b && b.customWidthMm !== null && b.customWidthMm !== '') {
    s.customWidthMm = intIn(b.customWidthMm, 40, 120, 'customWidthMm', 'Custom width (mm)')
  }
  if (s.paperWidth === 'custom' && !s.customWidthMm) {
    throw new ProfileError('Enter a custom paper width between 40 and 120 mm', 'customWidthMm')
  }
  if ('format' in b) {
    if (!FORMATS.includes(b.format)) throw new ProfileError('Format must be Image, Modern or Old', 'format')
    s.format = b.format
  }
  if ('encoding' in b) {
    if (!ENCODINGS.includes(b.encoding)) throw new ProfileError('Unknown encoding', 'encoding')
    s.encoding = b.encoding
  }
  // A new paper width brings its own line length unless one was given.
  const effMm = (x) => (x.paperWidth === 'custom' ? x.customWidthMm : x.paperWidth)
  if (effMm(s) !== effMm(base) && !('charsPerLine' in b)) s.charsPerLine = defaultCharsPerLine(effMm(s))
  if ('charsPerLine' in b) s.charsPerLine = intIn(b.charsPerLine, 16, 96, 'charsPerLine', 'Characters per line')
  if ('darkness' in b) s.darkness = intIn(b.darkness, 1, 5, 'darkness', 'Darkness')
  if ('feedLines' in b) s.feedLines = intIn(b.feedLines, 0, 10, 'feedLines', 'Blank lines after printing')
  if ('autoCut' in b) s.autoCut = Boolean(b.autoCut)
  return s
}

function sanitizeName(name) {
  const n = String(name ?? '').trim()
  if (!n) throw new ProfileError('Give the profile a name', 'name')
  if (n.length > 40) throw new ProfileError('Profile name must be 40 characters or fewer', 'name')
  return n
}

function toApi(row) {
  let settings
  try {
    settings = sanitizeSettings(JSON.parse(row.settings || '{}'))
  } catch {
    settings = defaultSettings()
  }
  return { id: row.id, name: row.name, isDefault: row.isDefault, sortOrder: row.sortOrder, settings, updatedAt: row.updatedAt }
}

module.exports = {
  PAPER_WIDTHS,
  FORMATS,
  PRINTER_TYPES,
  ENCODINGS,
  defaultSettings,
  sanitizeSettings,
  sanitizeName,
  seedRows,
  toApi,
  dotsFor,
  printableMm,
  defaultCharsPerLine,
}
