import { pendingCustomerFixture } from './test-migration-fixture.mjs'
/* 订单管理「今天」界面重做(2026-08-30,小程序今日台面屏=合同)。

   判据(处方与开单件同):①骨同源:网页调**同一条** /admin/schedule-day(不许另起数据口)
   ②几何口径同参(空档≥30 分 / 网格=营业∪预约 / 营业外淡色)③零下拉 ④徽标与状态字形同句
   ⑤「去结算」原位不动(全部预约卡上按钮仍由后端 settleAction 出)⑥运行时取证实发资源。

   ⚠️ standalone:CI_SUITES="today-board" bash apps/api/run-all-tests.sh */
import { assertTestTarget } from './test-guard.mjs'
import { readFileSync } from 'node:fs'
import { availability } from './schedule-availability.mjs'
import { DUTY_NOTE } from './schedule-board.mjs'
/* 07f §五 批量切:token 改成问 helper 要(试点形状,见 owner-token.mjs) */
const { requireOwnerToken } = await import('./owner-token.mjs')

/* D132 口径④(店主 04d §一):顾客侧公开路由**必须带门店标识**,不再回落旗舰店。
   夹具同批补头 —— 补的是「请求带不带 x-tenant-id」,判据一个字没放宽。
   per-call 的 headers 仍然后到先得(跨租户用例照旧覆盖它)。 */
const TENANT_HEADER = process.env.TEST_TENANT_ID || 'lucky-luxe'
const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:4128'
await assertTestTarget(BASE_URL)
const PLATFORM = process.env.TEST_ADMIN_TOKEN || requireOwnerToken()
const RUN = Date.now().toString(36)

let checks = 0
function check(name, cond, detail = '') {
  checks += 1
  if (!cond) throw new Error(`${name}${detail ? `: ${detail}` : ''}`)
  console.log(`ok ${checks} - ${name}`)
}
async function request(path, options = {}, token = PLATFORM, extra = {}) {
  const r = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: { 'x-tenant-id': TENANT_HEADER, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra, ...(options.headers || {}) }
  })
  const text = await r.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = { raw: text } }
  return { status: r.status, data }
}
const stripJs = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')

/* ===== ① 骨同源:实发资源里网页台面调的就是 /admin/schedule-day ===== */
const servedTb = await fetch(`${BASE_URL}/web/today-board.js`).then((r) => r.text())
const tbCode = stripJs(servedTb)
check('🔴 ① 骨同源:网页台面调同一条 /admin/schedule-day(与小程序 loadDayView 同口)',
  tbCode.includes('/admin/schedule-day?date='))
/* 08-30 死口清剿·三接回后,台面多了「空档直排面板」——白名单式升级(判据三律·三):
   每条 /admin 调用必须落进白名单并写明理由,新冒出来的自动红;条数上下都钉死。 */
{
  const TB_API_ALLOW = {
    '/admin/schedule-day?date=': '骨同源:台面唯一数据口(与小程序 loadDayView 同条)',
    '/admin/customers?q=': '直排面板顾客搜索(复用客户档案同一读口,不另造)',
    '/admin/bookings': '点开台面预约前读取最新的订单状态和允许动作',
    '/admin/bookings/direct': '直排面板落单(与老板代排同一写口,不另造)',
    '/admin/pricing/items': '直排面板服务 chips(与开单页同一价目读口,不另造)',
    '/admin/duty/mark': '值日勾选写口(31l 小合同三;读=schedule-day 响应随行,零新读口)',
    '/admin/service-notes/pending?date=': 'D97(01t):待写小记 pill 与面板(复用既有待写读口,不另造)',
    '/admin/pricing/categories': 'D95(01t):直排两级选择器大类(与开单页同一读口,D24 同源粒度)'
  }
  const calls = tbCode.match(/\/admin\/[A-Za-z0-9/?=&_-]*/g) || []
  const outside = calls.filter((c) => !Object.keys(TB_API_ALLOW).some((k) => c.split('?')[0] === k.split('?')[0]))
  check('① 数据口白名单:台面模块每条 /admin 调用都在白名单里(超出即红)', outside.length === 0, outside.join(' | '))
  for (const k of Object.keys(TB_API_ALLOW)) {
    check(`① 白名单条目仍在用:${k}(${TB_API_ALLOW[k].slice(0, 18)}…)`, calls.some((c) => c.split('?')[0] === k.split('?')[0]), k)
  }
  check('① 条数钉死:/admin 调用恰 8 条(含打开预约前的刷新;缩水或新增都要来对表)', calls.length === 8, String(calls.length))
}

/* ===== ② 几何口径同参(与小程序 loadDayView 逐条对) ===== */
const miniOrders = stripJs(readFileSync(new URL('../../miniprogram/pages/merchant/orders/index.js', import.meta.url), 'utf8'))
// Thresholds now live in the backend once; both clients consume exactly those intervals.
const windowOf=(bookings,now='08:00')=>availability({active:true,schedule:null,openTime:'08:00',closeTime:'10:00',isClosed:false,date:'2030-10-08',today:'2030-10-08',now,bookings})
check('② 两端只消费服务端空档',tbCode.includes('t.freeSlots')&&miniOrders.includes('t.freeSlots')&&!tbCode.includes('const frees = [];')&&!miniOrders.includes('const frees = [];'))
check('② 块间和收尾均排除29分钟、保留30分钟',
  JSON.stringify(windowOf([{startTime:'08:29',endTime:'09:31'}]).freeSlots)==='[]'&&
  JSON.stringify(windowOf([{startTime:'08:30',endTime:'09:30'}]).freeSlots)===JSON.stringify([{startTime:'08:00',endTime:'08:30'},{startTime:'09:30',endTime:'10:00'}]))
check('② 网格范围 = 营业时段 ∪ 当天全部预约(店主 08-09 口径,两端同式)',
  ['Math.min(openMin', 'Math.max(closeMin'].every((k) => tbCode.includes(k) && miniOrders.includes(k)))
check('② 营业时段外整点行淡色(off 标记同式)',
  tbCode.includes('off: m < bizOpen || m >= bizClose') && miniOrders.includes('off: m < bizOpen || m >= bizClose'))
check('② 状态字形同句(●进行中 / ✓完成)',
  tbCode.includes("state === 'active' ? '●' : (state === 'done' ? '✓'") && miniOrders.includes("state === 'active' ? '●' : (state === 'done' ? '✓'"))

/* ===== ③ 零下拉 + 小程序同形件在场 ===== */
check('🔴 ③ 零下拉:今天台面模块渲染输出零 <select>', !servedTb.includes('<select'))
check('③ 小程序同形件在场:日期条/今天返回今天/汇总 pills/技师表头忙空/空档点排/图例',
  ['tb-datebar', '返回今天', 'tb-pill', 'tb-st', '+ 直接排单', '图例 · 平时不用看'].every((k) => servedTb.includes(k)))
check('③ 徽标族保留售后/老板排/指定/新客；两端定金状态取后端共同出口',
  ['afterSalesTag', '老板排', '指定', '新客'].every((k) => servedTb.includes(k)) &&
  servedTb.includes('b.depositWorkflow?.display?.status') &&
  readFileSync(new URL('../../miniprogram/pages/merchant/orders/index.wxml', import.meta.url), 'utf8').includes('{{b.depositWorkflow.display.status}}'))

/* ===== ④ 「去结算」原位不动 ===== */
const servedAdmin = await fetch(`${BASE_URL}/web/admin.js`).then((r) => r.text())
check('后台首页和订单台面全店开启周历，展开单保留后端动作',
  (servedAdmin.match(/weeklyNavigation: true/g) || []).length === 2 &&
  servedAdmin.includes('bookingActionButtons(booking, isOpen)') &&
  ['data-tb-prev','data-tb-next','data-tb-day','data-tb-pick','data-tb-today','data-tb-retry'].every(k=>servedTb.includes(k)))
check('🔴 ④ 全部预约卡上的去结算按钮原样在(booking.settleAction 后端出,一个字没动)',
  servedAdmin.includes('booking.settleAction ?') && servedAdmin.includes('data-settle-booking'))
check('④ 今天网格点块=1 下打开该单(与小程序 tapBlock 动作数同);块上不塞第二颗去结算(不与卡上那颗分叉)',
  servedTb.includes('openBooking(el.dataset.tbBlock)') && !servedTb.includes('data-settle-booking'))

/* ===== ⑤ 行为面:schedule-day 的响应形状(两端吃的同一份) ===== */
const tid = `tb-${RUN}`
if ((await request('/platform/tenants', { method: 'POST', body: JSON.stringify({ id: tid, name: `台面店${RUN}`, plan: 'chain' }) })).status !== 201) throw new Error('建店失败')
const H = { 'x-admin-tenant-id': tid, 'x-tenant-id': tid }
const t1 = (await request('/admin/technicians', { method: 'POST', body: JSON.stringify({ name: `台面技师${RUN}`, isActive: true }) }, PLATFORM, H)).data.technician
const catId = ((await request('/admin/pricing/categories', {}, PLATFORM, H)).data.categories || [])[0].id
const svc = (await request('/admin/services', { method: 'POST', body: JSON.stringify({ type: 'NAIL', nameZh: `台面项目${RUN}`, nameEn: 'x', priceCents: 10000, baseDurationMin: 60, categoryId: catId }) }, PLATFORM, H)).data.service
const today = (await request('/admin/store-clock', {}, PLATFORM, H)).data.today
await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ newCustomerName: `台面客${RUN}`, serviceId: svc.id, technicianId: t1.id, date: today, time: '11:00' }) }, PLATFORM, H)
const day = (await request(`/admin/schedule-day?date=${today}`, {}, PLATFORM, H)).data
check('⑤ schedule-day 下发两端共用的口径字段(bookings 带 group/arrivalState/时间;technicians 带 bookingCount)',
  Array.isArray(day.bookings) && day.bookings.length === 1
  && ['startTime', 'endTime', 'customerName', 'serviceName'].every((k) => k in day.bookings[0])
  && Array.isArray(day.technicians) && 'bookingCount' in day.technicians[0],
  JSON.stringify(day.bookings?.[0] || {}).slice(0, 160))
check('⑤ 营业时段字段在(网格范围口径的输入)', 'openTime' in day && 'closeTime' in day && 'isClosed' in day)

/* ===== D88(店主 08-30c 并批):过去空档不出排单口 + 409 说人话 + 双击双发拦 ===== */
{
  const today = (await request('/admin/store-clock', {}, PLATFORM, H)).data.today
  const day = await request(`/admin/schedule-day?date=${today}`, {}, PLATFORM, H)
  check('🔴 D88 后端:schedule-day 下发 storeNow/storeToday(台面裁过去空档的唯一时刻源)',
    /^\d{2}:\d{2}$/.test(day.data.storeNow || '') && day.data.storeToday === today,
    JSON.stringify({ now: day.data.storeNow, td: day.data.storeToday }))
  /* 乙案(店主 08-30g 裁):绿区从「门店现在这一分钟」起,不对齐半点 —— 裁剪式换串重钉 */
  const miniOrders2 = stripJs(readFileSync(new URL('../../miniprogram/pages/merchant/orders/index.js', import.meta.url), 'utf8'))
  check('🔴 D88+乙案 服务端裁空档到现在这一分钟，不对齐半点',windowOf([],'08:17').freeSlots[0].startTime==='08:17'&&windowOf([],'09:31').freeSlots.length===0)
  check('🔴 乙案 反向守:半点对齐式(ceil/30*30)两端零残留(改回对齐即红)',
    (tbCode.match(/Math\.ceil\(toMin\(r\.storeNow\) \/ 30\) \* 30/g) || []).length === 0
    && (miniOrders2.match(/Math\.ceil\(toMin\(r\.storeNow\) \/ 30\) \* 30/g) || []).length === 0)
  /* A3 尸清(08-30h 搬家批连带):网格开闭时刻不再有 10:00/19:00 兜底 —— 无时段必走墙/休息条 */
  check('🔴 A3 尸清:网格兜底 || \'10:00\' 两端零残留(读的是后端 openTime/closeTime,不编数)',
    !tbCode.includes("|| '10:00'") && !miniOrders2.includes("|| '10:00'")
    && (tbCode.match(/const bizOpen = r\.openTime\?toMin\(r\.openTime\):1440; const bizClose = r\.closeTime\?toMin\(r\.closeTime\):0/g) || []).length === 1
    && (miniOrders2.match(/const bizOpen = r\.openTime\?toMin\(r\.openTime\):1440; const bizClose = r\.closeTime\?toMin\(r\.closeTime\):0/g) || []).length === 1)
  check('D88 双击双发拦:网页 f.busy 闸 + 小程序 _directBusy 闸都在',
    tbCode.includes('if (f.busy) return') && miniOrders2.includes('this._directBusy) return'))

  /* 行为:409 两句两因 —— 补录过去单(放行)后再撞同位=「已经过去」;未来重叠=「重叠」 */
  const svcD = (await request('/admin/services', { method: 'POST', body: JSON.stringify({ type: 'NAIL', nameZh: `D88测${RUN}`, nameEn: 'd', priceCents: 9900, baseDurationMin: 60, categoryId: catId }) }, PLATFORM, H)).data.service
  const techD = (await request('/admin/technicians', { method: 'POST', body: JSON.stringify({ name: `D88技${RUN}`, isActive: true }) }, PLATFORM, H)).data.technician
  const [uD] = await pendingCustomerFixture(request, tid, [{ name: `测试顾客${RUN}`, phone: '13812345678' }])
  const past = await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: uD, serviceId: svcD.id, technicianId: techD.id, date: today, time: '00:00', durationMin: 30 }) }, PLATFORM, H)
  check('D88 行为:老板补录过去时段放行(00:00,补录=合法)', past.status === 201, String(past.status))
  const pastAgain = await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: uD, serviceId: svcD.id, technicianId: techD.id, date: today, time: '00:00', durationMin: 30 }) }, PLATFORM, H)
  check('🔴 D88 行为:过去时段撞位 → 409 说「已经过去了(门店现在 HH:MM)」,不再答非所因',
    pastAgain.status === 409 && /已经过去了.门店现在 \d{2}:\d{2}/.test(pastAgain.data?.error?.message || ''), JSON.stringify(pastAgain.data).slice(0, 140))
  // Calendar arithmetic on the store's date; 23:00 today is already past in late-night runs.
  const nextDate = new Date(today + 'T12:00:00Z'); nextDate.setUTCDate(nextDate.getUTCDate() + 1)
  const futureDate = nextDate.toISOString().slice(0, 10)
  const fut = await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: uD, serviceId: svcD.id, technicianId: techD.id, date: futureDate, time: '23:00', durationMin: 30 }) }, PLATFORM, H)
  check('D88 行为夹具:23:00 先占位', fut.status === 201, String(fut.status))
  const futClash = await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: uD, serviceId: svcD.id, technicianId: techD.id, date: futureDate, time: '23:00', durationMin: 30 }) }, PLATFORM, H)
  check('🔴 D88 行为:未来撞位 → 409 说「和已有预约重叠(所选服务需 N 分钟)」',
    futClash.status === 409 && /重叠.+分钟/.test(futClash.data?.error?.message || ''), JSON.stringify(futClash.data).slice(0, 140))

  /* 可约时段同族:今天已过去的时刻不再出现在顾客可约里(先设满全周时段,夹具能自证非空) */
  await request('/admin/business-hours', { method: 'PUT', body: JSON.stringify({ hours: [0, 1, 2, 3, 4, 5, 6].map((w) => ({ weekday: w, openTime: '00:30', closeTime: '23:30', isClosed: false })) }) }, PLATFORM, H)
  const sidD = ((await request('/admin/business-hours', {}, PLATFORM, H)).data.stores || [])[0].id
  const availD = await request(`/availability?storeId=${sidD}&serviceId=${svcD.id}&date=${today}`, {}, null, { 'x-tenant-id': tid })
  const nowT = day.data.storeNow
  const badSlots = (availD.data.slots || []).flatMap((s2) => (s2.slots || []).filter((t3) => t3 < nowT))
  check('🔴 D88 同族:可约时段零过去时刻(晚上查今天不再列出上午)', badSlots.length === 0, badSlots.slice(0, 5).join(','))
}

/* ===== 值日表(31l 小合同六条)===== */
{
  const today2 = (await request('/admin/store-clock', {}, PLATFORM, H)).data.today
  const off = await request(`/admin/schedule-day?date=${today2}`, {}, PLATFORM, H)
  check('🔴 值日合同一:开关默认关 → schedule-day 响应零 duty 块(台面零渲染)', off.data.duty === undefined, JSON.stringify(off.data.duty))
  check('值日开关仅老板可开', (await request('/admin/duty-setting', { method: 'PUT', body: JSON.stringify({ enabled: true }) }, PLATFORM, H)).status === 200)
  const on1 = (await request(`/admin/schedule-day?date=${today2}`, {}, PLATFORM, H)).data.duty
  /* 🔴 02y 裁定二:原来把文案字面量抄进了判据 —— 文案一改要么误红、要么被顺手改成新文案(引信重设)。
     文案本身是被测对象,所以判据要碰它;**正解是引用唯一出处,不复制**。 */
  check(`值日合同六空态:开了没勾人 → note=「${DUTY_NOTE.emptyToday}」(引用后端常量,不抄字面量)`,
    on1 && on1.enabled === true && on1.note === DUTY_NOTE.emptyToday, JSON.stringify(on1))
  const mark = await request('/admin/duty/mark', { method: 'POST', body: JSON.stringify({ date: today2, technicianId: t1.id, on: true }) }, PLATFORM, H)
  check('🔴 值日合同三:勾选即存 + 读回(techIds 含所勾)', mark.status === 200 && mark.data.techIds.includes(t1.id), JSON.stringify(mark.data))
  const again = (await request(`/admin/schedule-day?date=${today2}`, {}, PLATFORM, H)).data.duty
  check('值日读回:台面响应 techIds 同源同值 + 空态句消失', again.techIds.includes(t1.id) && again.note === '', JSON.stringify(again))
  const unmark = await request('/admin/duty/mark', { method: 'POST', body: JSON.stringify({ date: today2, technicianId: t1.id, on: false }) }, PLATFORM, H)
  check('值日再点=取消', unmark.data.techIds.length === 0)
  const hist = await request('/admin/duty/mark', { method: 'POST', body: JSON.stringify({ date: '2026-01-01', technicianId: t1.id, on: true }) }, PLATFORM, H)
  check('值日合同五:历史日只读(非当天 400)', hist.status === 400, String(hist.status))
  await request('/admin/duty-setting', { method: 'PUT', body: JSON.stringify({ enabled: false }) }, PLATFORM, H)
  const off2 = await request(`/admin/schedule-day?date=${today2}`, {}, PLATFORM, H)
  check('🔴 关回开关 → duty 块随之消失(变异刀形:渲染无视开关即红)', off2.data.duty === undefined)
  /* 两端渲染链(机械):值日行/勾点/空态句两端都在 */
  const { readFileSync: rfD } = await import('node:fs')
  const tbD = rfD(new URL('../web/today-board.js', import.meta.url), 'utf8')
  const miniD = rfD(new URL('../../miniprogram/pages/merchant/orders/index.wxml', import.meta.url), 'utf8')
  check('值日两端渲染链:web tb-duty 行+duty/mark 调用;mini dv-duty 行+tapDuty', 
    tbD.includes('tb-duty') && tbD.includes("'/admin/duty/mark'") && miniD.includes('dv-duty') && miniD.includes('tapDuty'))
}

console.log(`\n✅ test-today-board 通过 ${checks} 项`)
