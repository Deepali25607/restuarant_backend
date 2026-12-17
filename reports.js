// Restaurant reports: a catalogue of modules (Sales, Menu, Inventory, …), each
// holding a few tabular reports with filters. Every report returns the same
// shape so one generic screen can render, sort and export any of them:
//
//   { key, title, columns: [{ key, label, type }], rows: [...], totals,
//     summary: [{ label, value, type }], note, truncated, period }
//
// Column types: text | int | money | percent | date (YYYY-MM-DD) |
// datetime (ISO) | badge | rating. Statement rows may carry `_kind`
// (heading | subtotal | total | memo) for styling.
//
// Everything is scoped to the caller's own organization and bucketed by the
// organization's timezone, so "today" is the restaurant's today.

const { prisma } = require('./db')

const httpError = (status, message) => Object.assign(new Error(message), { status, expose: true })

const MAX_ROWS = 5000
const MAX_DAYS = 400

const CHANNEL_LABEL = { table: 'Dine-in', room: 'Room service', takeaway: 'Takeaway' }
const METHOD_LABEL = {
  counter: 'Cash',
  cash: 'Cash',
  upi: 'UPI',
  qr: 'QR scan',
  card: 'Card',
  razorpay: 'Online',
  later: 'Pay later',
}
const STATUS_LABEL = {
  received: 'Received',
  queued: 'Queued',
  preparing: 'Preparing',
  cooking: 'Cooking',
  ready: 'Ready',
  served: 'Served',
}
const methodLabel = (m) => METHOD_LABEL[m] || (m ? m[0].toUpperCase() + m.slice(1) : '—')

// ── Timezone-aware day handling ───────────────────────────────────────
const fmtCache = new Map()
function partsFormatter(tz) {
  if (!fmtCache.has(tz)) {
    fmtCache.set(
      tz,
      new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      }),
    )
  }
  return fmtCache.get(tz)
}
function zoned(date, tz) {
  const p = {}
  for (const x of partsFormatter(tz).formatToParts(date)) p[x.type] = x.value
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, min: +p.minute, s: +p.second }
}
const pad = (n) => String(n).padStart(2, '0')
const dayKey = (date, tz) => {
  const z = zoned(date, tz)
  return `${z.y}-${pad(z.m)}-${pad(z.d)}`
}
const hourOf = (date, tz) => zoned(date, tz).h
function offsetMs(date, tz) {
  const z = zoned(date, tz)
  return Date.UTC(z.y, z.m - 1, z.d, z.h, z.min, z.s) - Math.floor(date.getTime() / 1000) * 1000
}
// UTC instant of local midnight at the start of `key` in `tz`.
function dayStartUtc(key, tz) {
  const [y, m, d] = key.split('-').map(Number)
  const guess = Date.UTC(y, m - 1, d)
  const off = offsetMs(new Date(guess), tz)
  let t = guess - off
  const off2 = offsetMs(new Date(t), tz) // DST edge: re-check at the candidate
  if (off2 !== off) t = guess - off2
  return new Date(t)
}
const addDays = (key, n) => {
  const [y, m, d] = key.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10)
}
const isDayKey = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && addDays(s, 0) === s

function parseRange(q, tz) {
  const today = dayKey(new Date(), tz)
  let to = isDayKey(q.to) ? q.to : today
  let from = isDayKey(q.from) ? q.from : `${to.slice(0, 8)}01`
  if (from > to) [from, to] = [to, from]
  const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1
  if (days > MAX_DAYS) throw httpError(400, `Pick a range of at most ${MAX_DAYS} days`)
  return { from, to, days, gte: dayStartUtc(from, tz), lt: dayStartUtc(addDays(to, 1), tz) }
}

const DAY_LABEL = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: '2-digit', month: 'short', year: 'numeric' })
const MONTH_LABEL = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', month: 'short', year: 'numeric' })
const keyDate = (key) => new Date(`${key}T00:00:00Z`)
const weekStart = (key) => addDays(key, -((keyDate(key).getUTCDay() + 6) % 7)) // Monday
function periodOf(key, groupBy) {
  if (groupBy === 'month') return { id: key.slice(0, 7), label: MONTH_LABEL.format(keyDate(key)) }
  if (groupBy === 'week') {
    const s = weekStart(key)
    return { id: s, label: `${DAY_LABEL.format(keyDate(s))} – ${DAY_LABEL.format(keyDate(addDays(s, 6)))}` }
  }
  return { id: key, label: key }
}
// Every period between from and to, so quiet days still show as zero rows.
function periodsBetween(range, groupBy) {
  const out = new Map()
  for (let k = range.from; k <= range.to; k = addDays(k, 1)) {
    const p = periodOf(k, groupBy)
    if (!out.has(p.id)) out.set(p.id, p.label)
  }
  return out
}

// ── Small helpers ─────────────────────────────────────────────────────
const sum = (arr, fn) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0)
const pct = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : 0)
const round2 = (n) => Math.round(n * 100) / 100
const orderNo = (o) => (o.orderNumber != null ? `#${o.orderNumber}` : o.id.slice(-6).toUpperCase())
const locationOf = (o) =>
  o.serviceType === 'room' ? `Room ${o.tableNo}` : o.serviceType === 'takeaway' ? `Token ${o.tableNo}` : `Table ${o.tableNo}`
const qtyOf = (o) => sum(o.items || [], (it) => it.qty)
const paidAmount = (o) => (o.paymentStatus === 'paid' ? o.paymentAmountPaid ?? o.total : 0)
const col = (key, label, type = 'text') => ({ key, label, type })
const str = (v) => (v == null ? '' : String(v)).trim()

// Order filters shared by order-based reports. Unknown values are ignored
// rather than rejected, so a stale saved filter never breaks a report.
function orderFilters(q) {
  const where = {}
  if (CHANNEL_LABEL[q.channel]) where.serviceType = q.channel
  if (str(q.payment)) where.paymentMethod = q.payment === 'counter' ? { in: ['counter', 'cash'] } : str(q.payment)
  if (q.paymentStatus === 'paid') where.paymentStatus = 'paid'
  if (q.paymentStatus === 'pending') where.paymentStatus = { not: 'paid' }
  if (STATUS_LABEL[q.status]) where.status = q.status
  return where
}

// ── Filter definitions (sent to the client in the catalogue) ──────────
const F = {
  range: { key: 'range', type: 'range' },
  channel: { key: 'channel', type: 'select', label: 'Channel', optionsFrom: 'channels' },
  payment: { key: 'payment', type: 'select', label: 'Payment mode', optionsFrom: 'paymentMethods' },
  paymentStatus: {
    key: 'paymentStatus',
    type: 'select',
    label: 'Payment',
    options: [
      { value: 'paid', label: 'Paid' },
      { value: 'pending', label: 'Unpaid' },
    ],
  },
  status: {
    key: 'status',
    type: 'select',
    label: 'Order status',
    options: Object.entries(STATUS_LABEL).map(([value, label]) => ({ value, label })),
  },
  category: { key: 'category', type: 'select', label: 'Category', optionsFrom: 'categories' },
  expenseCategory: { key: 'expenseCategory', type: 'select', label: 'Expense head', optionsFrom: 'expenseCategories' },
  groupBy: {
    key: 'groupBy',
    type: 'select',
    label: 'Group by',
    required: true,
    default: 'day',
    options: [
      { value: 'day', label: 'Day' },
      { value: 'week', label: 'Week' },
      { value: 'month', label: 'Month' },
    ],
  },
  stock: {
    key: 'stock',
    type: 'select',
    label: 'Stock level',
    options: [
      { value: 'out', label: 'Out of stock' },
      { value: 'low', label: 'Low stock' },
      { value: 'ok', label: 'In stock' },
    ],
  },
  rating: {
    key: 'rating',
    type: 'select',
    label: 'Rating',
    options: [
      { value: 'low', label: '1–2 ★ (unhappy)' },
      { value: 'mid', label: '3 ★' },
      { value: 'high', label: '4–5 ★ (happy)' },
    ],
  },
  customer: { key: 'customer', type: 'select', label: 'Customer', required: true, optionsFrom: 'customers', placeholder: 'Pick a customer' },
  search: (label = 'Search') => ({ key: 'q', type: 'search', label }),
}

// ── Report implementations ────────────────────────────────────────────
// Each run(ctx) gets { org, tz, scope, q, canSeeCustomers } and returns the
// report body (columns, rows, totals, summary, note).

async function ordersInRange(ctx, range, extra = {}, opts = {}) {
  return prisma.order.findMany({
    where: { ...ctx.scope, ...orderFilters(ctx.q), ...extra, createdAt: { gte: range.gte, lt: range.lt } },
    include: { items: true },
    orderBy: { createdAt: opts.desc ? 'desc' : 'asc' },
    ...(opts.take ? { take: opts.take } : {}),
  })
}

async function memberNames(ctx, phones) {
  if (!ctx.canSeeCustomers || !phones.length) return new Map()
  const list = await prisma.loyaltyMember.findMany({
    where: { ...ctx.scope, phone: { in: [...new Set(phones)] } },
    select: { phone: true, name: true },
  })
  return new Map(list.map((m) => [m.phone, m.name]))
}
const customerLabel = (names, phone) => (phone ? [names.get(phone), phone].filter(Boolean).join(' · ') : '')

const served = (list) => list.filter((o) => o.status === 'served')

const REPORTS = {
  // ── Sales ──
  'sales-register': {
    module: 'sales',
    title: 'Sales register',
    description: 'Every order with items, tax, discount and how it was paid.',
    filters: [F.range, F.channel, F.payment, F.paymentStatus, F.status, F.search('Order, table, item…')],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      let orders = await ordersInRange(ctx, range, {}, { take: MAX_ROWS + 1 })
      const term = str(ctx.q.q).toLowerCase()
      if (term) {
        orders = orders.filter((o) =>
          [orderNo(o), locationOf(o), o.loyaltyPhone, ...o.items.map((i) => i.name)]
            .filter(Boolean)
            .some((v) => String(v).toLowerCase().includes(term)),
        )
      }
      const truncated = orders.length > MAX_ROWS
      orders = orders.slice(0, MAX_ROWS)
      const names = await memberNames(ctx, orders.map((o) => o.loyaltyPhone).filter(Boolean))
      const rows = orders.map((o) => ({
        date: o.createdAt.toISOString(),
        order: orderNo(o),
        channel: CHANNEL_LABEL[o.serviceType] || o.serviceType,
        location: locationOf(o),
        ...(ctx.canSeeCustomers ? { customer: customerLabel(names, o.loyaltyPhone) } : {}),
        items: qtyOf(o),
        subtotal: o.subtotal,
        tax: o.tax,
        discount: o.discount,
        tip: o.tip,
        total: o.total,
        method: methodLabel(o.paymentMethod),
        payment: o.paymentStatus === 'paid' ? 'Paid' : 'Unpaid',
        status: STATUS_LABEL[o.status] || o.status,
      }))
      const done = served(orders)
      const unpaid = orders.filter((o) => o.paymentStatus !== 'paid')
      return {
        period: range,
        truncated,
        columns: [
          col('date', 'Date & time', 'datetime'),
          col('order', 'Order'),
          col('channel', 'Channel'),
          col('location', 'Table / room'),
          ...(ctx.canSeeCustomers ? [col('customer', 'Customer')] : []),
          col('items', 'Items', 'int'),
          col('subtotal', 'Subtotal', 'money'),
          col('tax', ctx.taxLabel, 'money'),
          col('discount', 'Discount', 'money'),
          col('tip', 'Tip', 'money'),
          col('total', 'Total', 'money'),
          col('method', 'Paid by'),
          col('payment', 'Payment', 'badge'),
          col('status', 'Status', 'badge'),
        ],
        rows,
        totals: {
          items: sum(rows, (r) => r.items),
          subtotal: sum(rows, (r) => r.subtotal),
          tax: sum(rows, (r) => r.tax),
          discount: sum(rows, (r) => r.discount),
          tip: sum(rows, (r) => r.tip),
          total: sum(rows, (r) => r.total),
        },
        summary: [
          { label: 'Orders', value: orders.length, type: 'int' },
          { label: 'Served sales', value: sum(done, (o) => o.total), type: 'money' },
          { label: 'Unpaid', value: sum(unpaid, (o) => o.total), type: 'money' },
        ],
      }
    },
  },

  'sales-summary': {
    module: 'sales',
    title: 'Sales summary',
    description: 'Day, week or month totals of served orders: gross, discount, tax and net.',
    filters: [F.range, F.groupBy, F.channel, F.payment],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const groupBy = ['day', 'week', 'month'].includes(ctx.q.groupBy) ? ctx.q.groupBy : 'day'
      const orders = served(await ordersInRange(ctx, range))
      const buckets = new Map()
      for (const [id, label] of periodsBetween(range, groupBy)) {
        buckets.set(id, { period: label, orders: 0, items: 0, subtotal: 0, discount: 0, tax: 0, tip: 0, total: 0 })
      }
      for (const o of orders) {
        const b = buckets.get(periodOf(dayKey(o.createdAt, ctx.tz), groupBy).id)
        if (!b) continue
        b.orders += 1
        b.items += qtyOf(o)
        b.subtotal += o.subtotal
        b.discount += o.discount
        b.tax += o.tax
        b.tip += o.tip
        b.total += o.total
      }
      const rows = [...buckets.values()].map((b) => ({ ...b, avg: b.orders ? Math.round(b.total / b.orders) : 0 }))
      const t = {
        orders: sum(rows, (r) => r.orders),
        items: sum(rows, (r) => r.items),
        subtotal: sum(rows, (r) => r.subtotal),
        discount: sum(rows, (r) => r.discount),
        tax: sum(rows, (r) => r.tax),
        tip: sum(rows, (r) => r.tip),
        total: sum(rows, (r) => r.total),
      }
      t.avg = t.orders ? Math.round(t.total / t.orders) : 0
      const best = rows.reduce((a, r) => (r.total > (a?.total ?? -1) ? r : a), null)
      return {
        period: range,
        columns: [
          col('period', groupBy === 'day' ? 'Date' : groupBy === 'week' ? 'Week' : 'Month', groupBy === 'day' ? 'date' : 'text'),
          col('orders', 'Orders', 'int'),
          col('items', 'Items sold', 'int'),
          col('subtotal', 'Gross sales', 'money'),
          col('discount', 'Discount', 'money'),
          col('tax', ctx.taxLabel, 'money'),
          col('tip', 'Tips', 'money'),
          col('total', 'Net total', 'money'),
          col('avg', 'Avg. bill', 'money'),
        ],
        rows,
        totals: t,
        summary: [
          { label: 'Net total', value: t.total, type: 'money' },
          { label: 'Orders', value: t.orders, type: 'int' },
          { label: 'Avg. bill', value: t.avg, type: 'money' },
          ...(best && best.total > 0 ? [{ label: 'Best ' + groupBy, value: best.period, type: groupBy === 'day' ? 'date' : 'text' }] : []),
        ],
        sortable: false,
      }
    },
  },

  'channel-sales': {
    module: 'sales',
    title: 'Channel-wise sales',
    description: 'Dine-in vs room service vs takeaway: orders, sales and average bill.',
    filters: [F.range, F.payment],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const orders = served(await ordersInRange(ctx, range))
      const total = sum(orders, (o) => o.total)
      // Show every channel the restaurant offers, plus any that has orders.
      const rows = Object.entries(CHANNEL_LABEL)
        .map(([key, label]) => {
          const list = orders.filter((o) => (o.serviceType || 'table') === key)
          const amt = sum(list, (o) => o.total)
          return { key, channel: label, orders: list.length, items: sum(list, qtyOf), total: amt, avg: list.length ? Math.round(amt / list.length) : 0, share: pct(amt, total) }
        })
        .filter((r) => r.orders > 0 || ctx.channels.includes(r.key))
        .map(({ key, ...r }) => r)
      return {
        period: range,
        columns: [
          col('channel', 'Channel'),
          col('orders', 'Orders', 'int'),
          col('items', 'Items sold', 'int'),
          col('total', 'Net sales', 'money'),
          col('avg', 'Avg. bill', 'money'),
          col('share', 'Share', 'percent'),
        ],
        rows,
        totals: { orders: orders.length, items: sum(orders, qtyOf), total, avg: orders.length ? Math.round(total / orders.length) : 0, share: total ? 100 : 0 },
      }
    },
  },

  'hourly-sales': {
    module: 'sales',
    title: 'Hour-wise sales',
    description: 'Which hours are busiest: orders and sales for each hour of the day.',
    filters: [F.range, F.channel],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const orders = served(await ordersInRange(ctx, range))
      const total = sum(orders, (o) => o.total)
      const hours = Array.from({ length: 24 }, (_, h) => ({ hour: `${pad(h)}:00 – ${pad((h + 1) % 24)}:00`, orders: 0, total: 0 }))
      for (const o of orders) {
        const h = hours[hourOf(o.createdAt, ctx.tz)]
        h.orders += 1
        h.total += o.total
      }
      const rows = hours
        .filter((h) => h.orders > 0)
        .map((h) => ({ ...h, avg: Math.round(h.total / h.orders), share: pct(h.total, total) }))
      const peak = rows.reduce((a, r) => (r.total > (a?.total ?? -1) ? r : a), null)
      return {
        period: range,
        columns: [col('hour', 'Hour'), col('orders', 'Orders', 'int'), col('total', 'Net sales', 'money'), col('avg', 'Avg. bill', 'money'), col('share', 'Share', 'percent')],
        rows,
        totals: { orders: orders.length, total, avg: orders.length ? Math.round(total / orders.length) : 0, share: total ? 100 : 0 },
        summary: peak ? [{ label: 'Peak hour', value: peak.hour, type: 'text' }] : [],
      }
    },
  },

  // ── Menu ──
  'item-sales': {
    module: 'menu',
    title: 'Item-wise sales',
    description: 'Quantity and sales for every dish, best sellers first.',
    filters: [F.range, F.category, F.channel],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const [orders, menu] = await Promise.all([ordersInRange(ctx, range), ctx.menu()])
      const agg = new Map()
      for (const o of served(orders)) {
        for (const it of o.items) {
          const dish = menu.dishById.get(it.dishId)
          const cat = dish ? menu.catById.get(dish.categoryId) : null
          if (ctx.q.category && cat?.id !== ctx.q.category) continue
          const k = it.dishId || it.name
          const r = agg.get(k) || { item: dish?.name || it.name, category: cat?.name || '—', qty: 0, sales: 0 }
          r.qty += it.qty
          r.sales += it.qty * it.price
          agg.set(k, r)
        }
      }
      const total = sum([...agg.values()], (r) => r.sales)
      const rows = [...agg.values()]
        .sort((a, b) => b.sales - a.sales)
        .map((r) => ({ ...r, avg: r.qty ? round2(r.sales / r.qty) : 0, share: pct(r.sales, total) }))
      return {
        period: range,
        columns: [col('item', 'Item'), col('category', 'Category'), col('qty', 'Qty sold', 'int'), col('avg', 'Avg. price', 'money'), col('sales', 'Sales', 'money'), col('share', 'Share', 'percent')],
        rows,
        totals: { qty: sum(rows, (r) => r.qty), sales: total, share: total ? 100 : 0 },
        summary: rows[0] ? [{ label: 'Best seller', value: rows[0].item, type: 'text' }, { label: 'Items sold', value: sum(rows, (r) => r.qty), type: 'int' }] : [],
        note: 'Sales are item price × quantity, before tax and discounts.',
      }
    },
  },

  'category-sales': {
    module: 'menu',
    title: 'Category-wise sales',
    description: 'How each menu category performs: items sold and sales share.',
    filters: [F.range, F.channel],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const [orders, menu] = await Promise.all([ordersInRange(ctx, range), ctx.menu()])
      const agg = new Map()
      for (const o of served(orders)) {
        for (const it of o.items) {
          const dish = menu.dishById.get(it.dishId)
          const cat = dish ? menu.catById.get(dish.categoryId) : null
          const k = cat?.id || 'other'
          const r = agg.get(k) || { category: cat ? `${cat.emoji || ''} ${cat.name}`.trim() : 'Other / removed', dishes: new Set(), qty: 0, sales: 0 }
          r.dishes.add(it.dishId || it.name)
          r.qty += it.qty
          r.sales += it.qty * it.price
          agg.set(k, r)
        }
      }
      const total = sum([...agg.values()], (r) => r.sales)
      const rows = [...agg.values()]
        .sort((a, b) => b.sales - a.sales)
        .map((r) => ({ category: r.category, dishes: r.dishes.size, qty: r.qty, sales: r.sales, share: pct(r.sales, total) }))
      return {
        period: range,
        columns: [col('category', 'Category'), col('dishes', 'Dishes sold', 'int'), col('qty', 'Qty sold', 'int'), col('sales', 'Sales', 'money'), col('share', 'Share', 'percent')],
        rows,
        totals: { qty: sum(rows, (r) => r.qty), sales: total, share: total ? 100 : 0 },
      }
    },
  },

  'non-moving': {
    module: 'menu',
    title: 'Non-moving items',
    description: 'Dishes on the menu that did not sell at all in the period.',
    filters: [F.range, F.category],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const [orders, menu] = await Promise.all([ordersInRange(ctx, range), ctx.menu()])
      const sold = new Set(orders.flatMap((o) => o.items.map((it) => it.dishId)))
      const idle = menu.dishes.filter((d) => !sold.has(d.id) && (!ctx.q.category || d.categoryId === ctx.q.category))
      // Last time each idle dish ever sold, to tell "slow" from "never".
      const history = idle.length
        ? await prisma.orderItem.findMany({
            where: { dishId: { in: idle.map((d) => d.id) }, order: ctx.scope },
            select: { dishId: true, order: { select: { createdAt: true } } },
          })
        : []
      const last = new Map()
      for (const h of history) {
        const t = h.order.createdAt
        if (!last.has(h.dishId) || last.get(h.dishId) < t) last.set(h.dishId, t)
      }
      const rows = idle.map((d) => ({
        item: d.name,
        category: menu.catById.get(d.categoryId)?.name || '—',
        price: d.price,
        available: d.available ? 'Available' : 'Hidden',
        lastSold: last.has(d.id) ? dayKey(last.get(d.id), ctx.tz) : null,
      }))
      rows.sort((a, b) => String(a.lastSold || '').localeCompare(String(b.lastSold || '')))
      return {
        period: range,
        columns: [col('item', 'Item'), col('category', 'Category'), col('price', 'Price', 'money'), col('available', 'On menu', 'badge'), col('lastSold', 'Last sold', 'date')],
        rows,
        summary: [{ label: 'Not sold', value: `${rows.length} of ${menu.dishes.length} dishes`, type: 'text' }],
        note: 'A blank "Last sold" means the dish has never been ordered.',
      }
    },
  },

  // ── Inventory ──
  'stock-status': {
    module: 'inventory',
    title: 'Stock status',
    description: 'Current stock of tracked dishes, with low and out-of-stock flags.',
    filters: [F.range, F.stock, F.category],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const [orders, menu] = await Promise.all([ordersInRange(ctx, range), ctx.menu()])
      const soldQty = new Map()
      for (const o of orders) for (const it of o.items) soldQty.set(it.dishId, (soldQty.get(it.dishId) || 0) + it.qty)
      const level = (d) => (d.stock <= 0 ? 'out' : d.stock <= d.lowStockAt ? 'low' : 'ok')
      const LEVEL = { out: 'Out of stock', low: 'Low stock', ok: 'In stock' }
      const tracked = menu.dishes.filter((d) => d.trackStock)
      const rows = tracked
        .filter((d) => (!ctx.q.stock || level(d) === ctx.q.stock) && (!ctx.q.category || d.categoryId === ctx.q.category))
        .map((d) => ({
          item: d.name,
          category: menu.catById.get(d.categoryId)?.name || '—',
          stock: d.stock,
          lowAt: d.lowStockAt,
          level: LEVEL[level(d)],
          sold: soldQty.get(d.id) || 0,
          value: d.costPrice != null ? d.stock * d.costPrice : null,
        }))
        .sort((a, b) => a.stock - b.stock)
      return {
        period: range,
        columns: [
          col('item', 'Item'),
          col('category', 'Category'),
          col('stock', 'In stock', 'int'),
          col('lowAt', 'Reorder at', 'int'),
          col('level', 'Status', 'badge'),
          col('sold', 'Sold in period', 'int'),
          col('value', 'Stock value (cost)', 'money'),
        ],
        rows,
        totals: { stock: sum(rows, (r) => r.stock), sold: sum(rows, (r) => r.sold), value: sum(rows, (r) => r.value) },
        summary: [
          { label: 'Tracked dishes', value: tracked.length, type: 'int' },
          { label: 'Low stock', value: tracked.filter((d) => level(d) === 'low').length, type: 'int' },
          { label: 'Out of stock', value: tracked.filter((d) => level(d) === 'out').length, type: 'int' },
        ],
        note: tracked.length
          ? 'Only dishes with stock tracking turned on are listed.'
          : 'No dishes track stock yet. Turn on stock tracking for a dish in Menu to see it here.',
      }
    },
  },

  'price-list': {
    module: 'inventory',
    title: 'Menu price list',
    description: 'Every dish with selling price, cost, margin and tax rate.',
    filters: [F.category, F.search('Dish name')],
    async run(ctx) {
      const menu = await ctx.menu()
      const term = str(ctx.q.q).toLowerCase()
      const rows = menu.dishes
        .filter((d) => (!ctx.q.category || d.categoryId === ctx.q.category) && (!term || d.name.toLowerCase().includes(term)))
        .map((d) => ({
          item: d.name,
          category: menu.catById.get(d.categoryId)?.name || '—',
          type: d.isVeg ? 'Veg' : 'Non-veg',
          price: d.price,
          cost: d.costPrice,
          margin: d.costPrice != null ? d.price - d.costPrice : null,
          marginPct: d.costPrice != null && d.price ? pct(d.price - d.costPrice, d.price) : null,
          gst: d.gstRate ?? ctx.org.gstRate ?? 0,
          available: d.available ? 'Available' : 'Hidden',
        }))
      const costed = rows.filter((r) => r.cost != null)
      return {
        columns: [
          col('item', 'Item'),
          col('category', 'Category'),
          col('type', 'Type', 'badge'),
          col('price', 'Price', 'money'),
          col('cost', 'Cost', 'money'),
          col('margin', 'Margin', 'money'),
          col('marginPct', 'Margin %', 'percent'),
          col('gst', `${ctx.taxLabel} %`, 'percent'),
          col('available', 'On menu', 'badge'),
        ],
        rows,
        summary: [
          { label: 'Dishes', value: rows.length, type: 'int' },
          { label: 'Avg. margin', value: costed.length ? pct(sum(costed, (r) => r.margin), sum(costed, (r) => r.price)) : '—', type: costed.length ? 'percent' : 'text' },
        ],
        note: costed.length < rows.length ? `${rows.length - costed.length} dish(es) have no cost price, so their margin is blank.` : null,
      }
    },
  },

  // ── Payments & tax ──
  'payment-summary': {
    module: 'payments',
    title: 'Collections by payment mode',
    description: 'Money received through cash, UPI, card and online, by mode.',
    filters: [F.range, F.channel],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const within = { gte: range.gte, lt: range.lt }
      const f = orderFilters({ channel: ctx.q.channel })
      // Collections belong to the day the money came in, not the order day.
      const [paid, pending] = await Promise.all([
        prisma.order.findMany({
          where: { ...ctx.scope, ...f, paymentStatus: 'paid', OR: [{ paymentPaidAt: within }, { paymentPaidAt: null, createdAt: within }] },
        }),
        prisma.order.findMany({ where: { ...ctx.scope, ...f, paymentStatus: { not: 'paid' }, createdAt: within } }),
      ])
      const agg = new Map()
      for (const o of paid) {
        const k = methodLabel(o.paymentMethod)
        const r = agg.get(k) || { method: k, orders: 0, amount: 0 }
        r.orders += 1
        r.amount += paidAmount(o)
        agg.set(k, r)
      }
      const total = sum([...agg.values()], (r) => r.amount)
      const rows = [...agg.values()].sort((a, b) => b.amount - a.amount).map((r) => ({ ...r, share: pct(r.amount, total) }))
      return {
        period: range,
        columns: [col('method', 'Payment mode'), col('orders', 'Payments', 'int'), col('amount', 'Amount received', 'money'), col('share', 'Share', 'percent')],
        rows,
        totals: { orders: paid.length, amount: total, share: total ? 100 : 0 },
        summary: [
          { label: 'Received', value: total, type: 'money' },
          { label: 'Still unpaid', value: sum(pending, (o) => o.total), type: 'money' },
        ],
      }
    },
  },

  'gst-summary': {
    module: 'payments',
    title: 'Tax summary',
    description: 'Taxable value and tax collected by day or month, ready for filing.',
    filters: [F.range, F.groupBy],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const groupBy = ['day', 'week', 'month'].includes(ctx.q.groupBy) ? ctx.q.groupBy : 'day'
      const orders = served(await ordersInRange(ctx, range))
      const split = /gst/i.test(ctx.taxLabel)
      const buckets = new Map()
      for (const [id, label] of periodsBetween(range, groupBy)) buckets.set(id, { period: label, invoices: 0, taxable: 0, tax: 0 })
      for (const o of orders) {
        const b = buckets.get(periodOf(dayKey(o.createdAt, ctx.tz), groupBy).id)
        if (!b) continue
        b.invoices += 1
        b.taxable += o.subtotal
        b.tax += o.tax
      }
      const rows = [...buckets.values()].map((b) => ({
        ...b,
        ...(split ? { cgst: round2(b.tax / 2), sgst: round2(b.tax / 2) } : {}),
        value: b.taxable + b.tax,
      }))
      const taxable = sum(rows, (r) => r.taxable)
      const tax = sum(rows, (r) => r.tax)
      return {
        period: range,
        sortable: false,
        columns: [
          col('period', groupBy === 'day' ? 'Date' : groupBy === 'week' ? 'Week' : 'Month', groupBy === 'day' ? 'date' : 'text'),
          col('invoices', 'Bills', 'int'),
          col('taxable', 'Taxable value', 'money'),
          ...(split ? [col('cgst', 'CGST', 'money'), col('sgst', 'SGST', 'money')] : []),
          col('tax', `Total ${ctx.taxLabel}`, 'money'),
          col('value', 'Bill value', 'money'),
        ],
        rows,
        totals: {
          invoices: sum(rows, (r) => r.invoices),
          taxable,
          ...(split ? { cgst: round2(tax / 2), sgst: round2(tax / 2) } : {}),
          tax,
          value: taxable + tax,
        },
        summary: [
          ...(ctx.org.gstNumber ? [{ label: 'GSTIN', value: ctx.org.gstNumber, type: 'text' }] : []),
          { label: `${ctx.taxLabel} collected`, value: tax, type: 'money' },
        ],
        note: split
          ? 'Served orders only. CGST and SGST are each half of the tax charged (intra-state supply). Taxable value is before loyalty discounts, which are applied after tax.'
          : 'Served orders only. Taxable value is before loyalty discounts, which are applied after tax.',
      }
    },
  },

  discounts: {
    module: 'payments',
    title: 'Discounts & loyalty redemptions',
    description: 'Orders where a discount or loyalty points were applied.',
    filters: [F.range, F.channel],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const orders = await ordersInRange(ctx, range, { OR: [{ discount: { gt: 0 } }, { pointsRedeemed: { gt: 0 } }] })
      const names = await memberNames(ctx, orders.map((o) => o.loyaltyPhone).filter(Boolean))
      const rows = orders.map((o) => ({
        date: o.createdAt.toISOString(),
        order: orderNo(o),
        location: locationOf(o),
        ...(ctx.canSeeCustomers ? { customer: customerLabel(names, o.loyaltyPhone) } : {}),
        bill: o.subtotal + o.tax,
        points: o.pointsRedeemed,
        discount: o.discount,
        total: o.total,
      }))
      return {
        period: range,
        columns: [
          col('date', 'Date & time', 'datetime'),
          col('order', 'Order'),
          col('location', 'Table / room'),
          ...(ctx.canSeeCustomers ? [col('customer', 'Customer')] : []),
          col('bill', 'Bill before discount', 'money'),
          col('points', 'Points redeemed', 'int'),
          col('discount', 'Discount', 'money'),
          col('total', 'Final total', 'money'),
        ],
        rows,
        totals: { bill: sum(rows, (r) => r.bill), points: sum(rows, (r) => r.points), discount: sum(rows, (r) => r.discount), total: sum(rows, (r) => r.total) },
        summary: [{ label: 'Discount given', value: sum(rows, (r) => r.discount), type: 'money' }],
      }
    },
  },

  // ── Profit ──
  pnl: {
    module: 'profit',
    title: 'Profit & loss statement',
    description: 'Sales, cost of food, expenses by head and net profit for the period.',
    filters: [F.range],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const [orders, menu, expenses] = await Promise.all([
        ordersInRange(ctx, range),
        ctx.menu(),
        prisma.expense.findMany({ where: { ...ctx.scope, date: { gte: range.gte, lt: range.lt } } }),
      ])
      const done = served(orders)
      const gross = sum(done, (o) => o.subtotal)
      const discount = sum(done, (o) => o.discount)
      const net = gross - discount
      let cogs = 0
      let costedValue = 0
      for (const o of done)
        for (const it of o.items) {
          const c = it.costPrice ?? menu.dishById.get(it.dishId)?.costPrice
          if (c != null) {
            cogs += c * it.qty
            costedValue += it.qty * it.price
          }
        }
      const grossProfit = net - cogs
      const heads = new Map()
      for (const e of expenses) heads.set(e.category || 'Other', (heads.get(e.category || 'Other') || 0) + e.amount)
      const expTotal = sum(expenses, (e) => e.amount)
      const netProfit = grossProfit - expTotal
      const line = (particulars, amount, kind) => ({ particulars, amount, share: net ? pct(amount, net) : null, ...(kind ? { _kind: kind } : {}) })
      const rows = [
        { particulars: 'Income', _kind: 'heading' },
        line('Gross food sales', gross),
        line('Less: discounts', -discount),
        line('Net sales', net, 'subtotal'),
        line('Less: cost of food sold', -cogs),
        line('Gross profit', grossProfit, 'subtotal'),
        { particulars: 'Expenses', _kind: 'heading' },
        ...[...heads.entries()].sort((a, b) => b[1] - a[1]).map(([h, amt]) => line(h, -amt)),
        ...(heads.size ? [] : [{ particulars: 'No expenses recorded', _kind: 'memo' }]),
        line('Total expenses', -expTotal, 'subtotal'),
        line(netProfit >= 0 ? 'Net profit' : 'Net loss', netProfit, 'total'),
        { particulars: 'Not part of profit', _kind: 'heading' },
        { particulars: `${ctx.taxLabel} collected (payable to government)`, amount: sum(done, (o) => o.tax), _kind: 'memo' },
        { particulars: 'Tips collected', amount: sum(done, (o) => o.tip), _kind: 'memo' },
      ]
      const coverage = pct(costedValue, gross)
      return {
        period: range,
        sortable: false,
        columns: [col('particulars', 'Particulars'), col('amount', 'Amount', 'money'), col('share', '% of net sales', 'percent')],
        rows,
        summary: [
          { label: 'Net sales', value: net, type: 'money' },
          { label: netProfit >= 0 ? 'Net profit' : 'Net loss', value: netProfit, type: 'money' },
          { label: 'Net margin', value: pct(netProfit, net), type: 'percent' },
        ],
        note:
          gross && coverage < 100
            ? `Cost of food covers ${coverage}% of sales. Dishes without a cost price are counted at zero cost, so profit is overstated until every dish has one.`
            : 'Served orders only. Cost of food uses each item\'s cost price at the time it was ordered.',
      }
    },
  },

  'item-profit': {
    module: 'profit',
    title: 'Item-wise profit',
    description: 'Sales, food cost and profit margin for every dish sold.',
    filters: [F.range, F.category],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const [orders, menu] = await Promise.all([ordersInRange(ctx, range), ctx.menu()])
      const agg = new Map()
      for (const o of served(orders))
        for (const it of o.items) {
          const dish = menu.dishById.get(it.dishId)
          if (ctx.q.category && dish?.categoryId !== ctx.q.category) continue
          const k = it.dishId || it.name
          const r = agg.get(k) || { item: dish?.name || it.name, category: menu.catById.get(dish?.categoryId)?.name || '—', qty: 0, sales: 0, cost: 0, costed: true }
          r.qty += it.qty
          r.sales += it.qty * it.price
          const c = it.costPrice ?? dish?.costPrice
          if (c == null) r.costed = false
          else r.cost += c * it.qty
          agg.set(k, r)
        }
      const rows = [...agg.values()]
        .map((r) =>
          r.costed
            ? { item: r.item, category: r.category, qty: r.qty, sales: r.sales, cost: r.cost, profit: r.sales - r.cost, margin: pct(r.sales - r.cost, r.sales) }
            : { item: r.item, category: r.category, qty: r.qty, sales: r.sales, cost: null, profit: null, margin: null },
        )
        .sort((a, b) => (b.profit ?? -Infinity) - (a.profit ?? -Infinity))
      const costed = rows.filter((r) => r.profit != null)
      const cs = sum(costed, (r) => r.sales)
      const cp = sum(costed, (r) => r.profit)
      return {
        period: range,
        columns: [
          col('item', 'Item'),
          col('category', 'Category'),
          col('qty', 'Qty sold', 'int'),
          col('sales', 'Sales', 'money'),
          col('cost', 'Food cost', 'money'),
          col('profit', 'Profit', 'money'),
          col('margin', 'Margin', 'percent'),
        ],
        rows,
        totals: { qty: sum(rows, (r) => r.qty), sales: sum(rows, (r) => r.sales), cost: sum(costed, (r) => r.cost), profit: cp, margin: pct(cp, cs) },
        summary: costed[0] ? [{ label: 'Most profitable', value: costed[0].item, type: 'text' }, { label: 'Avg. margin', value: pct(cp, cs), type: 'percent' }] : [],
        note: costed.length < rows.length ? 'Dishes without a cost price show a blank cost and profit. Set it in Menu to include them.' : null,
      }
    },
  },

  'expense-register': {
    module: 'profit',
    title: 'Expense register',
    description: 'Every expense entry with head, note and who recorded it.',
    perm: 'expenses.view',
    filters: [F.range, F.expenseCategory, F.search('Note')],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const where = { ...ctx.scope, date: { gte: range.gte, lt: range.lt } }
      if (str(ctx.q.expenseCategory)) where.category = str(ctx.q.expenseCategory)
      let list = await prisma.expense.findMany({ where, orderBy: { date: 'asc' }, take: MAX_ROWS + 1 })
      const term = str(ctx.q.q).toLowerCase()
      if (term) list = list.filter((e) => `${e.note} ${e.category}`.toLowerCase().includes(term))
      const truncated = list.length > MAX_ROWS
      list = list.slice(0, MAX_ROWS)
      const rows = list.map((e) => ({ date: dayKey(e.date, ctx.tz), category: e.category, note: e.note, by: e.createdBy, amount: e.amount }))
      const heads = new Map()
      for (const r of rows) heads.set(r.category, (heads.get(r.category) || 0) + r.amount)
      const top = [...heads.entries()].sort((a, b) => b[1] - a[1])[0]
      return {
        period: range,
        truncated,
        columns: [col('date', 'Date', 'date'), col('category', 'Expense head'), col('note', 'Note'), col('by', 'Added by'), col('amount', 'Amount', 'money')],
        rows,
        totals: { amount: sum(rows, (r) => r.amount) },
        summary: [
          { label: 'Total spent', value: sum(rows, (r) => r.amount), type: 'money' },
          ...(top ? [{ label: 'Biggest head', value: top[0], type: 'text' }] : []),
        ],
      }
    },
  },

  // ── Outstanding ──
  'unpaid-orders': {
    module: 'outstanding',
    title: 'Unpaid orders',
    description: 'Every order still waiting for payment, oldest first. Not limited by date.',
    filters: [F.channel],
    async run(ctx) {
      const orders = await prisma.order.findMany({
        where: { ...ctx.scope, ...orderFilters({ channel: ctx.q.channel }), paymentStatus: { not: 'paid' } },
        include: { items: true },
        orderBy: { createdAt: 'asc' },
        take: MAX_ROWS + 1,
      })
      const truncated = orders.length > MAX_ROWS
      const list = orders.slice(0, MAX_ROWS)
      const names = await memberNames(ctx, list.map((o) => o.loyaltyPhone).filter(Boolean))
      const now = Date.now()
      const rows = list.map((o) => ({
        date: o.createdAt.toISOString(),
        order: orderNo(o),
        location: locationOf(o),
        ...(ctx.canSeeCustomers ? { customer: customerLabel(names, o.loyaltyPhone) } : {}),
        method: methodLabel(o.paymentMethod),
        flag: o.paymentClaimedAt ? 'QR paid – verify' : o.payLater ? 'Pay later' : 'Unpaid',
        status: STATUS_LABEL[o.status] || o.status,
        age: Math.floor((now - o.createdAt.getTime()) / 86400000),
        amount: o.total,
      }))
      return {
        truncated,
        columns: [
          col('date', 'Ordered at', 'datetime'),
          col('order', 'Order'),
          col('location', 'Table / room'),
          ...(ctx.canSeeCustomers ? [col('customer', 'Customer')] : []),
          col('method', 'Chosen mode'),
          col('flag', 'Payment', 'badge'),
          col('status', 'Kitchen status', 'badge'),
          col('age', 'Age (days)', 'int'),
          col('amount', 'Amount due', 'money'),
        ],
        rows,
        totals: { amount: sum(rows, (r) => r.amount) },
        summary: [
          { label: 'Amount due', value: sum(rows, (r) => r.amount), type: 'money' },
          { label: 'Orders', value: rows.length, type: 'int' },
          { label: 'QR claims to verify', value: rows.filter((r) => r.flag === 'QR paid – verify').length, type: 'int' },
        ],
      }
    },
  },

  ageing: {
    module: 'outstanding',
    title: 'Outstanding ageing',
    description: 'Unpaid amounts grouped by how long they have been pending.',
    filters: [F.channel],
    async run(ctx) {
      const orders = await prisma.order.findMany({
        where: { ...ctx.scope, ...orderFilters({ channel: ctx.q.channel }), paymentStatus: { not: 'paid' } },
        select: { createdAt: true, total: true },
      })
      const BUCKETS = [
        { bucket: 'Under 1 day', max: 1 },
        { bucket: '1 – 7 days', max: 8 },
        { bucket: '8 – 30 days', max: 31 },
        { bucket: '31 – 90 days', max: 91 },
        { bucket: 'Over 90 days', max: Infinity },
      ]
      const now = Date.now()
      const rows = BUCKETS.map((b) => ({ bucket: b.bucket, orders: 0, amount: 0 }))
      for (const o of orders) {
        const age = (now - o.createdAt.getTime()) / 86400000
        const i = BUCKETS.findIndex((b) => age < b.max)
        rows[i].orders += 1
        rows[i].amount += o.total
      }
      const total = sum(rows, (r) => r.amount)
      rows.forEach((r) => (r.share = pct(r.amount, total)))
      return {
        sortable: false,
        columns: [col('bucket', 'Pending for'), col('orders', 'Orders', 'int'), col('amount', 'Amount due', 'money'), col('share', 'Share', 'percent')],
        rows,
        totals: { orders: orders.length, amount: total, share: total ? 100 : 0 },
        summary: [{ label: 'Total due', value: total, type: 'money' }],
      }
    },
  },

  'pay-later': {
    module: 'outstanding',
    title: 'Pay-later register',
    description: 'Orders where the guest chose to pay after the meal, and when they settled.',
    filters: [F.range, F.channel, F.paymentStatus],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const orders = await ordersInRange(ctx, range, { payLater: true })
      const names = await memberNames(ctx, orders.map((o) => o.loyaltyPhone).filter(Boolean))
      const rows = orders.map((o) => ({
        date: o.createdAt.toISOString(),
        order: orderNo(o),
        location: locationOf(o),
        ...(ctx.canSeeCustomers ? { customer: customerLabel(names, o.loyaltyPhone) } : {}),
        amount: o.total,
        payment: o.paymentStatus === 'paid' ? 'Paid' : 'Unpaid',
        paidAt: o.paymentPaidAt ? o.paymentPaidAt.toISOString() : null,
        method: o.paymentStatus === 'paid' ? methodLabel(o.paymentMethod) : '',
      }))
      return {
        period: range,
        columns: [
          col('date', 'Ordered at', 'datetime'),
          col('order', 'Order'),
          col('location', 'Table / room'),
          ...(ctx.canSeeCustomers ? [col('customer', 'Customer')] : []),
          col('amount', 'Amount', 'money'),
          col('payment', 'Payment', 'badge'),
          col('paidAt', 'Settled at', 'datetime'),
          col('method', 'Paid by'),
        ],
        rows,
        totals: { amount: sum(rows, (r) => r.amount) },
        summary: [
          { label: 'Settled', value: sum(rows.filter((r) => r.payment === 'Paid'), (r) => r.amount), type: 'money' },
          { label: 'Still due', value: sum(rows.filter((r) => r.payment !== 'Paid'), (r) => r.amount), type: 'money' },
        ],
      }
    },
  },

  // ── Customers ──
  'customer-list': {
    module: 'customers',
    title: 'Customer list',
    description: 'Loyalty members with visits, total spend and points balance.',
    perm: 'loyalty.view',
    filters: [F.search('Name or phone')],
    async run(ctx) {
      const term = str(ctx.q.q)
      const where = { ...ctx.scope }
      if (term) where.OR = [{ phone: { contains: term } }, { name: { contains: term, mode: 'insensitive' } }]
      const list = await prisma.loyaltyMember.findMany({ where, orderBy: { totalSpent: 'desc' }, take: MAX_ROWS + 1 })
      const rows = list.slice(0, MAX_ROWS).map((m) => ({
        name: m.name || '—',
        phone: m.phone,
        visits: m.visits,
        spent: m.totalSpent,
        avg: m.visits ? Math.round(m.totalSpent / m.visits) : 0,
        points: m.points,
        joined: dayKey(m.joinedAt, ctx.tz),
        lastVisit: dayKey(m.lastVisitAt, ctx.tz),
      }))
      return {
        truncated: list.length > MAX_ROWS,
        columns: [
          col('name', 'Name'),
          col('phone', 'Phone'),
          col('visits', 'Visits', 'int'),
          col('spent', 'Total spent', 'money'),
          col('avg', 'Avg. bill', 'money'),
          col('points', 'Points', 'int'),
          col('joined', 'Joined', 'date'),
          col('lastVisit', 'Last visit', 'date'),
        ],
        rows,
        totals: { visits: sum(rows, (r) => r.visits), spent: sum(rows, (r) => r.spent), points: sum(rows, (r) => r.points) },
        summary: [{ label: 'Members', value: rows.length, type: 'int' }],
      }
    },
  },

  'customer-statement': {
    module: 'customers',
    title: 'Customer statement',
    description: 'Running ledger for one customer with opening and closing balance due.',
    perm: 'loyalty.view',
    filters: [F.customer, F.range],
    async run(ctx) {
      const phone = str(ctx.q.customer)
      if (!phone) return { needs: 'customer', columns: [], rows: [] }
      const range = parseRange(ctx.q, ctx.tz)
      const member = await prisma.loyaltyMember.findFirst({ where: { ...ctx.scope, phone } })
      if (!member) throw httpError(404, 'Customer not found')
      const base = { ...ctx.scope, loyaltyPhone: phone }
      const [before, orders] = await Promise.all([
        prisma.order.findMany({ where: { ...base, createdAt: { lt: range.gte } }, select: { total: true, paymentStatus: true, paymentAmountPaid: true } }),
        prisma.order.findMany({ where: { ...base, createdAt: { gte: range.gte, lt: range.lt } }, include: { items: true }, orderBy: { createdAt: 'asc' } }),
      ])
      const opening = sum(before, (o) => o.total - paidAmount(o))
      let balance = opening
      const rows = [{ date: null, particulars: 'Opening balance', balance: opening, _kind: 'subtotal' }]
      for (const o of orders) {
        const paid = paidAmount(o)
        balance += o.total - paid
        rows.push({
          date: o.createdAt.toISOString(),
          particulars: `${orderNo(o)} · ${locationOf(o)} · ${o.items.map((i) => `${i.qty}× ${i.name}`).join(', ')}`,
          bill: o.total,
          paid,
          earned: o.pointsEarned,
          redeemed: o.pointsRedeemed,
          balance,
        })
      }
      rows.push({ date: null, particulars: 'Closing balance', balance, _kind: 'total' })
      const bills = sum(orders, (o) => o.total)
      return {
        period: range,
        sortable: false,
        title: `Customer statement — ${member.name || member.phone}`,
        columns: [
          col('date', 'Date & time', 'datetime'),
          col('particulars', 'Particulars'),
          col('bill', 'Bill', 'money'),
          col('paid', 'Paid', 'money'),
          col('earned', 'Points +', 'int'),
          col('redeemed', 'Points −', 'int'),
          col('balance', 'Balance due', 'money'),
        ],
        rows,
        totals: { bill: bills, paid: sum(orders, paidAmount), earned: sum(orders, (o) => o.pointsEarned), redeemed: sum(orders, (o) => o.pointsRedeemed) },
        summary: [
          { label: 'Customer', value: [member.name, member.phone].filter(Boolean).join(' · '), type: 'text' },
          { label: 'Visits in period', value: orders.length, type: 'int' },
          { label: 'Spent in period', value: bills, type: 'money' },
          { label: 'Points balance', value: member.points, type: 'int' },
        ],
      }
    },
  },

  'top-customers': {
    module: 'customers',
    title: 'Top customers',
    description: 'Who spent the most in the period, with visits and average bill.',
    perm: 'loyalty.view',
    filters: [F.range, F.channel],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const orders = served(await ordersInRange(ctx, range, { loyaltyPhone: { not: null } }))
      const agg = new Map()
      for (const o of orders) {
        const r = agg.get(o.loyaltyPhone) || { phone: o.loyaltyPhone, orders: 0, spent: 0, last: o.createdAt }
        r.orders += 1
        r.spent += o.total
        if (o.createdAt > r.last) r.last = o.createdAt
        agg.set(o.loyaltyPhone, r)
      }
      const names = await memberNames(ctx, [...agg.keys()])
      const rows = [...agg.values()]
        .sort((a, b) => b.spent - a.spent)
        .map((r, i) => ({ rank: i + 1, name: names.get(r.phone) || '—', phone: r.phone, orders: r.orders, spent: r.spent, avg: Math.round(r.spent / r.orders), last: dayKey(r.last, ctx.tz) }))
      const total = sum(orders, (o) => o.total)
      return {
        period: range,
        columns: [col('rank', '#', 'int'), col('name', 'Name'), col('phone', 'Phone'), col('orders', 'Orders', 'int'), col('spent', 'Spent', 'money'), col('avg', 'Avg. bill', 'money'), col('last', 'Last order', 'date')],
        rows,
        totals: { orders: orders.length, spent: total },
        summary: [{ label: 'Repeat customers', value: rows.filter((r) => r.orders > 1).length, type: 'int' }],
        note: 'Only orders where the guest entered a loyalty phone number can be linked to a customer.',
      }
    },
  },

  // ── Feedback ──
  ratings: {
    module: 'feedback',
    title: 'Ratings & reviews',
    description: 'Guest ratings for food, service and overall, with comments.',
    filters: [F.range, F.rating, F.search('Comment')],
    async run(ctx) {
      const range = parseRange(ctx.q, ctx.tz)
      const where = { createdAt: { gte: range.gte, lt: range.lt }, order: ctx.scope }
      if (ctx.q.rating === 'low') where.overall = { gte: 1, lte: 2 }
      if (ctx.q.rating === 'mid') where.overall = 3
      if (ctx.q.rating === 'high') where.overall = { gte: 4 }
      let list = await prisma.rating.findMany({ where, include: { order: true }, orderBy: { createdAt: 'desc' }, take: MAX_ROWS })
      const term = str(ctx.q.q).toLowerCase()
      if (term) list = list.filter((r) => (r.comments || '').toLowerCase().includes(term))
      const rows = list.map((r) => ({
        date: r.createdAt.toISOString(),
        order: orderNo(r.order),
        location: locationOf(r.order),
        food: r.food || null,
        service: r.service || null,
        overall: r.overall || null,
        comments: r.comments || '',
      }))
      const avg = (k) => {
        const v = rows.filter((r) => r[k])
        return v.length ? Math.round((sum(v, (r) => r[k]) / v.length) * 10) / 10 : null
      }
      const rated = rows.filter((r) => r.overall)
      return {
        period: range,
        columns: [
          col('date', 'Date & time', 'datetime'),
          col('order', 'Order'),
          col('location', 'Table / room'),
          col('food', 'Food', 'rating'),
          col('service', 'Service', 'rating'),
          col('overall', 'Overall', 'rating'),
          col('comments', 'Comments'),
        ],
        rows,
        totals: { food: avg('food'), service: avg('service'), overall: avg('overall') },
        totalsLabel: 'Average',
        summary: [
          { label: 'Reviews', value: rows.length, type: 'int' },
          { label: 'Avg. overall', value: avg('overall') ?? '—', type: avg('overall') != null ? 'rating' : 'text' },
          { label: 'Happy guests (4–5★)', value: rated.length ? pct(rated.filter((r) => r.overall >= 4).length, rated.length) : '—', type: rated.length ? 'percent' : 'text' },
        ],
      }
    },
  },
}

const MODULES = [
  { key: 'sales', label: 'Sales', icon: 'receipt' },
  { key: 'menu', label: 'Menu & items', icon: 'chef' },
  { key: 'inventory', label: 'Inventory', icon: 'package' },
  { key: 'payments', label: 'Payments & tax', icon: 'wallet' },
  { key: 'profit', label: 'Profit', icon: 'trending' },
  { key: 'outstanding', label: 'Outstanding', icon: 'clock' },
  { key: 'customers', label: 'Customers', icon: 'users' },
  { key: 'feedback', label: 'Feedback', icon: 'star' },
]

// ── Context + option lists ────────────────────────────────────────────
async function buildContext(req) {
  if (!req.user?.orgId) throw httpError(400, 'Open a restaurant to see its reports')
  const org = await prisma.organization.findUnique({ where: { id: req.user.orgId } })
  if (!org) throw httpError(404, 'Restaurant not found')
  const scope = { organizationId: org.id }
  const perms = req.user.permissions || []
  let menuPromise
  const channels = [
    ...(org.tableOrderingEnabled ? ['table'] : []),
    ...(org.roomOrderingEnabled ? ['room'] : []),
    ...(org.takeawayOrderingEnabled ? ['takeaway'] : []),
  ]
  return {
    org,
    tz: org.timezone || 'Asia/Kolkata',
    taxLabel: org.taxLabel || 'GST',
    scope,
    channels,
    perms,
    // Phone numbers are customer data: only shown to staff who can open Loyalty.
    canSeeCustomers: perms.includes('loyalty.view'),
    q: req.query || {},
    // Menu is needed by several reports; load it once per request, lazily.
    menu() {
      if (!menuPromise) {
        menuPromise = Promise.all([
          prisma.dish.findMany({ where: scope, orderBy: { name: 'asc' } }),
          prisma.category.findMany({ where: scope, orderBy: { order: 'asc' } }),
        ]).then(([dishes, categories]) => ({
          dishes,
          categories,
          dishById: new Map(dishes.map((d) => [d.id, d])),
          catById: new Map(categories.map((c) => [c.id, c])),
        }))
      }
      return menuPromise
    },
  }
}

async function optionLists(ctx, needed) {
  const out = {}
  if (needed.has('channels')) {
    const used = await prisma.order.groupBy({ by: ['serviceType'], where: ctx.scope })
    const keys = new Set([...ctx.channels, ...used.map((u) => u.serviceType)])
    out.channels = Object.keys(CHANNEL_LABEL).filter((k) => keys.has(k)).map((k) => ({ value: k, label: CHANNEL_LABEL[k] }))
  }
  if (needed.has('paymentMethods')) {
    const used = await prisma.order.groupBy({ by: ['paymentMethod'], where: ctx.scope })
    const seen = new Map()
    for (const u of used) {
      const value = u.paymentMethod === 'cash' ? 'counter' : u.paymentMethod
      if (!seen.has(value)) seen.set(value, { value, label: methodLabel(value) })
    }
    out.paymentMethods = [...seen.values()]
  }
  if (needed.has('categories')) {
    const { categories } = await ctx.menu()
    out.categories = categories.map((c) => ({ value: c.id, label: `${c.emoji || ''} ${c.name}`.trim() }))
  }
  if (needed.has('expenseCategories')) {
    const used = await prisma.expense.groupBy({ by: ['category'], where: ctx.scope })
    out.expenseCategories = used.map((u) => u.category).filter(Boolean).sort().map((c) => ({ value: c, label: c }))
  }
  if (needed.has('customers')) {
    const list = await prisma.loyaltyMember.findMany({ where: ctx.scope, orderBy: { lastVisitAt: 'desc' }, take: 2000, select: { phone: true, name: true } })
    out.customers = list.map((m) => ({ value: m.phone, label: m.name ? `${m.name} · ${m.phone}` : m.phone }))
  }
  return out
}

function register(api, { requirePerm, asyncRoute }) {
  // Modules + the reports this user may open + option lists for filters.
  api.get(
    '/admin/reports/catalog',
    requirePerm('reports.view'),
    asyncRoute(async (req, res) => {
      const ctx = await buildContext(req)
      const visible = Object.entries(REPORTS).filter(([, r]) => !r.perm || ctx.perms.includes(r.perm))
      const needed = new Set(visible.flatMap(([, r]) => r.filters.map((f) => f.optionsFrom).filter(Boolean)))
      const options = await optionLists(ctx, needed)
      const modules = MODULES.map((m) => ({
        ...m,
        reports: visible
          .filter(([, r]) => r.module === m.key)
          .map(([key, r]) => ({
            key,
            title: r.title,
            description: r.description,
            filters: r.filters.map(({ optionsFrom, ...f }) => (optionsFrom ? { ...f, options: options[optionsFrom] || [] } : f)),
          })),
      })).filter((m) => m.reports.length)
      res.json({
        modules,
        org: {
          name: ctx.org.name,
          address: [ctx.org.address, [ctx.org.city, ctx.org.state, ctx.org.pincode].filter(Boolean).join(', ')].filter(Boolean).join(', '),
          gstNumber: ctx.org.gstNumber || '',
          currency: ctx.org.currency || 'INR',
          currencySymbol: ctx.org.currencySymbol || '₹',
          taxLabel: ctx.taxLabel,
          timezone: ctx.tz,
          today: dayKey(new Date(), ctx.tz),
        },
      })
    }),
  )

  api.get(
    '/admin/reports/run/:key',
    requirePerm('reports.view'),
    asyncRoute(async (req, res) => {
      const report = Object.prototype.hasOwnProperty.call(REPORTS, req.params.key) ? REPORTS[req.params.key] : null
      if (!report) throw httpError(404, 'Unknown report')
      const ctx = await buildContext(req)
      if (report.perm && !ctx.perms.includes(report.perm)) throw httpError(403, 'You do not have access to this report')
      const body = await report.run(ctx)
      res.set('Cache-Control', 'no-store')
      res.json({
        key: req.params.key,
        module: report.module,
        title: report.title,
        sortable: true,
        truncated: false,
        summary: [],
        totals: null,
        note: null,
        ...body,
        period: body.period ? { from: body.period.from, to: body.period.to } : null,
        generatedAt: new Date().toISOString(),
      })
    }),
  )
}

module.exports = { register, REPORTS, MODULES, _test: { dayStartUtc, parseRange, periodOf, addDays } }
