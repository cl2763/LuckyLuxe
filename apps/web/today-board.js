/* 订单管理 ·「今天」界面(2026-08-30,店主:「把订单管理的今天界面也做成跟小程序里排单
   那个界面一样」—— 小程序排单(今日台面)屏 = 设计合同)。

   骨(全部与小程序同源,零第二口径):
     · 数据源 = **同一条** GET /admin/schedule-day?date=(小程序 loadDayView 调的就是它);
     · 口径字段全部后端给:块颜色组 group、到店态 arrivalState、售后蓝徽标 afterSalesTag(后端句)、
       休息日 isClosed/specialNote、营业时段 openTime/closeTime;
     · 布局几何与小程序 loadDayView **同构同参**(PX_PER_HOUR=96 → 网页 px;空档 ≥30 分钟才显示;
       网格范围 = 营业时段 ∪ 当天全部预约,营业时段外整点行淡色 —— 店主 08-09 拍的口径,一条不少)。
   ⚠️ 已知分叉登记:这段几何组装小程序端也有一份(pages/merchant/orders loadDayView)——
   与 wxml/wxss 同属「皮」,口径字段都在后端;schedule-day 与 schedule-week 的路由收敛在判定表块 4。

   皮:日期条(‹ 日期 › + 今天/返回今天)· 汇总 pills · 技师列网格(表头 名/角色/忙空)·
   空档块「+ 直接排单」· 订单块(时间/顾客/服务 + 状态点 ●/✓ + 徽标)· 图例两行。
   「待日结」pill 直达财务日结页(小程序是同屏下半块;网页日结住财务页 —— 一次点击到达,动作数同)。 */
window.TodayBoard = (function () {
 function createBoard() {
  let root=null, generation=0
  const PX_PER_HOUR = 48                       // 小程序 96rpx/h ≈ 48px/h,同一比例
  const WK = ['日', '一', '二', '三', '四', '五', '六']
  const toMin = (t) => { const [h, m] = String(t || '0:0').split(':').map(Number); return h * 60 + (m || 0) }
  const pad = (n) => String(n).padStart(2, '0')
  const m2t = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`

  let stateT = { date: '', dv: null, deps: null, free: null }   // free = 空档直排面板 { techId, time, q, hits, userId, name, newName, serviceId }

  async function load(date, deps) {
    const sequence=++generation
    if (deps.weeklyNavigation && stateT.date !== date) {
      // Keep the board footprint while fetching. Old slots must not be actionable for a new date.
      if (root && stateT.dv) root.style.minHeight = root.offsetHeight + 'px'
      stateT.dv = null
      stateT.free = null
      stateT.notesOpen = false
    }
    stateT.deps = deps
    stateT.date = date
    deps.onDateChange?.(date)
    stateT.error = false
    if (deps.weeklyNavigation && !stateT.dv) render()
    const { request, toast } = deps
    try {
      const r = await request(`/admin/schedule-day?date=${date}`)
      /* D97(01t):待写小记数与台面同批拉(既有口 /admin/service-notes/pending) */
      let pendingNotes = []
      try { pendingNotes = (await request(`/admin/service-notes/pending?date=${date}`)).items || [] } catch {}
      if(sequence!==generation)return
      stateT.pendingNotes = pendingNotes
      stateT.dv = assemble(date, r, deps)
    } catch (e) {
      if(sequence!==generation)return
      stateT.dv = null
      stateT.error = true
      toast((e && e.message) || '加载今日台面失败')
    }
    render()
  }

  /* 与小程序 loadDayView 同构:网格范围 = 营业时段 ∪ 预约跨度;空档 ≥30 分才显示 */
  function assemble(date, r, deps) {
    const bizOpen = r.openTime?toMin(r.openTime):1440; const bizClose = r.closeTime?toMin(r.closeTime):0   /* A3 尸清(08-30h):兜底10:00-19:00是死代码 —— 无时段必走未设置墙/休息条,网格不画 */
    let openMin = bizOpen; let closeMin = bizClose
    for (const b of (r.bookings || [])) {
      openMin = Math.min(openMin, toMin(b.startTime))
      closeMin = Math.max(closeMin, toMin(b.endTime))
    }
    openMin = Math.floor(openMin / 60) * 60
    closeMin = Math.ceil(closeMin / 60) * 60
    const gridH = Math.round(Math.max(60, closeMin - openMin) / 60 * PX_PER_HOUR)
    const hours = []
    for (let m = openMin; m < closeMin; m += 60) hours.push({ label: `${pad(Math.floor(m / 60))}:00`, off: m < bizOpen || m >= bizClose })
    const byTech = {}
    ;(r.bookings || []).forEach((b) => { (byTech[b.technicianId] = byTech[b.technicianId] || []).push(b) })
    let freeTotal = 0
    const cols = (r.technicians || []).map((t) => {
      const list = (byTech[t.id] || []).slice().sort((a, b) => toMin(a.startTime) - toMin(b.startTime))
      /* 🔴 D171(店主两次都拍到了):同一技师、时段交叠的单**原来全画在同一列同一层** ——
         「11:30–13:30 箫宴」直接压在「12:00–15:00 罗清和」上,时间与顾客名叠成一团。
         空店时看不出来,数据一灌满每天都会看见。

         改法是台面/日历那套通用做法:**先按重叠成簇,再在簇内分泳道**。
         · 簇 = 时间上连成一片的一组单(前一单还没结束,下一单就开始了);
         · 泳道 = 簇内用「首个空出来的泳道」贪心分配(区间图着色);
         · 每单的宽度 = 1/簇内泳道数,左偏移 = 泳道序号 × 宽度 —— **两两不相交**。
         为什么按簇不按整列:整列按最大泳道数分,会让一天里只有一处重叠的列全都缩成一半宽。 */
      const raw = list.map((b) => {
        const s = toMin(b.startTime); const e = Math.max(s + 20, toMin(b.endTime))
        return { b, s, e }
      })
      /* 分簇:按开始时间排好之后,只要下一单的开始 < 当前簇的最大结束,就还在同一簇 */
      const clusters = []
      for (const it of raw) {
        const cur = clusters[clusters.length - 1]
        if (cur && it.s < cur.end) { cur.items.push(it); cur.end = Math.max(cur.end, it.e) }
        else clusters.push({ items: [it], end: it.e })
      }
      for (const c of clusters) {
        const laneEnds = []               // 每条泳道目前排到几点
        for (const it of c.items) {
          let lane = laneEnds.findIndex((end) => end <= it.s)
          if (lane < 0) { lane = laneEnds.length; laneEnds.push(0) }
          laneEnds[lane] = it.e
          it.lane = lane
        }
        c.lanes = laneEnds.length
        for (const it of c.items) it.lanes = c.lanes
      }
      const blocks = raw.map(({ b, s, e, lane, lanes }) => {
        const state = b.arrivalState || 'pending'
        return {
          id: b.id, cls: `${b.group || 'hand'} ${state}`, state,
          stateGlyph: state === 'active' ? '●' : (state === 'done' ? '✓' : ''),
          top: Math.round((s - openMin) / 60 * PX_PER_HOUR), height: Math.max(20, Math.round((e - s) / 60 * PX_PER_HOUR)),
          /* 百分比宽度:列宽变了也不用重算(判据验的是「包围盒不相交」,不是具体像素) */
          lane: lane || 0, lanes: lanes || 1,
          startTime: b.startTime, endTime: b.endTime,timeLabel:b.timeLabel, customerName: b.customerName, serviceName: b.serviceName,
          isNewCustomer: b.isNewCustomer, isDesignated: b.isDesignated, ownerDirect: b.ownerDirect,
          depositUnpaid: b.depositUnpaid,depositWorkflow:b.depositWorkflow, afterSalesTag: b.afterSalesTag || ''
        }
      })
      // Empty slots are authoritative backend intervals clipped to the technician's shift.
      const frees=(t.freeSlots||[]).map(f=>{const start=toMin(f.startTime),end=toMin(f.endTime);freeTotal+=end-start;return {...f,top:Math.round((start-openMin)/60*PX_PER_HOUR),height:Math.round((end-start)/60*PX_PER_HOUR)}})
      /* 🔴 分栏之后还有一条要管:**列宽**。现测(北京店灌满数据后)一位技师有 6 张交叠单,
         六条泳道挤在 150px 里,每条只剩 20 多像素 —— 不重叠了,但字被压成一条竖线,
         「不重叠」与「看得清」是两件事,只做前一件等于把病换了个长相。
         裁:列宽 = max(150, 泳道数 × 92) —— 每条泳道至少留 92px(装得下「10:00–13:00」+ 一个名字),
         台面本来就横向滚动(`.tb-rin { min-width: max-content }`),宽出来的部分滑得到。 */
      const lanes = Math.max(1, ...blocks.map((b) => b.lanes || 1))
      return { id: t.id, name: t.name, role: t.title || '', busy: t.bookingCount > 0, blocks, frees,
        lanes, width: Math.max(150, lanes * 92) }
    })
    const d = new Date(`${date}T00:00:00`)
    const todayStr = deps.storeToday()
    return {
      date, dateText: `${d.getMonth() + 1}月${d.getDate()}日 周${WK[d.getDay()]}`,
      isToday: date === todayStr,
      hoursUnset: Boolean(r.hoursUnset),   // D84 三态:未设置 ≠ 休息
      isClosed: r.isClosed, specialNote: r.specialNote || '',
      gridH, hours, cols,
      total: r.newBookingCount??(r.bookings || []).length,occupancyTotal:(r.bookings||[]).length,carryoverCount:r.carryoverCount||0, working: (r.technicians||[]).filter(t=>t.isWorking).length,
      freeHours: Math.round(freeTotal / 60 * 10) / 10, activeCount: r.activeCount || 0,
      duty: r.duty || null,  // 31l 值日:开关关=后端整块不下发=零渲染
      backfill: r.backfill || null   // 补录小合同(01v):过去日后端才下发;今天/未来整块不出现
    }
  }

  function render() {
    const mount = root
    if (!mount) return
    const { escapeHtml, pendingCloseCount } = stateT.deps
    const dv = stateT.dv
    const weekly = stateT.deps.weeklyNavigation
    if (!dv) {
      mount.innerHTML = (weekly ? renderWeekControls() : '') + (weekly && stateT.error
        ? '<div class="empty-state">加载台面失败 <button type="button" data-tb-retry>重试</button></div>'
        : '<div class="empty-state">加载中…</div>')
      if (weekly) bindDateNavigation(mount)
      return
    }
    if (weekly) mount.style.minHeight = ''
    mount.innerHTML = `${weekly ? renderWeekControls() : `
      <div class="tb-datebar">
        <button class="tb-nav" data-tb-prev type="button">‹</button>
        <span class="tb-date">${escapeHtml(dv.dateText)}</span>
        <button class="tb-nav" data-tb-next type="button">›</button>
        <button class="tb-today ${dv.isToday ? 'cur' : ''}" data-tb-today type="button">${dv.isToday ? '今天' : '返回今天'}</button>
      </div>`}
      ${dv.hoursUnset && !dv.occupancyTotal ? `
      <div class="tb-setup-wall">
        <strong>还没设置营业时间</strong>
        <p>设置营业时间后,今天台面、排班表和顾客可约时段才会亮起来 —— 没设置不等于休息。</p>
        <button class="primary slim" data-tb-setup type="button">去设置营业时间</button>
      </div>` : dv.isClosed && !dv.occupancyTotal ? `<div class="tb-closed">本日休息${dv.specialNote ? ' · ' + escapeHtml(dv.specialNote) : ''}</div>` : `
      <div class="tb-summary">
        <span class="tb-pill"><span>${weekly && !dv.isToday ? '当日预约' : '今日订单'}</span><b>${dv.total} 单</b></span>${dv.carryoverCount?`<span class="tb-pill">前日延续 ${dv.carryoverCount} 单</span>`:''}
        ${dv.activeCount ? `<span class="tb-pill live"><span>在做</span><b>${dv.activeCount} 人</b></span>` : ''}
        <span class="tb-pill"><span>在岗</span><b>${dv.working} 人</b></span>
        <span class="tb-pill"><span>空档</span><b>${dv.freeHours} h</b></span>
        ${pendingCloseCount ? `<button class="tb-pill hot" data-tb-close type="button"><span>待日结</span><b>${pendingCloseCount}</b></button>` : ''}
        ${(stateT.pendingNotes || []).length ? `<button class="tb-pill warn" data-tb-notes type="button"><span>待写小记</span><b>${stateT.pendingNotes.length}</b></button>` : ''}
      </div>
      ${dv.cols.length ? `
      <div class="tb-grid">
        <div class="tb-left">
          <div class="tb-corner"></div>
          <div class="tb-gutter" style="height:${dv.gridH}px">
            ${dv.hours.map((h) => `<div class="tb-hr ${h.off ? 'off' : ''}">${h.label}</div>`).join('')}
          </div>
        </div>
        <div class="tb-right" data-tb-right>
          <!-- D186:可滚时才出这条提示(挂载后量 scrollWidth 决定),纯装饰不挡点击 -->
          <div class="tb-more" data-tb-more hidden><span>右边还有 ›</span></div>
          <div class="tb-rin" data-tb-rin>
            <div class="tb-heads">
              ${dv.cols.map((c) => `<div class="tb-th" style="width:${c.width}px"><div class="tb-nm">${escapeHtml(c.name)}${dv.duty?.techIds.includes(c.id) ? ' · 值日' : ''}</div><div class="tb-rl">${escapeHtml(c.role)}</div><div class="tb-st ${c.busy ? 'busy' : 'free'}">${c.busy ? '忙' : '空'}</div></div>`).join('')}
            </div>
            <div class="tb-cols" style="height:${dv.gridH}px">
              ${dv.cols.map((col) => `
                <div class="tb-col" style="width:${col.width}px">
                  ${dv.hours.map((h) => `<div class="tb-line ${h.off ? 'off' : ''}"></div>`).join('')}
                  ${col.frees.map((f) => `<button class="tb-blk free" style="top:${f.top}px;height:${f.height}px" data-tb-free="${col.id}" data-time="${f.startTime}" data-end="${f.endTime}" type="button"><span>${escapeHtml((stateT.dv && stateT.dv.backfill && stateT.dv.backfill.label) || '+ 直接排单')}</span></button>`).join('')}
                  ${col.blocks.map((b) => `
                    <button class="tb-blk ${b.cls}${b.lanes > 1 ? ' split' : ''}" style="top:${b.top}px;height:${b.height}px;left:calc(${(b.lane / b.lanes) * 100}% + 4px);width:calc(${100 / b.lanes}% - 8px);right:auto" data-tb-block="${b.id}" data-tb-lane="${b.lane}/${b.lanes}" type="button">
                      <span class="tb-bt">${b.stateGlyph ? `<i class="tb-sdot ${b.state}">${b.stateGlyph}</i>` : ''}${escapeHtml(b.timeLabel||`${b.startTime}–${b.endTime}`)}</span>
                      <span class="tb-bn">${escapeHtml(b.customerName || '')}</span>
                      <span class="tb-bs">${escapeHtml(b.serviceName || '')}</span>
                      <span class="tb-tags">
                        ${b.afterSalesTag ? `<em class="tb-tag as-blue">${escapeHtml(b.afterSalesTag)}</em>`
                          : b.ownerDirect ? '<em class="tb-tag owner">老板排</em>'
                          : b.isDesignated ? '<em class="tb-tag zhi">指定</em>'
                          : b.isNewCustomer ? '<em class="tb-tag xin">新客</em>' : ''}
                        ${b.depositUnpaid ? '<em class="tb-unpaid">'+escapeHtml(b.depositWorkflow?.display?.status||'待核对定金')+'</em>' : ''}
                      </span>
                    </button>`).join('')}
                </div>`).join('')}
            </div>
          </div>
        </div>
      </div>
      <div class="tb-legend top"><span class="tb-legend-hd">图例 · 平时不用看</span>
        <span><i class="lg hand"></i>手部美甲</span><span><i class="lg foot"></i>足部美甲</span>
        <span><i class="lg lash"></i>美睫</span><span><i class="lg care"></i>护理</span><span><i class="lg free"></i>空档·点排</span></div>
      ${dv.duty ? `
      <div class="tb-duty">
        <span class="tb-duty-lab">值日</span>
        ${dv.cols.map((c) => `<button type="button" class="tb-duty-chip ${dv.duty.techIds.includes(c.id) ? 'on' : ''} ${dv.duty.canEdit ? '' : 'ro'}" data-duty-tech="${c.id}" ${dv.duty.canEdit ? '' : 'disabled'}>${escapeHtml(c.name)}</button>`).join('')}
        ${dv.duty.note ? `<span class="subtle">${escapeHtml(dv.duty.note)}</span>` : ''}
        ${dv.duty.backToToday ? `<button type="button" class="tb-duty-back" data-tb-today>${escapeHtml(dv.duty.backToToday.label)}</button>` : ''}
      </div>` : ''}
      <div class="tb-legend">淡色=未到 · <i class="tb-sdot active">●</i>进行中 · <i class="tb-sdot done">✓</i>完成 · ${(stateT.dv && stateT.dv.backfill) ? '点空档=补录(事后补记)' : '点空档=直接排单'}</div>
      ` : '<div class="empty-state">本日无在岗技师</div>'}`}
    `
    if (stateT.free) mount.insertAdjacentHTML('beforeend', renderFreePanel(escapeHtml))
    if (stateT.notesOpen) mount.insertAdjacentHTML('beforeend', `
      <div class="sw-cpnmask" data-tbn-close></div>
      <div class="sw-cpnsheet">
        <div class="sw-ch">待写小记 · ${escapeHtml(stateT.date)}</div>
        ${(stateT.pendingNotes || []).map(function (n) { return `
          <div class="tbn-row"><span>${escapeHtml(n.time)} ${escapeHtml(n.customerName)} · ${escapeHtml(n.serviceName)} · ${escapeHtml(n.technicianName)}</span>
          <button class="ghost slim" data-tbn-write="${escapeHtml(n.bookingId)}" data-uid="${escapeHtml(n.userId)}" data-name="${escapeHtml(n.customerName)}" type="button">写</button></div>` }).join('') || '<p class="subtle">今天没有待写的单。</p>'}
      </div>`)
    bind(mount)
    showMoreHint(mount)
  }

  function renderWeekControls() {
    const { date, deps } = stateT
    const first = shift(date, -((new Date(date).getUTCDay() + 6) % 7))
    const dates = Array.from({length: 7}, (_, i) => shift(first, i))
    const last = dates[6]
    const today = deps.storeToday()
    const monthDay = id => `${Number(id.slice(5, 7))}月${Number(id.slice(8, 10))}日`
    return `<div class="tb-week">
      <div class="tb-week-head">
        <button type="button" data-tb-prev>‹ 上一周</button>
        <strong>${monthDay(first)}–${first.slice(0, 7) === last.slice(0, 7) ? Number(last.slice(8, 10)) + '日' : monthDay(last)}</strong>
        <button type="button" data-tb-next>下一周 ›</button>
      </div>
      <div class="tb-week-days">
        ${dates.map(id => `<button type="button" data-tb-day="${id}" aria-label="${id}" aria-pressed="${id === date}" ${id === today ? 'aria-current="date"' : ''}><span>周${WK[new Date(id).getUTCDay()]}</span><b>${Number(id.slice(8, 10))}</b></button>`).join('')}
      </div>
      <div class="tb-week-tools">
        <strong>${monthDay(date)} 周${WK[new Date(date).getUTCDay()]}</strong>
        <label class="tb-week-pick">选日期<input type="date" value="${date}" aria-label="选日期" data-tb-pick></label>
        <button type="button" data-tb-today>回今天</button>
      </div>
    </div>`
  }

  /* D186:可滚才提示。**量出来再决定**,不硬写 —— 技师少的时候一屏就装得下,
     那时候摆一条「右边还有」是骗人。 */
  function showMoreHint(mount) {
    const box = mount.querySelector('[data-tb-right]')
    const hint = mount.querySelector('[data-tb-more]')
    if (!box || !hint) return
    const more = box.scrollWidth - box.clientWidth > 4
    hint.hidden = !more
    /* 滑到底就把提示收起来(还剩一点点也不提示 —— 那条渐变会压住最后一张卡的字) */
    box.addEventListener('scroll', () => {
      hint.hidden = box.scrollWidth - box.clientWidth - box.scrollLeft <= 4
    })
  }

  /* 空档「+ 直接排单」= 小程序 tapFree 的直排面板同功能(死口清剿三.1:不再指小程序)。
     同一条后端路由 POST /admin/bookings/direct;技师与时间就是点的那个空档。 */
  function calcEnd(time, dur) {
    if (!/^\d{1,2}:\d{2}$/.test(time || '')) return ''
    const mm = Number(time.slice(0, 2)) * 60 + Number(time.slice(3)) + (dur || 120)
    return String(Math.floor(mm / 60)).padStart(2, '0') + ':' + String(mm % 60).padStart(2, '0')
  }

  function renderFreePanel(escapeHtml) {
    const f = stateT.free
    /* 补录小合同(01v 合同三):落哪天由后端判、那句话也由后端出 —— 这里只显示,不算不拼 */
    const bf = (stateT.dv && stateT.dv.backfill) || null
    stateT._catsView = (function () {
      const mains = (stateT._services || []).filter(function (i) { return (i.itemKind || 'main') === 'main' })
      const cats = (stateT._cats || []).filter(function (c) { return mains.some(function (m) { return (m.categoryId || '') === c.id }) })
      if (mains.some(function (m) { return !m.categoryId })) cats.push({ id: '', name: '未分类' })
      return cats
    })()
    const tech = (stateT.dv.cols.find(function (c) { return c.id === f.techId }) || {})
    const services = (stateT._services || []).filter(function (i) { return (i.itemKind || 'main') === 'main' })
    return `
      <div class="sw-cpnmask" data-tbf-close></div>
      <div class="sw-cpnsheet">
        <div class="sw-ch">${escapeHtml(bf ? '补录' : '直接排单')} · ${escapeHtml(tech.name || '')} · ${escapeHtml(stateT.date)} ${escapeHtml(f.time)}</div>
        ${bf ? `<p class="tbf-bf">${escapeHtml(bf.hint)}</p><p class="tbf-bf note">${escapeHtml(bf.note)}</p>` : ''}
        <div class="sw-sec">起始时间(可改,限 ${escapeHtml(f.time)}–${escapeHtml(f.end || "收班")} 空档内)</div>
        <input class="sw-in" type="time" data-tbf-time value="${escapeHtml(f.timeSel || f.time)}" min="${escapeHtml(f.time)}" ${f.end ? `max="${escapeHtml(f.end)}"` : ""}>
        <div class="sw-sec">顾客(搜现有,或直接填新客姓名)</div>
        <input class="sw-in full" data-tbf-q placeholder="搜姓名 / 手机号,或直接填新客姓名" value="${escapeHtml(f.q || '')}">
        ${f.userId ? `<p class="subtle">已选：${escapeHtml(f.name || f.q)} · ${escapeHtml(f.phoneMasked || '未留联系方式')} <button class="ghost slim" data-tbf-clear type="button">重新选择</button>` : `<label class="sw-sec">联系方式 <span class="subtle">选填</span><input class="sw-in full" type="tel" maxlength="32" data-tbf-phone placeholder="知道联系方式可填写，也可以留空" value="${escapeHtml(f.phone || '')}"></label>`}
        ${(f.hits || []).map(function (h) { return `<button class="sw-cpn ${f.userId === h.id ? 'on' : ''}" data-tbf-pick="${escapeHtml(h.id)}" data-name="${escapeHtml(h.displayName)}" type="button"><span class="l"><span class="n">${escapeHtml(h.displayName)}</span><span class="s">${escapeHtml(h.phoneMasked || '')}</span></span></button>` }).join('')}
        ${f.userId ? `<p class="sw-grppicked">已选:${escapeHtml(f.name)}(再点搜索结果可换)</p>` : (f.q ? `<p class="sw-hint-line">没选中现有顾客时,「${escapeHtml(f.q)}」将按**新客**建档排单</p>` : '')}
        <div class="sw-sec">服务项目(大类 → 小类,与结算目录同源)</div>
        <div class="sw-chiprow">
          ${(stateT._catsView || []).map(function (c) { return `<button class="sw-chip cat ${f.catId === c.id ? 'on' : ''}" data-tbf-cat="${escapeHtml(c.id)}" type="button">${escapeHtml(c.name)}</button>` }).join('')}
        </div>
        <div class="sw-chiprow">
          ${services.filter(function (i) { return (i.categoryId || '') === f.catId }).map(function (i) { return `<button class="sw-chip ${f.serviceId === i.id ? 'on' : ''}" data-tbf-svc="${escapeHtml(i.id)}" type="button">${escapeHtml(i.nameZh || i.name)}</button>` }).join('')}
        </div>
        <div class="sw-sec">时长 ${f.durationMin} 分钟 · 预计结束 ${escapeHtml(calcEnd(f.timeSel || f.time, f.durationMin))}
          <button class="ghost slim" data-tbf-dur="-30" type="button">−30</button>
          <button class="ghost slim" data-tbf-dur="30" type="button">+30</button>
          <button class="ghost slim" data-tbf-dur="0" type="button">标准</button></div>
        <label class="sw-sec dep"><input type="checkbox" data-tbf-dep ${f.deposit ? 'checked' : ''}> 已收定金(走「标记已收定金」同一动作;现场即时单通常不收)</label>
        <button class="sw-cta" data-tbf-submit type="button">${escapeHtml(bf ? `补录到 ${f.timeSel || f.time}` : `排进 ${f.timeSel || f.time} 这个空档`)}</button>
      </div>`
  }

  function bindDateNavigation(mount) {
    const deps = stateT.deps
    const step = deps.weeklyNavigation ? 7 : 1
    mount.querySelector('[data-tb-prev]')?.addEventListener('click', function () { load(shift(stateT.date, -step), deps) })
    mount.querySelector('[data-tb-next]')?.addEventListener('click', function () { load(shift(stateT.date, step), deps) })
    mount.querySelectorAll('[data-tb-today]').forEach(button => button.addEventListener('click', () => load(deps.storeToday(), deps)))
    mount.querySelector('[data-tb-retry]')?.addEventListener('click', () => load(stateT.date, deps))
    mount.querySelectorAll('[data-tb-day]').forEach(button => button.addEventListener('click', () => load(button.dataset.tbDay, deps)))
    const picker = mount.querySelector('[data-tb-pick]')
    picker?.addEventListener('click', () => { try { picker.showPicker?.() } catch {} })
    picker?.addEventListener('change', () => { if (/^\d{4}-\d{2}-\d{2}$/.test(picker.value)) load(picker.value, deps) })
  }

  function bind(mount) {
    const deps = stateT.deps
    bindDateNavigation(mount)
    mount.querySelector('[data-tb-close]')?.addEventListener('click', function () { deps.goDailyClose() })
    mount.querySelector('[data-tb-notes]')?.addEventListener('click', function () { stateT.notesOpen = true; render() })
    mount.querySelector('[data-tbn-close]')?.addEventListener('click', function () { stateT.notesOpen = false; render() })
    mount.querySelectorAll('[data-tbn-write]').forEach(function (el) {
      el.addEventListener('click', function () {
        stateT.notesOpen = false; render()
        if (window.ServiceNoteModal) window.ServiceNoteModal.open(el.dataset.uid, el.dataset.name || '顾客', stateT.deps, el.dataset.tbnWrite)
      })
    })
    mount.querySelector('[data-tb-setup]')?.addEventListener('click', function () { deps.goHoursSetup() })
    mount.querySelectorAll('[data-tb-block]').forEach(function (el) {
      /* 点块 = 打开该单(与小程序 tapBlock 出操作面板同一动作数:1 下)——
         去结算按钮仍在展开的订单卡上原位(后端 settleAction 出,店主刚学会的那个位置) */
      el.addEventListener('click', function () { deps.openBooking(el.dataset.tbBlock) })
    })
    mount.querySelectorAll('[data-duty-tech]:not([disabled])').forEach(function (el) {
      el.addEventListener('click', async function () {
        if (el.disabled) return
        const on = !el.classList.contains('on')
        el.disabled = true
        try {
          await deps.request('/admin/duty/mark', { method: 'POST', body: JSON.stringify({ date: stateT.date, technicianId: el.dataset.dutyTech, on }) })
          await load(stateT.date, deps)
          deps.toast(on ? '已安排值日并发送站内提醒' : '已取消值日')
        } catch (e2) { deps.toast((e2 && e2.message) || '值日保存失败') }
        finally { el.disabled = false }
      })
    })
    mount.querySelectorAll('[data-tb-free]').forEach(function (el) {
      el.addEventListener('click', function () { deps.onFreeSlot(el.dataset.tbFree, el.dataset.time, stateT.date, el.dataset.end) })
    })
    mount.querySelector('[data-tbf-close]')?.addEventListener('click', function () { stateT.free = null; render() })
    mount.querySelector('[data-tbf-time]')?.addEventListener('change', function (e2) {
      const f = stateT.free
      const v = e2.target.value
      if (v < f.time || (f.end && v >= f.end)) { deps.toast('起始时间要在 ' + f.time + '\u2013' + (f.end || '收班') + ' 这个空档内'); e2.target.value = f.timeSel; return }
      f.timeSel = v; render()
    })
    mount.querySelector('[data-tbf-q]')?.addEventListener('input', function (e2) {
      const f = stateT.free
      f.q = e2.target.value; f.userId = ''; f.phoneMasked = ''; f.hits = []
      clearTimeout(stateT._ft)
      stateT._ft = setTimeout(async function () {
        const q = f.q.trim()
        if (!q) { f.hits = []; render(); return }
        const r = await deps.request(`/admin/customers?q=${encodeURIComponent(q)}`).catch(function () { return { customers: [] } })
        if (stateT.free !== f || f.q.trim() !== q || f.userId) return
        f.hits = (r.customers || []).slice(0, 5).map(function (c) { return { id: c.id, displayName: c.displayName, phoneMasked: c.phoneMasked || String(c.phone || '').replace(/(.{3}).*(.{4})/, '$1****$2') } })
        render()
        const box = mount.ownerDocument.querySelector('[data-tbf-q]')
        if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length) }
      }, 300)
    })
    mount.querySelectorAll('[data-tbf-pick]').forEach(function (el) {
      el.addEventListener('click', function () { stateT.free.userId = el.dataset.tbfPick; stateT.free.name = el.dataset.name; stateT.free.q = el.dataset.name; stateT.free.phoneMasked = (stateT.free.hits || []).find(h => h.id === el.dataset.tbfPick)?.phoneMasked || ''; stateT.free.hits = []; stateT.free.phone = ''; render() })
    })
    mount.querySelector('[data-tbf-phone]')?.addEventListener('input', e => { stateT.free.phone = e.target.value })
    mount.querySelector('[data-tbf-clear]')?.addEventListener('click', () => { Object.assign(stateT.free, {userId:'',name:'',q:'',phone:'',phoneMasked:'',hits:[]}); render() })
    mount.querySelectorAll('[data-tbf-cat]').forEach(function (el) {
      el.addEventListener('click', function () {
        const f = stateT.free
        f.catId = el.dataset.tbfCat
        const first = (stateT._services || []).filter(function (i) { return (i.itemKind || 'main') === 'main' && (i.categoryId || '') === f.catId })[0] || {}
        f.serviceId = first.id || ''
        f.durationMin = first.baseDurationMin || 120
        render()
      })
    })
    mount.querySelectorAll('[data-tbf-dur]').forEach(function (el) {
      el.addEventListener('click', function () {
        const f = stateT.free
        const d = Number(el.dataset.tbfDur)
        if (d === 0) {
          const cur = (stateT._services || []).find(function (i) { return i.id === f.serviceId }) || {}
          f.durationMin = cur.baseDurationMin || 120
        } else f.durationMin = Math.min(360, Math.max(30, f.durationMin + d))
        render()
      })
    })
    mount.querySelector('[data-tbf-dep]')?.addEventListener('change', function (e2) { stateT.free.deposit = e2.target.checked })
    mount.querySelectorAll('[data-tbf-svc]').forEach(function (el) {
      el.addEventListener('click', function () {
        const f = stateT.free
        f.serviceId = el.dataset.tbfSvc
        const cur = (stateT._services || []).find(function (i) { return i.id === f.serviceId }) || {}
        f.durationMin = cur.baseDurationMin || 120
        render()
      })
    })
    mount.querySelector('[data-tbf-submit]')?.addEventListener('click', async function () {
      const f = stateT.free
      if (!f.serviceId) { deps.toast('先选服务项目'); return }
      if (!f.userId && !f.q.trim()) { deps.toast('选一位顾客,或填新客姓名'); return }
      if (f.busy) return   // D88:双击双 POST 拦(第一发在途时第二发不出手)
      f.busy = true
      try {
        const body = { serviceId: f.serviceId, technicianId: f.techId, date: stateT.date, time: f.timeSel || f.time, durationMin: f.durationMin, depositPaid: f.deposit === true }
        if (stateT.dv && stateT.dv.backfill) body.backfill = true   // 合同一:过去日走补录口(同一条路由)
        if (f.userId) body.userId = f.userId
        else { body.newCustomerName = f.q.trim(); body.phone = (f.phone || '').trim() }
        const created = await deps.request('/admin/bookings/direct', { method: 'POST', body: JSON.stringify(body) })
        f.busy = false
        stateT.free = null
        const newId = created && created.booking && created.booking.id
        /* D96 二段(01u 裁④「排完自动跟去」):先回灌全局缓存,再切到该单所在日期并展开高亮 ——
           复用既有跳转链 jumpToBooking(与「去结算」跳转同一形制),不另造一套。 */
        if (newId && deps.refreshBookings && deps.followBooking) {
          deps.toast('已排进 —— 已跳到这一单')
          deps.refreshBookings().then(function () { deps.followBooking(newId) })
        } else {
          deps.toast('已排进空档 —— 点这个块可去结算')
          if (deps.refreshBookings) deps.refreshBookings()
          load(stateT.date, deps)
        }
      } catch (e2) { f.busy = false; deps.toast((e2 && e2.message) || '排单失败') }
    })
  }

  function shift(date, days) {
    const d = new Date(`${date}T12:00:00Z`)
    d.setUTCDate(d.getUTCDate() + days)
    return d.toISOString().slice(0, 10)
  }

  /* 接线收在模块里(棘轮:admin.js 只留 4 行转发):容器 + 缺省 deps 一次装配。
     「待日结」不重复出 pill —— 订单页顶的直达条(dcJumpBar)本来就在;空档点排=本端直排面板(renderFreePanel)。 */
  function mountInto(listEl, deps) {
    listEl.innerHTML = '<div class="today-board"></div>'
    root=listEl.firstElementChild
    load(deps.initialDate || deps.storeToday(), Object.assign({
      pendingCloseCount: 0,
      goHoursSetup: function () {
        const btn = [].slice.call(document.querySelectorAll('button')).find(function (x) { return x.dataset.adminPage === 'storeSettings' || x.textContent.trim() === '门店设置' })
        if (btn) btn.click()
      },
      goDailyClose: function () { document.querySelector('#dcJumpGo')?.click() },
      onFreeSlot: async function (techId, time, _date, end) {
        /* D95(01t):与小程序 tapFree 同源同粒度 —— 大类→小类两级 + 服务时长定结束时间 */
        if (!stateT._services) {
          const rr = await Promise.all([
            deps.request('/admin/pricing/items').catch(function () { return { items: [] } }),
            deps.request('/admin/pricing/categories').catch(function () { return { categories: [] } })
          ])
          stateT._services = (rr[0].items || []).filter(function (i) { return i.isActive !== false })
          stateT._cats = (rr[1].categories || []).filter(function (c) { return c.isBookable !== false })
        }
        if (_date !== stateT.date || !stateT.dv || !root.isConnected) return
        const mains = stateT._services.filter(function (i) { return (i.itemKind || 'main') === 'main' })
        const catIds = stateT._cats.filter(function (c) { return mains.some(function (m) { return (m.categoryId || '') === c.id }) })
        if (mains.some(function (m) { return !m.categoryId })) catIds.push({ id: '', name: '未分类' })
        const cat0 = (catIds[0] || { id: '' }).id
        const svc0 = mains.find(function (m) { return (m.categoryId || '') === cat0 }) || {}
        const dur0 = svc0.baseDurationMin || 120
        stateT.free = { techId, time, end: end || '', timeSel: time, q: '', hits: [], userId: '', name: '',
          catId: cat0, serviceId: svc0.id || '', durationMin: dur0, deposit: false }
        render()
      }
    }, deps))
  }

  return { load, render, mountInto }
 }
 return { mountInto(listEl,deps){const board=createBoard();board.mountInto(listEl,deps);return board} }
})()

// Resolve against the latest merchant bookings before navigating from either board.
async function openBoardBooking(id) {
  try {
    const tenant = owner.tenantId
    const result = await request('/admin/bookings')
    if (tenant !== owner.tenantId) return
    owner.bookings = result.bookings || []
    if (!owner.bookings.some(booking => booking.id === id)) {
      toast('预约已不可用，请刷新')
      return
    }
    owner.bookingSearch = ''
    jumpToBooking(id)
  } catch {
    toast('预约详情加载失败，请重试')
  }
}
