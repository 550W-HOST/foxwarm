// The English catalog, bundled with the app. Each area file holds the keys of one extracted UI
// area, all starting with `<area>.`; the zh-CN directory mirrors these files.
import common from './common'
import format from './format'
import language from './language'
import nodes from './nodes'
import runtimeStatus from './runtimeStatus'
import sessionList from './sessionList'
import sessionRow from './sessionRow'
import sidebar from './sidebar'
import type { Catalog } from '../types'

const en = { ...common, ...format, ...language, ...nodes, ...runtimeStatus, ...sessionList, ...sessionRow, ...sidebar } as const satisfies Catalog

export type EnglishCatalog = typeof en
export default en
