const crypto = require('crypto')
const printerProfiles = require('./printerProfiles')
require('dotenv').config()
const http = require('http')
const path = require('path')
const fs = require('fs')
const express = require('express')
const cors = require('cors')
const bcrypt = require('bcryptjs')
const multer = require('multer')
const { Server } = require('socket.io')
const {
  STATUS_FLOW,
  createOrder,
  getOrder,
  listOrders,
  setOrderStatus,
  setPaymentMethod,
  markPaid,
  setOrderTax,
  markPayLater,
  saveRating,
  resumePendingOrders,
  prisma,
} = require('./store')
const { login, requireAuth, sign, publicUser, verifyToken } = require('./auth')
const {
  PERMISSIONS,
  ALL_PERMISSIONS,
  ROLE_PERMISSIONS,
  defaultsForRole,
  effectivePermissions,
  sanitize: sanitizePermissions,
  requirePerm,
  orgScope,
} = require('./permissions')
const realtime = require('./realtime')
const payments = require('./payments')
const { logAudit } = require('./audit')
const loyalty = require('./loyalty')
const platformBranding = require('./platform')
const { geocodeAddress, reverseCity, parseCoords } = require('./geo')
const ai = require('./ai')
const insights = require('./insights')
const reports = require('./reports')
const {
  loadPlans,
  planList,
  planToRow,
  planExists,
  planMeta,
  periodDatesFor,
  billingSummary,
  effectiveLimits,
  effectiveChannels,
  effectiveAi,
  publicPlans,
  couponDiscount,
  couponUsable,
  assertWithinLimit,
  PlanLimitError,
  formatInvoiceNumber,
  addDays,
} = require('./billing')

// Pulls the current org row and the count of `resource` for it, then asks
// billing.assertWithinLimit to throw on overflow. Routes call this just
// before they create a new row. Callers don't need to handle the throw —
// the global error middleware below maps PlanLimitError to a 402.
function safeParseHours(raw) {
  if (!raw) return []
  if (Array.isArray(raw)) return raw
  try {
    const v = JSON.parse(raw)
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

// Hydrate a raw Organization row for API responses: ISO-stringify the dates,
// parse businessHours from the JSON column, and add the derived
// subscription/limits/usage shape where useful. Keeps every endpoint that
// returns an org consistent.
// Effective customer-facing payment methods for an org. QR only counts when a
// QR image has actually been uploaded. Used by the customer branding payload
// (to show/hide options) and the order endpoint (to reject disabled methods).
function paymentMethodsFor(org) {
  return {
    cash: org.payCashEnabled !== false,
    upi: org.payUpiEnabled !== false,
    card: org.payCardEnabled !== false,
    qr: org.payQrEnabled !== false && Boolean(org.paymentQrUrl),
    later: org.payLaterEnabled === true,
  }
}

// Customer-chosen order method → the flag that governs it. 'razorpay' rides on
// the same online rails as upi/card and is always allowed when either is.
const ORDER_METHOD_FLAG = { counter: 'cash', cash: 'cash', upi: 'upi', card: 'card', qr: 'qr', later: 'later' }

function shapeOrgForApi(org, extras = {}) {
  return {
    ...org,
    createdAt: org.createdAt ? new Date(org.createdAt).toISOString() : null,
    updatedAt: org.updatedAt ? new Date(org.updatedAt).toISOString() : null,
    trialEndsAt: org.trialEndsAt ? new Date(org.trialEndsAt).toISOString() : null,
    currentPeriodStart: org.currentPeriodStart ? new Date(org.currentPeriodStart).toISOString() : null,
    currentPeriodEnd: org.currentPeriodEnd ? new Date(org.currentPeriodEnd).toISOString() : null,
    businessHours: safeParseHours(org.businessHours),
    // Effective channel entitlements (per-tenant override ?? plan default), so
    // the super-admin console can show what the tenant is currently allowed.
    allowedChannels: effectiveChannels(org),
    aiEntitled: effectiveAi(org),
    ...extras,
  }
}

async function enforcePlanLimit(req, resource) {
  if (req.user?.isSuper) return // super-admin acting platform-wide isn't quota'd
  if (!req.user?.orgId) return
  const [org, count] = await Promise.all([
    prisma.organization.findUnique({ where: { id: req.user.orgId } }),
    resource === 'tables'
      ? prisma.table.count({ where: { organizationId: req.user.orgId } })
      : resource === 'rooms'
        ? prisma.room.count({ where: { organizationId: req.user.orgId } })
        : resource === 'users'
          ? prisma.user.count({ where: { organizationId: req.user.orgId } })
          : prisma.dish.count({ where: { organizationId: req.user.orgId } }),
  ])
  assertWithinLimit(org, resource, count)
}

const UPLOAD_DIR = path.join(__dirname, 'uploads')
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true })

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => {
      const safe = file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, '_')
      cb(null, `${Date.now()}_${Math.random().toString(36).slice(2, 6)}_${safe}`)
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(png|jpe?g|webp|gif)$/.test(file.mimetype)) cb(null, true)
    else cb(new Error('Only image files (png, jpg, webp, gif) are allowed'))
  },
})

const app = express()
// Behind the Nginx reverse proxy on AWS. Trusting the proxy makes req.protocol
// honour X-Forwarded-Proto (https) and req.ip reflect the real client, which
// the upload-URL builder and any rate/audit logic depend on.
app.set('trust proxy', 1)
// CORS_ORIGIN lets prod pin the allowed origin (e.g. https://nexussoftlab.com).
// It's the same origin as the app when served behind the proxy, so requests are
// effectively same-origin; default `true` reflects the request origin for dev.
const corsOrigin = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim())
  : true
app.use(cors({ origin: corsOrigin, exposedHeaders: ['x-organization-id'] }))
app.use(express.json({ limit: '2mb' }))
app.use('/uploads', express.static(UPLOAD_DIR, { maxAge: '7d' }))

app.get('/', (req, res) => {
  res.json({ status: 'ok', service: 'resto-backend', multitenant: true })
})

const api = express.Router()

const asyncRoute = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next)

// ── Customer-org resolution ───────────────────────────────────────────
// Public endpoints (menu, tables, orders/:id, rating) read the org from the
// `x-organization-id` header. The header value can be either the org's id
// (org_*) or its slug — we normalise to the canonical id.
async function resolveCustomerOrg(req, res) {
  const raw = String(req.headers['x-organization-id'] || '').trim()
  if (!raw) {
    res.status(400).json({ message: 'Missing x-organization-id header' })
    return null
  }
  const org = await prisma.organization.findFirst({
    where: { OR: [{ id: raw }, { slug: raw }], active: true },
  })
  if (!org) {
    res.status(404).json({ message: 'Organization not found or inactive' })
    return null
  }
  return org
}

// ── Auth ──────────────────────────────────────────────────────────────
api.post('/auth/login', asyncRoute(async (req, res) => {
  const { email, password } = req.body || {}
  const result = await login(email, password)
  if (!result) return res.status(401).json({ message: 'Invalid email or password' })
  if (result.error) return res.status(403).json({ message: result.error })

  req.user = {
    sub: result.user.id,
    name: result.user.name,
    role: result.user.role,
    orgId: result.user.organizationId,
  }
  logAudit(req, {
    action: 'login',
    entity: 'auth',
    entityId: result.user.id,
    summary: `${result.user.name} signed in`,
  })
  res.json(result)
}))

api.get('/auth/me', requirePerm(), asyncRoute(async (req, res) => {
  const u = await prisma.user.findUnique({ where: { id: req.user.sub } })
  if (!u) return res.status(404).json({ message: 'Account not found' })
  const organization = u.organizationId
    ? await prisma.organization.findUnique({ where: { id: u.organizationId } })
    : null
  res.json(publicUser(u, organization))
}))

// Self-service password change — any signed-in user, gated by re-entering
// their current password. requirePerm() (no args) just means "authenticated".
// Straight after an admin reset the user has just signed in with the
// temporary password, so that step is skipped and only a new one is needed.
api.post('/auth/change-password', requirePerm(), asyncRoute(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {}
  const u = await prisma.user.findUnique({ where: { id: req.user.sub } })
  if (!u) return res.status(404).json({ message: 'Account not found' })
  const forced = u.mustChangePassword
  if ((!forced && !currentPassword) || !newPassword) {
    return res.status(400).json({ message: 'Current and new password are required' })
  }
  if (String(newPassword).length < 6) {
    return res.status(400).json({ message: 'New password must be at least 6 characters' })
  }
  if (String(newPassword).length > 128) {
    return res.status(400).json({ message: 'New password must be at most 128 characters' })
  }
  if (!forced && !(await bcrypt.compare(String(currentPassword), u.passwordHash))) {
    return res.status(400).json({ message: 'Current password is incorrect', code: 'bad_current_password' })
  }
  if (await bcrypt.compare(String(newPassword), u.passwordHash)) {
    return res.status(400).json({ message: 'New password must be different from the current one' })
  }
  // Back-date by a second so the token issued below (same second) stays valid
  // while every older session is revoked.
  const updated = await prisma.user.update({
    where: { id: u.id },
    data: {
      passwordHash: bcrypt.hashSync(String(newPassword), 10),
      mustChangePassword: false,
      passwordChangedAt: new Date(Math.floor(Date.now() / 1000) * 1000),
    },
  })
  logAudit(req, {
    action: 'password_change',
    entity: 'user',
    entityId: u.id,
    summary: forced ? `${u.name} set a new password after a reset` : `${u.name} changed their password`,
  })
  res.json({ ok: true, token: sign(updated), mustChangePassword: false })
}))

// ── Org provisioning + public self-service signup ─────────────────────
// Starter menu categories so a brand-new org's admin can add dishes right
// away (a dish needs a categoryId that belongs to its org).
const SIGNUP_SEED_CATEGORIES = [
  { id: 'starters', name: 'Starters', emoji: '🍢', order: 1 },
  { id: 'mains', name: 'Main Course', emoji: '🍛', order: 2 },
  { id: 'breads', name: 'Breads & Rice', emoji: '🫓', order: 3 },
  { id: 'desserts', name: 'Desserts', emoji: '🍮', order: 4 },
  { id: 'beverages', name: 'Beverages', emoji: '🥤', order: 5 },
]

// Default staff accounts provisioned with every new org. They start with their
// role's baseline permissions (permissions = null) and a random placeholder
// password — the admin sets real details from Staff Management before handing
// them out. Roles map to the existing role-permission presets.
const DEFAULT_STAFF = [
  { role: 'manager', name: 'Manager' },
  { role: 'kitchen', name: 'Kitchen Staff' },
  { role: 'cashier', name: 'Cashier' },
]

const randomSecret = () =>
  Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2)

function slugifyName(s) {
  return String(s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

// Derive a URL-safe slug from the org name, appending -2, -3… until unique.
async function uniqueOrgSlug(base) {
  const root = slugifyName(base) || 'restaurant'
  let candidate = root
  let n = 1
  // eslint-disable-next-line no-await-in-loop
  while (await prisma.organization.findUnique({ where: { slug: candidate } })) {
    candidate = `${root}-${++n}`
  }
  return candidate
}

const httpError = (status, message, extra = {}) =>
  Object.assign(new Error(message), { status, expose: true, ...extra })

// City / state / pincode for an organization's address. Picks only the keys
// present in `src` (so PATCHes stay partial), trims them, and rejects a
// pincode that isn't a 6-digit Indian PIN (empty is allowed = not provided).
const ADDRESS_PART_FIELDS = ['city', 'state', 'pincode']
function addressParts(src = {}) {
  const out = {}
  for (const key of ADDRESS_PART_FIELDS) {
    if (key in src) out[key] = String(src[key] ?? '').trim().slice(0, 80)
  }
  if (out.pincode) {
    out.pincode = out.pincode.replace(/\s+/g, '')
    if (!/^[1-9][0-9]{5}$/.test(out.pincode)) throw httpError(400, 'Pincode must be a 6-digit number')
  }
  return out
}

// Decides the map coordinates to store when an organization is created or
// its address is saved. `b` is the request body, `before` the current row
// ({} when creating). Returns {} (leave as is) or { latitude, longitude }.
//  • Coordinates in the body that differ from the stored ones are a manual
//    choice (typed in or "use my location") and win.
//  • Otherwise, if the address changed — or the org has an address but was
//    never located — look it up. Edit dialogs echo the old coordinates back,
//    so "present in the body" alone doesn't mean "set by hand".
const ADDRESS_GEO_FIELDS = ['address', 'city', 'state', 'pincode']
async function coordsForSave(b, before = {}) {
  if ('latitude' in b || 'longitude' in b) {
    const c = parseCoords(b.latitude, b.longitude, httpError)
    if (c.latitude !== (before.latitude ?? null) || c.longitude !== (before.longitude ?? null)) return c
  }
  const next = (k) => (k in b ? String(b[k] ?? '').trim() : String(before[k] || ''))
  const parts = Object.fromEntries(ADDRESS_GEO_FIELDS.map((k) => [k, next(k)]))
  if (parts.pincode) parts.pincode = parts.pincode.replace(/\s+/g, '')
  const addressChanged = ADDRESS_GEO_FIELDS.some((k) => k in b && next(k) !== String(before[k] || ''))
  const neverLocated = before.latitude == null && ADDRESS_GEO_FIELDS.some((k) => parts[k])
  if (!addressChanged && !neverLocated) return {}
  const hit = ADDRESS_GEO_FIELDS.some((k) => parts[k]) ? await geocodeAddress(parts) : null
  if (hit) return { latitude: hit.latitude, longitude: hit.longitude }
  // A changed address that can't be found: drop the old (now wrong) position.
  return addressChanged ? { latitude: null, longitude: null } : {}
}

// Creates an organization + its first admin user + starter categories in one
// transaction. Throws an HTTP-shaped error on validation failure. Shared by the
// super-admin console and the public signup flow. `active=false` provisions a
// pending org (used for paid plans awaiting payment).
async function createOrgWithAdmin({ name, slug, admin, plan, monthlyPrice, active = true, orgExtra = {} }) {
  const addr = addressParts(orgExtra)
  const coords = await coordsForSave({ ...orgExtra, ...addr })
  if (!name) throw httpError(400, 'Organization name is required')
  const finalSlug = String(slug || '').toLowerCase().replace(/[^a-z0-9-]/g, '-')
  if (!finalSlug) throw httpError(400, 'A valid slug is required')
  if (await prisma.organization.findUnique({ where: { slug: finalSlug } })) {
    throw httpError(409, 'That web address is already taken — try a different name.')
  }
  const adminName = String(admin?.name || '').trim()
  const adminEmail = String(admin?.email || '').trim().toLowerCase()
  const adminPassword = String(admin?.password || '')
  if (!adminName || !adminEmail || !adminPassword) {
    throw httpError(400, 'First admin requires a name, email, and password.', { field: 'admin' })
  }
  if (adminPassword.length < 6) throw httpError(400, 'Admin password must be at least 6 characters.')
  if (await prisma.user.findUnique({ where: { email: adminEmail } })) {
    throw httpError(409, `Email "${adminEmail}" is already used by another account.`)
  }

  const safePlan = planExists(plan) ? plan : 'trial'
  const meta = planMeta(safePlan)
  const dates = periodDatesFor(safePlan)
  const orgId = `org_${finalSlug}_${Math.random().toString(36).slice(2, 6)}`

  const [org, adminUser] = await prisma.$transaction([
    prisma.organization.create({
      data: {
        id: orgId,
        name: String(name),
        slug: finalSlug,
        logoUrl: String(orgExtra.logoUrl || ''),
        themeColor: String(orgExtra.themeColor || '#ea580c'),
        address: String(orgExtra.address || ''),
        city: addr.city || '',
        state: addr.state || '',
        pincode: addr.pincode || '',
        ...coords,
        gstNumber: String(orgExtra.gstNumber || ''),
        contactPhone: String(orgExtra.contactPhone || ''),
        contactEmail: String(orgExtra.contactEmail || adminEmail),
        subscriptionPlan: safePlan,
        subscriptionStatus: !active ? 'incomplete' : planMeta(safePlan).isTrial ? 'trial' : 'active',
        monthlyPrice: Number.isFinite(monthlyPrice) ? monthlyPrice : meta.monthlyPrice,
        timezone: orgExtra.timezone ? String(orgExtra.timezone) : undefined,
        locale: orgExtra.locale ? String(orgExtra.locale) : undefined,
        currency: orgExtra.currency ? String(orgExtra.currency) : undefined,
        currencySymbol: orgExtra.currencySymbol ? String(orgExtra.currencySymbol) : undefined,
        gstRate: Number.isFinite(orgExtra.gstRate) ? orgExtra.gstRate : undefined,
        taxLabel: orgExtra.taxLabel ? String(orgExtra.taxLabel) : undefined,
        businessHours: orgExtra.businessHours ? JSON.stringify(orgExtra.businessHours) : undefined,
        ...dates,
        active,
      },
    }),
    prisma.user.create({
      data: {
        id: `u_admin_${orgId}_${Math.random().toString(36).slice(2, 5)}`,
        organizationId: orgId,
        name: adminName,
        email: adminEmail,
        role: 'admin',
        passwordHash: bcrypt.hashSync(adminPassword, 10),
      },
    }),
    // Default staff roles — Manager, Kitchen, Cashier — managed afterwards from
    // the Staff Management module (edit details, reset password, permissions,
    // activate/deactivate). Emails derive from the unique orgId so they never
    // clash; the admin can change them to real addresses later.
    ...DEFAULT_STAFF.map((s) =>
      prisma.user.create({
        data: {
          id: `u_${s.role}_${orgId}_${Math.random().toString(36).slice(2, 5)}`,
          organizationId: orgId,
          name: s.name,
          email: `${s.role}@${orgId.replace(/_/g, '-')}.com`,
          role: s.role,
          passwordHash: bcrypt.hashSync(randomSecret(), 10),
        },
      }),
    ),
    ...SIGNUP_SEED_CATEGORIES.map((c) =>
      prisma.category.create({
        data: { id: `${orgId}_${c.id}`, organizationId: orgId, name: c.name, emoji: c.emoji, order: c.order },
      }),
    ),
    // 2", 3" and 4" receipt-printer profiles, 3" as the default.
    prisma.printerProfile.createMany({ data: printerProfiles.seedRows(orgId) }),
  ])
  return { org, adminUser }
}

// Records a paid subscription invoice for an org (used after a successful
// signup payment, and by the manual fallback when Razorpay isn't configured).
async function recordPaidInvoice(org, { paymentMethod, notes, amount }) {
  const year = new Date().getFullYear()
  const seq = (await prisma.invoice.count({ where: { number: { startsWith: `INV-${year}-` } } })) + 1
  const periodStart = org.currentPeriodStart ? new Date(org.currentPeriodStart) : new Date()
  const periodEnd = org.currentPeriodEnd
    ? new Date(org.currentPeriodEnd)
    : addDays(periodStart, planMeta(org.subscriptionPlan).durationDays || 30)
  return prisma.invoice.create({
    data: {
      id: `inv_${Math.random().toString(36).slice(2, 10)}`,
      organizationId: org.id,
      number: formatInvoiceNumber(year, seq),
      plan: org.subscriptionPlan,
      amount: Number.isFinite(amount) ? amount : (org.monthlyPrice || planMeta(org.subscriptionPlan).monthlyPrice),
      currency: 'INR',
      status: 'paid',
      periodStart,
      periodEnd,
      dueAt: periodStart,
      paidAt: new Date(),
      paymentMethod: String(paymentMethod || ''),
      notes: String(notes || 'Self-service signup'),
    },
  })
}

// Resolve a signup coupon against a plan: returns the coupon row, the discount
// it grants on the plan price, and the resulting charge. Returns a reason when
// the code is present but unusable.
async function resolveSignupCoupon(code, planId) {
  const trimmed = String(code || '').trim()
  const base = planMeta(planId).monthlyPrice
  if (!trimmed) return { coupon: null, discount: 0, finalAmount: base }
  const coupon = await prisma.coupon.findUnique({ where: { code: trimmed.toUpperCase() } })
  const check = couponUsable(coupon, planId)
  if (!coupon || !check.ok) {
    return { coupon: null, discount: 0, finalAmount: base, error: check.reason || 'Invalid coupon code.' }
  }
  const discount = couponDiscount(coupon, base)
  return { coupon, discount, finalAmount: Math.max(0, base - discount) }
}

// Build the auth session (token + public user) returned on a successful signup
// so the new admin lands straight in their dashboard.
function sessionFor(user, organization) {
  return { token: sign(user), user: publicUser(user, organization) }
}

// Public: the plans a visitor can compare & subscribe to.
api.get('/public/plans', (req, res) => {
  res.json({ plans: publicPlans(), payment: payments.status() })
})

// Public: check a coupon against a plan and preview the discount, so the signup
// page can show the new price before the customer commits.
api.post('/public/coupons/validate', asyncRoute(async (req, res) => {
  const code = String(req.body?.code || '').trim()
  const plan = String(req.body?.plan || '')
  if (!code) return res.status(400).json({ valid: false, message: 'Enter a coupon code.' })
  if (!planExists(plan) || !planMeta(plan).billable) {
    return res.status(400).json({ valid: false, message: 'Coupons apply to paid plans only.' })
  }
  const { coupon, discount, finalAmount, error } = await resolveSignupCoupon(code, plan)
  if (!coupon) return res.json({ valid: false, message: error || 'Invalid coupon code.' })
  res.json({
    valid: true,
    code: coupon.code,
    discountType: coupon.discountType,
    discountValue: coupon.discountValue,
    discount,
    originalAmount: planMeta(plan).monthlyPrice,
    finalAmount,
    description: coupon.description,
  })
}))

// Public: create an organization from the signup form. Trial activates
// immediately; paid plans return a Razorpay order to complete payment (or, when
// Razorpay isn't configured, fall back to activating right away).
api.post('/public/signup', asyncRoute(async (req, res) => {
  const b = req.body || {}
  const requestedPlan = String(b.plan || 'trial')
  const plan = planExists(requestedPlan) ? requestedPlan : 'trial'
  // Contact-sales plans (e.g. Enterprise) aren't self-serve.
  if (planMeta(plan).contactSales || planMeta(plan).selfServe === false) {
    return res.status(400).json({ message: 'This plan is set up by our team — please contact sales.' })
  }
  const orgName = String(b.org?.name || b.orgName || '').trim()
  if (!orgName) return res.status(400).json({ message: 'Please enter your restaurant name.' })

  const isPaid = planMeta(plan).billable
  // Apply a coupon (paid plans only — trial is already free).
  const couponCode = isPaid ? b.coupon : ''
  const { coupon, discount, finalAmount, error: couponError } = await resolveSignupCoupon(couponCode, plan)
  if (couponCode && couponError) return res.status(400).json({ message: couponError, field: 'coupon' })
  const chargeNote = coupon ? ` · coupon ${coupon.code} (−₹${discount})` : ''
  const slug = await uniqueOrgSlug(orgName)

  try {
    // Paid plan with Razorpay live → provision pending, collect payment first.
    // A 100%-off coupon makes the charge zero → skip Razorpay, activate now.
    if (isPaid && payments.configured && finalAmount > 0) {
      const { org } = await createOrgWithAdmin({
        name: orgName,
        slug,
        admin: b.admin,
        plan,
        active: false,
        orgExtra: { contactPhone: b.admin?.phone },
      })
      const rzpOrder = await payments.createOrder({
        amount: finalAmount,
        receipt: org.id,
        notes: { kind: 'subscription', orgId: org.id, plan, coupon: coupon?.code || '' },
      })
      return res.status(201).json({
        requiresPayment: true,
        orgId: org.id,
        plan,
        amount: finalAmount,
        coupon: coupon ? { code: coupon.code, discount } : null,
        rzpOrder,
        keyId: payments.status().keyId,
      })
    }

    // Trial → free & instant. Paid-without-Razorpay (or fully discounted) →
    // activate now and record the invoice so the org is usable immediately.
    const { org, adminUser } = await createOrgWithAdmin({
      name: orgName,
      slug,
      admin: b.admin,
      plan,
      active: true,
      orgExtra: { contactPhone: b.admin?.phone },
    })
    if (isPaid) {
      await recordPaidInvoice(org, {
        paymentMethod: payments.configured ? 'coupon' : 'manual',
        notes: `Signup${payments.configured ? '' : ' (manual fallback)'}${chargeNote}`,
        amount: finalAmount,
      })
      if (coupon) await prisma.coupon.update({ where: { id: coupon.id }, data: { redemptions: { increment: 1 } } })
    }
    return res.status(201).json({
      requiresPayment: false,
      fallback: isPaid && !payments.configured,
      organizationId: org.id,
      coupon: coupon ? { code: coupon.code, discount } : null,
      ...sessionFor(adminUser, org),
    })
  } catch (e) {
    if (e.status && e.expose) return res.status(e.status).json({ message: e.message, field: e.field })
    throw e
  }
}))

// Public: confirm a Razorpay subscription payment, then activate the org and
// sign the new admin in.
api.post('/public/signup/verify', asyncRoute(async (req, res) => {
  const { orgId, razorpay_order_id, razorpay_payment_id, razorpay_signature, coupon: couponCode } = req.body || {}
  if (!orgId) return res.status(400).json({ message: 'orgId is required' })
  const ok = payments.verifySignature({
    orderId: razorpay_order_id,
    paymentId: razorpay_payment_id,
    signature: razorpay_signature,
  })
  if (!ok) return res.status(400).json({ message: 'Payment could not be verified. Please contact support.' })

  const org = await prisma.organization.findUnique({ where: { id: orgId } })
  if (!org) return res.status(404).json({ message: 'Organization not found' })

  // Activate (idempotent — re-verifying an already-active org is harmless).
  const activated = org.active
    ? org
    : await prisma.organization.update({
        where: { id: org.id },
        data: { active: true, subscriptionStatus: 'active' },
      })
  if (!org.active) {
    // Re-resolve the coupon so the invoice records the amount actually charged
    // and the redemption is counted once payment has succeeded.
    const { coupon, discount, finalAmount } = await resolveSignupCoupon(couponCode, activated.subscriptionPlan)
    await recordPaidInvoice(activated, {
      paymentMethod: 'razorpay',
      notes: `Signup · ${razorpay_payment_id}${coupon ? ` · coupon ${coupon.code} (−₹${discount})` : ''}`,
      amount: finalAmount,
    })
    if (coupon) await prisma.coupon.update({ where: { id: coupon.id }, data: { redemptions: { increment: 1 } } })
  }

  const adminUser = await prisma.user.findFirst({
    where: { organizationId: org.id, role: 'admin' },
    orderBy: { createdAt: 'asc' },
  })
  if (!adminUser) return res.status(500).json({ message: 'Admin account missing for this organization.' })
  res.json({ organizationId: org.id, ...sessionFor(adminUser, activated) })
}))

// Tenant-facing usage gauge. Returns the per-resource used/limit pair so the
// admin UI can show "12 / 20 tables" and surface a warning when the cap is
// close. Super-admins targeting an org via x-target-org see that org's usage.
api.get('/usage', requirePerm(), asyncRoute(async (req, res) => {
  const orgId = req.user?.orgId
  if (!orgId) return res.json({ resources: {}, plan: null, limits: {}, isUnlimited: true })
  const [org, tables, users, dishes] = await Promise.all([
    prisma.organization.findUnique({ where: { id: orgId } }),
    prisma.table.count({ where: { organizationId: orgId } }),
    prisma.user.count({ where: { organizationId: orgId } }),
    prisma.dish.count({ where: { organizationId: orgId } }),
  ])
  if (!org) return res.status(404).json({ message: 'Organization not found' })
  const limits = effectiveLimits(org)
  const pack = (used, limit) => ({
    used,
    limit,
    remaining: limit == null ? null : Math.max(0, limit - used),
    isUnlimited: limit == null,
    isAtLimit: limit != null && used >= limit,
    isNearLimit: limit != null && used >= Math.max(1, Math.floor(limit * 0.8)),
    pct: limit == null ? 0 : Math.min(100, Math.round((used / limit) * 100)),
  })
  res.json({
    plan: org.subscriptionPlan,
    planLabel: planMeta(org.subscriptionPlan).label,
    limits,
    resources: {
      tables: pack(tables, limits.tables),
      users: pack(users, limits.users),
      dishes: pack(dishes, limits.dishes),
    },
  })
}))

// ── Platform branding (the SaaS itself) ───────────────────────────────
// Public — no auth, so the customer landing + admin login can show the
// platform name/logo/colour before anyone signs in.
api.get('/platform/branding', asyncRoute(async (req, res) => {
  res.json(await platformBranding.getPlatformBranding())
}))

api.patch('/platform/branding', requirePerm('organizations.manage'), asyncRoute(async (req, res) => {
  const next = await platformBranding.updatePlatformBranding(req.body || {})
  logAudit(req, {
    action: 'update',
    entity: 'platform',
    entityId: 'branding',
    summary: `Platform branding updated → "${next.name}"`,
    metadata: { fields: Object.keys(req.body || {}) },
  })
  res.json(next)
}))

// ── Public restaurant directory ───────────────────────────────────────
// Powers the platform homepage: every active restaurant with its public
// details and average customer rating. Same visibility rule as the public
// branding endpoint below (inactive orgs are hidden). Ratings with no overall
// score are skipped so they don't drag the average to zero.
api.get('/restaurants', asyncRoute(async (req, res) => {
  const [orgs, ratings] = await Promise.all([
    prisma.organization.findMany({
      where: { active: true },
      select: { id: true, name: true, slug: true, address: true, city: true, state: true, pincode: true, latitude: true, longitude: true, logoUrl: true, themeColor: true },
      orderBy: { name: 'asc' },
    }),
    prisma.rating.findMany({
      where: { overall: { gt: 0 } },
      select: { overall: true, order: { select: { organizationId: true } } },
    }),
  ])
  const byOrg = new Map()
  for (const r of ratings) {
    const id = r.order?.organizationId
    if (!id) continue
    const agg = byOrg.get(id) || { sum: 0, count: 0 }
    agg.sum += r.overall
    agg.count += 1
    byOrg.set(id, agg)
  }
  res.json(orgs.map((o) => {
    const agg = byOrg.get(o.id)
    return {
      ...o,
      rating: agg
        ? { average: Math.round((agg.sum / agg.count) * 10) / 10, count: agg.count }
        : { average: null, count: 0 },
    }
  }))
}))

// Visitor's city for the homepage location bar. Public; see reverseCity() for
// how the position is coarsened and not retained. POST so the coordinates sit
// in the body, not the URL, and don't end up in reverse-proxy access logs.
api.post('/geo/city', asyncRoute(async (req, res) => {
  const out = await reverseCity(req.body?.lat, req.body?.lng)
  if (!out) return res.status(404).json({ message: 'City not found' })
  res.set('Cache-Control', 'no-store')
  res.json(out)
}))

// ── Public org branding ───────────────────────────────────────────────
// Customer-facing — returns enough to skin the menu before login.
api.get('/organizations/:slugOrId/branding', asyncRoute(async (req, res) => {
  const key = req.params.slugOrId
  const org = await prisma.organization.findFirst({
    where: { OR: [{ id: key }, { slug: key }] },
  })
  if (!org) return res.status(404).json({ message: 'Organization not found' })
  if (!org.active) return res.status(403).json({ message: 'Organization is inactive' })
  // Customers see a channel only when the plan allows it AND the restaurant
  // has turned it on. A plan-restricted channel is never advertised.
  const allowed = effectiveChannels(org)
  res.json({
    id: org.id,
    name: org.name,
    slug: org.slug,
    logoUrl: org.logoUrl,
    paymentQrUrl: org.paymentQrUrl,
    themeColor: org.themeColor,
    address: org.address,
    city: org.city,
    state: org.state,
    pincode: org.pincode,
    gstNumber: org.gstNumber,
    contactPhone: org.contactPhone,
    contactEmail: org.contactEmail,
    timezone: org.timezone,
    locale: org.locale,
    currency: org.currency,
    currencySymbol: org.currencySymbol,
    gstRate: org.gstRate,
    taxLabel: org.taxLabel,
    businessHours: safeParseHours(org.businessHours),
    tableOrderingEnabled: allowed.table && org.tableOrderingEnabled,
    roomOrderingEnabled: allowed.room && org.roomOrderingEnabled,
    takeawayOrderingEnabled: allowed.takeaway && org.takeawayOrderingEnabled,
    // Which payment methods to surface in the customer checkout.
    paymentMethods: paymentMethodsFor(org),
  })
}))

// ── Public catalog (org-scoped via header) ────────────────────────────
api.get('/categories', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  const cats = await prisma.category.findMany({
    where: { organizationId: org.id },
    orderBy: { order: 'asc' },
  })
  res.json(cats)
}))

api.get('/menu', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  const dishes = await prisma.dish.findMany({
    where: { organizationId: org.id },
  })
  // Public endpoint — never expose what a dish costs the kitchen.
  res.json(dishes.map(({ costPrice: _cost, ...d }) => ({ ...d, tag: d.tag || undefined })))
}))

api.get('/tables/:no', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  const table = await prisma.table.findUnique({
    where: { organizationId_number: { organizationId: org.id, number: req.params.no } },
  })
  if (!table) return res.status(404).json({ message: 'Table not found' })

  // Occupancy from the customer's perspective: a table is "held" when it has
  // any unpaid orders. If those orders came from a different sessionId than
  // the one supplied, the table is considered locked for this customer.
  const sessionId = String(req.query.sessionId || '').trim() || null
  const heldOrders = await prisma.order.findMany({
    where: { organizationId: org.id, tableNo: req.params.no, serviceType: 'table', paymentStatus: { not: 'paid' } },
    select: { id: true, sessionId: true, status: true, createdAt: true },
  })
  let occupiedBy = null
  if (heldOrders.length) {
    const mine = sessionId && heldOrders.some((o) => o.sessionId === sessionId)
    occupiedBy = mine ? 'self' : 'other'
  }
  res.json({
    ...table,
    status: occupiedBy ? 'occupied' : 'available',
    occupiedBy,
    activeOrderCount: heldOrders.length,
  })
}))

// ── Room-service: customer-facing parallels of the table endpoints ──────
api.get('/rooms/:no', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  const room = await prisma.room.findUnique({
    where: { organizationId_number: { organizationId: org.id, number: req.params.no } },
  })
  if (!room) return res.status(404).json({ message: 'Room not found' })
  const sessionId = String(req.query.sessionId || '').trim() || null
  const heldOrders = await prisma.order.findMany({
    where: { organizationId: org.id, tableNo: req.params.no, serviceType: 'room', paymentStatus: { not: 'paid' } },
    select: { id: true, sessionId: true },
  })
  let occupiedBy = null
  if (heldOrders.length) {
    const mine = sessionId && heldOrders.some((o) => o.sessionId === sessionId)
    occupiedBy = mine ? 'self' : 'other'
  }
  res.json({
    ...room,
    status: occupiedBy ? 'occupied' : 'available',
    occupiedBy,
    activeOrderCount: heldOrders.length,
  })
}))

api.get('/rooms/:no/tab', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  const tableNo = String(req.params.no)
  const rows = await prisma.order.findMany({
    where: { organizationId: org.id, tableNo, serviceType: 'room', paymentStatus: { not: 'paid' } },
    include: { items: true, rating: true },
    orderBy: { createdAt: 'asc' },
  })
  const { toApiOrder } = require('./db')
  const orders = rows.map(toApiOrder)
  const totals = orders.reduce(
    (acc, o) => {
      acc.subtotal += o.amounts?.subtotal || 0
      acc.tax += o.amounts?.tax || 0
      acc.tip += o.amounts?.tip || 0
      acc.discount += o.amounts?.discount || 0
      acc.total += o.amounts?.total || 0
      acc.items += (o.items || []).reduce((s, it) => s + (it.qty || 0), 0)
      return acc
    },
    { subtotal: 0, tax: 0, tip: 0, discount: 0, total: 0, items: 0 },
  )
  res.json({
    tableNo,
    serviceType: 'room',
    orderCount: orders.length,
    totals,
    orders: orders.map((o) => ({
      id: o.id,
      status: o.status,
      createdAt: o.createdAt,
      paymentStatus: o.paymentStatus,
      etaMinutes: o.etaMinutes,
      queuePosition: o.queuePosition,
      amounts: o.amounts,
      itemCount: (o.items || []).reduce((s, it) => s + (it.qty || 0), 0),
      items: (o.items || []).map((it) => ({ name: it.name, qty: it.qty, price: it.price })),
    })),
  })
}))

api.get('/tables/:no/tab', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  const tableNo = String(req.params.no)
  const rows = await prisma.order.findMany({
    where: { organizationId: org.id, tableNo, serviceType: 'table', paymentStatus: { not: 'paid' } },
    include: { items: true, rating: true },
    orderBy: { createdAt: 'asc' },
  })
  const { toApiOrder } = require('./db')
  const orders = rows.map(toApiOrder)
  const totals = orders.reduce(
    (acc, o) => {
      acc.subtotal += o.amounts?.subtotal || 0
      acc.tax += o.amounts?.tax || 0
      acc.tip += o.amounts?.tip || 0
      acc.discount += o.amounts?.discount || 0
      acc.total += o.amounts?.total || 0
      acc.items += (o.items || []).reduce((s, it) => s + (it.qty || 0), 0)
      return acc
    },
    { subtotal: 0, tax: 0, tip: 0, discount: 0, total: 0, items: 0 },
  )
  res.json({
    tableNo,
    orderCount: orders.length,
    totals,
    orders: orders.map((o) => ({
      id: o.id,
      status: o.status,
      createdAt: o.createdAt,
      paymentStatus: o.paymentStatus,
      etaMinutes: o.etaMinutes,
      queuePosition: o.queuePosition,
      amounts: o.amounts,
      itemCount: (o.items || []).reduce((s, it) => s + (it.qty || 0), 0),
      items: (o.items || []).map((it) => ({ name: it.name, qty: it.qty, price: it.price })),
    })),
  })
}))

// ── Orders (customer) ─────────────────────────────────────────────────
api.post('/orders', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  const { tableNo, sessionId, items, payment, amounts, loyalty: loyaltyInput, contact } = req.body || {}
  const serviceType = ['room', 'takeaway'].includes(req.body?.serviceType)
    ? req.body.serviceType
    : 'table'
  if (!Array.isArray(items) || !items.length) {
    return res.status(400).json({ message: 'items are required' })
  }
  // Takeaway has no physical location; table/room require a number.
  if (serviceType !== 'takeaway' && !tableNo) {
    return res.status(400).json({ message: 'tableNo is required' })
  }
  // Takeaway guests aren't at a table, so staff need a number to reach them
  // (order ready, item unavailable). Indian mobile: 10 digits starting 6–9;
  // a +91 / 0 prefix is tolerated. Other channels don't collect one.
  let contactPhone = null
  if (serviceType === 'takeaway') {
    contactPhone = loyalty.normalizePhone(contact?.phone)
    if (!contactPhone || !/^[6-9]\d{9}$/.test(contactPhone)) {
      return res.status(400).json({
        code: 'contact_phone_required',
        field: 'contactPhone',
        message: 'Please enter a valid 10-digit mobile number for your takeaway order.',
      })
    }
  }

  // Channel gate: refuse orders for a service type that the plan doesn't allow
  // or the tenant has switched off. Effective availability = allowed && enabled.
  const allowedChannels = effectiveChannels(org)
  const channelEnabled = {
    table: org.tableOrderingEnabled,
    room: org.roomOrderingEnabled,
    takeaway: org.takeawayOrderingEnabled,
  }
  if (!(allowedChannels[serviceType] && channelEnabled[serviceType])) {
    const niceName = serviceType === 'room' ? 'Room service' : serviceType === 'takeaway' ? 'Takeaway' : 'Table ordering'
    return res.status(403).json({ code: 'channel_disabled', message: `${niceName} is not available here.` })
  }

  // Payment-method gate: refuse an order whose chosen method the restaurant has
  // switched off (e.g. a stale client trying to "Pay Later" after it was
  // disabled). Methods are settled later by the cashier regardless.
  const chosenMethod = payment?.method
  if (chosenMethod) {
    const methods = paymentMethodsFor(org)
    const flag = ORDER_METHOD_FLAG[chosenMethod]
    if (flag && methods[flag] === false) {
      return res.status(403).json({
        code: 'payment_method_disabled',
        message: 'That payment method is not available here. Please pick another.',
      })
    }
  }

  const label = serviceType === 'room' ? 'Room' : 'Table'

  // Busy guard: refuse to take an order on a table/room that another customer
  // (different sessionId) has an open tab on. Same-session adds are allowed.
  // Takeaway orders are independent (no shared location) so they skip this.
  if (serviceType !== 'takeaway') {
    const heldByOther = await prisma.order.findFirst({
      where: {
        organizationId: org.id,
        tableNo: String(tableNo),
        serviceType,
        paymentStatus: { not: 'paid' },
        ...(sessionId ? { sessionId: { not: sessionId } } : {}),
      },
    })
    if (heldByOther) {
      return res.status(409).json({
        code: 'table_occupied',
        message: `${label} ${tableNo} is currently occupied by another customer. Please pick a different ${label.toLowerCase()}.`,
      })
    }
  }

  try {
    const order = await createOrder({
      organizationId: org.id,
      tableNo,
      serviceType,
      sessionId,
      items,
      payment,
      amounts,
      loyalty: loyaltyInput,
      contactPhone,
    })
    res.status(201).json(order)
  } catch (e) {
    if (e.status === 400) return res.status(400).json({ message: e.message })
    throw e
  }
}))

api.get('/loyalty/lookup', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  const member = await loyalty.findMember(req.query.phone, org.id)
  if (!member) return res.json({ exists: false })
  res.json({
    exists: true,
    phone: member.phone,
    name: member.name,
    points: member.points,
    visits: member.visits,
  })
}))

api.post('/loyalty/join', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  const { phone, name } = req.body || {}
  const member = await loyalty.upsertMember({ phone, name, organizationId: org.id })
  if (!member) return res.status(400).json({ message: 'Valid phone required' })
  res.json({
    phone: member.phone,
    name: member.name,
    points: member.points,
    visits: member.visits,
  })
}))

api.get('/orders/:id', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  const order = await getOrder(req.params.id, { organizationId: org.id })
  if (!order) return res.status(404).json({ message: 'Order not found' })
  res.json(order)
}))

// Customer picks how they'll pay from the post-order popup (scan QR vs cash at
// counter). Public + org-scoped; records intent only — the cashier still
// confirms the actual payment from the billing desk.
api.patch('/orders/:id/payment-method', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  const { method } = req.body || {}
  try {
    const order = await setPaymentMethod(req.params.id, method, { organizationId: org.id })
    if (!order) return res.status(404).json({ message: 'Order not found' })
    res.json(order)
  } catch (e) {
    if (e.status === 400) return res.status(400).json({ message: e.message })
    throw e
  }
}))

api.post('/orders/:id/rating', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  const { food, service, overall, comments } = req.body || {}
  if (!overall) return res.status(400).json({ message: 'Overall rating is required' })
  const order = await saveRating(req.params.id, {
    food, service, overall, comments, organizationId: org.id,
  })
  if (!order) return res.status(404).json({ message: 'Order not found' })
  res.json(order)
}))

// ── AI assistant (Gemini) ─────────────────────────────────────────────
// Customer-facing endpoints are public + org-scoped (same header contract as
// the menu). Admin endpoints ride the normal permission middleware. All of
// them 503 with a clear message when GEMINI_API_KEY isn't configured — the
// frontend hides the AI surfaces in that case.

// AI is a premium entitlement: the platform admin enables it per plan
// (Plan.aiEnabled) and can pin a per-tenant override (Organization.aiAllowed).
// Everything AI checks effectiveAi(org) — no entitlement, no AI.
const AI_NOT_IN_PLAN = {
  code: 'ai_not_in_plan',
  message: 'AI features are not included in the current subscription plan.',
}

// Resolve the org for admin AI endpoints and enforce the entitlement.
// Responds 403 and returns null when the tenant isn't entitled.
async function requireAiEntitledOrg(req, res) {
  const org = req.user?.orgId
    ? await prisma.organization.findUnique({ where: { id: req.user.orgId } })
    : null
  if (!org || !effectiveAi(org)) {
    res.status(403).json(AI_NOT_IN_PLAN)
    return null
  }
  return org
}

// Feature discovery for both surfaces: admin consoles resolve their org from
// the JWT; customer pages send the x-organization-id header. `reason` lets
// the UI distinguish "no key configured" from "not in this tenant's plan".
api.get('/ai/status', asyncRoute(async (req, res) => {
  if (!ai.enabled()) return res.json({ enabled: false, reason: 'not_configured' })
  const header = req.headers.authorization || ''
  const payload = verifyToken(header.startsWith('Bearer ') ? header.slice(7) : null)
  let org = null
  if (payload?.orgId) {
    org = await prisma.organization.findUnique({ where: { id: payload.orgId } })
  }
  if (!org) {
    const raw = String(req.headers['x-organization-id'] || '').trim()
    if (raw) {
      org = await prisma.organization.findFirst({
        where: { OR: [{ id: raw }, { slug: raw }], active: true },
      })
    }
  }
  if (!org) return res.json({ enabled: false, reason: 'no_org' })
  if (!effectiveAi(org)) return res.json({ enabled: false, reason: 'not_in_plan' })
  res.json({ enabled: true })
}))

// The AI Waiter chat: recommendations, diet suggestions (veg/vegan/Jain/
// high-protein), combos, multilingual replies, cart/order questions.
// Returns { reply, suggestions } where suggestions are full dish objects the
// UI renders as add-to-cart cards.
api.post('/ai/chat', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  if (!effectiveAi(org)) return res.status(403).json(AI_NOT_IN_PLAN)
  ai.checkRateLimit(org.id)

  const { messages, locale, context } = req.body || {}
  const history = (Array.isArray(messages) ? messages : [])
    .filter((m) => m && typeof m.text === 'string' && m.text.trim())
    .slice(-12) // keep the prompt small: last few turns are plenty
    .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', text: m.text.slice(0, 1000) }))
  if (!history.length || history[history.length - 1].role !== 'user') {
    return res.status(400).json({ message: 'messages must end with a user message' })
  }

  const [dishes, categories] = await Promise.all([
    prisma.dish.findMany({ where: { organizationId: org.id } }),
    prisma.category.findMany({ where: { organizationId: org.id }, orderBy: { order: 'asc' } }),
  ])

  const system = ai.waiterSystemPrompt({ org, dishes, categories, locale, context })
  const out = await ai.generate({ system, messages: history, json: true, temperature: 0.7 })

  const reply = typeof out.reply === 'string' && out.reply.trim() ? out.reply.trim() : null
  if (!reply) return res.status(502).json({ message: 'The AI could not answer — please try again.' })
  const byId = new Map(dishes.map((d) => [d.id, d]))
  const suggestions = (Array.isArray(out.suggestedDishIds) ? out.suggestedDishIds : [])
    .map((id) => byId.get(String(id)))
    .filter((d) => d && d.available && !(d.trackStock && d.stock === 0))
    .slice(0, 4)
  res.json({ reply, suggestions })
}))

// Friendly AI order summary shown on the tracking page, in the guest's language.
api.get('/ai/order-summary/:orderId', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  if (!effectiveAi(org)) return res.status(403).json(AI_NOT_IN_PLAN)
  const order = await getOrder(req.params.orderId, { organizationId: org.id })
  if (!order) return res.status(404).json({ message: 'Order not found' })
  ai.checkRateLimit(org.id)
  const prompt = ai.orderSummaryPrompt({ order, org, locale: String(req.query.locale || 'en') })
  const summary = await ai.generate({ messages: [{ role: 'user', text: prompt }], temperature: 0.5, maxOutputTokens: 200 })
  res.json({ summary })
}))

// Admin: write an appetising menu description from the dish facts.
api.post('/ai/describe-dish', requirePerm('menu.manage'), asyncRoute(async (req, res) => {
  if (!(await requireAiEntitledOrg(req, res))) return
  const { name, category, isVeg, spice, tag, notes } = req.body || {}
  if (!name || !String(name).trim()) return res.status(400).json({ message: 'Dish name is required' })
  ai.checkRateLimit(req.user.orgId)
  const prompt = ai.dishDescriptionPrompt({
    name: String(name).slice(0, 120),
    category: category ? String(category).slice(0, 60) : '',
    isVeg: isVeg !== false,
    spice,
    tag: tag ? String(tag).slice(0, 60) : '',
    notes: notes ? String(notes).slice(0, 300) : '',
  })
  const description = await ai.generate({ messages: [{ role: 'user', text: prompt }], temperature: 0.8, maxOutputTokens: 120 })
  res.json({ description: description.replace(/^["“]|["”]$/g, '') })
}))

// Admin: summarise recent customer reviews. Cached per org for 10 minutes so
// dashboard refreshes don't burn free-tier quota.
const reviewSummaryCache = new Map() // orgId -> { at, data }
api.get('/ai/review-summary', requirePerm('dashboard.view'), asyncRoute(async (req, res) => {
  if (!ai.enabled()) return res.json({ enabled: false })
  // Silent (non-403) disable so the dashboard card simply doesn't render.
  const entitledOrg = req.user.orgId
    ? await prisma.organization.findUnique({ where: { id: req.user.orgId } })
    : null
  if (!entitledOrg || !effectiveAi(entitledOrg)) return res.json({ enabled: false })
  const orgId = req.user.orgId
  const cached = reviewSummaryCache.get(orgId)
  if (cached && Date.now() - cached.at < 10 * 60_000) return res.json(cached.data)

  const ratings = await prisma.rating.findMany({
    where: { order: { organizationId: orgId } },
    orderBy: { createdAt: 'desc' },
    take: 100,
  })
  if (ratings.length < 3) {
    return res.json({ enabled: true, count: ratings.length, summary: null })
  }
  ai.checkRateLimit(orgId)
  const out = await ai.generate({
    messages: [{ role: 'user', text: ai.reviewSummaryPrompt(ratings) }],
    json: true,
    temperature: 0.4,
  })
  const avg = (key) => Math.round((ratings.reduce((s, r) => s + (r[key] || 0), 0) / ratings.length) * 10) / 10
  const data = {
    enabled: true,
    count: ratings.length,
    averages: { food: avg('food'), service: avg('service'), overall: avg('overall') },
    summary: typeof out.summary === 'string' ? out.summary : '',
    highlights: Array.isArray(out.highlights) ? out.highlights.slice(0, 3) : [],
    improvements: Array.isArray(out.improvements) ? out.improvements.slice(0, 3) : [],
    sentiment: ['positive', 'mixed', 'negative'].includes(out.sentiment) ? out.sentiment : 'mixed',
  }
  reviewSummaryCache.set(orgId, { at: Date.now(), data })
  res.json(data)
}))

// Admin: "Ask your data" — natural-language questions over the org's own
// pre-aggregated business snapshot (see insights.js for the safety model).
api.post('/ai/insights', requirePerm('reports.view'), asyncRoute(async (req, res) => {
  if (!ai.enabled()) {
    return res.status(503).json({ message: 'AI is not configured. Set GEMINI_API_KEY on the server.' })
  }
  if (!(await requireAiEntitledOrg(req, res))) return
  const { question, history } = req.body || {}
  const q = String(question || '').trim()
  if (!q) return res.status(400).json({ message: 'question is required' })
  ai.checkRateLimit(req.user.orgId)

  const snapshot = await insights.snapshotFor(req.user.orgId)
  // A little history lets follow-ups ("and compared to last week?") work.
  const messages = [
    ...(Array.isArray(history) ? history : [])
      .filter((m) => m && typeof m.text === 'string' && m.text.trim())
      .slice(-6)
      .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', text: m.text.slice(0, 800) })),
    { role: 'user', text: q.slice(0, 500) },
  ]
  const out = await ai.generate({
    system: insights.analystSystemPrompt(snapshot),
    messages,
    json: true,
    temperature: 0.3,
    maxOutputTokens: 1500,
  })

  const table =
    out.table && Array.isArray(out.table.columns) && Array.isArray(out.table.rows)
      ? {
          title: String(out.table.title || ''),
          columns: out.table.columns.map(String).slice(0, 6),
          rows: out.table.rows.slice(0, 10).map((r) => (Array.isArray(r) ? r.map(String).slice(0, 6) : [String(r)])),
        }
      : null
  res.json({
    answer: typeof out.answer === 'string' ? out.answer : 'I could not work that out — please try rephrasing.',
    table,
    followups: (Array.isArray(out.followups) ? out.followups : []).map(String).slice(0, 3),
  })
}))

// ── Admin: dashboards & orders ────────────────────────────────────────
api.get('/admin/overview', requirePerm('dashboard.view'), asyncRoute(async (req, res) => {
  const orders = await listOrders({ organizationId: req.user.orgId })
  const completed = orders.filter((o) => o.status === 'served')
  const revenue = completed.reduce((s, o) => s + (o.amounts?.total || 0), 0)
  const dishCounts = new Map()
  completed.forEach((o) =>
    o.items.forEach((it) => {
      dishCounts.set(it.name, (dishCounts.get(it.name) || 0) + it.qty)
    }),
  )
  const popular = [...dishCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([name, qty]) => ({ name, qty }))
  const tableCount = await prisma.table.count({ where: orgScope(req) })
  res.json({
    totals: {
      revenue,
      orders: orders.length,
      activeOrders: orders.filter((o) => o.status !== 'served').length,
      tables: tableCount,
    },
    popular,
    recent: orders.slice(0, 8).map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber ?? null,
      tableNo: o.tableNo,
      status: o.status,
      total: o.amounts?.total,
      createdAt: o.createdAt,
    })),
  })
}))

api.get('/admin/orders', requirePerm('orders.view'), asyncRoute(async (req, res) => {
  res.json(await listOrders({ status: req.query.status, organizationId: req.user.orgId }))
}))

api.patch('/admin/orders/:id/status', requirePerm('orders.update'), asyncRoute(async (req, res) => {
  const { status } = req.body || {}
  if (!STATUS_FLOW.includes(status)) {
    return res.status(400).json({ message: 'Invalid status' })
  }
  let updated
  try {
    updated = await setOrderStatus(req.params.id, status, { organizationId: req.user.orgId })
  } catch (e) {
    if (e.code === 'payment_required') {
      return res.status(409).json({ message: e.message, code: e.code })
    }
    throw e
  }
  if (!updated) return res.status(404).json({ message: 'Order not found' })
  logAudit(req, {
    action: 'status_change',
    entity: 'order',
    entityId: updated.id,
    summary: `Order #${updated.orderNumber ?? updated.id.slice(-6).toUpperCase()} → ${status} (T${updated.tableNo})`,
    metadata: { status, tableNo: updated.tableNo },
  })
  res.json(updated)
}))

// ── Admin: restaurant settings (self-service) ─────────────────────────
// The tenant admin/manager edits their own org's customer-facing details —
// notably the payment QR image shown in the post-order checkout popup. Always
// scoped to the caller's own org; super-admins keep the broader
// /super-admin/organizations endpoints for cross-tenant edits.
// Free-text fields a restaurant can set as-is. Profile fields with a format
// (name, logo, colour, contact, GSTIN, locale, currency, hours) go through
// profileFields() below instead.
const ORG_SETTINGS_FIELDS = ['paymentQrUrl', 'address']

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/
const LOCALES = ['en', 'hi', 'bn']

// Validates the company-profile fields present in `b` and returns the
// Prisma update data for them. Throws httpError(400) naming the bad field.
function profileFields(b) {
  const data = {}
  const bad = (field, message) => {
    throw httpError(400, message, { field })
  }
  const text = (key) => String(b[key] ?? '').trim()
  if ('name' in b) {
    const name = text('name')
    if (!name) bad('name', 'Restaurant name is required')
    if (name.length > 80) bad('name', 'Restaurant name must be at most 80 characters')
    data.name = name
  }
  if ('logoUrl' in b) {
    const url = text('logoUrl')
    if (url && !/^https?:\/\/\S+$/i.test(url) && !/^\/uploads\/\S+$/.test(url)) bad('logoUrl', 'Logo must be an uploaded image or a web address starting with http')
    if (url.length > 500) bad('logoUrl', 'Logo address is too long')
    data.logoUrl = url
  }
  if ('themeColor' in b) {
    const c = text('themeColor')
    if (!/^#[0-9a-f]{6}$/i.test(c)) bad('themeColor', 'Theme colour must be a hex colour like #ea580c')
    data.themeColor = c.toLowerCase()
  }
  if ('contactPhone' in b) {
    const p = text('contactPhone')
    if (p && (!/^[+\d\s()-]{7,20}$/.test(p) || p.replace(/\D/g, '').length < 7)) bad('contactPhone', 'Enter a valid contact phone number')
    data.contactPhone = p
  }
  if ('contactEmail' in b) {
    const e = text('contactEmail')
    if (e && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 120)) bad('contactEmail', 'Enter a valid email address')
    data.contactEmail = e
  }
  if ('gstNumber' in b) {
    const g = text('gstNumber').toUpperCase().replace(/\s+/g, '')
    if (g && !GSTIN.test(g)) bad('gstNumber', 'GSTIN must be 15 characters, like 29AAACM1234A1ZN')
    data.gstNumber = g
  }
  if ('timezone' in b) {
    const tz = text('timezone')
    try {
      new Intl.DateTimeFormat('en', { timeZone: tz })
    } catch {
      bad('timezone', 'Pick a valid timezone, e.g. Asia/Kolkata')
    }
    if (!tz) bad('timezone', 'Pick a valid timezone, e.g. Asia/Kolkata')
    data.timezone = tz
  }
  if ('locale' in b) {
    if (!LOCALES.includes(b.locale)) bad('locale', 'Language must be English, Hindi or Bengali')
    data.locale = b.locale
  }
  if ('currency' in b) {
    const c = text('currency').toUpperCase()
    if (!/^[A-Z]{3}$/.test(c)) bad('currency', 'Currency must be a 3-letter code like INR')
    data.currency = c
  }
  if ('currencySymbol' in b) {
    const sym = text('currencySymbol')
    if (!sym || sym.length > 4) bad('currencySymbol', 'Currency symbol must be 1 to 4 characters')
    data.currencySymbol = sym
  }
  if ('businessHours' in b) {
    const rows = Array.isArray(b.businessHours) ? b.businessHours : null
    if (!rows || rows.length > 7) bad('businessHours', 'Business hours are not in the expected format')
    const seen = new Set()
    data.businessHours = JSON.stringify(
      rows.map((r) => {
        const day = String(r?.day || '')
        if (!DAY_KEYS.includes(day) || seen.has(day)) bad('businessHours', 'Business hours are not in the expected format')
        seen.add(day)
        if (r.closed) return { day, open: '', close: '', closed: true }
        const open = String(r.open || '')
        const close = String(r.close || '')
        if (!HHMM.test(open) || !HHMM.test(close)) bad('businessHours', `Set both opening and closing time for ${day[0].toUpperCase() + day.slice(1)}, or mark it closed`)
        return { day, open, close, closed: false }
      }),
    )
  }
  return data
}

const ORG_SETTINGS_BOOL_FIELDS = ['tableOrderingEnabled', 'roomOrderingEnabled', 'takeawayOrderingEnabled']
// Payment-method toggles — plain tenant preferences (no plan gating).
const ORG_PAYMENT_BOOL_FIELDS = [
  'payCashEnabled', 'payUpiEnabled', 'payCardEnabled', 'payQrEnabled', 'payLaterEnabled',
]

function orgSettingsView(org) {
  return {
    id: org.id,
    name: org.name,
    slug: org.slug,
    logoUrl: org.logoUrl,
    paymentQrUrl: org.paymentQrUrl,
    themeColor: org.themeColor,
    address: org.address,
    city: org.city,
    state: org.state,
    pincode: org.pincode,
    gstNumber: org.gstNumber,
    contactPhone: org.contactPhone,
    contactEmail: org.contactEmail,
    gstRate: org.gstRate,
    taxLabel: org.taxLabel,
    latitude: org.latitude,
    longitude: org.longitude,
    timezone: org.timezone,
    locale: org.locale,
    currency: org.currency,
    currencySymbol: org.currencySymbol,
    businessHours: safeParseHours(org.businessHours),
    // Read-only for the tenant; shown on the profile page for reference.
    subscriptionPlan: org.subscriptionPlan,
    tableOrderingEnabled: org.tableOrderingEnabled,
    roomOrderingEnabled: org.roomOrderingEnabled,
    takeawayOrderingEnabled: org.takeawayOrderingEnabled,
    payCashEnabled: org.payCashEnabled !== false,
    payUpiEnabled: org.payUpiEnabled !== false,
    payCardEnabled: org.payCardEnabled !== false,
    payQrEnabled: org.payQrEnabled !== false,
    payLaterEnabled: org.payLaterEnabled === true,
    // Which channels the plan/platform allows. The tenant's settings UI hides
    // toggles for channels that aren't allowed, and the PATCH below refuses to
    // enable one. The platform admin controls this from the super-admin console.
    allowedChannels: effectiveChannels(org),
  }
}

api.get('/admin/organization', requirePerm('settings.manage'), asyncRoute(async (req, res) => {
  const org = await prisma.organization.findUnique({ where: { id: req.user.orgId } })
  if (!org) return res.status(404).json({ message: 'Organization not found' })
  res.json(orgSettingsView(org))
}))

api.patch('/admin/organization', requirePerm('settings.manage'), asyncRoute(async (req, res) => {
  const org = await prisma.organization.findUnique({ where: { id: req.user.orgId } })
  if (!org) return res.status(404).json({ message: 'Organization not found' })
  const b = req.body || {}
  const data = {}
  for (const key of ORG_SETTINGS_FIELDS) {
    if (key in b) data[key] = String(b[key] ?? '')
  }
  Object.assign(data, profileFields(b))
  Object.assign(data, addressParts(b))
  Object.assign(data, await coordsForSave({ ...b, ...data }, org))
  // Taxes: the restaurant-wide default GST rate (0 = no tax) and the label
  // printed on bills. Dishes can override the rate individually.
  if ('gstRate' in b && Number.isFinite(Number(b.gstRate))) {
    data.gstRate = Math.max(0, Math.min(100, Number(b.gstRate)))
  }
  if ('taxLabel' in b) data.taxLabel = String(b.taxLabel || 'GST').slice(0, 20)
  // The tenant can only toggle channels their plan allows; trying to enable a
  // restricted one is refused (the UI hides it, this is the server-side guard).
  const allowed = effectiveChannels(org)
  for (const key of ORG_SETTINGS_BOOL_FIELDS) {
    if (!(key in b)) continue
    const channel = key.replace('OrderingEnabled', '') // table | room | takeaway
    if (b[key] && !allowed[channel]) {
      return res.status(403).json({
        code: 'channel_not_allowed',
        message: `${channel.charAt(0).toUpperCase() + channel.slice(1)} ordering isn't included in your plan.`,
      })
    }
    data[key] = Boolean(b[key])
  }
  for (const key of ORG_PAYMENT_BOOL_FIELDS) {
    if (key in b) data[key] = Boolean(b[key])
  }
  if (!Object.keys(data).length) {
    return res.status(400).json({ message: 'No editable fields supplied' })
  }
  const updated = await prisma.organization.update({ where: { id: org.id }, data })
  logAudit(req, {
    action: 'update',
    entity: 'organization',
    entityId: updated.id,
    summary: 'name' in data && data.name !== org.name ? `Restaurant renamed "${org.name}" → "${data.name}"` : 'Restaurant settings updated',
    metadata: { fields: Object.keys(data) },
  })
  res.json(orgSettingsView(updated))
}))

// ── Admin: Menu CRUD ──────────────────────────────────────────────────
// ── Menu categories ───────────────────────────────────────────────────
api.get('/admin/categories', requirePerm('menu.manage'), asyncRoute(async (req, res) => {
  const cats = await prisma.category.findMany({
    where: orgScope(req),
    orderBy: { order: 'asc' },
  })
  res.json(cats)
}))

api.post('/admin/categories', requirePerm('menu.manage'), asyncRoute(async (req, res) => {
  const b = req.body || {}
  const name = String(b.name || '').trim()
  if (!name) return res.status(400).json({ message: 'name is required' })

  // Default ordering: append to the end of the org's existing categories.
  const last = await prisma.category.findFirst({
    where: { organizationId: req.user.orgId },
    orderBy: { order: 'desc' },
    select: { order: true },
  })
  const order = Number.isFinite(b.order) ? Number(b.order) : (last?.order || 0) + 1

  const created = await prisma.category.create({
    data: {
      id: `cat_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      organizationId: req.user.orgId,
      name,
      emoji: String(b.emoji || '🍽️').trim() || '🍽️',
      order,
    },
  })
  logAudit(req, {
    action: 'create',
    entity: 'category',
    entityId: created.id,
    summary: `Added category "${created.name}"`,
    metadata: { name: created.name, emoji: created.emoji },
  })
  res.status(201).json(created)
}))

api.patch('/admin/categories/:id', requirePerm('menu.manage'), asyncRoute(async (req, res) => {
  const target = await prisma.category.findFirst({
    where: { id: req.params.id, ...orgScope(req) },
  })
  if (!target) return res.status(404).json({ message: 'Category not found' })
  const b = req.body || {}
  const data = {}
  if ('name' in b) {
    const name = String(b.name || '').trim()
    if (!name) return res.status(400).json({ message: 'name cannot be empty' })
    data.name = name
  }
  if ('emoji' in b) data.emoji = String(b.emoji || '🍽️').trim() || '🍽️'
  if ('order' in b && Number.isFinite(b.order)) data.order = Number(b.order)
  const updated = await prisma.category.update({ where: { id: target.id }, data })
  logAudit(req, {
    action: 'update',
    entity: 'category',
    entityId: updated.id,
    summary: `Edited category "${updated.name}"`,
    metadata: { name: updated.name, emoji: updated.emoji },
  })
  res.json(updated)
}))

api.delete('/admin/categories/:id', requirePerm('menu.manage'), asyncRoute(async (req, res) => {
  const target = await prisma.category.findFirst({
    where: { id: req.params.id, ...orgScope(req) },
  })
  if (!target) return res.status(404).json({ message: 'Category not found' })
  // Refuse to delete a category that still has dishes — orphaned dishes would
  // break the menu (a dish's categoryId must point to a real category).
  const dishCount = await prisma.dish.count({
    where: { categoryId: target.id, ...orgScope(req) },
  })
  if (dishCount > 0) {
    return res.status(409).json({
      message: `Move or delete the ${dishCount} dish(es) in "${target.name}" first.`,
    })
  }
  const removed = await prisma.category.delete({ where: { id: target.id } })
  logAudit(req, {
    action: 'delete',
    entity: 'category',
    entityId: removed.id,
    summary: `Deleted category "${removed.name}"`,
    metadata: { name: removed.name },
  })
  res.json(removed)
}))

// Staff view of the menu — same rows as /menu but WITH costPrice, so the
// editor can show and preserve each dish's kitchen cost.
api.get('/admin/menu', requirePerm('menu.manage'), asyncRoute(async (req, res) => {
  const dishes = await prisma.dish.findMany({ where: orgScope(req) })
  res.json(dishes.map((d) => ({ ...d, tag: d.tag || undefined })))
}))

api.post('/admin/menu', requirePerm('menu.manage'), asyncRoute(async (req, res) => {
  const d = req.body || {}
  if (!d.name || !d.categoryId || !d.price) {
    return res.status(400).json({ message: 'name, categoryId, price required' })
  }
  // Category must belong to the caller's org.
  const cat = await prisma.category.findFirst({
    where: { id: String(d.categoryId), organizationId: req.user.orgId },
  })
  if (!cat) return res.status(400).json({ message: 'Category not found in this organization' })

  await enforcePlanLimit(req, 'dishes')

  const created = await prisma.dish.create({
    data: {
      id: `d_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      organizationId: req.user.orgId,
      name: String(d.name),
      description: String(d.description || ''),
      categoryId: String(d.categoryId),
      price: Number(d.price),
      image: String(d.image || ''),
      isVeg: Boolean(d.isVeg),
      spice: Math.min(3, Math.max(0, Number(d.spice) || 0)),
      // Kitchen cost per portion. Empty/absent → null → "not costed yet";
      // profit reports skip the dish instead of assuming 100% margin.
      costPrice:
        d.costPrice === '' || d.costPrice == null
          ? null
          : Math.max(0, Number(d.costPrice) || 0),
      // Empty/absent → null → "use the restaurant's default GST rate".
      gstRate:
        d.gstRate === '' || d.gstRate == null
          ? null
          : Math.min(100, Math.max(0, Number(d.gstRate) || 0)),
      available: d.available !== false,
      tag: d.tag || null,
      trackStock: Boolean(d.trackStock),
      stock: Math.max(0, Number(d.stock) || 0),
      lowStockAt: Math.max(0, Number(d.lowStockAt) || 5),
      prepMinutes: Math.max(0, Math.min(120, Number(d.prepMinutes) || 0)),
    },
  })
  logAudit(req, {
    action: 'create',
    entity: 'dish',
    entityId: created.id,
    summary: `Added "${created.name}" (₹${created.price})`,
    metadata: { name: created.name, price: created.price, categoryId: created.categoryId },
  })
  res.status(201).json({ ...created, tag: created.tag || undefined })
}))

api.patch('/admin/menu/:id', requirePerm('menu.manage'), asyncRoute(async (req, res) => {
  const before = await prisma.dish.findFirst({
    where: { id: req.params.id, ...orgScope(req) },
  })
  if (!before) return res.status(404).json({ message: 'Dish not found' })
  const data = {}
  const b = req.body || {}
  if ('name' in b) data.name = String(b.name)
  if ('description' in b) data.description = String(b.description)
  if ('categoryId' in b) data.categoryId = String(b.categoryId)
  if ('price' in b) data.price = Number(b.price)
  if ('image' in b) data.image = String(b.image)
  if ('isVeg' in b) data.isVeg = Boolean(b.isVeg)
  if ('spice' in b) data.spice = Math.min(3, Math.max(0, Number(b.spice) || 0))
  if ('costPrice' in b) {
    data.costPrice =
      b.costPrice === '' || b.costPrice == null
        ? null
        : Math.max(0, Number(b.costPrice) || 0)
  }
  if ('gstRate' in b) {
    data.gstRate =
      b.gstRate === '' || b.gstRate == null
        ? null
        : Math.min(100, Math.max(0, Number(b.gstRate) || 0))
  }
  if ('available' in b) data.available = Boolean(b.available)
  if ('tag' in b) data.tag = b.tag || null
  if ('trackStock' in b) data.trackStock = Boolean(b.trackStock)
  if ('stock' in b) data.stock = Math.max(0, Number(b.stock) || 0)
  if ('lowStockAt' in b) data.lowStockAt = Math.max(0, Number(b.lowStockAt) || 5)
  if ('prepMinutes' in b) data.prepMinutes = Math.max(0, Math.min(120, Number(b.prepMinutes) || 0))
  const updated = await prisma.dish.update({ where: { id: before.id }, data })
  const changed = Object.keys(data).filter((k) => before[k] !== updated[k])
  let summary = `Edited "${updated.name}"`
  if (changed.includes('available')) {
    summary = updated.available ? `Made "${updated.name}" available` : `Marked "${updated.name}" sold out`
  } else if (changed.includes('price')) {
    summary = `Price: "${updated.name}" ₹${before.price} → ₹${updated.price}`
  }
  logAudit(req, {
    action: 'update',
    entity: 'dish',
    entityId: updated.id,
    summary,
    metadata: { changed, before: Object.fromEntries(changed.map((k) => [k, before[k]])), after: Object.fromEntries(changed.map((k) => [k, updated[k]])) },
  })
  res.json({ ...updated, tag: updated.tag || undefined })
}))

api.delete('/admin/menu/:id', requirePerm('menu.delete'), asyncRoute(async (req, res) => {
  const target = await prisma.dish.findFirst({
    where: { id: req.params.id, ...orgScope(req) },
  })
  if (!target) return res.status(404).json({ message: 'Dish not found' })
  const removed = await prisma.dish.delete({ where: { id: target.id } })
  logAudit(req, {
    action: 'delete',
    entity: 'dish',
    entityId: removed.id,
    summary: `Deleted "${removed.name}"`,
    metadata: { name: removed.name, price: removed.price },
  })
  res.json(removed)
}))

// ── Inventory ─────────────────────────────────────────────────────────
api.post('/admin/menu/:id/restock', requirePerm('inventory.manage'), asyncRoute(async (req, res) => {
  const { add, set, lowStockAt } = req.body || {}
  const dish = await prisma.dish.findFirst({
    where: { id: req.params.id, ...orgScope(req) },
  })
  if (!dish) return res.status(404).json({ message: 'Dish not found' })

  const data = { trackStock: true }
  if (typeof set === 'number' && set >= 0) data.stock = Math.floor(set)
  else if (typeof add === 'number') data.stock = Math.max(0, dish.stock + Math.floor(add))
  if (typeof lowStockAt === 'number' && lowStockAt >= 0) data.lowStockAt = Math.floor(lowStockAt)
  if (data.stock !== undefined && data.stock > 0) data.available = true

  const updated = await prisma.dish.update({ where: { id: dish.id }, data })
  logAudit(req, {
    action: 'update',
    entity: 'dish',
    entityId: updated.id,
    summary:
      typeof set === 'number'
        ? `Set stock of "${updated.name}" to ${updated.stock}`
        : `Restocked "${updated.name}": ${dish.stock} → ${updated.stock}`,
    metadata: { before: dish.stock, after: updated.stock, lowStockAt: updated.lowStockAt },
  })
  realtime.emitStockEvent('dish:restocked', updated)
  res.json({ ...updated, tag: updated.tag || undefined })
}))

api.get('/admin/inventory/low', requirePerm('inventory.manage'), asyncRoute(async (req, res) => {
  const dishes = await prisma.dish.findMany({
    where: { ...orgScope(req), trackStock: true },
    orderBy: { stock: 'asc' },
  })
  const low = dishes.filter((d) => d.stock <= d.lowStockAt)
  res.json(low.map((d) => ({ ...d, tag: d.tag || undefined })))
}))

api.post(
  '/admin/uploads/image',
  requirePerm('media.upload'),
  (req, res, next) => {
    upload.single('image')(req, res, (err) => {
      if (err) return res.status(400).json({ message: err.message })
      if (!req.file) return res.status(400).json({ message: 'No file uploaded' })
      // PUBLIC_URL is the app's externally-visible base including the sub-path
      // (e.g. https://nexussoftlab.com/OrderNow). Without it — local dev — fall
      // back to the request host so uploaded image URLs stay absolute + correct.
      const host = process.env.PUBLIC_URL
        ? process.env.PUBLIC_URL.replace(/\/$/, '')
        : `${req.protocol}://${req.get('host')}`
      res.status(201).json({
        url: `${host}/uploads/${req.file.filename}`,
        filename: req.file.filename,
        size: req.file.size,
      })
    })
  },
)

// ── Cashier / Payments ────────────────────────────────────────────────
api.get('/admin/billing/tables', requirePerm('billing.collect'), asyncRoute(async (req, res) => {
  const orders = await prisma.order.findMany({
    where: { ...orgScope(req), paymentStatus: { not: 'paid' } },
    include: { items: true, rating: true },
  })
  const { toApiOrder } = require('./db')
  const grouped = new Map()
  orders.forEach((raw) => {
    const o = toApiOrder(raw)
    const serviceType = o.serviceType || 'table'
    // Key by type+number so Table 5 and Room 5 are distinct bills.
    const key = `${serviceType}:${o.tableNo}`
    if (!grouped.has(key)) {
      grouped.set(key, { tableNo: String(o.tableNo), serviceType, orders: [], total: 0 })
    }
    const g = grouped.get(key)
    g.orders.push(o)
    g.total += o.amounts?.total || 0
  })
  res.json(Array.from(grouped.values()))
}))

// Make GST optional per bill: remove it from an unpaid bill or add it back.
api.post('/admin/orders/:id/tax', requirePerm('billing.collect'), asyncRoute(async (req, res) => {
  const include = req.body?.include
  if (typeof include !== 'boolean') throw httpError(400, 'Say whether to include GST (true or false)')
  const result = await setOrderTax(req.params.id, { include, organizationId: req.user.orgId })
  if (!result) return res.status(404).json({ message: 'Order not found' })
  const { order, changed } = result
  if (changed) {
    logAudit(req, {
      action: include ? 'tax_added' : 'tax_removed',
      entity: 'order',
      entityId: order.id,
      summary: `${include ? 'Added' : 'Removed'} GST ₹${changed} ${include ? 'to' : 'from'} bill #${order.orderNumber ?? order.id.slice(-6)} · total now ₹${order.amounts.total}`,
      metadata: { include, tax: changed, total: order.amounts.total },
    })
  }
  res.json(order)
}))

api.post('/admin/orders/:id/pay', requirePerm('billing.collect'), asyncRoute(async (req, res) => {
  const prev = await prisma.order.findFirst({ where: { id: req.params.id, organizationId: req.user.orgId }, select: { discount: true } })
  const order = await markPaid(req.params.id, { ...(req.body || {}), organizationId: req.user.orgId })
  const shortBy = prev ? (order?.amounts.discount || 0) - (prev.discount || 0) : 0
  if (!order) return res.status(404).json({ message: 'Order not found' })
  logAudit(req, {
    action: 'pay',
    entity: 'order',
    entityId: order.id,
    summary: `Paid ₹${order.amounts.total} (${order.payment.method.toUpperCase()}) · ${order.serviceType === 'room' ? 'Room' : 'T'}${order.tableNo}${shortBy ? ` · accepted ₹${shortBy} short` : ''}`,
    metadata: {
      method: order.payment.method,
      total: order.amounts.total,
      tip: order.amounts.tip || 0,
      amountReceived: order.payment.amountPaid,
      change: order.payment.change || undefined,
      discount: order.amounts.discount || undefined,
    },
  })
  res.json(order)
}))

// Cashier: defer payment — send the order to the kitchen now, keep the bill
// open (pending) until it's settled later.
api.post('/admin/orders/:id/pay-later', requirePerm('billing.collect'), asyncRoute(async (req, res) => {
  const order = await markPayLater(req.params.id, { organizationId: req.user.orgId })
  if (!order) return res.status(404).json({ message: 'Order not found' })
  logAudit(req, {
    action: 'pay-later',
    entity: 'order',
    entityId: order.id,
    summary: `Deferred payment → kitchen · ${order.serviceType === 'room' ? 'Room' : 'T'}${order.tableNo} (#${order.orderNumber ?? order.id.slice(-6)})`,
    metadata: { total: order.amounts.total },
  })
  res.json(order)
}))

api.get('/payments/status', (req, res) => {
  res.json(payments.status())
})

api.post('/payments/razorpay/order/:orderId', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  const order = await getOrder(req.params.orderId, { organizationId: org.id })
  if (!order) return res.status(404).json({ message: 'Order not found' })
  if (!payments.configured) {
    return res.status(503).json({ message: 'Razorpay not configured' })
  }
  const rzpOrder = await payments.createOrder({
    amount: order.amounts.total,
    receipt: order.id,
    notes: { tableNo: order.tableNo, sessionId: order.sessionId, orgId: org.id },
  })
  res.json({ ...rzpOrder, keyId: payments.status().keyId })
}))

api.post('/payments/razorpay/verify/:orderId', asyncRoute(async (req, res) => {
  const org = await resolveCustomerOrg(req, res)
  if (!org) return
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {}
  const ok = payments.verifySignature({
    orderId: razorpay_order_id,
    paymentId: razorpay_payment_id,
    signature: razorpay_signature,
  })
  if (!ok) return res.status(400).json({ message: 'Invalid signature' })
  const updated = await markPaid(req.params.orderId, {
    method: 'razorpay',
    amountPaid: undefined,
    organizationId: org.id,
  })
  if (!updated) return res.status(404).json({ message: 'Order not found' })
  logAudit(req, {
    action: 'pay',
    entity: 'order',
    entityId: updated.id,
    summary: `Paid ₹${updated.amounts.total} via Razorpay · T${updated.tableNo}`,
    metadata: { rzpPaymentId: razorpay_payment_id, total: updated.amounts.total },
  })
  res.json(updated)
}))

api.post('/admin/orders/:id/split', requirePerm('billing.collect'), asyncRoute(async (req, res) => {
  const order = await getOrder(req.params.id, { organizationId: req.user.orgId })
  if (!order) return res.status(404).json({ message: 'Order not found' })
  const n = Math.max(2, Math.min(10, Number(req.body?.parts) || 2))
  const perTotal = Math.round((order.amounts?.total || 0) / n)
  const perSubtotal = Math.round((order.amounts?.subtotal || 0) / n)
  const perTax = Math.round((order.amounts?.tax || 0) / n)
  res.json({ parts: n, perPersonTotal: perTotal, perPersonSubtotal: perSubtotal, perPersonTax: perTax })
}))

// ── Admin: Tables ─────────────────────────────────────────────────────
async function withOccupancy(table, organizationId) {
  const active = await prisma.order.findFirst({
    where: { organizationId, tableNo: table.number, serviceType: 'table', status: { not: 'served' } },
  })
  return {
    ...table,
    status: active ? 'occupied' : 'available',
    activeOrderId: active?.id || null,
  }
}

async function withRoomOccupancy(room, organizationId) {
  const active = await prisma.order.findFirst({
    where: { organizationId, tableNo: room.number, serviceType: 'room', status: { not: 'served' } },
  })
  return {
    ...room,
    status: active ? 'occupied' : 'available',
    activeOrderId: active?.id || null,
  }
}

api.get('/admin/tables', requirePerm('tables.view'), asyncRoute(async (req, res) => {
  const tables = await prisma.table.findMany({ where: orgScope(req), orderBy: { number: 'asc' } })
  res.json(await Promise.all(tables.map((t) => withOccupancy(t, req.user.orgId))))
}))

api.post('/admin/tables', requirePerm('tables.manage'), asyncRoute(async (req, res) => {
  const { number, seats } = req.body || {}
  if (!number) return res.status(400).json({ message: 'number required' })
  const existing = await prisma.table.findUnique({
    where: { organizationId_number: { organizationId: req.user.orgId, number: String(number) } },
  })
  if (existing) return res.status(409).json({ message: 'Table number already exists' })
  await enforcePlanLimit(req, 'tables')
  const created = await prisma.table.create({
    data: {
      id: `t_${req.user.orgId || 'platform'}_${Date.now()}_${Math.random().toString(36).slice(2, 4)}`,
      organizationId: req.user.orgId,
      number: String(number),
      seats: Number(seats) || 2,
    },
  })
  logAudit(req, {
    action: 'create',
    entity: 'table',
    entityId: created.number,
    summary: `Added Table ${created.number} (${created.seats} seats)`,
  })
  res.status(201).json(await withOccupancy(created, req.user.orgId))
}))

api.patch('/admin/tables/:number', requirePerm('tables.manage'), asyncRoute(async (req, res) => {
  const target = await prisma.table.findUnique({
    where: { organizationId_number: { organizationId: req.user.orgId, number: req.params.number } },
  })
  if (!target) return res.status(404).json({ message: 'Table not found' })
  const updated = await prisma.table.update({
    where: { id: target.id },
    data: req.body.seats !== undefined ? { seats: Number(req.body.seats) } : {},
  })
  res.json(await withOccupancy(updated, req.user.orgId))
}))

api.delete('/admin/tables/:number', requirePerm('tables.delete'), asyncRoute(async (req, res) => {
  const target = await prisma.table.findUnique({
    where: { organizationId_number: { organizationId: req.user.orgId, number: req.params.number } },
  })
  if (!target) return res.status(404).json({ message: 'Table not found' })
  const occupied = await prisma.order.findFirst({
    where: { organizationId: req.user.orgId, tableNo: req.params.number, serviceType: 'table', status: { not: 'served' } },
  })
  if (occupied) return res.status(409).json({ message: 'Cannot delete an occupied table' })
  const removed = await prisma.table.delete({ where: { id: target.id } })
  logAudit(req, {
    action: 'delete',
    entity: 'table',
    entityId: removed.number,
    summary: `Deleted Table ${removed.number}`,
  })
  res.json(removed)
}))

// ── Admin: Rooms (room-service parallel of tables) ────────────────────
api.get('/admin/rooms', requirePerm('rooms.view'), asyncRoute(async (req, res) => {
  const rooms = await prisma.room.findMany({ where: orgScope(req), orderBy: { number: 'asc' } })
  res.json(await Promise.all(rooms.map((r) => withRoomOccupancy(r, req.user.orgId))))
}))

api.post('/admin/rooms', requirePerm('rooms.manage'), asyncRoute(async (req, res) => {
  const { number } = req.body || {}
  if (!number) return res.status(400).json({ message: 'number required' })
  const existing = await prisma.room.findUnique({
    where: { organizationId_number: { organizationId: req.user.orgId, number: String(number) } },
  })
  if (existing) return res.status(409).json({ message: 'Room number already exists' })
  await enforcePlanLimit(req, 'rooms')
  const created = await prisma.room.create({
    data: {
      id: `r_${req.user.orgId || 'platform'}_${Date.now()}_${Math.random().toString(36).slice(2, 4)}`,
      organizationId: req.user.orgId,
      number: String(number),
    },
  })
  logAudit(req, {
    action: 'create',
    entity: 'room',
    entityId: created.number,
    summary: `Added Room ${created.number}`,
  })
  res.status(201).json(await withRoomOccupancy(created, req.user.orgId))
}))

api.delete('/admin/rooms/:number', requirePerm('rooms.delete'), asyncRoute(async (req, res) => {
  const target = await prisma.room.findUnique({
    where: { organizationId_number: { organizationId: req.user.orgId, number: req.params.number } },
  })
  if (!target) return res.status(404).json({ message: 'Room not found' })
  const occupied = await prisma.order.findFirst({
    where: { organizationId: req.user.orgId, tableNo: req.params.number, serviceType: 'room', status: { not: 'served' } },
  })
  if (occupied) return res.status(409).json({ message: 'Cannot delete an occupied room' })
  const removed = await prisma.room.delete({ where: { id: target.id } })
  logAudit(req, {
    action: 'delete',
    entity: 'room',
    entityId: removed.number,
    summary: `Deleted Room ${removed.number}`,
  })
  res.json(removed)
}))

// ── Printer profiles (org-wide receipt-printer settings) ───────────────
// Every till reads these; only admins change them, because one edit changes
// how every device in the restaurant prints.
async function orgProfiles(orgId) {
  let rows = await prisma.printerProfile.findMany({
    where: { organizationId: orgId },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
  })
  if (!rows.length) {
    // Organisations created before profiles existed get the 2"/3"/4" set.
    await prisma.printerProfile.createMany({ data: printerProfiles.seedRows(orgId), skipDuplicates: true })
    rows = await prisma.printerProfile.findMany({
      where: { organizationId: orgId },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    })
  }
  return rows.map(printerProfiles.toApi)
}

function requireOrgAdmin(req) {
  if (!req.user.orgId) throw httpError(400, 'Choose an organisation first')
  if (req.user.role !== 'admin' && !req.user.isSuper) {
    throw httpError(403, 'Only an admin can change printer profiles')
  }
}

async function findProfile(req) {
  const row = await prisma.printerProfile.findFirst({
    where: { id: req.params.id, organizationId: req.user.orgId },
  })
  if (!row) throw httpError(404, 'Printer profile not found')
  return row
}

api.get('/admin/printer-profiles', requirePerm(), asyncRoute(async (req, res) => {
  if (!req.user.orgId) return res.json([])
  res.json(await orgProfiles(req.user.orgId))
}))

api.post('/admin/printer-profiles', requirePerm('settings.manage'), asyncRoute(async (req, res) => {
  requireOrgAdmin(req)
  const count = await prisma.printerProfile.count({ where: { organizationId: req.user.orgId } })
  if (count >= 20) throw httpError(400, 'An organisation can have up to 20 printer profiles')
  const b = req.body || {}
  const name = printerProfiles.sanitizeName(b.name)
  const settings = printerProfiles.sanitizeSettings(b.settings)
  const row = await prisma.printerProfile.create({
    data: {
      id: `pp_${crypto.randomUUID()}`,
      organizationId: req.user.orgId,
      name,
      settings: JSON.stringify(settings),
      sortOrder: count,
    },
  })
  logAudit(req, { action: 'create', entity: 'printer_profile', entityId: row.id, summary: `Added printer profile "${name}"` })
  res.status(201).json(printerProfiles.toApi(row))
}))

api.patch('/admin/printer-profiles/:id', requirePerm('settings.manage'), asyncRoute(async (req, res) => {
  requireOrgAdmin(req)
  const row = await findProfile(req)
  const b = req.body || {}
  const data = {}
  if ('name' in b) data.name = printerProfiles.sanitizeName(b.name)
  if ('settings' in b) {
    const current = printerProfiles.toApi(row).settings
    data.settings = JSON.stringify(printerProfiles.sanitizeSettings(b.settings, current))
  }
  if (b.isDefault === true) {
    await prisma.printerProfile.updateMany({ where: { organizationId: req.user.orgId }, data: { isDefault: false } })
    data.isDefault = true
  }
  const updated = await prisma.printerProfile.update({ where: { id: row.id }, data })
  logAudit(req, { action: 'update', entity: 'printer_profile', entityId: row.id, summary: `Updated printer profile "${updated.name}"` })
  res.json(printerProfiles.toApi(updated))
}))

api.delete('/admin/printer-profiles/:id', requirePerm('settings.manage'), asyncRoute(async (req, res) => {
  requireOrgAdmin(req)
  const row = await findProfile(req)
  const count = await prisma.printerProfile.count({ where: { organizationId: req.user.orgId } })
  if (count <= 1) throw httpError(400, 'Keep at least one printer profile')
  await prisma.printerProfile.delete({ where: { id: row.id } })
  if (row.isDefault) {
    const next = await prisma.printerProfile.findFirst({
      where: { organizationId: req.user.orgId },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    })
    if (next) await prisma.printerProfile.update({ where: { id: next.id }, data: { isDefault: true } })
  }
  logAudit(req, { action: 'delete', entity: 'printer_profile', entityId: row.id, summary: `Removed printer profile "${row.name}"` })
  res.json({ ok: true })
}))

// ── Admin: Staff (tenant-scoped) ──────────────────────────────────────
api.get('/admin/staff', requirePerm('staff.view'), asyncRoute(async (req, res) => {
  const users = await prisma.user.findMany({
    where: orgScope(req),
    orderBy: { createdAt: 'asc' },
  })
  res.json(users.map((u) => publicUser(u)))
}))

api.post('/admin/staff', requirePerm('staff.manage'), asyncRoute(async (req, res) => {
  const { name, email, role, password } = req.body || {}
  if (!name || !email || !role || !password) {
    return res.status(400).json({ message: 'name, email, role, password required' })
  }
  if (!['admin', 'manager', 'waiter', 'kitchen', 'cashier'].includes(role)) {
    return res.status(400).json({ message: 'Invalid role for an org-scoped user' })
  }
  const exists = await prisma.user.findUnique({
    where: { email: String(email).toLowerCase() },
  })
  if (exists) return res.status(409).json({ message: 'Email already used' })
  await enforcePlanLimit(req, 'users')
  const user = await prisma.user.create({
    data: {
      id: `u_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      organizationId: req.user.orgId,
      name: String(name),
      email: String(email).toLowerCase(),
      role,
      passwordHash: bcrypt.hashSync(String(password), 10),
    },
  })
  logAudit(req, {
    action: 'create',
    entity: 'staff',
    entityId: user.id,
    summary: `Onboarded ${user.name} (${user.role})`,
    metadata: { email: user.email, role: user.role },
  })
  res.status(201).json(publicUser(user))
}))

api.patch('/admin/staff/:id', requirePerm('staff.manage'), asyncRoute(async (req, res) => {
  const target = await prisma.user.findFirst({
    where: { id: req.params.id, ...orgScope(req) },
  })
  if (!target) return res.status(404).json({ message: 'Staff not found' })

  const { name, role, password, email, active } = req.body || {}
  const data = {}
  if (name) data.name = String(name)
  if (role) {
    if (!['admin', 'manager', 'waiter', 'kitchen', 'cashier'].includes(role)) {
      return res.status(400).json({ message: 'Invalid role' })
    }
    data.role = role
  }
  if (password) {
    if (target.role === 'admin' && target.id !== req.user.sub && req.user.role !== 'admin' && !req.user.isSuper) {
      return res.status(403).json({ message: 'Only an admin can change another admin\'s password' })
    }
    data.passwordHash = bcrypt.hashSync(String(password), 10)
    // Revoke the person's existing sessions, as a reset does.
    if (target.id !== req.user.sub) data.passwordChangedAt = new Date()
  }
  // Email change (e.g. replacing an auto-generated default-staff address) —
  // must stay globally unique.
  if (email && String(email).toLowerCase() !== target.email) {
    const next = String(email).toLowerCase()
    const dup = await prisma.user.findUnique({ where: { email: next } })
    if (dup) return res.status(409).json({ message: 'Email already used' })
    data.email = next
  }
  // Activate / deactivate — but never let someone lock themselves out.
  if (typeof active === 'boolean') {
    if (target.id === req.user.sub && !active) {
      return res.status(400).json({ message: 'You cannot deactivate your own account' })
    }
    data.active = active
  }
  const updated = await prisma.user.update({ where: { id: target.id }, data })
  const changed = []
  if (name) changed.push('name')
  if (role) changed.push('role')
  if (password) changed.push('password')
  if ('email' in data) changed.push('email')
  if ('active' in data) changed.push(data.active ? 'activated' : 'deactivated')
  logAudit(req, {
    action: 'update',
    entity: 'staff',
    entityId: updated.id,
    summary: `Updated ${updated.name} (${changed.join(', ')})`,
    metadata: { changed, role: updated.role },
  })
  res.json(publicUser(updated))
}))

// One-time password reset. The server makes the temporary password (shown to
// the admin once, never stored in plain text), signs the person out
// everywhere and makes them pick their own at their next sign-in.
const TEMP_PW_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789'
function tempPassword(len = 10) {
  let out = ''
  for (let i = 0; i < len; i++) out += TEMP_PW_ALPHABET[crypto.randomInt(TEMP_PW_ALPHABET.length)]
  return out
}

api.post('/admin/staff/:id/reset-password', requirePerm('staff.manage'), asyncRoute(async (req, res) => {
  if (req.params.id === req.user.sub) {
    return res.status(400).json({ message: 'Use Change password to update your own password' })
  }
  const target = await prisma.user.findFirst({
    where: { id: req.params.id, ...orgScope(req) },
  })
  if (!target) return res.status(404).json({ message: 'Staff not found' })
  // Otherwise someone granted staff.manage could take over an admin account.
  if (target.role === 'admin' && req.user.role !== 'admin' && !req.user.isSuper) {
    return res.status(403).json({ message: 'Only an admin can reset another admin\'s password' })
  }
  if (target.active === false) {
    return res.status(400).json({ message: 'Reactivate this account before resetting its password' })
  }
  const temporaryPassword = tempPassword()
  const updated = await prisma.user.update({
    where: { id: target.id },
    data: {
      passwordHash: bcrypt.hashSync(temporaryPassword, 10),
      mustChangePassword: true,
      passwordChangedAt: new Date(),
    },
  })
  logAudit(req, {
    action: 'password_reset',
    entity: 'staff',
    entityId: updated.id,
    summary: `Reset the password for ${updated.name}`,
    metadata: { role: updated.role },
  })
  res.json({ user: publicUser(updated), temporaryPassword })
}))

api.delete('/admin/staff/:id', requirePerm('staff.manage'), asyncRoute(async (req, res) => {
  if (req.params.id === req.user.sub) {
    return res.status(400).json({ message: 'You cannot delete your own account' })
  }
  const target = await prisma.user.findFirst({
    where: { id: req.params.id, ...orgScope(req) },
  })
  if (!target) return res.status(404).json({ message: 'Staff not found' })
  const removed = await prisma.user.delete({ where: { id: target.id } })
  logAudit(req, {
    action: 'delete',
    entity: 'staff',
    entityId: removed.id,
    summary: `Removed ${removed.name} (${removed.role})`,
  })
  res.json(publicUser(removed))
}))

// ── Permissions catalog + per-user overrides ──────────────────────────
api.get('/admin/permissions/catalog', requirePerm('staff.view'), (req, res) => {
  res.json({ permissions: PERMISSIONS, roleDefaults: ROLE_PERMISSIONS })
})

api.patch('/admin/staff/:id/permissions', requirePerm('staff.permissions'), asyncRoute(async (req, res) => {
  const target = await prisma.user.findFirst({
    where: { id: req.params.id, ...orgScope(req) },
  })
  if (!target) return res.status(404).json({ message: 'Staff not found' })

  if (target.id === req.user.sub) {
    return res.status(400).json({
      message: 'You cannot change your own permissions — ask another admin.',
    })
  }

  const { permissions: incoming, reset } = req.body || {}
  let data
  if (reset === true) {
    data = { permissions: null }
  } else {
    const cleaned = sanitizePermissions(incoming)
    if (cleaned === null) {
      return res.status(400).json({ message: 'permissions must be an array' })
    }
    data = { permissions: JSON.stringify(cleaned) }
  }

  const updated = await prisma.user.update({ where: { id: target.id }, data })
  const before = effectivePermissions(target)
  const after = effectivePermissions(updated)
  const added = after.filter((p) => !before.includes(p))
  const removed = before.filter((p) => !after.includes(p))
  logAudit(req, {
    action: 'update',
    entity: 'staff',
    entityId: updated.id,
    summary: reset === true
      ? `Reset ${updated.name}'s permissions to ${updated.role} defaults`
      : `Updated ${updated.name}'s permissions (+${added.length} / −${removed.length})`,
    metadata: { added, removed, custom: updated.permissions != null },
  })
  res.json(publicUser(updated))
}))

// ── Expenses ──────────────────────────────────────────────────────────
const EXPENSE_CATEGORIES = ['salary', 'grocery', 'electricity', 'rent', 'maintenance', 'other']

api.get('/admin/expenses', requirePerm('expenses.view'), asyncRoute(async (req, res) => {
  const { from, to } = req.query
  const where = { ...orgScope(req) }
  if (from || to) {
    where.date = {}
    if (from) where.date.gte = new Date(from)
    if (to) where.date.lte = new Date(to)
  }
  const expenses = await prisma.expense.findMany({ where, orderBy: { date: 'desc' } })
  res.json({ categories: EXPENSE_CATEGORIES, expenses: expenses.map(exposeExpense) })
}))

api.post('/admin/expenses', requirePerm('expenses.manage'), asyncRoute(async (req, res) => {
  const { category, amount, note, date } = req.body || {}
  if (!category || !EXPENSE_CATEGORIES.includes(category)) {
    return res.status(400).json({ message: 'Invalid category' })
  }
  if (!amount || Number(amount) <= 0) {
    return res.status(400).json({ message: 'Amount must be positive' })
  }
  const created = await prisma.expense.create({
    data: {
      id: `e_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      organizationId: req.user.orgId,
      category,
      amount: Number(amount),
      note: String(note || ''),
      date: date ? new Date(date) : new Date(),
      createdBy: req.user.name || '',
    },
  })
  logAudit(req, {
    action: 'create',
    entity: 'expense',
    entityId: created.id,
    summary: `Logged ₹${created.amount} (${created.category})`,
    metadata: { category: created.category, amount: created.amount },
  })
  res.status(201).json(exposeExpense(created))
}))

api.patch('/admin/expenses/:id', requirePerm('expenses.manage'), asyncRoute(async (req, res) => {
  const target = await prisma.expense.findFirst({
    where: { id: req.params.id, ...orgScope(req) },
  })
  if (!target) return res.status(404).json({ message: 'Expense not found' })
  const data = {}
  const { category, amount, note, date } = req.body || {}
  if (category) {
    if (!EXPENSE_CATEGORIES.includes(category)) {
      return res.status(400).json({ message: 'Invalid category' })
    }
    data.category = category
  }
  if (amount !== undefined) data.amount = Number(amount)
  if (note !== undefined) data.note = String(note)
  if (date) data.date = new Date(date)
  const updated = await prisma.expense.update({ where: { id: target.id }, data })
  res.json(exposeExpense(updated))
}))

api.delete('/admin/expenses/:id', requirePerm('expenses.delete'), asyncRoute(async (req, res) => {
  const target = await prisma.expense.findFirst({
    where: { id: req.params.id, ...orgScope(req) },
  })
  if (!target) return res.status(404).json({ message: 'Expense not found' })
  const removed = await prisma.expense.delete({ where: { id: target.id } })
  logAudit(req, {
    action: 'delete',
    entity: 'expense',
    entityId: removed.id,
    summary: `Removed expense ₹${removed.amount} (${removed.category})`,
  })
  res.json(exposeExpense(removed))
}))

// ── Admin: Loyalty (org-scoped) ───────────────────────────────────────
api.get('/admin/loyalty', requirePerm('loyalty.view'), asyncRoute(async (req, res) => {
  const { q, take = 100, skip = 0 } = req.query
  const where = { ...orgScope(req) }
  if (q) where.OR = [{ phone: { contains: String(q) } }, { name: { contains: String(q) } }]

  const [items, total] = await Promise.all([
    prisma.loyaltyMember.findMany({
      where,
      orderBy: { points: 'desc' },
      take: Math.min(500, Number(take) || 100),
      skip: Number(skip) || 0,
    }),
    prisma.loyaltyMember.count({ where }),
  ])
  const summary = await prisma.loyaltyMember.aggregate({
    where: orgScope(req),
    _count: true,
    _sum: { points: true, totalSpent: true, visits: true },
  })
  res.json({
    total,
    summary: {
      members: summary._count || 0,
      points: summary._sum?.points || 0,
      spent: summary._sum?.totalSpent || 0,
      visits: summary._sum?.visits || 0,
    },
    items: items.map((m) => ({
      ...m,
      joinedAt: m.joinedAt.toISOString(),
      lastVisitAt: m.lastVisitAt.toISOString(),
    })),
  })
}))

api.get('/admin/loyalty/:phone/history', requirePerm('loyalty.view'), asyncRoute(async (req, res) => {
  const member = await loyalty.findMember(req.params.phone, req.user.orgId)
  if (!member) return res.status(404).json({ message: 'Member not found' })
  const orders = await prisma.order.findMany({
    where: { organizationId: req.user.orgId, loyaltyPhone: member.phone },
    orderBy: { createdAt: 'desc' },
    include: { items: true },
    take: 50,
  })
  res.json({
    member: {
      ...member,
      joinedAt: member.joinedAt.toISOString(),
      lastVisitAt: member.lastVisitAt.toISOString(),
    },
    orders: orders.map((o) => ({
      id: o.id,
      orderNumber: o.orderNumber ?? null,
      tableNo: o.tableNo,
      serviceType: o.serviceType || 'table',
      total: o.total,
      pointsEarned: o.pointsEarned,
      pointsRedeemed: o.pointsRedeemed,
      paymentStatus: o.paymentStatus,
      createdAt: o.createdAt.toISOString(),
    })),
  })
}))

// ── Admin: Audit log ──────────────────────────────────────────────────
api.get('/admin/audit', requirePerm('audit.view'), asyncRoute(async (req, res) => {
  const { entity, action, actorId, q, from, to, take = 100, skip = 0 } = req.query
  const where = { ...orgScope(req) }
  if (entity) where.entity = entity
  if (action) where.action = action
  if (actorId) where.actorId = actorId
  if (from || to) {
    where.createdAt = {}
    if (from) where.createdAt.gte = new Date(from)
    if (to) where.createdAt.lte = new Date(to)
  }
  if (q) {
    where.OR = [
      { summary: { contains: String(q) } },
      { actorName: { contains: String(q) } },
      { entityId: { contains: String(q) } },
    ]
  }
  const [items, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: Math.min(500, Number(take) || 100),
      skip: Number(skip) || 0,
    }),
    prisma.auditLog.count({ where }),
  ])
  res.json({
    total,
    items: items.map((a) => ({
      ...a,
      createdAt: a.createdAt.toISOString(),
      metadata: safeParse(a.metadata),
    })),
  })
}))

function safeParse(s) {
  try {
    return JSON.parse(s || '{}')
  } catch {
    return {}
  }
}

function exposeExpense(e) {
  return {
    ...e,
    date: e.date.toISOString(),
    createdAt: e.createdAt.toISOString(),
  }
}

// ── Reports (org-scoped) ──────────────────────────────────────────────
function startOfDay(d) {
  const x = new Date(d)
  x.setHours(0, 0, 0, 0)
  return x
}

// Module-based tabular reports (catalog + run) live in reports.js.
reports.register(api, { requirePerm, asyncRoute })

api.get('/admin/reports/summary', requirePerm('reports.view'), asyncRoute(async (req, res) => {
  const { from, to } = req.query
  const fromDate = from ? startOfDay(from) : startOfDay(Date.now() - 6 * 86400000)
  const toDate = to ? new Date(to) : new Date()

  const orders = await prisma.order.findMany({
    where: { ...orgScope(req), createdAt: { gte: fromDate, lte: toDate } },
    include: { items: true },
  })
  const completed = orders.filter((o) => o.status === 'served')

  const revenueTotal = completed.reduce((s, o) => s + (o.total || 0), 0)
  const taxTotal = completed.reduce((s, o) => s + (o.tax || 0), 0)
  const subtotalTotal = completed.reduce((s, o) => s + (o.subtotal || 0), 0)

  const dayMap = new Map()
  for (let d = new Date(fromDate); d <= toDate; d.setDate(d.getDate() + 1)) {
    dayMap.set(d.toISOString().slice(0, 10), {
      date: d.toISOString().slice(0, 10),
      revenue: 0,
      orders: 0,
    })
  }
  completed.forEach((o) => {
    const key = o.createdAt.toISOString().slice(0, 10)
    const row = dayMap.get(key)
    if (row) {
      row.revenue += o.total
      row.orders += 1
    }
  })
  const daily = Array.from(dayMap.values())

  const dishCounts = new Map()
  completed.forEach((o) =>
    o.items.forEach((it) => {
      const prev = dishCounts.get(it.name) || { name: it.name, qty: 0, revenue: 0 }
      prev.qty += it.qty
      prev.revenue += it.qty * it.price
      dishCounts.set(it.name, prev)
    }),
  )
  const popular = Array.from(dishCounts.values()).sort((a, b) => b.qty - a.qty).slice(0, 10)

  const paymentMix = { upi: 0, card: 0, counter: 0 }
  completed.forEach((o) => {
    const m = o.paymentMethod || 'counter'
    paymentMix[m] = (paymentMix[m] || 0) + (o.total || 0)
  })

  // Settlements: how customers actually paid. Based on *paid* orders (money
  // collected) rather than served orders, broken down by method so the
  // restaurant can see the QR-vs-cash split at a glance.
  const SETTLE_METHODS = ['qr', 'counter', 'upi', 'card', 'razorpay']
  const byMethod = Object.fromEntries(SETTLE_METHODS.map((m) => [m, { count: 0, amount: 0 }]))
  let settledTotal = 0
  let settledCount = 0
  orders
    .filter((o) => o.paymentStatus === 'paid')
    .forEach((o) => {
      const m = SETTLE_METHODS.includes(o.paymentMethod) ? o.paymentMethod : 'counter'
      byMethod[m].count += 1
      byMethod[m].amount += o.total || 0
      settledTotal += o.total || 0
      settledCount += 1
    })
  const settlements = { total: settledTotal, count: settledCount, byMethod }

  // Service mix: tables (dine-in) vs rooms (room service). Based on served
  // orders so it lines up with the revenue figure above.
  const serviceMix = {
    table: { orders: 0, revenue: 0 },
    room: { orders: 0, revenue: 0 },
    takeaway: { orders: 0, revenue: 0 },
  }
  // Per-room revenue, so a hotel can see which rooms order the most.
  const roomMap = new Map()
  completed.forEach((o) => {
    const svc = serviceMix[o.serviceType] ? o.serviceType : 'table'
    serviceMix[svc].orders += 1
    serviceMix[svc].revenue += o.total || 0
    if (svc === 'room') {
      const prev = roomMap.get(o.tableNo) || { number: o.tableNo, orders: 0, revenue: 0 }
      prev.orders += 1
      prev.revenue += o.total || 0
      roomMap.set(o.tableNo, prev)
    }
  })
  const rooms = Array.from(roomMap.values()).sort((a, b) => b.revenue - a.revenue)

  // Ratings cascade with Order, so filter ratings via their parent order's org.
  const ratings = await prisma.rating.findMany({
    where: {
      createdAt: { gte: fromDate, lte: toDate },
      order: orgScope(req),
    },
    orderBy: { createdAt: 'desc' },
  })
  const avg = (key) =>
    ratings.length
      ? Math.round((ratings.reduce((s, r) => s + (r[key] || 0), 0) / ratings.length) * 10) / 10
      : 0

  const inWindow = await prisma.expense.findMany({
    where: { ...orgScope(req), date: { gte: fromDate, lte: toDate } },
  })
  const expenseTotal = inWindow.reduce((s, e) => s + e.amount, 0)
  const expensesByCategory = inWindow.reduce((acc, e) => {
    acc[e.category] = (acc[e.category] || 0) + e.amount
    return acc
  }, {})
  const profit = revenueTotal - expenseTotal
  const margin = revenueTotal ? Math.round((profit / revenueTotal) * 1000) / 10 : 0

  res.json({
    range: { from: fromDate.toISOString(), to: toDate.toISOString() },
    totals: {
      revenue: revenueTotal,
      orders: orders.length,
      completedOrders: completed.length,
      subtotal: subtotalTotal,
      tax: taxTotal,
      avgTicket: completed.length ? Math.round(revenueTotal / completed.length) : 0,
      expenses: expenseTotal,
      profit,
      margin,
    },
    daily,
    popular,
    payments: paymentMix,
    settlements,
    serviceMix,
    rooms,
    expensesByCategory,
    ratings: {
      count: ratings.length,
      food: avg('food'),
      service: avg('service'),
      overall: avg('overall'),
      comments: ratings
        .filter((r) => r.comments)
        .slice(0, 5)
        .map((r) => ({ comments: r.comments, overall: r.overall, createdAt: r.createdAt.toISOString() })),
    },
  })
}))

// Rich analytics behind the redesigned Reports dashboard. One endpoint returns
// every panel's data for a window plus the previous window of equal length so
// the UI can show trend deltas. Optional filters narrow the order set:
//   serviceType=table|room|takeaway   paymentMethod=<method>
// Time-of-day bucketing uses the organization's timezone (like insights.js),
// so "dinner rush" means the restaurant's clock, not the server's.
const tzPart = (date, timeZone, opts) => {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'Asia/Kolkata', ...opts }).format(date)
  } catch {
    return null
  }
}
const tzDayKey = (date, tz) => tzPart(date, tz, { year: 'numeric', month: '2-digit', day: '2-digit' }) || date.toISOString().slice(0, 10)
const tzHour = (date, tz) => {
  const h = Number(tzPart(date, tz, { hour: 'numeric', hour12: false }))
  return Number.isFinite(h) ? h % 24 : date.getHours()
}
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const tzWeekdayIndex = (date, tz) => {
  const w = tzPart(date, tz, { weekday: 'short' })
  const i = WEEKDAYS.findIndex((d) => w && w.startsWith(d))
  return i >= 0 ? i : (date.getDay() + 6) % 7
}

api.get('/admin/reports/analytics', requirePerm('reports.view'), asyncRoute(async (req, res) => {
  const { from, to, serviceType, paymentMethod } = req.query
  const fromDate = from ? startOfDay(from) : startOfDay(Date.now() - 6 * 86400000)
  const toDate = to ? new Date(to) : new Date()
  const windowMs = Math.max(86400000, toDate.getTime() - fromDate.getTime())
  const prevTo = new Date(fromDate.getTime() - 1)
  const prevFrom = new Date(fromDate.getTime() - windowMs)

  const orderFilter = {}
  if (serviceType && ['table', 'room', 'takeaway'].includes(serviceType)) orderFilter.serviceType = serviceType
  if (paymentMethod) orderFilter.paymentMethod = paymentMethod

  const org = req.user.orgId
    ? await prisma.organization.findUnique({ where: { id: req.user.orgId } })
    : null
  const tz = org?.timezone || 'Asia/Kolkata'
  const orgGst = org?.gstRate ?? 5

  const [orders, prevOrders, dishes, categories, ratings, expenses, prevExpenses, loyaltyMembers, tables, roomsList] = await Promise.all([
    prisma.order.findMany({
      where: { ...orgScope(req), ...orderFilter, createdAt: { gte: fromDate, lte: toDate } },
      include: { items: true },
    }),
    prisma.order.findMany({
      where: { ...orgScope(req), ...orderFilter, createdAt: { gte: prevFrom, lte: prevTo } },
      include: { items: true }, // items carry cost snapshots for prev-period COGS
    }),
    prisma.dish.findMany({ where: orgScope(req) }),
    prisma.category.findMany({ where: orgScope(req), orderBy: { order: 'asc' } }),
    prisma.rating.findMany({
      where: { createdAt: { gte: fromDate, lte: toDate }, order: orgScope(req) },
      orderBy: { createdAt: 'desc' },
    }),
    prisma.expense.findMany({ where: { ...orgScope(req), date: { gte: fromDate, lte: toDate } } }),
    prisma.expense.findMany({ where: { ...orgScope(req), date: { gte: prevFrom, lte: prevTo } } }),
    prisma.loyaltyMember.findMany({ where: orgScope(req) }),
    prisma.table.findMany({ where: orgScope(req) }),
    prisma.room.findMany({ where: orgScope(req) }),
  ])

  const completed = orders.filter((o) => o.status === 'served')
  const active = orders.filter((o) => o.status !== 'served')
  const sum = (arr, fn) => arr.reduce((s, x) => s + (fn(x) || 0), 0)

  // ── Headline totals + previous window for deltas ──
  const revenue = sum(completed, (o) => o.total)
  const expenseTotal = sum(expenses, (e) => e.amount)
  const profit = revenue - expenseTotal
  const distinctPhones = (list) => new Set(list.filter((o) => o.loyaltyPhone).map((o) => o.loyaltyPhone)).size
  const totals = {
    revenue,
    subtotal: sum(completed, (o) => o.subtotal),
    tax: sum(completed, (o) => o.tax),
    tips: sum(completed, (o) => o.tip),
    discounts: sum(completed, (o) => o.discount),
    orders: orders.length,
    completedOrders: completed.length,
    activeOrders: active.length,
    pendingPaymentOrders: orders.filter((o) => o.paymentStatus !== 'paid').length,
    pendingPaymentAmount: sum(orders.filter((o) => o.paymentStatus !== 'paid'), (o) => o.total),
    avgTicket: completed.length ? Math.round(revenue / completed.length) : 0,
    expenses: expenseTotal,
    profit,
    margin: revenue ? Math.round((profit / revenue) * 1000) / 10 : 0,
    customers: distinctPhones(orders),
    itemsSold: sum(completed, (o) => sum(o.items, (it) => it.qty)),
  }
  const prevCompleted = prevOrders.filter((o) => o.status === 'served')
  const prevRevenue = sum(prevCompleted, (o) => o.total)
  const prevExpenseTotal = sum(prevExpenses, (e) => e.amount)
  const prevTotals = {
    revenue: prevRevenue,
    tax: sum(prevCompleted, (o) => o.tax),
    orders: prevOrders.length,
    completedOrders: prevCompleted.length,
    avgTicket: prevCompleted.length ? Math.round(prevRevenue / prevCompleted.length) : 0,
    expenses: prevExpenseTotal,
    profit: prevRevenue - prevExpenseTotal,
    customers: distinctPhones(prevOrders),
  }

  // ── Series: daily trend, hour-of-day, weekday × hour heatmap ──
  const dayMap = new Map()
  for (let t = fromDate.getTime(); t <= toDate.getTime(); t += 86400000) {
    const key = tzDayKey(new Date(t), tz)
    if (!dayMap.has(key)) dayMap.set(key, { date: key, revenue: 0, orders: 0, customers: new Set() })
  }
  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, orders: 0, revenue: 0 }))
  const heatmap = Array.from({ length: 7 }, () => Array(24).fill(0))
  completed.forEach((o) => {
    const row = dayMap.get(tzDayKey(o.createdAt, tz))
    if (row) {
      row.revenue += o.total || 0
      row.orders += 1
      if (o.loyaltyPhone) row.customers.add(o.loyaltyPhone)
    }
    const h = tzHour(o.createdAt, tz)
    hourly[h].orders += 1
    hourly[h].revenue += o.total || 0
    heatmap[tzWeekdayIndex(o.createdAt, tz)][h] += 1
  })
  const daily = Array.from(dayMap.values()).map((d) => ({ ...d, customers: d.customers.size }))

  const statusCounts = {}
  orders.forEach((o) => {
    statusCounts[o.status] = (statusCounts[o.status] || 0) + 1
  })

  // ── Dish & category performance (+ per-dish GST and profit) ──
  const dishById = new Map(dishes.map((d) => [d.id, d]))
  const catById = new Map(categories.map((c) => [c.id, c]))
  // Kitchen cost of one unit: prefer the snapshot taken at order time, fall
  // back to the dish's current costPrice (covers orders placed before
  // costing existed). Null = unknown — the item is excluded from profit
  // maths rather than counted as pure margin.
  const unitCost = (it) => {
    const c = it.costPrice ?? dishById.get(it.dishId)?.costPrice
    return Number.isFinite(c) ? c : null
  }
  const costStats = (list) => {
    let cogs = 0
    let costedValue = 0
    let totalValue = 0
    list.forEach((o) =>
      o.items.forEach((it) => {
        const gross = it.qty * it.price
        totalValue += gross
        const c = unitCost(it)
        if (c != null) {
          cogs += c * it.qty
          costedValue += gross
        }
      }),
    )
    return { cogs, costedValue, totalValue }
  }
  const dishAgg = new Map()
  const catAgg = new Map()
  completed.forEach((o) =>
    o.items.forEach((it) => {
      const dish = dishById.get(it.dishId)
      const gross = it.qty * it.price
      // Apportion the order's *recorded* tax across its items by value, so
      // per-dish/per-category GST always reconciles with the collected total
      // regardless of how each dish's rate was configured at order time.
      const itemTax = o.subtotal > 0 ? Math.round((o.tax * gross) / o.subtotal) : 0
      const d = dishAgg.get(it.name) || { name: it.name, qty: 0, revenue: 0, gst: 0, category: '', cost: 0, costedQty: 0, costedRevenue: 0 }
      d.qty += it.qty
      d.revenue += gross
      d.gst += itemTax
      const c = unitCost(it)
      if (c != null) {
        d.cost += c * it.qty
        d.costedQty += it.qty
        d.costedRevenue += gross
      }
      const cat = dish ? catById.get(dish.categoryId) : null
      d.category = cat?.name || d.category
      dishAgg.set(it.name, d)
      const cKey = cat?.name || 'Other'
      const cRow = catAgg.get(cKey) || { name: cKey, emoji: cat?.emoji || '🍽️', qty: 0, revenue: 0, gst: 0 }
      cRow.qty += it.qty
      cRow.revenue += gross
      cRow.gst += itemTax
      catAgg.set(cKey, cRow)
    }),
  )
  const allDishStats = Array.from(dishAgg.values())
  const soldNames = new Set(allDishStats.map((d) => d.name))
  // Profitability only over the portion of sales whose cost is known —
  // honest margins, no invented 100%-profit rows.
  const profitability = allDishStats
    .filter((d) => d.costedQty > 0)
    .map((d) => {
      const profit = d.costedRevenue - d.cost
      return {
        name: d.name,
        category: d.category,
        qty: d.qty,
        revenue: d.revenue,
        cost: d.cost,
        profit,
        margin: d.costedRevenue ? Math.round((profit / d.costedRevenue) * 100) : 0,
      }
    })
    .sort((a, b) => b.profit - a.profit)
  const uncostedSold = allDishStats.filter((d) => d.costedQty === 0).map((d) => d.name)
  const dishesOut = {
    top: [...allDishStats].sort((a, b) => b.qty - a.qty).slice(0, 10),
    byRevenue: [...allDishStats].sort((a, b) => b.revenue - a.revenue).slice(0, 10),
    slow: [...allDishStats].sort((a, b) => a.qty - b.qty).slice(0, 5),
    zeroSales: dishes
      .filter((d) => d.available && !soldNames.has(d.name))
      .slice(0, 10)
      .map((d) => ({ name: d.name, category: catById.get(d.categoryId)?.name || '' })),
    distinctSold: allDishStats.length,
    profitability: profitability.slice(0, 15),
    uncostedSold: uncostedSold.slice(0, 15),
    uncostedCount: uncostedSold.length,
  }
  const categoriesOut = Array.from(catAgg.values()).sort((a, b) => b.revenue - a.revenue)

  // ── Real profit: revenue − COGS − expenses ──
  const cost = costStats(completed)
  const prevCost = costStats(prevCompleted)
  totals.cogs = cost.cogs
  totals.costCoverage = cost.totalValue ? Math.round((cost.costedValue / cost.totalValue) * 100) : 0
  totals.grossProfit = cost.costedValue - cost.cogs
  totals.foodCostPct = cost.costedValue ? Math.round((cost.cogs / cost.costedValue) * 1000) / 10 : 0
  totals.profit = revenue - cost.cogs - expenseTotal
  totals.margin = revenue ? Math.round((totals.profit / revenue) * 1000) / 10 : 0
  prevTotals.cogs = prevCost.cogs
  prevTotals.grossProfit = prevCost.costedValue - prevCost.cogs
  prevTotals.profit = prevTotals.revenue - prevCost.cogs - prevExpenseTotal

  // ── Settlements (money actually collected, by method) ──
  const paid = orders.filter((o) => o.paymentStatus === 'paid')
  const byMethod = {}
  paid.forEach((o) => {
    const m = o.paymentMethod || 'counter'
    byMethod[m] = byMethod[m] || { count: 0, amount: 0 }
    byMethod[m].count += 1
    byMethod[m].amount += o.total || 0
  })
  const payments = {
    total: sum(paid, (o) => o.total),
    count: paid.length,
    byMethod,
  }

  // ── Service mix + table / room utilisation ──
  const mixOf = (svc) => {
    const list = completed.filter((o) => o.serviceType === svc)
    return {
      orders: list.length,
      revenue: sum(list, (o) => o.total),
      avgTicket: list.length ? Math.round(sum(list, (o) => o.total) / list.length) : 0,
    }
  }
  const serviceMix = { table: mixOf('table'), room: mixOf('room'), takeaway: mixOf('takeaway') }

  const days = Math.max(1, Math.round(windowMs / 86400000))
  const locAgg = (svc) => {
    const m = new Map()
    completed
      .filter((o) => o.serviceType === svc)
      .forEach((o) => {
        const row = m.get(o.tableNo) || { number: o.tableNo, orders: 0, revenue: 0 }
        row.orders += 1
        row.revenue += o.total || 0
        m.set(o.tableNo, row)
      })
    return Array.from(m.values()).sort((a, b) => b.revenue - a.revenue)
  }
  const tableStats = locAgg('table')
  const roomStats = locAgg('room')
  const tablesOut = {
    total: tables.length,
    active: tableStats.length,
    occupancyRate: tables.length ? Math.round((tableStats.length / tables.length) * 100) : 0,
    turnoverPerDay: tables.length ? Math.round((serviceMix.table.orders / tables.length / days) * 10) / 10 : 0,
    list: tableStats,
  }
  const roomsOut = {
    total: roomsList.length,
    active: roomStats.length,
    orders: serviceMix.room.orders,
    revenue: serviceMix.room.revenue,
    avgBill: serviceMix.room.avgTicket,
    list: roomStats,
  }

  // ── Customer analytics (loyalty members + order phone links) ──
  const now = new Date()
  const dayAgo = startOfDay(now)
  const weekAgo = new Date(now.getTime() - 7 * 86400000)
  const monthAgo = new Date(now.getTime() - 30 * 86400000)
  const yearAgo = new Date(now.getTime() - 365 * 86400000)
  const memberByPhone = new Map(loyaltyMembers.map((m) => [m.phone, m]))
  const windowPhones = new Set(orders.filter((o) => o.loyaltyPhone).map((o) => o.loyaltyPhone))
  let newInWindow = 0
  let returningInWindow = 0
  windowPhones.forEach((p) => {
    const m = memberByPhone.get(p)
    if (m && m.joinedAt >= fromDate && m.joinedAt <= toDate) newInWindow += 1
    else returningInWindow += 1
  })
  const freqBucket = { once: 0, casual: 0, regular: 0, loyal: 0 }
  loyaltyMembers.forEach((m) => {
    if (m.visits >= 10) freqBucket.loyal += 1
    else if (m.visits >= 5) freqBucket.regular += 1
    else if (m.visits >= 2) freqBucket.casual += 1
    else freqBucket.once += 1
  })
  const customersOut = {
    today: loyaltyMembers.filter((m) => m.lastVisitAt >= dayAgo).length,
    week: loyaltyMembers.filter((m) => m.lastVisitAt >= weekAgo).length,
    month: loyaltyMembers.filter((m) => m.lastVisitAt >= monthAgo).length,
    year: loyaltyMembers.filter((m) => m.lastVisitAt >= yearAgo).length,
    lifetime: loyaltyMembers.length,
    inWindow: windowPhones.size,
    newInWindow,
    returningInWindow,
    guestOrders: orders.filter((o) => !o.loyaltyPhone).length,
    frequency: freqBucket,
    topSpenders: [...loyaltyMembers]
      .sort((a, b) => b.totalSpent - a.totalSpent)
      .slice(0, 10)
      .map((m) => ({
        name: m.name || m.phone,
        phone: m.phone,
        visits: m.visits,
        totalSpent: m.totalSpent,
        avgBill: m.visits ? Math.round(m.totalSpent / m.visits) : 0,
        points: m.points,
      })),
  }

  // ── Fulfilment speed: created → served, ETA overruns ──
  const servedDurations = completed
    .map((o) => (o.updatedAt.getTime() - o.createdAt.getTime()) / 60000)
    .filter((m) => m > 0 && m < 360) // ignore stale orders left open across days
  const avgFulfilMinutes = servedDurations.length
    ? Math.round(servedDurations.reduce((s, m) => s + m, 0) / servedDurations.length)
    : 0
  const delayed = completed.filter((o) => {
    const mins = (o.updatedAt.getTime() - o.createdAt.getTime()) / 60000
    return mins > 0 && mins < 360 && mins > (o.etaMinutes || 0) + 10
  }).length
  const fulfilment = {
    avgMinutes: avgFulfilMinutes,
    avgEta: completed.length ? Math.round(sum(completed, (o) => o.etaMinutes) / completed.length) : 0,
    delayedOrders: delayed,
  }

  // ── Feedback: averages, star distribution, naive sentiment ──
  const ratingAvg = (key) =>
    ratings.length ? Math.round((sum(ratings, (r) => r[key]) / ratings.length) * 10) / 10 : 0
  const distribution = [1, 2, 3, 4, 5].map((star) => ({
    star,
    count: ratings.filter((r) => r.overall === star).length,
  }))
  const ratingsOut = {
    count: ratings.length,
    food: ratingAvg('food'),
    service: ratingAvg('service'),
    overall: ratingAvg('overall'),
    distribution,
    positive: ratings.filter((r) => r.overall >= 4).length,
    neutral: ratings.filter((r) => r.overall === 3).length,
    negative: ratings.filter((r) => r.overall > 0 && r.overall <= 2).length,
    comments: ratings
      .filter((r) => r.comments)
      .slice(0, 6)
      .map((r) => ({ comments: r.comments, overall: r.overall, createdAt: r.createdAt.toISOString() })),
  }

  // ── Inventory (dishes with stock tracking on) ──
  const tracked = dishes.filter((d) => d.trackStock)
  const inventory = {
    tracked: tracked.length,
    lowStock: tracked
      .filter((d) => d.stock > 0 && d.stock <= d.lowStockAt)
      .map((d) => ({ name: d.name, stock: d.stock, lowStockAt: d.lowStockAt })),
    outOfStock: tracked.filter((d) => d.stock <= 0).map((d) => ({ name: d.name })),
    stockValue: sum(tracked, (d) => d.stock * d.price),
  }

  const expensesByCategory = expenses.reduce((acc, e) => {
    acc[e.category] = (acc[e.category] || 0) + e.amount
    return acc
  }, {})

  res.json({
    range: { from: fromDate.toISOString(), to: toDate.toISOString(), days },
    prevRange: { from: prevFrom.toISOString(), to: prevTo.toISOString() },
    org: {
      currencySymbol: org?.currencySymbol || '₹',
      taxLabel: org?.taxLabel || 'GST',
      gstRate: orgGst,
      timezone: tz,
      roomServiceEnabled: !!org?.roomOrderingEnabled,
    },
    totals,
    prevTotals,
    daily,
    hourly,
    heatmap,
    weekdays: WEEKDAYS,
    statusCounts,
    dishes: dishesOut,
    categories: categoriesOut,
    gst: {
      total: totals.tax,
      byCategory: categoriesOut.map((c) => ({ name: c.name, gst: c.gst })),
      byDish: [...allDishStats].sort((a, b) => b.gst - a.gst).slice(0, 10).map((d) => ({ name: d.name, gst: d.gst })),
    },
    payments,
    serviceMix,
    tables: tablesOut,
    rooms: roomsOut,
    customers: customersOut,
    fulfilment,
    ratings: ratingsOut,
    inventory,
    expensesByCategory,
  })
}))

// ── Super Admin (platform-scope) ──────────────────────────────────────
api.get('/super-admin/overview', requirePerm('organizations.view'), asyncRoute(async (req, res) => {
  const [orgCount, activeOrgs, orderCount, revenueAgg, userCount, orgsForBilling, overdueAgg, pendingAgg] = await Promise.all([
    prisma.organization.count(),
    prisma.organization.count({ where: { active: true } }),
    prisma.order.count(),
    prisma.order.aggregate({ _sum: { total: true }, where: { paymentStatus: 'paid' } }),
    prisma.user.count({ where: { role: { not: 'super_admin' } } }),
    prisma.organization.findMany({ where: { active: true } }),
    prisma.invoice.aggregate({
      where: { status: 'pending', dueAt: { lt: new Date() } },
      _sum: { amount: true },
      _count: { _all: true },
    }),
    prisma.invoice.aggregate({
      where: { status: 'pending' },
      _sum: { amount: true },
      _count: { _all: true },
    }),
  ])
  // MRR: sum of monthlyPrice for non-trial, currently-active subscriptions.
  let mrr = 0
  let trials = 0
  let pastDue = 0
  for (const o of orgsForBilling) {
    const s = billingSummary(o)
    if (s.status === 'trial' || s.status === 'expiring' && planMeta(o.subscriptionPlan).isTrial) trials++
    if (s.status === 'past_due') pastDue++
    if (!s.blocked && o.subscriptionPlan !== 'trial' && o.subscriptionPlan !== 'enterprise') {
      mrr += s.monthlyPrice || 0
    }
  }
  res.json({
    organizations: orgCount,
    activeOrganizations: activeOrgs,
    totalOrders: orderCount,
    totalRevenue: revenueAgg._sum?.total || 0,
    totalUsers: userCount,
    billing: {
      mrr,
      trials,
      pastDue,
      overdueAmount: overdueAgg._sum?.amount || 0,
      overdueCount: overdueAgg._count?._all || 0,
      pendingAmount: pendingAgg._sum?.amount || 0,
      pendingCount: pendingAgg._count?._all || 0,
    },
  })
}))

api.get('/super-admin/organizations', requirePerm('organizations.view'), asyncRoute(async (req, res) => {
  const orgs = await prisma.organization.findMany({ orderBy: { createdAt: 'asc' } })
  const withStats = await Promise.all(orgs.map(async (o) => {
    const [userCount, dishCount, tableCount, roomCount, orderCount, revenue, invoiceAgg] = await Promise.all([
      prisma.user.count({ where: { organizationId: o.id } }),
      prisma.dish.count({ where: { organizationId: o.id } }),
      prisma.table.count({ where: { organizationId: o.id } }),
      prisma.room.count({ where: { organizationId: o.id } }),
      prisma.order.count({ where: { organizationId: o.id } }),
      prisma.order.aggregate({
        where: { organizationId: o.id, paymentStatus: 'paid' },
        _sum: { total: true },
      }),
      prisma.invoice.aggregate({
        where: { organizationId: o.id },
        _sum: { amount: true },
        _count: { _all: true },
      }),
    ])
    const limits = effectiveLimits(o)
    return shapeOrgForApi(o, {
      subscription: billingSummary(o),
      limits,
      usage: {
        tables: { used: tableCount, limit: limits.tables },
        rooms: { used: roomCount, limit: limits.rooms },
        users: { used: userCount, limit: limits.users },
        dishes: { used: dishCount, limit: limits.dishes },
      },
      stats: {
        users: userCount,
        dishes: dishCount,
        tables: tableCount,
        rooms: roomCount,
        orders: orderCount,
        revenue: revenue._sum?.total || 0,
        invoiceCount: invoiceAgg._count?._all || 0,
        invoiceTotal: invoiceAgg._sum?.amount || 0,
      },
    })
  }))
  res.json(withStats)
}))

// "Find from address" in the super-admin org form: look up coordinates for an
// address without saving anything, so the admin can review them first.
// "Find from address" for the map location: super admins (any restaurant) and
// a restaurant's own settings page share the same lookup.
const geocodeHandler = asyncRoute(async (req, res) => {
  const b = req.body || {}
  const parts = { address: String(b.address || '').trim(), ...addressParts(b) }
  if (!ADDRESS_GEO_FIELDS.some((k) => parts[k])) return res.status(400).json({ message: 'Enter an address, city or pincode first' })
  const hit = await geocodeAddress(parts)
  if (!hit) return res.status(404).json({ message: 'Could not find that address on the map. Try adding the pincode, or enter the coordinates.' })
  res.json(hit)
})
api.post('/super-admin/geocode', requirePerm('organizations.manage'), geocodeHandler)
api.post('/admin/organization/geocode', requirePerm('settings.manage'), geocodeHandler)

api.post('/super-admin/organizations', requirePerm('organizations.manage'), asyncRoute(async (req, res) => {
  const b = req.body || {}
  const plan = planExists(b.subscriptionPlan) ? b.subscriptionPlan : 'trial'
  let created, adminUser
  try {
    ({ org: created, adminUser } = await createOrgWithAdmin({
      name: b.name,
      slug: b.slug,
      admin: b.admin,
      plan,
      monthlyPrice: Number.isFinite(b.monthlyPrice) ? b.monthlyPrice : undefined,
      active: b.active !== false,
      orgExtra: b,
    }))
  } catch (e) {
    if (e.status && e.expose) return res.status(e.status).json({ message: e.message, field: e.field })
    throw e
  }

  logAudit(req, {
    action: 'create',
    entity: 'organization',
    entityId: created.id,
    summary: `Created organization "${created.name}" on ${plan} plan with admin ${adminUser.email}`,
    metadata: { slug: created.slug, plan, adminEmail: adminUser.email },
  })
  res.status(201).json(shapeOrgForApi(created, {
    subscription: billingSummary(created),
    limits: effectiveLimits(created),
    usage: {
      tables: { used: 0, limit: effectiveLimits(created).tables },
      rooms: { used: 0, limit: effectiveLimits(created).rooms },
      users: { used: 1 + DEFAULT_STAFF.length, limit: effectiveLimits(created).users },
      dishes: { used: 0, limit: effectiveLimits(created).dishes },
    },
    stats: { users: 1 + DEFAULT_STAFF.length, dishes: 0, tables: 0, rooms: 0, orders: 0, revenue: 0, invoiceCount: 0, invoiceTotal: 0 },
    admin: { id: adminUser.id, name: adminUser.name, email: adminUser.email },
  }))
}))

api.patch('/super-admin/organizations/:id', requirePerm('organizations.manage'), asyncRoute(async (req, res) => {
  const before = await prisma.organization.findUnique({ where: { id: req.params.id } })
  if (!before) return res.status(404).json({ message: 'Organization not found' })
  const b = req.body || {}
  const data = {}
  for (const key of ['name', 'logoUrl', 'themeColor', 'address', 'gstNumber', 'contactPhone', 'contactEmail', 'timezone', 'locale', 'currency', 'currencySymbol', 'taxLabel']) {
    if (key in b) data[key] = String(b[key])
  }
  Object.assign(data, addressParts(b))
  Object.assign(data, await coordsForSave({ ...b, ...data }, before))
  if ('gstRate' in b && Number.isFinite(Number(b.gstRate))) {
    data.gstRate = Math.max(0, Math.min(100, Number(b.gstRate)))
  }
  if ('businessHours' in b) {
    // Accept either an array (we JSON-encode) or a string already JSON-encoded.
    data.businessHours = typeof b.businessHours === 'string' ? b.businessHours : JSON.stringify(b.businessHours || [])
  }
  if ('active' in b) data.active = Boolean(b.active)
  // Channel entitlements — the platform admin grants or revokes which ordering
  // channels a tenant is ALLOWED to offer. `null` clears the override and falls
  // back to the plan default; true/false pins it. A revoked channel is hidden
  // from the tenant's own settings and can't be enabled or ordered from.
  for (const key of ['tableOrderingAllowed', 'roomOrderingAllowed', 'takeawayOrderingAllowed', 'aiAllowed']) {
    if (!(key in b)) continue
    data[key] = b[key] === null ? null : Boolean(b[key])
  }
  if ('slug' in b) data.slug = String(b.slug).toLowerCase().replace(/[^a-z0-9-]/g, '-')
  if (Number.isFinite(b.monthlyPrice)) data.monthlyPrice = b.monthlyPrice
  // Quota overrides. `null` removes the override and falls back to the plan
  // default; an integer pins the cap. Anything else is ignored.
  for (const key of ['maxTables', 'maxRooms', 'maxUsers', 'maxDishes']) {
    if (!(key in b)) continue
    if (b[key] === null) data[key] = null
    else if (Number.isFinite(b[key]) && b[key] >= 0) data[key] = b[key]
  }

  // Changing the plan re-stamps billing dates so the new cycle starts now.
  // Trial -> paid: clears trialEndsAt, opens a fresh period. Paid -> trial:
  // clears period dates and reopens a fresh trial.
  if ('subscriptionPlan' in b && planExists(b.subscriptionPlan) && b.subscriptionPlan !== before.subscriptionPlan) {
    const plan = b.subscriptionPlan
    data.subscriptionPlan = plan
    data.subscriptionStatus = planMeta(plan).isTrial ? 'trial' : 'active'
    data.cancelAtPeriodEnd = false
    const meta = planMeta(plan)
    if (!Number.isFinite(b.monthlyPrice)) data.monthlyPrice = meta.monthlyPrice
    Object.assign(data, periodDatesFor(plan))
  }

  const updated = await prisma.organization.update({ where: { id: before.id }, data })
  const changed = Object.keys(data).filter((k) => String(before[k]) !== String(updated[k]))
  logAudit(req, {
    action: 'update',
    entity: 'organization',
    entityId: updated.id,
    summary: changed.includes('active')
      ? `${updated.active ? 'Activated' : 'Deactivated'} "${updated.name}"`
      : changed.includes('subscriptionPlan')
        ? `Changed "${updated.name}" plan: ${before.subscriptionPlan} → ${updated.subscriptionPlan}`
        : `Updated "${updated.name}" (${changed.join(', ')})`,
    metadata: { changed },
  })
  res.json(shapeOrgForApi(updated, { subscription: billingSummary(updated), limits: effectiveLimits(updated) }))
}))

// Extend the subscription by one billing cycle. Optionally records an
// invoice for the cycle that was just extended (markPaid=true marks it
// paid in the same call).
api.post('/super-admin/organizations/:id/subscription/extend', requirePerm('organizations.manage'), asyncRoute(async (req, res) => {
  const org = await prisma.organization.findUnique({ where: { id: req.params.id } })
  if (!org) return res.status(404).json({ message: 'Organization not found' })
  const plan = org.subscriptionPlan
  const meta = planMeta(plan)
  if (!meta.durationDays) {
    return res.status(400).json({ message: `Plan "${plan}" has no fixed cycle; nothing to extend.` })
  }
  // Extend from whichever date is later: now, or the current period end.
  const now = new Date()
  const ref = meta.isTrial
    ? (org.trialEndsAt && org.trialEndsAt > now ? org.trialEndsAt : now)
    : (org.currentPeriodEnd && org.currentPeriodEnd > now ? org.currentPeriodEnd : now)
  const nextEnd = addDays(ref, meta.durationDays)

  const patch = meta.isTrial
    ? { trialEndsAt: nextEnd, subscriptionStatus: 'trial' }
    : {
        currentPeriodStart: org.currentPeriodEnd && org.currentPeriodEnd > now ? org.currentPeriodEnd : now,
        currentPeriodEnd: nextEnd,
        subscriptionStatus: 'active',
        cancelAtPeriodEnd: false,
      }

  const updated = await prisma.organization.update({ where: { id: org.id }, data: patch })

  let invoice = null
  if (req.body?.recordInvoice && plan !== 'trial') {
    const year = new Date().getFullYear()
    const seq = (await prisma.invoice.count({
      where: { number: { startsWith: `INV-${year}-` } },
    })) + 1
    invoice = await prisma.invoice.create({
      data: {
        id: `inv_${Math.random().toString(36).slice(2, 10)}`,
        organizationId: org.id,
        number: formatInvoiceNumber(year, seq),
        plan,
        amount: Number.isFinite(req.body.amount) ? req.body.amount : (org.monthlyPrice || meta.monthlyPrice),
        currency: 'INR',
        status: req.body.markPaid ? 'paid' : 'pending',
        periodStart: patch.currentPeriodStart,
        periodEnd: patch.currentPeriodEnd,
        dueAt: patch.currentPeriodStart,
        paidAt: req.body.markPaid ? now : null,
        paymentMethod: String(req.body.paymentMethod || ''),
        notes: String(req.body.notes || ''),
      },
    })
  }

  logAudit(req, {
    action: 'subscription.extend',
    entity: 'organization',
    entityId: org.id,
    summary: `Extended "${org.name}" ${plan} cycle to ${nextEnd.toISOString().slice(0, 10)}`,
    metadata: { plan, nextEnd: nextEnd.toISOString(), invoiceId: invoice?.id || null },
  })
  res.json({ organization: updated, invoice })
}))

// Cancel: either immediately (status=cancelled, periods cleared) or at
// period end (cancelAtPeriodEnd=true; access stays until then).
api.post('/super-admin/organizations/:id/subscription/cancel', requirePerm('organizations.manage'), asyncRoute(async (req, res) => {
  const org = await prisma.organization.findUnique({ where: { id: req.params.id } })
  if (!org) return res.status(404).json({ message: 'Organization not found' })
  const immediate = !!req.body?.immediate
  const patch = immediate
    ? {
        subscriptionStatus: 'cancelled',
        cancelAtPeriodEnd: false,
        currentPeriodEnd: null,
        trialEndsAt: null,
      }
    : { cancelAtPeriodEnd: true }
  const updated = await prisma.organization.update({ where: { id: org.id }, data: patch })
  logAudit(req, {
    action: 'subscription.cancel',
    entity: 'organization',
    entityId: org.id,
    summary: immediate
      ? `Cancelled "${org.name}" immediately`
      : `Scheduled "${org.name}" to cancel at period end`,
    metadata: { immediate },
  })
  res.json(shapeOrgForApi(updated, { subscription: billingSummary(updated), limits: effectiveLimits(updated) }))
}))

api.post('/super-admin/organizations/:id/subscription/reactivate', requirePerm('organizations.manage'), asyncRoute(async (req, res) => {
  const org = await prisma.organization.findUnique({ where: { id: req.params.id } })
  if (!org) return res.status(404).json({ message: 'Organization not found' })
  const dates = periodDatesFor(org.subscriptionPlan)
  const updated = await prisma.organization.update({
    where: { id: org.id },
    data: {
      ...dates,
      subscriptionStatus: planMeta(org.subscriptionPlan).isTrial ? 'trial' : 'active',
      cancelAtPeriodEnd: false,
    },
  })
  logAudit(req, {
    action: 'subscription.reactivate',
    entity: 'organization',
    entityId: org.id,
    summary: `Reactivated "${org.name}" on ${org.subscriptionPlan} plan`,
  })
  res.json(shapeOrgForApi(updated, { subscription: billingSummary(updated), limits: effectiveLimits(updated) }))
}))

// Invoices — list/create/update. Creating an invoice with markPaid=true is
// the off-platform "received payment" flow.
api.get('/super-admin/organizations/:id/invoices', requirePerm('organizations.view'), asyncRoute(async (req, res) => {
  const list = await prisma.invoice.findMany({
    where: { organizationId: req.params.id },
    orderBy: { createdAt: 'desc' },
  })
  res.json(list)
}))

api.post('/super-admin/organizations/:id/invoices', requirePerm('organizations.manage'), asyncRoute(async (req, res) => {
  const org = await prisma.organization.findUnique({ where: { id: req.params.id } })
  if (!org) return res.status(404).json({ message: 'Organization not found' })
  const b = req.body || {}
  const year = new Date().getFullYear()
  const seq = (await prisma.invoice.count({
    where: { number: { startsWith: `INV-${year}-` } },
  })) + 1
  const periodStart = b.periodStart ? new Date(b.periodStart) : new Date()
  const periodEnd = b.periodEnd
    ? new Date(b.periodEnd)
    : addDays(periodStart, planMeta(org.subscriptionPlan).durationDays || 30)
  const created = await prisma.invoice.create({
    data: {
      id: `inv_${Math.random().toString(36).slice(2, 10)}`,
      organizationId: org.id,
      number: formatInvoiceNumber(year, seq),
      plan: org.subscriptionPlan,
      amount: Number.isFinite(b.amount) ? b.amount : (org.monthlyPrice || planMeta(org.subscriptionPlan).monthlyPrice),
      currency: 'INR',
      status: b.markPaid ? 'paid' : (b.status || 'pending'),
      periodStart,
      periodEnd,
      dueAt: b.dueAt ? new Date(b.dueAt) : periodStart,
      paidAt: b.markPaid ? new Date() : null,
      paymentMethod: String(b.paymentMethod || ''),
      notes: String(b.notes || ''),
    },
  })
  logAudit(req, {
    action: 'invoice.create',
    entity: 'invoice',
    entityId: created.id,
    summary: `${b.markPaid ? 'Recorded payment' : 'Issued invoice'} ${created.number} for "${org.name}" (₹${created.amount})`,
    metadata: { organizationId: org.id, status: created.status },
  })
  res.status(201).json(created)
}))

api.patch('/super-admin/invoices/:id', requirePerm('organizations.manage'), asyncRoute(async (req, res) => {
  const inv = await prisma.invoice.findUnique({ where: { id: req.params.id } })
  if (!inv) return res.status(404).json({ message: 'Invoice not found' })
  const b = req.body || {}
  const data = {}
  if ('status' in b) {
    data.status = String(b.status)
    if (b.status === 'paid' && !inv.paidAt) data.paidAt = new Date()
    if (b.status !== 'paid') data.paidAt = null
  }
  if ('paymentMethod' in b) data.paymentMethod = String(b.paymentMethod)
  if ('notes' in b) data.notes = String(b.notes)
  if (Number.isFinite(b.amount)) data.amount = b.amount
  const updated = await prisma.invoice.update({ where: { id: inv.id }, data })
  logAudit(req, {
    action: 'invoice.update',
    entity: 'invoice',
    entityId: updated.id,
    summary: `Invoice ${updated.number} → ${updated.status}`,
    metadata: { organizationId: updated.organizationId },
  })
  res.json(updated)
}))

// ── Super Admin: subscription plans (managed catalog) ─────────────────
const intOrNull = (v) =>
  v === null || v === '' || v === undefined ? null : Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : null

function planBodyToRow(b, id) {
  return {
    id,
    label: String(b.label || id),
    monthlyPrice: Math.max(0, Math.floor(Number(b.monthlyPrice) || 0)),
    durationDays: intOrNull(b.durationDays),
    billable: !!b.billable,
    isTrial: !!b.isTrial,
    maxTables: intOrNull(b.limits ? b.limits.tables : b.maxTables),
    maxRooms: intOrNull(b.limits ? b.limits.rooms : b.maxRooms),
    maxUsers: intOrNull(b.limits ? b.limits.users : b.maxUsers),
    maxDishes: intOrNull(b.limits ? b.limits.dishes : b.maxDishes),
    channelTable: (b.channels ? b.channels.table : b.channelTable) !== false,
    channelRoom: !!(b.channels ? b.channels.room : b.channelRoom),
    channelTakeaway: !!(b.channels ? b.channels.takeaway : b.channelTakeaway),
    aiEnabled: !!(b.ai !== undefined ? b.ai : b.aiEnabled),
    contactSales: !!b.contactSales,
    recommended: !!b.recommended,
    selfServe: (b.selfServe === undefined ? true : b.selfServe) !== false,
    sortOrder: Math.floor(Number(b.sortOrder) || 0),
    active: (b.active === undefined ? true : b.active) !== false,
  }
}

api.get('/super-admin/plans', requirePerm('organizations.view'), asyncRoute(async (req, res) => {
  res.json({ plans: planList() })
}))

api.post('/super-admin/plans', requirePerm('organizations.manage'), asyncRoute(async (req, res) => {
  const b = req.body || {}
  const id = String(b.id || b.key || b.label || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (!id) return res.status(400).json({ message: 'A plan id/name is required.' })
  if (planExists(id)) return res.status(409).json({ message: `A plan "${id}" already exists.` })
  const created = await prisma.plan.create({ data: planBodyToRow(b, id) })
  await loadPlans()
  logAudit(req, { action: 'plan.create', entity: 'plan', entityId: created.id, summary: `Created plan "${created.label}"` })
  res.status(201).json(planMeta(id))
}))

api.patch('/super-admin/plans/:id', requirePerm('organizations.manage'), asyncRoute(async (req, res) => {
  const existing = await prisma.plan.findUnique({ where: { id: req.params.id } })
  if (!existing) return res.status(404).json({ message: 'Plan not found' })
  const row = planBodyToRow({ ...existing, ...req.body, limits: req.body?.limits, channels: req.body?.channels }, existing.id)
  delete row.id
  const updated = await prisma.plan.update({ where: { id: existing.id }, data: row })
  await loadPlans()
  logAudit(req, { action: 'plan.update', entity: 'plan', entityId: updated.id, summary: `Updated plan "${updated.label}"` })
  res.json(planMeta(updated.id))
}))

api.delete('/super-admin/plans/:id', requirePerm('organizations.manage'), asyncRoute(async (req, res) => {
  const existing = await prisma.plan.findUnique({ where: { id: req.params.id } })
  if (!existing) return res.status(404).json({ message: 'Plan not found' })
  const inUse = await prisma.organization.count({ where: { subscriptionPlan: existing.id } })
  if (inUse) return res.status(409).json({ message: `Cannot delete "${existing.label}" — ${inUse} organization(s) are on it.` })
  await prisma.plan.delete({ where: { id: existing.id } })
  await loadPlans()
  logAudit(req, { action: 'plan.delete', entity: 'plan', entityId: existing.id, summary: `Deleted plan "${existing.label}"` })
  res.json({ ok: true })
}))

// ── Super Admin: subscription coupons ─────────────────────────────────
function couponView(c) {
  return {
    id: c.id,
    code: c.code,
    description: c.description,
    discountType: c.discountType,
    discountValue: c.discountValue,
    appliesToPlans: String(c.appliesToPlans || '').split(',').map((s) => s.trim()).filter(Boolean),
    maxRedemptions: c.maxRedemptions,
    redemptions: c.redemptions,
    expiresAt: c.expiresAt ? new Date(c.expiresAt).toISOString() : null,
    active: c.active,
    createdAt: c.createdAt ? new Date(c.createdAt).toISOString() : null,
  }
}

function couponBodyToData(b) {
  const type = b.discountType === 'flat' ? 'flat' : 'percent'
  let value = Math.floor(Number(b.discountValue) || 0)
  value = type === 'percent' ? Math.max(1, Math.min(100, value)) : Math.max(1, value)
  const plansCsv = Array.isArray(b.appliesToPlans)
    ? b.appliesToPlans.filter(Boolean).join(',')
    : String(b.appliesToPlans || '')
  return {
    description: String(b.description || ''),
    discountType: type,
    discountValue: value,
    appliesToPlans: plansCsv,
    maxRedemptions: intOrNull(b.maxRedemptions),
    expiresAt: b.expiresAt ? new Date(b.expiresAt) : null,
    active: b.active === undefined ? true : Boolean(b.active),
  }
}

api.get('/super-admin/coupons', requirePerm('organizations.view'), asyncRoute(async (req, res) => {
  const list = await prisma.coupon.findMany({ orderBy: { createdAt: 'desc' } })
  res.json({ coupons: list.map(couponView) })
}))

api.post('/super-admin/coupons', requirePerm('organizations.manage'), asyncRoute(async (req, res) => {
  const b = req.body || {}
  const code = String(b.code || '').trim().toUpperCase().replace(/\s+/g, '')
  if (!code) return res.status(400).json({ message: 'A coupon code is required.' })
  if (await prisma.coupon.findUnique({ where: { code } })) {
    return res.status(409).json({ message: `Coupon "${code}" already exists.` })
  }
  const created = await prisma.coupon.create({
    data: { id: `cpn_${Math.random().toString(36).slice(2, 10)}`, code, ...couponBodyToData(b) },
  })
  logAudit(req, { action: 'coupon.create', entity: 'coupon', entityId: created.id, summary: `Created coupon ${created.code}` })
  res.status(201).json(couponView(created))
}))

api.patch('/super-admin/coupons/:id', requirePerm('organizations.manage'), asyncRoute(async (req, res) => {
  const existing = await prisma.coupon.findUnique({ where: { id: req.params.id } })
  if (!existing) return res.status(404).json({ message: 'Coupon not found' })
  const updated = await prisma.coupon.update({ where: { id: existing.id }, data: couponBodyToData({ ...existing, ...req.body }) })
  logAudit(req, { action: 'coupon.update', entity: 'coupon', entityId: updated.id, summary: `Updated coupon ${updated.code}` })
  res.json(couponView(updated))
}))

api.delete('/super-admin/coupons/:id', requirePerm('organizations.manage'), asyncRoute(async (req, res) => {
  const existing = await prisma.coupon.findUnique({ where: { id: req.params.id } })
  if (!existing) return res.status(404).json({ message: 'Coupon not found' })
  await prisma.coupon.delete({ where: { id: existing.id } })
  logAudit(req, { action: 'coupon.delete', entity: 'coupon', entityId: existing.id, summary: `Deleted coupon ${existing.code}` })
  res.json({ ok: true })
}))

app.use('/api', api)

// Friendly health endpoint at the root so deploys / uptime checks don't see
// a bare 404. The real surface lives under /api.
app.get('/', (req, res) => {
  res.json({
    service: 'Masala Story API',
    status: 'ok',
    docs: '/api/platform/branding',
  })
})

app.use((err, req, res, next) => {
  if (err instanceof ai.AiError) {
    return res.status(err.status || 502).json({ message: err.message, code: 'ai_error' })
  }
  if (err instanceof PlanLimitError) {
    return res.status(402).json({
      message: err.message,
      code: err.code,
      resource: err.resource,
      limit: err.limit,
    })
  }
  // Validation errors built with httpError() carry their own status + message.
  if (err?.status && err.expose) {
    return res.status(err.status).json({ message: err.message, field: err.field, code: err.code })
  }
  console.error(err)
  res.status(500).json({ message: err?.message || 'Server error' })
})

const server = http.createServer(app)
// SOCKET_PATH matches the reverse-proxy route. Behind the /OrderNow proxy it's
// "/OrderNow/socket.io" (Nginx forwards it verbatim, no rewrite); locally it
// defaults to "/socket.io". The frontend derives the same value from its API URL.
const io = new Server(server, {
  path: process.env.SOCKET_PATH || '/socket.io',
  cors: { origin: corsOrigin },
})
realtime.attach(io)

const PORT = process.env.PORT || 5050
// Bind to 0.0.0.0 (all IPv4 interfaces). Without an explicit host Node binds to
// IPv6 "::" only, which Render's IPv4 port-scanner can't reach — causing the
// "no open ports detected" deploy failure on the platform.
const HOST = '0.0.0.0'
server.listen(PORT, HOST, async () => {
  console.log(`Masala Story API + Sockets → http://${HOST}:${PORT}`)
  try {
    // Load (and seed on first run) the subscription plans into the cache so the
    // synchronous billing helpers serve live, admin-managed plan data.
    await loadPlans()
  } catch (e) {
    console.error('Failed to load plans (using built-in defaults)', e)
  }
  try {
    await resumePendingOrders()
  } catch (e) {
    console.error('Failed to resume orders', e)
  }
})
