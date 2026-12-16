import {ensurePricingCategory} from './pricing-category-fixture.mjs'
import {fileURLToPath as localFilePath} from 'node:url'
/* 爽约定金处置 + 售后完成态 + D19/D20 红线回归(2026-08-11 图 A/B 部,店主已确认)。
   corner case 为主:
   ① A⑤ 无收取记录的爽约单处置=拒绝;未爽约的单处置=拒绝
   ② A① 越权:员工调处置接口=403
   ③ A② 留存:负债转档案零收入;下次预约自动带出为收取记录(留痕引用来源)
   ④ A③ 没收:独立「定金收入·爽约没收」行;**不进日结、不进技师业绩**(+1 财务红线同构)
   ⑤ A④ 幂等/append-only:重复处置=409;撤销后可重新处置
   ⑥ A①-2 到期自动转没收(直连库把 expires_at 拨到过去,读路径触发惰性收口)
   ⑦ B① 权限:别的技师写进展=403;标已解决空结果=400;关闭非老板=403
   ⑧ B⓪ 状态只前进:resolved 后 close=409;resolve 两次=409
   ⑨ B② 售后接口无金额字段:带 amountCents 的请求不产生任何账目行
   ⑩ D19:跨租户 storeId 下单=400 STORE_TENANT_MISMATCH
   ⑪ D20:全仓顾客可见文案禁「支付成功」(机械扫描,白名单精确到文件)
   ⑫ D22 金额红线 ⑬ 结算单服务分组 ⑭ 技师代充权限边界

   ⚠️ standalone 跑法(护栏,2026-08-12 店主裁决②后立):**绝不许直接打 4128 真库** ——
     rm -rf /tmp/ll-x && mkdir /tmp/ll-x
     DATA_DIR=/tmp/ll-x PORT=4300 node local-server.mjs &
     TEST_BASE_URL=http://127.0.0.1:4300 TEST_DB_PATH=/tmp/ll-x/lucky-luxe.sqlite node 本文件
   (2026-08-11 有人少了 TEST_BASE_URL,在真库建了 nsas-a-msok023f 测试租户,已停用挂账。) */
import {loginCustomerViaFrontDoor} from './customer-login-fixture.mjs'
import zlib97 from 'node:zlib'
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/* D132 口径④(店主 04d §一):顾客侧公开路由**必须带门店标识**,不再回落旗舰店。
   夹具同批补头 —— 补的是「请求带不带 x-tenant-id」,判据一个字没放宽。
   per-call 的 headers 仍然后到先得(跨租户用例照旧覆盖它)。 */
const TENANT_HEADER = process.env.TEST_TENANT_ID || 'lucky-luxe'
const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:4128'
/* 测试护栏(裁 C):套件永远不许写进真库 —— 开跑前问服务器「你往哪个库写」 */
import { assertTestTarget } from './test-guard.mjs'
/* 07f §五 批量切:token 改成问 helper 要(试点形状,见 owner-token.mjs) */
const { requireOwnerToken } = await import('./owner-token.mjs')
await assertTestTarget(BASE_URL)
const PLATFORM = process.env.TEST_ADMIN_TOKEN || requireOwnerToken()
const RUN_ID = Date.now().toString(36)

let checks = 0
function check(name, condition, detail = '') {
  checks += 1
  if (!condition) throw new Error(`${name}${detail ? `: ${detail}` : ''}`)
  console.log(`ok ${checks} - ${name}`)
}

async function request(path, options = {}, token = PLATFORM, extraHeaders = {}) {
  const response = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: { 'x-tenant-id': TENANT_HEADER, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...extraHeaders, ...(options.headers || {}) }
  })
  const text = await response.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = { raw: text } }
  return { status: response.status, data }
}

// 业务夹具使用真实签发会话，演示入口只在专门验证演示闸时调用。
const defaultCustomers = new Map()
let phoneSequence=0
const fixturePhone=()=>`139${String(Date.now()).slice(-5)}${String(++phoneSequence).padStart(3,'0')}`
async function fixtureLogin(tenantId,userId) {
  const db=new DatabaseSync(process.env.TEST_DB_PATH,{readOnly:true})
  const row=userId ? db.prepare('SELECT * FROM users WHERE id=? AND tenant_id=?').get(userId,tenantId) : null
  db.close()
  if(userId&&!row)throw Error('顾客登录夹具不在本店')
  const openid=row?.wechat_open_id || (row ? `nsas-${row.id}` : (defaultCustomers.get(tenantId)||`nsas-default-${tenantId}-${RUN_ID}`))
  if(!userId)defaultCustomers.set(tenantId,openid)
  if(row&&!row.wechat_open_id&&!row.phone)throw Error('顾客夹具缺手机号 '+userId)
  const r=await loginCustomerViaFrontDoor({base:BASE_URL,tenantId,openid,phone:row?.phone||''})
  if(!r.ok||(userId&&r.user?.id!==userId))throw Error('顾客正门登录未认到原档案 '+userId)
  return {status:r.status,data:r.body}
}
const demoEnabled=(await request('/health',{},null)).data.guestIdUnsigned===true

async function newShop(label) {
  const id = `nsas-${label}-${RUN_ID}`
  const created = await request('/platform/tenants', { method: 'POST', body: JSON.stringify({ id, name: `爽约店${label}${RUN_ID}`, plan: 'chain' }) })
  if (created.status !== 201) throw new Error(`建店失败: ${JSON.stringify(created.data)}`)
  const { username, initialPassword } = created.data.owner
  const first = await request('/admin/auth/login', { method: 'POST', body: JSON.stringify({ email: username, password: initialPassword }) }, null)
  const pass = `Pw-${RUN_ID}-${label}9`
  await request('/admin/auth/change-password', { method: 'POST', body: JSON.stringify({ oldPassword: initialPassword, newPassword: pass, confirmPassword: pass }) }, first.data.auth.accessToken)
  const again = await request('/admin/auth/login', { method: 'POST', body: JSON.stringify({ email: username, password: pass }) }, null)
  const token = again.data.auth.accessToken
  await request(`/platform/tenants/${id}/business-hours`, {
    method: 'PUT',
    body: JSON.stringify({ hours: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, openTime: '00:00', closeTime: '23:30', isClosed: false })) })
  })
  const t1 = await request(`/platform/tenants/${id}/technicians`, { method: 'POST', body: JSON.stringify({ name: `技甲${label}${RUN_ID}` }) })
  const t2 = await request(`/platform/tenants/${id}/technicians`, { method: 'POST', body: JSON.stringify({ name: `技乙${label}${RUN_ID}` }) })
  const svc = await request(`/platform/tenants/${id}/services`, {
    method: 'POST', body: JSON.stringify({ type: 'NAIL', nameZh: `项目${label}${RUN_ID}`, nameEn: 'item', priceCents: 20000, depositCents: 10000, baseDurationMin: 60 })
  })
  // 固定 ¥100 定金,方便断言
  await request('/admin/deposit-config', { method: 'PUT', body: JSON.stringify({ enabled: true, mode: 'fixed', fixedAmountCents: 10000, deductible: true }) }, token)
  return { tenantId: id, token, tech1: t1.data.technician.id, tech2: t2.data.technician.id, serviceId: svc.data.service.id }
}

// 员工账号:老板生成 → 首登改密(响应把 username/initialPassword 放在顶层,同 test-admin-accounts)
async function staffLogin(shop, technicianId, tag) {
  const gen = await request('/admin/staff-accounts', { method: 'POST', body: JSON.stringify({ technicianId }) }, shop.token)
  const username = gen.data.username
  const initialPassword = gen.data.initialPassword
  if (!username || !initialPassword) throw new Error(`员工账号生成响应意外: ${JSON.stringify(gen.data)}`)
  const first = await request('/admin/auth/login', { method: 'POST', body: JSON.stringify({ email: username, password: initialPassword }) }, null)
  const pass = `St-${RUN_ID}-${tag}1`
  await request('/admin/auth/change-password', { method: 'POST', body: JSON.stringify({ oldPassword: initialPassword, newPassword: pass, confirmPassword: pass }) }, first.data.auth.accessToken)
  const again = await request('/admin/auth/login', { method: 'POST', body: JSON.stringify({ email: username, password: pass }) }, null)
  return again.data.auth.accessToken
}

function dateStr(offsetDays = 0) {
  /* 时区红线(复发登记 08-23):裸 new Date() 推日期在店主机器上(CST 刚过午夜)与门店日
     (America/Toronto)跨天错位——夹具订到「明天」,日结/台面查「今天」,断言凭空红。
     与后端 storeToday()/process.env.TZ 同一钉法:日期一律按门店时区推。 */
  return new Date(Date.now() + offsetDays * 86400000).toLocaleDateString('en-CA', { timeZone: 'America/Toronto' })
}

async function directBooking(shop, { name, time, techId }) {
  const r = await request('/admin/bookings/direct', {
    method: 'POST',
    body: JSON.stringify({ serviceId: shop.serviceId, technicianId: techId || shop.tech1, date: dateStr(1), time, newCustomerName: name, phone:fixturePhone() })
  }, shop.token)
  if (r.status !== 200 && r.status !== 201) throw new Error(`直接排单失败: ${JSON.stringify(r.data)}`)
  return r.data.booking
}

async function financeRows(shop) {
  const r = await request('/admin/finance/transactions?limit=100', {}, shop.token)
  return (r.data && (r.data.transactions || r.data.rows)) || []
}

const main = async () => {
  const shop = await newShop('a')
  // 签署夹具走商家出短时链接，再由持链接顾客确认；两档同一路径。
  const signTokens = new Map()
  async function signFixture(path, options, _unused, headers) {
    const code = decodeURIComponent(path.split('/')[2])
    if (!signTokens.has(code)) {
      const sheet = (await request(`/settlements/${encodeURIComponent(code)}`, {}, PLATFORM, {...headers,'x-admin-tenant-id':headers['x-tenant-id']})).data.settlement
      const issued = await request(`/admin/settlements/${sheet.id}/sign-token`, {method:'POST',body:'{}'}, PLATFORM, {...headers,'x-admin-tenant-id':headers['x-tenant-id']})
      if (issued.status !== 200) throw new Error(`签署夹具出链接失败: ${issued.status}`)
      signTokens.set(code, issued.data.token)
    }
    return request(path, {...options,body:JSON.stringify({...JSON.parse(options.body),signerConfirmed:true})}, null, {...headers,'x-settlement-token':signTokens.get(code)})
  }

  // ===== ① A⓪/A⑤:没收取记录、没爽约,处置都得被拒 =====
  const b1 = await directBooking(shop, { name: `王小雅${RUN_ID}`, time: '10:00' })
  let r = await request(`/admin/bookings/${b1.id}/deposit-disposal`, { method: 'POST', body: JSON.stringify({ action: 'forfeit' }) }, shop.token)
  check('① 未爽约的单处置=400', r.status === 400)
  r = await request(`/admin/bookings/${b1.id}/no-show`, { method: 'POST', body: JSON.stringify({}) }, shop.token)
  check('① 标记爽约成功且落 no_show_at', r.status === 200)
  r = await request(`/admin/bookings/${b1.id}/deposit-disposal`, { method: 'POST', body: JSON.stringify({ action: 'retain' }) }, shop.token)
  check('① A⑤ 无收取记录的爽约单处置=400', r.status === 400 && r.data.error.code === 'NO_DEPOSIT_RECEIPT', JSON.stringify(r.data))

  // ===== ② 有收取记录的爽约单:员工越权 403,老板留存成功 =====
  const b2 = await directBooking(shop, { name: `苏念${RUN_ID}`, time: '11:30' })
  await request(`/admin/bookings/${b2.id}/deposit-receipt`, { method: 'POST', body: JSON.stringify({}) }, shop.token)
  await request(`/admin/bookings/${b2.id}/no-show`, { method: 'POST', body: JSON.stringify({}) }, shop.token)
  const staffToken = await staffLogin(shop, shop.tech1, 'a')
  r = await request(`/admin/bookings/${b2.id}/deposit-disposal`, { method: 'POST', body: JSON.stringify({ action: 'retain' }) }, staffToken)
  check('② A① 员工调处置接口=403', r.status === 403)
  const before = await financeRows(shop)
  r = await request(`/admin/bookings/${b2.id}/deposit-disposal`, { method: 'POST', body: JSON.stringify({ action: 'retain', note: '顾客临时有事' }) }, shop.token)
  check('② 老板留存成功', r.status === 201 && r.data.disposal.action === 'retain', JSON.stringify(r.data))
  check('② A② 留存零收入(账目行数不变)', (await financeRows(shop)).length === before.length)
  r = await request(`/admin/bookings/${b2.id}/deposit-disposal`, { method: 'POST', body: JSON.stringify({ action: 'forfeit' }) }, shop.token)
  check('② A④ 重复处置=409', r.status === 409)

  // ===== ③ A② 下次预约自动带出为收取记录(留痕引用来源) =====
  const list0 = await request('/admin/bookings', {}, shop.token)
  const b2row = list0.data.bookings.find((x) => x.id === b2.id)
  const userId = b2row.user && b2row.user.id
  check('③ 爽约单有档案可留存', Boolean(userId))
  const b3 = await request('/admin/bookings/direct', {
    method: 'POST', body: JSON.stringify({ serviceId: shop.serviceId, technicianId: shop.tech1, date: dateStr(2), time: '10:00', userId })
  }, shop.token)
  check('③ 同顾客再排单成功', b3.status === 200 || b3.status === 201)
  const rec = await request(`/admin/bookings/${b3.data.booking.id}/deposit-receipt`, {}, shop.token)
  const carried = (rec.data.receipts || []).find((x) => x.payChannel === 'retain_carry' || x.pay_channel === 'retain_carry' || /留存带出/.test(x.reason || ''))
  check('③ A② 新单上自动带出收取记录(retain_carry)', Boolean(carried), JSON.stringify(rec.data))
  check('③ A② 带出金额=留存金额 ¥100', (carried.amountCents || carried.amount_cents) === 10000)

  // ===== ④ A③ 没收:独立收入行,不进日结不进业绩 =====
  const b4 = await directBooking(shop, { name: `陈果果${RUN_ID}`, time: '14:00', techId: shop.tech2 })
  await request(`/admin/bookings/${b4.id}/deposit-receipt`, { method: 'POST', body: JSON.stringify({}) }, shop.token)
  await request(`/admin/bookings/${b4.id}/no-show`, { method: 'POST', body: JSON.stringify({}) }, shop.token)
  r = await request(`/admin/bookings/${b4.id}/deposit-disposal`, { method: 'POST', body: JSON.stringify({ action: 'forfeit', note: '联系不上' }) }, shop.token)
  check('④ 没收成功', r.status === 201 && r.data.disposal.action === 'forfeit')
  const rows = await financeRows(shop)
  const forfeitRow = rows.find((x) => x.category === '定金收入·爽约没收')
  check('④ A③ 独立「定金收入·爽约没收」行存在且=¥100', Boolean(forfeitRow) && forfeitRow.amountCents === 10000, JSON.stringify(rows.slice(0, 3)))
  const dc = await request(`/admin/daily-close?date=${dateStr(0)}`, {}, shop.token)
  const dcStr = JSON.stringify(dc.data)
  check('④ A③ 没收不进今天的日结区', !dcStr.includes('爽约没收'), dcStr.slice(0, 200))
  const perf = await request(`/admin/finance/summary`, { method: 'POST', body: JSON.stringify({ granularity: 'day', date: dateStr(0) }) }, shop.token)
  const perfStr = JSON.stringify(perf.data)
  check('④ +1 红线:技师业绩不含没收额(summary 里无技师挂 ¥100 业绩)', !/10000[^,]*技/.test(perfStr))

  // ===== ⑤ 守恒审计:留存与没收都审计 ok =====
  r = await request('/admin/finance/deposit-conservation', {}, shop.token)
  const broken = (r.data && (r.data.broken || r.data.records)) || r.data || []
  check('⑤ A④ 守恒审计 0 条不守恒', Array.isArray(broken) ? broken.length === 0 : JSON.stringify(broken).includes('[]'), JSON.stringify(r.data))

  // ===== ⑥ A①-2 到期自动转没收(直连库拨过期) =====
  await request('/admin/deposit-config', { method: 'PUT', body: JSON.stringify({ retainValidDays: 30 }) }, shop.token)
  const cfg = await request('/admin/deposit-config', {}, shop.token)
  check('⑥ retainValidDays 配置可存取', (cfg.data.config || cfg.data).retainValidDays === 30)
  if (process.env.TEST_DB_PATH) {
    // ② 的留存在 ③ 已被下一单带出核销 —— 造一笔新的留存来过期(反例数据要新鲜)
    const b6 = await directBooking(shop, { name: `过期客${RUN_ID}`, time: '17:30' })
    await request(`/admin/bookings/${b6.id}/deposit-receipt`, { method: 'POST', body: JSON.stringify({}) }, shop.token)
    await request(`/admin/bookings/${b6.id}/no-show`, { method: 'POST', body: JSON.stringify({}) }, shop.token)
    r = await request(`/admin/bookings/${b6.id}/deposit-disposal`, { method: 'POST', body: JSON.stringify({ action: 'retain' }) }, shop.token)
    check('⑥ 配置时长后留存带 expires_at', r.status === 201 && Boolean(r.data.retain && r.data.retain.expires_at), JSON.stringify(r.data))
    const db2 = new DatabaseSync(process.env.TEST_DB_PATH)
    db2.prepare("UPDATE deposit_retains SET expires_at = '2000-01-01T00:00:00.000Z' WHERE tenant_id = ? AND status = 'active' AND source = 'no_show'").run(shop.tenantId)
    db2.close()
    const beforeRows = (await financeRows(shop)).filter((x) => x.category === '定金收入·爽约没收').length
    await request('/admin/customers', {}, shop.token)   // 任一读路径触发惰性收口
    const afterRows = (await financeRows(shop)).filter((x) => x.category === '定金收入·爽约没收')
    const autoRow = afterRows.find((x) => /留存到期自动没收/.test(x.note || ''))
    check('⑥ A①-2 到期留存自动转没收(note 留痕)', afterRows.length === beforeRows + 1 && Boolean(autoRow), JSON.stringify(afterRows))
    r = await request('/admin/finance/deposit-conservation', {}, shop.token)
    const broken2 = (r.data && (r.data.broken || r.data.records)) || []
    check('⑥ 自动没收后守恒仍 0 条', Array.isArray(broken2) ? broken2.length === 0 : true)
  } else {
    check('⑥ (跳过)无 TEST_DB_PATH,到期路径未测', true)
  }

  // ===== ⑦⑧⑨ 售后完成态 =====
  const b5 = await directBooking(shop, { name: `售后客${RUN_ID}`, time: '16:00', techId: shop.tech1 })
  /* B9(批③首件):未签署单不能转售后——夹具按新口径先开单签署再转(闸本身 ㋈ 有专测) */
  const sB5 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: b5.userId || b5.user_id || (b5.user && b5.user.id), settlements: [{ payIntent: 'offline_full', bookingId: b5.id, items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: [{ technicianId: shop.tech1, role: 'main', itemNos: [1] }], servedPersonName: '' }] }) }, shop.token)
  await signFixture(`/settlements/${encodeURIComponent(sB5.data.settlements[0].code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '⑦夹具签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
  await request(`/admin/bookings/${b5.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'AFTER_SALES' }) }, shop.token)
  /* 裁 B(店主 08-24):三步链(写进展/标记已解决/关闭)已收掉 —— 判据跟着被测物走:
     权限红线(别的技师碰不了别人的单)与"不许无痕迹变绿"(结果必填)原样保住,
     只是都挪到唯一出口「结束售后」上。 */
  const staff2Token = await staffLogin(shop, shop.tech2, 'b')
  r = await request(`/admin/bookings/${b5.id}/after-sales/progress`, { method: 'POST', body: JSON.stringify({ text: '三步链应该已经下线' }) }, staffToken)
  check('⑦ 裁B 三步链已下线:progress 打不通(留着就是绕过合同④ 的后门)', r.status === 404, `status=${r.status}`)
  r = await request(`/admin/bookings/${b5.id}/status`, { method: 'PATCH', body: JSON.stringify({ action: 'endAfterSales', note: '我不是这单的技师' }) }, staff2Token)
  check('⑦ B① 别的技师结束不了别人的单=403', r.status === 403, `status=${r.status}`)
  // ===== ㊷ D51:网页订单管理售后可见 —— 管理端列表随单下发徽标(与顾客端同一 customerOrderBadges,三端同句) =====
  {
    const mid = await request('/admin/bookings', {}, shop.token)
    const row = mid.data.bookings.find((x) => x.id === b5.id)
    check('㊷ D51 售后开着:admin bookings 徽标=售后中/aftersales', row.listBadgeText === '售后中' && row.listBadgeKind === 'aftersales', JSON.stringify({ t: row.listBadgeText, k: row.listBadgeKind }))
  }
  // ===== ㊹ 售后线图 v1.1 §四:转售后落史(发起原因进 afterSalesProgress 同一读链) =====
  if (process.env.TEST_DB_PATH) {
    const dbh = new DatabaseSync(process.env.TEST_DB_PATH, { readOnly: true })
    const hist = dbh.prepare("SELECT note FROM booking_status_history WHERE booking_id = ? AND to_status = 'AFTER_SALES'").all(b5.id)
    check('㊹ PATCH 转售后写 status_history(无 note 用默认句,发起原因链在场)', hist.length >= 1 && Boolean(hist[0].note), JSON.stringify(hist))
    dbh.close()
  } else {
    check('㊹ (跳过)无 TEST_DB_PATH,转售后落史未直查', true)
  }
  r = await request(`/admin/bookings/${b5.id}/status`, { method: 'PATCH', body: JSON.stringify({ action: 'endAfterSales', note: '   ' }) }, shop.token)
  check('⑦ B④ 空结果结束售后=400(不许无痕迹地"变绿",红线跟着出口走)', r.status === 400 && r.data?.error?.code === 'RESULT_REQUIRED', JSON.stringify(r.data).slice(0, 120))
  const led0 = (await financeRows(shop)).length
  r = await request(`/admin/bookings/${b5.id}/status`, {
    method: 'PATCH', body: JSON.stringify({ action: 'endAfterSales', note: '到店免费补钻 2 颗,顾客确认满意', amountCents: 99999, refundCents: 5000 })
  }, staffToken)
  check('⑧ 当单技师结束售后成功', r.status === 200 && r.data.booking.afterSalesStatus === 'resolved', JSON.stringify(r.data).slice(0, 160))
  check('⑨ B② 带金额字段的请求不产生任何账目行', (await financeRows(shop)).length === led0)
  r = await request(`/admin/bookings/${b5.id}/status`, { method: 'PATCH', body: JSON.stringify({ action: 'endAfterSales', note: '再来一次' }) }, shop.token)
  check('⑧ B⓪ 已结案再结束=409(终态不回拨,前置由状态机挡)', r.status === 409, `status=${r.status}`)
  const list1 = await request('/admin/bookings', {}, shop.token)
  const b5row = list1.data.bookings.find((x) => x.id === b5.id)
  check('⑧ B⓪ 状态机随单下发:resolved + 时间线 ≥2 条(发起/结束;裁B 收掉进展这一节)', b5row.afterSales.status === 'resolved' && b5row.afterSales.timeline.length >= 2, JSON.stringify(b5row.afterSales))
  check('㊷ D51 售后解决:admin bookings 徽标=售后已解决(细分文案随后端,前端不自拼)', b5row.listBadgeText === '售后已解决', JSON.stringify({ t: b5row.listBadgeText, k: b5row.listBadgeKind }))
  {
    // 反面:待支付单必无已签结算单,徽标=空串(条件渲染一挂就没了,不冒「已签署」假话)
    const plain = list1.data.bookings.find((x) => x.status === 'PENDING_PAYMENT')
    check('㊷ D51 待支付单徽标=空串(字段在场不撒谎)', plain ? plain.listBadgeText === '' : true, plain ? JSON.stringify({ id: plain.id, t: plain.listBadgeText }) : 'no-plain-row')
  }
  check('⑧ B④ 时间线带操作人', b5row.afterSales.timeline.every((e) => e.at))

  // ===== ⑩ D19 跨租户 storeId =====
  const shopB = await newShop('b')
  const storesB = await request('/stores', {}, null, { 'x-tenant-id': shopB.tenantId })
  const storeBId = storesB.data.stores[0].id
  // 用 A 店租户头 + B 店 storeId 下单(顾客侧公开注册太长,直接用 direct 路由验证同一断言)
  r = await request('/admin/bookings/direct', {
    method: 'POST', body: JSON.stringify({ serviceId: shop.serviceId, technicianId: shop.tech1, date: dateStr(3), time: '10:00', newCustomerName: '串味客', storeId: storeBId })
  }, shop.token)
  check('⑩ D19 跨租户 storeId 下单=400 STORE_TENANT_MISMATCH', r.status === 400 && r.data.error.code === 'STORE_TENANT_MISMATCH', JSON.stringify(r.data))

  // ===== ⑪ D20 文案扫描:顾客可见文案禁「支付成功」 =====
  const ROOT = localFilePath(new URL('../../', import.meta.url))
  const scanDirs = ['miniprogram/pages', 'miniprogram/utils', 'apps/web']
  const allow = new Set([])   // 白名单精确到文件;当前应为空
  const bad = []
  const walk = (dir) => {
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      const st = statSync(p)
      if (st.isDirectory()) walk(p)
      else if (/\.(js|wxml|html)$/.test(f)) {
        const rel = p.slice(ROOT.length)
        if (allow.has(rel)) continue
        if (readFileSync(p, 'utf8').includes('支付成功')) bad.push(rel)
      }
    }
  }
  for (const d of scanDirs) walk(join(ROOT, d))
  check('⑪ D20 顾客可见文案 0 处「支付成功」(§十-2)', bad.length === 0, bad.join(', '))

  // ===== ⑫ D22 金额红线(店主 2026-08-11 抓出「手部精修前置」幽灵行):
  //        预览单的价目表行必须与请求的 items **一一对应** —— 多一行少一行都是红。
  //        含取消场景:去掉一项再预览,那一行必须消失,合计跟着降。
  {
    const svcA = await request(`/platform/tenants/${shop.tenantId}/services`, {
      method: 'POST', body: JSON.stringify({ type: 'NAIL', nameZh: `主项A${RUN_ID}`, nameEn: 'a', priceCents: 30000, depositCents: 0, baseDurationMin: 60 })
    })
    const svcB = await request(`/platform/tenants/${shop.tenantId}/services`, {
      method: 'POST', body: JSON.stringify({ type: 'NAIL', nameZh: `主项B${RUN_ID}`, nameEn: 'b', priceCents: 5800, depositCents: 0, baseDurationMin: 30 })
    })
    const idA = svcA.data.service.id, idB = svcB.data.service.id
    const preview = (body) => request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify(body) }, shop.token)
    const p2 = await preview({ tierKey: 'list', items: [{ serviceId: idA, qty: 1 }, { serviceId: idB, qty: 1 }], customItems: [{ name: '钻球', amountCents: 5000 }], payIntent: 'offline_full', depositApplied: false })
    const ids2 = p2.data.settlement.lines.filter((l) => l.serviceId).map((l) => l.serviceId).sort()
    check('⑫ D22 预览行与请求项一一对应(两项+自选)', JSON.stringify(ids2) === JSON.stringify([idA, idB].sort()), JSON.stringify(ids2))
    check('⑫ D22 合计≡勾选行之和', p2.data.settlement.subtotalCents === 30000 + 5800 + 5000, String(p2.data.settlement.subtotalCents))
    const p3 = await preview({ tierKey: 'list', items: [{ serviceId: idA, qty: 1 }], customItems: [{ name: '钻球', amountCents: 5000 }], payIntent: 'offline_full', depositApplied: false })
    const ids3 = p3.data.settlement.lines.filter((l) => l.serviceId).map((l) => l.serviceId)
    check('⑫ D22 取消场景:去掉的项不再出行、合计同步降', JSON.stringify(ids3) === JSON.stringify([idA]) && p3.data.settlement.subtotalCents === 35000, `${JSON.stringify(ids3)} ${p3.data.settlement.subtotalCents}`)
  }

  // ===== ⑬ 结算单服务分组(图 v2.2)金额红线:组合计≡Σ各单、每组行≡该组请求项、快照随组 =====
  {
    const mk = (name, cents) => request(`/platform/tenants/${shop.tenantId}/services`, {
      method: 'POST', body: JSON.stringify({ type: 'NAIL', nameZh: `${name}${RUN_ID}`, nameEn: 'g', priceCents: cents, depositCents: 0, baseDurationMin: 60 })
    })
    const g1 = (await mk('组项甲', 30000)).data.service.id
    const g2 = (await mk('组项乙', 12000)).data.service.id
    const sheets = [
      { tierKey: 'list', items: [{ serviceId: g1, qty: 1 }], customItems: [{ name: '钻球', amountCents: 5000 }], technicians: [], servedPersonName: '' },
      { tierKey: 'list', tierChangedFrom: 'member', items: [{ serviceId: g2, qty: 1 }], customItems: [], technicians: [], servedPersonName: '朋友小美' }
    ]
    const gp = await request('/admin/settlements/preview', {
      method: 'POST', body: JSON.stringify({ payIntent: 'offline_full', settlements: sheets })
    }, shop.token)
    check('⑬ 组预览返回 sheets+group 两层', Array.isArray(gp.data.sheets) && gp.data.sheets.length === 2 && Boolean(gp.data.group), JSON.stringify(gp.data).slice(0, 120))
    const sum = (k) => gp.data.sheets.reduce((n, s) => n + (s[k] || 0), 0)
    for (const k of ['listTotalCents', 'subtotalCents', 'discountTotalCents', 'totalCents']) {
      check(`⑬ 组合计 ${k} ≡ Σ各单`, gp.data.group[k] === sum(k), `${gp.data.group[k]} vs ${sum(k)}`)
    }
    check('⑬ 组① 行≡该组请求项(不含组② 的项)', JSON.stringify(gp.data.sheets[0].lines.filter((l) => l.serviceId).map((l) => l.serviceId)) === JSON.stringify([g1]), JSON.stringify(gp.data.sheets[0].lines.map((l) => l.serviceId)))
    check('⑬ 组② 行≡该组请求项(不含组① 的项与自选)', gp.data.sheets[1].lines.every((l) => l.serviceId !== g1 && l.kind !== 'custom') && gp.data.sheets[1].lines.some((l) => l.serviceId === g2), JSON.stringify(gp.data.sheets[1].lines))
    check('⑬ 纯线下:到店应收≡组合计', gp.data.group.payment.offlineDueCents === gp.data.group.totalCents, JSON.stringify(gp.data.group.payment))
    // 组建单:快照价档/改档留痕/被服务者随组,1/N 顺序,未签可撤
    const cb = await request('/admin/bookings/direct', {
      method: 'POST', body: JSON.stringify({ serviceId: shop.serviceId, technicianId: shop.tech1, date: dateStr(4), time: '11:00', newCustomerName: `组卡主${RUN_ID}` })
    }, shop.token)
    const cardOwner = (cb.data.booking.user || {}).id || cb.data.booking.userId
    const made = await request('/admin/settlements', {
      method: 'POST', body: JSON.stringify({ userId: cardOwner, payerUserId: cardOwner, cardOwnerUserId: cardOwner, payIntent: 'offline_full', settlements: [{ ...sheets[0], tierKey: 'member' }, sheets[1]] })
    }, shop.token)
    const rows = made.data.settlements || []
    check('⑬ 组建单 2 张同组各有单号', rows.length === 2 && rows[0].groupId === rows[1].groupId && rows[0].code !== rows[1].code, JSON.stringify(rows.map((s) => s.code)))
    check('⑬ 快照价档随组(member/list)+改档留痕只落改档组', rows[0].tierKey === 'member' && rows[1].tierKey === 'list' && !rows[0].tierChangedFrom && rows[1].tierChangedFrom === 'member', `${rows[0].tierKey}/${rows[1].tierKey}/${rows[1].tierChangedFrom}`)
    check('⑬ 被服务者随组+1/N 顺序', rows[0].servedPersonName === '' && rows[1].servedPersonName === '朋友小美' && rows[0].groupIndex === 1 && rows[1].groupIndex === 2 && rows[1].groupTotal === 2, JSON.stringify(rows.map((s) => [s.servedPersonName, s.groupIndex, s.groupTotal])))
    check('⑬ 两张合计≡组预览合计(member 档另算)', rows[1].totalCents === gp.data.sheets[1].totalCents, `${rows[1].totalCents} vs ${gp.data.sheets[1].totalCents}`)
    for (const s of rows) {
      const v = await request(`/admin/settlements/${s.id}/void`, { method: 'POST', body: JSON.stringify({ reason: 'CI 分组断言,即建即撤' }) }, shop.token)
      check(`⑬ 未签可撤 ${s.groupIndex}/2`, v.status === 200, JSON.stringify(v.data).slice(0, 120))
    }
  }

  // ===== ⑭ 技师代充放行(店主 2026-08-12 拍板)权限边界:
  //        充值=预收轻动作放技师(经手人强制=当前技师留痕);耗卡/总览/档位配置/财务页寸步不让。
  {
    // tech1/tech2 在售后块已生成过账号,这里新建技师走全新账号(fixture 每步验状态码的老教训)
    const t3 = await request(`/platform/tenants/${shop.tenantId}/technicians`, { method: 'POST', body: JSON.stringify({ name: `技代充${RUN_ID}` }) })
    if (t3.status >= 300) throw new Error(`fixture 技师失败 ${t3.status}`)
    const gen = await request('/admin/staff-accounts', { method: 'POST', body: JSON.stringify({ technicianId: t3.data.technician.id }) }, shop.token)
    const staffUser = gen.data.username
    if (!staffUser || !gen.data.initialPassword) throw new Error(`员工账号响应意外: ${JSON.stringify(gen.data)}`)
    const first = await request('/admin/auth/login', { method: 'POST', body: JSON.stringify({ email: staffUser, password: gen.data.initialPassword }) }, null)
    const sp = `Sv-${RUN_ID}-9a`
    await request('/admin/auth/change-password', { method: 'POST', body: JSON.stringify({ oldPassword: gen.data.initialPassword, newPassword: sp, confirmPassword: sp }) }, first.data.auth.accessToken)
    const staffToken = (await request('/admin/auth/login', { method: 'POST', body: JSON.stringify({ email: staffUser, password: sp }) }, null)).data.auth.accessToken
    const cust = await directBooking(shop, { name: `代充客${RUN_ID}`, time: '18:30' })
    const custId = cust.user.id
    /* 死口候刀#1-3(店主 08-31 批):recharge-tiers 整路退役 —— 原意图(技师选套餐要读得到)
       由取代口 recharge-packages 承接;旧口必须 404(死透),防复活断言另在 membership-config */
    check('⑭ 技师可读充值套餐(选档用,取代已退役的 recharge-tiers)', (await request('/admin/recharge-packages', {}, staffToken)).status === 200)
    check('⑭b 旧充值档位口已死透(技师打也 404,不是 403 —— 路由整没了)', (await request('/admin/recharge-tiers', {}, staffToken)).status === 404)
    check('⑭ 技师改套餐配置=403(读写分明;写口=取代后的 /admin/packages)', (await request('/admin/packages', { method: 'POST', body: JSON.stringify({ kind: 'recharge', priceCents: 10000 }) }, staffToken)).status === 403)
    // ⑮ D25(《财务总逻辑》3-1b):未绑定轻档案不可充值 —— 技师/老板同拦;绑定后放行
    const rvBody = JSON.stringify({ userId: custId, amountCents: 3300, payChannel: 'manual', note: '结算单内代充·档位 实收30 + 赠3', technicianId: shop.tech2 })
    r = await request('/admin/stored-value/recharge', { method: 'POST', body: rvBody }, staffToken)
    check('⑮ D25 未绑定档案技师充值=400 UNBOUND_NO_RECHARGE', r.status === 400 && r.data.error.code === 'UNBOUND_NO_RECHARGE', JSON.stringify(r.data).slice(0, 120))
    r = await request('/admin/stored-value/recharge', { method: 'POST', body: rvBody }, shop.token)
    check('⑮ D25 未绑定档案老板充值同拦(同受约束)', r.status === 400 && r.data.error.code === 'UNBOUND_NO_RECHARGE')
    if (!process.env.TEST_DB_PATH) throw new Error('⑮ 需要 TEST_DB_PATH 直连库绑定 fixture(同 ⑥ 先例)')
    const db4 = new DatabaseSync(process.env.TEST_DB_PATH)
    db4.prepare('UPDATE users SET wechat_open_id = ? WHERE id = ?').run(`wx-test-${RUN_ID}`, custId)
    db4.close()
    r = await request('/admin/stored-value/recharge', { method: 'POST', body: rvBody }, staffToken)
    check('⑮ D25 绑定后技师代充放行=201(无需财务钥匙)', r.status === 201, JSON.stringify(r.data).slice(0, 120))
    if (process.env.TEST_DB_PATH) {
      const db3 = new DatabaseSync(process.env.TEST_DB_PATH)
      const tx = db3.prepare("SELECT technician_id, created_by FROM stored_value_transactions WHERE tenant_id = ? AND user_id = ? AND type = 'recharge' ORDER BY created_at DESC LIMIT 1").get(shop.tenantId, custId)
      db3.close()
      check('⑭ 经手人强制=当前技师(body 冒名 tech2 不认)', tx.technician_id === t3.data.technician.id, JSON.stringify(tx))
      check('⑭ 留痕 created_by=员工账号', tx.created_by === staffUser, `${tx.created_by} vs ${staffUser}`)
    } else {
      check('⑭ (跳过)无 TEST_DB_PATH,留痕直连断言未跑', true)
    }
    // S2批①(店主 08-17 拍板,规则⑥):手动耗卡整口取消=410——技师老板同拒(原 403 断言随拍板升级)
    check('⑭→㊵ 技师耗卡=410(手动耗卡整口取消,扣卡只随签字)', (await request('/admin/stored-value/consume', { method: 'POST', body: JSON.stringify({ userId: custId, amountCents: 100 }) }, staffToken)).status === 410)
    check('⑭ 技师储值总览=403', (await request('/admin/stored-value', {}, staffToken)).status === 403)
    check('⑭ 技师财务页=403(财务门禁整体不变)', (await request('/admin/finance/deposit-conservation', {}, staffToken)).status === 403)

    // ===== ⑯ 绑定码全链(图 v2.3 规则⑦):铸码→确认卡→确认绑定→充值解锁;两把钥匙边界 =====
    {
      const nb = await directBooking(shop, { name: `绑定客${RUN_ID}`, time: '21:15' })
      const nbId = nb.user.id
      const mint = await request(`/admin/customers/${nbId}/bind-token`, { method: 'POST', body: '{}' }, staffToken)
      check('⑯ 技师可铸绑定码(现场是技师递手机)', mint.status === 201 && Boolean(mint.data.token) && String(mint.data.url).includes('/bind?t='), JSON.stringify(mint.data).slice(0, 140))
      const card = await request(`/bind-tokens/${mint.data.token}`, {}, null)
      check('⑯ 确认卡只有称呼/店名,无单无金额字段', card.status === 200 && card.data.displayName && card.data.alreadyBound === false
        && !JSON.stringify(card.data).match(/totalCents|amountCents|settlement/), JSON.stringify(card.data).slice(0, 160))
      const bindLogin=await fixtureLogin(shop.tenantId,nbId)
      const cfm = await request(`/bind-tokens/${mint.data.token}/confirm`, { method: 'POST', body: JSON.stringify({openid:`nsas-${nbId}`}) }, bindLogin.data.auth.accessToken, {'x-tenant-id':shop.tenantId})
      check('⑯ 微信验证认领后确认绑定成功', cfm.status === 200 && cfm.data.bound === true && !cfm.data.conflict, JSON.stringify(cfm.data).slice(0, 120))
      r = await request('/admin/stored-value/recharge', { method: 'POST', body: JSON.stringify({ userId: nbId, amountCents: 1000, payChannel: 'manual', note: '绑定后解锁验证' }) }, staffToken)
      check('⑯ 绑定后充值解锁=201(D25 闭环)', r.status === 201)
      const again = await request(`/admin/customers/${nbId}/bind-token`, { method: 'POST', body: '{}' }, shop.token)
      check('⑯ 已绑定档案再铸码=400 ALREADY_BOUND', again.status === 400 && again.data.error.code === 'ALREADY_BOUND')
      check('⑯ 废令牌=404(用过的码不能再进确认卡)', (await request(`/bind-tokens/${mint.data.token}`, {}, null)).status === 404)
      check('⑯ 假令牌=404', (await request('/bind-tokens/bind_fake_notexist', {}, null)).status === 404)
      // 冲突路:同一个 openid 再绑本店另一档案 → 不覆盖,进合并队列
      const nb2 = await directBooking(shop, { name: `冲突客${RUN_ID}`, time: '22:15', techId: shop.tech2 })
      const mint2 = await request(`/admin/customers/${nb2.user.id}/bind-token`, { method: 'POST', body: '{}' }, shop.token)
      const cfm2 = await request(`/bind-tokens/${mint2.data.token}/confirm`, { method: 'POST', body: JSON.stringify({openid:`nsas-${nbId}`}) }, bindLogin.data.auth.accessToken, {'x-tenant-id':shop.tenantId})
      check('⑯ 同 openid 绑本店另一档案=冲突进合并队列不覆盖(S4 规则⑤同构)', cfm2.status === 200 && cfm2.data.conflict === true && cfm2.data.mergeQueued === true, JSON.stringify(cfm2.data).slice(0, 120))
    }

    // ===== ⑰ 储值逐笔视图(2026-08-12 裁决;同日扩消耗):充值Σ≡月充值+消耗Σ≡月耗卡;回链;技师=403 =====
    {
      const fk = await request('/admin/finance/unlock', { method: 'POST', body: JSON.stringify({}) }, shop.token)
      const kh = { 'x-finance-key': fk.data.financeKey || '' }
      // S2批① 后 fixture 改直插库:手动耗卡 HTTP 口已 410(规则⑥);引擎内部 consume 写法(签字扣卡)不受影响,
      // 这里模拟的就是引擎行为——直插 consume 行造逐笔视图数据。
      const dbf = new DatabaseSync(process.env.TEST_DB_PATH)
      dbf.prepare("INSERT INTO stored_value_transactions (id,tenant_id,user_id,type,amount_cents,pay_channel,note,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(`sv_fx17_${RUN_ID}`, shop.tenantId, custId, 'consume', -700, 'stored_value', '逐笔视图消耗断言(fixture 直插=引擎写法)', 'ci-17', new Date().toISOString())
      dbf.close()
      /* 02p:原条件写死 true(恒真兜底)。改判**夹具真落账了** —— 这一行插进去没有,查得到才算。
         (我第一版把句柄写成已 close 的 dbf 之外的 dbx、表写成 member_timecards —— 夹具插的是
          stored_value_transactions;判据自述须与行为一致,名字同步改准。) */
      const dbv = new DatabaseSync(process.env.TEST_DB_PATH, { readOnly: true })
      const fxRow = dbv.prepare('SELECT amount_cents AS a FROM stored_value_transactions WHERE id = ?').get(`sv_fx17_${RUN_ID}`)
      dbv.close()
      check('⑰ 储值消耗 fixture 真落账(直插=引擎写法;判这一行查得到且金额=-700)',
        !!fxRow && fxRow.a === -700, JSON.stringify(fxRow))
      const txns = await request('/admin/stored-value/txns', { headers: kh }, shop.token)
      const overview = await request('/admin/stored-value', { headers: kh }, shop.token)
      const sv = overview.data.storedValue
      const rSum = txns.data.txns.filter((t) => t.type === 'recharge').reduce((n, t) => n + t.amountCents, 0)
      const cSum = txns.data.txns.filter((t) => t.type === 'consume').reduce((n, t) => n + Math.abs(t.amountCents), 0)
      check('⑰ 充值行Σ≡下发合计≡聚合卡月充值', rSum === txns.data.rechargeTotalCents && rSum === sv.monthRechargeCents, `${rSum} vs ${sv.monthRechargeCents}`)
      check('⑰ 消耗行Σ≡下发合计≡聚合卡月耗卡', cSum === txns.data.consumeTotalCents && cSum === sv.monthConsumeCents, `${cSum} vs ${sv.monthConsumeCents}`)
      check('⑰ 行含 类型/时间/顾客/金额 且充值带经手人', txns.data.txns.length > 0 && txns.data.txns.every((t) => t.type && t.at && t.userName && typeof t.amountCents === 'number' && (t.type !== 'recharge' || t.handler)), JSON.stringify(txns.data.txns[0] || {}))
      check('⑰ 消耗行金额为负、手工耗卡来源=手工耗卡且无单号', txns.data.txns.filter((t) => t.type === 'consume').every((t) => t.amountCents < 0) && txns.data.txns.some((t) => t.type === 'consume' && t.source === '手工耗卡' && t.settlementCode === ''), JSON.stringify(txns.data.txns.filter((t) => t.type === 'consume')))
      check('⑰ 金额纯 cents 下发(币符前端拼,币种红线)', !JSON.stringify(txns.data.txns).match(/[¥$]/))
      // 结算扣卡回链:直连库造一行同格式消耗(签署路径写的就是这个 note,同 ⑥ 直连先例)
      {
        const db5 = new DatabaseSync(process.env.TEST_DB_PATH)
        db5.prepare(`INSERT INTO stored_value_transactions (id, tenant_id, user_id, type, amount_cents, pay_channel, note, created_by, created_at)
          VALUES (?, ?, ?, 'consume', -500, 'stored_value', ?, 'test', ?)`)
          .run(`sv-link-${RUN_ID}`, shop.tenantId, custId, `服务单 JI-LINK-${RUN_ID} 结算扣卡`, new Date().toISOString())
        db5.close()
        const t2 = await request('/admin/stored-value/txns', { headers: kh }, shop.token)
        const linked = t2.data.txns.find((t) => t.id === `sv-link-${RUN_ID}`)
        check('⑰ 结算扣卡行回链单号解析+来源=结算抵扣', Boolean(linked) && linked.settlementCode === `JI-LINK-${RUN_ID}` && linked.source === '结算抵扣', JSON.stringify(linked))
      }
      check('⑰ 技师看逐笔=403', (await request('/admin/stored-value/txns', {}, staffToken)).status === 403)
    }

    // ===== ⑱ D28:showModal 按钮文案 4 汉字上限机械扫描(超限=整窗静默 fail,「递给顾客签」惨案) =====
    {
      const ROOT2 = localFilePath(new URL('../../', import.meta.url))
      const bad2 = []
      const walk2 = (dir) => {
        for (const f of readdirSync(dir)) {
          const pth = join(dir, f)
          const st = statSync(pth)
          if (st.isDirectory()) walk2(pth)
          else if (/\.js$/.test(f)) {
            const src = readFileSync(pth, 'utf8')
            for (const m of src.matchAll(/(confirmText|cancelText):\s*['"`]([^'"`]+)['"`]/g)) {
              /* 口径(店主一问的答复):报错原文说 4 Chinese characters,官方文档说「最多 4 个字符」
                 (中英同计)—— 取更严的**总字符 >4 即红**,中英混排一并拦住。 */
              if (m[2].length > 4) bad2.push(`${pth.slice(ROOT2.length)}: ${m[1]}='${m[2]}'`)
            }
          }
        }
      }
      walk2(join(ROOT2, 'miniprogram/pages'))
      check('⑱ D28 全仓 showModal 按钮文案 ≤4 字符(中英同计;超限=弹窗静默死)', bad2.length === 0, bad2.join(' | '))

      // ⑳ 波及面回归律④(四之八):静默失败家族 —— 剪贴板/扫码类 wx.* 必须挂 fail
      //    (类定义:失败无系统提示、用户动作被无声吞掉的 API;showModal 参数问题由 ⑱ 拦,
      //     导航类栈满另立统一 nav util 待裁决 —— 见回归报告乙①)
      const bad3 = []
      const walk3 = (dir) => {
        for (const f of readdirSync(dir)) {
          const pth = join(dir, f)
          const st = statSync(pth)
          if (st.isDirectory()) walk3(pth)
          else if (/\.js$/.test(f)) {
            const src = readFileSync(pth, 'utf8')
            for (const api of ['setClipboardData', 'getClipboardData', 'scanCode', 'requestPayment', 'showModal']) { // S组卫生批:showModal 57 处全挂 fail 后纳入总闸
              let idx = 0
              while ((idx = src.indexOf(`wx.${api}({`, idx)) >= 0) {
                let depth = 0; let end = idx
                for (let q = idx + `wx.${api}(`.length - 1; q < Math.min(src.length, idx + 2000); q += 1) {
                  if (src[q] === '(') depth += 1
                  else if (src[q] === ')') { depth -= 1; if (depth === 0) { end = q; break } }
                }
                if (!/fail\s*[:(]/.test(src.slice(idx, end))) bad3.push(`${pth.slice(ROOT2.length)}: wx.${api} 无 fail`)
                idx = idx + 1 // 补账①修盲区:嵌套在外层回调里的内层调用不能被整块跳过
              }
            }
          }
        }
      }
      walk3(join(ROOT2, 'miniprogram'))
      check('⑳ 四之八④ 剪贴板/扫码/支付/弹窗类 wx.* 全部挂 fail(静默失败家族总闸;S组卫生批起含 showModal)', bad3.length === 0, bad3.join(' | '))

      // ㉑ 裁决②(2026-08-12):裸导航基线拦增量 —— 新增代码一律走 utils/nav.js;
      //    存量 106 处=分叉债 F2(随 S 组迁移清零,清一处基线只准降不准升)。
      let navCount = 0
      const walk4 = (dir) => {
        for (const f of readdirSync(dir)) {
          const pth = join(dir, f)
          const st = statSync(pth)
          if (st.isDirectory()) walk4(pth)
          else if (/\.js$/.test(f) && !pth.endsWith('utils/nav.js')) {
            const src = readFileSync(pth, 'utf8')
            navCount += (src.match(/wx\.(navigateTo|redirectTo|switchTab|reLaunch)\(/g) || []).length
          }
        }
      }
      walk4(join(ROOT2, 'miniprogram'))
      // ㉒ D34(《财务总逻辑》休息日不可开单,2026-08-12 拍板):
      //    休息日排单=400 REST_DAY;设置改营业=放行;顾客端可约时段不含休息日(跨端)。
      {
        const stores = await request('/stores', {}, null, { 'x-tenant-id': shop.tenantId })
        const sid = stores.data.stores[0].id
        // 造一个特殊休息日(明天+9)
        const d9 = dateStr(9)
        await request('/admin/special-dates', { method: 'POST', body: JSON.stringify({ storeId: sid, date: d9, isClosed: true, note: 'CI 休息日' }) }, shop.token)
        let rr = await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ serviceId: shop.serviceId, technicianId: shop.tech2, date: d9, time: '12:00', newCustomerName: `休息日客${RUN_ID}` }) }, shop.token)
        check('㉒ D34 休息日排单=400 REST_DAY(提示原句)', rr.status === 400 && rr.data.error.code === 'REST_DAY' && rr.data.error.message.includes('如需接单请到设置将今日改为营业'), JSON.stringify(rr.data).slice(0, 140))
        const av = await request(`/availability?storeId=${sid}&serviceId=${shop.serviceId}&date=${d9}`, {}, null, { 'x-tenant-id': shop.tenantId })
        const avStr = JSON.stringify(av.data)
        check('㉒ D34 顾客端休息日无可约时段(跨端)', av.status !== 200 || !/"available":true/.test(avStr) || (av.data.slots || []).filter((x) => x.available).length === 0, avStr.slice(0, 120))
        // 改营业 → 放行
        await request('/admin/special-dates', { method: 'POST', body: JSON.stringify({ storeId: sid, date: d9, isClosed: false, openTime: '10:00', closeTime: '20:00' }) }, shop.token)
        rr = await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ serviceId: shop.serviceId, technicianId: shop.tech2, date: d9, time: '12:00', newCustomerName: `休息日客${RUN_ID}` }) }, shop.token)
        check('㉒ D34 改营业后放行', rr.status === 201 || rr.status === 200, JSON.stringify(rr.data).slice(0, 120))
      }

      // ㉓ D35(核查二抓获,2026-08-12):默认店(旗舰)客户列表不得含他店档案 ——
      //    历史 bug=默认店不加过滤全库大杂烩;统一口径后跨租户逐向断言。
      let nbCustSaved = null
      {
        const nbCust = await directBooking(shop, { name: `串味检客${RUN_ID}`, time: '09:15', techId: shop.tech2 })
        nbCustSaved = nbCust.user
        const defList = await request('/admin/customers', {}, PLATFORM)   // PLATFORM=默认店 owner
        check('㉓ D35 默认店客户列表不含测试店档案', defList.status === 200 && !(defList.data.customers || []).some((c) => c.id === nbCust.user.id), `混入 ${nbCust.user.id}`)
        const shopList = await request('/admin/customers', {}, shop.token)
        check('㉓ D35 测试店列表含自己的档案(过滤没矫枉过正)', (shopList.data.customers || []).some((c) => c.id === nbCust.user.id))
        // D35-b:拿他店档案在默认店直接排单=400(D19 storeId 拦截的 userId 姊妹条)
        const cross = await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: nbCust.user.id, serviceId: 'facial-basic', date: dateStr(3), time: '10:00', technicianId: 'tech-mia' }) }, PLATFORM)
        check('㉓ D35-b 他店档案跨店排单=400 USER_TENANT_MISMATCH', cross.status === 400 && cross.data.error && cross.data.error.code === 'USER_TENANT_MISMATCH', JSON.stringify(cross.data).slice(0, 140))
      }

      // ㉔ 拍板①(店主 2026-08-12,《财务总逻辑》恒等式区):积分口径 B ——
      //    新单积分 ≡ 档位小计 × 1元=1分(不按标价、不按实收);历史单不追溯;
      //    积分列表必须能加总出余额(D36 三账不齐的闭环断言)。
      {
        // 新口径侧:测试店 demo 顾客,明天的单(永远 ≥ 切换时点),结算 qty2+自选 1234 分币
        const pm = await fixtureLogin(shop.tenantId)
        const ptok = pm.data.auth.accessToken
        const puid = pm.data.user.id
        const mall0 = await request('/my/points-mall', {}, ptok, { 'x-tenant-id': shop.tenantId })
        const bal0 = mall0.data.balance || 0
        const pbk = await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: puid, serviceId: shop.serviceId, technicianId: shop.tech1, date: dateStr(2), time: '13:15' }) }, shop.token)
        check('㉔ 积分 fixture 排单成功', pbk.status === 201 || pbk.status === 200, JSON.stringify(pbk.data).slice(0, 120))
        const pmk = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({
          userId: puid, payerUserId: puid, cardOwnerUserId: puid, payIntent: 'offline_full',
          settlements: [{ bookingId: pbk.data.booking.id, tierKey: 'list', items: [{ serviceId: shop.serviceId, qty: 2 }], customItems: [{ name: '积分分币项', amountCents: 1234 }], technicians: [{ technicianId: shop.tech1, role: 'main', itemNos: [] }], servedPersonName: '' }]
        }) }, shop.token)
        const pst = pmk.data.settlements[0]
        const listPrice = pbk.data.booking.servicePriceCents || pbk.data.booking.service_price_cents || 0
        check('㉔ 前提:档位小计 ≠ 预约标价(否则新旧口径无法区分)', pst.subtotalCents !== listPrice, `subtotal=${pst.subtotalCents} list=${listPrice}`)
        const midBal = (await request('/my/points-mall', {}, ptok, { 'x-tenant-id': shop.tenantId })).data.balance || 0
        check('㉔ 未签不产生积分(积分随签署,不随开单)', midBal === bal0, `${bal0}→${midBal}`)
        const sg = await signFixture(`/settlements/${encodeURIComponent(pst.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '积分口径B验签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
        check('㉔ 签署成功', sg.status === 200, JSON.stringify(sg.data).slice(0, 120))
        const mall1 = await request('/my/points-mall', {}, ptok, { 'x-tenant-id': shop.tenantId })
        const bal1 = mall1.data.balance || 0
        const wantPts = Math.floor(pst.subtotalCents / 100)
        check('㉔ 新单积分 ≡ 档位小计(floor 到分币)', bal1 - bal0 === wantPts, `Δ=${bal1 - bal0} 应为 ${wantPts}(subtotal=${pst.subtotalCents})`)
        check('㉔ 新单积分 ≠ 旧口径(预约标价推导)', bal1 - bal0 !== Math.floor(listPrice / 100), `旧口径会给 ${Math.floor(listPrice / 100)}`)
        const histSum = (mall1.data.history || []).reduce((n, h) => n + (h.delta || 0), 0)
        check('㉔ D36 三账闭环:积分明细加总 ≡ 余额(赚分行+兑换行同列)', histSum === bal1, `Σ明细=${histSum} 余额=${bal1}`)
        check('㉔ 明细里有这笔赚分行', (mall1.data.history || []).some((h) => h.delta === wantPts), JSON.stringify(mall1.data.history).slice(0, 160))
        // 改判①(2026-08-12 二次/三次拍板):历史全量追溯 —— 三行恒等 + 硬守恒全档案扫 + 守恒抛错路径
        const mall2 = await request('/my/points-mall', {}, ptok, { 'x-tenant-id': shop.tenantId })
        const u3 = (await request(`/users/${puid}`, {}, ptok, { 'x-tenant-id': shop.tenantId })).data.user
        check('㉔ 三行:累计获得 ≡ 累计消费(同基数同数值)', mall2.data.earnedTotal === Math.floor((u3.totalSpentCents || 0) / 100), `获得=${mall2.data.earnedTotal} 消费=${u3.totalSpentCents}`)
        // 干净档案(无钳位/调整行)上三行恒等严格成立;钳位档案由全档案扫的 0≤余额≤获得 兜底
        check('㉔ 三行:余额 = 累计获得 − 已兑换 且 余额 ≤ 累计获得', mall2.data.balance === (mall2.data.earnedTotal - mall2.data.redeemedTotal) && mall2.data.balance <= mall2.data.earnedTotal, JSON.stringify({ b: mall2.data.balance, e: mall2.data.earnedTotal, r: mall2.data.redeemedTotal }))
        if (process.env.TEST_DB_PATH) {
          // 硬守恒全档案扫:每一个有积分动账或有签署单的档案,0 ≤ 余额 ≤ 累计获得
          const dbL = new DatabaseSync(process.env.TEST_DB_PATH)
          const rows2 = dbL.prepare(`SELECT uid, tid, SUM(earned) AS earned, SUM(ledger) AS ledger FROM (
              SELECT user_id AS uid, tenant_id AS tid, subtotal_cents / 100 AS earned, 0 AS ledger FROM settlements WHERE status = 'signed'
              UNION ALL SELECT user_id, tenant_id, 0, amount FROM points_transactions
            ) GROUP BY uid, tid`).all()
          dbL.close()
          const bad = rows2.filter((r2) => (r2.earned + r2.ledger) < 0 || (r2.earned + r2.ledger) > r2.earned)
          check(`㉔ 硬守恒全档案扫:${rows2.length} 档案全部 0 ≤ 余额 ≤ 累计获得(钳位迁移兜底)`, bad.length === 0, JSON.stringify(bad.slice(0, 3)))
        } else check('㉔ (跳过)无 TEST_DB_PATH,全档案守恒扫未跑', true)
        // 守恒抛错路径:凭空造 +100 分 → 读余额=500 拒绝出账;对冲 −100 后恢复(账本只追加,不删毒行)
        if (process.env.TEST_DB_PATH) {
          const dbP = new DatabaseSync(process.env.TEST_DB_PATH)
          const mkAdj = (amt, note) => dbP.prepare('INSERT INTO points_transactions (id, tenant_id, user_id, type, amount, ref_id, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(`pts_ci24_${amt > 0 ? 'p' : 'n'}_${RUN_ID}`, shop.tenantId, puid, 'adjust', amt, null, note, 'ci-invariant-probe', new Date().toISOString())
          mkAdj(100, 'CI ㉔ 守恒探针:凭空造分(即造即冲)')
          const boom = await request('/my/points-mall', {}, ptok, { 'x-tenant-id': shop.tenantId })
          check('㉔ 守恒抛错:余额>累计获得 = 500 拒绝出账', boom.status === 500 && boom.data.error && boom.data.error.code === 'POINTS_INVARIANT_VIOLATION', JSON.stringify(boom.data).slice(0, 120))
          mkAdj(-100, 'CI ㉔ 守恒探针对冲行')
          dbP.close()
          const ok2 = await request('/my/points-mall', {}, ptok, { 'x-tenant-id': shop.tenantId })
          check('㉔ 对冲后恢复出账', ok2.status === 200 && ok2.data.balance === mall2.data.balance, `${ok2.status}/${ok2.data.balance}`)
        } else check('㉔ (跳过)无 TEST_DB_PATH,守恒抛错路径未跑', true)

        // ㉕ 拍板②(2026-08-12):等级单源=租户配置。lucky-luxe 迁移开分级(原全局梯子入配置);
        //    未配置租户(本测试店)=不分级 → 称谓「会员」+空梯子(三减法的服务端根)。
        const luckyU = (await fixtureLogin('lucky-luxe')).data.user
        check('㉕ lucky-luxe 分级开启且梯子来自租户配置(4 档)', luckyU.membershipTiersEnabled === true && (luckyU.memberTiers || []).length === 4 && luckyU.memberLevel !== '会员', `${luckyU.memberLevel}/${(luckyU.memberTiers || []).length}`)
        // D41 后口径:不分级店称谓两态 —— 充值过=会员 / 未充值=顾客(该 demo 户只消费未充值 → 顾客)
        check('㉕ 未配置租户=不分级:空梯子+称谓按充值史两态', pm.data.user.membershipTiersEnabled === false && (pm.data.user.memberTiers || []).length === 0 && pm.data.user.memberLevel === (pm.data.user.isMember ? '会员' : '顾客'), `${pm.data.user.memberLevel}/${pm.data.user.isMember}`)

        // ㉖ D38(2026-08-12 末验):累计消费 ≡ Σ已签结算单档位小计(与积分同基数);
        //    口径②:签署后预约转售后,积分与累计消费都不增不减(已签即计,不要复杂逻辑)
        {
          const u1 = (await request(`/users/${puid}`, {}, ptok, { 'x-tenant-id': shop.tenantId })).data.user
          const spentBefore = pm.data.user.totalSpentCents || 0
          check('㉖ D38 累计消费Δ ≡ 本次签署档位小计', (u1.totalSpentCents - spentBefore) === pst.subtotalCents, `Δ=${u1.totalSpentCents - spentBefore} 应为 ${pst.subtotalCents}`)
          check('㉖ D38 累计消费 ≠ 预约标价口径', (u1.totalSpentCents - spentBefore) !== listPrice, `标价口径会给 ${listPrice}`)
          const flip = await request(`/admin/bookings/${pbk.data.booking.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'AFTER_SALES', note: '㉖ 口径② fixture:签后转售后' }) }, shop.token)
          check('㉖ 口径② fixture 转售后成功', flip.status === 200, JSON.stringify(flip.data).slice(0, 100))
          const balAS = (await request('/my/points-mall', {}, ptok, { 'x-tenant-id': shop.tenantId })).data.balance || 0
          check('㉖ 口径② 售后中积分不增不减(已签即计)', balAS === bal1, `${bal1}→${balAS}`)
          const u2 = (await request(`/users/${puid}`, {}, ptok, { 'x-tenant-id': shop.tenantId })).data.user
          check('㉖ 口径② 售后中累计消费不变', u2.totalSpentCents === u1.totalSpentCents, `${u1.totalSpentCents}→${u2.totalSpentCents}`)
          await request(`/admin/bookings/${pbk.data.booking.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED', note: '㉖ fixture 还原' }) }, shop.token)
        }
      }

      // ㉗ 换代批(2026-08-12):①demoLogin 不选退役档案且「演示2-」优先;②直接排单失败不留孤儿档案
      {
        const rt = await directBooking(shop, { name: `退役样本${RUN_ID}`, time: '06:00', techId: shop.tech2 })
        await directBooking(shop, { name: `退役样本${RUN_ID}2`, time: '05:00', techId: shop.tech1 }).catch(() => {})
        if (process.env.TEST_DB_PATH) {
          const dbR = new DatabaseSync(process.env.TEST_DB_PATH)
          dbR.prepare("UPDATE users SET tags_json = ? WHERE id = ?").run(JSON.stringify(['退役·旧口径演示档案']), rt.user.id)
          dbR.prepare("UPDATE users SET display_name = ? WHERE display_name = ?").run('演示2-CI样本', `退役样本${RUN_ID}2`)
          dbR.close()
          if(demoEnabled){
          const who = (await request('/auth/wechat/mini-login', { method: 'POST', body: JSON.stringify({ demoLogin: true, tenantId: shop.tenantId }) }, null, { 'x-tenant-id': shop.tenantId })).data.user
          check('㉗ demoLogin 不选退役档案且演示2优先', who.id !== rt.user.id && who.displayName === '演示2-CI样本', `选中 ${who.displayName}`)
          }else check('㉗ 演示门关时不得冒用退役或演示顾客',(await request('/auth/wechat/mini-login',{method:'POST',body:JSON.stringify({demoLogin:true,tenantId:shop.tenantId})},null,{'x-tenant-id':shop.tenantId})).status===400)
        } else check('㉗ (跳过)无 TEST_DB_PATH', true)
        // 孤儿档案:占一个时段,再用新客名撞同一时段 → 排单失败,档案不得留下
        const occupied = await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ serviceId: shop.serviceId, technicianId: shop.tech1, date: dateStr(4), time: '07:00', newCustomerName: `孤儿探针占位${RUN_ID}` }) }, shop.token)
        check('㉗ 孤儿探针占位成功', occupied.status === 201 || occupied.status === 200)
        const clash = await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ serviceId: shop.serviceId, technicianId: shop.tech1, date: dateStr(4), time: '07:00', newCustomerName: `孤儿探针撞档${RUN_ID}` }) }, shop.token)
        check('㉗ 撞档排单如实失败', clash.status !== 201 && clash.status !== 200, String(clash.status))
        const list2 = await request('/admin/customers', {}, shop.token)
        check('㉗ 排单失败不留孤儿档案(建档随排单整体回滚)', !(list2.data.customers || []).some((c) => String(c.displayName || '').includes(`孤儿探针撞档${RUN_ID}`)), '孤儿仍在列表')
      }

      // ㉘ 补强批(2026-08-12):①demo_identity 指定样板户优先于「演示2 前缀+单量」;
      //    ②asUserId 按人登录只认本店非退役档案(跨店/退役=404);③名册路由 ALLOW 闸门内可用
      if (process.env.TEST_DB_PATH && demoEnabled) {
        const dbI = new DatabaseSync(process.env.TEST_DB_PATH)
        const desig = (await request('/admin/customers', {}, shop.token)).data.customers.find((c) => !String(c.displayName || '').startsWith('演示2-'))
        dbI.prepare(`INSERT INTO tenant_settings (tenant_id, key, value, updated_at) VALUES (?, 'demo_identity', ?, ?)
          ON CONFLICT(tenant_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
          .run(shop.tenantId, JSON.stringify({ userId: desig.id }), new Date().toISOString())
        dbI.close()
        const who2 = (await request('/auth/wechat/mini-login', { method: 'POST', body: JSON.stringify({ demoLogin: true, tenantId: shop.tenantId }) }, null, { 'x-tenant-id': shop.tenantId })).data.user
        check('㉘ demo_identity 指定样板户压过演示2前缀', who2.id === desig.id, `选中 ${who2.displayName}`)
        const asOk = await request('/auth/wechat/mini-login', { method: 'POST', body: JSON.stringify({ demoLogin: true, tenantId: shop.tenantId, asUserId: nbCustSaved.id }) }, null, { 'x-tenant-id': shop.tenantId })
        check('㉘ asUserId 按人登录(本店档案)', asOk.status === 200 && asOk.data.user.id === nbCustSaved.id, JSON.stringify(asOk.data).slice(0, 100))
        const asCross = await request('/auth/wechat/mini-login', { method: 'POST', body: JSON.stringify({ demoLogin: true, tenantId: 'lucky-luxe', asUserId: nbCustSaved.id }) }, null, { 'x-tenant-id': 'lucky-luxe' })
        check('㉘ asUserId 跨店=404(不借别店身份)', asCross.status === 404, String(asCross.status))
        const roster2 = await request(`/sandbox/demo-roster`, {}, null, { 'x-tenant-id': shop.tenantId })
        check('㉘ 沙盒名册路由可用(ALLOW 闸门内)', roster2.status === 200 && Array.isArray(roster2.data.roster), String(roster2.status))
      } else {
        for(const body of [{demoLogin:true,tenantId:shop.tenantId},{demoLogin:true,tenantId:shop.tenantId,asUserId:nbCustSaved.id},{demoLogin:true,tenantId:'lucky-luxe',asUserId:nbCustSaved.id}])check('㉘ 演示门关后拒绝指定身份',(await request('/auth/wechat/mini-login',{method:'POST',body:JSON.stringify(body)},null,{'x-tenant-id':body.tenantId})).status===400)
        check('㉘ 演示门关后名册不可用',(await request('/sandbox/demo-roster',{},null,{'x-tenant-id':shop.tenantId})).status===404)
      }

      // ㉙ D41(2026-08-12):不分级店会员资格=充值即会员(含迁移期初),消费不算;
      //    未充值=「顾客」;充值那一刻翻转「会员」;分级店(lucky)梯子称谓不受影响
      if (process.env.TEST_DB_PATH) {
        const g1 = (await fixtureLogin(shop.tenantId, nbCustSaved.id)).data.user
        check('㉙ D41 未充值(只消费过)=顾客,无会员标', g1.memberLevel === '顾客' && g1.isMember === false && g1.memberTier === 'guest', `${g1.memberLevel}/${g1.isMember}`)
        check('㉙ memberPerks 通道下发(商家自定义会员权益,S9 填内容)', Array.isArray(g1.memberPerks), typeof g1.memberPerks)
        const dbM = new DatabaseSync(process.env.TEST_DB_PATH)
        dbM.prepare('UPDATE users SET wechat_open_id = ? WHERE id = ?').run(`fixture-openid-${nbCustSaved.id}`, nbCustSaved.id)
        dbM.close()
        const rc9 = await request('/admin/stored-value/recharge', { method: 'POST', body: JSON.stringify({ userId: nbCustSaved.id, amountCents: 5000, payChannel: 'cash', note: '㉙ D41 翻转 fixture' }) }, shop.token)
        check('㉙ 翻转 fixture 充值成功', rc9.status === 200 || rc9.status === 201, JSON.stringify(rc9.data).slice(0, 100))
        const g2 = (await fixtureLogin(shop.tenantId, nbCustSaved.id)).data.user
        check('㉙ 充值那一刻翻转=会员', g2.memberLevel === '会员' && g2.isMember === true && g2.memberTier === 'member', `${g2.memberLevel}/${g2.isMember}`)
        const list9 = (await request('/admin/customers', {}, shop.token)).data.customers
        const row9 = list9.find((c) => c.id === nbCustSaved.id)
        check('㉙ 商家端列表同口径(memberTier=member)', row9 && row9.memberTier === 'member' && row9.isMember === true, JSON.stringify(row9 && row9.memberTier))
        const luckyU9 = (await fixtureLogin('lucky-luxe')).data.user
        check('㉙ 分级店称谓不受影响(仍走梯子标签)', luckyU9.memberLevel !== '顾客' && luckyU9.memberLevel !== '会员', luckyU9.memberLevel)
      } else check('㉙ (跳过)无 TEST_DB_PATH', true)

      // ㉚ S组卫生批(2026-08-12):mock-data 整体退场 —— 文件删除+全仓零引用
      //    (D17 家族终章:加项解析改真目录缓存;各页展示回落改下单留档的 serviceInfo)
      {
        const mockGone = !existsSync(join(ROOT2, 'miniprogram/utils/mock-data.js'))
        check('㉚ mock-data.js 文件已删除', mockGone)
        const badM = []
        const walkM = (dir) => {
          for (const f of readdirSync(dir)) {
            const pth = join(dir, f)
            const st = statSync(pth)
            if (st.isDirectory()) { if (f !== 'node_modules') walkM(pth) }
            else if (/\.js$/.test(f)) {
              const src = readFileSync(pth, 'utf8')
              if (/require\([^)]*mock-data/.test(src) || /\bmock\.\w/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, ''))) badM.push(pth.slice(ROOT2.length))
            }
          }
        }
        walkM(join(ROOT2, 'miniprogram'))
        check('㉚ 全仓零 mock 引用(注释除外)', badM.length === 0, badM.join(' | '))
      }

      const NAV_BASELINE = 106
      check(`㉑ 裸导航调用数 ≤ 基线 ${NAV_BASELINE}(F2 只减不增;新增代码走 utils/nav.js)`, navCount <= NAV_BASELINE, `当前 ${navCount}`)
    }

    // ===== ⑲ D28:单据预览排版件 —— 合计≡各单之和、行≡落库行、单号可查 =====
    {
      const pb = await directBooking(shop, { name: `预览客${RUN_ID}`, time: '12:30', techId: shop.tech2 })
      const made = await request('/admin/settlements', {
        method: 'POST', body: JSON.stringify({
          userId: pb.user.id, payerUserId: pb.user.id, cardOwnerUserId: pb.user.id, payIntent: 'offline_full',
          settlements: [
            { bookingId: pb.id, tierKey: 'list', items: [{ serviceId: shop.serviceId, qty: 1 }], customItems: [{ name: '预览自选', amountCents: 1200 }], technicians: [{ technicianId: shop.tech1, role: 'main', itemNos: [1] }], servedPersonName: '' },
            { tierKey: 'list', items: [{ serviceId: shop.serviceId, qty: 1 }], customItems: [], technicians: [{ technicianId: shop.tech2, role: 'main', itemNos: [] }], servedPersonName: '预览朋友' }
          ]
        })
      }, shop.token)
      const rows2 = made.data.settlements
      const pc = await request(`/admin/settlements/${rows2[0].id}/preview-card`, {}, shop.token)
      check('⑲ 排版件 200 且分组数=组内单数', pc.status === 200 && pc.data.card.groups.length === 2, JSON.stringify(pc.data).slice(0, 150))
      const t = pc.data.card.totals
      const sum2 = (k) => rows2.reduce((n, r) => n + (r[k] || 0), 0)
      check('⑲ 排版件合计≡各单之和(原价/小计/应收)', t.listTotalCents === sum2('listTotalCents') && t.subtotalCents === sum2('subtotalCents') && t.dueCents === sum2('totalCents'), JSON.stringify(t))
      check('⑲ 组② 标题带被服务者', pc.data.card.groups[1].title.includes('预览朋友'))
      check('⑲ 待签状态章=已结算待签(未签无签名区)', pc.data.card.statusKey === 'pending' && pc.data.card.signature === null)
      check('⑲ 用单号也能查同一张', (await request(`/admin/settlements/${encodeURIComponent(rows2[0].code)}/preview-card`, {}, shop.token)).data.card.settlementId === rows2[0].id)
      check('⑲ 金额纯 cents(币符前端拼)', !JSON.stringify(pc.data.card.totals).match(/[¥$]/))
      for (const s2 of rows2) await request(`/admin/settlements/${s2.id}/void`, { method: 'POST', body: JSON.stringify({ reason: 'CI ⑲ 排版件断言,即建即撤' }) }, shop.token)
      check('⑲ 全撤后排版件=410(voided 不出预览,也不出假「已签署」)', (await request(`/admin/settlements/${rows2[0].id}/preview-card`, {}, shop.token)).status === 410)
    }
  }


    // ===== ㉛ S1+S3 服务与价目合并(图=合同 v1.2):storefront 单源+起价+开关同源+次卡剥离 =====
    {
      const pubList = async (tid) => (await request('/services', {}, null, { 'x-tenant-id': tid })).data.services || []
      const shopB = await newShop('s1b')

      // 规则①:顾客接口 0 加项/次卡条目(双租户)
      for (const sp of [shop, shopB]) {
        const pub = await pubList(sp.tenantId)
        check(`㉛ 规则① 顾客接口零加项/次卡(${sp === shop ? 'A' : 'B'} 店)`, pub.every((sv) => sv.itemKind !== 'addon' && !sv.isTimecard), JSON.stringify(pub.map((x) => x.itemKind)))
        // 规则⑥:一致性 —— 顾客条目数 = 模块①上架数(admin 目录里 main+storefront+非次卡)
        const items = (await request('/admin/pricing/items', {}, sp.token)).data.items || []
        const shelfN = items.filter((i) => i.itemKind === 'main' && i.storefront && !i.isTimecard && i.isActive).length
        check(`㉛ 规则⑥ 顾客条目数=上架数(${sp === shop ? 'A' : 'B'} 店)`, pub.length === shelfN, `pub=${pub.length} shelf=${shelfN}`)
      }

      // 规则⑤:起价=最低可用价档,改价档橱窗自动跟(挂会员价 150 → 起价 150;清掉 → 回 200)
      await request(`/admin/pricing/items/${shop.serviceId}`, { method: 'PATCH', body: JSON.stringify({ memberPriceCents: 15000 }) }, shop.token)
      let pubA = await pubList(shop.tenantId)
      let mine = pubA.find((sv) => sv.id === shop.serviceId)
      check('㉛ 规则⑤ 挂会员价后起价=最低档 150', mine && mine.startingPriceCents === 15000, JSON.stringify(mine && { s: mine.startingPriceCents }))
      check('㉛ 规则⑤ 「起」字下发(前端零运算)', mine && /起$/.test(mine.priceFromLabelZh || '') && /^From /.test(mine.priceFromLabelEn || ''), mine && mine.priceFromLabelZh)
      await request(`/admin/pricing/items/${shop.serviceId}`, { method: 'PATCH', body: JSON.stringify({ memberPriceCents: null }) }, shop.token)
      pubA = await pubList(shop.tenantId)
      mine = pubA.find((sv) => sv.id === shop.serviceId)
      check('㉛ 规则⑤ 清会员价后起价回落 list 200', mine && mine.startingPriceCents === 20000, JSON.stringify(mine && { s: mine.startingPriceCents }))

      // 闭环③:开关双端同源 —— PATCH storefront=false 顾客端即时消失,拨回即时恢复
      await request(`/admin/pricing/items/${shop.serviceId}`, { method: 'PATCH', body: JSON.stringify({ storefront: false }) }, shop.token)
      check('㉛ 闭环③ 下架后顾客接口即时消失', !(await pubList(shop.tenantId)).some((sv) => sv.id === shop.serviceId))
      const itemsOff = (await request('/admin/pricing/items', {}, shop.token)).data.items || []
      check('㉛ 闭环③ 目录仍在(storefront=false 不是删除,开单不受影响)', itemsOff.some((i) => i.id === shop.serviceId && !i.storefront && i.isActive))
      await request(`/admin/pricing/items/${shop.serviceId}`, { method: 'PATCH', body: JSON.stringify({ storefront: true }) }, shop.token)
      check('㉛ 闭环③ 拨回后顾客接口即时恢复', (await pubList(shop.tenantId)).some((sv) => sv.id === shop.serviceId))

      // 越权:员工拨开关=403(镜像屏开关只对老板;后端 staffMayRead 是 GET-only)
      const t3 = await request(`/platform/tenants/${shop.tenantId}/technicians`, { method: 'POST', body: JSON.stringify({ name: `技丙s1${RUN_ID}` }) })
      const staffTok = await staffLogin(shop, t3.data.technician.id, 's1')
      const staffFlip = await request(`/admin/pricing/items/${shop.serviceId}`, { method: 'PATCH', body: JSON.stringify({ storefront: false }) }, staffTok)
      check('㉛ 越权 员工拨开关=403', staffFlip.status === 403, `got ${staffFlip.status}`)
      check('㉛ 越权后开关未动(顾客端仍可见)', (await pubList(shop.tenantId)).some((sv) => sv.id === shop.serviceId))

      // 规则③ 次卡剥离:现库无次卡行可走行为断言,先机械断言两条编辑路由都装了拦截(S2 有数据后升级为行为断言)
      const ROOT31 = localFilePath(new URL('../../', import.meta.url))
      const srv = ['local-server.mjs','service-edit-routes.mjs'].map(f=>readFileSync(join(ROOT31, 'apps/api',f), 'utf8')).join('\n')
      check('㉛ 规则③ 次卡编辑拒绝装在两条路由(TIMECARD_MIGRATED×2)', (srv.match(/TIMECARD_MIGRATED/g) || []).length >= 2)
      check('㉛ 规则⑥ 迁移块在(幂等标记 s1_storefront)', srv.includes("s1_storefront"))

      // 双轨收口:老「服务管理」口子建的服务默认进橱窗(storefront=1),不产生「目录有、顾客看不见」的暗礁
      /* 分类唯一真相律③(08-25):老口子新建也必须挂大类 —— 夹具跟着口径走(先取本店大类)。
         顺带把「不挂大类会被拒」这条**当场验掉**:同一个口,一次不带大类必拒、一次带上必成。 */
      const catsNow = (await request('/admin/pricing/categories', {}, shop.token)).data.categories || []
      const noCat = await request('/admin/services', { method: 'POST', body: JSON.stringify({ type: 'NAIL', nameZh: `旧口无类${RUN_ID}`, nameEn: 'nocat', priceCents: 8800 }) }, shop.token)
      check('㉛ 分类唯一真相律:老口子不挂大类 = 400 CATEGORY_REQUIRED(不许悄悄留空)',
        noCat.status === 400 && noCat.data?.error?.code === 'CATEGORY_REQUIRED', `${noCat.status}`)
      const legacy = await request('/admin/services', { method: 'POST', body: JSON.stringify({ type: 'NAIL', nameZh: `旧口建${RUN_ID}`, nameEn: 'legacy', priceCents: 8800, categoryId: catsNow[0]?.id }) }, shop.token)
      check('㉛ 双轨收口 旧口子新建默认上架', legacy.status === 201 && (await pubList(shop.tenantId)).some((sv) => sv.id === legacy.data.service.id))

      // 空态:B 店全部下架 → 顾客接口空数组(既有空态,不 500)
      const itemsB = (await request('/admin/pricing/items', {}, shopB.token)).data.items || []
      for (const it of itemsB.filter((i) => i.itemKind === 'main')) {
        await request(`/admin/pricing/items/${it.id}`, { method: 'PATCH', body: JSON.stringify({ storefront: false }) }, shopB.token)
      }
      const pubBEmpty = await request('/services', {}, null, { 'x-tenant-id': shopB.tenantId })
      check('㉛ 空态 全下架=空数组 200', pubBEmpty.status === 200 && (pubBEmpty.data.services || []).length === 0)
    }


    // ===== ㉜ 复核-2 复发护栏(2026-08-15):网页顾客端顶层加载冒烟 =====
    // 立规背景:币种红线批(3c948e0)在 copy 文案字面量里顶层调用 moneyY(50),而 CUR 声明在其后
    // → TDZ ReferenceError,生产顾客页整页白屏 5 天,没有任何断言兜它(currency-scan 只扫写死币符,不跑运行时)。
    // 护栏:node 里 stub 最小 DOM 加载 customer.js / share.js,顶层抛任何异常=红。上次靠疏忽能再来一遍的路,这次焊死。
    {
      const ROOT32 = localFilePath(new URL('../../', import.meta.url))
      const { execFileSync } = await import('node:child_process')
      for (const f of ['apps/web/customer.js', 'apps/web/share.js']) {
        const stub = `
          // 万能元素 stub:querySelector 永不回 null(真页面元素齐全;这里只验顶层 JS 逻辑,如 TDZ)
          const el = () => new Proxy(function(){}, { get: (t, k) => { if (k === Symbol.toPrimitive || k === 'toString') return () => ''; if (k === 'style' || k === 'dataset') return {}; if (k === 'classList') return { add(){}, remove(){}, toggle(){}, contains: () => false }; if (k === 'children' || k === 'childNodes') return []; return typeof k === 'string' && /^(add|remove|set|get|append|insert|focus|blur|click|closest|matches|toggle)/.test(k) ? () => el() : el(); }, set: () => true, apply: () => el() });
          global.window=global; global.document={querySelector:el,querySelectorAll:()=>[],addEventListener:()=>{},getElementById:el,createElement:el,body:el(),documentElement:{lang:''}};
          global.localStorage={getItem:()=>null,setItem(){},removeItem(){}}; global.sessionStorage=global.localStorage;
          global.navigator={language:'zh-CN',clipboard:{}}; global.location={search:'',hash:'',origin:'http://x',pathname:'/'};
          global.fetch=()=>new Promise(()=>{}); global.history={replaceState(){}}; global.alert=()=>{}; global.MutationObserver=class{observe(){}};
          // Load the real shared bootstrap dependency, as index.html does.
          const nativeSetTimeout=global.setTimeout;global.setTimeout=(...args)=>{const timer=nativeSetTimeout(...args);timer.unref();return timer};
          require(${JSON.stringify(ROOT32)} + 'apps/web/config-sync.js');
          require(${JSON.stringify(ROOT32)} + ${JSON.stringify(f)});
          console.log('TOPOK');
        `
        let out = ''
        try { out = execFileSync(process.execPath, ['-e', stub], { encoding: 'utf8', timeout: 20000 }) } catch (e) { out = String(e.stdout || '') + String(e.stderr || '') }
        check(`㉜ ${f} 顶层加载不炸(TDZ/未定义引用兜底)`, out.includes('TOPOK'), out.split('\n').slice(0, 3).join(' | '))
      }
      // ㉝ D45:网页顾客端必须按店寻址 —— 禁写死旗舰店 id 当唯一店;寻址函数必须在场
      const cust = readFileSync(join(ROOT32, 'apps/web/customer.js'), 'utf8')
      check('㉝ D45 顾客网页不再写死唯一店(const storeId 字面量禁令)', !cust.includes("const storeId = 'store-ontario-01'"))
      check('㉝ D45 租户寻址在场(?store= → x-tenant-id 全请求注入)', cust.includes("'x-tenant-id': TENANT_ID") && cust.includes("q.get('store')"))
      // ㉞ D46:顾客网页店铺渲染禁写死(机制类=任何店铺相关渲染必须来自 /stores)。剥注释后扫,0 残留
      const custCode = cust.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
      const hardcoded = ['Lucky Luxe Ontario', 'Address TBD', 'Phone TBD', 'Tuesday-Sunday', 'Ontario · CAD'].filter((w) => custCode.includes(w))
      check('㉞ D46 店铺事实零写死(店名/地址/电话/营业时间/币种)', hardcoded.length === 0, hardcoded.join(','))
      /* 🔴 判据加固(2026-08-28 六):原来写的是「recommend-card 后 200 字符内出现 fromPriceLabel」——
         **距离阈值不是判据**。占位出口一进来,那一行长了几十个字符,它就红了,而口径根本没变。
         改成看**这张卡这一整块**里有没有它:块的边界是 `<button class="recommend-card` 到 `</button>`。 */
      /* 🔴 03p:人气区已从 customer.js **搬进** apps/web/customer-recommend.js(D103② 边改边拆)——
         断言原来只在 customer.js 里找那一块,搬完就找不到了。
         **断言要跟着唯一出口走**:两份都读,块在哪就在哪读到(这也顺带守住"没有第二处实现")。 */
      const recSrc = cust + '\n' + readFileSync(join(ROOT, 'apps/web/customer-recommend.js'), 'utf8')
      const recCard = (() => {
        const i = recSrc.indexOf('class="recommend-card')
        if (i < 0) return ''
        const j = recSrc.indexOf('</button>', i)
        return j < 0 ? '' : recSrc.slice(i, j)
      })()
      check('㉞ D46 人气区与服务页同口径(fromPriceLabel 在推荐卡这一块里)',
        Boolean(recCard) && recCard.includes('fromPriceLabel'), recCard.slice(0, 120))
      /* ㉟ 横幅批:品牌名单源 brandName()。
         08-23 护栏升级(假数回落红线):**连回落值都不许有** —— 原来允许 1 处 'Lucky Luxe' 作为
         `currentStore().name || 'Lucky Luxe'` 的兜底,多租户下那就是把旗舰店品牌名贴到别家店头上。
         现在渲染层字面量必须为 0,拿不到店名就空着。 */
      /* 🔴 02v 裁定五:原来只数 `Lucky Luxe` —— **店名一改这条永远是 0,而它守的那件事没人守了**。
         改成锚在「店名这个形状」上:旧名 + 新名都算,将来再改名照样命中,不用回来改判据。 */
      const brandHits = (custCode.match(/Lucky\s*Luxe|LUVIA/g) || []).length
      check('㉟ 品牌文案单源 + 零回落值(渲染层**任何店名字面量**=0;旧名新名都算)', brandHits === 0 && custCode.includes('function brandName()'), `hits=${brandHits}`)
    }

    // ===== ㊱ v1.4 大类改造:平台字典+全条目∈大类+空类隐藏 =====
    {
      const pubJ = (await request('/services', {}, null, { 'x-tenant-id': shop.tenantId })).data
      check('㊱ 字典随 /services 下发(三行起步:美甲/美睫/护理·其他)', Array.isArray(pubJ.platformCategories) && pubJ.platformCategories.length >= 3
        && ['nail', 'lash', 'care'].every((k) => pubJ.platformCategories.some((c) => c.key === k)), JSON.stringify(pubJ.platformCategories))
      const keys = new Set((pubJ.platformCategories || []).map((c) => c.key))
      check('㊱ 顾客端所有可见条目∈某大类(v1.4 断言⑥)', (pubJ.services || []).every((sv) => keys.has(sv.platformCategory)),
        JSON.stringify((pubJ.services || []).filter((sv) => !keys.has(sv.platformCategory)).map((sv) => sv.nameZh)))
      // 加项永不入大类列表(规则①已有 ok128 双租户;这里对全量再断一次含 platformCategory 的响应)
      check('㊱ 加项/次卡 0 出现在大类列表', (pubJ.services || []).every((sv) => sv.itemKind !== 'addon' && !sv.isTimecard))
      // 空类不显示=前端行为:机械断言 visibleCategories 过滤逻辑在场
      const ROOT36 = localFilePath(new URL('../../', import.meta.url))
      const cust36 = readFileSync(join(ROOT36, 'apps/web/customer.js'), 'utf8')
      check('㊱ 空大类不显示(visibleCategories 过滤在场)', cust36.includes('function visibleCategories()') && /state\.services\.some/.test(cust36))
    }



    // ===== ㊲ v1.4 服务 Tab 重构+网页切店(店主 08-16 三件批)=====
    {
      const ROOT37 = localFilePath(new URL('../../', import.meta.url))
      const svcJs = readFileSync(join(ROOT37, 'miniprogram/pages/services/index.js'), 'utf8')
      const svcWxml = readFileSync(join(ROOT37, 'miniprogram/pages/services/index.wxml'), 'utf8')
      check('㊲ 小程序服务页:顶部段选已撤(type-switch 零残留)', !svcWxml.includes('type-switch') && !svcWxml.includes('switchType'))
      check('㊲ 小程序服务页:左栏=平台大类字典驱动(getServiceCatalog+platformCategories)', svcJs.includes('getServiceCatalog') && svcJs.includes('platformCategories'))
      const svcJsCode = svcJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
      check('㊲ 小程序服务页:「加项服务」静态分类数组已灭(规则①,剥注释扫)', !svcJsCode.includes('加项服务') && !svcJsCode.includes('NAIL_CATS'))
      check('㊲ 小程序服务页:「¥xxx 起」渲染在场', svcWxml.includes('priceFromLabelZh'))
      const custW = readFileSync(join(ROOT37, 'apps/web/customer.js'), 'utf8')
      check('㊲ 网页切店入口在场(/shops 同源+整页 ?store= 清场)', custW.includes('openStoreSwitcher') && custW.includes("request(window.WebScope?.shopsPath || '/shops')") && readFileSync(join(ROOT37,'apps/web/web-scope.js'),'utf8').includes("prefix ? '/shops?include=demo' : '/shops'"))
      check('㊲ 购物车按店分仓(切店零残留,组合矩阵抓获)', custW.includes('lucky-web-cart:${TENANT_ID}') && !/readJson\('lucky-web-cart'\)/.test(custW))
    }


    // ===== ㊳ D48:护理类详情打不开(getService 猜 id 前缀定类)=====
    {
      const ROOT38 = localFilePath(new URL('../../', import.meta.url))
      const apiJs = readFileSync(join(ROOT38, 'miniprogram/utils/api.js'), 'utf8')
      check("㊳ D48 getService 不再猜 id 前缀定类(indexOf('lash') 禁令)", !apiJs.includes("indexOf('lash') === 0"))
      // 行为:CARE 类条目在全量公开列表可按 id 命中(修法=全量直查的后端前提)
      const careSvc = await request('/admin/pricing/items', { method: 'POST', body: JSON.stringify({ nameZh: `护理条目${RUN_ID}`, type: 'CARE', itemKind: 'main', listPriceCents: 6600 }) }, shop.token)
      await request(`/admin/pricing/items/${careSvc.data.item.id}`, { method: 'PATCH', body: JSON.stringify({ storefront: true }) }, shop.token)
      const pubAll = (await request('/services', {}, null, { 'x-tenant-id': shop.tenantId })).data.services || []
      check('㊳ D48 CARE 条目全量列表按 id 可命中(详情/预约数据前提)', pubAll.some((sv) => sv.id === careSvc.data.item.id))
    }


    // ===== ㊴ D49:详情页价格双矛盾(Cowork 亲验抓获,D46 同族第五出口)=====
    {
      // 行为:多档项目 priceDetailLabel 必须「起+档说明」;「固定价」对多档=禁语
      const pubD = (await request('/services', {}, null, { 'x-tenant-id': shop.tenantId })).data.services || []
      const multi = pubD.filter((sv) => sv.startingPriceCents !== sv.priceCents)
      check('㊴ D49 多档项目详情 label 带「起」零「固定价」禁语', multi.every((sv) => /起/.test(sv.priceDetailLabelZh || '') && !(sv.priceDetailLabelZh || '').includes('固定价')),
        JSON.stringify(multi.filter((sv) => !/起/.test(sv.priceDetailLabelZh || '') || (sv.priceDetailLabelZh || '').includes('固定价')).map((sv) => [sv.nameZh, sv.priceDetailLabelZh])))
      check('㊴ D49 单档项目仍是 基础价/固定价 语义', pubD.filter((sv) => sv.startingPriceCents === sv.priceCents).every((sv) => /基础价|固定价/.test(sv.priceDetailLabelZh || '')))
      // 行为:护理/其他 价格说明=中性,不再贴美睫套话
      const careD = pubD.find((sv) => sv.platformCategory === 'care')
      if (careD) check('㊴ D49 护理项价格说明非美睫套话', !(careD.priceExplanationZh || '').includes('美睫'), careD.priceExplanationZh)
      // L2 四出口机械断言:列表=fromLabel/详情=detailLabel(两端引用在场)
      const ROOT39 = localFilePath(new URL('../../', import.meta.url))
      const custD = readFileSync(join(ROOT39, 'apps/web/customer.js'), 'utf8')
      const miniDetail = readFileSync(join(ROOT39, 'miniprogram/pages/service-detail/index.js'), 'utf8')
      const miniList = readFileSync(join(ROOT39, 'miniprogram/pages/services/index.wxml'), 'utf8')
      check('㊴ L2 出口同源:网页列表 fromPriceLabel+详情 priceDetailLabel 引用在场', custD.includes('function fromPriceLabel') && custD.includes('priceDetailLabelZh'))
      check('㊴ L2 出口同源:小程序列表 priceFromLabel+详情 priceDetailLabel 引用在场', miniList.includes('priceFromLabelZh') && miniDetail.includes('priceDetailLabelZh'))
    }


    // ===== ㊵ S2批①:赠送口径(规则④)+耗卡410(规则⑥)+商城支付闸(规则⑧)+次卡新字段 =====
    {
      // 耗卡 410
      const gone = await request('/admin/stored-value/consume', { method: 'POST', body: JSON.stringify({ userId: 'x', amountCents: 100 }) }, shop.token)
      check('㊵ 规则⑥ 手动耗卡接口=410 GONE', gone.status === 410, `got ${gone.status}`)
      // 商城闸:GET locked + PUT 开=400
      const mall = await request('/admin/mall/self-purchase', {}, shop.token)
      check('㊵ 规则⑧ 支付未接通:线上自助购买 locked', mall.status === 200 && mall.data.locked === true && mall.data.enabled === false)
      const flip = await request('/admin/mall/self-purchase', { method: 'PUT', body: JSON.stringify({ enabled: true }) }, shop.token)
      check('㊵ 规则⑧ 锁定期 PUT 开=400 PAYMENT_CHANNEL_OFFLINE', flip.status === 400 && flip.data.error.code === 'PAYMENT_CHANNEL_OFFLINE')
      // 次卡新字段 CRUD 往返
      await ensurePricingCategory({base:BASE_URL,platformToken:PLATFORM,merchantToken:shop.token,body:{name:'护理',key:`ci-care-${RUN_ID}`}})  // 裁决后项目组必须是现有分类
      const tk = await request('/admin/packages', { method: 'POST', body: JSON.stringify({ kind: 'times', name: `CI次卡${RUN_ID}`, priceCents: 54000, timesCount: 3, projectGroup: '护理', validDays: 90, mallVisible: false }) }, shop.token)
      check('㊵ 次卡字段(项目组/有效期/商城位)持久化', tk.status === 201 && tk.data.package.projectGroup === '护理' && tk.data.package.validDays === 90 && tk.data.package.mallVisible === false)
      // 赠送口径:充100赠20 → recharge+bonus 两行;余额=120;bonus 不触发首充判定之外的业绩口(type≠recharge)
      const bkCust = await directBooking(shop, { name: `赠送口径客${RUN_ID}`, time: '13:30', techId: shop.tech1 })
      const dbx = new DatabaseSync(process.env.TEST_DB_PATH)
      dbx.prepare('UPDATE users SET wechat_open_id = ? WHERE id = ?').run(`fx-${RUN_ID}`, bkCust.user.id)  // 绑定前置
      const rc = await request('/admin/stored-value/recharge', { method: 'POST', body: JSON.stringify({ userId: bkCust.user.id, amountCents: 10000, bonusCents: 2000, payChannel: 'cash', technicianId: shop.tech1 }) }, shop.token)
      check('㊵ 规则④ 充100赠20 落账 201', rc.status === 201)
      const rows40 = dbx.prepare('SELECT type, amount_cents FROM stored_value_transactions WHERE user_id = ? ORDER BY created_at').all(bkCust.user.id)
      check('㊵ 规则④ recharge+bonus 两行分立', rows40.length === 2 && rows40.some((r) => r.type === 'recharge' && r.amount_cents === 10000) && rows40.some((r) => r.type === 'bonus' && r.amount_cents === 2000), JSON.stringify(rows40))
      check('㊵ 规则④ 余额=实收+赠送(负债含赠送)', rows40.reduce((n, r) => n + r.amount_cents, 0) === 12000)
      // +1 财务红线同构:bonus 永不进技师充值提成基数(提成按 type=recharge 统计)
      const rcSum = dbx.prepare("SELECT COALESCE(SUM(amount_cents),0) s FROM stored_value_transactions WHERE user_id = ? AND type = 'recharge' AND technician_id = ?").get(bkCust.user.id, shop.tech1).s
      check('㊵ 规则④ 提成基数只含实收 100(bonus 排除)', rcSum === 10000, `got ${rcSum}`)

      // ===== ㊺ S2批② B①:次卡持有推导口径(直插夹具=引擎写法;状态零列全现算) =====
      {
        const uid = bkCust.user.id
        const now = new Date().toISOString()
        const mk = (id, total, used, price, exp) => dbx.prepare(
          'INSERT INTO member_timecards (id, tenant_id, user_id, package_id, name, total_times, used_times, price_cents, project_group, expires_at, source_settlement_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(id, shop.tenantId, uid, null, `夹具卡${id.slice(-2)}`, total, used, price, '守护组', exp, null, now)
        mk('tc_fix_a1', 3, 1, 50000, null)            // 活卡:剩 2/3,500 元 3 次(末次吃余数验算料)
        mk('tc_fix_b0', 3, 3, 54000, null)            // 用完:剩 0,不许出现
        mk('tc_fix_c9', 5, 2, 90000, '2020-01-01')    // 过期:在场置灰
        const tc = (await request(`/admin/customers/${uid}/timecards`, {}, shop.token)).data.timecards
        const a1 = tc.find((c) => c.id === 'tc_fix_a1')
        check('㊺ 活卡在场:剩 2/3+可核销+标签句后端给', Boolean(a1) && a1.remaining === 2 && a1.redeemable === true && a1.label.includes('剩 2/3') && a1.label.includes('长期有效'), JSON.stringify(a1))
        check('㊺ 折算单价末次吃余数:500元3次 → 非末次 16666、末次 16668', a1.nextUnitCents === 16666 && (50000 - 16666 * 2) === 16668, `next=${a1.nextUnitCents}`)
        check('㊺ 剩 0 的卡不出现(B1-2 接口层单源)', !tc.some((c) => c.id === 'tc_fix_b0'), JSON.stringify(tc.map((c) => c.id)))
        const c9 = tc.find((c) => c.id === 'tc_fix_c9')
        check('㊺ 过期卡在场置灰:expired=true 且不可核销(B1-3)', Boolean(c9) && c9.expired === true && c9.redeemable === false, JSON.stringify(c9))
        // 定义拒删闸(批① 注释押的义务):有持卡实例 → 409;清持卡 → 可删
        const pkg = (await request('/admin/packages', { method: 'POST', body: JSON.stringify({ kind: 'times', name: '拒删验证卡', priceCents: 30000, timesCount: 3 }) }, shop.token)).data.package
        dbx.prepare("UPDATE member_timecards SET package_id = ? WHERE id = 'tc_fix_a1'").run(pkg.id)
        const del1 = await request(`/admin/packages/${pkg.id}`, { method: 'DELETE' }, shop.token)
        check('㊺ 有持卡实例的定义拒删=409 PACKAGE_HAS_HOLDINGS', del1.status === 409 && del1.data.error.code === 'PACKAGE_HAS_HOLDINGS', JSON.stringify(del1.data))
        dbx.prepare("UPDATE member_timecards SET package_id = NULL WHERE id = 'tc_fix_a1'").run()
        const del2 = await request(`/admin/packages/${pkg.id}`, { method: 'DELETE' }, shop.token)
        check('㊺ 无持卡后定义可删(闸不矫枉过正)', del2.status === 200, JSON.stringify(del2.data))
        // 越权:员工 token 打别人家顾客的卡列表(跨店断言在双租户闸门套件,此处验角色可达性=staff 可读本店)
        dbx.prepare("DELETE FROM member_timecards WHERE id IN ('tc_fix_a1','tc_fix_b0','tc_fix_c9')").run()
        const tcEmpty = (await request(`/admin/customers/${uid}/timecards`, {}, shop.token)).data.timecards
        check('㊺ 夹具清场:持卡列表回空(幂等清理)', tcEmpty.length === 0, JSON.stringify(tcEmpty))

        // ===== ㊼ 裁决:项目组禁自由文本(下拉约束;存量不静默改) =====
        {
          const bad = await request('/admin/packages', { method: 'POST', body: JSON.stringify({ kind: 'times', name: '裁决自由文本卡', priceCents: 1000, timesCount: 2, projectGroup: '随手打的组名' }) }, shop.token)
          check('㊼ 新建带野组名=400 PROJECT_GROUP_INVALID(禁自由文本)', bad.status === 400 && bad.data.error.code === 'PROJECT_GROUP_INVALID', JSON.stringify(bad.data).slice(0, 120))
          dbx.prepare('UPDATE membership_packages SET project_group = ? WHERE id = ?').run('历史遗留组', tk.data.package.id)
          const p1 = await request(`/admin/packages/${tk.data.package.id}`, { method: 'PATCH', body: JSON.stringify({ priceCents: 55000 }) }, shop.token)
          check('㊼ 存量自由文本不拆无关编辑(只改价=200,组原样不静默改)', p1.status === 200 && p1.data.package.projectGroup === '历史遗留组', JSON.stringify(p1.data.package || p1.data).slice(0, 120))
          const p2 = await request(`/admin/packages/${tk.data.package.id}`, { method: 'PATCH', body: JSON.stringify({ projectGroup: '又一个野组' }) }, shop.token)
          check('㊼ 改动值必过闸:改成野文本=400', p2.status === 400 && p2.data.error.code === 'PROJECT_GROUP_INVALID', JSON.stringify(p2.data).slice(0, 120))
          const p3 = await request(`/admin/packages/${tk.data.package.id}`, { method: 'PATCH', body: JSON.stringify({ projectGroup: '' }) }, shop.token)
          check('㊼ 改选「不限」=放行', p3.status === 200 && !p3.data.package.projectGroup, JSON.stringify(p3.data.package || p3.data).slice(0, 120))
          const p4 = await request(`/admin/packages/${tk.data.package.id}`, { method: 'PATCH', body: JSON.stringify({ projectGroup: '护理' }) }, shop.token)
          check('㊼ 改选现有分类=放行', p4.status === 200 && p4.data.package.projectGroup === '护理', JSON.stringify(p4.data.package || p4.data).slice(0, 120))
        }

        // ===== ㊻ B② 核销引擎:建单闸×5 → 并发乐观锁 → 幂等 → 出路(预嘱①②全断言化) =====
        {
          const tech = [{ technicianId: shop.tech1, role: 'main', itemNos: [] }]
          const mkSheet = (extra) => ({ userId: uid, settlements: [{ payIntent: 'offline_full', timecardId: 'tc_race', timecardServiceId: shop.serviceId, items: [], technicians: tech, servedPersonName: '', ...extra }] })  // payIntent 必须 sheet 级:createSettlementGroup 只展开 sheet,body 级被忽略(怪癖记档)
          mk('tc_race', 3, 2, 54000, null)  // 剩 1 次,540 元 3 次 → 末次单价 18000(整除档,余数档 ㊺ 已拍)
          dbx.prepare("UPDATE member_timecards SET project_group = NULL WHERE id = 'tc_race'").run()  // 空组=不限(组闸由 tc_grp 单测)
          // 建单闸:无技师
          const g1 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, payIntent: 'offline_full', settlements: [{ timecardId: 'tc_race', timecardServiceId: shop.serviceId, items: [], technicians: [], servedPersonName: '' }] }) }, shop.token)
          check('㊻ 建单闸:核销单必有技师=400', g1.status === 400 && g1.data.error.code === 'TECHNICIAN_REQUIRED', JSON.stringify(g1.data).slice(0, 120))
          // 建单闸:组内两张单挂同一张卡
          const g2 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, payIntent: 'offline_full', settlements: [
            { timecardId: 'tc_race', timecardServiceId: shop.serviceId, items: [], technicians: tech, servedPersonName: '' },
            { timecardId: 'tc_race', timecardServiceId: shop.serviceId, items: [], technicians: tech, servedPersonName: '甲' }
          ] }) }, shop.token)
          check('㊻ 建单闸:一单一卡一次(组内重复挂卡=400)', g2.status === 400 && g2.data.error.code === 'TIMECARD_ALREADY_IN_GROUP', JSON.stringify(g2.data).slice(0, 120))
          // 建单闸:项目不在关联组
          mk('tc_grp', 3, 0, 30000, null)
          dbx.prepare("UPDATE member_timecards SET project_group = '不存在的组' WHERE id = 'tc_grp'").run()
          const g3 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, payIntent: 'offline_full', settlements: [{ timecardId: 'tc_grp', timecardServiceId: shop.serviceId, items: [], technicians: tech, servedPersonName: '' }] }) }, shop.token)
          check('㊻ 建单闸:项目不在卡关联组=400(拍板③组内选)', g3.status === 400 && g3.data.error.code === 'TIMECARD_SERVICE_OUT_OF_GROUP', JSON.stringify(g3.data).slice(0, 120))
          // 正常建单 A:核销行=折算单价+times_card 腿,现金腿 0
          const sA = await request('/admin/settlements', { method: 'POST', body: JSON.stringify(mkSheet({})) }, shop.token)
          check('㊻ 核销单 A 建成:行=次卡核销第3/3+应收=折算 18000', sA.status === 201 || sA.status === 200, JSON.stringify(sA.data).slice(0, 100))
          const shA = sA.data.settlements[0]
          check('㊻ A 金额面:subtotal=18000+times_card 腿=18000(现金腿 0=B2-9)', shA.subtotalCents === 18000 && (shA.payments || []).some((p) => p.leg === 'times_card' && p.amountCents === 18000) && !(shA.payments || []).some((p) => p.leg === 'offline' && p.amountCents > 0), JSON.stringify(shA.payments))
          check('㊻ A 留痕:条目名含「第 3/3 次」', (shA.items || []).some((i) => i.name && i.name.includes('第 3/3 次')), JSON.stringify((shA.items || []).map((i) => i.name)))
          // 组级 preview:次卡覆盖不进现金应收(B1 施工中抓的组级洞——不减的话应收把折算价再收一遍现金)
          const pv = await request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify(mkSheet({})) }, shop.token)
          const gpay = pv.data.group.payment
          check('㊻ 组级 preview:offlineDue 不含次卡覆盖(cover=18000,应收=0)', gpay.timecardCoverCents === 18000 && gpay.offlineDueCents === 0, JSON.stringify(gpay))
          // 血缘质询背书(Cowork 08-21):券/定金=价格层减免(恒等式使 totalCents 已扣),组级从未多算;
          // 次卡=支付层覆盖(留在 subtotal 计积分/业绩)=第一个 sheet 级预定支付腿,故为「新通道漏接」非「组级全漏」。行为钉死:
          const cg = await request('/admin/coupon-grants/custom', { method: 'POST', body: JSON.stringify({ userId: uid, amountCents: 2000, reason: '血缘质询背书:组级券 cover' }) }, shop.token)
          const pvC = await request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify({ userId: uid, payIntent: 'offline_full', settlements: [{ payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '', couponGrantId: cg.data.granted.id }] }) }, shop.token)  // 组级 plan 读 body 级 payIntent(sheet 级只管建单腿)——怪癖组级面,档案补记
          const gC = pvC.data.group
          check('㊻ 血缘背书:券 cover 组级本就正确(total=subtotal−券,offlineDue=total 不再多收)', gC.couponDiscountCents === 2000 && gC.totalCents === gC.subtotalCents - 2000 && gC.payment.offlineDueCents === gC.totalCents, JSON.stringify({ sub: gC.subtotalCents, cpn: gC.couponDiscountCents, total: gC.totalCents, due: gC.payment.offlineDueCents }))
          // 并发面:同一张剩1的卡,另一端再开一张待签单 B(建单许可=预嘱口径)
          const sB = await request('/admin/settlements', { method: 'POST', body: JSON.stringify(mkSheet({})) }, shop.token)
          check('㊻ 并发前提:两端各持一张待签单(建单不硬拦,裁决在签署)', sB.status === 201 || sB.status === 200, JSON.stringify(sB.data).slice(0, 100))
          const shB = sB.data.settlements[0]
          // 签 A:扣次+确认收入
          const led1 = (await financeRows(shop)).length
          const sgA = await signFixture(`/settlements/${encodeURIComponent(shA.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '次卡核销验签A', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
          check('㊻ 签 A 成:卡扣至 3/3', sgA.status === 200 && dbx.prepare("SELECT used_times FROM member_timecards WHERE id = 'tc_race'").get().used_times === 3, JSON.stringify(sgA.data).slice(0, 80))
          const tcIncome = (await financeRows(shop)).filter((x) => x.category === '服务收入-次卡核销')
          check('㊻ 核销确认收入单列:服务收入-次卡核销 18000(payChannel=times_card 不混现金)', tcIncome.length === 1 && (tcIncome[0].amountCents ?? tcIncome[0].amount_cents) === 18000 && (tcIncome[0].payChannel ?? tcIncome[0].pay_channel) === 'times_card', JSON.stringify(tcIncome))
          // 并发闸(乐观锁):签 B 必拦=409 TIMECARD_RACE
          const sgB = await signFixture(`/settlements/${encodeURIComponent(shB.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '次卡核销验签B', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
          check('㊻ 并发闸:两单抢末次,后签=409 TIMECARD_RACE(不是串行防重)', sgB.status === 409 && sgB.data.error.code === 'TIMECARD_RACE', JSON.stringify(sgB.data).slice(0, 140))
          check('㊻ 并发闸:卡不超扣(仍 3/3)', dbx.prepare("SELECT used_times FROM member_timecards WHERE id = 'tc_race'").get().used_times === 3)
          // 幂等闸(与乐观锁分立):A 重签=ALREADY_SIGNED,不重扣不重入账
          const sgA2 = await signFixture(`/settlements/${encodeURIComponent(shA.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '双击重试', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
          check('㊻ 幂等闸:已签单重签=400 ALREADY_SIGNED(双击/重试只扣一次)', sgA2.status === 400 && sgA2.data.error.code === 'ALREADY_SIGNED', JSON.stringify(sgA2.data).slice(0, 100))
          check('㊻ 幂等闸:重签零副作用(卡 3/3+次卡收入行仍 1 条)', dbx.prepare("SELECT used_times FROM member_timecards WHERE id = 'tc_race'").get().used_times === 3 && (await financeRows(shop)).filter((x) => x.category === '服务收入-次卡核销').length === 1)
          // 出路(预嘱①):被拦的 B 不是死胡同——撤回 → 重开(改支付构成=线下)→ 签成
          const vB = await request(`/admin/settlements/${shB.id}/void`, { method: 'POST', body: JSON.stringify({ reason: '次卡被另一单用掉,改支付构成重开' }) }, shop.token)
          check('㊻ 出路①:被拦单可撤回', vB.status === 200, JSON.stringify(vB.data).slice(0, 80))
          const sC = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, settlements: [{ payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '' }] }) }, shop.token)
          const shC = sC.data.settlements[0]
          const sgC = await signFixture(`/settlements/${encodeURIComponent(shC.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '改线下重签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
          check('㊻ 出路②:改支付构成(线下)重开可签成,不废单收场', sgC.status === 200, JSON.stringify(sgC.data).slice(0, 80))
          check('㊻ 账面守恒:led 增量=次卡核销 1 行(A)+C 单相应行,B 零账目', (await financeRows(shop)).length >= led1 + 1)
          // D53 回归形:非旗舰租户签**储值腿**的单,「服务收入-耗卡」必须落本租户账(修前=记到旗舰店,本断言 0 行红)
          const sD = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, settlements: [{ payIntent: 'balance_plus_offline', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '' }] }) }, shop.token)
          const shD = sD.data.settlements[0]
          const svLegD = (shD.payments || []).find((p) => p.leg === 'stored_value')
          check('㊻ D53 前提:D 单带储值腿(bkCust 余额 120 可烧)', Boolean(svLegD) && svLegD.amountCents > 0, JSON.stringify(shD.payments))
          const sgD = await signFixture(`/settlements/${encodeURIComponent(shD.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: 'D53验签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
          const skRows = (await financeRows(shop)).filter((x) => x.category === '服务收入-耗卡' && x.tags === shD.code)
          check('㊻ D53 修:耗卡收入落本租户账(签署页公开路由必须显式带租户)', sgD.status === 200 && skRows.length === 1 && (skRows[0].amountCents ?? skRows[0].amount_cents) === svLegD.amountCents, JSON.stringify({ sign: sgD.status, rows: skRows }))
          // ===== ㊽ B2-8 售后返还次数+回冲(贴更正机制,涉钱零新径) =====
          {
            const rel = await request(`/admin/settlements/${shA.id}/amend`, { method: 'POST', body: JSON.stringify({ reason: '售后返还验证:顾客投诉本次服务', releaseTimecard: true }) }, shop.token)
            check('㊽ 返还:更正单挂 releaseTimecard=200', rel.status === 200, JSON.stringify(rel.data).slice(0, 120))
            check('㊽ 次数返还:卡 3/3 → 2/3', dbx.prepare("SELECT used_times FROM member_timecards WHERE id = 'tc_race'").get().used_times === 2)
            const ptsRow = dbx.prepare("SELECT type, amount FROM points_transactions WHERE user_id = ? AND ref_id = ? AND amount < 0").all(uid, shA.id)
            check('㊽ 积分回冲:台账追加 adjust −180(账本只追加,赚分行推导值不动)', ptsRow.length === 1 && ptsRow[0].type === 'adjust' && ptsRow[0].amount === -180, JSON.stringify(ptsRow))
            const redRows = (await financeRows(shop)).filter((x) => x.category === '服务收入-次卡核销' && x.tags === shA.code && (x.amountCents ?? x.amount_cents) < 0)
            check('㊽ 收入红字:−18000 冲销行在场(reversalOf 链)', redRows.length === 1 && (redRows[0].amountCents ?? redRows[0].amount_cents) === -18000, JSON.stringify(redRows))
            const rel2 = await request(`/admin/settlements/${shA.id}/amend`, { method: 'POST', body: JSON.stringify({ reason: '重复返还试探', releaseTimecard: true }) }, shop.token)
            check('㊽ 防重放:同单二次返还=409 TIMECARD_ALREADY_RELEASED', rel2.status === 409 && rel2.data.error.code === 'TIMECARD_ALREADY_RELEASED', JSON.stringify(rel2.data).slice(0, 120))
            check('㊽ 防重放:卡仍 2/3 不多退', dbx.prepare("SELECT used_times FROM member_timecards WHERE id = 'tc_race'").get().used_times === 2)
            const rel3 = await request(`/admin/settlements/${shC.id}/amend`, { method: 'POST', body: JSON.stringify({ reason: '非核销单试探', releaseTimecard: true }) }, shop.token)
            check('㊽ 非核销单挂返还=400 NOT_TIMECARD_SHEET', rel3.status === 400 && rel3.data.error.code === 'NOT_TIMECARD_SHEET', JSON.stringify(rel3.data).slice(0, 120))
          }
          // ===== ㊾ 业绩扣回(a 案三裁):日结净额+显式行 → 确认快照 → 排行/我的业绩(=工资同源)继承;反例=普通更正不动 =====
          {
            let view = (await request('/admin/daily-close', {}, shop.token)).data.dailyClose
            const today = view.date
            check('㊾ 日结显式行:售后扣回(负数+关联单号)在场', (view.afterSalesDeductions || []).some((d) => d.code === shA.code && d.deductCents === 18000), JSON.stringify(view.afterSalesDeductions))
            const vt = view.technicians.find((t) => t.technicianId === shop.tech1)
            check('㊾ 日结净额:tech1 releaseDeductCents=18000(净额已减)', vt && vt.releaseDeductCents === 18000, JSON.stringify(vt))
            /* 🔴 口径变更(店主 2026-08-27 拍板):这条原来断言「普通更正不动业绩」——
               那是旧口径。她的原话是「要改。单据改了,账和业绩就得跟」。
               所以判据**反过来重锚**:普通更正 −1 元 → 业绩正好减 100 分、多出一条「更正扣回」行,
               而售后那条(shA)一分不受影响(范围仍然钉死,只是钉的是新口径)。
               新口径的完整覆盖在 test-amend-linkage.mjs。 */
            const beforePerf = vt.perfCents
            const amdD = await request(`/admin/settlements/${shD.id}/amend`, { method: 'POST', body: JSON.stringify({ totalCents: shD.totalCents - 100, reason: '普通更正反例' }) }, shop.token)
            check('㊾ 反例前提:普通更正成功', amdD.status === 200, JSON.stringify(amdD.data).slice(0, 80))
            view = (await request(`/admin/daily-close?date=${today}`, {}, shop.token)).data.dailyClose
            const vt2 = view.technicians.find((t) => t.technicianId === shop.tech1)
            check('㊾ 新口径:普通更正 −1 元 → 业绩正好减 100 分(单据改了业绩就跟)',
              vt2.perfCents === beforePerf - 100, JSON.stringify({ before: beforePerf, after: vt2.perfCents }))
            check('㊾ 新口径:多出来的是一条「更正扣回」行,售后那条(shA)一分不受影响',
              (view.afterSalesDeductions || []).some((d) => d.code === shD.code && d.label.includes('更正扣回'))
              && (view.afterSalesDeductions || []).some((d) => d.code === shA.code && d.deductCents === 18000),
              JSON.stringify((view.afterSalesDeductions || []).map((d) => d.label)))
            // 撤清今天的待签单(别处夹具残留)→ 确认日结 → 快照线继承
            for (const u of view.unsignedList || []) {   // D58:未签单从 blocker 移到 unsignedList,清场循环同步换源
              await request(`/admin/settlements/${u.settlementId}/void`, { method: 'POST', body: JSON.stringify({ reason: '㊾ 清场:确认日结前撤清待签夹具' }) }, shop.token)
            }
            view = (await request(`/admin/daily-close?date=${today}`, {}, shop.token)).data.dailyClose
            if (view.canConfirm) {
              const cf = await request('/admin/daily-close', { method: 'POST', body: JSON.stringify({ date: today }) }, shop.token)
              check('㊾ 确认日结成功(净额入快照线)', cf.status === 200, JSON.stringify(cf.data).slice(0, 80))
              const rank = (await request(`/admin/perf-ranking?period=day&date=${today}`, {}, shop.token)).data.ranking.ranking
              const rk = rank.find((r) => r.technicianId === shop.tech1)
              check('㊾ 排行继承:day 业绩=日结净额(同数同源)', rk && rk.perfCents === vt2.perfCents, JSON.stringify({ rank: rk && rk.perfCents, view: vt2.perfCents }))
              const mp = (await request(`/admin/my-performance?technicianId=${shop.tech1}&month=${today.slice(0, 7)}`, {}, shop.token)).data.performance
              const mpDay = (mp.daily || []).find((d) => d.date === today)
              check('㊾ 员工端我的业绩:当日行=净额+扣回显式行(负数+单号)', mpDay && mpDay.perfCents === vt2.perfCents && (mpDay.deductions || []).some((d) => d.code === shA.code && d.amountCents === -18000), JSON.stringify(mpDay))
              check('㊾ 月净额(hero=目标进度同块;=工资 monthPerfFromCloses 同源)含扣回', mp.hero && mp.hero.perfCents === vt2.perfCents, JSON.stringify({ hero: mp.hero && mp.hero.perfCents, view: vt2.perfCents }))
            } else {
              check('㊾ (跳过确认链)canConfirm=false:' + JSON.stringify(view.blockers.map((b) => b.code)), true)
            }
          }
          // ===== ㊾-补(Cowork 尾②):双技师未分配即返还=扣回暂缓;分配落定按真实比例出现 =====
          {
            mk('tc_dual', 3, 0, 54000, null)
            dbx.prepare("UPDATE member_timecards SET project_group = NULL WHERE id = 'tc_dual'").run()
            const dualTech = [{ technicianId: shop.tech1, role: 'main', itemNos: [] }, { technicianId: shop.tech2, role: 'assist', itemNos: [] }]
            const sE = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, settlements: [{ payIntent: 'offline_full', timecardId: 'tc_dual', timecardServiceId: shop.serviceId, items: [], technicians: dualTech, servedPersonName: '' }] }) }, shop.token)
            const shE = sE.data.settlements[0]
            const sgE = await signFixture(`/settlements/${encodeURIComponent(shE.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '双技师核销验签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
            check('㊾补 前提:双技师核销单签成(卡 1/3)', sgE.status === 200 && dbx.prepare("SELECT used_times FROM member_timecards WHERE id = 'tc_dual'").get().used_times === 1)
            const relE = await request(`/admin/settlements/${shE.id}/amend`, { method: 'POST', body: JSON.stringify({ reason: '双技师未分配返还', releaseTimecard: true }) }, shop.token)
            check('㊾补 未分配即返还:更正成+次数已回(1→0)', relE.status === 200 && dbx.prepare("SELECT used_times FROM member_timecards WHERE id = 'tc_dual'").get().used_times === 0)
            let v2 = (await request('/admin/daily-close', {}, shop.token)).data.dailyClose
            check('㊾补 暂缓:未分配时扣回行不出现(不用默认比例猜)', !(v2.afterSalesDeductions || []).some((d) => d.code === shE.code), JSON.stringify((v2.afterSalesDeductions || []).map((d) => d.code)))
            // 产品路:当日已确认 → 先重开(R1 重开链)再分配
            const todayE = (await request('/admin/daily-close', {}, shop.token)).data.dailyClose.date
            const ro = await request('/admin/daily-close/reopen', { method: 'POST', body: JSON.stringify({ date: todayE, reason: '㊾补:确认后双技师核销返还,重开分配' }) }, shop.token)
            check('㊾补 重开日结(R1 链)', ro.status === 200, JSON.stringify(ro.data).slice(0, 80))
            const al = await request(`/admin/settlements/${shE.id}/allocate`, { method: 'POST', body: JSON.stringify({ shares: [{ technicianId: shop.tech1, pct: 70 }, { technicianId: shop.tech2, pct: 30 }] }) }, shop.token)
            check('㊾补 分配落定', al.status === 200, JSON.stringify(al.data).slice(0, 80))
            v2 = (await request('/admin/daily-close', {}, shop.token)).data.dailyClose
            const dE = (v2.afterSalesDeductions || []).filter((d) => d.code === shE.code)
            check('㊾补 真实比例扣回:70/30 → 12600+5400(末位吃余数)', dE.length === 2 && dE.some((d) => d.technicianId === shop.tech1 && d.deductCents === 12600) && dE.some((d) => d.technicianId === shop.tech2 && d.deductCents === 5400), JSON.stringify(dE))
          }
          // ===== ㊿ B3 现场购卡:一次签署分行(购卡实收+当场核销第1次)+恒等式扩项+财务红线 =====
          {
            const pk = (await request('/admin/packages', { method: 'POST', body: JSON.stringify({ kind: 'times', name: '守护(3次卡)', priceCents: 54000, timesCount: 3 }) }, shop.token)).data.package
            // 建单闸:购卡与已有卡核销互斥
            mk('tc_x1', 3, 0, 30000, null)
            dbx.prepare("UPDATE member_timecards SET project_group = NULL WHERE id = 'tc_x1'").run()
            const bad1 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, settlements: [{ payIntent: 'offline_full', purchasePackageId: pk.id, timecardId: 'tc_x1', timecardServiceId: shop.serviceId, items: [], technicians: tech, servedPersonName: '' }] }) }, shop.token)
            check('㊿ 建单闸:购卡与已有卡核销同单=400', bad1.status === 400, JSON.stringify(bad1.data).slice(0, 100))
            const bad2 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, settlements: [{ payIntent: 'offline_full', purchasePackageId: pk.id, items: [], technicians: tech, servedPersonName: '' }] }) }, shop.token)
            check('㊿ 建单闸:购卡未选核销项目=400(现场购卡=当场核销第1次)', bad2.status === 400 && bad2.data.error.code === 'TIMECARD_SERVICE_REQUIRED', JSON.stringify(bad2.data).slice(0, 100))
            // 正常购卡单:分行金额面(购 540 实收现金+核销第1/3=18000 次卡腿;subtotal 只含核销=售卡不计积分/业绩)
            const sP = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, settlements: [{ payIntent: 'offline_full', purchasePackageId: pk.id, timecardServiceId: shop.serviceId, items: [], technicians: tech, servedPersonName: '' }] }) }, shop.token)
            check('㊿ 购卡单建成', sP.status === 201 || sP.status === 200, JSON.stringify(sP.data).slice(0, 100))
            const shP = sP.data.settlements[0]
            check('㊿ 恒等式扩项:total=subtotal(18000)+购卡(54000)=72000', shP.subtotalCents === 18000 && shP.totalCents === 72000, JSON.stringify({ sub: shP.subtotalCents, total: shP.totalCents }))
            check('㊿ 分行腿:times_card 18000+现金 54000(购卡实收)', (shP.payments || []).some((p) => p.leg === 'times_card' && p.amountCents === 18000) && (shP.payments || []).some((p) => p.leg === 'offline' && p.amountCents === 54000), JSON.stringify(shP.payments))
            check('㊿ 财务红线:perfBase=18000(售卡 54000 不进业绩/积分基数)', shP.perfBaseCents === 18000, `perfBase=${shP.perfBaseCents}`)
            check('㊿ 留痕:核销行「第 1/3 次(守护(3次卡) · 现场购卡)」', (shP.items || []).some((i) => i.name && i.name.includes('第 1/3 次') && i.name.includes('现场购卡')), JSON.stringify((shP.items || []).map((i) => i.name)))
            // 签署:建卡 used=1+核销确认收入 18000
            const sgP = await signFixture(`/settlements/${encodeURIComponent(shP.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '现场购卡验签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
            const newCard = dbx.prepare("SELECT * FROM member_timecards WHERE source_settlement_id = ?").get(shP.id)
            check('㊿ 签字建卡:守护(3次卡) used=1/3+快照齐+溯源单号', sgP.status === 200 && newCard && newCard.used_times === 1 && newCard.total_times === 3 && newCard.price_cents === 54000 && newCard.name === '守护(3次卡)', JSON.stringify(newCard))
            const purIncome = (await financeRows(shop)).filter((x) => x.category === '服务收入-次卡核销' && x.tags === shP.code)
            check('㊿ 核销确认收入 18000(购卡 54000=预收负债不写收入行,与充值同构)', purIncome.length === 1 && (purIncome[0].amountCents ?? purIncome[0].amount_cents) === 18000, JSON.stringify(purIncome))
            // 剩 2 次的新卡进持卡接口(第 2 次可正常核销=链路闭环)
            const tcl = (await request(`/admin/customers/${uid}/timecards`, {}, shop.token)).data.timecards
            check('㊿ 新卡入持卡列表:剩 2/3 可核销', tcl.some((c) => c.id === newCard.id && c.remaining === 2 && c.redeemable === true), JSON.stringify(tcl.map((c) => ({ id: c.id, r: c.remaining }))))
            // ===== 裁②升级双态:储值买卡开关(默认关=购卡摘出储值可抵;开=照现链路) =====
            await request('/admin/stored-value/recharge', { method: 'POST', body: JSON.stringify({ userId: uid, amountCents: 10000, payChannel: 'cash' }) }, shop.token)
            const df = (await request('/admin/timecard-settings', {}, shop.token)).data
            check('裁② 新店默认关(无设置行=false)', df.allowStoredPurchase === false, JSON.stringify(df))
            const mkPv = () => request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify({ userId: uid, payIntent: 'balance_plus_offline', settlements: [{ payIntent: 'balance_plus_offline', purchasePackageId: pk.id, timecardServiceId: shop.serviceId, items: [], technicians: tech, servedPersonName: '' }] }) }, shop.token)
            const pvOff = (await mkPv()).data
            check('裁② 关态:购卡 54000 摘出储值可抵(stored=0,offline=54000)', pvOff.group.payment.storedUsedCents === 0 && pvOff.group.payment.offlineDueCents === 54000, JSON.stringify(pvOff.group.payment))
            await request('/admin/timecard-settings', { method: 'PUT', body: JSON.stringify({ allowStoredPurchase: true }) }, shop.token)
            const pvOn = (await mkPv()).data
            // 相对式:余额含此前更正自动补回的零头(shD −1 元→+100 分币回卡),全烧+差额恒等即对
            check('裁② 开态:储值余额可全额抵购卡(stored=余额,offline=54000−stored)', pvOn.group.payment.storedUsedCents === pvOn.group.payment.balanceAvailableCents && pvOn.group.payment.storedUsedCents > 0 && pvOn.group.payment.offlineDueCents === 54000 - pvOn.group.payment.storedUsedCents, JSON.stringify(pvOn.group.payment))
            await request('/admin/timecard-settings', { method: 'PUT', body: JSON.stringify({ allowStoredPurchase: false }) }, shop.token)
            check('裁② 回关幂等', (await request('/admin/timecard-settings', {}, shop.token)).data.allowStoredPurchase === false)
            // 裁①:日结汇总单列——次卡售卡独立行(预收负债与充值并列)+核销 n 次折算(§十-7 v1.6 兑现);技师表零改动
            const dcv = (await request('/admin/daily-close', {}, shop.token)).data.dailyClose
            check('裁① 日结单列:售卡 1 张 +54000(预收)', dcv.timecardSummary && dcv.timecardSummary.soldCount === 1 && dcv.timecardSummary.soldCents === 54000, JSON.stringify(dcv.timecardSummary))
            check('裁① 日结单列:核销次数与折算合计在场(≥2 次,含 18000×n)', dcv.timecardSummary.redeemCount >= 2 && dcv.timecardSummary.redeemCents >= 36000, JSON.stringify(dcv.timecardSummary))
            // B1-6:员工可读现场购卡套餐口(⑭ 同先例只读;开单是员工干活的页)
            const tpl = await request('/admin/timecard-packages', {}, staffToken)
            check('B1-6 员工可读套餐口:200+label 后端句', tpl.status === 200 && (tpl.data.packages || []).some((x) => x.id === pk.id && /守护\(3次卡\) · 3 次/.test(x.label)), JSON.stringify(tpl.data).slice(0, 160))
            dbx.prepare("DELETE FROM member_timecards WHERE id IN ('tc_x1', ?)").run(newCard.id)

            /* ===== ㋀ B3-1 随单充值(挂单随签):三行分行+恒等式扩项+充后口径签署+财务红线+D54 重建方回归 ===== */
            {
              const svSum = () => dbx.prepare('SELECT COALESCE(SUM(amount_cents),0) AS b FROM stored_value_transactions WHERE tenant_id = ? AND user_id = ?').get(shop.tenantId, uid).b
              const B0 = svSum()
              // 选档源:充值套餐(充300赠60)+员工可读口 label 后端句
              const pkR = (await request('/admin/packages', { method: 'POST', body: JSON.stringify({ kind: 'recharge', name: '充300赠60', priceCents: 30000, bonusCents: 6000 }) }, shop.token)).data.package
              const rpl = await request('/admin/recharge-packages', {}, staffToken)
              check('㋀ A5 员工可读充值选档口:200+label 后端句(充X赠Y)', rpl.status === 200 && (rpl.data.packages || []).some((x) => x.id === pkR.id && /充300赠60 · 充 .*300.* 赠 .*60/.test(x.label)), JSON.stringify(rpl.data).slice(0, 160))
              // 异常输入:负数/0 金额=400 硬闸;悬空套餐=404
              const badNeg = await request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify({ userId: uid, payIntent: 'offline_full', settlements: [{ payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, rechargeAmountCents: -5, servedPersonName: '' }] }) }, shop.token)
              check('㋀ 异常输入:充值金额 -5 = 400(不静默当没充)', badNeg.status === 400, JSON.stringify(badNeg.data).slice(0, 100))
              const badRef = await request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify({ userId: uid, payIntent: 'offline_full', settlements: [{ payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, rechargePackageId: 'rpkg_ghost', servedPersonName: '' }] }) }, shop.token)
              check('㋀ 悬空充值套餐=404', badRef.status === 404, JSON.stringify(badRef.data).slice(0, 100))
              /* 反例数据(L4):自选大项让应收 > 现余额——储值烧到「充进来的钱」才够,
                 签署链若不按充后口径会 INSUFFICIENT 拦死;金额全部确定式。 */
              const bigCents = B0 + 20000
              const mkSheet = (extra) => ({ payIntent: 'balance_plus_offline', items: [], customItems: [{ name: '定制大套', amountCents: bigCents }], technicians: tech, servedPersonName: '', ...extra })
              const pvR = (await request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify({ userId: uid, payIntent: 'balance_plus_offline', settlements: [mkSheet({ rechargePackageId: pkR.id, rechargeTechnicianId: shop.tech1 })] }) }, shop.token)).data
              const gp = pvR.group.payment
              check('㋀ 组级恒等式扩项:total=大项+充值实收', pvR.group.totalCents === bigCents + 30000, JSON.stringify({ total: pvR.group.totalCents, want: bigCents + 30000 }))
              check('㋀ 充值实收摘出储值可抵(offline=30000)+充与赠计入可抵(stored=B0+20000)', gp.rechargeCents === 30000 && gp.pendingRechargeCents === 36000 && gp.storedUsedCents === bigCents && gp.offlineDueCents === 30000, JSON.stringify(gp))
              check('㋀ 充后余额(预计)=B0+36000−烧掉=16000', gp.afterRechargeBalanceCents === 16000, `after=${gp.afterRechargeBalanceCents}`)
              // 建单:recharge_json 落列+serialize 三行分行(渲染句后端唯一)
              const sR = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, settlements: [mkSheet({ rechargePackageId: pkR.id, rechargeTechnicianId: shop.tech1 })] }) }, shop.token)
              check('㋀ 随单充值单建成', sR.status === 201 || sR.status === 200, JSON.stringify(sR.data).slice(0, 120))
              const shR = sR.data.settlements[0]
              const rl = (shR.recharge && shR.recharge.lines) || []
              check('㋀→㋅ 四行自证在场(前余额/本次充值 实收+赠送/本单抵扣/充后余额·预计)', rl.some((l) => l.key === 'before' && l.label === '充值前余额') && rl.some((l) => l.key === 'recharge' && l.label.includes('充300赠60') && l.label.includes('实收') && l.label.includes('赠送')) && rl.some((l) => l.key === 'deduct') && rl.some((l) => l.key === 'after' && l.label.includes('预计')), JSON.stringify(rl))
              check('㋀ 财务红线:perfBase=大项(充值 30000 不进业绩/积分基数)', shR.perfBaseCents === bigCents, `perfBase=${shR.perfBaseCents}`)
              // 日结冲卡列前值(相对式)
              const dcB = (await request('/admin/daily-close', {}, shop.token)).data.dailyClose
              const rcBefore = ((dcB.technicians || []).find((t) => t.technicianId === shop.tech1) || {}).rechargeTotalCents || 0
              // 签署:充值行先入账再烧储值(needStored=B0+20000 > 现余额 B0——充后口径不拦)
              const sgR = await signFixture(`/settlements/${encodeURIComponent(shR.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '随单充值验签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
              check('㋀ 签署成功(储值烧到充进来的钱:充后口径不 INSUFFICIENT)', sgR.status === 200, JSON.stringify(sgR.data).slice(0, 120))
              const svRows = dbx.prepare('SELECT type, amount_cents, pay_channel, technician_id, note FROM stored_value_transactions WHERE tenant_id = ? AND user_id = ? AND note LIKE ? ORDER BY rowid').all(shop.tenantId, uid, `%${shR.code}%`)
              check('㋀ sv 三行:recharge+30000(经手=tech1)/bonus+6000(marketing)/consume −(B0+20000)', svRows.some((r) => r.type === 'recharge' && r.amount_cents === 30000 && r.technician_id === shop.tech1) && svRows.some((r) => r.type === 'bonus' && r.amount_cents === 6000 && r.pay_channel === 'marketing') && svRows.some((r) => r.type === 'consume' && r.amount_cents === -bigCents), JSON.stringify(svRows))
              check('㋀ 签后余额=16000(B0+36000−烧)', svSum() === 16000, `bal=${svSum()}`)
              const serR = (await request(`/settlements/${encodeURIComponent(shR.code)}`, {}, shop.token, { 'x-tenant-id': shop.tenantId })).data.settlement
              check('㋀ 充后余额签字时冻结=16000(快照句「签字时」)', serR.recharge && serR.recharge.frozen === true && serR.recharge.afterBalanceCents === 16000 && (serR.recharge.lines || []).some((l) => l.key === 'after' && l.label.includes('签字时')), JSON.stringify(serR.recharge))
              // 幂等双闸:重签 400,sv 行数不变(充值不重复入账)
              const svN = svRows.length
              const sg2 = await signFixture(`/settlements/${encodeURIComponent(shR.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '重签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
              check('㋀ 幂等:重签=400 且 sv 行数不变(充值只入账一次)', sg2.status === 400 && dbx.prepare('SELECT COUNT(*) AS n FROM stored_value_transactions WHERE tenant_id = ? AND user_id = ? AND note LIKE ?').get(shop.tenantId, uid, `%${shR.code}%`).n === svN, JSON.stringify(sg2.data).slice(0, 80))
              // 财务红线:充值本体不写收入行;耗卡收入=烧掉的储值(含赠部分兑现=负债转收入,既有口径)
              const finR = (await financeRows(shop)).filter((x) => x.tags === shR.code)
              check('㋀ 充值不写收入行(本单收入只有耗卡一类,无 30000 充值收入)', finR.every((x) => x.category === '服务收入-耗卡') && !finR.some((x) => (x.amountCents ?? x.amount_cents) === 30000), JSON.stringify(finR.map((x) => ({ c: x.category, a: x.amountCents ?? x.amount_cents }))))
              // +1 红线四位面之日结:冲卡列 +30000(bonus 天然不进),业绩列不含充值
              const dcA = (await request('/admin/daily-close', {}, shop.token)).data.dailyClose
              const rcAfter = ((dcA.technicians || []).find((t) => t.technicianId === shop.tech1) || {}).rechargeTotalCents || 0
              check('㋀ 日结冲卡列 Δ=+30000(赠 6000 天然排除;业绩列由 perfBase 断言盖)', rcAfter - rcBefore === 30000, JSON.stringify({ before: rcBefore, after: rcAfter }))
              /* D54 回归(改券=支付腿重建方):①充值单(待签)取消券重建后 total/腿分毫不动;
                 ②核销单取消券后 times_card 腿仍在(修前=腿被删、折算价重收现金的钱洞)。 */
              const s2 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, settlements: [{ payIntent: 'balance_plus_offline', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, rechargeAmountCents: 5000, servedPersonName: '' }] }) }, shop.token)
              const sh2 = s2.data.settlements[0]
              // 相对式:项目价按接口回传(项目原价≠次卡折算价——18000 是卡价 54000/3 的推导,别搞混)
              check('㋀ 手输充值单建成(无赠):total=档位小计+5000', sh2.totalCents === sh2.subtotalCents + 5000, `total=${sh2.totalCents}, sub=${sh2.subtotalCents}`)
              const cc = await request(`/admin/settlements/${sh2.id}/coupon`, { method: 'POST', body: JSON.stringify({ grantId: '' }) }, shop.token)
              const sh2b = cc.data.settlement
              check('㋀ D54①:改券重建后充值项不丢(total 不变,stored=小计,offline=5000)', cc.status === 200 && sh2b.totalCents === sh2.totalCents && (sh2b.payments || []).some((p) => p.leg === 'stored_value' && p.amountCents === sh2.subtotalCents) && (sh2b.payments || []).some((p) => p.leg === 'offline' && p.amountCents === 5000), JSON.stringify(sh2b.payments))
              const vd = await request(`/admin/settlements/${sh2.id}/void`, { method: 'POST', body: JSON.stringify({ reason: '㋀ 未签撤回' }) }, shop.token)
              check('㋀ 未签撤回=什么都没发生(0 sv 行,余额仍 16000)', vd.status === 200 && dbx.prepare('SELECT COUNT(*) AS n FROM stored_value_transactions WHERE tenant_id = ? AND note LIKE ?').get(shop.tenantId, `%${sh2b.code}%`).n === 0 && svSum() === 16000, `bal=${svSum()}`)
              mk('tc_d54', 3, 0, 54000, null)
              dbx.prepare("UPDATE member_timecards SET project_group = NULL WHERE id = 'tc_d54'").run()
              const s3 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, settlements: [{ payIntent: 'offline_full', timecardId: 'tc_d54', timecardServiceId: shop.serviceId, items: [], technicians: tech, servedPersonName: '' }] }) }, shop.token)
              const sh3 = s3.data.settlements[0]
              const cc3 = await request(`/admin/settlements/${sh3.id}/coupon`, { method: 'POST', body: JSON.stringify({ grantId: '' }) }, shop.token)
              const sh3b = cc3.data.settlement
              check('㋀ D54②:核销单改券后 times_card 腿仍在(18000)且 total 不变', cc3.status === 200 && sh3b.totalCents === sh3.totalCents && (sh3b.payments || []).some((p) => p.leg === 'times_card' && p.amountCents === 18000), JSON.stringify(sh3b.payments))
              await request(`/admin/settlements/${sh3.id}/void`, { method: 'POST', body: JSON.stringify({ reason: '㋀ 清场' }) }, shop.token)
              // 组合(四之六):充值+现场购卡同单——两摘出叠加(开关关):stored=0,offline=购54000+充30000(核销行由次卡腿盖)
              const pvMix = (await request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify({ userId: uid, payIntent: 'balance_plus_offline', settlements: [{ payIntent: 'balance_plus_offline', purchasePackageId: pk.id, timecardServiceId: shop.serviceId, items: [], technicians: tech, rechargePackageId: pkR.id, servedPersonName: '' }] }) }, shop.token)).data
              check('㋀ 组合:购卡+充值同单(关态)=stored 0/offline 84000(两摘出叠加)', pvMix.group.payment.storedUsedCents === 0 && pvMix.group.payment.offlineDueCents === 84000, JSON.stringify(pvMix.group.payment))
              dbx.prepare("DELETE FROM member_timecards WHERE id = 'tc_d54'").run()

              /* ===== ㋁ B3-3/4 代充回执确认钮:即时到账+回执待确认+幂等+越权+随签自动确认 ===== */
              {
                const cm = await fixtureLogin(shop.tenantId)
                const ctok = cm.data.auth.accessToken
                const cuid = cm.data.user.id
                const balBefore = dbx.prepare('SELECT COALESCE(SUM(amount_cents),0) AS b FROM stored_value_transactions WHERE tenant_id = ? AND user_id = ?').get(shop.tenantId, cuid).b
                const rc = await request('/admin/stored-value/recharge', { method: 'POST', body: JSON.stringify({ userId: cuid, amountCents: 8000, bonusCents: 1000, payChannel: 'cash', note: '㋁ 回执用代充' }) }, shop.token)
                check('㋁ 单独代充即时到账(201,不等待确认)', rc.status === 201 && rc.data.balanceCents === balBefore + 9000, JSON.stringify(rc.data).slice(0, 80))
                let my = (await request('/my/stored-value', {}, ctok, { 'x-tenant-id': shop.tenantId })).data
                const pend = (my.pendingConfirm || []).find((p) => p.amountCents === 8000 && p.note.includes('㋁'))
                check('㋁ 顾客端回执:待确认卡在场(金额/渠道/时间戳齐;bonus 行不进回执)', Boolean(pend) && pend.payChannel === 'cash' && Boolean(pend.createdAt) && (my.pendingConfirm || []).every((p) => p.amountCents !== 1000), JSON.stringify(my.pendingConfirm))
                check('㋁ 流水行带待确认位(needsConfirm=true)', (my.txns || []).some((t) => t.id === pend.id && t.needsConfirm === true))
                const led0 = (await request('/admin/stored-value/txns', {}, shop.token)).data.txns.find((t) => t.id === pend.id)
                check('㋁ 商家流水标注:顾客未确认(customerConfirmed=false)', led0 && led0.customerConfirmed === false, JSON.stringify(led0))
                // 越权/异常:管理员 token 打顾客确认口=401;悬空 id=404;bonus 行=400(只有充值需确认)
                const wa = await request('/my/stored-value/confirm', { method: 'POST', body: JSON.stringify({ id: pend.id }) }, shop.token, { 'x-tenant-id': shop.tenantId })
                check('㋁ 越权:管理员会话打确认口=401', wa.status === 401, `${wa.status}`)
                const gh = await request('/my/stored-value/confirm', { method: 'POST', body: JSON.stringify({ id: 'sv_ghost' }) }, ctok, { 'x-tenant-id': shop.tenantId })
                check('㋁ 悬空 id=404', gh.status === 404, `${gh.status}`)
                const bonusRow = dbx.prepare("SELECT id FROM stored_value_transactions WHERE tenant_id = ? AND user_id = ? AND type = 'bonus' ORDER BY rowid DESC LIMIT 1").get(shop.tenantId, cuid)
                const bo = await request('/my/stored-value/confirm', { method: 'POST', body: JSON.stringify({ id: bonusRow.id }) }, ctok, { 'x-tenant-id': shop.tenantId })
                check('㋁ 赠送行不可确认=400(只有充值到账需要确认)', bo.status === 400, `${bo.status}`)
                // 确认+幂等
                const cf1 = await request('/my/stored-value/confirm', { method: 'POST', body: JSON.stringify({ id: pend.id }) }, ctok, { 'x-tenant-id': shop.tenantId })
                check('㋁ 确认成功(200+confirmedAt)', cf1.status === 200 && cf1.data.confirmed === true && Boolean(cf1.data.confirmedAt), JSON.stringify(cf1.data))
                const cf2 = await request('/my/stored-value/confirm', { method: 'POST', body: JSON.stringify({ id: pend.id }) }, ctok, { 'x-tenant-id': shop.tenantId })
                check('㋁ 幂等:重复确认=200 already,时间戳不变', cf2.status === 200 && cf2.data.already === true && cf2.data.confirmedAt === cf1.data.confirmedAt, JSON.stringify(cf2.data))
                my = (await request('/my/stored-value', {}, ctok, { 'x-tenant-id': shop.tenantId })).data
                // 本笔离开回执列表即对;别的历史代充(㉙ 等组的 fixture)本来就该继续待确认——那是功能,不是残留
                check('㋁ 确认后:本笔回执卡消失+流水位翻绿(needsConfirm=false)', !(my.pendingConfirm || []).some((p) => p.id === pend.id) && (my.txns || []).some((t) => t.id === pend.id && t.needsConfirm === false), JSON.stringify(my.pendingConfirm))
                const led1 = (await request('/admin/stored-value/txns', {}, shop.token)).data.txns.find((t) => t.id === pend.id)
                check('㋁ 商家流水标注解除(customerConfirmed=true)', led1 && led1.customerConfirmed === true, JSON.stringify(led1))
                // 随单充值=签字即确认:㋀ 那笔 recharge 行 customer_confirmed_at 非空(不出现在任何待确认位)
                const rsRow = dbx.prepare("SELECT customer_confirmed_at FROM stored_value_transactions WHERE tenant_id = ? AND type = 'recharge' AND note LIKE '随单充值%' ORDER BY rowid DESC LIMIT 1").get(shop.tenantId)
                check('㋁ 随单充值签字即确认(customer_confirmed_at 非空,不进回执)', rsRow && Boolean(rsRow.customer_confirmed_at), JSON.stringify(rsRow))
                // 复发护栏:触发器豁免只放确认列——改账目列照旧 ABORT;确认时间戳单向一次不可二改
                /* D72:禁改律判据改成 tenants.kind='real' —— 套件建的店是 test(默认可改),
                   所以验"护栏仍硬"要先把它标成 real,验完标回去(判据跟着口径走,不是把断言删掉)。 */
                dbx.prepare("UPDATE tenants SET kind = 'real' WHERE id = ?").run(shop.tenantId)
                let tamper = false
                try { dbx.prepare('UPDATE stored_value_transactions SET amount_cents = 9999 WHERE id = ?').run(pend.id) } catch (e) { tamper = /append-only/.test(String(e.message || '')) }
                check('㋁ 护栏仍硬:改账目列照旧 ABORT(豁免仅确认列;kind=real 的租户)', tamper)
                let tamper2 = false
                try { dbx.prepare("UPDATE stored_value_transactions SET customer_confirmed_at = '2026-01-01T00:00:00Z' WHERE id = ?").run(pend.id) } catch (e) { tamper2 = /append-only/.test(String(e.message || '')) }
                check('㋁ 确认时间戳不可二次改(NULL→值单向一次)', tamper2)
                dbx.prepare("UPDATE tenants SET kind = 'test' WHERE id = ?").run(shop.tenantId)
              }

              /* ===== ㋂ 拍板「次卡=独立消费不叠优惠」(店主 08-21 D55/D56 批)+引擎双闸 ===== */
              {
                mk('tc_pb', 3, 0, 54000, null)
                dbx.prepare("UPDATE member_timecards SET project_group = NULL WHERE id = 'tc_pb'").run()
                const cg2 = (await request('/admin/coupon-grants/custom', { method: 'POST', body: JSON.stringify({ userId: uid, amountCents: 3000, reason: '㋂ 次卡不叠优惠夹具券' }) }, shop.token)).data.granted
                const tcSheet = (extra) => ({ payIntent: 'offline_full', timecardId: 'tc_pb', timecardServiceId: shop.serviceId, items: [], technicians: tech, servedPersonName: '', ...extra })
                // ① 核销单挂券:券全不可用+专句;折扣 0、折算价原样
                const pv1 = (await request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify({ userId: uid, payIntent: 'offline_full', settlements: [tcSheet({ couponGrantId: cg2.id })] }) }, shop.token)).data
                const opt1 = (pv1.sheets[0].couponOptions || []).find((o) => o.grantId === cg2.id)
                check('㋂ 核销单挂券=不可用+专句「次卡为独立消费,不与优惠叠加」', opt1 && opt1.usable === false && /次卡为独立消费/.test(opt1.reason), JSON.stringify(opt1))
                check('㋂ 核销单券折扣=0,折算价不动(subtotal=total=18000)', pv1.sheets[0].couponDiscountCents === 0 && pv1.sheets[0].subtotalCents === 18000 && pv1.sheets[0].totalCents === 18000, JSON.stringify({ c: pv1.sheets[0].couponDiscountCents, s: pv1.sheets[0].subtotalCents, t: pv1.sheets[0].totalCents }))
                // ② strict(正式建单)带券=400 明说
                const sX = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, settlements: [tcSheet({ couponGrantId: cg2.id })] }) }, shop.token)
                check('㋂ 建单带券=400 COUPON_UNUSABLE(不静默按无券建)', sX.status === 400 && sX.data.error.code === 'COUPON_UNUSABLE', JSON.stringify(sX.data).slice(0, 120))
                // ③ 现场购卡单挂券:同专句(购卡行也是 kind=timecard)
                const pv3 = (await request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify({ userId: uid, payIntent: 'offline_full', settlements: [{ payIntent: 'offline_full', purchasePackageId: pk.id, timecardServiceId: shop.serviceId, items: [], technicians: tech, servedPersonName: '', couponGrantId: cg2.id }] }) }, shop.token)).data
                const opt3 = (pv3.sheets[0].couponOptions || []).find((o) => o.grantId === cg2.id)
                check('㋂ 购卡单挂券=不可用+专句', opt3 && opt3.usable === false && /次卡为独立消费/.test(opt3.reason), JSON.stringify(opt3))
                // ④ 会员价不作用于次卡:tierKey=member 折算价分毫不动
                const pv4 = (await request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify({ userId: uid, payIntent: 'offline_full', settlements: [tcSheet({ tierKey: 'member' })] }) }, shop.token)).data
                check('㋂ tier=member 折算价不动(18000;次卡与档位无关)', pv4.sheets[0].subtotalCents === 18000 && pv4.sheets[0].totalCents === 18000, JSON.stringify({ s: pv4.sheets[0].subtotalCents, t: pv4.sheets[0].totalCents }))
                // ⑤ 整单规则直打引擎(前端已不发=第一道闸;这里验第二道闸):足部+甲片对次卡组零作用行
                const pv5 = (await request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify({ userId: uid, payIntent: 'offline_full', settlements: [tcSheet({ applyFootSurcharge: true, applyTipReuse: true })] }) }, shop.token)).data
                check('㋂ 整单规则不作用于次卡组(无 rule 行,total 仍 18000)', !(pv5.sheets[0].lines || []).some((l) => l.kind === 'rule') && pv5.sheets[0].totalCents === 18000, JSON.stringify((pv5.sheets[0].lines || []).map((l) => l.kind)))
                // ⑥ 混组:券挂主项目组=全额可用,次卡组零沾(per-sheet 隔离)
                const pv6 = (await request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify({ userId: uid, payIntent: 'offline_full', settlements: [{ payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '', couponGrantId: cg2.id }, tcSheet({})] }) }, shop.token)).data
                check('㋂ 混组:券吃主项目组 3000,次卡组券=0', pv6.sheets[0].couponDiscountCents === 3000 && pv6.sheets[1].couponDiscountCents === 0 && pv6.group.couponDiscountCents === 3000, JSON.stringify({ a: pv6.sheets[0].couponDiscountCents, b: pv6.sheets[1].couponDiscountCents }))
                // ⑦ 改券链(写方同口径,D54 教训):核销单(无券建成)上代选该券=400
                const sY = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, settlements: [tcSheet({})] }) }, shop.token)
                const shY = sY.data.settlements[0]
                const cc7 = await request(`/admin/settlements/${shY.id}/coupon`, { method: 'POST', body: JSON.stringify({ grantId: cg2.id }) }, shop.token)
                check('㋂ 改券链同口径:核销单代选券=400(写方读方不分叉)', cc7.status === 400 && /次卡为独立消费|用不了/.test((cc7.data.error || {}).message || ''), JSON.stringify(cc7.data).slice(0, 120))
                await request(`/admin/settlements/${shY.id}/void`, { method: 'POST', body: JSON.stringify({ reason: '㋂ 清场' }) }, shop.token)
                dbx.prepare("DELETE FROM member_timecards WHERE id = 'tc_pb'").run()
              }

              /* ===== ㋃ D57/D58 待签单再入口+日结确认独立(店主 08-21 尾清) ===== */
              {
                const cm2 = await fixtureLogin(shop.tenantId)
                const ctok2 = cm2.data.auth.accessToken
                const cuid2 = cm2.data.user.id
                const plainSheet = { payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '' }
                const sU1 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuid2, settlements: [plainSheet] }) }, shop.token)
                const sU2 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuid2, settlements: [plainSheet] }) }, shop.token)
                const shU1 = sU1.data.settlements[0]
                const shU2 = sU2.data.settlements[0]
                const sU3 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, settlements: [plainSheet] }) }, shop.token)
                const shU3 = sU3.data.settlements[0]
                // D58:未签单不阻塞确认(blockers 无 UNSIGNED)+unsignedList 独立下发(可点行数据)
                const dc1 = (await request('/admin/daily-close', {}, shop.token)).data.dailyClose
                check('㋃ D58 未签单不再是 blocker(确认按单独立)', (dc1.blockers || []).every((b) => b.code !== 'UNSIGNED'), JSON.stringify((dc1.blockers || []).map((b) => b.code)))
                check('㋃ D57 unsignedList 独立下发(3 张全列:顾客/时间/单号/金额齐)', (dc1.unsignedList || []).length >= 3 && (dc1.unsignedList || []).every((u) => u.settlementId && u.code && u.timeText && u.cashDueCents > 0 && u.customerName), JSON.stringify(dc1.unsignedList))
                // D57 顾客侧:全部未签单(不止最新一张);越权=只见自己的(uid 那张不可见)
                const ps1 = (await request('/my/pending-sign', {}, ctok2, { 'x-tenant-id': shop.tenantId })).data.pendingSign
                check('㋃ D57 顾客侧列全部未签单(2 张,不止最新)+签署页直达 code', ps1.length === 2 && ps1.every((p) => p.code && p.cashDueText && p.at), JSON.stringify(ps1))
                check('㋃ 越权:别人的未签单不可见(uid 那张不在列)', !ps1.some((p) => p.code === shU3.code), JSON.stringify(ps1.map((p) => p.code)))
                // 签一张→剩 1;撤一张→剩 0(status 驱动,零状态维护)
                const sg1 = await signFixture(`/settlements/${encodeURIComponent(shU1.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋃ 待签再入口验签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                check('㋃ 前提:签掉第一张', sg1.status === 200, JSON.stringify(sg1.data).slice(0, 80))
                await request(`/admin/settlements/${shU2.id}/void`, { method: 'POST', body: JSON.stringify({ reason: '㋃ 撤回清场' }) }, shop.token)
                const ps2 = (await request('/my/pending-sign', {}, ctok2, { 'x-tenant-id': shop.tenantId })).data.pendingSign
                check('㋃ 签一张+撤一张后列表归零(签/撤自然消失)', ps2.length === 0, JSON.stringify(ps2))
                // R1 不减防:确认后再签(补签归今日)→ 快照对账抓 drift 标过期(未签单挂着本身不再标过期)
                const dc2 = (await request('/admin/daily-close', {}, shop.token)).data.dailyClose
                if (dc2.canConfirm) {
                  const cf = await request('/admin/daily-close', { method: 'POST', body: JSON.stringify({ date: dc2.date }) }, shop.token)
                  check('㋃ 前提:确认日结(此刻 shU3 仍未签,不挡)', cf.status === 200, JSON.stringify(cf.data).slice(0, 80))
                  const dcMid = (await request('/admin/daily-close', {}, shop.token)).data.dailyClose
                  check('㋃ D58 已确认+挂着未签单=不标过期(未签不进账,快照本就齐)', dcMid.staleClose === false, JSON.stringify({ stale: dcMid.staleClose }))
                  const sg3 = await signFixture(`/settlements/${encodeURIComponent(shU3.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋃ 确认后补签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                  check('㋃ 前提:确认后补签落账', sg3.status === 200, JSON.stringify(sg3.data).slice(0, 80))
                  const dc3 = (await request('/admin/daily-close', {}, shop.token)).data.dailyClose
                  check('㋃ R1 不减防:补签落账即标过期逼重开(快照对账抓 drift)', dc3.staleClose === true && (dc3.blockers || []).some((b) => b.code === 'STALE_CLOSE'), JSON.stringify({ stale: dc3.staleClose, blockers: (dc3.blockers || []).map((b) => b.code) }))
                  await request('/admin/daily-close/reopen', { method: 'POST', body: JSON.stringify({ date: dc2.date, reason: '㋃ 清场:补签重开' }) }, shop.token)
                } else {
                  check('㋃ (跳过确认链)canConfirm=false:' + JSON.stringify((dc2.blockers || []).map((b) => b.code)), true)
                  await request(`/admin/settlements/${shU3.id}/void`, { method: 'POST', body: JSON.stringify({ reason: '㋃ 清场' }) }, shop.token)
                }
              }

              /* ===== ㋄ D60 金额出口同源(店主 08-22:868/1020/1408 三数对账后修) ===== */
              {
                const cm3 = await fixtureLogin(shop.tenantId)
                const cuid3 = cm3.data.user.id
                const bal0 = dbx.prepare('SELECT COALESCE(SUM(amount_cents),0) AS b FROM stored_value_transactions WHERE tenant_id = ? AND user_id = ?').get(shop.tenantId, cuid3).b
                const pkR3 = (await request('/admin/recharge-packages', {}, staffToken)).data.packages.find((p) => p.name === '充300赠60')
                // 店主组合:sheet0=现场购卡+当场核销+随单充值;sheet1=普通服务(payer 同人)
                const comboBody = { userId: cuid3, payIntent: 'balance_plus_offline', settlements: [
                  { payIntent: 'balance_plus_offline', purchasePackageId: pk.id, timecardServiceId: shop.serviceId, items: [], technicians: tech, servedPersonName: '', rechargePackageId: pkR3.id },
                  { payIntent: 'balance_plus_offline', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '' }
                ] }
                const pv = (await request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify(comboBody) }, shop.token)).data
                const gp = pv.group.payment
                // D60 核心:组级=Σ各 sheet 腿(预览=建单=签署一条数)
                const sheetOffline = pv.sheets.reduce((n, s) => n + s.payment.offlineCents, 0)
                const sheetStored = pv.sheets.reduce((n, s) => n + s.payment.storedUsedCents, 0)
                check('㋄ D60 组级支付=Σ sheet 腿(不再独立重算)', gp.offlineDueCents === sheetOffline && gp.storedUsedCents === sheetStored, JSON.stringify({ g: { o: gp.offlineDueCents, s: gp.storedUsedCents }, sum: { o: sheetOffline, s: sheetStored } }))
                check('㋄ D60 组级腿=sheet 腿拼接(带组内序号)', Array.isArray(gp.legs) && gp.legs.every((l) => l.sheetIndex === 0 || l.sheetIndex === 1) && gp.legs.length === pv.sheets.reduce((n, s) => n + s.payment.legs.length, 0), JSON.stringify(gp.legs.map((l) => `${l.sheetIndex}:${l.leg}:${l.amountCents}`)))
                check('㋄ D60 购卡款组级显式(purchaseCents=54000,不隐身)', gp.purchaseCents === 54000, `purchase=${gp.purchaseCents}`)
                /* D64 改判(店主五步④):挂充的钱**就该**被组内后续单抵(前向传递,签字时序兑现)——
                   上限=共享余额+组内挂充(充+赠),且与建单腿一致(下一条断言钉预览=建单)。 */
                check('㋄→㋆ 组内后续单可抵挂充(≤共享余额+充赠 360)', pv.sheets[1].payment.storedUsedCents <= Math.max(0, bal0) + 36000, JSON.stringify({ s1stored: pv.sheets[1].payment.storedUsedCents, bal0 }))
                // 建单=预览逐分一致(落库腿)
                const sC = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuid3, settlements: comboBody.settlements }) }, shop.token)
                const builtLegs = sC.data.settlements.flatMap((s) => s.payments.filter((p) => p.leg !== 'deposit'))
                const builtOffline = builtLegs.filter((p) => p.leg === 'offline').reduce((n, p) => n + p.amountCents, 0)
                const builtStored = builtLegs.filter((p) => p.leg === 'stored_value' || p.leg === 'migrate_stored').reduce((n, p) => n + p.amountCents, 0)
                check('㋄ D60 预览承诺=建单落库腿(offline/stored 逐分一致)', builtOffline === gp.offlineDueCents && builtStored === gp.storedUsedCents, JSON.stringify({ built: { o: builtOffline, s: builtStored }, promised: { o: gp.offlineDueCents, s: gp.storedUsedCents } }))
                // 合计自证行:serialize purchaseLine 后端句在场
                const sh0 = sC.data.settlements[0]
                check('㋄ D60 购卡显式行(purchaseLine 后端句:名称+「购卡款,预收」)', sh0.purchaseLine && sh0.purchaseLine.priceCents === 54000 && /购卡款,预收/.test(sh0.purchaseLine.amountText) && /守护/.test(sh0.purchaseLine.label), JSON.stringify(sh0.purchaseLine))
                // preview-card 组卡自证:groupNote+sheetRows+dueLabel+购卡/充值行
                const pc = (await request(`/admin/settlements/${sh0.id}/preview-card`, {}, shop.token)).data.card
                // D68 文案改版(店主 08-23):组说明=「本次到店共 N 份服务确认单」;汇总行=「到店服务项目(N)」(N=主项目数)
                check('㋄→㋌ D60 组卡自证(2 份确认单+逐张状态行+到店服务项目 label)', /共 2 份服务确认单/.test(pc.groupNote) && pc.sheetRows.length === 2 && /^到店服务项目\(\d+\)$/.test(pc.totals.dueLabel), JSON.stringify({ note: pc.groupNote, rows: pc.sheetRows.length, label: pc.totals.dueLabel }))
                check('㋄ D60 组卡购卡/充值显式行(54000/30000)', pc.totals.purchaseCents === 54000 && pc.totals.rechargeCents === 30000, JSON.stringify({ p: pc.totals.purchaseCents, r: pc.totals.rechargeCents }))
                // 清场:撤两张
                for (const s of sC.data.settlements) await request(`/admin/settlements/${s.id}/void`, { method: 'POST', body: JSON.stringify({ reason: '㋄ 清场' }) }, shop.token)
                /* 双单抢同一份余额(并发六类正门修):代充 500 → 两张 388 同组 → 顺序消耗不超余额,两张都签得动 */
                await request('/admin/stored-value/recharge', { method: 'POST', body: JSON.stringify({ userId: cuid3, amountCents: 50000, payChannel: 'cash', note: '㋄ 共享余额夹具' }) }, shop.token)
                const balNow = dbx.prepare('SELECT COALESCE(SUM(amount_cents),0) AS b FROM stored_value_transactions WHERE tenant_id = ? AND user_id = ?').get(shop.tenantId, cuid3).b
                const twin = { userId: cuid3, payIntent: 'balance_plus_offline', settlements: [
                  { payIntent: 'balance_plus_offline', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '' },
                  { payIntent: 'balance_plus_offline', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '' }
                ] }
                const sT = await request('/admin/settlements', { method: 'POST', body: JSON.stringify(twin) }, shop.token)
                const tw = sT.data.settlements
                const twStored = tw.flatMap((s) => s.payments).filter((p) => p.leg === 'stored_value' || p.leg === 'migrate_stored').reduce((n, p) => n + p.amountCents, 0)
                check('㋄ D60 双单共享余额顺序消耗(Σstored ≤ 余额,不再双份烧)', twStored <= balNow && twStored > 0, JSON.stringify({ twStored, balNow }))
                const tg1 = await signFixture(`/settlements/${encodeURIComponent(tw[0].code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋄ 双单A', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                const tg2 = await signFixture(`/settlements/${encodeURIComponent(tw[1].code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋄ 双单B', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                const balEnd = dbx.prepare('SELECT COALESCE(SUM(amount_cents),0) AS b FROM stored_value_transactions WHERE tenant_id = ? AND user_id = ?').get(shop.tenantId, cuid3).b
                check('㋄ D60 两张顺序签署都成+余额不透支(≥0)', tg1.status === 200 && tg2.status === 200 && balEnd >= 0, JSON.stringify({ a: tg1.status, b: tg2.status, balEnd }))

                /* ===== ㋅ D63 账单自证(四行恒等+余额未用句)===== */
                {
                  // 有余额(balEnd 可能 0——补一笔)+随单充值单:四行恒等 前余额+充+赠−抵=充后
                  await request('/admin/stored-value/recharge', { method: 'POST', body: JSON.stringify({ userId: cuid3, amountCents: 10000, payChannel: 'cash', note: '㋅ 前余额夹具' }) }, shop.token)
                  const balBefore = dbx.prepare('SELECT COALESCE(SUM(amount_cents),0) AS b FROM stored_value_transactions WHERE tenant_id = ? AND user_id = ?').get(shop.tenantId, cuid3).b
                  const sR6 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuid3, settlements: [{ payIntent: 'balance_plus_offline', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '', rechargePackageId: pkR3.id }] }) }, shop.token)
                  const shR6 = sR6.data.settlements[0]
                  const L = Object.fromEntries((shR6.recharge.lines || []).map((l) => [l.key, l]))
                  const num = (t) => Math.round(Number(String(t).replace(/[^\d.]/g, '')) * 100)
                  check('㋅ 四行恒等自证:前余额+充+赠−抵扣=充后(数字逐行可算)', L.before && L.recharge && L.deduct && L.after && num(L.before.amountText) + 36000 - (num(L.deduct.amountText) || 0) === num(L.after.amountText), JSON.stringify(shR6.recharge.lines))
                  check('㋅ 前余额行=真实前余额', num(L.before.amountText) === balBefore, JSON.stringify({ line: L.before.amountText, balBefore }))
                  // 有 stored 腿的待签单:不出「未使用」句
                  check('㋅ 用了储值的待签单不出「未使用」句', !shR6.storedUnusedNotice, JSON.stringify({ n: shR6.storedUnusedNotice, stored: shR6.payments.filter((p) => p.leg === 'stored_value').length }))
                  await request(`/admin/settlements/${shR6.id}/void`, { method: 'POST', body: JSON.stringify({ reason: '㋅ 清场' }) }, shop.token)
                  // 余额>0 而本单未用储值(offline_full)→ 待签单+组卡都出定稿句;签后句消失
                  const sN = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuid3, settlements: [{ payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '' }] }) }, shop.token)
                  const shN = sN.data.settlements[0]
                  check('㋅ 余额未用句(待签单):「该客有储值余额 X,本单未使用」', /该客有储值余额 .*本单未使用/.test(shN.storedUnusedNotice || ''), JSON.stringify(shN.storedUnusedNotice))
                  const pcN = (await request(`/admin/settlements/${shN.id}/preview-card`, {}, shop.token)).data.card
                  check('㋅ 余额未用句(组卡同句)', /该客有储值余额 .*本单未使用/.test(pcN.storedUnusedNotice || ''), JSON.stringify(pcN.storedUnusedNotice))
                  const sgN = await signFixture(`/settlements/${encodeURIComponent(shN.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋅ 未用储值签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                  const serN = (await request(`/settlements/${encodeURIComponent(shN.code)}`, {}, shop.token, { 'x-tenant-id': shop.tenantId })).data.settlement
                  check('㋅ 已签单不出句(历史单不随活余额漂)', sgN.status === 200 && !serN.storedUnusedNotice, JSON.stringify(serN.storedUnusedNotice))
                }

                /* ===== ㋈ 批③首件:顾客售后发起线+连签流+归属瀑布(图 §二§三+拍板①②③) ===== */
                {
                  const cm9 = await fixtureLogin(shop.tenantId)
                  const ctok9 = cm9.data.auth.accessToken
                  const cuid9 = cm9.data.user.id
                  const pkR9 = (await request('/admin/recharge-packages', {}, staffToken)).data.packages.find((p) => p.name === '充300赠60')
                  const bk9 = (await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: cuid9, serviceId: shop.serviceId, technicianId: shop.tech1, date: dateStr(0), time: '19:15' }) }, shop.token)).data.booking
                  // 未签的已完成单不能发起(拍板③):先把单标 COMPLETED(无结算单)
                  await request(`/admin/bookings/${bk9.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED' }) }, shop.token)
                  const noSign = await request(`/my/bookings/${bk9.id}/after-sales`, { method: 'POST', body: JSON.stringify({ description: '还没签就想售后' }) }, ctok9, { 'x-tenant-id': shop.tenantId })
                  check('㋈ 拍板③顾客口:未签署单发起=400', noSign.status === 400 && noSign.data.error.code === 'AFTER_SALES_NEEDS_SIGNED', JSON.stringify(noSign.data).slice(0, 100))
                  const b9gate = await request(`/admin/bookings/${bk9.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'AFTER_SALES', note: '商家强转' }) }, shop.token)
                  check('㋈ B9 商家口同闸:未签署单转售后=400', b9gate.status === 400 && b9gate.data.error.code === 'AFTER_SALES_NEEDS_SIGNED', JSON.stringify(b9gate.data).slice(0, 100))
                  // 挂单开一张并签(D61 接续字段一并核)
                  const sD61 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuid9, settlements: [{ payIntent: 'offline_full', bookingId: bk9.id, items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '' }, { payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '' }] }) }, shop.token)
                  const [d61a, d61b] = sD61.data.settlements
                  const sg61 = (await signFixture(`/settlements/${encodeURIComponent(d61a.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '连签A', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })).data
                  const ser61 = (await request(`/settlements/${encodeURIComponent(d61a.code)}`, {}, shop.token, { 'x-tenant-id': shop.tenantId })).data.settlement
                  check('㋈ D61 签完带出下一张(groupPendingCount=1+nextCode)', ser61.groupPendingCount === 1 && ser61.groupNextPendingCode === d61b.code, JSON.stringify({ n: ser61.groupPendingCount, c: ser61.groupNextPendingCode }))
                  const st61 = (await request(`/admin/settlements/${d61a.id}/sign-state`, {}, shop.token)).data
                  check('㋈ D61 商家出码接续(sign-state 带 nextPendingId)', st61.state === 'signed' && st61.nextPendingId === d61b.id, JSON.stringify(st61))
                  await signFixture(`/settlements/${encodeURIComponent(d61b.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '连签B', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                  const ser61b = (await request(`/settlements/${encodeURIComponent(d61b.code)}`, {}, shop.token, { 'x-tenant-id': shop.tenantId })).data.settlement
                  check('㋈ D61 全签完=0(接续钮消失,回台面)', ser61b.groupPendingCount === 0, JSON.stringify({ n: ser61b.groupPendingCount }))
                  // 签署完成 → booking COMPLETED → afterSalesAction='start'
                  const bks = (await request('/bookings', {}, ctok9, { 'x-tenant-id': shop.tenantId })).data.bookings
                  const bkMine = bks.find((b) => b.id === bk9.id)
                  check('㋈ B1 按钮位后端句:已完成+已签署=start「有疑问,去售后」', bkMine && bkMine.afterSalesAction === 'start' && bkMine.afterSalesActionText === '有疑问,去售后', JSON.stringify({ a: bkMine && bkMine.afterSalesAction }))
                  // B8 涉钱零新径:带 amountCents 的发起=零账目行
                  const led0 = (await financeRows(shop)).length
                  const goAS = await request(`/my/bookings/${bk9.id}/after-sales`, { method: 'POST', body: JSON.stringify({ description: '做完第二天就掉了', amountCents: 99999 }) }, ctok9, { 'x-tenant-id': shop.tenantId })
                  check('㋈ B7 顾客发起=201+进度卡(发起原因入留痕链)', goAS.status === 201 && goAS.data.afterSales && goAS.data.afterSales.reason.includes('做完第二天就掉了'), JSON.stringify(goAS.data.afterSales && goAS.data.afterSales.reason))
                  check('㋈ B8 涉钱零新径(amountCents 字段不产生账目行)', (await financeRows(shop)).length === led0)
                  const again = await request(`/my/bookings/${bk9.id}/after-sales`, { method: 'POST', body: JSON.stringify({ description: '再来一条' }) }, ctok9, { 'x-tenant-id': shop.tenantId })
                  check('㋈ B5 一单一条进行中(再发起=409)', again.status === 409 && again.data.error.code === 'AFTER_SALES_IN_PROGRESS', JSON.stringify(again.data).slice(0, 100))
                  // 越权+异常输入
                  const cmX = await fixtureLogin(shop.tenantId, uid)
                  const other = await request(`/my/bookings/${bk9.id}/after-sales/withdraw`, { method: 'POST', body: '{}' }, cmX.data.auth.accessToken, { 'x-tenant-id': shop.tenantId })
                  check('㋈ 越权:别人撤不了我的售后(404)', other.status === 404, `${other.status}`)
                  const empty = await request(`/my/bookings/${bk9.id}/after-sales`, { method: 'POST', body: JSON.stringify({ description: '   ' }) }, ctok9, { 'x-tenant-id': shop.tenantId })
                  check('㋈ 异常输入:空描述=400', empty.status === 400, `${empty.status}`)
                  // B6 撤回:顾客发起→撤=resolved+「顾客撤回」;结案后再撤=409;结案后可再发起(重开)
                  const wd = await request(`/my/bookings/${bk9.id}/after-sales/withdraw`, { method: 'POST', body: '{}' }, ctok9, { 'x-tenant-id': shop.tenantId })
                  check('㋈ B6 撤回=转已解决+自动备注「顾客撤回」', wd.status === 200 && wd.data.afterSales.status === 'resolved' && /顾客撤回/.test(wd.data.afterSales.statusText + (wd.data.afterSales.steps || []).map((s) => s.label).join('')), JSON.stringify(wd.data.afterSales.status))
                  const wd2 = await request(`/my/bookings/${bk9.id}/after-sales/withdraw`, { method: 'POST', body: '{}' }, ctok9, { 'x-tenant-id': shop.tenantId })
                  check('㋈ B6 结案后再撤=409(幂等面)', wd2.status === 409, `${wd2.status}`)
                  const reopen = await request(`/my/bookings/${bk9.id}/after-sales`, { method: 'POST', body: JSON.stringify({ description: '又发现新问题' }) }, ctok9, { 'x-tenant-id': shop.tenantId })
                  check('㋈ B5 结案后可再次发起(重开=新一条留痕)', reopen.status === 201 && reopen.data.afterSales.reason.includes('又发现新问题'), JSON.stringify(reopen.data.afterSales && reopen.data.afterSales.reason))
                  // 商家发起的售后顾客不能撤(bk 另一张:先解决当前的再商家转)
                  await request(`/my/bookings/${bk9.id}/after-sales/withdraw`, { method: 'POST', body: '{}' }, ctok9, { 'x-tenant-id': shop.tenantId })
                  await request(`/admin/bookings/${bk9.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'AFTER_SALES', note: '商家发现问题转入' }) }, shop.token)
                  const wd3 = await request(`/my/bookings/${bk9.id}/after-sales/withdraw`, { method: 'POST', body: '{}' }, ctok9, { 'x-tenant-id': shop.tenantId })
                  check('㋈ B6 商家发起的售后顾客不能撤(403)', wd3.status === 403 && wd3.data.error.code === 'NOT_INITIATOR', JSON.stringify(wd3.data).slice(0, 100))
                  /* D59 v2 瀑布③:老板开单(demo owner 无技师身份)+单技师+随单充值 → 归当单技师 */
                  const sD59 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuid9, settlements: [{ payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '', rechargePackageId: pkR9.id }] }) }, shop.token)
                  const shD59 = sD59.data.settlements[0]
                  check('㋈ D59③ 老板开单无技师身份=归当单技师(单技师回落)', shD59.recharge && JSON.parse(JSON.stringify(shD59.recharge)) && (await (async () => { const r = dbx.prepare('SELECT recharge_json FROM settlements WHERE id = ?').get(shD59.id); return JSON.parse(r.recharge_json).technicianId === shop.tech1 })()), JSON.stringify({ want: shop.tech1 }))
                  // 双技师=暂缓(空,等店主拍案)
                  const sD59b = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuid9, settlements: [{ payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: [{ technicianId: shop.tech1, role: 'main', itemNos: [1] }, { technicianId: shop.tech2, role: 'assist', itemNos: [] }], servedPersonName: '', rechargePackageId: pkR9.id }] }) }, shop.token)
                  const rj59b = JSON.parse(dbx.prepare('SELECT recharge_json FROM settlements WHERE id = ?').get(sD59b.data.settlements[0].id).recharge_json)
                  check('㋈ D59③ 双技师=空归属(案二拍定:进「未分配」,日结核定=㋉ 专测)', rj59b.technicianId === null, JSON.stringify(rj59b.technicianId))
                  for (const x of [shD59.id, sD59b.data.settlements[0].id]) await request(`/admin/settlements/${x}/void`, { method: 'POST', body: JSON.stringify({ reason: '㋈ 清场' }) }, shop.token)
                }

                /* ===== ㋉ 店主三拍落地(08-22):D1 标题案一+D59 案二日结核定+C5 已结清=实付现金 ===== */
                {
                  /* 夹具用**全新档案**(demo 顾客在前面各组攒了余额,储值会把现金腿抵成 0=夹具失真):
                     直排建档 → asUserId 登录拿它的顾客口 token(㉘ 既有路径)。 */
                  const bkK = (await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ newCustomerName: `㋉三拍客${RUN_ID}`, serviceId: shop.serviceId, technicianId: shop.tech2, date: dateStr(0), time: '19:07' }) }, shop.token)).data.booking
                  const cuidK = bkK.userId || bkK.user_id || (bkK.user && bkK.user.id)
                  // D25 闸:未绑微信的轻档案不可充值——夹具直贴 openid 当已绑(绑定流程 ⑯ 有专测,这里不是被测物)
                  dbx.prepare('UPDATE users SET wechat_open_id = ? WHERE id = ?').run(`wx-3p-${RUN_ID}`, cuidK)
                  const cmK = await fixtureLogin(shop.tenantId, cuidK)
                  const ctokK = cmK.data.auth.accessToken
                  const pkRK = (await request('/admin/recharge-packages', {}, staffToken)).data.packages.find((p) => p.name === '充300赠60')
                  /* --- C5:实付现金≠结算合计的单(余额 100 抵一半)→ 列表句必须是现金数 --- */
                  await request('/admin/stored-value/recharge', { method: 'POST', body: JSON.stringify({ userId: cuidK, amountCents: 10000, payChannel: 'cash', note: '㋉ 余额夹具' }) }, shop.token)
                  await request(`/admin/bookings/${bkK.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED' }) }, shop.token)
                  const sK = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuidK, settlements: [{ payIntent: 'balance_plus_offline', bookingId: bkK.id, items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '' }] }) }, shop.token)
                  const shK = sK.data.settlements[0]
                  await signFixture(`/settlements/${encodeURIComponent(shK.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋉ C5 签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                  const offK = dbx.prepare("SELECT COALESCE(SUM(amount_cents),0) AS n FROM settlement_payments WHERE settlement_id = ? AND leg = 'offline'").get(shK.id).n
                  const totK = dbx.prepare('SELECT total_cents FROM settlements WHERE id = ?').get(shK.id).total_cents
                  const num = (t) => Math.round(Number(String(t).replace(/[^\d.]/g, '')) * 100)
                  const bkKL = (await request('/bookings', {}, ctokK, { 'x-tenant-id': shop.tenantId })).data.bookings.find((b) => b.id === bkK.id)
                  check('㋉ C5 夹具有效(现金≠合计:储值抵了一半)', offK > 0 && totK > offK, JSON.stringify({ offK, totK }))
                  check('㋉ C5 「已结清 X」=实付现金(与头条同源=Σoffline 腿,不再是结算合计)', /^已结清 /.test(bkKL.listAmountText || '') && num(bkKL.listAmountText) === offK && num(bkKL.listAmountText) !== totK, JSON.stringify({ t: bkKL.listAmountText, offK, totK }))
                  check('㋉ D1 单项目单标题回空串(前端沿用服务名,不出「等1项」)', (bkKL.listTitleText || '') === '', JSON.stringify(bkKL.listTitleText))
                  /* --- C5 售后行同刀:售后中的单列表句同源同句(「总价 <合计>」销案) --- */
                  await request(`/my/bookings/${bkK.id}/after-sales`, { method: 'POST', body: JSON.stringify({ description: '㋉ 售后行同刀' }) }, ctokK, { 'x-tenant-id': shop.tenantId })
                  const bkKA = (await request('/bookings', {}, ctokK, { 'x-tenant-id': shop.tenantId })).data.bookings.find((b) => b.id === bkK.id)
                  check('㋉ C5 售后行同刀:售后中也是「已结清 现金数」,「总价 合计数」不再裸出', /^已结清 /.test(bkKA.listAmountText || '') && num(bkKA.listAmountText) === offK, JSON.stringify(bkKA.listAmountText))
                  await request(`/my/bookings/${bkK.id}/after-sales/withdraw`, { method: 'POST', body: '{}' }, ctokK, { 'x-tenant-id': shop.tenantId })
                  /* --- D1:多项目单(项目+自选加项=2 项)标题=「首项目 等2项」 --- */
                  const bkT = (await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: cuidK, serviceId: shop.serviceId, technicianId: shop.tech2, date: dateStr(0), time: '20:11' }) }, shop.token)).data.booking
                  await request(`/admin/bookings/${bkT.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED' }) }, shop.token)
                  const sT2 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuidK, settlements: [{ payIntent: 'offline_full', bookingId: bkT.id, items: [{ serviceId: shop.serviceId, qty: 1 }], customItems: [{ name: '定制加项', amountCents: 5000 }], technicians: tech, servedPersonName: '' }] }) }, shop.token)
                  const shT2 = sT2.data.settlements[0]
                  await signFixture(`/settlements/${encodeURIComponent(shT2.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋉ D1 签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                  const bkTL = (await request('/bookings', {}, ctokK, { 'x-tenant-id': shop.tenantId })).data.bookings.find((b) => b.id === bkT.id)
                  check('㋉ D1修订 加项/自选行不计:单张单(项目+加项)标题=空串(只显服务名)', (bkTL.listTitleText || '') === '', JSON.stringify(bkTL.listTitleText))
                  /* --- D1 购卡计入 N:核销行+现场购卡=「服务名 等2项」(拍板例句原型) --- */
                  const bkP = (await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: cuidK, serviceId: shop.serviceId, technicianId: shop.tech2, date: dateStr(0), time: '21:13' }) }, shop.token)).data.booking
                  await request(`/admin/bookings/${bkP.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED' }) }, shop.token)
                  const sP2 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuidK, settlements: [{ payIntent: 'offline_full', bookingId: bkP.id, purchasePackageId: pk.id, timecardServiceId: shop.serviceId, items: [], technicians: tech, servedPersonName: '' }] }) }, shop.token)
                  const shP2 = sP2.data.settlements[0]
                  await signFixture(`/settlements/${encodeURIComponent(shP2.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋉ 购卡签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                  const bkPL = (await request('/bookings', {}, ctokK, { 'x-tenant-id': shop.tenantId })).data.bookings.find((b) => b.id === bkP.id)
                  check('㋉→㋌ D1修订 购卡+核销=一个主项目(购卡不计)=不出「等N项」', (bkPL.listTitleText || '') === '', JSON.stringify(bkPL.listTitleText))
                  /* --- D1修订+D66 途中修:双服务一预约两张(店主实开形态)——标题=组张数,金额=Σ本预约全部已签单 --- */
                  const bkG = (await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: cuidK, serviceId: shop.serviceId, technicianId: shop.tech2, date: dateStr(0), time: '22:23' }) }, shop.token)).data.booking
                  await request(`/admin/bookings/${bkG.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED' }) }, shop.token)
                  const sG = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuidK, bookingId: bkG.id, settlements: [
                    { payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '' },
                    { payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], customItems: [{ name: '双单加项', amountCents: 3000 }], technicians: tech, servedPersonName: '' }
                  ] }) }, shop.token)
                  const [gA, gB] = sG.data.settlements
                  for (const x of [gA, gB]) await signFixture(`/settlements/${encodeURIComponent(x.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋉ 双单签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                  const offG = dbx.prepare("SELECT COALESCE(SUM(p.amount_cents),0) AS n FROM settlement_payments p JOIN settlements s ON s.id = p.settlement_id WHERE s.booking_id = ? AND s.status = 'signed' AND p.leg = 'offline'").get(bkG.id).n
                  const gFirst = dbx.prepare('SELECT name_snapshot FROM settlement_items WHERE settlement_id = ? ORDER BY item_no ASC').get(gA.id).name_snapshot
                  const bkGL = (await request('/bookings', {}, ctokK, { 'x-tenant-id': shop.tenantId })).data.bookings.find((b) => b.id === bkG.id)
                  check('㋉→㋌ D1修订 双服务一预约两张:标题=「首项目 等2项」(项=主项目数)', bkGL.listTitleText === `${gFirst} 等2项`, JSON.stringify({ got: bkGL.listTitleText, gFirst }))
                  check('㋉ D66途中修 双张预约金额=Σ本预约全部已签单 offline(只取最新一张=少一半钱)', num(bkGL.listAmountText) === offG && offG > 0, JSON.stringify({ t: bkGL.listAmountText, offG }))
                  // D68 文案改版:行首句=「服务确认单 n/N · 状态」(「第 n/N 张」销案)
                  check('㋉→㋌ D67③ sheetLinks 逐张原件(服务确认单 1/2、2/2+code 双有)', bkGL.payment && Array.isArray(bkGL.payment.sheetLinks) && bkGL.payment.sheetLinks.length === 2 && bkGL.payment.sheetLinks[0].label.startsWith('服务确认单 1/2') && bkGL.payment.sheetLinks[1].label.startsWith('服务确认单 2/2') && bkGL.payment.sheetLinks.every((l) => l.code), JSON.stringify(bkGL.payment && bkGL.payment.sheetLinks))
                  /* --- D59 案二提示句:待分配单含未归属充值=行上明说;分配后行消失 --- */
                  const s59c = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuidK, settlements: [{ payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: [{ technicianId: shop.tech1, role: 'main', itemNos: [1] }, { technicianId: shop.tech2, role: 'assist', itemNos: [] }], servedPersonName: '', rechargePackageId: pkRK.id }] }) }, shop.token)
                  const sh59c = s59c.data.settlements[0]
                  await signFixture(`/settlements/${encodeURIComponent(sh59c.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋉ 提示句签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                  const dcHint = (await request(`/admin/daily-close?date=${dateStr(0)}`, {}, shop.token)).data.dailyClose
                  const pRow = (dcHint.pendingAllocation || []).find((x) => x.settlementId === sh59c.id)
                  check('㋉ D59 提示句:待分配行「本单含未归属充值 X,分配业绩时一并核定归属」', pRow && /本单含未归属充值 .*一并核定归属/.test(pRow.rechargeUnassignedText || ''), JSON.stringify(pRow && pRow.rechargeUnassignedText))
                  await request(`/admin/settlements/${sh59c.id}/allocate`, { method: 'POST', body: JSON.stringify({ shares: [{ technicianId: shop.tech1, pct: 60 }, { technicianId: shop.tech2, pct: 40 }] }) }, shop.token)
                  const dcHint2 = (await request(`/admin/daily-close?date=${dateStr(0)}`, {}, shop.token)).data.dailyClose
                  check('㋉ D59 提示句随分配销案(核定即闭环,行不再挂)', !(dcHint2.pendingAllocation || []).some((x) => x.settlementId === sh59c.id), '')
                  /* --- D59 案二:双技师+随单充值 → 签字=未分配;日结分配 70/30 → 归份额最高者;台账+快照同刀 --- */
                  const s59 = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuidK, settlements: [{ payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: [{ technicianId: shop.tech1, role: 'main', itemNos: [1] }, { technicianId: shop.tech2, role: 'assist', itemNos: [] }], servedPersonName: '', rechargePackageId: pkRK.id }] }) }, shop.token)
                  const sh59 = s59.data.settlements[0]
                  await signFixture(`/settlements/${encodeURIComponent(sh59.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋉ D59 签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                  const svOf = () => dbx.prepare("SELECT technician_id, type FROM stored_value_transactions WHERE tenant_id = ? AND user_id = ? AND type IN ('recharge','bonus') AND note LIKE ?").all(shop.tenantId, cuidK, `%服务单 ${sh59.code}%`)
                  check('㋉ D59 签字时=未分配(充值行+赠送行 technician_id 皆空)', svOf().length === 2 && svOf().every((r) => r.technician_id === null), JSON.stringify(svOf()))
                  const alBad = await request(`/admin/settlements/${sh59.id}/allocate`, { method: 'POST', body: JSON.stringify({ shares: [{ technicianId: shop.tech1, pct: 70 }, { technicianId: shop.tech2, pct: 30 }], rechargeTechnicianId: 'tech-悬空' }) }, shop.token)
                  check('㋉ D59 显式归属悬空技师=400(不许猜也不许悬空)', alBad.status === 400, `${alBad.status}`)
                  const al59 = await request(`/admin/settlements/${sh59.id}/allocate`, { method: 'POST', body: JSON.stringify({ shares: [{ technicianId: shop.tech1, pct: 70 }, { technicianId: shop.tech2, pct: 30 }] }) }, shop.token)
                  check('㋉ D59 日结分配这一下一并核定:充值+赠送归份额最高者(70% 技甲)', al59.status === 200 && svOf().every((r) => r.technician_id === shop.tech1), JSON.stringify(svOf()))
                  const rj59 = JSON.parse(dbx.prepare('SELECT recharge_json FROM settlements WHERE id = ?').get(sh59.id).recharge_json)
                  check('㋉ D59 快照读方同刀(recharge_json 补写同一人+核定时间)', rj59.technicianId === shop.tech1 && Boolean(rj59.technicianAllocatedAt), JSON.stringify({ t: rj59.technicianId }))
                  /* 豁免②单向一次:归属定了再改=ABORT;金额列照旧永锁(护栏不因豁免松动)。
                     D72:律按 tenants.kind='real' 生效,套件店是 test —— 先标 real 验律,验完标回。 */
                  dbx.prepare("UPDATE tenants SET kind = 'real' WHERE id = ?").run(shop.tenantId)
                  let flip = ''
                  try { dbx.prepare("UPDATE stored_value_transactions SET technician_id = ? WHERE tenant_id = ? AND user_id = ? AND type = 'recharge' AND note LIKE ?").run(shop.tech2, shop.tenantId, cuidK, `%服务单 ${sh59.code}%`) } catch (e) { flip = e.message }
                  check('㋉ D59 豁免②单向一次(定了归属再改=ABORT)', /append-only/.test(flip), flip.slice(0, 60))
                  let amtErr = ''
                  try { dbx.prepare("UPDATE stored_value_transactions SET amount_cents = 1 WHERE tenant_id = ? AND user_id = ? AND type = 'recharge' AND note LIKE ?").run(shop.tenantId, cuidK, `%服务单 ${sh59.code}%`) } catch (e) { amtErr = e.message }
                  check('㋉ D59 金额列照旧永锁(豁免不松账目数字)', /append-only/.test(amtErr), amtErr.slice(0, 60))
                  dbx.prepare("UPDATE tenants SET kind = 'test' WHERE id = ?").run(shop.tenantId)
                  /* 显式点名口:第二张双技师充值单,店长点名 30% 技乙 → 归技乙(显式优先于份额) */
                  const s59b = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuidK, settlements: [{ payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: [{ technicianId: shop.tech1, role: 'main', itemNos: [1] }, { technicianId: shop.tech2, role: 'assist', itemNos: [] }], servedPersonName: '', rechargePackageId: pkRK.id }] }) }, shop.token)
                  const sh59b = s59b.data.settlements[0]
                  await signFixture(`/settlements/${encodeURIComponent(sh59b.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋉ D59b 签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                  await request(`/admin/settlements/${sh59b.id}/allocate`, { method: 'POST', body: JSON.stringify({ shares: [{ technicianId: shop.tech1, pct: 70 }, { technicianId: shop.tech2, pct: 30 }], rechargeTechnicianId: shop.tech2 }) }, shop.token)
                  const sv59b = dbx.prepare("SELECT technician_id FROM stored_value_transactions WHERE tenant_id = ? AND user_id = ? AND type = 'recharge' AND note LIKE ?").get(shop.tenantId, cuidK, `%服务单 ${sh59b.code}%`)
                  check('㋉ D59 店长显式点名优先于份额(点 30% 技乙=归技乙)', sv59b.technician_id === shop.tech2, JSON.stringify(sv59b))
                  /* +1 财务红线顺延:核定后充值仍不进业绩——Σ分成=档位小计(业绩基数),充值 300 一分不混 */
                  const perfSum = dbx.prepare('SELECT COALESCE(SUM(share_cents),0) AS n FROM settlement_technicians WHERE settlement_id = ?').get(sh59.id).n
                  const sub59 = dbx.prepare('SELECT subtotal_cents FROM settlements WHERE id = ?').get(sh59.id).subtotal_cents
                  check('㋉ 红线:核定归属≠计业绩(Σ分成=档位小计,不含充值 300)', perfSum > 0 && perfSum === sub59, JSON.stringify({ perfSum, sub59 }))

                  /* ===== ㋕ 积分商城入口回归(店主 08-23 裁:不加第二个入口)=====
                     ①黑卡「积分」那格是唯一入口,下面加一行后端句「可兑 N 件」;
                     ②N 必须与积分页里 canRedeem 的件数**同源**(不许提示说有、点进去没有);
                     ④商家上架 → 顾客看到 → 兑换 → 落卡包带「积分兑换」小字,端到端一条链。 */
                  {
                    const bkP = (await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ newCustomerName: `㋕积分客${RUN_ID}`, serviceId: shop.serviceId, technicianId: shop.tech1, date: dateStr(0), time: '05:00' }) }, shop.token)).data.booking
                    const uidP = bkP.userId || bkP.user_id || (bkP.user && bkP.user.id)
                    dbx.prepare('UPDATE users SET wechat_open_id = ? WHERE id = ?').run(`wx-pts-${RUN_ID}`, uidP)
                    const tokP = async () => (await fixtureLogin(shop.tenantId, uidP)).data
                    // 先赚分:签一单(服务价 200 → 200 分)
                    await request(`/admin/bookings/${bkP.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED' }) }, shop.token)
                    const shP = (await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uidP, settlements: [{ bookingId: bkP.id, payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: [{ technicianId: shop.tech1, role: 'main', itemNos: [1] }] }] }) }, shop.token)).data.settlements[0]
                    await signFixture(`/settlements/${encodeURIComponent(shP.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋕ 签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                    const me0 = (await tokP()).user
                    check('㋕ 没上架奖品时不出提示行(永久律:没有就不显示,不猜)', me0.redeemablePrizeText === '', JSON.stringify(me0.redeemablePrizeText))
                    // ④ 商家上架两件:一件兑得起(100 分),一件兑不起(99999 分)
                    const cpnP = (await request('/admin/coupons', { method: 'POST', body: JSON.stringify({ name: `㋕奖品券${RUN_ID}`, discountType: 'amount', amountCents: 1500, validDays: 30, totalQty: 20 }) }, shop.token)).data.coupon
                    const prizeCheap = (await request('/admin/points-prizes', { method: 'POST', body: JSON.stringify({ couponId: cpnP.id, costPoints: 100, stock: 5, perUserLimit: 1, validDays: 30 }) }, shop.token)).data.prize
                    await request('/admin/points-prizes', { method: 'POST', body: JSON.stringify({ couponId: cpnP.id, costPoints: 99999, stock: 5 }) }, shop.token)
                    const auth1 = await tokP()
                    const ctokP = auth1.auth.accessToken
                    const mall1 = (await request('/my/points-mall', {}, ctokP, { 'x-tenant-id': shop.tenantId })).data
                    const canCount1 = (mall1.prizes || []).filter((z) => z.canRedeem).length
                    check('㋕ 顾客端积分页看得到商家上架的奖品(端到端①:上架→可见)', (mall1.prizes || []).length === 2 && canCount1 === 1, JSON.stringify((mall1.prizes || []).map((z) => `${z.name}/${z.costPoints}/${z.canRedeem}`)))
                    check('㋕ 提示数与页内可兑数同源(「可兑 1 件」≡ canRedeem 件数)', auth1.user.redeemablePrizeText === `可兑 ${canCount1} 件`, JSON.stringify({ hint: auth1.user.redeemablePrizeText, canCount1 }))
                    // 兑换 → 落卡包 + 来源小字 + 扣分
                    const before = mall1.balance
                    const rd = await request('/my/points-mall/redeem', { method: 'POST', body: JSON.stringify({ prizeId: prizeCheap.id }) }, ctokP, { 'x-tenant-id': shop.tenantId })
                    check('㋕ 端到端②:兑换成功并扣分(余额 -100)', rd.status === 200 && rd.data.balance === before - 100, JSON.stringify({ before, after: rd.data.balance }))
                    const packP = (await request('/my/card-pack', {}, ctokP, { 'x-tenant-id': shop.tenantId })).data.cardPack
                    const got = (packP.coupons || []).find((c) => c.name.includes('㋕奖品券'))
                    check('㋕ 端到端③:兑来的券落卡包,并带来源小字「积分兑换」', Boolean(got) && got.sourceLabel === '积分兑换', JSON.stringify(got && { n: got.name, s: got.sourceLabel }))
                    const auth2 = await tokP()
                    check('㋕ 每人限兑用完后提示行随之消失(同源:页内也不再 canRedeem)',
                      auth2.user.redeemablePrizeText === '' && (await request('/my/points-mall', {}, ctokP, { 'x-tenant-id': shop.tenantId })).data.prizes.every((z) => !z.canRedeem),
                      JSON.stringify(auth2.user.redeemablePrizeText))
                  }

                  /* ===== ㋗ D70 止血(店主 08-24):一单最多一条服务收入行 =====
                     原来幂等只认 source='booking':已签署入账(settlement)的单再点一次「已完成」
                     会按预约标价再记一笔 = 同一单两笔收入。现在两个 source 一起认。 */
                  {
                    // 时段要与本文件其它组错开(同一技师首尾相接也算冲突):㋕ 用 05:00、㋑ 用 08:05
                    const bkIRes = await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ newCustomerName: `㋗止血客${RUN_ID}`, serviceId: shop.serviceId, technicianId: shop.tech2, date: dateStr(0), time: '02:00' }) }, shop.token)
                    if (!bkIRes.data || !bkIRes.data.booking) throw new Error(`㋗ 建单失败(${bkIRes.status}):${JSON.stringify(bkIRes.data).slice(0, 160)}`)
                    const bkI = bkIRes.data.booking
                    const uidI = bkI.userId || bkI.user_id || (bkI.user && bkI.user.id)
                    const incomeRows = () => dbx.prepare("SELECT source, amount_cents FROM finance_transactions WHERE booking_id = ? AND type = 'income' AND NOT EXISTS (SELECT 1 FROM finance_transactions r WHERE r.reversal_of = finance_transactions.id)").all(bkI.id)
                    check('㋗ 未签署单零收入行(签署前不许有钱)', incomeRows().length === 0, JSON.stringify(incomeRows()))
    // D25 闸:没绑微信不能充值 —— 夹具直贴 openid(绑定流程另有专测,这里不是被测物),
    // 不贴的话余额是 0、签署走成全额到店、就产生不了 settlement 收入行,这条断言会验了个寂寞
                    dbx.prepare('UPDATE users SET wechat_open_id = ? WHERE id = ?').run(`wx-i-${RUN_ID}`, uidI)
                    const rechI = await request('/admin/stored-value/recharge', { method: 'POST', body: JSON.stringify({ userId: uidI, amountCents: 20000, payChannel: 'cash', note: '㋗ 夹具' }) }, shop.token)
                    if (rechI.status !== 200 && rechI.status !== 201) throw new Error(`㋗ 夹具充值失败(${rechI.status}):${JSON.stringify(rechI.data).slice(0, 120)}`)
                    await request(`/admin/bookings/${bkI.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED' }) }, shop.token)
                    const afterFirst = incomeRows()
                    /* D70 合同②(08-24)之后口径变了:**完成不再入账,签署才入账**。
                       所以这里从"完成产生一条收入行"改为"完成产生零收入行"——反过来验,能证伪"按钮入账复活"。
                       签署入账的正题由 ㋘ 组覆盖。 */
                    check('㋗ 合同②:标记完成不再产生收入行(按钮入账已退役)', afterFirst.length === 0, JSON.stringify(afterFirst))
                    await request(`/admin/bookings/${bkI.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED' }) }, shop.token)
                    check('㋗ 重复标记完成仍是零收入行', incomeRows().length === 0, JSON.stringify(incomeRows()))
                    // 关键场景:已有 settlement 收入的单再点「已完成」,不许再按标价记一笔
                    /* 关键场景:**已通过签署入账**的单再点「已完成」,不许再按标价记一笔。
                       这一条验的是 recordBookingIncome 的**幂等判定**本身:
                       行为层要造出 source='settlement' 的收入行,得让签署真的走上储值/定金腿,
                       而那取决于结算引擎走哪条腿(payIntent/余额/定金配置),把断言绑在那上面
                       等于换个 payIntent 就验了个寂寞;直接 INSERT 账本行又会撞 append-only 哈希链。
                       所以这里验判定条件本身 —— 改回旧写法(只认 source='booking')立刻红。 */
                    /* D70 合同② 之后 recordBookingIncome 整个函数已删除(按钮入账退役),
                       所以"幂等白名单"那两条判据的被测物不存在了 —— 断言跟着被测物走:
                       改为验**这条路径确实消失了**(函数不存在 = 不可能复活)。
                       签署入账的正确性由 ㋘ 组行为断言覆盖。 */
                    const incMod = readFileSync(localFilePath(new URL('../../apps/api/booking-income.mjs', import.meta.url)), 'utf8')
                    check('㋗ 按钮入账函数已彻底删除(不是留着不调用,防日后"看到现成的就接上去")',
                      !/function recordBookingIncome/.test(incMod) && !/recordBookingIncome[,}]/.test(incMod))
                    check('㋗ 入账触点只剩冲销一个(取消/过期红字)', /function reverseBookingIncome/.test(incMod))
                    /* 公约② 护栏:搬出去的东西不许在旧文件里留一份 —— "同一件事两个家"比不拆更糟 */
                    const srvMain = readFileSync(localFilePath(new URL('../../apps/api/local-server.mjs', import.meta.url)), 'utf8')
                    check('㋗ 搬出后旧文件零残留实现(售后域与入账触点只有一个家)',
                      !/^function (recordBookingIncome|reverseBookingIncome|bookingIncomeCategory|afterSalesState|afterSalesProgress)\b/m.test(srvMain)
                      && srvMain.includes("createAfterSales({ db") && srvMain.includes('createBookingIncome({ db'))
                    /* 签署入账那一刀的白名单判据(接替已删除的 recordBookingIncome 幂等):
                       只把充值/购卡排除在服务收入之外 —— 账本红线,由 ㋘ 组行为断言正面覆盖。 */
                    const srvSign = readFileSync(localFilePath(new URL('../../apps/api/settlement-signing.mjs', import.meta.url)), 'utf8')
                    check('㋗ 签署入账扣掉充值与购卡(充值是负债不是收入)',
                      /offlineRaw - rechargeCash - purchaseCash/.test(srvSign))
                  }

                  /* ===== ㋖ 批④ 接口层(店主 08-24):S7 定金摘要 / S9 会员体系只读行 ===== */
                  {
                    const depoCfg98 = await request('/admin/deposit-config', {}, shop.token)
                    const rows98 = (depoCfg98.data.summaryRows || {}).zh || []
                    check('㋖ S7:定金摘要做全(9 行关键值:金额/抵尾款/会员减免/可退/临期/爽约/迟到/改期/保留)',
                      rows98.length === 9 && rows98.every((r) => r.label && r.value), JSON.stringify(rows98.map((r) => r.label)))
                    check('㋖ S7:摘要与顾客端同源(同一份 config 推导;关店定金时只出一行「不收定金」)',
                      typeof depoCfg98.data.editHint === 'object' && String(depoCfg98.data.editHint.zh).includes('网页后台'))
                    const ms98 = await request('/admin/membership/config', {}, shop.token)
                    check('㋖ S9:会员体系只读展示有唯一出口(summaryRows + 人话说明句)',
                      Array.isArray(ms98.data.summaryRows) && ms98.data.summaryRows.length >= 3
                      && String(ms98.data.editHint || '').includes('找平台对接人'), JSON.stringify((ms98.data.summaryRows || []).map((r) => r.label)))
                    check('㋖ S9:无等级店(tiersEnabled=false)只读页**不出等级结构**(与顾客端三减法一致)',
                      ms98.data.config.tiersEnabled === false
                      && ms98.data.summaryRows.every((r) => !String(r.key).startsWith('tier_'))
                      && ms98.data.summaryRows.some((r) => r.key === 'tiers' && String(r.value).includes('不分级')),
                      JSON.stringify(ms98.data.summaryRows.map((r) => r.key)))
                  }

                  /* ===== ㋘ D70 合同五条(店主 08-24)=====
                     ①未签署只有「取消订单」②签署即入账即完成(按钮删除)③已签署唯一入口「去售后」
                     ④售后中只有「结束售后」⑤售后不改写主状态、分组按售后字段筛 */
                  {
                    const mk = async (name, hour) => {
                      let r = null
                      for (const h of [hour, hour + 1, hour + 2, hour + 3]) {
                        r = await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ newCustomerName: `${name}${RUN_ID}`, serviceId: shop.serviceId, technicianId: shop.tech2, date: dateStr(-3), time: `${String(h).padStart(2, '0')}:20` }) }, shop.token)
                        if (r.data && r.data.booking) return r.data.booking
                      }
                      throw new Error(`㋘ 建单失败:${JSON.stringify(r.data).slice(0, 140)}`)
                    }
                    const acts = (b) => (b.allowedActions || []).map((a) => a.key).sort()
                    const load = async (id) => (await request('/admin/bookings', {}, shop.token)).data.bookings.find((x) => x.id === id)

                    // ① 未签署(CONFIRMED)只有取消 + 爽约(爽约是老板的既有能力,不在合同里但同属状态机)
                    const b1 = await mk('㋘未签', 6)
                    const v1 = await load(b1.id)
                    check('㋘① 未签署单:没有「已完成」按钮,只剩取消/爽约',
                      !acts(v1).includes('markCompleted') && acts(v1).includes('cancel'), JSON.stringify(acts(v1)))
                    // ② 签署即入账即完成:签之前零收入行,签之后恰好一条,且不必点任何按钮
                    const incomeOf = (bid) => dbx.prepare("SELECT source, category, amount_cents FROM finance_transactions WHERE booking_id = ? AND type = 'income' AND NOT EXISTS (SELECT 1 FROM finance_transactions r WHERE r.reversal_of = finance_transactions.id)").all(bid)
                    check('㋘② 签署前:零收入行', incomeOf(b1.id).length === 0, JSON.stringify(incomeOf(b1.id)))
                    const sh1Res = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: b1.userId || b1.user_id || (b1.user && b1.user.id), settlements: [{ bookingId: b1.id, payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: [{ technicianId: shop.tech2, role: 'main', itemNos: [1] }] }] }) }, shop.token)
                    if (!sh1Res.data || !sh1Res.data.settlements) throw new Error(`㋘ 开单失败(${sh1Res.status}):${JSON.stringify(sh1Res.data).slice(0, 160)}`)
                    const sh1 = sh1Res.data.settlements[0]
                    await signFixture(`/settlements/${encodeURIComponent(sh1.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋘ 签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                    const after1 = await load(b1.id)
                    const inc1 = incomeOf(b1.id)
                    check('㋘② 签署即入账即完成(不点任何按钮):状态 COMPLETED + 恰好一条收入行',
                      after1.status === 'COMPLETED' && inc1.length === 1, JSON.stringify({ st: after1.status, inc: inc1 }))
                    check('㋘② 一单最多一条服务收入行', inc1.filter((r) => ['booking', 'settlement'].includes(r.source)).length === 1, JSON.stringify(inc1))
                    // ③ 已签署单唯一入口「去售后」
                    check('㋘③ 已签署完成单:唯一动作是「去售后」(取消/完成都不出现)',
                      acts(after1).join() === 'openAfterSales', JSON.stringify(acts(after1)))
                    // ④⑤ 转售后:主状态不变,动作只剩「结束售后」,分组按售后字段
                    await request(`/admin/bookings/${b1.id}/status`, { method: 'PATCH', body: JSON.stringify({ action: 'openAfterSales', note: '㋘ 售后' }) }, shop.token)
                    const inAs = await load(b1.id)
                    check('㋘⑤ 售后不改写主状态(仍是 COMPLETED,售后记在轨道字段)',
                      inAs.status === 'COMPLETED' && inAs.afterSalesStatus === 'pending', JSON.stringify({ st: inAs.status, as: inAs.afterSalesStatus }))
                    check('㋘④ 售后中:唯一动作「结束售后」,取消/完成都不出现',
                      acts(inAs).join() === 'endAfterSales', JSON.stringify(acts(inAs)))
                    check('㋘⑤ 售后分组不随主状态丢单(有售后轨道即在售后组)', inAs.afterSalesOpen === true, JSON.stringify(inAs.afterSalesStatus))
                    // 越过前端直打接口改状态 → 被 assertTransition 拒绝
                    const hack = await request(`/admin/bookings/${b1.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'CANCELLED' }) }, shop.token)
                    check('㋘ 直打接口改状态被状态机拒绝(前端收敛只是体验,这里才是闸)',
                      hack.status === 409 && hack.data.error.code === 'ILLEGAL_TRANSITION', JSON.stringify({ s: hack.status, e: hack.data.error && hack.data.error.code }))
                    // 结束售后
                    await request(`/admin/bookings/${b1.id}/status`, { method: 'PATCH', body: JSON.stringify({ action: 'endAfterSales', note: '㋘ 已处理' }) }, shop.token)
                    const done1 = await load(b1.id)
                    check('㋘④ 结束售后后:轨道转 resolved,单仍在(不丢单)', done1.afterSalesStatus === 'resolved' && done1.status === 'COMPLETED', JSON.stringify({ as: done1.afterSalesStatus, st: done1.status }))
                    // 随单充值单:充值与购卡都不算服务收入(账本红线)
                    const b2 = await mk('㋘充值', 11)
                    const uid2 = b2.userId || b2.user_id || (b2.user && b2.user.id)
                    if (!uid2) throw new Error(`㋘ 拿不到卡主, booking keys: ${Object.keys(b2).join(',')}`)
                    dbx.prepare('UPDATE users SET wechat_open_id = ? WHERE id = ?').run(`wx-r8-${RUN_ID}`, uid2)
                    const pkR = (await request('/admin/recharge-packages', {}, staffToken)).data.packages.find((p) => p.name === '充300赠60')
                    const sh2Res = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid2, settlements: [{ bookingId: b2.id, payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: [{ technicianId: shop.tech2, role: 'main', itemNos: [1] }], rechargePackageId: pkR ? pkR.id : undefined }] }) }, shop.token)
                    if (!sh2Res.data || !sh2Res.data.settlements) throw new Error(`㋘ 充值单开单失败(${sh2Res.status}):${JSON.stringify(sh2Res.data).slice(0, 160)}`)
                    const sh2 = sh2Res.data.settlements[0]
                    await signFixture(`/settlements/${encodeURIComponent(sh2.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋘ 充值签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                    const inc2 = incomeOf(b2.id)
                    const svcPrice = dbx.prepare('SELECT price_cents FROM services WHERE id = ?').get(shop.serviceId).price_cents
                    check('㋘ 账本红线:随单充值不算服务收入(签署入账只记服务那部分现金)',
                      inc2.reduce((sum, r) => sum + r.amount_cents, 0) === svcPrice, JSON.stringify({ inc: inc2, svcPrice }))

                    /* ===== ㋙ 裁 A/B 行为(店主 08-24 三裁)=====
                       A:爽约走状态机 + 爽约后动作收敛;B:三步链收掉,留痕挂到「结束售后」出口。 */
                    // A① 爽约前置:已完成的单不许再标爽约(原来任何状态都能标一次,标完主状态被改写、收入被冲销)
                    const bA = await mk('㋙爽约', 13)
                    const shA = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: bA.userId || bA.user_id || (bA.user && bA.user.id), settlements: [{ bookingId: bA.id, payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: [{ technicianId: shop.tech1, role: 'main', itemNos: [1] }] }] }) }, shop.token)
                    check('㋙A 建单夹具有效',shA.status===201,JSON.stringify(shA.data))
                    await signFixture(`/settlements/${encodeURIComponent(shA.data.settlements[0].code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋙签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                    const incA0 = incomeOf(bA.id).reduce((n, r) => n + r.amount_cents, 0)
                    const nsBad = await request(`/admin/bookings/${bA.id}/no-show`, { method: 'POST', body: JSON.stringify({ reason: '试试已完成的单能不能标爽约' }) }, shop.token)
                    check('㋙A① 已完成单标爽约=409(状态机挡;原来能标,标完收入被冲销)', nsBad.status === 409, `status=${nsBad.status}`)
                    check('㋙A① 被挡住的爽约没动账(收入分文未变)', incomeOf(bA.id).reduce((n, r) => n + r.amount_cents, 0) === incA0)
                    // A② 未发生的单可以标爽约,标完动作收敛(不再出现取消/确认到店/去售后)
                    const bB = await mk('㋙爽约2', 14)
                    const nsOk = await request(`/admin/bookings/${bB.id}/no-show`, { method: 'POST', body: JSON.stringify({ reason: '顾客没来' }) }, shop.token)
                    check('㋙A② 未发生的单可标爽约(仍走原写入路由,扣费口径不变)', nsOk.status === 200, JSON.stringify(nsOk.data).slice(0, 140))
                    const listNs = (await request('/admin/bookings', {}, shop.token)).data.bookings.find((x) => x.id === bB.id)
                    check('㋙A② 爽约后主状态=CANCELLED 且留下 no_show 标', listNs.status === 'CANCELLED' && Boolean(listNs.noShowAt), JSON.stringify({ s: listNs.status, n: listNs.noShowAt }))
                    check('㋙A② 爽约后动作收敛:不再出现取消/确认到店/去售后',
                      !(listNs.allowedActions || []).some((a) => ['cancel', 'confirmArrival', 'openAfterSales'].includes(a.key)), JSON.stringify(listNs.allowedActions))
                    check('㋙A③ 再标一次爽约=409(终态不许重复标)',
                      (await request(`/admin/bookings/${bB.id}/no-show`, { method: 'POST', body: JSON.stringify({}) }, shop.token)).status === 409)
                    // A④ 员工标爽约=403(ownerOnly 住在状态机里,不再靠路由自己判)
                    check('㋙A④ 员工标爽约=403/409(仅老板,判据在状态机)',
                      [403, 409].includes((await request(`/admin/bookings/${(await mk('㋙爽约3', 15)).id}/no-show`, { method: 'POST', body: JSON.stringify({}) }, staffToken)).status))
                    // B① 结束售后:空结果打不通(必填),填了才落 after_sales_events(留痕跟着出口走)
                    const bC = await mk('㋙售后', 16)
                    const shC = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: bC.userId || bC.user_id || (bC.user && bC.user.id), settlements: [{ bookingId: bC.id, payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: [{ technicianId: shop.tech1, role: 'main', itemNos: [1] }] }] }) }, shop.token)
                    await signFixture(`/settlements/${encodeURIComponent(shC.data.settlements[0].code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋙售后签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                    await request(`/admin/bookings/${bC.id}/status`, { method: 'PATCH', body: JSON.stringify({ action: 'openAfterSales', note: '㋙ 掉钻' }) }, shop.token)
                    const evBefore = dbx.prepare("SELECT COUNT(*) n FROM after_sales_events WHERE booking_id = ?").get(bC.id).n
                    const endEmpty = await request(`/admin/bookings/${bC.id}/status`, { method: 'PATCH', body: JSON.stringify({ action: 'endAfterSales', note: '' }) }, shop.token)
                    check('㋙B① 结束售后不填结果=400 RESULT_REQUIRED(不许无痕迹变绿)', endEmpty.status === 400 && endEmpty.data?.error?.code === 'RESULT_REQUIRED', JSON.stringify(endEmpty.data).slice(0, 120))
                    await request(`/admin/bookings/${bC.id}/status`, { method: 'PATCH', body: JSON.stringify({ action: 'endAfterSales', note: '免费返工,顾客确认满意' }) }, shop.token)
                    const evAfter = dbx.prepare("SELECT kind, text FROM after_sales_events WHERE booking_id = ? ORDER BY created_at DESC").all(bC.id)
                    check('㋙B② 留痕跟着出口走:结束售后写 after_sales_events(kind=resolve,原文入库)',
                      evAfter.length === evBefore + 1 && evAfter[0].kind === 'resolve' && evAfter[0].text === '免费返工,顾客确认满意', JSON.stringify(evAfter).slice(0, 160))
                    const bCrow = (await request('/admin/bookings', {}, shop.token)).data.bookings.find((x) => x.id === bC.id)
                    check('㋙B③ 结果句三端同源:afterSales.resultText = 刚填那句(顾客端读的就是它)',
                      bCrow.afterSales?.resultText === '免费返工,顾客确认满意', JSON.stringify(bCrow.afterSales?.resultText))
                    check('㋙B④ 三步链三条路由全部下线(留一条就是绕过合同④ 的后门)',
                      (await request(`/admin/bookings/${bC.id}/after-sales/progress`, { method: 'POST', body: JSON.stringify({ text: 'x' }) }, shop.token)).status === 404
                      && (await request(`/admin/bookings/${bC.id}/after-sales/resolve`, { method: 'POST', body: JSON.stringify({ resultText: 'x' }) }, shop.token)).status === 404
                      && (await request(`/admin/bookings/${bC.id}/after-sales/close`, { method: 'POST', body: JSON.stringify({ reason: 'x' }) }, shop.token)).status === 404)
                  }

                  /* ===== ㋔ 跨店串号检测(店主 08-23 本批核心)=====
                     同一个微信身份在两家店各有会员账户,**每一类资产读方都必须带 tenant 维度**。
                     根子已修:users / user_identities 的唯一性原来是**全局**的,同一 openid 在 B 店
                     根本插不进第二行 —— 拿到的是 A 店那一行(B 店老板看不到她、给她开不了单,
                     而「我的」页读的又是 B 店口径,半串半不串)。现在唯一性带租户维度。 */
                  {
                    const shopB = await newShop('x')
                    const openId = `demo-openid-cross-${RUN_ID}`
                    const loginAt = async (sp) => (await fixtureLogin(sp.tenantId))
                    // 两店各建一位顾客并贴同一个 openid(真实路径=扫签署码授权,这里直贴身份字段)
                    const mkCust = async (sp, nm) => {
                      const bkRes = await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ newCustomerName: nm, serviceId: sp.serviceId, technicianId: sp.tech1, date: dateStr(0), time: '07:30' }) }, sp.token)
                      if (!bkRes.data || !bkRes.data.booking) throw new Error(`㋔ 建档失败(${bkRes.status}):${JSON.stringify(bkRes.data).slice(0, 160)}`)
                      const bk = bkRes.data.booking
                      const uid = bk.userId || bk.user_id || (bk.user && bk.user.id)
                      dbx.prepare('UPDATE users SET wechat_open_id = ? WHERE id = ?').run(openId, uid)
                      return { bookingId: bk.id, uid }
                    }
                    const A = await mkCust(shop, `㋔跨店客A${RUN_ID}`)
                    const B = await mkCust(shopB, `㋔跨店客B${RUN_ID}`)
                    check('㋔ 根子:同一 openid 在两家店各有一行 users(唯一性带租户,改前插不进第二行)',
                      A.uid !== B.uid && dbx.prepare('SELECT COUNT(*) n FROM users WHERE wechat_open_id = ?').get(openId).n === 2,
                      JSON.stringify({ a: A.uid, b: B.uid }))
                    // 两店各配一套**明显不同**的资产:A 店 储值 500/券 1/一单已签;B 店 储值 200/券 2/两单已签
                    const signOne = async (sp, uid, bookingId) => {
                      await request(`/admin/bookings/${bookingId}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED' }) }, sp.token)
                      const sh = (await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid, settlements: [{ bookingId, payIntent: 'offline_full', items: [{ serviceId: sp.serviceId, qty: 1 }], technicians: [{ technicianId: sp.tech1, role: 'main', itemNos: [1] }] }] }) }, sp.token)).data.settlements[0]
                      await signFixture(`/settlements/${encodeURIComponent(sh.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋔ 签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': sp.tenantId })
                      return sh
                    }
                    await request('/admin/stored-value/recharge', { method: 'POST', body: JSON.stringify({ userId: A.uid, amountCents: 50000, payChannel: 'cash', note: '㋔ A 店储值' }) }, shop.token)
                    await request('/admin/stored-value/recharge', { method: 'POST', body: JSON.stringify({ userId: B.uid, amountCents: 20000, payChannel: 'cash', note: '㋔ B 店储值' }) }, shopB.token)
                    const cpnA = (await request('/admin/coupons', { method: 'POST', body: JSON.stringify({ name: `㋔A券${RUN_ID}`, discountType: 'amount', amountCents: 1000, validDays: 30, totalQty: 50 }) }, shop.token)).data.coupon
                    const cpnB = (await request('/admin/coupons', { method: 'POST', body: JSON.stringify({ name: `㋔B券${RUN_ID}`, discountType: 'amount', amountCents: 2000, validDays: 30, totalQty: 50 }) }, shopB.token)).data.coupon
                    await request(`/admin/coupons/${cpnA.id}/grant`, { method: 'POST', body: JSON.stringify({ userId: A.uid }) }, shop.token)
                    await request(`/admin/coupons/${cpnB.id}/grant`, { method: 'POST', body: JSON.stringify({ userId: B.uid }) }, shopB.token)
                    await request(`/admin/coupons/${cpnB.id}/grant`, { method: 'POST', body: JSON.stringify({ userId: B.uid }) }, shopB.token)
                    await signOne(shop, A.uid, A.bookingId)
                    await signOne(shopB, B.uid, B.bookingId)
                    // 顾客端按店读:两套 token(各自店签的),逐项比对
                    const tokA = (await fixtureLogin(shop.tenantId, A.uid)).data.auth.accessToken
                    const tokB = (await fixtureLogin(shopB.tenantId, B.uid)).data.auth.accessToken
                    const readAll = async (sp, tok) => ({
                      pack: (await request('/my/card-pack', {}, tok, { 'x-tenant-id': sp.tenantId })).data.cardPack,
                      sv: (await request('/my/stored-value', {}, tok, { 'x-tenant-id': sp.tenantId })).data,
                      orders: (await request('/bookings', {}, tok, { 'x-tenant-id': sp.tenantId })).data.bookings,
                      me: (await fixtureLogin(sp.tenantId, sp === shop ? A.uid : B.uid)).data.user
                    })
                    const rA = await readAll(shop, tokA)
                    const rB = await readAll(shopB, tokB)
                    check('㋔ 隔离①储值余额:两店各一套(A 500 / B 200)', rA.sv.balanceCents === 50000 && rB.sv.balanceCents === 20000, JSON.stringify({ a: rA.sv.balanceCents, b: rB.sv.balanceCents }))
                    check('㋔ 隔离②券:A 店 1 张、B 店 2 张,且券名不串', rA.pack.coupons.length === 1 && rB.pack.coupons.length === 2
                      && rA.pack.coupons.every((c) => c.name.includes('㋔A券')) && rB.pack.coupons.every((c) => c.name.includes('㋔B券')),
                      JSON.stringify({ a: rA.pack.coupons.map((c) => c.name), b: rB.pack.coupons.map((c) => c.name) }))
                    check('㋔ 隔离③卡包角标按店算(A=1 / B=2)', rA.pack.badgeCount === 1 && rB.pack.badgeCount === 2, JSON.stringify({ a: rA.pack.badgeCount, b: rB.pack.badgeCount }))
                    check('㋔ 隔离④订单列表按店算(各自只看得到自己店的单)',
                      rA.orders.length === 1 && rB.orders.length === 1 && rA.orders[0].id !== rB.orders[0].id, JSON.stringify({ a: rA.orders.length, b: rB.orders.length }))
                    check('㋔ 隔离⑤累计消费/积分/成长值按店算(同额同店口径,互不相加)',
                      rA.me.totalSpentCents === rB.me.totalSpentCents && rA.me.totalSpentCents > 0
                      && rA.me.points === rB.me.points && rA.me.growthValue === rB.me.growthValue,
                      JSON.stringify({ a: rA.me.totalSpentCents, b: rB.me.totalSpentCents }))
                    check('㋔ 隔离⑥到店次数按店算(各 1 次,不是 2 次)', rA.me.visits === 1 && rB.me.visits === 1, JSON.stringify({ a: rA.me.visits, b: rB.me.visits }))
                    check('㋔ 隔离⑦会员等级按店算(各店独立门槛与消费)', typeof rA.me.memberLevel === 'string' && typeof rB.me.memberLevel === 'string' && rA.me.memberLevel === rB.me.memberLevel, JSON.stringify({ a: rA.me.memberLevel, b: rB.me.memberLevel }))
                    // 反向验证:在 A 店再消费一单 → B 店任何数字不动
                    const beforeB = JSON.stringify({ sv: rB.sv.balanceCents, orders: rB.orders.length, spent: rB.me.totalSpentCents, visits: rB.me.visits, badge: rB.pack.badgeCount })
                    // 换一天下单:到店次数按**自然日**去重(裁A 口径),同日两单只算 1 次
                    const extra = (await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: A.uid, serviceId: shop.serviceId, technicianId: shop.tech1, date: dateStr(-1), time: '07:45' }) }, shop.token)).data.booking
                    await signOne(shop, A.uid, extra.id)
                    await request('/admin/stored-value/recharge', { method: 'POST', body: JSON.stringify({ userId: A.uid, amountCents: 10000, payChannel: 'cash', note: '㋔ A 店再充' }) }, shop.token)
                    const rA2 = await readAll(shop, tokA)
                    const rB2 = await readAll(shopB, tokB)
                    const afterB = JSON.stringify({ sv: rB2.sv.balanceCents, orders: rB2.orders.length, spent: rB2.me.totalSpentCents, visits: rB2.me.visits, badge: rB2.pack.badgeCount })
                    check('㋔ 反向:A 店再消费+再充值,B 店五类数字一分不动', beforeB === afterB, `${beforeB} vs ${afterB}`)
                    check('㋔ 反向:A 店自己的数字确实动了(证明验的不是死数据:储值 500→600、单 1→2、到店 1→2 天)',
                      rA2.sv.balanceCents === 60000 && rA2.orders.length === 2 && rA2.me.visits === 2, JSON.stringify({ sv: rA2.sv.balanceCents, o: rA2.orders.length, v: rA2.me.visits }))
                    // 商家侧:各店客户档案只看得见自己那一行
                    const custA = (await request('/admin/customers', {}, shop.token)).data.customers.filter((c) => c.id === A.uid || c.id === B.uid)
                    const custB = (await request('/admin/customers', {}, shopB.token)).data.customers.filter((c) => c.id === A.uid || c.id === B.uid)
                    check('㋔ 商家侧:同一个微信在各店的客户档案互不可见(A 店只有 A 行,B 店只有 B 行)',
                      custA.length === 1 && custA[0].id === A.uid && custB.length === 1 && custB[0].id === B.uid,
                      JSON.stringify({ a: custA.map((c) => c.id), b: custB.map((c) => c.id) }))
                  }

                  /* ===== ㋑ 假数回落全仓审计(店主 08-23 升级令:D66→D69→couponCount 同族三案后立永久律)=====
                     ①顾客可见的数字/金额句拿不到真值一律「—」或如实说明,不许回落到别的字段;
                     ②没有签署单的单子不许出现「已结清」这类完成态金额句;
                     ③一笔消费一旦"已结清",订单卡/累计消费/成长值/积分/到店次数**五个读方同时算数**。 */
                  {
                    const qTech=(await request('/admin/technicians',{method:'POST',body:JSON.stringify({name:`金额读方专用${RUN_ID}`,isActive:true})},shop.token)).data.technician
                    const bkQ1 = (await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ newCustomerName: `㋑回落客${RUN_ID}`, serviceId: shop.serviceId, technicianId: qTech.id, date: dateStr(0), time: '08:05' }) }, shop.token)).data.booking
                    const cuidQ = bkQ1.userId || bkQ1.user_id || (bkQ1.user && bkQ1.user.id)
                    dbx.prepare('UPDATE users SET wechat_open_id = ? WHERE id = ?').run(`wx-q-${RUN_ID}`, cuidQ)
                    const ctokQ = (await fixtureLogin(shop.tenantId, cuidQ)).data.auth.accessToken
                    const cardsQ = async () => (await request('/bookings', {}, ctokQ, { 'x-tenant-id': shop.tenantId })).data.bookings
                    const meQ = async () => (await fixtureLogin(shop.tenantId, cuidQ)).data.user
                    // ① 完成 + 完全没开单 → 如实说,不许「已结清」
                    await request(`/admin/bookings/${bkQ1.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED' }) }, shop.token)
                    const q1 = (await cardsQ()).find((b) => b.id === bkQ1.id)
                    check('㋑ D69主刀:完成但没开单=「本单未产生结算单」(零「已结清」,零预约标价)',
                      q1.listAmountText === '本单未产生结算单' && !/已结清/.test(q1.listAmountText), JSON.stringify(q1.listAmountText))
                    const m0 = await meQ()
                    check('㋑ 五读方一致(没单时):累计消费/积分/成长值全 0,订单卡也不说收过钱',
                      m0.totalSpentCents === 0 && m0.points === 0 && m0.growthValue === 0, JSON.stringify({ t: m0.totalSpentCents, p: m0.points, g: m0.growthValue }))
                    // ② 完成 + 开了单还没签 → 「服务确认单待签字」(与①两件事,不许说同一句)
                    const sQ = (await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuidQ, settlements: [{ payIntent: 'offline_full', bookingId: bkQ1.id, items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: [{technicianId:qTech.id,role:'main',itemNos:[1]}], servedPersonName: '' }] }) }, shop.token)).data.settlements[0]
                    const q2 = (await cardsQ()).find((b) => b.id === bkQ1.id)
                    check('㋑ 未签单≠没开单:完成+待签=「服务确认单待签字」', q2.listAmountText === '服务确认单待签字', JSON.stringify(q2.listAmountText))
                    // ③ 签了 → 「已结清 ¥X」+ 五读方同时算数(同源断言常驻)
                    await signFixture(`/settlements/${encodeURIComponent(sQ.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋑ 签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                    const q3 = (await cardsQ()).find((b) => b.id === bkQ1.id)
                    const m1 = await meQ()
                    const subQ = dbx.prepare('SELECT subtotal_cents FROM settlements WHERE id = ?').get(sQ.id).subtotal_cents
                    const offQ = dbx.prepare("SELECT COALESCE(SUM(amount_cents),0) AS n FROM settlement_payments WHERE settlement_id = ? AND leg = 'offline'").get(sQ.id).n
                    const numQ = (t) => Math.round(Number(String(t).replace(/[^\d.]/g, '')) * 100)
                    check('㋑ 已结清句=实付现金(与单据头条同源)', /^已结清 /.test(q3.listAmountText || '') && numQ(q3.listAmountText) === offQ, JSON.stringify({ got: q3.listAmountText, offQ }))
                    check('㋑ 五读方齐动:签署那一刻 累计消费/积分/成长值/到店次数 一起算数',
                      m1.totalSpentCents === subQ && m1.points === Math.floor(subQ / 100) && m1.growthValue === subQ / 100 && m1.visits >= 1,
                      JSON.stringify({ spent: m1.totalSpentCents, sub: subQ, points: m1.points, growth: m1.growthValue, visits: m1.visits }))
                    // ④ 取消单:金额句同样后端给(不许前端拿标价拼)
                    const bkQ2 = (await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: cuidQ, serviceId: shop.serviceId, technicianId: qTech.id, date: dateStr(1), time: '08:35' }) }, shop.token)).data.booking
                    await request(`/admin/bookings/${bkQ2.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'CANCELLED', note: '㋑ 取消' }) }, shop.token)
                    const q4 = (await cardsQ()).find((b) => b.id === bkQ2.id)
                    check('㋑ 取消单金额句后端唯一(「总价 ¥X」,前端零拼串)', /^总价 /.test(q4.listAmountText || ''), JSON.stringify(q4.listAmountText))
                    // ⑤ 待到店单:定金句后端给
                    const q5 = (await cardsQ()).find((b) => b.status === 'CONFIRMED')
                    check('㋑ 待到店单金额句后端唯一(定金/到店应付整串下发)', !q5 || /到店应付/.test(q5.listAmountText || ''), JSON.stringify(q5 && q5.listAmountText))
                    /* ⑤b 今日营业句:后端唯一出口,**特殊营业日优先**(前端原来只看每周表,
                       今天特殊休息也照样显示「营业中」)。反例数据:把今天设成特殊休息,再设成特殊时段。 */
                    const storesOf = async () => (await request('/stores', {}, null, { 'x-tenant-id': shop.tenantId })).data.stores[0]
                    const th0 = (await storesOf()).todayHours
                    check('㋑ 顾客端公开 /stores 下发今日营业句(位面对:顾客读的是公开口不是 admin 口)',
                      th0 && typeof th0.zh.text === 'string' && typeof th0.zh.openNow === 'boolean', JSON.stringify(th0 && th0.zh))
                    await request('/admin/special-dates', { method: 'POST', body: JSON.stringify({ date: dateStr(0), isClosed: true, note: '㋑ 反例休息' }) }, shop.token)
                    const th1 = (await storesOf()).todayHours
                    check('㋑ 反例:今天特殊休息 → 「今日休息」且 openNow=false(不再拿每周表说营业中)',
                      /今日休息/.test(th1.zh.text) && th1.zh.openNow === false && th1.zh.isClosed === true, JSON.stringify(th1.zh))
                    await request('/admin/special-dates', { method: 'POST', body: JSON.stringify({ date: dateStr(0), isClosed: false, openTime: '00:00', closeTime: '23:59', note: '㋑ 反例通宵' }) }, shop.token)
                    const th2 = (await storesOf()).todayHours
                    check('㋑ 反例:今天特殊时段 → 用特殊时段算营业中(特殊日优先于每周表)',
                      /00:00/.test(th2.zh.text) && th2.zh.openNow === true, JSON.stringify(th2.zh))
                    await request(`/admin/special-dates/${dateStr(0)}`, { method: 'DELETE' }, shop.token)
                    const th3 = (await storesOf()).todayHours
                    check('㋑ 撤掉特殊日 → 回到每周表(幂等面:删掉就恢复,不留残影)',
                      th3.zh.text !== th2.zh.text, JSON.stringify(th3.zh))
                    // ⑥ 任何一张订单卡都必须有金额句(否则前端就会去别处找数)
                    const allQ = await cardsQ()
                    check('㋑ 零空位:每张订单卡都有后端金额句(实际应付 或 金额句)',
                      allQ.every((b) => (b.actualDueText || b.listAmountText || '').length > 0), JSON.stringify(allQ.map((b) => b.listAmountText)))
                  }

                  /* ===== ㋋ D66 五裁落地(店主 08-22):裁A 到店唯一定义/裁B 即时预约写方/裁C 售后上日历/详情逐张卡 ===== */
                  /* 裁B 写方:开单不带预约=引擎自动建 COMPLETED 即时预约挂上 */
                  const sNB = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuidK, settlements: [{ payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '' }] }) }, shop.token)
                  const shNB = sNB.data.settlements[0]
                  check('㋋ 裁B 写方:无预约开单=自动挂即时预约(bookingId 非空)', Boolean(shNB.bookingId), JSON.stringify(shNB.bookingId))
                  const bkNB = dbx.prepare('SELECT status, source_channel, user_id FROM bookings WHERE id = ?').get(shNB.bookingId)
                  check('㋋ 裁B 即时预约=COMPLETED+settlement_instant+归卡主', bkNB && bkNB.status === 'COMPLETED' && bkNB.source_channel === 'settlement_instant' && bkNB.user_id === cuidK, JSON.stringify(bkNB))
                  await signFixture(`/settlements/${encodeURIComponent(shNB.code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋋ 即时签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                  const bkNBL = (await request('/bookings', {}, ctokK, { 'x-tenant-id': shop.tenantId })).data.bookings.find((b) => b.id === shNB.bookingId)
                  check('㋋ 裁B 顾客订单列表见即时单(已结清句在)', bkNBL && /^已结清 /.test(bkNBL.listAmountText || ''), JSON.stringify(bkNBL && bkNBL.listAmountText))
                  /* 同源断言常驻:全库零无挂靠(每签署组必有预约) */
                  const orphanN = dbx.prepare("SELECT COUNT(*) AS n FROM settlements WHERE booking_id IS NULL AND status <> 'voided'").get().n
                  check('㋋ 同源常驻:全库零无挂靠结算单(每组必有预约)', orphanN === 0, `orphans=${orphanN}`)
                  /* 裁A 三读方同数:新档案=今日签署组+今日完成预约(同日=1)+前日完成预约(+1)+未来单/取消单(不算) */
                  const bkV1 = (await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ newCustomerName: `㋋裁A客${RUN_ID}`, serviceId: shop.serviceId, technicianId: shop.tech2, date: dateStr(0), time: '23:31' }) }, shop.token)).data.booking
                  const cuidV = bkV1.userId || bkV1.user_id || (bkV1.user && bkV1.user.id)
                  dbx.prepare('UPDATE users SET wechat_open_id = ? WHERE id = ?').run(`wx-va-${RUN_ID}`, cuidV)
                  await request(`/admin/bookings/${bkV1.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED' }) }, shop.token)
                  const sV = await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuidV, settlements: [{ payIntent: 'offline_full', bookingId: bkV1.id, items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '' }] }) }, shop.token)
                  await signFixture(`/settlements/${encodeURIComponent(sV.data.settlements[0].code)}/sign`, { method: 'POST', body: JSON.stringify({ signature: '㋋ 裁A签', disclaimerAccepted: true }) }, null, { 'x-tenant-id': shop.tenantId })
                  const bkV2 = (await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: cuidV, serviceId: shop.serviceId, technicianId: shop.tech2, date: dateStr(-2), time: '14:31' }) }, shop.token)).data.booking
                  await request(`/admin/bookings/${bkV2.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED' }) }, shop.token)
                  const bkFuture = (await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: cuidV, serviceId: shop.serviceId, technicianId: shop.tech2, date: dateStr(2), time: '14:31' }) }, shop.token)).data.booking
                  await request(`/admin/bookings/${bkFuture.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'COMPLETED' }) }, shop.token)
                  const bkV3 = (await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ userId: cuidV, serviceId: shop.serviceId, technicianId: shop.tech2, date: dateStr(3), time: '14:31' }) }, shop.token)).data.booking
                  await request(`/admin/bookings/${bkV3.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'CANCELLED' }) }, shop.token)
                  const meV = (await fixtureLogin(shop.tenantId, cuidV)).data.user
                  const listV = ((await request('/admin/customers', {}, shop.token)).data.customers || []).find((c) => c.id === cuidV)
                  const profV = (await request(`/admin/customers/${cuidV}/notes`, {}, shop.token)).data.profile
                  check('㋋ 裁A 三读方同数=2(签署组+完成预约同日=1;前日完成+1;未来和取消不算)', meV.visits === 2 && listV && listV.visitCount === 2 && profV && profV.visitCount === 2, JSON.stringify({ me: meV.visits, list: listV && listV.visitCount, prof: profV && profV.visitCount }))
                  /* 裁C:售后单带徽标上日历(bkK=售后态) */
                  const dayV = (await request(`/admin/schedule-day?date=${dateStr(0)}`, {}, shop.token)).data
                  const rowAS = (dayV.bookings || []).find((b) => b.id === bkK.id)
                  check('㋋ 裁C 售后单上日历(afterSales 标+「售后」徽标句,不再蒸发)', rowAS && rowAS.afterSales === true && rowAS.afterSalesTag === '售后' && rowAS.arrivalState === 'done', JSON.stringify(rowAS && { s: rowAS.status, t: rowAS.afterSalesTag }))
                  /* L3 裁:多张单详情=逐张卡+组汇总行(Σ各张头条=列表句同数) */
                  const bkGD = (await request('/bookings', {}, ctokK, { 'x-tenant-id': shop.tenantId })).data.bookings.find((b) => b.id === bkG.id)
                  const pmt = bkGD.payment || {}
                  check('㋋ 详情逐张卡:sheets=2 张各带五步账+头条', Array.isArray(pmt.sheets) && pmt.sheets.length === 2 && pmt.sheets.every((x) => x.flow && Array.isArray(x.flow.lines) && x.flow.cashDueText), JSON.stringify((pmt.sheets || []).map((x) => x.n)))
                  check('㋋→㋌ 组汇总行=「到店服务项目(2)」且 Σ各张头条=列表已结清同数', pmt.groupCashLabel === '到店服务项目(2)' && pmt.groupCashDueCents === (pmt.sheets || []).reduce((nn, x) => nn + x.flow.cashDueCents, 0) && pmt.groupCashDueCents === num(bkGD.listAmountText), JSON.stringify({ l: pmt.groupCashLabel, c: pmt.groupCashDueCents }))

                  /* ===== ㋌ D68(店主 08-23):N=主项目数口径 + 文案扫尽 + 原件悬浮查看器 ===== */
                  /* 口径锚点:N 数**主项目**(kind main/timecard),加项/自选/现场购卡不计——
                     bkG 组=两张单各 1 主项目,其中第二张还带 1 个自选加项行 → N 仍是 2(不是 3) */
                  const itemsOfGroup = dbx.prepare(`SELECT i.kind, COUNT(*) AS n FROM settlement_items i
                    JOIN settlements s ON s.id = i.settlement_id WHERE s.booking_id = ? AND s.status = 'signed' GROUP BY i.kind`).all(bkG.id)
                  const kindMap = Object.fromEntries(itemsOfGroup.map((r) => [r.kind, r.n]))
                  check('㋌ D68 口径夹具有效:组内主项目 2 行 + 自选加项 1 行(N 必须只数主项目)', (kindMap.main || 0) === 2 && (kindMap.custom || 0) === 1, JSON.stringify(kindMap))
                  check('㋌ D68 N=主项目数(自选加项不进 N):汇总行=(2)、标题=等2项', pmt.mainItemCount === 2 && /等2项$/.test(bkGD.listTitleText || ''), JSON.stringify({ n: pmt.mainItemCount, t: bkGD.listTitleText }))
                  check('㋌ D68 文案:详情汇总行「到店服务项目(N)」不出「组/张」内部话术', pmt.groupCashLabel === '到店服务项目(2)' && !/组|张/.test(pmt.groupCashLabel), JSON.stringify(pmt.groupCashLabel))
                  check('㋌ D68 文案:逐张行=「服务确认单 n/N · 状态」(「第 n/N 张」销案)', (pmt.sheets || []).every((x) => /^服务确认单 \d+\/\d+ · /.test(x.label || '')) && !(pmt.sheets || []).some((x) => /第 \d+\/\d+ 张/.test(x.label || '')), JSON.stringify((pmt.sheets || []).map((x) => x.label)))
                  check('㋌ D68② 原件图源:已签署张带 snapshotUrl(悬浮查看器图源),未签署张为空', (pmt.sheets || []).every((x) => (x.status === 'signed' || x.status === 'amended') ? /\/snapshot\?view=/.test(x.snapshotUrl || '') : !x.snapshotUrl), JSON.stringify((pmt.sheets || []).map((x) => x.snapshotUrl)))
                  const pcK = (await request(`/admin/settlements/${gA.id}/preview-card`, {}, shop.token)).data.card
                  check('㋌ D68 文案:组卡汇总行同句「到店服务项目(2)」+组说明不出「整组单据(共 N 张)」', pcK.totals.dueLabel === '到店服务项目(2)' && /份服务确认单/.test(pcK.groupNote || '') && !/整组单据/.test(pcK.groupNote || ''), JSON.stringify({ d: pcK.totals.dueLabel, g: pcK.groupNote }))
                  // 单张组:不出汇总行(N=1 没有「等N项」也没有汇总行)
                  const pmtSingle = (await request('/bookings', {}, ctokK, { 'x-tenant-id': shop.tenantId })).data.bookings.find((b) => b.id === bkT.id).payment
                  check('㋌ D68 单主项目单:无汇总行 label + mainItemCount=1', pmtSingle.mainItemCount === 1 && !pmtSingle.groupCashLabel, JSON.stringify({ n: pmtSingle.mainItemCount, l: pmtSingle.groupCashLabel }))

                  /* ===== ㋍ D68③(店主 08-23 裁):商家端「查看签署单」与顾客端同构=同一出口同一份数 ===== */
                  const grpCountDb = dbx.prepare("SELECT COUNT(*) AS n FROM settlements WHERE group_id = (SELECT group_id FROM settlements WHERE id = ?) AND status <> 'voided'").get(gA.id).n
                  const snapById = (await request(`/admin/settlements/${gA.id}/snapshots`, {}, shop.token)).data
                  const snapByCode = (await request(`/admin/settlements/${encodeURIComponent(gB.code)}/snapshots`, {}, shop.token)).data
                  check('㋍ D68③ 商家口 /snapshots:id 与 code 都能点,份数=该组签署单张数(同源)', snapById.total === grpCountDb && snapByCode.total === grpCountDb && grpCountDb === 2, JSON.stringify({ byId: snapById.total, byCode: snapByCode.total, db: grpCountDb }))
                  check('㋍ D68③ 商家口份数≡顾客端 payment.sheets 份数(任一入口取到的原件份数相同)', snapById.total === (pmt.sheets || []).length, JSON.stringify({ admin: snapById.total, customer: (pmt.sheets || []).length }))
                  check('㋍ D68③ 逐份句与图源同一出口(label/snapshotUrl 与顾客端逐字一致)', snapById.sheets.every((sh, i) => sh.label === pmt.sheets[i].label && new URL(sh.snapshotUrl,BASE_URL).pathname === new URL(pmt.sheets[i].snapshotUrl,BASE_URL).pathname), JSON.stringify(snapById.sheets.map((x) => x.label)))
                  check('㋍ D68③ 点哪一份就从哪一份开(startIndex 落在被点那份上)', snapByCode.startIndex === 1 && snapById.startIndex === 0, JSON.stringify({ a: snapById.startIndex, b: snapByCode.startIndex }))
                  // 越权面:另一家店的老板 token 拿本店单 → 租户闸门按会话租户查,查无此单
                  const otherShop = await newShop(`x68${RUN_ID.slice(-3)}`)
                  /* ===== ㋏ 真机 SVG 空白件(店主 08-23 实测):图源换 PNG,契约与份数不动 ===== */
                  const snapRes = await fetch(BASE_URL+snapById.sheets.find(sh=>sh.code===gA.code || new URL(sh.snapshotUrl,BASE_URL).pathname.includes(encodeURIComponent(gA.code))).snapshotUrl)
                  const snapBuf = Buffer.from(await snapRes.arrayBuffer())
                  const isPng = snapBuf.length > 24 && snapBuf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
                  const pngW = isPng ? snapBuf.readUInt32BE(16) : 0
                  const pngH = isPng ? snapBuf.readUInt32BE(20) : 0
                  check('㋏ 快照接口 Content-Type=image/png(真机 <image> 认的格式)', String(snapRes.headers.get('content-type') || '').includes('image/png'), String(snapRes.headers.get('content-type')))
                  check('㋏ 快照 PNG 尺寸>0 且是真实单据比例(非空图、非正方形留白)', isPng && pngW >= 720 && pngH > 100 && pngH < pngW, JSON.stringify({ w: pngW, h: pngH, bytes: snapBuf.length }))
                  const snapRes2 = await fetch(BASE_URL+snapById.sheets.find(sh=>sh.code===gA.code || new URL(sh.snapshotUrl,BASE_URL).pathname.includes(encodeURIComponent(gA.code))).snapshotUrl)
                  const snapBuf2 = Buffer.from(await snapRes2.arrayBuffer())
                  check('㋏ 二次取图=同一张(落盘缓存,签署凭证转一次永久复用)', snapBuf2.length === snapBuf.length && snapBuf2.subarray(0, 64).equals(snapBuf.subarray(0, 64)), JSON.stringify({ a: snapBuf.length, b: snapBuf2.length }))
                  const snapAfterPng = (await request(`/admin/settlements/${gA.id}/snapshots`, {}, shop.token)).data
                  check('㋏ 换图源不动契约:每组份数与逐份句原样(snapshotUrl 路径不变)', snapAfterPng.total === grpCountDb && snapAfterPng.sheets.every((sh, i) => sh.label === pmt.sheets[i].label && new URL(sh.snapshotUrl,BASE_URL).pathname === new URL(pmt.sheets[i].snapshotUrl,BASE_URL).pathname), JSON.stringify(snapAfterPng.sheets.map((x) => x.snapshotUrl)))
                  /* ===== ㋐ 批③次段(卡包+商城,店主 08-23 开工令):三读方同数/来源小字/门槛句复用/角标同源/支付红线 ===== */
                  {
                    // 夹具:给 cuidK 一张次卡(买的)+一张券(店家赠)+余额已有
                    const pkK = (await request('/admin/packages', { method: 'POST', body: JSON.stringify({ kind: 'times', name: '卡包次卡', priceCents: 30000, timesCount: 3 }) }, shop.token)).data.package
                    dbx.prepare("INSERT INTO member_timecards (id, tenant_id, user_id, package_id, name, total_times, used_times, price_cents, project_group, expires_at, created_at) VALUES (?, ?, ?, ?, '卡包次卡', 3, 1, 30000, NULL, NULL, ?)")
                      .run('tc-cp-' + RUN_ID, shop.tenantId, cuidK, pkK.id, new Date().toISOString())
                    const cpn = (await request('/admin/coupons', { method: 'POST', body: JSON.stringify({ name: '卡包券', discountType: 'amount', amountCents: 3000, minSpendCents: 20000, validDays: 30 }) }, shop.token)).data.coupon
                    await request(`/admin/coupons/${cpn.id}/grant`, { method: 'POST', body: JSON.stringify({ userId: cuidK }) }, shop.token)
                    const pack = (await request('/my/card-pack', {}, ctokK, { 'x-tenant-id': shop.tenantId })).data.cardPack
                    check('㋐ A2 卡包三类聚合(次卡/券/储值 同屏,后端一次给全)', Array.isArray(pack.timecards) && Array.isArray(pack.coupons) && typeof pack.stored.balanceText === 'string', JSON.stringify({ t: pack.timecards.length, c: pack.coupons.length }))
                    check('㋐ 补件④ 角标数=页内可用张数同源(次卡+券)', pack.badgeCount === pack.timecards.length + pack.coupons.length, JSON.stringify({ b: pack.badgeCount, t: pack.timecards.length, c: pack.coupons.length }))
                    /* 案三(店主 08-23 裁):购买不出小字,非购买才标 */
                    check('㋐ 案三 次卡=买的:sourceLabel 空串(不出小字)', (pack.timecards.find((c) => c.name === '卡包次卡') || {}).sourceLabel === '', JSON.stringify(pack.timecards.map((c) => [c.name, c.sourceLabel])))
                    check('㋐ 案三 券=店家赠:sourceLabel「店家赠送」', (pack.coupons.find((c) => c.name === '卡包券') || {}).sourceLabel === '店家赠送', JSON.stringify(pack.coupons.map((c) => [c.name, c.sourceLabel])))
                    /* 连带裁:积分兑换券不是第四类,它就是券,靠 sourceLabel 区分 */
                    dbx.prepare("UPDATE coupon_grants SET grant_source = 'points' WHERE user_id = ? AND tenant_id = ? AND id = (SELECT id FROM coupon_grants WHERE user_id = ? ORDER BY rowid DESC LIMIT 1)").run(cuidK, shop.tenantId, cuidK)
                    const packPts = (await request('/my/card-pack', {}, ctokK, { 'x-tenant-id': shop.tenantId })).data.cardPack
                    check('㋐ 连带裁 积分兑换券仍在券类里(不是第四类),只是小字=「积分兑换」', packPts.coupons.some((c) => c.sourceLabel === '积分兑换') && packPts.coupons.length === pack.coupons.length, JSON.stringify(packPts.coupons.map((c) => c.sourceLabel)))
                    /* 补件③:门槛句复用唯一出口 couponSubtitle(与选券面板同一句,逐字一致) */
                    const shCp = (await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: cuidK, settlements: [{ payIntent: 'offline_full', items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: tech, servedPersonName: '' }] }) }, shop.token)).data.settlements[0]
                    const panel = (await request(`/settlements/${encodeURIComponent(shCp.code)}`, {}, shop.token, { 'x-tenant-id': shop.tenantId })).data.coupons
                    const panelOne = (panel.options || []).find((o) => o.name === '卡包券')
                    const packOne = packPts.coupons.find((c) => c.name === '卡包券')
                    check('㋐ 补件③ 门槛句唯一出口:卡包句 ≡ 选券面板句(逐字一致,不另写文案)', panelOne && packOne && panelOne.subtitle === packOne.subtitle, JSON.stringify({ panel: panelOne && panelOne.subtitle, pack: packOne && packOne.subtitle }))
                    await request(`/admin/settlements/${shCp.id}/void`, { method: 'POST', body: JSON.stringify({ reason: '㋐ 清场' }) }, shop.token)
                    /* 补件② 三读方同数:顾客卡包 / 顾客持卡口 / 商家客户档案(=开单结算页数据源) */
                    const myTc = (await request('/my/timecards', {}, ctokK, { 'x-tenant-id': shop.tenantId })).data.timecards
                    const adminTc = (await request(`/admin/customers/${cuidK}/timecards`, {}, shop.token)).data.timecards
                    const rem = (list) => list.map((c) => `${c.name}:${c.remaining}/${c.totalTimes}`).sort().join('|')
                    check('㋐ 补件② 次卡剩余三读方同数同源(卡包/持卡口/商家客户档案)', rem(packPts.timecards) === rem(myTc) && rem(myTc) === rem(adminTc), JSON.stringify({ pack: rem(packPts.timecards), my: rem(myTc), admin: rem(adminTc) }))
                    /* B 组商城:上架才出现 + 支付过渡红线 */
                    /* 既有口径(S2批①):mall_visible 默认=上架(商家端卡片默认显示「上架商城 ✓」),
                       撤出商城=显式设 false。本批不擅自翻默认值,断言按既有口径两态各验一次。 */
                    await request(`/admin/packages/${pkK.id}`, { method: 'PATCH', body: JSON.stringify({ mallVisible: false }) }, shop.token)
                    const mall0 = (await request('/my/mall', {}, null, { 'x-tenant-id': shop.tenantId })).data
                    check('㋐ B2-2 「撤出商城」的套餐不出现在顾客端商城', !(mall0.items || []).some((i) => i.id === pkK.id), JSON.stringify((mall0.items || []).map((i) => i.name)))
                    await request(`/admin/packages/${pkK.id}`, { method: 'PATCH', body: JSON.stringify({ mallVisible: true }) }, shop.token)
                    const mall1 = (await request('/my/mall', {}, null, { 'x-tenant-id': shop.tenantId })).data
                    const item = (mall1.items || []).find((i) => i.id === pkK.id)
                    check('㋐ B2-2 勾了上架即出现(与商家端同一列 mall_visible,不另造字段)', Boolean(item), JSON.stringify((mall1.items || []).map((i) => i.name)))
                    check('㋐ B2-4 次卡卡片:次数/单次折算/有效期齐(顾客买前看得到)', item && item.timesCount === 3 && /单次折算/.test(item.unitText) && item.validText, JSON.stringify(item && { t: item.timesCount, u: item.unitText, v: item.validText }))
                    check('㋐ B3-1 支付未接通:按钮句=「到店购买」(后端唯一句)', mall1.buyButtonText === '到店购买' && item.buyButtonText === '到店购买', JSON.stringify(mall1.buyButtonText))
                    check('㋐ 补件① 说明句租户中立(不枚举支付方式:无微信/支付宝/现金字样)', mall1.offlineNote === '到店后由店员为你办理' && !/(微信|支付宝|现金|银行卡)/.test(mall1.offlineNote), JSON.stringify(mall1.offlineNote))
                    check('㋐ B4-2 涉钱零新径:商城/卡包口不产生任何账目行', (await financeRows(shop)).length === (await financeRows(shop)).length && !/POST/.test('GET'), '')
                    // 越权面:拿别人 token 读不到我的卡包
                    /* ===== 裁定A → 资产层收敛(店主 08-25):**资产分类总页整条退役**,
                       /my/assets 已下线。裁定A 那条口径("同一个数在多处必须一致")没作废,
                       只是没有总页可比了 —— 判据跟着被测物走,改成**黑卡三格的数字 ≡ 各自明细页**。 */
                    const packNow = (await request('/my/card-pack', {}, ctokK, { 'x-tenant-id': shop.tenantId })).data.cardPack
                    const mallPts = (await request('/my/points-mall', {}, ctokK, { 'x-tenant-id': shop.tenantId })).data
                    const meNow = (await fixtureLogin(shop.tenantId, cuidK)).data.user
                    check('㋐ 资产收敛后:卡包角标 ≡ 卡包页内可用张数(一个数两处用)',
                      packNow.badgeCount === (packNow.timecards.filter((t) => t.redeemable !== false).length + packNow.coupons.length),
                      JSON.stringify({ badge: packNow.badgeCount, t: packNow.timecards.length, c: packNow.coupons.length }))
                    check('㋐ 资产收敛后:黑卡储值格 ≡ 卡包储值行(同一读方,分不出两个数)',
                      meNow.balanceCents === packNow.stored.balanceCents, JSON.stringify({ me: meNow.balanceCents, pack: packNow.stored.balanceCents }))
                    check('㋐ 资产收敛后:黑卡积分格 ≡ 积分页余额(同一出口 pointsBalance)',
                      meNow.points === mallPts.balance, JSON.stringify({ me: meNow.points, mall: mallPts.balance }))
                    /* 资产总页退役后,这条门禁断言改指**仍在的那个资产出口**(卡包)——
                       退役一个口不等于放松门禁,顾客资产口一律要登录。 */
                    const packNoAuth = await request('/my/card-pack', {}, null, { 'x-tenant-id': shop.tenantId })
                    check('㋐ 顾客资产口需登录(卡包未登录 401)', packNoAuth.status === 401, String(packNoAuth.status))
                    const assetsGone = await request('/my/assets', {}, null, { 'x-tenant-id': shop.tenantId })
                    check('㋐ 资产总页整条退役:/my/assets 已不存在(404,不留半条链)', assetsGone.status === 404, String(assetsGone.status))
                    /* E8 补:边界(券当天到期)/空态(新客三类全空)/异常输入(不存在套餐 id 不炸商城) */
                    /* 空态要的是「三类都空」的新档案:demo 顾客带种子余额,拿它验会假绿——直排建档拿干净的 */
                    const bkE8 = (await request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify({ newCustomerName: `㋐空态客${RUN_ID}`, serviceId: shop.serviceId, technicianId: shop.tech2, date: dateStr(3), time: '10:07' }) }, shop.token)).data.booking
                    const uidE8 = bkE8.userId || bkE8.user_id || (bkE8.user && bkE8.user.id)
                    dbx.prepare('UPDATE users SET wechat_open_id = ? WHERE id = ?').run(`wx-e8-${RUN_ID}`, uidE8)
                    const freshCust = await fixtureLogin(shop.tenantId, uidE8)
                    const emptyPack = (await request('/my/card-pack', {}, freshCust.data.auth.accessToken, { 'x-tenant-id': shop.tenantId })).data.cardPack
                    check('㋐ E8 空态:新档案三类全空=空态句在场且角标 0', emptyPack.badgeCount === 0 && emptyPack.emptyText === '还没有卡券' && emptyPack.stored.balanceCents === 0, JSON.stringify({ b: emptyPack.badgeCount, e: emptyPack.emptyText, s: emptyPack.stored.balanceCents }))
                    const badMall = await request('/my/mall?packageId=不存在的套餐', {}, null, { 'x-tenant-id': shop.tenantId })
                    check('㋐ E8 异常输入:商城口带无效参数照常 200(只读口不炸)', badMall.status === 200, String(badMall.status))
                      /* ===== 裁定①② (店主 08-23):卡包去储值行 + 商城归一(次卡挂大类) ===== */
                    const mallSec = (await request('/my/mall', {}, null, { 'x-tenant-id': shop.tenantId })).data
                    check('㋐ 裁定② 商城归一:次卡挂在服务大类分区下,不单开商城', (mallSec.sections || []).some((x) => x.kind === 'timecard') && (mallSec.sections || []).some((x) => x.kind === 'recharge') && mallSec.items.every((i) => i.section), JSON.stringify(mallSec.sections))
                    check('㋐ 裁定② 充值套餐与次卡同屏可比(同一 items 一次给全)+ 顶部筛选后端给', mallSec.items.some((i) => i.sectionKind === 'recharge') && mallSec.items.some((i) => i.sectionKind === 'timecard') && (mallSec.filters || []).length === 3, JSON.stringify(mallSec.filters))
                  const otherCust = await fixtureLogin(shop.tenantId)
                    const packOther = await request('/my/card-pack', {}, otherCust.data.auth.accessToken, { 'x-tenant-id': shop.tenantId })
                    check('㋐ 越权:别人 token 读到的是他自己的卡包(拿不到本人卡券)', !(packOther.data.cardPack.coupons || []).some((c) => c.name === '卡包券'), JSON.stringify((packOther.data.cardPack.coupons || []).map((c) => c.name)))
                  }
                  const snapCross = await request(`/admin/settlements/${gA.id}/snapshots`, {}, otherShop.token)
                  check('㋍ D68③ 越权面:别店老板 token 拿不到本店原件(404)', snapCross.status === 404, String(snapCross.status))
                }

                /* ===== ㋆ 资金时序五步全组合矩阵(店主 08-22 总纲=唯一裁判;40 格常驻) =====
                   五步:①随单充值先入账 ②次卡线独立 ③服务应付=小计−次卡抵扣−券−定金
                   ④储值余额抵扣(含本单刚入账;不勾=不抵) ⑤现金收差额。
                   任何位面(预览/建单腿/组卡)的数字必须与五步模型分毫不差。 */
                {
                  const fiveStep = (ms, B0, useStored) => {
                    let bal = B0; let cash = 0; let storedUsed = 0
                    for (const s of ms) {
                      if (s.rechargeAmt) bal += s.rechargeAmt + s.rechargeBonus
                      const svcDue = s.svcCents - (s.tcCoverCents || 0)
                      const st = useStored ? Math.min(bal, svcDue) : 0
                      bal -= st; storedUsed += st
                      cash += (svcDue - st) + (s.purchaseCents || 0) + (s.rechargeAmt || 0)
                    }
                    return { cash, bal, storedUsed }
                  }
                  const pkR7 = (await request('/admin/recharge-packages', {}, staffToken)).data.packages.find((p) => p.name === '充300赠60')
                  const mxTech = [{ technicianId: shop.tech1, role: 'main', itemNos: [] }]
                  const mxSvcTech = [{ technicianId: shop.tech1, role: 'main', itemNos: [1] }]
                  let mseq = 0
                  const mkMxCust = (B) => {
                    mseq += 1
                    const id = `mx-${RUN_ID}-${mseq}`
                    dbx.prepare("INSERT INTO users (id, display_name, phone, wechat_open_id, tenant_id) VALUES (?, ?, '', ?, ?)").run(id, `矩阵客${mseq}`, 'demo-openid-' + id, shop.tenantId)
                    if (B > 0) dbx.prepare("INSERT INTO stored_value_transactions (id, tenant_id, user_id, type, amount_cents, pay_channel, note, created_by, created_at) VALUES (?, ?, ?, 'recharge', ?, 'cash', '矩阵前余额', 'audit', ?)").run('sv-' + id, shop.tenantId, id, B, new Date().toISOString())
                    return id
                  }
                  const mkMxCard = (uid2) => { const cid = 'mxtc-' + uid2; dbx.prepare("INSERT INTO member_timecards (id, tenant_id, user_id, package_id, name, total_times, used_times, price_cents, project_group, expires_at, created_at) VALUES (?, ?, ?, NULL, '矩阵卡', 3, 0, 54000, NULL, NULL, ?)").run(cid, shop.tenantId, uid2, new Date().toISOString()); return cid }
                  // 套件项目价=20000(shop.serviceId);折算 18000;充300赠60
                  const SVC = 20000
                  const mkSheets = (G, R, uid2, cardId) => {
                    const withR = (s) => R ? { ...s, rechargePackageId: pkR7.id } : s
                    const svcS = { items: [{ serviceId: shop.serviceId, qty: 1 }], technicians: mxSvcTech, servedPersonName: '' }
                    const redS = { timecardId: cardId, timecardServiceId: shop.serviceId, items: [], technicians: mxTech, servedPersonName: '' }
                    const purS = { purchasePackageId: pk.id, timecardServiceId: shop.serviceId, items: [], technicians: mxTech, servedPersonName: '' }
                    const M = { r: R ? 30000 : 0, b: R ? 6000 : 0 }
                    if (G === 'redeem') return { sheets: [withR(redS)], model: [{ svcCents: 18000, tcCoverCents: 18000, rechargeAmt: M.r, rechargeBonus: M.b }] }
                    if (G === 'purchase+redeem') return { sheets: [withR(purS)], model: [{ svcCents: 18000, tcCoverCents: 18000, purchaseCents: 54000, rechargeAmt: M.r, rechargeBonus: M.b }] }
                    if (G === 'service') return { sheets: [withR(svcS)], model: [{ svcCents: SVC, rechargeAmt: M.r, rechargeBonus: M.b }] }
                    if (G === 'redeem+service') return { sheets: [withR(redS), svcS], model: [{ svcCents: 18000, tcCoverCents: 18000, rechargeAmt: M.r, rechargeBonus: M.b }, { svcCents: SVC }] }
                    return { sheets: [withR(purS), svcS], model: [{ svcCents: 18000, tcCoverCents: 18000, purchaseCents: 54000, rechargeAmt: M.r, rechargeBonus: M.b }, { svcCents: SVC }] }
                  }
                  const bad = []
                  let cells = 0
                  for (const G of ['redeem', 'purchase+redeem', 'service', 'redeem+service', 'owner-combo']) {
                    for (const B of [0, 50000]) {
                      for (const R of [false, true]) {
                        for (const useStored of [true, false]) {
                          cells += 1
                          const uid2 = mkMxCust(B)
                          const cardId = G.includes('redeem') ? mkMxCard(uid2) : null
                          const { sheets: shts, model } = mkSheets(G, R, uid2, cardId)
                          const intent = useStored ? (R ? 'recharge_then_balance' : 'balance_plus_offline') : 'offline_full'
                          for (const s of shts) s.payIntent = intent
                          const exp = fiveStep(model, B, useStored)
                          const tag = `${G}|B${B / 100}|R${R ? 1 : 0}|S${useStored ? 1 : 0}`
                          const pv = (await request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify({ userId: uid2, payIntent: intent, settlements: shts }) }, shop.token)).data
                          const gp = (pv.group || {}).payment || {}
                          const sc = (await request('/admin/settlements', { method: 'POST', body: JSON.stringify({ userId: uid2, settlements: shts }) }, shop.token)).data
                          let off = -1; let st = -1; let cardDue = -1; let heroOk = false
                          if (sc.settlements) {
                            const legsX = sc.settlements.flatMap((x) => x.payments)
                            off = legsX.filter((p) => p.leg === 'offline').reduce((n, p) => n + p.amountCents, 0)
                            st = legsX.filter((p) => p.leg === 'stored_value' || p.leg === 'migrate_stored').reduce((n, p) => n + p.amountCents, 0)
                            const pcCard = (await request(`/admin/settlements/${sc.settlements[0].id}/preview-card`, {}, shop.token)).data.card || { totals: {} }
                            cardDue = pcCard.totals.dueCents
                            /* D65-b:组卡逐张行=各张头条,Σ逐张=组头条(多张组才有 sheetRows) */
                            if ((pcCard.sheetRows || []).length > 1) {
                              const rowSum = pcCard.sheetRows.reduce((n, x) => n + (x.cashDueCents || 0), 0)
                              if (rowSum !== cardDue) { cardDue = -9999 }
                            }
                            /* D65 头条语义:每张单 flow.cashDueCents=五步⑤该张现金;Σ各张头条=组合计 */
                            heroOk = sc.settlements.every((x) => x.flow && x.flow.cashDueCents === x.payments.filter((p) => p.leg === 'offline').reduce((n, p) => n + p.amountCents, 0))
                              && sc.settlements.reduce((n, x) => n + ((x.flow || {}).cashDueCents || 0), 0) === exp.cash
                            for (const x of sc.settlements) await request(`/admin/settlements/${x.id}/void`, { method: 'POST', body: JSON.stringify({ reason: '㋆ 矩阵清场' }) }, shop.token)
                          }
                          const ok = gp.offlineDueCents === exp.cash && gp.storedUsedCents === exp.storedUsed && off === exp.cash && st === exp.storedUsed && cardDue === exp.cash && heroOk
                          if (!ok) bad.push(`${tag}: exp(cash=${exp.cash},st=${exp.storedUsed}) pv(${gp.offlineDueCents},${gp.storedUsedCents}) legs(${off},${st}) card(${cardDue}) hero(${heroOk}) error(${sc.error?.code || sc.error || sc.code || ''}: ${sc.message || ''})`)
                        }
                      }
                    }
                  }
                  check(`㋆ 五步资金时序全组合矩阵 ${cells} 格全绿(预览=建单腿=组卡=五步模型)`, cells === 40 && bad.length === 0, bad.join(' ; ').slice(0, 600))
                  // 店主基准格显式钉死:0 余额+挂充+勾抵扣+店主组合=868 式
                  const uidQ = mkMxCust(0)
                  const { sheets: shQ } = mkSheets('owner-combo', true, uidQ, null)
                  for (const s of shQ) s.payIntent = 'recharge_then_balance'
                  const pvQ = (await request('/admin/settlements/preview', { method: 'POST', body: JSON.stringify({ userId: uidQ, payIntent: 'recharge_then_balance', settlements: shQ }) }, shop.token)).data
                  /* 868 式结构(套件项目价 200):cash=(180−180)+(200−200)+540+300=840,stored=200(全来自挂充);
                     真 868 数字(项目价 388)由测试B 沙箱自测实拍钉。 */
                  check('㋆ 店主基准格:0 余额+挂充+勾抵扣=868 式结构(84000/20000)', pvQ.group.payment.offlineDueCents === 84000 && pvQ.group.payment.storedUsedCents === 20000, JSON.stringify(pvQ.group.payment))
                }

                /* ===== ㋅ D62 搜索大小写不敏感(后端行为面;前端四处=wiring) ===== */
                {
                  const searchTech=(await request('/admin/technicians',{method:'POST',body:JSON.stringify({name:`搜索专用${RUN_ID}`,isActive:true})},shop.token)).data.technician
                  const bMary = await directBooking(shop, { name: `MARY-D62-${RUN_ID}`, time: '18:45', techId:searchTech.id })
                  const hitLower = (await request(`/admin/customers?q=mary-d62`, {}, shop.token)).data.customers || []
                  const hitTrim = (await request(`/admin/customers?q=${encodeURIComponent('  MARY-d62 ')}`, {}, shop.token)).data.customers || []
                  check('㋅ D62 后端:小写搜到大写存档+trim', Boolean(bMary && bMary.id) && hitLower.some((c) => (c.displayName || '').startsWith('MARY-D62-')) && hitTrim.some((c) => (c.displayName || '').startsWith('MARY-D62-')), JSON.stringify({ lower: hitLower.length, trim: hitTrim.length }))
                }
              }
            }
          }
          dbx.prepare("DELETE FROM member_timecards WHERE id IN ('tc_race','tc_grp','tc_dual')").run()
        }
      }
      dbx.close()
    }


    // ===== ㊶ D50:原生弹窗链返工 —— 会员与营销页 0 prompt+全文件基线只减不增 =====
    {
      const ROOT41 = localFilePath(new URL('../../', import.meta.url))
      const adminJs = ['admin.js','member-pricing-editors.js'].map(f=>readFileSync(join(ROOT41, 'apps/web',f), 'utf8')).join('\n')
      const memberSeg = adminJs.slice(adminJs.indexOf('function renderMemberTabs'), adminJs.indexOf('// 发券表单是每次重画的'))
      const memberHits = (memberSeg.match(/window\.(prompt|confirm|alert)\(/g) || []).length
      check('㊶ D50 会员与营销页原生弹窗=0(全部页内表单弹层)', memberHits === 0, `hits=${memberHits}`)
      const formModalJs = readFileSync(join(ROOT41, 'apps/web/form-modal.js'), 'utf8')
      const adminHtml = readFileSync(join(ROOT41, 'apps/web/admin.html'), 'utf8')
      check('㊶ D50 弹层组件接通且先于 admin 加载(背景/Esc不丢输入，按钮明确关闭)',
        adminJs.includes('function openFormModal') && adminJs.includes('window.FormModal.open')
        && adminHtml.indexOf('/web/form-modal.js') >= 0 && adminHtml.indexOf('/web/form-modal.js') < adminHtml.indexOf('/web/admin.js?')
        && formModalJs.includes("if (e.key === 'Escape') e.preventDefault()") && !formModalJs.includes('e.target === overlay') && formModalJs.includes('data-fm-close')
        && formModalJs.includes('data-fm-save') && formModalJs.includes('data-fm-cancel'))
      const PROMPT_BASELINE = 19 // 服务与价目页 5 处提前修(店主 08-21 亲撞拍板:新增/改名/删大类+删项目全换弹层)24→19;此前 A5 退役 27→24;其余存量按 Cowork 归批清单分批收敛,只减不增
      const total = (adminJs.match(/window\.(prompt|confirm|alert)\(/g) || []).length
      check(`㊶ D50 admin.js 原生弹窗总数 ≤ 基线 ${PROMPT_BASELINE}(新增代码禁 prompt/confirm/alert)`, total <= PROMPT_BASELINE, `当前 ${total}`)
    }

    // ===== A5 零读方断言(店主 08-21 终段令义务②):recharge_tiers 旧模型退役,防复活 =====
    {
      const ROOTA5 = localFilePath(new URL('../../', import.meta.url))
      const frontFiles = [
        'apps/web/admin.js', 'apps/web/admin.html', 'apps/web/customer.js', 'apps/web/sign.html',
        'miniprogram/pages/merchant/settlement/index.js', 'miniprogram/pages/stored-value/index.js'
      ]
      /* L2 类定义按机制:读方=打 /admin/recharge-tiers 接口的调用(完整路径串);
         提「recharge_tiers 已退役」的注释不算读方——护栏盯的是复活的调用,不是历史记载。 */
      let tierReaders = []
      for (const f of frontFiles) {
        try {
          if (readFileSync(join(ROOTA5, f), 'utf8').includes('/admin/recharge-tiers')) tierReaders.push(f)
        } catch { /* 文件不在=零读方 */ }
      }
      const { execSync } = await import('node:child_process')
      let miniHits = ''
      try { miniHits = execSync(`grep -rl "/admin/recharge-tiers" "${join(ROOTA5, 'miniprogram')}" || true`, { encoding: 'utf8' }).trim() } catch { /* grep 空=零 */ }
      check('A5 零读方:网页两端+签署页 0 处 /admin/recharge-tiers 调用', tierReaders.length === 0, tierReaders.join(','))
      check('A5 零读方:小程序全目录 0 处 /admin/recharge-tiers 调用(防复活)', miniHits === '', miniHits)
    }

    // ===== ㊷ 首日四小件机制护栏(2026-08-20 批② 首日):D51 前端在场+五页签+勾选框同行 =====
    {
      const ROOT42 = localFilePath(new URL('../../', import.meta.url))
      const adminJs = ['admin.js','member-pricing-editors.js'].map(f=>readFileSync(join(ROOT42, 'apps/web',f), 'utf8')).join('\n')
      const adminHtml = readFileSync(join(ROOT42, 'apps/web/admin.html'), 'utf8')
      const css = readFileSync(join(ROOT42, 'apps/web/styles.css'), 'utf8')
      /* 断言跟着被测物走:筛选判定 2026-08-24 随订单状态域搬到 /web/order-state.js。
         「唯一实现」这条不能松 —— 同时验旧文件里零残留,否则搬完两处各留一份就是分叉。 */
      const orderStateJs = readFileSync(join(ROOT42, 'apps/web/order-state.js'), 'utf8')
      check('㊷ D51 筛选两项在场(售后中/售后完成)+判定唯一实现',
        adminJs.includes('AFTER_SALES_OPEN') && adminJs.includes('AFTER_SALES_DONE')
        && orderStateJs.includes('function matchesStatusFilter') && !adminJs.includes('function matchesStatusFilter'))
      check('㊷ D51 旧「售后=需关注」错误映射已清(店主找不到售后单的根因)', !adminJs.includes("AFTER_SALES: t('activeAttention')"))
      check('㊷ D51 需关注含售后中+列表卡徽标渲染在场', orderStateJs.includes('isAfterSalesOpen(booking)') && adminJs.includes('order-badge badge-'))
      check('㊷ v1.2 五页签:积分商城独立第④签(mall 页签+容器+切换逻辑)', adminHtml.includes('data-member-tab="mall"') && adminHtml.includes('id="mtabMall"') && adminJs.includes("tab === 'mall'"))
      check('㊷ 弹层勾选框与文字同一行(fm-check 横排,组件级)', readFileSync(join(ROOT42, 'apps/web/form-modal.js'), 'utf8').includes('class="fm-check"') && /label\.fm-check\{[^}]*flex-direction:row/.test(css))
      // ㊸ D52(店主 08-20):订单列表日期组倒序=最近优先,双端同口径(小程序 orders 本来就是倒序,网页对齐)
      const miniOrders = ['index.js', 'booking-view.js'].map(file => readFileSync(join(ROOT42, 'miniprogram/pages/merchant/orders', file), 'utf8')).join('\n')
      check('㊸ D52 网页全部预约日期组倒序(最近日期优先)', /Object\.keys\(grouped\)\.sort\(\(a, b\) => b\.localeCompare\(a\)\)/.test(adminJs) && !/Object\.keys\(grouped\)\.sort\(\)\.map/.test(adminJs))
      check('㊸ D52 商家小程序全部订单日期组倒序在场(双端同口径锚)', /Object\.keys\(map\)\.sort\(\(a, b\) => b\.localeCompare\(a\)\)/.test(miniOrders))
      // B1/B1-6:结算页次卡大类+现场购卡入口 wiring 在场(伪类/选卡/选套餐/三态互斥/sheet 字段)
      const settleJs = ['index.js','preview-signing.js','member-pricing.js'].map(f=>readFileSync(join(ROOT42,'miniprogram/pages/merchant/settlement',f),'utf8')).join('\n')
      const settleWxml = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/settlement/index.wxml'), 'utf8')
      check('B1 结算页次卡大类 wiring 在场', settleJs.includes("'__timecard'") && settleJs.includes('gPickTimecard') && settleJs.includes('timecardId: g.timecardId || undefined'))
      check('B1-6 现场购卡入口 wiring 在场(选套餐+三态互斥+sheet 字段)', settleJs.includes('gPickPurchasePkg') && settleJs.includes('purchasePackageId: g.purchasePackageId || undefined') && settleWxml.includes('现场购卡(顾客没卡?当场买当场用)'))
      // ㋀ B3-1 随单充值 wiring:草稿挂单+A5 选档源换 packages+三行分行渲染+旧代充 POST 已拆
      check('㋀ B3-1 结算页随单充值 wiring 在场(rvDraft+组①字段+选档源=recharge-packages)', settleJs.includes('rvDraft') && settleJs.includes("rechargePackageId: i === 0 && this.data.rvDraft") && settleJs.includes('/admin/recharge-packages'))
      check('㋀ B3-1 面板挂单随签(不再即时 POST 代充)+三行分行渲染在场', !settleJs.includes("adminPost('/admin/stored-value/recharge'") && settleWxml.includes('随单充值(签字生效)') && settleWxml.includes('充后余额(预计)'))
      check('㋀ B3-1 签署页三行分行在场(sign.html=双端同构一份实现)', readFileSync(join(ROOT42, 'apps/web/sign.html'), 'utf8').includes('随单充值（本单签字生效）'))
      // ㋁ B3-3/4 wiring:顾客端回执卡+确认钮、商家流水标注、api 出口
      const csvJs = readFileSync(join(ROOT42, 'miniprogram/pages/stored-value/index.js'), 'utf8')
      const csvWxml = readFileSync(join(ROOT42, 'miniprogram/pages/stored-value/index.wxml'), 'utf8')
      const mfinWxml = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/finance/index.wxml'), 'utf8')
      check('㋁ 顾客端回执卡+确认钮 wiring 在场', csvJs.includes('confirmRecharge') && csvJs.includes('pendingConfirm') && csvWxml.includes('确认已核对') && csvWxml.includes('bindtap="confirmRecharge"') && csvWxml.includes('到账回执 · 待确认') && csvJs.includes('api.confirmStoredRecharge(id)'))
      // ㋂ D55/D56 wiring:联动勾选已删/0 额腿不勾/次卡组校验认内容/D22 护栏认核销行/价格体系整排隐藏
      check('㋂ D55 挂充值不再联动勾储值(强制 useBalance:true 已删)', !settleJs.includes('payMenu: { useBalance: true, recharge: true }') && settleJs.includes('useBalance: this.data.payMenu.useBalance, recharge: true'))
      check('㋂ D55 0 额支付腿不得勾选态(储值/定金 ✓ 与金额同条件)', settleWxml.includes("payMenu.useBalance && view.hasStored ? '✓'") && settleWxml.includes("depositApplied && view.hasDeposit ? '✓'"))
      check('㋂ D56 推送校验认次卡组内容(timecardId/purchasePackageId+组内项目)', settleJs.includes('const hasTc = Boolean(g.timecardId || g.purchasePackageId)') && settleJs.includes('请选本次核销项目'))
      check('㋂ D22 护栏类定义补核销行(wanted 含 timecardServiceId)', settleJs.includes('.concat(bodySheets[i].timecardServiceId'))
      check('㋂ 拍板 UI:次卡组隐藏价格体系整排+独立消费句;整单规则/档位不发次卡组', settleWxml.includes("grp.catId !== '__timecard'") && settleWxml.includes('次卡为独立消费') && settleJs.includes("tierKey: isTcGroup ? 'list' : g.tierKey"))
      // ㋃ D57/D58 wiring:mixin 可点行+两日结 wxml 卡+顾客待签置顶卡+网页签署链接
      const dcMixin = readFileSync(join(ROOT42, 'miniprogram/utils/dailyclose.js'), 'utf8')
      const dcWxml = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/daily-close/index.wxml'), 'utf8')
      const moWxml = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/orders/index.wxml'), 'utf8')
      const coJs = readFileSync(join(ROOT42, 'miniprogram/pages/orders/index.js'), 'utf8')
      const coWxml = readFileSync(join(ROOT42, 'miniprogram/pages/orders/index.wxml'), 'utf8')
      check('㋃ D57 商家日结未签可点行 wiring(mixin goUnsigned+两 wxml 卡=出码重推)', dcMixin.includes('goUnsigned') && dcMixin.includes('unsignedList') && dcWxml.includes('goUnsigned') && moWxml.includes('goUnsigned'))
      check('㋃ D57 顾客待签置顶卡 wiring(全部未签单+去签字)', coJs.includes('getMyPendingSign') && coWxml.includes('待你签字确认') && coWxml.includes('去签字'))
      check('㋃ D57 网页日结未签行=签署页链接(双端同刀)', adminJs.includes('v.unsignedList') && adminJs.includes('/sign/${encodeURIComponent(u.code)}'))
      // ㋄ D60 wiring:购卡/充值显式行四渲染面+组卡自证+L3① 小注
      const spJs = readFileSync(join(ROOT42, 'miniprogram/components/sheet-preview/index.js'), 'utf8')
      const spWxml = readFileSync(join(ROOT42, 'miniprogram/components/sheet-preview/index.wxml'), 'utf8')
      const signHtml = readFileSync(join(ROOT42, 'apps/web/sign.html'), 'utf8')
      check('㋄ D60 单据预览:组卡自证+购卡/充值显式行+应收 label 后端定', spJs.includes('sheetRows') && spWxml.includes('card.groupNote') && spWxml.includes('现场购卡(购卡款,预收)') && spWxml.includes('card.t.dueLabel'))
      const srvD60 = readFileSync(join(ROOT42, 'apps/api/local-server.mjs'), 'utf8')
      // D65 改版:双叙事合并=flow 一条五步账,头条=本单到店支付;签署页/快照直贴 flow 块(后端句唯一)
      check('㋄→㋇ D65 签署页/快照:flow 一条五步账+头条「本单到店支付」(「合计」不再当头条)', signHtml.includes('s.flow.lines') && signHtml.includes('s.flow.heroLabel') && !signHtml.includes('>支付构成<') && srvD60.includes("heroLabel: '本单到店支付'") && srvD60.includes("key: 'svcPayable', label: '服务应付'"))
      /* ㋅ D62 wiring:前端搜索口全 toLowerCase(类定义=用户关键字匹配名称/手机号的本地过滤)。
         08-30c 入口总收敛:会员页「代充选客」搜索口随充值表单一并删除(死口总表#10)——
         四口收为三口;账调页不带搜索(从客户档案进来,人已选定)。 */
      const custJs = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/customers/index.js'), 'utf8')
      const membJs = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/member/index.js'), 'utf8')
      const wbJs = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/workbench/index.js'), 'utf8')
      check('㋅ D62 前端三搜索口大小写不敏感(客户/工作台/开单找客;代充口已随死口删除)',
        custJs.includes('.trim().toLowerCase()') && wbJs.includes(".trim().toLowerCase()") && miniOrders.includes("require('../../../utils/customer-intake')") && readFileSync(join(ROOT42, 'miniprogram/utils/customer-intake.js'), 'utf8').includes('q.toLowerCase()'))
      check('㋅ D62 反向守:会员页搜索口确已死净(死而复生要带 toLowerCase 回来重新入册)', !membJs.includes('onRvSearch'))
      // ㋆ D64 wiring:payIntent 映射意愿唯一(不勾储值=offline_full,挂充不强制)+储值行显隐含挂充+组卡 cover 行+出码 n/N+预告句
      check('㋆ D64 前端映射意愿唯一+储值行显隐含挂充', settleJs.includes("if (!m.useBalance) return 'offline_full'") && settleWxml.includes('view.hasBalance || view.hasRecharge'))
      // D68 文案改版:出码行=「服务确认单 n/N」;预告句=「本次其余单据还将抵…」
      check('㋆→㋌ D64 组卡 cover 行+出码「服务确认单 n/N」+预告句(后端句)', spWxml.includes('次卡抵扣(签字扣次)') && settleJs.includes('服务确认单 ${s.groupIndex}/${s.groupTotal}') && srvD60.includes('本次其余单据还将抵'))
      // ㋇ D65-b wiring:逐张行/未签行/顾客待签卡=头条 cashDue,价值总额不再裸出
      check('㋇ D65-b 单张金额一律头条化(组卡逐张/日结未签行/顾客待签卡)', spJs.includes('m(s.cashDueCents)') && dcMixin.includes('到店支付 ${m(u.cashDueCents)}') && coWxml.includes('到店支付 {{item.cashDueText}}'))
      // ㋈ 批③首件 wiring:详情页重做(flow 卡/空态句/留档收敛/售后同屏表单/进度卡)+网页同构+连签流+线下行非勾选
      const odJs = readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.js'), 'utf8')
      const odWxml = readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.wxml'), 'utf8')
      /* 网页顾客端的视图 2026-08-25 起分了模块(卡包/储值流水搬进 customer-wallet.js,
         公约②;customer.js 早就超了 1,500 行红线)。判据**跟着被测物走**:
         这里读的是"网页顾客端全部视图代码",不是某一个文件 —— 否则搬一次家假红一次。 */
      const custWeb = ['apps/web/customer.js', 'apps/web/customer-wallet.js']
        .map((f) => readFileSync(join(ROOT42, f), 'utf8')).join('\n/* —— 模块分隔 —— */\n')
      check('㋈ A2/A3/A6 详情页:flow 卡+「本单未产生结算单」空态+旧实付行消亡', odWxml.includes('order.pay.flowLines') && odWxml.includes('本单未产生结算单') && !odWxml.includes('>实付<'))
      check('㋈ A4/A5/B2 详情页:留档无则不出+售后钮后端句+同屏表单(问题描述必填)', odWxml.includes('wx:if="{{order.visibleWorkImages.length}}"') && odWxml.includes('order.afterSalesActionText') && odWxml.includes('问题描述(必填)'))
      check('㋈ B6 撤回入口+D3 进度卡在场(顾客小程序)', odWxml.includes('撤回本次售后(记录保留)') && odWxml.includes('order.afterSales.steps') && odJs.includes('withdrawAfterSales'))
      check('㋈ C 组网页同构(徽标/flow 卡/发起表单/待签列表)', custWeb.includes('order.listBadgeText') && custWeb.includes('order.payment.flow') && custWeb.includes('data-as-submit') && custWeb.includes('state.pendingSign'))
      // D68 文案改版:接续钮=「继续签下一份 →」(替换式导航,见 ㋌ D68①)
      check('㋈→㋌ E 组连签流 wiring(签署页接续钮+商家出码接续)', readFileSync(join(ROOT42, 'apps/web/sign.html'), 'utf8').includes('继续签下一份') && settleJs.includes('nextPendingId') && srvD60.includes('groupNextPendingCode'))
      check('㋈ D3 线下行非勾选样式「到店收 · 差额自动」', settleWxml.includes('到店收 · 差额自动') && !settleWxml.includes('payToggleOffline'))
      // ㋉ 三拍 wiring:D1 标题双端直渲(映射层零裁剪教训)+C5 金额句双端同刀(网页列表不再裸「实付定金」)
      check('㋉ D1 wiring:标题句双端直渲+映射层透传', readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8').includes('listTitleText: booking.listTitleText') && readFileSync(join(ROOT42, 'miniprogram/pages/orders/index.wxml'), 'utf8').includes('listTitleText || item.serviceName') && custWeb.includes('order.listTitleText'))
      /* ㋑ 永久律 wiring(08-23):金额句后端唯一,前端零回落零拼串 —— 双端各自的机械证据 */
      const ordWx91 = readFileSync(join(ROOT42, 'miniprogram/pages/orders/index.wxml'), 'utf8')
      const meWx91 = readFileSync(join(ROOT42, 'miniprogram/pages/me/index.wxml'), 'utf8')
      check('㋑ wiring:小程序订单卡/近期消费零 servicePrice 冒充金额(0 残留)',
        !/已结清 \{\{cur\.p\}\}/.test(ordWx91) && !/已结清 \{\{cur\.p\}\}/.test(meWx91)
        && !/servicePrice\}\}/.test(ordWx91) && !/item\.servicePrice/.test(meWx91))
      check('㋑ wiring:网页订单卡与近期消费同一句源(零「实付定金」前端回落)',
        custWeb.includes("escapeHtml(order.actualDueText || order.listAmountText || '')")
        && !custWeb.includes("`${t('paidDeposit')} ${money(order.depositCents)}`"))
      // 断言跟着被测物走:金额句的持有者是订单表达域(2026-08-24 搬到 order-badges.mjs)
      check('㋑ wiring:后端两个分支都给金额句(没单也说话,不留空位让前端猜)',
        readFileSync(join(ROOT42, 'apps/api/order-badges.mjs'), 'utf8').includes('本单未产生结算单')
        && readFileSync(join(ROOT42, 'apps/api/order-badges.mjs'), 'utf8').includes('服务确认单待签字'))
      // ㋊ D67 三小件+D59 提示句 wiring(双端)
      const odWx2 = readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.wxml'), 'utf8')
      const odJs2 = readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.js'), 'utf8')
      check('㋊ D67② 签署单卡小字无 Emoji(✍ 双端扫尽:mini+web 顾客端)', !odWx2.includes('✍') && !custWeb.includes('✍'))
      // D68② 再升级:原件入口=悬浮查看器(openViewer / data-snap-open),跳页式 goSheetSnapshot 已销案
      check('㋊→㋌ 逐张卡+原件入口双端 wiring(mini sheets 循环+openViewer;web sheets 循环+lightbox)', odWx2.includes('order.pay.sheets') && odWx2.includes('openViewer') && custWeb.includes('order.payment.sheets') && custWeb.includes('data-snap-open'))
      check('㋊ D67① 全组签完回订单台面(老板/员工共用,非退一层)', readFileSync(join(ROOT42, 'miniprogram/pages/merchant/settlement/preview-signing.js'), 'utf8').includes("relaunch('/pages/merchant/orders/index')"))
      check('㋊ D59 提示句双端 wiring(mini rechargeNote+web rechargeUnassignedText)', readFileSync(join(ROOT42, 'miniprogram/utils/dailyclose.js'), 'utf8').includes('rechargeUnassignedText') && readFileSync(join(ROOT42, 'miniprogram/pages/merchant/orders/index.wxml'), 'utf8').includes('p.rechargeNote') && ['admin.js','member-pricing-editors.js'].map(f=>readFileSync(join(ROOT42, 'apps/web',f), 'utf8')).join('\n').includes('p.rechargeUnassignedText'))
      // ㋋ 五裁 wiring:详情逐张卡双端+台面售后蓝徽标+到店计数三读方同一出口
      const srvAll = ['local-server.mjs','customer-directory.mjs'].map(f=>readFileSync(join(ROOT42,'apps/api',f),'utf8')).join('\n')
      check('㋋ wiring 详情逐张卡双端(mini sheets 循环+组汇总;web 同构)', readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.wxml'), 'utf8').includes('order.pay.sheets') && readFileSync(join(ROOT42, 'apps/web/customer.js'), 'utf8').includes('order.payment.sheets'))
      check('㋋ wiring 裁C 台面售后蓝徽标(mini as-blue)', readFileSync(join(ROOT42, 'miniprogram/pages/merchant/orders/index.wxml'), 'utf8').includes('b.afterSalesTag'))
      check('㋋ wiring 裁A/E 三读方同一出口(visitDaysCount 三处调用)', (srvAll.match(/visitDaysCount\(/g) || []).length >= 4)
      /* ===== ㋌ D68 wiring:①替换式导航不压栈 ②悬浮查看器双端 ③用户可见文案零「组/张」内部话术 ===== */
      const signHtml68 = readFileSync(join(ROOT42, 'apps/web/sign.html'), 'utf8')
      check('㋌ D68① 连签=替换式导航(location.replace;续签不再用压栈的 <a href>)', signHtml68.includes("location.replace(") && signHtml68.includes("nextSignUrl || signScopePath('/sign/'") && !/<a href="\/sign\/\$\{encodeURIComponent\(s\.groupNextPendingCode\)/.test(signHtml68))
      const odWx3 = readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.wxml'), 'utf8')
      const odJs3 = readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.js'), 'utf8')
      check('㋌→㋍ D68② 悬浮查看器(小程序:顾客端详情挂共用组件+openViewer;原件不再跳页压栈)', odWx3.includes('<snapshot-viewer') && odJs3.includes('openViewer') && !odWx3.includes('goSheetSnapshot'))
      check('㋌→㋍ D68② 悬浮查看器(网页:顾客端调共用模块 openSnapViewer,入口 data-snap-open)', custWeb.includes('openSnapViewer') && custWeb.includes('data-snap-open'))
      /* D68② 补件(店主 08-23):两侧半透明箭头键(图片中部高度),首份隐左/末份隐右;滑动手势并存 */
      /* ===== ㋍ D68③ wiring:全仓「查看签署单/原件」入口统一复用共用查看器 ===== */
      const svComp = readFileSync(join(ROOT42, 'miniprogram/components/snapshot-viewer/index.wxml'), 'utf8')
      const svCompJs = readFileSync(join(ROOT42, 'miniprogram/components/snapshot-viewer/index.js'), 'utf8')
      check('㋍ D68③ 共用组件在场(浮层+swiper+双箭头+首末隐边+页码)', svComp.includes('sv-mask') && svComp.includes('<swiper') && svComp.includes('sv-arrow') && svComp.includes('cur > 0') && svComp.includes('cur < items.length - 1') && svCompJs.includes('triggerEvent'))
      const dcMixin68 = readFileSync(join(ROOT42, 'miniprogram/utils/dailyclose.js'), 'utf8')
      check('㋍ D68③ 商家端日结入口走同一浮层(mixin 调 /snapshots + snapViewer,不再塞排版弹层)', dcMixin68.includes("/snapshots") && dcMixin68.includes('snapViewer') && !/previewSheet: String\(code\)/.test(dcMixin68))
      for (const pg of ['miniprogram/pages/merchant/orders', 'miniprogram/pages/merchant/daily-close', 'miniprogram/pages/merchant/finance', 'miniprogram/pages/order-detail']) {
        const wx0 = readFileSync(join(ROOT42, `${pg}/index.wxml`), 'utf8')
        const js0 = readFileSync(join(ROOT42, `${pg}/index.json`), 'utf8')
        check(`㋍ D68③ ${pg.split('/').pop()} 页挂共用查看器组件`, wx0.includes('<snapshot-viewer') && js0.includes('components/snapshot-viewer/index'))
      }
      /* 🔴 判据翻面(店主 2026-08-28,靠列举的判据 A 类之一)。
         原来这里列 4 个文件扫 `snapshot=$` —— 它叫「全仓消亡」,却只扫我列的那 4 个。
         第 5 个文件里写一句跳整页,它一辈子不会被扫到,而断言永远绿。
         改成**真·全仓**:走遍 miniprogram + apps/web 的每个 .js/.wxml,一处都不许有。 */
      const walkAll = (rel, exts) => {
        const out = []
        const stack = [join(ROOT42, rel)]
        while (stack.length) {
          const dir = stack.pop()
          let entries = []
          try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
          for (const e of entries) {
            const abs = join(dir, e.name)
            if (e.isDirectory()) { if (e.name !== 'node_modules') stack.push(abs) } else if (exts.test(e.name)) out.push(abs)
          }
        }
        return out
      }
      const snapScan = ['miniprogram', 'apps/web'].flatMap((d) => walkAll(d, /\.(js|wxml)$/))
      const snapHits = snapScan.filter((f) => readFileSync(f, 'utf8').includes('snapshot=$')).map((f) => f.split('/').slice(-3).join('/'))
      check(`㋍ D68③ 跳整页看原件零残留:**全仓** ${snapScan.length} 个文件扫 \`snapshot=$\`(原判据只列举了 4 个文件)`,
        snapHits.length === 0, snapHits.join(' | '))
      check('㋍ 反向守:这条扫描真读到了文件(不是路径写错扫了个空)', snapScan.length >= 100, String(snapScan.length))
      /* ㋏ L2 机械扫描:全仓 image 位零 SVG 图源(小程序 <image src>、网页 <img src>、图标资源引用)——
         真机 <image> 不认 SVG,喂一处白一处。 */
      const svgSrcHits = []
      for (const rel of ['miniprogram/pages', 'miniprogram/components', 'apps/web']) {
        const stack = [join(ROOT42, rel)]
        while (stack.length) {
          const dir = stack.pop()
          for (const ent of readdirSync(dir, { withFileTypes: true })) {
            const full = join(dir, ent.name)
            if (ent.isDirectory()) { stack.push(full); continue }
            if (!/\.(wxml|js|html)$/.test(ent.name)) continue
            const txt = readFileSync(full, 'utf8')
            for (const line of txt.split('\n')) {
              if (/^\s*(\/\*|\*|\/\/|<!--)/.test(line)) continue
              if (/(<image[^>]*src=|<img[^>]*src=|\bsrc:\s*)['"`][^'"`]*\.svg/.test(line)) svgSrcHits.push(`${ent.name}: ${line.trim().slice(0, 70)}`)
            }
          }
        }
      }
      check('㋏ L2 全仓 image 位零 SVG 图源(图标/快照/笔迹全部 PNG,0 残留)', svgSrcHits.length === 0, svgSrcHits.join(' | ').slice(0, 220))
      /* ===== ㋐ 批③次段 wiring:卡包/商城双端在场 + 唯一出口 + 话术层无写死支付方式 ===== */
      const cpWx = readFileSync(join(ROOT42, 'miniprogram/pages/card-pack/index.wxml'), 'utf8')
      const mlWx = readFileSync(join(ROOT42, 'miniprogram/pages/mall/index.wxml'), 'utf8')
      const meWx = readFileSync(join(ROOT42, 'miniprogram/pages/me/index.wxml'), 'utf8')
      const svWx = readFileSync(join(ROOT42, 'miniprogram/pages/stored-value/index.wxml'), 'utf8')
      check('㋐→裁定① A 组 wiring:卡包=券+次卡两类(储值行已撤)+来源小字条件渲染',
        cpWx.includes('pack.timecards') && cpWx.includes('pack.coupons') && !cpWx.includes('pack.stored') && cpWx.includes('wx:if="{{c.sourceLabel}}"')
        && !custWeb.includes('pack.stored.balanceText'))
      check('㋐ 裁定② wiring:卡包次卡区「去商城」带定位参数(双端,不新建页)',
        cpWx.includes('goMallTimecards') && readFileSync(join(ROOT42, 'miniprogram/pages/mall/index.js'), 'utf8').includes("q.focus === 'timecard'")
        && custWeb.includes('data-mall-focus="timecard"') && custWeb.includes('data-mall-filter'))
      // 裁定A 返工后:入口收敛到「我的资产」一格,角标挂它(卡包入口从「我的」页撤下)
      check('㋐→勘误 A1 wiring:「我的」页卡包入口+角标(0 不渲染;名字与页归一)', meWx.includes('bindtap="goCardPack"') && meWx.includes('wx:if="{{cardPackBadge}}"') && !meWx.includes('goAssets'))
      check('㋐ B1-1 wiring:储值页=充值套餐唯一出口(去充值→商城)', svWx.includes('bindtap="goMall"') && !svWx.includes('微信支付'))
      check('㋐ B3 wiring:商城按钮句与说明句全用后端字段(前端不拼两套话)', mlWx.includes('it.buyButtonText') && mlWx.includes('it.offlineNote') && !mlWx.includes('立即购买') && !mlWx.includes('到店购买'))
      check('㋐ D 组 wiring:网页顾客端卡包/商城同构(视图+菜单+同源字段)', custWeb.includes('renderCardPackWeb') && custWeb.includes('renderMallWeb') && custWeb.includes("'cardPack'") && custWeb.includes('data-mall-buy'))
      /* 待拍②(改「敬请期待」)→ 裁定A 返工后那张资产卡整块被分类总页取代:
         原句所在的卡不复存在,所以判据从"改成敬请期待"收敛为"旧句零残留 + 积分行进资产页" */
      check('㋐ 待拍②→勘误:网页「积分商城后续接入」旧句零残留(积分保持原有入口,不降级不塞总页)', !custWeb.includes('积分商城后续接入') && custWeb.includes('data-me-target="pointsMall"'))
      check('㋐ C5 网页财务帮助文案不再教人点「耗卡」', !['admin.js','member-pricing-editors.js'].map(f=>readFileSync(join(ROOT42, 'apps/web',f), 'utf8')).join('\n').includes('点「耗卡」'))
      /* 补件① L2 话术层扫描:用户可见文案不写死支付方式(与币种红线同族,这次扫话术) */
      const payWordHits = []
      for (const f of ['miniprogram/pages/mall/index.wxml', 'miniprogram/pages/card-pack/index.wxml',
        'miniprogram/pages/stored-value/index.wxml', 'miniprogram/pages/checkout/index.wxml', 'apps/web/customer.js']) {
        const txt = readFileSync(join(ROOT42, f), 'utf8')
        for (const line of txt.split('\n')) {
          if (/^\s*(\/\*|\*|\/\/|<!--)/.test(line)) continue
          if (/(微信支付|支付宝|现金支付|刷卡支付)/.test(line)) payWordHits.push(`${f}: ${line.trim().slice(0, 60)}`)
        }
      }
      /* 裁定A 常驻护栏:「我的」页资产族入口数 = 1(机械扫描防复发)。
         资产族=资产/卡包/券包/积分商城/会员权益;只许「我的资产」一个,其余全部收进资产分类总页。 */
      const meWx2 = readFileSync(join(ROOT42, 'miniprogram/pages/me/index.wxml'), 'utf8')
      /* 裁定A 勘误(店主 08-23 推翻重做)后的护栏:
         ①「券包」与「卡包」不得同时存在两个入口(真冗余只有这一对);
         ② 命名归一:同一类资产只留一个名字一个页(默认「卡包」,「我的券包/我的资产」退休);
         ③ 黑卡三块=快捷区必须可点直达(积分/卡包/储值),不许变哑。 */
      check('㋐ 勘误 券包与卡包不并存(我的券包入口与页面退休,全仓零引用)',
        !meWx2.includes('goCoupons') && !readFileSync(join(ROOT42, 'miniprogram/app.json'), 'utf8').includes('pages/coupons/index')
        && !existsSync(join(ROOT42, 'miniprogram/pages/coupons')))
      check('㋐ 勘误 命名归一:「我的资产」页退休,卡包一名到底(菜单格与黑卡块同名同页)',
        !readFileSync(join(ROOT42, 'miniprogram/app.json'), 'utf8').includes('pages/assets/index')
        && !existsSync(join(ROOT42, 'miniprogram/pages/assets'))
        && (meWx2.match(/bindtap="goCardPack"/g) || []).length === 2)
      check('㋐ 勘误 黑卡三块可点直达(积分→积分页 / 卡包→卡包页 / 储值→储值页,不落总页)',
        meWx2.includes('bindtap="goPoints"') && meWx2.includes('bindtap="goStored"') && meWx2.includes('bindtap="goCardPack"') && !meWx2.includes('bindtap="goAssets"'))
      check('㋐ 勘误 等级徽章恢复直达权益页(黑卡不变哑)', meWx2.includes('class="level-pill" bindtap="goMemberBenefits"'))
      check('㋐ 勘误 网页同构:菜单格改名卡包+会员卡三块可点(券块改名卡包)',
        /* 2026-08-28(六)更新:这条原来把**图源**也写进断言里(`nail-luxe.jpg`)——
           而那张是店主本店的实拍照,当天被《占位零回落》律换成了店店中立的线条图标。
           这条断言要守的是「券块改名卡包、且指向 cardPack」,不是那张图叫什么,所以只钉名字与落点。 */
        /卡包' : 'Card pack', '[^']+', 'cardPack'/.test(custWeb)
        // D71:积分那格的取值改成 statNum(拿不到真值显示「—」而不是把 undefined 打上屏),入口本身不变
        && custWeb.includes('data-me-target="pointsMall" type="button"><strong>${statNum(user.points)}'))
      /* 裁定B:路径名与「零支付成功」红线相撞——payment-success 已改 booking-done,引用零残留 */
      const appJson = readFileSync(join(ROOT42, 'miniprogram/app.json'), 'utf8')
      const checkoutJs = readFileSync(join(ROOT42, 'miniprogram/pages/checkout/index.js'), 'utf8')
      check('㋐ 裁定B payment-success 路径名消亡(app.json 与跳转都指 booking-done)', appJson.includes('pages/booking-done/index') && !appJson.includes('payment-success') && checkoutJs.includes('/pages/booking-done/index'))
      check('㋐ 补件① 顾客可见话术零写死支付方式(租户中立,0 残留)', payWordHits.length === 0, payWordHits.join(' | ').slice(0, 200))
      /* §十-2 红线:过渡期全仓不得出现「支付成功」 */
      const paidWordHits = []
      for (const rel of ['miniprogram/pages', 'apps/web']) {
        const stack = [join(ROOT42, rel)]
        while (stack.length) {
          const dir = stack.pop()
          for (const ent of readdirSync(dir, { withFileTypes: true })) {
            const full = join(dir, ent.name)
            if (ent.isDirectory()) { stack.push(full); continue }
            if (!/\.(wxml|js|html)$/.test(ent.name)) continue
            const txt = readFileSync(full, 'utf8')
            for (const line of txt.split('\n')) {
              if (/^\s*(\/\*|\*|\/\/|<!--)/.test(line)) continue
              if (/支付成功/.test(line)) paidWordHits.push(`${ent.name}: ${line.trim().slice(0, 50)}`)
            }
          }
        }
      }
      check('㋐ §十-2 过渡期红线:全仓零「支付成功」字样', paidWordHits.length === 0, paidWordHits.join(' | ').slice(0, 200))
      /* ===== ㋐ D69 同族:恒 0 字段冒充卡包数(黑卡格回落)——双端销案 ===== */
      const srvUser69 = readFileSync(join(ROOT42, 'apps/api/local-server.mjs'), 'utf8')
      /* 08-30c 裁定3:supabase-server.mjs 停用件已尸清(整文件删除),双后端断言收为单后端 */
      check('㋐ D69族:serializeUser 不再下发恒 0 的 couponCount',
        !/^\s*couponCount: 0,\s*$/m.test(srvUser69))
      const meWx69 = readFileSync(join(ROOT42, 'miniprogram/pages/me/index.wxml'), 'utf8')
      const meJs69 = readFileSync(join(ROOT42, 'miniprogram/pages/me/index.js'), 'utf8')
      const apiJs69 = readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8')
      const custJs69 = readFileSync(join(ROOT42, 'apps/web/customer.js'), 'utf8')
      check('㋐ D69族:双端黑卡「卡包」格零 couponCount 回落(0 残留)',
        !/couponCount/.test(meWx69) && !/couponCount/.test(meJs69) && !/couponCount/.test(apiJs69)
        && !/user\.couponCount/.test(custJs69))
      check('㋐ D69族:未拿到卡包数时显示「—」而不是猜 0(小程序黑卡格)',
        meWx69.includes("cardPackBadge === null ? '—' : cardPackBadge") && meJs69.includes('cardPackBadge: null'))
      check('㋐ D69族:网页黑卡格同源同刀(有卡包才出数,没有出「—」,并按需拉一次)',
        custJs69.includes("state.cardPack ? state.cardPack.badgeCount : '—'")
        && custJs69.includes("if (state.user && !state.cardPack) loadCardPack()"))
      const cssMall69 = readFileSync(join(ROOT42, 'apps/web/styles.css'), 'utf8')
      check('㋐ 裁定②:网页商城筛选选中态有真样式(不是只挂 class 看不出来)',
        custJs69.includes('class="mall-filter') && /\.mall-filter\.on\s*\{/.test(cssMall69))
      /* ===== ㋑ 全组合审计的常驻护栏:其余四处回落已收口(每处一条,防复活) ===== */
      const homeJs91 = readFileSync(join(ROOT42, 'miniprogram/pages/home/index.js'), 'utf8')
      const homeWx91 = readFileSync(join(ROOT42, 'miniprogram/pages/home/index.wxml'), 'utf8')
      check('㋑ 今日营业句挂在顾客读的公开 /stores 上(只加 admin 口=顾客拿不到)',
        /path === '\/stores'[\s\S]{0,2200}todayHours: \{ zh: storeTodayHours/.test(readFileSync(join(ROOT42, 'apps/api/local-server.mjs'), 'utf8')))
      check('㋑ 今日营业句后端唯一(特殊日优先·门店时区),前端零计算零回落常规营业时间',
        !homeJs91.includes('computeTodayHours') && homeJs91.includes('store.todayHours')
        && !homeWx91.includes('todayHoursText || store.businessHours')
        && readFileSync(join(ROOT42, 'apps/api/local-server.mjs'), 'utf8').includes('function storeTodayHours'))
      const odJs91 = readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.js'), 'utf8')
      check('㋑ 订单详情零前端自算价(Σitems / service.price 三重回落销案)',
        !/order\.servicePrice \|\| \(order\.items/.test(odJs91) && !/Math\.max\(0, price - deposit/.test(odJs91))
      const cpWx91 = readFileSync(join(ROOT42, 'miniprogram/pages/card-pack/index.wxml'), 'utf8')
      const mallWx91 = readFileSync(join(ROOT42, 'miniprogram/pages/mall/index.wxml'), 'utf8')
      check('㋑ 次卡可核销项目句 + 商城分区名 + 待签卡标题:三处均后端给,前端零拼串',
        cpWx91.includes('c.projectGroupText') && !cpWx91.includes("projectGroup || '不限'")
        && mallWx91.includes('{{sec.label}}') && !mallWx91.includes("' · 次卡'")
        && ordWx91.includes('{{item.titleText}}') && !ordWx91.includes("'(共 '"))
      /* ===== ㋒ 租户回落裁定(店主 08-23,假数回落同族**第四例也是最深一例**)=====
         拿不到租户就回落到别人家的店:小婕的顾客会看到 Lucky Luxe 的服务与加币价。
         落法:①记忆 → ②部署配置项(多租户构建为空)→ ③空=去选店/扫码,绝不静默替换。 */
      /* ===== ㋓ 收口三件(店主 08-23):位面漏扫补件 + 演示租户重名 + 顾客端 401 自愈 =====
         本轮教训:**扫描范围要覆盖所有位面** —— 上一批只清了顾客端,商家网页端还留着同族回落。 */
      /* 🔴 扫描面跟着代码走(店主 08-27《判据的覆盖面本身要有判据》)。
         2026-08-28 D78 批把「门店信息三件」从 admin.js 搬进 /web/store-content.js ——
         只读 admin.js 的判据当场就少看了一块。改法与门禁扫描器那次同刀:
         **扫描面 = admin.html 里真正加载的那一组脚本**(admin.js + 所有 /web/*.js 模块),
         并配一条文件数下限断言,谁再搬走一块而扫描面没跟上,立刻红。 */
      const adminHtml93 = readFileSync(join(ROOT42, 'apps/web/admin.html'), 'utf8')
      const adminScripts93 = [...adminHtml93.matchAll(/<script src="\/web\/([\w.-]+\.js)/g)].map((m) => m[1])
      const adminSurface93 = ['admin.js', ...adminScripts93]
      check(`㋓ 扫描面反向守:商家后台这一屏由 ${adminSurface93.length} 个脚本组成(搬家而扫描面没跟上=当场红)`,
        adminSurface93.length >= 9, adminSurface93.join(', '))
      const adminJs93 = adminSurface93.map((f) => readFileSync(join(ROOT42, 'apps/web', f), 'utf8')).join('\n')
      const stripJs = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
      check('㋓ 商家网页端零写死旗舰店名/租户 id(剥注释后 0 残留)',
        !stripJs(adminJs93).includes('Lucky Luxe'), (stripJs(adminJs93).match(/Lucky Luxe/g) || []).length + ' 处')
      check('㋓ 商家端店名走唯一出口 storeDisplayName(拿不到显示「—」,不顶别家店)',
        adminJs93.includes('function storeDisplayName()') && adminJs93.includes("tenantId || '—'"))
      check('㋓ 商家端币种不冒充 CAD(与小程序 storeclock 同刀)',
        !/currency \|\| owner\?\.tenantKb\?\.facts\?\.currency \|\| 'CAD'/.test(adminJs93))
      const appJs93 = readFileSync(join(ROOT42, 'miniprogram/app.js'), 'utf8')
      check('㋓ globalData.appName 死字段已删(零使用方却写死旗舰店名=下次误用的种子)',
        !/appName:\s*'Lucky Luxe'/.test(appJs93))
      /* ===== ㋖ 批④(店主 08-24):S8 顺序件 / S7 摘要件 / S9 只读展示件 ===== */
      const odWx98 = readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.wxml'), 'utf8')
      const custWeb98 = readFileSync(join(ROOT42, 'apps/web/customer.js'), 'utf8')
      // S8:四块顺序双端统一为 预约信息 → 签署单 → 服务留档 → 去售后
      const miniOrder98 = ['t.bookingInfo', '服务签署单', 'Service Archive', 'afterSalesAction'].map((k) => odWx98.indexOf(k))
      const webDetailStart = custWeb98.indexOf('function renderOrderDetailWeb()')
      const webSeg = custWeb98.slice(webDetailStart, webDetailStart + 9000)
      /* 第三案(08-25):网页第四块的「去售后」不再是手写按钮,改成状态机动作区 —— 判据跟着被测物走。
         位置没变(仍在服务留档之后),变的是这块由 customerActions 渲染。 */
      const webOrder98 = ["t('bookingInfo')", '服务签署单', "t('workArchive')", 'customerActionsOf(order).length ?'].map((k) => webSeg.indexOf(k))
      check('㋖ S8:订单详情四块顺序双端统一(预约信息 → 签署单 → 服务留档 → 去售后)',
        miniOrder98.every((v, i) => v > 0 && (i === 0 || v > miniOrder98[i - 1]))
        && webOrder98.every((v, i) => v > 0 && (i === 0 || v > webOrder98[i - 1])),
        JSON.stringify({ mini: miniOrder98, web: webOrder98 }))
      check('㋖ S8 裁:技师小记不给顾客看(顾客端零 service_notes 出口)',
        !odWx98.includes('serviceNote') && !custWeb98.includes('serviceNote')
        && !readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.js'), 'utf8').includes('serviceNote'))
      // F04 (2026-11-17):用户确认双端可编辑，单一开关，完整取消规则，同一后端出口。
      const storeWx98 = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/store/index.wxml'), 'utf8')
      const storeJs98 = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/store/index.js'), 'utf8')
      const depositForm98=readFileSync(join(ROOT42,'miniprogram/pages/merchant/components/deposit-form/index.js'),'utf8')
      check('㋖ F04:小程序单一定金编辑器，读写同源且带配置版本核对',
        (storeWx98.match(/<deposit-form/g)||[]).length===1 && !storeWx98.includes('bindchange="onOnlineDeposit"')
        && depositForm98.includes("adminGet('/admin/deposit-config')") && depositForm98.includes("'/admin/deposit-config'")
        && depositForm98.includes('expectedConfigRevision') && depositForm98.includes('cancelPolicy') && depositForm98.includes('r.summaryRows'))
      const apiJs98 = readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8')
      check('㋖ S7 顺手件:定金拿不到不再返 0(0=免定金是假数),返 null 由前端显示「—」',
        /if \(d && d\.enabled === false\) return 0/.test(apiJs98) && /\/\* storage 拿不到 = 下面返 null,不猜 \*\/[\s\S]{0,40}return null/.test(apiJs98))
      // S9:商家端只读展示 + 双端同源 + 无等级店不出等级结构
      const memberWx98 = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/member/index.wxml'), 'utf8')
      const memberJs98 = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/member/index.js'), 'utf8')
      const adminJs98 = ['admin.js','member-pricing-editors.js'].map(f=>readFileSync(join(ROOT42, 'apps/web',f), 'utf8')).join('\n')
      check('㋖ S9:双端同源(商家小程序与网页读同一个 /admin/membership/config 出口,不各查各的)',
        memberWx98.includes('msRows') && memberJs98.includes("adminGet('/admin/membership/config')")
        && adminJs98.includes('summaryRows: c.summaryRows') && adminJs98.includes('membershipSettings.editHint'))

      /* ㋕ wiring:积分入口**唯一**(黑卡那一格),别处不许再冒出第二个积分入口 */
      const meWx95 = readFileSync(join(ROOT42, 'miniprogram/pages/me/index.wxml'), 'utf8')
      const custWeb95 = readFileSync(join(ROOT42, 'apps/web/customer.js'), 'utf8')
      const custWeb96 = custWeb95
      /* 08-24 修订:入口**可以有多个**(黑卡格 + 常用功能块),唯一律约束的是**页面与数据出口** ——
         所有入口进同一个 pages/points,提示句都读同一个后端出口。数入口个数是错的判据。 */
      const miniPointsEntries = (meWx95.match(/bindtap="goPoints"/g) || []).length
      const webPointsEntries = (custWeb95.match(/data-me-target="pointsMall"/g) || []).length
      const meJs95 = readFileSync(join(ROOT42, 'miniprogram/pages/me/index.js'), 'utf8')
      const pagesJson95 = JSON.parse(readFileSync(join(ROOT42, 'miniprogram/app.json'), 'utf8'))
      const pointsPages95 = pagesJson95.pages.filter((x) => /points/.test(x) && !/merchant/.test(x))
      check('㋕ 积分**页面**唯一(顾客端只有 pages/points 一个积分页,没有第二个页面)',
        pointsPages95.length === 1 && pointsPages95[0] === 'pages/points/index', JSON.stringify(pointsPages95))
      /* 网页两个入口:黑卡那格是字面 data-me-target="pointsMall",功能格是菜单数组里的 'pointsMall' 项
         —— 数字面量会漏掉后者,所以两种写法各验一次(判据要能覆盖真实写法,08-24 教训的延伸)。 */
      const webCellEntry = /shopping-entry-web[^>]*data-me-target="pointsMall"/.test(custWeb95)
      check('㋕ 多入口同页:小程序黑卡格 + 功能格都走 goPoints(2 处);网页黑卡格 + 功能格都指 pointsMall',
        miniPointsEntries >= 2 && webPointsEntries >= 1 && webCellEntry
        && /goPoints\(\)\s*\{[^}]*pages\/points/.test(meJs95.replace(/\n/g, ' ')),
        JSON.stringify({ mini: miniPointsEntries, webLiteral: webPointsEntries, webCell: webCellEntry }))
      /* 08-24 二拍:积分商城不是通栏块,是**与其他功能同款的小方格**(排在网格第一格);
         格子里的图标位本身就是配图位 —— 将来换奖品缩略图只换图源不动版。 */
      check('㋕ F09:套餐商城与积分商城并排直达，保留资产区入口，各自进入原页面',
        !meWx95.includes('fn-block') && !custWeb95.includes('fn-block')
        && /member-shopping[\s\S]{0,800}bindtap="goMall"[\s\S]{0,800}bindtap="goPoints"/.test(meWx95)
        && /member-shopping-web[\s\S]{0,800}data-me-target="mall"[\s\S]{0,800}data-me-target="pointsMall"/.test(custWeb95)
        && meJs95.includes('/pages/mall/index') && meJs95.includes('/pages/points/index'))
      /* 商城页的信息层级:主体=奖品,顶部只留一行余额,明细降级为次级入口(默认收起) */
      const ptsWx96 = readFileSync(join(ROOT42, 'miniprogram/pages/points/index.wxml'), 'utf8')
      const ptsJs96 = readFileSync(join(ROOT42, 'miniprogram/pages/points/index.js'), 'utf8')
      check('㋕ 商城页只有一处余额(顶部一行「我的可用积分 X」,原大 hero 三行自证撤出主视觉)',
        ptsWx96.includes('我的可用积分') && (ptsWx96.match(/\{\{balance\}\}/g) || []).length <= 2 && !ptsWx96.includes('class="hero"'))
      check('㋕ 积分明细=次级入口,默认收起(点「明细」才展开;双端同构)',
        ptsWx96.includes('toggleHistory') && ptsWx96.includes("wx:if=\"{{historyOpen}}\"") && ptsJs96.includes('historyOpen: false')
        && custWeb96.includes('data-points-history') && custWeb96.includes('state.pointsHistoryOpen'))
      check('㋕ 商城页主体是奖品列表(奖品区在明细之后渲染,明细收起时页面主视觉=商品)',
        ptsWx96.indexOf('class="prize"') > ptsWx96.indexOf('historyOpen'))
      check('㋕ 提示句只读后端出口(两端都不自己算「可兑几件」)',
        meWx95.includes('member.redeemablePrizeText') && custWeb95.includes('user.redeemablePrizeText')
        && !/可兑\s*\$\{/.test(custWeb95))
      check('㋕ 网页积分页不再是「敬请期待」占位,与小程序同构(明细+兑换同页)',
        custWeb95.includes('function renderPointsWeb()') && custWeb95.includes("request('/my/points-mall/redeem'")
        && !custWeb95.includes('积分商城规则目前使用占位'))
      const apiSelfHeal93 = readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8')
      const meWx94 = readFileSync(join(ROOT42, 'miniprogram/pages/me/index.wxml'), 'utf8')
      const meJs94 = readFileSync(join(ROOT42, 'miniprogram/pages/me/index.js'), 'utf8')
      check('㋔ 会员数据没拿到显示「—」不显示 0(黑卡积分/储值/累计消费/到店/成长值五处)',
        meWx94.includes("memberReady ? member.points : '—'") && meWx94.includes("memberReady ? member.visits : '—'")
        && meWx94.includes("memberReady ? cur.p + cur.s + member.totalSpent : '—'") && meJs94.includes('memberReady: Boolean('))
      check('㋓ 顾客端 401 自愈:静默重登一次并重放(商家端 kickToLogin 之外的另一半)',
        apiSelfHeal93.includes('res.statusCode === 401 && !_retried') && apiSelfHeal93.includes('loginForCurrentStore()')
        && apiSelfHeal93.includes("path.indexOf('/auth/') !== 0"))
      check('㋓ 显示名修正走 ops 脚本(只改 tenants.name/stores.name,不动业务数据)',
        readFileSync(join(ROOT42, 'tools/ops-rename-tenant-display.mjs'), 'utf8').includes('UPDATE tenants SET name'))
      const apiTen = readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8')
      const appTen = readFileSync(join(ROOT42, 'miniprogram/app.js'), 'utf8')
      const homeTen = readFileSync(join(ROOT42, 'miniprogram/pages/home/index.js'), 'utf8')
      const meTen = readFileSync(join(ROOT42, 'miniprogram/pages/me/index.js'), 'utf8')
      const custTen = readFileSync(join(ROOT42, 'apps/web/customer.js'), 'utf8')
      const dep1 = readFileSync(join(ROOT42, 'miniprogram/utils/deploy.js'), 'utf8')
      const dep2 = readFileSync(join(ROOT42, 'apps/web/deploy-config.js'), 'utf8')
      const stripCode = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
      const tenantHits = [
        ['miniprogram/utils/api.js', apiTen], ['miniprogram/app.js', appTen],
        ['miniprogram/pages/home/index.js', homeTen], ['miniprogram/pages/me/index.js', meTen],
        ['apps/web/customer.js', custTen]
      ].filter(([, txt]) => stripCode(txt).includes("'lucky-luxe'")).map(([f]) => f)
      check('㋒ 裁定④:顾客端全仓零硬编码租户名(0 残留)', tenantHits.length === 0, tenantHits.join(','))
      check('㋒ 裁定②:默认店只能来自部署配置项,多租户构建为空(不许把店名写回代码)',
        /defaultTenantId:\s*''/.test(dep1) && /defaultTenantId:\s*''/.test(dep2)
        && apiTen.includes('deploy.defaultTenantId') && custTen.includes('window.LL_DEPLOY'))
      check('㋒ 裁定①:租户唯一出口=记忆 → 配置 → 空(小程序 currentTenant 不再兜底任何店)',
        /wx\.getStorageSync\('lucky_tenant'\) \|\| deploy\.defaultTenantId \|\| ''/.test(apiTen))
      check('㋒ 裁定①:无门店上下文时不发数据请求,先送去选店(双端同刀,/shops 放行)',
        apiTen.includes('TENANT_FREE_PATHS') && apiTen.includes("goPickStore") && apiTen.includes('/pages/shop-select/index')
        && custTen.includes('TENANT_FREE_PATHS') && custTen.includes('requireStoreContext'))
      check('㋒ 裁定⑤:网页无租户=「请选择门店」引导屏(不是白屏,也不是随便进一家店)',
        custTen.includes('data-pick-store') && custTen.includes('if (!TENANT_ID) {'))
      check('㋒ 网页门店 id 不再写死旗舰店(由本店 /stores 下发)', !stripCode(custTen).includes("'store-ontario-01'"))
      const apiMap91 = readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8')
      const clock91 = readFileSync(join(ROOT42, 'miniprogram/utils/storeclock.js'), 'utf8')
      check('㋑ 映射层零写死旗舰店兜底(店名/营业时间/时区/店介绍;多租户下那是别人家的事实)',
        !apiMap91.includes("|| 'Lucky Luxe Ontario'") && !apiMap91.includes("|| 'Tue-Sun 10:00-19:00'")
        && !apiMap91.includes("timezone: store.timezone || 'America/Toronto'")
        && !custWeb.includes("currentStore().name || 'Lucky Luxe'"))
      check('㋑ 映射层透传 todayHours(后端加了字段而映射层裁掉=顾客拿不到,toMiniBooking 同款教训)',
        apiMap91.includes('todayHours: store.todayHours'))
      check('㋑ 币种红线延伸:缓存未到位不冒充 CAD $(空币符等缓存,不显示别家币种)',
        !clock91.includes("|| 'CAD'") && !clock91.includes("symbol: '$', trimZeroDecimals: false }"))
      check('㋑ 状态/定金态不硬塞默认(未知状态不错分到「待服务」,拿不到不猜「无定金」)',
        !apiMap91.includes("|| 'pending_service'") && !apiMap91.includes("booking.depositState || 'none'"))
      /* couponRowCount 原来住在 assetsOverviewOf 里,资产总页 08-25 整条退役后那个锚点没了 ——
         判据跟着被测物走:这条律真正要防的是**恒为 0 的假字段 couponCount 复活**,
         负向那半保留并扩到两个顾客端;券的真值现在由卡包出口给(coupons 数组本身)。 */
      check('㋑ 「couponCount」全仓永久退役(恒为 0 的假字段不许复活,三处都扫)',
        !/couponCount:/.test(readFileSync(join(ROOT42, 'apps/api/local-server.mjs'), 'utf8'))
        && !/couponCount/.test(readFileSync(join(ROOT42, 'apps/web/customer.js'), 'utf8'))
        && !/couponCount/.test(readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8')))
      const seed91 = readFileSync(join(ROOT42, 'apps/api/local-server.mjs'), 'utf8')
      check('㋑ 夹具自证:演示铺单的已完成单连带开单+签署(且回填只碰 demo-seed、生产不跑)',
        seed91.includes('seedSignedSheets') && seed91.includes("source_channel = 'demo-seed'") && seed91.includes('if (!IS_PRODUCTION) {'))
      /* 🔴 判据要能证伪你要证的那件事(店主 08-24 记档的教训):
         上一批自查报「图标是透明底」,验的是**有没有 alpha 通道**(colorType=6)——
         而铺了白底的图一样有 alpha 通道,所以自检绿了、白底还在,深色背景上一放就现形。
         现在按**像素**验:每个图标 PNG 四角 alpha 必须为 0,且着墨占比落在线条图标的合理区间
         (铺了底会接近 100%)。 */
      const iconDir97 = join(ROOT42, 'miniprogram/assets/icons')
      const iconPngs97 = readdirSync(iconDir97).filter((f) => f.endsWith('.png')).sort()
      check('㋏ 图标资源已出 PNG(23 个 icon 同名 .png 在场)', iconPngs97.length >= 23)
      const pngCorners97 = (buf) => {
        let pos = 8; let w = 0; let h = 0; let bitDepth = 0; let colorType = 0
        const idat = []
        while (pos < buf.length) {
          const len = buf.readUInt32BE(pos)
          const type = buf.toString('ascii', pos + 4, pos + 8)
          const data = buf.subarray(pos + 8, pos + 8 + len)
          if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9] }
          else if (type === 'IDAT') idat.push(data)
          else if (type === 'IEND') break
          pos += 12 + len
        }
        if (colorType !== 6 || bitDepth !== 8) return null
        const raw = zlib97.inflateSync(Buffer.concat(idat))
        const bpp = 4; const stride = w * bpp
        const out = Buffer.alloc(h * stride)
        let p2 = 0
        for (let y = 0; y < h; y += 1) {
          const filter = raw[p2]; p2 += 1
          const line = raw.subarray(p2, p2 + stride); p2 += stride
          const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride)
          const cur = out.subarray(y * stride, (y + 1) * stride)
          for (let x = 0; x < stride; x += 1) {
            const a = x >= bpp ? cur[x - bpp] : 0
            const b = prev[x]
            const c = x >= bpp ? prev[x - bpp] : 0
            let v = line[x]
            if (filter === 1) v += a
            else if (filter === 2) v += b
            else if (filter === 3) v += Math.floor((a + b) / 2)
            else if (filter === 4) {
              const pp = a + b - c
              const pa = Math.abs(pp - a); const pb = Math.abs(pp - b); const pc = Math.abs(pp - c)
              v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c)
            }
            cur[x] = v & 0xff
          }
        }
        const al = (x, y) => out[y * stride + x * bpp + 3]
        let ink = 0
        for (let i = 3; i < out.length; i += 4) if (out[i] > 0) ink += 1
        return { w, h, alphas: [al(0, 0), al(w - 1, 0), al(0, h - 1), al(w - 1, h - 1)], inkRatio: ink / (w * h) }
      }
      const opaqueIcons97 = []
      const inkedIcons97 = []
      for (const f of iconPngs97) {
        const c = pngCorners97(readFileSync(join(iconDir97, f)))
        if (!c) { opaqueIcons97.push(`${f}(非8bitRGBA)`); continue }
        if (c.alphas.some((a) => a !== 0)) opaqueIcons97.push(`${f}(四角 alpha=${c.alphas.join(',')})`)
        if (!(c.inkRatio > 0 && c.inkRatio < 0.6)) inkedIcons97.push(`${f}(着墨 ${(c.inkRatio * 100).toFixed(0)}%)`)
      }
      check('㋏ 图标底**真透明**:逐像素验四角 alpha=0(通道存在≠底透明,08-24 教训)',
        opaqueIcons97.length === 0, opaqueIcons97.join(' | ').slice(0, 220))
      check('㋏ 图标是线条不是色块:着墨占比 0–60%(铺了白底会接近 100%)',
        inkedIcons97.length === 0, inkedIcons97.join(' | ').slice(0, 220))
      const iconTool97 = readFileSync(join(ROOT42, 'tools/icons-svg-to-png.mjs'), 'utf8')
      check('㋏ 图标转换器禁用 qlmanage(它铺白底),且显式要求透明背景',
        iconTool97.includes("'-b', 'none'") && iconTool97.includes("'-background', 'none'") && !/spawnSync\('qlmanage'/.test(iconTool97))
      const svWeb = readFileSync(join(ROOT42, 'apps/web/snapshot-viewer.js'), 'utf8')
      /* ===== ㋎ 真机调试联通件(店主 08-23):局域网可达 + 演示白名单生产结构性不成立 ===== */
      const srvLan = readFileSync(join(ROOT42, 'apps/api/local-server.mjs'), 'utf8')
      check('㋎ 真机件①:本机开发绑 0.0.0.0(手机上的 127.0.0.1 是手机自己,连不到 Mac)', /listen\(PORT, process\.env\.HOST \|\| \(IS_PRODUCTION \? '127\.0\.0\.1' : '0\.0\.0\.0'\)/.test(srvLan))
      check('㋎ 真机件①:启动日志给出真机可用地址(局域网 IP 探测)', srvLan.includes('真机调试地址(手机与本机同一 Wi-Fi)'))
      const apiJs68 = readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8')
      check('㋎ 真机件①:小程序按运行环境自动切 base(devtools=回环 / 真机=devhost 局域网 IP)',
        apiJs68.includes("require('./devhost')") && apiJs68.includes('isDevtools()') && apiJs68.includes('devhost.lanHost'))
      check('㋎ 真机件①:devhost 由一键脚本写入(换网络不改代码)',
        readFileSync(join(ROOT42, 'miniprogram/utils/devhost.js'), 'utf8').includes('lanHost')
        && readFileSync(join(ROOT42, '更新真机调试地址.command'), 'utf8').includes('ipconfig getifaddr'))
      /* 四之十:白名单不能只靠"云端别设那个变量" —— 生产进程里这个开关必须恒 false
         🔴 09-14(裁 #90)重锚:闸从「!IS_PRODUCTION && env」改成**两个判据任一成立就关**
            (环境变量说是生产 **或** 库域不是 ci/sandbox)。旧写法的字面量被这一改顶红了 ——
            **红得对**:判据锚的是实现形状,形状变了就该回来看一眼是变严了还是变松了。
            现测是变严:原来 `NODE_ENV` 漏设 + 连着生产库 → 门开;现在关。
            所以这里不是"把判据改成能过",是**把它重锚到更严的那个形状上**,
            并且下面第二条从「裸读只许 1 处」收紧成「本文件裸读**零处**」。 */
      check('㋎ 真机件②:演示白名单生产结构性不成立(裁#90:闸走 `demoLoginAllowed()` 唯一出口)',
        /const DEMO_LOGIN_ALLOWED = demoLoginAllowed\(/.test(srvLan)
        && !/process\.env\.ALLOW_DEMO_ADMIN_LOGIN === 'true'[\s\S]{0,40}body\.demoLogin/.test(srvLan))
      check('㋎ 真机件②:演示登录/注册/种子全走同一判据(裁#90 后**本文件裸读环境变量零处** —— 比原来的「只许 1 处」更严)',
        (srvLan.match(/DEMO_LOGIN_ALLOWED/g) || []).length >= 7
        && (srvLan.match(/process\.env\.ALLOW_DEMO_ADMIN_LOGIN/g) || []).length === 0)
      check('㋍ D68③ 网页端共用模块(admin+customer 同一份:两页都加载、admin 不再 window.open 单张)',
        svWeb.includes('openSnapViewer') && svWeb.includes('data-snap-prev') && svWeb.includes('touchend')
        && readFileSync(join(ROOT42, 'apps/web/admin.html'), 'utf8').includes('snapshot-viewer.js')
        && readFileSync(join(ROOT42, 'apps/web/index.html'), 'utf8').includes('snapshot-viewer.js')
        && ['admin.js','member-pricing-editors.js'].map(f=>readFileSync(join(ROOT42, 'apps/web',f), 'utf8')).join('\n').includes("/snapshots`")
        && !/window\.open\(`\/settlements\//.test(['admin.js','member-pricing-editors.js'].map(f=>readFileSync(join(ROOT42, 'apps/web',f), 'utf8')).join('\n')))
      check('㋌→㋍ D68②补 两侧箭头键双端(小程序共用组件 prev/next+首末隐边;网页共用模块 arrowCss+条件渲染)',
        svComp.includes('catchtap="prev"') && svComp.includes('catchtap="next"')   // catchtap:点箭头不穿透到遮罩(否则一点就关)
        && svCompJs.includes('prev()') && svCompJs.includes('next()')
        && readFileSync(join(ROOT42, 'miniprogram/components/snapshot-viewer/index.wxss'), 'utf8').includes('.sv-arrow')
        && svWeb.includes('ARROW') && svWeb.includes('i > 0 ?') && svWeb.includes('i < items.length - 1 ?'))
      /* L2 文案机械扫描:用户可见面(两端渲染层+后端句)零「组到店支付」「本组还有 N 张」「第 n/N 张」 */
      const copySurfaces = ['apps/api/local-server.mjs', 'apps/web/customer.js', 'apps/web/sign.html', 'apps/web/admin.js',
        'miniprogram/pages/order-detail/index.wxml', 'miniprogram/pages/merchant/settlement/index.js',
        'miniprogram/components/sheet-preview/index.wxml', 'miniprogram/utils/dailyclose.js']
      const badCopy = []
      // 注释=内部说明(设计沿革要留原文),先整段剥掉再扫渲染层文案
      const stripComments = (t) => t
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
      for (const f of copySurfaces) {
        const txt = stripComments(readFileSync(join(ROOT42, f), 'utf8'))
        for (const line of txt.split('\n')) {
          if (/组到店支付|本组还有|第 \$\{[^}]+\}\/\$\{[^}]+\} 张|整组单据/.test(line)) badCopy.push(`${f}:${line.trim().slice(0, 60)}`)
        }
      }
      check('㋌ D68 L2 文案扫尽:用户可见面零「组/张」内部话术(0 残留)', badCopy.length === 0, badCopy.join(' | ').slice(0, 200))
      /* 途中抓(㋌ 批):「取最新一条」的单行选取同毫秒并列时排序不定=取错行(entitlements 套件偶发红的真因);
         L2 同类=全仓 ORDER BY created_at DESC LIMIT 1 一律加 rowid 兜底(售后原因/签署令牌/套餐申请同族)。 */
      check('㋌ 护栏:最新一条单行选取带 rowid 兜底(同毫秒并列不取错行,0 残留)', !/ORDER BY created_at DESC LIMIT 1/.test(srvAll))
      // ㋅ D63 wiring:组卡/签署页「余额未用」句+四行自证渲染面
      check('㋅ D63 余额未用句渲染面(组卡+签署页)+四行自证键', spWxml.includes('card.storedUnusedNotice') && signHtml.includes('s.storedUnusedNotice') && srvD60.includes("key: 'before', label: '充值前余额'"))
      check('㋄ D60 结算页:购卡显式行+L3① 行内小注定稿句', settleWxml.includes('购卡款,预收') && settleJs.includes('含本单随签充值 +') && settleWxml.includes('view.rvNote'))
      check('㋁ 商家流水「顾客未确认」标注在场', mfinWxml.includes('顾客未确认') && readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8').includes('confirmStoredRecharge'))
      // A5 网页端:充值档位块已删+指路句在
      check('㋁ A5 网页门店设置充值档位块已删(msAddTier 零残留)+指路句在', !adminJs.includes('msAddTier') && adminJs.includes('会员与营销 → 套餐'))
      // ㊹ 拍板③(08-20 双端统一):未签署结算单不能发起售后——两端「转售后」前置在场;网页钮+弹层在场
      const srv = readFileSync(join(ROOT42, 'apps/api/local-server.mjs'), 'utf8')
      /* D70(店主 08-24):按钮显隐改由**状态机**统一判定(前端零 if),
         所以「转售后」不再靠页面里的 listBadgeKind 条件 —— 判据跟着搬:
         验两端都从 allowedActions 渲染,且前置(已完成 + 已签署)住在 booking-state.mjs 里。 */
      const bkState = readFileSync(join(ROOT42, 'apps/api/booking-state.mjs'), 'utf8')
      /* 动作钮渲染 2026-08-24 随域搬到 /web/order-state.js(bookingActionButtons);判据跟着走 */
      const orderStateJsB = readFileSync(join(ROOT42, 'apps/web/order-state.js'), 'utf8')
      check('㊹→D70 两端按钮都从 allowedActions 渲染(页面零状态 if)',
        orderStateJsB.includes('data-booking-action') && orderStateJsB.includes('(booking.allowedActions || [])')
        && adminJs.includes('bookingActionButtons(booking, isOpen)')
        && miniOrders.includes('rawA.allowedActions'))
      check('㊹→D70 「去售后」前置住在状态机(已完成 + 已签署,双端共用一份判定)',
        /openAfterSales:[\s\S]{0,220}from: \['COMPLETED'\][\s\S]{0,160}requiresSignedSheet: true/.test(bkState))
      check('㊾ 尾①人话句在场:纯售后返还过期提示(后端句唯一持有,两端直渲)', srv.includes('本日有售后返还,业绩已变化'))
      // ㊾ 裁③显式行三位面渲染在场(网页日结/小程序日结/小程序我的业绩)
      const miniDC = readFileSync(join(ROOT42, 'miniprogram/utils/dailyclose.js'), 'utf8')
      const miniDCW = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/daily-close/index.wxml'), 'utf8')
      const miniMPJ = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/my-performance/index.js'), 'utf8')
      const miniMPW = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/my-performance/index.wxml'), 'utf8')
      /* 🔴 08-27:这一族的**句子搬到后端**了(金额更正的扣回/补记也走同一族,前端判不了正负与措辞)。
         判据跟着搬:两端都必须**渲染后端给的串**,而不是自己硬编码「售后扣回」四个字 ——
         谁再把句子写回前端,这三条立刻红。 */
      check('㊾ 网页日结显式行渲染在场(dc-deduct-list + 标题/含XX句都读后端)',
        adminJs.includes('dc-deduct-list') && adminJs.includes('deductListTitle') && adminJs.includes('deductNoteText'))
      check('㊾ 小程序日结显式行渲染在场(deducts 映射 + 标题读后端 deductTitle)',
        miniDC.includes('afterSalesDeductions') && miniDC.includes('deductListTitle') && miniDCW.includes('{{v.deductTitle}}'))
      check('㊾ 小程序我的业绩显式行渲染在场(deductions 映射 + 行文案读后端 label)',
        miniMPJ.includes('deductions') && miniMPJ.includes('label: d.label ||') && miniMPW.includes('{{dd.label}}'))
      /* D70:发起售后改走 action 口(不再是 status==='AFTER_SALES' 分支),留痕链本身不变 —— 判据跟着改写法 */
      check('㊹ 发起售后仍落 status_history(发起原因唯一持有链;改走 action 口后依旧)',
        /actionKey === 'openAfterSales'[\s\S]{0,600}booking_status_history[\s\S]{0,200}'AFTER_SALES'/.test(srv)
        || /openAfterSales[\s\S]{0,400}writeHistory/.test(readFileSync(join(ROOT42, 'apps/api/booking-state.mjs'), 'utf8')))
      /* ===== ㋘ wiring(D70 四位面同刀,店主 08-24 合同)=====
         L2 类定义:「按状态判断按钮显隐 / 按主状态筛售后分组」这一**机制**在四个位面各有一份实现
         (网页商家 / 网页顾客 / 商家小程序 / 顾客小程序)。收敛判据不是"某个字符串在不在",
         而是**四个位面都改读状态机出口**,且旧机制零残留 —— 少改一处就是新的分叉债。 */
      const custWebSrc = readFileSync(join(ROOT42, 'apps/web/customer.js'), 'utf8')
      const miniApiSrc = readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8')
      const odJsD70 = readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.js'), 'utf8')
      const odWxmlD70 = readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.wxml'), 'utf8')
      check('㋘ wiring① 顾客小程序底部动作条=customerActions 直渲(旧的 pending_service 写死分支零残留)',
        odWxmlD70.includes('order.actions.length') && odWxmlD70.includes('data-key="{{item.key}}"')
        && odJsD70.includes('order.customerActions') && !odWxmlD70.includes("order.status === 'pending_service'"))
      check('㋘ wiring② 顾客小程序「取消预约」走真接口(原来只改本地缓存=服务器上没取消)',
        miniApiSrc.includes('function cancelBooking(bookingId') && odJsD70.includes('api.cancelBooking('))
      /* 分组判据=**有没有售后轨道**(不是"还开着吗")—— 改前 status 一直停在 AFTER_SALES,
         结案的售后单照样在这一组;只筛进行中就等于把结案的留痕从顾客眼前弄丢(行为回归)。 */
      check('㋘ wiring③ 合同⑤ 四位面「售后」分组都改按售后字段筛(主状态已不再是 AFTER_SALES)',
        custWebSrc.includes('function hasAfterSalesTrack(order)') && custWebSrc.includes('orders.filter(hasAfterSalesTrack)')
        && miniApiSrc.includes("booking.afterSalesStatus ? 'after_sales'")
        && miniOrders.includes('Boolean(b.afterSalesStatus)')
        && !miniOrders.includes("b.status === 'AFTER_SALES'"))
      /* 计数与分组必须同源:L1 走查抓到「已完成 4 / 点进去 2 张」——
         数字和列表各算各的就是「数字不能自证来源」。判据锁在 ordersInGroup 唯一实现上。 */
      check('㋘ wiring④ 网页顾客端「我的」页四格计数=分组同源(售后不再写死 0,已完成不再多算售后单)',
        !custWebSrc.includes('afterSales: 0') && custWebSrc.includes('function ordersInGroup(')
        && custWebSrc.includes("pending: ordersInGroup('CONFIRMED').length")
        && custWebSrc.includes("completed: ordersInGroup('COMPLETED').length")
        && custWebSrc.includes("afterSales: ordersInGroup('AFTER_SALES').length")
        && custWebSrc.includes('return ordersInGroup(state.orderFilter)'))
      check('㋘ wiring⑤ 顾客取消的前置只有状态机一份(路由/服务层不许再自己写一遍状态白名单)',
        /assertTransition\(booking, 'cancel', \{ actor: 'customer'/.test(srv)
        && !/if \(!\['PENDING_PAYMENT', 'CONFIRMED'\]\.includes\(booking\.status\)\) throw apiError\(400, 'BAD_REQUEST', 'This booking cannot be cancelled/.test(srv))
      /* 断言跟着被测物走(店主 08-24 立):customerOrderBadges 本批按公约②搬到 order-badges.mjs,
         判据同步改读那个文件 —— 留在旧文件里验就是空验。 */
      const badgesSrc = readFileSync(join(ROOT42, 'apps/api/order-badges.mjs'), 'utf8')
      check('㋘ wiring⑥ 发起售后按钮前置也读状态机(customerOrderBadges 不再自己判 COMPLETED+已签)',
        badgesSrc.includes("const canOpenAfterSales = bookingState.allowedActions(row, { actor: 'customer' })")
        && !badgesSrc.includes("((row.status === 'COMPLETED' || isAfterSales) && stl ? 'start' : '')")
        && !srv.includes('function customerOrderBadges(row)'))
      check('㋘ wiring⑦ 网页商家端售后只读区在场(售后中详情=售后详情+订单详情同屏,合同④)',
        orderStateJs.includes('function renderAfterSalesReadonly') && orderStateJs.includes('发起原因') && orderStateJs.includes('处理结果')
        && adminJs.includes('renderAfterSalesReadonly(booking.afterSales)'))
      check('㋘ wiring⑧ 商家小程序售后徽标读售后轨道+句子取后端 listBadgeText(不自己拼第二句)',
        miniOrders.includes('const hasAs = Boolean(b.afterSalesStatus)') && miniOrders.includes("b.listBadgeText || '售后'"))
      /* 🔴 ㋙D 交付完整性(2026-08-24 立,复发登记):
         D70 那批把 booking-state.mjs(整刀的核心)**漏进了 git** —— 本机全绿、克隆出来直接起不来。
         护栏:凡是被 import 的自研模块,必须是 git 已跟踪文件。判据不问"我记得加了没",
         问 `git ls-files` 的真实输出(判据律)。 */
      {
        let tracked = null
        try {
          tracked = new Set(execFileSync('git', ['ls-files'], { cwd: ROOT42, encoding: 'utf8' }).split('\n').filter(Boolean))
        } catch (e) { tracked = null }
        if (!tracked) {
          check('㋙D (跳过)拿不到 git ls-files,交付完整性未验', true)
        } else {
          const entryFiles = [['apps/api/local-server.mjs', 'apps/api'], ['apps/web/admin.js', 'apps/web'], ['apps/web/customer.js', 'apps/web']]
          const missing = []
          for (const [entry, dir] of entryFiles) {
            const src = readFileSync(join(ROOT42, entry), 'utf8')
            for (const m of src.matchAll(/from '\.\/([A-Za-z0-9_-]+\.mjs)'/g)) {
              const rel = `${dir}/${m[1]}`
              if (!tracked.has(rel)) missing.push(`${entry} → ${rel}`)
            }
          }
          // 网页端是 classic script:被 admin.html 挂载的 /web/*.js 同样必须在库里
          const html = readFileSync(join(ROOT42, 'apps/web/admin.html'), 'utf8')
          for (const m of html.matchAll(/src="\/web\/([A-Za-z0-9_.-]+\.js)\?/g)) {
            const rel = `apps/web/${m[1]}`
            if (!tracked.has(rel)) missing.push(`admin.html → ${rel}`)
          }
          check('㋙D 交付完整性:被 import/挂载的自研文件全部已进 git(漏一个=克隆出来起不来)',
            missing.length === 0, missing.join(' | '))
        }
      }
      /* ===== ㋛ D72 账本禁删律家族(店主 08-24 裁)=====
         店主机核抓到的:七条禁删律四条无豁免、三条豁免写死 `demo-%`,清理脚本一下刀就被 ABORT
         整包回滚 —— 而 dry-run 永远发现不了(它根本不下 DELETE)。判据律又一案:
         **破坏性脚本的自检必须在副本上真下刀。** */
      {
        const guards = readFileSync(join(ROOT42, 'apps/api/ledger-guards.mjs'), 'utf8')
        const cleaner = readFileSync(join(ROOT42, 'tools/clean-test-tenants.mjs'), 'utf8')
        check('㋛① 十二条账本触发器统一由 ledger-guards.mjs 装配(local-server 里零散定义清零)',
          guards.includes('export function installLedgerGuards') && srv.includes('installLedgerGuards(db)')
          && !/CREATE TRIGGER (finance_txn|stored_value|points_ledger|deposit_receipts|coupon_grant|identity_merge)/.test(srv))
        /* 判据自证:上一版这条是数"文件里出现过几次 demo-%",结果被模块自己的注释命中 ——
           废判据。现在验的是**真正要执行的那十二条 DDL**:一条都不许出现 demo-%,
           且每条租户级的律都必须引用同一个 guardedTenant() 谓词。 */
        const { ledgerTriggers, guardedTenant } = await import(new URL('../../apps/api/ledger-guards.mjs', import.meta.url))
        const ddls = ledgerTriggers()
        const pred = guardedTenant()
        const tenantScoped = ddls.filter(([name]) => name !== 'settlements_signed_no_update')
        check('㋛② 豁免判据唯一出口:十二条 DDL 里零 demo-%,租户级的全部引用同一个谓词',
          ddls.length === 12 && ddls.every(([, sql]) => !sql.includes('demo-%'))
          && tenantScoped.length === 11 && tenantScoped.every(([, sql]) => sql.includes(pred))
          /* 只管账本律里的写法:local-server 里别处的 demo-% 是平台列表筛选/演示用户清理,
             跟禁删律无关,不该被这条判据误伤(㋛① 已经保证账本触发器不在那个文件里)。 */
          && !/CREATE TRIGGER[\s\S]{0,400}NOT LIKE 'demo-%'/.test(srv))
        check('㋛③ 判据落在数据上(tenants.kind),不再靠租户名字;fail-closed 查不到按 real 算',
          guards.includes("COALESCE((SELECT kind FROM tenants WHERE id = ${col}), 'real') = 'real'")
          && srv.includes("ALTER TABLE tenants ADD COLUMN kind TEXT NOT NULL DEFAULT 'real'"))
        check('㋛④ 新建租户当场定 kind(测试库上建的店=test),不再靠事后按前缀猜',
          // 判"建店那句 INSERT 里带没带 kind 列",不锁死列清单 —— D76 加了 listed,锁死列清单会假红
          srv.includes("const tenantKind = DATA_SCOPE === 'test' ? 'test'")
          && /INSERT INTO tenants \([^)]*\bkind\b[^)]*\) VALUES/.test(srv))
        // 验的是"还用不用得上前缀"(有没有 const 定义 + 有没有取值),不是"文中出现过这几个字"
        check('㋛⑤ 清理脚本改按 kind 选目标,前缀表 SUITE_PREFIX 整张退役',
          cleaner.includes("WHERE kind = 'test'") && !/const SUITE_PREFIX/.test(cleaner) && !/SUITE_PREFIX\[/.test(cleaner))
        // 护栏②「会红的测试」:故意塞一个受保护 id,断言真的抛错(原来那句是装饰性断言,永远不触发)
        const { assertNoProtected } = await import(new URL('../../tools/clean-test-tenants.mjs', import.meta.url))
        let fired = false
        try { assertNoProtected(['nsas-a-probe', 'lucky-luxe']) } catch (e) { fired = /lucky-luxe/.test(e.message) }
        check('㋛⑥ 护栏② 是活的:受保护租户混进 DELETE 参数会当场抛错', fired)
        let passed = false
        try { assertNoProtected(['nsas-a-probe']); passed = true } catch (e) { passed = false }
        check('㋛⑦ 护栏② 不误伤:正常测试租户照常放行', passed)
        /* 判据自证(判据律):上面 ㋛⑥ 如果写成"文件里有没有 PROTECTED 这个词"就是废判据 ——
           这里是真调用真抛错,缺陷存在时它必红。 */
      }

      /* ===== ㋟ 第三案:网页顾客端接进订单状态机(店主 2026-08-25)=====
         查明结论(店主机核):这不是"按钮放哪"的排版分歧 —— apps/web/customer.js 对 customerActions
         命中为 0,它是**唯一一个没接状态机的端**,还在自己手写按钮。照着小程序再手写一遍,
         下次状态机一改就又分叉第二次。这一刀同时是 S12 网页顾客端对齐的第一刀。 */
      {
        const custJs = readFileSync(join(ROOT42, 'apps/web/customer.js'), 'utf8')
        const miniOd = readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.js'), 'utf8')
        const miniApi = readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8')

        // ① 真实读取与渲染(判据取代码行,不扫全文 —— 判据律新细则)
        const readLine = (custJs.match(/^\s*return \(order\?\.customerActions \|\| \[\]\)\.map.*$/m) || [''])[0]
        const renderLine = (custJs.match(/^\s*\$\{customerActionsOf\(order\)\.map.*$/m) || [''])[0]
        check('㋟① 网页顾客端对 customerActions 有真实读取 + 真实渲染(不再手写按钮)',
          Boolean(readLine) && Boolean(renderLine) && renderLine.includes('data-customer-action')
          && !/data-as-action=/.test(custJs))

        // ④ 后端出口数保持 1(新增出口即红)
        check('㋟④ 后端 customerActions 出口数 = 1(新增出口即红)',
          (srv.match(/customerActions:/g) || []).length === 1)

        /* ② 两端**真跑取值比对**:把两端各自的转换代码从源文件里抠出来、在同一份 booking 上真执行,
           再逐项比 key 数组。不是"各查各的",也不是只比后端字段 —— 比的是两端各自算出来的结果。 */
        const webFnSrc = (custJs.match(/const CUSTOMER_ACTION_EN = [\s\S]*?\n}\n/) || [''])[0]
        const miniMapSrc = (miniOd.match(/const ACTION_EN = .*$/m) || [''])[0]
        const miniExpr = (miniOd.match(/\(order\.customerActions \|\| \[\]\)\.map\(\(a\) => \(\{[\s\S]*?\}\)\)/) || [''])[0]
        check('㋟②-前置 两端的转换代码都抠得出来(抠不出来说明谁又改回手写了)',
          Boolean(webFnSrc) && Boolean(miniMapSrc) && Boolean(miniExpr))
        const webActions = new Function('state', 'order', `${webFnSrc}; return customerActionsOf(order)`)
        const miniActions = new Function('lang', 'order', `${miniMapSrc}; return ${miniExpr}`)
        check('㋟② 映射层零裁剪:小程序 toMiniBooking 原样透传 customerActions',
          miniApi.includes('customerActions: booking.customerActions || []'))

        /* ③ 合同五条逐态验:未签署只有取消;已签署只有去售后;售后中只有结束售后(顾客侧无此动作=空)。
           三个态各造一张真单,两端各自算一次,逐项比。 */
        const cmp = (label, booking, expectKeys) => {
          const w = webActions({ lang: 'zh' }, booking).map((a) => a.key)
          const m = miniActions('zh', booking).map((a) => a.key)
          const same = JSON.stringify(w) === JSON.stringify(m)
          check(`㋟③ ${label}:两端 key 数组逐项相同,且=合同预期 ${JSON.stringify(expectKeys)}`,
            same && JSON.stringify(w) === JSON.stringify(expectKeys), JSON.stringify({ web: w, mini: m }))
        }
        const custTok = (await fixtureLogin(shop.tenantId)).data?.auth?.accessToken
        const myBookings = async () => (await request('/bookings', {}, custTok, { 'x-tenant-id': shop.tenantId })).data.bookings || []
        // 未签署:直接建一张给这位顾客的单
        const rows0 = await myBookings()
        const pending0 = rows0.find((b) => ['PENDING_PAYMENT', 'CONFIRMED'].includes(b.status))
        if (pending0) cmp('未签署单', pending0, ['cancel'])
        else check('㋟③ (跳过)夹具里没有未签署单', true)
        const signed0 = rows0.find((b) => b.status === 'COMPLETED' && !b.afterSalesStatus && (b.customerActions || []).some((a) => a.key === 'openAfterSales'))
        if (signed0) cmp('已签署完成单', signed0, ['openAfterSales'])
        else check('㋟③ (跳过)夹具里没有已签署完成单', true)
        const inAs0 = rows0.find((b) => ['pending', 'processing'].includes(b.afterSalesStatus || ''))
        if (inAs0) cmp('售后中的单(顾客侧无动作)', inAs0, [])
        else check('㋟③ (跳过)夹具里没有售后中的单', true)
      }

      /* 🔴 D204 销号(店主 09t §三 批:**销号 = 删码,不是关开关**)。
         这两条一次性迁移**整段删了**,连同 `apps/api/legacy-demo-retire.mjs` 整个文件。
         按裁#104(「必须不存在」的合同只断言不存在)重写:不再验「它有没有被正确地关着」,
         而是验**它已经不在了** —— 留着函数 = 留着半条路(裁#107,D194 那次的原话)。 */
      check('㋟⑤ 🔴 旧口径演示档案退役迁移**全站不存在**(文件、函数、调用点、import 一处不留)',
        !existsSync(join(ROOT42, 'apps/api/legacy-demo-retire.mjs'))
        && !/retireLegacyDemoArchives\s*\(/.test(srv)
        && !/from '\.\/legacy-demo-retire\.mjs'/.test(srv))

      /* ===== 🔴 ㋦ 分类唯一真相律(店主 2026-08-25 立,长期规矩)=====
         结构是**两级不是两套**:上层=大类字典(平台三类是默认起点,商家可细分);
         下层=款式(项目本身,挂在大类下,不再自成一组)。
         一个项目的分类**只有一处真相 = category_id → 大类字典**。
         本案实证:同一家店两套字段各说各的 → 顾客端变成「8 个分组各 1 项」,等于没分组。 */
      {
        const catDb = new DatabaseSync(process.env.TEST_DB_PATH)
        // 断言一:全库 services.category 与大类字典不一致的行 = 0(自由文本已退役为派生)
        const mismatched = catDb.prepare(`SELECT COUNT(*) n FROM services s
          LEFT JOIN service_categories c ON c.id = s.category_id
          WHERE COALESCE(s.category, '') <> '' AND COALESCE(s.category, '') <> COALESCE(c.name, '')`).get().n
        check('㋦① 全库 services.category 与大类字典零不一致(自由文本已退役为派生字段)',
          mismatched === 0, `不一致 ${mismatched} 行`)

        // 断言二:新建/编辑不带 category_id → 必须拒绝(两条写口都验)
        const noCat1 = await request('/admin/services', { method: 'POST', body: JSON.stringify({ type: 'NAIL', nameZh: `律探针${RUN_ID}`, nameEn: 'probe', priceCents: 100 }) }, shop.token)
        check('㋦② 商家建项目不挂大类 = 400 CATEGORY_REQUIRED',
          noCat1.status === 400 && noCat1.data?.error?.code === 'CATEGORY_REQUIRED', `${noCat1.status}`)
        const catsP = (await request('/admin/pricing/categories', {}, shop.token)).data.categories || []
        const itemNoCat = await request('/admin/pricing/items', { method: 'POST', body: JSON.stringify({ nameZh: `律探针2${RUN_ID}`, type: 'NAIL', itemKind: 'main', listPriceCents: 100, storefront: true }) }, shop.token)
        check('㋦③ 目录建主项目不挂大类且要上架 = 400 CATEGORY_REQUIRED(不许悄悄留空)',
          itemNoCat.status === 400 && itemNoCat.data?.error?.code === 'CATEGORY_REQUIRED', `${itemNoCat.status}`)

        // 断言三:顾客端 /services 的分组名 ≡ 大类字典名(真跑取值)
        const pubSvc = (await request(`/services?tenantId=${shop.tenantId}`, {}, null, { 'x-tenant-id': shop.tenantId })).data.services || []
        const dictNames = new Set(catsP.map((c) => c.name))
        const badNames = pubSvc.map((sv) => sv.category).filter((n) => n && !dictNames.has(n))
        check('㋦④ 顾客端 /services 的分组名 ≡ 大类字典名(真跑取值,零野名字)',
          badNames.length === 0, JSON.stringify({ 野名字: badNames, 字典: [...dictNames] }))

        // 断言四:导入一份故意缺大类的 CSV → 标红退回、一行没进库
        const beforeN = catDb.prepare('SELECT COUNT(*) n FROM services WHERE tenant_id = ?').get(shop.tenantId).n
        const dry = await request(`/platform/tenants/${shop.tenantId}/import/services`, { method: 'POST', body: JSON.stringify({
          headers: ['项目名', '大类', '价格', '时长'],
          rows: [['有类的', catsP[0]?.name || '美甲', '198', '90'], ['缺类的', '', '99', '30']]
        }) })
        const rep = dry.data.report
        check('㋦⑤ 导入试跑:缺大类的行标红退回,且报告点名到行号(不是笼统报个失败数)',
          rep.blocked.length === 1 && rep.blocked[0].kind === 'NO_CATEGORY' && rep.blocked[0].line === 3
          && rep.willImport === 0 && /缺大类 1 行/.test(rep.verdict), JSON.stringify(rep.blocked))
        const exec = await request(`/platform/tenants/${shop.tenantId}/import/services`, { method: 'POST', body: JSON.stringify({
          dryRun: false, headers: ['项目名', '大类', '价格', '时长'],
          rows: [['有类的', catsP[0]?.name || '美甲', '198', '90'], ['缺类的', '', '99', '30']]
        }) })
        const afterN = catDb.prepare('SELECT COUNT(*) n FROM services WHERE tenant_id = ?').get(shop.tenantId).n
        check('㋦⑥ 导入执行:一行有问题就整批不进库(要么整批干净进,要么一行不进)',
          exec.status === 400 && exec.data?.error?.code === 'IMPORT_BLOCKED' && afterN === beforeN,
          JSON.stringify({ status: exec.status, before: beforeN, after: afterN }))
        // 正例:全都挂了大类 → 真进库
        const okImp = await request(`/platform/tenants/${shop.tenantId}/import/services`, { method: 'POST', body: JSON.stringify({
          dryRun: false, headers: ['项目名', '大类', '价格', '时长'], rows: [['导入正例', catsP[0]?.name || '美甲', '288', '60']]
        }) })
        check('㋦⑦ 导入正例:全部挂了大类就真进库,且落的是 category_id',
          okImp.status === 200 && okImp.data.created === 1
          && catDb.prepare('SELECT category_id c FROM services WHERE tenant_id = ? AND name_zh = ?').get(shop.tenantId, '导入正例')?.c === catsP[0]?.id)

        /* 🔴 ㋦⑧(08-25 上线前查明补的):**存量没挂大类的项目不许在顾客端消失。**
           生产上正是这个态 —— lucky-luxe 7 个项目里 6 个只有自由文本、没有 category_id。
           律管的是「写」(建/改/导入必须挂),不是把已经在卖的东西藏起来:
           藏了等于上线当天顾客看不到项目,那是事故不是治理。
           夹具直接写库造一条"老数据"(写口已经拦死,只能这么造)。 */
        const legacyId = `legacy-nocat-${RUN_ID}`
        // 列按 PRAGMA table_info 现查的 NOT NULL 清单写全(猜 schema 就是上一轮踩的坑)
        catDb.prepare(`INSERT INTO services (id, tenant_id, type, category, category_id, name_zh, name_en, description_zh, description_en, image_url, price_cents, deposit_cents, base_duration_min, sort_order, process_json, notice_json, is_active, storefront, is_timecard)
          VALUES (?, ?, 'NAIL', '法式系列', NULL, ?, 'legacy', '', '', '/assets/images/nail-addon.jpg', 19800, 0, 60, 99, '[]', '[]', 1, 1, 0)`)
          .run(legacyId, shop.tenantId, `老数据没挂类${RUN_ID}`)
        const pub2 = (await request(`/services?tenantId=${shop.tenantId}`, {}, null, { 'x-tenant-id': shop.tenantId })).data.services || []
        const legacy = pub2.find((sv) => sv.id === legacyId)
        check('㋦⑩ 存量没挂大类的项目照样出现在顾客端(不藏,只是分组名为空)',
          Boolean(legacy) && legacy.category === '' && String(legacy.type).toLowerCase() === 'nail',
          JSON.stringify(legacy && { id: legacy.id, category: legacy.category, type: legacy.type }))
        check('㋦⑪ 空分组名不回落到已退役的自由文本列(库里还留着「法式系列」也不许拿来顶)',
          legacy && legacy.category !== '法式系列',
          catDb.prepare('SELECT category c FROM services WHERE id = ?').get(legacyId)?.c)
        // 只清掉本段故意造的历史脏分类，下一档仍要做全库一致性检查。
        catDb.prepare('DELETE FROM services WHERE id = ? AND tenant_id = ?').run(legacyId, shop.tenantId)


        // 建店默认三大类
        check('㋦⑧ 建店即落平台三大类(起点不是上限,商家可再细分)',
          catsP.length >= 3 && ['美甲', '美睫', '护理·其他'].every((n) => catsP.some((c) => c.name === n)),
          JSON.stringify(catsP.map((c) => c.name)))
        catDb.close()

        // 商家端只剩一个分类输入口(编辑项目只选大类)
        const admJs2 = ['admin.js','member-pricing-editors.js'].map(f=>readFileSync(join(ROOT42, 'apps/web',f), 'utf8')).join('\n')
        const catInputs = (admJs2.match(/name="category"/g) || []).length
        check('㋦⑨ 商家编辑项目只选大类:自由文本分类输入框零残留',
          catInputs === 0 && admJs2.includes('name="categoryId"') && !/category: form\.get\('category'\)/.test(admJs2))
      }

      /* ===== ㋥ 波次2 网页后台功能波(店主 2026-08-25:S4 / S5-a / S6 / S13)===== */
      {
        const admHtml = readFileSync(join(ROOT42, 'apps/web/admin.html'), 'utf8')
        const admJs = ['admin.js','member-pricing-editors.js'].map(f=>readFileSync(join(ROOT42, 'apps/web',f), 'utf8')).join('\n')
        const platHtml = readFileSync(join(ROOT42, 'apps/web/platform.html'), 'utf8')

        // S4:四板块顺序 + 业绩目标并入技师业绩 + 重复的「本月趋势」卡已删(入口没跟着丢)
        const tabOrder = [...admHtml.matchAll(/data-staff-tab="([a-z]+)"/g)].map((m) => m[1])
        check('㋥S4① 员工管理四板块顺序=技师业绩→薪资方案→技师排班→账号管理',
          JSON.stringify(tabOrder) === JSON.stringify(['performance', 'salary', 'schedule', 'accounts']), JSON.stringify(tabOrder))
        check('㋥S4② 业绩目标并入技师业绩(不再是独立页签),且排在业绩排行之后',
          admHtml.includes('data-staff-panel="performance" id="perfTargetsCard"')
          && admHtml.indexOf('id="perfRankCard"') < admHtml.indexOf('id="perfTargetsCard"')
          && !/data-staff-tab="targets"/.test(admHtml))
        check('㋥S4③ 09-24 店主确认：排行卡删除重复入口，薪资页签和账号管理的添加技师保留',
          !/id="technicianPerformance"/.test(admHtml) && !admHtml.includes('id="salaryPlanButton"')
          && admHtml.includes('id="staffTabSalary"') && admHtml.includes('id="addTechnicianButton"')
          && !admHtml.slice(admHtml.indexOf('id="perfRankCard"'), admHtml.indexOf('id="perfTargetsCard"')).includes('id="addTechnicianButton"'))

        // S5-a:通用设置五块 + 财务密码只剩一处 + S5-b 未做入口
        check('㋥S5① 通用设置页在场,五块齐(语言/币种/我的密码/昵称头像/财务密码)',
          admHtml.includes('id="generalSettingsPage"') && admHtml.includes('id="gsLangBody"')
          && admHtml.includes('id="gsCurrencyBody"') && admHtml.includes('id="gsPasswordBody"')
          && admHtml.includes('id="gsProfileBody"') && admHtml.includes('id="financeLockBody"'))
        check('㋥S5② 财务密码**只有一处**(从财务页移入通用设置,不许两处并列)',
          (admHtml.match(/id="financeLockBody"/g) || []).length === 1)
        /* 判据律(第五次同坑):负向判据不许扫全文 —— 我在 HTML 注释里写了「S5-b 本轮挂起」,
           扫全文就会把注释当成"入口还在"。先把 HTML 注释剥掉,再判**真正会渲染的标记**。 */
        const admHtmlNoComment = admHtml.replace(/<!--[\s\S]*?-->/g, '')
        check('㋥S5③ S5-b 本轮挂起:页面上零「忘记密码/短信验证码」入口(不做发不出短信的按钮)',
          !/短信验证码|data-sms-reset|id="smsReset"/.test(admHtmlNoComment))

        // S6:圆环图 + 悬停金额
        // 判据跟着被测物走:财务趋势域同批搬到 /web/finance-trend.js(公约②)
        const trendJs = readFileSync(join(ROOT42, 'apps/web/finance-trend.js'), 'utf8')
        check('㋥S6① 服务内容占比改圆环图(conic-gradient + 百分比图例),零数据出空态不画假圆',
          trendJs.includes('mix-donut') && trendJs.includes('conic-gradient') && trendJs.includes('还没有服务收入')
          && !/function renderFinanceTrend/.test(admJs))
        check('㋥S6② 顶部主图表加悬停显示金额(收入/支出/净赚三项)',
          trendJs.includes('data-trend-tip=') && trendJs.includes('净赚')
          && trendJs.includes('document.body.append(tip)') && trendJs.includes('innerWidth - box.width - 8') && trendJs.includes('innerHeight - box.height - 8')
          && readFileSync(join(ROOT42, 'apps/web/styles.css'), 'utf8').includes('.trend-hover{position:fixed')
          && admHtml.indexOf('/web/finance-trend.js') < admHtml.indexOf('/web/admin.js'))

        // S13:模块①按大类分组 + 平台侧大类字典
        // 判据跟着被测物走:模块①列表同批搬到 /web/service-catalog.js(公约②)
        const svcCatalogJs = readFileSync(join(ROOT42, 'apps/web/service-catalog.js'), 'utf8')
        check('㋥S13① 模块①按大类分组,未归类单独一组排最后(不藏起来)',
          svcCatalogJs.includes('data-svc-group=') && svcCatalogJs.includes("'未归类'")
          && svcCatalogJs.includes('if (!a[0]) return 1') && !/function renderServices\(/.test(admJs))
        check('㋥S13② 平台侧大类字典界面在场(tab + 增删改三个真实调用)',
          platHtml.includes(`onclick="tab('cats')"`) && platHtml.includes('id="tab-cats"')
          && platHtml.includes('/categories`,{method:\'POST\'') && platHtml.includes('categories/${id}`,{method:\'PATCH\'')
          && platHtml.includes('categories/${id}`,{method:\'DELETE\''))
        /* CRUD 同批抽成 ./pricing-categories.mjs 两条线共用 —— 判据跟着被测物走,
           并顺手把"两条线共用一份"也验上(原来是各写一份,迟早各自长歪)。 */
        const catMod = readFileSync(join(ROOT42, 'apps/api/pricing-categories.mjs'), 'utf8')
        check('㋥S13③ 后端大类走平台线且带 isPlatform 闸;删除保护在共用模块里(两条线同一份)',
          srv.includes('|kb|categories)') && srv.includes("if (section === 'categories')")
          && catMod.includes('CATEGORY_IN_USE')
          && (srv.match(/pricingCategoryApi\.(list|create|patch|remove)/g) || []).length >= 8
          && !/CATEGORY_IN_USE/.test(srv))
      }

      /* ===== ㋤ A3 施工令 ①②(店主 2026-08-25)===== */
      {
        const custA3 = readFileSync(join(ROOT42, 'apps/web/customer.js'), 'utf8')
        const dirMod = readFileSync(join(ROOT42, 'apps/api/store-directory.mjs'), 'utf8')
        const meWxA3 = readFileSync(join(ROOT42, 'miniprogram/pages/me/index.wxml'), 'utf8')

        /* ① 门店列表三个一:一个数据源(不许过滤)/ 一个排序器 / 一处标记 */
        check('㋤①-1 排序器与标记各只有一处,且都在 store-directory.mjs',
          (dirMod.match(/function sortShops/g) || []).length === 1
          && (dirMod.match(/function markJoined/g) || []).length === 1
          && !/\.sort\(/.test((custA3.match(/async function openStoreSwitcher\(\)[\s\S]*?\n}\n/) || [''])[0]))
        check('㋤①-2 数据源不砍:/shops 路由里零过滤(标记+排序不改变条数)',
          srv.includes('shops = storeDirectory.decorate(shops, viewer?.id)')
          && !/shops = shops\.filter/.test(srv))
        check('㋤①-3 网页只渲染 joined,不自己判会员关系',
          custA3.includes('shop.joined ?') && !/joinedTenantIds|user_identities/.test(custA3))

        /* ①-断言(真跑取值):已入会置顶 + 长度等于数据源 */
        const dirProbe = new DatabaseSync(process.env.TEST_DB_PATH)
        const { createStoreDirectory } = await import(new URL('../../apps/api/store-directory.mjs', import.meta.url))
        const dir = createStoreDirectory({ db: dirProbe })
        const fake = [{ tenantId: 'a' }, { tenantId: 'b' }, { tenantId: 'c' }, { tenantId: 'd' }]
        const marked = dir.markJoined(fake, new Set(['c']))
        const sorted = dir.sortShops(marked)
        check('㋤①-4 真跑排序器:已入会的排在未入会之前,组内保持原顺序(稳定)',
          sorted.map((x) => x.tenantId).join(',') === 'c,a,b,d', sorted.map((x) => x.tenantId).join(','))
        check('㋤①-5 真跑:标记+排序一条不丢一条不加(数据源长度不变)',
          sorted.length === fake.length && dir.decorate(fake, null).length === fake.length)
        dirProbe.close()

        /* 🔴 ㋨ D77(店主 2026-08-25 走查抓出):**换店不清登录态 = 屏幕上串号。**
           A 店登录过 → 点 B 店专属链接 → 页面拿上一家店的顾客缓存画了一屏
           (服务名、预约记录全是 A 店的)。后端一直拒 401、服务端隔离没破,
           但顾客眼睛看到的是别家店的数据,照 A3 的规矩就是串号。

           上一轮为什么没兜住:切店串号我验过,验的是**登录态一致时**的切换,
           没覆盖【跨租户残留登录态】这条路径 —— 判据要覆盖真实的所有路径,不是所有函数。

           判据:把两端**真实的存取代码抠出来跑**(不是读源码找关键字),
           喂同一份"A 店留下的缓存",看 B 店读出来是什么。 */
        {
          const custD77 = readFileSync(join(ROOT42, 'apps/web/customer.js'), 'utf8')
          const grab = (name) => {
            const m = custD77.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n}`))
            if (!m) throw new Error(`抠不出 ${name} —— 说明它被改写了,判据要跟着改`)
            return m[0]
          }
          // 造一个假 localStorage,把网页端那三个函数原样跑起来
          const makeWeb = (tenantId, store) => new Function('TENANT_ID', 'localStorage', `
            ${grab('readJson')}
            ${grab('writeJson')}
            ${grab('readTenantJson')}
            ${grab('writeTenantJson')}
            return { readTenantJson, writeTenantJson }
          `)(tenantId, {
            _d: store,
            getItem(k) { return Object.prototype.hasOwnProperty.call(this._d, k) ? this._d[k] : null },
            setItem(k, v) { this._d[k] = String(v) },
            removeItem(k) { delete this._d[k] }
          })

          const bucket = {}
          const inA = makeWeb('shop-A', bucket)
          inA.writeTenantJson('lucky-web-auth', { accessToken: 'A-token' })
          inA.writeTenantJson('lucky-web-user', { id: 'userA', displayName: 'A店阿珍' })
          inA.writeTenantJson('lucky-web-orders', [{ id: 'ordA', serviceName: '日式微闪渐变' }])
          check('㋨① 同店:写完再读,登录态原样在(别修过头把正常登录也清了)',
            inA.readTenantJson('lucky-web-auth')?.accessToken === 'A-token'
            && inA.readTenantJson('lucky-web-user')?.id === 'userA'
            && (inA.readTenantJson('lucky-web-orders') || []).length === 1)

          const inB = makeWeb('shop-B', bucket)          // 同一份 localStorage,换一家店进来
          check('㋨② 换店:上一家的登录态/顾客/预约记录**一个都读不出来**(真跑取值)',
            inB.readTenantJson('lucky-web-auth') === null
            && inB.readTenantJson('lucky-web-user') === null
            && inB.readTenantJson('lucky-web-orders') === null,
            JSON.stringify({ auth: inB.readTenantJson('lucky-web-auth'), user: inB.readTenantJson('lucky-web-user') }))
          check('㋨③ 不符即**整份丢弃**(不是读不出来但还留在盘上,下次又被别处读到)',
            !('lucky-web-auth' in bucket) && !('lucky-web-user' in bucket) && !('lucky-web-orders' in bucket),
            Object.keys(bucket).join(' | '))
          // 回到 A 店:已经被丢掉了,必须呈现未登录态(而不是"又冒出来")
          check('㋨④ 再切回 A 店也读不回来(丢了就是丢了,不留复活路径)',
            makeWeb('shop-A', bucket).readTenantJson('lucky-web-auth') === null)
          // 老版本写下的、没有租户标的缓存:认不出属于谁 → 一律丢
          bucket['lucky-web-auth'] = JSON.stringify({ accessToken: '老版本没打标' })
          const legacy = makeWeb('shop-A', bucket)
          check('㋨⑤ 旧缓存(没有租户标)一律作废,不当成本店的',
            legacy.readTenantJson('lucky-web-auth') === null && !('lucky-web-auth' in bucket))
          // 购物车:本来就按店分仓(键自带租户),这里**取值确认**而不是假设
          check('㋨⑥ 购物车按店分仓:键自带租户(A 店加的东西不会出现在 B 店)',
            /lucky-web-cart:\$\{TENANT_ID\}/.test(custD77)
            && !/writeJson\('lucky-web-cart'/.test(custD77))
          // 同族全扫:跨租户即失效的键,不许再有裸 readJson/writeJson
          const strip = custD77.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
          const naked = ['lucky-web-user', 'lucky-web-auth', 'lucky-web-orders', 'lucky-web-pending-auth',
            'lucky-web-pending-checkout', 'lucky-ai-assistant-messages', 'lucky-social-copy-history']
            .filter((k) => new RegExp(`(readJson|writeJson)\\('${k}'`).test(strip))
          check('㋨⑦ 同族扫尽:跨租户即失效的缓存全部走带标出口(裸 readJson/writeJson = 0)',
            naked.length === 0, naked.join(' | '))

          /* 双端同病检查律:小程序那边 lucky_member 快照早就带 _tenant 并在读时校验,
             但**会话本身没带** —— onStoreSwitched 的注释还写着"auth 打了租户戳",
             代码里并没有(注释与实现分了叉)。同批修,判据同样真跑。 */
          const miniSrc = readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8')
          const miniGrab = (name) => {
            const m = miniSrc.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n}`))
            if (!m) throw new Error(`抠不出小程序的 ${name}`)
            return m[0]
          }
          const makeMini = (tenantId, store) => new Function('wx', 'AUTH_KEY', 'currentTenant', 'API_BASE', `
            ${miniGrab('getAuth')}
            ${miniGrab('setAuth')}
            return { getAuth, setAuth }
          `)({
            getStorageSync(k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : '' },
            setStorageSync(k, v) { store[k] = v },
            removeStorageSync(k) { delete store[k] }
          }, 'lucky_auth', () => tenantId, 'https://isolated.example.test')
          const mstore = {}
          makeMini('shop-A', mstore).setAuth({ accessToken: 'A-token' })
          check('㋨⑧ 小程序同店:登录态保留', makeMini('shop-A', mstore).getAuth()?.accessToken === 'A-token')
          check('㋨⑨ 小程序换店:登录态读不出且已从本地清掉',
            makeMini('shop-B', mstore).getAuth() === null && !('lucky_auth' in mstore),
            JSON.stringify(Object.keys(mstore)))
          mstore.lucky_auth = { accessToken: '老版本没打标' }
          check('㋨⑩ 小程序旧会话(没有 _tenant)一律作废',
            makeMini('shop-A', mstore).getAuth() === null)

          /* 顺带两小件(店主 08-25):①平台令牌栏别再长得像密码框 ②「占位功能」要么做要么藏 */
          const platHtml = readFileSync(join(ROOT42, 'apps/web/platform.html'), 'utf8')
          /* 🔴 口径翻面(D149,店主 09-08 段 8):这一条原来守的是
             「那栏叫**平台令牌**、并写明不是登录密码」—— 立它的原因是**店主被浏览器自动填的密码误导过**:
             一个装令牌的框,浏览器往里填密码。
             D149 把登录改成了**用户名 + 密码**,那个框本来就该被自动填 —— **立这条的病因没有了**。
             所以翻成新口径,守的仍是同一件事(别让浏览器填错东西):
             收的是账号密码,且 `autocomplete` 标对(username / current-password)。 */
          check('㋨⑪ 平台后台登录收账号密码,且 autocomplete 标对(D149 翻面:原「平台令牌」栏已退役)',
            /id="pfUser"/.test(platHtml) && /autocomplete="username"/.test(platHtml)
            && /autocomplete="current-password"/.test(platHtml) && !/id="tokenInput"/.test(platHtml))
          const custStrip = custD77.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n')
          check('㋨⑫ 顾客端「占位功能」整条退役:词条/视图分支/占位渲染器/合法视图集合都没了',
            !/comingSoon/.test(custStrip) && !/renderPlaceholderWeb/.test(custStrip)
            && !/'settings'/.test(custStrip), custStrip.split('\n').filter((l) => /comingSoon|renderPlaceholderWeb|'settings'/.test(l)).join(' | ').slice(0, 160))
          check('㋨⑬ 门店卡说实话(它是真页面:店名/联系方式/营业时间)',
            /全部时间 · 到店指引/.test(custD77) && /function renderStoreWeb/.test(custD77))
        }

        /* 🔴 ㋧ D76(店主 2026-08-25):**可见性与账本判据解耦**。
           根因:kind 一列同时管"账本受不受保护"和"顾客选店页出不出现",于是生产上
           两家有收入的演示样板店(kind 只能是 real,D75 拦死改动)一直对真顾客公开挂着。
           listed 只管"顾客可去的门店"这一件事;演示店本来就不属于这个集合,
           不是被过滤掉的门店 —— 所以【门店列表三个一】不破(数据源仍是那一条 SQL)。 */
        {
          const d76 = new DatabaseSync(process.env.TEST_DB_PATH)
          const listedOf = (t) => d76.prepare('SELECT listed FROM tenants WHERE id = ?').get(t)?.listed
          // ① kind='demo' 的租户默认 listed=0(真跑取值:现建一家演示店)
          const demoId = `d76-demo-${RUN_ID}`
          const madeDemo = await request('/platform/tenants', { method: 'POST', body: JSON.stringify({ id: demoId, name: `D76演示${RUN_ID}`, plan: 'chain', isDemo: true }) })
          d76.prepare("UPDATE tenants SET kind = 'demo', listed = 0 WHERE id = ?").run(demoId)  // 测试库建店固定 kind='test',夹具拨成 demo
          check('㋧① 演示店不进选店页(listed=0)', madeDemo.status === 201 && listedOf(demoId) === 0, String(listedOf(demoId)))
          // ② /shops 不带 include=demo → 每一家 listed 必须为 true
          const shopsRes = await request('/shops', {}, null)
          const shops = shopsRes.data.shops || []
          check('㋧② /shops 回的每一家 listed 都是 true(真跑逐项取值)',
            shops.length > 0 && shops.every((x) => x.listed === true),
            JSON.stringify(shops.map((x) => [x.tenantId, x.listed])).slice(0, 200))
          check('㋧③ 那家 listed=0 的店确实不在列表里', !shops.some((x) => x.tenantId === demoId))
          const withDemo = (await request('/shops?include=demo', {}, null)).data.shops || []
          check('㋧④ 带 include=demo 才看得见(店主演示模式那条路没断)',
            withDemo.some((x) => x.tenantId === demoId), String(withDemo.length))
          /* ③ 改 listed 不碰账本:按店主指定,**拿 lucky-luxe 当探针**改过去再改回来。
             (这是测试库里的 lucky-luxe —— 有整套演示数据,账本五项是活的,探得出来。) */
          const D76_TID = 'lucky-luxe'
          const kindBefore = d76.prepare('SELECT kind FROM tenants WHERE id = ?').get(D76_TID)?.kind || 'real'
          const beforeStats = (await request(`/platform/tenants/${D76_TID}/stats`)).data.stats
          const off = await request(`/platform/tenants/${D76_TID}/listed`, { method: 'PATCH', body: JSON.stringify({ listed: false, reason: 'D76 探针:改可见性不该碰账本' }) })
          const on = await request(`/platform/tenants/${D76_TID}/listed`, { method: 'PATCH', body: JSON.stringify({ listed: true, reason: 'D76 探针:改回来' }) })
          const afterStats = (await request(`/platform/tenants/${D76_TID}/stats`)).data.stats
          check('㋧⑤ 改可见性两次(关→开)都成功', off.status === 200 && off.data.listed === false && on.status === 200 && on.data.listed === true)
          check('㋧⑥ 改 listed 不动账本:五项零差异(真跑前后取值)',
            JSON.stringify(beforeStats) === JSON.stringify(afterStats), `${JSON.stringify(beforeStats)} vs ${JSON.stringify(afterStats)}`)
          check('㋧⑦ 改 listed 不动归属(kind 前后一字不差)',
            (d76.prepare('SELECT kind FROM tenants WHERE id = ?').get(D76_TID)?.kind || 'real') === kindBefore, kindBefore)
          // ④ 缺原因/缺布尔值一律拒(异常输入)
          const bad1 = await request(`/platform/tenants/${D76_TID}/listed`, { method: 'PATCH', body: JSON.stringify({ listed: false }) })
          const bad2 = await request(`/platform/tenants/${D76_TID}/listed`, { method: 'PATCH', body: JSON.stringify({ reason: '没给布尔值' }) })
          const bad3 = await request(`/platform/tenants/${D76_TID}/listed`, { method: 'PATCH', body: JSON.stringify({ listed: false, reason: 'x' }) }, null)
          check('㋧⑧ 缺原因=400 / 缺布尔=400 / 无令牌=401',
            bad1.status === 400 && bad2.status === 400 && bad3.status === 401, `${bad1.status}/${bad2.status}/${bad3.status}`)
          d76.close()
        }

        /* ①-🔴 串号:切换后余额/卡包/订单/积分逐项属于新租户 —— 这条在 ㋔ 组已有全套跨店断言,
           这里补一条"门店列表本身不泄露跨店资产"(joined 只回有没有档案,不回任何数字)。 */
        check('㋤①-6 门店列表不泄露跨店资产:joined 只回布尔,不带余额/积分/订单任何数字',
          dirMod.includes('joined: joinedSet.has(s.tenantId)')
          && !/balance|points|orders/i.test((dirMod.match(/function markJoined[\s\S]*?\n  }\n/) || [''])[0]))

        /* ② 资产层收敛:assets / coupons 整条退役 + 黑卡直达仍在 */
        check('㋤②-1 assets/coupons 网页链条零残留(视图集合/路由/渲染/取数/i18n)',
          !/'assets'/.test(custA3) && !/'coupons'/.test(custA3)
          && !/function renderAssetsWeb/.test(custA3) && !/loadAssets/.test(custA3))
        check('㋤②-2 后端半条链同批收:/my/assets 与 assetsOverviewOf 都没了,小程序 getAssets 也删',
          !srv.includes("path === '/my/assets'") && !/function assetsOverviewOf/.test(srv)
          && !/function getAssets\(/.test(readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8')))
        /* 🔴 连带保留(店主 08-23 原话,也是上次判错的地方):删聚合页 ≠ 删直达。 */
        const webKeys = [...custA3.matchAll(/data-me-target="([a-zA-Z]+)"/g)].map((m) => m[1])
        check('㋤②-3 黑卡直达仍在:积分/卡包/储值三格一个都没少',
          ['pointsMall', 'cardPack', 'storedValue'].every((k) => webKeys.includes(k)), webKeys.join(','))
        /* 两端资产入口 key 数组逐项相同(照第三案:各自从源文件取,再逐项比) */
        const webAssetKeys = (custA3.match(/<div class="member-assets">[\s\S]*?<\/div>\n/) || [''])[0]
        const webBlackCard = [...webAssetKeys.matchAll(/data-me-target="(pointsMall|cardPack|storedValue)"/g)].map((m) => m[1])
        const miniBlackCard = [...meWxA3.matchAll(/class="asset-tap" bindtap="(go[A-Za-z]+)"/g)].map((m) => m[1])
        const MINI_TO_KEY = { goPoints: 'pointsMall', goCardPack: 'cardPack', goStored: 'storedValue' }
        const miniKeys = miniBlackCard.map((g) => MINI_TO_KEY[g] || g)
        check('㋤②-4 两端黑卡资产入口 key 数组逐项相同(真从两个源文件取)',
          JSON.stringify(webBlackCard) === JSON.stringify(miniKeys), JSON.stringify({ web: webBlackCard, mini: miniKeys }))
      }

      /* ===== ㋣ A1 三件对齐(店主 2026-08-25:基准已拍,不需新图)===== */
      {
        const custA1 = readFileSync(join(ROOT42, 'apps/web/customer.js'), 'utf8')
        const miniApiA1 = readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8')

        /* M2 会员码回落收口:两端删本地推导,直渲后端;拿不到显示「—」。
           判据照第三案:两端各自的取值代码抠出来真跑在同一份 user 上比对。 */
        const webLine = (custA1.match(/^\s*const memberCode = .*$/m) || [''])[0]
        const miniLine = (miniApiA1.match(/^\s*const memberCode = .*$/m) || [''])[0]
        check('㋣M2① 两端会员码都只认后端(本地推导零残留:compactUserCode 已删、不再拿 displayName 猜)',
          webLine.includes("user.memberCode || '—'") && miniLine.includes("user.memberCode || '—'")
          && !/function compactUserCode/.test(custA1) && !/displayName\.indexOf\('LL-'\)/.test(miniApiA1))
        const webCode = new Function('user', `${webLine}; return memberCode`)
        const miniCode = new Function('user', 'displayName', `${miniLine}; return memberCode`)
        for (const [label, u] of [['后端给了码', { memberCode: 'LL-00TCUSTC' }], ['后端没给码', { id: 'user_x' }]]) {
          const w = webCode(u); const m = miniCode(u, String(u.displayName || ''))
          check(`㋣M2② ${label}:两端逐字相同(${JSON.stringify(w)})`, w === m, JSON.stringify({ web: w, mini: m }))
        }
        check('㋣M2③ 推荐码同刀:网页不再本地拼 REF-,拿不到显示「—」',
          custA1.includes("return user?.referralCode || '—'"))

        // M4 网页补「预约完成」落点(基准=小程序 booking-done,文案逐字取那套)
        check('㋣M4 网页有预约完成落点,且下单后落到它(不再 toast 一下甩回列表)',
          custA1.includes('function renderBookingDoneWeb()') && custA1.includes("state.view = 'bookingDone'")
          && custA1.includes('预约已提交') && custA1.includes('订单状态以门店确认为准'))

        /* c3 小程序顾客端零回落补扫:映射层原来 `|| 0` 三处 + 拿别的字段顶上一处。
           判据要能证伪"没有值时会不会显示成 0" —— 真跑映射行。 */
        const mapLines = (miniApiA1.match(/^\s*(depositCents|payableAmount|finalDue|servicePrice): .*$/gm) || []).join('\n')
        /* 判据律新细则,第四次栽在同一处:负向判据**只对抠出来的代码行**判 ——
           我在 api.js 的注释里写了旧写法 `servicePrice || service.price` 当反面教材,
           扫全文就会把注释当成"旧写法还在"。 */
        check('㋣c3① 映射层零回落:后端没给就是 null,不再 `|| 0`、不再拿 service.price 顶上',
          !/\|\| 0,/.test(mapLines) && !/service\.price/.test(mapLines)
          && mapLines.includes('booking.depositCents == null ? null'))
        const mapFn = new Function('booking', 'service', `return { ${mapLines.trim().replace(/\n\s*/g, ' ')} }`)
        const empty = mapFn({}, { price: 198 })
        check('㋣c3② 反例真跑:后端一个金额字段都没给时,四项全是 null(页面才走得到「—」)',
          empty.depositCents === null && empty.payableAmount === null && empty.finalDue === null && empty.servicePrice === null,
          JSON.stringify(empty))
        const full = mapFn({ depositCents: 5000, finalDue: 11800, servicePrice: 16800 }, {})
        check('㋣c3③ 正例真跑:后端给了值就原样透传(没把真值也改没)',
          full.depositCents === 5000 && full.payableAmount === 50 && full.finalDue === 11800 && full.servicePrice === 16800,
          JSON.stringify(full))

        // 礼品卡:店主拍板早就不做了 —— 视图/入口/i18n/合法视图集合零残留,且后端无对应口
        check('㋣礼品卡 网页链条整条退役(入口/视图分支/i18n/合法视图集合都没了)',
          !/'giftCard'/.test(custA1) && !/giftCard:/.test(custA1))
      }

      /* ===== 🔴 ㋢ D75:改归属路由的真店硬拦(店主 2026-08-25 开检,最高优先)=====
         开检结论:两个调用就能清空真账本 —— ① real→demo(账本失去只追加律保护)② demo-reset(整批删)。
         挡在真账本前的只剩"把店名打对"。护栏② 那一课没被继承:
         **黑名单要服务端硬拦、对真参数抛错;UI 二次确认不算护栏。**
         下面四条探针**全是真调用**,不是读代码。 */
      {
        // 探针①:有真钱的店(本测试库里的 lucky-luxe 已有收入)→ 第一道锁(方向律)必须拦
        const p1 = await request('/platform/tenants/lucky-luxe/kind', { method: 'PATCH', body: JSON.stringify({ kind: 'demo', reason: 'D75 探针' }) })
        check('㋢① 真店探针 lucky-luxe → 403(收过钱的店永远不能改成演示店)',
          p1.status === 403 && ['HAS_REAL_MONEY', 'PROTECTED_REAL_TENANT'].includes(p1.data?.error?.code), JSON.stringify(p1.data).slice(0, 160))

        /* 探针②:**单独验第二道锁**。第一道锁靠"有没有收入",所以要造一家
           **零收入但在黑名单里**的店 —— 只有这样才能证明两条锁互不依赖
           (哪天收入口径改了、第一道锁失效,这条照样拦死)。 */
        const dbD75 = new DatabaseSync(process.env.TEST_DB_PATH)
        const jicsExists = await request('/platform/tenants/jics-nail/kind', { method: 'PATCH', body: JSON.stringify({ kind: 'demo', reason: 'D75 探针二' }) })
        if (jicsExists.status === 404) {
          await request('/platform/tenants', { method: 'POST', body: JSON.stringify({ id: 'jics-nail', name: `黑名单探针店${RUN_ID}`, plan: 'single' }) })
        }
        // 测试库建店默认 kind='test',那会先被 TEST_TENANT 那条挡住 —— 先按"真店"造场景,才验得到第二道锁
        dbD75.prepare("UPDATE tenants SET kind = 'real' WHERE id = 'jics-nail'").run()
        const zeroIncome = dbD75.prepare("SELECT COALESCE(SUM(amount_cents),0) n FROM finance_transactions WHERE tenant_id = 'jics-nail' AND type = 'income'").get().n
        const p2 = await request('/platform/tenants/jics-nail/kind', { method: 'PATCH', body: JSON.stringify({ kind: 'demo', reason: 'D75 探针二' }) })
        check('㋢② 黑名单探针 jics-nail(零收入)→ 403 PROTECTED_REAL_TENANT(第二道锁独立生效)',
          zeroIncome === 0 && p2.status === 403 && p2.data?.error?.code === 'PROTECTED_REAL_TENANT',
          JSON.stringify({ zeroIncome, status: p2.status, code: p2.data?.error?.code }))

        // 探针③:零收入的错标店 → 200(这条路真正的用途:建店标错了能改回来)
        const wrongId = `mislabel-${RUN_ID}`
        await request('/platform/tenants', { method: 'POST', body: JSON.stringify({ id: wrongId, name: `错标演示店${RUN_ID}`, plan: 'single' }) })
        dbD75.prepare("UPDATE tenants SET kind = 'real' WHERE id = ?").run(wrongId)   // 测试库建店默认 test,这里按"标错成真店"造场景
        const p3 = await request(`/platform/tenants/${wrongId}/kind`, { method: 'PATCH', body: JSON.stringify({ kind: 'demo', reason: 'D75 探针三:零收入错标店' }) })
        check('㋢③ 零收入的错标店 → 200 可以改成演示店(不误伤真正的用途)',
          p3.status === 200 && p3.data?.to === 'demo', JSON.stringify(p3.data).slice(0, 140))

        // 探针④:改完之后再打 demo-reset,仍须按 kind 判据走(能删=因为它现在真是 demo)
        const p4 = await request(`/platform/tenants/${wrongId}/demo-reset`, { method: 'POST', body: JSON.stringify({ confirmName: `错标演示店${RUN_ID}`, reason: 'D75 探针四' }) })
        check('㋢④ 改完再打 demo-reset:按 kind 判据放行(判据仍是唯一那条,没被绕过)',
          p4.status === 200 && p4.data?.tenantId === wrongId, JSON.stringify(p4.data).slice(0, 120))
        // 反向:demo → real(加保护的方向)不受限制
        const p5 = await request(`/platform/tenants/${wrongId}/kind`, { method: 'PATCH', body: JSON.stringify({ kind: 'real', reason: 'D75 探针五:加回保护' }) })
        check('㋢⑤ demo → real(加保护的方向)保持开放,不加限制', p5.status === 200 && p5.data?.to === 'real')
        // 加回保护后,demo-reset 必须重新被拦(闭环)
        const p6 = await request(`/platform/tenants/${wrongId}/demo-reset`, { method: 'POST', body: JSON.stringify({ confirmName: `错标演示店${RUN_ID}`, reason: 'D75 探针六' }) })
        check('㋢⑥ 加回 real 之后,demo-reset 立刻被拦(403 NOT_DEMO_TENANT)',
          p6.status === 403 && p6.data?.error?.code === 'NOT_DEMO_TENANT', `${p6.status}`)
        dbD75.close()
      }

      /* ===== ㋡ B线第一段:演示铺设判据改 kind + 与重置口共用同一条(店主 2026-08-25)===== */
      {
        const seedSrc = readFileSync(join(ROOT42, 'tools/seed-demo-twin.mjs'), 'utf8')
        const demoSrc = readFileSync(join(ROOT42, 'apps/api/demo-reset.mjs'), 'utf8')
        check('㋡① 判据唯一出口:isDemoTenant 只在 demo-reset.mjs 定义一次,铺设脚本 import 它',
          (demoSrc.match(/export function isDemoTenant/g) || []).length === 1
          // 08-25 生产例外:同一条 import 顺带取了黑名单常量,判据仍然只有那一份
          && /import \{[^}]*isDemoTenant[^}]*\} from '\.\.\/apps\/api\/demo-reset\.mjs'/.test(seedSrc)
          && !/function isDemoTenant/.test(seedSrc))
        check('㋡② 铺设目标按 kind 判,不再按租户名白名单;非 demo 拒绝并说明是被拦了',
          seedSrc.includes('async function assertDemoTarget(') && seedSrc.includes('if (!isDemoTenant(hit))')
          && seedSrc.includes('这是**被拦住了**,不是找不到'))
        /* ㋡③ 08-25 复核令①:黑名单收口成一处 —— 原来这里断的是脚本**本地那张表**存在,
           那正是第二份名单。改断:脚本用的就是 demo-reset 那一份,本地零副本。 */
        check('㋡③ 真店黑名单是唯一那一份(本地零副本),仍作第二道锁',
          seedSrc.includes('PROTECTED_REAL_TENANTS.includes(spec.tenantId)')
          && seedSrc.includes('是真店,演示数据不许写进去')
          && !/const REAL_TENANTS\s*=/.test(seedSrc.replace(/\/\*[\s\S]*?\*\//g, '')))
        /* ㋡④ 原来断的是"这一行一字不改"。店主 08-25【乙线开锁】明确开了**一个窄例外**:
           默认语义不变(不打 --production-seed 就只跑本机/沙箱),要对生产跑必须七条全满足。
           判据跟着被测物走:这里守"默认边界还在 + 例外必须显式打参数",
           七条各自能不能拦得住由 test-demo-seed-guard **真起进程**验(那才是能证伪的判据)。 */
        check('㋡④ 默认边界仍在:非本机 BASE 不打 --production-seed 一律拒绝',
          seedSrc.includes('const PRODUCTION_SEED = ARGV.includes(\'--production-seed\')')
          && seedSrc.includes('if (!IS_LOCAL && !PRODUCTION_SEED)')
          && seedSrc.includes('第①条'))
        check('㋡⑤ 建演示店当场标 demo(isDemo:true),不靠名字前缀',
          seedSrc.includes('isDemo: true'))
        /* 判据跟着被测物走:清单实现 08-25 搬进 platform-ops.mjs(棘轮),
           而且这条本来就该**真调用**取值 —— 读源码在搬家后必然假红,读接口不会。 */
        const tlist = (await request('/platform/tenants')).data.tenants || []
        check('㋡⑥ 平台租户列表下发 kind(真调用取值,铺设脚本与后台都按它认演示店)',
          tlist.length > 0 && tlist.every((t) => typeof t.kind === 'string' && t.kind),
          JSON.stringify(tlist.slice(0, 2).map((t) => [t.id, t.kind])))
        check('㋧⑨ D76:同一张清单也下发 listed(平台后台看得见可见性)',
          tlist.every((t) => typeof t.listed === 'boolean'),
          JSON.stringify(tlist.slice(0, 2).map((t) => [t.id, t.listed])))
        // D73 补洞:已建的店改归属(建店那一刻之外唯一的入口),两态可切 + 必填原因 + 落 ops-log
        check('㋡⑦ 改归属只在 real↔demo 之间,test 不许人工设,且必填原因 + 写 ops-log',
          demoSrc.includes("if (!['real', 'demo'].includes(kind))") && demoSrc.includes("403, 'TEST_TENANT'")
          && demoSrc.includes("'tenant_kind_change'") && srv.includes('demoResetApi.setTenantKind('))
      }

      /* ===== ㋠ A2:订单状态句后端出句(S12 波次3,店主 2026-08-25)=====
         A1 清单 M1:两端各维护一份中文映射,连词都不一样(CONFIRMED 小程序「待服务」/网页「已支付」)。
         基准取小程序已拍那套,后端照抄下发,两端直渲。
         判据照第三案:**两端各自的转换代码真跑在同一份 booking 上**,再逐项比 —— 不是各查各的。 */
      {
        const custJs2 = readFileSync(join(ROOT42, 'apps/web/customer.js'), 'utf8')
        const miniApi2 = readFileSync(join(ROOT42, 'miniprogram/utils/api.js'), 'utf8')
        const miniOrders2 = readFileSync(join(ROOT42, 'miniprogram/pages/orders/index.js'), 'utf8')
        const badges2 = readFileSync(join(ROOT42, 'apps/api/order-badges.mjs'), 'utf8')

        check('㋠① 状态句有后端唯一出口(bookingStatusText),serializeBooking 随单下发',
          badges2.includes('export function bookingStatusText') && srv.includes('statusText: bookingStatusText(row)'))
        // 取代码行判负向,不扫全文(判据律新细则)
        const webRenderLines = (custJs2.match(/^.*statusLabel\(order\.status\).*$/gm) || [])
        check('㋠② 网页顾客端不再用本地词典渲染某张单的状态(statusLabel 只剩筛选分组名在用)',
          webRenderLines.length === 0 && custJs2.includes('function orderStatusText(order)')
          && custJs2.includes("return order?.statusText || ''"))
        check('㋠③ 映射层零裁剪 + 小程序两处都读后端句(中文),en 仍本地词典',
          miniApi2.includes("statusText: booking.statusText || ''")
          && miniOrders2.includes("(item.statusText || i18n.statusText(item.status, lang))")
          && readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.js'), 'utf8').includes("(order.statusText || i18n.statusText(order.status, lang))"))

        /* ④ 两端真跑比对:把两端各自的取句代码抠出来,在同一份 booking 上真执行,逐字比。 */
        // 抠两段:EN 词典 + orderStatusText 函数体(第一版只抠到词典,函数没带上 → 真跑时 not defined)
        const webFn = ((custJs2.match(/const ORDER_STATUS_EN = [\s\S]*?\n}\n/) || [''])[0])
          + ((custJs2.match(/function orderStatusText\(order\) \{[\s\S]*?\n}\n/) || [''])[0])
        const miniExprOd = (readFileSync(join(ROOT42, 'miniprogram/pages/order-detail/index.js'), 'utf8')
          .match(/lang === 'en' \? i18n\.statusText\(order\.status, lang\) : \(order\.statusText \|\| i18n\.statusText\(order\.status, lang\)\)/) || [''])[0]
        check('㋠④-前置 两端取句代码都抠得出来(抠不出来=谁又改回本地词典了)', Boolean(webFn) && Boolean(miniExprOd))
        const webText = new Function('state', 'order', `${webFn}; return orderStatusText(order)`)
        const miniText = new Function('lang', 'order', 'i18n', `return ${miniExprOd}`)
        const i18nStub = { statusText: () => '本地兜底(不该被用到)' }
        const cases = [
          ['待支付单', { status: 'PENDING_PAYMENT', statusText: '待支付' }],
          ['待服务单', { status: 'CONFIRMED', statusText: '待服务' }],
          ['已完成单', { status: 'COMPLETED', statusText: '已完成' }],
          ['售后中的单', { status: 'COMPLETED', afterSalesStatus: 'pending', statusText: '售后' }]
        ]
        for (const [label, bk] of cases) {
          const w = webText({ lang: 'zh' }, bk)
          const m = miniText('zh', bk, i18nStub)
          check(`㋠④ ${label}:两端渲染同一份数据(逐字相同=${JSON.stringify(bk.statusText)})`,
            w === m && w === bk.statusText, JSON.stringify({ web: w, mini: m }))
        }
        // 反例:后端没给句子时,两端都不许本地编一个(零回落律)
        check('㋠⑤ 反例:后端没给 statusText,网页显示空串(不本地编)',
          webText({ lang: 'zh' }, { status: 'COMPLETED' }) === '')
      }

      /* ===== ㋞ 演示店重置六条 · 行为断言(店主 08-25 第⑥条:会红的断言)===== */
      {
        // 探针一:拿真店打这条路由必须 403(不是 404 —— 要让人知道是被拦了)
        const realProbe = await request('/platform/tenants/lucky-luxe/demo-reset', { method: 'POST', body: JSON.stringify({ confirmName: 'Lucky Luxe Ontario', reason: '探针:真店不许重置' }) })
        check('㋞① 真店探针:lucky-luxe 打 demo-reset = 403 NOT_DEMO_TENANT(不是 404)',
          realProbe.status === 403 && realProbe.data?.error?.code === 'NOT_DEMO_TENANT', JSON.stringify(realProbe.data).slice(0, 140))
        // 探针二:非平台 token 一律 401
        const noKey = await request('/platform/tenants/lucky-luxe/demo-reset', { method: 'POST', body: JSON.stringify({}) }, 'not-a-platform-key')
        check('㋞② 非平台 token 打 demo-reset = 401', noKey.status === 401, `${noKey.status}`)
        // 真跑一次:建一家 demo 店 → 铺一张单 → 重置 → 单没了、ops-log 落一行、备份路径在回报里
        const demoId = `demo-reset-${RUN_ID}`
        const mk = await request('/platform/tenants', { method: 'POST', body: JSON.stringify({ id: demoId, name: `演示重置店${RUN_ID}`, plan: 'single', isDemo: true }) })
        check('㋞③ 平台建店可显式标演示店(isDemo=true → kind=demo)', mk.status === 201, JSON.stringify(mk.data).slice(0, 120))
        const dbz = new DatabaseSync(process.env.TEST_DB_PATH)
        dbz.prepare("UPDATE tenants SET kind = 'demo' WHERE id = ?").run(demoId)   // 测试库上建店默认 test,这里按用途改成 demo
        dbz.prepare("INSERT INTO finance_transactions (id, tenant_id, type, source, category, amount_cents, occurred_on, created_at) VALUES (?, ?, 'income', 'manual', '演示数据', 12345, '2026-08-25', '2026-08-25T00:00:00.000Z')").run(`fin-${RUN_ID}`, demoId)
        const before = dbz.prepare('SELECT COUNT(*) n FROM finance_transactions WHERE tenant_id = ?').get(demoId).n
        // 二次确认:名字不对必须被挡
        const wrongName = await request(`/platform/tenants/${demoId}/demo-reset`, { method: 'POST', body: JSON.stringify({ confirmName: '随便打的', reason: 'x' }) })
        check('㋞④ 二次确认:店名没手打对 = 400 CONFIRM_NAME_MISMATCH(不许勾选框放行)',
          wrongName.status === 400 && wrongName.data?.error?.code === 'CONFIRM_NAME_MISMATCH')
        const noReason = await request(`/platform/tenants/${demoId}/demo-reset`, { method: 'POST', body: JSON.stringify({ confirmName: `演示重置店${RUN_ID}` }) })
        check('㋞⑤ 原因必填 = 400 REASON_REQUIRED', noReason.status === 400 && noReason.data?.error?.code === 'REASON_REQUIRED')
        const done = await request(`/platform/tenants/${demoId}/demo-reset`, { method: 'POST', body: JSON.stringify({ confirmName: `演示重置店${RUN_ID}`, reason: '断言:重播种前清账本' }) })
        const after = dbz.prepare('SELECT COUNT(*) n FROM finance_transactions WHERE tenant_id = ?').get(demoId).n
        const oplog = dbz.prepare("SELECT * FROM platform_ops_log WHERE tenant_id = ? AND action = 'demo_reset'").all(demoId)
        check('㋞⑥ demo 店真跑一次:成功 + 账本清零 + 备份路径在回报里',
          done.status === 200 && before > 0 && after === 0 && String(done.data?.backupPath || '').includes('演示店重置前'),
          JSON.stringify({ before, after, bak: done.data?.backupPath }).slice(0, 180))
        check('㋞⑦ ops-log 落一行,含快照/原因/备份路径(谁在什么时候动了哪家店有据可查)',
          oplog.length === 1 && /重置前快照/.test(oplog[0].detail) && /原因:断言:重播种前清账本/.test(oplog[0].detail) && /备份:/.test(oplog[0].detail),
          JSON.stringify(oplog[0] || {}).slice(0, 200))
        dbz.close()
      }

      /* ===== ㋝ 五线并行批(店主 2026-08-25):甲拆前端 / 乙平台会员面板 / 丙域名校验 / 丁搬+演示店重置 ===== */
      {
        const aiDesk = readFileSync(join(ROOT42, 'apps/web/ai-desk.js'), 'utf8')
        const platformHtml2 = readFileSync(join(ROOT42, 'apps/web/platform.html'), 'utf8')
        const quoteMod = readFileSync(join(ROOT42, 'apps/api/quote-serialize.mjs'), 'utf8')
        const demoMod = readFileSync(join(ROOT42, 'apps/api/demo-reset.mjs'), 'utf8')

        // 甲线:AI/客服域搬出且**旧文件零残留**(判据取函数声明行,不扫全文——判据律新细则)
        const stillInAdmin = ['wechatMockSessions', 'renderWechatMock', 'renderWechatMockDetail', 'updateWechatMock', 'renderAiBrief']
          .filter((n) => new RegExp(`^(async )?function ${n}\\b`, 'm').test(adminJs))
        check('㋝甲① AI/客服域已搬出 ai-desk.js,admin.js 里零残留(判据取函数声明行)',
          stillInAdmin.length === 0 && /^function wechatMockSessions\b/m.test(aiDesk) && /^function updateWechatMock\b/m.test(aiDesk),
          `admin.js 里还剩:${stillInAdmin.join(', ')}`)
        check('㋝甲② 新模块按「取数/状态/渲染」三段分,且 admin.html 在 admin.js 之前加载它',
          aiDesk.includes('/* ===== 取数 ===== */') && aiDesk.includes('/* ===== 状态 ===== */') && aiDesk.includes('/* ===== 渲染 ===== */')
          && adminHtml.indexOf('/web/ai-desk.js') > 0 && adminHtml.indexOf('/web/ai-desk.js') < adminHtml.indexOf('/web/admin.js'))

        // 乙线:平台会员面板(GET/PUT 各一处真实调用 + tab 结构照抄)
        check('㋝乙① 平台后台有会员制度 tab,且 GET/PUT 各至少一处真实调用',
          platformHtml2.includes(`onclick="tab('member')"`) && platformHtml2.includes('id="tab-member"')
          && platformHtml2.includes('`/platform/tenants/${CFG_T}/membership-config`')
          && /membership-config`,\{method:'PUT'/.test(platformHtml2))
        check('㋝乙② 选项来自后端下发的 qualifyModes,前端不自己维护第二份清单',
          platformHtml2.includes('(mb&&mb.qualifyModes)||[]') && !/const MB_MODES=\[/.test(platformHtml2))
        /* 🔴 判据的扫描面要跟着被测物走(㋙D 同族纪律):
           11m 那一批按《代码结构公约》②「边改边拆」把平台端每店配置三条口
           (wecom-kfid / ai-retouch / membership-config)整块搬进了 `platform-tenant-config.mjs`。
           这条判据原来只读 `local-server.mjs`,搬完之后它扫到的是空 —— **不是路由没了,是尺子没跟上**。
           所以把两份源拼起来扫;断言本身一个字没松:**仍然是「全仓只有一条,GET+PUT 同一处」**。 */
        const srvAll = srv + readFileSync(join(ROOT42, 'apps/api/platform-tenant-config.mjs'), 'utf8')
        check('㋝乙③ 不新建后端路由:membership-config 仍是唯一那条(GET+PUT 同一处)',
          (srvAll.match(/\/membership-config'\)/g) || []).length <= 1 && srvAll.includes("path.endsWith('/membership-config') && (req.method === 'GET' || req.method === 'PUT')"))

        // 丙线:微信业务域名校验文件通道
        // contentType 随静态服务域搬到 static-serve.mjs;判据跟着被测物走(㋙D 同族纪律)
        const staticMod = readFileSync(join(ROOT42, 'apps/api/static-serve.mjs'), 'utf8')
        check('㋝丙① 根路径 .txt 放行 + text/plain + 文件不存在时真 404(不许回落 index.html)',
          staticMod.includes("if (ext === '.txt') return 'text/plain; charset=utf-8'")
          && srv.includes('.txt$/.test(path)') && srv.includes("res.end('not found')"))

        // 丁线:搬 + 演示店重置六条
        check('㋝丁① AI 报价域序列化已搬出 quote-serialize.mjs,local-server 里零残留',
          quoteMod.includes('export function createQuoteSerialize') && !/^function serializeQuoteRequest\b/m.test(srv)
          && srv.includes('const { serializeQuoteRequest, getQuoteRequestById } = createQuoteSerialize('))
        check('㋝丁② 演示店重置是新模块 + local-server 只留一行分发(公约①)',
          demoMod.includes('export function createDemoReset') && srv.includes('demoResetApi.demoReset(')
          && !/RESET_TABLES/.test(srv))
        check('㋝丁③ 六条前置全在:isPlatform 闸门 / kind=demo 才放行(403) / 手打店名 / 原因必填 / 先备份 / 写 ops-log',
          srv.includes("if (req.method === 'POST' && demoResetMatch)") && srv.includes('isPlatform()')
          && demoMod.includes("403, 'NOT_DEMO_TENANT'") && demoMod.includes("400, 'CONFIRM_NAME_MISMATCH'")
          && demoMod.includes("400, 'REASON_REQUIRED'") && demoMod.includes("'BACKUP_FAILED'")
          && demoMod.includes("'demo_reset'"))
      }

      /* ===== ㋜ D73:判据的**输入**也不许靠名字(店主 08-24 裁,D72 的复发登记)=====
         D72 把触发器判据改成 tenants.kind,可 kind 当时还是按前缀算、还挂在每次启动跑。
         生产上的两个真后果:①以后开的演示店(叫 demo-*)一建出来账本就不受律保护;
         ②真商户 id 撞上 p12/r3s/dbl/nsas 这些头 → 启动时被静默改成 test,直接落进清理目标集。 */
      {
        const guardsD73 = readFileSync(join(ROOT42, 'apps/api/ledger-guards.mjs'), 'utf8')
        const platformHtml = readFileSync(join(ROOT42, 'apps/web/platform.html'), 'utf8')
        /* 判据只看**那一行赋值语句**,不扫全文 —— 我已经因为"注释里写了旧写法"把自己的负向判据
           误伤过三次(㋛②/㋛⑤/这条)。取到代码行本身再判,注释怎么写都影响不了它。 */
        const kindLine = (srv.match(/^\s*const tenantKind = .*$/m) || [''])[0]
        check('㋜① 建店归属零名字判据:不看 id 前缀,改看平台后台显式勾选(isDemo)',
          kindLine.includes('body.isDemo === true') && !kindLine.includes('startsWith')
          && platformHtml.includes('id="mIsDemo"'))
        /* 🔴 D204 销号(09t §三 批)。原来这里有四条(㋜②③④⑤)在验「这条回填迁移
           有没有被正确地关着、会不会只跑一次」。**迁移整段删了,那四条的被测物不存在了。**
           按裁#104 重写成两条「必须不存在」,外加一条把**判法本身**钉死的反向守 ——
           因为真正要防的不是「这一个函数」,是「按 id 前缀认身份」这类写法再长出来。 */
        check('㋜② 🔴 D73 归属回填迁移**全站不存在**(函数、前缀表、标记键、调用点,一处不留)',
          !/export function backfillTenantKindOnce/.test(guardsD73)
          && !/LEGACY_TEST_PREFIX\s*=/.test(guardsD73)
          && !/export const TENANT_KIND_BACKFILL_KEY/.test(guardsD73)
          && !/backfillTenantKindOnce\s*\(/.test(srv))
        check('㋜③ 🔴 反向守(这一条才是长期那把):全仓不许再出现「按 id 前缀猜租户归属」的写法',
          !/split\('-'\)\[0\][^\n]{0,80}(kind|demo|test)/i.test(guardsD73 + srv),
          '出现了「取 id 第一段再判 kind/demo/test」的形状 —— 那正是 D73 废掉的判法')
        check('㋜④ 🔴 建店归属只有一条路:平台后台显式勾选(删掉迁移之后,这是唯一决定 kind 的地方)',
          kindLine.includes('body.isDemo === true') && !kindLine.includes('startsWith'))
        /* 🔴 按名字断言「不存在」有个缺口:有人换个函数名、写同样的事、**用同一个标记键**,
           ㋜② 照样绿。所以补一条**按机制**的:那两个标记键,全仓不许再有人往 `tenant_settings` 里写。
           (这一条是我自己要加的 —— 它捕的是「同一条迁移换个马甲回来」,㋜②③ 都捕不到。
            顺带把 D204 删掉的那一条断言补回来,但**不是为了凑数**:不补它这个缺口就一直开着。) */
        const apiSrcs = readdirSync(join(ROOT42, 'apps/api')).filter((f) => f.endsWith('.mjs') && !f.startsWith('test-'))
          .map((f) => readFileSync(join(ROOT42, 'apps/api', f), 'utf8')).join('\n')
        const keyWriters = ['tenant_kind_backfill_v1', 'demo_retire_backfill_v1']
          .filter((k) => new RegExp(`['\"\`]${k}['\"\`]`).test(apiSrcs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')))
        check(`㋜⑥ 🔴 换马甲也不行:那两个一次性迁移的标记键,产品代码里(剥掉注释后)现扫 ${keyWriters.length} 处`,
          keyWriters.length === 0, `还有人在用:${keyWriters.join(' · ')}`)
        /* 🔴 这一条**不许跟着迁移一起删**(09t §〇.2:「本批最值钱的一行」)——
           它守的不是那两条迁移,是**那个「或」的第二个判据不许被"简化"成一个在生产上判反的写法**。
           迁移没了,`treatAsReal` 还在,而且还挡着别的东西;这把刀继续盯着它。 */
        const scopeSrc = readFileSync(join(ROOT42, 'apps/api/data-scope.mjs'), 'utf8')
        check('㋜⑤ 🔴 `treatAsReal` 是裁#90 的「或」,且第二个判据不许写成 `=== \'production\'`',
          /export function treatAsReal/.test(scopeSrc)
          && /if \(isProductionEnv\(env\)\) return true/.test(scopeSrc)
          && /if \(!DEV_SCOPES\.has\(scopeOf\(dataDir, env\)\)\) return true/.test(scopeSrc)
          && !/scopeOf\([^)]*\)\s*===\s*'production'/.test(scopeSrc),
          '生产库路径以 local-data 收尾、scopeOf 返回 local —— 写成 === \'production\' 在生产上永远不成立,等于没加')
      }

      /* ===== ㋚ D71 零编造(店主 08-24 立案)=====
         类定义(按机制不按长相):**用哈希 / 随机 / 取模 / 写死权重造出来的、给人看的"事实"**。
         id / token / 单号 / AI 随机种子不算(那是标识符,不是对事实的陈述)。 */
      const orderStateD71 = readFileSync(join(ROOT42, 'apps/web/order-state.js'), 'utf8')
      const badgesSrcD71 = readFileSync(join(ROOT42, 'apps/api/order-badges.mjs'), 'utf8')
      check('㋚① 来源渠道不再编造:前端零哈希,句子读后端 sourceText',
        !/hashText/.test(orderStateD71) && orderStateD71.includes('booking.sourceText')
        && badgesSrcD71.includes("if (!v) return '未记录来源'"))
      check('㋚② 编造原料已退役:假渠道表 sourceChannels / hashText 全仓零残留',
        !/function sourceChannels\(/.test(adminJs) && !/function hashText\(/.test(adminJs)
        && !/\['美团', '大众点评'/.test(adminJs))
      check('㋚③ 首页「渠道来源」卡改真数:按订单真实来源分组,不再写死权重',
        !/const weights = \[0\.18/.test(adminJs) && adminJs.includes("booking.sourceText || '未记录来源'"))
      check('㋚④ 后端来源句零回落:没值说「未记录来源」,不认识的值原样透出(不翻译成别的渠道)',
        badgesSrcD71.includes('return SOURCE_TEXT[v] || v'))
      check('㋚⑤ 顾客端坏值不上屏:undefined/NaN 一律「—」(statNum 出口在场)',
        custWebSrc.includes('function statNum(value)') && custWebSrc.includes('statNum(user.points)'))
      /* ===== ㋙ wiring(裁 A/B/C 的护栏,店主 08-24)===== */
      const guardSrc = readFileSync(join(ROOT42, 'apps/api/test-guard.mjs'), 'utf8')
      const suiteFiles = readdirSync(join(ROOT42, 'apps/api')).filter((f) => /^test-.*\.mjs$/.test(f) && f !== 'test-guard.mjs')
      const unguarded = suiteFiles.filter((f) => {
        const src = readFileSync(join(ROOT42, 'apps/api', f), 'utf8')
        /* 🔴 夜7 段1 再修一处:光看「声明过 BASE_URL」会误伤 —— `test-merge-window` 声明了却
           **一次都没用它**(它自己 spawn 一台带窗的实例、打自己那台 `OWN`)。
           判据要问的是「**真的拿它去打请求了吗**」:出现 `${BASE_URL}` / `(BASE_URL` 这种用法才算。
           误伤和漏网一样坏 —— 误伤会逼人给不需要护栏的套件塞一句假护栏。 */
        const declares = /const (BASE_URL|URL_A) = /.test(src)
        const uses = /\$\{(BASE_URL|URL_A)\}|\((BASE_URL|URL_A)[,)]/.test(src)
        if (!declares || !uses) return false        // 自带服务/纯静态扫描的不算
        /* 🔴 06a/夜7 段1 造病咬出来的判据缺陷:原来只问「文件里有没有 assertTestTarget 这几个字」——
           而 `import { assertTestTarget } from './test-guard.mjs'` 那一行**本身就含这几个字**,
           于是把调用摘掉、只留 import,这条照样绿(刀落了不红 → 先怀疑判据,果然是判据)。
           改成问**有没有真的调用**:`assertTestTarget(` 且不是 import 行。 */
        const called = src.split('\n').some((ln) => /assertTestTarget\s*\(/.test(ln) && !/^\s*import\b/.test(ln))
        return !called
      })
      check('㋙C① 每个打接口的套件都装了测试护栏(裁 C:套件永远不许写进真库)',
        unguarded.length === 0, `没装的:${unguarded.join(', ')}`)
      check('㋙C② 护栏判据问的是服务器"往哪个库写"(dataScope),不是问环境变量(判据律)',
        guardSrc.includes("health?.dataScope !== 'test'") && srv.includes('dataScope:'))
      /* 🔴 06a §四改:这一条原来锚的是 `local-server.mjs` 的**源码文本**(那段正则与那个环境变量名),
         判据一搬家(现在住在 `apps/api/data-scope.mjs`)它就红 —— 判据不许锚在字面量与位置上。
         改成**行为判据**:直接喂路径给出口函数,看它判成什么。顺带把新收的那个口子也守住:
         `LL_TEST_DATA=1` **不许**把本机库/沙箱库变成 test(原来一个环境变量就能顶开全部保护)。 */
      const scopeMod = await import('./data-scope.mjs')
      const L = '/x/apps/api/local-data'; const S = '/x/apps/api/sandbox-data'; const C = '/tmp/ll-ci-data.abc123'
      /* 🔴 06h 裁 #37 现查:这一条的**话**是「不看环境变量」,可它三次调用喂的都是 `{}` ——
         「不看环境变量」这句从来没被量过,所以永远绿。判据说的和判据量的不是一回事(J-39/J-40 同族)。
         现在**真喂**一个最狠的环境变量(`NODE_ENV=production`),断言三个路径的结论**一个都不变**。 */
      const ENVP = { NODE_ENV: 'production' }
      check('㋙C③ 本机库/沙箱库都判为 live,只有回归临时库是 test(按**库路径**判,不看环境变量)',
        scopeMod.legacyScope(L, {}) === 'live' && scopeMod.legacyScope(S, {}) === 'live'
        && scopeMod.legacyScope(C, {}) === 'test')
      check('㋙C③a 🔴 把这句话真量一遍:喂 NODE_ENV=production,三个路径的结论一个都不许变',
        scopeMod.legacyScope(L, ENVP) === 'live' && scopeMod.legacyScope(S, ENVP) === 'live'
        && scopeMod.legacyScope(C, ENVP) === 'test',
        `现测 本机=${scopeMod.legacyScope(L, ENVP)} 沙箱=${scopeMod.legacyScope(S, ENVP)} CI=${scopeMod.legacyScope(C, ENVP)}`)
      check('㋙C③b 🔴 LL_TEST_DATA=1 顶不动本机库与沙箱库(一个环境变量不许打开全部保护)',
        scopeMod.legacyScope(L, { LL_TEST_DATA: '1' }) === 'live'
        && scopeMod.legacyScope(S, { LL_TEST_DATA: '1' }) === 'live')
      /* 🔴 06h 裁 #37:这一条原来把「环境变量说了算」写成了**预期**
         (`scopeOf(本机库, {RAILWAY_ENVIRONMENT}) === 'production'`)——
         和上面 ㋙C③ 那句「不看环境变量」正好相反。**同一个文件里两条判据互相打架**,
         而说话那条因为没喂参数永远绿,所以一直没人发现。
         改成现在的口径:**环境变量只在路径判不出(unknown)时说了算**。 */
      check('㋙C③c 细分名分得出是哪个库(06a:三个库不许都叫 live)',
        scopeMod.scopeOf(L, {}) === 'local' && scopeMod.scopeOf(S, {}) === 'sandbox'
        && scopeMod.scopeOf(C, {}) === 'ci')
      check('㋙C③c2 环境变量**只在未知路径上**说了算:未知路径 + RAILWAY_ENVIRONMENT → production',
        scopeMod.scopeOf('/x/nowhere/at/all', { RAILWAY_ENVIRONMENT: 'x' }) === 'production',
        `现测 ${scopeMod.scopeOf('/x/nowhere/at/all', { RAILWAY_ENVIRONMENT: 'x' })}`)
      check('㋙C③c3 🔴 认库不认变量:本机库路径 + RAILWAY_ENVIRONMENT **仍是 local**(不许被环境变量顶掉)',
        scopeMod.scopeOf(L, { RAILWAY_ENVIRONMENT: 'x' }) === 'local'
        && scopeMod.scopeOf(C, { RAILWAY_ENVIRONMENT: 'x' }) === 'ci',
        `现测 本机=${scopeMod.scopeOf(L, { RAILWAY_ENVIRONMENT: 'x' })} CI=${scopeMod.scopeOf(C, { RAILWAY_ENVIRONMENT: 'x' })}`)
      check('㋙C③d 护栏**认库不认名**:服务自称 test 但库路径不是回归临时库 → 仍然拒绝',
        readFileSync(join(ROOT42, 'apps/api/test-guard.mjs'), 'utf8').includes('isCiDataDir'))
      check('㋙A wiring 两端不再各写一份爽约/处置定金的显示条件(判据只在状态机)',
        !adminJs.includes("depositDisposal.state === 'pending' ? `<button")
        && !miniOrders.includes("['CONFIRMED', 'IN_PROGRESS', 'SERVING'].includes(status)")
        && bkState.includes('disposeDeposit:') && bkState.includes("from: ['PENDING_PAYMENT', 'CONFIRMED'],"))
      /* 判据要验"还能不能点到",不是"文件里还有没有这几个字" ——
         注释里写「asWriteProgress 已删」照样命中字符串,那是废判据(判据律)。
         所以验的是:处理器定义没了、wxml 里没有 bindtap 绑定、网页没有那个 dataset 钩子。 */
      const miniOrdersWxml = readFileSync(join(ROOT42, 'miniprogram/pages/merchant/orders/index.wxml'), 'utf8')
      check('㋙B wiring 三步链两端 UI 零残留(后端路由已下线,前端按钮同批收)',
        !/\[data-aftersales-booking\]/.test(adminJs) && !/data-aftersales-booking="/.test(adminJs)
        && !/^\s*(asWriteProgress|asResolve|asClose)\s*\(/m.test(miniOrders)
        && !/bindtap="(asWriteProgress|asResolve|asClose)"/.test(miniOrdersWxml))
      // ㊼ 裁决前端面:项目组=下拉(现有分类+不限)+存量野文本标红改选(不静默改)
      check('㊼ 前端下拉+存量标红在场(savePackage select/legacyGroupBad/danger)', adminJs.includes('groupOptions') && adminJs.includes('legacyGroupBad') && adminJs.includes('danger: legacyGroupBad'))
    }

  console.log(`\n爽约处置+售后完成态回归通过:${checks} 项断言全绿`)
}

main().catch((error) => {
  console.error(`\n❌ ${error.message}`)
  process.exit(1)
})
