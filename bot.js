import 'dotenv/config'
import { readFileSync, writeFileSync, existsSync } from 'fs'
import { createInterface } from 'readline'
import cron from 'node-cron'
import { DateTime } from 'luxon'
import { createNadoClient, packOrderAppendix } from '@nadohq/client'
import { createWalletClient, createPublicClient, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { ink } from 'viem/chains'

const tz = 'America/New_York'
const ZONE_CONFIG_FILE = '.zone-config.json'

const loadZoneConfig = () => {
  try {
    if (existsSync(ZONE_CONFIG_FILE)) {
      return JSON.parse(readFileSync(ZONE_CONFIG_FILE, 'utf8'))
    }
  } catch (err) {
    console.error('Failed to load zone config:', err.message)
  }
  return null
}

const zoneConfig = loadZoneConfig()
const flipToShortTime = zoneConfig?.flipToShortTime || '29 9 * * 1-5'
const flipToLongTime = zoneConfig?.flipToLongTime || '1 16 * * 1-5'

const BTC_PERP_PRODUCT_ID = 2
const QUOTE_PRODUCT_ID = 0
const TARGET_LEVERAGE = 10
const SIZE_INCREMENT_X18 = 50000000000000n
const POLL_INTERVAL = 30000

// Stop loss modes: initial stop, trailing activation threshold, trailing distance
const STOP_LOSS_MODES = {
  tight:     { initial: 0.5,  trailActivation: 0.25, trailStop: 0.5 },
  moderate:  { initial: 0.75, trailActivation: 0.25, trailStop: 0.5 },
  symmetric: { initial: 1.0,  trailActivation: 0.5,  trailStop: 0.5 },
  none: null
}

// Parse CLI arguments
const stopLossArg = process.argv.find(a => a.startsWith('--stop-loss='))
const cliStopLossMode = stopLossArg ? stopLossArg.split('=')[1] : null

const STATE_FILE = '.bot-state.json'
const MARKET_DATA_FILE = '.market-data.json'
const MORNING_RANGE = { start: 7, end: 11 }
const EVENING_RANGE = { start: 14, end: 18 }

const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  bold: '\x1b[1m',
  dim: '\x1b[2m'
}

const holidays = new Set([
  '2025-12-25',
  '2026-01-01',
  '2026-01-19',
  '2026-02-16',
  '2026-04-03',
  '2026-05-25',
  '2026-06-19',
  '2026-07-06',
  '2026-09-07',
  '2026-11-26',
  '2026-12-25'
])

// Interactive stop loss mode selection
const promptStopLossMode = () => {
  return new Promise((resolve) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout
    })

    // Overview
    console.log('')
    console.log('┌────────────────────────────────────────────────────────────┐')
    console.log('│  BTC 9-to-5 Trading Bot                                    │')
    console.log('├────────────────────────────────────────────────────────────┤')
    console.log('│                                                            │')
    console.log(`│  Leverage: ${TARGET_LEVERAGE}x                                             │`)
    console.log(`│  Note: all %s are BTC price moves (x${TARGET_LEVERAGE} for PnL impact)     │`)
    console.log('│                                                            │')
    console.log('│  Strategy:                                                 │')
    console.log('│  • SHORT during US market hours (9:30 AM - 4 PM ET)        │')
    console.log('│  • LONG overnight (4 PM - 9:30 AM ET)                      │')
    console.log('│  • NO POSITION on weekends and holidays                    │')
    console.log('│                                                            │')
    console.log('│  Exits:                                                    │')
    console.log('│  • Zone flip: position always closes when zone changes     │')
    console.log('│                                                            │')
    console.log('│  With Stop Loss (tight/moderate/symmetric):                │')
    console.log('│  • Stop loss at 0.5%, 0.75%, or 1% against you             │')
    console.log('│  • Trailing: activates at +0.25% profit, tracks peak,      │')
    console.log('│    exits on 0.5% pullback from peak                        │')
    console.log('│                                                            │')
    console.log('│  With "None":                                              │')
    console.log('│  • No stop loss (can ride losses to zone flip)             │')
    console.log('│  • Takes profit at +1%                                     │')
    console.log('│                                                            │')
    console.log('│  Note: slippage/gaps may cause fills beyond stop levels    │')
    console.log('│                                                            │')
    console.log('└────────────────────────────────────────────────────────────┘')

    // Stop loss selection
    console.log('')
    console.log('┌────────────────────────────────────────────────────────────┐')
    console.log('│  Risk Mode                                                 │')
    console.log('├────────────────────────────────────────────────────────────┤')
    console.log('│  1. Tight     - 0.5% stop + trailing (recommended)         │')
    console.log('│  2. Moderate  - 0.75% stop + trailing                      │')
    console.log('│  3. Symmetric - 1% stop + trailing                         │')
    console.log('│  4. None      - 1% profit target, no stop loss             │')
    console.log('└────────────────────────────────────────────────────────────┘')
    console.log('')

    rl.question('Select [1-4]: ', (answer) => {
      rl.close()
      const modes = ['tight', 'moderate', 'symmetric', 'none']
      const idx = parseInt(answer) - 1
      if (idx >= 0 && idx < modes.length) {
        resolve(modes[idx])
      } else {
        console.log('Invalid selection, defaulting to tight')
        resolve('tight')
      }
    })
  })
}

// Determine stop loss mode from CLI or prompt (always prompts unless CLI arg provided)
const getStopLossMode = async () => {
  // 1. Check CLI argument
  if (cliStopLossMode && STOP_LOSS_MODES[cliStopLossMode] !== undefined) {
    console.log(`Using stop loss mode from CLI: ${cliStopLossMode}`)
    return cliStopLossMode
  }

  // 2. Prompt user
  return await promptStopLossMode()
}

const loadState = () => {
  try {
    if (existsSync(STATE_FILE)) {
      const data = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
      return {
        ...data,
        processing: false,
        inTpZone: data.inTpZone || false,
        tpZonePeakPrice: data.tpZonePeakPrice || null,
        trailingActive: data.trailingActive || false,
        peakPrice: data.peakPrice || null
      }
    }
  } catch (err) {
    console.error('Failed to load state:', err.message)
  }
  return {
    entryPrice: null,
    zone: 'long',
    processing: false,
    inTpZone: false,
    tpZonePeakPrice: null,
    trailingActive: false,
    peakPrice: null
  }
}

const saveState = () => {
  const { processing, stopLossMode, ...persistedState } = state
  writeFileSync(STATE_FILE, JSON.stringify(persistedState, null, 2))
}

const loadMarketData = () => {
  try {
    if (existsSync(MARKET_DATA_FILE)) {
      return JSON.parse(readFileSync(MARKET_DATA_FILE, 'utf8'))
    }
  } catch (err) {}
  return { snapshots: [] }
}

const saveMarketData = (data) => {
  writeFileSync(MARKET_DATA_FILE, JSON.stringify(data, null, 2))
}

const saveZoneConfig = (config) => {
  writeFileSync(ZONE_CONFIG_FILE, JSON.stringify(config, null, 2))
  log('zone-config', { short: config.flipToShortReadable, long: config.flipToLongReadable })
}

let state = loadState()

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const runWithRetry = async (fn, attempts = 3, delayMs = 2000) => {
  let lastError
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn()
    } catch (err) {
      lastError = err
      console.error(`Attempt ${i + 1} failed:`, err.message)
      if (i < attempts - 1) await sleep(delayMs)
    }
  }
  throw lastError
}

const isHoliday = () => {
  const now = DateTime.now().setZone(tz)
  return holidays.has(now.toISODate())
}

const getZone = () => {
  const now = DateTime.now().setZone(tz)
  const hour = now.hour
  const minute = now.minute
  const dayOfWeek = now.weekday

  if (dayOfWeek >= 6 || isHoliday()) return 'long'

  const afterOpen = hour > 9 || (hour === 9 && minute >= 29)
  const beforeClose = hour < 16 || (hour === 16 && minute < 1)

  return (afterOpen && beforeClose) ? 'short' : 'long'
}

const getHoursUntilShortZone = () => {
  const now = DateTime.now().setZone(tz)

  const config = loadZoneConfig()
  const shortCron = config?.flipToShortTime || '29 9 * * 1-5'
  const [minute, hour] = shortCron.split(' ').map(Number)

  let nextShort = now.set({ hour, minute, second: 0, millisecond: 0 })

  if (nextShort <= now) {
    nextShort = nextShort.plus({ days: 1 })
  }

  while (nextShort.weekday >= 6 || holidays.has(nextShort.toISODate())) {
    nextShort = nextShort.plus({ days: 1 })
  }

  return nextShort.diff(now, 'hours').hours
}

const getHoursUntilLongZone = () => {
  const now = DateTime.now().setZone(tz)

  const config = loadZoneConfig()
  const longCron = config?.flipToLongTime || '1 16 * * 1-5'
  const [minute, hour] = longCron.split(' ').map(Number)

  let nextLong = now.set({ hour, minute, second: 0, millisecond: 0 })

  if (nextLong <= now) {
    nextLong = nextLong.plus({ days: 1 })
  }

  while (nextLong.weekday >= 6 || holidays.has(nextLong.toISODate())) {
    nextLong = nextLong.plus({ days: 1 })
  }

  return nextLong.diff(now, 'hours').hours
}

const log = (kind, details) => {
  const now = DateTime.now().setZone(tz).toISO()
  console.log(`${now} ${kind}`, details)
}

const renderDashboard = (data) => {
  const { c } = { c: colors }

  const progressBar = (pct, width = 20) => {
    const clamped = Math.min(Math.max(pct, 0), 100)
    const filled = Math.round(clamped / 100 * width)
    return '█'.repeat(filled) + '░'.repeat(width - filled)
  }

  // Strip ANSI codes to get visual width
  const visualWidth = (str) => str.replace(/\x1b\[[0-9;]*m/g, '').length

  const fmt = (n) => n != null ? '$' + n.toLocaleString('en-US', { maximumFractionDigits: 0 }) : '$--'
  const fmtPct = (n) => (n >= 0 ? '+' : '') + n.toFixed(2) + '%'
  const fmtHours = (h) => {
    const hrs = Math.floor(h)
    const mins = Math.round((h - hrs) * 60)
    return `${hrs}h ${mins.toString().padStart(2, '0')}m`
  }

  // Clear screen and move cursor to top
  console.clear()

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
    // Show bot intent
    const now = DateTime.now().setZone(tz)
    const isWeekend = now.weekday >= 6
    const holiday = isHoliday()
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
      const lossBar = progressBar(lossPct, 15)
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
      const activationBar = progressBar(Math.max(activationPct, 0), 15)
      row(`Trail  ${c.cyan}[${activationBar}]${c.reset} ${activationPrice} (+${trailActivation}%)`)
    } else {
      // "none" mode: show profit target progress (1% target)
      const PROFIT_TARGET_PCT = 1.0
      const targetProgress = data.profitPct > 0 ? Math.min((data.profitPct / PROFIT_TARGET_PCT) * 100, 100) : 0
      const targetBar = progressBar(targetProgress, 15)
      const targetPrice = data.side === 'long'
        ? fmt(data.entry * (1 + PROFIT_TARGET_PCT / 100))
        : fmt(data.entry * (1 - PROFIT_TARGET_PCT / 100))
      row(`Target ${c.green}[${targetBar}]${c.reset} ${targetPrice} (+${PROFIT_TARGET_PCT}%)`)
      row(`Stop   ${c.dim}disabled${c.reset}`)
    }
    row('')

    // Liquidation info
    if (data.health !== undefined) {
      const healthPct = (data.health * 100).toFixed(1)
      const liqDistance = ((1 - data.health) * 100).toFixed(1)
      row(`Liq: ${c.dim}~${liqDistance}% away${c.reset}  Health: ${healthPct}%`)
    }
  }

  row('')
  console.log(`├${border()}┤`)

  // Zone info
  const zone = data.zone.toUpperCase()
  const zoneColor = data.zone === 'long' ? c.green : c.red
  const hoursUntilFlip = data.zone === 'long' ? data.hoursUntilShort : data.hoursUntilLong
  const config = loadZoneConfig()
  const fmtTime = (readable, ampm) => {
    const [h, m] = (readable || '0:00').split(':')
    const hour = ampm === 'PM' && parseInt(h) > 12 ? parseInt(h) - 12 : h
    return `${hour}:${m.padStart(2, '0')} ${ampm}`
  }
  const nextTime = data.zone === 'long'
    ? fmtTime(config?.flipToShortReadable || '9:29', 'AM')
    : fmtTime(config?.flipToLongReadable || '16:01', 'PM')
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

  const now = DateTime.now().setZone(tz)
  console.log(`${c.dim}Updated: ${now.toFormat('HH:mm:ss')} ET${c.reset}`)
}

const account = privateKeyToAccount(process.env.PRIVATE_KEY)

const walletClient = createWalletClient({
  account,
  chain: ink,
  transport: http()
})

const publicClient = createPublicClient({
  chain: ink,
  transport: http()
})

const client = createNadoClient('inkMainnet', { walletClient, publicClient })

const subaccount = {
  subaccountOwner: account.address,
  subaccountName: 'default'
}

const getPosition = async () => {
  const summary = await runWithRetry(() =>
    client.subaccount.getSubaccountSummary(subaccount)
  )

  const perpBalance = summary.balances.find(b => b.productId === BTC_PERP_PRODUCT_ID)
  const quoteBalance = summary.balances.find(b => b.productId === QUOTE_PRODUCT_ID)

  const amount = perpBalance?.amount?.toString() || '0'
  const collateral = quoteBalance?.amount?.toString() || '0'
  const vQuote = perpBalance?.vQuoteBalance?.toString() || '0'

  const amountNum = Number(amount)
  let entryPrice = null
  if (amountNum !== 0 && vQuote !== '0') {
    entryPrice = Math.abs(Number(vQuote) / amountNum)
  }

  return {
    exists: summary.exists,
    health: summary.health,
    btcAmount: amount,
    collateral,
    vQuoteBalance: vQuote,
    entryPrice,
    side: amountNum > 0 ? 'long' : amountNum < 0 ? 'short' : 'flat'
  }
}

const getMarketPrice = async () => {
  const price = await runWithRetry(() =>
    client.market.getLatestMarketPrice({ productId: BTC_PERP_PRODUCT_ID })
  )
  return {
    bid: price.bid.toString(),
    ask: price.ask.toString()
  }
}

const roundToSizeIncrement = (amount) => {
  const amountX18 = BigInt(Math.round(amount * 1e18))
  return (amountX18 / SIZE_INCREMENT_X18) * SIZE_INCREMENT_X18
}

const calcPositionSize = async (side, collateralX18) => {
  const price = await getMarketPrice()
  const priceToUse = side === 'long' ? price.ask : price.bid
  const collateral = Number(collateralX18) / 1e18
  const notional = collateral * TARGET_LEVERAGE
  const rawSize = notional / Number(priceToUse)
  const sizeX18 = roundToSizeIncrement(rawSize)

  return { sizeX18, price: priceToUse, notional }
}

const placeMarketOrder = async (side, amount, slippagePrice, reduceOnly = false) => {
  const appendix = packOrderAppendix({ orderExecutionType: 'ioc', reduceOnly })
  const orderAmount = side === 'short' ? -amount : amount
  const slippageMult = side === 'short' ? 0.99 : 1.01
  const rawPrice = Number(slippagePrice) * slippageMult
  const orderPrice = (side === 'short' ? Math.floor(rawPrice) : Math.ceil(rawPrice)).toString()

  const result = await runWithRetry(() =>
    client.market.placeOrder({
      productId: BTC_PERP_PRODUCT_ID,
      order: {
        ...subaccount,
        price: orderPrice,
        amount: orderAmount,
        expiration: Math.floor(Date.now() / 1000) + 60,
        appendix: appendix.toString()
      }
    })
  )

  return result
}

const closePosition = async () => {
  const position = await getPosition()
  if (!position.exists) {
    log('close', 'no subaccount')
    return
  }

  if (position.side === 'flat') {
    log('close', 'no open position')
    return
  }

  const posAmountX18 = BigInt(position.btcAmount.replace('-', ''))
  const price = await getMarketPrice()
  const closeSide = position.side === 'long' ? 'short' : 'long'
  const priceToUse = closeSide === 'short' ? price.bid : price.ask

  const result = await placeMarketOrder(closeSide, posAmountX18, priceToUse, true)
  log('close', { side: position.side, amountX18: posAmountX18.toString(), price: priceToUse, result: result.data })
  return result
}

const enterPosition = async (side) => {
  const position = await getPosition()
  if (!position.exists) {
    log('skip', 'no subaccount - deposit collateral first')
    return
  }

  if (position.side === side) {
    log('skip', `already ${side}`)
    return
  }

  const currentPosX18 = BigInt(position.btcAmount.replace('-', '')) || 0n
  const { sizeX18, price, notional } = await calcPositionSize(side, position.collateral)
  const totalAmountX18 = currentPosX18 + sizeX18

  if (totalAmountX18 <= 0n) {
    log('skip', 'no size available')
    return
  }

  const result = await placeMarketOrder(side, totalAmountX18, price)
  const collateral = Number(position.collateral) / 1e18
  const leverage = (notional / collateral).toFixed(1)

  state.entryPrice = Number(price)
  state.trailingActive = false
  state.peakPrice = null
  // Legacy fields (to be removed)
  state.inTpZone = false
  state.tpZonePeakPrice = null
  saveState()

  log(`enter-${side}`, { amountX18: totalAmountX18.toString(), price, leverage: `${leverage}x`, result: result.data })
  return result
}

const flipToShort = async () => {
  if (isHoliday()) {
    log('skip', 'holiday - staying long')
    return
  }

  try {
    state.zone = 'short'
    saveState()
    await enterPosition('short')
  } catch (err) {
    console.error('flip-to-short error:', err)
  }
}

const flipToLong = async () => {
  try {
    state.zone = 'long'
    saveState()
    await enterPosition('long')
  } catch (err) {
    console.error('flip-to-long error:', err)
  }
}

const checkProfit = async () => {
  if (state.processing) return
  state.processing = true

  try {
    const position = await getPosition()
    const price = await getMarketPrice()
    const midPrice = (Number(price.bid) + Number(price.ask)) / 2

    // Reset trailing state when flat
    if (position.side === 'flat') {
      if (state.trailingActive || state.peakPrice) {
        state.trailingActive = false
        state.peakPrice = null
        saveState()
      }
      renderDashboard({
        side: 'flat',
        current: midPrice,
        zone: state.zone,
        hoursUntilShort: getHoursUntilShortZone(),
        hoursUntilLong: getHoursUntilLongZone(),
        trailingActive: false
      })
      return
    }

    if (!state.entryPrice) {
      return
    }

    const priceDiff = position.side === 'short'
      ? state.entryPrice - midPrice
      : midPrice - state.entryPrice
    const profitPct = (priceDiff / state.entryPrice) * 100

    // Get stop loss config (null if mode is 'none')
    const slConfig = stopLossConfig

    if (slConfig) {
      // 1. Check initial stop loss
      if (profitPct <= -slConfig.initial) {
        log('stop-loss', {
          side: position.side,
          entry: state.entryPrice,
          exit: midPrice,
          lossPct: profitPct.toFixed(2)
        })
        await closePosition()
        state.trailingActive = false
        state.peakPrice = null
        saveState()
        return
      }

      // 2. Check if trailing should activate
      if (!state.trailingActive && profitPct >= slConfig.trailActivation) {
        state.trailingActive = true
        state.peakPrice = midPrice
        saveState()
        log('trailing-activated', {
          side: position.side,
          entry: state.entryPrice,
          activationPrice: midPrice,
          profitPct: profitPct.toFixed(2)
        })
      }

      // 3. If trailing active, track peak and check stops
      if (state.trailingActive) {
        // Update peak price (highest for long, lowest for short)
        const newPeak = position.side === 'long'
          ? Math.max(state.peakPrice, midPrice)
          : Math.min(state.peakPrice, midPrice)
        if (newPeak !== state.peakPrice) {
          state.peakPrice = newPeak
          saveState()
        }

        // Calculate drop from peak
        const dropFromPeak = position.side === 'long'
          ? ((state.peakPrice - midPrice) / state.peakPrice) * 100
          : ((midPrice - state.peakPrice) / state.peakPrice) * 100

        // Check trailing stop
        if (dropFromPeak >= slConfig.trailStop) {
          log('trailing-stop', {
            side: position.side,
            entry: state.entryPrice,
            peak: state.peakPrice,
            exit: midPrice,
            dropPct: dropFromPeak.toFixed(2),
            profitPct: profitPct.toFixed(2)
          })
          await closePosition()
          state.trailingActive = false
          state.peakPrice = null
          saveState()
          return
        }

        // Breakeven protection: can't lose once trailing is active
        if (profitPct < 0) {
          log('breakeven-stop', {
            side: position.side,
            entry: state.entryPrice,
            exit: midPrice,
            profitPct: profitPct.toFixed(2)
          })
          await closePosition()
          state.trailingActive = false
          state.peakPrice = null
          saveState()
          return
        }
      }
    } else {
      // "none" mode: no stop loss, but take profit at 1%
      const PROFIT_TARGET_PCT = 1.0
      if (profitPct >= PROFIT_TARGET_PCT) {
        log('profit-target', {
          side: position.side,
          entry: state.entryPrice,
          exit: midPrice,
          profitPct: profitPct.toFixed(2)
        })
        await closePosition()
        return
      }
    }

    // Calculate trailing stop price for dashboard
    const trailStopPrice = state.trailingActive && slConfig
      ? (position.side === 'long'
          ? state.peakPrice * (1 - slConfig.trailStop / 100)
          : state.peakPrice * (1 + slConfig.trailStop / 100))
      : null

    // Calculate position size in BTC
    const positionSize = Math.abs(Number(position.btcAmount) / 1e18)
    const collateral = Number(position.collateral) / 1e18

    renderDashboard({
      side: position.side,
      entry: state.entryPrice,
      current: midPrice,
      profitPct,
      health: position.health,
      zone: state.zone,
      hoursUntilShort: getHoursUntilShortZone(),
      hoursUntilLong: getHoursUntilLongZone(),
      trailingActive: state.trailingActive,
      peakPrice: state.peakPrice,
      trailStopPrice,
      stopLossMode: activeStopLossMode,
      positionSize,
      collateral
    })
  } catch (err) {
    console.error('price check error:', err)
  } finally {
    state.processing = false
  }
}

const startPriceMonitor = () => {
  setInterval(() => {
    checkProfit().catch(err => console.error('monitor error:', err))
  }, POLL_INTERVAL)
}

const recordPriceSnapshot = async () => {
  try {
    const now = DateTime.now().setZone(tz)
    const price = await getMarketPrice()
    const mid = (Number(price.bid) + Number(price.ask)) / 2

    const data = loadMarketData()
    data.snapshots.push({
      ts: now.toISO(),
      date: now.toISODate(),
      hour: now.hour,
      min: now.minute,
      dow: now.weekday,
      price: mid
    })

    const cutoff = now.minus({ days: 10 }).toISO()
    data.snapshots = data.snapshots.filter(s => s.ts > cutoff)
    saveMarketData(data)
  } catch (err) {
    console.error('Snapshot error:', err.message)
  }
}

const analyzeAndUpdateConfig = () => {
  const data = loadMarketData()
  const snapshots = data.snapshots.filter(s => s.dow >= 1 && s.dow <= 5)

  const uniqueDates = new Set(snapshots.map(s => s.date))
  if (uniqueDates.size < 3) {
    console.log(`Not enough data yet (${uniqueDates.size}/3 days)`)
    return
  }

  const byDate = {}
  for (const s of snapshots) {
    if (!byDate[s.date]) byDate[s.date] = []
    byDate[s.date].push(s)
  }

  const morningMoves = {}
  const eveningMoves = {}

  for (const [, snaps] of Object.entries(byDate)) {
    const sorted = snaps.sort((a, b) => (a.hour * 60 + a.min) - (b.hour * 60 + b.min))

    for (const s of sorted) {
      if (s.hour >= MORNING_RANGE.start && s.hour <= MORNING_RANGE.end) {
        const key = `${String(s.hour).padStart(2, '0')}:${String(s.min).padStart(2, '0')}`
        const later = sorted.find(x =>
          (x.hour * 60 + x.min) >= (s.hour * 60 + s.min + 30) &&
          (x.hour * 60 + x.min) <= (s.hour * 60 + s.min + 35)
        )
        if (later) {
          const move = (later.price - s.price) / s.price * 100
          if (!morningMoves[key]) morningMoves[key] = []
          morningMoves[key].push(move)
        }
      }

      if (s.hour >= EVENING_RANGE.start && s.hour <= EVENING_RANGE.end) {
        const key = `${String(s.hour).padStart(2, '0')}:${String(s.min).padStart(2, '0')}`
        const later = sorted.find(x =>
          (x.hour * 60 + x.min) >= (s.hour * 60 + s.min + 30) &&
          (x.hour * 60 + x.min) <= (s.hour * 60 + s.min + 35)
        )
        if (later) {
          const move = (later.price - s.price) / s.price * 100
          if (!eveningMoves[key]) eveningMoves[key] = []
          eveningMoves[key].push(move)
        }
      }
    }
  }

  let bestShortTime = '09:29'
  let mostNegative = 0
  for (const [time, moves] of Object.entries(morningMoves)) {
    const avg = moves.reduce((a, b) => a + b, 0) / moves.length
    if (avg < mostNegative) {
      mostNegative = avg
      bestShortTime = time
    }
  }

  let bestLongTime = '16:01'
  let mostPositive = 0
  for (const [time, moves] of Object.entries(eveningMoves)) {
    const avg = moves.reduce((a, b) => a + b, 0) / moves.length
    if (avg > mostPositive) {
      mostPositive = avg
      bestLongTime = time
    }
  }

  const adjustTime = (timeStr) => {
    const [h, m] = timeStr.split(':').map(Number)
    let totalMins = h * 60 + m - 10
    return `${Math.floor(totalMins / 60)}:${totalMins % 60}`
  }

  const shortTime = adjustTime(bestShortTime)
  const longTime = adjustTime(bestLongTime)

  const toCron = (timeStr) => {
    const [h, m] = timeStr.split(':').map(Number)
    return `${m} ${h} * * 1-5`
  }

  const newShortCron = toCron(shortTime)
  const newLongCron = toCron(longTime)

  saveZoneConfig({
    updatedAt: DateTime.now().setZone(tz).toISO(),
    flipToShortTime: newShortCron,
    flipToLongTime: newLongCron,
    flipToShortReadable: shortTime,
    flipToLongReadable: longTime
  })

  scheduleFlipTasks(newShortCron, newLongCron)
  log('reschedule', { short: shortTime, long: longTime })
}

const args = process.argv.slice(2)

if (args.includes('--close')) {
  console.log('Closing position...')
  console.log('Account:', account.address)
  try {
    await closePosition()
  } catch (err) {
    console.error('Failed to close position:', err.message)
    process.exit(1)
  }
  process.exit(0)
}

// Get stop loss mode (from CLI or prompt - not persisted)
const activeStopLossMode = await getStopLossMode()
const stopLossConfig = STOP_LOSS_MODES[activeStopLossMode]
console.log(`Stop loss mode: ${activeStopLossMode}${stopLossConfig ? ` (initial: ${stopLossConfig.initial}%, trail: ${stopLossConfig.trailStop}%)` : ' (disabled)'}`)

let shortTask = null
let longTask = null

const scheduleFlipTasks = (shortCron, longCron) => {
  if (shortTask) shortTask.stop()
  if (longTask) longTask.stop()

  shortTask = cron.schedule(shortCron, () => {
    flipToShort().catch(err => console.error('scheduled flip-to-short error:', err))
  }, { timezone: tz })

  longTask = cron.schedule(longCron, () => {
    flipToLong().catch(err => console.error('scheduled flip-to-long error:', err))
  }, { timezone: tz })
}

scheduleFlipTasks(flipToShortTime, flipToLongTime)

cron.schedule('*/5 7-11 * * 1-5', () => {
  recordPriceSnapshot().catch(err => console.error('snapshot error:', err))
}, { timezone: tz })

cron.schedule('*/5 14-18 * * 1-5', () => {
  recordPriceSnapshot().catch(err => console.error('snapshot error:', err))
}, { timezone: tz })

cron.schedule('0 18 * * 1-5', analyzeAndUpdateConfig, { timezone: tz })

try {
  const pos = await getPosition()
  const price = await getMarketPrice()
  const midPrice = (Number(price.bid) + Number(price.ask)) / 2

  state.zone = getZone()

  if (pos.side !== 'flat' && !state.entryPrice) {
    if (pos.entryPrice) {
      state.entryPrice = pos.entryPrice
    }
  }

  saveState()

  // Run analysis before rendering (it may print messages)
  analyzeAndUpdateConfig()

  // Render initial dashboard (clears screen)
  if (pos.side !== 'flat' && state.entryPrice) {
    const priceDiff = pos.side === 'short'
      ? state.entryPrice - midPrice
      : midPrice - state.entryPrice
    const profitPct = (priceDiff / state.entryPrice) * 100

    // Calculate trailing stop price if active
    const trailStopPrice = state.trailingActive && stopLossConfig
      ? (pos.side === 'long'
          ? state.peakPrice * (1 - stopLossConfig.trailStop / 100)
          : state.peakPrice * (1 + stopLossConfig.trailStop / 100))
      : null

    const positionSize = Math.abs(Number(pos.btcAmount) / 1e18)
    const collateral = Number(pos.collateral) / 1e18

    renderDashboard({
      side: pos.side,
      entry: state.entryPrice,
      current: midPrice,
      profitPct,
      health: pos.health,
      zone: state.zone,
      hoursUntilShort: getHoursUntilShortZone(),
      hoursUntilLong: getHoursUntilLongZone(),
      trailingActive: state.trailingActive,
      peakPrice: state.peakPrice,
      trailStopPrice,
      stopLossMode: activeStopLossMode,
      positionSize,
      collateral
    })
  } else {
    renderDashboard({
      side: 'flat',
      current: midPrice,
      zone: state.zone,
      hoursUntilShort: getHoursUntilShortZone(),
      hoursUntilLong: getHoursUntilLongZone(),
      stopLossMode: activeStopLossMode
    })
  }
} catch (err) {
  console.error('Startup check failed:', err.message)
  console.log('Will keep retrying via price monitor...')
}

startPriceMonitor()
