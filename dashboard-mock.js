// Mock dashboard preview - run with: node dashboard-mock.js

const colors = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m'
}

const TARGET_LEVERAGE = 10

const STOP_LOSS_MODES = {
  tight:     { initial: 0.5,  trailActivation: 0.25, trailStop: 0.5 },
  moderate:  { initial: 0.75, trailActivation: 0.25, trailStop: 0.5 },
  symmetric: { initial: 1.0,  trailActivation: 0.5,  trailStop: 0.5 },
  none: null
}

const renderDashboard = (data, mockTime = {}) => {
  const { c } = { c: colors }

  const progressBar = (pct, width = 15) => {
    const clamped = Math.min(Math.max(pct, 0), 100)
    const filled = Math.round(clamped / 100 * width)
    return '█'.repeat(filled) + '░'.repeat(width - filled)
  }

  const visualWidth = (str) => str.replace(/\x1b\[[0-9;]*m/g, '').length

  const fmt = (n) => n != null ? '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 }) : '$--'
  const fmtPct = (n) => (n >= 0 ? '+' : '') + n.toFixed(2) + '%'
  const fmtHours = (h) => {
    const hrs = Math.floor(h)
    const mins = Math.round((h - hrs) * 60)
    return `${hrs}h ${mins.toString().padStart(2, '0')}m`
  }

  const width = 50
  const row = (content) => {
    const pad = width - visualWidth(content)
    console.log(`│ ${content}${' '.repeat(Math.max(0, pad))} │`)
  }
  const border = () => '─'.repeat(width + 2)

  console.log(`┌${border()}┐`)

  if (data.side === 'flat') {
    row(`${c.dim}BTC PERP${c.reset}                     Position: ${c.dim}NONE${c.reset}`)
    console.log(`├${border()}┤`)
    row(`BTC: ${c.bold}${fmt(data.current)}${c.reset}`)
    row('')
    const isWeekend = mockTime.isWeekend || false
    const holiday = mockTime.isHoliday || false
    if (data.zone === 'long' && (isWeekend || holiday)) {
      const reason = isWeekend ? 'weekend' : 'holiday'
      row(`${c.yellow}IDLE${c.reset} ${c.dim}– no trading (${reason})${c.reset}`)
    } else if (data.zone === 'long') {
      row(`${c.yellow}IDLE${c.reset} ${c.dim}– missed long entry, waiting for short${c.reset}`)
    } else {
      row(`${c.yellow}IDLE${c.reset} ${c.dim}– missed short entry, waiting for long${c.reset}`)
    }
  } else {
    const sideColor = data.side === 'long' ? c.green : c.red
    const sideStr = data.side.toUpperCase()
    const leverage = `${TARGET_LEVERAGE}x`
    row(`${c.dim}BTC PERP${c.reset}            Position: ${sideColor}${c.bold}${sideStr}${c.reset} ${leverage}`)
    console.log(`├${border()}┤`)

    row(`Entry:   ${fmt(data.entry).padEnd(12)} Current: ${fmt(data.current)}`)

    // Position size
    if (data.positionSize) {
      const sizeBtc = data.positionSize.toFixed(4)
      const notional = (data.positionSize * data.current).toLocaleString('en-US', { maximumFractionDigits: 0 })
      row(`Size:    ${sizeBtc} BTC ($${notional})`)
    }

    const pnlDollar = data.side === 'short'
      ? data.entry - data.current
      : data.current - data.entry
    const pnlColor = data.profitPct >= 0 ? c.green : c.red
    const pnlLine = `${pnlColor}${(pnlDollar >= 0 ? '+' : '-')}${fmt(Math.abs(pnlDollar))} (${fmtPct(data.profitPct)})${c.reset}`
    row(`PnL:     ${pnlLine}`)
    row('')

    // Get stop loss config for this mode
    const slMode = data.stopLossMode || 'none'
    const slConfig = STOP_LOSS_MODES[slMode]

    if (data.trailingActive && data.trailStopPrice) {
      // Trailing stop is active - show trailing info
      const trailPct = slConfig ? slConfig.trailStop : 0.5
      row(`${c.yellow}TRAILING${c.reset} Peak: ${fmt(data.peakPrice)}`)
      row(`Stop:   ${fmt(data.trailStopPrice)} (${trailPct}% from peak)`)
    } else if (slConfig) {
      // Show stop loss progress
      const stopPct = slConfig.initial
      const lossPct = data.profitPct < 0 ? Math.min((Math.abs(data.profitPct) / stopPct) * 100, 100) : 0
      const lossBar = progressBar(lossPct)
      const stopPrice = data.side === 'long'
        ? fmt(data.entry * (1 - stopPct / 100))
        : fmt(data.entry * (1 + stopPct / 100))
      row(`Stop   ${c.red}[${lossBar}]${c.reset} ${stopPrice} (-${stopPct}%)`)

      // Show trail activation threshold
      const trailActivation = slConfig.trailActivation
      const activationPrice = data.side === 'long'
        ? fmt(data.entry * (1 + trailActivation / 100))
        : fmt(data.entry * (1 - trailActivation / 100))
      const activationPct = Math.min((data.profitPct / trailActivation) * 100, 100)
      const activationBar = progressBar(Math.max(activationPct, 0))
      row(`Trail  ${c.cyan}[${activationBar}]${c.reset} ${activationPrice} (+${trailActivation}%)`)
    } else {
      // "none" mode: show profit target progress (1% target)
      const PROFIT_TARGET_PCT = 1.0
      const targetProgress = data.profitPct > 0 ? Math.min((data.profitPct / PROFIT_TARGET_PCT) * 100, 100) : 0
      const targetBar = progressBar(targetProgress)
      const targetPrice = data.side === 'long'
        ? fmt(data.entry * (1 + PROFIT_TARGET_PCT / 100))
        : fmt(data.entry * (1 - PROFIT_TARGET_PCT / 100))
      row(`Target ${c.green}[${targetBar}]${c.reset} ${targetPrice} (+${PROFIT_TARGET_PCT}%)`)
      row(`Stop   ${c.dim}disabled${c.reset}`)
    }
    row('')

    if (data.health !== undefined) {
      const healthPct = (data.health * 100).toFixed(1)
      const liqDistance = ((1 - data.health) * 100).toFixed(1)
      row(`Liq: ${c.dim}~${liqDistance}% away${c.reset}  Health: ${healthPct}%`)
    }
  }

  row('')
  console.log(`├${border()}┤`)

  const zone = data.zone.toUpperCase()
  const zoneColor = data.zone === 'long' ? c.green : c.red
  const hoursUntilFlip = data.zone === 'long' ? data.hoursUntilShort : data.hoursUntilLong
  const nextTime = data.zone === 'long' ? '10:30 AM' : '4:01 PM'
  row(`Zone: ${zoneColor}${zone}${c.reset}  │  Flip in ${fmtHours(hoursUntilFlip)} (${nextTime} ET)`)

  // Stop loss mode info
  const slModeDisplay = data.stopLossMode || 'none'
  const slConfigFooter = STOP_LOSS_MODES[slModeDisplay]
  if (slConfigFooter) {
    row(`Risk: ${c.cyan}${slModeDisplay.toUpperCase()}${c.reset} (${slConfigFooter.initial}% stop, ${slConfigFooter.trailStop}% trail)`)
  } else {
    row(`Risk: ${c.dim}NONE${c.reset} (1% target, no stop)`)
  }

  console.log(`└${border()}┘`)
  console.log(`${c.dim}Updated: 16:45:30 ET${c.reset}`)
}

// ============ MOCK SCENARIOS ============

console.log('\n' + '='.repeat(56))
console.log('  1. FLAT - Long zone (missed entry, waiting for short)')
console.log('='.repeat(56) + '\n')
renderDashboard({
  side: 'flat',
  current: 97500,
  zone: 'long',
  hoursUntilShort: 14.5,
  hoursUntilLong: 6.0,
  stopLossMode: 'tight'
})

console.log('\n' + '='.repeat(56))
console.log('  2. FLAT - Weekend (no trading)')
console.log('='.repeat(56) + '\n')
renderDashboard({
  side: 'flat',
  current: 97500,
  zone: 'long',
  hoursUntilShort: 40.0,
  hoursUntilLong: 48.0,
  stopLossMode: 'tight'
}, { isWeekend: true })

console.log('\n' + '='.repeat(56))
console.log('  3. LONG - In profit, approaching trail activation')
console.log('='.repeat(56) + '\n')
renderDashboard({
  side: 'long',
  entry: 96500,
  current: 96700,
  profitPct: 0.21,
  health: 0.92,
  zone: 'long',
  hoursUntilShort: 14.5,
  hoursUntilLong: 6.0,
  trailingActive: false,
  stopLossMode: 'tight',
  positionSize: 0.0103,
  collateral: 100
})

console.log('\n' + '='.repeat(56))
console.log('  4. LONG - Trailing stop ACTIVE')
console.log('='.repeat(56) + '\n')
renderDashboard({
  side: 'long',
  entry: 96000,
  current: 97800,
  profitPct: 1.88,
  health: 0.95,
  zone: 'long',
  hoursUntilShort: 10.0,
  hoursUntilLong: 6.0,
  trailingActive: true,
  peakPrice: 98100,
  trailStopPrice: 97610,
  stopLossMode: 'tight',
  positionSize: 0.0103,
  collateral: 100
})

console.log('\n' + '='.repeat(56))
console.log('  5. LONG - At loss, approaching stop')
console.log('='.repeat(56) + '\n')
renderDashboard({
  side: 'long',
  entry: 97500,
  current: 97150,
  profitPct: -0.36,
  health: 0.88,
  zone: 'long',
  hoursUntilShort: 14.5,
  hoursUntilLong: 6.0,
  trailingActive: false,
  stopLossMode: 'tight',
  positionSize: 0.0103,
  collateral: 100
})

console.log('\n' + '='.repeat(56))
console.log('  6. SHORT - In profit, trailing active')
console.log('='.repeat(56) + '\n')
renderDashboard({
  side: 'short',
  entry: 97500,
  current: 96200,
  profitPct: 1.33,
  health: 0.91,
  zone: 'short',
  hoursUntilShort: 18.0,
  hoursUntilLong: 3.5,
  trailingActive: true,
  peakPrice: 96000,
  trailStopPrice: 96480,
  stopLossMode: 'moderate',
  positionSize: 0.0103,
  collateral: 100
})

console.log('\n' + '='.repeat(56))
console.log('  7. SHORT - At loss')
console.log('='.repeat(56) + '\n')
renderDashboard({
  side: 'short',
  entry: 96500,
  current: 97100,
  profitPct: -0.62,
  health: 0.87,
  zone: 'short',
  hoursUntilShort: 18.0,
  hoursUntilLong: 3.5,
  trailingActive: false,
  stopLossMode: 'symmetric',
  positionSize: 0.0103,
  collateral: 100
})

console.log('\n' + '='.repeat(56))
console.log('  8. LONG - No stop loss mode')
console.log('='.repeat(56) + '\n')
renderDashboard({
  side: 'long',
  entry: 96500,
  current: 97200,
  profitPct: 0.73,
  health: 0.92,
  zone: 'long',
  hoursUntilShort: 14.5,
  hoursUntilLong: 6.0,
  trailingActive: false,
  stopLossMode: 'none',
  positionSize: 0.0103,
  collateral: 100
})
