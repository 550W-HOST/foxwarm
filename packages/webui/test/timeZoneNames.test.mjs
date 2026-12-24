import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

async function load(entry) {
  const result = await build({
    entryPoints: [fileURLToPath(new URL(entry, import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  })
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
}

const { describeTimeZone, formatUtcOffset, timeZoneChoices, timeZoneIdCity, timeZoneOffsetMinutes, timeZoneSearchText } = await load('../src/timeZoneNames.ts')
const { createSelectFilter, foldSearchText } = await load('../src/components/selectSearch.ts')
const cities = JSON.parse(await readFile(new URL('../src/i18n/zh-CN/timeZoneCities.json', import.meta.url), 'utf8'))
const winter = new Date('2026-01-15T12:00:00Z')
const summer = new Date('2026-07-15T12:00:00Z')

test('offsets read from the browser and written as UTC±hh:mm with a minus sign', () => {
  assert.deepEqual([480, -300, 330, 0, -570, 345].map(formatUtcOffset), ['UTC+08:00', 'UTC\u221205:00', 'UTC+05:30', 'UTC+00:00', 'UTC\u221209:30', 'UTC+05:45'])
  assert.equal(timeZoneOffsetMinutes('Asia/Kolkata', winter), 330)
  assert.equal(timeZoneOffsetMinutes('America/New_York', winter), -300)
  assert.equal(timeZoneOffsetMinutes('America/New_York', summer), -240)
  assert.equal(timeZoneOffsetMinutes('UTC', summer), 0)
  assert.throws(() => timeZoneOffsetMinutes('Mars/Olympus_Mons'), RangeError)
})

test('the city is the last segment of the IANA name, or the generated Chinese city', () => {
  assert.equal(timeZoneIdCity('America/New_York'), 'New York')
  assert.equal(timeZoneIdCity('America/Argentina/Buenos_Aires'), 'Buenos Aires')
  assert.equal(timeZoneIdCity('UTC'), undefined)
  assert.equal(timeZoneIdCity('Etc/GMT+5'), undefined)
  assert.equal(cities['Asia/Shanghai'], '上海')
  // Chromium reports CLDR's IDs, Firefox the IANA primary names; both are in the table.
  assert.equal(cities['Asia/Calcutta'], cities['Asia/Kolkata'])
  assert.equal(cities['Europe/Kiev'], cities['Europe/Kyiv'])
  assert.ok(Object.values(cities).every(city => typeof city === 'string' && city.length > 0))
})

test('names: offset, localized name and city; the short form drops the name', () => {
  const shanghai = describeTimeZone('Asia/Shanghai', 'en-US', undefined, winter)
  assert.equal(shanghai.label, 'UTC+08:00 · China Standard Time · Shanghai')
  assert.equal(shanghai.short, 'UTC+08:00 · Shanghai')
  const newYork = describeTimeZone('America/New_York', 'zh-CN', cities, summer)
  assert.equal(newYork.label, 'UTC\u221204:00 · 北美东部时间 · 纽约')
  assert.equal(newYork.short, 'UTC\u221204:00 · 纽约')
  // Without the table (not loaded, or failed) the city falls back to the IANA name.
  assert.equal(describeTimeZone('America/New_York', 'zh-CN', undefined, winter).short, 'UTC\u221205:00 · New York')
  // A city the name already contains isn't repeated.
  assert.equal(describeTimeZone('Asia/Hong_Kong', 'en-US', undefined, winter).label, 'UTC+08:00 · Hong Kong Standard Time')
  assert.equal(describeTimeZone('UTC', 'en-US', undefined, winter).label, 'UTC+00:00 · Coordinated Universal Time')
  assert.equal(describeTimeZone('Mars/Olympus_Mons', 'en-US'), undefined)
})

test('choices: by offset, this device first, a saved alias in place of the browser entry', () => {
  // Chromium lists India as Asia/Calcutta; a space saved elsewhere may hold Asia/Kolkata.
  const zones = ['America/New_York', 'Asia/Calcutta', 'Asia/Shanghai', 'Europe/London', 'Pacific/Auckland', 'UTC']
  const listed = timeZoneChoices({ value: 'Asia/Kolkata', device: 'Asia/Shanghai', locale: 'en-US', date: winter, zones })
  assert.deepEqual(listed.zones.map(zone => zone.id), ['Asia/Shanghai', 'America/New_York', 'UTC', 'Europe/London', 'Asia/Kolkata', 'Pacific/Auckland'])
  assert.equal(listed.device, 'Asia/Shanghai')
  assert.equal(listed.unknown, undefined)
  // The device's zone under the browser's name is the saved alias.
  const india = timeZoneChoices({ value: 'Asia/Kolkata', device: 'Asia/Calcutta', locale: 'en-US', date: winter, zones })
  assert.equal(india.zones[0].id, 'Asia/Kolkata')
  assert.equal(india.device, 'Asia/Kolkata')
  assert.ok(!india.zones.some(zone => zone.id === 'Asia/Calcutta'))
  // A saved zone the browser can't name is reported, not listed.
  const unknown = timeZoneChoices({ value: 'Mars/Olympus_Mons', device: 'UTC', locale: 'en-US', date: winter, zones })
  assert.equal(unknown.unknown, 'Mars/Olympus_Mons')
  assert.equal(unknown.zones.length, zones.length)
  // A device zone the browser resolves but doesn't list (Chromium's fixed-offset zones) leads.
  const fixed = timeZoneChoices({ value: 'UTC', device: 'Etc/GMT-8', locale: 'en-US', date: winter, zones })
  assert.equal(fixed.zones[0].id, 'Etc/GMT-8')
  assert.equal(fixed.zones[0].label, 'UTC+08:00')
  assert.equal(fixed.device, 'Etc/GMT-8')
  // A device reported by an alias is the browser's entry.
  assert.equal(timeZoneChoices({ value: 'UTC', device: 'Asia/Kolkata', locale: 'en-US', date: winter, zones }).device, 'Asia/Calcutta')
})

test('a saved alias keeps the replaced zone for search', () => {
  const zones = ['Asia/Shanghai', 'Asia/Tokyo', 'UTC']
  const { zones: named } = timeZoneChoices({ value: 'Asia/Chongqing', device: 'UTC', locale: 'zh-CN', cities, date: winter, zones })
  const chongqing = named.find(zone => zone.id === 'Asia/Chongqing')
  assert.equal(chongqing.replaces, 'Asia/Shanghai')
  assert.ok(!named.some(zone => zone.id === 'Asia/Shanghai'))
  const text = timeZoneSearchText(chongqing, cities)
  for (const words of ['Asia/Chongqing', 'Asia/Shanghai', 'Asia Shanghai', '上海']) assert.ok(text.includes(words), words)
})

test('search text: the IANA name in words and the offset as typed', () => {
  const text = timeZoneSearchText(describeTimeZone('Asia/Kolkata', 'en-US', undefined, winter))
  for (const words of ['Asia/Kolkata', 'Asia Kolkata', 'UTC+5:30', 'GMT+5:30', 'GMT+05:30']) assert.ok(text.includes(words), words)
  assert.ok(timeZoneSearchText(describeTimeZone('America/New_York', 'en-US', undefined, winter)).includes('UTC-5 '))
})

test('Select search: every word matches somewhere, ignoring case and diacritics', () => {
  const options = [
    { value: 'a', label: 'UTC+06:00 · Ürümqi Time', detail: 'Asia/Urumqi' },
    { value: 'b', label: 'UTC\u221205:00 · Eastern Time · New York', detail: 'America/New_York', keywords: 'America New York' },
    { value: 'c', label: 'UTC+08:00 · 中国标准时间 · 上海', detail: 'Asia/Shanghai', tag: '此设备', keywords: '北京 北京时间' },
  ]
  const filter = createSelectFilter(options)
  const values = query => filter(query).map(option => option.value)
  assert.deepEqual(values(''), ['a', 'b', 'c'])
  assert.deepEqual(values('  '), ['a', 'b', 'c'])
  assert.deepEqual(values('urumqi'), ['a'])
  assert.deepEqual(values('york new'), ['b'])
  assert.deepEqual(values('NEW YORK'), ['b'])
  assert.deepEqual(values('utc-05'), ['b'])
  assert.deepEqual(values('上海'), ['c'])
  assert.deepEqual(values('北京时间'), ['c'])
  assert.deepEqual(values('此设备'), ['c'])
  assert.deepEqual(values('asia'), ['a', 'c'])
  assert.deepEqual(values('new zealand'), [])
  assert.equal(foldSearchText('São Paulo \u2212'), 'sao paulo -')
})
