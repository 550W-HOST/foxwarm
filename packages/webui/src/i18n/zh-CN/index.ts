// The Simplified Chinese catalog, loaded on demand when the UI language is zh-CN. Missing keys
// fall back to English; `npm run check:i18n` reports them.
import common from './common'
import format from './format'
import language from './language'
import nodes from './nodes'
import runtimeStatus from './runtimeStatus'
import sessionList from './sessionList'
import sessionRow from './sessionRow'
import sidebar from './sidebar'
import type { EnglishCatalog } from '../en'
import type { Translation } from '../types'

const zhCN: Translation<EnglishCatalog> = { ...common, ...format, ...language, ...nodes, ...runtimeStatus, ...sessionList, ...sessionRow, ...sidebar }

export default zhCN
