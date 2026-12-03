// The Simplified Chinese catalog, loaded on demand when the UI language is zh-CN. Missing keys
// fall back to English; `npm run check:i18n` reports them.
import agentCreation from './agentCreation'
import common from './common'
import format from './format'
import historySearch from './historySearch'
import language from './language'
import nodeSetup from './nodeSetup'
import nodes from './nodes'
import runtimeStatus from './runtimeStatus'
import sessionList from './sessionList'
import sessionRow from './sessionRow'
import sidebar from './sidebar'
import system from './system'
import systemActivity from './systemActivity'
import systemAgents from './systemAgents'
import systemNodes from './systemNodes'
import systemTimers from './systemTimers'
import systemUsage from './systemUsage'
import systemWebhooks from './systemWebhooks'
import tasks from './tasks'
import type { EnglishCatalog } from '../en'
import type { Translation } from '../types'

const zhCN: Translation<EnglishCatalog> = { ...agentCreation, ...common, ...format, ...historySearch, ...language, ...nodeSetup, ...nodes, ...runtimeStatus, ...sessionList, ...sessionRow, ...sidebar, ...system, ...systemActivity, ...systemAgents, ...systemNodes, ...systemTimers, ...systemUsage, ...systemWebhooks, ...tasks }

export default zhCN
